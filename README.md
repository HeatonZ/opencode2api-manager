# opencode2api 实例管理（Magpie 本地页面插件）

Bun + TypeScript 的 **Magpie 本地页面插件**（当前版本 **0.2.0**）：16 个历史实例清单（按主机分组）、巡检、白名单只读健康探针、故障计数、明确确认的手动重启、全局/逐实例自动重启开关、审计日志、recovery sidecar 只读状态，以及现有供应商插件的独立只读信息。

**交付状态（不能宣称需求已全部完成）**：

- **已安装 v0.1.1 服务保持原样，本轮 v0.2.0 未部署**：已安装版本以本次用户说明为准，本轮未检查或操作其运行环境。没有部署、替换、停止或重启任何现有实例或插件服务，没有安装软件或修改 Magpie/NAS 配置。历史 README 中 v0.1.0 和端口占用记录仅属于既往记录，不是本轮运行状态实测。
- **验证边界**：本地自动化测试和既往在本地隔离/代理中模拟浏览器 sandbox iframe 的验证，**不等同于真实 Magpie 宿主验收**。真实宿主验收需在独立环境加载 `0.2.0`，确认真实 Wails 窗口、sandbox 页面、令牌、相对路径、CORS 与既有实例操作。
- **真实远端驱动仍 disabled**：`src/driver.ts` 本轮**未修改**；真实 SSH/Docker/Windows 服务驱动被有意禁用，当前只有配置校验与固定 argv 构建内核，不执行远端重启。手动与自动重启仍只在演示模式模拟；**本版本没有交付、也没有启用任何真实远端重启能力**。
- **只读健康探针已接线，但白名单默认空 ⇒ 仍默认未连接**：真实模式只在 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（或 `StartOptions.probeAllowIds`）给出**实例 ID** 时才启用 `HttpProbe`；白名单为空时仍然是 `UnconnectedProbe`，所有实例显示“未检查”，不发起任何网络探测，也不编造健康。探针只发 `GET`、无凭据、无重定向、有超时、读有界正文，且**永远不触发重启**（驱动仍 disabled）。recovery sidecar 同样默认未连接。
- 本交付物不是需求全部完成的 Magpie 插件，不能宣称全交付。

**不是供应商插件**：不接管或修改供应商 ID，不改原 `opencode2api` 供应商插件，不改 recovery sidecar，不包含任何密钥或历史凭据。

## 运行

```sh
cd F:\code\opencode2api-instance-manager
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                          # 66 pass / 0 fail（8 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/（默认仍未连接）
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun run start # 显式启用只读探针
```

- 只监听 `127.0.0.1`。会话令牌在打开页面时由本地服务注入 HTML，**不会写入日志或 URL**；不要分享页面 HTML。
- `bun run demo` 使用内存状态，不访问网络，页面顶部明确标注“演示模式”，检查与重启均为模拟数据。演示模式**忽略** `OPENCODE2API_MANAGER_PROBE_ALLOWLIST` 与 `RECOVERY_URL`，不会因为设置了它们而去探测。
- `bun run start` 默认**未连接、未检查**：所有实例显示“未检查”，远端控制按钮禁用，真实探针与远端驱动保持禁用/未连接，不编造健康。
- 可用环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（真实模式持久化 JSON 路径，默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（必须是本机 loopback，如 `http://127.0.0.1:8090`）、`OPENCODE2API_MANAGER_PROBE_ALLOWLIST`（逗号分隔的**实例 ID**，默认空）。
- `bun test` 与 `bun run typecheck` 在 `0.2.0` 的隔离 worktree（分支 `feat/read-only-probe`）验证；不要把测试令牌或探针写入仓库。

### 只读健康探针的启用方式（默认空）

```sh
# 只对登记过的实例 ID 开放只读 GET /v1/models；不是 URL 列表。
OPENCODE2API_MANAGER_PROBE_ALLOWLIST=my-1,my-2 bun src/server.ts
```

- 取值只能是 `INSTANCE_IDS` 里的**实例 ID**（`my-1..4`、`oracle-1..2`、`nas-1..2`、`mir-1..8`）。服务端用 `getInstance(id)` 把它解析成 `REGISTRY` 里固定的 `probeUrl`；**不接受任何 URL 或主机名**，因此 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST=http://169.254.169.254/...` 这类输入只会被丢弃（等价于白名单为空 → 仍用 `UnconnectedProbe`）。
- 白名单为空（默认、或全部条目都不是已知实例 ID）时：探针是 `UnconnectedProbe`，`connected=false`，实例保持“未检查”，**一个请求都不会发出**。
- 白名单非空时：探针是 `HttpProbe({ allowedUrls: <解析出的 probeUrl>, timeoutMs: <probeTimeoutMs> })`。`checkAll()` 仍会遍历 16 个实例，但不在白名单里的实例直接被判为 `unchecked` / `probe_url_not_allowed`，不会发请求。后台巡检在演示模式，或真实模式 `probe.connected` 为真时启动，`stop()` 后停止。
- 探针请求只发 `GET`，不带任何 `Authorization`/key/cookie 凭据，`redirect: "error"`，有超时（默认 5000ms，可用 `StartOptions.probeTimeoutMs` 覆盖），非 2xx 正文最多读 2048 字节后取消。
- 启用探针**不等于**允许重启：真实远端驱动仍未启用，`/api/restart` 仍返回 `409 driver_unavailable`，`controlAvailable` 仍为 `false`。页面 banner 会变成「真实模式：只读健康探针已启用（仅白名单实例）；远端控制驱动未启用，不会自动重启或修改任何服务。」

### recovery sidecar 的启用方式（默认未连接）

```sh
RECOVERY_URL=http://127.0.0.1:8090 bun src/server.ts
```

- `RECOVERY_URL` 必须是 **loopback**（`127.0.0.1` / `localhost` / `[::1]`）且不能带路径、query、userinfo；非 loopback 或格式非法时**启动不报错**，只是退回未连接状态（`recovery.state = "unconnected"`）。不可达时 `state = "unreachable"`，`/api/state` 仍返回 200。
- 只读 `GET /status` 与 `GET /healthz`，无凭据、无重定向、3 秒超时；页面与 `/api/state` 里的 `recovery.live` **恒为 `false`**，`observed-active` 只体现在 `state`/`observedActive`，绝不当作 live `restingUntil`。

## 安装到 Magpie

仓库：`https://github.com/HeatonZ/opencode2api-manager`。仓库产品版本见 `package.json`（**`0.2.0`**）；按本次用户说明，已安装插件为 **`0.1.1`**，本轮未触碰该服务。本版经独立复审后合并发布，**未部署、未替换、未重启已安装插件**，也未修改 Magpie/NAS 配置。

已安装版本曾通过 `github:HeatonZ/opencode2api-manager` 安装，本机 Magpie 位于 `F:\soft\magpie\magpie.exe`，插件页签在 Magpie 侧栏「opencode2api 管理」。仓库按真实页面插件示例接线：

- `package.json`：`type: "module"`、`main`/`exports` 指向 `index.ts`；`magpie.name`、`magpie.summary`、`magpie.page`（`file: page/index.html`、`icon: page/icon.svg`、`service: {port: 14327, option: "port"}`、`keepAlive: true`）、`magpie.options`。
- `page/index.html`：先加载 `_magpie/bridge.js`，再加载 `page/boot.js`。
- `page/boot.js`：读取 `window.magpie.ready`（`lang`/`dark`）、`window.magpie.options.get()`（`port`）和 `window.magpie.service`，跳转到本地服务页面。
- `index.ts`：导出与示例一致的插件工厂签名，并 `export default { id, server }`；`server` 在 Magpie 调用时启动 `src/server.ts` 的本地服务。未注册 provider/auth/config hook。
- `0.2.0` 不改变插件清单/服务接线（`package.json` 的 `magpie` 段、`index.ts`、`page/*` 未变）；新增只有只读探针的白名单接线（`src/server.ts`）、banner 文案（`src/manager.ts`）、版本号、本 README 与 `test/read-only-probe.test.ts`。真实宿主验收仍未完成。

## 安全与恢复政策

- **HTTP 安全**：仅监听 `127.0.0.1`；校验 Host；**非 null Origin 必须与请求 Host/URL 精确同源**，不接受别的 loopback 别名混用。为兼容 Magpie 页面插件的 `sandbox="allow-scripts"` iframe（不透明源，`Origin: null`），页面/静态导航允许 `Sec-Fetch-Site: cross-site`，但 API 仍必须带每进程随机 `X-Manager-Token`。API 的 CORS/预检**只对 `Origin: null` 开放**（含错误响应的 ACAO `null` + `Vary: Origin`），页面 HTML 与静态资源**绝不发 ACAO**，不向任何非 null 来源发跨域许可；预检只允许 `GET`/`POST` 与 `X-Manager-Token`、`Content-Type`。POST 必须是**严格 `application/json` media type**（essence 精确匹配，拒绝 `text/plain; application/json`、`application/jsonp` 等子串/后缀类型及无效参数），加字段白名单与请求体大小限制。
- **CSP 与页面路径**：CSP 的 `frame-ancestors` 精确限定为 `'self' http://wails.localhost`（已安装 Magpie 的 Wails 二进制使用 `http://wails.localhost`，未使用 `wails://localhost`；不泛化 loopback 或通配符）。页面静态资源与 API 调用全部使用**相对路径**（`icon.svg`/`styles.css`/`app.js`、`api/...`），确保 sandbox iframe/本地服务挂载路径下仍指向同一本地服务；不把 HTML/静态资源暴露为可跨域读取的 CORS 响应。
- **SSRF**：真实探针只接受**白名单内的精确 URL**，且白名单只能由**实例 ID** 解析而来——`OPENCODE2API_MANAGER_PROBE_ALLOWLIST` / `StartOptions.probeAllowIds` 里出现任何非 `INSTANCE_IDS` 的字符串（包括 `http://169.254.169.254/...` 这类 URL）都被 `getInstance()` 判为未知并丢弃，解析结果永远是 `REGISTRY` 里固定的 `probeUrl`；探针请求无凭据，拒绝 query、userinfo、非 http(s)、重定向。**白名单默认空**，因此默认仍不发起任何网络探测。
- **只读探针不授权任何写操作**：`HttpProbe` 只做 `GET`，不携带 key/token/cookie；启用探针后 `/api/restart` 仍返回 `409 driver_unavailable`，`controlAvailable` 全部 `false`，自动重启仍需要 `globalAutoRestart` + 逐实例开关 + 可用驱动（驱动仍被禁用）。
- **自动重启**：默认全局关闭、逐实例关闭。只有**连续 3 次**可重试 `transport`/`5xx` 才触发；`401/403/429/配额` 不触发并打断连击；健康恢复清零；开关变化清零连击；并发按实例互斥；超时中止并退避；指数退避；时间窗口内重启上限；人工停用不复活；重启后冷却等待再检测。手动重启同样有上限、冷却、互斥和超时保护，并要求输入实例 ID 明确确认。
- **持久化**：本地 JSON 原子写入（临时文件 + rename），保存开关、人工停用、重启预算与审计；**进程重启后保留开关/停用/重启预算，但旧健康、失败连击与最近检查时间失效为未检查**，避免拿旧状态触发恢复。审计与错误文本会脱敏（Bearer、`sk-`、token/secret/password/key、URL 凭据等）。
- **远端驱动**：真实 SSH/Docker/Windows 执行因无法证实已登记别名、容器/服务归属与远程命令，**明确禁用（disabled）**。仅提供 `RemoteDriver` 可注入接口、`DisabledRemoteDriver`、演示用 `DemoRemoteDriver`、以及配置校验与固定 argv 构建内核（`ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -- <alias> docker restart <id>` 或 `sc.exe stop/start`；不使用 shell 拼接）。`mir` 的 Windows 服务在归属未验证时拒绝自动重启。没有伪装已实测。
- **recovery sidecar**：只读 GET `/status` 与 `/healthz`，默认未连接；只接受 loopback base URL；保留 sidecar 的 `state` 与 disclaimer，但本页始终 `live: false`，绝不把 `observed-active` 伪装成 live restingUntil 全量地图。
- **历史身份**：my-1..4、oracle-1..2、nas-1..2、mir-1..8，地址来自历史 `sites.json`（已逐项核对 16 项与源文件 `C:/Users/Windows11/Documents/Alma/2026-12-08/magpie-429-cooldown-workaround/outputs/opencode2api-magpie-plugin/sites.json` 一致）仅作身份标注；历史登记不代表今日健康。

## 16 个探针地址实测（2026-12-16，只读、无凭据）

方法与边界：对 `src/registry.ts` 的 16 个 `probeUrl`（`GET /v1/models`，**不带任何 key/凭据**）逐个执行 `curl -s -m 4 -o /dev/null -w '%{http_code}'`，不写文件、不改任何配置、不重启任何实例。**历史登记 ≠ 今日可达**，下表把两者分开写。

| 实例 | 分组 | probeUrl（历史登记） | 今日实测 | 说明 |
| --- | --- | --- | --- | --- |
| my-1 | my | `http://175.178.171.111:8080/v1/models` | 401 | 可达，需认证 |
| my-2 | my | `http://175.178.171.111:3003/v1/models` | 401 | 可达，需认证 |
| my-3 | my | `http://175.178.171.111:3004/v1/models` | 401 | 可达，需认证 |
| my-4 | my | `http://175.178.171.111:3005/v1/models` | 401 | 可达，需认证 |
| oracle-1 | oracle | `http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7013/v1/models` | 401 | IPv6 可达，需认证 |
| oracle-2 | oracle | `http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7014/v1/models` | 401 | IPv6 可达，需认证 |
| nas-1 | nas | `http://opencode2api:8080/v1/models` | 无响应（`curl: (6) Could not resolve host`） | 本机 DNS 无法解析，NAS 网络内情况未实测 |
| nas-2 | nas | `http://opencode2api-2:8080/v1/models` | 无响应（`curl: (6) Could not resolve host`） | 同上 |
| mir-1 | mir | `http://106.52.91.165:9001/v1/models` | 401 | 可达，需认证 |
| mir-2 | mir | `http://106.52.91.165:9002/v1/models` | 401 | 可达，需认证 |
| mir-3 | mir | `http://106.52.91.165:9003/v1/models` | 401 | 可达，需认证 |
| mir-4 | mir | `http://106.52.91.165:9004/v1/models` | 401 | 可达，需认证 |
| mir-5 | mir | `http://106.52.91.165:9005/v1/models` | 401 | 可达，需认证 |
| mir-6 | mir | `http://106.52.91.165:9006/v1/models` | 401 | 可达，需认证 |
| mir-7 | mir | `http://106.52.91.165:9007/v1/models` | 401 | 可达，需认证 |
| mir-8 | mir | `http://106.52.91.165:9008/v1/models` | 401 | 可达，需认证 |

结论与解读：

- **14/16 地址今日可达**：`my-*`、`oracle-*`、`mir-*` 全部返回 `401`。`401` 只说明“TCP/HTTP 链路通，但无凭据被拒绝”，**不等于健康**：面板会把它归为 `auth` 失败类（**不可重试**，不会累加连击、不会触发自动重启）。
- **2/16 不可达**：`nas-1`/`nas-2` 的 `opencode2api`/`opencode2api-2` 是 NAS 上的 Docker 内部主机名，在开发机（及本插件所在的 Windows 主机）无法解析；要实测它们在 NAS 网络内部重测，本轮不碰 NAS 配置，照实记录为不可达。
- 指定 curl 命令对 `oracle-*` IPv6 URL 返回 `401`，而非预期的 transport 失败。本轮未单独验证出口、代理或 NAS 内部网络，不能据此断言 IPv6 直连路径。
- 本轮**没有**把这 14 个可达地址自动纳入白名单：白名单默认空，是否启用、启用哪几个由使用者通过 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST` 显式设置。
- 没做任何写操作：无重启、无部署、无安装、无 Magpie/NAS 配置变更、无凭据输出。

## 既往浏览器验证记录（本地隔离/代理模拟，不等同真实宿主验收）

- 下列记录仅用于本地页面/HTTP 行为的模拟验证，**不是**真实 Magpie 宿主验收；这些记录来自既往本地验证；本轮 `0.2.0` 未部署，不能把它们当作桌面修复已验收。
- `0.2.0` 只改了探针白名单接线、banner 文案、版本号、README 与新增测试，页面 UI 未变；探针白名单与 recovery 链路的行为由自动化测试覆盖（见「测试」）。
- 下列“真实模式”记录描述的是**默认未连接**状态；设置 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST` 后 banner 会改为「只读健康探针已启用（仅白名单实例）」，但远端驱动仍然禁用。
- 演示模式：16 行实例、4 个主机分组；点击“检查全部”后 12 健康 / 4 异常（明确标注“演示数据”）；recovery 卡片显示未连接且说明 observed-active 非 live；手动重启弹窗需输入 `my-1` 确认，确认后审计出现 `restart_simulated`；390px 移动视口无横向溢出。
- 真实模式：16 实例全部“未检查”，健康 0、异常 0；所有重启按钮为“重启（未启用）”且禁用；recovery 未连接；检查不会编造健康。
- 既往验证用临时服务已停止并清理；本轮未启动、停止、重启或修改任何现有生产/NAS/Magpie 服务或配置。

## 测试

`bun test`：**66 pass / 0 fail**（`test/` 下 8 个文件）。

`bun run typecheck`：`tsc --noEmit` 通过。

覆盖：分类与恢复政策（阈值、非重试、健康清零、互斥、超时、退避、上限、停用、mir 拒绝）、配置/argv 安全校验、SSRF 白名单与真实 HttpProbe 有界正文读取/quota 分类、HTTP 令牌/精确同源 Origin/CSRF/严格 JSON media type/异常响应 CORS、sandbox `Origin: null` 预检与令牌 gating、HTML/静态资源不发 ACAO、CSP `frame-ancestors` 精确来源、UI 相对静态/API 路径、演示模式忽略 RECOVERY_URL 且不调用 fetch、真实模式未检查、演示模式标识、recovery 只读语义、JSON 持久化与脱敏、进程重启后旧健康失效、后台巡检启停、手动重启上限、源 sites.json 清单核对。

`0.2.0` 新增 `test/read-only-probe.test.ts`（12 个用例）：白名单默认空 ⇒ `UnconnectedProbe` 且零请求；只放行 `my-1` 时只 fetch `my-1` 的 `probeUrl`、其余实例为 `unchecked`/`probe_url_not_allowed`；未知 ID 与 URL 形态输入（含 `http://169.254.169.254/...`）只被丢弃、绝不 fetch；env 解析与“显式 `StartOptions` 覆盖 env”；`probeTimeoutMs` 超时归为 `transport`；后台巡检只在启用后运行且 `stop()` 后停（未启用时零请求）；探针启用后 `/api/restart` 仍 `409 driver_unavailable`、`controlAvailable` 全 `false`；真实 loopback 假 sidecar 的 `RECOVERY_URL` 链路（`connected=true`、`observedActive=true`、`live=false`、只发 GET `/status` 与 `/healthz`）；非 loopback / 不可达 recovery 均不抛异常。

## 文件路径

- 插件入口与清单：`index.ts`、`package.json`、`tsconfig.json`
- 核心：`src/registry.ts`（16 历史实例）、`src/policy.ts`（恢复政策）、`src/driver.ts`（驱动安全内核）、`src/checker.ts`（SSRF 安全探针/演示探针）、`src/store.ts`（持久化/脱敏）、`src/recovery.ts`（只读 sidecar）、`src/manager.ts`、`src/server.ts`
- Magpie 页面：`page/index.html`、`page/boot.js`、`page/icon.svg`
- 本地页面 UI：`ui/index.html`、`ui/app.js`、`ui/styles.css`、`ui/icon.svg`
- 测试：`test/*.test.ts`

## 已知缺口与剩余风险

- 本版 `0.2.0` **尚未部署到真实 Magpie，尚未做真实宿主验收**；已安装 v0.1.1 服务保持原样。未来部署/重载需单独授权，本轮不操作既有监听端口。
- 真实远端重启执行未交付（仍 disabled）；接入前需在目标主机验证 SSH 别名、容器/服务归属、权限与回滚。**`0.2.0` 仍没有交付真实远端驱动**，本版只交付“白名单只读健康探针”。
- 只读健康探针已接线，但**默认白名单为空 ⇒ 默认仍未连接**，使用者必须显式设置 `OPENCODE2API_MANAGER_PROBE_ALLOWLIST` 才会发起探测。
- 今日 16 地址实测：14 个可达但全部返回 `401`（无凭据被拒，属 `auth`，不可重试）；`nas-1`/`nas-2` 的 Docker 内部主机名在本机无法解析。要让 `nas-*` 可用需在 NAS 所在网络内部署/运行，本轮未做也未验证。
- `0.2.0` 的白名单探针行为只由自动化测试（假 fetch / 假 sidecar）验证，未在真实 Magpie 宿主内验证；本轮不对已安装 v0.1.1 的验收状态作判断。
- 未连接真实 recovery sidecar；只读契约按参考实现并通过假 fetch 测试。
- 持久化为 JSON（不是 SQLite），已满足无凭据持久化要求。
