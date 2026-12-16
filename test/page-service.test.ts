import { describe, expect, test } from "bun:test"
import { createPageServiceStarter } from "../src/page-service"

const inUse = () => {
  const err = new Error("Failed to start server. Is port 14327 in use?") as Error & { code?: string }
  err.code = "EADDRINUSE"
  return err
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe("plugin page service start under a transient port conflict", () => {
  test("returns the running server immediately when the port is free", async () => {
    const starter = createPageServiceStarter<string>()
    const server = await starter.start(async () => "server")
    expect(server).toBe("server")
  })

  test("does not fail plugin load on EADDRINUSE, and retries in the background until success", async () => {
    let calls = 0
    const errors: string[] = []
    const starter = createPageServiceStarter<string>({
      attempts: 2,
      delayMs: 0,
      backgroundAttempts: 10,
      onBackgroundError: (err) => errors.push(String(err)),
    })
    const result = await starter.start(async () => {
      calls++
      if (calls < 4) throw inUse()
      return "eventual-server"
    })
    expect(result).toBeNull()
    expect(calls).toBeGreaterThanOrEqual(2)
    await settle()
    expect(calls).toBe(4)
    expect(errors).toEqual([])
  })

  test("rethrows non-EADDRINUSE errors instead of hiding them", async () => {
    const starter = createPageServiceStarter<string>()
    await expect(starter.start(async () => { throw new Error("invalid_manager_port") })).rejects.toThrow(
      "invalid_manager_port",
    )
  })

  test("a permanently occupied port never throws into plugin load and reports once via callback", async () => {
    let calls = 0
    let reported = 0
    const starter = createPageServiceStarter<string>({
      attempts: 2,
      delayMs: 0,
      backgroundAttempts: 3,
      onBackgroundError: () => { reported++ },
    })
    const result = await starter.start(async () => {
      calls++
      throw inUse()
    })
    expect(result).toBeNull()
    await settle()
    expect(calls).toBe(5)
    expect(reported).toBe(1)
  })

  test("concurrent page factories share one startup and one background retry", async () => {
    let calls = 0
    const starter = createPageServiceStarter<string>({ attempts: 2, delayMs: 0, backgroundAttempts: 10 })
    const start = async () => {
      calls++
      if (calls < 4) throw inUse()
      return "shared"
    }
    const [a, b] = await Promise.all([starter.start(start), starter.start(start)])
    expect([a, b]).toEqual([null, null])
    await settle()
    expect(calls).toBe(4)
  })

  test("later calls reuse the service started in the background instead of binding again", async () => {
    let calls = 0
    const starter = createPageServiceStarter<string>({ attempts: 2, delayMs: 0, backgroundAttempts: 10 })
    const start = async () => {
      calls++
      if (calls < 4) throw inUse()
      return "eventual-server"
    }
    expect(await starter.start(start)).toBeNull()
    await settle()
    expect(calls).toBe(4)
    expect(await starter.start(start)).toBe("eventual-server")
    expect(calls).toBe(4)
  })

  test("a call during background retry shares that retry instead of starting another", async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const starter = createPageServiceStarter<string>({ attempts: 2, delayMs: 0, backgroundAttempts: 10 })
    const start = async () => {
      calls++
      if (calls < 4) throw inUse()
      await gate
      return "shared-server"
    }
    expect(await starter.start(start)).toBeNull()
    const during = starter.start(start)
    release()
    expect(await during).toBe("shared-server")
    expect(calls).toBe(4)
  })
})
