# opencode2api 单供应商 · 16 个账号（Magpie 插件）

Bun + TypeScript 的 **Magpie 插件**（当前版本 **0.7.3**）。Magpie 中**只有一个**供应商 `opencode2api`，但推荐登录 **16 个账号**，每个账号对应一个实例，可在 Magpie 分别登录、禁用/停用。16 个实例的 endpoint 和各自真实 API key 仍在插件页面「聚合供应商配置」的 16 行中集中维护，已保存的完整凭据不回显。

**账号身份用 Magpie 原生账号元数据**：登录时第一个提示「实例 ID（如 my-1）」填实例 ID，宿主把它存进 `auth.metadata.email`，账号显示名就是 `my-1`；第二个提示的本地占位 key 固定填 `local`。两者都不是上游 API key——真实 API key 只在插件页配置，`auth.key` 从不作为上游凭据。单实例账号只请求自己的实例，不跨实例路由或冷却切换，不共享 key、不转发到其他账号的实例、不执行远端重启或停用控制。

## 账号身份与多账号

v0.5.x 的一个聚合登录（旧占位 `local`）只有一个账号记录，并不会因为页面有 16 行实例配置就自动成为 16 个账号。多账号只靠 provider 声明 `auth.single: false` + 用户多次登录创建；**这里没有账号数量上限设置**：Magpie 的 `maxAccounts` 语义是并发上限而不是账号数量，本插件不声明 `auth.maxAccounts`，`package.json` 的 `magpie.maxAccounts` 也已移除。仍须由用户逐个登录，插件不会自动创建或修改 Magpie 登录状态。

- Provider ID 始终只有 `opencode2api`，不注册 16 个 provider ID。
- 登录 prompt 声明（无需 `authorize` 函数）：`methods[0].prompts = [{ type: "text", key: "email", message: "实例 ID（如 my-1）", placeholder: "my-1", validate }]`；`validate` 只接受 registry 的 16 个实例 ID（`my-1`..`my-4`、`oracle-1`/`oracle-2`、`nas-1`/`nas-2`、`mir-1`..`mir-8`，大小写与拼写精确），其它输入返回中文错误提示。
- 账号身份识别只有 `parseAccount(auth)` 一个入口，`auth.loader` 与 `provider.models` 共用：优先读 `auth.metadata.email`（或 `auth.email`），兼容旧的 `<实例ID>` / `<实例ID>:<本地标识>` key 前缀。
- 仅当本地占位 key **精确等于** `local` 且没有有效 metadata 时，才回退旧聚合模式；`my-1:`、拼错的实例 ID、无效的 `metadata.email` 一律不识别并被拒绝，绝不访问全部 16 个实例。
- 多个账号的模型 union 由 Magpie 自动展示；每个账号的模型发现仅访问自己的 `/models`，不用其他实例 key。
- 本页的 `providers:list` 卡片是供应商级连接摘要，不是账号数量展示。实际账号的登录/停用在 Magpie 中操作；读取失败显示“状态未知”，不编造 16 个已登录账号。

## 页面与登录怎么用

1. 在 Magpie 侧栏打开「opencode2api 供应商连接」（`page/index.html` 跳转到本地服务）。
2. 在「聚合供应商配置」为 16 个实例配置 endpoint 和各自真实 API key，按需启用/禁用，点击「保存聚合配置」。API key 输入框留空表示保留，勾选“清空 key”才会清除。
3. 在 Magpie 的 `opencode2api` 下添加账号：第一个提示「实例 ID（如 my-1）」填实例 ID（例如 `my-1`），本地占位 key 固定填 `local`。实例 ID 会成为账号显示名并决定该账号访问哪个实例；真实 API key 不要填进 Magpie。
4. 再登录其余实例创建更多账号（`auth.single: false` 允许同一 provider 下多个账号，没有账号数量上限设置）。这些账号可分别登录/停用；停用 Magpie 账号不会重启或停止实例进程，也不会清空本页的真实凭据。本页禁用实例会使该实例账号请求失败，不自动切到其他实例。

### 从旧聚合账号迁移

先确认本页已保存各实例真实凭据。旧 `local` 占位账号仍兼容 v0.5.x 的聚合模式，但**不推荐**与 16 个账号混用：先退出它，再逐个登录。以下是供用户自行执行的命令，插件不会执行它们。`printf` 的第一行是实例 ID（存进 `auth.metadata.email`），第二行是本地占位 key `local`：

```sh
magpie plugin logout opencode2api
printf 'my-1\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'my-2\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'my-3\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'my-4\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'oracle-1\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'oracle-2\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'nas-1\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'nas-2\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-1\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-2\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-3\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-4\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-5\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-6\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-7\nlocal\n' | magpie plugin login opencode2api --no-open
printf 'mir-8\nlocal\n' | magpie plugin login opencode2api --no-open
```

`--account <账号名>` 是**重登已有账号**，不是新建账号；新建账号直接 `magpie plugin login opencode2api --no-open` 即可。不要把真实 API key 写入这些命令或 Magpie 登录框。旧的 `my-1:local` 形式 key 前缀仍兼容，但新的登录方式应把实例 ID 填在 prompt 里。无法识别的账号（拼错的实例 ID、空的实例 ID、无效 metadata）会被拒绝而不是回退聚合，所以请核对提示里的实例 ID。

## 模型与传输

- **单实例账号**：`auth.loader(getAuth)` 返回该实例配置 endpoint 作为真实可路由的 `baseURL`，不使用不可解析的 `opencode2api.local` 占位域名。默认 registry 的 NAS 内部主机名仍仅在 NAS 网络可解析，用户需按实际运行网络配置 endpoint。
- **模型发现**：只查该账号实例的 `/models`，用该实例配置 key，10 秒超时，只保留免费模型（含 `big-pickle`），30 秒缓存；`refresh: true` 强制绕过缓存。配置 endpoint/key 变化后下一次发现不复用旧缓存，请求始终重新读取配置；禁用或清空 key 会拒绝请求，不接触其他实例。
- **单实例 fetch**：清除 Cookie、其他 API key、Proxy-Authorization、Connection 点名头和逐跳头，只注入对应实例的 Bearer；校验 origin 和 endpoint 路径，禁止 URL 凭据；`redirect: "error"`、`credentials: "omit"`。不跨实例重试或冷却切换；429 的合法 Retry-After 封顶 7200 秒，502/504 转为 429 后按同一规则处理，缺失或值无效时明确写 `retry-after: 7200` / `retry-after-ms: 7200000`（2 小时）。流式成功响应直接返回。
- **旧聚合兼容**：只有本地占位 key 精确等于 `local`（且无有效 metadata）才用旧占位入口和 16 实例聚合发现；并发 ≤4、免费过滤/去重、缓存 30 秒，支持强制刷新。聊天按模型支持和冷却状态路由，各实例只用自己的 key；候选实例内部冷却：429 默认 60 秒（合法 Retry-After 封顶 3600 秒），502/504 默认 3600 秒，网络/临时 5xx 冷却 30 秒；最终返回给 Magpie 的重试头按下方错误脱敏规则，缺失/无效统一 2 小时。可重放请求在响应返回前换候选，不可重放流只试一个候选。此模式仅为兼容，不是推荐的 16 账号语义。
- **错误脱敏**：账号模式与旧聚合回退的最终非 2xx 响应都返回固定 JSON 错误（`{"error":{"message":"...","type":"upstream_error"}}`），状态码保留（502/504 转成 429）；429 只保留可解析并封顶 7200 秒的上游重试头，上游没给或值无效/不可解析时明确写 `retry-after: 7200` 和 `retry-after-ms: 7200000`（2 小时），不依赖 Magpie 默认值；绝不透传上游 body 或其他 header。
- **配置重读**：存储按 mtime+大小重新加载，页面保存后聚合模型缓存立即失效；单账号发现按自己的 endpoint/key 检查缓存，不会混用其他账号凭据。

## 冷却恢复探测（v0.7.0 起，v0.7.1 修正快照来源，v0.7.2 用触发模型探测）

Magpie 宿主对返回 429/502/504 的账号打内部冷却，默认 2 小时（见上方重试头)；冷却期间请求不再路由到该账号。插件在真实模式下每 **120 秒**（固定间隔，可经 `OPENCODE2API_MANAGER_GATEWAY_URL` 指向宿主网关，默认 `http://127.0.0.1:3425`）做一轮只读恢复探测：

- **只看仍在冷却的账号**：裸 HTTP GET `/v1/magpie/trace`，逐字读取 `rest.key` 重建冷却（只认 `opencode2api@<实例ID>` 且在 16 个白名单内，过期/已被后续成功或人工 lift 取消的跳过）。**`tries[].rest` 与 `order[].rest` 都读**：trace 窗口只有约 60 条 route（约 2 分钟），2 小时冷却会很快滚出窗口；`order[]` 是每条 route 附带的全量路由表快照（含所有账号的绝对 until），长冷却只有它看得到。读不到 trace 就 fail-closed：不探测、不解除。
- **用实例自己的凭据探测触发冷却的模型**：对每个冷却账号，用插件页集中配置的该实例 endpoint + 真实 key，对**导致冷却的那个模型**发一次真实小生成（`max_tokens: 8`）。模型级冷却的模型取自 rest key 的 `/model`；账号级冷却（key 无 `/model`）取自触发该次 429 的 `tries[].model`。`order[]` 快照里的 `model` 只是路由表槽位模型（同账号会出现多个不同值），不做提示；拿不到 `tries[].model` 就跳过、不探测不解除（fail-closed）。HTTP 200 且返回有效 completion（`content` 或有效 `reasoning`）才算恢复；纯 200、HTML、空响应都不算。429 视为仍限流，5xx/网络错误短暂等待下一轮。
- **精确解除**：只有探测模型与受影响模型一致时才 POST `/v1/magpie/unrest`，body 只有 `{"key":"<逐字的 rest key>"}`，绝不带 `all`。只有 HTTP 200 且 `lifted:true` 才记为成功；替身模型探测成功也**不**解除。
- **不用浏览器通道**：unrest/trace 全走裸 `node:http`，只发 loopback 与最小头集，不带 `Origin`/`Referer`/`Sec-Fetch-*`（Bun/Node 的 `fetch` 会自动加 `sec-fetch-mode: cors`，被宿主判为浏览器请求 403）。403/不可达只记审计，不改登录状态。
- **凭据失效保护**：探测返回 401 时锁定该实例的凭据指纹，停止自动探测直到配置里的 key 变化（指纹持久化在配置目录的 `cooldown-locks.json`，只存 SHA-256 指纹，不写明文）。
- **单飞与生命周期**：全局串行，同一时刻只探测一个冷却账号，慢探测不重入；页面服务停止时定时器一并清理。演示模式强制关闭。

这是把旧独立 recovery sidecar 的恢复能力内置到插件，不重启、不启停任何实例，也不改 Magpie 登录状态；旧 sidecar 容器仍保持停用。

## 健康总览的主动探测（v0.7.3 起）

`/healthz` 只证明实例进程活着：免费额度用完、客户端形状/指纹被拒时它照样返回 200。健康页因此增加**手动**的「主动探测」/「主动探测全部」按钮（每张实例卡片也有「主动探测」）：

- **只在点击时执行**：不做定时探测，不写 `ManagerStore` 的健康/失败状态，不接入自动重启策略，也不触碰 Magpie 冷却（不调 unrest、不改登录状态）。结果只在内存里缓存，页面服务重启后清空；演示模式禁用（`400 demo_mode`）。
- **经实例自己的 endpoint + key**：用插件页集中配置的该实例 endpoint 与真实 key，发一次最小 chat completion：模型固定 `big-pickle`，`messages: [{"role":"user","content":"ping"}]`，`max_tokens: 8`，`stream: false`，30 秒超时，不重试；「主动探测全部」按 16 个实例顺序执行，最多 4 个并发，未配置/已停用/缺 key 的实例直接 `skipped` 不发请求；同一实例连点复用同一个在途请求。会消耗该实例极少的一次生成额度。
- **判定分类**：2xx 必须带回有效 completion（`content` 或有效 `reasoning`，与冷却探测同一判定）才算 `served`；429/402 带 `FreeUsageLimitError` / `insufficient_quota` / `free usage limit` 等信号 → `quota`（额度用完）；普通 429 → `rate_limited`；403/429 带 `FreeTierError` / `only be used from within OpenCode` / 指纹被拒等信号 → `client_rejected`（客户端被拒，不是 key 失效也不是额度用完）；401 以及普通 403 → `auth`；5xx/超时/传输错误 → `failed` / `timeout`。这些错误体细分（`classifyErrorBody`）同时用于普通 `/healthz` 巡检与冷却探测：429 `FreeUsageLimitError` 不再被当成普通限流，403 `FreeTierError` 归为 `client` 而不是 `auth`。
- **展示与审计**：每实例显示「主动探测（big-pickle）」结果与时间；`/api/state` 附带 `activeProbe: { model, results }`；每次手动探测写一条 `active_probe` 审计（只含分类计数与固定词表短原因，不回显上游 body 或 key）。上游响应最多读 64 KiB。
- **API**：`GET /api/active-probe` 返回缓存结果；`POST /api/active-probe` 的 body 为 `{}` 时探测全部 16 个实例，为 `{"id":"my-1"}` 时只探测单个实例。

## 凭据保存和 API

真实配置持久化到 `data/provider-config.json`（开发检出）；经 Magpie 安装时位于插件目录外的配置根，例如 `/config/magpie/opencode2api-manager/provider-config.json`，避免更新/重装 `node_modules` 丢 key。可用 `OPENCODE2API_MANAGER_PROVIDER_STATE` 覆盖。原子写入采用临时文件 + fsync + rename，权限尽力 `0600`（POSIX chmod；Windows icacls 尽力移除继承并只授予当前用户）。演示模式配置只存内存，不读取真实凭据。

API 和页面仅返回 `hasKey` 与 `keyHint`：key 长度 > 8 时只给后 4 位，长度 ≤ 8 时只给掩码 `••••`，不回显完整 key；凭据不写日志、错误或 manager 状态。接口均需 `X-Manager-Token`：

- `GET /api/provider-config`：脱敏 16 行配置、`persistent`、`demo`、`problems`。
- `POST /api/provider-config`：`{"configs":[{"id":"my-1","endpoint":"http://...","apiKey":"可选；空表示保留","enabled":true,"clearKey":false}]}`。任意条目非法则整体 400 不写入；拒绝未知/重复实例 ID、URL 凭据、query/fragment、非 HTTP(S) 和未知字段。
- `GET /api/state`、`POST /api/check`：只读巡检，语义不变。
- `GET /api/active-probe`、`POST /api/active-probe`：手动主动探测（见上节）。`POST` 只接受可选字段 `id`（必须是 16 个实例 ID 之一）；其他字段 400。

## 运行

```sh
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                         # 254 pass / 0 fail（20 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun run start
```

只监听 `127.0.0.1`。会话令牌由本地服务注入 HTML，不写日志或 URL；不要分享页面 HTML。演示模式不访问网络、真实配置文件，也忽略探针和 `RECOVERY_URL`。

环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_PROVIDER_STATE`、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（仅 loopback）、`OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（逗号分隔实例 ID）。

### 更新切换时的端口重试

保留 v0.5.1 的 `src/page-service.ts` + `src/port-retry.ts` 后台重试：初始 2 次快速尝试（250ms 间隔），不再等待 15 秒卡住插件加载；只对 EADDRINUSE/Bun 端口占用进入后台，每 250ms 重试一次、最多 1200 次（约 5 分钟）。暂时占用时插件仍加载成功；最终失败仅走可选回调，其他错误立即抛出。并发页面工厂共用一个流程。始终只尝试绑定自己的 loopback 服务，不探测、不接管、不转发到未知监听者，不输出令牌或运行时细节。

### 只读健康与 recovery

健康页按 registry 的历史端点匿名 GET `/healthz`，不检查用户覆盖的 endpoint，也不验证 key/额度/模型。白名单只接受 `INSTANCE_IDS`，不接受 URL/IP；显式空白名单关闭探针，未设置时按 DNS 可解析性选择。NAS 内部主机名可能无法在当前机器解析。要区分「在线但限流/额度用完」请用上节手动触发的主动探测：它是唯一会带实例 key 访问实例模型接口的操作，且只在你点击时发生。

`RECOVERY_URL` 仅 loopback，禁止路径/query/userinfo；非法则未连接。只读 `/status` 和 `/healthz`，无凭据/重定向，3 秒超时；`recovery.live` 恒为 false，`observed-active` 不当作 live。审计隐藏重启/停用类条目。

## 安装与交付边界

仓库：`https://github.com/HeatonZ/opencode2api-manager`，产品版本见 `package.json`（**`0.7.3`**）。**本版尚未发布、未部署，未做真实宿主验收**。没有 push/合并/部署、替换或重启已安装插件，没有修改 NAS 或 Magpie 登录状态；未来部署/重载和账号迁移需另行授权。

- `index.ts` 仍只有两个命名函数导出 `Opencode2apiManagerPage`、`Opencode2apiProvider`，无 default；页面服务后台重试保留。
- `magpie.page` 保留 `reads: ["providers:list"]`、`service: {port: 14327, option: "port"}`、keepAlive；无 `magpie.options.sites`，也无 `magpie.maxAccounts`（host 的 `maxAccounts` 是并发上限，不是账号数量）。
- `page/index.html` → 相对 `_magpie/bridge.js` → `page/boot.js` → 本地页面 `ui/index.html` → `ui/providers.js` → `ui/app.js`。
- 旧 `opencode2api-cooldown` 注册 16 个 `opencode2api-*` provider ID，本插件只注册 `opencode2api`，ID 不冲突；需要用户自行决定是否停用旧插件。

## 安全边界

- **HTTP**：仅 loopback；校验 Host 和非 null Origin 精确同源。兼容 Magpie sandbox iframe 的 `Origin: null`，但 `/api/*` 必须带随机 `X-Manager-Token`；CORS/预检仅对 null Origin 开放，页面/静态不发 ACAO。
- **CSP/路径**：`frame-ancestors 'self' http://wails.localhost`、`img-src 'self' data:`；静态与 API 使用相对路径，未放宽 CSP/token 约束。
- **上游**：单账号仅接受其 endpoint origin/路径；旧聚合仅接受 `http://opencode2api.local` 占位 origin。拒绝 URL 凭据，清除其他凭据和逐跳头，只注入该实例 Bearer，禁止重定向和 Cookie。Magpie 账号的 key（本地占位 `local`）和账号元数据（实例 ID）都从不作为上游鉴权，也从不发给任何上游。
- **配置**：只认 registry 16 个 ID，endpoint HTTP(S)，拒绝 userinfo/query/fragment；补丁只接受 id/endpoint/apiKey/enabled/clearKey，错误不含秘密。
- **控制**：真实 SSH/Docker/Windows 驱动仍 `disabled`；后端 `/api/restart` 等旧接口保留但 UI 不暴露/不调用，真实模式返回 `409 driver_unavailable`。Magpie 禁用账号不是远端停机。

## 测试

`bun test`：**254 pass / 0 fail**（20 个测试文件）；`bun run typecheck`：`tsc --noEmit` 通过。

- `test/active-probe.test.ts`：主动探测判定（2xx 必须有效 completion；429/402 额度用完与普通限流分开；403/429 `FreeTierError` 客户端被拒与 401/普通 403 鉴权失败分开）、请求形状（固定 `big-pickle`、`max_tokens: 8`、实例自己的 endpoint/key）、跳过规则、超时/传输错误、同实例单飞、并发上限、响应大小上限、结果不回显 key。
- `test/active-probe-server.test.ts`：`GET/POST /api/active-probe` 单实例与全部 16 实例探测、缓存进 `/api/state.activeProbe`、`active_probe` 审计计数、不写健康/失败状态、非法 id/字段/JSON 与未授权拒绝、演示模式禁用、注入服务替换。
- `test/accounts.test.ts`：`parseAccount` 的 metadata.email / `auth.email` / 旧 key 前缀识别、`local` 才回退聚合、无效 metadata 与 `my-1:` 被拒绝且不访问任何实例、登录 prompt 声明与 `validate`、无 `maxAccounts`、16 个账号 loader/独立 models（metadata 与旧 key 两路）、endpoint 与 key 隔离、缓存/刷新/配置变化、header 清理/Bearer、origin/路径校验、429 cap/502/504、账号模式与 `local` 回退的 400/401/429/502 脱敏。
- `test/providers.test.ts`：唯一 provider/入口导出、配置持久化脱敏和原子拒绝、短 key 只给掩码的 `keyHintOf`、未知本地 key 被拒绝、旧聚合发现/路由/冷却、API token 门槛。
- `test/upstream.test.ts`：429 无头/非法头/溢出超大数值及 502/504 转换均明确返回 7200 / 7200000，502/504 转换保留上游头且不凭空写重试头，非有限数值重试头被删除，合法上游重试头仍封顶 7200 秒。
- `test/provider-console.test.ts`：16 行配置渲染/保存、账号说明与新迁移命令（`printf 'my-1\nlocal\n'`、`--no-open`、`--account` 语义）、无 `maxAccounts`、供应商级 providers:list 容错、凭据不进 DOM、版本断言。
- `test/page-service.test.ts` 与其他既有测试：后台端口重试、并发启动、HTTP/CORS/CSP、只读白名单探针、演示模式、recovery、持久化等。

## 已知缺口与剩余风险

- 多账号卡片显示、分别登录/停用及 union 模型仍需真实 Magpie 宿主验收；这里只验证 hooks 契约和本地测试，没有宣称已部署。
- 登录提示里的实例 ID 拼错会被拒绝（loader/models 报 `opencode2api account is not recognized`），不会回退聚合；只有旧占位 key 精确等于 `local` 才走聚合兼容路径。不要把真实凭据填进 Magpie。
- 单账号不会跨实例容灾；实例失败时由用户在 Magpie 选择另一个已登录账号。旧聚合仍依赖最近的 30 秒模型支持缓存，未命中可能多一次重试，不做额度/延迟加权或同名模型参数合并。
- 配置 endpoint 变更后 loader baseURL 需要宿主重新加载；旧 origin/路径的请求会拒绝而不会带 key 发到旧实例。
- 健康页只代表历史登记端点，不代表覆盖 endpoint 或账号可用；真实 key 需用户自行配置，仓库不含真实凭据。
- 本地明文 JSON 依赖文件权限；Windows ACL 加固不能保证所有文件系统只允许当前用户，建议使用受限目录或磁盘加密。
- 页面/API 原样显示 endpoint；不要在路径/子域名嵌入秘密（userinfo/query/fragment 已拒绝）。仅支持 API key 实例，OAuth 不在范围内。
