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
  app = await startServer({ port: 0, token: "test-token-0123456789", storePath: path.join(dir, "state.json"), demo: false })
  token = app.token
  origin = `http://127.0.0.1:${app.port}`
})
afterAll(async () => {
  await app.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

const api = (pathname: string, init: RequestInit = {}) => fetch(`${origin}${pathname}`, init)

describe("local HTTP security", () => {
  test("HTML is same-origin only and injects the session token", async () => {
    const res = await api("/")
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'")
    const html = await res.text()
    expect(html).toContain("opencode2api")
    expect(html).toContain(token)
    const cross = await api("/", { headers: { "Sec-Fetch-Site": "cross-site" } })
    expect(cross.status).toBe(403)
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
    expect((await api("/api/settings/global-auto", { ...base, headers: { ...base.headers, Origin: "null" } })).status).toBe(403)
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
