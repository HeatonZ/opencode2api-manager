import { describe, expect, test } from "bun:test"
import { isAddrInUse, startSharedService, withPortRetry } from "../src/port-retry"

describe("isAddrInUse", () => {
  test("recognizes EADDRINUSE codes and Bun port-in-use messages", () => {
    expect(isAddrInUse(Object.assign(new Error("listen failed"), { code: "EADDRINUSE" }))).toBe(true)
    expect(isAddrInUse(new Error("Failed to start server. Is port 14327 in use?"))).toBe(true)
    expect(isAddrInUse(new Error("listen tcp 127.0.0.1:14327: address already in use"))).toBe(true)
  })

  test("recognizes a port error in a nested cause and ignores unrelated failures", () => {
    const nested = new Error("startServer failed", {
      cause: new Error("Failed to start server. Is port 14327 in use?"),
    })
    expect(isAddrInUse(nested)).toBe(true)
    expect(isAddrInUse(new Error("EACCES: permission denied"))).toBe(false)
    expect(isAddrInUse(null)).toBe(false)
    expect(isAddrInUse("address already in use")).toBe(false)
  })
})

describe("withPortRetry", () => {
  test("retries EADDRINUSE and resolves when the fake starter binds", async () => {
    const sleeps: number[] = []
    let calls = 0
    const result = await withPortRetry(
      () => {
        calls++
        if (calls < 3) throw new Error("Failed to start server. Is port 14327 in use?")
        return { boundPort: 14327 }
      },
      { attempts: 4, delayMs: 40, sleep: (ms) => { sleeps.push(ms) } },
    )

    expect(result).toEqual({ boundPort: 14327 })
    expect(calls).toBe(3)
    expect(sleeps).toEqual([40, 40])
  })

  test("rejects immediately on a non-port error without calling start again", async () => {
    const denial = Object.assign(new Error("permission denied"), { code: "EACCES" })
    let calls = 0
    let slept = false
    const error = await withPortRetry(
      () => {
        calls++
        throw denial
      },
      { attempts: 5, sleep: () => { slept = true } },
    ).catch((err: unknown) => err)

    expect(error).toBe(denial)
    expect(calls).toBe(1)
    expect(slept).toBe(false)
  })

  test("throws the original port error after the attempt budget is exhausted", async () => {
    const busy = new Error("Failed to start server. Is port 14327 in use?")
    const sleeps: number[] = []
    let calls = 0
    const error = await withPortRetry(
      () => {
        calls++
        throw busy
      },
      { attempts: 2, delayMs: 25, sleep: (ms) => { sleeps.push(ms) } },
    ).catch((err: unknown) => err)

    expect(error).toBe(busy)
    expect(calls).toBe(2)
    expect(sleeps).toEqual([25])
  })

  test("does not resolve while the first start is still pending", async () => {
    let settle!: (value: string) => void
    const pending = new Promise<string>((resolve) => { settle = resolve })
    let calls = 0
    let settled = false
    let slept = false
    const result = withPortRetry(
      () => {
        calls++
        return pending
      },
      { attempts: 3, sleep: () => { slept = true } },
    ).then((value) => {
      settled = true
      return value
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toBe(1)
    expect(settled).toBe(false)
    expect(slept).toBe(false)

    settle("server")
    expect(await result).toBe("server")
    expect(settled).toBe(true)
  })

  test("uses the default 60 attempts and 250ms delay when no options are given", async () => {
    const sleeps: number[] = []
    let calls = 0
    const busy = new Error("address already in use")
    const error = await withPortRetry(
      () => {
        calls++
        if (calls === 60) return "bound"
        throw busy
      },
      { sleep: (ms) => { sleeps.push(ms) } },
    ).catch((err: unknown) => err)

    expect(error).toBe("bound")
    expect(calls).toBe(60)
    expect(sleeps).toHaveLength(59)
    expect(new Set(sleeps)).toEqual(new Set([250]))
  })
})

describe("startSharedService", () => {
  test("starts once for concurrent calls and returns the same service", async () => {
    let calls = 0
    let settle!: (value: string) => void
    const pending = new Promise<string>((resolve) => { settle = resolve })
    const startShared = startSharedService<string>()

    const first = startShared(() => {
      calls++
      return pending
    })
    const second = startShared(() => {
      calls++
      return "unexpected second service"
    })

    expect(calls).toBe(1)
    settle("service")
    expect(await Promise.all([first, second])).toEqual(["service", "service"])
    expect(calls).toBe(1)
  })

  test("resets after a failed start so the next call starts again", async () => {
    let calls = 0
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" })
    const startShared = startSharedService<string>()
    const error = await startShared(() => {
      calls++
      throw failure
    }).catch((err: unknown) => err)

    expect(error).toBe(failure)
    expect(calls).toBe(1)

    const result = await startShared(() => {
      calls++
      return "service"
    })

    expect(result).toBe("service")
    expect(calls).toBe(2)
  })

  test("reuses an already started service on later calls", async () => {
    let calls = 0
    const service = { boundPort: 14327 }
    const startShared = startSharedService<{ boundPort: number }>()
    const first = await startShared(() => {
      calls++
      return service
    })
    const second = await startShared(() => {
      calls++
      return { boundPort: 14328 }
    })

    expect(first).toBe(service)
    expect(second).toBe(service)
    expect(calls).toBe(1)
  })
})
