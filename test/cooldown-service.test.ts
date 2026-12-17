import { describe, expect, test } from "bun:test"
import http from "node:http"
import {
  buildUnrestBody,
  CooldownService,
  fingerprintKey,
  type CooldownServiceOptions,
  type GatewayHttp,
} from "../src/cooldown-service"

const NOW = 1_700_000_000_000

function json(res: http.ServerResponse, status: number, obj: unknown) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(obj))
}

/** 起一个本地假网关，记录 unrest 收到的 method/headers/body。 */
function fakeGateway(handlers: {
  trace?: () => unknown
  unrest?: (req: http.IncomingMessage, body: string) => { status: number; body: unknown }
}): Promise<{ port: number; calls: Array<{ path: string; method: string; headers: http.IncomingHttpHeaders; body: string }>; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const calls: Array<{ path: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = []
    const server = http.createServer((req, res) => {
      let raw = ""
      req.on("data", (c) => { raw += c })
      req.on("end", () => {
        calls.push({ path: req.url ?? "", method: req.method ?? "", headers: req.headers, body: raw })
        if (req.url === "/v1/magpie/trace" && req.method === "GET") {
          return json(res, 200, handlers.trace?.() ?? { routes: [], lifted: {}, now: new Date(NOW).toISOString() })
        }
        if (req.url === "/v1/magpie/unrest" && req.method === "POST") {
          const out = handlers.unrest?.(req, raw) ?? { status: 200, body: { lifted: true } }
          return json(res, out.status, out.body)
        }
        return json(res, 404, { error: { message: "not found" } })
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number }
      resolve({
        port: addr.port,
        calls,
        close: () => new Promise<void>((r) => server.close(() => r())),
      })
    })
  })
}

function opts(over: Partial<CooldownServiceOptions> = {}): CooldownServiceOptions {
  return {
    gatewayUrl: `http://127.0.0.1:3425`,
    configs: () => [{ id: "my-1", endpoint: "http://up.test/v1", apiKey: "sk-real-key", enabled: true, providerId: "opencode2api-my" }],
    now: () => NOW,
    fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    ...over,
  }
}

describe("buildUnrestBody / fingerprintKey", () => {
  test("unrest body contains exactly one key field and never all", () => {
    const body = buildUnrestBody("opencode2api@my-1")
    expect(JSON.parse(body)).toEqual({ key: "opencode2api@my-1" })
    expect(body).not.toContain("all")
  })

  test("fingerprint never includes the raw key material", () => {
    const fp = fingerprintKey("sk-super-secret-value-123456")
    expect(fp).not.toContain("super-secret")
    expect(fp).toMatch(/^[a-f0-9]+$/)
  })
})

describe("CooldownService unrest transport", () => {
  test("POSTs unrest via raw http with only a key body and no browser headers; requires lifted:true", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        now: new Date(NOW).toISOString(),
        routes: [{
          time: new Date(NOW).toISOString(),
          provider: "aihub",
          model: "group/main",
          status: 429,
          order: [],
          tries: [{ id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: {
            key: "opencode2api@my-1/deepseek-v4.1-flash-free", model: "deepseek-v4.1-flash-free", status: 429, why: "failRate", by: "retry-after",
            until: new Date(NOW + 7_200_000).toISOString(),
          } }],
        }],
        lifted: {},
      }),
      unrest: (_req, body) => {
        expect(JSON.parse(body)).toEqual({ key: "opencode2api@my-1/deepseek-v4.1-flash-free" })
        return { status: 200, body: { lifted: true } }
      },
    })
    try {
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "pong" } }],
        }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.probed).toBe(1)
      expect(result.lifted).toBe(1)
      const unrest = gw.calls.filter((c) => c.path === "/v1/magpie/unrest")
      expect(unrest.length).toBe(1)
      expect(unrest[0].method).toBe("POST")
      expect(unrest[0].headers.host).toBe(`127.0.0.1:${gw.port}`)
      for (const h of ["origin", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "referer"]) {
        expect(unrest[0].headers[h]).toBeUndefined()
      }
      expect(String(unrest[0].headers["user-agent"] ?? "").startsWith("Mozilla/")).toBe(false)
    } finally {
      await gw.close()
    }
  })

  test("lifted:false is not counted as a lift", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "m", rest: {
          key: "opencode2api@my-1/m", model: "m", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: false } }),
    })
    try {
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
          status: 200, headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.lifted).toBe(0)
    } finally {
      await gw.close()
    }
  })

  test("401 probe locks the credential and skips unrest", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "m", rest: {
          key: "opencode2api@my-1/m", model: "m", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.lifted).toBe(0)
      expect(result.unauthorized).toBe(1)
      expect(gw.calls.filter((c) => c.path === "/v1/magpie/unrest").length).toBe(0)
    } finally {
      await gw.close()
    }
  })

  test("429 probe keeps cooling and never unlocks", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "m", rest: {
          key: "opencode2api@my-1/m", model: "m", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => new Response("limited", { status: 429 })) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.lifted).toBe(0)
      expect(result.rateLimited).toBe(1)
      expect(gw.calls.filter((c) => c.path === "/v1/magpie/unrest").length).toBe(0)
    } finally {
      await gw.close()
    }
  })

  test("account-level rest probes the triggering try model, not an arbitrary first model", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: {
          key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: (_req, body) => {
        expect(JSON.parse(body)).toEqual({ key: "opencode2api@my-1" })
        return { status: 200, body: { lifted: true } }
      },
    })
    try {
      const bodies: string[] = []
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          bodies.push(String(init?.body ?? ""))
          return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
            status: 200, headers: { "content-type": "application/json" },
          })
        }) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.probed).toBe(1)
      expect(result.lifted).toBe(1)
      expect(bodies.length).toBe(1)
      expect(bodies[0]).toContain("deepseek-v4.1-flash-free")
      expect(bodies[0]).not.toContain("big-pickle")
    } finally {
      await gw.close()
    }
  })

  test("account-level rest with no triggering model hint is skipped (no probe)", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, rest: {
          key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      let fetchCalled = false
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => { fetchCalled = true; return new Response("{}", { status: 200 }) }) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.cooling).toBe(1)
      expect(result.probed).toBe(0)
      expect(result.lifted).toBe(0)
      expect(fetchCalled).toBe(false)
    } finally {
      await gw.close()
    }
  })

  test("account-level rest hinted by a try refuses a mismatched probe override", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: {
          key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        probeModelOverride: "big-pickle",
        fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
          status: 200, headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.probed).toBe(1)
      expect(result.skipOverride).toBe(1)
      expect(result.lifted).toBe(0)
      expect(gw.calls.filter((c) => c.path === "/v1/magpie/unrest").length).toBe(0)
    } finally {
      await gw.close()
    }
  })

  test("trace unreachable fails closed (no probe, no unrest)", async () => {
    const service = new CooldownService(opts({
      gatewayUrl: "http://127.0.0.1:1",
      http: undefined,
    }))
    const result = await service.runOnce()
    expect(result.traceOk).toBe(false)
    expect(result.probed).toBe(0)
    expect(result.lifted).toBe(0)
  })

  test("probe model differing from affected model never triggers unrest", async () => {
    // Per-model rest key carries /affected-model; a forced different probe model
    // must be refused by the exact-match guard.
    const gw = await fakeGateway({
      trace: () => ({
        routes: [{ time: new Date(NOW).toISOString(), tries: [{ id: "opencode2api@my-1", status: 429, model: "affected-model", rest: {
          key: "opencode2api@my-1/affected-model", model: "affected-model", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
        } }], order: [] }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      const bodies: string[] = []
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        probeModelOverride: "different-model",
        fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          bodies.push(String(init?.body ?? ""))
          return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
            status: 200, headers: { "content-type": "application/json" },
          })
        }) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.probed).toBe(1)
      expect(result.skipOverride).toBe(1)
      expect(result.lifted).toBe(0)
      expect(gw.calls.filter((c) => c.path === "/v1/magpie/unrest").length).toBe(0)
      expect(bodies[0]).toContain("different-model")
    } finally {
      await gw.close()
    }
  })

  test("order[] snapshot without a try-origin model hint is skipped (fail closed, no wrong-model probe)", async () => {
    const gw = await fakeGateway({
      trace: () => ({
        now: new Date(NOW).toISOString(),
        routes: [{
          time: new Date(NOW).toISOString(),
          tries: [],
          order: [
            {
              id: "opencode2api", provider: "opencode2api", who: "my-1", model: "deepseek-v4.1-flash-free",
              rest: { key: "opencode2api@my-1", why: "rate", status: 429, by: "retry-after", until: new Date(NOW + 7_200_000).toISOString() },
            },
            {
              id: "opencode2api", provider: "opencode2api", who: "my-1", model: "big-pickle",
              rest: { key: "opencode2api@my-1", why: "rate", status: 429, by: "retry-after", until: new Date(NOW + 7_200_000).toISOString() },
            },
          ],
        }],
        lifted: {},
      }),
      unrest: () => ({ status: 200, body: { lifted: true } }),
    })
    try {
      let fetchCalled = false
      const service = new CooldownService(opts({
        gatewayUrl: `http://127.0.0.1:${gw.port}`,
        fetchImpl: (async () => { fetchCalled = true; return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
          status: 200, headers: { "content-type": "application/json" },
        }) }) as unknown as typeof fetch,
      }))
      const result = await service.runOnce()
      expect(result.cooling).toBe(1)
      expect(result.probed).toBe(0)
      expect(result.lifted).toBe(0)
      expect(fetchCalled).toBe(false)
      expect(gw.calls.filter((c) => c.path === "/v1/magpie/unrest").length).toBe(0)
    } finally {
      await gw.close()
    }
  })
})

describe("GatewayHttp injection", () => {
  test("accepts an injected http implementation (loopback guard tested elsewhere)", async () => {
    const calls: string[] = []
    const httpImpl: GatewayHttp = {
      requestJson: async (url, init) => {
        calls.push(`${init.method ?? "GET"} ${url}`)
        return { ok: true, status: 200, json: { routes: [], lifted: {}, now: new Date(NOW).toISOString() } }
      },
    }
    const service = new CooldownService(opts({ gatewayUrl: "http://127.0.0.1:3425", http: httpImpl }))
    const result = await service.runOnce()
    expect(result.traceOk).toBe(true)
    expect(result.probed).toBe(0)
    expect(calls[0]).toContain("GET http://127.0.0.1:3425/v1/magpie/trace")
  })
})
