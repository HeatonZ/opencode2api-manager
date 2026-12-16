import { describe, expect, test } from "bun:test"
import * as providers from "../src/providers"
import {
  AGGREGATE_REQUEST_ERROR,
  PLACEHOLDER_BASE_URL,
  createAggregateProvider,
  type AggregateProviderContext,
} from "../src/aggregate-provider"
import { defaultProviderConfigs } from "../src/provider-config"
import { INSTANCE_IDS } from "../src/registry"
import type { FetchLike, ProviderAuth, ProviderModel } from "../src/upstream"

const auth = (key: string, extra: Partial<ProviderAuth> = {}): ProviderAuth => ({ type: "api", key, ...extra })
/** Magpie 原生账号：登录 prompt 的实例 ID 存进 auth.metadata.email，key 只是本地占位。 */
const account = (email: unknown, key = "local"): ProviderAuth =>
  ({ type: "api", key, metadata: { email } }) as ProviderAuth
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
const load = async (hooks: ReturnType<typeof providers.singleProviderHooks>, identity: string | ProviderAuth) => {
  const result = await hooks.auth.loader(async () => (typeof identity === "string" ? auth(identity) : identity))
  return { baseURL: result.baseURL as string, fetch: result.fetch as FetchLike }
}

describe("account identity (Magpie native metadata)", () => {
  test("metadata.email identifies the instance, and auth.email works as a fallback", () => {
    for (const id of INSTANCE_IDS) {
      expect(providers.parseAccount(account(id))).toEqual({ mode: "instance", instanceId: id })
      expect(providers.parseAccount(auth("local", { email: id }))).toEqual({ mode: "instance", instanceId: id })
      expect(providers.parseAccount(account(` ${id} `))).toEqual({ mode: "instance", instanceId: id })
      // metadata wins over a legacy key prefix: the account is whichever instance the prompt says.
      expect(providers.parseAccount(account(id, "my-2:local"))).toEqual({ mode: "instance", instanceId: id })
      expect(providers.accountMetadataEmail(account(id))).toBe(id)
    }
  })

  test("only an exact local placeholder key without metadata falls back to the aggregate", () => {
    expect(providers.parseAccount(auth("local"))).toEqual({ mode: "aggregate" })
    expect(providers.parseAccount(account(""))).toEqual({ mode: "aggregate" })
    expect(providers.parseAccount(account("   "))).toEqual({ mode: "aggregate" })
    for (const key of ["local-login-key", "local ", " local", "LOCAL", "local2", "local:local"]) {
      expect(providers.parseAccount(auth(key))).toEqual({ mode: "unrecognized" })
    }
  })

  test("invalid metadata.email and malformed legacy keys are unrecognized, never aggregate", () => {
    for (const email of ["my-17", "my-0", "MY-1", "unknown", "my-1:local", "local", "my-1\nmy-2", "my-1 my-2"]) {
      expect(providers.parseAccount(account(email))).toEqual({ mode: "unrecognized" })
    }
    // Invalid metadata is not rescued by a `local` placeholder key either.
    expect(providers.parseAccount(account("my-17", "local"))).toEqual({ mode: "unrecognized" })
    for (const key of ["my-1:", "my-1:  ", "unknown:local", "my-17", " my-1", "MY-1:local", "my-1 :local"]) {
      expect(providers.parseAccount(auth(key))).toEqual({ mode: "unrecognized" })
    }
    // A non-string metadata value counts as no metadata, so the placeholder key decides.
    expect(providers.parseAccount({ type: "api", key: "local", metadata: { email: 7 } } as ProviderAuth)).toEqual({ mode: "aggregate" })
  })

  test("no account at all (missing auth, blank key, non-api type) is not an identity", () => {
    for (const value of [undefined, null, {}, { type: "api" }, { type: "api", key: "  " }, { type: "oauth", key: "local" }]) {
      expect(providers.parseAccount(value as ProviderAuth | undefined)).toBeNull()
    }
  })

  test("legacy instanceId and instanceId:label keys still identify their instance", () => {
    for (const id of INSTANCE_IDS) {
      expect(providers.parseAccount(auth(id))).toEqual({ mode: "instance", instanceId: id })
      expect(providers.parseAccount(auth(`${id}:local`))).toEqual({ mode: "instance", instanceId: id })
      expect(providers.parseAccount(auth(`${id}:标签:two`))).toEqual({ mode: "instance", instanceId: id })
    }
    for (const key of [undefined, null, 1, {}, "", "local", "unknown:local", "my-17", "my-1:", "my-1:  ", " my-1", "MY-1:local", "my-1 :local"]) {
      expect(providers.parseAccountKey(key)).toBeUndefined()
    }
  })
})

describe("login prompt declaration", () => {
  test("one text prompt asks for the instance ID and validates against the registry", () => {
    const { hooks } = setup(async () => catalog())
    expect(hooks.auth.single).toBe(false)
    // Host semantics of maxAccounts is a concurrency limit, not an account count: not declared here.
    expect("maxAccounts" in hooks.auth).toBe(false)
    const method = hooks.auth.methods[0]
    expect(method).toMatchObject({ type: "api" })
    expect(method.prompts.length).toBe(1)
    const prompt = method.prompts[0]
    expect(prompt).toMatchObject({
      type: "text",
      key: "email",
      message: "实例 ID（如 my-1）",
      placeholder: "my-1",
    })
    expect(typeof prompt.validate).toBe("function")
    // No authorize function is needed: the API key prompt stores the local placeholder.
    expect((method as unknown as Record<string, unknown>).authorize).toBeUndefined()
    for (const id of INSTANCE_IDS) expect(prompt.validate(id)).toBeUndefined()
    expect(prompt.validate(" my-1 ")).toBeUndefined()
    for (const value of ["", "  ", "my-17", "my-0", "MY-1", "local", "my-1:local", "unknown", undefined, null, 7]) {
      expect(prompt.validate(value as string)).toBe(providers.ACCOUNT_PROMPT_INVALID)
    }
    expect(method.placeholder).toContain("local")
  })
})

describe("sixteen account hooks", () => {
  test("one provider exposes 16 accounts with single=false and a local placeholder API method", async () => {
    const { hooks } = setup(async () => catalog())
    const cfg: Record<string, any> = {}
    await hooks.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual(["opencode2api"])
    expect(hooks.provider.id).toBe("opencode2api")
    expect(hooks.auth.provider).toBe("opencode2api")
    expect(hooks.auth.single).toBe(false)
    expect("maxAccounts" in hooks.auth).toBe(false)
    expect(hooks.auth.methods[0].label).toContain("本地占位 key")
  })

  test("metadata.email routes all 16 loaders and models to their own instance only", async () => {
    const seen: Request[] = []
    const { hooks, entries } = setup(async (input, init) => {
      const req = new Request(input, init)
      seen.push(req)
      return req.url.endsWith("/models") ? catalog() : Response.json({ ok: true })
    })
    for (const entry of entries) {
      const loaded = await load(hooks, account(entry.id))
      expect(loaded.baseURL).toBe(entry.endpoint)
      expect(loaded.baseURL).not.toContain("opencode2api.local")
      await loaded.fetch(`${loaded.baseURL}/chat/completions`, { method: "POST", body: "{}" })
    }
    expect(seen.length).toBe(16)
    for (const entry of entries) {
      const hit = seen.find((req) => req.url === `${entry.endpoint}/chat/completions`)
      expect(hit?.headers.get("authorization")).toBe(`Bearer ${entry.apiKey}`)
    }
    seen.length = 0
    for (const entry of entries) {
      const models = await hooks.provider.models(undefined, { auth: account(entry.id) })
      expect(Object.keys(models!)).toEqual(["free", "big-pickle"])
      expect(models!.free.api.url).toBe(entry.endpoint)
    }
    expect(seen.length).toBe(16)
    for (let i = 0; i < entries.length; i++) {
      expect(seen[i].url).toBe(`${entries[i].endpoint}/models`)
      expect(seen[i].headers.get("authorization")).toBe(`Bearer ${entries[i].apiKey}`)
    }
  })

  test("all 16 legacy loaders use real instance endpoints and concurrent requests never mix keys", async () => {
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
      const models = await hooks.provider.models(undefined, { auth: account(entry.id) })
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
    await hooks.provider.models(undefined, { auth: account("my-1") })
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer new-test-secret")
    const loaded = await load(hooks, account("my-1"))
    entries[0].apiKey = "latest-test-secret"
    await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer latest-test-secret")
  })

  test("single fetch cleans merged headers, preserves body and query, rejects other origins/paths", async () => {
    const seen: Request[] = []
    const seenInits: RequestInit[] = []
    const { hooks, entries } = setup(async (input, init) => { seen.push(new Request(input, init)); seenInits.push(init ?? {}); return Response.json({ ok: true }) })
    const loaded = await load(hooks, account("my-1"))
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

  test("single fetch treats an overflowing numeric Retry-After as invalid and emits the five-minute fallback", async () => {
    const { hooks } = setup(async () => new Response("limited", {
      status: 429,
      headers: { "retry-after": "9".repeat(400) },
    }))
    const loaded = await load(hooks, account("my-1"))
    const response = await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("300")
    expect(response.headers.get("retry-after-ms")).toBe("300000")
  })

  test.each([429, 502, 504])("single fetch caps %s without cross-instance retries or cooldown switching", async (status) => {
    let calls = 0
    const { hooks } = setup(async () => { calls++; return new Response("upstream failed", { status, headers: { "retry-after": "99999", "retry-after-ms": "99999999" } }) })
    const loaded = await load(hooks, account("my-1"))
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
    const loaded = await load(hooks, account("my-1"))
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("opencode2api instance request failed")
    await expect(hooks.provider.models(undefined, { auth: account("my-1") })).rejects.toThrow("opencode2api instance model discovery failed")
    expect(calls).toBe(2)
    entries[0].enabled = false
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("not configured or enabled")
    await expect(hooks.provider.models(undefined, { auth: account("my-1") })).rejects.toThrow("not configured or enabled")
    entries[0].enabled = true
    entries[0].apiKey = ""
    await expect(loaded.fetch(`${loaded.baseURL}/chat/completions`)).rejects.toThrow("not configured or enabled")
    expect(calls).toBe(2)
  })

  test("account config changes bypass stale discovery and bind new endpoints only", async () => {
    let now = 100
    const seen: Request[] = []
    const { hooks, entries } = setup(async (input, init) => { seen.push(new Request(input, init)); return catalog() }, { now: () => now })
    const first = await load(hooks, account("my-1"))
    await hooks.provider.models(undefined, { auth: account("my-1") })
    entries[0].apiKey = "rotated-test-secret"
    await hooks.provider.models(undefined, { auth: account("my-1") })
    expect(seen.length).toBe(2)
    expect(seen[1].headers.get("authorization")).toBe("Bearer rotated-test-secret")
    entries[0].endpoint = "http://changed-instance.test/v1"
    await expect(first.fetch(`${first.baseURL}/chat/completions`)).rejects.toThrow("opencode2api instance request failed")
    expect(seen.length).toBe(2)
    const second = await load(hooks, account("my-1"))
    expect(second.baseURL).toBe("http://changed-instance.test/v1")
    await second.fetch(`${second.baseURL}/chat/completions`)
    expect(seen.at(-1)?.url).toBe("http://changed-instance.test/v1/chat/completions")
    expect(seen.at(-1)?.headers.get("authorization")).toBe("Bearer rotated-test-secret")
  })

  test("a registered account absent from configuration never falls back to aggregate transport", async () => {
    const aggregate = createAggregateProvider({ configs: () => [], fetchImpl: async () => Response.json({}) })
    const hooks = providers.singleProviderHooks(aggregate, { configs: () => [], fetchImpl: async () => Response.json({}) })
    await expect(hooks.auth.loader(async () => account("my-1"))).rejects.toThrow("endpoint unavailable")
    await expect(hooks.provider.models(undefined, { auth: account("my-1") })).rejects.toThrow("not configured or enabled")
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
      await expect(hooks.provider.models(undefined, { auth: account("my-1") })).rejects.toThrow("opencode2api instance model discovery failed")
      expect(performance.now() - started).toBeGreaterThanOrEqual(9_900)
      expect(performance.now() - started).toBeLessThan(12_000)
    } finally {
      clearInterval(keepAlive)
    }
  }, 15_000)

  test("upstream error bodies and headers cannot echo any account credentials", async () => {
    const { hooks } = setup(async () => new Response("test-secret-my-1 my-1:local", { status: 429, headers: { "retry-after": "99999", "x-debug-key": "test-secret-my-1" } }))
    const loaded = await load(hooks, account("my-1"))
    const response = await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("3600")
    expect(await response.text()).not.toContain("test-secret-my-1")
    expect(JSON.stringify([...response.headers])).not.toContain("test-secret-my-1")
  })

  test.each([400, 401])("account mode %s returns a fixed JSON error with no upstream body or headers", async (status) => {
    const { hooks } = setup(async () => new Response("test-secret-my-1 upstream echo", {
      status,
      headers: { "x-debug-key": "test-secret-my-1", "x-upstream-trace": "trace-123" },
    }))
    const loaded = await load(hooks, account("my-1"))
    const response = await loaded.fetch(`${loaded.baseURL}/chat/completions`)
    expect(response.status).toBe(status)
    expect([...response.headers.keys()].sort()).toEqual(["content-type"])
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({ error: { message: "opencode2api instance request failed", type: "upstream_error" } })
    expect(body).not.toContain("test-secret-my-1")
    expect(body).not.toContain("trace-123")
  })
})

describe("unrecognized accounts and the legacy local aggregate", () => {
  test("malformed keys and invalid metadata are rejected without touching any instance", async () => {
    let calls = 0
    const { hooks } = setup(async () => { calls++; return catalog() })
    const identities: ProviderAuth[] = [
      auth("my-1:"), auth("unknown:local"), auth("my-17"), auth(" my-1"), auth("MY-1:local"),
      auth("local "), account("my-17"), account("local"), account("my-1:local"), account("", "not-local"),
    ]
    for (const identity of identities) {
      await expect(hooks.auth.loader(async () => identity)).rejects.toThrow("account is not recognized")
      await expect(hooks.provider.models(undefined, { auth: identity })).rejects.toThrow("account is not recognized")
    }
    expect(calls).toBe(0)
  })

  test("only the exact local placeholder keeps aggregate mode including forced refresh", async () => {
    let calls = 0
    const { hooks, aggregate } = setup(async () => { calls++; return catalog() })
    const loaded = await load(hooks, auth("local"))
    expect(loaded.baseURL).toBe(PLACEHOLDER_BASE_URL)
    expect(loaded.fetch).toBe(aggregate.fetch)
    const models = await hooks.provider.models(undefined, { auth: auth("local") })
    expect(Object.keys(models!)).toEqual(["free", "big-pickle"])
    expect(calls).toBe(16)
    await hooks.provider.models(undefined, { auth: auth("local"), refresh: true })
    expect(calls).toBe(32)
    expect(await hooks.auth.loader(async () => undefined)).toEqual({})
    expect(await hooks.auth.loader(async () => auth("   "))).toEqual({})
    expect(await hooks.provider.models(undefined, {})).toBeUndefined()
    expect(await hooks.provider.models(undefined, { auth: auth("   ") })).toBeUndefined()
  })

  test.each([
    { status: 400, expected: 400, retryAfter: null, calls: 1 },
    { status: 401, expected: 401, retryAfter: null, calls: 1 },
    { status: 429, expected: 429, retryAfter: "3600", calls: 16 },
    { status: 502, expected: 429, retryAfter: "3600", calls: 16 },
  ])("local fallback redacts %s upstream body and headers", async ({ status, expected, retryAfter, calls: expectedCalls }) => {
    let calls = 0
    const { hooks } = setup(async () => {
      calls++
      return new Response("test-secret-my-1 upstream echo", {
        status,
        headers: { "retry-after": "99999", "retry-after-ms": "99999999", "x-debug-key": "test-secret-my-1", "x-upstream-trace": "trace-123" },
      })
    })
    const loaded = await load(hooks, auth("local"))
    const response = await loaded.fetch(`${loaded.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free" }),
    })
    expect(calls).toBe(expectedCalls)
    expect(response.status).toBe(expected)
    expect(response.headers.get("retry-after")).toBe(retryAfter)
    expect(response.headers.get("retry-after-ms")).toBe(retryAfter === null ? null : "3600000")
    const allowed = retryAfter === null
      ? ["content-type"]
      : ["content-type", "retry-after", "retry-after-ms"]
    expect([...response.headers.keys()].sort()).toEqual(allowed)
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({ error: { message: AGGREGATE_REQUEST_ERROR, type: "upstream_error" } })
    expect(body).not.toContain("test-secret-my-1")
    expect(body).not.toContain("trace-123")
    expect(JSON.stringify([...response.headers])).not.toContain("test-secret-my-1")
  })
})
