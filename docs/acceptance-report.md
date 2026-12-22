# AI管理站 验收报告（累计至 v2.5.1）

日期：2026-12-16（Asia/Singapore）
最新更新：2026-12-20（v2.5.1 六站逆向结论与实现对照）
仓库：github.com/nircikt/magpie-aicoding-console
提交：e88b208（v2 重写）+ 后续 docs 提交
环境：Windows 11 / magpie 0.1.6157 / Node v24.14.0

## 1. 自动化测试

`node --test tests/*.test.mjs`：**19/19 通过**（protocols 5、quota-ledger 3、claims 3、state 2、server 4、console 2）。
覆盖：sub2api JWT 刷新与 401 重试、new-api 会话与重登录、bearer/http 探针、额度账本去重与回滚、claim 持久化与并发、调度器退避、HTTP 集成（ping/sites/claims/schedule/404/405）。

`node scripts/check.mjs`：语法与 manifest 校验通过。

## 2. 安装与服务

- `magpie plugin install github:nircikt/magpie-aicoding-console` 成功，版本 2.0.0，状态 on。
- `magpie plugin options magpie-aicoding-console` → `{"port":3528}`。
- `GET http://127.0.0.1:3528/api/ping` → `{"ok":true,"service":"magpie-aicoding-console","version":"2.0.0",...}`。
- 旧 1.0.0 实例（3527）已释放，无端口冲突。

## 3. 真实 GUI 验收（受阻，环境原因）

- magpie 侧栏出现「AI管理站」入口，点击后页面停留在加载动画（云朵），未渲染站点列表。
- 直接浏览器访问 `http://127.0.0.1:3528/` 与 `/api/ping` 均 `ERR_CONNECTION_REFUSED`，而同一时刻 PowerShell `Invoke-WebRequest` 可 200。
- 根因证据：`%LOCALAPPDATA%\magpie\logs\app.log` 显示 plugin host 每数秒重启一次（crash loop，栈指向 host-*.js entries），ping 返回的 instance id 在多次请求间变化。host 重启导致监听端口瞬断，WebView/浏览器无法稳定连接。
- 结论：这是 magpie 0.1.6157 plugin-host 的环境级崩溃循环，非本插件代码缺陷；本插件 HTTP 集成测试与 shell 侧 ping 均正常。待 magpie 修复 host 稳定性后复验 GUI。

## 4. 安全与数据

- 服务仅绑定 127.0.0.1；写操作校验 Origin/Referer 同源；凭据不落日志。
- 状态文件原子写入（tmp+rename），claims 持久化，额度账本去重。
- 详见 security-review.md 与 known-issues.md。

## 5. 发布

- tag v2.0.0 与 GitHub Release 已创建，source zip 含 lib/page/ui/tests/scripts。
- docs 随后续提交补齐并同步到 tag。

---

## v2.1.2 全按钮回归（2026-12-18）

### 根因与修复
- 真实 Chromium 证明：`sandbox="allow-scripts allow-same-origin allow-downloads"` 下，原生 `confirm=false`、`prompt=null`，原生表单 submit 不触发。
- 删除/分组/标签改为页面内对话框；账号、资料、自动化设置和对话框确认均由普通按钮 click 直接提交，Enter 保留兼容。
- 对话框背景 inert、Tab 焦点循环、Escape/遮罩取消；批量操作快照选中集合，busy/取消/失败均有可见反馈。
- 概览账本导出移除重复绑定；编辑失败保留输入并允许重试，成功关闭编辑器。

### 最终门禁
- Node 单测：**179/179**。
- 静态契约/编码/资源检查：**243/243**。
- 真实服务冒烟：**24/24**。
- Python Playwright 真实 Chromium 按钮回归：**52/52**，无 `allow-modals`、无 `allow-forms`；覆盖六个面板、账号行/抽屉全部动作、批量、对话框取消/空值/焦点、导入预览、启动/接管反馈、导出单次、筛选排序、设置、调度、快捷键与 busy。
- `git diff --check` 通过。

### 装机与真实页面
- 已将最终 UI 同步到实际安装目录并执行插件 off/on；3528 服务返回的 HTML/JS 含最终对话框与 click 提交代码。
- 真实页面验证：编辑面板打开；三个保存按钮均为普通按钮；删除弹出页面内确认框且背景 inert；取消后对话框关闭、背景恢复、5 个真实账号数量不变。
- 按钮回归使用隔离内存 fixture，不读取真实凭据、不触发真实签到；临时服务与浏览器随脚本退出关闭。

---

## v2.1.3 全插件体检修复验收（2026-12-18）

### 修复范围
- 审计 11 条 P0、43 条 P1 及 P2 批次全部收口，详见 `docs/audit-2026-12-18.md` 的「修复收口」。
- 存储：损坏恢复、跨进程锁、原子迁移、批量合并写入、claims 生命周期与账本墓碑。
- 协议：already 误判、未知结果洗白、凭据轮换、并发单飞、账号归属、取消收口、会话复用。
- 浏览器：worker 扫描、解压预算、路径发现、CDP 取消、并发导入、快捷方式转义、takeover 原子化。
- 前端/运行时：筛选保持、busy 守卫、焦点陷阱、失败保留、历史游标、CSV 中和、401 抑制、close 中止、每账号超时。

### 最终门禁
- Node 单测：**378/378**（新增 10 个测试文件，199 条用例）。
- 静态契约/编码/资源检查：**279/279**。
- 真实服务冒烟：**24/24**。
- Python Playwright 真实 Chromium 按钮回归：**52/52**。
- 真实浏览器逐按钮 CDP 异常采集：40+ 按钮，`Runtime.exceptionThrown` / console error / Log error 均为 0。
- `git diff --check` 通过；无 U+FFFD、无控制字符、无本机绝对路径残留。

### 发布
- 版本 `2.1.3`；推送 GitHub 后以该提交 SHA 更新 magpie 插件装机。

---

## v2.1.4 新增五个站点（2026-12-18）

- New API 协议：OpenAstra（`www.openastra.cloud`）、API.CN.COM（`api.cn.com`）、FreeGG（`freegg.app`），均支持 Bearer / Cookie 凭据、浏览器访问令牌扫描、签到与额度查询。
- Sean AI（`free.supxh.xin`）：专用 `seanai-checkin` 适配器，Cookie 会话 + `GET /api/auth/me` + `POST /api/user/signin`，含 already 短路、probe 只读与领取后额度回读。
- ChatAnywhere（`chatanywhere.tech`）：站点无公开签到接口，注册为 `manual-only`，点击后在浏览器打开控制台手动领取。
- 站点数由 9 增至 14，浏览器可导入站点由 8 增至 11；新增 `tests/new-sites.test.mjs` 6 例。
- 门禁：单测 **384/384**、静态检查 **299/299**、服务冒烟 **24/24**、`git diff --check` 通过。

---

## v2.1.5 登录态导入补强（2026-12-18）

- ChatAnywhere 从 `chatanywhere-session` 的 JSON 中提取嵌套 `accessToken`，白名单 origin 精确匹配 `https://chatanywhere.tech`；凭据仍只以 Bearer 引用，签到保持手动。
- 浏览器登录态预览消息新增“未发现登录态”站点清单，避免只显示已有候选而误以为所有站点都已扫描成功。
- 现场核查：Chrome 当前配置中 OpenAstra / API.CN.COM / FreeGG / Sean AI / ChatAnywhere 均无 Cookie 与 localStorage 令牌，故预览只有原有 5 个账号；这是浏览器尚未登录，不是扫描失败。
- 门禁：单测 **385/385**、静态检查 **299/299**、服务冒烟 **24/24**、`git diff --check` 通过。

---

## v2.1.6 打开签到页修复（2026-12-18）

- “打开签到页”从 `<a target="_blank">` 改为按钮，避开 magpie 沙箱 iframe 无 `allow-popups` 导致点击静默失效。
- 优先调用 `window.open` / bridge 打开外链；全部失败时不再静默无反应，而是在详情区显示可复制地址和“复制地址”按钮。
- 全程不用内联样式或原生 `prompt`，符合页面 CSP；门禁维持通过。

---

## v2.1.7 refresh 凭据误判修复（2026-12-18）

- `refresh` 凭据保存的 `expiresAt` 是 access token 到期时间，不是 refresh token 失效时间；公开账号不再把它当作“凭据已过期”。
- Sub2API 协议会在令牌到期时自动用 refresh token 换票并写回轮换结果，账号列表不应再因 access token 过期误报。
- 内部凭据仍保留 `expiresAt` 供刷新流程使用；无需数据迁移，刷新页面即按新规则展示。
- 门禁：单测 **386/386**、静态检查 **299/299**、服务冒烟 **24/24**、`git diff --check` 通过。

---

## v2.1.8 浏览器登录态读取与接管修复（2026-12-18）

- 根因：`parsePages` 把 `token_expires_at`（access token 到期）当作候选淘汰条件，导致持有有效 refresh token 但 access token 已过期的站点（星驰、贾维斯等）被整体丢弃，表现为“读取不到登录态”。
- 修复：仅 bearer 凭据按 access token 到期淘汰；refresh 凭据即使 access token 过期也保留候选，导入后由协议自动换票。
- “接管现有 Chrome 登录态”不再只复制文件：复制为 best effort（Chrome 运行中复制失败不阻断），随后立即执行本机登录态预览并渲染候选，一键进入勾选导入。
- 门禁：单测 **387/387**、静态检查 **305/305**、服务冒烟 **24/24**（浏览器登录态预览候选数 3→5）。

---

## v2.3.0 新增 NBAPI / 淘淘AI（2026-12-19）

- NBAPI（`nbapi.moyuhut.top`）：专用 `nbapi-checkin` 协议，Bearer Token；`GET /api/v1/user/profile` 鉴权与美元余额、`GET /api/v1/user/daily-checkin` 确认状态、`POST /api/v1/user/daily-checkin/claim` 领取；美元余额按 `500,000 = $1` 换算为额度，领取后回读余额。
- 淘淘AI（`aittbb.com`）：New API 站点，Bearer / Cookie 凭据；站点当前公开状态 `checkin_enabled=false`，开启签到后自动生效。
- OpenAstra 签到入口更新为 `https://www.openastra.cloud/profile`，仍复用已注册的 `openastra` origin 与 New API 协议。
- 浏览器登录态扫描支持 NBAPI 的 `auth_token` / `auth_user` 存储形状；站点总数 14→16，可扫描网页站点 12→14。
- 门禁：单测 **391/391**、静态检查 **308/308**、服务冒烟 **24/24**、`git diff --check` 通过。

---

## v2.5.0 AgentRouter / Sean AI / ChatAnywhere 特性修复（2026-12-19）

- 站点详情新增通用凭据导入：支持 Bearer 的站点显示「粘贴 API 密钥导入」，仅支持 Cookie 的站点（如 Sean AI）显示「粘贴 Cookie 导入」；保存后自动刷新额度验证。
- AgentRouter：确认公开状态 `turnstile_check=false`，账号密码重登路径可用；宿主适配器允许导入 AgentRouter 访问令牌作为余额查询凭据（不再标记 unsupported_protocol），签到仍要求独立保存账号密码，Bearer 不会伪造签到成功。
- Sean AI：`seanai-checkin` 新增 `userPassword` 登录路径，`POST /api/auth/login` 成功后复用 Set-Cookie 会话，再按 `hasSignedInToday` 决定是否 `POST /api/user/signin`；probe 只登录并读取额度，绝不签到。原有 Cookie 会话路径保留，并支持在站点详情粘贴 Cookie。
- ChatAnywhere：站点实际无每日签到接口；`manual-only` 保持不自动签到，但新增 `POST /console/overview` 的 Bearer 余额读取（`balanceMethod=POST`、`quotaFields=["balance"]`），并修正站点说明为 7 天点数 / 24 小时请求数的免费额度与 GitHub 绑定领取。
- 测试：新增 Sean AI 账号密码登录签到、probe 不签到、ChatAnywhere 概览余额读取、AgentRouter 宿主令牌导入用例。

---

## v2.5.1 浏览器登录态读取收敛（2026-12-20）

- “读取并导入登录态”改为扫描后自动导入全部可读候选，不再要求用户在列表下方二次点击；导入后站点卡片立即显示账号数。
- 站点卡片无账号时徽标改为“待导入”，不再显示“可自动”造成误解。
- 扫描提示区分“未登录”和“登录态不可后台读取”：HttpOnly Cookie / 网页内存会话会明确提示使用站点详情的 API 密钥 / Cookie 导入或调试浏览器，而不是笼统要求重新登录。
- 站点详情粘贴密钥后先验证额度；遇到 `login_required` / `verification_required` / `interface_changed` 会撤销刚刚新增的无效账号，避免留下坏凭据。
- 调试浏览器启动列表补齐 OpenAstra、API.CN.COM、FreeGG、淘淘AI、NBAPI、ChatAnywhere、Sean AI、KEY RUO，共 16 个站点入口。

---

## v2.5.1 六站逆向结论与实现对照（2026-12-20）

本节把 AnyRouter、OpenAstra、API.CN.COM、FreeGG、淘淘AI、ChatAnywhere 六站的逆向结论与当前实现逐项对齐。事实源为 `lib/sites.mjs` 注册表，执行层为 `lib/checkin.mjs`、`lib/protocols/newapi.mjs`、`lib/protocols/bearer.mjs`、`lib/scheduler.mjs`；本节的核对与文档更新只改 `README.md` 和 `docs/acceptance-report.md`，未改任何代码逻辑，也不包含任何凭据。

### 1. 六站协议矩阵

五站 New API（AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI）共用 `newapi` 适配器：鉴权 → `GET /api/user/self` → `GET /api/user/checkin?month=YYYY-MM` 只读确认 → `POST /api/user/checkin`（404 回退 `POST /api/user/sign_in`）→ 最多 3 次回读额度复核。`checkin_enabled=false`、`data.enabled=false` 或 disabled 文案均判 `disabled`，不占位、不发 POST。

| 站点 | origin | 登录方式 | 会话存储 | 签到接口 | 签到开关 | Turnstile | 余额接口 | 自动签到能力 |
|---|---|---|---|---|---|---|---|---|
| AnyRouter | `https://anyrouter.top` | New API 账号；`bearer` 访问令牌或 `cookie` 会话 | HttpOnly Cookie `new_api_refresh` / `session`（Local Storage 仅 legacy 残留）；全站阿里云 ESA WAF，自动请求需导入含 `acw_sc__v2`（及 `acw_tc` / `cdn_sec_tc`）的整段浏览器 Cookie | 读 `GET /api/user/checkin?month=YYYY-MM`；写 `POST /api/user/checkin`（404 回退 `POST /api/user/sign_in`）；Cookie 先 `POST /api/user/auth/refresh` 换 access_token（旧版回退 `New-Api-User`） | 开启（`/api/user/self` 的 `checkin_enabled` 非 `false`，签到状态 `enabled` 非 `false`） | 未标注 Turnstile；受阿里云 ESA WAF 挑战，被挑战时改为浏览器手动签到 | `GET /api/user/self` → `quota` / `used_quota` | 可自动（`supported-server`，进入每日调度；WAF 挑战时降级手动） |
| OpenAstra | `https://www.openastra.cloud` | New API 账号；`bearer` 或 `cookie` | HttpOnly Cookie `new_api_refresh` / `session`；Local Storage 仅 legacy 残留 | 同 New API 族（读 `GET /api/user/checkin?month=`，写 `POST /api/user/checkin`，404 回退 `/api/user/sign_in`） | 开启（New API 签到接口已确认启用） | 未标注（无） | `GET /api/user/self` → `quota` / `used_quota` | 可自动（`supported-server`） |
| API.CN.COM | `https://api.cn.com` | New API 账号；`bearer` 或 `cookie` | HttpOnly Cookie `new_api_refresh` / `session` | New API 同族端点，但站点 `turnstile_check=true`：签到 POST 必须带真实 Turnstile token，纯 HTTP 无法完成 | 开启但受 Turnstile 限制（`balance-only` 不尝试签到） | 是（`turnstile_check=true`） | `GET /api/user/self` → `quota` / `used_quota` | 不可自动（`balance-only`：只刷新额度；签到请在浏览器手动完成） |
| FreeGG | `https://freegg.app` | New API 账号；`bearer` 或 `cookie` | HttpOnly Cookie `new_api_refresh` / `session` | New API 同族端点；站点当前 `checkin_enabled=false`，签到会返回 disabled，不占位、不发 POST | 关（`checkin_enabled=false`） | 未标注（无） | `GET /api/user/self` → `quota` / `used_quota` | 不可自动（`balance-only`：只刷新额度；站点开启签到并实测成功后再改回自动） |
| 淘淘AI | `https://aittbb.com` | New API 账号；`bearer` 或 `cookie` | HttpOnly Cookie `new_api_refresh` / `session` | New API 同族端点；站点当前 `checkin_enabled=false`，签到会返回 disabled，不占位、不发 POST | 关（`checkin_enabled=false`） | 未标注（无） | `GET /api/user/self` → `quota` / `used_quota` | 不可自动（`balance-only`：只刷新额度；站点开启签到并实测成功后再改回自动） |
| ChatAnywhere | `https://chatanywhere.tech` | 浏览器登录（`browserOnly`）或 `bearer` 访问令牌 | Local Storage `chatanywhere-session`（JSON，嵌套 `accessToken` / `expiresAt` / `user`）；新版前端登录态在 HttpOnly Cookie `ca_console_rt` | **无每日签到接口**；`manual-only` 适配器直接返回 `manual_required`（`openPath=/console/overview`），不发起任何上游请求 | 不适用（无签到开关） | 不适用（未标注） | `POST /api/console/overview`（Bearer；`{code:0,data}` 信封，取 `data.balance`；`code` 40100/40101/40102 判 `login_required`） | 不可自动签到；仅额度读取（`manual-only`）。免费额度为 7 天点数 / 24 小时请求数，免费 Key 需在网页绑定 GitHub 领取 |

**ChatAnywhere 结论（单独强调）**：站点没有每日签到接口，只有额度。`capability: "manual-only"`、`protocol: "manual-only"`；`checkin` 恒返回 `manual_required` 且零上游请求（`tests/new-sites.test.mjs` 的 “ChatAnywhere reports manual_required without issuing a POST” 断言 `record.length === 0`）；`readBalance` 以 Bearer 调 `POST https://chatanywhere.tech/api/console/overview`，从 `data.balance` 取额度（`tests/protocol-integrity.test.mjs` 断言请求 URL 为 `https://chatanywhere.tech/api/console/overview`；`tests/new-sites.test.mjs` 断言 `POST`、`Bearer` 头与 `balanceQuota=12.5`）。`/console/overview` 仅是「打开页面」的浏览器入口，不是签到写接口。

### 2. 能力分级与实现落点

- 版本 `2.5.1`，站点总数 16：`supported-server` 11（AnyRouter、OpenAstra、NBAPI、OmniAi、星驰API、ChatflowsAI、AgentRouter、轻享AI、AI福利站、贾维斯、Sean AI）、`balance-only` 3（API.CN.COM、FreeGG、淘淘AI）、`manual-only` 2（KEY RUO、ChatAnywhere）。网页可扫描站点 14 个。
- `lib/checkin.mjs`：`operation !== "probe"` 且 `capability === "balance-only"` 时直接返回 `inactive`（`detail: "balance_only"`），绝不发签到写请求；`probe`（刷新额度）不受影响。
- `lib/scheduler.mjs`：`AUTOMATABLE = {"supported-server", "experimental"}`；`balance-only` / `manual-only` 不进入每日自动签到、重试与 `nextDue`。
- `lib/protocols/newapi.mjs`：`probe` 在 claim 之前返回，只读 `GET /api/user/self`；`user.checkin_enabled === false` 或签到状态 `enabled === false` 时返回 `disabled`；`already` 只按服务端确认日匹配签到记录；签到成功后最多 3 次回读 `quota` / `used_quota` 计算 `creditChange = (after-before) + (usedAfter-usedBefore)`。
- `lib/protocols/bearer.mjs`：`manual-only` 的 `checkin` 返回 `manual_required`；`readBalance` 按 `balanceMethod`（ChatAnywhere 为 `POST`，其余默认 `GET`）与 `quotaFields: ["balance"]` 解析 `{code,data}` 信封，`code` 40100/40101/40102 映射为 `login_required`。
- 历史口径修正：v2.1.4 曾把 API.CN.COM、FreeGG 与 OpenAstra 并列为“均支持签到”；v2.3.0 曾把淘淘AI 记为“开启签到后自动生效”。按后续实测，API.CN.COM 受 `turnstile_check=true` 限制、FreeGG 与淘淘AI 的 `checkin_enabled=false`，三站现均为 `balance-only`，只刷新额度，不自动签到；AnyRouter 与 OpenAstra 保持 `supported-server`。

### 3. 浏览器登录态导入路径

| 路径 | 适用场景 | 实现与边界 |
|---|---|---|
| 调试浏览器 CDP | 备用/兜底：需要读取 HttpOnly Cookie 或 Local Storage 无可用令牌时 | `lib/browser-accounts.mjs` 只连本机 loopback 调试地址（默认 `http://127.0.0.1:9222`，发现端口 9222 / 9333）：`GET /json/list` → 仅精确匹配已注册 origin 的标签页 → WebSocket `Runtime.evaluate` 读取固定白名单键（`auth_token` / `access_token` / `accessToken` / `token` / `auth_user` / `user` / `expires_at` 等，ChatAnywhere 另读 `chatanywhere-session`），再用 `Network.getCookies` 读取 HttpOnly Cookie。不读 password / refresh / 整库；连接 5s、求值 8s 超时，最多 40 页。`lib/browser-launch.mjs` 的「启动调试浏览器」以 `--remote-debugging-port=9222 --user-data-dir=<独立配置目录>` 启动本机 Chrome/Edge（端口已有可用 CDP 实例则复用），可「接管现有 Chrome 登录态」（复制为 best effort，随后立即扫描预览），并生成桌面快捷方式。 |
| Local Storage 直读 | 默认路径：普通 Chrome/Edge 已登录目标站点 | `lib/local-browser-accounts.mjs` 在 worker 线程直接只读本机 Chrome/Edge 配置目录下 `Local Storage/leveldb` 的 `*.log` / `*.ldb`（`Default` / `Profile N` / `Guest Profile` 及任何含 `Local Storage/leveldb` 的目录），按精确 origin 解析 `_<origin>\0…` 键，只取白名单键；不启动浏览器、不读密码库、不访问站点。本机结果优先，CDP 只补本地未覆盖的 origin。 |
| HttpOnly Cookie | New API 五站与 ChatAnywhere：网页登录态在 HttpOnly Cookie，本地磁盘直读读不到 | 仅当 Local Storage 令牌缺失、过短或已过期（`localUsable=false`）时回退：从调试浏览器 `Network.getCookies` 取 Cookie 拼成 `Cookie` 头，作为 `kind: "cookie"` 凭据导入，到期时间取所选用途 Cookie 的最早 `expires`。New API 五站允许 `new_api_refresh` / `session` / `token` / `auth_token` / `access_token` / `acw_sc__v2` / `acw_sc__v3` / `acw_tc` / `cdn_sec_tc` / `cf_clearance` / `__jsluid_s` / `__jsl_clearance_s` / `ca_console_rt`（AnyRouter 必须带 `acw_sc__v2` 等 WAF Cookie）；ChatAnywhere 只允许 `ca_console_rt`。普通 Chrome 的后台扫描读不到 HttpOnly Cookie，会明确提示改用站点详情粘贴或调试浏览器。 |
| 粘贴 API / Cookie | 任意时刻的手动兜底：站点详情「粘贴 API 密钥导入」/「粘贴 Cookie 导入」 | 支持 Bearer 的站点显示「粘贴 API 密钥导入」（New API 五站、ChatAnywhere 等）；仅支持 Cookie 的站点（如 Sean AI）显示「粘贴 Cookie 导入」。保存后立即调用额度接口验证；遇到 `login_required` / `verification_required` / `interface_changed` 会撤销刚新增的无效账号。密钥/Cookie 只保存在本机凭据文件，不显示在页面、日志或历史中。 |

扫描结果：v2.5.1 起「读取并导入登录态」在扫描后自动导入全部可读候选；空结果会列出「未读到可导入的 Local Storage 令牌」的站点并区分「未登录」与「HttpOnly Cookie / 网页内存会话不可后台读取」。站点卡片无账号时徽标显示「待导入」，不再显示「可自动」。

### 4. 文档核对时的门禁快照（2026-12-20，未改代码）

- `node --test tests/*.test.mjs`：**405 项 / 404 通过 / 1 失败**。唯一失败为 `tests/new-sites.test.mjs` 的 “requested sites are registered with verified endpoints”：期望 FreeGG `checkinPath=/dashboard/overview`，而当前 `lib/sites.mjs` 注册表已改为 `/profile`（`actual: '/profile'`, `expected: '/dashboard/overview'`）。这是代码/测试同步项，不在文档 agent 的改动范围内，需另行修正测试期望或注册表。
- `node scripts/check.mjs`：首轮 **362 项检查通过**（含静态契约、编码、无本机绝对路径）；随后并发会话写入的未跟踪临时目录 `tmp/probe-js/chunks/*.js` 触发 `no U+FFFD` 失败（两个文件），与本次文档改动及跟踪文件无关。该脚本会扫描工作区全部文件（含未跟踪临时目录），待其他会话清理其临时产物后复跑即可恢复通过。
- 本次仅修改 `README.md` 与 `docs/acceptance-report.md`；`git diff --check` 通过；未创建 commit，未输出任何凭据。
