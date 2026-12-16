import { getInstance, INSTANCE_IDS, providerInfo, REGISTRY, type HistoricalInstance } from "./registry"
import { DEFAULT_POLICY_CONFIG, RecoveryPolicy, type InstancePolicyState, type PolicyDecision, type RecoveryPolicyConfig, type RemoteDriver } from "./policy"
import type { ManagerStore } from "./store"
import type { Probe } from "./checker"
import type { RecoveryClient, RecoverySnapshot } from "./recovery"

export class ManagerError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message)
  }
}

export interface ManagerOptions {
  store: ManagerStore
  mode: "real" | "demo"
  probe: Probe
  driver: RemoteDriver
  recovery?: RecoveryClient
  now?: () => number
  policyConfig?: Partial<RecoveryPolicyConfig>
}

export interface ManagerView {
  mode: "real" | "demo"
  demo: boolean
  banner: string
  connected: boolean
  connectionNote: string
  driver: { available: boolean; kind: string; reason: string | null }
  globalAutoRestart: boolean
  policy: RecoveryPolicyConfig
  instances: Array<HistoricalInstance & InstancePolicyState & {
    autoRestartEffective: boolean
    autoBlockedReason: string | null
    controlAvailable: boolean
    driverAvailable: boolean
    driverReason: string | null
    simulated: boolean
  }>
  audit: ReturnType<ManagerStore["get"]>["audit"]
  lastCheckAllAt: number | null
  providers: ReturnType<typeof providerInfo>
  serverTime: number
  recovery?: RecoverySnapshot
}

export class Manager {
  private readonly store: ManagerStore
  private readonly mode: "real" | "demo"
  private readonly probe: Probe
  private readonly driver: RemoteDriver
  private readonly recovery: RecoveryClient
  private readonly now: () => number
  private readonly policyConfig: RecoveryPolicyConfig
  private readonly policy: RecoveryPolicy
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(opts: ManagerOptions) {
    this.store = opts.store
    this.mode = opts.mode
    this.probe = opts.probe
    this.driver = opts.driver
    this.now = opts.now ?? (() => Date.now())
    this.policyConfig = { ...DEFAULT_POLICY_CONFIG, ...(opts.policyConfig ?? {}) }
    this.policy = new RecoveryPolicy(this.policyConfig, {
      driver: this.driver,
      now: this.now,
      onAudit: (event) => this.store.audit(event),
    })
    this.recovery = opts.recovery ?? ({ read: async () => this.unconfiguredRecovery() } as RecoveryClient)
  }

  private unconfiguredRecovery(): RecoverySnapshot {
    return {
      connected: false,
      readOnly: true,
      live: false,
      state: "unconnected",
      observedActive: false,
      disclaimer: "未连接 recovery sidecar；observed-active 不是 live restingUntil。",
      endpoints: ["/status", "/healthz"],
      fetchedAt: this.now(),
    }
  }

  private async serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    const tail = run.catch(() => {})
    this.locks.set(id, tail)
    try {
      return await run
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id)
    }
  }

  private requireInstance(id: unknown): HistoricalInstance {
    if (typeof id !== "string") throw new ManagerError("invalid_instance", "实例 ID 必须是字符串", 400)
    const reg = getInstance(id)
    if (!reg) throw new ManagerError("unknown_instance", `未知实例：${id}`, 400)
    return reg
  }

  private syncGlobalFlag(): void {
    this.policyConfig.globalAutoRestart = this.store.get().globalAutoRestart
    this.policy.setGlobalAutoRestart(this.policyConfig.globalAutoRestart)
  }

  snapshotView(): ManagerView {
    const state = this.store.get()
    const instances = REGISTRY.map((reg) => {
      const s = state.instances[reg.id]
      const autoAllowed = this.driver.allowsAuto(reg.id)
      const manualAllowed = this.driver.allowsManual(reg.id)
      const autoBlockedReason = s.disabled
        ? "instance_disabled"
        : !state.globalAutoRestart
          ? "global_auto_restart_off"
          : !s.autoRestart
            ? "instance_auto_restart_off"
            : !this.driver.available
              ? "driver_unavailable"
              : !autoAllowed.allowed
                ? (autoAllowed.reason || "auto_not_allowed")
                : null
      return {
        ...reg,
        ...s,
        autoRestartEffective: autoBlockedReason === null,
        autoBlockedReason,
        controlAvailable: this.driver.available && manualAllowed.allowed && !s.disabled,
        driverAvailable: this.driver.available,
        driverReason: this.driver.reason ?? null,
        simulated: this.mode === "demo",
      }
    })
    const demo = this.mode === "demo"
    return {
      mode: this.mode,
      demo,
      banner: demo
        ? "演示模式：以下状态、检查与重启结果均为模拟数据，不代表任何真实实例健康，也未执行远端命令。"
        : this.probe.connected
          ? "真实模式：只读健康探针已启用（仅白名单实例）；远端控制驱动未启用，不会自动重启或修改任何服务。"
          : "真实模式：默认未连接、未检查；远端控制驱动未启用，不会自动重启或修改任何服务。",
      connected: this.probe.connected,
      connectionNote: demo
        ? "演示探针：不访问网络，不读取真实实例。"
        : this.probe.connected
          ? "真实探针已配置（仅允许白名单 URL）。"
          : "未连接：默认不探测网络，未检查的实例保持未检查，不编造健康。",
      driver: { available: this.driver.available, kind: this.driver.kind, reason: this.driver.reason ?? null },
      globalAutoRestart: state.globalAutoRestart,
      policy: { ...this.policyConfig, globalAutoRestart: state.globalAutoRestart },
      instances,
      audit: [...state.audit].reverse(),
      lastCheckAllAt: state.lastCheckAllAt,
      providers: providerInfo(),
      serverTime: this.now(),
    }
  }

  async stateWithRecovery(): Promise<ManagerView> {
    const base = this.snapshotView()
    const recovery = await this.recovery.read()
    return { ...base, recovery }
  }

  async getRecoveryStatus(): Promise<RecoverySnapshot> {
    return this.recovery.read()
  }

  async check(id: string): Promise<{ result: Record<string, unknown>; state: ManagerView }> {
    this.requireInstance(id)
    return this.serial(id, async () => {
      const reg = getInstance(id)!
      const state = this.store.get().instances[id]
      const now = this.now()
      if (now < state.nextCheckAt) {
        this.store.audit({
          level: "info",
          event: "check_deferred",
          instanceId: id,
          message: "重启后等待冷却，暂不检测",
          details: { nextCheckAt: state.nextCheckAt },
        })
        return {
          result: { status: "deferred", restarted: false, reason: "wait_after_restart", nextCheckAt: state.nextCheckAt },
          state: this.snapshotView(),
        }
      }
      const outcome = await this.probe.probe(id, reg.healthUrl)
      if (outcome.status === "unchecked") {
        const err = outcome.error || "not_connected"
        const changed = state.lastHealth !== "unchecked" || state.lastError !== err || state.lastCheckSource !== (outcome.source ?? null)
        state.lastHealth = "unchecked"
        state.lastCheckAt = null
        state.failures = 0
        state.lastError = err
        state.lastCheckSource = outcome.source ?? null
        if (changed) {
          this.store.audit({
            level: "info",
            event: "check_not_connected",
            instanceId: id,
            message: `未连接，未检查（${err}）`,
          })
          this.store.save()
        }
        return {
          result: { status: "unchecked", restarted: false, reason: outcome.error || "not_connected" },
          state: this.snapshotView(),
        }
      }
      this.syncGlobalFlag()
      const decision = await this.policy.recordOutcome(id, state, outcome)
      this.store.save()
      return { result: decision as unknown as Record<string, unknown>, state: this.snapshotView() }
    })
  }

  async checkAll(): Promise<{ results: Array<{ id: string; result: Record<string, unknown> }>; state: ManagerView }> {
    const results = await Promise.all(INSTANCE_IDS.map(async (id) => {
      const out = await this.check(id)
      return { id, result: out.result }
    }))
    this.store.update((s) => { s.lastCheckAllAt = this.now() })
    return { results, state: this.snapshotView() }
  }

  async manualRestart(id: string, opts: { confirm: string; reason?: string }): Promise<{ result: PolicyDecision; state: ManagerView }> {
    this.requireInstance(id)
    if (opts.confirm !== id) throw new ManagerError("confirmation_required", `需要输入实例 ID「${id}」确认手动重启`, 400)
    if (opts.reason !== undefined && (typeof opts.reason !== "string" || opts.reason.length > 200)) {
      throw new ManagerError("invalid_reason", "重启原因最多 200 字符", 400)
    }
    return this.serial(id, async () => {
      const state = this.store.get().instances[id]
      this.syncGlobalFlag()
      const decision = await this.policy.manualRestart(id, state, { confirm: opts.confirm, reason: opts.reason })
      this.store.save()
      if (!decision.restarted) {
        const r = decision.reason
        const code = r.startsWith("driver_unavailable")
          ? "driver_unavailable"
          : r.includes("instance_disabled")
            ? "instance_disabled"
            : r.includes("concurrent")
              ? "restart_in_progress"
              : r.includes("timeout")
                ? "restart_timeout"
                : r.includes("confirmation")
                  ? "confirmation_required"
                  : "restart_not_allowed"
        const status = code === "driver_unavailable" || code === "instance_disabled" || code === "restart_in_progress"
          ? 409
          : code === "restart_timeout"
            ? 504
            : 403
        throw new ManagerError(code, `无法重启 ${id}：${decision.reason}`, status)
      }
      return { result: decision, state: this.snapshotView() }
    })
  }

  setGlobalAuto(enabled: boolean): ManagerView {
    if (typeof enabled !== "boolean") throw new ManagerError("invalid_enabled", "enabled 必须是布尔值", 400)
    this.store.update((s) => {
      s.globalAutoRestart = enabled
      for (const inst of Object.values(s.instances)) inst.failures = 0
    })
    this.store.audit({
      level: "info",
      event: "global_auto_restart_changed",
      message: `全局自动重启开关：${enabled ? "开启" : "关闭"}`,
      details: { enabled },
    })
    return this.snapshotView()
  }

  setInstanceAuto(id: string, enabled: boolean): ManagerView {
    this.requireInstance(id)
    if (typeof enabled !== "boolean") throw new ManagerError("invalid_enabled", "enabled 必须是布尔值", 400)
    this.store.update((s) => {
      s.instances[id].autoRestart = enabled
      s.instances[id].failures = 0
    })
    this.store.audit({
      level: "info",
      event: "instance_auto_restart_changed",
      instanceId: id,
      message: `${id} 自动重启开关：${enabled ? "开启" : "关闭"}`,
      details: { enabled },
    })
    return this.snapshotView()
  }

  setInstanceDisabled(id: string, disabled: boolean): ManagerView {
    this.requireInstance(id)
    if (typeof disabled !== "boolean") throw new ManagerError("invalid_disabled", "disabled 必须是布尔值", 400)
    this.store.update((s) => {
      const inst = s.instances[id]
      inst.disabled = disabled
      if (disabled) {
        inst.failures = 0
        inst.nextCheckAt = 0
      }
    })
    this.store.audit({
      level: disabled ? "warn" : "info",
      event: disabled ? "instance_disabled" : "instance_enabled",
      instanceId: id,
      message: disabled ? `${id} 已人工停用：自动重启不会复活它` : `${id} 已重新启用`,
      details: { disabled },
    })
    return this.snapshotView()
  }
}
