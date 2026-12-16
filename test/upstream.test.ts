import { describe, expect, test } from "bun:test"
import { capRetryHeaders, redactUpstreamError } from "../src/upstream"

const NOW = 1_700_000_000_000
const ERROR_MESSAGE = "opencode2api upstream failed"

function onlyRetryHeaders(response: Response): string[] {
  return [...response.headers.keys()].sort()
}

describe("redactUpstreamError retry headers", () => {
  test("429 without upstream headers emits an explicit ten-minute retry window", () => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status: 429,
        headers: { "x-debug-key": "test-secret-upstream" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test("429 with unparseable upstream headers emits the ten-minute fallback", () => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status: 429,
        headers: { "retry-after": "soon", "retry-after-ms": "NaN" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([502, 504])("%s with unparseable upstream headers converts to 429 with ten-minute fallback", (status) => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status,
        headers: { "retry-after": "soon", "retry-after-ms": "NaN" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([429, 502, 504])("%s preserves valid upstream retry headers below the default", (status) => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status,
        headers: { "retry-after": "60", "retry-after-ms": "60000" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("60")
    expect(response.headers.get("retry-after-ms")).toBe("60000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([502, 504])("%s without upstream headers converts to 429 with ten-minute fallback", (status) => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", { status }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test("429 with overflowing numeric retry headers treats them as invalid and emits the ten-minute fallback", () => {
    const overflow = "9".repeat(400)
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status: 429,
        headers: { "retry-after": overflow, "retry-after-ms": overflow },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([502, 504])("%s with overflowing numeric retry headers converts to 429 and emits the ten-minute fallback", (status) => {
    const overflow = "9".repeat(400)
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status,
        headers: { "retry-after": overflow, "retry-after-ms": overflow },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("600")
    expect(response.headers.get("retry-after-ms")).toBe("600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([429, 502, 504])("%s with valid upstream headers still caps retry after at one hour", (status) => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status,
        headers: { "retry-after": "7200", "retry-after-ms": "7200000" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("3600")
    expect(response.headers.get("retry-after-ms")).toBe("3600000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })
})

describe("capRetryHeaders", () => {
  test.each([502, 504])("%s converts to 429 while preserving upstream headers without inventing retry headers", (status) => {
    const response = capRetryHeaders(
      new Response("upstream body", { status, headers: { "x-upstream-trace": "trace-123" } }),
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("x-upstream-trace")).toBe("trace-123")
    expect(response.headers.get("retry-after")).toBeNull()
    expect(response.headers.get("retry-after-ms")).toBeNull()
  })

  test.each([502, 504])("%s deletes overflowing numeric retry headers instead of clamping them", (status) => {
    const overflow = "9".repeat(400)
    const response = capRetryHeaders(
      new Response("upstream body", {
        status,
        headers: { "retry-after": overflow, "retry-after-ms": overflow },
      }),
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBeNull()
    expect(response.headers.get("retry-after-ms")).toBeNull()
  })
})
