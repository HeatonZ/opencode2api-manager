export type FailureClass = "healthy" | "transport" | "http_5xx" | "auth" | "rate_limit" | "quota" | "client"

export interface CheckOutcome {
  at: number
  status: "healthy" | "unhealthy" | "unchecked"
  failureClass?: FailureClass
  httpStatus?: number
  latencyMs?: number
  message?: string
  error?: string
  source?: "real" | "demo"
  simulated?: boolean
}

export interface InstancePolicyState {
  autoRestart: boolean
  disabled: boolean
  failures: number
  restarts: number[]
  nextCheckAt: number
  lastRestartAt: number | null
  lastOutcome: FailureClass | null
  lastCheckAt: number | null
  lastHealth: "unchecked" | "healthy" | "unhealthy"
  lastError: string | null
  lastHttpStatus: number | null
  lastCheckSource: "real" | "demo" | null
}

export interface RecoveryPolicyConfig {
  globalAutoRestart: boolean
  failureThreshold: number
  maxRestartsPerWindow: number
  windowMs: number
  backoffBaseMs: number
  backoffMaxMs: number
  restartWaitMs: number
  restartTimeoutMs: number
}

export const DEFAULT_POLICY_CONFIG: RecoveryPolicyConfig = {
  globalAutoRestart: false,
  failureThreshold: 3,
  maxRestartsPerWindow: 3,
  windowMs: 60 * 60 * 1000,
  backoffBaseMs: 60 * 1000,
  backoffMaxMs: 30 * 60 * 1000,
  restartWaitMs: 30 * 1000,
  restartTimeoutMs: 30 * 1000,
}

export interface RestartContext {
  signal: AbortSignal
  timeoutMs: number
}

export interface RestartResult {
  ok: boolean
  simulated?: boolean
  message?: string
}

export interface RemoteDriver {
  readonly available: boolean
  readonly kind: string
  readonly reason?: string
  allowsAuto(instanceId: string): { allowed: boolean; reason?: string }
  allowsManual(instanceId: string): { allowed: boolean; reason?: string }
  restart(instanceId: string, ctx: RestartContext): Promise<RestartResult>
}

export interface AuditEvent {
  level?: "info" | "warn" | "error"
  event: string
  instanceId?: string
  message: string
  details?: Record<string, unknown>
}

export interface PolicyDecision {
  restarted: boolean
  reason: string
  restartAttempted?: boolean
  simulated?: boolean
  nextCheckAt?: number
  failures?: number
  attempts?: number
}

/**
 * 从上游错误体里读出比 HTTP 状态码更细的原因：
 * - quota：额度用完（insufficient_quota、FreeUsageLimitError、free usage limit 等）
 * - client_rejected：客户端形状/指纹被拒（403/429 FreeTierError、只允许在 OpenCode 内使用等），
 *   不是凭据失效，也不代表额度用完
 * 没有可辨认信号时返回 null。
 */
export function classifyErrorBody(rawBody: unknown): "quota" | "client_rejected" | null {
  const body = String(rawBody || "").toLowerCase()
  if (/insufficient[_-]?quota|quota|exceeded your current quota|free[ _-]?usage[ _-]?limit|freeusagelimiterror|usage[ _-]?limit/.test(body)) {
    return "quota"
  }
  if (/freetiererror|from within opencode|official (?:opencode )?client|client (?:fingerprint|rejected)|unsupported client/.test(body)) {
    return "client_rejected"
  }
  return null
}

export function classifyFailure(input: { kind: "healthy" | "transport" | "http"; status?: number; body?: string }): FailureClass {
  if (input.kind === "healthy") return "healthy"
  if (input.kind === "transport") return "transport"
  const status = Number(input.status)
  const detail = classifyErrorBody(input.body)
  const quota = detail === "quota"
  if (status === 401) return "auth"
  if (status === 402) return "quota"
  // 同样是 403：普通 403 仍按鉴权失败处理；带 FreeTierError/指纹被拒信号的是客户端被拒，不是 key 失效。
  if (status === 403) return detail === "client_rejected" ? "client" : "auth"
  if (status === 429) {
    if (quota) return "quota"
    if (detail === "client_rejected") return "client"
    return "rate_limit"
  }
  if (quota) return "quota"
  if (status >= 500 && status <= 599) return "http_5xx"
  if (status >= 200 && status <= 299) return "healthy"
  return "client"
}

export function isRetryable(failureClass: FailureClass): boolean {
  return failureClass === "transport" || failureClass === "http_5xx"
}

export class RecoveryPolicy {
  private readonly config: RecoveryPolicyConfig
  private readonly driver: RemoteDriver
  private readonly now: () => number
  private readonly onAudit?: (event: AuditEvent) => void
  private readonly inFlight = new Set<string>()

  constructor(
    config: Partial<RecoveryPolicyConfig>,
    deps: { driver: RemoteDriver; now?: () => number; onAudit?: (event: AuditEvent) => void },
  ) {
    this.config = { ...DEFAULT_POLICY_CONFIG, ...config }
    this.driver = deps.driver
    this.now = deps.now ?? (() => Date.now())
    this.onAudit = deps.onAudit
  }

  setGlobalAutoRestart(enabled: boolean): void {
    this.config.globalAutoRestart = enabled
  }

  private audit(event: AuditEvent): void {
    this.onAudit?.(event)
  }

  private pruneRestarts(state: InstancePolicyState, now: number): void {
    const cutoff = now - this.config.windowMs
    state.restarts = state.restarts.filter((t) => t > cutoff)
  }

  private backoffFor(previousRestarts: number): number {
    if (previousRestarts <= 0) return 0
    const exp = Math.min(this.config.backoffMaxMs, this.config.backoffBaseMs * 2 ** (previousRestarts - 1))
    return Math.max(0, exp)
  }

  async recordOutcome(instanceId: string, state: InstancePolicyState, outcome: CheckOutcome): Promise<PolicyDecision> {
    const now = this.now()
    if (outcome.status === "unchecked") {
      state.lastError = outcome.error || outcome.message || "unchecked"
      state.lastCheckSource = outcome.source ?? state.lastCheckSource
      return { restarted: false, reason: outcome.error || "unchecked", failures: state.failures }
    }

    const previousFailures = state.failures
    state.lastCheckAt = outcome.at || now
    state.lastHealth = outcome.status
    state.lastHttpStatus = outcome.httpStatus ?? null
    state.lastError = outcome.status === "healthy" ? null : outcome.message || outcome.error || null
    state.lastCheckSource = outcome.source ?? state.lastCheckSource

    if (outcome.status === "healthy") {
      state.failures = 0
      state.lastOutcome = "healthy"
      if (previousFailures > 0) {
        this.audit({
          level: "info",
          event: "health_recovered",
          instanceId,
          message: `健康恢复，已清零连续失败计数（此前 ${previousFailures} 次）`,
          details: { previousFailures },
        })
      }
      return { restarted: false, reason: "healthy", failures: 0 }
    }

    const failureClass = outcome.failureClass ?? "client"
    state.lastOutcome = failureClass
    if (!isRetryable(failureClass)) {
      state.failures = 0
      this.audit({
        level: "warn",
        event: "non_retryable_failure",
        instanceId,
        message: `不可重试故障 ${failureClass}${outcome.httpStatus ? ` (HTTP ${outcome.httpStatus})` : ""}，不触发自动重启`,
        details: { failureClass, httpStatus: outcome.httpStatus ?? null },
      })
      return { restarted: false, reason: `non_retryable:${failureClass}`, failures: 0 }
    }

    state.failures = previousFailures + 1
    this.audit({
      level: "warn",
      event: "retryable_failure",
      instanceId,
      message: `可重试故障 ${failureClass}，连续失败 ${state.failures}/${this.config.failureThreshold}`,
      details: { failureClass, failures: state.failures, threshold: this.config.failureThreshold },
    })

    if (state.disabled) {
      return { restarted: false, reason: "instance_disabled", failures: state.failures }
    }
    if (state.failures < this.config.failureThreshold) {
      return { restarted: false, reason: "threshold_not_reached", failures: state.failures }
    }
    return this.maybeAutoRestart(instanceId, state, now)
  }

  private async maybeAutoRestart(instanceId: string, state: InstancePolicyState, now: number): Promise<PolicyDecision> {
    if (now < state.nextCheckAt) {
      return { restarted: false, reason: "wait_after_restart", nextCheckAt: state.nextCheckAt, failures: state.failures }
    }
    if (!this.config.globalAutoRestart || !state.autoRestart) {
      return { restarted: false, reason: "auto_restart_disabled", failures: state.failures }
    }
    if (state.disabled) {
      return { restarted: false, reason: "instance_disabled", failures: state.failures }
    }
    if (!this.driver.available) {
      return { restarted: false, reason: "driver_unavailable", failures: state.failures }
    }
    const allowed = this.driver.allowsAuto(instanceId)
    if (!allowed.allowed) {
      return { restarted: false, reason: allowed.reason || "auto_not_allowed", failures: state.failures }
    }
    this.pruneRestarts(state, now)
    if (state.restarts.length >= this.config.maxRestartsPerWindow) {
      return { restarted: false, reason: "restart_cap_reached", failures: state.failures }
    }
    const backoff = this.backoffFor(state.restarts.length)
    if (backoff > 0 && state.lastRestartAt !== null && now < state.lastRestartAt + backoff) {
      state.nextCheckAt = state.lastRestartAt + backoff
      return { restarted: false, reason: "backoff_wait", nextCheckAt: state.nextCheckAt, failures: state.failures }
    }
    if (this.inFlight.has(instanceId)) {
      return { restarted: false, reason: "concurrent_restart", failures: state.failures }
    }
    return this.attemptRestart(instanceId, state, now, false)
  }

  async manualRestart(instanceId: string, state: InstancePolicyState, opts: { confirm: string; reason?: string }): Promise<PolicyDecision> {
    if (opts.confirm !== instanceId) {
      return { restarted: false, reason: "confirmation_required" }
    }
    if (state.disabled) {
      return { restarted: false, reason: "instance_disabled" }
    }
    if (!this.driver.available) {
      return { restarted: false, reason: "driver_unavailable" }
    }
    const allowed = this.driver.allowsManual(instanceId)
    if (!allowed.allowed) {
      return { restarted: false, reason: allowed.reason || "manual_not_allowed" }
    }
    if (this.inFlight.has(instanceId)) {
      return { restarted: false, reason: "concurrent_restart" }
    }
    const now = this.now()
    this.pruneRestarts(state, now)
    if (now < state.nextCheckAt) return { restarted: false, reason: "wait_after_restart" }
    if (state.restarts.length >= this.config.maxRestartsPerWindow) return { restarted: false, reason: "restart_cap_reached" }
    return this.attemptRestart(instanceId, state, now, true, opts.reason)
  }

  private async attemptRestart(instanceId: string, state: InstancePolicyState, now: number, manual: boolean, reason?: string): Promise<PolicyDecision> {
    this.inFlight.add(instanceId)
    state.restarts.push(now)
    this.pruneRestarts(state, now)
    this.audit({
      level: "warn",
      event: manual ? "manual_restart_started" : "auto_restart_started",
      instanceId,
      message: manual ? `手动重启开始${reason ? `：${reason}` : ""}` : "自动重启开始（连续可重试故障达到阈值）",
      details: { manual, reason: reason ?? null, simulated: this.driver.kind === "demo" },
    })
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let work: Promise<RestartResult> | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("restart_timeout"))
          reject(new Error("restart_timeout"))
        }, Math.max(1, this.config.restartTimeoutMs))
      })
      work = Promise.resolve().then(() => this.driver.restart(instanceId, { signal: controller.signal, timeoutMs: this.config.restartTimeoutMs }))
      void work.then(() => { settled = true; this.inFlight.delete(instanceId) }, () => { settled = true; this.inFlight.delete(instanceId) })
      const result = await Promise.race([work, timeout])
      if (!result || result.ok === false) {
        throw new Error(result?.message || "restart_failed")
      }
      state.failures = 0
      state.lastRestartAt = now
      state.nextCheckAt = now + this.config.restartWaitMs
      this.audit({
        level: "info",
        event: result.simulated ? "restart_simulated" : manual ? "manual_restart_succeeded" : "auto_restart_succeeded",
        instanceId,
        message: result.simulated ? "演示模式：模拟重启成功（未执行任何远端命令）" : "重启成功，等待冷却后再次检测",
        details: { manual, simulated: Boolean(result.simulated), nextCheckAt: state.nextCheckAt },
      })
      return {
        restarted: true,
        reason: manual ? "manual_restart" : "auto_restart",
        restartAttempted: true,
        simulated: Boolean(result.simulated),
        nextCheckAt: state.nextCheckAt,
        failures: 0,
        attempts: state.restarts.length,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const timedOut = message.includes("timeout")
      const delay = timedOut ? this.config.backoffBaseMs : this.backoffFor(state.restarts.length)
      state.nextCheckAt = now + Math.max(this.config.backoffBaseMs, delay)
      state.lastError = message
      this.audit({
        level: "error",
        event: timedOut ? "restart_timeout" : "restart_failed",
        instanceId,
        message: timedOut ? "重启超时，已中止并进入退避等待" : `重启失败：${message}`,
        details: { manual, timeout: timedOut, nextCheckAt: state.nextCheckAt },
      })
      return {
        restarted: false,
        reason: timedOut ? "restart_timeout" : `restart_failed:${message}`,
        restartAttempted: true,
        nextCheckAt: state.nextCheckAt,
        failures: state.failures,
        attempts: state.restarts.length,
      }
    } finally {
      if (timer) clearTimeout(timer)
      // Timeout does not prove an adapter stopped. Keep its lock until settlement.
      if (!work || settled) this.inFlight.delete(instanceId)
    }
  }
}
