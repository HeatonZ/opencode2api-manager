import { describe, expect, test } from "bun:test"
import { startCooldownLoop } from "../src/cooldown-loop"

describe("startCooldownLoop", () => {
  test("runs once immediately, then on the fixed interval, and stops cleanly", async () => {
    let ticks = 0
    const loop = startCooldownLoop({
      intervalMs: 20,
      runOnce: async () => { ticks++; return { traceOk: true } as never },
      onError: () => {},
      unref: false,
    })
    expect(loop.running).toBe(true)
    await loop.waitForTick()
    expect(ticks).toBe(1)
    await loop.waitForTick()
    expect(ticks).toBeGreaterThanOrEqual(2)
    await loop.stop()
    expect(loop.running).toBe(false)
    const afterStop = ticks
    await new Promise((r) => setTimeout(r, 60))
    expect(ticks).toBe(afterStop)
  })

  test("a failing tick reports the error but does not kill the loop", async () => {
    let ticks = 0
    const errors: string[] = []
    const loop = startCooldownLoop({
      intervalMs: 20,
      runOnce: async () => { ticks++; if (ticks === 1) throw new Error("boom"); return { traceOk: true } as never },
      onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
      unref: false,
    })
    await loop.waitForTick()
    await loop.waitForTick()
    expect(errors.length).toBeGreaterThanOrEqual(1)
    expect(errors[0]).toBe("boom")
    expect(loop.running).toBe(true)
    await loop.stop()
  })

  test("never overlaps: a slow tick is not re-entered", async () => {
    let active = 0
    let maxActive = 0
    let ticks = 0
    const loop = startCooldownLoop({
      intervalMs: 10,
      runOnce: async () => {
        active++; maxActive = Math.max(maxActive, active); ticks++
        await new Promise((r) => setTimeout(r, 35))
        active--
        return { traceOk: true } as never
      },
      onError: () => {},
      unref: false,
    })
    await new Promise((r) => setTimeout(r, 120))
    expect(ticks).toBeGreaterThanOrEqual(1)
    expect(maxActive).toBe(1)
    await loop.stop()
  })
})
