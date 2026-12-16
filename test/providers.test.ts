import { describe, expect, test } from "bun:test"
import * as entry from "../index"
import { REGISTRY } from "../src/registry"
import { capRetryHeaders, isFreeModel, makeFetch, readSites, siteHooks, validateSites } from "../src/providers"

describe("provider entry exports", () => {
  test("exports 17 plugin factories and no default object that would hide them", () => {
    const functions = Object.entries(entry).filter(([, v]) => typeof v === "function")
    expect(functions.length).toBe(17)
    expect(Object.hasOwn(entry, "default")).toBe(false)
  })

  test("the 16 site factories each return a distinct registered provider hook", async () => {
    const factories = Object.entries(entry)
      .filter(([name, v]) => name.startsWith("Site") && typeof v === "function")
      .map(([, v]) => v as (input?: unknown, options?: unknown) => Promise<Record<string, any>>)
    expect(factories.length).toBe(16)
    const ids: string[] = []
    for (const factory of factories) {
      const hooks = await factory()
      ids.push(hooks.auth.provider)
      expect(hooks.provider.id).toBe(hooks.auth.provider)
      expect(hooks.auth.methods).toEqual([{ type: "api", label: "API key" }])
    }
    expect(ids.sort()).toEqual(REGISTRY.map((r) => r.providerId).sort())
  })

  test("all 16 factories keep distinct API keys isolated with a mocked fetch (no network)", async () => {
    const originalFetch = globalThis.fetch
    const seen: Array<{ url: string; authorization: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      seen.push({ url: request.url, authorization: request.headers.get("authorization") })
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    try {
      const factories = Object.entries(entry)
        .filter(([name, value]) => /^Site\d{2}$/.test(name) && typeof value === "function")
        .map(([name, value]) => [name, value as (...args: unknown[]) => Promise<any>] as const)
      expect(factories.length).toBe(16)
      const keys = new Set<string>()
      for (const [name, factory] of factories) {
        const hooks = await factory()
        const cfg: Record<string, any> = {}
        await hooks.config(cfg)
        const id = hooks.auth.provider
        const endpoint = cfg.provider[id].api as string
        const key = `sk-${name.toLowerCase()}-isolated`
        keys.add(key)
        const loaded = await hooks.auth.loader(async () => ({ type: "api", key }))
        await loaded.fetch(`${endpoint}/models`, { headers: { authorization: "Bearer sk-other" } })
        const last = seen[seen.length - 1]
        expect(last.url).toBe(`${endpoint}/models`)
        expect(last.authorization).toBe(`Bearer ${key}`)
      }
      expect(keys.size).toBe(16)
      expect(new Set(seen.map((entry) => entry.authorization)).size).toBe(16)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("provider config hooks", () => {
  const site = { id: "opencode2api-my", name: "my-1", endpoint: "http://175.178.171.111:8080/v1" }

  test("config registers the provider with its endpoint and no stored credential", async () => {
    const cfg: Record<string, any> = {}
    await siteHooks(site).config(cfg)
    expect(cfg.provider[site.id]).toEqual({
      name: "my-1",
      npm: "@ai-sdk/openai-compatible",
      api: site.endpoint,
      models: {},
    })
  })

  test("auth loader returns baseURL and fetch only after an API key is present", async () => {
    const hooks = siteHooks(site)
    expect(await hooks.auth.loader(async () => undefined)).toEqual({})
    expect(await hooks.auth.loader(async () => ({ type: "api", key: "" }))).toEqual({})
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
    expect(loaded.baseURL).toBe(site.endpoint)
    expect(typeof loaded.fetch).toBe("function")
  })
})

describe("model discovery", () => {
  test("filters paid models, keeps free and big-pickle, and uses the account key", async () => {
    const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }
    let seenAuth = ""
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      seenAuth = req.headers.get("authorization") ?? ""
      return new Response(
        JSON.stringify({
          data: [
            { id: "free-a", name: "Free A", cost: { input: 0, output: 0 } },
            { id: "big-pickle", cost: { input: 5, output: 5 } },
            { id: "paid-b", cost: { input: 1, output: 2 } },
            { id: "malformed-cost-string", cost: "0" },
            { id: "malformed-cost-boolean", cost: { input: false } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch
    try {
      const hooks = siteHooks(site)
      const models = await hooks.provider.models(undefined, { auth: { type: "api", key: "sk-secret" } })
      expect(seenAuth).toBe("Bearer sk-secret")
      expect(Object.keys(models ?? {}).sort()).toEqual(["big-pickle", "free-a"])
      expect(models?.["free-a"].api).toEqual({
        id: "free-a",
        url: site.endpoint,
        npm: "@ai-sdk/openai-compatible",
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("returns undefined without a key and reports HTTP failures without leaking the key", async () => {
    const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }
    const hooks = siteHooks(site)
    expect(await hooks.provider.models(undefined, { auth: { type: "api", key: "" } })).toBeUndefined()

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response("bad sk-secret", { status: 401 })) as unknown as typeof fetch
    try {
      await expect(
        hooks.provider.models(undefined, { auth: { type: "api", key: "sk-secret" } }),
      ).rejects.toThrow("Model discovery failed: HTTP 401")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("keeps a __proto__ model ID as an own key instead of changing the catalog prototype", async () => {
    const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: "__proto__", name: "Proto", cost: {} }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    try {
      const models = await siteHooks(site).provider.models(undefined, { auth: { type: "api", key: "sk-test" } })
      expect(Object.getPrototypeOf(models)).toBeNull()
      expect(Object.keys(models ?? {})).toEqual(["__proto__"])
      expect(Object.hasOwn(models ?? {}, "__proto__")).toBe(true)
      expect(models!["__proto__"].id).toBe("__proto__")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("forwards cancellation to the model-discovery request", async () => {
    const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }
    const controller = new AbortController()
    controller.abort()
    const originalFetch = globalThis.fetch
    let sawAbortedRequest = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      sawAbortedRequest = input instanceof Request && input.signal.aborted
      if (sawAbortedRequest) throw new DOMException("The operation was aborted", "AbortError")
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    try {
      await expect(
        siteHooks(site).provider.models(undefined, {
          auth: { type: "api", key: "sk-test" },
          signal: controller.signal,
        }),
      ).rejects.toThrow("aborted")
      expect(sawAbortedRequest).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("rejects malformed catalogs and invalid model IDs without emitting a partial catalog", async () => {
    const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }
    const originalFetch = globalThis.fetch
    let payload = "{}"
    globalThis.fetch = (async () =>
      new Response(payload, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch
    try {
      const hooks = siteHooks(site)
      const auth = { type: "api", key: "sk-test" }
      payload = JSON.stringify({ data: "not-an-array" })
      await expect(hooks.provider.models(undefined, { auth })).rejects.toThrow("Model discovery returned no data array")
      payload = JSON.stringify({ data: [{ id: "ok" }, { id: "" }] })
      await expect(hooks.provider.models(undefined, { auth })).rejects.toThrow("Model discovery returned an invalid model ID")
      payload = JSON.stringify({ data: [null] })
      await expect(hooks.provider.models(undefined, { auth })).rejects.toThrow("Model discovery returned an invalid model ID")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("free model detection treats zero/absent cost as free and keeps big-pickle", () => {
    expect(isFreeModel({ id: "x", cost: { input: 0, output: 0 } })).toBe(true)
    expect(isFreeModel({ id: "x" })).toBe(true)
    expect(isFreeModel({ id: "big-pickle", cost: { input: 2 } })).toBe(true)
    expect(isFreeModel({ id: "paid", cost: { input: 1 } })).toBe(false)
  })

  test("malformed explicit costs are not free, while missing cost and big-pickle stay free", () => {
    const malformed: unknown[] = [
      "0",
      0,
      false,
      true,
      [],
      "free",
      { input: false },
      { input: {} },
      { input: [] },
      { input: undefined },
      { input: "n/a" },
      { input: Infinity },
      { input: 0, output: 1 },
    ]
    for (const cost of malformed) expect(isFreeModel({ id: "x", cost })).toBe(false)
    expect(isFreeModel({ id: "x" })).toBe(true)
    expect(isFreeModel({ id: "x", cost: null })).toBe(true)
    expect(isFreeModel({ id: "x", cost: {} })).toBe(true)
    expect(isFreeModel({ id: "x", cost: { input: 0, output: null, cached: "" } })).toBe(true)
    expect(isFreeModel({ id: "x", cost: { input: "0.00", output: "0" } })).toBe(true)
    expect(isFreeModel({ id: "big-pickle", cost: false })).toBe(true)
  })
})

describe("provider fetch safety and cooldown", () => {
  const site = { id: "opencode2api-my", name: "my", endpoint: "http://175.178.171.111:8080/v1" }

  test("injects only the account bearer key and rejects other origins", async () => {
    let seen: Request | undefined
    const fetchImpl = makeFetch(
      site,
      async () => ({ type: "api", key: "sk-account" }),
      async (input, init) => {
        seen = new Request(input, init)
        return new Response("ok", { status: 200 })
      },
    )
    await fetchImpl(`${site.endpoint}/chat/completions`, {
      headers: { authorization: "Bearer other", cookie: "a=b", "x-api-key": "other" },
    })
    expect(seen?.headers.get("authorization")).toBe("Bearer sk-account")
    expect(seen?.headers.get("cookie")).toBeNull()
    expect(seen?.headers.get("x-api-key")).toBeNull()
    expect(seen?.redirect).toBe("error")
    await expect(fetchImpl("http://evil.example/v1/models")).rejects.toThrow(
      "Request origin must match the configured site",
    )
  })

  test("rewrites 502 and 504 to 429 with both retry headers capped", async () => {
    const capped = capRetryHeaders(new Response("x", { status: 429, headers: { "retry-after": "7200" } }))
    expect(capped.status).toBe(429)
    expect(capped.headers.get("retry-after")).toBe("3600")
    for (const status of [502, 504]) {
      const rewritten = capRetryHeaders(new Response("x", { status }))
      expect(rewritten.status).toBe(429)
      expect(rewritten.headers.get("retry-after")).toBe("3600")
      expect(rewritten.headers.get("retry-after-ms")).toBe("3600000")
    }
    const throughFetch = makeFetch(site, async () => ({ type: "api", key: "sk-account" }), async () =>
      new Response("x", { status: 504 }))
    expect((await throughFetch(`${site.endpoint}/models`)).status).toBe(429)
  })

  test("caps HTTP-date and retry-after-ms against the injected clock", () => {
    const now = Date.parse("Mon, 01 Jan 2024 00:00:00 GMT")
    const expected = new Date(now + 3_600_000).toUTCString()
    const far = capRetryHeaders(
      new Response("x", {
        status: 429,
        headers: {
          "retry-after": "Wed, 01 Jan 2025 00:00:00 GMT",
          "retry-after-ms": "9999999",
        },
      }),
      now,
    )
    expect(far.headers.get("retry-after")).toBe(expected)
    expect(far.headers.get("retry-after-ms")).toBe("3600000")
    const obsolete = capRetryHeaders(
      new Response("x", { status: 429, headers: { "retry-after": "Wednesday, 01-Jan-25 00:00:00 GMT" } }),
      now,
    )
    expect(obsolete.headers.get("retry-after")).toBe(expected)
    const near = capRetryHeaders(
      new Response("x", { status: 429, headers: { "retry-after": "Mon, 01 Jan 2024 00:10:00 GMT" } }),
      now,
    )
    expect(near.headers.get("retry-after")).toBe("Mon, 01 Jan 2024 00:10:00 GMT")
    const impossible = capRetryHeaders(
      new Response("x", { status: 429, headers: { "retry-after": "Wed, 32 Jan 2025 00:00:00 GMT" } }),
      now,
    )
    expect(impossible.headers.get("retry-after")).toBe("Wed, 32 Jan 2025 00:00:00 GMT")
  })

  test("clears all credential headers, Connection-nominated headers, but keeps a POST body", async () => {
    let seen: Request | undefined
    const fetchImpl = makeFetch(
      site,
      async () => ({ type: "api", key: "sk-account" }),
      async (input) => {
        seen = input as Request
        return new Response("ok", { status: 200 })
      },
    )
    const body = JSON.stringify({ hello: "world" })
    await fetchImpl(
      new Request(`${site.endpoint}/chat/completions`, {
        method: "POST",
        body,
        headers: {
          authorization: "Bearer source",
          cookie: "a=b",
          cookie2: "c=d",
          "proxy-authorization": "Bearer proxy",
          "x-api-key": "x-source",
          "api-key": "y-source",
          "x-goog-api-key": "z-source",
          connection: "x-internal, keep-alive",
          "x-internal": "leak",
          "content-type": "application/json",
        },
      }),
      { headers: { authorization: "Bearer init", "x-api-key": "x-init", accept: "application/json" } },
    )
    const headers = seen!.headers
    expect(headers.get("authorization")).toBe("Bearer sk-account")
    for (const name of [
      "cookie",
      "cookie2",
      "proxy-authorization",
      "x-api-key",
      "api-key",
      "x-goog-api-key",
      "host",
      "connection",
      "keep-alive",
      "x-internal",
      "content-length",
      "transfer-encoding",
    ]) {
      expect(headers.get(name)).toBeNull()
    }
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("accept")).toBe("application/json")
    expect(seen!.method).toBe("POST")
    expect(await seen!.text()).toBe(body)
    expect(seen!.redirect).toBe("error")
  })

  test("rejects a cross-origin or credentialed URL before reading auth", async () => {
    let authCalls = 0
    const fetchImpl = makeFetch(
      site,
      async () => {
        authCalls++
        return { type: "api", key: "sk-account" }
      },
      async () => new Response("ok", { status: 200 }),
    )
    await expect(fetchImpl("http://evil.example/v1/models")).rejects.toThrow(
      "Request origin must match the configured site",
    )
    await expect(fetchImpl("http://user:pw@175.178.171.111:8080/v1/models")).rejects.toThrow(
      "Request URL credentials are forbidden",
    )
    expect(authCalls).toBe(0)
  })
})

describe("site option validation", () => {
  test("defaults to the 16 registry providers", () => {
    expect(readSites()).toEqual(REGISTRY.map((r) => ({ id: r.providerId, name: r.providerId, endpoint: r.endpoint })))
  })

  test("rejects unknown ids, duplicates, credentials, query strings, and secret fields", () => {
    const endpoint = "http://175.178.171.111:8080/v1"
    expect(() => validateSites([{ id: "not-registered", endpoint }])).toThrow("unknown provider ID")
    expect(() =>
      validateSites([
        { id: "opencode2api-my", endpoint },
        { id: "opencode2api-my", endpoint },
      ]),
    ).toThrow("duplicate provider ID")
    expect(() => validateSites([{ id: "opencode2api-my", endpoint, key: "sk-x" }])).toThrow(
      "unsupported field",
    )
    expect(() => validateSites([{ id: "opencode2api-my", endpoint: "http://u:p@host/v1" }])).toThrow(
      "URL credentials",
    )
    expect(() => validateSites([{ id: "opencode2api-my", endpoint: "http://host/v1?x=1" }])).toThrow(
      "URL query",
    )
  })

  test("site factory returns no provider when explicit sites list omits its slot", async () => {
    const hooks = await entry.Site01({}, { sites: [] })
    expect(hooks).toEqual({})
  })

  test("a partial sites array exports hooks only for the corresponding numbered slots", async () => {
    const sites = [
      { id: "opencode2api-my-2", name: "override-two", endpoint: "http://example.invalid:8080/v1" },
      { id: "opencode2api-mir-8", name: "override-eight", endpoint: "http://example.invalid:9008/v1" },
    ]
    const options = { sites }
    const factories = Array.from({ length: 16 }, (_, i) => entry[`Site${String(i + 1).padStart(2, "0")}` as keyof typeof entry])
      .filter((value): value is (...args: unknown[]) => Promise<Record<string, any>> => typeof value === "function")
    expect(factories.length).toBe(16)
    for (let i = 0; i < factories.length; i++) {
      const hooks = await factories[i]({}, options)
      if (i < sites.length) {
        const cfg: Record<string, any> = {}
        await hooks.config(cfg)
        expect(hooks.auth.provider).toBe(sites[i].id)
        expect(hooks.provider.id).toBe(sites[i].id)
        expect(cfg.provider[sites[i].id]).toEqual({
          name: sites[i].name,
          npm: "@ai-sdk/openai-compatible",
          api: sites[i].endpoint,
          models: {},
        })
      } else {
        expect(hooks).toEqual({})
      }
    }
  })
})
