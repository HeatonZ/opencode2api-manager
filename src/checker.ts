import { classifyFailure, type CheckOutcome, type FailureClass } from "./policy"

export interface Probe {
  readonly connected: boolean
  probe(instanceId: string, url: string): Promise<CheckOutcome>
}

function safeUrl(raw: string): URL | null {
  if (typeof raw !== "string" || raw.length > 2048 || /\s/.test(raw)) return null
  try {
    const u = new URL(raw)
    if (!["http:", "https:"].includes(u.protocol)) return null
    if (u.username || u.password || u.search || u.hash) return null
    return u
  } catch {
    return null
  }
}

export function validateProbeUrl(url: string, allowedUrls: string[]): boolean {
  const u = safeUrl(url)
  if (!u) return false
  if (!Array.isArray(allowedUrls) || !allowedUrls.includes(url)) return false
  return allowedUrls.every((a) => a !== url || safeUrl(a) !== null)
}

export function classifyHttpResult(status: number, body = "", at = Date.now()): CheckOutcome {
  const failureClass: FailureClass = classifyFailure({ kind: "http", status, body })
  return {
    at,
    status: failureClass === "healthy" ? "healthy" : "unhealthy",
    failureClass,
    httpStatus: status,
    message: failureClass === "healthy" ? undefined : `HTTP ${status}`,
    source: "real",
  }
}

const MAX_PROBE_BODY_BYTES = 2048

async function readBoundedBody(res: Response, maxBytes: number): Promise<string> {
  const body = res.body
  if (!body) return ""
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let cancelled = false
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(chunk)
      total += chunk.byteLength
      if (chunk.byteLength < value.byteLength || total >= maxBytes) {
        cancelled = true
        await reader.cancel().catch(() => {})
        break
      }
    }
  } finally {
    if (!cancelled) await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export class HttpProbe implements Probe {
  readonly connected = true
  private readonly allowedUrls: string[]
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(opts: { allowedUrls: string[]; fetchImpl?: typeof fetch; timeoutMs?: number }) {
    this.allowedUrls = opts.allowedUrls.filter((u) => safeUrl(u) !== null)
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 5000
  }

  async probe(_instanceId: string, url: string): Promise<CheckOutcome> {
    const at = Date.now()
    if (!validateProbeUrl(url, this.allowedUrls)) {
      return { at, status: "unchecked", error: "probe_url_not_allowed", source: "real" }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("probe_timeout")), this.timeoutMs)
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json" },
      })
      let body = ""
      if (res.status < 200 || res.status >= 300) {
        body = await readBoundedBody(res, MAX_PROBE_BODY_BYTES)
      } else {
        // A successful response needs no body; cancel without buffering it.
        await res.body?.cancel().catch(() => {})
      }
      const out = classifyHttpResult(res.status, body, at)
      out.source = "real"
      return out
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        at,
        status: "unhealthy",
        failureClass: "transport",
        message: message.includes("timeout") || message.includes("abort") ? "probe_timeout" : "transport_error",
        source: "real",
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

export class UnconnectedProbe implements Probe {
  readonly connected = false
  async probe(): Promise<CheckOutcome> {
    return { at: Date.now(), status: "unchecked", error: "not_connected", source: "real" }
  }
}

const DEMO_RESULTS: Record<string, { status: "healthy" | "unhealthy"; failureClass?: FailureClass; httpStatus?: number; message?: string }> = {
  "my-2": { status: "unhealthy", failureClass: "transport", message: "演示：模拟连接超时" },
  "my-4": { status: "unhealthy", failureClass: "auth", httpStatus: 401, message: "演示：模拟 HTTP 401" },
  "mir-3": { status: "unhealthy", failureClass: "rate_limit", httpStatus: 429, message: "演示：模拟 HTTP 429" },
  "oracle-2": { status: "unhealthy", failureClass: "http_5xx", httpStatus: 503, message: "演示：模拟 HTTP 503" },
}

export class DemoProbe implements Probe {
  readonly connected = false
  private readonly now: () => number

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => Date.now())
  }

  async probe(instanceId: string): Promise<CheckOutcome> {
    const row = DEMO_RESULTS[instanceId] ?? { status: "healthy" as const }
    return {
      at: this.now(),
      status: row.status,
      failureClass: row.failureClass ?? "healthy",
      httpStatus: row.httpStatus,
      message: row.message,
      source: "demo",
      simulated: true,
    }
  }
}
