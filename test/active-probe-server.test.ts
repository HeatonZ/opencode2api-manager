import { afterEach, describe, expect, test } from "bun:test"
import { startServer, type RunningServer } from "../src/server"
import { ProviderConfigStore } from "../src/provider-config"
import { ACTIVE_PROBE_MODEL, type ActiveProbeResult, type ActiveProbeView } from "../src/active-probe"
import { INSTANCE_IDS } from "../src/registry"

const openServers: RunningServer[] = []
async function start(opts: Parameters<typeof startServer>[0]): Promise<RunningServer> {
  const app = await startServer(opts)
  openServers.push(app)
  return app
}
afterEach(async () => {
  for (const app of openServers.splice(0)) await app.stop()
})

function configuredStore(): ProviderConfigStore {
  const store = new ProviderConfigStore({ path: null })
  store.applyPatch([
    { id: "my-1", endpoint: "http://my-1.test/v1", apiKey: "sk-key-my-1", enabled: true },
    { id: "my-2", endpoint: "http://my-2.test/v1", apiKey: "sk-key-my-2", enabled: true },
    { id: "my-3", endpoint: "http://my-3.test/v1", apiKey: "sk-key-my-3", enabled: false },
  ])
  return store
}

interface UpstreamCall {
  url: string
  init: RequestInit
}

function fakeUpstream(calls: UpstreamCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    if (url === "http://my-1.test/v1/chat/completions") {
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "pong" } }],
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url === "http://my-2.test/v1/chat/completions") {
      return new Response(JSON.stringify({
        type: "error",
        error: { type: "FreeUsageLimitError", message: "Free usage limit exceeded" },
      }), { status: 429, headers: { "content-type": "application/json" } })
    }
    return new Response("unexpected", { status: 500 })
  }) as unknown as typeof fetch
}

function apiHeaders(app: RunningServer): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "X-Manager-Token": app.token,
    Origin: `http://127.0.0.1:${app.port}`,
  }
}

async function api(app: RunningServer, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${app.port}/${path}`, {
    ...init,
    headers: { ...apiHeaders(app), ...(init.headers ?? {}) },
  })
}

describe("active probe API", () => {
  test("single-instance probe returns served, caches in state and audits without touching health", async () => {
    const calls: UpstreamCall[] = []
    const app = await start({
      port: 0,
      storePath: null,
      providerConfig: configuredStore(),
      fetchImpl: fakeUpstream(calls),
      probeAllowIds: [],
      cooldownEnabled: false,
    })

    const before = await (await api(app, "api/state")).json() as any
    expect(before.activeProbe).toEqual({ model: ACTIVE_PROBE_MODEL, results: [] })

    const res = await api(app, "api/active-probe", { method: "POST", body: JSON.stringify({ id: "my-1" }) })
    expect(res.status).toBe(200)
    const out = await res.json() as any
    expect(out.ok).toBe(true)
    expect(out.model).toBe("big-pickle")
    expect(out.results).toHaveLength(1)
    expect(out.results[0]).toMatchObject({ id: "my-1", outcome: "served", httpStatus: 200, reason: "json_content" })
    expect(out.state.activeProbe.results.map((row: ActiveProbeResult) => row.id)).toEqual(["my-1"])

    // 主动探测只做展示：不写健康/失败计数，也不触发任何策略或冷却字段。
    expect(out.state.instances.every((row: any) => row.lastHealth === "unchecked" && row.failures === 0)).toBe(true)
    const audit = out.state.audit.filter((entry: any) => entry.event === "active_probe")
    expect(audit).toHaveLength(1)
    expect(audit[0].instanceId).toBe("my-1")
    expect(audit[0].message).toContain("big-pickle")
    expect(audit[0].message).toContain("可服务 1")

    // 请求形状：经该实例自己的 endpoint + key 发一次最小 big-pickle 请求。
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("http://my-1.test/v1/chat/completions")
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer sk-key-my-1")
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: "big-pickle",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
      stream: false,
    })

    const cached = await (await api(app, "api/active-probe")).json() as any
    expect(cached.ok).toBe(true)
    expect(cached.model).toBe("big-pickle")
    expect(cached.results).toHaveLength(1)
    expect(cached.results[0].id).toBe("my-1")
  })

  test("probing all 16 instances reports quota separately and skips unconfigured/disabled ones without network calls", async () => {
    const calls: UpstreamCall[] = []
    const app = await start({
      port: 0,
      storePath: null,
      providerConfig: configuredStore(),
      fetchImpl: fakeUpstream(calls),
      probeAllowIds: [],
      cooldownEnabled: false,
    })
    const res = await api(app, "api/active-probe", { method: "POST", body: "{}" })
    expect(res.status).toBe(200)
    const out = await res.json() as any
    expect(out.results.map((row: ActiveProbeResult) => row.id)).toEqual([...INSTANCE_IDS])
    expect(out.results).toHaveLength(16)
    const byId = new Map<string, ActiveProbeResult>(out.results.map((row: ActiveProbeResult) => [row.id, row]))
    expect(byId.get("my-1")).toMatchObject({ outcome: "served" })
    expect(byId.get("my-2")).toMatchObject({ outcome: "quota", httpStatus: 429, reason: "quota_exhausted" })
    expect(byId.get("my-3")).toMatchObject({ outcome: "skipped", reason: "disabled" })
    // 默认配置里 16 个实例都有 endpoint，但没在页面填过 key 的实例是 missing_key。
    expect(byId.get("my-4")).toMatchObject({ outcome: "skipped", reason: "missing_key" })
    expect(calls.map((call) => call.url).sort()).toEqual([
      "http://my-1.test/v1/chat/completions",
      "http://my-2.test/v1/chat/completions",
    ])
    expect(out.state.activeProbe.results).toHaveLength(16)
    const audit = out.state.audit.filter((entry: any) => entry.event === "active_probe").at(-1)
    expect(audit.instanceId).toBeUndefined()
    expect(audit.message).toContain("16 个实例")
    expect(audit.message).toContain("可服务 1")
    expect(audit.message).toContain("额度用完 1")
    expect(audit.message).toContain("跳过 14")
    expect(audit.details).toMatchObject({ model: "big-pickle", served: 1, quota: 1, skipped: 14 })
  })

  test("invalid ids, extra fields, malformed JSON and missing tokens are rejected without upstream calls", async () => {
    const calls: UpstreamCall[] = []
    const app = await start({
      port: 0,
      storePath: null,
      providerConfig: configuredStore(),
      fetchImpl: fakeUpstream(calls),
      probeAllowIds: [],
      cooldownEnabled: false,
    })
    for (const [body, code] of [
      [JSON.stringify({ id: "missing" }), "invalid_instance"],
      [JSON.stringify({ id: "MY-1" }), "invalid_instance"],
      [JSON.stringify({ id: 3 }), "invalid_instance"],
      [JSON.stringify({ id: "my-1", extra: true }), "invalid_body"],
      ["{bad", "invalid_json"],
      ["[]", "invalid_json"],
    ] as const) {
      const res = await api(app, "api/active-probe", { method: "POST", body })
      expect(res.status).toBe(400)
      const out = await res.json() as any
      expect(out.ok).toBe(false)
      expect(out.error.code).toBe(code)
    }
    const noToken = await fetch(`http://127.0.0.1:${app.port}/api/active-probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })
    expect(noToken.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  test("demo mode disables active probing on both GET and POST and keeps state free of activeProbe", async () => {
    const calls: UpstreamCall[] = []
    const app = await start({
      port: 0,
      demo: true,
      cooldownEnabled: false,
      fetchImpl: fakeUpstream(calls),
    })
    for (const init of [{ method: "GET" }, { method: "POST", body: "{}" }] as RequestInit[]) {
      const res = await api(app, "api/active-probe", init)
      expect(res.status).toBe(400)
      const out = await res.json() as any
      expect(out.error.code).toBe("demo_mode")
    }
    const state = await (await api(app, "api/state")).json() as any
    expect(state.demo).toBe(true)
    expect("activeProbe" in state).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test("an injected active probe service is used instead of the built-in one", async () => {
    let seenIds: string[] = []
    const view: ActiveProbeView = { model: "big-pickle", results: [] }
    const fake = {
      async probe(id: string): Promise<ActiveProbeResult> {
        return { id, at: 1, model: "big-pickle", outcome: "served", httpStatus: 200, latencyMs: 1, reason: "json_content" }
      },
      async probeMany(ids: readonly string[]): Promise<ActiveProbeResult[]> {
        seenIds = [...ids]
        return Promise.all(ids.map((id) => this.probe(id)))
      },
      latest: () => view,
    }
    const app = await start({
      port: 0,
      storePath: null,
      probeAllowIds: [],
      cooldownEnabled: false,
      activeProbe: fake,
    })
    const res = await api(app, "api/active-probe", { method: "POST", body: "{}" })
    expect(res.status).toBe(200)
    expect(seenIds).toEqual([...INSTANCE_IDS])
    const out = await res.json() as any
    expect(out.results).toHaveLength(16)
    expect(out.state.activeProbe).toEqual(view)
  })
})
