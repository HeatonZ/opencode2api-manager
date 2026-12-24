(() => {
  const TOKEN = window.__MANAGER_TOKEN__ || ""
  const GROUPS = [
    { id: "my", label: "我的主机 · 175.178.171.111" },
    { id: "oracle", label: "Oracle · IPv6" },
    { id: "nas", label: "NAS 内网" },
    { id: "mir", label: "Mir · 106.52.91.165" },
  ]
  // Restart/disable events belong to the backend but are not surfaced here.
  const HIDDEN_AUDIT_EVENT = /restart|instance_disabled|instance_enabled|auto_restart/i
  let state = null
  let connections = null
  let connectionsError = null
  let providerConfig = null
  let providerConfigError = null
  let configRows = []
  let toastTimer = null

  const $ = (id) => document.getElementById(id)
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue
      if (k === "class") node.className = v
      else if (k === "text") node.textContent = String(v)
      else if (k === "checked") node.checked = Boolean(v)
      else if (k === "disabled") node.disabled = Boolean(v)
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v)
      else node.setAttribute(k, String(v))
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue
      node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return node
  }

  function formatTime(ms) {
    if (!ms) return "从未"
    try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }) } catch { return String(ms) }
  }
  function formatRelative(ms) {
    if (!ms) return "—"
    const diff = Math.max(0, Date.now() - ms)
    if (diff < 60000) return "刚刚"
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
    return `${Math.floor(diff / 3600000)} 小时前`
  }
  function toast(message, bad = false) {
    const node = $("toast")
    node.textContent = message
    node.classList.toggle("bad", Boolean(bad))
    node.classList.add("show")
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => node.classList.remove("show"), 3600)
  }

  async function api(path, { method = "GET", body } = {}) {
    const headers = { "X-Manager-Token": TOKEN }
    const init = { method, headers, credentials: "same-origin", cache: "no-store" }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json"
      init.body = JSON.stringify(body)
    }
    const res = await fetch(path, init)
    let data = null
    try { data = await res.json() } catch {}
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error((data && data.error && data.error.message) || `请求失败 (HTTP ${res.status})`)
      err.code = data && data.error && data.error.code
      err.status = res.status
      throw err
    }
    return data
  }

  function badge(text, cls = "idle") {
    return el("span", { class: `pill ${cls}` }, text)
  }

  function healthInfo(inst) {
    if (!inst) return { text: "状态未知", cls: "idle" }
    if (inst.lastHealth === "healthy") return { text: "健康", cls: "ok" }
    if (inst.lastHealth === "unhealthy") return { text: "异常", cls: "bad" }
    return { text: "未检查", cls: "idle" }
  }

  // 主动探测结果文案：只展示分类，不代表健康检查结果，也不参与自动重启。
  const ACTIVE_OUTCOMES = {
    served: { text: "可服务", cls: "ok" },
    rate_limited: { text: "在线但限流", cls: "warn" },
    quota: { text: "在线但额度用完", cls: "warn" },
    auth: { text: "凭据失效", cls: "bad" },
    client_rejected: { text: "客户端被拒", cls: "bad" },
    failed: { text: "探测失败", cls: "bad" },
    timeout: { text: "探测超时", cls: "bad" },
    skipped: { text: "已跳过", cls: "idle" },
  }
  const ACTIVE_SKIP_REASONS = { not_configured: "未配置", disabled: "实例已停用", missing_key: "缺少 key" }

  function activeProbeResult(id) {
    const results = state && state.activeProbe && Array.isArray(state.activeProbe.results) ? state.activeProbe.results : []
    return results.find((row) => row && row.id === id) || null
  }

  function activeProbeText(result) {
    if (!result) return "未探测"
    const meta = ACTIVE_OUTCOMES[result.outcome] || { text: String(result.outcome || "未知"), cls: "idle" }
    const bits = [meta.text]
    if (result.httpStatus) bits.push(`HTTP ${result.httpStatus}`)
    if (typeof result.latencyMs === "number") bits.push(`${Math.max(0, Math.round(result.latencyMs))} ms`)
    if (result.outcome === "skipped" && ACTIVE_SKIP_REASONS[result.reason]) bits.push(ACTIVE_SKIP_REASONS[result.reason])
    if (result.outcome === "failed" && result.reason) bits.push(String(result.reason))
    return bits.join(" · ")
  }

  function renderBanner() {
    const node = $("banner")
    node.className = `banner ${state.demo ? "demo" : "real"}`
    node.replaceChildren(
      el("span", { class: "banner-dot" }),
      el("span", { text: state.banner }),
    )
    const pill = $("mode-pill")
    pill.textContent = state.demo ? "演示模式" : "真实模式"
    pill.className = `pill ${state.demo ? "demo" : state.connected ? "ok" : "idle"}`
  }

  function renderStats() {
    const total = state.instances.length
    const healthy = state.instances.filter((i) => i.lastHealth === "healthy").length
    const unhealthy = state.instances.filter((i) => i.lastHealth === "unhealthy").length
    const unchecked = state.instances.filter((i) => i.lastHealth === "unchecked").length
    const connected = connections === null ? null : registeredConnectionCount()
    const box = $("stats")
    const cards = [
      ["实例总数", total, "idle"],
      ["健康", healthy, "ok"],
      ["异常", unhealthy, "bad"],
      ["未检查", unchecked, "idle"],
      ["连接已确认", connected === null ? "状态未知" : `${connected} / ${providerIds().length}`, connected ? "ok" : "idle"],
      ["最近巡检", state.lastCheckAllAt ? (state.instances.some((i) => i.lastHealth !== "unchecked") ? formatRelative(state.lastCheckAllAt) : "未连接·未检查") : "从未", "idle"],
    ]
    box.replaceChildren(...cards.map(([label, value, cls]) =>
      el("div", { class: "stat" },
        el("div", { class: "stat-label", text: label }),
        el("div", { class: `stat-value ${cls}`, text: value }),
      )
    ))
  }

  function renderReadOnly() {
    const d = state.driver || { available: false, kind: "disabled", reason: null }
    const driverNote = $("driver-note")
    driverNote.textContent = d.available
      ? `驱动：${d.kind}${d.kind === "demo" ? "（模拟，不执行远端命令）" : ""}；本页仍不暴露任何控制操作。`
      : "远端控制驱动已禁用（disabled）：本页只读，不提供重启或停用。"
    const checkAll = $("check-all-btn")
    checkAll.disabled = false
    checkAll.onclick = async () => {
      checkAll.disabled = true
      try {
        const out = await api("api/check", { method: "POST", body: {} })
        state = out.state
        render()
        const unchecked = (out.results || []).filter((r) => r.result && r.result.status === "unchecked").length
        if (unchecked === state.instances.length) toast("未连接，全部保持未检查（未编造健康）")
        else toast(state.demo ? "演示检查完成（模拟数据）" : "检查完成")
      } catch (err) {
        toast(err.message, true)
      } finally {
        checkAll.disabled = false
      }
    }
  }

  function renderRecovery() {
    const card = $("recovery-card")
    const r = state.recovery || { connected: false, state: "unconnected", live: false, observedActive: false, endpoints: ["/status", "/healthz"] }
    const statePill = r.connected
      ? badge(r.observedActive ? "observed-active（非 live）" : String(r.state || "unknown"), r.observedActive ? "warn" : "idle")
      : badge("未连接", "idle")
    const children = [
      el("div", { class: "recovery-head" },
        el("div", {},
          el("h2", { text: "recovery sidecar · 只读状态" }),
          el("p", { class: "muted", text: "独立 sidecar，只读取 /status 与 /healthz；默认未连接。" }),
        ),
        statePill,
      ),
      el("div", { class: "recovery-disclaimer", text: "observed-active 不是 live restingUntil 全量地图；本页永远不把它伪装为 live。" }),
    ]
    if (!r.connected) {
      children.push(el("p", { class: "note", text: r.note || "默认未连接。配置 RECOVERY_URL 为 loopback 后只读获取状态。" }))
      if (r.error) children.push(el("p", { class: "note", text: `读取失败：${r.error}` }))
    } else {
      const dl = el("dl", { class: "kv" })
      dl.append(el("dt", { text: "state" }), el("dd", { text: String(r.state) }))
      dl.append(el("dt", { text: "live" }), el("dd", { text: "false（只读视图，不宣称 live）" }))
      if (r.status) {
        if (r.status.cooling !== undefined) dl.append(el("dt", { text: "cooling" }), el("dd", { text: String(r.status.cooling) }))
        if (r.status.lastPollAt) dl.append(el("dt", { text: "lastPollAt" }), el("dd", { text: String(r.status.lastPollAt) }))
        if (r.status.lastPollError) dl.append(el("dt", { text: "lastPollError" }), el("dd", { text: String(r.status.lastPollError) }))
      }
      children.push(dl)
      children.push(el("p", { class: "note", text: r.disclaimer || "sidecar 未提供 disclaimer" }))
      if (r.healthz) children.push(el("p", { class: "note", text: `healthz: ${r.healthz.status || "?"} · readOnly=${String(r.healthz.readOnly)} · probe=${String(r.healthz.probe)} · unrest=${String(r.healthz.unrest)}` }))
    }
    children.push(el("div", { class: "endpoint-list" }, ...(r.endpoints || ["/status", "/healthz"]).map((e) => el("span", { class: "chip", text: e }))))
    card.replaceChildren(...children)
  }

  function providerIds() {
    return (state.providers && Array.isArray(state.providers.providerIds)) ? state.providers.providerIds : []
  }

  function connectionMap() {
    const map = new Map()
    for (const row of connections || []) map.set(row.id, row)
    return map
  }

  function registeredConnectionCount() {
    const map = connectionMap()
    return providerIds().filter((id) => map.get(id)?.signedIn === true).length
  }

  function instanceMap() {
    const map = new Map()
    for (const inst of state.instances || []) map.set(inst.providerId, inst)
    return map
  }

  function connectionBadge(conn) {
    if (!conn || conn.signedIn === null || conn.signedIn === undefined) return badge("状态未知", "idle")
    return conn.signedIn ? badge("已连接", "ok") : badge("未连接", "bad")
  }

  function enabledBadge(conn) {
    if (!conn || conn.on === null || conn.on === undefined) return badge("状态未知", "idle")
    return conn.on ? badge("启用", "ok") : badge("已停用", "idle")
  }

  function modelText(conn) {
    return conn && conn.modelCount !== null && conn.modelCount !== undefined ? `${conn.modelCount} 个模型` : "状态未知"
  }

  function renderProvider(providerId, inst, conn) {
    const title = (conn && conn.name) || providerId
    const avatar = conn && conn.logo
      ? el("img", { class: "provider-logo", src: conn.logo, alt: "" })
      : el("span", { class: "provider-logo fallback", "aria-hidden": "true", text: title.slice(0, 1).toUpperCase() })
    const health = healthInfo(inst)
    const lastCheck = inst && inst.lastCheckAt
      ? `${formatTime(inst.lastCheckAt)}（${formatRelative(inst.lastCheckAt)}）`
      : inst ? "从未检查" : "状态未知"
    const cooldown = inst && inst.nextCheckAt && inst.nextCheckAt > Date.now() ? formatTime(inst.nextCheckAt) : "无"
    return el("article", { class: "provider", "aria-label": `${title} 供应商连接` },
      el("div", { class: "provider-main" },
        avatar,
        el("div", { class: "provider-title" },
          el("strong", { text: title }),
          el("span", { class: "instance-id", text: providerId }),
          el("span", { class: "endpoint", text: inst ? inst.endpoint : (providerId === "opencode2api" ? "单供应商 · 16 个实例账号（在 Magpie 管理）" : "历史实例地址未知") }),
        ),
      ),
      el("div", { class: "provider-badges" },
        connectionBadge(conn),
        enabledBadge(conn),
        inst ? badge(`实例 ${inst.label}`, "idle") : (providerId === "opencode2api" ? badge("16 个实例在下方配置", "idle") : badge("实例状态未知", "idle")),
      ),
      el("div", { class: "provider-metrics" },
        el("div", {}, el("span", { class: "metric-label", text: "模型数" }), el("span", { class: "metric-value", text: modelText(conn) })),
        el("div", {}, el("span", { class: "metric-label", text: "实例健康" }), el("span", { class: `metric-value ${health.cls}`, text: health.text })),
        el("div", {}, el("span", { class: "metric-label", text: "最近检查" }), el("span", { class: "metric-value", text: lastCheck })),
        el("div", {}, el("span", { class: "metric-label", text: "冷却至" }), el("span", { class: "metric-value", text: cooldown })),
      ),
    )
  }

  function renderProviders() {
    const pill = $("providers-pill")
    const note = $("providers-note")
    const list = $("providers-list")
    const ids = providerIds()
    const connMap = connectionMap()
    const instMap = instanceMap()
    const connected = connections === null ? null : registeredConnectionCount()

    pill.textContent = connections === null ? "状态未知" : `${connected} / ${ids.length} 已连接`
    pill.className = `pill ${connections === null ? "idle" : connected > 0 ? "ok" : "idle"}`

    const notes = []
    if (connections === null) {
      notes.push(`未读取到 Magpie providers:list${connectionsError ? `（${connectionsError}）` : ""}；连接状态显示为“状态未知”，不编造。`)
    } else {
      notes.push(`已读取 Magpie providers:list（登记 provider：${ids.join("、")}）。`)
      const extra = connections.filter((row) => !ids.includes(row.id)).length
      if (extra > 0) notes.push(`另有 ${extra} 个 provider 不在登记清单内，本页不归并。`)
    }
    notes.push("Magpie 中只登记一个 opencode2api 供应商，用 auth.single: false + 多次登录创建 16 个实例账号并分别登录/停用；登录时先填实例 ID（如 my-1），本地占位 key 固定填 local，只请求本账号自己的实例。真实地址与 key 在「聚合供应商配置」中维护；这里的 providers:list 是供应商级摘要，不代表账号数量。")
    note.textContent = notes.join(" ")

    if (!ids.length) {
      list.replaceChildren(el("p", { class: "empty", text: "尚未读取到登记清单。" }))
      return
    }
    list.replaceChildren(...ids.map((providerId) =>
      renderProvider(providerId, instMap.get(providerId), connMap.get(providerId))
    ))
  }

  function setConfigRow(id, key, value) {
    const row = configRows.find((r) => r.id === id)
    if (row) row[key] = value
  }

  function renderProviderConfig() {
    const pill = $("provider-config-pill")
    const note = $("provider-config-note")
    const demoNote = $("provider-config-demo")
    const problems = $("provider-config-problems")
    const list = $("provider-config-list")
    const save = $("provider-config-save")
    if (!pill) return
    if (!providerConfig) {
      pill.textContent = "状态未知"
      pill.className = "pill idle"
      note.textContent = providerConfigError
        ? `读取聚合供应商配置失败：${providerConfigError}`
        : "正在读取聚合供应商配置…"
      demoNote.textContent = ""
      problems.textContent = ""
      if (list) list.replaceChildren(el("p", { class: "empty", text: "暂无配置。" }))
      if (save) save.disabled = true
      return
    }
    pill.textContent = `${configRows.filter((r) => r.enabled && r.hasKey).length} / ${configRows.length} 可用`
    pill.className = `pill ${configRows.some((r) => r.enabled && r.hasKey) ? "ok" : "idle"}`
    note.textContent = providerConfig.persistent
      ? "配置保存在插件数据目录的 provider-config.json（仅本机可读）；页面只显示 key 是否已保存，不回显完整 key。"
      : "演示模式：配置只保存在内存，不读取真实 provider-config.json。"
    demoNote.textContent = providerConfig.demo ? "演示配置不会用于真实请求。" : ""
    const listProblems = providerConfig.problems || []
    problems.textContent = listProblems.length ? `已忽略的配置问题：${listProblems.join("；")}` : ""
    if (!configRows.length) {
      list.replaceChildren(el("p", { class: "empty", text: "暂无实例配置。" }))
      save.disabled = true
      return
    }
    save.disabled = false
    list.replaceChildren(...configRows.map((row) => {
      const endpointInput = el("input", {
        class: "config-input",
        type: "url",
        value: row.endpoint,
        "aria-label": `${row.id} endpoint`,
        oninput: (e) => setConfigRow(row.id, "endpoint", e.target.value),
      })
      const keyInput = el("input", {
        class: "config-input",
        type: "password",
        value: "",
        autocomplete: "off",
        placeholder: row.hasKey ? `已保存 ${row.keyHint}，留空不变` : "未设置 API key",
        "aria-label": `${row.id} API key`,
        oninput: (e) => setConfigRow(row.id, "apiKey", e.target.value),
      })
      const enabledBox = el("input", {
        type: "checkbox",
        checked: row.enabled,
        "aria-label": `${row.id} 启用`,
        onchange: (e) => setConfigRow(row.id, "enabled", e.target.checked),
      })
      const clearBox = el("input", {
        type: "checkbox",
        checked: row.clearKey,
        disabled: !row.hasKey,
        "aria-label": `${row.id} 清空已保存 key`,
        onchange: (e) => setConfigRow(row.id, "clearKey", e.target.checked),
      })
      return el("div", { class: "config-row" },
        el("div", { class: "config-id" },
          el("strong", { text: row.id }),
          el("span", { class: "muted", text: row.providerId }),
        ),
        endpointInput,
        keyInput,
        el("label", { class: "config-check" }, enabledBox, el("span", { text: "启用" })),
        el("label", { class: "config-check" }, clearBox, el("span", { text: "清空 key" })),
      )
    }))
  }

  async function loadProviderConfig() {
    try {
      const data = await api("api/provider-config")
      providerConfig = data
      providerConfigError = null
      configRows = (data.configs || []).map((row) => ({
        id: row.id,
        providerId: row.providerId,
        endpoint: row.endpoint,
        enabled: Boolean(row.enabled),
        hasKey: Boolean(row.hasKey),
        keyHint: row.keyHint || "",
        apiKey: "",
        clearKey: false,
      }))
    } catch (err) {
      providerConfig = null
      providerConfigError = err.message
      configRows = []
    }
    renderProviderConfig()
  }

  async function saveProviderConfig() {
    const save = $("provider-config-save")
    if (save) save.disabled = true
    try {
      const configs = configRows.map((row) => {
        const patch = { id: row.id, endpoint: row.endpoint, enabled: row.enabled }
        const key = row.apiKey.trim()
        if (row.clearKey) patch.clearKey = true
        else if (key) patch.apiKey = key
        return patch
      })
      const data = await api("api/provider-config", { method: "POST", body: { configs } })
      providerConfig = data
      providerConfigError = null
      configRows = (data.configs || []).map((row) => ({
        id: row.id,
        providerId: row.providerId,
        endpoint: row.endpoint,
        enabled: Boolean(row.enabled),
        hasKey: Boolean(row.hasKey),
        keyHint: row.keyHint || "",
        apiKey: "",
        clearKey: false,
      }))
      renderProviderConfig()
      toast("聚合供应商配置已保存")
      loadConnections().then(renderProviders)
    } catch (err) {
      toast(err.message, true)
      if (save) save.disabled = false
    }
  }

  function renderGroups() {
    const root = $("groups")
    const sections = GROUPS.map((group) => {
      const list = state.instances.filter((i) => i.hostGroup === group.id)
      if (!list.length) return null
      const rows = list.map(renderInstance)
      return el("section", { class: "group", "aria-label": group.label },
        el("div", { class: "group-head" },
          el("h2", { text: group.label }),
          el("span", { class: "muted", text: `${list.length} 个实例` }),
        ),
        el("div", { class: "group-list" }, ...rows),
      )
    })
    root.replaceChildren(...sections.filter(Boolean))
  }

  function renderInstance(inst) {
    const h = healthInfo(inst)
    const active = activeProbeResult(inst.id)
    const activeMeta = active ? (ACTIVE_OUTCOMES[active.outcome] || { text: String(active.outcome), cls: "idle" }) : null
    const badges = [
      badge(h.text, h.cls),
      badge("历史登记", "idle"),
    ]
    if (inst.lastCheckSource === "demo") badges.push(badge("演示数据", "warn"))
    if (inst.platform === "windows") badges.push(badge("Windows · 归属未验证", "warn"))

    const lastCheck = inst.lastCheckAt ? `${formatTime(inst.lastCheckAt)}（${formatRelative(inst.lastCheckAt)}）` : "从未检查"
    const lastDetail = inst.lastError
      ? el("span", { class: `metric-value ${inst.lastHealth === "unhealthy" ? "bad" : ""}`, text: inst.lastError })
      : el("span", { class: "metric-value", text: inst.lastOutcome ? String(inst.lastOutcome) : "—" })
    const cooldown = inst.nextCheckAt && inst.nextCheckAt > Date.now()
      ? formatTime(inst.nextCheckAt)
      : "无"

    const checkBtn = el("button", {
      class: "btn small",
      type: "button",
      text: "检查",
      onclick: async (e) => {
        e.target.disabled = true
        try {
          const out = await api("api/check", { method: "POST", body: { id: inst.id } })
          state = out.state
          render()
          if (out.result && out.result.reason === "not_connected") toast(`${inst.id} 未连接，未检查`, false)
          else if (out.result && out.result.reason === "wait_after_restart") toast(`${inst.id} 冷却中，暂不检测`)
          else toast(`${inst.id} 检查完成${state.demo ? "（演示数据）" : ""}`)
        } catch (err) {
          toast(err.message, true)
          await load()
        }
      },
    })

    const activeBtn = el("button", {
      class: "btn small",
      type: "button",
      text: active ? "重新探测" : "主动探测",
      title: "经该实例发一次最小 big-pickle 请求；只用于健康总览展示，不参与自动重启",
      onclick: async (e) => {
        const btn = e.currentTarget
        btn.disabled = true
        try {
          const out = await api("api/active-probe", { method: "POST", body: { id: inst.id } })
          if (out.state) state = out.state
          render()
          const result = (out.results || [])[0]
          if (result) toast(`${inst.id} 主动探测：${activeProbeText(result)}`)
          else toast(`${inst.id} 主动探测完成`)
        } catch (err) {
          toast(err.message, true)
          btn.disabled = false
        }
      },
    })

    return el("article", { class: "instance", "aria-label": `${inst.label} 实例` },
      el("div", { class: "instance-main" },
        el("div", { class: "instance-title" },
          el("strong", { text: inst.label }),
          el("span", { class: "instance-id", text: inst.providerId }),
        ),
        el("div", { class: "endpoint", text: inst.endpoint }),
        el("div", { class: "badge-row" }, ...badges),
      ),
      el("div", { class: "metrics" },
        el("div", {}, el("span", { class: "metric-label", text: "最近检查" }), el("span", { class: "metric-value", text: lastCheck })),
        el("div", {}, el("span", { class: "metric-label", text: "连续可重试故障" }), el("span", { class: `metric-value ${inst.failures > 0 ? "bad" : ""}`, text: `${inst.failures} / ${state.policy.failureThreshold}` })),
        el("div", {}, el("span", { class: "metric-label", text: "最近结果" }), lastDetail),
        el("div", {}, el("span", { class: "metric-label", text: "冷却至" }), el("span", { class: "metric-value", text: cooldown })),
        el("div", {}, el("span", { class: "metric-label", text: "主动探测（big-pickle）" }),
          el("span", {
            class: `metric-value ${activeMeta && (activeMeta.cls === "bad" || activeMeta.cls === "ok") ? activeMeta.cls : ""}`,
            text: active ? `${activeProbeText(active)} · ${formatRelative(active.at)}` : "未探测",
          })),
      ),
      el("div", { class: "instance-controls" },
        el("p", { class: "note", text: "只读实例：不提供重启或停用操作。" }),
        el("div", { class: "button-row" }, checkBtn, activeBtn),
      ),
    )
  }

  function renderAudit() {
    const list = $("audit-list")
    const rows = (state.audit || [])
      .filter((entry) => !HIDDEN_AUDIT_EVENT.test(String(entry.event || "")))
      .slice(0, 80)
    if (!rows.length) {
      list.replaceChildren(el("p", { class: "empty", text: "暂无只读巡检记录。" }))
      return
    }
    list.replaceChildren(...rows.map((a) =>
      el("div", { class: "audit-item" },
        el("div", { class: "audit-top" },
          badge(a.level === "error" ? "错误" : a.level === "warn" ? "警告" : "信息", a.level === "error" ? "bad" : a.level === "warn" ? "warn" : "idle"),
          el("span", { class: "audit-time", text: formatTime(a.at) }),
          el("span", { class: "audit-event", text: a.event }),
          a.instanceId ? el("span", { class: "chip", text: a.instanceId }) : null,
        ),
        el("div", { class: "audit-message", text: a.message }),
      )
    ))
  }

  function render() {
    if (!state) return
    renderBanner()
    renderStats()
    renderReadOnly()
    renderProviderConfig()
    renderProviders()
    renderRecovery()
    renderGroups()
    renderAudit()
  }

  async function loadConnections() {
    if (typeof window.magpie?.read !== "function" || !window.magpieProviderList) {
      connections = null
      connectionsError = typeof window.magpie?.read === "function"
        ? "providers:list 解析器不可用"
        : "Magpie 未提供 providers:list 读取能力"
      return
    }
    try {
      const raw = await window.magpie.read?.("providers:list")
      if (raw === undefined || raw === null) {
        connections = null
        connectionsError = "providers:list 未返回数据"
        return
      }
      connections = window.magpieProviderList.normalizeProviderList(raw)
      connectionsError = null
    } catch (err) {
      connections = null
      connectionsError = window.magpieProviderList.sanitizeText(err && err.message) || "读取 providers:list 失败"
    }
  }

  async function load() {
    let data = null
    try {
      data = await api("api/state")
    } catch (err) {
      const banner = $("banner")
      banner.className = "banner demo"
      banner.replaceChildren(el("span", { class: "banner-dot" }), el("span", { text: `加载失败：${err.message}` }))
      toast(err.message, true)
      return
    }
    state = data
    await Promise.all([loadConnections(), loadProviderConfig()])
    render()
  }

  async function probeAllActive() {
    const btn = $("active-probe-all-btn")
    if (btn) btn.disabled = true
    try {
      const out = await api("api/active-probe", { method: "POST", body: {} })
      if (out.state) state = out.state
      render()
      const results = out.results || []
      const served = results.filter((r) => r.outcome === "served").length
      const skipped = results.filter((r) => r.outcome === "skipped").length
      const others = results.length - served - skipped
      toast(`主动探测完成：可服务 ${served}${others ? `，其他 ${others}` : ""}${skipped ? `，跳过 ${skipped}` : ""}`)
    } catch (err) {
      toast(err.message, true)
    } finally {
      if (btn) btn.disabled = false
    }
  }

  function init() {
    $("refresh-btn").onclick = () => load()
    $("provider-config-save").onclick = () => saveProviderConfig()
    const probeAll = $("active-probe-all-btn")
    if (probeAll) probeAll.onclick = () => probeAllActive()
    load()
    setInterval(() => { if (!document.hidden) load() }, 30000)
  }

  init()
})()