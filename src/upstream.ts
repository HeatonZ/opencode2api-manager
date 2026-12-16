/**
 * 上游请求的共用规则：免费模型判定、Retry-After 上限与解析、请求头清理。
 * 这里只有纯函数，不保存任何实例凭据。
 */

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface ProviderAuth {
  type?: string
  key?: string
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

/** 冷却/重试头的绝对上限：1 小时。 */
export const MAX_RETRY_AFTER_MS = 3_600_000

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

function asRateLimit(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set("retry-after", "3600")
  headers.set("retry-after-ms", "3600000")
  return new Response(response.body, { status: 429, statusText: "Too Many Requests", headers })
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
  if (response.status === 502 || response.status === 504) return asRateLimit(response)
  if (response.status !== 429) return response
  const headers = new Headers(response.headers)
  let changed = false
  for (const [header, cap] of [["retry-after", 3600], ["retry-after-ms", 3600000]] as const) {
    const raw = headers.get(header)
    if (raw === null) continue
    const value = raw.trim()
    if (NUMBER.test(value)) {
      const n = Number(value)
      if (Number.isFinite(n) && n > cap) {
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
    ? new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    : response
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
