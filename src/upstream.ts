/**
 * 上游请求的共用规则：免费模型判定、Retry-After 上限与解析、请求头清理。
 * 这里只有纯函数，不保存任何实例凭据。
 */

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface ProviderAuth {
  type?: string
  /** Magpie 登录框里的本地占位 key（例如 `local`），绝不作为上游凭据。 */
  key?: string
  /** Magpie/OpenCode 原生账号元数据：登录 prompts 的输入，例如 `{ email: "my-1" }`。 */
  metadata?: Record<string, unknown>
  /** 宿主可能把 prompts 输入直接摊平到 auth 上；实例 ID 优先读这里。 */
  email?: string
}

export interface ProviderModel {
  id: string
  name: string
  api: { id: string; url: string; npm: string }
  [key: string]: unknown
}

const NUMBER = /^\d+(?:\.\d+)?$/
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/
const OBS_DATE = /^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }

/** 冷却/重试头的绝对上限：2 小时。 */
export const MAX_RETRY_AFTER_MS = 7_200_000
/** 上游未给出可用重试时间时明确写给 Magpie 的默认值：2 小时。 */
export const DEFAULT_RETRY_AFTER_MS = 7_200_000

function validObsoleteDate(value: string, timestamp: number): boolean {
  if (!Number.isFinite(timestamp)) return false
  const date = new Date(timestamp)
  const rfc850 = /^\w+, (\d{2})-([A-Za-z]{3})-(\d{2}) \d{2}:\d{2}:\d{2} GMT$/.exec(value)
  const asctime = rfc850 ? null : /^\w{3} ([A-Za-z]{3}) ([ \d]\d) \d{2}:\d{2}:\d{2} (\d{4})$/.exec(value)
  const month = MONTHS[(rfc850 ?? asctime)?.[rfc850 ? 2 : 1] ?? ""]
  if (month === undefined) return false
  const day = Number(rfc850 ? rfc850[1] : asctime![2].trim())
  const year = rfc850 ? 2000 + Number(rfc850[3]) : Number(asctime![3])
  return date.getUTCDate() === day && date.getUTCMonth() === month && date.getUTCFullYear() === year
}

function clampRetryMs(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null
  return Math.min(Math.trunc(value), MAX_RETRY_AFTER_MS)
}

/**
 * 把 Retry-After / Retry-After-Ms 解析成有上限的毫秒数；缺失或无法解析时返回 null。
 * 只接受秒数、HTTP-date 与两种废弃日期格式，与 capRetryHeaders 的判据一致。
 */
export function parseRetryAfterMs(headers: Headers, now = Date.now()): number | null {
  const rawMs = headers.get("retry-after-ms")
  if (rawMs !== null) {
    const value = rawMs.trim()
    if (NUMBER.test(value)) {
      const parsed = clampRetryMs(Number(value))
      if (parsed !== null) return parsed
    }
  }
  const raw = headers.get("retry-after")
  if (raw === null) return null
  const value = raw.trim()
  if (NUMBER.test(value)) return clampRetryMs(Number(value) * 1000)
  if (HTTP_DATE.test(value)) {
    const timestamp = Date.parse(value)
    if (Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === value) return clampRetryMs(timestamp - now)
    return null
  }
  if (OBS_DATE.test(value)) {
    const timestamp = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`)
    if (Number.isFinite(timestamp) && validObsoleteDate(value, timestamp)) return clampRetryMs(timestamp - now)
  }
  return null
}

function setDefaultRetryHeaders(headers: Headers): void {
  headers.set("retry-after", String(DEFAULT_RETRY_AFTER_MS / 1000))
  headers.set("retry-after-ms", String(DEFAULT_RETRY_AFTER_MS))
}

/** 按既有规则封顶重试头；返回是否改动过 header。 */
function capRetryHeaderValues(headers: Headers, now: number): boolean {
  let changed = false
  for (const [header, cap] of [["retry-after", 7200], ["retry-after-ms", 7200000]] as const) {
    const raw = headers.get(header)
    if (raw === null) continue
    const value = raw.trim()
    if (NUMBER.test(value)) {
      const n = Number(value)
      if (!Number.isFinite(n)) {
        headers.delete(header)
        changed = true
      } else if (n > cap) {
        headers.set(header, String(cap))
        changed = true
      }
    } else if (header === "retry-after" && (HTTP_DATE.test(value) || OBS_DATE.test(value))) {
      const timestamp = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`)
      const calendarValid = HTTP_DATE.test(value)
        ? new Date(timestamp).toUTCString() === value
        : OBS_DATE.test(value) && validObsoleteDate(value, timestamp)
      if (Number.isFinite(timestamp) && calendarValid && timestamp - now > cap * 1000) {
        headers.set(header, new Date(now + cap * 1000).toUTCString())
        changed = true
      }
    }
  }
  return changed
}

function isValidRetryHeader(header: string, raw: string | null, now: number): raw is string {
  if (raw === null) return false
  const value = raw.trim()
  // 溢出成 Infinity 的数值不是合法重试时长，不能复制给 Magpie。
  if (NUMBER.test(value) && !Number.isFinite(Number(value))) return false
  const singleHeader = new Headers()
  singleHeader.set(header, value)
  return parseRetryAfterMs(singleHeader, now) !== null
}

/** 只把网关错误转换为限流响应，保留上游头，由 capRetryHeaders 继续统一封顶。 */
function asRateLimit(response: Response): Response {
  return new Response(response.body, { status: 429, statusText: "Too Many Requests", headers: response.headers })
}

export function isFreeModel(model: { id?: unknown; cost?: unknown } | null | undefined): boolean {
  const id = typeof model?.id === "string" ? model.id.trim() : ""
  if (/(^|[^a-z])big[-\s]?pickle([^a-z]|$)/i.test(id)) return true
  const cost = model?.cost
  if (cost == null) return true
  if (typeof cost !== "object" || Array.isArray(cost)) return false
  return Object.values(cost as Record<string, unknown>).every((price) => {
    if (price === null || price === "") return true
    if (typeof price === "number") return Number.isFinite(price) && price === 0
    if (typeof price === "string") {
      const value = price.trim()
      return value !== "" && NUMBER.test(value) && Number(value) === 0
    }
    return false
  })
}

export function capRetryHeaders(response: Response, now = Date.now()): Response {
  const rateLimited = response.status === 502 || response.status === 504 ? asRateLimit(response) : response
  if (rateLimited.status !== 429) return rateLimited
  const headers = new Headers(rateLimited.headers)
  return capRetryHeaderValues(headers, now)
    ? new Response(rateLimited.body, { status: rateLimited.status, statusText: rateLimited.statusText, headers })
    : rateLimited
}

/**
 * 把上游错误响应替换成固定 JSON 错误：保留状态码（502/504 先转成 429），429 只保留可解析且封顶
 * 7200 秒的重试头；上游没给或值无效时明确写 7200 秒 / 7200000 毫秒，不依赖 Magpie 默认值。
 * 绝不透传上游 body 或其它 header（上游错误常回显提交的凭据）。调用方只给固定错误消息。
 */
export function redactUpstreamError(response: Response, message: string, now = Date.now()): Response {
  const capped = capRetryHeaders(response, now)
  const headers = new Headers({ "content-type": "application/json" })
  if (capped.status === 429) {
    let copied = false
    for (const header of ["retry-after", "retry-after-ms"]) {
      const raw = capped.headers.get(header)
      // 只复制可解析的重试头，避免把上游任意 header 内容当成 Retry-After 透传。
      if (isValidRetryHeader(header, raw, now)) {
        headers.set(header, raw.trim())
        copied = true
      }
    }
    if (!copied) setDefaultRetryHeaders(headers)
  }
  try {
    void capped.body?.cancel().catch(() => {})
  } catch {}
  return Response.json({ error: { message, type: "upstream_error" } }, { status: capped.status, headers })
}

const UPSTREAM_HEADER_BLOCKLIST = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
]

/**
 * 清除所有凭据头、Connection 点名的头与逐跳头，返回可直接用于上游的新 Headers。
 * 调用方随后只设置实例自己的 Bearer key。
 */
export function sanitizeUpstreamHeaders(source: Headers): Headers {
  const headers = new Headers(source)
  const nominated = headers.get("connection")?.split(",").map((value) => value.trim()) ?? []
  for (const name of [...nominated, ...UPSTREAM_HEADER_BLOCKLIST]) {
    if (name) headers.delete(name)
  }
  return headers
}
