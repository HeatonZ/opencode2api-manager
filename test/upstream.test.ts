import { describe, expect, test } from "bun:test"
import { redactUpstreamError } from "../src/upstream"

const NOW = 1_700_000_000_000
const ERROR_MESSAGE = "opencode2api upstream failed"

function onlyRetryHeaders(response: Response): string[] {
  return [...response.headers.keys()].sort()
}

describe("redactUpstreamError retry headers", () => {
  test("429 without upstream headers emits an explicit five-minute retry window", () => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status: 429,
        headers: { "x-debug-key": "test-secret-upstream" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("300")
    expect(response.headers.get("retry-after-ms")).toBe("300000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test("429 with unparseable upstream headers emits the five-minute fallback", () => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", {
        status: 429,
        headers: { "retry-after": "soon", "retry-after-ms": "NaN" },
      }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("300")
    expect(response.headers.get("retry-after-ms")).toBe("300000")
    expect(onlyRetryHeaders(response)).toEqual(["content-type", "retry-after", "retry-after-ms"])
  })

  test.each([502, 504])("%s without upstream headers converts to 429 with five-minute fallback", (status) => {
    const response = redactUpstreamError(
      new Response("upstream echo test-secret-upstream", { status }),
      ERROR_MESSAGE,
      NOW,
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("300")
    expect(response.headers.get("retry-after-ms")).toBe("300000")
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
