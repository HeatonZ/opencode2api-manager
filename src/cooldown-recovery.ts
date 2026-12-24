/**
 * 冷却恢复探测：只读 Magpie 宿主的 trace，找出仍在冷却的 opencode2api 账号，
 * 用该实例自己的 endpoint + key 探测受影响模型，恢复后经宿主 unrest 精确解除。
 *
 * 这里只放纯函数与数据契约；发请求、定时器与安全约束在 cooldown-service.ts。
 * 关键不变量（来自旧 recovery sidecar 的线上实证）：
 * - rest key 逐字读取，绝不按实例名猜测或收窄；只从 allowlist 识别实例。
 * - 探测必须在受影响模型本身上成功才允许解除；替身模型证明不了额度恢复。
 * - 401 是凭据问题，不是限流；429 是限流；HTML/空响应不算恢复。
 */
import { classifyErrorBody } from "./policy"

/** 固定探测间隔：120 秒（用户指定）。 */
export const PROBE_INTERVAL_MS = 120_000
/** 每个探测最多生成的 token 数；用 8 而非 1，避免推理型模型拒绝过小上限。 */
export const PROBE_MAX_TOKENS = 8
/** 探测请求超时。 */
export const PROBE_TIMEOUT_MS = 30_000

export type ProbeOutcome = "recovered" | "rate_limited" | "unauthorized" | "failed"

export interface RestEntry {
  key: string
  model: string
  /**
   * 触发这次冷却的模型提示，只来自 tries[].model（429 当场失败的真实请求模型）。
   * 账号级 rest（key 无 /model）没有受影响模型时，用它来选探测模型；
   * order[].model 只是路由表槽位模型（同一账号会出现多个不同值），绝不当提示。
   * 拿不到就为空，调用方必须 fail-closed 跳过探测。
   */
  hintModel: string
  why: string
  by: string
  status: number
  untilMs: number
  routeTimeMs: number
  source: "try" | "route" | "order"
  /** 触发该 rest 的身份（tries[].id），用于后续成功事件匹配。 */
  id?: string
}

export interface ProbeRequest {
  url: string
  init: RequestInit
}

const PROVIDER = "opencode2api"
const VALID_IDS = new Set<string>([
  "my-1", "my-2", "my-3", "my-4",
  "oracle-1", "oracle-2", "nas-1", "nas-2",
  "mir-1", "mir-2", "mir-3", "mir-4", "mir-5", "mir-6", "mir-7", "mir-8",
])

/** rest key 的账号身份部分：去掉 /model 后缀，保留 <provider>@<user> 原样。 */
export function identityOf(restKey: string): string {
  if (typeof restKey !== "string") return ""
  const slash = restKey.indexOf("/")
  return slash === -1 ? restKey : restKey.slice(0, slash)
}

/** rest key 的模型部分（/model）；账号级 rest 返回空串。 */
function modelOf(restKey: string): string {
  const slash = restKey.indexOf("/")
  return slash === -1 ? "" : restKey.slice(slash + 1)
}

/**
 * 从 rest key 精确取出实例 ID：只接受 `opencode2api@<16个已知实例ID>`（可带 /model）。
 * 其余 provider 或未知实例一律返回 null，且从不改写 key。
 */
export function extractRestKey(restKey: string): string | null {
  if (typeof restKey !== "string" || restKey.length === 0) return null
  const base = identityOf(restKey)
  const at = base.indexOf("@")
  if (at <= 0) return null
  if (base.slice(0, at) !== PROVIDER) return null
  const id = base.slice(at + 1)
  return VALID_IDS.has(id) ? id : null
}

function toMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const n = Date.parse(value)
    if (Number.isFinite(n)) return n
  }
  return Number.NaN
}

/** 收集一条 route 里的所有 rest，并标注来源（try 是冷却起点；order 是到达时的全量路由表快照）。 */
function restsFromRoute(route: Record<string, unknown>): RestEntry[] {
  const out: RestEntry[] = []
  const routeTimeMs = toMs(route.time)
  const consider = (raw: unknown, source: RestEntry["source"], hintModel: string) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
    const r = raw as Record<string, unknown>
    const key = r.key
    if (typeof key !== "string" || !key) return
    const untilMs = toMs(r.until)
    if (!Number.isFinite(untilMs)) return
    const status = Number.isFinite(Number(r.status)) ? Number(r.status) : Number.NaN
    // The affected model is decided SOLELY by the rest KEY: a key without /model
    // is an ACCOUNT-level rest (any model can clear it), even if the try or rest
    // object carries a model label. Only a key that itself contains /model is a
    // per-model rest. The triggering model is kept separately as a hint from
    // tries only; order[].model is a routing-slot model, not a failure model.
    const model = modelOf(key)
    out.push({
      key,
      model,
      hintModel,
      why: typeof r.why === "string" ? r.why : "",
      by: typeof r.by === "string" ? r.by : "",
      status,
      untilMs,
      routeTimeMs: Number.isFinite(routeTimeMs) ? routeTimeMs : 0,
      source,
    })
  }
  if (Array.isArray(route.tries)) {
    for (const raw of route.tries) {
      if (!raw || typeof raw !== "object") continue
      const t = raw as Record<string, unknown>
      const hint = typeof t.model === "string" ? t.model.trim() : ""
      consider(t.rest, "try", hint)
    }
  }
  if (Array.isArray(route.order)) {
    for (const raw of route.order) {
      if (!raw || typeof raw !== "object") continue
      const w = raw as Record<string, unknown>
      consider(w.rest, "order", "")
    }
  }
  return out
}

/** 一条 route 里的成功事件：2xx 的 try，表示其身份已恢复。 */
function successesFromRoute(route: Record<string, unknown>): Array<{ id: string; timeMs: number; model: string }> {
  const out: Array<{ id: string; timeMs: number; model: string }> = []
  const timeMs = toMs(route.time)
  if (!Array.isArray(route.tries)) return out
  for (const raw of route.tries) {
    if (!raw || typeof raw !== "object") continue
    const t = raw as Record<string, unknown>
    const status = Number(t.status)
    if (Number.isFinite(status) && status >= 200 && status < 300 && typeof t.id === "string" && t.id) {
      // served is the model that actually answered; prefer it for per-model matching.
      const model = typeof t.served === "string" && t.served ? t.served : (typeof t.model === "string" ? t.model : "")
      out.push({ id: t.id, timeMs: Number.isFinite(timeMs) ? timeMs : 0, model })
    }
  }
  return out
}

/**
 * 从 trace 重建当前仍冷却的 opencode2api 条目。trace 是事件序列而非独立事实：
 * 一个 rest 是起点事件，只有更晚的成功或人工 lift 能取消。
 * rest 来源有两处，都要读：
 * - `tries[].rest`：429/5xx 失败当场留下的起点（只保留在很短的 trace 窗口内）。
 * - `order[].rest`：每条 route 携带的全量路由表快照（含所有账号的绝对 until）；
 *   2 小时的冷却会很快滚出 2 分钟窗口，只有这份快照还看得到它。
 * 只保留 allowlist 内、nowMs < until 的条目；读不到就返回空（fail closed，不编造）。
 */
export function reconstructCooling(
  trace: unknown,
  opts: { allowlist: Set<string>; nowMs: number },
): RestEntry[] {
  const { allowlist, nowMs } = opts
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) return []
  const t = trace as Record<string, unknown>
  if (!Array.isArray(t.routes)) return []

  type Event =
    | { type: "rest"; time: number; seq: number; entry: RestEntry }
    | { type: "success"; time: number; seq: number; success: { id: string; model: string } }
    | { type: "lift"; time: number; seq: number; key: string }

  const events: Event[] = []
  let seq = 0
  const routes = [...t.routes].sort((a, b) => toMs((a as Record<string, unknown>)?.time) - toMs((b as Record<string, unknown>)?.time))
  for (const raw of routes) {
    if (!raw || typeof raw !== "object") continue
    const route = raw as Record<string, unknown>
    for (const entry of restsFromRoute(route)) {
      if (entry.source === "try" || entry.source === "order") {
        events.push({ type: "rest", time: entry.routeTimeMs, seq: seq++, entry })
      }
    }
    for (const success of successesFromRoute(route)) {
      events.push({ type: "success", time: success.timeMs, seq: seq++, success })
    }
  }
  if (t.lifted && typeof t.lifted === "object" && !Array.isArray(t.lifted)) {
    for (const [key, when] of Object.entries(t.lifted as Record<string, unknown>)) {
      const ms = toMs(when)
      if (Number.isFinite(ms)) events.push({ type: "lift", time: ms, seq: seq++, key })
    }
  }
  events.sort((a, b) => (a.time - b.time) || (a.seq - b.seq))

  const current = new Map<string, RestEntry>()
  for (const ev of events) {
    if (ev.type === "rest") {
      const id = extractRestKey(ev.entry.key)
      if (!id || !allowlist.has(id)) continue
      const prev = current.get(ev.entry.key)
      // Same key: a taller until is a new generation and replaces the entry
      // (including its hint). An equal-until snapshot only fills a missing hint,
      // so a later order[] snapshot never clobbers the try-origin hint.
      if (!prev || ev.entry.untilMs > prev.untilMs) {
        current.set(ev.entry.key, ev.entry)
      } else if (ev.entry.untilMs === prev.untilMs && ev.entry.hintModel && !prev.hintModel) {
        current.set(ev.entry.key, { ...prev, hintModel: ev.entry.hintModel })
      }
    } else if (ev.type === "success") {
      const id = extractRestKey(ev.success.id)
      if (!id || !allowlist.has(id)) continue
      // Account-level rest (no /model) is cleared by any success on the identity.
      // A per-model rest is cleared ONLY by a success on that same model: a reply
      // from a different model proves nothing about the affected model's quota.
      for (const key of current.keys()) {
        if (identityOf(key) !== identityOf(ev.success.id)) continue
        const restModel = modelOf(key)
        if (restModel === "" || restModel === ev.success.model) current.delete(key)
      }
    } else {
      for (const key of current.keys()) {
        if (key === ev.key) current.delete(key)
      }
    }
  }

  const out: RestEntry[] = []
  for (const entry of current.values()) {
    if (!(nowMs < entry.untilMs)) continue
    out.push(entry)
  }
  return out
}

/** 构造对受影响模型的真实 chat completion 探测请求。 */
export function buildProbeRequest(opts: { endpoint: string; key: string; model: string; maxTokens?: number }): ProbeRequest {
  const maxTokens = opts.maxTokens ?? PROBE_MAX_TOKENS
  const url = `${opts.endpoint.replace(/\/+$/, "")}/chat/completions`
  const body = JSON.stringify({
    model: opts.model,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: maxTokens,
    stream: false,
  })
  return {
    url,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${opts.key}`,
      },
      body,
      redirect: "error",
    },
  }
}

function hasUsableContent(message: Record<string, unknown>, usage: Record<string, unknown>): boolean {
  const content = message?.content
  if (typeof content === "string" && content.trim() !== "") return true
  if (Array.isArray(content) && content.length > 0) return true
  const reasoning = message?.reasoning ?? message?.reasoning_content
  if (typeof reasoning === "string" && reasoning.trim() !== "") return true
  const details = usage?.completion_tokens_details
  if (details && typeof details === "object" && Number((details as Record<string, unknown>).reasoning_tokens) > 0) return true
  return false
}

/** 判定一次探测结果。只有 200 + 有效 completion 才算恢复。 */
export function classifyProbe(status: number, contentType: string, bodyText: string): {
  outcome: ProbeOutcome
  hasContent: boolean
  reason: string
} {
  if (status === 401) return { outcome: "unauthorized", hasContent: false, reason: "http_401" }
  if (status === 403 || status === 429) {
    // 同样是 429：额度用完和普通限流都不解除冷却，但 reason 要能区分；
    // 403/429 带 FreeTierError 等信号是客户端形状/指纹被拒，不是限流也不是凭据失效。
    const detail = classifyErrorBody(bodyText)
    if (detail === "quota") return { outcome: "rate_limited", hasContent: false, reason: "quota_exhausted" }
    if (detail === "client_rejected") return { outcome: "failed", hasContent: false, reason: "client_rejected" }
    if (status === 429) return { outcome: "rate_limited", hasContent: false, reason: "http_429" }
    return { outcome: "failed", hasContent: false, reason: "http_403" }
  }
  if (status !== 200) return { outcome: "failed", hasContent: false, reason: `http_${status}` }
  const text = (bodyText || "").trim()
  if (!text) return { outcome: "failed", hasContent: false, reason: "empty_body" }
  const ct = (contentType || "").toLowerCase()
  if (ct.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      try {
        const obj = JSON.parse(payload) as Record<string, unknown>
        const choices = obj.choices as Array<Record<string, unknown>> | undefined
        const msg = choices?.[0]?.message as Record<string, unknown> | undefined
        if (msg && hasUsableContent(msg, (obj.usage as Record<string, unknown>) ?? {})) {
          return { outcome: "recovered", hasContent: true, reason: "sse_content" }
        }
      } catch { /* keep scanning */ }
    }
    return { outcome: "failed", hasContent: false, reason: "sse_no_content" }
  }
  if (text.startsWith("<") || ct.includes("text/html")) return { outcome: "failed", hasContent: false, reason: "html" }
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(text) as Record<string, unknown>
  } catch {
    return { outcome: "failed", hasContent: false, reason: "not_json" }
  }
  const choices = obj.choices as Array<Record<string, unknown>> | undefined
  const msg = choices?.[0]?.message as Record<string, unknown> | undefined
  if (!msg || !hasUsableContent(msg, (obj.usage as Record<string, unknown>) ?? {})) {
    return { outcome: "failed", hasContent: false, reason: "no_content" }
  }
  return { outcome: "recovered", hasContent: true, reason: "json_content" }
}

/**
 * 是否允许用这次探测解除受影响 rest：
 * - 模型级 rest（affectedModel 非空）：只有探测模型精确一致才放行（替身证明不了额度）。
 * - 账号级 rest（affectedModel 为空）：任意模型的成功都能证明账号恢复，只要探测模型非空。
 * 探测模型为空永远不放行。
 */
export function isRecoverableByProbe(probeModel: string, affectedModel: string): boolean {
  if (!probeModel) return false
  if (!affectedModel) return true
  return probeModel === affectedModel
}
