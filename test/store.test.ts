import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ManagerStore, sanitizeText } from "../src/store"
import { DEFAULT_POLICY_CONFIG, RecoveryPolicy } from "../src/policy"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode2api-manager-store-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("persistent state", () => {
  test("fresh state has 16 historical instances and all controls off", () => {
    const store = new ManagerStore({ path: null })
    const s = store.get()
    expect(Object.keys(s.instances)).toHaveLength(16)
    expect(s.globalAutoRestart).toBe(false)
    expect(Object.values(s.instances).every((i) => i.autoRestart === false && i.disabled === false)).toBe(true)
  })

  test("saves and reloads switches and disabled state without credentials", () => {
    const file = path.join(dir, "state.json")
    const store = new ManagerStore({ path: file })
    store.update((s) => {
      s.globalAutoRestart = true
      s.instances["my-1"].autoRestart = true
      s.instances["my-2"].disabled = true
    })
    store.audit({ event: "test", message: "Bearer sk-secret1234567890 password=hunter2", details: { token: "abc", note: "key=xyz" } })
    const raw = fs.readFileSync(file, "utf8")
    expect(raw).not.toContain("sk-secret")
    expect(raw).not.toContain("hunter2")
    expect(raw).not.toContain('"token":"abc"')
    const again = new ManagerStore({ path: file })
    const s = again.get()
    expect(s.globalAutoRestart).toBe(true)
    expect(s.instances["my-1"].autoRestart).toBe(true)
    expect(s.instances["my-2"].disabled).toBe(true)
    expect(s.instances["my-3"].autoRestart).toBe(false)
    expect(s.audit[0].message).toContain("[REDACTED]")
  })

  test("disabled state survives reload and policy refuses auto restart", async () => {
    const file = path.join(dir, "disabled.json")
    const a = new ManagerStore({ path: file })
    a.update((s) => {
      s.globalAutoRestart = true
      s.instances["my-1"].autoRestart = true
      s.instances["my-1"].disabled = true
      s.instances["my-1"].failures = 2
    })
    const b = new ManagerStore({ path: file })
    let calls = 0
    const policy = new RecoveryPolicy({ ...DEFAULT_POLICY_CONFIG, globalAutoRestart: true }, {
      driver: {
        available: true,
        kind: "fake",
        allowsAuto: () => ({ allowed: true }),
        allowsManual: () => ({ allowed: true }),
        async restart() { calls += 1; return { ok: true } },
      },
      now: () => 1000,
    })
    const d = await policy.recordOutcome("my-1", b.get().instances["my-1"], { at: 1000, status: "unhealthy", failureClass: "transport" })
    expect(d.restarted).toBe(false)
    expect(calls).toBe(0)
    expect(b.get().instances["my-1"].disabled).toBe(true)
  })

  test("sanitizeText redacts common secrets and URL credentials", () => {
    expect(sanitizeText("Authorization: Bearer abc.def.ghi")).not.toContain("abc.def.ghi")
    expect(sanitizeText("sk-1234567890abcdef")).toContain("[REDACTED]")
    expect(sanitizeText("http://user:pass@example.com/x")).not.toContain("pass")
    expect(sanitizeText("?token=secret&key=abc")).not.toContain("secret")
  })
})
