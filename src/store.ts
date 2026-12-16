import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { INSTANCE_IDS } from "./registry"
import type { InstancePolicyState } from "./policy"

export interface AuditEntry {
  id: string
  at: number
  level: "info" | "warn" | "error"
  event: string
  instanceId?: string
  message: string
  details?: Record<string, unknown>
}

export interface ManagerState {
  version: 1
  globalAutoRestart: boolean
  instances: Record<string, InstancePolicyState>
  audit: AuditEntry[]
  lastCheckAllAt: number | null
}

export function defaultInstanceState(): InstancePolicyState {
  return {
    autoRestart: false,
    disabled: false,
    failures: 0,
    restarts: [],
    nextCheckAt: 0,
    lastRestartAt: null,
    lastOutcome: null,
    lastCheckAt: null,
    lastHealth: "unchecked",
    lastError: null,
    lastHttpStatus: null,
    lastCheckSource: null,
  }
}

function defaultState(): ManagerState {
  const instances: Record<string, InstancePolicyState> = {}
  for (const id of INSTANCE_IDS) instances[id] = defaultInstanceState()
  return { version: 1, globalAutoRestart: false, instances, audit: [], lastCheckAllAt: null }
}

export function sanitizeText(input: unknown): string {
  let s = String(input ?? "")
  s = s.replace(/[\r\n\t]+/g, " ")
  s = s.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@")
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
  s = s.replace(/((?:api[_-]?key|access[_-]?key|token|secret|password|authorization|key)\s*[:=]\s*)[^&\s,;}"']+/gi, "$1[REDACTED]")
  s = s.replace(/([?&](?:token|key|secret|password|api_key)=)[^&\s]+/gi, "$1[REDACTED]")
  if (s.length > 600) s = `${s.slice(0, 597)}...`
  return s
}

const SECRET_KEY_RE = /token|secret|password|authorization|api[_-]?key|^key$|credential/i

export function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]"
  if (value === null || value === undefined) return value
  if (typeof value === "string") return sanitizeText(value)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => sanitizeDetails(v, depth + 1))
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : sanitizeDetails(v, depth + 1)
    }
    return out
  }
  return sanitizeText(String(value))
}

function normalizeInstance(raw: unknown): InstancePolicyState {
  const d = defaultInstanceState()
  if (!raw || typeof raw !== "object") return d
  const r = raw as Record<string, unknown>
  return {
    autoRestart: r.autoRestart === true,
    disabled: r.disabled === true,
    failures: Number.isFinite(Number(r.failures)) ? Math.max(0, Math.trunc(Number(r.failures))) : 0,
    restarts: Array.isArray(r.restarts) ? r.restarts.filter((n) => Number.isFinite(Number(n))).map(Number).slice(-100) : [],
    nextCheckAt: Number.isFinite(Number(r.nextCheckAt)) ? Number(r.nextCheckAt) : 0,
    lastRestartAt: Number.isFinite(Number(r.lastRestartAt)) ? Number(r.lastRestartAt) : null,
    lastOutcome: typeof r.lastOutcome === "string" ? (r.lastOutcome as InstancePolicyState["lastOutcome"]) : null,
    lastCheckAt: Number.isFinite(Number(r.lastCheckAt)) ? Number(r.lastCheckAt) : null,
    lastHealth: r.lastHealth === "healthy" || r.lastHealth === "unhealthy" ? r.lastHealth : "unchecked",
    lastError: typeof r.lastError === "string" ? sanitizeText(r.lastError) : null,
    lastHttpStatus: Number.isFinite(Number(r.lastHttpStatus)) ? Number(r.lastHttpStatus) : null,
    lastCheckSource: r.lastCheckSource === "real" || r.lastCheckSource === "demo" ? r.lastCheckSource : null,
  }
}

export class ManagerStore {
  private state: ManagerState
  private readonly filePath: string | null
  private readonly now: () => number

  constructor(opts: { path?: string | null; now?: () => number } = {}) {
    this.filePath = opts.path ?? null
    this.now = opts.now ?? (() => Date.now())
    this.state = this.load()
  }

  private load(): ManagerState {
    if (!this.filePath || !fs.existsSync(this.filePath)) return defaultState()
    const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_state_file")
    const raw = parsed as Record<string, unknown>
    const state = defaultState()
    state.globalAutoRestart = raw.globalAutoRestart === true
    state.lastCheckAllAt = Number.isFinite(Number(raw.lastCheckAllAt)) ? Number(raw.lastCheckAllAt) : null
    if (raw.instances && typeof raw.instances === "object") {
      const saved = raw.instances as Record<string, unknown>
      for (const id of INSTANCE_IDS) {
        const inst = normalizeInstance(saved[id])
        // Retain preferences and restart budget, never replay stale health/streak.
        inst.failures = 0
        inst.lastHealth = "unchecked"
        inst.lastCheckAt = null
        inst.lastCheckSource = null
        inst.lastOutcome = null
        inst.lastError = null
        state.instances[id] = inst
      }
    }
    if (Array.isArray(raw.audit)) {
      state.audit = raw.audit.slice(-500).map((a) => {
        const r = (a && typeof a === "object" ? a : {}) as Record<string, unknown>
        return {
          id: typeof r.id === "string" ? r.id : crypto.randomUUID(),
          at: Number.isFinite(Number(r.at)) ? Number(r.at) : this.now(),
          level: r.level === "warn" || r.level === "error" ? r.level : "info",
          event: sanitizeText(r.event),
          instanceId: typeof r.instanceId === "string" ? r.instanceId : undefined,
          message: sanitizeText(r.message),
          details: r.details && typeof r.details === "object" ? sanitizeDetails(r.details) as Record<string, unknown> : undefined,
        }
      })
    }
    return state
  }

  get(): ManagerState {
    return this.state
  }

  save(): void {
    if (!this.filePath) return
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    for (const inst of Object.values(this.state.instances)) {
      if (inst.lastError) inst.lastError = sanitizeText(inst.lastError)
    }
    const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8")
      fs.renameSync(tmp, this.filePath)
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }) } catch {}
      throw err
    }
  }

  update(mutator: (state: ManagerState) => void): ManagerState {
    mutator(this.state)
    this.save()
    return this.state
  }

  audit(event: {
    level?: "info" | "warn" | "error"
    event: string
    instanceId?: string
    message: string
    details?: Record<string, unknown>
  }): void {
    const entry: AuditEntry = {
      id: crypto.randomUUID(),
      at: this.now(),
      level: event.level ?? "info",
      event: sanitizeText(event.event),
      instanceId: event.instanceId,
      message: sanitizeText(event.message),
      details: event.details ? sanitizeDetails(event.details) as Record<string, unknown> : undefined,
    }
    this.state.audit.push(entry)
    if (this.state.audit.length > 500) this.state.audit = this.state.audit.slice(-500)
    this.save()
  }
}
