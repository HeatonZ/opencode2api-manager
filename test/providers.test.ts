import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as entry from "../index"
import { PROVIDER_ID, PLACEHOLDER_ORIGIN, createAggregateProvider } from "../src/aggregate-provider"
import {
  ProviderConfigError,
  ProviderConfigStore,
  defaultProviderConfigPath,
  defaultProviderConfigs,
  keyHintOf,
  normalizeEndpoint,
  redactProviderConfig,
  type ProviderConfigEntry,
} from "../src/provider-config"
import { startServer } from "../src/server"
import { singleProviderHooks } from "../src/providers"

const entryOf = (id: string, endpoint: string, apiKey: string, enabled = true): ProviderConfigEntry => {
  const row = defaultProviderConfigs().find((r) => r.id === id)
  if (!row) throw new Error(`missing test instance ${id}`)
  return { ...row, endpoint, apiKey, enabled }
}

describe("single provider entry", () => {
  test("exports exactly the page factory and one provider factory, no default", () => {
    const functions = Object.entries(entry).filter(([, v]) => typeof v === "function")
    expect(functions.map(([name]) => name).sort()).toEqual(["Opencode2apiManagerPage", "Opencode2apiProvider"])
    expect(Object.hasOwn(entry, "default")).toBe(false)
  })

  test("the one provider hook configures only opencode2api", async () => {
    const hooks = await entry.Opencode2apiProvider({})
    const cfg: Record<string, any> = {}
    await hooks.config(cfg)
    expect(Object.keys(cfg.provider)).toEqual([PROVIDER_ID])
    expect(cfg.provider[PROVIDER_ID]).toEqual({
      name: "opencode2api",
      npm: "@ai-sdk/openai-compatible",
      api: `${PLACEHOLDER_ORIGIN}/v1`,
      models: {},
    })
    expect(hooks.auth.provider).toBe(PROVIDER_ID)
    expect(hooks.provider.id).toBe(PROVIDER_ID)
  })

  test("auth requires a signed-in local placeholder and does not send it upstream", async () => {
    const seenKeys: string[] = []
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://instance-one.test/v1", "sk-upstream-1")],
      fetchImpl: async (input, init) => {
        const req = new Request(input, init)
        seenKeys.push(req.headers.get("authorization") ?? "")
        return Response.json({ ok: true })
      },
    })
    const hooks = singleProviderHooks(aggregate)
    expect(await hooks.auth.loader(async () => undefined)).toEqual({})
    expect(await hooks.auth.loader(async () => ({ type: "api", key: "  " }))).toEqual({})
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "local" }))
    expect(loaded.baseURL).toBe(`${PLACEHOLDER_ORIGIN}/v1`)
    expect(typeof loaded.fetch).toBe("function")
    await (loaded.fetch as (input: string, init?: RequestInit) => Promise<Response>)("http://opencode2api.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free-a" }),
    })
    expect(seenKeys).toEqual(["Bearer sk-upstream-1"])
  })

  test("an unknown local login key is rejected instead of reaching every instance", async () => {
    let calls = 0
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://instance-one.test/v1", "sk-upstream-1")],
      fetchImpl: async () => {
        calls++
        return Response.json({ data: [{ id: "free-a" }] })
      },
    })
    const hooks = singleProviderHooks(aggregate)
    for (const key of ["local-login-key", "my-17", "my-1:"]) {
      await expect(hooks.auth.loader(async () => ({ type: "api", key }))).rejects.toThrow("account is not recognized")
      await expect(hooks.provider.models(undefined, { auth: { type: "api", key } })).rejects.toThrow("account is not recognized")
    }
    expect(calls).toBe(0)
  })
})

describe("provider config store", () => {
  test("defaults to the 16 registry instances with no keys and all enabled", () => {
    const store = new ProviderConfigStore({ path: null })
    expect(store.entries().length).toBe(16)
    expect(store.entries().every((e) => e.apiKey === "" && e.enabled)).toBe(true)
    expect(store.usable()).toEqual([])
    expect(store.persistent).toBe(false)
  })

  test("persists per-instance endpoints and keys, redacts responses, and reloads", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "o2a-provider-"))
    const file = path.join(dir, "provider-config.json")
    try {
      const store = new ProviderConfigStore({ path: file })
      const saved = store.applyPatch([
        { id: "my-1", endpoint: "https://one.example/v1", apiKey: "sk-secret-one", enabled: true },
        { id: "mir-1", endpoint: "http://two.example:9001/v1", apiKey: "sk-secret-two", enabled: false },
      ])
      const redacted = JSON.stringify(saved)
      expect(redacted).not.toContain("sk-secret-one")
      expect(redacted).not.toContain("sk-secret-two")
      expect(saved.find((r) => r.id === "my-1")).toEqual({
        id: "my-1",
        providerId: "opencode2api-my",
        endpoint: "https://one.example/v1",
        enabled: true,
        hasKey: true,
        keyHint: "••••-one",
      })
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      const reloaded = new ProviderConfigStore({ path: file })
      expect(reloaded.entries().find((e) => e.id === "my-1")?.apiKey).toBe("sk-secret-one")
      expect(reloaded.entries().find((e) => e.id === "mir-1")).toMatchObject({
        apiKey: "sk-secret-two",
        enabled: false,
      })
      expect(reloaded.problems()).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("empty apiKey keeps the saved key; clearKey clears it; invalid patch is atomic", () => {
    const store = new ProviderConfigStore({ path: null })
    store.applyPatch([
      { id: "my-1", endpoint: "http://one.test/v1", apiKey: "sk-keep", enabled: true },
      { id: "my-2", endpoint: "http://two.test/v1", apiKey: "sk-old", enabled: true },
    ])
    store.applyPatch([{ id: "my-1", endpoint: "http://one.test/v1", apiKey: "", enabled: true }])
    expect(store.entries().find((e) => e.id === "my-1")?.apiKey).toBe("sk-keep")
    store.applyPatch([{ id: "my-2", endpoint: "http://two.test/v1", enabled: true, clearKey: true }])
    expect(store.entries().find((e) => e.id === "my-2")?.apiKey).toBe("")
    expect(() =>
      store.applyPatch([
        { id: "my-1", endpoint: "http://changed.test/v1", enabled: true },
        { id: "bad-id", endpoint: "http://x.test/v1", enabled: true },
      ]),
    ).toThrow(ProviderConfigError)
    expect(store.entries().find((e) => e.id === "my-1")?.endpoint).toBe("http://one.test/v1")
    expect(() =>
      store.applyPatch([{ id: "my-1", endpoint: "http://one.test/v1", apiKey: "sk-x", clearKey: true, enabled: true }]),
    ).toThrow()
    expect(store.entries().find((e) => e.id === "my-1")?.apiKey).toBe("sk-keep")
  })

  test("rejects URLs with credentials, query, non-http schemes, and extra secret fields", () => {
    expect(() => normalizeEndpoint("http://u:p@host/v1")).toThrow("URL 凭据")
    expect(() => normalizeEndpoint("http://host/v1?x=1")).toThrow("query")
    expect(() => normalizeEndpoint("file:///etc/passwd")).toThrow("HTTP")
    expect(() => normalizeEndpoint("http://host/v1#frag")).toThrow("query")
    const store = new ProviderConfigStore({ path: null })
    expect(() => store.applyPatch([{ id: "my-1", endpoint: "http://host/v1", enabled: true, token: "x" }])).toThrow(
      "只接受",
    )
    expect(() => store.applyPatch([{ id: "not-registered", endpoint: "http://host/v1", enabled: true }])).toThrow(
      "未知实例",
    )
    expect(() =>
      store.applyPatch([
        { id: "my-1", endpoint: "http://host/v1", enabled: true },
        { id: "my-1", endpoint: "http://host/v1", enabled: true },
      ]),
    ).toThrow("重复实例")
  })

  test("installed Magpie layout keeps config outside node_modules so updates cannot wipe keys", () => {
    const installed = defaultProviderConfigPath("/config/magpie/plugins/node_modules/opencode2api-manager/src")
      .replaceAll("\\", "/")
    expect(installed).toBe("/config/magpie/opencode2api-manager/provider-config.json")
    const otherLayout = defaultProviderConfigPath("/opt/magpie/node_modules/opencode2api-manager/src")
      .replaceAll("\\", "/")
    expect(otherLayout).toBe("/opt/magpie/opencode2api-manager/provider-config.json")
    expect(defaultProviderConfigPath(path.join("F:", "checkout", "src"))).toBe(
      path.join("F:", "checkout", "src", "..", "data", "provider-config.json"),
    )
  })

  test("another store/process sees saved changes after the file changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "o2a-reload-"))
    const file = path.join(dir, "provider-config.json")
    try {
      const pageStore = new ProviderConfigStore({ path: file })
      const providerStore = new ProviderConfigStore({ path: file })
      expect(providerStore.usable()).toEqual([])
      pageStore.applyPatch([{ id: "my-1", endpoint: "http://one.test/v1", apiKey: "sk-reloaded", enabled: true }])
      expect(providerStore.entries().find((e) => e.id === "my-1")?.apiKey).toBe("sk-reloaded")
      expect(providerStore.usable().map((e) => e.id)).toEqual(["my-1"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("demo/memory store never writes a file", () => {
    const store = new ProviderConfigStore({ path: null })
    store.applyPatch([{ id: "my-1", endpoint: "http://one.test/v1", apiKey: "sk-demo", enabled: true }])
    expect(store.persistent).toBe(false)
    expect(store.entries().find((e) => e.id === "my-1")?.apiKey).toBe("sk-demo")
  })
})

describe("aggregate provider", () => {
  test("discovers free models from each instance with its own key, skips failures, deduplicates", async () => {
    const calls: Array<{ url: string; auth: string }> = []
    const aggregate = createAggregateProvider({
      configs: () => [
        entryOf("my-1", "http://one.test/v1", "sk-one"),
        entryOf("my-2", "http://two.test/v1", "sk-two"),
        entryOf("my-3", "http://three.test/v1", "sk-three"),
        entryOf("my-4", "http://four.test/v1", "sk-four", false),
      ],
      fetchImpl: async (input, init) => {
        const req = new Request(input, init)
        calls.push({ url: req.url, auth: req.headers.get("authorization") ?? "" })
        if (req.url.startsWith("http://two.test/")) return new Response("nope", { status: 502 })
        if (req.url.startsWith("http://three.test/")) throw new Error("network down")
        return Response.json({
          data: [
            { id: "free-a", name: "Free A", cost: { input: 0, output: 0 } },
            { id: "big-pickle", cost: { input: 4, output: 4 } },
            { id: "paid-b", cost: { input: 1, output: 2 } },
          ],
        })
      },
    })
    const models = await aggregate.models(undefined, { auth: { type: "api", key: "local" } })
    expect(Object.keys(models ?? {}).sort()).toEqual(["big-pickle", "free-a"])
    expect(calls.map((c) => c.url).sort()).toEqual([
      "http://one.test/v1/models",
      "http://three.test/v1/models",
      "http://two.test/v1/models",
    ])
    const byUrl = Object.fromEntries(calls.map((c) => [c.url, c.auth]))
    expect(byUrl["http://one.test/v1/models"]).toBe("Bearer sk-one")
    expect(byUrl["http://two.test/v1/models"]).toBe("Bearer sk-two")
    expect(byUrl["http://three.test/v1/models"]).toBe("Bearer sk-three")
    expect(calls.some((c) => c.auth.includes("local"))).toBe(false)
  })

  test("caches model discovery and invalidate clears it", async () => {
    let calls = 0
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://one.test/v1", "sk-one")],
      fetchImpl: async () => {
        calls++
        return Response.json({ data: [{ id: "free-a" }] })
      },
    })
    await aggregate.models(undefined, { auth: { type: "api", key: "local" } })
    await aggregate.models(undefined, { auth: { type: "api", key: "local" } })
    expect(calls).toBe(1)
    aggregate.invalidate()
    await aggregate.models(undefined, { auth: { type: "api", key: "local" } })
    expect(calls).toBe(2)
  })

  test("routes a model to an instance that supports it with that instance key only", async () => {
    const seen: Array<{ url: string; auth: string; cookie: string | null; xApiKey: string | null; redirect: string; body: string }> = []
    const aggregate = createAggregateProvider({
      configs: () => [
        entryOf("my-1", "http://one.test/v1", "sk-one"),
        entryOf("my-2", "http://two.test/v1", "sk-two"),
      ],
      fetchImpl: async (input, init) => {
        const req = new Request(input, init)
        if (req.url.endsWith("/models")) {
          return Response.json({
            data: req.url.startsWith("http://two.test/")
              ? [{ id: "only-two" }]
              : [{ id: "only-one" }],
          })
        }
        seen.push({
          url: req.url,
          auth: req.headers.get("authorization") ?? "",
          cookie: req.headers.get("cookie"),
          xApiKey: req.headers.get("x-api-key"),
          redirect: req.redirect,
          body: await req.text(),
        })
        return Response.json({ ok: true })
      },
    })
    await aggregate.fetch("http://opencode2api.local/v1/models")
    const response = await aggregate.fetch("http://opencode2api.local/v1/chat/completions?x=1", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-login-key",
        cookie: "a=b",
        "x-api-key": "other",
      },
      body: JSON.stringify({ model: "only-two", messages: [] }),
    })
    expect(response.status).toBe(200)
    expect(seen.length).toBe(1)
    expect(seen[0]).toMatchObject({
      url: "http://two.test/v1/chat/completions?x=1",
      auth: "Bearer sk-two",
      cookie: null,
      xApiKey: null,
      redirect: "error",
    })
    expect(JSON.parse(seen[0].body)).toEqual({ model: "only-two", messages: [] })
  })

  test("on 429 cools the instance, retries the next candidate, and caps Retry-After", async () => {
    let calls = 0
    const aggregate = createAggregateProvider({
      configs: () => [
        entryOf("my-1", "http://one.test/v1", "sk-one"),
        entryOf("my-2", "http://two.test/v1", "sk-two"),
      ],
      now: () => 1_000_000,
      fetchImpl: async (input) => {
        calls++
        const req = new Request(input)
        if (req.url.startsWith("http://one.test/")) {
          return new Response("limited", { status: 429, headers: { "retry-after": "7200" } })
        }
        return Response.json({ ok: true })
      },
    })
    const first = await aggregate.fetch("http://opencode2api.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m" }),
    })
    expect(first.status).toBe(200)
    expect(calls).toBe(2)
    expect(aggregate.cooldownUntil("my-1")).toBe(1_000_000 + 3_600_000)
    expect(aggregate.lastSuccessAt("my-2")).toBe(1_000_000)
  })

  test("non-replayable stream body is not retried and never cools an untouched instance", async () => {
    let calls = 0
    const aggregate = createAggregateProvider({
      configs: () => [
        entryOf("my-1", "http://one.test/v1", "sk-one"),
        entryOf("my-2", "http://two.test/v1", "sk-two"),
      ],
      fetchImpl: async () => {
        calls++
        return new Response("limited", { status: 429, headers: { "retry-after": "60" } })
      },
    })
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ model: "m" })))
        controller.close()
      },
    })
    const response = await aggregate.fetch("http://opencode2api.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream as unknown as BodyInit,
    })
    expect(response.status).toBe(429)
    expect(calls).toBe(1)
    expect(aggregate.cooldownUntil("my-1")).toBeDefined()
    expect(aggregate.cooldownUntil("my-2")).toBeUndefined()
  })

  test("all candidates failing returns a 429 with five-minute default headers, and body streaming is not retried", async () => {
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://one.test/v1", "sk-one")],
      fetchImpl: async () => new Response("upstream", { status: 502 }),
    })
    const failed = await aggregate.fetch("http://opencode2api.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m" }),
    })
    expect(failed.status).toBe(429)
    expect(failed.headers.get("retry-after")).toBe("300")
    expect(failed.headers.get("retry-after-ms")).toBe("300000")

    let streams = 0
    const streaming = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://one.test/v1", "sk-one")],
      fetchImpl: async () => {
        streams++
        return new Response("data: x\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
      },
    })
    const ok = await streaming.fetch("http://opencode2api.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.text()).toContain("data: x")
    expect(streams).toBe(1)
  })

  test("rejects non-placeholder origins and credentials in URLs", async () => {
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://one.test/v1", "sk-one")],
      fetchImpl: async () => Response.json({}),
    })
    await expect(aggregate.fetch("http://evil.test/v1/chat/completions")).rejects.toThrow("placeholder")
    await expect(aggregate.fetch("http://u:p@opencode2api.local/v1/models")).rejects.toThrow("credentials")
  })

  test("no enabled keyed instance yields a clear error without secret details", async () => {
    const aggregate = createAggregateProvider({
      configs: () => [entryOf("my-1", "http://one.test/v1", "")],
      fetchImpl: async () => Response.json({}),
    })
    await expect(aggregate.fetch("http://opencode2api.local/v1/models")).rejects.toThrow("No enabled")
    expect(redactProviderConfig(entryOf("my-1", "http://one.test/v1", "sk-secret")).keyHint).toBe("••••cret")
  })

  test("short keys are masked entirely instead of revealing the last four characters", () => {
    expect(keyHintOf("")).toBe("")
    expect(keyHintOf("   ")).toBe("")
    // Length ≤ 8 would expose the whole key (or all but a character), so only the mask is returned.
    for (const key of ["a", "sk", "sk-1234", "12345678", " sk-1234 "]) {
      expect(keyHintOf(key)).toBe("••••")
    }
    // Length > 8 keeps the last four characters.
    expect(keyHintOf("sk-123456")).toBe("••••3456")
    expect(keyHintOf("sk-secret")).toBe("••••cret")
    for (const key of ["a", "sk", "sk-1234", "12345678"]) {
      const hint = redactProviderConfig(entryOf("my-1", "http://one.test/v1", key)).keyHint
      expect(hint).toBe("••••")
      for (const char of key.trim()) expect(hint).not.toContain(char)
    }
  })
})

describe("provider-config HTTP API", () => {
  test("requires the manager token, never returns full keys, saves config, and rejects bad input", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "o2a-api-"))
    const file = path.join(dir, "provider-config.json")
    const store = new ProviderConfigStore({ path: file })
    let invalidated = 0
    const fakeAggregate = { invalidate: () => { invalidated++ } } as any
    const server = await startServer({
      port: 0,
      token: "test-token",
      storePath: null,
      providerConfig: store,
      aggregate: fakeAggregate,
      probeAllowIds: [],
    })
    const base = `http://127.0.0.1:${server.port}`
    const headers = { origin: "null", "x-manager-token": "test-token", "content-type": "application/json" }
    try {
      expect((await fetch(`${base}/api/provider-config`)).status).toBe(401)
      const initial = await fetch(`${base}/api/provider-config`, { headers })
      expect(initial.status).toBe(200)
      const initialText = await initial.text()
      expect(initialText).toContain("my-1")
      expect(initialText).not.toContain("sk-")

      const saved = await fetch(`${base}/api/provider-config`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          configs: [{ id: "my-1", endpoint: "http://one.test/v1", apiKey: "sk-api-secret", enabled: true }],
        }),
      })
      expect(saved.status).toBe(200)
      const savedText = await saved.text()
      expect(savedText).not.toContain("sk-api-secret")
      expect(savedText).toContain("••••cret")
      expect(invalidated).toBe(1)
      expect(JSON.parse(fs.readFileSync(file, "utf8")).instances[0].apiKey).toBe("sk-api-secret")

      const bad = await fetch(`${base}/api/provider-config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ configs: [{ id: "my-1", endpoint: "http://u:p@x.test/v1", enabled: true }] }),
      })
      expect(bad.status).toBe(400)
      expect(await bad.text()).not.toContain("u:p")
    } finally {
      server.server.stop(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
