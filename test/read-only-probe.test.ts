import { afterEach, describe, expect, test } from "bun:test"
import { startServer, type RunningServer } from "../src/server"
import { REGISTRY, getInstance } from "../src/registry"

const TOKEN = "local-harness-token"
const ENV_KEY = "OPENCODE2API_MANAGER_PROBE_ALLOWLIST"

const MY1_HEALTH_URL = getInstance("my-1")!.healthUrl
const MY2_HEALTH_URL = getInstance("my-2")!.healthUrl

const realInstance = (instance: { id: string }): boolean => REGISTRY.some((r) => r.id === instance.id)

/** Spy fetch：记录每个请求 URL，默认对白名单探测返回 200 的 models 列表。 */
function spyFetch(responses: Record<string, () => Response> = {}) {
  const calls: string[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    expect(init?.method).toBe("GET")
    expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("authorization")).toBeNull()
    expect(new Headers(init?.headers).get("cookie")).toBeNull()
    const handler = responses[url]
    if (handler) return handler()
    return Response.json({ object: "list", data: [] })
  }) as unknown as typeof fetch
  return { calls, impl }
}

const openServers: RunningServer[] = []
async function start(opts: Parameters<typeof startServer>[0]): Promise<RunningServer> {
  const app = await startServer(opts)
  openServers.push(app)
  return app
}

async function apiState(app: RunningServer): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { "X-Manager-Token": app.token } })
  expect(res.status).toBe(200)
  return res.json()
}

const savedEnv = process.env[ENV_KEY]
const savedRecoveryEnv = process.env.RECOVERY_URL
afterEach(async () => {
  if (savedEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = savedEnv
  if (savedRecoveryEnv === undefined) delete process.env.RECOVERY_URL
  else process.env.RECOVERY_URL = savedRecoveryEnv
  while (openServers.length > 0) await openServers.pop()!.stop()
})

describe("read-only probe wiring (real mode)", () => {
  test("default: when no host resolves, probe stays unconnected and zero network probing", async () => {
    delete process.env[ENV_KEY]
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, fetchImpl: impl, inspectionIntervalMs: 10, resolveHost: async () => false })
    expect(app.manager.snapshotView().connected).toBe(false)
    const state = await apiState(app)
    expect(state.connected).toBe(false)
    expect(state.banner).toContain("真实模式")
    expect(state.banner).toContain("远端控制驱动未启用")
    expect(state.banner).not.toContain("只读健康探针已启用")

    const checked = await app.manager.check("my-1")
    expect(checked.result.status).toBe("unchecked")
    expect(checked.result.reason).toBe("not_connected")
    expect(checked.state.instances.find((i) => i.id === "my-1")!.lastHealth).toBe("unchecked")

    await Bun.sleep(40)
    expect(calls).toEqual([])
  })

  test("allowlist of one instance probes only that instance; others stay unchecked/probe_url_not_allowed", async () => {
    delete process.env[ENV_KEY]
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: ["my-1"], fetchImpl: impl })
    expect(app.manager.snapshotView().connected).toBe(true)
    const state = await apiState(app)
    expect(state.banner).toContain("真实模式：只读健康探针已启用（仅白名单实例）；远端控制驱动未启用，不会自动重启或修改任何服务。")

    const out = await app.manager.checkAll()
    expect(calls).toEqual([MY1_HEALTH_URL])
    expect(calls).not.toContain(MY2_HEALTH_URL)

    const row = (id: string) => out.state.instances.find((i) => i.id === id)!
    expect(row("my-1").lastHealth).toBe("healthy")
    expect(row("my-1").lastCheckSource).toBe("real")
    expect(row("my-2").lastHealth).toBe("unchecked")
    expect(row("my-2").lastError).toBe("probe_url_not_allowed")
    expect(row("mir-1").lastError).toBe("probe_url_not_allowed")
  })

  test("allowlist only accepts instance IDs, never arbitrary URLs", async () => {
    delete process.env[ENV_KEY]
    const { calls, impl } = spyFetch()
    const app = await start({
      port: 0,
      token: TOKEN,
      storePath: null,
      demo: false,
      probeAllowIds: ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:1/", "my-99", "   ", ""],
      fetchImpl: impl,
    })
    // 全部解析失败 -> 白名单为空 -> 退回 UnconnectedProbe，完全不发请求。
    expect(app.manager.snapshotView().connected).toBe(false)
    await app.manager.checkAll()
    expect(calls).toEqual([])
    const state = await apiState(app)
    expect(state.instances.find((i: any) => i.id === "my-1").lastHealth).toBe("unchecked")
    expect(state.banner).toContain("远端控制驱动未启用")
    await app.stop()

    // 混入合法实例 ID 时，URL 形态的条目仍被丢弃，只探测登记过的 probeUrl。
    const mixed = spyFetch()
    const mixedApp = await start({
      port: 0,
      token: TOKEN,
      storePath: null,
      demo: false,
      probeAllowIds: ["http://169.254.169.254/latest/meta-data/", "my-1", "http://127.0.0.1:1/v1/models"],
      fetchImpl: mixed.impl,
    })
    expect(mixedApp.manager.snapshotView().connected).toBe(true)
    await mixedApp.manager.checkAll()
    expect(mixed.calls).toEqual([MY1_HEALTH_URL])
    expect(mixed.calls.some((u) => u.includes("169.254.169.254"))).toBe(false)
  })

  test("env allowlist parses instance IDs and silently drops unknown or URL-shaped entries", async () => {
    process.env[ENV_KEY] = ` my-1 , bogus-id , http://169.254.169.254/latest/meta-data/ , ${MY2_HEALTH_URL} ,my-3`
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, fetchImpl: impl })
    expect(app.manager.snapshotView().connected).toBe(true)
    await app.manager.checkAll()
    expect([...calls].sort()).toEqual([MY1_HEALTH_URL, getInstance("my-3")!.healthUrl].sort())
    expect(calls.every((u) => REGISTRY.some((r) => r.healthUrl === u))).toBe(true)
  })

  test("explicit start option wins over the environment allowlist", async () => {
    process.env[ENV_KEY] = "my-2"
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: [], fetchImpl: impl })
    expect(app.manager.snapshotView().connected).toBe(false)
    await app.manager.checkAll()
    expect(calls).toEqual([])
  })

  test("probeTimeoutMs bounds a hanging probe as a transport failure", async () => {
    delete process.env[ENV_KEY]
    const hang = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
    })) as unknown as typeof fetch
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: ["my-1"], probeTimeoutMs: 20, fetchImpl: hang })
    const out = await app.manager.check("my-1")
    expect(out.result.restarted).toBe(false)
    const inst = out.state.instances.find((i) => i.id === "my-1")!
    expect(inst.lastHealth).toBe("unhealthy")
    expect(inst.lastOutcome).toBe("transport")
    expect(inst.lastError).toBe("probe_timeout")
  })

  test("background inspection only runs when the probe is enabled, and stops after stop()", async () => {
    delete process.env[ENV_KEY]
    const off = spyFetch()
    const offApp = await start({ port: 0, token: TOKEN, storePath: null, demo: false, fetchImpl: off.impl, inspectionIntervalMs: 10, resolveHost: async () => false })
    await Bun.sleep(50)
    expect(off.calls).toEqual([])
    expect(offApp.manager.snapshotView().lastCheckAllAt).toBeNull()
    await offApp.stop()

    const on = spyFetch()
    const onApp = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: ["my-1"], fetchImpl: on.impl, inspectionIntervalMs: 10 })
    await Bun.sleep(60)
    expect(on.calls.length).toBeGreaterThanOrEqual(1)
    expect(onApp.manager.snapshotView().lastCheckAllAt).not.toBeNull()
    await onApp.stop()
    const frozen = on.calls.length
    await Bun.sleep(40)
    expect(on.calls.length).toBe(frozen)
  })

  test("enabling the probe still cannot restart anything: driver stays unavailable", async () => {
    delete process.env[ENV_KEY]
    const { impl } = spyFetch({ [MY1_HEALTH_URL]: () => new Response("unavailable", { status: 503 }) })
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: ["my-1"], fetchImpl: impl })
    expect(app.manager.snapshotView().connected).toBe(true)
    app.manager.setGlobalAuto(true)
    app.manager.setInstanceAuto("my-1", true)
    await app.manager.check("my-1")
    await app.manager.check("my-1")
    const third = await app.manager.check("my-1")
    expect(third.result.restarted).toBe(false)
    expect(third.result.reason).toBe("driver_unavailable")
    const res = await fetch(`http://127.0.0.1:${app.port}/api/restart`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Manager-Token": app.token, Origin: `http://127.0.0.1:${app.port}` },
      body: JSON.stringify({ id: "my-1", confirm: "my-1" }),
    })
    expect(res.status).toBe(409)
    const body = await res.json() as any
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe("driver_unavailable")
    const state = await apiState(app)
    expect(state.driver.available).toBe(false)
    expect(state.instances.every((i: any) => i.restarts.length === 0)).toBe(true)
    expect(state.instances.every((i: any) => i.controlAvailable === false)).toBe(true)
    expect(state.instances.filter((i: any) => realInstance(i)).length).toBe(16)
  })
})

describe("demo mode stays offline even with an allowlist", () => {
  test("demo mode ignores the probe allowlist env and never probes", async () => {
    process.env[ENV_KEY] = "my-1,my-2"
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: true, fetchImpl: impl, inspectionIntervalMs: 10 })
    const state = await apiState(app)
    expect(state.demo).toBe(true)
    expect(state.connected).toBe(false)
    expect(state.banner).toContain("演示")
    expect(state.banner).not.toContain("只读健康探针已启用")
    await Bun.sleep(50)
    await app.manager.check("my-1")
    expect(calls).toEqual([])
    const after = (await apiState(app)).instances.find((i: any) => i.id === "my-1")
    expect(after.lastCheckSource).toBe("demo")
  })
})

describe("RECOVERY_URL sidecar chain (read-only)", () => {
  function fakeSidecar() {
    const seen: Array<{ method: string; path: string }> = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req: Request) {
        const path = new URL(req.url).pathname
        seen.push({ method: req.method, path })
        if (path === "/healthz") return Response.json({ status: "ok", readOnly: true, probe: false, unrest: false, allowlist: { instances: 16 } })
        if (path === "/status") {
          return Response.json({ mode: "watch", state: "observed-active", disclaimer: "observation only; never a live restingUntil", cooling: 2 })
        }
        return new Response("not found", { status: 404 })
      },
    })
    return { server, seen, url: `http://127.0.0.1:${server.port}` }
  }

  test("a reachable loopback sidecar reports observed-active with live=false", async () => {
    const sidecar = fakeSidecar()
    try {
      process.env.RECOVERY_URL = sidecar.url
      const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, resolveHost: async () => false })
      const state = await apiState(app)
      expect(state.recovery.connected).toBe(true)
      expect(state.recovery.state).toBe("observed-active")
      expect(state.recovery.observedActive).toBe(true)
      expect(state.recovery.live).toBe(false)
      expect(state.recovery.readOnly).toBe(true)
      expect(state.recovery.disclaimer).toContain("never a live restingUntil")
      expect(sidecar.seen.length).toBeGreaterThanOrEqual(2)
      expect(sidecar.seen.every((r) => r.method === "GET")).toBe(true)
      expect(sidecar.seen.every((r) => r.path === "/status" || r.path === "/healthz")).toBe(true)
    } finally {
      await sidecar.server.stop(true)
    }
  })

  test("invalid recovery URLs are rejected without throwing or fetching", async () => {
    for (const recoveryUrl of ["http://example.com:8090", "not-a-url", "http://127.0.0.1:8090/path", "http://127.0.0.1:8090?foo=bar"]) {
      const { calls, impl } = spyFetch()
      const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, probeAllowIds: [], recoveryUrl, fetchImpl: impl })
      const state = await apiState(app)
      expect(state.recovery.connected).toBe(false)
      expect(state.recovery.state).toBe("unconnected")
      expect(state.recovery.live).toBe(false)
      expect(calls).toEqual([])
    }
  })

  test("an unreachable loopback recovery URL degrades to unreachable without throwing", async () => {
    const sidecar = fakeSidecar()
    const recoveryUrl = sidecar.url
    sidecar.server.stop(true)
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, recoveryUrl, resolveHost: async () => false })
    const res = await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { "X-Manager-Token": app.token } })
    expect(res.status).toBe(200)
    const state = await res.json() as any
    expect(state.recovery.connected).toBe(false)
    expect(state.recovery.state).toBe("unreachable")
    expect(state.recovery.live).toBe(false)
    expect(state.recovery.observedActive).toBe(false)
    expect(state.instances.find((i: any) => i.id === "my-1").lastHealth).toBe("unchecked")
  })
})

describe("default read-only probe selection (no explicit allowlist)", () => {
  test("healthUrl is derived from the historical endpoint without credentials", () => {
    for (const row of REGISTRY) {
      expect(row.healthUrl).toBe(row.endpoint.slice(0, -3) + "/healthz")
      expect(row.healthUrl).not.toContain("?")
      expect(row.healthUrl).not.toContain("@")
    }
  })

  test("resolvable hosts are enabled automatically; unresolvable hosts are skipped without network calls", async () => {
    delete process.env[ENV_KEY]
    const { calls, impl } = spyFetch()
    const resolveHost = async (hostname: string) => !hostname.startsWith("opencode2api")
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, fetchImpl: impl, resolveHost })
    expect(app.manager.snapshotView().connected).toBe(true)
    await app.manager.checkAll()
    expect(calls.length).toBeGreaterThan(12)
    expect(calls.every((url) => REGISTRY.some((r) => r.healthUrl === url))).toBe(true)
    expect(calls.some((url) => url.includes("opencode2api:") || url.includes("opencode2api-2:"))).toBe(false)
    expect(calls.every((url) => url.endsWith("/healthz"))).toBe(true)
    const row = app.manager.snapshotView().instances.find((i) => i.id === "nas-1")!
    expect(row.lastHealth).toBe("unchecked")
  })

  test("explicit empty allowlist disables probing even when hosts would resolve", async () => {
    process.env[ENV_KEY] = ""
    const { calls, impl } = spyFetch()
    const app = await start({ port: 0, token: TOKEN, storePath: null, demo: false, fetchImpl: impl, resolveHost: async () => true })
    expect(app.manager.snapshotView().connected).toBe(false)
    await app.manager.checkAll()
    expect(calls).toEqual([])
  })
})
