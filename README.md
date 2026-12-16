# opencode2api 供应商连接（Magpie 本地页面插件）

Bun + TypeScript 的 **Magpie 插件**（当前版本 **0.4.0**）：提供 **16 个可分别配置的 opencode2api 供应商连接**（原生 API key 登录、模型发现、免费模型过滤与 429/502/504 冷却处理），并附带只读的实例健康总览页面。凭据只由 Magpie 原生存储；fetch 只发往当前配置的 origin，**不跨实例路由、不共享 key、不执行远端控制**。

## 这版是什么 / 不是什么

- **是供应商插件**：`index.ts` 导出 `Site01`..`Site16` 共 16 个供应商工厂，注册 16 组 provider/auth hook，使用历史清单的 16 个 `providerId`；安装后可在 Magpie 供应商界面逐个配置、登录或禁用。同时附带只读的 16 连接总览面板：按历史清单的 16 个 `providerId` 归并 Magpie `providers:list` 的连接状态、模型数，并与 `/api/state` 的 16 个历史实例健康、冷却时间、recovery sidecar 只读状态并排展示。
- **凭据与连接边界**：API key 只通过 Magpie 原生登录界面录入并保存在 Magpie 原生存储中；本插件不落盘、不读取其它实例的 key。每次 fetch 只发往当前工厂配置的 origin，注入该连接的 Bearer key，清除 Cookie 与其它 key 头，禁止重定向；**不读取、不合并、不代理、不转发到其它实例**，页面不包含 key，也不提供跨实例路由。
- **不接管旧插件配置**：旧 `opencode2api-cooldown` 插件若仍占用同一 provider ID，可能出现同 ID 冲突；由你在 Magpie 中逐个用 “Use for” 选择本插件，或手动禁用旧插件。本插件**不接管、不修改、不自动停用旧插件，也不自动改 NAS 配置**。
- **不再有重启/停用控制**：0.3.0 从 UI 彻底移除了全局自动重启开关、逐实例自动重启开关、人工停用、重启按钮、确认弹窗和审计中的重启动作。页面只保留刷新、检查全部、单实例检查与只读状态。
- **后端 API 仍在，但 UI 不暴露**：`/api/restart`、`/api/settings/global-auto`、`/api/settings/instance-auto`、`/api/settings/instance-disabled` 仍保留在 `src/server.ts` 供既有测试和历史兼容，但 `ui/app.js` 不再调用其中任何一个。真实远端驱动仍是 **disabled**：`/api/restart` 在真实模式返回 `409 driver_unavailable`，演示模式也只是模拟。本版没有交付、也没有启用任何真实远端控制能力。
- 已安装的旧版服务保持原样；本轮没有部署、替换、停止或重启任何实例、Magpie 或 NAS 配置，也没有安装软件。

## 供应商连接面板怎么工作

`package.json` 的 `magpie.page` 声明了：

```json
"reads": ["providers:list"]
```

页面在 Magpie 宿主内通过 `window.magpie.read?.("providers:list")` 读取 provider 列表。Magpie bridge 的返回值在不同版本可能是数组、`{ providers: [...] }`、`{ data: [...] }` 或 id 键对象；`ui/providers.js` 做容错归并：

- 只接受 `id` / `providerId`（数组/容器形式）或对象键（map 形式）作为 providerId；
- 读取 `name`、`signedIn`、`on`（兼容 `enabled`）、`models` / `modelCount`；
- **字段缺失一律保持 `null`，UI 显示“状态未知”**，绝不猜测或编造连接状态；
- 只保留 `data:image/...` 内联 logo（页面 CSP 是 `img-src 'self' data:`），远端 logo 不渲染，改用首字母占位；
- 重复 ID 合并时只填充空字段，不覆盖已有值。

归并结果按 `src/registry.ts` 的 16 个登记 `providerId` 展示，每一行同时显示：

- Magpie 连接状态（已连接 / 未连接 / 状态未知）与启用状态（启用 / 已停用 / 状态未知）；
- 模型数（缺失时“状态未知”）；
- 对应历史实例的健康、最近检查时间、冷却至；
- 实例端点与历史登记身份。

### 供应商工厂与 `options.sites`

`Site01`..`Site16` 按**数组位置**读取 Magpie 插件 options 的 `sites`：

- **未设置** `sites`：16 个工厂全部启用，ID 与 endpoint 取 `src/registry.ts` 的历史登记值。
- **`sites: []`**：关闭全部 16 个工厂（每个工厂返回空 hooks）。
- **部分数组**：只有对应位置的工厂导出 provider/auth hook，其余位置为空；元素只能使用登记的 provider ID（允许原始 ID）。
- `sites` **只用于非凭据的 `name` / `endpoint` 覆盖**，不接受 key/token 等凭据字段；字段含凭据或多余字段会校验失败。API key 仍只在 Magpie 供应商界面登录、由 Magpie 原生保存。

可复制示例（地址均为示例地址，ID 为允许的原始 ID）：

```json
{
  "sites": [
    { "id": "opencode2api-my", "name": "示例 My", "endpoint": "http://example.invalid:8080/v1" },
    { "id": "opencode2api-mir-8", "name": "示例 Mir 8", "endpoint": "http://example.invalid:9008/v1" }
  ]
}
```

**健康页范围**：只读健康总览与探针仍使用 `src/registry.ts` 的**历史登记端点**，**不检查、不验证、不探测 `options.sites` 覆盖后的 endpoint**；覆盖只影响供应商工厂的 `config`、登录后的 fetch 与模型发现。页面上的健康状态只代表历史登记端点的匿名 `/healthz` 结果。

### 如何看连接状态

1. 在 Magpie 侧栏打开「opencode2api 供应商连接」页面（`page/index.html` 会跳转到本地服务）。
2. 页面自动调用 `providers:list` 并渲染 16 行连接状态；点“刷新”重新读取。
3. 如果页面是直接在普通浏览器打开的、或 Magpie 未提供 `providers:list`，连接列显示 **“状态未知”**，并说明读取失败原因；这是预期行为，不编造。
4. `signedIn` / `on` 缺失的 provider 同样显示“状态未知”。Magpie 返回的 provider 不在 16 个登记清单内时，页面只提示数量，不做归并。
5. 实例健康来自只读 `/healthz` 探针（见下节），与连接状态是两条独立证据：**连接正常不代表实例健康，实例 HTTP 可达也不代表 key 可用**。

## 运行

```sh
cd F:\code\opencode2api-instance-manager
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                         # 125 pass / 0 fail（11 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun run start # 显式启用只读探针
```

- 只监听 `127.0.0.1`。会话令牌在打开页面时由本地服务注入 HTML，**不会写入日志或 URL**；不要分享页面 HTML。
- `bun run demo` 使用内存状态，不访问网络，页面顶部明确标注“演示模式”，检查结果为模拟数据。演示模式**忽略** `OPENCODE2API_MANAGER_PROBE_ALLOWLIST` 与 `RECOVERY_URL`。
- `bun run start` 默认对 DNS 可解析的登记实例启用匿名只读 `/healthz` 探针；DNS 不可解析的实例显示“未检查”。UI 不提供任何写操作，远端驱动 disabled。
- 可用环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（真实模式持久化 JSON 路径，默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（必须是本机 loopback，如 `http://127.0.0.1:8090`）、`OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（逗号分隔的**实例 ID**，默认空）。

### 更新切换时的端口重试

Magpie 更新插件时，新进程可能早于旧进程释放 `14327`。`index.ts` 的插件工厂现在用 `src/port-retry.ts` 做有界重试：最多 60 次、每次间隔 250ms（约 15 秒）。仅对 `EADDRINUSE` 及 Bun 的 `Is port ... in use?` / `address already in use` 文案重试；其它错误立即失败，15 秒后仍占用则抛出原始错误。

重试期间始终只尝试绑定自己的本地服务（`127.0.0.1`），**不探测、不接管、不转发到任何未知监听者**。并发调用共享同一个启动 Promise；启动最终失败后重置，下一次调用可以重新尝试。

### 只读健康探针

```sh
# 默认：对 DNS 可解析的登记实例启用匿名 GET /healthz（本机实测 14/16）
bun src/server.ts
# 只探指定的登记实例 ID（不是 URL 列表）
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,mir-1 bun src/server.ts
# 显式空值：彻底关闭真实探针，退回未连接
OPENCODE2API_MANAGER_PROBE_ALLOWLIST= bun src/server.ts
```

- 健康判据是匿名 `GET <endpoint host>/healthz`，**只证明进程 HTTP 可达**。历史 `/v1/models` 匿名实测全为 `401`，那是正常鉴权，不再作为健康判据；`healthz=200` **不代表**上游 key、额度或模型列表可用。
- 白名单取值只能是 `INSTANCE_IDS` 里的实例 ID。服务端用 `getInstance(id)` 解析成 registry 固定的 `healthUrl`，**不接受 URL/主机名/IP**；未知条目被丢弃。
- 未设置白名单时按 DNS 解析结果选择登记实例：解析失败的跳过（本机 nas-1/nas-2 的 Docker 内部主机名），不抛异常。可用 `StartOptions.resolveHost` 在测试中注入解析函数。
- 显式白名单为空（`OPENCODE2API_MANAGER_PROBE_ALLOWLIST=` 或 `probeAllowIds: []`）时明确关闭探针。
- 探针请求只发 `GET`，不带 `Authorization`/key/cookie，`redirect: "error"`，默认 5s 超时，非 2xx 正文最多读 2048 字节。
- 后台巡检仅在探针启用时启动，`stop()` 后停止。启用探针**不等于**允许重启：driver 仍 disabled。

### recovery sidecar（默认未连接）

```sh
RECOVERY_URL=http://127.0.0.1:8090 bun src/server.ts
```

- `RECOVERY_URL` 必须是 **loopback**（`127.0.0.1` / `localhost` / `[::1]`）且不能带路径、query、userinfo；非法或非 loopback 时启动不报错，只退回未连接。
- 只读 `GET /status` 与 `GET /healthz`，无凭据、无重定向、3 秒超时；页面与 `/api/state` 里的 `recovery.live` **恒为 `false`**，`observed-active` 只体现在 `state`/`observedActive`，绝不当作 live `restingUntil`。

## 安装到 Magpie

仓库：`https://github.com/HeatonZ/opencode2api-manager`。仓库产品版本见 `package.json`（**`0.4.0`**）。**本版尚未发布**，未部署、未替换、未重启已安装插件，也未修改 Magpie/NAS 配置。

已安装版本曾通过 `github:HeatonZ/opencode2api-manager` 安装，本机 Magpie 位于 `F:\soft\magpie\magpie.exe`。仓库按真实页面插件示例接线：

- `package.json`：`type: "module"`、`main`/`exports` 指向 `index.ts`；`magpie.name`、`magpie.summary`、`magpie.page`（`file: page/index.html`、`icon: page/icon.svg`、`reads: ["providers:list"]`、`service: {port: 14327, option: "port"}`、`keepAlive: true`）、`magpie.options`。
- `page/index.html`：先加载 `_magpie/bridge.js`，再加载 `page/boot.js`。
- `page/boot.js`：读取 `window.magpie.ready`（`lang`/`dark`）、`window.magpie.options.get()`（`port`）和 `window.magpie.service`，跳转到本地服务页面。
- `index.ts`：不导出 `default`（Magpie 宿主看到 `default.server` 时只会加载那一个函数）；改为命名导出页面工厂 `Opencode2apiManagerPage` 和 16 个 `Site01`..`Site16` 供应商工厂。页面工厂通过 `src/port-retry.ts` 启动 `src/server.ts` 的本地服务，端口占用时短暂重试；并发调用共享同一次启动尝试，启动失败后下一次调用会重新尝试。供应商工厂由 `src/providers.ts` 实现。
- 本地页面 UI：`ui/index.html` → `ui/providers.js` → `ui/app.js`。`providers.js` 先于 `app.js` 加载，负责解析 `providers:list`。

安装完成后，请在 Magpie 供应商界面**逐个**为这 16 个连接配置、用 API key 登录或按需禁用；不要在插件 options 中填写任何 key。若旧 `opencode2api-cooldown` 插件仍占用同 ID，请用 “Use for” 选择本插件或手动禁用旧插件；本插件不会自动改 NAS 或旧插件配置。

## 安全边界

- **HTTP**：仅监听 `127.0.0.1`；校验 Host；非 null Origin 必须与请求 Host/URL 精确同源。为兼容 Magpie 页面插件的 `sandbox="allow-scripts"` iframe（不透明源，`Origin: null`），页面/静态导航允许 `Sec-Fetch-Site: cross-site`，但 API 仍必须带每进程随机 `X-Manager-Token`。API 的 CORS/预检**只对 `Origin: null` 开放**；页面 HTML 与静态资源**绝不发 ACAO**。
- **CSP**：`frame-ancestors 'self' http://wails.localhost`，`img-src 'self' data:`；因此只渲染内联 data-URL logo。页面静态资源与 API 调用全部使用**相对路径**（`icon.svg`/`styles.css`/`providers.js`/`app.js`、`api/...`）。
- **SSRF**：真实探针只接受 registry 固定的 `healthUrl`（匿名 `/healthz`），且只能由**实例 ID** 解析；任何 URL/主机名输入都被丢弃。未设置白名单时按 DNS 可解析性选择登记实例。
- **只读**：`HttpProbe` 只做 `GET`，不携带 key/token/cookie。`providers:list` 只读取 Magpie 本机 bridge，不发起网络请求、不转发到任何实例。
- **凭据**：不包含任何 key、token 或历史凭据；16 个供应商的 API key 只通过 Magpie 原生登录存储，由各 provider 的 auth loader 读取。fetch 只发往对应登记 origin、强制 Bearer、清除 Cookie/其他 key 头、禁止重定向；不共享也不转发到其他实例。
- **持久化**：本地 JSON 原子写入（临时文件 + rename），只保存巡检/开关等非凭据状态；进程重启后旧健康、失败连击与最近检查时间失效为未检查。审计与错误文本会脱敏（Bearer、`sk-`、token/secret/password/key、URL 凭据等）。
- **后端禁用状态**：真实 SSH/Docker/Windows 执行因无法证实归属而**明确 disabled**；仅保留 `RemoteDriver` 接口、`DisabledRemoteDriver`、演示用 `DemoRemoteDriver` 和配置校验/固定 argv 构建内核。`/api/restart` 真实模式返回 `409 driver_unavailable`。
- **历史身份**：my-1..4、oracle-1..2、nas-1..2、mir-1..8 的地址来自历史 `sites.json`，仅作身份标注；历史登记不代表今日健康。

## 16 个探针地址实测（2026-12-16，只读、无凭据）

对 16 个地址分别测匿名 `/v1/models` 与匿名 `/healthz`，不带任何 key/凭据、不写配置、不重启实例。**历史登记 ≠ 今日可达**。

| 实例组 | /v1/models 匿名 | /healthz 匿名 | 结论 |
| --- | --- | --- | --- |
| my-1..4（4） | 401 | 200 | HTTP 可达；鉴权正常，不等于上游可用 |
| oracle-1..2（2） | 401 | 200 | IPv6 地址可达；未验证代理/直连路径细节 |
| mir-1..8（8） | 401 | 200 | HTTP 可达；鉴权正常 |
| nas-1/2（2） | DNS 解析失败 | DNS 解析失败 | Docker 内部主机名，仅 NAS 网络内可解析 |

结论：**14/16 通过匿名 `/healthz`，2/16 从本机 DNS 不可解析**。NAS 内部主机名在 NAS 容器内若可解析，可显式配置 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST=nas-1,nas-2`。

## 测试

`bun test`：**125 pass / 0 fail**（`test/` 下 11 个文件，1094 个 expect 断言）。

`bun run typecheck`：`tsc --noEmit` 通过。

覆盖：端口占用识别与有界重试（假 starter、非端口错误立即失败、原始错误原样抛出、默认 60×250ms）、共享启动器（并发只调用一次、失败后重置、成功后复用）、分类与恢复政策（阈值、非重试、健康清零、互斥、超时、退避、上限、停用、mir 拒绝）、配置/argv 安全校验、SSRF 白名单与真实 HttpProbe 有界正文读取/quota 分类、HTTP 令牌/精确同源 Origin/CSRF/严格 JSON media type/异常响应 CORS、sandbox `Origin: null` 预检与令牌 gating、HTML/静态资源不发 ACAO、CSP `frame-ancestors` 精确来源、UI 相对静态/API 路径、供应商面板静态断言与 `providers:list` 容错解析（数组/容器/map、缺失字段为 `null`、远端 logo 丢弃、重复 ID 合并）、UI 不再出现重启/停用 API 调用、审计隐藏重启/停用事件、演示模式忽略 RECOVERY_URL、recovery 只读语义、JSON 持久化与脱敏、进程重启后旧健康失效、后台巡检启停、源 sites.json 清单核对。

- `test/providers.test.ts`（21 个用例）覆盖 16 个供应商工厂的 ID/配置与不同 key 隔离（mock fetch，不访问网络）、`sites` 默认 16 / 空数组关闭 / 部分数组按位置导出、POST Request body 与重定向禁止、凭据头与 Connection 指定头清除、跨 origin 拒绝先于读取 key、504→429 与 HTTP-date / ms 冷却上限（固定时钟）、取消 signal、畸形 catalog、严格 cost 判定与 `__proto__` 模型 ID 的 null 原型 catalog。
- `test/provider-console.test.ts`：22 个用例，覆盖 `package.json` 的 `magpie.page.reads = ["providers:list"]`、版本 0.4.0、DOM 不再包含重启/停用控件、`ui/app.js` 只调用 `api/state` 与 `api/check`、`window.magpie.read?.("providers:list")` 接线、容错解析行为与 README 定位（供应商插件、options.sites 范围、健康页边界与未发布说明）。
- `test/read-only-probe.test.ts`（15 个用例）覆盖 healthUrl 派生、默认 DNS 选择、显式白名单、空白名单关闭、后台巡检、驱动仍 disabled 与 recovery 链路。

## 文件路径

- 插件入口与清单：`index.ts`、`package.json`、`tsconfig.json`
- 核心：`src/port-retry.ts`（更新切换端口占用重试）、`src/registry.ts`（16 历史实例）、`src/policy.ts`（恢复政策）、`src/driver.ts`（驱动安全内核）、`src/checker.ts`（SSRF 安全探针/演示探针）、`src/store.ts`（持久化/脱敏）、`src/recovery.ts`（只读 sidecar）、`src/manager.ts`、`src/server.ts`
- Magpie 页面：`page/index.html`、`page/boot.js`、`page/icon.svg`
- 本地页面 UI：`ui/index.html`、`ui/providers.js`（`providers:list` 容错解析）、`ui/app.js`、`ui/styles.css`、`ui/icon.svg`
- 测试：`test/*.test.ts`

## 已知缺口与剩余风险

- 本版 `0.4.0` **尚未发布、尚未部署到真实 Magpie，尚未做真实宿主验收**（包括 16 个 provider/auth hook 的真实 API key 登录，以及 `providers:list` 的真实返回结构）；已安装旧版服务保持原样。未来部署/重载需单独授权，本轮不操作既有监听端口。
- `providers:list` 的真实返回结构只按 Magpie bridge 约定与容错分支处理，**未在真实宿主内实测**；字段缺失时 UI 明确显示“状态未知”，不会编造。真实宿主若返回不同字段名，需要按实际结构补充解析（仍保持未知优先）。
- 真实远端控制未交付（仍 disabled）；`/api/restart` 等后端 API 只为历史兼容和测试保留，**UI 不暴露**。接入前需在目标主机验证 SSH 别名、容器/服务归属、权限与回滚。
- 只读探针默认按 DNS 可解析性启用（本机 14/16）；NAS 两个内部主机名需显式配置且在 NAS 网络内运行才可达。
- 真实连接状态（Magpie `signedIn`）与实例健康是两条独立证据；本页不推断上游 key、额度或模型可用性。
- 未连接真实 recovery sidecar；只读契约按参考实现并通过假 fetch 测试。
- 持久化为 JSON（不是 SQLite），已满足无凭据持久化要求。