import { describe, expect, test } from "bun:test"
import {
  ACTIVE_PROBE_CONCURRENCY,
  ACTIVE_PROBE_MODEL,
  ActiveProbeService,
  classifyActiveProbeResponse,
  summarizeActiveProbe,
  type ActiveProbeResult,
} from "../src/active-probe"
import type { ProviderConfigEntry } from "../src/provider-config"

function entry(over: Partial<ProviderConfigEntry> = {}): ProviderConfigEntry {
  return {
    id: "my-1",
    providerId: "opencode2api-my",
    endpoint: "http://instance.test:8080/v1",
    apiKey: "sk-instance-secret-123456",
    enabled: true,
    ...over,
  }
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

function okText(content = "pong"): Response {
  return jsonResponse(200, { choices: [{ message: { role: "assistant", content } }] })
}

describe("classifyActiveProbeResponse", () => {
  test("2xx counts as served only with a usable completion", () => {
    expect(classifyActiveProbeResponse(200, "application/json", JSON.stringify({
      choices: [{ message: { role: "assistant", content: "pong" } }],
    }))).toEqual({ outcome: "served", reason: "json_content" })
    // 推理型模型只回 reasoning 也算有效 completion（与冷却探测同一口径）。
    expect(classifyActiveProbeResponse(200, "application/json", JSON.stringify({
      choices: [{ message: { role: "assistant", content: "", reasoning: "thinking" } }],
    })).outcome).toBe("served")
    // 流式 SSE 的 content 也能识别。
    expect(classifyActiveProbeResponse(200, "text/event-stream",
      'data: {"choices":[{"message":{"content":"pong"}}]}\n\ndata: [DONE]\n')).toEqual({ outcome: "served", reason: "sse_content" })
  })

  test("2xx with HTML, empty choices or cut JSON is a failed probe, not served", () => {
    expect(classifyActiveProbeResponse(200, "text/html", "<html>login</html>")).toMatchObject({ outcome: "failed", reason: "html" })
    expect(classifyActiveProbeResponse(200, "application/json", JSON.stringify({ choices: [] }))).toMatchObject({ outcome: "failed", reason: "no_content" })
    expect(classifyActiveProbeResponse(200, "application/json", '{"choices":[{"message":{"content":"p')).toMatchObject({ outcome: "failed", reason: "not_json" })
  })

  test("429/402 separate quota exhaustion from an ordinary rate limit", () => {
    expect(classifyActiveProbeResponse(429, "application/json", JSON.stringify({
      type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit exceeded" },
    }))).toEqual({ outcome: "quota", reason: "quota_exhausted" })
    expect(classifyActiveProbeResponse(429, "application/json", JSON.stringify({
      error: { type: "insufficient_quota", message: "You exceeded your current quota" },
    }))).toEqual({ outcome: "quota", reason: "quota_exhausted" })
    expect(classifyActiveProbeResponse(429, "text/plain", "too many requests")).toEqual({ outcome: "rate_limited", reason: "http_429" })
    expect(classifyActiveProbeResponse(402, "text/plain", "")).toEqual({ outcome: "quota", reason: "quota_exhausted" })
  })

  test("403/429 FreeTierError is client rejection, distinct from credentials and quota", () => {
    const body = JSON.stringify({
      type: "error",
      error: { type: "FreeTierError", message: "The free tier can only be used from within OpenCode" },
    })
    expect(classifyActiveProbeResponse(403, "application/json", body)).toEqual({ outcome: "client_rejected", reason: "client_rejected" })
    expect(classifyActiveProbeResponse(429, "application/json", body)).toEqual({ outcome: "client_rejected", reason: "client_rejected" })
    // 普通 403 / 401 才是凭据或权限失效。
    expect(classifyActiveProbeResponse(403, "text/plain", "forbidden")).toEqual({ outcome: "auth", reason: "http_403" })
    expect(classifyActiveProbeResponse(401, "application/json", JSON.stringify({ error: { message: "invalid api key" } }))).toEqual({ outcome: "auth", reason: "http_401" })
    // 同时出现「free tier」和 quota 信号时，额度用完优先，不能误判成客户端被拒。
    expect(classifyActiveProbeResponse(429, "application/json", JSON.stringify({
      error: { type: "FreeUsageLimitError", message: "free tier usage limit reached" },
    })).outcome).toBe("quota")
  })

  test("other 4xx/5xx are plain failures and never claim the instance is healthy", () => {
    expect(classifyActiveProbeResponse(400, "application/json", JSON.stringify({ error: { message: "bad request" } }))).toEqual({ outcome: "failed", reason: "http_400" })
    expect(classifyActiveProbeResponse(500, "text/plain", "boom")).toEqual({ outcome: "failed", reason: "http_500" })
    expect(classifyActiveProbeResponse(503, "text/plain", "unavailable")).toEqual({ outcome: "failed", reason: "http_503" })
  })
})

describe("ActiveProbeService", () => {
  test("sends one minimal big-pickle chat completion with the instance's own endpoint and key", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    let tick = 1000
    const service = new ActiveProbeService({
      configs: () => [entry()],
      now: () => (tick += 5),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init: init ?? {} })
        return okText()
      }) as unknown as typeof fetch,
    })
    const result = await service.probe("my-1")
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("http://instance.test:8080/v1/chat/completions")
    expect(calls[0].init.method).toBe("POST")
    expect(calls[0].init.redirect).toBe("error")
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer sk-instance-secret-123456")
    expect(headers["content-type"]).toBe("application/json")
    const body = JSON.parse(String(calls[0].init.body))
    expect(body).toEqual({
      model: "big-pickle",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
      stream: false,
    })
    expect(result).toMatchObject({
      id: "my-1",
      model: ACTIVE_PROBE_MODEL,
      outcome: "served",
      httpStatus: 200,
      reason: "json_content",
    })
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    const view = service.latest()
    expect(view).toEqual({ model: "big-pickle", results: [result] })
    // 结果只含分类与耗时，绝不能带出真实 key。
    expect(JSON.stringify(view)).not.toContain("sk-instance-secret")
  })

  test("skips unconfigured, disabled and keyless instances without touching the network", async () => {
    let fetches = 0
    const configs = [
      entry({ id: "my-1", enabled: false }),
      entry({ id: "my-2", apiKey: "   " }),
      entry({ id: "my-3", endpoint: "http://my-3.test/v1", apiKey: "sk-three" }),
    ]
    const service = new ActiveProbeService({
      configs: () => configs,
      fetchImpl: (async () => { fetches++; return okText() }) as unknown as typeof fetch,
    })
    const results = await service.probeMany(["my-1", "my-2", "my-4", "my-3"])
    expect(fetches).toBe(1)
    expect(results.map((r) => [r.id, r.outcome, r.reason])).toEqual([
      ["my-1", "skipped", "disabled"],
      ["my-2", "skipped", "missing_key"],
      ["my-4", "skipped", "not_configured"],
      ["my-3", "served", "json_content"],
    ])
    expect(service.latest().results.map((r) => r.id)).toEqual(["my-1", "my-2", "my-3", "my-4"])
    expect(summarizeActiveProbe(results)).toMatchObject({ served: 1, skipped: 3, failed: 0 })
  })

  test("a timed-out probe reports timeout without claiming health or failure of the instance", async () => {
    const service = new ActiveProbeService({
      configs: () => [entry()],
      timeoutMs: 15,
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
      })) as unknown as typeof fetch,
    })
    const result = await service.probe("my-1")
    expect(result).toMatchObject({ id: "my-1", outcome: "timeout", httpStatus: null, reason: "timeout" })
  })

  test("a transport error is a failed probe with no HTTP status", async () => {
    const service = new ActiveProbeService({
      configs: () => [entry()],
      fetchImpl: (async () => { throw new Error("ECONNREFUSED") }) as unknown as typeof fetch,
    })
    const result = await service.probe("my-1")
    expect(result).toMatchObject({ outcome: "failed", httpStatus: null, reason: "transport_error" })
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED")
  })

  test("concurrent clicks on the same instance share one in-flight request", async () => {
    let fetches = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const service = new ActiveProbeService({
      configs: () => [entry()],
      fetchImpl: (async () => { fetches++; await gate; return okText() }) as unknown as typeof fetch,
    })
    const first = service.probe("my-1")
    const second = service.probe("my-1")
    expect(second).toBe(first)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(fetches).toBe(1)
    expect(a.outcome).toBe("served")
    expect(b.outcome).toBe("served")
  })

  test("probeMany keeps input order, bounds concurrency and uses each instance's own credential", async () => {
    const configs = ["my-1", "my-2", "my-3", "my-4"].map((id) => entry({
      id,
      providerId: `opencode2api-${id}`,
      endpoint: `http://${id}.test/v1`,
      apiKey: `sk-key-${id}`,
    }))
    const seenAuth = new Map<string, string>()
    let active = 0
    let maxActive = 0
    const service = new ActiveProbeService({
      configs: () => configs,
      concurrency: 2,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        active++
        maxActive = Math.max(maxActive, active)
        const url = String(input)
        seenAuth.set(url, String((init?.headers as Record<string, string>).authorization))
        await new Promise((resolve) => setTimeout(resolve, 10))
        active--
        return okText()
      }) as unknown as typeof fetch,
    })
    const order = ["my-4", "my-1", "my-3", "my-2"]
    const results = await service.probeMany(order)
    expect(results.map((r) => r.id)).toEqual(order)
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(maxActive).toBeGreaterThan(1)
    for (const id of order) {
      expect(seenAuth.get(`http://${id}.test/v1/chat/completions`)).toBe(`Bearer sk-key-${id}`)
    }
    // 默认并发上限仍是 4，不会因为一次「全部探测」同时打爆 16 个实例。
    expect(ACTIVE_PROBE_CONCURRENCY).toBe(4)
  })

  test("oversized responses are cut off at the body cap instead of buffered forever", async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new TextEncoder().encode("x".repeat(16 * 1024)))
        if (pulls > 100) controller.close()
      },
    })
    const service = new ActiveProbeService({
      configs: () => [entry()],
      fetchImpl: (async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    })
    const result = await service.probe("my-1")
    expect(result).toMatchObject({ outcome: "failed", httpStatus: 200, reason: "not_json" })
    expect(pulls).toBeLessThanOrEqual(8)
  })

  test("summarizeActiveProbe counts every outcome bucket", () => {
    const results: ActiveProbeResult[] = [
      { id: "my-1", at: 1, model: "big-pickle", outcome: "served", httpStatus: 200, latencyMs: 1, reason: "json_content" },
      { id: "my-2", at: 1, model: "big-pickle", outcome: "quota", httpStatus: 429, latencyMs: 1, reason: "quota_exhausted" },
      { id: "my-3", at: 1, model: "big-pickle", outcome: "client_rejected", httpStatus: 403, latencyMs: 1, reason: "client_rejected" },
      { id: "my-4", at: 1, model: "big-pickle", outcome: "failed", httpStatus: null, latencyMs: 1, reason: "transport_error" },
    ]
    expect(summarizeActiveProbe(results)).toEqual({
      served: 1, rate_limited: 0, quota: 1, auth: 0, client_rejected: 1, failed: 1, timeout: 0, skipped: 0,
    })
  })
})
