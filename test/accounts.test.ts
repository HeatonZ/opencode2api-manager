import { describe, expect, test } from "bun:test"
import * as providers from "../src/providers"
import { createAggregateProvider, PLACEHOLDER_BASE_URL, type AggregateProviderContext } from "../src/aggregate-provider"
import { defaultProviderConfigs } from "../src/provider-config"
import { INSTANCE_IDS } from "../src/registry"
import type { FetchLike, ProviderModel } from "../src/upstream"

const auth = (key: string) => ({ type: "api", key })
const setup = (fetchImpl: FetchLike, extra: Partial<AggregateProviderContext> = {}) => {
  const entries = defaultProviderConfigs().map((e, i) => ({ ...e, endpoint: `http://instance-${i}.test/v1`, apiKey: `test-secret-${e.id}` }))
  const ctx = { configs: () => entries, fetchImpl, ...extra }
  const aggregate = createAggregateProvider(ctx)
  // The second context injects the same config snapshot/transport for account mode.
  const hooks = providers.singleProviderHooks(aggregate, ctx)
  return { hooks, entries, aggregate }
}
const catalog = () => Response.json({ data: [
  { id: "free", cost: { input: 0 } }, { id: "paid", cost: { input: 1 } },
  { id: "big-pickle", cost: { input: 99 } },
] })
const load = async (hooks: ReturnType<typeof providers.singleProviderHooks>, key: string) => {
  const result = await hooks.auth.loader(async () => auth(key))
  return { baseURL: result.baseURL as string, fetch: result.fetch as FetchLike }
}

describe("sixteen account hooks", () => {
  test("parseAccountKey accepts registry IDs and non-empty arbitrary labels only", () => {
    const parse = (providers as unknown as { parseAccountKey: (key: unknown) => string | undefined }).parseAccountKey
    expect(typeof parse).toBe("function")
    for (const id of INSTANCE_IDS) {
      expect(parse(id)).toBe(id)
      expect(parse(`${id}:local`)).toBe(id)
      expect(parse(`${id}:标签:two`)).toBe(id)
    }
    for (const key of [undefined, null, 1, {}, "", "local", "unknown:local", "my-17", "my-1:", "my-1:  ", " my-1", "MY-1:local", "my-1 :local"]) expect(parse(key)).toBeUndefined()
  })

  test("one provider exposes 16 accounts with single=false and informative API method", async () => {
    const { hooks } = setup(async () => catalog())
    const cfg: Record<string, any> = {}
    await hooks.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual(["opencode2api"])
    expect(hooks.provider.id).toBe("opencode2api")
    expect(hooks.auth.provider).toBe("opencode2api")
    expect(hooks.auth.single).toBe(false)
    expect(hooks.auth.maxAccounts).toBe(16)
    expect(hooks.auth.methods[0]).toMatchObject({ type: "api" })
    expect(hooks.auth.methods[0].label).toContain("实例ID:本地标识")
    expect(hooks.auth.methods[0].placeholder).toContain("my-1:local")
  })

  test("all 16 loaders use real instance endpoints and concurrent requests never mix keys", async () => {
    const seen: Array<{ url: string; key: string | null }> = []
    const { hooks, entries } = setup(async (input, init) => {
      const req = new Request(input, init)
      seen.push({ url: req.url, key: req.headers.get("authorization") })
      return Response.json({ ok: true })
    })
    await Promise.all(entries.map(async (entry) => {
      const loaded = await load(hooks, `${entry.id}:local`)
      expect(loaded.baseURL).toBe(entry.endpoint)
      expect(loaded.baseURL).not.toContain("opencode2api.local")
      await loaded.fetch(`${loaded.baseURL}/chat/completions`, { method: "POST", body: "{}" })
    }))
    expect(seen.length).toBe(16)
    for (const entry of entries) expect(seen.find((s) => s.url === `${entry.endpoint}/chat/completions`)?.key).toBe(`Bearer ${entry.apiKey}`)
  })

  test("each account discovers only itself, filters models and has isolated refresh/cache", async () => {
    let now = 0
    const seen: Request[] = []
    const seenInits: RequestInit[] = []
    const { hooks, entries } = setup(async (input, init) => { seen.push(new Request(input, init)); seenInits.push(init ?? {}); return catalog() }, { now: () => now })
    for (const entry of entries) {
      const models = await hooks.provider.models(undefined, { auth: auth(`${entry.id}:local`) })
      expect(Object.keys(models!)).toEqual(["free", "big-pickle"])
      expect(models!.free.api.url).toBe(entry.endpoint)
    }
    expect(seen.length).toBe(16)
    for (let i = 0; i < entries.length; i++) {
      expect(seen[i].url).toBe(`${entries[i].endpoint}/models`)
      expect(seen[i].headers.get("authorization")).toBe(`Bearer ${entries[i].apiKey}`)
      expect(seenInits[i].redirect).toBe("error")
      expect(seenInits[i].credentials).toBe("omit")
      expect(seen[i].signal.aborted).toBe(false)
    }
    await hooks.provider.models(undefined, { auth: auth("my-1:other-label") })
    expect(seen.length).toBe(16)
    await hooks.provider.models(undefined, { auth: auth("my-1:local"), refresh: true })
    expect(seen.length).toBe(17)
    now = 30_001
    await hooks.provider.models(undefined, { auth: auth("my-1:local") })
    expect(seen.length).toBe(18)
    entries[0].apiKey = "new-test-secret"
    await hooks.provider.models(undefined, { auth: auth("my-1:local") })
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer new-test-secret")
    const loaded = await load(hooks, "my-1:local")
    entries[0].apiKey = "latest-test-secret"
    await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer latest-test-secret")
  })

  test("single fetch cleans merged headers, preserves body and query, rejects other origins/paths", async () => {
    const seen: Request[] = []
    const seenInits: RequestInit[] = []
    const { hooks, entries } = setup(async (input, init) => { seen.push(new Request(input, init)); seenInits.push(init ?? {}); return Response.json({ ok: true }) })
    const loaded = await load(hooks, "my-1:local")
    const source = new Request(`${loaded.baseURL}/chat/completions?stream=1`, {
      method: "POST", body: "body", headers: { cookie: "secret", authorization: "Bearer local", "x-api-key": "other", "proxy-authorization": "secret", connection: "x-remove", "x-remove": "secret", "x-keep": "yes" },
    })
    await loaded.fetch(source, { headers: { "api-key": "other", "x-goog-api-key": "other" } })
    expect(seen[0].url).toBe(`${entries[0].endpoint}/chat/completions?stream=1`)
    expect(await seen[0].text()).toBe("body")
    for (const header of ["cookie", "x-api-key", "api-key", "x-goog-api-key", "proxy-authorization", "connection", "x-remove"]) expect(seen[0].headers.has(header)).toBe(false)
    expect(seen[0].headers.get("authorization")).toBe(`Bearer ${entries[0].apiKey}`)
    expect(seen[0].headers.get("x-keep")).toBe("yes")
    expect(seenInits[0].redirect).toBe("error")
    expect(seenInits[0].credentials).toBe("omit")
    for (const url of ["http://other.test/v1/chat/completions", "http://u:p@instance-0.test/v1/chat/completions", "http://instance-0.test/elsewhere", "http://instance-0.test/v10/chat", "http://instance-0.test/v1/../elsewhere"]) await expect(loaded.fetch(url)).rejects.toThrow()
    expect(seen.length).toBe(1)
  })

  test.each([429, 502, 504])("single fetch caps %s without cross-instance retries or cooldown switching", async (status) => {
    let calls = 0
    const { hooks } = setup(async () => { calls++; return new Response("upstream failed", { status, headers: { "retry-after": "99999", "retry-after-ms": "99999999" } }) })
    const loaded = await load(hooks, "my-1:local")
    for (let i = 0; i < 2; i++) {
      const res = await loaded.fetch(`${loaded.baseURL}/chat/completions`)
      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe("3600")
      expect(res.headers.get("retry-after-ms")).toBe("3600000")
    }
    expect(calls).toBe(2)
  })

  test("failed fetch/discovery redact upstream secrets and never try other accounts", async () => {
    let calls = 0
    const { hooks, entries } = setup(async () => { calls++; throw new Error("test-secret-my-1 http://u:p@host") })
    const loaded = await load(hooks, "my-1:local")
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("opencode2api instance request failed")
    await expect(hooks.provider.models(undefined, { auth: auth("my-1:local") })).rejects.toThrow("opencode2api instance model discovery failed")
    expect(calls).toBe(2)
    entries[0].enabled = false
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("not configured or enabled")
    await expect(hooks.provider.models(undefined, { auth: auth("my-1:local") })).rejects.toThrow("not configured or enabled")
    entries[0].enabled = true
    entries[0].apiKey = ""
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("not configured or enabled")
    expect(calls).toBe(2)
  })

  test("account config changes bypass stale discovery and bind new endpoints only", async () => {
    let now = 100
    const seen: Request[] = []
    const { hooks, entries } = setup(async (input, init) => { seen.push(new Request(input, init)); return catalog() }, { now: () => now })
    const first = await load(hooks, "my-1:local")
    await hooks.provider.models(undefined, { auth: auth("my-1:local") })
    entries[0].apiKey = "rotated-test-secret"
    await hooks.provider.models(undefined, { auth: auth("my-1:local") })
    expect(seen.length).toBe(2)
    expect(seen[1].headers.get("authorization")).toBe("Bearer rotated-test-secret")
    entries[0].endpoint = "http://changed-instance.test/v1"
    await expect(first.fetch(`${first.baseURL}/chat/completions`)).rejects.toThrow("opencode2api instance request failed")
    expect(seen.length).toBe(2)
    const second = await load(hooks, "my-1:local")
    expect(second.baseURL).toBe("http://changed-instance.test/v1")
    await second.fetch(`${second.baseURL}/chat/completions`)
    expect(seen.at(-1)?.url).toBe("http://changed-instance.test/v1/chat/completions")
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-test-secret")
  })

  test("a registered account absent from configuration never falls back to aggregate transport", async () => {
    const aggregate = createAggregateProvider({ configs: () => [], fetchImpl: async () => Response.json({}) })
    const hooks = providers.singleProviderHooks(aggregate, { configs: () => [], fetchImpl: async () => Response.json({}) })
    await expect(hooks.auth.loader(async () => auth("my-1:local"))).rejects.toThrow("endpoint unavailable")
    await expect(hooks.provider.models(undefined, { auth: auth("my-1:local") })).rejects.toThrow("not configured or enabled")
  })

  test("discovery uses a 10s deadline and preserves caller cancellation", async () => {
    let signal: AbortSignal | undefined
    const { hooks } = setup(async (_input, init) => { signal = init?.signal ?? undefined; return catalog() })
    const controller = new AbortController()
    await hooks.provider.models(undefined, { auth: auth("my-1"), signal: controller.signal })
    controller.abort()
    expect(signal?.aborted).toBe(true)
    const aborted = new AbortController()
    aborted.abort()
    await expect(hooks.provider.models(undefined, { auth: auth("my-2"), signal: aborted.signal })).rejects.toThrow()
  })

  test("discovery aborts at the default 10s deadline with a redacted error", async () => {
    const { hooks } = setup(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("test-secret-my-1")), { once: true })
    }))
    // Bun's AbortSignal.timeout timer is unref'ed; keep the fake network operation alive.
    const keepAlive = setInterval(() => {}, 100)
    try {
      const started = performance.now()
      await expect(hooks.provider.models(undefined, { auth: auth("my-1:local") })).rejects.toThrow("opencode2api instance model discovery failed")
      expect(performance.now() - started).toBeGreaterThanOrEqual(9_900)
      expect(performance.now() - started).toBeLessThan(12_000)
    } finally {
      clearInterval(keepAlive)
    }
  }, 15_000)

  test("upstream error bodies and headers cannot echo any account credentials", async () => {
    const { hooks } = setup(async () => new Response("test-secret-my-1 my-1:local", { status: 429, headers: { "retry-after": "99999", "x-debug-key": "test-secret-my-1" } }))
    const loaded = await load(hooks, "my-1:local")
    const response = await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("3600")
    expect(await response.text()).not.toContain("test-secret-my-1")
    expect(JSON.stringify([...response.headers])).not.toContain("test-secret-my-1")
  })

  test("unrecognized local keys retain aggregate mode including forced refresh", async () => {
    let calls = 0
    const { hooks, aggregate } = setup(async () => { calls++; return catalog() })
    for (const key of ["local", "unknown:local"]) {
      const loaded = await load(hooks, key)
      expect(loaded.baseURL).toBe(PLACEHOLDER_BASE_URL)
      expect(loaded.fetch).toBe(aggregate.fetch)
      const models = await hooks.provider.models(undefined, { auth: auth(key) })
      expect(Object.keys(models!)).toEqual(["free", "big-pickle"])
    }
    expect(calls).toBe(16)
    await hooks.provider.models(undefined, { auth: auth("local"), refresh: true })
    expect(calls).toBe(32)
    expect(await hooks.auth.loader(async () => undefined)).toEqual({})
    expect(await hooks.provider.models(undefined, {})).toBeUndefined()
  })
})
