/**
 * 单个 Magpie 账号（一个实例）的模型发现和请求传输。
 * 账号 key 只选实例；上游凭据每次从集中配置读取，不进入账号 key 或响应。
 */
import { parseCatalog, type AggregateProviderContext } from "./aggregate-provider"
import type { ProviderConfigEntry } from "./provider-config"
import {
  capRetryHeaders,
  sanitizeUpstreamHeaders,
  type FetchLike,
  type ProviderModel,
} from "./upstream"

export const ACCOUNT_DISCOVERY_TIMEOUT_MS = 10_000
export const ACCOUNT_MODEL_CACHE_TTL_MS = 30_000
export const ACCOUNT_NOT_READY_ERROR = "opencode2api instance not configured or enabled"
export const ACCOUNT_DISCOVERY_ERROR = "opencode2api instance model discovery failed"
export const ACCOUNT_REQUEST_ERROR = "opencode2api instance request failed"

interface CachedModels {
  at: number
  endpoint: string
  apiKey: string
  models: Record<string, ProviderModel>
}

export interface AccountProvider {
  baseURL(instanceId: string): string | undefined
  models(instanceId: string, ctx?: { signal?: AbortSignal; refresh?: boolean }): Promise<Record<string, ProviderModel>>
  fetch(instanceId: string): FetchLike
}

class AccountFailure extends Error {}

function usableEntry(entries: readonly ProviderConfigEntry[], instanceId: string): ProviderConfigEntry | null {
  const entry = entries.find((row) => row.id === instanceId)
  return entry?.enabled && entry.apiKey.trim() !== "" ? entry : null
}

async function discard(response: Response): Promise<void> {
  try {
    await response?.body?.cancel()
  } catch {}
}

function abortError(_signal: AbortSignal): Error {
  const error = new Error("Model discovery aborted")
  error.name = "AbortError"
  return error
}

export function createAccountProvider(ctx: AggregateProviderContext): AccountProvider {
  const fetchImpl: FetchLike = ctx.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const now = ctx.now ?? (() => Date.now())
  const timeoutMs = ctx.discoveryTimeoutMs ?? ACCOUNT_DISCOVERY_TIMEOUT_MS
  const cacheTtlMs = ctx.cacheTtlMs ?? ACCOUNT_MODEL_CACHE_TTL_MS
  const caches = new Map<string, CachedModels>()

  function fetchFor(instanceId: string): FetchLike {
    return async (input, init = {}) => {
      const entry = usableEntry(ctx.configs(), instanceId)
      if (!entry) throw new AccountFailure(ACCOUNT_NOT_READY_ERROR)
      const source = input instanceof Request ? input : undefined
      let url: URL
      let base: URL
      try {
        url = new URL(source ? source.url : String(input))
        base = new URL(entry.endpoint)
      } catch {
        throw new AccountFailure(ACCOUNT_REQUEST_ERROR)
      }
      if (url.username || url.password || base.username || base.password) {
        throw new AccountFailure(ACCOUNT_REQUEST_ERROR)
      }
      if (url.origin !== base.origin) throw new AccountFailure(ACCOUNT_REQUEST_ERROR)
      const prefix = base.pathname.replace(/\/+$/, "")
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
        throw new AccountFailure(ACCOUNT_REQUEST_ERROR)
      }
      const suffix = url.pathname.slice(prefix.length)
      const target = new URL(`${entry.endpoint.replace(/\/+$/, "")}${suffix}${url.search}`)
      const method = (init.method ?? source?.method ?? "GET").toUpperCase()
      const headers = new Headers(source?.headers)
      for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
      const sanitized = sanitizeUpstreamHeaders(headers)
      sanitized.set("authorization", `Bearer ${entry.apiKey}`)
      const body = init.body !== undefined
        ? init.body
        : (method === "GET" || method === "HEAD" ? undefined : source?.body ?? undefined)
      const requestInit: RequestInit & { duplex?: "half" } = {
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
      let response: Response
      try {
        response = await fetchImpl(target, requestInit)
      } catch {
        throw new AccountFailure(ACCOUNT_REQUEST_ERROR)
      }
      const capped = capRetryHeaders(response)
      if (capped.ok) return capped
      // Upstream errors may echo submitted credentials in either body or headers.
      const safeHeaders = new Headers({ "content-type": "application/json" })
      for (const header of ["retry-after", "retry-after-ms"]) {
        const value = capped.headers.get(header)
        if (value) safeHeaders.set(header, value)
      }
      await discard(capped)
      return Response.json({ error: { message: ACCOUNT_REQUEST_ERROR, type: "upstream_error" } }, {
        status: capped.status,
        headers: safeHeaders,
      })
    }
  }

  async function models(
    instanceId: string,
    options: { signal?: AbortSignal; refresh?: boolean } = {},
  ): Promise<Record<string, ProviderModel>> {
    const entry = usableEntry(ctx.configs(), instanceId)
    if (!entry) throw new AccountFailure(ACCOUNT_NOT_READY_ERROR)
    if (options.signal?.aborted) throw abortError(options.signal)
    const cached = caches.get(instanceId)
    if (!options.refresh && cached && cached.endpoint === entry.endpoint && cached.apiKey === entry.apiKey
      && now() - cached.at < cacheTtlMs) {
      return cached.models
    }
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    let response: Response
    try {
      response = await fetchImpl(`${entry.endpoint}/models`, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${entry.apiKey}` },
        signal,
        redirect: "error",
        credentials: "omit",
      })
    } catch {
      if (options.signal?.aborted) throw abortError(options.signal)
      throw new AccountFailure(ACCOUNT_DISCOVERY_ERROR)
    }
    if (!response.ok) {
      await discard(response)
      throw new AccountFailure(ACCOUNT_DISCOVERY_ERROR)
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      if (options.signal?.aborted) throw abortError(options.signal)
      throw new AccountFailure(ACCOUNT_DISCOVERY_ERROR)
    }
    const catalog = parseCatalog(payload, entry.endpoint)
    if (!catalog) throw new AccountFailure(ACCOUNT_DISCOVERY_ERROR)
    const result: Record<string, ProviderModel> = Object.create(null)
    for (const model of catalog) result[model.id] = model
    caches.set(instanceId, { at: now(), endpoint: entry.endpoint, apiKey: entry.apiKey, models: result })
    return result
  }

  return {
    baseURL(instanceId) {
      const entry = ctx.configs().find((row) => row.id === instanceId)
      return entry?.endpoint
    },
    models,
    fetch: fetchFor,
  }
}
