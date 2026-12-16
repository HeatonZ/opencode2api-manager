import { describe, expect, test } from "bun:test"
import { Manager, ManagerError } from "../src/manager"
import { ManagerStore } from "../src/store"
import { DemoProbe } from "../src/checker"
import { DemoRemoteDriver } from "../src/driver"

function makeDemo(nowRef: { t: number }) {
  return new Manager({
    store: new ManagerStore({ path: null, now: () => nowRef.t }),
    mode: "demo",
    probe: new DemoProbe({ now: () => nowRef.t }),
    driver: new DemoRemoteDriver(),
    now: () => nowRef.t,
  })
}

describe("manager integration (isolated demo)", () => {
  test("three retryable demo failures auto-restart only after global and instance switches", async () => {
    const nowRef = { t: 1000 }
    const manager = makeDemo(nowRef)
    manager.setInstanceAuto("my-2", true)
    await manager.check("my-2")
    await manager.check("my-2")
    await manager.check("my-2")
    expect(manager.snapshotView().instances.find((i) => i.id === "my-2")!.restarts).toHaveLength(0)

    manager.setGlobalAuto(true)
    await manager.check("my-2")
    await manager.check("my-2")
    const third = await manager.check("my-2")
    expect(third.result.restarted).toBe(true)
    expect(third.result.simulated).toBe(true)
    const inst = manager.snapshotView().instances.find((i) => i.id === "my-2")!
    expect(inst.failures).toBe(0)
    expect(inst.restarts).toHaveLength(1)
    expect(inst.nextCheckAt).toBeGreaterThan(nowRef.t)

    const deferred = await manager.check("my-2")
    expect(deferred.result.reason).toBe("wait_after_restart")
    nowRef.t = inst.nextCheckAt
    const afterWait = await manager.check("my-2")
    expect(afterWait.result.reason).toBe("threshold_not_reached")
    expect(afterWait.state.instances.find((i) => i.id === "my-2")!.failures).toBe(1)
  })

  test("manual disable prevents auto revival and manual restart", async () => {
    const nowRef = { t: 2000 }
    const manager = makeDemo(nowRef)
    manager.setGlobalAuto(true)
    manager.setInstanceAuto("my-2", true)
    manager.setInstanceDisabled("my-2", true)
    await manager.check("my-2")
    await manager.check("my-2")
    await manager.check("my-2")
    const inst = manager.snapshotView().instances.find((i) => i.id === "my-2")!
    expect(inst.restarts).toHaveLength(0)
    expect(inst.autoRestartEffective).toBe(false)
    let error: ManagerError | null = null
    try { await manager.manualRestart("my-2", { confirm: "my-2" }) } catch (e) { error = e as ManagerError }
    expect(error?.code).toBe("instance_disabled")
  })

  test("mir windows ownership is unverified so auto restart is refused even in demo", async () => {
    const nowRef = { t: 3000 }
    const manager = new Manager({
      store: new ManagerStore({ path: null }), mode: "demo", driver: new DemoRemoteDriver(), now: () => nowRef.t,
      probe: { connected: false, async probe() { return { at: nowRef.t, status: "unhealthy", failureClass: "transport", source: "demo" } } },
    })
    manager.setGlobalAuto(true)
    manager.setInstanceAuto("mir-1", true)
    await manager.check("mir-1")
    await manager.check("mir-1")
    const third = await manager.check("mir-1")
    expect(third.result.restarted).toBe(false)
    expect(third.result.reason).toContain("mir_windows_ownership_unverified")
    expect(third.state.instances.find((i) => i.id === "mir-1")!.restarts).toHaveLength(0)
  })
})
