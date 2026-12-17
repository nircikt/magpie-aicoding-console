# 性能红队审计报告：签到 / 余额探测

- 审计对象：`magpie-aicoding-console`，快照 HEAD `2f0deba`（tag `v2.0.1`），Node `v24.21.0`，Windows。
- 审计范围：`lib/scheduler.mjs`、`lib/checkin.mjs`、`lib/protocols/*.mjs`、`lib/server.mjs`；为确认阻塞点和持久化成本，连带检查了 `lib/store.mjs`、`lib/state.mjs`、`lib/claims.mjs`、`lib/result.mjs`。
- 方法：只读源码 + 系统临时目录基准脚本（mock `fetchImpl`、本地回环 HTTP、临时 `configDir`）。未连接真实上游、未调用 `magpie`、未改任何源码或配置；仓库内只新增本报告。
- 基线：现有 6 个测试文件共 52 项全部通过（`node --test tests/console.test.mjs tests/protocols.test.mjs tests/server.test.mjs tests/state.test.mjs tests/claims.test.mjs tests/quota-ledger.test.mjs`），但没有任何并发、超时隔离、去重、缓存或事件循环阻塞断言。

## 0. 结论摘要（按严重度）

| 级别 | 发现 | 实测 / 静态证据 | 核心修法 |
|---|---|---|---|
| P0 | 批级串行 + 批级单超时：慢账号拖死同批后续账号；跨站点也串行 | 4 账号×4 请求×60ms 实测 996.4ms、最大并发 1；批超时 350ms 时仅首账号成功，其余 3 个 `cancelled` | 账户级任务池 + 逐账户 AbortController/超时；取消 `for...await` 串行 |
| P0 | 余额探测无 TTL 缓存、无 in-flight 去重；手动请求绕过调度锁 | 4 账号 80ms：首轮 332.7ms/4 请求；立即重跑 331.5ms/4 请求；两并发相同请求 335.4ms/8 请求 | 按 `site:account:op` 建 SingleFlight + 30s TTL 缓存；HTTP 与调度器共用 |
| P0 | 同步整状态读写：每账号/每结果多次全量 JSON 读写，阻塞事件循环 | 2.86MB 状态：`read` p50 14.71ms、`updateSite` p50 22.51ms、`appendEvent` p50 25.53ms；20 个已缓存账号签到 0 请求却耗 1344.3ms | 内存状态 + 单写者异步队列/WAL；按批提交，事件批量写 |
| P1 | 调度器全局 `busy` 串行；`start()` 不立即 tick；探测失败不推进 `balanceReview`，每 30s 重试 | 慢站点 200ms 阻塞另一站点到期复核 200ms；`start()` 后 40ms 未执行、120ms tick 后才有 1 次；失败复核连跑两 tick 仍 `attempt=0`、`at` 不变 | 按站点/账号优先级队列；启动即 tick；失败按 5/30/120min 退避并限次 |
| P1 | 签到成功后固定 3 次余额轮询，串行 sleep 1.5s+3s=4.5s；relogin 的 `observedIncrease` 永远为 false | newapi 余额不变实测 4521.7ms/6 请求；sub2api 计划 sleep `[1500,3000]`；relogin 余额已增仍 3 次 self 后返回 `failure` | 成功后立即返回；后台低优先级短退避复核；修 relogin 增加检测并提前退出 |
| P1 | 传输超时固定 15s；sleep 不可取消；客户端断开不取消上游 | 1.5s 退避中 abort，checkAccount 仍过 1481.4ms 才返回；客户端 50ms 断开，上游直到 701ms 服务端超时才收到 abort | `AbortSignal.any` + 可取消 sleep；按操作设超时；请求断开联动取消 |
| P2 | Cookie 每次调用都重新换 token；sub2api 探测路径丢弃轮换后的 refresh token | 同 Cookie 连续两次探测 = 4 请求（2 refresh + 2 self）；`probeBalance` 不传 `onCredential` | 账户级 token 缓存 + 单飞刷新；探测路径也持久化轮换 token |
| P2 | 重试无上限/无抖动/不读 Retry-After；站点级 retry 被最后账号覆盖；探测网络错误误报 `inactive` | `retryPlan` 第 4 次仍 120min 无限循环；`probeBalance` 网络失败返回 `inactive/retryable=false` | 每账号重试状态、指数退避+抖动+上限；解析 Retry-After；区分错误类型 |
| 正面 | Node 全局 fetch 连接复用有效 | 30 次串行请求只用了 2 个 keep-alive socket；并发 5 个新开 4 条 TCP；之后串行不再新建 TCP | 保留，但显式注入共享 Agent/每 origin 连接上限，避免宿主 fetchImpl 每次新建连接 |

---

## 1. 关键发现

### P0-1 批级串行 + 批级单超时：头阻塞与账号饥饿

**位置**

- `lib/server.mjs:168-196` `runAccounts`：一个 `AbortController` + 一个 `setTimeout(..., timeoutMs)` 覆盖整个 `accounts` 数组；`for (const account of accounts)` 内逐个 `await checkAccount`。
- `lib/server.mjs:198-219` `runProbe`：同样一个 20s 定时器覆盖整个账号数组，逐个 `await probeBalance`。
- `lib/server.mjs:56` 默认 `checkinTimeoutMs=45_000`、`balanceTimeoutMs=20_000`；但这是**整批预算**，不是单账号预算。
- `lib/server.mjs:328-350` `/api/checkin` 按站点、`lib/server.mjs:354-370` `/api/balance` 按站点继续串行循环；未指定 siteId/accountId 时，每个站点各自获得一份新的 45s/20s 预算。
- `lib/server.mjs:177-180` 批超时后，剩余账号直接塞入 `cancelled` 结果并 `continue`，跳过 `applyCheckinResults`；这些取消不会进入持久化重试状态。

**实测**

| 场景 | 结果 |
|---|---|
| 4 个 anyrouter 账号，每账号 4 次请求、每次 mock 延迟 60ms，`/api/checkin {siteId:"anyrouter"}` | 总耗时 **996.4ms**，16 次 HTTP，最大并发 fetch **1**，4 个 `success` |
| 同上但 `checkinTimeoutMs=350` | 总耗时 **353.3ms**，仅 **6** 次 HTTP；结果 `[success, cancelled, cancelled, cancelled]`；第二个消息“已取消。”，后两个消息“签到超时，已取消。” |

理论下界：每账号自身 4 次串行请求约 240ms；4 个账号若并发，约 240–300ms（per-origin 限流 2 时约两波 480ms）。当前 996.4ms 是纯串行叠加。

**影响**

- 同站点一个慢/挂起账号会吃掉整批预算，后面账号连尝试机会都没有；默认 45s/20s 下，20 个账号每账号哪怕只花 3s，第 15 个之后就会被取消。
- 全站点手动签到/刷新最多可串行 14 份预算（理论上限 14×45s=630s / 14×20s=280s），期间 HTTP 请求一直挂起，页面无进度。
- 被合成的 `cancelled` 结果不写状态；若发生在调度器自动任务，`autoPeriod` 已在 `lib/scheduler.mjs:33` 置位，可能直到次日都不会补签。

**修法**

- 把“批”改成“任务队列”：每个账号一个独立 job，各自 `AbortController`、各自超时；用 `Promise.allSettled`/有界 worker 池等待全部 job 完成。
- 批级只保留一个可选的软截止时间用于上报/关闭，不用它提前杀死未开始的账号；超时只影响当前账号。
- 所有结果（包括 `cancelled`）都走统一结果落盘路径，并保留可重试状态；自动任务不要在结果未知时先置 `autoPeriod` 完成。
- 并发上限见第 3 节。

### P0-2 探测无缓存、无 in-flight 去重；手动入口绕过调度锁

**位置**

- `lib/server.mjs:168-219` 每次 HTTP 请求都会新建 controller 并直接跑循环，没有按 `siteId:accountId:operation` 的 in-flight 表。
- `lib/server.mjs:328-372` 手动 `/api/checkin`、`/api/balance` 完全不检查/不设置 `scheduler.busy`；`lib/scheduler.mjs:10-14` 的 `busy` 只防调度器自己的 tick 重入。
- `lib/scheduler.mjs:56-68` `nextDue()` 的 `running` 永远返回 `null`（第 66 行），UI/API 看不到哪个站点正在跑。
- `lib/checkin.mjs:42-51` 的 `completed`/claims 去重只在 `operation !== "probe"` 时生效；`lib/checkin.mjs:63-84` `probeBalance` 没有缓存、没有 claims、没有 `onCredential`，且 `catch` 吞掉所有错误。
- 签到去重只在 POST 前：`lib/protocols/newapi.mjs:105`、`sub2api.mjs:197`、`bearer.mjs:35`、`newapi-relogin.mjs:27`。并发的两次签到仍会各自完成鉴权、`/self`、状态查询和可能的 token refresh，直到 claim 才分胜负。

**实测**

4 个 anyrouter 账号，mock 每次 `/api/user/self` 延迟 80ms：

| 操作 | 耗时 | HTTP 次数 | 最大并发 fetch |
|---|---|---|---|
| 第一次 `/api/balance {siteId:"anyrouter"}` | 332.7ms | 4 | 1 |
| 紧接着第二次相同请求 | 331.5ms | 4 | 1 |
| 同时发起两个相同请求 | 335.4ms | **8** | 2 |

**影响**

- 页面连点、自动调度与手动刷新重叠时，上游请求成倍增加；小站点容易触发 429，随后整个调度链变慢。
- 同一账号的 token refresh 也可能并发发生：Cookie 型 New API 会撞 `AUTH_REFRESH_RACE`（409），sub2api 的 refresh token 轮换还可能因并发使用旧 token 而失败。
- `running` 永远为 `null` 使 UI 无法做按钮禁用/合并提示。

**修法**

- 引入进程级 `JobRegistry`（`Map<key, Promise>`），key 规则：
  - 探测：`probe:${siteId}:${accountId}`（缓存值另带凭证版本/更新时间）。
  - 签到：`checkin:${siteId}:${accountId}:${day}`；`force` 不得绕过 pending/unknown claim，只影响缓存/完成态判断。
- 调度器、`/api/checkin`、`/api/balance` 全部走同一个 registry 与同一个池；相同 key 的后来者 `await` 已有 Promise，不再发请求。
- `probeBalance` 增加 TTL 缓存与 stale-while-revalidate；`force` 只绕过新鲜缓存，仍可加入正在进行的刷新。
- 维护 `runningJobs` 映射并在 `/api/scheduler`、`/api/state` 暴露真实的每站点/每账号运行态。

### P0-3 同步整状态读写是最大事件循环阻塞点

**位置**

- `lib/store.mjs:101-106` `writeJsonAtomic`：`mkdirSync` + `writeFileSync`（`JSON.stringify(data, null, 2)`）+ `renameSync`，全程同步。
- `lib/store.mjs:135-142` `read()`/`write()`：每次读取都 `readFileSync` + `JSON.parse` + `normalizeState` 全量归一化。
- `lib/store.mjs:247-259` `updateSite`：读全状态→改→写全状态；`appendEvent`：再读全状态→`unshift`→再写全状态。
- `lib/store.mjs:191` `getCredential` 每次同步读+解析凭据文件；`lib/claims.mjs:53-79` 的 claim/finish/release 也全是同步文件操作。
- `lib/server.mjs:181-189` 每个账号循环内：`store.read()` + `store.getCredential()` + `checkAccount` + `applyCheckinResults`。
- `lib/server.mjs:119-146` 每个结果 `applyCheckinResults` 调一次 `updateSite`（全量读+写）再调一次 `appendEvent`（又全量读+写）。
- `lib/server.mjs:91-117` `statePayload`：`store.read()` + `store.publicAccounts()`（内部再 `read` + `readCreds`）+ `due()`→`scheduler.nextDue()`→`store.read()`，一次 `/api/state` 至少 3 次全量状态读取，再全量拼 history/quotaLedger/events 排序。

**实测（合成满负载状态）**

状态内容：30 个账号、14 站点、每站点 100 条 history + 180 条 quotaRecords、300 条 events；pretty JSON 文件初始 **2,862,689 字节**。

| 操作 | p50 | 最大 | 备注 |
|---|---|---|---|
| `store.read()` ×20 | **14.71ms** | 37.06ms | 每次全量 parse+normalize |
| `store.updateSite()` ×10 | **22.51ms** | 29.44ms | 读全量+写全量 |
| `store.appendEvent()` ×10 | **25.53ms** | 35.04ms | 又一次读全量+写全量 |
| HTTP `GET /api/state` ×5 | **32.5ms** | 45.4ms | 3 次全量读+聚合 |
| HTTP `POST /api/checkin {siteId:"anyrouter"}`，20 个账号今天均已完成 | **1344.3ms** | — | **fetch 调用 0 次**，20 个结果全部 `already/cached` |

**影响**

- 所有定时器、HTTP 接入、AbortSignal 回调、其他账号的 fetch 进度都被同步读写阻塞；并发度越高，单次阻塞叠加越严重。
- 已签到缓存命中本应 O(1)，现在仍为每个账号支付两次全量写，20 个账号空跑 1.34s；状态越大越慢。
- 写放大：一次签到成功至少触发 `updateSite`（history+ledger）和 `appendEvent` 两次全量写；若 token 轮换还多一次凭据文件写。100 个账号单轮可达数百 MB 同步写。

**修法**

- 进程内保存唯一内存状态（启动时加载一次），读路径直接用内存快照；`/api/state` 不再 `readFileSync`/全量 normalize。
- 引入单写者异步持久化队列：结果先写轻量 WAL/NDJSON（或批量追加），快照用异步 `fs.promises.writeFile` + `rename`，按 100–250ms 去抖合并；一次批处理只提交一次状态。
- 历史/账本/事件只保留上限内的增量结构，避免每次结果都排序整表；事件改为 append-only 环形日志或批量刷新。
- 非幂等 POST 前的 `claims.claim` 保持同步持久化（`wx` 原子创建）以确保安全；`finish/release` 可异步或合并写。状态落盘失败要有明确补偿/重试，不要静默丢结果。

### P1-4 调度器全局串行、启动延迟、探测失败 30s 热循环

**位置**

- `lib/scheduler.mjs:10-47`：全局单 `busy`；第 18-35 行逐站点 `await runCheckin`；第 36-43 行才逐站点 `await runProbe` 复核余额；第 44-46 行一个 try/catch 包住整个 tick，任一站点抛错会中止后续所有站点与复核。
- `lib/scheduler.mjs:33`：`autoPeriod` 在 `await runCheckin` 之前就写入，若本次被取消/抛错且未生成可重试结果，当天不会再自动跑。
- `lib/scheduler.mjs:49-53`：`start()` 只 `setInterval`，不立即 tick；到期任务最多白等一个 `tickMs`（默认 30s）。
- `lib/server.mjs:148-151` `applyProbeResult`：`outcome !== "ready"` 时只追加事件后 `return`，不推进 `balanceReview.attempt/at`；`lib/scheduler.mjs:38-42` 下一 tick 看到同一个 `review.at <= ts` 会再次探测。
- `lib/checkin.mjs:75-78`：`probeBalance` 把网络错误/超时也吞成 `inactive`（`retryable:false`），使失败与“无额度”不可区分。

**实测**

- 调度器 tick：anyrouter 签到 mock 延迟 200ms，同时 omniai 的 `balanceReview` 已到期。事件时间线：checkin start 0.4ms → end 200.8ms → probe start 201.0ms → end 211.0ms；tick 总耗时 **210.9ms**。到期复核被慢签到整整阻塞 200ms。
- `start()`：`tickMs=120`，启动后 40ms 时 `runCheckin` 启动次数 **0**，180ms 时才 **1** 次。
- 探测失败复核：种子状态 `balanceReview.at = ts-60s`，mock fetch 抛 `TypeError("fetch failed")`；连续调用两次 `/api/scheduler/run`：fetch 调用 **2** 次，写入两条 `balance` 事件“未能读取额度。”，`balanceReview.attempt` 仍为 **0**、`at` 完全不变。

**影响**

- 任一站点慢请求或卡死，会阻塞其他站点自动签到与所有余额复核；全局串行下总时长是各站点之和。
- 余额复核网络失败后按默认 30s tick 无限重试，没有退避，既浪费请求又持续写事件/状态；若站点限流会进一步恶化。
- 单站点异常会中断整轮 tick 的其余站点。

**修法**

- 用按到期时间的优先级队列/最小堆替代“每 tick 全表扫描 + 串行 await”；到期 job 直接入全局池，按站点/账号独立执行；`start()` 先 `kick()` 一次再设定时器。
- 每个站点/账号独立 try/catch 与状态；`nextDue` 返回真实 `running`/`nextAttempt`。
- 探测失败必须分类为 `network_error`/`server_error` 并推进 `balanceReview`：按 `[5,30,120]` 分钟（加抖动）重试，达到上限后停到下一周期；成功或明确无额度才清除。
- 自动任务增加 0–30s 随机抖动，避免所有站点在 00:10 同一秒冲击。

### P1-5 签到后固定 4.5s 轮询；relogin 漏记余额增长

**位置**

- `lib/protocols/newapi.mjs:132-145`：成功/已签后循环最多 3 次 `GET /api/user/self`，`sleep(attempt * 1500)`，即等待 0 + 1.5s + 3s = **4.5s**；只有 `creditChange > 0` 或 `already` 才提前退出。
- `lib/protocols/sub2api.mjs:227-238`：同样的 3 次 `GET /api/v1/auth/me` + `sleep(attempt * 1500)`。
- `lib/protocols/newapi-relogin.mjs:60-72`：同样 3 次 self 轮询；`observedIncrease` 在第 61 行声明为 `false` 后**从未赋值**。循环不比较额度变化，只有 `loginCheckedIn` 为真才提前退出。
- `lib/protocols/newapi-relogin.mjs:84-101`：`rewardQuota` 和成功分支依赖 `observedIncrease`，它恒为 false；余额增长也可能被判 `failure`。

**实测（mock fetch 立即返回）**

| 路径 | 请求序列 | 计划等待 | 结果 |
|---|---|---|---|
| newapi 成功但余额不变 | self, checkin-status, POST checkin, self×3（共 6 次） | 实际耗时 **4521.7ms** | `success`，`balanceFresh:true`，`balanceQuota` 仍等于签到前 1000 |
| sub2api 成功但余额不变 | me, status, POST checkin, me×3（共 6 次） | sleeps `[1500,3000]` = **4500ms** | `success`，`balanceQuota` 仍等于签到前 750000 |
| relogin 登录后余额从 500 增到 12,500,500 | status, login, self×3, log（共 6 次） | sleeps `[1500,3000]` = **4500ms** | 仍返回 `failure`：“已重新登录，但未在额度或日志中检测到今日签到奖励。”；`balanceFresh:true` |

**影响**

- 每个余额更新稍慢的成功签到都额外占用一个账号执行槽 4.5s；串行架构下直接累加到整批耗时。
- relogin 浪费 3 次 GET 与 4.5s 后还把已到账判为失败，触发后续重试/人工介入。
- 轮询首次 `GET` 未增加额度时已把 `balanceFresh=true`，随后继续空等，语义上也名不副实。

**修法**

- 主签到流程在 POST 成功/确认已签后立即返回；余额确认改为低优先级后台 job，去重 key `confirm:${site}:${account}:${day}`，延迟 300ms → 1s → 2s，最多 3 次，命中 `creditChange > 0` 即停；不阻塞 HTTP 响应与账号池槽位。
- relogin 循环中计算 `creditChange` 并设置 `observedIncrease`，正增长立即 break；日志查询仅在需要补奖励证据时执行。
- 轮询 sleep 必须可取消，且仅在前一次结果确实未到账时才安排下一次。

### P1-6 传输超时固定、sleep 不可取消、客户端断开不联动

**位置**

- `lib/protocols/http.mjs:16` `createTransport({ ..., timeoutMs = 15_000 })`；所有适配器调用均未覆盖：`newapi.mjs:52,151`、`newapi-relogin.mjs:13`、`sub2api.mjs:78,244`、`bearer.mjs:34,68`。服务端的 `checkinTimeoutMs=45s`/`balanceTimeoutMs=20s` 只是外层批级定时器，单请求始终固定 15s。
- `lib/protocols/http.mjs:25-29` 每个请求新建 controller 并监听外层 signal；第 21 行先检查 `signal.aborted`，第 29 行才 `addEventListener`，中间存在极窄的竞态窗口。
- `lib/protocols/http.mjs:45` `await response.text()` 与 fetch 共用一个计时器，未区分连接/首包/读体，也未限制响应体大小。
- 不可取消 sleep：`newapi.mjs:19-26`（`raceDelays=[80,200,500]`，`await ctx.sleep(...)`）、`newapi.mjs:134`、`sub2api.mjs:229`、`newapi-relogin.mjs:63` 的 `await sleep(attempt * 1500)`。
- `lib/server.mjs:168-219` `runAccounts`/`runProbe` 不接受也不监听 HTTP 请求的 `close/aborted`；只有自己的定时器会 abort。`runProbe` 连 `signal` 参数都没有。

**实测**

- 在 newapi 第一次余额复核后的 `sleep(1500)` 中，于 abort 后 20ms 触发取消：`checkAccount` 从 abort 到返回耗时 **1481.4ms**，结果仍是 `success`、`balanceFresh:true`（只发出 4 次请求）。即 AbortSignal 不能中断 sleep，取消响应被拖慢近 1.5s。
- 客户端 POST `/api/checkin`，50ms 时 abort 客户端请求（客户端 52.5ms 收到 AbortError），mock 上游直到 **701.1ms** 才收到 abort，恰等于服务端 `checkinTimeoutMs=700`。说明客户端断开完全不释放上游任务。
- 读源码可得：探测单请求可挂 15s，而 Cookie New API 探测需要 refresh+self 两次，外层 20s 预算会在第二次请求途中被截断。

**修法**

- `createTransport` 支持按操作传入超时（建议：探测/状态/self 6–8s，鉴权 refresh 8s，POST claim 15s），用 `AbortSignal.any([callerSignal, AbortSignal.timeout(ms)])` 合并，消除监听竞态；用 `AbortSignal.timeout` 的 reason 区分超时与外部取消。
- 统一 `sleep(ms, signal)`：定时器触发或 signal abort 都立即 settle/throw，adapter 每个 await 后检查 signal。
- HTTP handler 创建请求级 `AbortController`，在 `req.on("aborted")` / `res.on("close")`（未正常结束）及服务 `close()` 时 abort，并传入 `runAccounts`/`runProbe` 与 `checkAccount`/`probeBalance`。
- 给响应体设置字节上限，分别记录连接/首包/读体耗时用于诊断。

### P2-7 Cookie 无 token 缓存；sub2api 探测丢弃轮换后的 refresh token

**位置**

- `lib/protocols/newapi.mjs:16-45` `resolveAuth`：每次 `checkin`（第 54 行）和 `readBalance`（第 152 行）都会对 Cookie 凭据 `POST /api/user/auth/refresh` 换 access token；返回值不缓存、不回写。
- `lib/protocols/newapi.mjs:19-27`：遇到 409 `AUTH_REFRESH_RACE` 按 80/200/500ms 重试，最多 4 次 refresh；并发探测/签到会放大竞争。
- `lib/protocols/sub2api.mjs:24-27,34-40`：refresh 后调用 `ctx.onCredential` 持久化轮换的 `refresh_token/access_token`；但 `probeBalance`（`lib/checkin.mjs:63-84`）不接收/不传递 `onCredential`，`sub2api.mjs:242-254` 的 `readBalance` 创建 session 时也没有 `onCredential`。

**实测**

同一 Cookie 凭据连续两次 `probeBalance`（anyrouter，mock refresh+self 立即返回）：请求序列 `POST refresh, GET self, POST refresh, GET self`，共 **4 次请求、2 次 refresh**，两次均 `ready`。若 token 缓存命中，第二次探测只需 1 次 GET。

**影响**

- 每次探测/签到多一次 refresh RTT；并发时触发 409 退避，最坏多 4 次 refresh + 780ms 固定等待。
- sub2api 探测若触发了 token 轮换，新 refresh token 被丢弃；下一次请求仍用旧 token，可能直接 401/刷新失败，造成探测反复失败。

**修法**

- 账户级 AuthCache：`{accessToken, expiresAt, refreshToken, credentialVersion}`；JWT 取 exp 减 60s 安全边界，不透明 token 保守 TTL 5 分钟；按账号 SingleFlight 刷新，checkin/probe/后续请求共享。
- 401 时失效缓存并只重试一次；409 race 优先等待正在进行的刷新，其次带抖动退避；`probeBalance` 增加 `onCredential` 并在 `readBalance` 中传下去，确保轮换 token 持久化。
- Cookie 交换出的 access token 在有效期内复用；过期/401 才重新交换。

### P2-8 重试/退避策略缺陷

**位置**

- `lib/state.mjs:107-114` `retryPlan`：`attempt` 每次 +1，但延迟用 `delays[Math.min(attempt-1, delays.length-1)]`，第 4 次起永远取 120min，没有最大次数；注释写“最多 3 次”与实现不符。无抖动。
- `lib/protocols/http.mjs:69-115` `classify`：429 与 5xx 都返回 `retryable:true`，但 `rawFetch` 返回值不含 `Retry-After` 头，无法按服务端要求等待。
- `lib/server.mjs:128-130`：站点只有一个 `s.retry` 槽；多账号失败时后一个结果覆盖前一个的 attempt/at，无法为不同账号独立退避。`scheduler.mjs:25-28` 触发 retry 时调用 `runCheckin(site.id)` 重跑该站点全部账号（已完成账号虽命中缓存但仍有循环与状态写成本）。
- `lib/checkin.mjs:75-78`：探测网络失败被归类 `inactive`，`applyProbeResult` 只记事件不排退避，形成 P1-4 的 30s 热循环。
- `lib/protocols/sub2api.mjs:46-60`：仅 401 刷新后重试一次；429/5xx 无请求级退避；`ensure` 在 accessToken 存在但过期且 refresh 失败时仍继续用旧 token（第 65-68 行），可能多一次注定 401 的请求。

**修法**

- 重试状态按账号存储：`retries[accountId] = {attempt, at, day}`；指数退避加 full jitter，明确最大次数（例如 3 次后停止自动重试并标记待人工/次日）；支持 `Retry-After`（秒或 HTTP-date，设上限如 10 分钟）。
- 仅对幂等 GET（self/status/me/log）做传输层 2–3 次短重试（250ms/750ms + jitter）；POST claim 结果未知时绝不自动重发，交给 claims/人工。
- 每个 origin 维护 circuit breaker/限流器：连续 429/503 时暂停该 origin 并减半并发，恢复后慢启动。

### 正确性关联风险（会放大耗时/误触发重试）

- `/api/checkin` 支持 `operation:"probe"`（`lib/server.mjs:331`），但走的是 `runAccounts` → `checkAccount` → `adapter.checkin`，最后用 `applyCheckinResults` 记成 `checkin` 历史（`lib/server.mjs:183-189`）。`newapi.mjs:80`/`sub2api.mjs:99` 有 probe 短路；`bearer.mjs:22-62` 与 `newapi-relogin.mjs:11-102` **不识别** `operation`，前者可能真的 POST 领取，后者会完整登录+轮询+查日志。应把 probe 路由到 `probeBalance/readBalance`，或在每个 adapter 入口强制短路只读路径，且用 `applyProbeResult` 落账。
- `newapi-relogin.mjs:104-108` 的 `readBalance` 对 `userPassword` 返回 `null`（只委托 bearer/cookie/session 给 newapi），所以 AgentRouter 走 `/api/balance` 永远 `inactive`，只有走 `/api/checkin` 才会发生完整重登；这也是上述 probe 路由混用的诱因。
- `lib/protocols/bearer.mjs:52-54` 把 `server_error` 直接标成 `retryable:false, ambiguous:true, doNotRetry:true`，与 `http.mjs:105-106` 的 `retryable:true` 分类不一致；不同协议对网络/5xx 的可重试语义需要统一。
- `lib/scheduler.mjs:25-28` 站点 retry 优先级高于到期自动任务，但 `autoPeriod` 已在首次运行前置位；重试成功后 `applyCheckinResults` 会把 `retry=null`，若同站点其他账号随后又失败会再写回新的 retry。多账号场景的“完成/重试”状态耦合在一个站点对象上，建议拆成账号级。

---

## 2. 基准证据与环境说明

所有基准均为本机 Windows、Node `v24.21.0`、临时目录 + mock/本地回环；数字只用于同机对照，不代表真实上游 RTT。

### 2.1 传输与连接复用

- 本地 HTTP/1.1 server，`fetch` 带 `cache:"no-store"` 与 `Cache-Control: no-cache, no-store`（与 `http.mjs` 一致）。
- 30 次串行：36.8ms，使用 **2 个** keep-alive socket（非 30 条连接）；并发 5 个各延迟 150ms：154ms，新接受 4 条 TCP、5 个 socket 同时工作；随后 10 次串行：4.1ms，无新 TCP。
- 结论：默认全局 undici 池已复用连接，`response.text()` 完整消费 body 也有利于复用；无需为每条请求新建 Agent。当前没有显式 dispatcher/连接上限/keepAliveTimeout 配置，且 `fetchImpl` 可由宿主注入（若宿主包装每次新建 Agent 则复用失效），建议显式注入共享 Agent。

### 2.2 服务端并发与调度基准

- 脚本通过 `startService({port:0, configDir: 临时目录, enableScheduler:false, fetchImpl: mock, now: 固定时间})` 启动；首页 meta 取 `x-acb-key`；账号通过 `POST /api/accounts` 创建；mock fetch 按 `init.signal` 可中止。
- 结果摘要：
  - 串行签到：4 账号×4 请求×60ms = 996.4ms，16 次 fetch，最大并发 1。
  - 批超时：同负载，`checkinTimeoutMs=350` → 353.3ms，6 次 fetch，`[success,cancelled,cancelled,cancelled]`。
  - 探测：4 账号×80ms → 首轮 332.7ms/4 fetch/max1；立即第二轮 331.5ms/4 fetch；两并发 335.4ms/8 fetch/max2。
  - 调度器 tick：慢签到 200ms 阻塞另一站点到期 probe 到 201ms；tick 总 210.9ms；`tickMs=120` 时启动后 40ms 未跑、180ms 跑 1 次。
  - 失败复核：两 tick → fetch 2 次，`balanceReview.attempt=0`、`at` 不变，balance 事件 2 条。
  - 客户端断开：客户端 50ms abort、52.5ms settle；上游 701.1ms（=服务端 700ms 超时）才 abort。

### 2.3 同步存储基准

- 合成状态：30 账号、14 站点、每站点 100 history + 180 quotaRecords、300 events；初始文件 2,862,689 字节；凭据文件 30 条 bearer 记录。
- `read` ×20 p50 14.71ms / max 37.06ms；`updateSite` ×10 p50 22.51ms / max 29.44ms；`appendEvent` ×10 p50 25.53ms / max 35.04ms。
- `/api/state` ×5 p50 32.5ms / max 45.4ms。
- 20 个账号 `completed[accountId]=today`，`/api/checkin {siteId:"anyrouter"}`：1344.3ms，fetch 调用 **0**，20 个 `already/cached`，全部写回成功（`summary.outcome=ok`）。

### 2.4 协议适配器基准

- newapi 余额不变成功签到：6 请求，**4521.7ms**，`balanceFresh:true`、余额仍为基线 1000。
- sub2api 余额不变成功签到：6 请求，记录到 `sleep(1500)`、`sleep(3000)`，计划等待 4500ms。
- relogin 余额已增长：6 请求，3 次 self 轮询，计划等待 4500ms，最终 `failure`。
- Cookie 探测两次：4 请求（2 refresh + 2 self），均 `ready`。
- 1.5s 退避中 abort：abort→返回 **1481.4ms**，仍返回 `success`。
- `probeBalance` 上游抛 `TypeError("fetch failed")`：结果 `inactive`、`retryable:false`，不是 `network_error`。

---

## 3. 最快的签到 / 余额探测路径设计（目标态）

设计原则：**只读探测尽量并行并缓存；写操作每账号串行、全局/每源有界；主流程不等待非关键确认；所有等待可取消；持久化不阻塞事件循环。**

### 3.1 并发上限（建议默认值，可配置）

| 池 | 全局上限 | 每 origin 上限 | 每账号上限 | 说明 |
|---|---|---|---|---|
| 签到/重登 `checkinPool` | 6 | 2 | 1 | 每账号内部仍按协议串行（self/status→POST）；同站多账号最多 2 条 flow 并行，避免 429 与误触发风控；单账号 token 刷新/claim 不会自并发 |
| 余额/状态探测 `probePool` | 12 | 4 | 1 | 纯只读 GET，可更激进；14 个站点各 1 账号时 12 并发约 2 波完成；同站 4 账号一波完成 |
| 后台余额确认 `confirmPool` | 4 | 1 | 1 | 低优先级，不占主签到槽；每账号每天/每轮只允许 1 个确认 job |
| 鉴权刷新 | 跟随请求 | 1/账号 | 1 | 每账号 SingleFlight；全局限流可复用 checkinPool/probePool 计数 |

补充规则：

- 每 origin 设令牌桶（例如签到 POST 起始 4 req/s、探测 GET 起始 8 req/s）；收到 429/503 时按 `Retry-After` 暂停该 origin（无头时指数退避 + jitter，上限 60s），并发上限减半至 1；连续成功 20 次后每 30s 恢复 +1。
- 自动定时任务为每个账号加确定性 0–30s 抖动（如 hash(accountId) % 30s），避免 00:10 整点风暴。
- 排队超时单独计算（例如入队后 60s 未获得槽位则返回可重试的 `queued_timeout`），不要让它消耗账号执行超时。

### 3.2 AbortSignal 与超时分层

```
requestController (HTTP req aborted / res close / service.close)
  └─ accountController = AbortSignal.any([requestSignal, AbortSignal.timeout(accountTimeoutMs)])
       └─ transportSignal = AbortSignal.any([accountSignal, AbortSignal.timeout(requestTimeoutMs)])
            └─ fetch(..., { signal: transportSignal })
```

- 每个 job 创建自己的 `AbortController`；池的 `finally` 必须释放槽位并清理 map；取消结果也落盘/更新 running。
- 建议超时：探测单请求 6s、探测账号总计 10s；鉴权 refresh 8s；self/status/me GET 8s；POST claim 15s；签到账号总计 25s（不含后台确认）。均可配置并按 origin 覆写。
- `sleep(ms, signal)` 必须 abort-aware：`signal` abort 时 `clearTimeout` 并立即 reject/返回，不让 1.5s/3s 睡满。
- `createTransport` 用 `AbortSignal.any` 消除“先检查后注册监听”的窗口；根据 abort reason 返回 `{aborted:true}` 或 `{networkError:true,timedOut:true}`。
- `probeBalance` 不再吞掉传输错误：适配器返回 `{ok:false, error:{kind:"network"|"timeout"|"http"|"auth"|"no_balance"}}`，上层映射到 `network_error/server_error/login_required/inactive` 并带 `retryable`。

### 3.3 缓存策略

| 缓存 | Key | 新鲜期 | 兜底/失效 | 说明 |
|---|---|---|---|---|
| 余额快照 | `siteId:accountId` + `credentialVersion` | 30s | stale 最多 5 分钟，SWR 后台刷新 | `force` 绕过新鲜期但仍加入 in-flight；401/凭据更新立即失效；`/api/state` 只读快照不探测 |
| 签到完成态 | `siteId:accountId:day` | 当日 | 服务端确认 `already` 同样写入 | 内存 map，O(1) 命中，不再为缓存命中写全量状态；`force` 也不得绕过 pending/unknown claim |
| Auth token | `accountId` | JWT `exp-60s`；不透明 token 保守 5 分钟 | 401 失效并单飞刷新 | Cookie 交换的 access token 同样缓存；轮换后的 refresh token 立即持久化 |
| In-flight job | `probe:site:account` / `checkin:site:account:day` | 请求存活期 | 完成即删 | 调度器与 HTTP 入口共享；后来者 join 同一 Promise |
| 站点聚合余额 | `siteId` | 跟随成员缓存 | 成员刷新后重算 | 避免 `/api/balance {siteId}` 每次都全量探测 |

单飞示意：

```js
const inflight = new Map()
async function singleFlight(key, fn) {
  const old = inflight.get(key)
  if (old) return old
  const p = (async () => fn())().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key)
  })
  inflight.set(key, p)
  return p
}
```

有界池示意（注意 `finally` 释放槽位）：

```js
function createPool(limit) {
  let active = 0
  const queue = []
  const next = () => {
    while (active < limit && queue.length) {
      const { fn, resolve, reject } = queue.shift()
      active++
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next() })
    }
  }
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next() })
}
```

实际实现还需要每 origin 信号量（先拿全局槽再拿 origin 槽时避免持槽等待造成死锁，建议按固定顺序或统一调度器选可运行 origin）。

### 3.4 协议快路径

**余额探测（目标 1 RTT，必要时 2 RTT）**

1. 查余额缓存：新鲜则直接返回（0 请求）；过期则 SWR：立即返回旧值并后台入队刷新；`force` 跳过新鲜判断但加入 in-flight。
2. 确保 token：AuthCache 命中直接用；否则每账号 SingleFlight 刷新（newapi Cookie 仅在此处换 token；sub2api 轮换 token 持久化）。
3. 只发一次只读请求：newapi `GET /api/user/self`；sub2api `GET /api/v1/auth/me`；bearer `GET site.balancePath`；relogin 仅 bearer/cookie 委托 newapi，userPassword 明确返回 `inactive`（不误触发登录）。
4. 写缓存、更新账本快照；401 时清 token 缓存并只重试一次。

**签到（目标：单账号 2–3 RTT + POST；多账号按池并行）**

1. 内存完成态命中（同日 `already/success`）→ 直接返回缓存结果，不读文件、不发请求。
2. 确保 token（缓存命中则 0 额外 RTT）。
3. newapi/sub2api 在鉴权后**并行**发起 `GET self/me` 与签到状态 GET（两者互不依赖），省 1 RTT；若状态显示已签，直接返回 `already`，不 POST、不轮询。
4. 非幂等 POST 前同步写 claims（`wx`），claim 冲突直接返回已有 pending/unknown；POST 成功后立即生成结果、入 WAL/内存、更新完成态并响应。
5. 余额确认异步化：入低优先级 `confirmPool`，延迟 300ms→1s→2s，最多 3 次，命中 `creditChange > 0` 即停；不占主签到槽，不让 HTTP 响应等待 4.5s。
6. relogin：先 `/api/status` 检查 Turnstile；关闭时登录，比较登录前后额度与 `used_quota` 计算 `creditChange`，正增长立即设 `observedIncrease=true` 并结束轮询；日志仅在需要奖励证据时查询。

**调度器**

- 用最小堆按 `nextAt` 管理站点/账号任务；`start()` 立即 `kick()`，之后按最近到期时间设置 `setTimeout`（unref），30s 仅作为兜底扫描。
- 到期自动签到、账号重试、余额复核全部投递到统一任务池；每个任务独立超时/取消/落盘；某站点失败不影响其他站点。
- 重试：每账号 `{attempt, at}`，延迟 `min(base * 2^attempt, max)` + full jitter，默认最多 3 次；429/503 优先 `Retry-After`；结果未知的 POST 不自动重发。
- 余额复核失败按 5/30/120min 推进 attempt，最多 3 次后挂起，避免 30s 热循环。

### 3.5 持久化目标态

- 内存状态 + 单写者异步队列：
  - 读：`/api/state`、`nextDue`、缓存判断全部读内存快照，0 同步文件 IO。
  - 写：每个结果先 append 到轻量 WAL（可批量/异步 flush），内存立即更新；快照按 100–250ms 去抖合并，一次批量签到只写一次快照。
  - 原子性：快照仍用“临时文件 + rename”，但走 `fs.promises`；事件/历史/账本上限裁剪在内存中增量维护。
- claims 保持 POST 前同步持久化；凭据轮换的落盘可合并到 WAL/单写者队列，但需在下一个请求使用前对内存可见，并在响应前保证不丢失（必要时一次同步小文件写，避免写整份状态）。

### 3.6 预期收益（基于本机 mock 基线，验收目标而非保证）

| 指标 | 当前实测 | 目标态预期 |
|---|---|---|
| 同站 4 账号签到（每账号 4×60ms） | 996.4ms，max 并发 1 | per-origin 2：约 2 波 ≈480–520ms；per-origin 4：约 240–300ms |
| 同站 4 账号余额探测（每次 80ms） | 332.7ms/4 请求 | per-origin 4：约 80–100ms 一波；30s 内重跑 0 请求 |
| 两并发相同探测 | 8 次上游请求 | 4 次上游请求（第二个 join in-flight） |
| 20 个已缓存签到账号 | 1344.3ms，0 请求 | 目标 <100ms（内存命中，不写全量状态） |
| newapi 成功签到响应 | 4521.7ms | POST 返回即响应；后台确认不阻塞，目标主流程 1–2s 内（取决于上游 RTT） |
| 退避中 abort 返回延迟 | 1481.4ms | 目标 <50ms（abortable sleep） |
| 客户端断开→上游取消 | 701ms（等服务器超时） | 目标 <100ms（请求关闭联动 AbortSignal） |
| 探测失败复核 | 每 30s 无限重试 | 5/30/120min 抖动退避，最多 3 次 |
| 事件循环阻塞 | 单次同步读写 15–37ms，每账号多次 | 目标无 >10ms 的同步全量 IO；热点操作不落同步盘 |

### 3.7 建议验收测试（性能回归）

1. 并发上限：mock 记录 active 峰值 ≤ 全局上限/每 origin 上限；同站 4 账号签到耗时落在预期波次范围。
2. 超时隔离：一账号挂起不拖累其他账号；每账号各自超时且后续账号仍有尝试机会。
3. 取消：abort 后 ≤100ms 释放槽位与返回；客户端断开联动取消上游；sleep 中 abort 立即返回。
4. 去重/缓存：两并发相同探测上游只调用一次；TTL 内重跑 0 请求；force 绕过缓存；401 后缓存失效。
5. 持久化：大状态（≥2.8MB）下 20 个缓存命中签到 <100ms；`/api/state` 无同步文件 IO；事件循环延迟采样无长阻塞。
6. 重试：探测网络错误进入退避而非每 tick 重跑；重试次数有上限；429 遵循 Retry-After。
7. 正确性回归：`/api/checkin operation=probe` 不再触发 POST/登录；relogin 余额增长能成功并提前结束轮询。

---

## 4. 附：审计边界与清理

- 仓库内仅新增 `docs/audits/perf.md`；未修改任何源码、测试、配置或凭据文件，未提交 git。
- 所有基准脚本、临时状态目录与原始输出均位于系统临时目录 `%TEMP%/rt-perf-magpie-aicoding` 及其子目录，任务结束已删除；未触碰工作区既有的 `docs/audits/security.md`、`docs/audits/redteam-plan.md` 或 `tests/bind.test.mjs`。
