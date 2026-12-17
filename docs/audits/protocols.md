# AI管理站 v2.0.1 协议审计报告

- 审计日期：2026-12-16（Asia/Shanghai）
- 审计范围：`lib/protocols/*.mjs`、`lib/checkin.mjs`、`lib/sites.mjs`；仅为确认影响而阅读 `lib/server.mjs`、`lib/store.mjs`、`lib/claims.mjs`、`lib/scheduler.mjs` 与测试。
- 方式：只读静态审计 + GitHub 上游对照 + 纯内存 mock 探针；未调用任何 magpie 命令，未登录或请求任何真实福利站，未改源码，只新增本报告。
- 行号基线：开始时 HEAD `f16fb19`；审计期间其他会话推进到 `2f0deba` 并改了 server/UI 等文件，但 `lib/protocols/*`、`lib/checkin.mjs` 未变，`lib/sites.mjs` 仅版本常量由 2.0.1 改为 2.0.2，行号不受影响。范围文件 SHA-256 前缀：`bearer.mjs 3a8930cbb9502b95`、`http.mjs 6d0de7eb1a4dfa5e`、`newapi-relogin.mjs e87e9c50ab8f8050`、`newapi.mjs 00314784adb7781e`、`registry.mjs dd05021715fe3b2c`、`sub2api.mjs 12d8e76476688f7b`、`checkin.mjs 5e46a34e6933e5fd`、`sites.mjs 8721dbb0487d6a71`。

## 0. 上游基线

| 上游仓库 | 本次读取的提交 | 用途 |
|---|---|---|
| `panxunying/anyrouter-auto-checkin` | `2b1b787562a3aa0ccd0662f508b09b5822327de7`（2026-12-16，v2.6.0 提交） | New API / AgentRouter 重登 / Sub2API 五变体 / 九站事实表 |
| `ThedoRap/free-riding-agent` | `e48db097994f535fd9fda243ecf3fca061097122`（2026-12-05） | CodeBuddy CN、MiniMax、ZCode、StepCode 的端点、头、字段、判定 |
| `zhuweiyou/codearts2api` | `71bb9f4f329054cc5f5f4e5ce0c2061987f6f436`（2026-12-16） | 薄封装；`package.json:36` 锁定 `git+https://github.com/iJetLi/dsh-providers-hub.git#074791899fbd7450d74adb36eed4fd9f2c1cba5d`（GitHub 现规范名为 `iJetLi/dsh-providers-hub`），CodeArts 真协议读该提交的 `src/codearts-credits.ts`、`src/sign.ts` |

关键上游行号：`anyrouter-auto-checkin/lib/page-client.js:365-448`（传输/分类）、`459-682`（重登）、`687-989`（Sub2API）、`994-1143`（New API）；`free-riding-agent/accounts/tasks.js:13-18,32-40,107-212`（CodeBuddy）、`266-330`（MiniMax）、`409-675`（ZCode）；`free-riding-agent/gateway/stepcode.js:1771-1860`（StepCode `/usage`）；`iJetLi/dsh-providers-hub/src/codearts-credits.ts:23-26,80-150,708-855`、`src/sign.ts:189-238`（CodeArts）。

## 1. 结论摘要

1. **九个 anyrouter 系站点的静态事实表基本正确**：origin、protocol、resetHour、checkinPath 与 `anyrouter-auto-checkin/lib/sites.js:1-124` 一致；`newapi.mjs` 的 cookie→access_token、`AUTH_REFRESH_RACE` 80/200/500ms 重试、legacy `New-Api-User` 回退、签到判定与余额复核，以及 `sub2api.mjs` 的五条状态/领取路径和 `X-User-UI-Request` 条件，均与上游高度一致。问题主要在**状态持久化、并发刷新、重登会话、通用 bearer 站点**。
2. **三个 supported-server 家族存在会直接导致失败/凭据损坏的缺陷**：AgentRouter 重登没有 Cookie 罐也不 logout；Sub2API 的独立余额刷新会丢弃轮换后的 refresh_token。
3. **实验性 bearer 适配器只是占位，不是可工作的协议实现**：CodeBuddy、MiniMax、ZCode 的专用端点/头/字段均缺失，通用分类器还把真实成功判成 `inactive`，把 `claimed:false` 判成成功。
4. **CodeArts 被标为 manual-only 是产品能力缺口，不是协议上不可自动化**：上游已有 AK/SK/security_token 的华为云签名实现，领取后还必须按条件调用 `/v1/ops/confirm`。
5. **StepCode 的“仅额度查询”当前也读不到额度**：路径正确，但解析器只找顶层数值字段，真实 `/usage` 是 `plan`/`quota.windows`/`quota.credit_buckets` 嵌套结构。

## 2. 问题清单（按严重度）

| ID | 级别 | 位置 | 一句话问题 |
|---|---|---|---|
| P-01 | P0 | `lib/protocols/newapi-relogin.mjs:30-76`；`lib/protocols/http.mjs:31-59` | AgentRouter 登录后不保存/回传 Cookie，也不调用 logout，后续 self/log 在 Node 中无会话 |
| P-02 | P0 | `lib/checkin.mjs:63-84`；`lib/protocols/sub2api.mjs:24-45,242-255` | 独立余额刷新可轮换 token，但 `onCredential` 未透传，新 token 丢弃，下一次旧 refresh_token 失效 |
| P-03 | P0 | `lib/protocols/bearer.mjs:46-61`；`lib/sites.mjs:107-132` | 通用 bearer 分类器不懂业务码/`data.credit`/`claim_result`，真实成功→inactive，`claimed:false`→success |
| P-04 | P0 | `lib/protocols/bearer.mjs:37`；`lib/sites.mjs:69-74` | ZCode 直接 POST `{}` 到 claim；缺活跃事件、current、preview、`plan_id`、必要头与稳定 UUID |
| P-05 | P1 | `lib/protocols/newapi-relogin.mjs:59-86` | `observedIncrease` 永远为 false，且没有登录前基线；额度已涨仍判 failure，并白打三次 self |
| P-06 | P1 | `lib/protocols/bearer.mjs:9-20,37`；`lib/sites.mjs:57-62` | CodeBuddy 不从 JWT `sub` 生成 `X-User-Id`；`statusPath` 完全没用，未做状态预检/回读与企业版分流 |
| P-07 | P1 | `lib/sites.mjs:63-68`；`lib/protocols/bearer.mjs:37` | MiniMax 的 status/claim 都缺 `?timezone_offset=28800&is_desktop=1&client=desktop`，未识别 `base_resp.status_code=1004` |
| P-08 | P1 | `lib/protocols/bearer.mjs:64-79`；`lib/sites.mjs:81-85` | StepCode `/usage` 返回嵌套 plan/quota，`readBalance` 只扫顶层 quota/balance 等，永远 null→inactive |
| P-09 | P1 | `lib/sites.mjs:75-80`；`lib/protocols/bearer.mjs:24-26` | CodeArts 直接放弃自动化；缺签名器、账户查询、claim/confirm 与 AK/SK 凭据类型，手动打开还是 API 路径 |
| P-10 | P1 | `lib/protocols/sub2api.mjs:8-73,242-255` | 刷新无按账号单飞/锁，也不重读已落盘的新 token；并发 401 会用同一个一次性 RT 刷新两次，假失败 |
| P-11 | P1 | `lib/protocols/http.mjs:20-67`；`lib/protocols/newapi.mjs:111-115`；`lib/protocols/sub2api.mjs:200-206`；`lib/protocols/bearer.mjs:37-39` | 外层超时/取消与“尚未发出”共用 `aborted`；POST 已发出后被外层 abort 会释放占位，存在重复领取风险 |
| P-12 | P1 | `lib/checkin.mjs:52-59`；`lib/result.mjs:47-54` | 适配器在 claim 后抛异常时占位保持 pending；下一次 blockedByClaim 返回 outcome=already，服务端会当完成，未知结果被洗成已签到 |
| P-13 | P2 | `lib/checkin.mjs:74-78`；`lib/protocols/sub2api.mjs:242-254`；`lib/protocols/newapi.mjs:149-159` | probe 把 401/429/网络错统一吞成 null→inactive，丢失 login_required/重试语义；newapi 额度读取也缺账号归属校验 |
| P-14 | P2 | `lib/protocols/newapi.mjs:16-45,149-159` | Cookie 模式每次 checkin/probe/balance 都重新 POST auth/refresh，不缓存 access_token、不单飞、不吸收 Set-Cookie |
| P-15 | P2 | `lib/protocols/http.mjs:45-59,69-115`；`lib/sites.mjs:115-132` | 丢弃 Retry-After；429 在通用 bearer 被归为不可重试 interface_changed；多处先做全文字符串匹配再做状态码/业务码判断 |
| P-16 | P2 | `lib/protocols/http.mjs:16,25-27`；`lib/protocols/*` 各调用点 | 所有站点硬编码 15s/请求，没有按端点/站点配置；上游任务型请求用 25s，且本地外层总预算 45s 可能在写请求途中触发 |
| P-17 | P2 | `lib/protocols/bearer.mjs:64-70`；`lib/sites.mjs:57-74` | 通用站点无 OAuth 续期能力，短期 bearer 过期只能手工重登；`readBalance` 只认 `credential.value`，不认 `accessToken` |
| P-18 | P2 | `lib/protocols/sub2api.mjs:24-27,34-44`；`lib/server.mjs:205` | 轮换 token 写盘失败被 `try/catch{}` 静默吞掉；仍返回成功，下一次才暴露 login_required |

> 下表及后续章节中，`P-11/P-12` 属于审计范围内发现的编排安全补充，建议与协议修复一起处理。

## 3. 逐协议对照与修法

### 3.1 New API / AnyRouter（`newapi.mjs`）

**做对的部分**

- Cookie 模式先 `POST /api/user/auth/refresh`；遇到 HTTP 409 + `AUTH_REFRESH_RACE` 按 80/200/500ms 重试（`newapi.mjs:19-27`），对应上游 `page-client.js:1000-1010`。
- 404 时要求 `account.metadata.userId` 并走 legacy `New-Api-User + Cookie`（`newapi.mjs:32-34`），与上游 `1016-1023` 一致；Node 无浏览器 localStorage，要求额外保存 X-User-Id 是合理差异。
- `/api/user/self` 校验 `success===true` 与合法 id，检查账号归属；签到前 GET `/api/user/checkin?month=`，识别 disabled/already；POST `/api/user/checkin` 404 回退 `/api/user/sign_in`；成功/已签后最多 3 次 self 复核 `quota + used_quota` 变化（`newapi.mjs:63-146`），与上游 `1049-1141` 同构。
- Bearer 直通路径不是上游浏览器扩展的路径，但作为服务端适配合理；未发现必须补的 `New-Api-User`（上游拿到 access_token 后也只发 Authorization，`page-client.js:1024-1031`）。

**问题**

1. **P-14 重复换票**：cookie 每次调用都重新换 access_token。checkin 一次 + 独立 balance 一次至少两次 POST refresh；并发时更容易撞 `AUTH_REFRESH_RACE`，还额外吃 80/200/500ms 退避。上游浏览器有 Web Locks 串行刷新并复用 localStorage（`page-client.js:1000-1010,714-744`）。本地没有跨调用缓存或锁。
   - 修法：按 `sha256(cookie)` 建进程内缓存 `{accessToken, exp}`（JWT exp 或保守 5 分钟 TTL，提前 60s 过期），同 key single-flight；换票失败立即失效。若响应轮换 Cookie，需吸收 `Set-Cookie` 并通过 `onCredential` 写回。缓存键不能只用站点 id，避免多账号串票。
2. **P-13 额度探针缺归属校验**：`checkin` 在 `newapi.mjs:70-75` 校验 `expectedUserId`，但 `readBalance` `149-159` 不校验 `account.metadata.userId`，cookie 绑错账号时会把别人的余额记到此账号。修法：`readBalance` 复用同一归属判定，不匹配返回明确 `account_changed`（或 null 且 probe 报错，不要静默 ready）。
3. **P-15/P-16 重试与超时**：refresh 409 的退避是唯一有语义的重试；429/5xx 只靠调度器 10/30/120 分钟，完全不看 Retry-After。修法见 §5。

### 3.2 Sub2API 五变体（`sub2api.mjs`）

**与上游一致的部分**

- `ensure`：无 access 先 refresh；距过期 ≤30s 且有过期时间则提前 refresh（`sub2api.mjs:61-70`，上游 `751-756`）。
- `refresh`：`POST /api/v1/auth/refresh`，`{refresh_token}`；成功条件 `ok && code===0 && data.access_token`；吸收可选 `refresh_token` 与 `expires_in`（`28-45`，上游 `714-749`）。
- 401 刷新后重放一次（`50-57`，上游 `763-772`）；`X-User-UI-Request: 1` 仅用于 redeem 全路径与 perks 的 `/api/v1/` 路径（`48-49`，上游 `760-762`）。
- 五个状态/领取端点及字段：custom `/api/checkin/status` + `/api/checkin`（period_key/history/amount/checked_in/can_checkin）；user `/api/v1/user/checkin`（today/amount/claimed_today）；check-in `/api/v1/check-in/status` + `/api/v1/check-in`（check_in_date/today_reward/checked_in_today）；redeem `/api/v1/redeem/checkin`（date/history.items/reward/checked_in）；perks `/perks/api/status` + `/perks/api/checkin`（today/amount/done/banned/already/capped）。均与上游 `811-934` 一致。奖励 `reward_amount + koi_win.amount`、`reward`、`amount`、`claimed + used` 复核也一致。

**问题**

1. **P-02（最严重）余额探针丢轮换 token**：`checkAccount` 路径由 server 传入 `onCredential`（`lib/server.mjs:202-206`），但 `probeBalance` 只向 `adapter.readBalance` 传 `{site, account, credential, fetchImpl, signal, now}`（`checkin.mjs:75`），没有 `onCredential`。`createSub2Session.persist` 里 `ctx.onCredential?.(...)` 于是静默 no-op（`sub2api.mjs:24-27`）。`readBalance` 先 `ensure()`（`247`）再 `/auth/me`（`249`）；只要这次 ensure 用了 refresh_token，服务端返回的新 `refresh_token`/`access_token`/`expiresAt` 全丢，但本次余额能读成功，返回 `ready`。下一次签到/刷新仍拿旧 RT；若上游一次性轮换，直接 `login_required`。这直接推翻 `docs/known-issues.md:10` “已做 401 重试与错误归类”的安全感。
   - 证据：内存探针用 RT1 调 `probeBalance`，mock refresh 返回 AT2/RT2；结果 `outcome=ready, balanceQuota=750000`，请求为 `POST /api/v1/auth/refresh | GET /api/v1/auth/me`，传入的 `onCredential` 回调次数 **0**。
   - 修法：`probeBalance` 接收并透传 `onCredential`、`sleep`；server 的 `runProbe` 传 `(cred)=>store.updateCredential(account.id,cred)`。更稳妥：`readBalance` 返回 `{value,...,credentialUpdate}`，由编排层统一持久化；只有写盘成功才清掉旧 RT 的失效标记，写失败要显式告警/不谎报持久化成功。
2. **P-10 并发刷新会打死一次性 RT**：`createSub2Session` 每个调用各建一份 `refreshToken/accessToken` 闭包，没有锁、不重读 store；`ensure` 和 401 分支都可能 refresh。server 的手动 `/api/checkin`、`/api/balance` 与调度器并未按账号全局串行（`runAccounts` 只保证单次调用内顺序）。两个并发请求同时 401，会用同一 RT1 发两次 refresh：一个成功写 RT2，另一个失败并把结果报成 `login_required`；若两者都基于旧快照写回，还可能覆盖新 RT。上游用 `navigator.locks` + 重读 localStorage 最新值 + `latest.accessToken !== failedToken` 复用新票（`page-client.js:714-723`）。
   - 修法：按 `localAccountId`（或凭据哈希）做进程内 single-flight；刷新函数拿锁后重读 `store.getCredential(account.id)`，若 accessToken 已变且未临期直接用新票，不重复用旧 RT。`persist` 前比较代际/旧 RT，禁止旧快照覆盖新快照。401 重放前确认使用的是刷新后的 token。
3. **P-18 写盘失败被吞**：`persist()` 的 `try{ctx.onCredential?.(...)}catch{}`（`24-27`）和 server 回调的 `try{...}catch{}`（`server.mjs:205`）双层吞错；写盘失败时仍继续成功，轮换 token 已永久丢失。修法：让 `onCredential` 返回成功/抛错；失败时至少把结果标成 `ambiguous`/持久化失败并保留内存新票，记录脱敏事件，不能静默当已保存。
4. **P-13 探针吞错误**：`readBalance` 对 refresh 网络错、401、限频一律 return null（`246-250`），`probeBalance` 再统一 `inactive/未能读取额度`（`checkin.mjs:76-78`）。用户无法区分登录失效、网络问题、限频。修法：readBalance 返回 `{error}` 或让 probe 调 `checkin({operation:"probe"})` 复用现有精确分类（`sub2api.mjs:75-99` 已有 probe 分支）；不要用 null 表示所有失败。

### 3.3 AgentRouter 重登（`newapi-relogin.mjs`）

上游是浏览器页内执行：`fetch(origin+path,{credentials:"include"})` 自动带/收 Cookie（`page-client.js:369-378`）；先读现有会话 `/api/user/self`，再查当天日志，已签直接返回，不重登（`486-525`）；有会话且需要补签时先 `GET /api/user/logout`（带 `New-Api-User`），sleep 300ms，再 `POST /api/user/login?turnstile=`（`557-568`）；登录后以登录前 quota/used 为基线，算 `creditDelta = Δquota + Δused`，>0 才置 `observedIncrease=true` 并提前 break（`630-637`）。

**本地缺陷**

1. **P-01 无 Cookie 罐 + 无 logout**：
   - `rawFetch` 只用显式 headers，返回对象不包含 `Set-Cookie`，也没有 cookie jar（`http.mjs:31-59`）。Node 的全局 fetch 不会像浏览器那样自动保存 Cookie。
   - `newapi-relogin.mjs:30` 直接密码登录；之后 `65` `/api/user/self` 与 `76` `/api/log/self` 只发 `New-Api-User`，**从不带 Cookie 或 Authorization**。探针记录到 4 个后续 GET 全部 `Cookie=false`，响应明明有 `Set-Cookie: session=abc; HttpOnly`。真实 New API 的会话接口需要会话 Cookie，结果通常是 self 401、refresh 循环直接 break、log 读取失败被忽略，然后返回 failure（若登录响应恰好 `checked_in:true` 则可能表面成功，掩盖问题）。
   - 从未请求 `/api/user/logout`，与“退出重登”语义不符；AgentRouter 的奖励依赖重登动作，且本地也无法通过已有会话做只读探针或已签短路，导致每天重复密码登录。
   - 修法：在 transport 增加账号级 Cookie 罐：解析 `response.headers.getSetCookie?.()`（兼容合并 set-cookie），处理 Max-Age/Expires/Path/Domain 删除与覆盖；后续 self/log 自动带 `Cookie`。登录成功且确认归属后，通过 `onCredential` 把 cookie 持久化到凭据记录（需 store 对 `userPassword` 保留 sessionCookie/cookieExpiresAt，或新增 kind），失败不覆盖旧值。每次先带已存 Cookie GET self + 查今日日志，已签直接 already；需要补签且有会话时先 logout + 约 300ms，再 login。Turnstile 检查必须保持在 logout 之前（本地 `21-25` 已做对）。
2. **P-05 `observedIncrease` 死变量/无基线**：
   - `61` 初始化 false 后，`62-72` 循环只刷新余额，从不比较基线、从不赋值 true；`71` 只在 `loginCheckedIn` 时 break。于是 `84` 的 fallback 实际永远看不到 observedIncrease，`86` 成功条件也缺额度增长。`99` failure 分支却已把最新 `balanceQuota=13,500,000` 返回。
   - 探针：login 返回 `checked_in:false, quota:1000`，随后 self 返回 `quota:13,500,000`、log 为空；结果 `outcome=failure, balanceQuota=13500000, rewardQuota=undefined`，并额外打了 3 次 self。正确行为应识别额度已增长并 success，只打 1 次 self 即 break。
   - 修法：按上游在登出前用已持久化会话读取 `/api/user/self` 得 baseline（balanceBeforeQuota/usedBeforeQuota）；登录后每次 self 计算 `deltaQuota + deltaUsed`，>0 置 observedIncrease=true 并 break。没有旧会话时不能伪造“签到前余额”；可只依赖 `checked_in===true` 或今日日志，并把额度变化标为无法比较而非谎报失败。rewardQuota 的 12,500,000 仅可作为上游同样口径的显示兜底，必须与真实 observedIncrease 区分证据等级。
3. **P-13 userPassword 额度只读不可用**：`readBalance` 对 `userPassword` 直接 return null（`104-107`），scheduler/UI 余额探针永远 inactive。修法：有持久化 Cookie 时用 newapi 的 `/api/user/self` 只读路径；没有会话时返回 `login_required/needs_login` 而非 inactive，只有真正执行重登后才更新余额。

### 3.4 通用 bearer / 手动占位（`bearer.mjs` + `sites.mjs`）

**P-03 通用分类器（`sites.mjs:107-132`）的根本问题**

- `classify` 把整个 JSON 字符串化后做正则，完全不读业务码 `code`、`base_resp.status_code`、`claim_result`、`data.credit` 等权威字段。
- HTTP 2xx 时仅 `body.success===false → failure`；再 `/claimed|签到成功|领取成功|已到账|success|granted/i.test(text)` 判 success，否则 `inactive`。字段名/否定句都会命中，例如 `{"success":true,"data":{"claimed":false}}` 因键名 `claimed` 被判 success。
- ALREADY 在状态码判断之前做全文正则；HTTP 500 的错误文案若含 “already claimed” 也会被当 already。409 无条件 already，未限定具体业务码/端点。
- 403 一律 verification_required，429 最终 interface_changed；企业版/权限拒绝被误报成需要网页验证，限频变不可重试。

纯内存探针（真实导入 `lib/sites.mjs`）：

| 输入 | 当前返回 | 应有语义 |
|---|---|---|
| 200 `{code:0,msg:"ok",data:{credit:100}}` | `inactive` | CodeBuddy 成功（合法 code + credit） |
| 200 `{code:0,data:{credit:0}}` | `inactive` | 有明确业务码与 credit 字段，应走上游成功/回读判定 |
| 200 `{success:true,data:{claimed:false}}` | `success` | 明显不是领取成功 |
| 200 `{base_resp:{status_code:1004,status_msg:"login invalid"}}` | `inactive` | MiniMax 凭据失效/login_required |
| 400 `{code:3001,msg:"parameter error"}` | `interface_changed` | ZCode 参数错（缺 X-Device-Mid/plan_id），应给可操作失败原因 |

修法：删除“全 JSON 关键字猜结果”作为各站点最终判定；`classify` 仅保留传输层状态分类（401/403/429/5xx/HTML），业务码与字段由每站专用解析器负责。若短期保留通用函数，至少：仅对 string message/msg 做文案匹配，不在整个 JSON 上扫；先处理状态码与数字/字符串业务码；把 `success===false` 视为失败而非成功；409 仅在明确 `already` 码时判 already；429 归 server_error 并保留 Retry-After。

**逐站缺口**

#### CodeBuddy CN（`sites.mjs:57-62`）

上游 `accounts/tasks.js:13-18,32-40,107-212`：

- 端点正确：`POST https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status` 与 `POST .../daily-checkin`，body `{}`。
- 头：`Authorization: Bearer <token>`、`X-User-Id: <JWT payload.sub>`、`Content-Type: application/json`、`Accept: application/json`。本地 `bearerHeaders` 只在 `account.metadata.userId` 已手动存在时才发 `x-user-id`（`bearer.mjs:13`），普通只粘 token 的账号没有该头。
- 状态必须先查：`active===false` → 活动未开启；`today_checked_in===true` → 已签，不 POST claim；企业版按响应措辞识别为 skipped，不把 403 一律当验证码。
- 领取后判定：HTTP 2xx 且 `code ∈ {0,200,"0","200"}` 且 `data.credit != null` 才成功；无 credit 但 code 合法要回读 status，`today_checked_in===true` 才判已签/已记录，否则 unconfirmed；HTTP 400 + code 10001 或“已签到”要回读确认 already。本地完全不调用 `statusPath`，且分类错误见 P-03。

修法：新增 `codebuddy` 专用适配器；从 JWT payload 解 `sub`（只读本地 token，不验签用于身份，缺失再回退 metadata.userId），持久化稳定 userId；实现 status→claim→status 回读；正确区分 enterprise/skipped、inactive、already、unconfirmed。`bearerHeaders` 不再承担站点细节。

#### MiniMax（`sites.mjs:63-68`）

上游 `accounts/tasks.js:266-330`：

- 状态：`GET https://agent.minimax.cn/minimax-cloud/api/v1/signin/status?timezone_offset=28800&is_desktop=1&client=desktop`。
- 领取：`POST .../signin/claim?timezone_offset=28800&is_desktop=1&client=desktop`，body `"{}"`，头 `Authorization: Bearer` + `Accept: application/json`。
- 本地 `checkinPath` 没有 query，`rawFetch(site.checkinPath,...)` 无法追加，statusPath 从未调用（`bearer.mjs:37`）。
- 状态字段：`data.days[].is_today/status/points`、`data.signed/signedToday/isSigned/todaySigned`；已签（含 `status===3`）短路。`base_resp.status_code===1004` 或 HTTP 401 → 凭据失效；领取 `claim_result===2` → already；否则 2xx 才算成功（上游还会提取 points）。
- 本地分类器只对 `claim_result:2` 的 JSON 文本有偶然正则命中，不认 `base_resp`，见 P-03/P-07。

修法：专用适配器 + 完整 query；status 短路；解析 `base_resp.status_code` 和 `claim_result`，提取 points 供 reward 展示；429 按 Retry-After 退避。

#### ZCode（`sites.mjs:69-74`）

上游 `accounts/tasks.js:409-675` 的完整流程（本地目前只实现了最后一步的一个空壳）：

1. 仅 Coding Plan JWT（三段式）可领；API Key 直接 skipped，避免无意义请求。
2. 资格前置：`POST https://zcode.z.ai/api/v1/event/report` 两次，`element_name` 分别 `app_launch`、`app_daily_active`；**不带 Authorization**，身份在 body：`event_id` 每次新 UUID、`user_id`（metadata.userId/uid）、`device_mid`、`event_type:"view"`、`event_region:"app"`、`client_timezone:"Asia/Shanghai"`、`client_language:"zh-CN"`、`app_version:"3.14.0"`、`device_os_category:"macos"`、`device_os_version:"14.5"`、`screen_resolution:"2560x1440"`、`mac_id:""`、`marketing_params:"{}"`。失败不阻断 claim，但用于解释 1004。
3. `GET https://zcode.z.ai/api/v1/zcode-plan/billing/current`（带签名平面头）检查在期套餐；仍在有效期则无需 claim（返回类似 checked-in 的展示结果）。
4. `GET .../billing/preview?app_version=3.16.2&platform=darwin-arm64`，解析 `data.plans[].plan_id/name`；404=活动未上线，空计划=暂无可领。
5. 对每个 plan：`POST .../billing/claim`，body **`{"plan_id":planId}`**，不是 `{}`；成功 `code===0`（或非有限业务码且 HTTP ok）；`1003`=已领取；`1005`=今日名额用完，恢复时间在 `data.plan.ends_at`（秒）或 `data.ends_at/data.endsAt`；`3007/3001`=需人工验证/参数错；`404` 活动未上线。
6. 头：`Authorization: Bearer`、`Content-Type: application/json`、`User-Agent: ZCode/3.16.2`、`HTTP-Referer: https://zcode.z.ai`、`X-Title: Z Code@cli`、`X-ZCode-App-Version: 3.16.2`、`X-Platform: darwin-arm64`、`X-Release-Channel: production`、`X-Client-Language: unknown`、`X-Client-Timezone: unknown`、`X-Os-Category: macos`、`X-Device-Mid: <UUID>`。
7. `X-Device-Mid` 必须是合法 8-4-4-4-12 UUID 且跨请求稳定；上游 `zcodeDeviceMid` 校验已有值，否则 `randomUUID()` 并落盘。本地默认 `00000000-0000-4000-8000-000000000000`（`bearer.mjs:7,17`），所有未配置账号共用同一设备 ID；也不校验 metadata 里的非 UUID 值（测试用 `"dev-1"` 竟然通过，`tests/protocols.test.mjs:102-107`）。

修法：新增独立 `zcode` 适配器，不能复用固定 `{}` 的通用 claim；实现事件上报→current→preview→按 plan claim；首次为账号生成并持久化随机 UUID v4；按业务码映射 already/quota_exhausted/verification_required/interface_changed，并把 1005 的 nextAt 交给调度器，避免当天反复撞名额。补齐头清单并做版本协商/集中常量。

#### StepCode（`sites.mjs:81-85`、`bearer.mjs:64-79`）

- 正确：国内站 origin `https://api.stepfun.com`，`GET /step_plan/v1/usage`，`Authorization: Bearer <模型 API Key>`、`Accept: application/json` 与上游 `gateway/stepcode.js:1771-1807` 一致；balance-only 不 POST claim 也是正确的。
- **P-08 解析错误**：真实响应是 `{plan:{state,family,name,subscription}, quota:{allowed,reason,windows:[{id:"five_hour"|"weekly",used_percent,resets_at_ms}],credit_buckets:[{type:"subscription"|"topup",total,remaining,used_percent,resets_at_ms,expires_at_ms}]}}`。本地 `readBalance` 取 `res.data?.data ?? res.data` 后只找顶层数值 `quota/balance/credit/remaining/usable`；`quota` 是对象，`quota()` 返回 null，其他键不存在，最终 null→inactive。内存探针喂入上述真实形状，输出 `outcome=inactive, message=未能读取额度。`。
- 429：上游读取 `Retry-After` 后最多重试一次；本地 rawFetch 无 Retry-After，readBalance 直接 null。
- 修法：专用 `stepcode` 余额解析器，映射 windows 的 usedPercent→已用比例/重置时间，buckets 的 remaining/total→余额与到期时间；保留 `allowed/reason/planState`。不要硬塞进单一 `balanceQuota` 数字时，可在 result 加 `windows/quotaDetails` 扩展，或至少取可解释的剩余额度字段并标注单位。429 仅对只读 GET 按 Retry-After 重试一次。

#### CodeArts（`sites.mjs:75-80`、`bearer.mjs:24-26`）

`zhuweiyou/codearts2api` 自身是薄壳，但锁定上游的 `codearts-credits.ts` 给出了完整可自动化协议（非猜测，注释注明逆向自 CodeArts IDE）：

- 凭据：`access_key_id`、`secret_access_key`、`security_token`（AK/SK/临时安全令牌）；不是普通 Bearer，也不是只能浏览器。
- 端点：
  - `GET https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin`（账户/套餐/积分信息；可裸对象，也可 `{code,data}`）
  - `GET .../v1/ops/delivery?channel=IDE`（活动列表，`data.items`；找 `type === "USER_LOGIN"`）
  - `POST .../v1/ops/claim`，body `{"campaignId": String(activity.campaignId), "channel":"IDE"}`。campaignId 服务端可能下发数字，必须转字符串保留。
  - 若 claim 成功且 `data.id !== null/undefined`：`POST .../v1/ops/confirm`，body `{"campaignId": <同上>}`。不 confirm 积分可能停在待确认，不能算成功。
- 判定：活动列表是权威；无 `USER_LOGIN` 或 `claimable!==true`：`status ∈ {CLAIMED,CONFIRMED,CONSUMED}` → already，否则 inactive（账户是否积分套餐只用于文案，不能作为提前拒绝的硬门禁，实测体验版 `is_credit_package=false` 仍可领）。claim 业务码 `40001`（HTTP 可能 200）→ 今天已领/already；其他非零 code → failed。confirm 失败必须返回“已受理但未确认到账”，不能计成功，也不要自动重发 claim。奖励字段优先 `benefitAmount`，回退 credit/credits/creditAmount/amount/活动 amount。
- 签名（`iJetLi/dsh-providers-hub/src/sign.ts:189-238`）：华为云 APIG `SDK-HMAC-SHA256`。对 method、canonical URI（pathname 末尾补 `/`）、按 key/value 排序编码的 canonical query、按小写名排序的签名头、payload SHA-256 做 canonical request；签名头含 `host`、`x-sdk-date`、`x-sdk-content-sha256`、`x-security-token`，非 GET 加 `content-type: application/json`。StringToSign = `SDK-HMAC-SHA256\n<dateStamp>\n<sha256Hex(canonicalRequest)>`；Signature = HMAC-SHA256(secret_access_key, StringToSign) 的小写 hex；`Authorization: SDK-HMAC-SHA256 Access=<AK>,SignedHeaders=<分号列表>,Signature=<hex>`。
- **易错头**：`Agent-Type: PromptCenter`、`X-Language: zh-cn` 必须在签名完成后追加，**不能**进入 canonical request/SignedHeaders；上游实测一旦签进去会 401 `APIG.0301 verify ak sk signature fail`。`host` 由 fetch 生成，不要手设。
- 本地现状：`capability:"manual-only"`、`protocol:"manual-only"`、`authKinds:["browserOnly"]`；`bearer.checkin` 直接返回 manual_required（`bearer.mjs:24-26`）。`checkinPath:"/v1/ops/claim"` 是 POST API，`/api/open` 却会把它当网页 GET 打开，体验也错误。
- 修法：新增 credential kind（如 `huaweiAkSk`，安全存储 AK/SK/security_token）与 `codearts` 协议适配器；实现上述签名器、delivery→claim→confirm；`readBalance` 可读 `statistics/plugin` 的 `usageTotalPackageCredit` 等 metrics。前端手动入口改指 CodeArts 官方控制台/活动页 URL，不要指 API 端点。短期若暂不实现，至少把 manual-only 的原因与路径纠正，但按上游证据它不应永久归类为不可自动化。

## 4. 编排与传输补充发现

### 4.1 P-11 POST 发出后取消被当成“未提交”

- `rawFetch` 在入口 `signal.aborted` 时返回 `{aborted:true}`（`http.mjs:21`）；catch 中只要外层 signal 已 abort 也返回 `{aborted:true}`（`61`），不区分“尚未 fetch”与“请求体已发出、服务端可能已执行”。
- server 的总超时（45s）通过同一个 signal 传入（`server.mjs:187-206`）；用户取消也走这里。newapi 收到 `sign.error.outcome==="cancelled"` 就 `claims.release`（`newapi.mjs:111-115`），sub2api 同理（`204-206`），bearer POST 也 release（`37-39`）。
- 风险：POST 已到达上游并发放奖励，但客户端在等响应时触发外层超时/用户取消 → 返回 cancelled、释放占位 → 下一次重试再次 POST。虽然底层 fetch 自己的 15s 超时走 networkError 分支不会释放，但外层 45s 或用户取消会。
- 修法：rawFetch 记录 `dispatched`（调用 fetchImpl 之前/之后），POST 已派发后发生取消/外层 abort 返回 `{aborted:true, ambiguous:true, posted:true}`；适配器对这类结果 `claims.finish(...,"unknown")`、`doNotRetry:true, ambiguous:true`，不得 release。仅当确定尚未派发（入口 signal 已 abort、URL 校验失败、构造请求前抛错）才 release。用户主动取消也应显示“请求已发出，结果未知，先查状态”。

### 4.2 P-12 适配器异常把 pending 占位洗成 already

- `checkAccount` 在适配器抛异常时只返回 interface_changed（`checkin.mjs:52-59`），不处理已经建立的占位；若异常发生在 POST 前/后，claim 文件保持 pending。
- 下一次非 force 调用先在 `45-50` 查到 pending，`blockedByClaim` 对 pending/unknown 都返回 `outcome:"already"`（`result.mjs:47-54`，pending 时 ambiguous=false）。server `applyCheckinResults` 见到 already 就把账号标为 completed（`server.mjs:144-146`），未确认结果永久变成已签到。
- 修法：blockedByClaim 区分 `status`：success 才能 outcome already/completed；pending/unknown 返回 `inactive` 或新增 `pending_confirmation` 且 `doNotRetry:true, ambiguous:true`，服务端不得写 completed。checkAccount 的 catch 应查询 claim 状态，若已 claim 则 finish unknown 而不是留 pending；并返回 ambiguous/posted 标记。

### 4.3 P-13 probe 错误吞并

- `probeBalance` 的 `try/catch` 把任何异常变 null，再把 null 统一为 inactive（`checkin.mjs:74-78`）。除 Sub2API 外，newapi 的 `readBalance` 对 401/429/网络错也都 return null（`newapi.mjs:153-156`）。这会让调度器/用户以为“站点没有可读额度”，而真实是登录失效或限频。
- 修法：readBalance 返回带 outcome 的结果或抛结构化错误；probe 保留 cancelled/network_error/server_error/login_required/verification_required，只有业务上确实无余额接口才 inactive。

## 5. 提速、重试、超时、keep-alive 评估

| 维度 | 现状 | 判断与建议 |
|---|---|---|
| keep-alive | 每次 rawFetch 调注入的 fetchImpl，无 `Connection: close`，Node≥22 全局 undici fetch 默认连接池/keep-alive；Bun fetch 也复用连接 | **不是缺失 header 的 bug**，无需手写 `Connection: keep-alive`。同一批签到里的多次请求已可复用连接；若宿主注入的 fetch 不池化，再统一包一个 undici `Agent({keepAliveTimeout:30_000,connections:…})`，不要每次请求新建 Agent。跨 10/30/120 分钟的空闲连接本来就会断，长连接收益有限 |
| 并发 | `server.runAccounts` 逐账号 await（`server.mjs:195-209`），`runProbe` 逐账号 await（`227-235`），手动全站也逐站 await（`364-368`）；协议内状态/领取有依赖必须串行 | 可加**有界并发**：不同账号、不同站点独立请求默认 2–4 路（配置化），按站点限流；同一账号 checkin/probe/balance 必须 single-flight/互斥，尤其是 cookie 刷新与 Sub2API 一次性 RT。不要并发多个非幂等 POST 到同一账号；不要为提速绕过服务端 429/Retry-After |
| 单账号往返 | NewAPI cookie 每次额外 POST refresh；AgentRouter 每次密码登录；Sub2API 探针丢 token 导致下次重登；NewAPI 已签仍先换票+self+status | 持久化 Cookie/access_token 缓存与 TTL；AgentRouter 有会话先 self+log，已签不发 login；Sub2API 修好写回后可在 accessToken 未临期时直接复用；NewAPI 可在缓存命中时省掉每个操作一次 refresh。ZCode 的 current 在期可省掉 preview/claim |
| 轮询 | NewAPI/Sub2API 成功后最多 3 次读余额，延迟 0/1.5/3s；AgentRouter 同样 3 次但未利用增长提前退出 | 保留“立即一次 + 条件退避”用于到账证据；每次比较 Δquota+Δused，增加即 break；AgentRouter 修 observedIncrease 后可从 3 次降为通常 1 次。若 POST 响应已明确给出奖励且账本不要求到账证据，可把后续轮询改成调度器异步复核，避免占用 45s 请求预算 |
| 重试/退避 | 调度器失败重试 10/30/120 分钟（`state.mjs:10,107-114`）；协议内只有 NewAPI auth refresh 409 的 80/200/500ms；无 Retry-After 解析；通用 bearer 429→interface_changed 不可重试 | rawFetch 返回 `retryAfterMs`（解析秒数或 HTTP-date，设上下界）；429/503 优先按 Retry-After，其次指数退避+抖动。**仅只读 GET** 可在剩余预算内自动重试一次（StepCode 上游明确 429 重试一次）；POST 领取绝不自动重试，保持 claim unknown/ambiguous。ZCode 1005 用 `data.plan.ends_at` 作为 nextAt，而非普通失败退避。403 企业/权限按措辞分流，不要重试验证码循环 |
| 超时 | `createTransport` 默认 15s/请求，所有适配器未传 timeoutMs；server 总预算 checkin 45s、balance 20s（`server.mjs:75,187-190,224`） | 按端点分级：普通读取 10–15s；登录/refresh/任务型领取 20–25s（上游 CodeBuddy/MiniMax/ZCode 用 25s）；给每次运行传剩余总预算，剩余不足以安全完成非幂等 POST 时不要开始。超时后若 POST 已派发按 P-11 记 ambiguous，不能当未提交 |
| 取消 | sleep(attempt*1500) 不接 signal；outer abort 只在每次 rawFetch 入口检查 | 将 signal 传入可取消 sleep 和等待；取消/超时后停止后续只读轮询；已派发写请求的结果语义按 P-11 |
| 避免重复登录（长期） | 仅 Sub2API refresh、NewAPI cookie→token；CodeBuddy/MiniMax/ZCode 只接受静态 bearer，没有 OAuth 续期；AgentRouter 无会话持久化 | 优先修 P-01/P-02/P-14；实验性站点若要长期无人值守，需要按各官方客户端 OAuth refresh（free-riding-agent/accounts/refresh.js 已按 provider 实现，如 CodeBuddy CN oauth.refreshUrl=`https://copilot.tencent.com/v2/plugin/auth/token/refresh`）或明确降级为手动更新令牌，不能把过期当站点无额度 |

## 6. 测试盲区与建议回归

现有 `tests/protocols.test.mjs` 的 mock 过于配合实现，未覆盖上述缺陷：

- `12-37` Sub2API 只测 `checkAccount` 且传入 `onCredential`，未测独立 `probeBalance`，所以 P-02 全绿。
- `54-81` AgentRouter 的 mock 不检查 Cookie/请求头，不返回需要会话的 401，login 直接 `checked_in:true`，因此无 Cookie 罐（P-01）与 observedIncrease 死代码（P-05）都测不出。
- `83-94` CodeBuddy 只回 `{message:"签到成功"}`，没覆盖真实 `{code:0,data:{credit}}`、HTTP400+10001、企业版 403、缺 X-User-Id。
- `96-108` ZCode 只测最后 claim 路径，mock 回“签到成功”，还使用非 UUID `dev-1` 且只断言 UA/device 两头；没有 event/current/preview/plan_id/confirm 的契约测试。
- 没有 MiniMax query/业务码、StepCode 真实 `/usage` 形状、CodeArts 签名测试向量或 429 Retry-After 测试。

建议新增纯 mock 回归：①AgentRouter Set-Cookie 往返 + 无 logout 不重登 + 已有今日日志短路 + Δquota/Δused 增长 break；②Sub2API probe refresh 后 store 中 RT 已更新、并发 401 只发一次 refresh、写盘失败不假成功；③每站真实响应样本表驱动（含 `claimed:false` 反例）；④ZCode 调用序列/头/body/1003/1004/1005/3001/3007；⑤StepCode 嵌套用量与 429 重试一次；⑥CodeArts 固定 AK/SK/空 security_token/固定日期/固定 body 的 canonical 与签名向量；⑦POST 已派发后 abort 不 release 占位；⑧pending 占位不得被汇总为 already/completed。另建议修正 `tests/protocols.test.mjs:102` 的 `deviceMid:"dev-1"` 为非 UUID 拒绝用例，成功用例改用合法 UUID。

## 7. 修复优先级

1. **先止血凭据/会话**：P-01 AgentRouter Cookie 罐+logout+会话持久化；P-02 `probeBalance` 透传 `onCredential` 并确认写盘；P-10 Sub2API 单飞+重读最新凭据；P-18 写盘失败不吞。
2. **修重登判定**：P-05 baseline/observedIncrease/提前 break；P-13 probe 错误分类。
3. **实验站点要么真实现要么明确禁用自动领取**：先 ZCode/CodeBuddy/MiniMax 专用适配器与 P-03 分类器下线，再补 StepCode 解析；在此之前 UI 不应把“inactive/成功”当作真实业务结果。
4. **补 CodeArts**：P-09 AK/SK 签名 + delivery/claim/confirm 与额度；修正手动入口路径。
5. **传输与调度**：P-11/P-12 写请求歧义与占位状态；Retry-After、按端点超时、有界并发；补契约测试后再评估提速。

## 8. 本次复核证据（无真实站点请求）

- `node --check`：`lib/checkin.mjs`、`lib/protocols/newapi-relogin.mjs`、`bearer.mjs`、`sub2api.mjs`、`server.mjs` 均 exit 0（审计开始时快照）。
- 纯内存导入真实源码，mock fetchImpl：
  - `classify`：CodeBuddy 成功形状→`inactive`；`claimed:false`→`success`；MiniMax 1004→`inactive`；ZCode 3001→`interface_changed`。
  - `probeBalance` Sub2API：mock refresh 返回 RT2，结果 `ready/750000`，回调计数 `0`。
  - `checkAccount` AgentRouter：`failure/balanceQuota=13500000`；请求序列 `GET status, POST login, GET self×3, GET log`，全部 `Cookie=false`，无 `logout`。
  - `probeBalance` StepCode：真实嵌套 `/usage` 形状→`inactive/未能读取额度。`
- 未运行仓库测试套件（部分测试会落盘临时目录），避免违反只读约束；测试盲区由静态阅读 `tests/protocols.test.mjs` 得出。
