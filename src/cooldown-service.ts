/**
 * 冷却恢复服务：只读宿主 trace，探测仍在冷却的 opencode2api 实例，恢复后精确解除。
 *
 * 与宿主的通信全部走裸 node:http：宿主把带 Sec-Fetch-* / Origin 的请求判为浏览器并 403，
 * 而 Bun/Node 的 fetch 会自动加 sec-fetch-mode:cors，所以这里绝不用 fetch 打 unrest。
 * 只有 loopback 地址被允许，且只发最小头集。
 */
import http from "node:http"
import https from "node:https"
import crypto from "node:crypto"
import type { ProviderConfigEntry } from "./provider-config"
import {
  PROBE_TIMEOUT_MS,
  buildProbeRequest,
  classifyProbe,
  extractRestKey,
  isRecoverableByProbe,
  reconstructCooling,
  type RestEntry,
} from "./cooldown-recovery"

const TRACE_PATH = "/v1/magpie/trace"
const UNREST_PATH = "/v1/magpie/unrest"
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const UNREST_TIMEOUT_MS = 5_000
const TRACE_TIMEOUT_MS = 10_000

export interface GatewayHttp {
  requestJson(url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }): Promise<{
    ok: boolean
    status: number
    json: Record<string, unknown> | null
  }>
}

/** 默认裸 HTTP 实现：强制 loopback，只发最小头集，绝不发浏览器头。 */
function defaultGatewayHttp(): GatewayHttp {
  return {
    requestJson(url, init) {
      return new Promise((resolve) => {
        let target: URL
        try { target = new URL(url) } catch {
          resolve({ ok: false, status: 0, json: null }); return
        }
        if (!LOOPBACK.has(target.hostname)) {
          resolve({ ok: false, status: 0, json: null }); return
        }
        const lib = target.protocol === "https:" ? https : http
        const headers: Record<string, string> = {
          host: target.host,
          accept: "application/json",
        }
        if (init.body !== undefined) {
          headers["content-type"] = "application/json"
          headers["content-length"] = String(Buffer.byteLength(init.body))
        }
        for (const [k, v] of Object.entries(init.headers)) {
          // Never forward browser-origin headers even if a caller supplies them.
          if (/^(origin|referer|sec-fetch-)/i.test(k)) continue
          headers[k] = v
        }
        const req = lib.request({
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || undefined,
          path: `${target.pathname}${target.search}`,
          method: init.method,
          headers,
          timeout: init.timeoutMs,
        }, (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on("data", (c: Buffer) => { size += c.length; if (size <= 4 * 1024 * 1024) chunks.push(c) })
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            let doc: Record<string, unknown> | null = null
            try { const parsed = JSON.parse(text); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed } catch {}
            resolve({ ok: res.statusCode === 200 && doc !== null, status: res.statusCode ?? 0, json: doc })
          })
          res.on("error", () => resolve({ ok: false, status: res.statusCode ?? 0, json: null }))
        })
        req.setTimeout(init.timeoutMs, () => { req.destroy(); resolve({ ok: false, status: 0, json: null }) })
        req.on("error", () => resolve({ ok: false, status: 0, json: null }))
        req.end(init.body)
      })
    },
  }
}

export function buildUnrestBody(key: string): string {
  return JSON.stringify({ key })
}

export function fingerprintKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex")
}

function baseUrl(gatewayUrl: string): string {
  return gatewayUrl.replace(/\/+$/, "")
}

export interface CooldownServiceOptions {
  gatewayUrl: string
  configs: () => readonly ProviderConfigEntry[]
  now?: () => number
  fetchImpl?: typeof fetch
  http?: GatewayHttp
  /** 测试用：强制探测模型（与受影响模型不一致时守卫会禁止解除）。 */
  probeModelOverride?: string
  /** 账号级 rest（无 /model）用它选一个可用模型探测；返回空则跳过，不猜替身。 */
  probeModelFor?: (instanceId: string) => Promise<string> | string
  /** 401 锁的持久化：读取/写入凭据指纹集合。 */
  lockStore?: {
    read(): Record<string, string>
    write(locks: Record<string, string>): void
  }
  onAudit?: (event: { level: "info" | "warn" | "error"; event: string; message: string; details?: Record<string, unknown> }) => void
}

export interface RunResult {
  traceOk: boolean
  cooling: number
  probed: number
  lifted: number
  rateLimited: number
  unauthorized: number
  skipOverride: number
  errors: number
}

export class CooldownService {
  private readonly opts: CooldownServiceOptions
  private readonly http: GatewayHttp
  private readonly now: () => number
  private readonly locks: Map<string, string>

  constructor(opts: CooldownServiceOptions) {
    this.opts = opts
    this.http = opts.http ?? defaultGatewayHttp()
    this.now = opts.now ?? (() => Date.now())
    this.locks = new Map()
    if (opts.lockStore) {
      for (const [id, fp] of Object.entries(opts.lockStore.read())) this.locks.set(id, fp)
    }
  }

  private persistLocks(): void {
    this.opts.lockStore?.write(Object.fromEntries(this.locks))
  }

  private audit(event: { level: "info" | "warn" | "error"; event: string; message: string; details?: Record<string, unknown> }): void {
    this.opts.onAudit?.(event)
  }

  /** 跑一轮探测。全局串行：同一时刻只处理一个冷却条目，不并发。 */
  async runOnce(): Promise<RunResult> {
    const result: RunResult = {
      traceOk: false, cooling: 0, probed: 0, lifted: 0,
      rateLimited: 0, unauthorized: 0, skipOverride: 0, errors: 0,
    }
    const traceRes = await this.http.requestJson(`${baseUrl(this.opts.gatewayUrl)}${TRACE_PATH}`, {
      method: "GET", headers: {}, timeoutMs: TRACE_TIMEOUT_MS,
    })
    if (!traceRes.ok || !traceRes.json) return result
    result.traceOk = true

    const allow = new Set(this.opts.configs().map((c) => c.id))
    const cooling = reconstructCooling(traceRes.json, { allowlist: allow, nowMs: this.now() })
    result.cooling = cooling.length

    for (const entry of cooling) {
      await this.processEntry(entry, result)
    }
    return result
  }

  private async processEntry(entry: RestEntry, result: RunResult): Promise<void> {
    const id = extractRestKey(entry.key)
    if (!id) return
    const config = this.opts.configs().find((c) => c.id === id)
    if (!config || !config.enabled || !config.apiKey.trim()) return

    const fingerprint = fingerprintKey(config.apiKey)
    if (this.locks.get(id) === fingerprint) {
      // Credential already locked for 401; skip until config changes.
      return
    }

    const affectedModel = entry.model
    let probeModel = this.opts.probeModelOverride ?? affectedModel
    if (!probeModel && this.opts.probeModelFor) {
      // Account-level rest: discover the instance's own model rather than
      // inventing a stand-in. Empty result means skip (fail closed).
      probeModel = await this.opts.probeModelFor(id)
    }
    if (!probeModel) return

    const request = buildProbeRequest({ endpoint: config.endpoint, key: config.apiKey, model: probeModel })
    let status: number
    let contentType: string
    let bodyText: string
    try {
      const fetchImpl = this.opts.fetchImpl ?? fetch
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
      let res: Response
      try {
        res = await fetchImpl(request.url, { ...request.init, signal: controller.signal })
      } finally {
        clearTimeout(timer)
      }
      status = res.status
      contentType = res.headers?.get?.("content-type") ?? ""
      bodyText = await res.text()
    } catch {
      // Transient network/timeout: leave the rest cooling; next 120s tick retries.
      result.errors++
      return
    }

    const verdict = classifyProbe(status, contentType, bodyText)
    result.probed++
    if (verdict.outcome === "rate_limited") {
      result.rateLimited++
      return
    }
    if (verdict.outcome === "unauthorized") {
      result.unauthorized++
      this.locks.set(id, fingerprint)
      this.persistLocks()
      this.audit({ level: "warn", event: "probe_401_locked", message: `${id} 凭据失效，停止自动探测直至配置变化` })
      return
    }
    if (verdict.outcome !== "recovered") return

    // Only the affected model's own answer proves its quota recovered.
    if (!isRecoverableByProbe(probeModel, affectedModel)) {
      result.skipOverride++
      this.audit({ level: "warn", event: "probe_recovered_skip_unrest_override", message: `${id} 替身模型探测成功，但不解除受影响模型的冷却`, details: { probeModel, affectedModel } })
      return
    }

    const unrestRes = await this.http.requestJson(`${baseUrl(this.opts.gatewayUrl)}${UNREST_PATH}`, {
      method: "POST",
      headers: {},
      body: buildUnrestBody(entry.key),
      timeoutMs: UNREST_TIMEOUT_MS,
    })
    if (unrestRes.ok && unrestRes.json?.lifted === true) {
      result.lifted++
      this.audit({ level: "info", event: "unrest_ok", message: `${id} 冷却已提前解除`, details: { key: entry.key } })
    } else if (unrestRes.ok) {
      this.audit({ level: "info", event: "unrest_noop", message: `${id} 冷却已自然消失或已被解除` })
    } else {
      result.errors++
      this.audit({ level: "warn", event: "unrest_failed", message: `${id} 解除冷却失败`, details: { status: unrestRes.status } })
    }
  }
}
