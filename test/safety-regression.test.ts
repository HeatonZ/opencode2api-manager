import { expect, test } from "bun:test"
import { RecoveryPolicy, DEFAULT_POLICY_CONFIG } from "../src/policy"
import { defaultInstanceState, ManagerStore } from "../src/store"
import { classifyFailure } from "../src/policy"
import { buildRestartCommands, type DriverConfig } from "../src/driver"
import { startServer } from "../src/server"
import { REGISTRY } from "../src/registry"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

test("quota body on 5xx must not trigger restart", () => {
  expect(classifyFailure({ kind: "http", status: 503, body: "insufficient_quota" })).toBe("quota")
})

test("historical registry matches the 16 entries in the source sites.json", () => {
  const source = [
    ["opencode2api-mir", "http://106.52.91.165:9001/v1"],
    ["opencode2api-mir-2", "http://106.52.91.165:9002/v1"],
    ["opencode2api-mir-3", "http://106.52.91.165:9003/v1"],
    ["opencode2api-mir-4", "http://106.52.91.165:9004/v1"],
    ["opencode2api-mir-5", "http://106.52.91.165:9005/v1"],
    ["opencode2api-mir-6", "http://106.52.91.165:9006/v1"],
    ["opencode2api-mir-7", "http://106.52.91.165:9007/v1"],
    ["opencode2api-mir-8", "http://106.52.91.165:9008/v1"],
    ["opencode2api-my", "http://175.178.171.111:8080/v1"],
    ["opencode2api-my-2", "http://175.178.171.111:3003/v1"],
    ["opencode2api-my-3", "http://175.178.171.111:3004/v1"],
    ["opencode2api-my-4", "http://175.178.171.111:3005/v1"],
    ["opencode2api-oracle", "http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7013/v1"],
    ["opencode2api-oracle-2", "http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7014/v1"],
    ["opencode2api-nas", "http://opencode2api:8080/v1"],
    ["opencode2api-nas-2", "http://opencode2api-2:8080/v1"],
  ].map(([providerId, endpoint]) => ({ providerId, endpoint }))
  const actual = REGISTRY.map(({ providerId, endpoint }) => ({ providerId, endpoint }))
  expect(actual).toHaveLength(16)
  expect([...actual].sort((a, b) => a.providerId.localeCompare(b.providerId))).toEqual([...source].sort((a, b) => a.providerId.localeCompare(b.providerId)))
  expect(REGISTRY.every((r) => r.probeUrl === `${r.endpoint}/models`)).toBe(true)
})

test("changed driver kind cannot bypass registered target argv", () => {
  const config: DriverConfig = { enabled: false, sshAliases: ["nas-safe"], targets: [{ instanceId: "nas-1", hostGroup: "nas", sshAlias: "nas-safe", driver: "docker", targetId: "opencode2api", autoRestartAllowed: false }] }
  expect(() => buildRestartCommands({ ...config.targets[0], driver: "windows-service" }, config)).toThrow()
})

test("restored config preserves switches and restart budget but invalidates stale health and streak", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manager-restore-"))
  try {
    const file = path.join(dir, "state.json")
    const store = new ManagerStore({ path: file })
    store.update((s) => {
      s.globalAutoRestart = true
      Object.assign(s.instances["my-1"], { autoRestart: true, failures: 2, lastHealth: "healthy", lastCheckAt: 100, restarts: [100] })
    })
    const restored = new ManagerStore({ path: file }).get()
    expect(restored.globalAutoRestart).toBe(true)
    expect(restored.instances["my-1"].autoRestart).toBe(true)
    expect(restored.instances["my-1"].restarts).toEqual([100])
    expect(restored.instances["my-1"].lastHealth).toBe("unchecked")
    expect(restored.instances["my-1"].lastCheckAt).toBeNull()
    expect(restored.instances["my-1"].failures).toBe(0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test("timeout keeps mutex until uncooperative adapter actually settles", async () => {
  let release!: () => void
  const work = new Promise<void>((resolve) => { release = resolve })
  let calls = 0
  let now = 1000
  const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true, restartTimeoutMs: 5, backoffBaseMs: 10, failureThreshold: 1 }, {
    now: () => now,
    driver: { available: true, kind: "test", allowsAuto: () => ({ allowed: true }), allowsManual: () => ({ allowed: true }), async restart() { calls++; await work; return { ok: true } } },
  })
  const state = { ...defaultInstanceState(), autoRestart: true }
  expect((await policy.recordOutcome("my-1", state, { at: now, status: "unhealthy", failureClass: "transport" })).reason).toBe("restart_timeout")
  now += 1000
  const second = await policy.recordOutcome("my-1", state, { at: now, status: "unhealthy", failureClass: "transport" })
  expect(second.reason).toContain("concurrent")
  expect(calls).toBe(1)
  release()
  await Promise.resolve()
})

test("manual restart also obeys restart cap", async () => {
  const policy = new RecoveryPolicy(DEFAULT_POLICY_CONFIG, { now: () => 1000, driver: { available: true, kind: "test", allowsAuto: () => ({ allowed: true }), allowsManual: () => ({ allowed: true }), async restart() { throw new Error("must not call") } } })
  const state = { ...defaultInstanceState(), restarts: [100, 200, 300] }
  expect((await policy.manualRestart("my-1", state, { confirm: "my-1" })).reason).toContain("cap")
})

test("HTML rejects untrusted Origin even without fetch metadata", async () => {
  const app = await startServer({ demo: true, port: 0, storePath: null })
  try {
    expect((await fetch(app.url, { headers: { Origin: "https://evil.example" } })).status).toBe(403)
  } finally { await app.stop() }
})

test("background inspection runs without page traffic and stops with server", async () => {
  let calls = 0
  const app = await startServer({ port: 0, demo: true, storePath: null, inspectionIntervalMs: 10, probe: { connected: false, async probe() { calls++; return { at: Date.now(), status: "healthy", failureClass: "healthy", source: "demo" } } } })
  await Bun.sleep(35)
  await app.stop()
  expect(calls).toBeGreaterThanOrEqual(16)
  const stopped = calls
  await Bun.sleep(25)
  expect(calls).toBe(stopped)
})
