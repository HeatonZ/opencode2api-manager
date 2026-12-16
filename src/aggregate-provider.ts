/**
 * 单一 Magpie 供应商 `opencode2api` 的聚合逻辑：模型发现与按模型路由的 fetch。
 *
 * - 模型发现：并发（≤4）查询所有 enabled 且有 key 的实例，单个实例失败只跳过它；
 *   只保留免费模型，按公开模型 ID 去重，并记录每个模型可用的实例集合（30 秒内存缓存）。
 * - fetch：客户端只会打到占位 origin（PLACEHOLDER_ORIGIN）。这里按请求体里的 model
 *   选实例，把 URL 换成该实例的 endpoint，注入该实例自己的 Bearer key；
 *   绝不使用 Magpie 登录 key，更不会把它发给任何上游。
 * - 429 / 502 / 504 / 网络错误：把该实例标记为冷却并换下一个候选重试，
 *   只在还没拿到可用响应前重试；流式响应一旦返回就不再重试。
 * - 最终非 2xx：返回固定 JSON 错误（502/504 转 429；合法 Retry-After 封顶 3600 秒，
 *   缺失/无效统一写 300 秒 / 300000 毫秒），绝不透传上游 body 或其它 header。
 */
import type { ProviderConfigEntry } from "./provider-config"
import {
  isFreeModel,
  parseRetryAfterMs,
  redactUpstreamError,
  sanitizeUpstreamHeaders,
  type FetchLike,
  type ProviderAuth,
  type ProviderModel,
} from "./upstream"

export const PROVIDER_ID = "opencode2api"
export const PROVIDER_NAME = "opencode2api"
export const PROVIDER_NPM = "@ai-sdk/openai-compatible"
/** 本地占位 origin：不是真实主机，所有请求都由本模块的 fetch 接管并重写到实例 endpoint。 */
export const PLACEHOLDER_ORIGIN = "http://opencode2api.local"
export const PLACEHOLDER_BASE_URL = `${PLACEHOLDER_ORIGIN}/v1`

export const DISCOVERY_CONCURRENCY = 4
export const DISCOVERY_TIMEOUT_MS = 10_000
export const MODEL_CACHE_TTL_MS = 30_000
/** 429 没带 Retry-After 时的冷却时长。 */
export const RATE_LIMIT_COOLDOWN_MS = 60_000
/** 502/504 的默认冷却时长（1 小时，与旧版一致）。 */
export const GATEWAY_COOLDOWN_MS = 3_600_000
/** 网络错误与其它 5xx：短暂冷却，绝不一错就永久。 */
export const TRANSIENT_COOLDOWN_MS = 30_000
export const MAX_COOLDOWN_MS = 3_600_000

export const NO_INSTANCE_ERROR = "No enabled opencode2api instance with an API key is configured"
export const ALL_FAILED_ERROR = "All configured opencode2api instances failed"
/** 旧聚合回退的固定上游错误消息：上游 body/header 一律不返回。 */
export const AGGREGATE_REQUEST_ERROR = "opencode2api upstream request failed"

export type AggregateLogEvent = {
  event: string
  instanceId?: string
  status?: number
  durationMs?: number
}

export interface AggregateProviderContext {
  /** 当前配置快照；每次请求都重新读取，页面保存后立刻生效。 */
  configs: () => readonly ProviderConfigEntry[]
  fetchImpl?: FetchLike
  now?: () => number
  /** 只允许记录实例 ID / 状态 / 耗时，不传 key 或 URL。 */
  log?: (event: AggregateLogEvent) => void
  concurrency?: number
  discoveryTimeoutMs?: number
  cacheTtlMs?: number
}

export interface AggregateProvider {
  models(
    provider: { models?: Record<string, Record<string, unknown>> } | undefined,
    ctx?: { auth?: ProviderAuth; signal?: AbortSignal; refresh?: boolean },
  ): Promise<Record<string, ProviderModel> | undefined>
  fetch: FetchLike
  /** 清空模型缓存（配置保存后调用）。 */
  invalidate(): void
  cooldownUntil(instanceId: string): number | undefined
  lastSuccessAt(instanceId: string): number | undefined
}

interface ModelCache {
  at: number
  catalog: Record<string, ProviderModel>
  availability: Map<string, Set<string>>
}

export function signedIn(auth: ProviderAuth | null | undefined): boolean {
  return auth?.type === "api" && typeof auth.key === "string" && auth.key.trim() !== ""
}

async function discard(response: Response | null): Promise<void> {
  try {
    await response?.body?.cancel()
  } catch {}
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/** 占位路径 -> 实例 endpoint 之后的路径：/v1/chat/completions -> /chat/completions。 */
function upstreamPath(pathname: string): string {
  let rest = pathname
  if (rest === "/v1" || rest === "/v1/") rest = "/"
  else if (rest.startsWith("/v1/")) rest = rest.slice("/v1".length)
  return rest.startsWith("/") ? rest : `/${rest}`
}

function modelFromJson(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const model = (parsed as Record<string, unknown>).model
    if (typeof model !== "string") return null
    const trimmed = model.trim()
    return trimmed ? trimmed : null
  } catch {
    return null
  }
}

/** 只读取请求体里的 model；body 原样透传，不会被改写或预先消费掉。 */
async function readRequestedModel(source: Request | undefined, init: RequestInit): Promise<string | null> {
  const body = init.body
  if (typeof body === "string") return modelFromJson(body)
  if (body instanceof Uint8Array) return modelFromJson(new TextDecoder().decode(body))
  if (body === undefined && source) {
    const contentType = source.headers.get("content-type") ?? ""
    if (!/json/i.test(contentType)) return null
    try {
      return modelFromJson(await source.clone().text())
    } catch {
      return null
    }
  }
  return null
}

export function parseCatalog(payload: unknown, apiBaseURL = PLACEHOLDER_BASE_URL): ProviderModel[] | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const data = (payload as Record<string, unknown>).data
  if (!Array.isArray(data)) return null
  const out: ProviderModel[] = []
  const seen = new Set<string>()
  for (const raw of data) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const model = raw as { id?: unknown; name?: unknown; cost?: unknown } & Record<string, unknown>
    if (typeof model.id !== "string") continue
    const id = model.id.trim()
    if (!id || seen.has(id)) continue
    if (!isFreeModel(model)) continue
    seen.add(id)
    out.push({
      id,
      name: typeof model.name === "string" && model.name ? model.name : id,
      api: { id, url: apiBaseURL, npm: PROVIDER_NPM },
    })
  }
  return out
}

export function createAggregateProvider(ctx: AggregateProviderContext): AggregateProvider {
  const now = ctx.now ?? (() => Date.now())
  const fetchImpl: FetchLike = ctx.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const concurrency = Math.max(1, ctx.concurrency ?? DISCOVERY_CONCURRENCY)
  const discoveryTimeoutMs = ctx.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS
  const cacheTtlMs = ctx.cacheTtlMs ?? MODEL_CACHE_TTL_MS
  const log = ctx.log ?? (() => {})
  const cooldowns = new Map<string, number>()
  const lastSuccess = new Map<string, number>()
  let cache: ModelCache | null = null

  const usable = () => ctx.configs().filter((entry) => entry.enabled && entry.apiKey.trim() !== "")

  function noteFailure(instanceId: string, status: number | undefined, headers?: Headers): void {
    const nowMs = now()
    let delay: number
    if (status === 429) delay = parseRetryAfterMs(headers ?? new Headers(), nowMs) ?? RATE_LIMIT_COOLDOWN_MS
    else if (status === 502 || status === 504) delay = parseRetryAfterMs(headers ?? new Headers(), nowMs) ?? GATEWAY_COOLDOWN_MS
    else delay = TRANSIENT_COOLDOWN_MS
    cooldowns.set(instanceId, nowMs + Math.min(Math.max(delay, 0), MAX_COOLDOWN_MS))
  }

  async function discover(entry: ProviderConfigEntry, signal: AbortSignal): Promise<ProviderModel[] | null> {
    const started = now()
    try {
      const response = await fetchImpl(`${entry.endpoint}/models`, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${entry.apiKey}` },
        signal,
        redirect: "error",
        credentials: "omit",
      })
      const durationMs = now() - started
      if (!response.ok) {
        noteFailure(entry.id, response.status, response.headers)
        await discard(response)
        log({ event: "model_discovery_failed", instanceId: entry.id, status: response.status, durationMs })
        return null
      }
      const models = parseCatalog(await response.json())
      if (!models) {
        log({ event: "model_discovery_invalid", instanceId: entry.id, status: response.status, durationMs })
        return null
      }
      log({ event: "model_discovery_ok", instanceId: entry.id, status: response.status, durationMs })
      return models
    } catch {
      noteFailure(entry.id, undefined)
      log({ event: "model_discovery_failed", instanceId: entry.id, durationMs: now() - started })
      return null
    }
  }

  async function resolveCatalog(signal?: AbortSignal, refresh = false): Promise<ModelCache> {
    if (!refresh && cache && now() - cache.at < cacheTtlMs) return cache
    const candidates = usable()
    if (!candidates.length) throw new Error(NO_INSTANCE_ERROR)
    const deadline = AbortSignal.timeout(discoveryTimeoutMs)
    const effective = signal ? AbortSignal.any([signal, deadline]) : deadline
    const results = await mapBounded(candidates, concurrency, (entry) => discover(entry, effective))
    if (signal?.aborted) {
      const abort = new Error("Model discovery aborted")
      abort.name = "AbortError"
      throw abort
    }
    const catalog: Record<string, ProviderModel> = Object.create(null)
    const availability = new Map<string, Set<string>>()
    let succeeded = 0
    for (let i = 0; i < candidates.length; i++) {
      const models = results[i]
      if (!models) continue
      succeeded++
      const entryId = candidates[i].id
      for (const model of models) {
        let set = availability.get(model.id)
        if (!set) {
          set = new Set<string>()
          availability.set(model.id, set)
        }
        set.add(entryId)
        if (!Object.hasOwn(catalog, model.id)) catalog[model.id] = model
      }
    }
    if (!succeeded) throw new Error(ALL_FAILED_ERROR)
    cache = { at: now(), catalog, availability }
    return cache
  }

  const models: AggregateProvider["models"] = async (provider, options = {}) => {
    if (!signedIn(options.auth)) return undefined
    const { catalog } = await resolveCatalog(options.signal, options.refresh === true)
    const known = provider?.models ?? {}
    const out: Record<string, ProviderModel> = Object.create(null)
    for (const id of Object.keys(catalog)) {
      const model = catalog[id]
      const merged = Object.hasOwn(known, id) ? known[id] ?? {} : {}
      const metadata: Record<string, unknown> = {}
      for (const field of ["reasoning", "limit", "capabilities"]) {
        if (field === "reasoning") {
          if (Object.hasOwn(model, field)) metadata[field] = model[field]
          else if (Object.hasOwn(merged, field)) metadata[field] = merged[field]
        } else if (merged[field] || model[field]) {
          metadata[field] = {
            ...(merged[field] as Record<string, unknown> | undefined),
            ...(model[field] as Record<string, unknown> | undefined),
          }
        }
      }
      out[id] = {
        ...metadata,
        id: model.id,
        name: model.name,
        api: { id: model.id, url: PLACEHOLDER_BASE_URL, npm: PROVIDER_NPM },
      }
    }
    return out
  }

  function retryable(status: number): boolean {
    return status === 429 || status >= 500
  }

  function orderCandidates(model: string | null, ready: readonly ProviderConfigEntry[]): ProviderConfigEntry[] {
    const availability = cache && now() - cache.at < cacheTtlMs ? cache.availability : null
    const supported = model && availability ? availability.get(model) : undefined
    const rank = (entry: ProviderConfigEntry) => (supported ? (supported.has(entry.id) ? 0 : 1) : 0)
    return [...ready].sort((a, b) => {
      const bySupport = rank(a) - rank(b)
      if (bySupport !== 0) return bySupport
      return (lastSuccess.get(a.id) ?? 0) - (lastSuccess.get(b.id) ?? 0)
    })
  }

  function coolingResponse(waitMs: number): Response {
    const seconds = Math.min(3600, Math.max(1, Math.ceil(waitMs / 1000)))
    return new Response(
      JSON.stringify({ error: { message: "All opencode2api instances are cooling down", type: "rate_limit_error" } }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(seconds),
          "retry-after-ms": String(seconds * 1000),
        },
      },
    )
  }

  async function modelsResponse(signal?: AbortSignal): Promise<Response> {
    const { catalog } = await resolveCatalog(signal)
    const data = Object.keys(catalog).map((id) => ({ id, object: "model", name: catalog[id].name }))
    return new Response(JSON.stringify({ object: "list", data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }

  function buildUpstreamRequest(
    target: URL,
    method: string,
    apiKey: string,
    source: Request | undefined,
    init: RequestInit,
  ): Request {
    const headers = new Headers(source?.headers)
    for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
    const sanitized = sanitizeUpstreamHeaders(headers)
    sanitized.set("authorization", `Bearer ${apiKey}`)
    const body = init.body !== undefined
      ? init.body
      : (method === "GET" || method === "HEAD" ? undefined : source?.body ?? undefined)
    const requestInit: Record<string, unknown> = {
      method,
      headers: sanitized,
      redirect: "error",
      credentials: "omit",
      signal: init.signal ?? source?.signal ?? undefined,
    }
    if (body !== undefined && body !== null) {
      requestInit.body = body
      requestInit.duplex = "half"
    }
    return new Request(target, requestInit as RequestInit)
  }

  const fetchFn: FetchLike = async (input, init = {}) => {
    const source = input instanceof Request ? input : undefined
    const url = new URL(source ? source.url : String(input))
    if (url.username || url.password) throw new Error("Request URL credentials are forbidden")
    if (url.origin !== PLACEHOLDER_ORIGIN) throw new Error("Request origin must be the opencode2api provider placeholder")
    const method = (init.method ?? source?.method ?? "GET").toUpperCase()
    const path = upstreamPath(url.pathname)
    if (method === "GET" && path === "/models") return modelsResponse(init.signal ?? source?.signal ?? undefined)

    const candidates = usable()
    if (!candidates.length) throw new Error(NO_INSTANCE_ERROR)
    const nowMs = now()
    const ready = candidates.filter((entry) => (cooldowns.get(entry.id) ?? 0) <= nowMs)
    if (!ready.length) {
      const until = Math.min(...candidates.map((entry) => cooldowns.get(entry.id) ?? 0))
      return coolingResponse(until - nowMs)
    }

    const model = await readRequestedModel(source, init)
    // A stream can be consumed once. If the request body is a stream, there is
    // no safe retry; fail on the first candidate instead of sending an empty or
    // used body and wrongly cooling instances that never saw the request.
    const replayable = !(init.body instanceof ReadableStream) && !(init.body === undefined && source?.body != null)
    const ordered = orderCandidates(model, ready)
    const attempts = replayable ? ordered : ordered.slice(0, 1)
    let lastResponse: Response | null = null
    for (const entry of attempts) {
      const started = now()
      const target = new URL(`${entry.endpoint}${path}${url.search}`)
      let request: Request
      try {
        request = buildUpstreamRequest(target, method, entry.apiKey, source, init)
      } catch {
        // The request could not be constructed (for example a consumed body);
        // this instance was never contacted, so do not cool it.
        log({ event: "upstream_request_invalid", instanceId: entry.id })
        break
      }
      let response: Response
      try {
        response = await fetchImpl(request)
      } catch {
        noteFailure(entry.id, undefined)
        log({ event: "upstream_error", instanceId: entry.id, durationMs: now() - started })
        continue
      }
      const durationMs = now() - started
      if (retryable(response.status)) {
        noteFailure(entry.id, response.status, response.headers)
        log({ event: "upstream_retryable", instanceId: entry.id, status: response.status, durationMs })
        const previous = lastResponse
        lastResponse = response
        await discard(previous)
        continue
      }
      if (response.ok) {
        lastSuccess.set(entry.id, now())
        cooldowns.delete(entry.id)
        log({ event: "upstream_ok", instanceId: entry.id, status: response.status, durationMs })
        return response
      }
      log({ event: "upstream_status", instanceId: entry.id, status: response.status, durationMs })
      // Upstream error bodies/headers can echo the submitted credentials.
      return redactUpstreamError(response, AGGREGATE_REQUEST_ERROR, now())
    }
    if (lastResponse) return redactUpstreamError(lastResponse, AGGREGATE_REQUEST_ERROR, now())
    throw new Error(ALL_FAILED_ERROR)
  }

  return {
    models,
    fetch: fetchFn,
    invalidate() {
      cache = null
    },
    cooldownUntil(instanceId: string) {
      return cooldowns.get(instanceId)
    },
    lastSuccessAt(instanceId: string) {
      return lastSuccess.get(instanceId)
    },
  }
}
