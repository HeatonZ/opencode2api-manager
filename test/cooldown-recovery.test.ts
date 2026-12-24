import { describe, expect, test } from "bun:test"
import {
  PROBE_INTERVAL_MS,
  buildProbeRequest,
  classifyProbe,
  extractRestKey,
  identityOf,
  isRecoverableByProbe,
  reconstructCooling,
  type RestEntry,
} from "../src/cooldown-recovery"

const NOW = 1_700_000_000_000

function rest(over: Partial<RestEntry> = {}): RestEntry {
  return {
    key: "opencode2api@my-1",
    model: "",
    hintModel: "",
    why: "failRate",
    by: "retry-after",
    status: 429,
    untilMs: NOW + 7_200_000,
    routeTimeMs: NOW,
    source: "try",
    ...over,
  }
}

/** trace 里的一个 route（与宿主 v0.1.5910+ 契约一致）。 */
function route(time: string, opts: {
  provider?: string
  tries?: Array<{ id?: string; status?: number; model?: string; served?: string; rest?: Record<string, unknown> }>
  order?: Array<{ id?: string; who?: string; model?: string; rest?: Record<string, unknown> }>
} = {}) {
  return {
    time,
    provider: opts.provider ?? "aihub",
    model: "group/main",
    status: 429,
    tries: opts.tries ?? [],
    order: opts.order ?? [],
  }
}

describe("extractRestKey / identityOf", () => {
  test("account-level rest key maps to the instance id after the @", () => {
    expect(extractRestKey("opencode2api@my-1")).toBe("my-1")
    expect(identityOf("opencode2api@my-1")).toBe("opencode2api@my-1")
  })

  test("per-model rest key keeps the model suffix in identity but maps instance from base", () => {
    expect(extractRestKey("opencode2api@mir-3/deepseek-v4.1-flash-free")).toBe("mir-3")
    expect(identityOf("opencode2api@mir-3/deepseek-v4.1-flash-free")).toBe("opencode2api@mir-3")
  })

  test("unknown provider keys are rejected verbatim (never narrowed or guessed)", () => {
    expect(extractRestKey("freellm-opencode@sub-store·342c4c")).toBeNull()
    expect(extractRestKey("opencode2api-bogus@my-1")).toBeNull()
    expect(extractRestKey("")).toBeNull()
    expect(extractRestKey("opencode2api@not-an-instance")).toBeNull()
  })
})

describe("reconstructCooling", () => {
  const allow = new Set(["my-1", "my-2", "mir-3"])

  test("reconstructs only allowlisted, still-active opencode2api rests from try origins", () => {
    const trace = {
      now: new Date(NOW).toISOString(),
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [
            { id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: { key: "opencode2api@my-1", status: 429, why: "failRate", by: "retry-after", until: new Date(NOW + 7_200_000).toISOString() } },
            { id: "freellm@x", status: 429, rest: { key: "freellm@x", status: 429, until: new Date(NOW + 9_000_000).toISOString() } },
          ],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW })
    expect(out.length).toBe(1)
    expect(out[0].key).toBe("opencode2api@my-1")
    // Account-level rest key (no /model) stays account-level even though the
    // triggering try carried a model label; that triggering model is retained
    // as a probe HINT so recovery is verified on the model that actually failed.
    expect(out[0].model).toBe("")
    expect(out[0].hintModel).toBe("deepseek-v4.1-flash-free")
    expect(out[0].status).toBe(429)
  })

  test("order[] snapshot model is never used as the triggering hint (it is only a slot model)", () => {
    const trace = {
      routes: [route(new Date(NOW).toISOString(), {
        order: [
          { id: "opencode2api", who: "my-1", model: "deepseek-v4.1-flash-free", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } },
          { id: "opencode2api", who: "my-1", model: "big-pickle", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } },
        ],
        tries: [],
      })],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW })
    expect(out.length).toBe(1)
    expect(out[0].model).toBe("")
    expect(out[0].hintModel).toBe("")
  })

  test("a later order[] snapshot with the same until keeps the try-origin hint", () => {
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: {
            key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
          } }],
        }),
        route(new Date(NOW + 1_000).toISOString(), {
          order: [
            { id: "opencode2api", who: "my-1", model: "big-pickle", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } },
          ],
          tries: [],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 2_000 })
    expect(out.length).toBe(1)
    expect(out[0].hintModel).toBe("deepseek-v4.1-flash-free")
  })

  test("a newer rest generation seen only in order[] drops the stale hint (fail closed)", () => {
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 429, model: "deepseek-v4.1-flash-free", rest: {
            key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString(),
          } }],
        }),
        route(new Date(NOW + 1_000).toISOString(), {
          order: [
            { id: "opencode2api", who: "my-1", model: "big-pickle", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 9_000_000).toISOString() } },
          ],
          tries: [],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 2_000 })
    expect(out.length).toBe(1)
    expect(out[0].untilMs).toBe(NOW + 9_000_000)
    expect(out[0].hintModel).toBe("")
  })

  test("keeps only the newest generation per key (greatest until wins)", () => {
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 429, rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 3_000_000).toISOString() } }],
        }),
        route(new Date(NOW + 1_000).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 429, rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } }],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW })
    expect(out.length).toBe(1)
    expect(out[0].untilMs).toBe(NOW + 7_200_000)
  })

  test("a later success for the same identity cancels an account-level rest", () => {
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 429, rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } }],
        }),
        route(new Date(NOW + 1_000).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 200, served: "deepseek-v4.1-flash-free" }],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 2_000 })
    expect(out.length).toBe(0)
  })

  test("a success on a DIFFERENT model does NOT cancel a per-model rest", () => {
    // Real-trace regression: mir-6 fails on deepseek-v4.1-flash-free (model rest)
    // then answers big-pickle successfully. The model rest must survive.
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@mir-3", status: 502, model: "deepseek-v4.1-flash-free", served: "deepseek-v4.1-flash-free", rest: {
            key: "opencode2api@mir-3/deepseek-v4.1-flash-free", model: "deepseek-v4.1-flash-free", status: 502,
            until: new Date(NOW + 7_200_000).toISOString(),
          } }],
        }),
        route(new Date(NOW + 25_000).toISOString(), {
          tries: [{ id: "opencode2api@mir-3", status: 200, model: "big-pickle", served: "big-pickle" }],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 30_000 })
    expect(out.length).toBe(1)
    expect(out[0].key).toBe("opencode2api@mir-3/deepseek-v4.1-flash-free")
    expect(out[0].model).toBe("deepseek-v4.1-flash-free")
  })

  test("a success on the SAME model cancels the per-model rest", () => {
    const trace = {
      routes: [
        route(new Date(NOW).toISOString(), {
          tries: [{ id: "opencode2api@mir-3", status: 429, model: "deepseek-v4.1-flash-free", rest: {
            key: "opencode2api@mir-3/deepseek-v4.1-flash-free", model: "deepseek-v4.1-flash-free", status: 429,
            until: new Date(NOW + 7_200_000).toISOString(),
          } }],
        }),
        route(new Date(NOW + 25_000).toISOString(), {
          tries: [{ id: "opencode2api@mir-3", status: 200, model: "deepseek-v4.1-flash-free", served: "deepseek-v4.1-flash-free" }],
        }),
      ],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 30_000 })
    expect(out.length).toBe(0)
  })

  test("a hand lift at/after the route time cancels the rest", () => {
    const trace = {
      routes: [route(new Date(NOW).toISOString(), {
        tries: [{ id: "opencode2api@my-1", status: 429, rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } }],
      })],
      lifted: { "opencode2api@my-1": new Date(NOW + 500).toISOString() },
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 1_000 })
    expect(out.length).toBe(0)
  })

  test("expired rests are dropped", () => {
    const trace = {
      routes: [route(new Date(NOW).toISOString(), {
        tries: [{ id: "opencode2api@my-1", status: 429, rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 1_000).toISOString() } }],
      })],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW + 5_000 })
    expect(out.length).toBe(0)
  })

  test("order[].rest snapshot is authoritative (long cooldown outlives the 2-minute try window)", () => {
    const trace = {
      routes: [route(new Date(NOW).toISOString(), {
        order: [{ id: "opencode2api@my-1", model: "x", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } }],
        tries: [],
      })],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW })
    expect(out.length).toBe(1)
    expect(out[0].key).toBe("opencode2api@my-1")
    expect(out[0].untilMs).toBe(NOW + 7_200_000)
  })

  test("an order snapshot rest is cleared by a later success or lift like any other rest", () => {
    const snapshot = {
      routes: [
        route(new Date(NOW).toISOString(), {
          order: [{ id: "opencode2api@my-1", model: "x", rest: { key: "opencode2api@my-1", status: 429, until: new Date(NOW + 7_200_000).toISOString() } }],
          tries: [],
        }),
        route(new Date(NOW + 1_000).toISOString(), {
          tries: [{ id: "opencode2api@my-1", status: 200, served: "m" }],
        }),
      ],
      lifted: {},
    }
    // The snapshot alone does reconstruct one cooling entry.
    const snapshotOnly = { routes: snapshot.routes.slice(0, 1), lifted: {} }
    expect(reconstructCooling(snapshotOnly as never, { allowlist: allow, nowMs: NOW + 500 }).length).toBe(1)
    // A later success clears it.
    expect(reconstructCooling(snapshot as never, { allowlist: allow, nowMs: NOW + 2_000 }).length).toBe(0)
    const lifted = {
      routes: snapshot.routes.slice(0, 1),
      lifted: { "opencode2api@my-1": new Date(NOW + 500).toISOString() },
    }
    expect(reconstructCooling(lifted as never, { allowlist: allow, nowMs: NOW + 1_000 }).length).toBe(0)
  })

  test("an order snapshot rest with a different identity or expired until is not cooling", () => {
    const trace = {
      routes: [route(new Date(NOW).toISOString(), {
        order: [
          { id: "opencode2api", who: "mir-3", rest: { key: "opencode2api@mir-3", status: 429, until: new Date(NOW - 1_000).toISOString() } },
          { id: "opencode2api", who: "not-allowlisted", rest: { key: "opencode2api@not-allowlisted", status: 429, until: new Date(NOW + 7_200_000).toISOString() } },
          { id: "opencode2api@my-1/deepseek", rest: { key: "opencode2api@mir-3/deepseek", status: 502, until: new Date(NOW + 7_200_000).toISOString() } },
        ],
        tries: [],
      })],
      lifted: {},
    }
    const out = reconstructCooling(trace as never, { allowlist: allow, nowMs: NOW })
    expect(out.map((e) => e.key)).toEqual(["opencode2api@mir-3/deepseek"])
    expect(out[0].model).toBe("deepseek")
    expect(out[0].source).toBe("order")
  })

  test("fail-closed: malformed trace returns no entries rather than fabricating cooling", () => {
    expect(reconstructCooling(null as never, { allowlist: allow, nowMs: NOW })).toEqual([])
    expect(reconstructCooling({} as never, { allowlist: allow, nowMs: NOW })).toEqual([])
  })
})

describe("buildProbeRequest", () => {
  test("builds a real chat completion with the affected model and a bounded generation", () => {
    const req = buildProbeRequest({ endpoint: "http://instance/v1", key: "sk-real", model: "deepseek-v4.1-flash-free" })
    expect(req.url).toBe("http://instance/v1/chat/completions")
    expect(req.init.method).toBe("POST")
    const headers = new Headers(req.init.headers)
    expect(headers.get("authorization")).toBe("Bearer sk-real")
    const body = JSON.parse(String(req.init.body))
    expect(body.model).toBe("deepseek-v4.1-flash-free")
    expect(body.max_tokens).toBe(8)
    expect(body.stream).toBe(false)
    expect(body.messages[0].content).toBe("ping")
    expect(JSON.stringify(body)).not.toContain("sk-real")
  })
})

describe("classifyProbe", () => {
  test("429 is rate_limited and never a recovery", () => {
    const out = classifyProbe(429, "text/plain", "{}")
    expect(out.outcome).toBe("rate_limited")
  })

  test("401 is unauthorized (credential lock, not a cooldown)", () => {
    expect(classifyProbe(401, "text/plain", "{}").outcome).toBe("unauthorized")
  })

  test("200 with a valid completion is recovered", () => {
    const body = JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" } }] })
    const out = classifyProbe(200, "application/json", body)
    expect(out.outcome).toBe("recovered")
    expect(out.hasContent).toBe(true)
  })

  test("200 with reasoning-only content also counts as recovered", () => {
    const body = JSON.stringify({ choices: [{ message: { role: "assistant", content: "", reasoning: "thinking" } }] })
    expect(classifyProbe(200, "application/json", body).outcome).toBe("recovered")
  })

  test("200 with an HTML page or empty choices is not recovered", () => {
    expect(classifyProbe(200, "text/html", "<html>login</html>").outcome).toBe("failed")
    expect(classifyProbe(200, "application/json", "{bad json").outcome).toBe("failed")
    expect(classifyProbe(200, "application/json", JSON.stringify({ choices: [] })).outcome).toBe("failed")
  })

  test("5xx and other statuses are transient failures", () => {
    expect(classifyProbe(502, "text/plain", "").outcome).toBe("failed")
    expect(classifyProbe(200, "application/json", JSON.stringify({ error: { message: "no quota" } })).outcome).toBe("failed")
  })

  test("429/403 reasons split quota exhaustion and client rejection", () => {
    expect(classifyProbe(429, "application/json", JSON.stringify({
      type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit exceeded" },
    }))).toEqual({ outcome: "rate_limited", hasContent: false, reason: "quota_exhausted" })
    expect(classifyProbe(429, "application/json", JSON.stringify({
      type: "error", error: { type: "FreeTierError", message: "The free tier can only be used from within OpenCode" },
    }))).toEqual({ outcome: "failed", hasContent: false, reason: "client_rejected" })
    expect(classifyProbe(403, "application/json", JSON.stringify({
      type: "error", error: { type: "FreeTierError", message: "The free tier can only be used from within OpenCode" },
    }))).toEqual({ outcome: "failed", hasContent: false, reason: "client_rejected" })
    expect(classifyProbe(429, "text/plain", "too many requests")).toEqual({ outcome: "rate_limited", hasContent: false, reason: "http_429" })
    expect(classifyProbe(403, "text/plain", "forbidden")).toEqual({ outcome: "failed", hasContent: false, reason: "http_403" })
  })
})

describe("isRecoverableByProbe", () => {
  test("a per-model rest is unlocked only by an exact model match", () => {
    expect(isRecoverableByProbe("deepseek-v4.1-flash", "deepseek-v4.1-flash")).toBe(true)
    expect(isRecoverableByProbe("big-pickle", "deepseek-v4.1-flash")).toBe(false)
    expect(isRecoverableByProbe("", "deepseek-v4.1-flash")).toBe(false)
  })

  test("an account-level rest (no affected model) is unlocked by any successful model", () => {
    expect(isRecoverableByProbe("big-pickle", "")).toBe(true)
    expect(isRecoverableByProbe("deepseek-v4.1-flash", "")).toBe(true)
    expect(isRecoverableByProbe("", "")).toBe(false)
  })
})

describe("PROBE_INTERVAL_MS", () => {
  test("is fixed at 120 seconds as configured", () => {
    expect(PROBE_INTERVAL_MS).toBe(120_000)
  })
})
