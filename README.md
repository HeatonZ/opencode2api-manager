# opencode2api 实例管理（Magpie 本地页面插件）

Bun + TypeScript 的**独立可运行原型**：16 个历史实例清单（按主机分组）、巡检、故障计数、明确确认的手动重启、全局/逐实例自动重启开关、审计日志、recovery sidecar 只读状态，以及现有供应商插件的独立只读信息。

**交付状态（不能宣称需求已全部完成）**：

- 目前可运行的是本目录的独立 Bun 页面/API 原型，可执行 `bun run start` / `bun run demo`，并有自动化测试覆盖本地安全、策略与演示链路。
- **Magpie 宿主未验证**：本机未安装、未启动 Magpie，未验证 plugin-host、page service 或 `window.magpie` 桥接；`package.json` 与 `index.ts` 只是按示例接线的插件入口，不代表已在 Magpie 中可用。
- **远端自动重启未交付**：真实 SSH/Docker/Windows 服务驱动被有意禁用，当前只有配置校验与固定 argv 构建内核，不会执行远端重启；手动与自动重启目前只在演示模式模拟。
- 真实探针默认未连接，recovery sidecar 也未连接；本交付物不是需求全部完成的 Magpie 插件。

**不是供应商插件**：不接管或修改供应商 ID，不改原 `opencode2api` 供应商插件，不改 recovery sidecar，不包含任何密钥或历史凭据。

## 运行

```sh
cd F:\code\opencode2api-instance-manager
bun install                      # 仅 devDependencies：bun-types、typescript
bun run typecheck                # tsc --noEmit，已通过
bun test                         # 46 pass / 0 fail（7 个测试文件）
bun run demo                     # 演示模式：http://127.0.0.1:14327/
bun run start                    # 真实模式：http://127.0.0.1:14327/
```

- 只监听 `127.0.0.1`。会话令牌在打开页面时由本地服务注入 HTML，**不会写入日志或 URL**；不要分享页面 HTML。
- `bun run demo` 使用内存状态，不访问网络，页面顶部明确标注“演示模式”，检查与重启均为模拟数据。
- `bun run start` 默认**未连接、未检查**：所有实例显示“未检查”，远端控制按钮禁用，不编造健康。
- 可用环境变量：`OPENCODE2API_MANAGER_PORT`、`OPENCODE2API_MANAGER_STATE`（真实模式持久化 JSON 路径，默认 `data/manager-state.json`，不含凭据）、`OPENCODE2API_MANAGER_DEMO=1`、`RECOVERY_URL`（必须是本机 loopback，如 `http://127.0.0.1:8090`）。

## 安装到 Magpie

仓库：`https://github.com/HeatonZ/opencode2api-manager`，版本见 `package.json` 与 git tag（`v0.1.0`）。

```sh
magpie plugin add github:HeatonZ/opencode2api-manager
```

本机 Magpie 位于 `F:\soft\magpie\magpie.exe`，插件页签在 Magpie 侧栏「opencode2api 管理」。**宿主安装行为尚未实测**，请在安装后验证 page service 是否启动；如果入口需要 `.mjs` 或宿主不支持 TS，请反馈具体错误。

已按真实页面插件示例接线：

- `package.json`：`type: "module"`、`main`/`exports` 指向 `index.ts`；`magpie.name`、`magpie.summary`、`magpie.page`（`file: page/index.html`、`icon: page/icon.svg`、`service: {port: 14327, option: "port"}`、`keepAlive: true`）、`magpie.options`。
- `page/index.html`：先加载 `_magpie/bridge.js`，再加载 `page/boot.js`。
- `page/boot.js`：读取 `window.magpie.ready`（`lang`/`dark`）、`window.magpie.options.get()`（`port`）和 `window.magpie.service`，跳转到本地服务页面。
- `index.ts`：导出与示例一致的插件工厂签名，并 `export default { id, server }`；`server` 在 Magpie 调用时启动 `src/server.ts` 的本地服务。未注册 provider/auth/config hook。

## 安全与恢复政策

- **HTTP 安全**：仅 `127.0.0.1`；校验 Host、Origin（包括非浏览器请求的可信 Origin 检查）与 `Sec-Fetch-Site`；API 需要每进程随机 `X-Manager-Token`；mutation 必须同源 `Origin` + `application/json` + 白名单字段；限制请求体大小；无 CORS/预检；安全响应头与 CSP。
- **SSRF**：真实探针只接受精确白名单 URL（历史 `sites.json` 的 `/v1/models` 地址），拒绝 query、userinfo、非 http(s)、重定向；默认不启用真实网络探测。
- **自动重启**：默认全局关闭、逐实例关闭。只有**连续 3 次**可重试 `transport`/`5xx` 才触发；`401/403/429/配额` 不触发并打断连击；健康恢复清零；开关变化清零连击；并发按实例互斥；超时中止并退避；指数退避；时间窗口内重启上限；人工停用不复活；重启后冷却等待再检测。手动重启同样有上限、冷却、互斥和超时保护，并要求输入实例 ID 明确确认。
- **持久化**：本地 JSON 原子写入（临时文件 + rename），保存开关、人工停用、重启预算与审计；**进程重启后保留开关/停用/重启预算，但旧健康、失败连击与最近检查时间失效为未检查**，避免拿旧状态触发恢复。审计与错误文本会脱敏（Bearer、`sk-`、token/secret/password/key、URL 凭据等）。
- **远端驱动**：真实 SSH/Docker/Windows 执行因无法证实已登记别名、容器/服务归属与远程命令，**明确禁用**。仅提供 `RemoteDriver` 可注入接口、`DisabledRemoteDriver`、演示用 `DemoRemoteDriver`、以及配置校验与固定 argv 构建内核（`ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -- <alias> docker restart <id>` 或 `sc.exe stop/start`；不使用 shell 拼接）。`mir` 的 Windows 服务在归属未验证时拒绝自动重启。没有伪装已实测。
- **recovery sidecar**：只读 GET `/status` 与 `/healthz`，默认未连接；只接受 loopback base URL；保留 sidecar 的 `state` 与 disclaimer，但本页始终 `live: false`，绝不把 `observed-active` 伪装成 live restingUntil 全量地图。
- **历史身份**：my-1..4、oracle-1..2、nas-1..2、mir-1..8，地址来自历史 `sites.json`（已逐项核对 16 项与源文件 `C:/Users/Windows11/Documents/Alma/2026-12-08/magpie-429-cooldown-workaround/outputs/opencode2api-magpie-plugin/sites.json` 一致）仅作身份标注；历史登记不代表今日健康。

## 浏览器验证记录（隔离演示 + 真实模式）

- 演示模式：16 行实例、4 个主机分组；点击“检查全部”后 12 健康 / 4 异常（明确标注“演示数据”）；recovery 卡片显示未连接且说明 observed-active 非 live；手动重启弹窗需输入 `my-1` 确认，确认后审计出现 `restart_simulated`；390px 移动视口无横向溢出。
- 真实模式：16 实例全部“未检查”，健康 0、异常 0；所有重启按钮为“重启（未启用）”且禁用；recovery 未连接；检查不会编造健康。
- 验证用服务已停止，临时状态与日志已清理。

## 测试

`bun test`：**46 pass / 0 fail**（`test/` 下 7 个文件）。覆盖：分类与恢复政策（阈值、非重试、健康清零、互斥、超时、退避、上限、停用、mir 拒绝）、配置/argv 安全校验、SSRF 白名单与真实 HttpProbe 有界正文读取/quota 分类、HTTP 令牌/精确同源 Origin/CSRF/JSON 校验、演示模式忽略 RECOVERY_URL 且不调用 fetch、真实模式未检查、演示模式标识、recovery 只读语义、JSON 持久化与脱敏、进程重启后旧健康失效、后台巡检启停、手动重启上限、源 sites.json 清单核对。

`bun run typecheck`：`tsc --noEmit` 通过。

## 文件路径

- 插件入口与清单：`index.ts`、`package.json`、`tsconfig.json`
- 核心：`src/registry.ts`（16 历史实例）、`src/policy.ts`（恢复政策）、`src/driver.ts`（驱动安全内核）、`src/checker.ts`（SSRF 安全探针/演示探针）、`src/store.ts`（持久化/脱敏）、`src/recovery.ts`（只读 sidecar）、`src/manager.ts`、`src/server.ts`
- Magpie 页面：`page/index.html`、`page/boot.js`、`page/icon.svg`
- 本地页面 UI：`ui/index.html`、`ui/app.js`、`ui/styles.css`、`ui/icon.svg`
- 测试：`test/*.test.ts`

## 已知缺口

- 未在本机实际安装到 Magpie 或运行 plugin-host，安装命令与宿主行为未实测。
- 真实远端重启执行未交付（有意禁用）；接入前需在目标主机验证 SSH 别名、容器/服务归属、权限与回滚。
- 真实健康探测默认未连接；启用前需在受信环境配置探针并验证白名单地址与响应。
- 未连接真实 recovery sidecar；只读契约按参考实现并通过假 fetch 测试。
- 持久化为 JSON（不是 SQLite），已满足无凭据持久化要求。
