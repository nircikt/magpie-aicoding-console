# AI管理站

magpie **page 插件**（不是 provider）。一个本地管理页面，集中管理 AI Coding 福利站点的账号、签到、额度与执行记录。当前版本 `2.2.1`。

## 架构
- `page/index.html` + `page/boot.js`：沙箱带路页，只通过 `window.magpie.service()` 跳到插件自托管服务，不直连网关、不含内联脚本。
- `lib/server.mjs`：唯一服务端执行点，仅监听回环（IPv4 `127.0.0.1` 主绑 + IPv6 `::1` best-effort）。闸序：Host → Origin 三态（缺失 / `null` / 本机）→ OPTIONS 预检 → `x-acb-key` 定时安全比较 → body 限额 → 业务。
- `lib/protocols/*`：按站点协议分派的纯函数适配器（`newapi` / `sub2api` 五变体 / `newapi-relogin` / 通用 `bearer-claim` / 手动占位），依赖注入 `fetchImpl/now/sleep/claims`，可单测回放。
- `lib/state.mjs`、`lib/quota-ledger.mjs`、`lib/claims.mjs`、`lib/scheduler.mjs`：北京时间日切、额度证据账本、非幂等写持久化占位、每日/重试/额度复核调度。
- `ui/*`：站点网格与 7 日心跳、账号详情抽屉、凭据表单与登录验证反馈、命令面板、筛选/分组/标签/批量、到期提醒、自动签到设置、额度记录表、执行历史与事件。

## 管理界面
- **静白界面**：浅灰白底 + 纯白面板 + 发丝细线，黑色只用于主按钮、选中标记与关键数字，橙色仅保留语义状态；五项指标收为一条白色数据带，不再使用大块黑色卡片。页面标题只在顶栏出现一次，各视图只保留一行轻量工具条。侧栏在 901–1180px 收为图标轨，900px 以下改为抽屉；数据表在窄屏内横向滚动，不撑破页面。支持浅色/深色/跟随系统与标准/紧凑密度。
- **总览**：账号/今日完成/待办/到期/异常 5 项指标、近 7 天趋势（原生 meter）、最新余额、待办与异常列表；站点卡片带 Uptime Kuma 风格 7 日心跳。
- **账号**：全文搜索（名称/站点/分组/标签/备注）、站点/来源/状态筛选、6 种快捷筛选、分组与标签面筛选、可点击列头排序、标准/紧凑密度；详情抽屉展示资料、最近执行与额度快照，凭据永不回显。
- **批量**：启用、停用、删除（二次确认）、统一分组、追加标签、批量签到/查余额；分组标签通过逐账号 `PATCH` 落地。
- **到期提醒**：公开对象只带 `credentialExpiresAt` / `credentialUpdatedAt` 两个时间戳（不含凭据值），7 天内到期或已过期时在概览显示横幅并可一键筛到账号列表。
- **登录态导入中心**：magpie 宿主账号预览/引用导入；浏览器登录态默认直接读取本机 Chrome/Edge 的 Local Storage（不启动浏览器、不读密码库），复制 access token、refresh token 与过期时间，重复导入自动更新已有浏览器账号；调试浏览器 CDP 作为备用。预览只显示脱敏身份、来源配置与到期时间。
- **效率**：`Ctrl/⌘+K` 命令面板（跳面板、搜索账号、导出、运行调度）、`/` 聚焦搜索、`R` 刷新、`Esc` 关抽屉/命令面板；堆叠式带类型 toast；30 秒可见页自动刷新（编辑时自动跳过）。
- **记录**：额度账本合计行与 CSV 导出（无历史差值时自动隐藏空列）、任务历史结果筛选与扩展加载（服务端最多 200 条）、CSV 导出、调度运行态与手动触发；相邻 10 分钟内同站点、同结果、同文案的重复记录合并显示为 `×N`，原始条数仍保留在计数与导出中。

UI 设计参照了 [whyour/qinglong](https://github.com/whyour/qinglong)（任务/环境变量/日志分层）、[louislam/uptime-kuma](https://github.com/louislam/uptime-kuma)（心跳条与状态色）、[dani-garcia/vaultwarden](https://github.com/dani-garcia/vaultwarden)（搜索、分组、凭据不回显），但实现完全本地、无外部资源依赖。

## 站点与自动化能力
- `supported-server`（按站点与凭据类型执行）：AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI（New API）；NBAPI（Bearer Token，`/api/v1/user/daily-checkin` + `/claim`）；OmniAi / 星驰API / ChatflowsAI / 轻享AI / AI福利站 / 贾维斯（Sub2API 变体）；AgentRouter（密码重登签到，开启 Turnstile 时只能手动；浏览器访问令牌仅查余额）；Sean AI（Cookie 会话，`/api/auth/me` + `/api/user/signin`）。
- `manual-only`：KEY RUO（Telegram Bot）、ChatAnywhere（站点未提供公开签到接口，需在浏览器控制台手动领取）。

站点注册表当前有 16 个站点，其中 14 个网页站点支持浏览器访问令牌扫描（含 OpenAstra / API.CN.COM / FreeGG / 淘淘AI，NBAPI 的 `auth_token`，以及 ChatAnywhere 的 `chatanywhere-session` 嵌套 accessToken）。New API / NBAPI 站点只接受实际非空的访问令牌（含 `user` / `auth_user` 对象内）；只有网页用户资料或 Cookie 的登录状态不会伪造导入候选。KEY RUO 保持 Telegram 手动操作，ChatAnywhere 保持浏览器手动操作。

站点 origin、重置时刻按各站点实测表为准；ChatflowsAI 每日 12:00（北京时间）重置，其余每日 00:00 重置。

## 凭据与安全
- 状态与凭据分离：`aicoding-console-state.json` 不含任何凭据；`aicoding-console-credentials.json` 独立保存，权限 `0600`（Windows 上 `0600` 不保证生效，请自行收紧目录权限）。旧版明文 `aicoding-console.json` 会在首次启动时自动迁移并清洗。
- API / UI / 日志 / 历史 / 事件永不返回凭据；消息经脱敏（Bearer / sk- / JWT / 密码等）。到期提醒只公开凭据时间戳，不公开凭据内容。
- 凭据类型：`bearer`（Access Token / API Key）、`refresh`（Sub2API Refresh Token，自动换取并写回轮换后的 token）、`cookie`（NewAPI 会话 Cookie）、`userPassword`（重登型邮箱/密码）。
- 上游端点必须精确等于注册表 origin；拒绝 localhost / 私有 / link-local / 云元数据地址。
- 非幂等写先落持久化占位（pending/success/unknown），同站点+账号+周期不重复提交；只有能证明未执行的确定性失败才释放。

## 调度
- 每日按设置时间（默认 `00:10`，北京时间）自动签到；非零点重置站点在重置后执行。
- 失败重试退避 10 / 30 / 120 分钟；签到成功但额度未增加时，按 5 / 30 / 120 分钟只读复核额度，最多 3 次，绝不虚构签到前余额。
- 额度证据四态：`increased` / `confirmed` / `pending` / `unknown` / `unconfirmed`；`creditChange = (after-before) + (usedAfter-usedBefore)`。

## 主要接口
`GET /api/ping`、`GET /api/health`（公开）；`GET /`（注入 page key）；`GET /ui/*`（静态）。
需 `x-acb-key`：`GET /api/state`、`GET /api/sites`、`POST /api/sites/:id/select`、`PATCH /api/settings`、`POST /api/accounts`、`PATCH /api/accounts/:id`、`DELETE /api/accounts/:id`、`POST /api/accounts/bulk`、`GET /api/export`、`GET /api/host-accounts`(+`/import`)、`GET /api/browser-accounts`(+`/import`)、`POST /api/checkin`、`POST /api/balance`、`POST /api/open`、`GET /api/history?limit=200`、`GET /api/quota-ledger`、`GET /api/scheduler`、`POST /api/scheduler/run`。

## 安装
```text
magpie plugin add github:nircikt/magpie-aicoding-console#<commit-sha>
```
page 插件无需 provider 登录；首次使用需在页面中手动录入各站点凭据。默认服务端口 `3527`，可通过插件 `port` 选项修改。

## 开发
```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
node scripts/smoke-ui.mjs          # 起真实服务，验证响应头/鉴权/账号 CRUD/导入预览/脱敏导出（24 项）
node scripts/dev-ui.mjs 3527       # 本地页面验收实例；端口占用会自动换到空闲端口并打印真实 URL
python -X utf8 scripts/test-ui-buttons.py  # 真实 Chromium，受限 iframe 下逐按钮回归（52 组）
```

`tests/ui-form.test.mjs` 覆盖表单保存与登录反馈；`tests/ui-structure.test.mjs` 检查 id/CSP/无障碍名称及受限 iframe 的 click 提交；`tests/ui-render.test.mjs` 用冻结时钟验证站点重置周期、北京时间格式化、到期提醒与心跳渲染；`tests/agentrouter-browser-accounts.test.mjs` 覆盖八站导入与 AgentRouter 只读令牌路径。浏览器按钮回归需 Python Playwright 与 Chromium，使用隔离内存 fixture，不读取真实凭据、不触发真实签到。完整验收运行上述单测、检查、冒烟和按钮回归。

## 空白页排查
1. 确认服务在跑：`curl http://127.0.0.1:3527/api/ping` 应返回 `version`/`instance`/`storeIdentity`。
2. 带路页会显示目标地址；若 5 秒后仍空白，按提示在本机浏览器打开该地址或点“重试”。
3. 端口被旧实例占用时，`/api/ping` 的 `version`/`instance` 应与装机包一致；必要时 `magpie plugin off/on`（不要重启 magpie）。
4. 页面壳出现但内容空白，多为 CSP/资源加载问题；本版本 CSP 用 `script-src 'self'` 并补 `frame-ancestors`，Origin 三态与 OPTIONS 预检均已处理。
5. 端口被旧实例占用时，旧进程可能仍提供旧路由/新页面：以 `/api/ping` 的 `instance` 与当前启动实例比对，不要只看页面能打开。`scripts/dev-ui.mjs` 会先探测空闲端口并回显 `instance`。
