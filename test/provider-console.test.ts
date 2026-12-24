import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dir, "..")
const readText = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel))

const html = readText("ui/index.html")
const appJs = readText("ui/app.js")
const css = readText("ui/styles.css")
const readme = readText("README.md")
const pkg = JSON.parse(readText("package.json")) as any
const providersJs = exists("ui/providers.js") ? readText("ui/providers.js") : ""

/** providers.js is a classic script that publishes a small namespace on window. */
function loadProviderListHelpers() {
  expect(providersJs.length).toBeGreaterThan(0)
  const sandbox: { window: Record<string, unknown> } = { window: {} }
  new Function("window", providersJs)(sandbox.window)
  const helpers = sandbox.window.magpieProviderList as {
    normalizeProviderList: (raw: unknown) => Array<Record<string, unknown>>
  }
  expect(helpers).toBeDefined()
  expect(typeof helpers.normalizeProviderList).toBe("function")
  return helpers
}

describe("package manifest declares the read-only provider listing", () => {
  test("version and summary describe the unified read-only console", () => {
    expect(pkg.version).toBe("0.7.3")
    // Magpie's maxAccounts is a concurrency limit, not an account count: this plugin declares none.
    expect(pkg.magpie.maxAccounts).toBeUndefined()
    expect("maxAccounts" in pkg.magpie).toBe(false)
    expect(JSON.stringify(pkg)).not.toContain("maxAccounts")
    expect(pkg.magpie.summary.zh).toBe("Magpie 只登记一个 opencode2api 供应商，以 16 个可独立登录或停用的账号分别连接 16 个实例，真实凭据仅在插件页集中配置，附带只读健康总览")
    expect(pkg.magpie.page.reads).toEqual(["providers:list"])
  })

  test("the plugin still declares no provider ownership hooks", () => {
    const manifest = pkg.magpie
    expect(manifest.providers).toBeUndefined()
    expect(manifest.auth).toBeUndefined()
    expect(manifest.page.service).toEqual({ port: 14327, option: "port" })
  })
})

describe("UI DOM contains no restart or disable controls", () => {
  test("removed restart/disable elements are absent from markup", () => {
    for (const id of [
      "global-auto",
      "modal",
      "restart-form",
      "confirm-input",
      "reason-input",
      "confirm-restart-btn",
      "modal-cancel",
      "modal-close",
      "instance-auto",
      "instance-disabled",
      "autoRestart",
    ]) {
      expect(html).not.toContain(`id="${id}"`)
    }
    expect(html).not.toContain("手动重启")
    expect(html).not.toContain("人工停用")
    expect(html).not.toContain("确认重启")
    expect(html).not.toContain("全局自动重启")
    expect(html).not.toContain('role="switch"')
    expect(html).not.toContain("data-close-modal")
  })

  test("read-only controls and the provider console are present", () => {
    for (const id of [
      "refresh-btn",
      "check-all-btn",
      "active-probe-all-btn",
      "banner",
      "stats",
      "provider-config-section",
      "provider-config-list",
      "provider-config-save",
      "providers-section",
      "providers-list",
      "providers-pill",
      "recovery-card",
      "groups",
      "audit-list",
    ]) {
      expect(html).toContain(`id="${id}"`)
    }
    expect(html).toContain("供应商连接")
    expect(html).toContain("只读")
    // providers.js must load before app.js so the parser exists when the page boots.
    expect(html.indexOf('src="providers.js"')).toBeGreaterThan(0)
    expect(html.indexOf('src="providers.js"')).toBeLessThan(html.indexOf('src="app.js"'))
  })

  test("page explains sixteen accounts and keeps real keys out of Magpie login", () => {
    for (const fragment of [
      "实例 ID",
      "本地占位 key",
      "local",
      "不是上游",
      "可分别登录",
      "停用",
      "真实 API key 只在本页配置",
      "不会回显",
      "retry-after: 7200",
      "retry-after-ms: 7200000",
      "2 小时",
      "不依赖 Magpie 默认值",
      "auth.single: false",
      "magpie plugin logout opencode2api",
    ]) {
      expect(html).toContain(fragment)
    }
    expect(html).toContain('id="account-guide"')
    expect(appJs).toContain("16 个实例账号")
    expect(appJs).toContain("只请求本账号自己的实例")
  })

  test("page migration command uses the prompt-then-placeholder-key login flow", () => {
    // The two prompt answers (instance ID, then the local placeholder key) are fed line by line.
    expect(html).toContain("printf &#39;my-1\\nlocal\\n&#39; | magpie plugin login opencode2api --no-open")
    expect(html).toContain("--account")
    expect(html).toContain("不是新建账号")
    expect(html).not.toContain("printf &#39;my-1:local\\n&#39;")
    expect(html).not.toContain("--account my-1")
    expect(html).not.toContain("maxAccounts")
  })

  test("static references stay relative for Magpie's plugin prefix", () => {
    const refs = [...html.matchAll(/\b(?:href|src)="([^"]*)"/g)].map((match) => match[1])
    for (const required of ["icon.svg", "styles.css", "providers.js", "app.js"]) {
      expect(refs).toContain(required)
    }
    for (const ref of refs) {
      expect(ref.startsWith("/")).toBe(false)
      expect(ref).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
    }
  })
})

describe("app.js only calls read-only APIs and reads providers:list", () => {
  test("no restart/disable/auto POST helpers remain in the UI", () => {
    const calls = [...appJs.matchAll(/\bapi\("([^"]+)"/g)].map((match) => match[1])
    expect(calls.length).toBeGreaterThan(0)
    expect(new Set(calls)).toEqual(new Set(["api/state", "api/check", "api/provider-config", "api/active-probe"]))
    expect(appJs).not.toContain("api/restart")
    expect(appJs).not.toContain("api/settings/")
    expect(appJs).not.toContain("openRestartModal")
    expect(appJs).not.toContain("submitRestart")
    expect(appJs).not.toContain("pendingRestart")
  })

  test("provider connections come from the Magpie bridge read API", () => {
    expect(appJs).toContain('window.magpie.read?.("providers:list")')
    expect(appJs).toContain("window.magpieProviderList")
    expect(appJs).toContain("状态未知")
    expect(appJs).toContain("providers-list")
    expect(appJs).toContain("modelCount")
  })

  test("audit view hides restart and disable events", () => {
    expect(appJs).toContain("const HIDDEN_AUDIT_EVENT = /restart|instance_disabled|instance_enabled|auto_restart/i")
    expect(appJs).toContain("HIDDEN_AUDIT_EVENT.test")
  })

  test("all fetch targets are relative", () => {
    for (const call of [...appJs.matchAll(/\bapi\("([^"]+)"/g)].map((match) => match[1])) {
      expect(call.startsWith("api/")).toBe(true)
      expect(call.startsWith("/")).toBe(false)
      expect(call).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
    }
  })

  test("active probe is manual-only and labels its results on instance cards", () => {
    expect(html).toContain("主动探测全部")
    expect(html).toContain("big-pickle")
    expect(html).toContain("不参与自动重启")
    expect(appJs).toContain("api/active-probe")
    expect(appJs).toContain("active-probe-all-btn")
    expect(appJs).toContain("主动探测（big-pickle）")
    expect(appJs).toContain("ACTIVE_OUTCOMES")
    expect(appJs).toContain("client_rejected")
    expect(appJs).toContain("只用于健康总览展示，不参与自动重启")
  })
})

describe("tolerant providers:list parser never invents connection state", () => {
  test("accepts the array form with signedIn/on/model array", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    const rows = normalizeProviderList([
      { id: "opencode2api-my", name: "My", signedIn: true, on: true, models: [{ id: "a" }, { id: "b" }] },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: "opencode2api-my",
      name: "My",
      signedIn: true,
      on: true,
      modelCount: 2,
    })
  })

  test("accepts object containers and id-keyed maps", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    expect(normalizeProviderList({ providers: [{ id: "a", signedIn: false }] })).toEqual([
      { id: "a", name: null, logo: null, signedIn: false, on: null, modelCount: null },
    ])
    const mapped = normalizeProviderList({ a: { signedIn: false }, b: { on: true, models: { first: {}, second: {}, third: {}, fourth: {} } } })
    expect(mapped.map((row) => row.id).sort()).toEqual(["a", "b"])
    expect(mapped.find((row) => row.id === "a")).toMatchObject({ signedIn: false, on: null })
    expect(mapped.find((row) => row.id === "b")).toMatchObject({ signedIn: null, on: true, modelCount: 4 })
  })

  test("missing fields stay null and unusable input yields no rows", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    const [row] = normalizeProviderList([{ id: "a" }])
    expect(row.signedIn).toBeNull()
    expect(row.on).toBeNull()
    expect(row.modelCount).toBeNull()
    expect(row.name).toBeNull()
    expect(row.logo).toBeNull()
    expect(normalizeProviderList(null)).toEqual([])
    expect(normalizeProviderList(undefined)).toEqual([])
    expect(normalizeProviderList("nope")).toEqual([])
    expect(normalizeProviderList({ ok: true })).toEqual([])
    expect(normalizeProviderList([{ signedIn: true }])).toEqual([])
  })

  test("only data-URL logos are kept; remote logos are dropped", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    const rows = normalizeProviderList([
      { id: "a", logo: "https://evil.example/x.png" },
      { id: "b", logo: "data:image/png;base64,AA" },
    ])
    expect(rows.find((row) => row.id === "a")!.logo).toBeNull()
    expect(rows.find((row) => row.id === "b")!.logo).toBe("data:image/png;base64,AA")
  })

  test("duplicate ids merge without fabricating fields", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    const rows = normalizeProviderList([
      { id: "a", signedIn: true },
      { id: "a", on: true, models: [{}, {}, {}] },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: "a", signedIn: true, on: true, modelCount: 3 })
  })
})

describe("provider payload regressions", () => {
  test("metadata maps without provider fields do not become providers", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    expect(normalizeProviderList({ ok: true })).toEqual([])
    expect(normalizeProviderList({ error: { message: "failed" }, metadata: { total: 16 }, ok: true })).toEqual([])
    expect(normalizeProviderList({ a: { name: "A" }, b: { signedIn: true } }).map((row) => row.id)).toEqual(["a", "b"])
  })

  test("model counts accept only arrays or maps of model objects", () => {
    const { normalizeProviderList } = loadProviderListHelpers()
    for (const models of [{ error: "failed" }, { error: { message: "failed" } }, { ok: false, message: "failed" }, { a: {}, error: "failed" }, 3, "3"]) {
      expect(normalizeProviderList([{ id: "a", models }])[0].modelCount).toBeNull()
    }
    expect(normalizeProviderList([{ id: "a", modelCount: 7 }])[0].modelCount).toBeNull()
    expect(normalizeProviderList([{ id: "a", models: { a: {}, b: {} } }])[0].modelCount).toBe(2)
    expect(normalizeProviderList([{ id: "a", models: {} }])[0].modelCount).toBe(0)
  })
})

/** Minimal DOM implementing the operations used by the real classic UI scripts. */
class RenderNode {
  children: RenderNode[] = []
  attributes: Record<string, string> = {}
  className = ""
  private content = ""
  classList = { toggle() {}, add() {}, remove() {} }
  constructor(private onReplace?: () => void) {}
  set textContent(value: string) { this.content = value; this.children = [] }
  get textContent(): string { return this.content + this.children.map((child) => child.textContent).join("") }
  append(...children: RenderNode[]) { this.children.push(...children) }
  replaceChildren(...children: RenderNode[]) { this.content = ""; this.children = children; this.onReplace?.() }
  setAttribute(key: string, value: string) { this.attributes[key] = value }
  addEventListener() {}
}

async function renderConsole(raw: unknown, error?: string, extraState: Record<string, unknown> = {}) {
  const ids = ["opencode2api"]
  const nodes = new Map<string, RenderNode>()
  let complete!: () => void
  const rendered = new Promise<void>((resolve) => { complete = resolve })
  const document = {
    hidden: false,
    getElementById(id: string) {
      if (!nodes.has(id)) nodes.set(id, new RenderNode(id === "audit-list" ? complete : undefined))
      return nodes.get(id)!
    },
    createElement: () => new RenderNode(),
    createTextNode: (text: string) => { const node = new RenderNode(); node.textContent = text; return node },
  }
  const window = {
    magpie: { read: async () => { if (error) throw new Error(error); return raw } },
  }
  new Function("window", providersJs)(window)
  const state = {
    providers: { providerIds: ids },
    instances: Array.from({ length: 16 }, (_, i) => ({
      providerId: `old-${i}`,
      id: `inst-${i}`,
      label: `inst-${i}`,
      lastHealth: "unchecked",
      endpoint: `http://inst-${i}.test/v1`,
    })),
    audit: [],
    ...extraState,
  }
  const fetchMock = async (input: string) => {
    if (String(input).includes("api/provider-config")) {
      return Response.json({
        ok: true,
        persistent: false,
        demo: false,
        configs: Array.from({ length: 16 }, (_, i) => ({
          id: `inst-${i}`,
          providerId: `old-${i}`,
          endpoint: `http://inst-${i}.test/v1`,
          enabled: true,
          hasKey: i === 0,
          keyHint: "••••cret",
        })),
        problems: [],
      })
    }
    return Response.json(state)
  }
  new Function("window", "document", "Node", "fetch", "setInterval", appJs)(
    window, document, RenderNode, fetchMock, () => 0,
  )
  await rendered
  return { nodes, ids }
}

function renderedText(nodes: Map<string, RenderNode>): string {
  const collect = (node: RenderNode): string => node.textContent + Object.values(node.attributes).join(" ") + node.children.map(collect).join(" ")
  return [...nodes.values()].map(collect).join(" ")
}

const credentialText = "failed https://review-user:review-password@host.example Bearer review-bearer-secret sk-review-token-secret api_key=review-key-secret"

describe("real provider console rendering regressions", () => {
  test("external providers do not count as the single registered provider", async () => {
    const { nodes } = await renderConsole([
      { id: "opencode2api", signedIn: true },
      { id: "external-1", signedIn: true, name: "External" },
      { id: "external-2", signedIn: false },
    ])
    expect(nodes.get("providers-pill")!.textContent).toBe("1 / 1 已连接")
    expect(nodes.get("stats")!.textContent).toContain("连接已确认1 / 1")
    expect(nodes.get("providers-note")!.textContent).toContain("另有 2 个 provider 不在登记清单内")
    expect(nodes.get("providers-list")!.children).toHaveLength(1)
    expect(nodes.get("providers-list")!.textContent).not.toContain("External")
    expect(nodes.get("provider-config-list")!.children).toHaveLength(16)
  })

  test("provider names cannot leak credentials into text or accessible labels", async () => {
    const { nodes } = await renderConsole([{ id: "opencode2api", name: credentialText }])
    const text = renderedText(nodes)
    for (const secret of ["review-user", "review-password", "review-bearer-secret", "sk-review-token-secret", "review-key-secret"]) {
      expect(text).not.toContain(secret)
    }
  })

  test("bridge read errors are sanitized before rendering and keep unknown state", async () => {
    const { nodes } = await renderConsole(null, credentialText)
    const text = renderedText(nodes)
    for (const secret of ["review-user", "review-password", "review-bearer-secret", "sk-review-token-secret", "review-key-secret"]) {
      expect(text).not.toContain(secret)
    }
    expect(nodes.get("providers-pill")!.textContent).toBe("状态未知")
    expect(nodes.get("providers-note")!.textContent).toContain("未读取到 Magpie providers:list")
  })

  test("active probe results render on instance cards without rewriting health badges", async () => {
    const { nodes } = await renderConsole([{ id: "opencode2api", signedIn: true }], undefined, {
      instances: Array.from({ length: 16 }, (_, i) => ({
        providerId: `old-${i}`,
        id: `inst-${i}`,
        label: `inst-${i}`,
        hostGroup: i < 4 ? "my" : "mir",
        platform: "unknown",
        lastHealth: "unchecked",
        failures: 0,
        nextCheckAt: 0,
        endpoint: `http://inst-${i}.test/v1`,
      })),
      policy: { failureThreshold: 3 },
      activeProbe: {
        model: "big-pickle",
        results: [
          { id: "inst-0", at: Date.now(), model: "big-pickle", outcome: "quota", httpStatus: 429, latencyMs: 123, reason: "quota_exhausted" },
          { id: "inst-1", at: Date.now(), model: "big-pickle", outcome: "served", httpStatus: 200, latencyMs: 45, reason: "json_content" },
          { id: "inst-2", at: Date.now(), model: "big-pickle", outcome: "skipped", httpStatus: null, latencyMs: null, reason: "missing_key" },
        ],
      },
    })
    const text = renderedText(nodes)
    expect(text).toContain("主动探测（big-pickle）")
    expect(text).toContain("在线但额度用完 · HTTP 429 · 123 ms")
    expect(text).toContain("可服务 · HTTP 200 · 45 ms")
    expect(text).toContain("已跳过 · 缺少 key")
    expect(text).toContain("重新探测")
    // 健康统计仍只来自 /healthz 巡检，主动探测不会把它们改写成健康/异常。
    expect(nodes.get("stats")!.textContent).toContain("未检查")
    expect(nodes.get("stats")!.textContent).not.toContain("主动探测")
  })
})

describe("README documents the provider configuration positioning", () => {
  test("README documents manual active probing and the split error classification", () => {
    for (const fragment of [
      "健康总览的主动探测（v0.7.3 起）",
      "只在点击时执行",
      "不接入自动重启策略",
      "不触碰 Magpie 冷却",
      "big-pickle",
      "FreeUsageLimitError",
      "FreeTierError",
      "client_rejected",
      "GET /api/active-probe",
      "POST /api/active-probe",
      "activeProbe: { model, results }",
    ]) expect(readme).toContain(fragment)
  })

  test("version, bridge read and the no-forwarding boundary are stated", () => {
    expect(readme).toContain("0.7.3")
    expect(readme).toContain("更新切换时的端口重试")
    expect(readme).toContain("15 秒")
    expect(readme).toContain("providers:list")
    expect(readme).toContain("不接管")
    expect(readme).toContain("不转发")
    expect(readme).toContain("16")
    expect(readme).toMatch(/key/i)
    expect(readme).toContain("状态未知")
  })

  test("README explains the backend APIs stay but the UI does not expose them", () => {
    expect(readme).toContain("UI")
    expect(readme).toContain("/api/restart")
    expect(readme).toContain("disabled")
  })

  test("README states the single-provider model and local key storage", () => {
    expect(readme).toContain("只有一个")
    expect(readme).toContain("opencode2api")
    expect(readme).toContain("0600")
    expect(readme).toContain("不共享")
    expect(readme).toContain("不转发")
    expect(readme).toContain("尚未发布")
    expect(readme).not.toContain("合并发布")
    expect(readme).toContain("版本 **0.7.3**")
    expect(readme).not.toContain("产品版本见 `package.json`（**`0.5.1`**）")
  })

  test("README documents account identity metadata, migration and the undeployed boundary", () => {
    for (const fragment of [
      "16 个账号",
      "auth.metadata.email",
      "实例 ID（如 my-1）",
      "本地占位 key",
      "magpie plugin logout opencode2api",
      "printf 'my-1\\nlocal\\n' | magpie plugin login opencode2api --no-open",
      "printf 'mir-8\\nlocal\\n' | magpie plugin login opencode2api --no-open",
      "--account <账号名>",
      "不是新建账号",
      "auth.single: false",
      "不是账号数量",
      "my-1:local",
      "不是上游 API key",
      "真实 API key",
      "旧占位",
      "兼容",
      "分别登录",
      "未部署",
      "未做真实宿主验收",
      "254 pass / 0 fail",
    ]) expect(readme).toContain(fragment)
    expect(readme).not.toMatch(/已经部署|已部署到/)
    // The old broken migration command and the removed account-count setting must be gone.
    expect(readme).not.toContain("printf 'my-1:local\\n' | magpie plugin login opencode2api --account my-1")
    expect(readme).not.toContain("`auth.maxAccounts: 16`")
    expect(readme).not.toContain("`magpie.maxAccounts: 16`")
  })

  test("README documents redaction of the legacy aggregate fallback and short key hints", () => {
    for (const fragment of [
      "固定 JSON 错误",
      "upstream_error",
      "retry-after: 7200",
      "retry-after-ms: 7200000",
      "2 小时",
      "不依赖 Magpie 默认值",
      "绝不透传上游 body 或其他 header",
      "长度 ≤ 8 时只给掩码",
      "只有本地占位 key 精确等于 `local`",
    ]) expect(readme).toContain(fragment)
  })
})