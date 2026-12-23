# 已知问题

1. **magpie plugin-host 崩溃循环（环境级，阻断 GUI）**
   - 现象：AI管理站页面停留加载动画；浏览器直连服务端口 ERR_CONNECTION_REFUSED，shell 侧却可 200。
   - 证据：app.log 中 host 每数秒重启；ping instance id 变化。
   - 影响：GUI 无法稳定渲染；服务 API 本身正常。
   - 归属：magpie 0.1.6157 core/plugin-host，非本插件。
   - 缓解：等待 magpie 修复；或临时用独立进程启动服务（`node index.mjs`）供浏览器验收。

2. **sub2api  refresh_token 轮换**：若上游一次性轮换 refresh_token，旧 token 失效后需重新登录；已做 401 重试与错误归类。

3. **new-api 会话过期**：依赖 cookie 有效期；过期后走重登录协议，需用户凭据。

4. **额度账本为本地估算**：非上游权威账单，仅用于去重与趋势展示。

5. **浏览器登录态直读的覆盖范围**：读取本机 Chrome/Edge 的 Local Storage；对星驰、贾维斯、Chatflows 的 `auth_user` 内嵌 Bearer 做严格白名单提取，Chrome 文件被独占锁定或权限不足时不做卷影副本兜底（lib 无 VSS 实现），而是按 EBUSY/EACCES/EPERM/ENOENT 分类记入扫描统计（busy/permission/missing），并提示完全退出 Chrome 后重试或改用调试浏览器。覆盖 AnyRouter、OmniAi、星驰API、ChatflowsAI、AgentRouter、轻享AI、AI福利站、贾维斯、OpenAstra、API.CN.COM、FreeGG、淘淘AI、NBAPI、ChatAnywhere 共 14 个站点；不读取密码库或把任意 Cookie 猜成令牌。CDP 备用路径同样只读取明确白名单 Local Storage 键，New API 的 HttpOnly Cookie 仅在调试浏览器下读取。AgentRouter 的浏览器/宿主访问令牌仅能查余额，签到需保存账号密码走重登协议，开启 Turnstile 时只能手动；Sean AI 的 HttpOnly 会话不参与普通 Chrome 扫描，可在站点详情粘贴 Cookie，或在「添加账号」选择账号密码自动登录签到；ChatAnywhere 无每日签到接口，仅支持 Bearer 读取概览余额，免费 Key 需在网页绑定 GitHub 领取；KEY RUO 保持 Telegram 手动。登录态为一次性快照，续期/换设备后需重新读取。

6. **受限 iframe 的原生交互限制（已修复）**：magpie 页面沙箱不提供 `allow-modals` / `allow-forms` 时，原生 `confirm` 返回 false、`prompt` 返回 null，原生表单 submit 不触发。删除/分组/标签改用页面内对话框；账号、资料、自动化设置与对话框确认均用普通按钮 click 直接提交，保留 submit 兼容。对话框使用背景 inert 与 Tab 焦点循环，避免确认期间修改选中集合。回归脚本在无这两个 sandbox 权限的真实 Chromium 下逐按钮验证。

7. **六站 HttpOnly Cookie 协议与浏览器读取的坑（审计事实与修复状态，详见 `docs/audit-2026-12-20.md`）**：六站指 AnyRouter、OpenAstra、API.CN.COM、FreeGG、淘淘AI、ChatAnywhere（`COOKIE_SITE_IDS` / `LAUNCH_URLS`）。以下改动均为当前工作树未提交改动（未 commit），审计未请求真实站点、未读取真实凭据。
   - **New API Cookie 路径 /api/user/auth、轮换、Origin/Referer**：`new_api_refresh` 的 Path 通常是 `/api/user/auth`，CDP `Network.getCookies` 路径敏感，必须同时传根 origin 与换票 URL（默认 `/api/user/auth/refresh`），否则漏读。`resolveAuth` 改为 Cookie 直连优先（先 GET `/api/user/self`，成功即复用为 preflight），不再每次 POST refresh，避免轮换使旧 Cookie 失效；仅直连失败才换票，换票带站点自身 `Origin`/`Referer`（绝不接受外部传入，防 403 `AUTH_ORIGIN_FORBIDDEN`），409 `AUTH_REFRESH_RACE` 按 80/200/500ms 重试，404 回退 `New-Api-User`+Cookie，401/409 归 `login_required`。换票响应 `Set-Cookie` 由单次操作 cookie jar 吸收（仅成功、同源、非私网，不吸收挑战/错误 Cookie、不跨账号共享）；换票缓存键为 `origin+sha256(cookie)`、TTL 5 分钟提前 60s 失效。回归：`tests/protocol-integrity.test.mjs` P2/P3 用例。
   - **ChatAnywhere 无签到、`ca_console_rt`/refresh**：站点为 `manual-only`，无每日签到接口，`bearer.checkin` 直接返回 `manual_required`、不发写请求；仅 `POST /api/console/overview` 读概览余额（`quotaFields:["balance"]`），免费 Key 需在网页绑定 GitHub 领取。响应 `{code:0,data}` 信封，HTTP 200 + code 40100/40101/40102 归 `login_required`。HttpOnly Cookie 只有 `ca_console_rt`（`CHATANYWHERE_COOKIE_NAMES`），换票路径为 `/api/console/auth/refresh`（区别于 New API 默认路径）；Local Storage 的 `chatanywhere-session` 仅作 legacy 读取。
   - **AnyRouter WAF Cookie**：全站阿里云 ESA WAF，自动请求需导入含 `acw_sc__v2` 的整段浏览器 Cookie；白名单含 `acw_sc__v2`/`acw_sc__v3`/`acw_tc`/`cdn_sec_tc`/`cf_clearance`/`__jsluid_s`/`__jsl_clearance_s`。缺 WAF Cookie 会被 200 HTML 挑战拦截，`http.mjs` 将 arg1/acw_sc__v2/aliyun/cloudflare 等挑战页判为 `verification_required` 并提示浏览器手动签到（不绕过风控）。
   - **Turnstile / 签到关闭对自动签到的限制**：`checkin.mjs` 对 `balance-only` 站点在非 probe 时一律 `inactive/doNotRetry`，绝不发签到写请求；`newapi.mjs` 见 `self.checkin_enabled === false` 直接 `disabled`，不读签到状态、不占位、不发 POST；AgentRouter 重登前 GET `/api/status`，`turnstile_check === true` 即 `verification_required`，不登出/登录。API.CN.COM 因 `turnstile_check=true`、FreeGG/淘淘AI 因 `checkin_enabled=false` 已降级为 `balance-only`（仅刷新额度）。Turnstile token 纯 HTTP 无法生成，是能力边界；站点开启签到并实测成功后才改回自动。
   - **CDP 只读 loopback、不读密码库**：生产路径只走 `http://127.0.0.1:9222/json/list` + WebSocket 只读命令（`Runtime.evaluate` 固定白名单脚本、`Network.getCookies`）；端点仅接受 loopback 且端口 9222（WS 发现 9222/9333）、拒绝 userinfo/hash/非 http；不导航、不登录、不写 Cookie、不发上游请求。「接管 Chrome」只复制 Cookies/Local Storage/Preferences/Local State（含 `-journal/-wal/-shm`），**明确不复制 `Login Data` 密码库**；本机 leveldb 直读同样只读 Local Storage 白名单键、不读密码库、不访问站点；Chrome 独占锁定按 EBUSY/EACCES/ENOENT 分类提示退出 Chrome 或改用调试浏览器。普通 Chrome 无法后台读 HttpOnly Cookie 是安全边界。
   - **任何凭据不外泄**：`result.mjs` `sanitizeResult` 对 message/detail/serverMessage 做精确 secret 替换 + Bearer/sk-/JWT/query-token 正则脱敏，`checkin.mjs` 对适配器结果与 probe 错误统一脱敏；浏览器预览只露 uid/email 首字符，导入回执不含令牌，单页错误不外泄；敏感键进 `FORBIDDEN_KEY` 黑名单。**未修的残余边界**：脱敏只清顶层三字段、短 secret（<4 字符）不替换、嵌套对象不递归（`docs/audits/state.md` §9）；凭据静态明文落盘、Windows `0600` 非 ACL（`docs/audits/security.md` S-01）。本次审计记录仅含 Cookie 名/路径/状态，无真实凭据。

8. **定向回归并发漂移（已修复，2026-12-20）**：审计时 `tests/new-sites.test.mjs:12` 的 FreeGG `checkinPath` 期望 `/dashboard/overview`，与 `lib/sites.mjs` 当前 `/profile` 不一致。测试已按当前站点定义同步，并覆盖六站定义与协议；全量 `node --test tests/*.test.mjs` 现为 455 pass / 0 fail。

9. **六站导入与余额展示收口（2026-12-21，未提交）**：`new_api_has_session` 与 WAF Cookie 只作为辅助项随真鉴权 Cookie 导入；仅有提示/WAF/异站 Cookie 不生成候选。候选身份键与 `expiresAt` 只取真鉴权 Cookie，WAF 轮换不会制造重复账号；本地页面即使覆盖全部 origin，若 Cookie 站点只有空壳仍会读 CDP。本地 profile 与 CDP 标签按原始页面边界分别解析，避免同一 origin 不同账号互相拼接身份/令牌/Cookie。UI 按站点显示余额单位：ChatAnywhere 概览 `balance` 原值以 ` CA` 显示（前端证据 `toFixed(2)+" CA"`，无缩放，1 CA = 1 RMB），OpenAstra 用 `🍥`，淘淘AI 用 `¥`，其它 New API 站点仍按 500,000 = $1；不同单位不合计。淘淘AI 对中国大陆出口的 403 `region_not_supported` 归为 `region_blocked`，New API 与 Bearer 路径均不再误报人机验证；Bearer 区域限制会复位 posted claim 后再释放，允许当天立即重试。淘淘AI 当前 `checkin_enabled=false`，保持 `balance-only`，不发起签到 POST。全量 `node --test` 489 pass / 0 fail，`node scripts/check.mjs` 321 checks passed。
10. **ChatAnywhere HttpOnly Cookie 链路尚未闭环（已知限制）**：`ca_console_rt` 可经调试浏览器 CDP 按 `/api/console/auth/refresh` 路径读出，但站点 `authKinds` 仍为 `browserOnly`/`bearer`，存储层会拒绝 `cookie` 类型，`bearer.readBalance` 也只接受 Bearer。因此目前 ChatAnywhere 自动导入/余额刷新请用 Bearer API 密钥；Cookie 换 accessToken 的响应格式与轮换规则尚未取得真实凭据验证，不能宣称已支持。普通 Chrome 无法后台读取该 HttpOnly Cookie。


11. **2.5.7 浏览器登录态与标签页收口（2026-12-24）**：
   - Chrome 登录态保持：新增 `lib/cookie-persist.mjs`，服务启动后每 60 秒及预览/导入/启动调试浏览器时，把调试浏览器中 GitHub / Linux.do 与支持站点的会话 Cookie 用 CDP 续期 30 天，解决会话 Cookie 重启即掉的问题。
   - 调试浏览器标签不再泛滥：点站点「打开并读取登录态」只由 `/api/open` 打开当前站点一个网页，前端不再额外调用启动全部站点；`openInCdpBrowser` 优先复用同站点已有标签并激活，重复点击不新建重复页。「启动调试浏览器」接口默认只开一个 `about:blank` 标签。
   - Cookie 读取覆盖与稳定性：`COOKIE_SITE_IDS` 扩到全部受支持站点，CDP 读取 Local Storage 与 Cookie 复用同一 socket 并及时关闭，修复部分站点因 Cookie 未读或 socket 泄漏导致永远读不到登录态。
   - LevelDB `.log` 记录 CRC 同时兼容 Chromium（`type+data`）与通用 LevelDB（`data+type`）两种掩码顺序，避免刚写入、尚未 compact 的登录态记录被误判为坏块丢弃。
   - 本地「打开」路由优先在 CDP 调试浏览器中打开 Cookie 型站点；读取不到时回退系统默认浏览器，并明确提示 Cookie / 凭据粘贴路径。回归：`node --test tests/*.test.mjs` 492 pass（`server.test.mjs` 单独复跑 13/13 pass），`node scripts/check.mjs` 327 checks passed。

12. **2.5.8 数据目录漂移与测试副作用收口（2026-12-24）**：
   - **事故复盘**：12/20 的 6 个账号实际写在旧宿主配置根下的 `aicoding-console` 目录（独立于用户主目录的 magpie 配置根）；当前固定目录 `~/.config/magpie/aicoding-console` 于 12/23 09:09 才重建，里面只有 `.console-key` 与空 `state.json`，从未落盘 `credentials` 文件（NTFS MFT 全盘核对无旧记录）。根因是 `defaultConfigDir` 依赖 `XDG_CONFIG_HOME`/cwd，宿主启动方式不同就换目录。已从 12/23 Chrome 快照 Local Storage 与 magpie 宿主登录恢复 6 个账号并实测余额刷新成功。
   - **修复**：新增 `lib/config-dir.mjs`。默认目录固定锚定 `~/.config/magpie/aicoding-console`，不再读 `XDG_CONFIG_HOME`/cwd；启动时若固定目录无账号/事件/凭据，而旧 XDG 目录（`<xdg>/magpie/aicoding-console` 或旧布局 `<xdg>/aicoding-console`）有数据，自动迁移一次：空目录整体复制（覆盖前备份为 `.before-migrate-*.bak`），两边都有数据时按账号 id 并集合并、目标优先只补缺失。显式 `configDir` 原样使用；固定目录已有数据时不反复合并，避免已删除账号复活。
   - **测试隔离**：`startService` 新增可注入的 `openImpl` / `openInCdpImpl` / `launchBrowserImpl` / `takeoverImpl` / `persistCookiesImpl`；`node --test`（`NODE_TEST_CONTEXT`）下默认替身拒绝真实浏览器启动/配置接管并跳过 Cookie 续期。此前 `tests/server.test.mjs` 的 `/api/open` 会真实复制本机 Chrome 配置并在临时目录启动 Chrome 占用 9222，既造成临时目录 EPERM 偶发失败，也让「读取浏览器登录态」读到空临时 profile。现 `tests/server.test.mjs` 全部显式注入替身，并新增「测试进程默认拒绝真实浏览器启动」回归；跑完全量测试后 9222 保持空闲。
   - **回归**：新增 `tests/config-dir.test.mjs`（7 项）与 server 路由隔离回归；全量 `node --test --test-concurrency=4 tests/*.test.mjs` 502 pass / 0 fail，`node scripts/check.mjs` 333 checks passed。

13. **2.6.0 对标社区同类插件的调度/异常/月报增强（2026-12-24）**：
   - **调研对标**：`barry130/magpie-checkin-auto`（12 渠道、按账号调度、代理、用量分析）、`xinchen6666/agentrouter-checkin`（流水核验奖励、异常中心、月报、Bot）、`xuekeli1107-gif/magpie-auto-checkin`（任意时间点、补签、断点恢复）、`panxunying/anyrouter-auto-checkin`（浏览器扩展沿用会话、KEY RUO 自动化）、`connoryang331/magpie-auto-checkin`（NewAPI/Sub2API 分支指纹）。
   - **调度增强**：`lib/state.mjs` 新增 `times`（最多 6 个）、`days`、`catchUp` 与 `normalizeSettings` 兼容单点旧 `time`；`lib/scheduler.mjs` 支持多时间点、当日补签（只补当前周期，不跨日重复领旧奖励）、按账号 `schedule.mode=inherit|custom|off` 与 `retryDelaysMin`；`state.sites[siteId].autoSlots` / `accountRetry` 持久化，单时间点仍写 `autoPeriod` 保持旧行为。
   - **异常中心与一键重登**：新增 `lib/issues.mjs` 与 `/api/issues`，聚合登录态失效、会话过期/7 天内到期、验证码、接口变化与重试耗尽，脱敏密钥输出；`/api/accounts/relogin` 复用 `/api/open` 的精确 URL 校验和调试浏览器打开逻辑，并尝试 `importForSite(site.id,{refresh:true})`。
   - **月报**：新增 `lib/report.mjs` 与 `/api/report?month=YYYY-MM[&format=csv]`，仅把账本流水确认增长的额度计入 `confirmedQuota`，站点回报单列 `reportedQuota`，附按日/按站点/按账号表与 CSV 导出。
   - **测试与可用性**：新增 `tests/advanced-features.test.mjs`（8 项）；修复嵌套弹层 `modalOpen` 未解除前层 `inert` 的真实缺陷；修正 `scripts/test-ui-buttons.py` 折叠区操作、脏编辑确认与浏览器自动导入断言并新增 3 组新功能回归；新增 `README.en.md`，GitHub 仓库打 `magpie-plugin` topic。全量 `node --test --test-concurrency=4 tests/*.test.mjs` 510 pass / 0 fail，`scripts/check.mjs` 345 checks passed，`scripts/smoke-ui.mjs` 24/24，`python -X utf8 scripts/test-ui-buttons.py` 55/55 PASS。
