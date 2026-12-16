import { describe, expect, test } from "bun:test"
import { HttpProbe, classifyHttpResult, validateProbeUrl } from "../src/checker"

describe("SSRF-safe probe", () => {
  test("only exact allowlisted probe URLs are accepted", () => {
    const allowed = ["http://127.0.0.1:9001/v1/models"]
    expect(validateProbeUrl("http://127.0.0.1:9001/v1/models", allowed)).toBe(true)
    expect(validateProbeUrl("http://127.0.0.1:9001/v1/models?x=1", allowed)).toBe(false)
    expect(validateProbeUrl("http://127.0.0.1:9002/v1/models", allowed)).toBe(false)
    expect(validateProbeUrl("http://169.254.169.254/latest", allowed)).toBe(false)
    expect(validateProbeUrl("file:///etc/passwd", allowed)).toBe(false)
    expect(validateProbeUrl("http://user:pass@127.0.0.1:9001/v1/models", allowed)).toBe(false)
  })

  test("fetch is never called for a non-allowlisted URL", async () => {
    let called = false
    const probe = new HttpProbe({ allowedUrls: ["http://127.0.0.1:9001/v1/models"], fetchImpl: (async () => { called = true; return new Response("ok") }) as unknown as typeof fetch })
    const result = await probe.probe("my-1", "http://127.0.0.1:9002/v1/models")
    expect(called).toBe(false)
    expect(result.status).toBe("unchecked")
    expect(result.error).toContain("probe_url_not_allowed")
  })

  test("classifies status and transport without inventing health", async () => {
    expect(classifyHttpResult(200).status).toBe("healthy")
    expect(classifyHttpResult(500).failureClass).toBe("http_5xx")
    expect(classifyHttpResult(401).failureClass).toBe("auth")
    expect(classifyHttpResult(429).failureClass).toBe("rate_limit")
    const probe = new HttpProbe({
      allowedUrls: ["http://127.0.0.1:9001/v1/models"],
      fetchImpl: (async () => { throw new Error("ECONNREFUSED") }) as unknown as typeof fetch,
    })
    const r = await probe.probe("my-1", "http://127.0.0.1:9001/v1/models")
    expect(r.status).toBe("unhealthy")
    expect(r.failureClass).toBe("transport")
  })

  test("HttpProbe reads a bounded 503 body and classifies insufficient_quota", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: { type: "insufficient_quota", message: "You exceeded your current quota" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        })
      },
    })
    try {
      const url = `http://127.0.0.1:${upstream.port}/v1/models`
      const probe = new HttpProbe({ allowedUrls: [url], timeoutMs: 1000 })
      const result = await probe.probe("my-1", url)
      expect(result.status).toBe("unhealthy")
      expect(result.httpStatus).toBe(503)
      expect(result.failureClass).toBe("quota")
    } finally {
      upstream.stop(true)
    }
  })

  test("HttpProbe reads bounded 402/429 bodies through the real fetch chain", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname === "/402") return new Response("payment required", { status: 402 })
        if (pathname === "/429-quota") return new Response(JSON.stringify({ error: { type: "insufficient_quota" } }), { status: 429 })
        return new Response("too many requests", { status: 429 })
      },
    })
    try {
      const base = `http://127.0.0.1:${upstream.port}`
      const urls = [`${base}/402`, `${base}/429`, `${base}/429-quota`]
      const probe = new HttpProbe({ allowedUrls: urls, timeoutMs: 1000 })
      expect((await probe.probe("my-1", urls[0])).failureClass).toBe("quota")
      expect((await probe.probe("my-1", urls[1])).failureClass).toBe("rate_limit")
      expect((await probe.probe("my-1", urls[2])).failureClass).toBe("quota")
    } finally {
      upstream.stop(true)
    }
  })

  test("HttpProbe never buffers an arbitrarily large 429 body", async () => {
    let pulls = 0
    let cancelled = false
    const chunk = new TextEncoder().encode("x".repeat(1024))
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls > 200) controller.close()
        else controller.enqueue(chunk)
      },
      cancel() { cancelled = true },
    })
    const probe = new HttpProbe({
      allowedUrls: ["http://127.0.0.1:9001/v1/models"],
      fetchImpl: (async () => new Response(stream, { status: 429 })) as unknown as typeof fetch,
    })
    const result = await probe.probe("my-1", "http://127.0.0.1:9001/v1/models")
    expect(result.failureClass).toBe("rate_limit")
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })

  test("HttpProbe reads a quota prefix from a huge 503 stream without buffering it", async () => {
    let pulls = 0
    let cancelled = false
    const first = new TextEncoder().encode('{"error":{"type":"insufficient_quota"}}')
    const chunk = new TextEncoder().encode("x".repeat(1024))
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) controller.enqueue(first)
        else if (pulls > 200) controller.close()
        else controller.enqueue(chunk)
      },
      cancel() { cancelled = true },
    })
    const probe = new HttpProbe({
      allowedUrls: ["http://127.0.0.1:9001/v1/models"],
      fetchImpl: (async () => new Response(stream, { status: 503 })) as unknown as typeof fetch,
    })
    const result = await probe.probe("my-1", "http://127.0.0.1:9001/v1/models")
    expect(result.failureClass).toBe("quota")
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })
})
