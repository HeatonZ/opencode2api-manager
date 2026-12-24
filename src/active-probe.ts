/**
 * 健康总览的主动探测：经插件页集中配置的实例 endpoint + key，对实例发一次最小
 * `big-pickle` 对话请求，用来区分「实例在线但限流 / 额度用完 / 客户端被拒」。
 *
 * 只在用户手动点击时执行：不做定时探测，不写 ManagerStore 的健康与失败状态，
 * 不接入自动重启策略，也不触碰 Magpie 冷却（不发 unrest）。结果只在内存里缓存，
 * 随 /api/state 的 activeProbe 字段返回给页面展示；演示模式不执行。
 */
import type { ProviderConfigEntry } from "./provider-config"
import { PROBE_MAX_TOKENS, PROBE_TIMEOUT_MS, buildProbeRequest, classifyProbe } from "./cooldown-recovery"
import { classifyErrorBody, classifyFailure } from "./policy"

/** 固定探测模型：与 Magpie 429 探测、freellm 主动探测使用同一个免费探针模型。 */
export const ACTIVE_PROBE_MODEL = "big-pickle"
/** 一次「主动探测全部」最多同时发几个请求。 */
export const ACTIVE_PROBE_CONCURRENCY = 4
/** 单个响应最多读取的字节数；超过即取消读取，只用已读到的内容做判定。 */
export const ACTIVE_PROBE_MAX_BODY_BYTES = 64 * 1024

export type ActiveProbeOutcome =
  | "served"
  | "rate_limited"
  | "quota"
  | "auth"
  | "client_rejected"
  | "failed"
  | "timeout"
  | "skipped"

export interface ActiveProbeResult {
  id: string
  at: number
  model: string
  outcome: ActiveProbeOutcome
  httpStatus: number | null
  latencyMs: number | null
  /** 固定词表的短原因（如 http_429、quota_exhausted、client_rejected、not_configured），不回显上游 body。 */
  reason: string
}

export interface ActiveProbeView {
  model: string
  results: ActiveProbeResult[]
}

export interface ActiveProbeServiceLike {
  probe(id: string): Promise<ActiveProbeResult>
  probeMany(ids: readonly string[]): Promise<ActiveProbeResult[]>
  latest(): ActiveProbeView
}

/**
 * 把一次主动探测的 HTTP 结果映射成展示用的结果分类。
 * 2xx 还必须拿到有效 completion（与冷却探测同一判定）才算 served；
 * 非 2xx 复用 classifyFailure / classifyErrorBody，把「客户端被拒」和「额度用完」分开。
 */
export function classifyActiveProbeResponse(status: number, contentType: string, bodyText: string): {
  outcome: ActiveProbeOutcome
  reason: string
} {
  if (status >= 200 && status < 300) {
    const verdict = classifyProbe(status, contentType, bodyText)
    return verdict.outcome === "recovered"
      ? { outcome: "served", reason: verdict.reason }
      : { outcome: "failed", reason: verdict.reason }
  }
  const failureClass = classifyFailure({ kind: "http", status, body: bodyText })
  if (failureClass === "quota") return { outcome: "quota", reason: "quota_exhausted" }
  if (failureClass === "rate_limit") return { outcome: "rate_limited", reason: "http_429" }
  if (failureClass === "auth") return { outcome: "auth", reason: `http_${status}` }
  if (failureClass === "client") {
    return classifyErrorBody(bodyText) === "client_rejected"
      ? { outcome: "client_rejected", reason: "client_rejected" }
      : { outcome: "failed", reason: `http_${status}` }
  }
  return { outcome: "failed", reason: `http_${status}` }
}

export function summarizeActiveProbe(results: readonly ActiveProbeResult[]): Record<ActiveProbeOutcome, number> {
  const counts: Record<ActiveProbeOutcome, number> = {
    served: 0,
    rate_limited: 0,
    quota: 0,
    auth: 0,
    client_rejected: 0,
    failed: 0,
    timeout: 0,
    skipped: 0,
  }
  for (const result of results) counts[result.outcome]++
  return counts
}

/** 有界读取响应体：超大响应读完上限就取消，避免把未知长度的接口响应整段读进内存。 */
async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const body = res.body
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(chunk)
      total += chunk.byteLength
      if (chunk.byteLength < value.byteLength || total >= maxBytes) break
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export interface ActiveProbeServiceOptions {
  configs: () => readonly ProviderConfigEntry[]
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
  concurrency?: number
}

export class ActiveProbeService implements ActiveProbeServiceLike {
  private readonly opts: ActiveProbeServiceOptions
  private readonly latestById = new Map<string, ActiveProbeResult>()
  private readonly inFlight = new Map<string, Promise<ActiveProbeResult>>()

  constructor(opts: ActiveProbeServiceOptions) {
    this.opts = opts
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private remember(result: ActiveProbeResult): ActiveProbeResult {
    this.latestById.set(result.id, result)
    return result
  }

  /** 最近一次探测结果（每个实例只保留最新一条），按配置顺序排列。 */
  latest(): ActiveProbeView {
    const order = this.opts.configs().map((config) => config.id)
    const rank = (id: string) => {
      const index = order.indexOf(id)
      return index === -1 ? order.length : index
    }
    const results = [...this.latestById.values()].sort((a, b) => rank(a.id) - rank(b.id))
    return { model: ACTIVE_PROBE_MODEL, results }
  }

  /** 探测单个实例；同一实例已有在途探测时直接复用同一个 Promise，避免连点重复发请求。 */
  probe(id: string): Promise<ActiveProbeResult> {
    const existing = this.inFlight.get(id)
    if (existing) return existing
    let run: Promise<ActiveProbeResult>
    run = this.runOne(id).finally(() => {
      if (this.inFlight.get(id) === run) this.inFlight.delete(id)
    })
    this.inFlight.set(id, run)
    return run
  }

  /** 按输入顺序返回结果；同时最多跑 concurrency 个探测。 */
  async probeMany(ids: readonly string[]): Promise<ActiveProbeResult[]> {
    const list = [...ids]
    if (list.length === 0) return []
    const results: ActiveProbeResult[] = new Array(list.length)
    const concurrency = Math.max(1, Math.min(this.opts.concurrency ?? ACTIVE_PROBE_CONCURRENCY, list.length))
    let next = 0
    const worker = async () => {
      for (;;) {
        const index = next++
        if (index >= list.length) return
        results[index] = await this.probe(list[index])
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    return results
  }

  private async runOne(id: string): Promise<ActiveProbeResult> {
    const startedAt = this.now()
    const base = { id, at: startedAt, model: ACTIVE_PROBE_MODEL, httpStatus: null as number | null, latencyMs: null as number | null }
    const config = this.opts.configs().find((entry) => entry.id === id)
    if (!config) return this.remember({ ...base, outcome: "skipped", reason: "not_configured" })
    if (!config.enabled) return this.remember({ ...base, outcome: "skipped", reason: "disabled" })
    const apiKey = config.apiKey.trim()
    if (!apiKey) return this.remember({ ...base, outcome: "skipped", reason: "missing_key" })

    const request = buildProbeRequest({
      endpoint: config.endpoint,
      key: apiKey,
      model: ACTIVE_PROBE_MODEL,
      maxTokens: PROBE_MAX_TOKENS,
    })
    const controller = new AbortController()
    const timeoutMs = this.opts.timeoutMs ?? PROBE_TIMEOUT_MS
    const timer = setTimeout(() => controller.abort(new Error("active_probe_timeout")), timeoutMs)
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(request.url, { ...request.init, signal: controller.signal })
      const bodyText = await readBoundedText(res, ACTIVE_PROBE_MAX_BODY_BYTES)
      const contentType = res.headers?.get?.("content-type") ?? ""
      const verdict = classifyActiveProbeResponse(res.status, contentType, bodyText)
      return this.remember({
        ...base,
        at: this.now(),
        outcome: verdict.outcome,
        httpStatus: res.status,
        latencyMs: Math.max(0, this.now() - startedAt),
        reason: verdict.reason,
      })
    } catch {
      const timedOut = controller.signal.aborted
      return this.remember({
        ...base,
        at: this.now(),
        outcome: timedOut ? "timeout" : "failed",
        latencyMs: Math.max(0, this.now() - startedAt),
        reason: timedOut ? "timeout" : "transport_error",
      })
    } finally {
      clearTimeout(timer)
    }
  }
}
