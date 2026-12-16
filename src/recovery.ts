import { sanitizeDetails, sanitizeText } from "./store"

export interface RecoverySnapshot {
  connected: boolean
  readOnly: true
  live: false
  state: string
  observedActive: boolean
  disclaimer: string
  endpoints: string[]
  note?: string
  error?: string
  fetchedAt: number
  healthz?: Record<string, unknown> | null
  status?: Record<string, unknown> | null
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

function validateBaseUrl(raw: string): string {
  if (typeof raw !== "string" || /\s/.test(raw)) throw new Error("invalid_recovery_url")
  const u = new URL(raw)
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("invalid_recovery_url")
  if (!LOOPBACK.has(u.hostname)) throw new Error("recovery_url_must_be_loopback")
  if (u.username || u.password || u.search || u.hash) throw new Error("invalid_recovery_url")
  if (u.pathname !== "/" && u.pathname !== "") throw new Error("invalid_recovery_url")
  return `${u.protocol}//${u.host}`
}

export class RecoveryClient {
  private readonly baseUrl: string | null
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly now: () => number

  constructor(opts: { baseUrl?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number } = {}) {
    this.baseUrl = opts.baseUrl ? validateBaseUrl(opts.baseUrl) : null
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 3000
    this.now = opts.now ?? (() => Date.now())
  }

  private async fetchJson(pathname: string): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("recovery_timeout")), this.timeoutMs)
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json" },
      })
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
      const data = await res.json()
      if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "invalid_json" }
      return { ok: true, data: data as Record<string, unknown> }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, error: sanitizeText(message.includes("timeout") || message.includes("abort") ? "recovery_timeout" : message) }
    } finally {
      clearTimeout(timer)
    }
  }

  async read(): Promise<RecoverySnapshot> {
    const fetchedAt = this.now()
    if (!this.baseUrl) {
      return {
        connected: false,
        readOnly: true,
        live: false,
        state: "unconnected",
        observedActive: false,
        disclaimer: "未连接 recovery sidecar；默认只读且不探测。observed-active 也永远不是 live restingUntil。",
        endpoints: ["/status", "/healthz"],
        note: "默认未连接。配置 RECOVERY_URL 指向本机 loopback sidecar 后只读取 /status 与 /healthz。",
        fetchedAt,
      }
    }
    const [health, status] = await Promise.all([this.fetchJson("/healthz"), this.fetchJson("/status")])
    if (!status.ok || !status.data) {
      return {
        connected: false,
        readOnly: true,
        live: false,
        state: "unreachable",
        observedActive: false,
        disclaimer: "recovery sidecar 不可达；未读取到任何状态。",
        endpoints: ["/status", "/healthz"],
        error: status.error || "status_unavailable",
        fetchedAt,
      }
    }
    const rawState = typeof status.data.state === "string" ? status.data.state : "unknown"
    const rawDisclaimer = typeof status.data.disclaimer === "string"
      ? sanitizeText(status.data.disclaimer)
      : "sidecar 未提供 disclaimer；本页不将任何状态视为 live restingUntil。"
    const statusView: Record<string, unknown> = {}
    for (const key of [
      "mode", "state", "disclaimer", "startedAt", "observeWindowMs", "observeWindowOpen",
      "gatewayPid", "traceReady", "lastSuccessfulPollAt", "observationOnly", "observedOnlyCount",
      "lastPollAt", "pollAgeMs", "lastPollError", "cooling", "scheduled", "locked401", "credentials", "counters",
    ]) {
      if (key in status.data) statusView[key] = sanitizeDetails(status.data[key])
    }
    const healthView: Record<string, unknown> | null = health.ok && health.data ? {
      status: health.data.status,
      readOnly: health.data.readOnly,
      probe: health.data.probe,
      unrest: health.data.unrest,
      allowlist: sanitizeDetails(health.data.allowlist),
      lastPollAt: health.data.lastPollAt,
      pollAgeMs: health.data.pollAgeMs,
      lastPollError: typeof health.data.lastPollError === "string" ? sanitizeText(health.data.lastPollError) : health.data.lastPollError,
    } : null
    return {
      connected: true,
      readOnly: true,
      live: false,
      state: rawState,
      observedActive: rawState === "observed-active",
      disclaimer: rawDisclaimer,
      endpoints: ["/status", "/healthz"],
      fetchedAt,
      healthz: healthView,
      status: statusView,
    }
  }
}
