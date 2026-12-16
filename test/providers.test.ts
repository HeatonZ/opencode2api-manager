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

  test("free model detection treats zero/absent cost as free and keeps big-pickle", () => {
    expect(isFreeModel({ id: "x", cost: { input: 0, output: 0 } })).toBe(true)
    expect(isFreeModel({ id: "x" })).toBe(true)
    expect(isFreeModel({ id: "big-pickle", cost: { input: 2 } })).toBe(true)
    expect(isFreeModel({ id: "paid", cost: { input: 1 } })).toBe(false)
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

  test("rewrites 502/504 to 429 and caps retry-after", async () => {
    const capped = capRetryHeaders(new Response("x", { status: 429, headers: { "retry-after": "7200" } }))
    expect(capped.status).toBe(429)
    expect(capped.headers.get("retry-after")).toBe("3600")
    const rewritten = capRetryHeaders(new Response("x", { status: 502 }))
    expect(rewritten.status).toBe(429)
    expect(rewritten.headers.get("retry-after")).toBe("3600")
  })
})

describe("site option validation", () => {
  test("defaults to the 16 registry providers", () => {
    expect(readSites().length).toBe(16)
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
})
