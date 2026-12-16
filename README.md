# opencode2api 实例管理（Magpie 本地页面插件）

Bun + TypeScript 的 **Magpie 本地页面插件**（当前分支版本 **0.1.1**，待独立复审）：16 个历史实例清单（按主机分组）、巡检、故障计数、明确确认的手动重启、全局/逐实例自动重启开关、审计日志、recovery sidecar 只读状态，以及现有供应商插件的独立只读信息。

**交付状态（不能宣称需求已全部完成）**：

- **本机已安装 v0.1.0，但本轮修复版未部署**：本机已安装 Magpie 宿主（`F:\soft\magpie\magpie.exe`）和本插件的已安装版本/页面服务 v0.1.0（`C:\Users\Windows11\.config\magpie\plugins\node_modules\opencode2api-manager`，其 `package.json` 为 `0.1.0`，配置服务端口 `14327`；当前 14327 由 `magpie-bun` 的 `plugin-host` 进程监听）。当前仓库/隔离分支已 bump 到 `0.1.1`；本轮**没有**部署、替换、停止或重启任何现有服务，也**没有**修改 Magpie/NAS 配置。宿主加载记录曾显示 `Failed to start server. Is port 14327 in use?`，部署/重载前需由运维在维护窗口确认端口与现有服务。
- **验证边界**：本地自动化测试和既往在本地隔离/代理中模拟浏览器 sandbox iframe 的验证，**不等同于真实 Magpie 宿主验收**。真实宿主验收需在独立环境加载本分支 `0.1.1`，确认真实 Wails 窗口、sandbox 页面、令牌、相对路径、CORS 与既有实例操作。
- **真实远端驱动仍 disabled**：真实 SSH/Docker/Windows 服务驱动被有意禁用，当前只有配置校验与固定 argv 构建内核，不执行远端重启；手动与自动重启目前只在演示模式模拟。
- **真实 probe 仍 disabled / 默认未连接**：真实模式默认 `UnconnectedProbe`，所有实例显示“未检查”，不发起真实网络探测，也不编造健康。recovery sidecar 同样默认未连接。
- 本交付物不是需求全部完成的 Magpie 插件，不能宣称全交付。

**不是供应商插件**：不接管或修改供应商 ID，不改原 `opencode2api` 供应商插件，不改 recovery sidecar，不包含任何密钥或历史凭据。

## 运行

```sh
cd F:\code\opencode2api-instance-manager
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit
bun test                         # 54 pass / 0 fail（7 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
```

- 只监听 `127.0.0.1`。会话令牌在打开页面时由本地服务注入 HTML，**不会写入日志或 URL**；不要分享页面 HTML。
- `bun run demo` 使用内存状态，不访问网络，页面顶部明确标注“演示模式”，检查与重启均为模拟数据。
- `bun run start` 默认**未连接、未检查**：所有实例显示“未检查”，远端控制按钮禁用，真实探针与远端驱动保持禁用/未连接，不编造健康。
- 可用环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（真实模式持久化 JSON 路径，默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（必须是本机 loopback，如 `http://127.0.0.1:8090`）。
- `bun test` 与 `bun run typecheck` 在 `work/magpie-sandbox-page`（分支 `fix/magpie-sandbox-page`）验证；不要把测试令牌或探针写入仓库。

## 安装到 Magpie

仓库：`https://github.com/HeatonZ/opencode2api-manager`。仓库产品版本见 `package.json`（本分支 **`0.1.1`**）；本机已安装插件仍是历史版本 **`0.1.0`**。本分支仅提交待独立复审，**尚未 push、建 PR、部署或替换已安装插件**。

已安装版本曾通过 `github:HeatonZ/opencode2api-manager` 安装，本机 Magpie 位于 `F:\soft\magpie\magpie.exe`，插件页签在 Magpie 侧栏「opencode2api 管理」。当前已安装插件按真实页面插件示例接线：

- `package.json`：`type: "module"`、`main`/`exports` 指向 `index.ts`；`magpie.name`、`magpie.summary`、`magpie.page`（`file: page/index.html`、`icon: page/icon.svg`、`service: {port: 14327, option: "port"}`、`keepAlive: true`）、`magpie.options`。
- `page/index.html`：先加载 `_magpie/bridge.js`，再加载 `page/boot.js`。
- `page/boot.js`：读取 `window.magpie.ready`（`lang`/`dark`）、`window.magpie.options.get()`（`port`）和 `window.magpie.service`，跳转到本地服务页面。
- `index.ts`：导出与示例一致的插件工厂签名，并 `export default { id, server }`；`server` 在 Magpie 调用时启动 `src/server.ts` 的本地服务。未注册 provider/auth/config hook。
- 修复版 `0.1.1` 不改变插件清单/服务接线；页面兼容相关修复位于 `src/server.ts`、`ui/index.html`、`ui/app.js`。真实宿主验收仍未完成。

## 安全与恢复政策

- **HTTP 安全**：仅监听 `127.0.0.1`；校验 Host；**非 null Origin 必须与请求 Host/URL 精确同源**，不接受别的 loopback 别名混用。为兼容 Magpie 页面插件的 `sandbox="allow-scripts"` iframe（不透明源，`Origin: null`），页面/静态导航允许 `Sec-Fetch-Site: cross-site`，但 API 仍必须带每进程随机 `X-Manager-Token`。API 的 CORS/预检**只对 `Origin: null` 开放**（含错误响应的 ACAO `null` + `Vary: Origin`），页面 HTML 与静态资源**绝不发 ACAO**，不向任何非 null 来源发跨域许可；预检只允许 `GET`/`POST` 与 `X-Manager-Token`、`Content-Type`。POST 必须是**严格 `application/json` media type**（essence 精确匹配，拒绝 `text/plain; application/json`、`application/jsonp` 等子串/后缀类型及无效参数），加字段白名单与请求体大小限制。
- **CSP 与页面路径**：CSP 的 `frame-ancestors` 精确限定为 `'self' http://wails.localhost`（已安装 Magpie 的 Wails 二进制使用 `http://wails.localhost`，未使用 `wails://localhost`；不泛化 loopback 或通配符）。页面静态资源与 API 调用全部使用**相对路径**（`icon.svg`/`styles.css`/`app.js`、`api/...`），确保 sandbox iframe/本地服务挂载路径下仍指向同一本地服务；不把 HTML/静态资源暴露为可跨域读取的 CORS 响应。
- **SSRF**：真实探针只接受精确白名单 URL（历史 `sites.json` 的 `/v1/models` 地址），拒绝 query、userinfo、非 http(s)、重定向；默认不启用真实网络探测（真实 probe 仍 disabled/未连接）。
- **自动重启**：默认全局关闭、逐实例关闭。只有**连续 3 次**可重试 `transport`/`5xx` 才触发；`401/403/429/配额` 不触发并打断连击；健康恢复清零；开关变化清零连击；并发按实例互斥；超时中止并退避；指数退避；时间窗口内重启上限；人工停用不复活；重启后冷却等待再检测。手动重启同样有上限、冷却、互斥和超时保护，并要求输入实例 ID 明确确认。
- **持久化**：本地 JSON 原子写入（临时文件 + rename），保存开关、人工停用、重启预算与审计；**进程重启后保留开关/停用/重启预算，但旧健康、失败连击与最近检查时间失效为未检查**，避免拿旧状态触发恢复。审计与错误文本会脱敏（Bearer、`sk-`、token/secret/password/key、URL 凭据等）。
- **远端驱动**：真实 SSH/Docker/Windows 执行因无法证实已登记别名、容器/服务归属与远程命令，**明确禁用（disabled）**。仅提供 `RemoteDriver` 可注入接口、`DisabledRemoteDriver`、演示用 `DemoRemoteDriver`、以及配置校验与固定 argv 构建内核（`ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -- <alias> docker restart <id>` 或 `sc.exe stop/start`；不使用 shell 拼接）。`mir` 的 Windows 服务在归属未验证时拒绝自动重启。没有伪装已实测。
- **recovery sidecar**：只读 GET `/status` 与 `/healthz`，默认未连接；只接受 loopback base URL；保留 sidecar 的 `state` 与 disclaimer，但本页始终 `live: false`，绝不把 `observed-active` 伪装成 live restingUntil 全量地图。
- **历史身份**：my-1..4、oracle-1..2、nas-1..2、mir-1..8，地址来自历史 `sites.json`（已逐项核对 16 项与源文件 `C:/Users/Windows11/Documents/Alma/2026-12-08/magpie-429-cooldown-workaround/outputs/opencode2api-magpie-plugin/sites.json` 一致）仅作身份标注；历史登记不代表今日健康。

## 既往浏览器验证记录（本地隔离/代理模拟，不等同真实宿主验收）

- 下列记录仅用于本地页面/HTTP 行为的模拟验证，**不是**真实 Magpie 宿主验收；本轮修复版 `0.1.1` 未部署，不能把这些结果当作桌面修复已验收。
- 演示模式：16 行实例、4 个主机分组；点击“检查全部”后 12 健康 / 4 异常（明确标注“演示数据”）；recovery 卡片显示未连接且说明 observed-active 非 live；手动重启弹窗需输入 `my-1` 确认，确认后审计出现 `restart_simulated`；390px 移动视口无横向溢出。
- 真实模式：16 实例全部“未检查”，健康 0、异常 0；所有重启按钮为“重启（未启用）”且禁用；recovery 未连接；检查不会编造健康。
- 既往验证用临时服务已停止并清理；本轮未启动、停止、重启或修改任何现有生产/NAS/Magpie 服务或配置。

## 测试

`bun test`：**54 pass / 0 fail**（`test/` 下 7 个文件）。

`bun run typecheck`：`tsc --noEmit` 通过。

覆盖：分类与恢复政策（阈值、非重试、健康清零、互斥、超时、退避、上限、停用、mir 拒绝）、配置/argv 安全校验、SSRF 白名单与真实 HttpProbe 有界正文读取/quota 分类、HTTP 令牌/精确同源 Origin/CSRF/严格 JSON media type/异常响应 CORS、sandbox `Origin: null` 预检与令牌 gating、HTML/静态资源不发 ACAO、CSP `frame-ancestors` 精确来源、UI 相对静态/API 路径、演示模式忽略 RECOVERY_URL 且不调用 fetch、真实模式未检查、演示模式标识、recovery 只读语义、JSON 持久化与脱敏、进程重启后旧健康失效、后台巡检启停、手动重启上限、源 sites.json 清单核对。

## 文件路径

- 插件入口与清单：`index.ts`、`package.json`、`tsconfig.json`
- 核心：`src/registry.ts`（16 历史实例）、`src/policy.ts`（恢复政策）、`src/driver.ts`（驱动安全内核）、`src/checker.ts`（SSRF 安全探针/演示探针）、`src/store.ts`（持久化/脱敏）、`src/recovery.ts`（只读 sidecar）、`src/manager.ts`、`src/server.ts`
- Magpie 页面：`page/index.html`、`page/boot.js`、`page/icon.svg`
- 本地页面 UI：`ui/index.html`、`ui/app.js`、`ui/styles.css`、`ui/icon.svg`
- 测试：`test/*.test.ts`

## 已知缺口与剩余风险

- 本轮修复版 `0.1.1` **尚未部署到真实 Magpie，尚未做真实宿主验收**；已安装的仍是 v0.1.0。当前 14327 由现有 `magpie-bun` `plugin-host` 监听，宿主加载记录也曾报 `port 14327 in use`；现有服务如何与重载协调需运维在维护窗口确认。
- 真实远端重启执行未交付（仍 disabled）；接入前需在目标主机验证 SSH 别名、容器/服务归属、权限与回滚。
- 真实健康探测仍 disabled/默认未连接；启用前需在受信环境配置探针并验证白名单地址与响应。
- 未连接真实 recovery sidecar；只读契约按参考实现并通过假 fetch 测试。
- 持久化为 JSON（不是 SQLite），已满足无凭据持久化要求。
