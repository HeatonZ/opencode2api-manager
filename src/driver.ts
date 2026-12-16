import type { RemoteDriver, RestartContext, RestartResult } from "./policy"
import { getInstance } from "./registry"

export type DriverKind = "docker" | "windows-service"

export interface RegisteredTarget {
  instanceId: string
  hostGroup: "my" | "oracle" | "nas" | "mir"
  sshAlias: string
  driver: DriverKind
  targetId: string
  autoRestartAllowed: boolean
}

export interface DriverConfig {
  enabled: boolean
  sshAliases: string[]
  targets: RegisteredTarget[]
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
  targets: RegisteredTarget[]
}

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const HOST_GROUPS = new Set(["my", "oracle", "nas", "mir"])
const DRIVERS = new Set(["docker", "windows-service"])

export function validateDriverConfig(config: DriverConfig): ValidationResult {
  const errors: string[] = []
  const aliases = Array.isArray(config?.sshAliases) ? config.sshAliases : []
  const aliasSet = new Set<string>()
  for (const alias of aliases) {
    if (typeof alias !== "string" || !ALIAS_RE.test(alias)) {
      errors.push(`invalid_ssh_alias:${String(alias)}`)
      continue
    }
    if (aliasSet.has(alias)) errors.push(`duplicate_ssh_alias:${alias}`)
    aliasSet.add(alias)
  }
  const targets = Array.isArray(config?.targets) ? config.targets : []
  const seenInstances = new Set<string>()
  for (const target of targets) {
    const prefix = `target:${target?.instanceId || "?"}`
    if (!target || typeof target !== "object") {
      errors.push(`${prefix}:invalid_target`)
      continue
    }
    if (!ID_RE.test(String(target.instanceId || ""))) errors.push(`${prefix}:invalid_instance_id`)
    const registered = getInstance(target.instanceId)
    if (!registered || registered.hostGroup !== target.hostGroup) errors.push(`${prefix}:instance_not_registered`)
    if (seenInstances.has(target.instanceId)) errors.push(`${prefix}:duplicate_instance_id`)
    seenInstances.add(target.instanceId)
    if (!HOST_GROUPS.has(target.hostGroup)) errors.push(`${prefix}:invalid_host_group`)
    if (!DRIVERS.has(target.driver)) errors.push(`${prefix}:invalid_driver`)
    if (!ALIAS_RE.test(String(target.sshAlias || "")) || !aliasSet.has(target.sshAlias)) {
      errors.push(`${prefix}:ssh_alias_not_registered`)
    }
    if (!ID_RE.test(String(target.targetId || ""))) errors.push(`${prefix}:invalid_target_id`)
    if (target.hostGroup === "mir" && target.driver === "windows-service" && target.autoRestartAllowed) {
      errors.push(`${prefix}:mir_windows_ownership_unverified`)
    }
    if (typeof target.autoRestartAllowed !== "boolean") errors.push(`${prefix}:auto_restart_flag_must_be_boolean`)
  }
  return { ok: errors.length === 0, errors, targets }
}

function validateTargetForArgv(target: RegisteredTarget, config: DriverConfig): void {
  const result = validateDriverConfig(config)
  if (!result.ok) throw new Error(`invalid_driver_config:${result.errors.join(",")}`)
  if (!config.targets.some((t) => t.instanceId === target.instanceId && t.hostGroup === target.hostGroup && t.driver === target.driver && t.autoRestartAllowed === target.autoRestartAllowed && t.sshAlias === target.sshAlias && t.targetId === target.targetId)) {
    throw new Error("target_not_registered")
  }
}

function sshPrefix(alias: string): string[] {
  return ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", alias]
}

export function buildRestartCommands(target: RegisteredTarget, config: DriverConfig): string[][] {
  validateTargetForArgv(target, config)
  const prefix = sshPrefix(target.sshAlias)
  if (target.driver === "docker") {
    return [[...prefix, "docker", "restart", target.targetId]]
  }
  return [
    [...prefix, "sc.exe", "stop", target.targetId],
    [...prefix, "sc.exe", "start", target.targetId],
  ]
}

export class DisabledRemoteDriver implements RemoteDriver {
  readonly available = false
  readonly kind = "disabled"
  readonly reason = "remote_control_disabled"

  allowsAuto(_instanceId: string): { allowed: boolean; reason?: string } {
    return { allowed: false, reason: "driver_unavailable" }
  }

  allowsManual(_instanceId: string): { allowed: boolean; reason?: string } {
    return { allowed: false, reason: "driver_unavailable" }
  }

  async restart(_instanceId: string, _ctx: RestartContext): Promise<RestartResult> {
    throw new Error("remote_control_disabled")
  }
}

export class DemoRemoteDriver implements RemoteDriver {
  readonly available = true
  readonly kind = "demo"
  readonly reason = "demo_simulated_driver"

  allowsAuto(instanceId: string): { allowed: boolean; reason?: string } {
    if (instanceId.startsWith("mir-")) {
      return { allowed: false, reason: "mir_windows_ownership_unverified" }
    }
    return { allowed: true }
  }

  allowsManual(): { allowed: boolean; reason?: string } {
    return { allowed: true }
  }

  async restart(_instanceId: string, ctx: RestartContext): Promise<RestartResult> {
    if (ctx.signal.aborted) throw new Error("restart_timeout")
    await Promise.resolve()
    return { ok: true, simulated: true, message: "演示模式：模拟重启成功（未执行任何远端命令）" }
  }
}

export function createRemoteDriver(config: DriverConfig): RemoteDriver {
  // Actual SSH execution is deliberately not shipped until the registered host
  // aliases, container/service ownership and remote commands are verified on-site.
  // The validated argv builder is provided for a future injectable adapter.
  void config
  return new DisabledRemoteDriver()
}
