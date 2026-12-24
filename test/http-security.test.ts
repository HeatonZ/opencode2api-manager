import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startServer, type RunningServer } from "../src/server"
import { RecoveryClient } from "../src/recovery"

let dir: string
let app: RunningServer
let token: string
let origin: string

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode2api-manager-http-"))
  app = await startServer({ port: 0, token: "test-token-0123456789", storePath: path.join(dir, "state.json"), demo: false, resolveHost: async () => false })
  token = app.token
  origin = `http://127.0.0.1:${app.port}`
})
afterAll(async () => {
  await app.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

const api = (pathname: string, init: RequestInit = {}) => fetch(`${origin}${pathname}`, init)

/** 把 CSP 头拆成 directive -> 值列表，便于精确断言而不是只做子串匹配。 */
const cspDirectives = (header: string): Map<string, string[]> => {
  const directives = new Map<string, string[]>()
  for (const part of header.split(";")) {
    const directive = part.trim()
    if (!directive) continue
    const [name, ...values] = directive.split(/\s+/)
    directives.set(name, values)
  }
  return directives
}

/** Magpie 宿主把插件页面挂在带前缀的路径下，UI 必须以该前缀为文档基准解析。 */
const PREFIXED_BASE_PATH = "/_magpie/plugin/test/_magpie/service/"

describe("local HTTP security", () => {
  test("HTML injects the session token and loads inside Magpie's sandboxed frame", async () => {
    const res = await api("/")
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    const csp = res.headers.get("content-security-policy") || ""
    expect(csp).toContain("default-src 'self'")
    expect(csp).not.toContain("*")
    expect(csp).not.toContain("wails://localhost")
    const directives = cspDirectives(csp)
    expect(directives.get("default-src")).toEqual(["'self'"])
    expect(directives.get("script-src")).toEqual(["'self'", "'unsafe-inline'"])
    expect(directives.get("connect-src")).toEqual(["'self'"])
    expect(directives.get("img-src")).toEqual(["'self'", "data:"])
    // frame-ancestors 只允许本机 Magpie 的 Wails 来源与自身，不含通配符或其它宿主
    expect(directives.get("frame-ancestors")).toEqual(["'self'", "http://wails.localhost"])
    expect(directives.get("frame-ancestors")).toHaveLength(2)
    expect(csp).not.toMatch(/wails:\/\//i)
    expect(csp).not.toMatch(/https?:\/\/(?:localhost|\[::1\]|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i)
    const frameAncestors = csp.split(";").map((directive) => directive.trim()).find((directive) => directive.startsWith("frame-ancestors "))
    expect(frameAncestors).toBe("frame-ancestors 'self' http://wails.localhost")
    const html = await res.text()
    expect(html).toContain("opencode2api")
    expect(html).toContain(token)
    // 沙箱 iframe（不透明源）里的页面导航与静态资源本身就是 cross-site
    const cross = await api("/", { headers: { "Sec-Fetch-Site": "cross-site" } })
    expect(cross.status).toBe(200)
    expect(cross.headers.get("access-control-allow-origin")).toBeNull()
    const nullHtml = await api("/", { headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" } })
    expect(nullHtml.status).toBe(200)
    expect(nullHtml.headers.get("access-control-allow-origin")).toBeNull()
    const sameOriginHtml = await api("/", { headers: { Origin: origin } })
    expect(sameOriginHtml.status).toBe(200)
    expect(sameOriginHtml.headers.get("access-control-allow-origin")).toBeNull()
    for (const asset of ["/app.js", "/providers.js", "/styles.css", "/icon.svg"]) {
      const r = await api(asset, { headers: { "Sec-Fetch-Site": "cross-site" } })
      expect(r.status).toBe(200)
      expect(r.headers.get("access-control-allow-origin")).toBeNull()
      const nullR = await api(asset, { headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" } })
      expect(nullR.status).toBe(200)
      expect(nullR.headers.get("access-control-allow-origin")).toBeNull()
    }
    // 页面与静态资源不走 CORS 预检
    expect((await api("/", { method: "OPTIONS" })).status).toBe(403)
    expect((await api("/styles.css", { method: "OPTIONS", headers: { Origin: "null" } })).status).toBe(403)
  })

  test("providers.js has JavaScript MIME and nosniff", async () => {
    const res = await api("/providers.js")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await res.text()).toContain("normalizeProviderList")
  })

  test("providers.js rejects non-GET methods", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const res = await api("/providers.js", { method })
      expect(res.status).toBe(method === "OPTIONS" ? 403 : 404)
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
      expect(await res.text()).not.toContain("normalizeProviderList")
    }
  })

  test("providers.js cannot be used for encoded path traversal", async () => {
    // Encoded separators survive fetch URL normalization and reach the server.
    for (const pathname of [
      "/providers.js/..%2fpackage.json",
      "/providers.js/%2e%2e%2fpackage.json",
      "/providers.js/%2e%2e%5cpackage.json",
      "/%2e%2e%2fproviders.js",
      "/%2e%2e%5cproviders.js",
    ]) {
      const res = await api(pathname)
      expect(res.status).toBe(404)
      const body = await res.text()
      expect(body).not.toContain("normalizeProviderList")
      expect(body).not.toContain("opencode2api-manager")
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
    }
  })

  test("UI subresources and API calls stay relative under Magpie's plugin prefix", async () => {
    const base = new URL(PREFIXED_BASE_PATH, origin)
    const html = await (await api("/")).text()
    expect(html).toContain('href="styles.css"')
    expect(html).toContain('src="icon.svg"')
    expect(html).toContain('src="app.js"')
    for (const asset of ["app.js", "providers.js", "styles.css", "icon.svg"]) {
      expect(html).not.toContain(`"/${asset}"`)
    }
    // 从 HTML 里取出真实引用，按前缀 base 解析；任何逃出前缀的写法都会失败。
    const refs = [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((match) => match[1])
    for (const asset of ["icon.svg", "styles.css", "providers.js", "app.js"]) {
      expect(refs).toContain(asset)
      const resolved = new URL(asset, base)
      expect(resolved.origin).toBe(origin)
      expect(resolved.pathname).toBe(`${PREFIXED_BASE_PATH}${asset}`)
    }
    for (const ref of refs) {
      // 根相对路径或绝对 URL 会在前缀下解析到错误位置，必须在 html 中消失
      expect(ref.startsWith("/")).toBe(false)
      expect(ref).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
      const resolved = new URL(ref, base)
      expect(resolved.origin).toBe(origin)
      expect(resolved.pathname.startsWith(PREFIXED_BASE_PATH)).toBe(true)
    }

    const js = await (await api("/app.js")).text()
    const calls = [...js.matchAll(/\bapi\("([^"]+)"/g)].map((match) => match[1])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((call) => call.startsWith("api/"))).toBe(true)
    expect(new Set(calls)).toEqual(new Set([
      "api/state",
      "api/check",
      "api/provider-config",
      "api/active-probe",
    ]))
    // 页面在前缀下加载时，app.js 里的相对 fetch 会按文档基准解析到 <前缀>/api/*
    const pageUrl = base.href.endsWith("/") ? base : new URL(`${base.href}/`)
    expect(new URL("api/state", pageUrl).pathname).toBe(`${PREFIXED_BASE_PATH}api/state`)
    for (const call of calls) {
      expect(call.startsWith("/")).toBe(false)
      expect(call).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
      const resolved = new URL(call, pageUrl)
      expect(resolved.origin).toBe(origin)
      expect(resolved.pathname.startsWith(`${PREFIXED_BASE_PATH}api/`)).toBe(true)
      expect(resolved.pathname).toBe(`${PREFIXED_BASE_PATH}${call}`)
    }
  })

  test("sandboxed Magpie page: null-origin preflight and token-gated API get CORS for null only", async () => {
    const preflight = await api("/api/state", {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-manager-token",
        "Sec-Fetch-Site": "cross-site",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null")
    expect(preflight.headers.get("access-control-allow-headers")).toContain("X-Manager-Token")
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET")
    expect(preflight.headers.get("vary")).toBe("Origin")

    const postPreflight = await api("/api/check", {
      method: "OPTIONS",
      headers: { Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-manager-token" },
    })
    expect(postPreflight.status).toBe(204)
    expect(postPreflight.headers.get("access-control-allow-methods")).toContain("POST")
    expect(postPreflight.headers.get("access-control-allow-headers")).toContain("Content-Type")

    // 其它 Origin 仍然不能预检
    expect((await api("/api/state", { method: "OPTIONS", headers: { Origin: "http://evil.example" } })).status).toBe(403)

    // 预检只针对 /api/*：裸 /api（含 /api/）的 OPTIONS 不预检，直接 403
    for (const pathname of ["/api", "/api/"]) {
      const bare = await api(pathname, {
        method: "OPTIONS",
        headers: {
          Origin: "null",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "x-manager-token",
        },
      })
      expect(bare.status).toBe(403)
      expect(bare.headers.get("access-control-allow-methods")).toBeNull()
      expect(bare.headers.get("access-control-allow-headers")).toBeNull()
    }

    // null Origin 的 API 请求仍然必须有令牌
    const noToken = await api("/api/state", { headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" } })
    expect(noToken.status).toBe(401)
    const badToken = await api("/api/state", { headers: { Origin: "null", "X-Manager-Token": "wrong" } })
    expect(badToken.status).toBe(401)
    expect(badToken.headers.get("access-control-allow-origin")).toBe("null")

    const ok = await api("/api/state", { headers: { Origin: "null", "X-Manager-Token": token, "Sec-Fetch-Site": "cross-site" } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("access-control-allow-origin")).toBe("null")
    expect(ok.headers.get("vary")).toBe("Origin")
    expect((await ok.json() as any).instances).toHaveLength(16)

    // 非 null 的同源请求不发 ACAO
    const same = await api("/api/state", { headers: { "X-Manager-Token": token, Origin: origin } })
    expect(same.status).toBe(200)
    expect(same.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("same-origin preflight does not emit cross-origin grants", async () => {
    const res = await api("/api/state", {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-manager-token" },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("null preflight validates method and requested headers without granting credentials", async () => {
    for (const headers of [
      { "Access-Control-Request-Method": "DELETE", "Access-Control-Request-Headers": "x-manager-token" },
      { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" },
      { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-manager-token, x-untrusted" },
      { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-manager-token," },
      { "Access-Control-Request-Method": "", "Access-Control-Request-Headers": "x-manager-token" },
    ]) {
      const res = await api("/api/state", { method: "OPTIONS", headers: { Origin: "null", ...headers } })
      expect(res.status).toBe(403)
      expect(res.headers.get("access-control-allow-origin")).toBe("null")
      expect(res.headers.get("access-control-allow-methods")).toBeNull()
    }
    const res = await api("/api/check", {
      method: "OPTIONS",
      headers: { Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "X-Manager-Token, Content-Type" },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    expect(res.headers.get("vary")).toContain("Origin")
  })

  test("POST accepts the JSON media type, not substrings or suffixed types", async () => {
    for (const contentType of [
      "text/plain; application/json",
      "application/jsonp",
      "application/json-malicious",
      "application/json+evil",
      "application/problem+json",
      "application/json, text/plain",
      "text/application/json",
    ]) {
      const res = await api("/api/settings/global-auto", {
        method: "POST",
        headers: { Origin: "null", "X-Manager-Token": token, "Content-Type": contentType },
        body: JSON.stringify({ enabled: false }),
      })
      expect(res.status).toBe(415)
      expect(res.headers.get("access-control-allow-origin")).toBe("null")
    }
    const res = await api("/api/settings/global-auto", {
      method: "POST",
      headers: { Origin: "null", "X-Manager-Token": token, "Content-Type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({ enabled: false }),
    })
    expect(res.status).toBe(200)
  })

  test("null-origin JSON parse and manager exceptions preserve API CORS", async () => {
    const headers = { Origin: "null", "X-Manager-Token": token, "Content-Type": "application/json" }
    for (const [pathname, body, status, code] of [
      ["/api/check", "{bad", 400, "invalid_json"],
      ["/api/check", "[]", 400, "invalid_json"],
      ["/api/check", JSON.stringify({ id: "missing" }), 400, "unknown_instance"],
      ["/api/restart", JSON.stringify({ id: "my-1", confirm: "my-1" }), 409, "driver_unavailable"],
    ] as const) {
      const res = await api(pathname, { method: "POST", headers, body })
      expect(res.status).toBe(status)
      expect((await res.json() as any).error.code).toBe(code)
      expect(res.headers.get("access-control-allow-origin")).toBe("null")
      expect(res.headers.get("vary")).toBe("Origin")
    }
  })

  test("null-origin unexpected exceptions preserve CORS without exposing internals", async () => {
    const original = app.manager.stateWithRecovery
    app.manager.stateWithRecovery = async () => { throw new Error("private-internal-detail") }
    try {
      const res = await api("/api/state", { headers: { Origin: "null", "X-Manager-Token": token } })
      expect(res.status).toBe(500)
      expect(res.headers.get("access-control-allow-origin")).toBe("null")
      expect(res.headers.get("vary")).toBe("Origin")
      const body = await res.text()
      expect(body).not.toContain("private-internal-detail")
      expect(JSON.parse(body).error.code).toBe("internal_error")
    } finally {
      app.manager.stateWithRecovery = original
    }
  })

  test("API errors carry null-only CORS while static failures do not", async () => {
    for (const [pathname, method, status] of [
      ["/api/state", "GET", 401],
      ["/api/state", "DELETE", 405],
      ["/api/missing", "GET", 404],
      ["/api", "GET", 404],
    ] as const) {
      const res = await api(pathname, { method, headers: { Origin: "null", ...(status === 401 ? {} : { "X-Manager-Token": token }) } })
      expect(res.status).toBe(status)
      expect(res.headers.get("access-control-allow-origin")).toBe("null")
      expect(res.headers.get("access-control-allow-credentials")).toBeNull()
    }
    for (const pathname of ["/missing", "/styles.css"]) {
      const res = await api(pathname, { method: "OPTIONS", headers: { Origin: "null" } })
      expect(res.status).toBe(403)
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
    }
    const evil = await api("/api/state", { headers: { Origin: "https://evil.example", "X-Manager-Token": token } })
    expect(evil.status).toBe(403)
    expect(evil.headers.get("access-control-allow-origin")).toBeNull()
    const host = await api("/api/state", { headers: { Host: "evil.example", Origin: "null", "X-Manager-Token": token } })
    expect(host.status).toBe(403)
    expect(host.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("state API requires token and defaults to unconnected/unchecked", async () => {
    expect((await api("/api/state")).status).toBe(401)
    const res = await api("/api/state", { headers: { "X-Manager-Token": token } })
    expect(res.status).toBe(200)
    const state = await res.json() as any
    expect(state.mode).toBe("real")
    expect(state.demo).toBe(false)
    expect(state.connected).toBe(false)
    expect(state.driver.available).toBe(false)
    expect(state.instances).toHaveLength(16)
    expect(state.instances.every((i: any) => i.lastHealth === "unchecked")).toBe(true)
    expect(state.recovery.connected).toBe(false)
    expect(state.recovery.live).toBe(false)
  })

  test("mutations require trusted origin, JSON content type and token", async () => {
    const body = JSON.stringify({ enabled: true })
    const base = { method: "POST", headers: { "Content-Type": "application/json", "X-Manager-Token": token }, body }
    expect((await api("/api/settings/global-auto", base)).status).toBe(403)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: "http://evil.example" } })).status).toBe(403)
    // 沙箱页面（Origin: null）的 POST：有令牌 + JSON 才放行，缺令牌仍 401
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: "null", "X-Manager-Token": "wrong" } })).status).toBe(401)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: "null", "Content-Type": "text/plain" } })).status).toBe(415)
    const sandboxed = await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: "null" } })
    expect(sandboxed.status).toBe(200)
    expect(sandboxed.headers.get("access-control-allow-origin")).toBe("null")
    expect((await sandboxed.json() as any).state.globalAutoRestart).toBe(true)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: origin, "X-Manager-Token": "wrong" } })).status).toBe(401)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: origin, "Content-Type": "text/plain" } })).status).toBe(415)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: origin }, body: "{bad" })).status).toBe(400)
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: origin }, body: JSON.stringify({ enabled: true, command: "rm -rf /" }) })).status).toBe(400)
    const ok = await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: origin } })
    expect(ok.status).toBe(200)
    const json = await ok.json() as any
    expect(json.state.globalAutoRestart).toBe(true)
    expect(json.state.audit.some((a: any) => a.event === "global_auto_restart_changed")).toBe(true)
  })

  test("Origin must exactly match the request origin; loopback aliases cannot be mixed", async () => {
    const port = app.port
    const body = JSON.stringify({ enabled: false })
    const baseHeaders = { "Content-Type": "application/json", "X-Manager-Token": token }
    const mixedOrigin = await fetch(`http://127.0.0.1:${port}/api/settings/global-auto`, {
      method: "POST",
      headers: { ...baseHeaders, Origin: `http://localhost:${port}` },
      body,
    })
    expect(mixedOrigin.status).toBe(403)
    const mixedHtml = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { Origin: `http://localhost:${port}` },
    })
    expect(mixedHtml.status).toBe(403)
    const mixedApiGet = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { "X-Manager-Token": token, Origin: `http://localhost:${port}` },
    })
    expect(mixedApiGet.status).toBe(403)
    const mixedHost = await fetch(`http://127.0.0.1:${port}/api/settings/global-auto`, {
      method: "POST",
      headers: { ...baseHeaders, Host: `localhost:${port}`, Origin: `http://127.0.0.1:${port}` },
      body,
    })
    expect(mixedHost.status).toBe(403)
    const sameLocalhost = await fetch(`http://127.0.0.1:${port}/api/settings/global-auto`, {
      method: "POST",
      headers: { ...baseHeaders, Host: `localhost:${port}`, Origin: `http://localhost:${port}` },
      body,
    })
    expect(sameLocalhost.status).toBe(200)
    expect(sameLocalhost.headers.get("access-control-allow-origin")).toBeNull()
  })

  test("real mode check never fabricates health and manual restart is refused without a driver", async () => {
    const headers = { "Content-Type": "application/json", "X-Manager-Token": token, Origin: origin }
    const checked = await api("/api/check", { method: "POST", headers, body: JSON.stringify({ id: "my-1" }) })
    expect(checked.status).toBe(200)
    const cj = await checked.json() as any
    expect(cj.state.instances.find((i: any) => i.id === "my-1").lastHealth).toBe("unchecked")
    expect(cj.result.reason).toContain("not_connected")

    const badConfirm = await api("/api/restart", { method: "POST", headers, body: JSON.stringify({ id: "my-1", confirm: "wrong" }) })
    expect(badConfirm.status).toBe(400)
    const restart = await api("/api/restart", { method: "POST", headers, body: JSON.stringify({ id: "my-1", confirm: "my-1" }) })
    expect(restart.status).toBe(409)
    const rj = await restart.json() as any
    expect(rj.error.code).toBe("driver_unavailable")
  })

  test("audit log redacts secrets", async () => {
    const headers = { "Content-Type": "application/json", "X-Manager-Token": token, Origin: origin }
    const res = await api("/api/restart", { method: "POST", headers, body: JSON.stringify({ id: "my-1", confirm: "my-1", reason: "Bearer sk-supersecret1234567890 api_key=abc" }) })
    expect(res.status).toBe(409)
    const state = await (await api("/api/state", { headers: { "X-Manager-Token": token } })).json() as any
    const text = JSON.stringify(state.audit)
    expect(text).not.toContain("sk-supersecret")
    expect(text).not.toContain("api_key=abc")
  })
})

describe("demo mode is explicit", () => {
  test("demo state is labeled and simulated check is marked source=demo", async () => {
    const demo = await startServer({ port: 0, token: "demo-token-0123456789", demo: true, storePath: null })
    try {
      const o = `http://127.0.0.1:${demo.port}`
      const headers = { "Content-Type": "application/json", "X-Manager-Token": demo.token, Origin: o }
      const state = await (await fetch(`${o}/api/state`, { headers: { "X-Manager-Token": demo.token } })).json() as any
      expect(state.mode).toBe("demo")
      expect(state.demo).toBe(true)
      expect(state.banner).toContain("演示")
      const checked = await (await fetch(`${o}/api/check`, { method: "POST", headers, body: JSON.stringify({ id: "my-1" }) })).json() as any
      expect(checked.state.instances.find((i: any) => i.id === "my-1").lastHealth).toBe("healthy")
      expect(checked.state.instances.find((i: any) => i.id === "my-1").lastCheckSource).toBe("demo")
    } finally {
      await demo.stop()
    }
  })

  test("demo mode ignores RECOVERY_URL and never calls fetch for recovery", async () => {
    const previous = process.env.RECOVERY_URL
    const calls: string[] = []
    const spy = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response("must not be called", { status: 500 })
    }) as unknown as typeof fetch
    let demo: RunningServer | null = null
    try {
      process.env.RECOVERY_URL = "http://127.0.0.1:65534"
      demo = await startServer({ port: 0, token: "demo-recovery-token", demo: true, storePath: null, fetchImpl: spy })
      if (previous === undefined) delete process.env.RECOVERY_URL
      else process.env.RECOVERY_URL = previous
      const o = `http://127.0.0.1:${demo.port}`
      const stateRes = await fetch(`${o}/api/state`, { headers: { "X-Manager-Token": demo.token } })
      expect(stateRes.status).toBe(200)
      const state = await stateRes.json() as any
      expect(state.recovery.connected).toBe(false)
      expect(state.recovery.state).toBe("unconnected")
      const recoveryRes = await fetch(`${o}/api/recovery`, { headers: { "X-Manager-Token": demo.token } })
      expect(recoveryRes.status).toBe(200)
      expect((await recoveryRes.json() as any).state).toBe("unconnected")
      expect(calls).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.RECOVERY_URL
      else process.env.RECOVERY_URL = previous
      if (demo) await demo.stop()
    }
  })
})

describe("recovery client is read-only and never relabels observed-active as live", () => {
  test("default unconnected", async () => {
    const r = await new RecoveryClient({ baseUrl: null }).read()
    expect(r.connected).toBe(false)
    expect(r.live).toBe(false)
    expect(r.state).toBe("unconnected")
  })
  test("preserves observed-active with live=false", async () => {
    const fake = (async (input: string | URL) => {
      const u = String(input)
      if (u.endsWith("/healthz")) return Response.json({ status: "ok", readOnly: true, probe: false, unrest: false })
      return Response.json({ state: "observed-active", disclaimer: "not live", cooling: 2 })
    }) as typeof fetch
    const r = await new RecoveryClient({ baseUrl: "http://127.0.0.1:8090", fetchImpl: fake }).read()
    expect(r.connected).toBe(true)
    expect(r.live).toBe(false)
    expect(r.state).toBe("observed-active")
    expect(r.disclaimer).toContain("not live")
  })
  test("non-loopback recovery URL is rejected", () => {
    expect(() => new RecoveryClient({ baseUrl: "http://example.com:8090" })).toThrow()
    expect(() => new RecoveryClient({ baseUrl: "http://127.0.0.1:8090/path" })).toThrow()
    expect(() => new RecoveryClient({ baseUrl: "http://user:pass@127.0.0.1:8090" })).toThrow()
  })
})
