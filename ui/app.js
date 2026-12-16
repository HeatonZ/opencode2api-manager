(() => {
  const TOKEN = window.__MANAGER_TOKEN__ || ""
  const GROUPS = [
    { id: "my", label: "我的主机 · 175.178.171.111" },
    { id: "oracle", label: "Oracle · IPv6" },
    { id: "nas", label: "NAS 内网" },
    { id: "mir", label: "Mir · 106.52.91.165" },
  ]
  let state = null
  let pendingRestart = null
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
    if (inst.lastHealth === "healthy") return { text: "健康", cls: "ok" }
    if (inst.lastHealth === "unhealthy") return { text: "异常", cls: "bad" }
    return { text: "未检查", cls: "idle" }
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
    const box = $("stats")
    const cards = [
      ["实例总数", total, "idle"],
      ["健康", healthy, "ok"],
      ["异常", unhealthy, "bad"],
      ["未检查", unchecked, "idle"],
      ["全局自动重启", state.globalAutoRestart ? "开" : "关", state.globalAutoRestart ? "ok" : "idle"],
      ["最近巡检", state.lastCheckAllAt ? (state.instances.some((i) => i.lastHealth !== "unchecked") ? formatRelative(state.lastCheckAllAt) : "未连接·未检查") : "从未", "idle"],
    ]
    box.replaceChildren(...cards.map(([label, value, cls]) =>
      el("div", { class: "stat" },
        el("div", { class: "stat-label", text: label }),
        el("div", { class: `stat-value ${cls}`, text: value }),
      )
    ))
  }

  function renderGlobal() {
    const input = $("global-auto")
    input.checked = Boolean(state.globalAutoRestart)
    input.onchange = async () => {
      const enabled = input.checked
      input.disabled = true
      try {
        const out = await api("/api/settings/global-auto", { method: "POST", body: { enabled } })
        state = out.state
        render()
        toast(enabled ? "全局自动重启偏好已开启" : "全局自动重启偏好已关闭")
      } catch (err) {
        toast(err.message, true)
        await load()
      } finally {
        input.disabled = false
      }
    }
    const driverNote = $("driver-note")
    const d = state.driver
    driverNote.replaceChildren(
      el("span", { text: d.available
        ? `驱动：${d.kind}${d.kind === "demo" ? "（仅模拟，不执行远端命令）" : ""}`
        : "远端控制已禁用：未证实安全 SSH/容器归属，不提供真实重启执行；可注入适配器仅用于测试。" }),
    )
    const checkAll = $("check-all-btn")
    checkAll.disabled = false
    checkAll.onclick = async () => {
      checkAll.disabled = true
      try {
        const out = await api("/api/check", { method: "POST", body: {} })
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

  function renderProviders() {
    const card = $("providers-card")
    const p = state.providers || { managed: false, count: 16, note: "", providerIds: [] }
    card.replaceChildren(
      el("div", { class: "recovery-head" },
        el("div", {},
          el("h2", { text: "现有供应商插件 · 独立信息" }),
          el("p", { class: "muted", text: "只读展示，不接管、不改供应商 ID、不改原插件。" }),
        ),
        badge("未接管", "idle"),
      ),
      el("p", { class: "note", text: p.note || "" }),
      el("div", { class: "chips" }, ...(p.providerIds || []).map((id) => el("span", { class: "chip", text: id }))),
    )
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
    const waiting = inst.nextCheckAt && inst.nextCheckAt > Date.now()
      ? el("div", { class: "blocked-note", text: `等待检测：${formatTime(inst.nextCheckAt)}（重启后冷却）` })
      : null

    const autoToggle = el("input", {
      type: "checkbox",
      role: "switch",
      checked: Boolean(inst.autoRestart),
      "aria-label": `${inst.id} 自动重启开关`,
      onchange: async (e) => {
        const enabled = e.target.checked
        e.target.disabled = true
        try {
          const out = await api("/api/settings/instance-auto", { method: "POST", body: { id: inst.id, enabled } })
          state = out.state
          render()
          toast(`${inst.id} 自动重启偏好已${enabled ? "开启" : "关闭"}`)
        } catch (err) {
          toast(err.message, true)
          await load()
        }
      },
    })
    const disableToggle = el("input", {
      type: "checkbox",
      role: "switch",
      checked: Boolean(inst.disabled),
      "aria-label": `${inst.id} 人工停用开关`,
      onchange: async (e) => {
        const disabled = e.target.checked
        e.target.disabled = true
        try {
          const out = await api("/api/settings/instance-disabled", { method: "POST", body: { id: inst.id, disabled } })
          state = out.state
          render()
          toast(disabled ? `${inst.id} 已人工停用，自动重启不会复活它` : `${inst.id} 已重新启用`)
        } catch (err) {
          toast(err.message, true)
          await load()
        }
      },
    })
    const checkBtn = el("button", {
      class: "btn small",
      type: "button",
      text: "检查",
      onclick: async (e) => {
        e.target.disabled = true
        try {
          const out = await api("/api/check", { method: "POST", body: { id: inst.id } })
          state = out.state
          render()
          if (out.result && out.result.reason === "not_connected") toast(`${inst.id} 未连接，未检查`, false)
          else if (out.result && out.result.reason === "wait_after_restart") toast(`${inst.id} 重启后等待冷却，暂不检测`)
          else toast(`${inst.id} 检查完成${state.demo ? "（演示数据）" : ""}`)
        } catch (err) {
          toast(err.message, true)
          await load()
        }
      },
    })
    const restartBtn = el("button", {
      class: "btn small danger",
      type: "button",
      text: inst.controlAvailable ? "手动重启…" : "重启（未启用）",
      disabled: !inst.controlAvailable,
      title: inst.controlAvailable ? "打开确认对话框" : (inst.autoBlockedReason || "远端控制未启用"),
      onclick: () => openRestartModal(inst),
    })
    const blocked = inst.autoRestartEffective
      ? null
      : el("div", { class: "blocked-note", text: `自动重启不会执行：${blockedReasonText(inst.autoBlockedReason)}` })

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
        el("div", {}, el("span", { class: "metric-label", text: "故障计数" }), el("span", { class: `metric-value ${inst.failures > 0 ? "bad" : ""}`, text: `${inst.failures} / ${state.policy.failureThreshold}` })),
        el("div", {}, el("span", { class: "metric-label", text: "最近结果" }), lastDetail),
        el("div", {}, el("span", { class: "metric-label", text: "窗口内重启" }), el("span", { class: "metric-value", text: `${inst.restarts.length} / ${state.policy.maxRestartsPerWindow}` })),
        waiting,
      ),
      el("div", { class: "instance-controls" },
        el("label", { class: "control-line" },
          el("span", {}, "自动重启", el("small", { text: "逐实例开关" })),
          autoToggle,
        ),
        el("label", { class: "control-line" },
          el("span", {}, "人工停用", el("small", { text: "停用后不自动复活" })),
          disableToggle,
        ),
        blocked,
        el("div", { class: "button-row" }, checkBtn, restartBtn),
      ),
    )
  }

  function blockedReasonText(reason) {
    const map = {
      instance_disabled: "已人工停用",
      global_auto_restart_off: "全局开关关闭",
      instance_auto_restart_off: "逐实例开关关闭",
      driver_unavailable: "远端控制驱动未启用",
      mir_windows_ownership_unverified: "Mir Windows 归属未验证，拒绝自动重启",
      auto_not_allowed: "策略不允许",
    }
    return map[reason] || reason || "策略阻止"
  }

  function renderAudit() {
    const list = $("audit-list")
    const rows = (state.audit || []).slice(0, 80)
    if (!rows.length) {
      list.replaceChildren(el("p", { class: "empty", text: "暂无审计记录。" }))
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
    renderGlobal()
    renderRecovery()
    renderProviders()
    renderGroups()
    renderAudit()
  }

  function openRestartModal(inst) {
    pendingRestart = inst
    $("modal-title").textContent = `确认手动重启 ${inst.label}`
    $("modal-body").replaceChildren(
      el("div", { class: "warning-box", text: "这是明确的手动管理动作：只影响该实例对应的已登记目标；请先确认实例身份与地址。真实模式下远端控制未启用，不会执行。" }),
      el("dl", { class: "kv" },
        el("dt", { text: "实例" }), el("dd", { text: `${inst.label}（${inst.providerId}）` }),
        el("dt", { text: "地址" }), el("dd", { text: inst.endpoint }),
        el("dt", { text: "历史标注" }), el("dd", { text: "历史登记，不代表今日健康；控制目标未验证" }),
      ),
    )
    const input = $("confirm-input")
    input.value = ""
    input.placeholder = `输入 ${inst.id} 确认`
    $("reason-input").value = ""
    $("confirm-restart-btn").disabled = true
    input.oninput = () => { $("confirm-restart-btn").disabled = input.value.trim() !== inst.id }
    $("modal").hidden = false
    setTimeout(() => input.focus(), 20)
  }

  function closeModal() {
    $("modal").hidden = true
    pendingRestart = null
  }

  async function submitRestart(ev) {
    ev.preventDefault()
    if (!pendingRestart) return
    const id = pendingRestart.id
    const confirm = $("confirm-input").value.trim()
    if (confirm !== id) {
      toast(`请输入 ${id} 确认`, true)
      return
    }
    const reason = $("reason-input").value.trim()
    const btn = $("confirm-restart-btn")
    btn.disabled = true
    try {
      const out = await api("/api/restart", { method: "POST", body: { id, confirm, reason: reason || undefined } })
      state = out.state
      closeModal()
      render()
      toast(out.result && out.result.simulated ? `${id} 演示重启完成（模拟，未执行远端命令）` : `${id} 重启请求已执行`)
    } catch (err) {
      toast(err.message, true)
      btn.disabled = false
    }
  }

  async function load() {
    try {
      const data = await api("/api/state")
      state = data
      render()
    } catch (err) {
      const banner = $("banner")
      banner.className = "banner demo"
      banner.replaceChildren(el("span", { class: "banner-dot" }), el("span", { text: `加载失败：${err.message}` }))
      toast(err.message, true)
    }
  }

  function init() {
    $("refresh-btn").onclick = () => load()
    $("modal-close").onclick = closeModal
    $("modal-cancel").onclick = closeModal
    document.querySelector("[data-close-modal]").onclick = closeModal
    $("restart-form").onsubmit = submitRestart
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("modal").hidden) closeModal() })
    load()
    setInterval(() => { if (!document.hidden && $("modal").hidden) load() }, 30000)
  }

  init()
})()
