import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { lookup } from "node:dns/promises"
import { fileURLToPath } from "node:url"
import { Manager, ManagerError } from "./manager"
import { ManagerStore } from "./store"
import { DemoProbe, HttpProbe, UnconnectedProbe, type Probe } from "./checker"
import { DemoRemoteDriver, DisabledRemoteDriver } from "./driver"
import { RecoveryClient } from "./recovery"
import { getInstance, INSTANCE_IDS, REGISTRY } from "./registry"
import {
  ProviderConfigError,
  ProviderConfigStore,
  sharedProviderConfigStore,
} from "./provider-config"
import { sharedAggregateProvider } from "./providers"
import type { AggregateProvider } from "./aggregate-provider"
import type { RemoteDriver, RecoveryPolicyConfig } from "./policy"
import { CooldownService, type CooldownServiceOptions } from "./cooldown-service"
import { startCooldownLoop, type CooldownLoop } from "./cooldown-loop"
import { PROBE_INTERVAL_MS } from "./cooldown-recovery"
import {
  ACTIVE_PROBE_MODEL,
  ActiveProbeService,
  summarizeActiveProbe,
  type ActiveProbeServiceLike,
} from "./active-probe"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, "..", "ui")
const MAX_BODY = 16 * 1024

export interface StartOptions {
  port?: number
  token?: string
  storePath?: string | null
  demo?: boolean
  now?: () => number
  driver?: RemoteDriver
  probe?: Probe
  recoveryUrl?: string | null
  /** 只读探针白名单：只能填实例 ID（见 INSTANCE_IDS），未设置时读取 OPENCODE2API_MANAGER_PROBE_ALLOWLIST。 */
  probeAllowIds?: string[]
  /** 只读探针单次请求超时（毫秒），默认由 HttpProbe 决定。 */
  probeTimeoutMs?: number
  /** 未显式设白名单时，用它判断登记实例的主机名在本机是否可解析。 */
  resolveHost?: (hostname: string) => Promise<boolean>
  fetchImpl?: typeof fetch
  policyConfig?: Partial<RecoveryPolicyConfig>
  inspectionIntervalMs?: number
  /** 聚合供应商配置存储；真实模式默认读取 data/provider-config.json，演示模式只用内存。 */
  providerConfig?: ProviderConfigStore
  /** 配置保存后需要失效模型缓存的聚合器；默认是进程内共享的那个。 */
  aggregate?: AggregateProvider
  /** 健康总览的主动探测服务；真实模式未显式提供时按聚合配置自动构造，演示模式禁用。 */
  activeProbe?: ActiveProbeServiceLike
  /** 冷却恢复探测服务；真实模式未显式提供时自动按环境构造。演示模式强制关闭。 */
  cooldownService?: { runOnce(): Promise<unknown> }
  /** 显式关闭冷却恢复（真实模式默认开启）。 */
  cooldownEnabled?: boolean
  /** 宿主网关地址；默认 http://127.0.0.1:3425，可由 OPENCODE2API_MANAGER_GATEWAY_URL 覆盖。 */
  cooldownGatewayUrl?: string
  /** 探测间隔；固定 120 秒，测试可缩短。 */
  cooldownIntervalMs?: number
  /** 测试用：设为 false 保活事件循环；生产默认 unref。 */
  cooldownLoopUnref?: boolean
}

export interface RunningServer {
  server: { stop(closeActiveConnections?: boolean): void; port?: number }
  port: number
  token: string
  url: string
  manager: Manager
  stop(): Promise<void>
}

type JsonObject = Record<string, unknown>

function jsonResponse(status: number, data: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    },
  })
}

function errorResponse(status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): Response {
  return jsonResponse(status, { ok: false, error: { code, message } }, extraHeaders)
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

function hasOnlyKeys(obj: JsonObject, allowed: string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k))
}

const API_REQUEST_HEADERS = new Set(["x-manager-token", "content-type"])
const FRAME_ANCESTORS = "'self' http://wails.localhost"

function isJsonContentType(raw: string | null): boolean {
  if (!raw) return false
  const [essence, ...parameters] = raw.split(";")
  if ((essence || "").trim().toLowerCase() !== "application/json") return false
  return parameters.every((parameter) =>
    /^\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+\s*=\s*(?:"[^"]*"|[!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*$/.test(parameter),
  )
}

function preflightAllowed(req: Request): boolean {
  const method = (req.headers.get("access-control-request-method") || "").trim().toUpperCase()
  if (method !== "GET" && method !== "POST") return false
  const requested = req.headers.get("access-control-request-headers")
  if (requested === null) return true
  const names = requested.split(",").map((name) => name.trim().toLowerCase())
  return names.length > 0 && names.every((name) => name.length > 0 && API_REQUEST_HEADERS.has(name))
}

function defaultStatePath(mode: "real" | "demo"): string | null {
  if (mode === "demo") return null
  if (process.env.OPENCODE2API_MANAGER_STATE) return process.env.OPENCODE2API_MANAGER_STATE
  return path.join(HERE, "..", "data", "manager-state.json")
}

const PROBE_ALLOWLIST_ENV = "OPENCODE2API_MANAGER_PROBE_ALLOWLIST"

/** 逗号分隔的实例 ID 列表；解析结果仍是“候选 ID”，不是 URL。 */
function parseProbeAllowIds(raw: string | undefined): string[] {
  if (typeof raw !== "string") return []
  return raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
}

/**
 * 只把登记过的实例 ID 解析成 registry 里固定的 healthUrl。
 * 任何未知 ID、URL 形态的输入、其它主机名一律丢弃，白名单永远不可能来自调用方提供的 URL。
 */
function resolveProbeAllowUrls(ids: string[]): string[] {
  const urls: string[] = []
  for (const id of ids) {
    const reg = getInstance(id)
    if (!reg) continue
    if (!urls.includes(reg.healthUrl)) urls.push(reg.healthUrl)
  }
  return urls
}


/** 只读探针只打匿名 /healthz；DNS 不可解析的实例（如 NAS 内部主机名）自动跳过。 */
async function defaultResolveHost(hostname: string): Promise<boolean> {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true
  try { await lookup(host); return true } catch { return false }
}

async function resolvableProbeUrls(resolveHost: (hostname: string) => Promise<boolean>): Promise<string[]> {
  const checks = await Promise.all(REGISTRY.map(async (row) => {
    try { return (await resolveHost(new URL(row.healthUrl).hostname)) ? row.healthUrl : null } catch { return null }
  }))
  return checks.filter((url) => url !== null) as string[]
}
export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const requestedPort = opts.port ?? Number(process.env.OPENCODE2API_MANAGER_PORT || 14327)
  const demo = opts.demo ?? (process.env.OPENCODE2API_MANAGER_DEMO === "1")
  const mode = demo ? "demo" : "real"
  const token = opts.token ?? crypto.randomBytes(32).toString("hex")
  const now = opts.now ?? (() => Date.now())
  const store = new ManagerStore({ path: opts.storePath === undefined ? defaultStatePath(mode) : opts.storePath, now })
  // 演示模式用内存配置，绝不读取真实 provider-config.json（其中含实例 API key）。
  const providerConfig = opts.providerConfig
    ?? (demo ? new ProviderConfigStore({ path: null }) : sharedProviderConfigStore())
  const aggregate = opts.aggregate ?? sharedAggregateProvider()
  const driver = opts.driver ?? (demo ? new DemoRemoteDriver() : new DisabledRemoteDriver())
  const probeAllowIds = demo
    ? []
    : (opts.probeAllowIds !== undefined ? opts.probeAllowIds : parseProbeAllowIds(process.env[PROBE_ALLOWLIST_ENV]))
  const explicitAllowlist = opts.probeAllowIds !== undefined || process.env[PROBE_ALLOWLIST_ENV] !== undefined
  const probeAllowUrls = demo || (explicitAllowlist && probeAllowIds.length === 0)
    ? []
    : probeAllowIds.length > 0
      ? resolveProbeAllowUrls(probeAllowIds)
      : await resolvableProbeUrls(opts.resolveHost ?? defaultResolveHost)
  const probe = opts.probe ?? (demo
    ? new DemoProbe({ now })
    : probeAllowUrls.length > 0
      ? new HttpProbe({ allowedUrls: probeAllowUrls, fetchImpl: opts.fetchImpl, timeoutMs: opts.probeTimeoutMs })
      : new UnconnectedProbe())
  const recoveryUrl = demo ? null : (opts.recoveryUrl !== undefined ? opts.recoveryUrl : (process.env.RECOVERY_URL || null))
  let recovery: RecoveryClient
  try {
    recovery = new RecoveryClient({ baseUrl: recoveryUrl, fetchImpl: opts.fetchImpl, now })
  } catch {
    recovery = new RecoveryClient({ baseUrl: null, fetchImpl: opts.fetchImpl, now })
  }
  const manager = new Manager({ store, mode, probe, driver, recovery, now, policyConfig: opts.policyConfig })
  // 主动探测只由用户手动触发：真实模式按聚合配置的 endpoint + key 构造，演示模式禁用。
  const activeProbe: ActiveProbeServiceLike | null = demo
    ? null
    : (opts.activeProbe ?? new ActiveProbeService({
      configs: () => providerConfig.entries(),
      fetchImpl: opts.fetchImpl,
      now,
    }))
  const managerState = async () => {
    const base = await manager.stateWithRecovery()
    return activeProbe ? { ...base, activeProbe: activeProbe.latest() } : base
  }

  let boundPort = requestedPort
  let boundOrigin = `http://127.0.0.1:${requestedPort}`

  const allowedHosts = (): Set<string> => {
    const p = boundPort
    const hosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`])
    if (p === 80) {
      hosts.add("127.0.0.1")
      hosts.add("localhost")
      hosts.add("[::1]")
    }
    return hosts
  }

  const hostAllowed = (req: Request): boolean => {
    const host = (req.headers.get("host") || "").toLowerCase()
    return allowedHosts().has(host)
  }

  const originAllowed = (req: Request, origin: string | null): boolean => {
    if (!origin) return false
    const host = (req.headers.get("host") || "").toLowerCase()
    if (!allowedHosts().has(host)) return false
    const expected = `http://${host}`
    const requestUrlOrigin = new URL(req.url).origin.toLowerCase()
    const o = origin.toLowerCase()
    return o === expected && o === requestUrlOrigin
  }

  const tokenOk = (req: Request): boolean => {
    const supplied = req.headers.get("x-manager-token") || ""
    return supplied.length > 0 && safeEqual(supplied, token)
  }

  async function readJson(req: Request): Promise<JsonObject> {
    const text = await req.text()
    if (Buffer.byteLength(text, "utf8") > MAX_BODY) throw new ManagerError("body_too_large", "请求体过大", 413)
    if (!text.trim()) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new ManagerError("invalid_json", "JSON 格式无效", 400)
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ManagerError("invalid_json", "请求体必须是 JSON 对象", 400)
    }
    return parsed as JsonObject
  }

  function serveUiFile(filename: string, contentType: string): Response {
    const full = path.join(UI_DIR, filename)
    if (!fs.existsSync(full)) return errorResponse(404, "not_found", "资源不存在")
    return new Response(fs.readFileSync(full), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: requestedPort,
    maxRequestBodySize: MAX_BODY,
    idleTimeout: 60,
    async fetch(req: Request): Promise<Response> {
      let apiCors: Record<string, string> = {}
      try {
        if (!hostAllowed(req)) return errorResponse(403, "host_not_allowed", "Host 不受信任")
        const url = new URL(req.url)
        const pathname = url.pathname.replace(/\/+$/, "") || "/"
        const method = (req.method || "GET").toUpperCase()
        const requestOrigin = req.headers.get("origin")
        // Magpie 页面插件把页面放进 sandbox="allow-scripts" 的 iframe（不透明源）：
        // 页面自己的导航/静态资源与 fetch 都会带 Sec-Fetch-Site: cross-site，
        // fetch 还会带 Origin: null 并触发 CORS 预检。真实门槛是 X-Manager-Token。
        const nullOrigin = requestOrigin === "null"
        const isApi = pathname === "/api" || pathname.startsWith("/api/")
        // 只有 null Origin 的 API 响应带 CORS；HTML、静态资源与非 null 来源一律不发 ACAO。
        if (isApi && nullOrigin) apiCors = { "Access-Control-Allow-Origin": "null", "Vary": "Origin" }

        // 预检只对 /api/* 生效；裸 /api 不是可调用的 API 路径，走下面的 403。
        if (method === "OPTIONS" && pathname.startsWith("/api/")) {
          if (!nullOrigin && !originAllowed(req, requestOrigin)) {
            return errorResponse(403, "preflight_blocked", "不提供跨域预检")
          }
          if (!preflightAllowed(req)) {
            return errorResponse(403, "preflight_blocked", "预检请求的方法或请求头不受支持", apiCors)
          }
          return new Response(null, {
            status: 204,
            headers: {
              ...(nullOrigin ? { "Access-Control-Allow-Origin": "null" } : {}),
              "Access-Control-Allow-Methods": "GET, POST",
              "Access-Control-Allow-Headers": "X-Manager-Token, Content-Type",
              "Access-Control-Max-Age": "600",
              "Vary": "Origin",
              "Cache-Control": "no-store",
            },
          })
        }
        if (method === "OPTIONS") return errorResponse(403, "preflight_blocked", "不提供跨域预检")

        // 非 null Origin 必须精确同源；null Origin 仅用于沙箱页面（HTML/静态响应绝不发 ACAO）
        if (requestOrigin && !nullOrigin && !originAllowed(req, requestOrigin)) {
          return errorResponse(403, "origin_not_allowed", "Origin 不受信任")
        }

        if (method === "GET" && pathname === "/healthz") {
          return jsonResponse(200, { ok: true, mode, demo })
        }

        if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
          const full = path.join(UI_DIR, "index.html")
          let html = fs.readFileSync(full, "utf8")
          html = html.replace("__MANAGER_TOKEN_JSON__", JSON.stringify(token))
          return new Response(html, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
              // 本机 Magpie 的 Wails 窗口来源为 http://wails.localhost（二进制未使用 wails://localhost）；
              // 直接本地打开由 'self' 覆盖，不额外泛化 loopback 或其它宿主。
              "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors ${FRAME_ANCESTORS}; base-uri 'none'; form-action 'none'`,
            },
          })
        }

        if (method === "GET" && pathname === "/providers.js") return serveUiFile("providers.js", "text/javascript; charset=utf-8")
        if (method === "GET" && pathname === "/app.js") return serveUiFile("app.js", "text/javascript; charset=utf-8")
        if (method === "GET" && pathname === "/styles.css") return serveUiFile("styles.css", "text/css; charset=utf-8")
        if (method === "GET" && pathname === "/icon.svg") return serveUiFile("icon.svg", "image/svg+xml")

        if (isApi) {
          const apiError = (status: number, code: string, message: string) => errorResponse(status, code, message, apiCors)
          const apiJson = (status: number, data: unknown) => jsonResponse(status, data, apiCors)
          if (!tokenOk(req)) return apiError(401, "unauthorized", "缺少或无效的会话令牌")
          if (method !== "GET" && method !== "POST") return apiError(405, "method_not_allowed", "不支持的请求方法")
          if (method === "POST") {
            // 同源精确匹配，或沙箱页面的 Origin: null（仍需有效令牌 + JSON）
            if (!nullOrigin && !originAllowed(req, requestOrigin)) {
              return apiError(403, "origin_not_allowed", "需要受信任的同源 Origin 或沙箱页面")
            }
            if (!isJsonContentType(req.headers.get("content-type"))) {
              return apiError(415, "unsupported_media_type", "只接受 application/json")
            }
          }

          if (method === "GET" && pathname === "/api/state") {
            return apiJson(200, await managerState())
          }
          if (method === "GET" && pathname === "/api/provider-config") {
            // 只返回脱敏视图：id/providerId/endpoint/enabled/hasKey/keyHint（长 key 后 4 位，短 key 只给掩码）。
            return apiJson(200, {
              ok: true,
              providerId: "opencode2api",
              demo,
              persistent: providerConfig.persistent,
              configs: providerConfig.redacted(),
              problems: providerConfig.problems(),
            })
          }
          if (method === "POST" && pathname === "/api/provider-config") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["configs"])) return apiError(400, "invalid_body", "只接受 configs 字段")
            try {
              const configs = providerConfig.applyPatch(body.configs)
              aggregate.invalidate()
              return apiJson(200, {
                ok: true,
                providerId: "opencode2api",
                demo,
                persistent: providerConfig.persistent,
                configs,
                problems: providerConfig.problems(),
              })
            } catch (err) {
              if (err instanceof ProviderConfigError) {
                return apiError(400, "invalid_provider_config", err.message)
              }
              if (err instanceof Error && err.message === "provider_config_write_failed") {
                return apiError(500, "provider_config_write_failed", "配置文件写入失败")
              }
              throw err
            }
          }
          if (method === "GET" && pathname === "/api/recovery") {
            return apiJson(200, await manager.getRecoveryStatus())
          }
          if (method === "GET" && pathname === "/api/active-probe") {
            if (!activeProbe) return apiError(400, "demo_mode", "演示模式不执行主动探测")
            return apiJson(200, { ok: true, ...activeProbe.latest() })
          }
          if (method === "POST" && pathname === "/api/active-probe") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id"])) return apiError(400, "invalid_body", "只接受 id 字段")
            if (!activeProbe) return apiError(400, "demo_mode", "演示模式不执行主动探测")
            let ids: string[]
            if (body.id === undefined) {
              ids = [...INSTANCE_IDS]
            } else {
              if (typeof body.id !== "string" || !(INSTANCE_IDS as readonly string[]).includes(body.id)) {
                return apiError(400, "invalid_instance", "未知实例 ID")
              }
              ids = [body.id]
            }
            const results = await activeProbe.probeMany(ids)
            const counts = summarizeActiveProbe(results)
            const parts = [
              `可服务 ${counts.served}`,
              counts.rate_limited ? `限流 ${counts.rate_limited}` : "",
              counts.quota ? `额度用完 ${counts.quota}` : "",
              counts.client_rejected ? `客户端被拒 ${counts.client_rejected}` : "",
              counts.auth ? `凭据失效 ${counts.auth}` : "",
              counts.failed + counts.timeout ? `失败 ${counts.failed + counts.timeout}` : "",
              counts.skipped ? `跳过 ${counts.skipped}` : "",
            ].filter(Boolean)
            store.audit({
              level: "info",
              event: "active_probe",
              instanceId: ids.length === 1 ? ids[0] : undefined,
              message: `主动探测（${ACTIVE_PROBE_MODEL}）· ${ids.length} 个实例：${parts.join("，")}`,
              details: { model: ACTIVE_PROBE_MODEL, ...counts },
            })
            return apiJson(200, { ok: true, model: ACTIVE_PROBE_MODEL, results, state: await managerState() })
          }
          if (method === "POST" && pathname === "/api/check") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id"])) return apiError(400, "invalid_body", "只接受 id 字段")
            if (body.id !== undefined) {
              if (typeof body.id !== "string") return apiError(400, "invalid_instance", "id 必须是字符串")
              const out = await manager.check(body.id)
              return apiJson(200, { ok: true, result: out.result, state: await managerState() })
            }
            const out = await manager.checkAll()
            return apiJson(200, { ok: true, results: out.results, state: await managerState() })
          }
          if (method === "POST" && pathname === "/api/restart") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "confirm", "reason"])) return apiError(400, "invalid_body", "只接受 id、confirm、reason 字段")
            if (typeof body.id !== "string" || typeof body.confirm !== "string") {
              return apiError(400, "invalid_body", "id 和 confirm 必须是字符串")
            }
            if (body.reason !== undefined && typeof body.reason !== "string") return apiError(400, "invalid_body", "reason 必须是字符串")
            const out = await manager.manualRestart(body.id, { confirm: body.confirm, reason: body.reason as string | undefined })
            return apiJson(200, { ok: true, result: out.result, state: await managerState() })
          }
          if (method === "POST" && pathname === "/api/settings/global-auto") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["enabled"]) || typeof body.enabled !== "boolean") {
              return apiError(400, "invalid_body", "只接受布尔 enabled 字段")
            }
            manager.setGlobalAuto(body.enabled)
            return apiJson(200, { ok: true, state: await managerState() })
          }
          if (method === "POST" && pathname === "/api/settings/instance-auto") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "enabled"]) || typeof body.id !== "string" || typeof body.enabled !== "boolean") {
              return apiError(400, "invalid_body", "需要字符串 id 与布尔 enabled")
            }
            manager.setInstanceAuto(body.id, body.enabled)
            return apiJson(200, { ok: true, state: await managerState() })
          }
          if (method === "POST" && pathname === "/api/settings/instance-disabled") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "disabled"]) || typeof body.id !== "string" || typeof body.disabled !== "boolean") {
              return apiError(400, "invalid_body", "需要字符串 id 与布尔 disabled")
            }
            manager.setInstanceDisabled(body.id, body.disabled)
            return apiJson(200, { ok: true, state: await managerState() })
          }
          return apiError(404, "not_found", "未知 API")
        }

        return errorResponse(404, "not_found", "页面不存在")
      } catch (err) {
        if (err instanceof ManagerError) return errorResponse(err.status, err.code, err.message, apiCors)
        return errorResponse(500, "internal_error", "服务器内部错误", apiCors)
      }
    },
  })

  boundPort = server.port ?? requestedPort
  boundOrigin = `http://127.0.0.1:${boundPort}`

  let checking = false
  let stopped = false
  let pending: Promise<unknown> | null = null
  const inspectionInterval = opts.inspectionIntervalMs ?? 30000
  const shouldInspect = mode === "demo" || probe.connected
  const interval = shouldInspect ? setInterval(() => {
    if (stopped || checking) return
    checking = true
    pending = manager.checkAll().catch(() => {
      store.audit({ level: "error", event: "inspection_failed", message: "后台巡检失败；未采取恢复动作" })
    }).finally(() => { checking = false })
  }, Math.max(10, inspectionInterval)) : null
  interval?.unref()

  // Cooldown recovery: fixed 120s loop that probes cooling instances through
  // their own endpoint/key and lifts the exact Magpie rest once recovered.
  // Demo mode always disables it; real mode enables it by default.
  const cooldownEnabled = opts.cooldownEnabled ?? !demo
  let cooldownLoop: CooldownLoop | null = null
  if (cooldownEnabled) {
    const service = opts.cooldownService ?? (() => {
      const gateway = opts.cooldownGatewayUrl
        ?? process.env.OPENCODE2API_MANAGER_GATEWAY_URL
        ?? "http://127.0.0.1:3425"
      const lockPath = providerConfig.path
        ? path.join(path.dirname(providerConfig.path), "cooldown-locks.json")
        : null
      const lockStore = lockPath ? {
        read(): Record<string, string> {
          try {
            const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as unknown
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
            const out: Record<string, string> = {}
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) out[k] = v
            }
            return out
          } catch { return {} }
        },
        write(locks: Record<string, string>): void {
          try {
            fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
            fs.writeFileSync(lockPath, JSON.stringify(locks, null, 2), { encoding: "utf8", mode: 0o600 })
          } catch {}
        },
      } : undefined
      const serviceOpts: CooldownServiceOptions = {
        gatewayUrl: gateway,
        configs: () => providerConfig.entries(),
        fetchImpl: opts.fetchImpl,
        lockStore,
        onAudit: (event) => store.audit({ ...event, event: `cooldown_${event.event}` }),
      }
      return new CooldownService(serviceOpts)
    })()
    cooldownLoop = startCooldownLoop({
      intervalMs: opts.cooldownIntervalMs ?? PROBE_INTERVAL_MS,
      unref: opts.cooldownLoopUnref,
      runOnce: () => service.runOnce(),
      onError: (err) => store.audit({
        level: "error",
        event: "cooldown_loop_failed",
        message: `冷却恢复探测失败：${err instanceof Error ? err.message : String(err)}`,
      }),
    })
  }

  return {
    server,
    port: boundPort,
    token,
    url: `${boundOrigin}/`,
    manager,
    stop: async () => {
      stopped = true
      if (interval) clearInterval(interval)
      if (cooldownLoop) await cooldownLoop.stop()
      server.stop(true)
      await pending
    },
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  let demo = process.env.OPENCODE2API_MANAGER_DEMO === "1" || args.includes("--demo")
  let port = Number(process.env.OPENCODE2API_MANAGER_PORT || 14327)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i])
    else if (args[i].startsWith("--port=")) port = Number(args[i].slice("--port=".length))
  }
  startServer({ port: Number.isInteger(port) && port >= 0 && port < 65536 ? port : 14327, demo })
    .then((app) => {
      const connected = app.manager.snapshotView().connected
      console.log(`[opencode2api-manager] ${demo
        ? "演示模式（模拟数据，不访问真实实例）"
        : connected
          ? "真实模式（只读健康探针已启用，仅白名单实例；远端控制驱动未启用）"
          : "真实模式（默认未连接、未检查）"}`)
      console.log(`[opencode2api-manager] 管理页面: ${app.url}`)
      console.log("[opencode2api-manager] 仅监听 127.0.0.1；会话令牌已注入页面，不写入日志。")
      process.on("SIGINT", async () => {
        await app.stop()
        process.exit(0)
      })
    })
    .catch((err) => {
      console.error("[opencode2api-manager] 启动失败:", err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
