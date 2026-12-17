import { afterEach, describe, expect, test } from "bun:test"
import { startServer, type RunningServer } from "../src/server"

const openServers: RunningServer[] = []
async function start(opts: Parameters<typeof startServer>[0]): Promise<RunningServer> {
  const app = await startServer(opts)
  openServers.push(app)
  return app
}
afterEach(async () => {
  for (const app of openServers.splice(0)) await app.stop()
})

describe("cooldown recovery wired into server lifecycle", () => {
  test("real mode starts the recovery loop when a service is provided and stops it on app.stop", async () => {
    let ticks = 0
    const service = { runOnce: async () => { ticks++; return { traceOk: true } as never } }
    const app = await start({
      port: 0,
      storePath: null,
      providerConfig: undefined as never,
      cooldownService: service,
      cooldownIntervalMs: 20,
      cooldownLoopUnref: false,
    })
    // The loop fires an initial tick shortly after start.
    await new Promise((r) => setTimeout(r, 60))
    expect(ticks).toBeGreaterThanOrEqual(1)
    await app.stop()
    const afterStop = ticks
    await new Promise((r) => setTimeout(r, 60))
    expect(ticks).toBe(afterStop)
  })

  test("demo mode disables recovery even if a service is injected", async () => {
    let ticks = 0
    const service = { runOnce: async () => { ticks++; return { traceOk: true } as never } }
    const app = await start({
      port: 0,
      demo: true,
      cooldownService: service,
      cooldownIntervalMs: 20,
      cooldownLoopUnref: false,
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(ticks).toBe(0)
  })

  test("a throwing recovery tick does not crash the server", async () => {
    const service = { runOnce: async () => { throw new Error("recovery boom") } }
    const app = await start({
      port: 0,
      storePath: null,
      cooldownService: service,
      cooldownIntervalMs: 20,
      cooldownLoopUnref: false,
    })
    await new Promise((r) => setTimeout(r, 60))
    const res = await fetch(`http://127.0.0.1:${app.port}/api/state`, { headers: { "X-Manager-Token": app.token } })
    expect(res.status).toBe(200)
  })
})
