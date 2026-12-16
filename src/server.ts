import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { Manager, ManagerError } from "./manager"
import { ManagerStore } from "./store"
import { DemoProbe, UnconnectedProbe, type Probe } from "./checker"
import { DemoRemoteDriver, DisabledRemoteDriver } from "./driver"
import { RecoveryClient } from "./recovery"
import type { RemoteDriver, RecoveryPolicyConfig } from "./policy"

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
  fetchImpl?: typeof fetch
  policyConfig?: Partial<RecoveryPolicyConfig>
  inspectionIntervalMs?: number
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

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse(status, { ok: false, error: { code, message } })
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

function defaultStatePath(mode: "real" | "demo"): string | null {
  if (mode === "demo") return null
  if (process.env.OPENCODE2API_MANAGER_STATE) return process.env.OPENCODE2API_MANAGER_STATE
  return path.join(HERE, "..", "data", "manager-state.json")
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const requestedPort = opts.port ?? Number(process.env.OPENCODE2API_MANAGER_PORT || 14327)
  const demo = opts.demo ?? (process.env.OPENCODE2API_MANAGER_DEMO === "1")
  const mode = demo ? "demo" : "real"
  const token = opts.token ?? crypto.randomBytes(32).toString("hex")
  const now = opts.now ?? (() => Date.now())
  const store = new ManagerStore({ path: opts.storePath === undefined ? defaultStatePath(mode) : opts.storePath, now })
  const driver = opts.driver ?? (demo ? new DemoRemoteDriver() : new DisabledRemoteDriver())
  const probe = opts.probe ?? (demo ? new DemoProbe({ now }) : new UnconnectedProbe())
  const recoveryUrl = demo ? null : (opts.recoveryUrl !== undefined ? opts.recoveryUrl : (process.env.RECOVERY_URL || null))
  let recovery: RecoveryClient
  try {
    recovery = new RecoveryClient({ baseUrl: recoveryUrl, fetchImpl: opts.fetchImpl, now })
  } catch {
    recovery = new RecoveryClient({ baseUrl: null, fetchImpl: opts.fetchImpl, now })
  }
  const manager = new Manager({ store, mode, probe, driver, recovery, now, policyConfig: opts.policyConfig })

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

  const crossSite = (req: Request): boolean => (req.headers.get("sec-fetch-site") || "").toLowerCase() === "cross-site"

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
      try {
        if (!hostAllowed(req)) return errorResponse(403, "host_not_allowed", "Host 不受信任")
        if (crossSite(req)) return errorResponse(403, "cross_site_blocked", "拒绝跨站请求")
        const requestOrigin = req.headers.get("origin")
        if (requestOrigin && !originAllowed(req, requestOrigin)) return errorResponse(403, "origin_not_allowed", "Origin 不受信任")
        const url = new URL(req.url)
        const pathname = url.pathname.replace(/\/+$/, "") || "/"
        const method = (req.method || "GET").toUpperCase()

        if (method === "OPTIONS") return errorResponse(403, "preflight_blocked", "不提供跨域预检")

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
              "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
            },
          })
        }

        if (method === "GET" && pathname === "/app.js") return serveUiFile("app.js", "text/javascript; charset=utf-8")
        if (method === "GET" && pathname === "/styles.css") return serveUiFile("styles.css", "text/css; charset=utf-8")
        if (method === "GET" && pathname === "/icon.svg") return serveUiFile("icon.svg", "image/svg+xml")

        if (pathname === "/api" || pathname.startsWith("/api/")) {
          if (!tokenOk(req)) return errorResponse(401, "unauthorized", "缺少或无效的会话令牌")
          if (method !== "GET" && method !== "POST") return errorResponse(405, "method_not_allowed", "不支持的请求方法")
          if (method === "GET") {
            const origin = req.headers.get("origin")
            if (origin && !originAllowed(req, origin)) return errorResponse(403, "origin_not_allowed", "Origin 不受信任")
          } else {
            const origin = req.headers.get("origin")
            if (!originAllowed(req, origin)) return errorResponse(403, "origin_not_allowed", "需要受信任的同源 Origin")
            const contentType = (req.headers.get("content-type") || "").toLowerCase()
            if (!contentType.includes("application/json")) {
              return errorResponse(415, "unsupported_media_type", "只接受 application/json")
            }
          }

          if (method === "GET" && pathname === "/api/state") {
            return jsonResponse(200, await manager.stateWithRecovery())
          }
          if (method === "GET" && pathname === "/api/recovery") {
            return jsonResponse(200, await manager.getRecoveryStatus())
          }
          if (method === "POST" && pathname === "/api/check") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id"])) return errorResponse(400, "invalid_body", "只接受 id 字段")
            if (body.id !== undefined) {
              if (typeof body.id !== "string") return errorResponse(400, "invalid_instance", "id 必须是字符串")
              const out = await manager.check(body.id)
              return jsonResponse(200, { ok: true, result: out.result, state: await manager.stateWithRecovery() })
            }
            const out = await manager.checkAll()
            return jsonResponse(200, { ok: true, results: out.results, state: await manager.stateWithRecovery() })
          }
          if (method === "POST" && pathname === "/api/restart") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "confirm", "reason"])) return errorResponse(400, "invalid_body", "只接受 id、confirm、reason 字段")
            if (typeof body.id !== "string" || typeof body.confirm !== "string") {
              return errorResponse(400, "invalid_body", "id 和 confirm 必须是字符串")
            }
            if (body.reason !== undefined && typeof body.reason !== "string") return errorResponse(400, "invalid_body", "reason 必须是字符串")
            const out = await manager.manualRestart(body.id, { confirm: body.confirm, reason: body.reason as string | undefined })
            return jsonResponse(200, { ok: true, result: out.result, state: await manager.stateWithRecovery() })
          }
          if (method === "POST" && pathname === "/api/settings/global-auto") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["enabled"]) || typeof body.enabled !== "boolean") {
              return errorResponse(400, "invalid_body", "只接受布尔 enabled 字段")
            }
            manager.setGlobalAuto(body.enabled)
            return jsonResponse(200, { ok: true, state: await manager.stateWithRecovery() })
          }
          if (method === "POST" && pathname === "/api/settings/instance-auto") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "enabled"]) || typeof body.id !== "string" || typeof body.enabled !== "boolean") {
              return errorResponse(400, "invalid_body", "需要字符串 id 与布尔 enabled")
            }
            manager.setInstanceAuto(body.id, body.enabled)
            return jsonResponse(200, { ok: true, state: await manager.stateWithRecovery() })
          }
          if (method === "POST" && pathname === "/api/settings/instance-disabled") {
            const body = await readJson(req)
            if (!hasOnlyKeys(body, ["id", "disabled"]) || typeof body.id !== "string" || typeof body.disabled !== "boolean") {
              return errorResponse(400, "invalid_body", "需要字符串 id 与布尔 disabled")
            }
            manager.setInstanceDisabled(body.id, body.disabled)
            return jsonResponse(200, { ok: true, state: await manager.stateWithRecovery() })
          }
          return errorResponse(404, "not_found", "未知 API")
        }

        return errorResponse(404, "not_found", "页面不存在")
      } catch (err) {
        if (err instanceof ManagerError) return errorResponse(err.status, err.code, err.message)
        return errorResponse(500, "internal_error", "服务器内部错误")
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

  return {
    server,
    port: boundPort,
    token,
    url: `${boundOrigin}/`,
    manager,
    stop: async () => {
      stopped = true
      if (interval) clearInterval(interval)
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
      console.log(`[opencode2api-manager] ${demo ? "演示模式（模拟数据，不访问真实实例）" : "真实模式（默认未连接、未检查）"}`)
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
