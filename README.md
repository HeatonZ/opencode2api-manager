# opencode2api 单供应商 · 16 个账号（Magpie 插件）

Bun + TypeScript 的 **Magpie 插件**（当前版本 **0.6.0**）。Magpie 中**只有一个**供应商 `opencode2api`，但推荐添加 **16 个账号**，每个账号对应一个实例，可在 Magpie 分别登录、禁用/停用。16 个实例的 endpoint 和各自真实 API key 仍在插件页面「聚合供应商配置」的 16 行中集中维护，已保存的完整凭据不回显。

**账号 key 不是上游 API key**：Magpie 登录填 `实例ID:本地标识`，例如 `my-1:local`、`mir-1:local`；真实 API key 只在插件页配置。单实例账号只请求自己的实例，不跨实例路由或冷却切换，不共享 key、不转发到其他账号的实例、不执行远端重启或停用控制。

## 为什么之前只有一张账号卡片

v0.5.x 的一个聚合登录（例如旧占位 `local`）只有一个账号记录，并不会因为页面有 16 行实例配置就自动成为 16 个账号。v0.6.0 声明 `auth.single: false`、`auth.maxAccounts: 16` 和 `magpie.maxAccounts: 16`，允许在同一个 provider 下添加账号。仍须由用户逐个登录，插件不会自动创建或修改 Magpie 登录状态。

- Provider ID 始终只有 `opencode2api`，不注册 16 个 provider ID。
- 账号名推荐用短、稳定的实例 ID：`my-1`..`my-4`、`oracle-1`/`oracle-2`、`nas-1`/`nas-2`、`mir-1`..`mir-8`。
- Magpie 按 `opencode2api#<account>` 保存账号；插件按该账号自己的 `auth.key` 选实例，不依赖宿主传递 account id。
- 多个账号的模型 union 由 Magpie 自动展示；每个账号的模型发现仅访问自己的 `/models`，不用其他实例 key。
- 本页的 `providers:list` 卡片是供应商级连接摘要，不是账号数量展示。实际账号的登录/停用在 Magpie 中操作；读取失败显示“状态未知”，不编造 16 个已登录账号。

## 页面与登录怎么用

1. 在 Magpie 侧栏打开「opencode2api 供应商连接」（`page/index.html` 跳转到本地服务）。
2. 在「聚合供应商配置」为 16 个实例配置 endpoint 和各自真实 API key，按需启用/禁用，点击「保存聚合配置」。API key 输入框留空表示保留，勾选“清空 key”才会清除。
3. 在 Magpie 的 `opencode2api` 下添加账号，账号名填实例 ID；登录 key 填 `实例ID:本地标识`（例如账号 `my-1` 填 `my-1:local`）。本地标识任意非空，也接受只填实例 ID；ID 必须来自 registry，大小写和拼写须精确匹配。
4. 添加其余账号。16 个账号可分别登录/停用；停用 Magpie 账号不会重启或停止实例进程，也不会清空本页的真实凭据。本页禁用实例会使该实例账号请求失败，不自动切到其他实例。

### 从旧聚合账号迁移

先确认本页已保存各实例真实凭据。若保留旧 `local` 账号，它仍兼容 v0.5.x 的聚合模式，但**不推荐**与 16 账号混用。迁移推荐先退出旧默认账号，再逐个登录；以下是供用户自行执行的命令，插件不会执行它们：

```sh
magpie plugin logout opencode2api
printf 'my-1:local\n' | magpie plugin login opencode2api --account my-1
printf 'my-2:local\n' | magpie plugin login opencode2api --account my-2
printf 'my-3:local\n' | magpie plugin login opencode2api --account my-3
printf 'my-4:local\n' | magpie plugin login opencode2api --account my-4
printf 'oracle-1:local\n' | magpie plugin login opencode2api --account oracle-1
printf 'oracle-2:local\n' | magpie plugin login opencode2api --account oracle-2
printf 'nas-1:local\n' | magpie plugin login opencode2api --account nas-1
printf 'nas-2:local\n' | magpie plugin login opencode2api --account nas-2
printf 'mir-1:local\n' | magpie plugin login opencode2api --account mir-1
printf 'mir-2:local\n' | magpie plugin login opencode2api --account mir-2
printf 'mir-3:local\n' | magpie plugin login opencode2api --account mir-3
printf 'mir-4:local\n' | magpie plugin login opencode2api --account mir-4
printf 'mir-5:local\n' | magpie plugin login opencode2api --account mir-5
printf 'mir-6:local\n' | magpie plugin login opencode2api --account mir-6
printf 'mir-7:local\n' | magpie plugin login opencode2api --account mir-7
printf 'mir-8:local\n' | magpie plugin login opencode2api --account mir-8
```

不要把真实 API key 写入这些命令或 Magpie 登录框。无法识别的非空 key（包括拼错的实例 ID）会回退旧聚合模式，所以应检查登录 key 和账号名一致；账号名本身不会替代 key 中的实例 ID。

## 模型与传输

- **单实例账号**：`auth.loader(getAuth)` 返回该实例配置 endpoint 作为真实可路由的 `baseURL`，不使用不可解析的 `opencode2api.local` 占位域名。默认 registry 的 NAS 内部主机名仍仅在 NAS 网络可解析，用户需按实际运行网络配置 endpoint。
- **模型发现**：只查该账号实例的 `/models`，用该实例配置 key，10 秒超时，只保留免费模型（含 `big-pickle`），30 秒缓存；`refresh: true` 强制绕过缓存。配置 endpoint/key 变化后下一次发现不复用旧缓存，请求始终重新读取配置；禁用或清空 key 会拒绝请求，不接触其他实例。
- **单实例 fetch**：清除 Cookie、其他 API key、Proxy-Authorization、Connection 点名头和逐跳头，只注入对应实例的 Bearer；校验 origin 和 endpoint 路径，禁止 URL 凭据；`redirect: "error"`、`credentials: "omit"`。不跨实例重试或冷却切换；429 的 Retry-After 封顶 3600 秒，502/504 转为 429 并带 3600 秒重试头。流式成功响应直接返回。
- **旧聚合兼容**：无法识别实例 ID 的登录 key 仍用旧占位入口和 16 实例聚合发现；并发 ≤4、免费过滤/去重、缓存 30 秒，支持强制刷新。聊天按模型支持和冷却状态路由，各实例只用自己的 key；429 默认冷却 60 秒（Retry-After 封顶 3600 秒），502/504 默认 3600 秒，网络/临时 5xx 冷却 30 秒；可重放请求在响应返回前换候选，不可重放流只试一个候选。此模式仅为兼容，不是推荐的 16 账号语义。
- **配置重读**：存储按 mtime+大小重新加载，页面保存后聚合模型缓存立即失效；单账号发现按自己的 endpoint/key 检查缓存，不会混用其他账号凭据。

## 凭据保存和 API

真实配置持久化到 `data/provider-config.json`（开发检出）；经 Magpie 安装时位于插件目录外的配置根，例如 `/config/magpie/opencode2api-manager/provider-config.json`，避免更新/重装 `node_modules` 丢 key。可用 `OPENCODE2API_MANAGER_PROVIDER_STATE` 覆盖。原子写入采用临时文件 + fsync + rename，权限尽力 `0600`（POSIX chmod；Windows icacls 尽力移除继承并只授予当前用户）。演示模式配置只存内存，不读取真实凭据。

API 和页面仅返回 `hasKey` 与后 4 位 `keyHint`，不回显完整 key；凭据不写日志、错误或 manager 状态。接口均需 `X-Manager-Token`：

- `GET /api/provider-config`：脱敏 16 行配置、`persistent`、`demo`、`problems`。
- `POST /api/provider-config`：`{"configs":[{"id":"my-1","endpoint":"http://...","apiKey":"可选；空表示保留","enabled":true,"clearKey":false}]}`。任意条目非法则整体 400 不写入；拒绝未知/重复实例 ID、URL 凭据、query/fragment、非 HTTP(S) 和未知字段。
- `GET /api/state`、`POST /api/check`：只读巡检，语义不变。

## 运行

```sh
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                         # 147 pass / 0 fail（13 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun run start
```

只监听 `127.0.0.1`。会话令牌由本地服务注入 HTML，不写日志或 URL；不要分享页面 HTML。演示模式不访问网络、真实配置文件，也忽略探针和 `RECOVERY_URL`。

环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_PROVIDER_STATE`、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（仅 loopback）、`OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（逗号分隔实例 ID）。

### 更新切换时的端口重试

保留 v0.5.1 的 `src/page-service.ts` + `src/port-retry.ts` 后台重试：初始 2 次快速尝试（250ms 间隔），不再等待 15 秒卡住插件加载；只对 EADDRINUSE/Bun 端口占用进入后台，每 250ms 重试一次、最多 1200 次（约 5 分钟）。暂时占用时插件仍加载成功；最终失败仅走可选回调，其他错误立即抛出。并发页面工厂共用一个流程。始终只尝试绑定自己的 loopback 服务，不探测、不接管、不转发到未知监听者，不输出令牌或运行时细节。

### 只读健康与 recovery

健康页按 registry 的历史端点匿名 GET `/healthz`，不检查用户覆盖的 endpoint，也不验证 key/额度/模型。白名单只接受 `INSTANCE_IDS`，不接受 URL/IP；显式空白名单关闭探针，未设置时按 DNS 可解析性选择。NAS 内部主机名可能无法在当前机器解析。

`RECOVERY_URL` 仅 loopback，禁止路径/query/userinfo；非法则未连接。只读 `/status` 和 `/healthz`，无凭据/重定向，3 秒超时；`recovery.live` 恒为 false，`observed-active` 不当作 live。审计隐藏重启/停用类条目。

## 安装与交付边界

仓库：`https://github.com/HeatonZ/opencode2api-manager`，产品版本见 `package.json`（**`0.6.0`**）。**本版尚未发布、未部署，未做真实宿主验收**。没有 push/合并/部署、替换或重启已安装插件，没有修改 NAS 或 Magpie 登录状态；未来部署/重载和账号迁移需另行授权。

- `index.ts` 仍只有两个命名函数导出 `Opencode2apiManagerPage`、`Opencode2apiProvider`，无 default；页面服务后台重试保留。
- `magpie.page` 保留 `reads: ["providers:list"]`、`service: {port: 14327, option: "port"}`、keepAlive；无 `magpie.options.sites`。
- `page/index.html` → 相对 `_magpie/bridge.js` → `page/boot.js` → 本地页面 `ui/index.html` → `ui/providers.js` → `ui/app.js`。
- 旧 `opencode2api-cooldown` 注册 16 个 `opencode2api-*` provider ID，本插件只注册 `opencode2api`，ID 不冲突；需要用户自行决定是否停用旧插件。

## 安全边界

- **HTTP**：仅 loopback；校验 Host 和非 null Origin 精确同源。兼容 Magpie sandbox iframe 的 `Origin: null`，但 `/api/*` 必须带随机 `X-Manager-Token`；CORS/预检仅对 null Origin 开放，页面/静态不发 ACAO。
- **CSP/路径**：`frame-ancestors 'self' http://wails.localhost`、`img-src 'self' data:`；静态与 API 使用相对路径，未放宽 CSP/token 约束。
- **上游**：单账号仅接受其 endpoint origin/路径；旧聚合仅接受 `http://opencode2api.local` 占位 origin。拒绝 URL 凭据，清除其他凭据和逐跳头，只注入该实例 Bearer，禁止重定向和 Cookie。Magpie 账号 key 从不作为上游鉴权。
- **配置**：只认 registry 16 个 ID，endpoint HTTP(S)，拒绝 userinfo/query/fragment；补丁只接受 id/endpoint/apiKey/enabled/clearKey，错误不含秘密。
- **控制**：真实 SSH/Docker/Windows 驱动仍 `disabled`；后端 `/api/restart` 等旧接口保留但 UI 不暴露/不调用，真实模式返回 `409 driver_unavailable`。Magpie 禁用账号不是远端停机。

## 测试

`bun test`：**147 pass / 0 fail**（13 个测试文件）；`bun run typecheck`：`tsc --noEmit` 通过。

- `test/accounts.test.ts`：协议合法/非法、16 个账号 loader/独立 models、endpoint 与 key 隔离、缓存/刷新/配置变化、header 清理/Bearer、origin/路径校验、429 cap/502/504、错误脱敏、禁用/无 key 拒绝、旧聚合回退。
- `test/providers.test.ts`：唯一 provider/入口导出、配置持久化脱敏和原子拒绝、旧聚合发现/路由/冷却、API token 门槛。
- `test/provider-console.test.ts`：16 行配置渲染/保存、账号说明/迁移、供应商级 providers:list 容错、凭据不进 DOM、版本断言。
- `test/page-service.test.ts` 与其他既有测试：后台端口重试、并发启动、HTTP/CORS/CSP、只读白名单探针、演示模式、recovery、持久化等。

## 已知缺口与剩余风险

- 多账号卡片显示、分别登录/停用及 union 模型仍需真实 Magpie 宿主验收；这里只验证 hooks 契约和本地测试，没有宣称已部署。
- 登录 key 拼错会进入不推荐的旧聚合兼容路径；不要把真实凭据填进 Magpie，按实例 ID 核对。
- 单账号不会跨实例容灾；实例失败时由用户在 Magpie 选择另一个已登录账号。旧聚合仍依赖最近的 30 秒模型支持缓存，未命中可能多一次重试，不做额度/延迟加权或同名模型参数合并。
- 配置 endpoint 变更后 loader baseURL 需要宿主重新加载；旧 origin/路径的请求会拒绝而不会带 key 发到旧实例。
- 健康页只代表历史登记端点，不代表覆盖 endpoint 或账号可用；真实 key 需用户自行配置，仓库不含真实凭据。
- 本地明文 JSON 依赖文件权限；Windows ACL 加固不能保证所有文件系统只允许当前用户，建议使用受限目录或磁盘加密。
- 页面/API 原样显示 endpoint；不要在路径/子域名嵌入秘密（userinfo/query/fragment 已拒绝）。仅支持 API key 实例，OAuth 不在范围内。
