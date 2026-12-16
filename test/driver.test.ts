import { describe, expect, test } from "bun:test"
import { buildRestartCommands, validateDriverConfig, DisabledRemoteDriver, type DriverConfig, type RegisteredTarget } from "../src/driver"

const valid: DriverConfig = {
  enabled: false,
  sshAliases: ["nas-magpie", "mir-win"],
  targets: [
    { instanceId: "nas-1", hostGroup: "nas", sshAlias: "nas-magpie", driver: "docker", targetId: "opencode2api-nas", autoRestartAllowed: true },
    { instanceId: "my-1", hostGroup: "my", sshAlias: "nas-magpie", driver: "docker", targetId: "opencode2api-my", autoRestartAllowed: true },
  ],
}
const dockerTarget: RegisteredTarget = valid.targets[0]

describe("remote driver safety kernel", () => {
  test("default driver is disabled", async () => {
    const d = new DisabledRemoteDriver()
    expect(d.available).toBe(false)
    expect(d.allowsAuto("my-1").allowed).toBe(false)
    await expect(d.restart("my-1", { signal: new AbortController().signal, timeoutMs: 10 })).rejects.toThrow()
  })

  test("validates registered SSH alias and identifier allowlist", () => {
    expect(validateDriverConfig(valid).ok).toBe(true)
    expect(validateDriverConfig({ ...valid, targets: [{ ...valid.targets[0], sshAlias: "evil;rm" }] }).ok).toBe(false)
    expect(validateDriverConfig({ ...valid, targets: [{ ...valid.targets[0], sshAlias: "unknown" }] }).ok).toBe(false)
    expect(validateDriverConfig({ ...valid, targets: [{ ...valid.targets[0], targetId: "x; rm -rf /" }] }).ok).toBe(false)
    expect(validateDriverConfig({ ...valid, targets: [{ ...valid.targets[0], sshAlias: "-oProxyCommand=evil" }] }).ok).toBe(false)
  })

  test("mir windows auto restart is refused while ownership is unverified", () => {
    const cfg: DriverConfig = {
      ...valid,
      targets: [{ instanceId: "mir-1", hostGroup: "mir", sshAlias: "mir-win", driver: "windows-service", targetId: "opencode2api-mir", autoRestartAllowed: true }],
    }
    const result = validateDriverConfig(cfg)
    expect(result.ok).toBe(false)
    expect(result.errors.join(" ")).toContain("mir_windows_ownership_unverified")
  })

  test("builds argv arrays, never a shell command string", () => {
    const docker = buildRestartCommands(dockerTarget, valid)
    expect(docker).toEqual([["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", "nas-magpie", "docker", "restart", "opencode2api-nas"]])
    const winCfg: DriverConfig = {
      ...valid,
      sshAliases: ["win-host"],
      targets: [{ instanceId: "my-1", hostGroup: "my", sshAlias: "win-host", driver: "windows-service", targetId: "opencode2api", autoRestartAllowed: true }],
    }
    expect(validateDriverConfig(winCfg).ok).toBe(true)
    const win = buildRestartCommands(winCfg.targets[0], winCfg)
    expect(win).toEqual([
      ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", "win-host", "sc.exe", "stop", "opencode2api"],
      ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", "win-host", "sc.exe", "start", "opencode2api"],
    ])
    expect(() => buildRestartCommands({ ...dockerTarget, sshAlias: "bad alias" }, valid)).toThrow()
  })
})
