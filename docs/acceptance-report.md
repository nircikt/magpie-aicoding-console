# AI管理站 v2.0.0 验收报告

日期：2026-12-16（Asia/Singapore）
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
