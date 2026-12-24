import { describe, expect, test } from "bun:test"
import { DEFAULT_POLICY_CONFIG, RecoveryPolicy, classifyErrorBody, classifyFailure, type InstancePolicyState, type RemoteDriver } from "../src/policy"

function freshState(overrides: Partial<InstancePolicyState> = {}): InstancePolicyState {
  return {
    autoRestart: false,
    disabled: false,
    failures: 0,
    restarts: [],
    nextCheckAt: 0,
    lastRestartAt: null,
    lastOutcome: null,
    lastCheckAt: null,
    lastHealth: "unchecked",
    lastError: null,
    lastHttpStatus: null,
    lastCheckSource: null,
    ...overrides,
  }
}

function fakeDriver(overrides: Partial<RemoteDriver> = {}): RemoteDriver & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    available: true,
    kind: "fake",
    allowsAuto: () => ({ allowed: true }),
    allowsManual: () => ({ allowed: true }),
    async restart(id) {
      calls.push(id)
      return { ok: true, message: "ok" }
    },
    ...overrides,
  }
}

const failure = (now: number, failureClass: "transport" | "http_5xx" = "transport") => ({
  at: now,
  status: "unhealthy" as const,
  failureClass,
  message: "probe failed",
})

describe("failure classification", () => {
  test("only transport and 5xx are retryable", () => {
    expect(classifyFailure({ kind: "transport" })).toBe("transport")
    expect(classifyFailure({ kind: "http", status: 500 })).toBe("http_5xx")
    expect(classifyFailure({ kind: "http", status: 503 })).toBe("http_5xx")
    expect(classifyFailure({ kind: "http", status: 401 })).toBe("auth")
    expect(classifyFailure({ kind: "http", status: 403 })).toBe("auth")
    expect(classifyFailure({ kind: "http", status: 429 })).toBe("rate_limit")
    expect(classifyFailure({ kind: "http", status: 429, body: "insufficient_quota" })).toBe("quota")
    expect(classifyFailure({ kind: "http", status: 402 })).toBe("quota")
    expect(classifyFailure({ kind: "http", status: 400 })).toBe("client")
  })

  test("error bodies split quota exhaustion from client fingerprint rejection", () => {
    const freeUsageLimit = JSON.stringify({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "Free usage limit exceeded" },
    })
    // 429 FreeUsageLimitError 不再因为缺少带空格的「free usage limit」而误判成普通限流。
    expect(classifyFailure({ kind: "http", status: 429, body: freeUsageLimit })).toBe("quota")
    expect(classifyFailure({ kind: "http", status: 429, body: '{"error":{"type":"FreeUsageLimitError"}}' })).toBe("quota")
    expect(classifyFailure({ kind: "http", status: 429, body: '{"error":{"type":"free_usage_limit_error"}}' })).toBe("quota")
    // 403/429 FreeTierError / 只允许在 OpenCode 内使用：客户端被拒，不是 key 失效，也不是额度用完。
    const freeTier = JSON.stringify({
      type: "error",
      error: { type: "FreeTierError", message: "The free tier can only be used from within OpenCode" },
    })
    expect(classifyFailure({ kind: "http", status: 403, body: freeTier })).toBe("client")
    expect(classifyFailure({ kind: "http", status: 429, body: freeTier })).toBe("client")
    expect(classifyFailure({ kind: "http", status: 403, body: '{"error":{"message":"client fingerprint rejected"}}' })).toBe("client")
    // 没有这些信号时保持原分类。
    expect(classifyFailure({ kind: "http", status: 403, body: "forbidden" })).toBe("auth")
    expect(classifyFailure({ kind: "http", status: 429, body: "slow down" })).toBe("rate_limit")
    expect(classifyErrorBody("FreeUsageLimitError")).toBe("quota")
    expect(classifyErrorBody("FreeTierError")).toBe("client_rejected")
    expect(classifyErrorBody("plain error")).toBeNull()
  })
})

describe("recovery policy", () => {
  test("defaults are off and three consecutive retryable failures are required", async () => {
    const driver = fakeDriver()
    const policy = new RecoveryPolicy(DEFAULT_POLICY_CONFIG, { driver, now: () => 1000 })
    const offState = freshState({ autoRestart: true })
    expect((await policy.recordOutcome("my-1", offState, failure(1000))).restarted).toBe(false)
    expect(offState.failures).toBe(1)
    await policy.recordOutcome("my-1", offState, failure(1001))
    await policy.recordOutcome("my-1", offState, failure(1002))
    expect(driver.calls).toEqual([])
    expect(offState.failures).toBe(3)

    const state = freshState({ autoRestart: true })
    const cfg = { ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }
    const p = new RecoveryPolicy(cfg, { driver, now: () => 1002 })
    await p.recordOutcome("my-1", state, failure(1000))
    await p.recordOutcome("my-1", state, failure(1001))
    expect(driver.calls).toEqual([])
    expect(state.failures).toBe(2)
    const third = await p.recordOutcome("my-1", state, failure(1002))
    expect(third.restarted).toBe(true)
    expect(driver.calls).toEqual(["my-1"])
    expect(state.failures).toBe(0)
    expect(state.nextCheckAt).toBe(1002 + DEFAULT_POLICY_CONFIG.restartWaitMs)
  })

  test("global and per-instance switches and manual disable block automatic restart", async () => {
    const driver = fakeDriver()
    const now = () => 5000
    const base = { ...DEFAULT_POLICY_CONFIG, failureThreshold: 3 }
    for (const [cfg, state] of [
      [{ ...base, globalAutoRestart: false }, freshState({ autoRestart: true, failures: 2 })],
      [{ ...base, globalAutoRestart: true }, freshState({ autoRestart: false, failures: 2 })],
      [{ ...base, globalAutoRestart: true }, freshState({ autoRestart: true, disabled: true, failures: 2 })],
    ] as const) {
      const policy = new RecoveryPolicy(cfg, { driver, now })
      const decision = await policy.recordOutcome("my-1", state as InstancePolicyState, failure(5000))
      expect(decision.restarted).toBe(false)
      expect(decision.reason).toContain("disabled")
    }
    expect(driver.calls).toEqual([])
  })

  test("401/403/429/quota never restart and break the retryable streak", async () => {
    const driver = fakeDriver()
    const cfg = { ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }
    const policy = new RecoveryPolicy(cfg, { driver, now: () => 1000 })
    const state = freshState({ autoRestart: true, failures: 2 })
    for (const cls of ["auth", "rate_limit", "quota"] as const) {
      state.failures = 2
      const d = await policy.recordOutcome("my-1", state, { at: 1000, status: "unhealthy", failureClass: cls })
      expect(d.restarted).toBe(false)
      expect(d.reason).toContain("non_retryable")
      expect(state.failures).toBe(0)
    }
    expect(driver.calls).toEqual([])
  })

  test("healthy outcome clears the failure count", async () => {
    const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }, { driver: fakeDriver(), now: () => 1000 })
    const state = freshState({ autoRestart: true, failures: 2 })
    const d = await policy.recordOutcome("my-1", state, { at: 1000, status: "healthy", failureClass: "healthy" })
    expect(d.restarted).toBe(false)
    expect(state.failures).toBe(0)
    expect(state.lastHealth).toBe("healthy")
  })

  test("concurrent checks/restarts are mutexed per instance", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    const driver = fakeDriver({
      async restart() {
        calls += 1
        await gate
        return { ok: true }
      },
    })
    const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }, { driver, now: () => 1000 })
    const state = freshState({ autoRestart: true, failures: 2 })
    const first = policy.recordOutcome("my-1", state, failure(1000))
    await Promise.resolve()
    const second = await policy.recordOutcome("my-1", state, failure(1000))
    expect(second.reason).toContain("concurrent")
    expect(calls).toBe(1)
    release()
    expect((await first).restarted).toBe(true)
  })

  test("restart timeout, backoff and upper bound prevent tight loops", async () => {
    let now = 0
    const driver = fakeDriver({
      async restart() {
        return await new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 50))
      },
    })
    const cfg = {
      ...DEFAULT_POLICY_CONFIG,
      globalAutoRestart: true,
      failureThreshold: 1,
      maxRestartsPerWindow: 2,
      backoffBaseMs: 100,
      backoffMaxMs: 1000,
      restartWaitMs: 10,
      restartTimeoutMs: 5,
      windowMs: 10000,
    }
    const policy = new RecoveryPolicy(cfg, { driver, now: () => now })
    const state = freshState({ autoRestart: true })
    const timedOut = await policy.recordOutcome("my-1", state, failure(now))
    expect(timedOut.restarted).toBe(false)
    expect(timedOut.reason).toContain("timeout")
    expect(state.nextCheckAt).toBeGreaterThan(now)
    expect((await policy.recordOutcome("my-1", state, failure(now))).reason).toContain("wait")

    const fast = fakeDriver()
    const p2 = new RecoveryPolicy({ ...cfg, restartTimeoutMs: 100 }, { driver: fast, now: () => now })
    const s2 = freshState({ autoRestart: true })
    now = 0
    const firstRestart = await p2.recordOutcome("my-1", s2, failure(now))
    expect(firstRestart.restarted).toBe(true)
    now = s2.nextCheckAt
    const early = await p2.recordOutcome("my-1", s2, failure(now))
    expect(early.restarted).toBe(false)
    expect(early.reason).toContain("backoff")
    now = s2.nextCheckAt
    const secondRestart = await p2.recordOutcome("my-1", s2, failure(now))
    expect(secondRestart.restarted).toBe(true)
    now += cfg.backoffMaxMs
    const capped = await p2.recordOutcome("my-1", s2, failure(now))
    expect(capped.restarted).toBe(false)
    expect(capped.reason).toContain("cap")
    expect(fast.calls.length).toBe(2)
  })

  test("manual disable is not revived and manual restart refuses disabled instance", async () => {
    const driver = fakeDriver()
    const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }, { driver, now: () => 1000 })
    const state = freshState({ autoRestart: true, disabled: true })
    const d = await policy.recordOutcome("my-1", state, failure(1000))
    expect(d.restarted).toBe(false)
    expect(d.reason).toContain("disabled")
    const m = await policy.manualRestart("my-1", state, { confirm: "my-1" })
    expect(m.restarted).toBe(false)
    expect(m.reason).toContain("disabled")
    expect(driver.calls).toEqual([])
  })

  test("auto restart is refused when driver policy disallows it (e.g. mir windows ownership)", async () => {
    const driver = fakeDriver({ allowsAuto: () => ({ allowed: false, reason: "mir_windows_ownership_unverified" }) })
    const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }, { driver, now: () => 1000 })
    const state = freshState({ autoRestart: true, failures: 2 })
    const d = await policy.recordOutcome("mir-1", state, failure(1000))
    expect(d.restarted).toBe(false)
    expect(d.reason).toContain("mir_windows_ownership_unverified")
    expect(driver.calls).toEqual([])
  })
})
