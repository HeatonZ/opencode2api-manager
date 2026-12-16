# opencode2api 聚合供应商（Magpie 插件）

Bun + TypeScript 的 **Magpie 插件**（当前版本 **0.5.1**）。Magpie 中**只有一个**供应商 `opencode2api`；原来的 **16 个** opencode2api 实例的 endpoint 和各自的 API key 都在插件页面的「聚合供应商配置」里集中维护。插件按请求里的模型路由到对应实例，每个实例只用自己的 key；实例 429/502/504 或网络失败时自动换下一个可用实例。**不共享 key、不把请求转发到其他实例、不执行任何远端重启或停用控制**。

## 它做什么

- **一个供应商**：`index.ts` 命名导出 `Opencode2apiManagerPage`（页面服务）和 `Opencode2apiProvider`（唯一供应商工厂），不导出 `default`。`Opencode2apiProvider` 返回 `config`、`auth`、`provider.models` 三个 hooks，provider id / 名称都是 `opencode2api`。
- **16 个实例集中配置**：插件页面的「聚合供应商配置」区域有 16 行，每行可改 endpoint、填/换/清空 API key、启用或禁用。保存后立即生效，后端同时失效模型缓存。
- **按模型路由**：模型发现并发查询所有 enabled 且有 key 的实例，只保留免费模型（含 `big-pickle`），按模型 ID 去重并缓存 30 秒；聊天请求按请求体里的 `model` 选支持该模型的实例，优先未冷却、最近成功更早的实例。若已知支持该模型的实例都失败，会继续按顺序尝试其他 enabled 实例（每个实例仍只用它自己的 key）；请求体为不可重放的流时只尝试第一个候选，不重试，也不会把未收到请求的实例标成冷却。
- **冷却与切换**：429 按 `Retry-After`（秒数/HTTP-date，封顶 3600 秒，缺失默认 60 秒）冷却；502/504 默认冷却 3600 秒；网络错误和临时 5xx 冷却 30 秒。只在还没返回响应前换下一个实例重试；流式响应一旦返回不再重试。全部不可用时返回 429 并带封顶的 `retry-after`。
- **Magpie 登录 key 只是本地占位**：在 Magpie 的 `opencode2api` 供应商登录界面填任意非空“本地访问 key”即可（例如 `local`）。这个 key 只用于让 Magpie 认为已登录，绝不会发往任何上游；真正发往 16 个实例的 Bearer 始终取自插件配置里对应实例的 key。
- **配置重读**：每次读取/请求前按文件 mtime+大小检测变化，页面保存后同一进程立即失效模型缓存；若页面服务和供应商 hooks 分属不同进程/模块实例，下一次读取会从文件重新加载，不会静默使用旧配置。
- **凭据保存**：真实模式持久化到插件配置数据文件（开发检出为 `data/provider-config.json`；经 Magpie 安装时放在插件目录外的 Magpie 配置根下，例如 `/config/magpie/opencode2api-manager/provider-config.json`，避免更新/重装 `node_modules` 时丢 key；可用 `OPENCODE2API_MANAGER_PROVIDER_STATE` 覆盖路径）。文件权限尽力设为 `0600`（POSIX 用 chmod，Windows 尽力用 icacls 移除继承并只授予当前用户；权限加固失败时不阻断保存，但会在已知缺口里说明）。目录不存在会创建；写入走临时文件 + fsync + rename。API 与页面只返回脱敏视图（`hasKey` + 后 4 位 `keyHint`），不回显完整 key；key 不写入日志、错误文本或 manager 状态。演示模式下配置只在内存里，不读取真实配置文件。
- **旧插件关系**：旧 `opencode2api-cooldown` 插件注册的是 16 个 `opencode2api-*` provider ID，本插件只注册一个 `opencode2api`，ID 不冲突，可保留也可按需禁用。本插件已包含同样的免费模型过滤和 429/502/504 冷却处理，切到本插件后行为一致。
- **页面只读部分**：保留实例分组、只读 `/healthz` 巡检、recovery sidecar 只读状态、审计（隐藏重启/停用事件）。不保存任何重启/停用/自动重启控件；后端 `/api/restart` 等旧 API 仍在但 UI 不调用，真实驱动仍是 `disabled`，`/api/restart` 返回 `409 driver_unavailable`。`providers:list` 仍用于显示 Magpie 里 `opencode2api` 的连接状态，缺失时显示“状态未知”，不编造。

## 页面与配置怎么用

1. 在 Magpie 侧栏打开「opencode2api 供应商连接」页面（`page/index.html` 会跳转到本地服务）。
2. 在「聚合供应商配置」里为 16 个实例填写 endpoint 和各自的 API key，按需勾选启用/禁用或清空已保存的 key，点「保存聚合配置」。
3. 在 Magpie 的供应商设置里只配置 `opencode2api` 一个供应商：登录 key 填任意非空值即可；模型列表来自 16 个实例的免费模型合并。
4. 页面不会显示已保存的完整 key；输入框留空表示保留原 key。清空 key 需勾选“清空 key”。

### 接口（均需 `X-Manager-Token`）

- `GET /api/provider-config`：返回脱敏的 16 条配置、`persistent`、`demo`、`problems`。
- `POST /api/provider-config`：body `{ "configs": [{ "id": "my-1", "endpoint": "http://...", "apiKey": "可选；空表示保留", "enabled": true, "clearKey": false }] }`。任意一条非法则整体 400 不写入；不接受未知实例 ID、重复 ID、URL 凭据、query/fragment、非 HTTP(S) 协议或未知字段。
- `GET /api/state`、`POST /api/check`：原有只读巡检与检查接口，语义不变。

`package.json` 的 `magpie.page` 声明 `"reads": ["providers:list"]` 和 `"service": {"port": 14327, "option": "port"}`；无 `magpie.options.sites` 供应商配置，16 个实例全部在插件页面配置。

## 运行

```sh
cd F:\code\opencode2api-instance-manager
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                         # 128 pass / 0 fail（12 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun run start # 显式启用只读探针
```

- 只监听 `127.0.0.1`。会话令牌在打开页面时由本地服务注入 HTML，**不会写入日志或 URL**；不要分享页面 HTML。
- `bun run demo` 使用内存配置与模拟数据，页面顶部明确标注“演示模式”；演示模式不读取真实 `provider-config.json`、不访问网络，也忽略探针与 `RECOVERY_URL`。
- 环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（巡检状态 JSON，默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_PROVIDER_STATE`（16 个实例的 endpoint/key 配置；默认开发检出为 `data/provider-config.json`，Magpie 安装环境在配置根 `opencode2api-manager/provider-config.json`）、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（仅 loopback）、`OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（逗号分隔实例 ID）。

### 更新切换时的端口重试

Magpie 更新插件时，新进程可能早于旧进程释放 `14327`。页面工厂（`src/page-service.ts` + `src/port-retry.ts`）现在这样处理：

- 初始只做 2 次快速尝试（间隔 250ms），避免把 Magpie 插件加载卡满 15 秒。
- 仅对 `EADDRINUSE` 及 Bun 的 `Is port ... in use?` / `address already in use` 文案进入后台重试：每 250ms 一次，最多 1200 次（约 5 分钟）。端口一空就启动页面服务，Magpie 的页面代理下一次轮询（每 30 秒）即可连上。
- 端口暂时占用时**插件本身仍加载成功**，不再被标记 failed；后台最终仍失败只走可选回调，不把错误抛给 Magpie。其他错误（非法端口、权限不足等）仍立即失败并抛出原始错误。
- 并发页面工厂共享同一个启动/后台重试流程，不会重复绑定。

重试期间始终只尝试绑定自己的本地服务（`127.0.0.1`），**不探测、不接管、不转发到任何未知监听者**；不输出监听地址、令牌或运行时细节。

### 只读健康探针

- 健康判据是匿名 `GET <registry endpoint host>/healthz`，只证明进程 HTTP 可达，不代表 key、额度或模型可用。
- 白名单只能是 `INSTANCE_IDS` 里的实例 ID，服务端解析为 registry 固定 `healthUrl`，不接受 URL/主机名/IP；显式空白名单关闭探针。
- 未设置白名单时按 DNS 可解析性选择（本机 14/16；nas-1/nas-2 的内部主机名仅 NAS 网络内可解析）。
- 健康页始终按 `src/registry.ts` 的**历史登记端点**探测，**不检查、不验证、不探测**玩家在「聚合供应商配置」里覆盖后的 endpoint；页面健康状态只代表历史登记端点结果。

### recovery sidecar（默认未连接）

`RECOVERY_URL` 必须是 loopback（`127.0.0.1` / `localhost` / `[::1]`）且不能带路径/query/userinfo；非法时退回未连接。只读 `GET /status` 与 `GET /healthz`，无凭据、无重定向、3 秒超时；`recovery.live` 恒为 `false`，`observed-active` 只作为只读下界展示，不当作 live。

## 安装到 Magpie

仓库：`https://github.com/HeatonZ/opencode2api-manager`，产品版本见 `package.json`（**`0.5.0`**）。**本版尚未发布**，未部署、未替换、未重启已安装插件，也未修改 Magpie/NAS 配置。

- `package.json`：`type: "module"`、`main`/`exports` 指向 `index.ts`；`magpie.page` 与 `magpie.options` 保留页面服务端口。
- `page/index.html` → `_magpie/bridge.js` → `page/boot.js`；`boot.js` 读取 `window.magpie.ready` / `options.get()` / `window.magpie.service` 跳到本地服务页面。
- `index.ts`：不导出 `default`；命名导出页面工厂与唯一供应商工厂，避免 Magpie 的 `default.server` 分支只加载一个函数。页面服务通过 `src/port-retry.ts` 启动；供应商由 `src/providers.ts`、`src/aggregate-provider.ts`、`src/provider-config.ts` 实现。
- 本地页面：`ui/index.html` → `ui/providers.js` → `ui/app.js`。

## 安全边界

- **HTTP**：仅监听 `127.0.0.1`；校验 Host；非 null Origin 必须与请求 Host/URL 精确同源。为兼容 Magpie 的 `sandbox="allow-scripts"` iframe（`Origin: null`），页面/静态导航允许 `Sec-Fetch-Site: cross-site`，但 `/api/*` 必须带每进程随机 `X-Manager-Token`；CORS/预检只对 `Origin: null` 开放，页面与静态资源绝不发 ACAO。
- **CSP**：`frame-ancestors 'self' http://wails.localhost`，`img-src 'self' data:`；页面静态与 API 全部相对路径。
- **上游请求**：只接受占位 origin `http://opencode2api.local`，重写到实例 endpoint 前拒绝 URL 凭据；清除 Cookie、其他 API key、Proxy-Authorization、`Connection` 点名头与逐跳头，只注入该实例自己的 `Bearer`；`redirect: "error"`、`credentials: "omit"`。不使用 Magpie 登录 key 作上游鉴权，不把任何实例 key 泄露到响应、日志或错误。
- **配置校验**：只接受 registry 的 16 个实例 ID；endpoint 必须是 HTTP(S)，禁止 URL userinfo、query、fragment；配置补丁只接受 `id`/`endpoint`/`apiKey`/`enabled`/`clearKey`，拒绝未知字段（包括任何额外 key/token）；错误信息不包含 key 或带凭据 URL。
- **持久化**：`provider-config.json` 值包含 16 个实例 key，路径可覆盖，权限尽力 `0600`；API 只返回 `hasKey` 与后 4 位提示。巡检状态 JSON 不含凭据，错误/审计文本脱敏（Bearer、`sk-`、token/secret/password/key、URL 凭据等）。
- **控制边界**：真实 SSH/Docker/Windows 驱动仍 `disabled`；`/api/restart` 在真实模式返回 `409 driver_unavailable`，UI 不暴露任何重启/停用操作。

## 测试

`bun test`：**128 pass / 0 fail**（12 个测试文件）。

`bun run typecheck`：`tsc --noEmit` 通过。

- `test/providers.test.ts`：单供应商导出/配置/鉴权；配置存取、脱敏、保留/清空 key、原子拒绝、URL 校验、0600 权限（非 Windows）；模型发现并发失败容忍、免费过滤、去重与缓存；按模型路由到正确的实例与独立 key、Magpie 占位 key 不外发、跨 origin 与凭据拒绝、429 冷却重试/封顶、502/504 转换、流式不重试；GET/POST `/api/provider-config` 的令牌门槛、脱敏与保存校验。
- `test/provider-console.test.ts`：页面包含 `provider-config-section`/16 行配置渲染/保存接线；`providers:list` 容错解析只认单个 `opencode2api`；外部 provider 不混计；凭据不进入 DOM/可访问标签；README 与版本断言。
- `test/page-service.test.ts`：端口空闲立即启动；EADDRINUSE 不抛给 Magpie、后台重试直到成功；永久占用只经回调报告一次；非端口错误仍抛出；并发页面工厂共享启动与后台重试。
- 其他测试覆盖端口重试、分类恢复政策、SSRF 白名单探针、HTTP 安全/CORS/CSP、演示模式、recovery 只读语义、持久化脱敏等既有行为。

## 已知缺口与剩余风险

- 本版 `0.5.1` 修复 v0.5.0 在 NAS 更新时被 `14327` 短暂占用卡死的问题：v0.5.0 于 2026-12-16 13:17:24 UTC 在 NAS 上 15 秒重试耗尽后被 Magpie 标记 failed，随后端口空闲但插件页面服务未再启动。v0.5.1 在端口占用时先让插件加载成功，再后台重试约 5 分钟。本版尚未安装/部署到真实 Magpie，未做真实宿主验收（单供应商登录、16 实例配置保存、真实模型发现与路由、429 冷却切换）；已安装的 v0.5.0/v0.4.0/v0.3.x 保持原样。未来部署/重载需单独授权。
- 模型路由依赖最近一次 30 秒缓存的支持实例集合；未命中模型或缓存过期时会按实例顺序尝试，可能需要多一次失败重试。
- 不支持跨实例合并同名模型的不同参数或按额度/延迟做精细加权；只做了“支持该模型的实例优先、未冷却优先、最近成功更早优先”。
- 健康页不探测页面里覆盖后的 endpoint；真实实例 key 和配置需要用户自己在插件页面填写，未在仓库包含任何真实 key。
- 仅支持 API key 的 opencode2api 实例；旧的 OAuth/其他鉴权形态不在本插件范围内。
- `provider-config.json` 是本地明文 JSON（依赖本机文件权限保护）；Windows 上 chmod 不生效，插件会尽力用 icacls 收紧，但无法保证在所有文件系统/权限模型下都只允许当前用户读取；如需更强隔离请使用系统磁盘加密或严格的用户目录 ACL。
- 页面/API 会原样显示 endpoint URL；不要把 token 等秘密塞进 endpoint 的路径或子域名（URL 凭据、query、fragment 已被拒绝）。
