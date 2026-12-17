# 运行时崩溃面审计（runtime）

- 仓库：`D:\DSH NEXT\Harness\workspace\default-workspace\magpie-aicoding-console`
- 审计范围：`lib/server.mjs`、`index.mjs`、`lib/store.mjs`（只读；仅写本报告）
- 运行时：Windows，Node `v24.21.0`
- 最终快照 SHA-256：
  - `lib/server.mjs` `92ACCB2EDEF651CBD0B3B8DFA968F3461F4EC06D7C6A9E3703536FD549192957`
  - `index.mjs` `4E75EDD3D4FF41F2DDE1F87E3A336C604455A66AC70E34C022444708CADB6756`
  - `lib/store.mjs` `EDB0EA028988E74426E5D1EC8C2CCDAD629F370A508D713B33A57FEEB2FB8B48`

> 并发编辑说明：审计期间其他会话仍在改仓库。`lib/server.mjs` 从最初的“同步 bindRetryMs 循环”快照演变为当前带 `loadBudgetMs` 的后台绑定版本，`index.mjs` 也删除了 `configDir` 透传；本报告所有行号和结论以最终快照为准。`tests/bind.test.mjs`、`tests/resilience.test.mjs`、`docs/audits/` 下其他报告、`ui/app.js` 等是其他会话的改动，不是本审计产生的。最终 `node --test`：58 tests / 58 pass / 0 fail。

## 结论摘要

| 级别 | 编号 | 一句话结论 |
|---|---|---|
| Critical | R-01 | 后台绑定超过 loadBudgetMs 后若最终失败，只写日志，`startService` 已 resolve、`index.mjs` 永久缓存假成功，服务再也不重试 |
| Critical | R-02 | `close()` 只停 interval 和关监听，不中止/等待在途调度与请求；关闭后仍继续发签到 POST 并写盘 |
| Critical | R-03 | store 无跨进程锁、read-modify-write 非原子；多进程同目录并发会 `EPERM rename` 崩溃并大量丢写；读坏文件被当空态，下一次写会把原数据清零 |
| High | R-04 | `close()` 清掉 `retryTimer` 却不 resolve `sleep()`，正在重试等待的 `bindLoop` 永远挂在 `await sleep(400)` |
| High | R-05 | 签到/额度超时只是协作式 `AbortController.abort()`，不是硬截止；fetchImpl 忽略 signal 时请求、超时、close 都可无限挂起 |
| High | R-06 | `index.mjs` 的 `started` 成功永久缓存，无 close/dispose，也不暴露 ready/pending；二次换端口或换配置被静默忽略 |
| Medium | R-07 | 64KiB body 限制只在调用 `readBody()` 的路由生效；不读 body 的 POST 路由可接收任意大 body |
| Medium | R-08 | 原型链 key 被当合法 siteId：`__proto__/constructor` 触发 500，`POST /api/sites/__proto__/select` 还能持久化非法 selectedSiteId；非法百分号编码 500 |
| Low | R-09 | 静态路径穿越实测被挡；剩余风险是只做词法前缀检查（无 realpath）、整文件 readFile、静态响应未带 CSP |

已实测的正常项：同 `net.Server` 在 `EADDRINUSE` 失败后重新 `listen` 在当前 Node 可行（无需每次新建 server）；客户端中断 body/响应、超限 body、路径穿越、store 写失败均未使服务进程退出；测试套件全绿。真正危险的是生命周期/落盘，而不是已覆盖的 HTTP 异常分支。

---

## R-01（Critical）后台绑定失败被吞掉，index 永久缓存假成功

**位置**：`lib/server.mjs:509-521`（`Promise.race([settled, budget])`、`return serviceHandle`、`settled.then(log)`）；`index.mjs:9-20`（`started = startService(...).catch(...)`、`await started; return {}`）。

**根因**：

1. 默认 `bindRetryMs=90_000` > `loadBudgetMs=12_000`，所以端口被占用时 `startService` 在 12s 预算到点后直接 resolve 一个 `ready:false, pending:true` 的 `serviceHandle`。
2. `bindLoop` 之后若耗尽 `bindRetryMs` 抛错，`settled` 的 rejection 分支只做 `failure = error; return null`，再由 `settled.then(...)` 打一条 `log("error", ...)`。错误不再向调用方传播，`serviceHandle.ready` 永远为 false。
3. `index.mjs` 只缓存 `startService` 的 resolve/reject；resolve 后 `started` 永不置空，后续 `server()` 调用只会 `await started` 然后返回 `{}`。`serviceHandle` 被丢弃，`ready/pending/close` 都没人看。

**实测（最终快照）**：

```
占位端口 + startService({ port, bindRetryMs: 1500, loadBudgetMs: 200, enableScheduler:false })
返回耗时 202ms，返回时 { ready:false, pending:true }
1607ms 日志: error magpie-aicoding-console failed to bind <port>: listen EADDRINUSE
2200ms 后句柄仍 { ready:false, pending:true }，端口仍是 blocker 返回 "busy"
```

即插件宿主认为加载成功，页面拿到的是无监听/旧进程或 blocker 的端口；绑定失败后无任何自动重试。`tests/resilience.test.mjs` 只覆盖“后台绑定最终成功”，没覆盖“后台绑定最终失败”。

**修法**：

- `startService` 对调用方提供可观察的失败通道：返回的 handle 带 `readyPromise`/`failed`（或接受 `onFatal` 回调）；后台绑定最终失败时必须让 `readyPromise` reject，而不是只 log。
- `index.mjs` 不要只 `await started`：保留 handle；在 `readyPromise` reject 时，如果 `started` 仍指向该次启动就 `started = null`，让宿主下一次 `server()` 能重试；或让 `index.server()` 返回带 `ready/pending/close/onFatal` 的句柄而不是空对象。
- 明确语义：要么等真正绑定后再 resolve（预算只是宿主提示），要么允许 pending 但必须有失败通知；不能“resolve 后静默死亡”。
- 回归：占满端口 → `startService` pending → 保持占用到 `bindRetryMs` 过期 → 断言失败被调用方观察到；再释放端口后重新调用能成功绑定。

---

## R-02（Critical）close() 不取消/等待在途任务，关闭后仍签到并写盘

**位置**：`lib/server.mjs:465-474`（`serviceHandle.close`）、`:187-238`（`runAccounts`/`runProbe` 的本地 timer/controller）、`:240-249`（scheduler 注入）；`lib/scheduler.mjs:49-54`（`stop()` 只 `clearInterval`）。

**根因**：

- `close()` 只做 `closed = true; scheduler.stop(); clearTimeout(retryTimer); server.close(); server6.close()`。
- `scheduler.stop()` 只清 interval，不取消已经进入 `tick()` 的异步链，也没有 `busy` drain；`runAccounts`/`runProbe` 每次调用自己 new `AbortController` 和 ref 的 `setTimeout`，没有登记到 service，`close()` 无法 abort 或 await 它们。
- `server.close()` 只等 HTTP 连接结束，不等后台 scheduler tick；而且活动连接会一直阻塞 `close()`（见 R-05）。

**实测（最终快照，`scheduler-close2.mjs` 等价探针）**：

- 开启 scheduler，`tickMs=20`，用 scriptedFetch 每步延迟 250ms；在第一次 `/api/user/self` 发出后调用 `svc.close()`。
- 结果：`closeMs = 1`（立即 resolve）；close 后仍有 3 次 fetch：`GET /api/user/checkin?month=...`、`POST /api/user/checkin`、`GET /api/user/self`，全部 `afterClose:true`。
- close resolve 后 3.5s 读盘：`lastResult:"success"`、`history:1`、`completed:{"A":"2026-12-16"}`、事件 `{type:"checkin", outcome:"success", message:"ok"}` 均已落盘。即“已经关闭”的实例仍完成了真实非幂等签到并写入完成状态。

另：活动手工请求 + `fetchImpl` 忽略 signal（`checkinTimeoutMs=300`）时，`close()` 600ms 后仍 `still-pending`；直到销毁客户端 socket 后才 `resolved`。

**修法**：

- service 级维护 `const inflight = new Set()` 与一个 `AbortController`（或每个 run 的 controller 登记进 Set）；`runAccounts`/`runProbe` 链接 service signal，`finally` 里从 Set 移除。
- `close()`：先 `closed=true`、`scheduler.stop()`、`serviceAbort.abort()`；再 `await Promise.allSettled([...inflight])`（或带截止的 drain，截止到点强制返回 cancelled 并清理 timer）；最后才关闭 HTTP 监听。
- scheduler 提供 `stop({abort:true})` 或 `drain()`，`tick` 检查 signal；不要只清 interval。
- `server.close()` 配 `closeIdleConnections()`；活动请求给 grace（如 1-2s）后 `closeAllConnections()`；`close()` 最终 await `bindLoop` 的 settled（见 R-04），避免关闭期间还有后台绑定/IPv6 启动。
- 回归：close resolve 后断言 fetch 调用数不再增加、state 文件 mtime/内容不再变化、scheduler.busy=false、无活动 handle。

---

## R-03（Critical）store 跨进程读改写竞态 + 读错误当空态，导致丢写/崩溃/清库

**位置**：`lib/store.mjs:101-106`（`writeJsonAtomic` 固定 tmp + `renameSync`，无重试/无清理）、`:126-141`（`readCreds`/`read` 的 `catch` 返回空）、`:169-180`（`updateSettings`）、`:192-224`（`upsertAccount`）、`:247-258`（`updateSite`/`appendEvent`）。

**根因**：

1. 所有更新都是同步 `read() → 修改 → write()`，没有任何文件锁/跨进程互斥。同一 configDir 被两个进程（多个 plugin host、独立进程 + 宿主、不同端口的实例）同时操作时，后写者覆盖先写者；Windows 上并发 `renameSync(tmp, target)` 还会 `EPERM`。
2. `read()`/`readCreds()` 把 `ENOENT`、`EACCES`、半截 JSON、并发读到旧内容等所有异常都当“没有数据”，返回 `normalizeState(null)` / `{credentials:{}}`。之后任何一次 `write` 都会把空态写回，永久抹掉账号/历史/凭据。
3. `writeJsonAtomic` rename 失败时 tmp 文件留在目录里；没有 fsync/备份/恢复。

**实测 A：多进程并发写（store 未变，最终仍适用）**：

4 个子进程各对同一 temp configDir 循环 80 次 `upsertAccount({id:prefix-i})` + `appendEvent(...)`，每次让出 `setImmediate`。期望 320 个账号/事件，三次运行：

| 运行 | 结果 |
|---|---|
| 1 | 3/4 子进程 `EPERM: operation not permitted, rename ...tmp -> aicoding-console-state.json` 崩溃（exit 1）；最终 accounts 89/320、events 84/320 |
| 2 | 3/4 子进程 EPERM 崩溃；最终 accounts 80/320、events 80/320 |
| 3 | 3/4 子进程 EPERM 崩溃；最终 accounts 86/320、events 85/320 |

在 HTTP 服务内，同步 store 异常被 `handle().catch` 捕获成 500（见 R-11 写失败探针），但调度器会静默 log 后丢这次结果；直接调用 store 的进程/启动迁移则直接退出。多实例并存时没有任何机制阻止两个 scheduler 同时运行。

**实测 B：损坏文件被空态覆盖**：

1. 写入账号 `keep-me` + 凭据 `SECRET` + 事件 `before`。
2. 把 state 文件截成一半：`store.read().accounts.length === 0`。
3. 调 `store.appendEvent({type:"after-corrupt"})` 后读盘：`accounts.length === 0`、`events === ["after-corrupt"]`，原账号/事件全部消失。
4. 把 credentials 文件写成 `{truncated`：`store.getCredential("keep-me") === null`；再 `updateCredential("new-one", ...)` 后文件只剩 `new-one`，旧凭据丢失。

**修法**：

- 跨进程互斥：每个 configDir 用锁文件（`openSync(lock,"wx")` + pid/心跳/过期回收）或直接改用 SQLite（WAL、事务）承载 state/credentials；所有 `read-modify-write` 在锁内完成。仅重试 rename 不能防丢写。
- 多实例：启动时获取目录独占锁/leader 租约；拿不到锁的实例要么失败退出，要么只读/禁用 scheduler，绝不让两个 scheduler 写同一目录。
- `read()` 区分 `ENOENT`（真空态）与解析/IO 错误：后者抛 `StoreCorruptError` 或返回 `{ok:false}`，禁止后续写覆盖；保留 `.corrupt-<ts>` 副本，尝试从上一个原子备份恢复。
- `writeJsonAtomic`：rename 失败清理 tmp；对 `EPERM`/`EBUSY`/`EACCES` 做有限退避重试；Windows 下 rename 目标被占用时先确保无并发写（锁）。
- 回归：多进程并发写后计数守恒且无 EPERM；截断/坏 JSON 后读抛错且原文件字节不变；两个实例同目录时第二个不能启动 scheduler。

---

## R-04（High）close() 清 retryTimer 却不唤醒 sleep，bindLoop 永挂

**位置**：`lib/server.mjs:465-474`（`if (retryTimer) clearTimeout(retryTimer)`）、`:476`（`const sleep = (ms) => new Promise((resolvePromise) => { retryTimer = setTimeout(resolvePromise, ms) })`）、`:479-489`（`await sleep(400)` 后回到循环顶部才检查 `closed`）。

**根因**：

- `sleep()` 的 Promise 唯一 resolve 路径是 `retryTimer` 触发。`close()` 只 `clearTimeout`，没有保存/调用 resolve。
- 如果 close 发生在两次重试之间的 400ms sleep 中，`bindLoop` 永远停在 `await sleep(400)`：不会再检查 `closed`，不会 `return`，`settled` 永不 settle。`settled.then` 的失败日志也永远不会执行。
- 现有 `tests/resilience.test.mjs` 的“closing a pending service cancels the background bind”只断言释放端口后 ECONNREFUSED/ready=false，未断言 `bindLoop/settled` 已结束，所以测试通过但问题仍在。

**实测（最终快照）**：

```
占位端口 + startService({ bindRetryMs:1200, loadBudgetMs:100, enableScheduler:false })
约 250ms（处于第一次 400ms sleep）调用 close()：closeMs=0，ready:false，pending:true
释放 blocker 并等待 1800ms：ping 仍 ECONNREFUSED；日志只有 attempt 1 与 loaded in background，没有 bindLoop 结束/失败日志
```

**修法**：

- 保存 `let wakeRetry = null`；`sleep` 中 `wakeRetry = resolvePromise`，定时器触发时清空；`close()` 里 `clearTimeout(retryTimer)` 后必须 `wakeRetry?.(); wakeRetry = null`，并 `await bindLoop.catch(...)`。
- 或改用 `AbortSignal.timeout`/可取消的 delay，在 `await` 后立即检查 `closed`；不要只靠下一次循环顶部检查。
- 回归：close 后断言 `bindLoop` 的 settled 在有限时间内完成（例如暴露 `handle.closedPromise` 或测试专用钩子），且不会在 close 后启动 scheduler/绑定 IPv6。

---

## R-05（High）超时是协作式 abort，不是硬截止；可无限挂起请求与 close

**位置**：`lib/server.mjs:187-215`（`runAccounts` 的 `setTimeout(() => controller.abort(), timeoutMs)` 后直接 `await checkAccount(...)`）、`:217-238`（`runProbe` 同理）；`lib/protocols/http.mjs:25-66`（transport 自己的 timer 也只 abort，然后 `await fetchImpl`/`await response.text()`）。

**根因**：

- `controller.abort()` 只改变 signal 状态并通知监听者；如果 `fetchImpl` 不响应 signal、或底层 `fetch`/`response.text()` 卡住不 settle，`await` 不会返回。`runAccounts` 没有 `Promise.race` 硬截止，`runProbe` 同样。
- `checkinTimeoutMs` 是“每个 runAccounts 调用的整批预算”，不是每个 HTTP 请求；`/api/checkin` 无 accountId/siteId 时按 SITES 串行调用多个 runAccounts，每个都可能各耗满 45s。
- `close()` 等 `server.close()` 时，活动请求卡在 fetch 上会让 close 一直 pending（见 R-02 实测）。

**实测（最终快照）**：

- `startService({ checkinTimeoutMs:300, fetchImpl: () => new Promise(() => {}) })`；保存账号后 POST `/api/checkin {accountId:"A"}`。
- 800ms 后（超过 timeout 500ms）客户端仍未收到响应；fetch 调用 1 次；此时 `close()` 600ms 仍 `still-pending`。销毁客户端 socket 后 close 才 resolve。
- 说明：真实全局 fetch 通常会响应 AbortSignal，但这只是依赖实现行为，不是服务端硬保证；自定义 fetchImpl、DNS/连接卡住、response body 卡住等都不受控。

**修法**：

- 封装 `withHardDeadline(promise, ms, onTimeout)`：`Promise.race([promise, timerReject/resolveCancelled])`；到点 abort 并返回 `cancelled` 结果，同时给原 promise 挂 `.catch(()=>{})` 防 unhandled rejection；每个账号/每个 HTTP 步骤都设预算，整批另有总预算。
- `rawFetch` 的 `response.text()` 也要有同一 signal 的硬截止（或在 race 中包住整个 `fetchImpl`+读取）。
- close 用 abort + drain + grace 强制关闭（见 R-02）。

---

## R-06（High）index 单例永久缓存，无 close/ready 生命周期

**位置**：`index.mjs:4`（`let started = null`）、`:9-20`（只有 `!started` 才启动；`.catch` 只在启动 Promise reject 时清空；成功永不清理；`return {}` 丢弃 handle）。

**根因/影响**：

- 首次 `server()` 成功后 `started` 永远 resolved；第二次调用无论传什么 `options.port` 都返回 `{}`，不会绑定新端口，也不会关闭旧实例。
- 当前 `startService` 返回的 `serviceHandle` 带 `ready/pending/port/url/close`，但 index 直接丢掉，宿主拿不到 close 或 pending 状态；`loadBudgetMs` 的 pending 语义对宿主不可见。
- 当前 index 不再传 `configDir: input?.directory`（数据目录改为固定用户配置目录，见 server 顶部注释），多个 plugin host 默认共享同一 store，放大 R-03。

**实测（前一份 index 快照逻辑相同；最终快照仅去掉 configDir）**：

- 依次 `plugin.server(input1,{port:p1})`、`plugin.server(input2,{port:p2})`：第二次耗时 0ms 返回 `{}`；`p1` ping 200 且 instance 仍是第一次的；`p2` ECONNREFUSED。日志只有一次 listening。

**修法**：

- index 暴露 handle（或至少 `ready/pending/close`）；宿主卸载/重载时调用 close。若宿主契约只允许返回 `{}`，用宿主提供的 dispose 钩子注册清理函数。
- `started` 保存 `{promise, handle}`；`promise` reject 或 `handle.readyPromise` reject 时清空；二次调用若端口/配置不同，先关闭旧 handle 或明确拒绝而不是静默复用。
- 多实例场景配合 R-03 的目录锁/leader 机制，避免默认共享目录双写。

---

## R-07（Medium）body 限额只在 readBody 路由生效

**位置**：`lib/server.mjs:58-73`（`readBody` 的 64KiB 限额）、`:299-303`（POST select 不读 body）、`:429-431`（POST scheduler/run 不读 body）、`:434`（未知路由 404 不读 body）。

**实测（最终快照，带有效 key）**：

- `POST /api/accounts`，Content-Length 70KiB（全 A）：返回 `413 {"error":"request too large"}`；连接仍 `Connection: keep-alive`，同一 socket 上紧跟的 `GET /api/ping` 正常返回 200（无请求走私/错位；Node 会 drain 剩余 body）。
- `POST /api/accounts`，chunked 3×32KiB：同样 413，后续 pipelined ping 200。
- `POST /api/scheduler/run`，Content-Length 256KiB：返回 `200 {"ok":true,"running":false}`，随后同连接 ping 200；未读的 256KiB 被 Node 丢弃。
- `POST /api/nope`，Content-Length 256KiB：返回 404，随后 ping 200。
- 结论：读 body 的路由限额有效且 keep-alive 安全；不读 body 的路由可被塞任意大 body（本机回环仍需有效 key，属认证后 DoS/带宽面，不是远程未授权 RCE）。

**修法**：

- 在路由分发前统一检查 `Content-Length`；超过 `MAX_BODY` 直接 413 + `Connection: close` 并 `req.destroy()`（或在响应前不读取）。
- 对不消费 body 的路由，不要简单 `req.resume()` 无上限；挂数据计数，超过上限 destroy；或要求 POST 路由必须读取/丢弃 body 并套同一 cap。
- 明确 413 后是否关闭连接；当前 Node drain 行为可用，但不要依赖未声明行为。

---

## R-08（Medium）原型链 key / 非法 URI 造成 500 与非法状态持久化

**位置**：`lib/server.mjs:299-307`（select/get site）、`:356-362`（checkin）、`:395-398`（open）、`:407-408`、`:418-419`（history/quota）；`lib/store.mjs:65`、`:183`（`SITE_BY_ID[...]` 真值判断）；`:281`、`:306`、`:341` 的 `decodeURIComponent` 未包裹（部分已用 try 的静态路径除外）。

**实测（最终快照）**：

| 请求 | 结果 |
|---|---|
| `GET /api/history?siteId=__proto__` | 500 `{"error":"internal error"}`；日志 `Cannot read properties of undefined (reading 'map')` |
| `GET /api/history?siteId=constructor` | 500 同上 |
| `GET /api/quota-ledger?siteId=__proto__` | 500 同上 |
| `POST /api/sites/__proto__/select` | 200 `{"ok":true,"selectedSiteId":"__proto__"}`；落盘 `selectedSiteId:"__proto__"` |
| `POST /api/checkin {"siteId":"__proto__"}` | 200 `summary:{outcome:"inactive",counts:{}}`（把原型对象当 site） |
| `GET /api/sites/%E0%A4%A` | 500 `internal error`；日志 `URI malformed` |

`SITE_BY_ID` 是普通对象，`SITE_BY_ID["__proto__"]`/`["constructor"]` 命中继承属性；`state.sites[id].history` 对不存在/继承 key 无保护。不是进程崩溃，但可被认证客户端稳定打 500 日志/错误状态；`selectSite` 把非法值写盘，后续 normalizeState 仍会因 `SITE_BY_ID["__proto__"]` 真值而保留它。

**修法**：

- `SITE_BY_ID` 改 `Map` 或 `Object.create(null)`；所有查找统一 `hasOwn`/`siteById(id)`，`selectSite`/normalizeState 校验必须是已知站点 id。
- `decodeURIComponent` 包 try，URIError 返回 400/404；history/quota 用 `state.sites[id]?.history ?? []`。
- 回归：上表全部 400/404，不落非法 selectedSiteId，不产生 500 日志。

---

## R-09（Low）静态文件/路径穿越：当前安全，剩余硬化项

**位置**：`lib/server.mjs:279-290`。

**实测（最终快照）**：

- 404：`/ui/%2e%2e%2flib%2fstore.mjs`、`/ui/..%5clib%5cstore.mjs`、`/ui/%2e%2e/lib/store.mjs`、`/ui/C:/Windows/win.ini`、`/ui/%00.js`、`/ui/app.js%00.txt`、`/ui/%252e%252e%252fapp.js`、`/ui/../lib/store.mjs`。
- 200：`/ui/./app.js`、`/ui/app.js`（正常）。`ui/` 下实际文件均为普通 Archive 文件，无 symlink/junction。

**剩余风险/修法**：

- 当前用 `resolve(UI, rel)` 词法前缀 + 禁止 `..`/`\`/前导 `/`，能挡常见穿越；但 `file.startsWith(UI+sep)` 不解析 symlink/junction。若 `ui/` 可被本地低权限写入，可放 symlink 指向外部再经 `/ui/` 读取。建议 `realpath(UI)` + `realpath(file)` 后检查真实路径前缀。
- `readFile(file)` 整文件读入内存且无大小上限/流式；静态资源被替换成超大文件时每次请求都整读。建议 `createReadStream` + 大小上限，或至少 `stat.size` 上限。
- CSP 只加在 `/` 首页（`:273-276`），`/ui/*.js|svg|html` 直接响应未带 CSP。建议静态响应也带同一 CSP（注意 JS 需要 `script-src 'self'` 语义）。
- 未实现 HEAD/ETag/缓存，非崩溃问题。

---

## R-10（Info）HTTP 超时、keep-alive 与优雅关闭的 Node 默认值

本机 `http.createServer()` 探针（Node v24.21.0）：

| 属性 | 值 |
|---|---|
| `headersTimeout` | 60000 ms |
| `requestTimeout` | 300000 ms |
| `keepAliveTimeout` | 5000 ms |
| `timeout`（socket inactivity） | 0（禁用） |
| `connectionsCheckingInterval` | 30000 ms |
| `maxRequestsPerSocket` | 0（不限） |

- 响应头实测 `Keep-Alive: timeout=5`。空闲 keep-alive 连接存在时调用 `close()`：约 1ms 返回（Node 19+ 会自动关闭 idle 连接），正常。
- 慢请求：只发送不完整请求头并保持连接，75s 探针超时时客户端仍未收到关闭；随后延长到 115s 的探针实测服务端在 `elapsedMs:90000` 返回 `HTTP/1.1 408 Request Timeout` 并 `Connection: close`。即名义 `headersTimeout=60s`，实际因 `connectionsCheckingInterval=30s` 的检查粒度要到 90s 才断开；`requestTimeout=300s` 下慢 body 最坏可占用连接约 5 分钟。
- 活动请求卡在 handler/fetch 上时 `server.close()` 不返回（R-02/R-05 实测）；没有 `closeAllConnections()`/grace 定时器。
- `startService` 没有显式设置 `headersTimeout/requestTimeout/keepAliveTimeout/maxRequestsPerSocket`，完全依赖 Node 默认值。

**建议**：

- 显式设置 `server.headersTimeout`（如 15s）、`requestTimeout`（如 30s）、`keepAliveTimeout`（5s）、`maxRequestsPerSocket`（如 1000），并把 `connectionsCheckingInterval` 纳入考虑；对 `/api/checkin`、`/api/balance` 这类长操作单独设服务端响应上限。
- `close()` 用 `closeIdleConnections()` + 限时 `closeAllConnections()`；同时 abort/drain 业务任务（R-02）。
- 注意 `requestTimeout` 仅覆盖接收请求，不覆盖 handler 执行时间；业务硬截止仍需 R-05。

---

## R-11 已验证正常/未复现的问题

1. **同 server 重新 listen 可行**：Node v24.21.0 下对同一 `net.Server` 连续 3 次在占用的 `127.0.0.1:port` 上 `listen`，每次都得到 `EADDRINUSE`，`server.listening=false`、`_handle=false`；释放占位后第 4 次同一 server `listen` 成功并返回正确 address。结论：当前 Node 无需每次新建 server；`listenOnce` 的 error/listening once 清理也正确。`tests/bind.test.mjs` 3 项通过；`tests/resilience.test.mjs` 中后台绑定成功项通过。注意仅实测 v24.21.0，package engines 声明 >=22，Node 22 未在本机实测。
2. **双栈回环**：`port:0` 实例同时监听 `127.0.0.1` 与 `::1`；`GET http://127.0.0.1:port/api/ping`、`http://[::1]:port/api/ping`（Host `[::1]:port`）、Host `localhost:port` 均 200；进程活跃资源有两个 `TCPServerWrap`。IPv6 失败被 catch 为 `server6=null`，不影响 IPv4。注意 IPv6 启动在 await 中，与 close 的竞态见 R-04 修法建议。
3. **客户端中断**：带有效 key 的 `POST /api/accounts` 发一半 body 后 `destroy`：服务日志 `error aborted`，随后 `/api/ping` 200，进程未退出；半关闭（`socket.end`）返回 `400 Bad Request` 且服务存活；签到请求在慢响应期间客户端断开，响应阶段未造成 unhandled rejection/退出。
4. **大 body/keep-alive**：读 body 路由 70KiB 与 chunked 96KiB 都 413，pipelined ping 仍 200，无连接错位；详见 R-07 的绕过。
5. **路径穿越**：常见编码变体全部 404；详见 R-09。
6. **同步 store 写失败在 HTTP 内被捕获**：把 `aicoding-console-state.json` 预先建成目录，`POST /api/accounts` 返回 500 `internal error`，随后 `/api/ping` 200，日志为 EPERM rename；服务不崩。但调度器路径只 log，数据操作失败，且 tmp 残留（R-03）。
7. **测试**：`node --test` 在最终快照 58/58 pass（包含并发新增的 bind/resilience 测试）。测试全绿不代表 R-01~R-08 已覆盖，见下节。

**未处理 rejection 的残余风险**：`lib/server.mjs:437-445` 的 `handler` 用 `handle(req,res).catch(...)`，但 catch 回调内部直接调用 `send(...)`，没有外层 try/catch；若 `res.writeHead`/`JSON.stringify` 在 catch 中再次抛错（如未来 body 变成不可序列化对象、headers 已变更的竞态），该 `.catch` 返回的 Promise 会变成未处理 rejection。当前可复现路径均未触发，但建议把 catch 回调包成 `try { ... } catch (e) { try { res.destroy() } catch {} }` 或在末尾加 `.catch(()=>{})` 终止链；`log` 回调也应假定可能抛错（index 已包 try/catch，直接 startService 调用者未必）。

---

## R-12 测试缺口（建议补的回归）

- 后台绑定 pending 后最终失败：必须观察到失败/可重试（R-01）。
- close 发生在 retry sleep 中：断言 `bindLoop` settled 完成、无悬挂 promise（R-04）。
- close 时 scheduler busy / 手工请求 in-flight：断言 abort、无 post-close fetch、无 post-close 写盘（R-02）。
- 两个进程/两个实例同 configDir 并发 upsert/append/updateSettings：断言无 EPERM、无丢写；第二个 scheduler 不得启动（R-03）。
- 截断 state/credentials：读必须报错且写不得覆盖原文件（R-03）。
- `fetchImpl` 忽略 abort：`checkinTimeoutMs`/`balanceTimeoutMs` 到点必须返回 cancelled，`close()` 有界（R-05）。
- 不读 body 的 POST 路由超大 body：应 413/拒绝或受同一 cap（R-07）。
- `siteId=__proto__/constructor`、非法百分号编码：不得 500、不得落非法状态（R-08）。
- 慢头/慢 body/空闲 keep-alive 下的超时与 close 时间上限（R-10）。

---

## 附：主要探针环境与清理

- 所有探针脚本/临时配置目录均在 `%TEMP%` 下自建（`rt-runtime-audit-*`、`rt-audit-*`），通过显式 `configDir` 隔离，不触碰仓库源码或用户真实 magpie 配置；测试使用 `os.tmpdir()` 并自行清理。
- 探针覆盖：同 server relisten、startService 绑定成功/超时/pending 失败、close during sleep、close with active request、scheduler post-close、raw HTTP abort/half-close/oversized/chunked/no-read-route、traversal 变体、prototype keys、多进程 store race、截断文件覆盖、写失败 500、双栈监听、Node HTTP 默认值/慢头。
- 交付前删除上述自建临时脚本与目录；本报告是唯一写入仓库的文件。
