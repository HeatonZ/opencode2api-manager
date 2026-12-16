/**
 * 16 个 opencode2api 实例的聚合供应商配置：endpoint + 各自 API key + enabled。
 *
 * - 条目由 src/registry.ts 预置（id 是实例 ID，如 my-1），providerId 只作为记录保留；
 *   Magpie 里只有一个供应商 `opencode2api`，不再用 16 个 provider ID。
 * - 配置只写到 OPENCODE2API_MANAGER_PROVIDER_STATE 或 data/provider-config.json，
 *   不写进 manager-state.json，权限尽力 0600，写入是临时文件 + rename 的原子替换。
 * - 任何对外输出（HTTP、审计、错误）都只给脱敏视图，绝不返回完整 key。
 */
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { REGISTRY, REGISTRY_BY_ID } from "./registry"

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const PROVIDER_STATE_ENV = "OPENCODE2API_MANAGER_PROVIDER_STATE"

/**
 * Default path for the provider config.
 *
 * Installed under a node_modules tree (e.g. Magpie's
 * plugins/node_modules/<package>/src), the file goes to the config root outside
 * node_modules (e.g. /config/magpie/opencode2api-manager/provider-config.json
 * or /opt/magpie/opencode2api-manager/provider-config.json) so plugin
 * updates/reinstalls cannot wipe the 16 saved keys. Running from a checkout
 * keeps the old data/provider-config.json location.
 */
export function defaultProviderConfigPath(moduleDir: string = HERE): string {
  const parts = moduleDir.split(/[\\/]+/)
  const modulesIndex = parts.lastIndexOf("node_modules")
  if (modulesIndex > 0 && parts[modulesIndex + 1]) {
    const rootEnd = parts[modulesIndex - 1] === "plugins" ? modulesIndex - 1 : modulesIndex
    const configRoot = parts.slice(0, rootEnd).join(path.sep) || path.sep
    return path.join(configRoot, "opencode2api-manager", "provider-config.json")
  }
  return path.join(moduleDir, "..", "data", "provider-config.json")
}

/** Best-effort owner-only file permissions: POSIX 0600, Windows icacls ownership. */
function hardenFilePermissions(file: string): void {
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
  if (process.platform !== "win32") return
  try {
    const user = os.userInfo().username
    if (!user) return
    spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    })
  } catch {}
}

export const DEFAULT_PROVIDER_CONFIG_PATH = defaultProviderConfigPath()

const ENTRY_FIELDS = new Set(["id", "endpoint", "apiKey", "enabled"])
const PATCH_FIELDS = new Set(["id", "endpoint", "apiKey", "enabled", "clearKey"])

/** 校验失败时的错误；消息永远不包含 key 或带凭据的 URL。 */
export class ProviderConfigError extends Error {}

export interface ProviderConfigEntry {
  /** 实例 ID（registry 原始 ID，如 my-1）。 */
  id: string
  /** 历史 provider ID，只作记录；Magpie 不再用它注册供应商。 */
  providerId: string
  endpoint: string
  apiKey: string
  enabled: boolean
}

export interface RedactedProviderConfig {
  id: string
  providerId: string
  endpoint: string
  enabled: boolean
  hasKey: boolean
  /** key 长度 > 8 时仅后 4 位；≤ 8 时只给掩码；没有 key 时为空串。 */
  keyHint: string
}

export function defaultProviderConfigs(): ProviderConfigEntry[] {
  return REGISTRY.map((row) => ({
    id: row.id,
    providerId: row.providerId,
    endpoint: row.endpoint,
    apiKey: "",
    enabled: true,
  }))
}

/** 规范化 endpoint：只接受 HTTP(S)、无 userinfo/query/fragment，去掉尾部斜杠。 */
export function normalizeEndpoint(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ProviderConfigError("endpoint 必须是非空 URL")
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new ProviderConfigError("endpoint URL 无效")
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new ProviderConfigError("endpoint 必须是 HTTP(S)")
  if (url.username || url.password) throw new ProviderConfigError("endpoint 不允许包含 URL 凭据")
  if (url.search || url.hash) throw new ProviderConfigError("endpoint 不允许包含 query 或 fragment")
  url.pathname = url.pathname.replace(/\/+$/, "") || "/"
  if (url.pathname === "/") url.pathname = "/v1"
  return url.href.replace(/\/$/, "")
}

/**
 * 只回显后 4 位；key 长度 ≤ 8 时后 4 位就是大半个 key，因此只返回掩码本身。
 */
export function keyHintOf(apiKey: string): string {
  const key = apiKey.trim()
  if (!key) return ""
  return key.length > 8 ? `••••${key.slice(-4)}` : "••••"
}

export function redactProviderConfig(entry: ProviderConfigEntry): RedactedProviderConfig {
  return {
    id: entry.id,
    providerId: entry.providerId,
    endpoint: entry.endpoint,
    enabled: entry.enabled,
    hasKey: entry.apiKey !== "",
    keyHint: keyHintOf(entry.apiKey),
  }
}

/** 环境变量指定的持久化路径；未设置时用仓库 data/provider-config.json。 */
export function providerConfigPathFromEnv(env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env[PROVIDER_STATE_ENV]
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim()
  return DEFAULT_PROVIDER_CONFIG_PATH
}

export class ProviderConfigStore {
  private readonly filePath: string | null
  private current: ProviderConfigEntry[]
  private issues: string[]
  private stamp = ""

  constructor(opts: { path?: string | null } = {}) {
    this.filePath = opts.path ?? null
    this.current = defaultProviderConfigs()
    this.issues = []
    this.load()
  }

  private fileStamp(): string {
    if (!this.filePath) return ""
    try {
      const stat = fs.statSync(this.filePath)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return ""
    }
  }

  /** Reload when another process/instance saved the file since our last read. */
  private reloadIfChanged(): void {
    if (!this.filePath) return
    const stamp = this.fileStamp()
    if (stamp === this.stamp) return
    if (!stamp) {
      this.stamp = ""
      return
    }
    this.load()
  }

  /** 持久化文件路径；null 表示纯内存（演示模式）。 */
  get path(): string | null {
    return this.filePath
  }

  get persistent(): boolean {
    return this.filePath !== null
  }

  entries(): readonly ProviderConfigEntry[] {
    this.reloadIfChanged()
    return this.current
  }

  /** 读取时被拒绝的条目说明（已脱敏，可用于界面展示）。 */
  problems(): readonly string[] {
    this.reloadIfChanged()
    return this.issues
  }

  redacted(): RedactedProviderConfig[] {
    this.reloadIfChanged()
    return this.current.map(redactProviderConfig)
  }

  /** enabled 且有 key 的实例，按 registry 顺序。 */
  usable(): ProviderConfigEntry[] {
    this.reloadIfChanged()
    return this.current.filter((entry) => entry.enabled && entry.apiKey !== "")
  }

  private load(): void {
    this.current = defaultProviderConfigs()
    this.issues = []
    const stamp = this.fileStamp()
    this.stamp = stamp
    if (!this.filePath || !stamp) return
    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"))
    } catch {
      this.issues.push("配置文件无法解析为 JSON，已忽略并使用默认端点")
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.issues.push("配置文件根节点必须是对象，已忽略")
      return
    }
    const instances = (parsed as Record<string, unknown>).instances
    if (!Array.isArray(instances)) {
      this.issues.push("配置文件缺少 instances 数组，已忽略")
      return
    }
    const seen = new Set<string>()
    const byId = new Map(this.current.map((entry) => [entry.id, entry]))
    for (const [index, raw] of instances.entries()) {
      const where = `instances[${index}]`
      if (index >= REGISTRY.length) {
        this.issues.push(`${where}: 超过 16 条上限，已忽略`)
        continue
      }
      const entry = this.entryFromRaw(raw, where, seen)
      if (entry) byId.set(entry.id, entry)
    }
    this.current = REGISTRY.map((row) => byId.get(row.id) ?? {
      id: row.id,
      providerId: row.providerId,
      endpoint: row.endpoint,
      apiKey: "",
      enabled: true,
    })
  }

  private entryFromRaw(raw: unknown, where: string, seen: Set<string>): ProviderConfigEntry | null {
    const reject = (message: string): null => {
      this.issues.push(`${where}: ${message}`)
      return null
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("必须是对象")
    const record = raw as Record<string, unknown>
    if (Object.keys(record).some((key) => !ENTRY_FIELDS.has(key))) return reject("包含不支持的字段")
    if (typeof record.id !== "string" || !REGISTRY_BY_ID.has(record.id)) return reject("未知实例 ID")
    const id = record.id as string
    if (seen.has(id)) return reject("重复实例 ID")
    let endpoint: string
    try {
      endpoint = normalizeEndpoint(record.endpoint)
    } catch (err) {
      return reject(err instanceof ProviderConfigError ? err.message : "非法 endpoint")
    }
    if (record.apiKey !== undefined && typeof record.apiKey !== "string") return reject("apiKey 必须是字符串")
    const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : ""
    if (record.enabled !== undefined && typeof record.enabled !== "boolean") return reject("enabled 必须是布尔值")
    const enabled = record.enabled === undefined ? true : record.enabled
    seen.add(id)
    const row = REGISTRY_BY_ID.get(id)!
    return { id, providerId: row.providerId, endpoint, apiKey, enabled }
  }

  /**
   * 应用页面提交的补丁数组：`{ id, endpoint, apiKey?, enabled, clearKey? }`。
   * apiKey 缺省/空字符串表示保留原 key，clearKey 为 true 表示显式清空。
   * 任意条目非法时整体拒绝，不产生部分写入。
   */
  applyPatch(configs: unknown): RedactedProviderConfig[] {
    this.reloadIfChanged()
    if (!Array.isArray(configs)) throw new ProviderConfigError("configs 必须是数组")
    if (configs.length > REGISTRY.length) throw new ProviderConfigError("configs 最多 16 条")
    const next = this.current.map((entry) => ({ ...entry }))
    const indexById = new Map(next.map((entry, index) => [entry.id, index]))
    const seen = new Set<string>()
    for (const [index, raw] of configs.entries()) {
      const where = `configs[${index}]`
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ProviderConfigError(`${where}: 必须是对象`)
      const record = raw as Record<string, unknown>
      if (Object.keys(record).some((key) => !PATCH_FIELDS.has(key))) {
        throw new ProviderConfigError(`${where}: 只接受 id、endpoint、apiKey、enabled、clearKey`)
      }
      if (typeof record.id !== "string" || !REGISTRY_BY_ID.has(record.id)) {
        throw new ProviderConfigError(`${where}: 未知实例 ID`)
      }
      const id = record.id as string
      if (seen.has(id)) throw new ProviderConfigError(`${where}: 重复实例 ID`)
      seen.add(id)
      let endpoint: string
      try {
        endpoint = normalizeEndpoint(record.endpoint)
      } catch (err) {
        throw new ProviderConfigError(`${where}: ${err instanceof ProviderConfigError ? err.message : "非法 endpoint"}`)
      }
      if (typeof record.enabled !== "boolean") throw new ProviderConfigError(`${where}: enabled 必须是布尔值`)
      if (record.clearKey !== undefined && typeof record.clearKey !== "boolean") {
        throw new ProviderConfigError(`${where}: clearKey 必须是布尔值`)
      }
      if (record.apiKey !== undefined && typeof record.apiKey !== "string") {
        throw new ProviderConfigError(`${where}: apiKey 必须是字符串`)
      }
      const supplied = typeof record.apiKey === "string" ? record.apiKey.trim() : ""
      const target = next[indexById.get(id)!]
      if (record.clearKey === true) {
        if (supplied) throw new ProviderConfigError(`${where}: clearKey 与非空 apiKey 不能同时提供`)
        target.apiKey = ""
      } else if (supplied) {
        target.apiKey = supplied
      }
      target.endpoint = endpoint
      target.enabled = record.enabled
    }
    const previous = this.current
    this.current = next
    try {
      this.save()
    } catch (err) {
      this.current = previous
      throw err
    }
    this.issues = []
    return this.redacted()
  }

  private save(): void {
    if (!this.filePath) return
    const payload = {
      version: 1,
      instances: this.current.map(({ id, endpoint, apiKey, enabled }) => ({ id, endpoint, apiKey, enabled })),
    }
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
      try {
        const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8")
        const fd = fs.openSync(tmp, "w", 0o600)
        try {
          fs.writeFileSync(fd, bytes)
          try { fs.fsyncSync(fd) } catch {}
        } finally {
          fs.closeSync(fd)
        }
        hardenFilePermissions(tmp)
        fs.renameSync(tmp, this.filePath)
        hardenFilePermissions(this.filePath)
        this.stamp = this.fileStamp()
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }) } catch {}
        throw err
      }
    } catch {
      throw new Error("provider_config_write_failed")
    }
  }
}

let sharedStore: ProviderConfigStore | null = null

/** 页面服务与供应商 hooks 共享的配置存储（同一个 Magpie 宿主进程）。 */
export function sharedProviderConfigStore(): ProviderConfigStore {
  if (!sharedStore) sharedStore = new ProviderConfigStore({ path: providerConfigPathFromEnv() })
  return sharedStore
}

export function setSharedProviderConfigStore(store: ProviderConfigStore | null): void {
  sharedStore = store
}
