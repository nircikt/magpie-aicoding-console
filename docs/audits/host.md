# magpie plugin-host 重启与「AI管理站」卡云朵取证报告

审计角色：magpie 宿主红队（只读）。  
取证窗口：2026-12-16 23:38–23:51（Asia/Singapore）。  
约束执行：未运行 magpie 命令、未操作 GUI、未修改仓库源码；本报告是唯一写入文件。

> 并发干扰声明：取证期间另一进程在 23:40:25 把装机副本从 `e88b208 / 2.0.0` 切到 `2f0deba / 2.0.1`，并把 `plugins.json` 的 spec 从 pinned SHA 改为裸 `github:nircikt/magpie-aicoding-console`。本报告区分“用户报障时的 2.0.0 行为”和“审计期间出现的 2.0.1 行为”，不把后者倒灌为原始根因。

## 0. 五条关键结论

1. host 重启由 magpie 父进程收到 Bun `heavy` 内存事件后主动 recycle，不是 EADDRINUSE 崩溃。
2. 3528/3497 冲突是新旧 host 重叠排水、固定端口服务未释放的症状与放大器。
3. 卡云朵最符合 boot.js/bridge 无超时等待 `magpie.ready`/options/service；host JS 不负责 iframe。
4. 2.0.1 的 90s bind 重试超过 host 20s 加载预算，产生超时后仍晚绑定/占端口的僵尸服务。
5. 插件侧最大韧性＝短预算启动＋租约/健康探测＋端口发现＋页面自诊断/降级；不能根治宿主内存回收。

## 1. 证据清单

| 证据 | 路径/位置 | 关键内容 |
|---|---|---|
| 应用日志 | `C:\Users\c\AppData\Local\magpie\logs\app.log` | 23:26 起 host 高频启动；3528/3497 冲突；23:40:58 起出现 `load didn't finish in 20s` |
| Bun host | `C:\Users\c\.cache\magpie\plugin-host\host-8527682384cf.js` | `watchHeavy`、`inTime`、`loadPlugins`、stdin close 退出；无 page/iframe 加载器 |
| 宿主二进制 | `D:\magpie\magpie.exe` 0.1.6157 | `internal/plugin.(*host).dispatch` 匹配 `"heavy"` 后派生 `recycle` |
| 插件注册 | `C:\Users\c\.config\magpie\plugins.json` | AI管理站 options.port=3528；fingerprint-lab@latest；bohrium-push/Document 本地路径 |
| 插件清单 | 装机 `magpie-aicoding-console/package.json` | `magpie.page.service.port=3527`、`option="port"`；显示名 AI管理站 |
| 带路页 | 装机 `page/boot.js` | 顺序 await options.get → magpie.ready → magpie.service，均无超时 |
| 页面桥 | `magpie.exe` 内嵌 `_magpie/bridge.js` | `api.ready = call("hello")...`；`call()` 无超时，等待 parent 应答 |
| 服务实现 | 装机 `lib/server.mjs` | 2.0.0 单次 listen；2.0.1 默认 `bindRetryMs=90_000` |
| 进程树 | `Win32_Process` / `Get-Process` 只读采样 | 主 GUI PID 29936 下同时存在多个 magpie-bun；另有 CLI 父进程派生的 host |

### 1.1 日志时间线（节选）

| 时间 | 行号（取证时） | 事件 |
|---|---:|---|
| 22:56:02–23:08:35 | 21270–21418 | 2.0.0 安装/重载期，多次 host start；3528 与 3497 交替成功/冲突 |
| 23:08:35–23:26:15 | 21418–21445 | 相对稳定约 18 分钟，无高频 host start |
| 23:26:15 起 | 21445+ | 高频 host start 恢复，常见间隔约 9–40s，个别到 76s |
| 23:38:54 | 21902–21904 | 新 host 中 AI管理站 2.0.0 成功监听 127.0.0.1:3528；fingerprint-lab 为 standby |
| 23:39:12 | 21912–21925 | 下一 host 中 fingerprint-lab 3497 冲突；AI管理站 3528 `didn't load` |
| 23:40:25 | 配置/文件 mtime | 并发装机切到 2.0.1；spec 变为裸 GitHub ref |
| 23:40:32–23:40:58 | 21954–21966 | 2.0.1 每 400ms 重试 3528；20s 时 host 判 `load didn't finish` |
| 23:41:31 | 21977 | 已被判超时的启动流程仍晚绑定成功，2.0.1 listening on 3528 |
| 23:48:17 | 最新尾部 | 再次出现“超时后晚绑定”；同秒另一 host 也报 listening，端口所有权混乱 |
| 23:49:40 | 最新尾部 | 新一轮 20s 加载超时；重试继续到 attempt 200+ |

日志中的 `bohrium-push` 错误为 `BuildMessage: "canonical" has already been declared`；`Document` 错误落在 host `entries()`/import 入口检查。二者是加载失败记录，不是 host 进程退出信号。

### 1.2 进程采样（只读）

23:44 左右：

```text
pid=36336 ppid=29936 start=23:42:57 ws=234MB private=541MB
pid=29048 ppid=29936 start=23:43:50 ws=289MB private=610MB
pid=37060 ppid=36244 start=23:44:39 ws=138MB private=429MB  # 非主 GUI 父进程
```

23:50 左右：

```text
pid=36904 ppid=29936 start=23:48:17 ws=208MB private=504MB
pid=39924 ppid=29936 start=23:49:20 ws=277MB private=603MB
pid=39532 ppid=32812 start=23:50:55 ws=237MB private=540MB  # 非主 GUI 父进程
```

说明：主 GUI magpie（PID 29936）下同时存在多个 Bun host，符合“新 host 接管、旧 host 排水”的重叠模型。WorkingSet/Private 不等于 Bun `process.memoryUsage().rss`，不能据此反推精确阈值；但多 host 并存与高内存占用支持内存回收路径。日志还混有 CLI/其他父进程派生的 host，不能把每条 `host starts` 都算作 GUI 重启。

## 2. host 重启的真正触发者

### 2.1 Bun 侧：内存 watchdog 发 `heavy`

`host-8527682384cf.js:399-418`：

```js
// magpie then starts a new host for the calls to come and stops this one
// once its own are answered (host.go's heavyBound and recycle).
function watchHeavy(heavy) {
  const mb = Number(heavy?.mb)
  ...
  const rss = () => process.memoryUsage().rss / 1048576
  const timer = setInterval(() => {
    if (process.uptime() * 1000 < after || rss() <= mb) return
    Bun.gc(true)
    const held = rss()
    if (held <= mb) return
    clearInterval(timer)
    send({ event: "heavy", count: Math.round(held) })
  }, every)
}
```

`init` 在 `loadPlugins` 完成后启动该 watchdog（`host-8527682384cf.js:4505-4507`）。因此触发条件是：宿主 RSS 超过父进程下发的 `heavy.mb`，且强制 GC 后仍超限。

### 2.2 Go 父进程：`dispatch` 收到 `heavy` 后 recycle

对 `D:\magpie\magpie.exe` 的只读反汇编显示：

```text
0x140aa06c5  cmp    $0x5,%rdx              # event 字符串长度 5
0x140aa06cf  cmpl   $0x76616568,(%rsi)     # "heav"
0x140aa06db  cmpb   $0x79,0x4(%rsi)        # "y"
...
0x140aa078b  lea    0x5ce(%rip),%rcx       # 0x140aa0d60 = dispatch.gowrap1

0x140aa0d60 <dispatch.gowrap1>
0x140aa0d72  call   0x140a9f2a0            # (*host).recycle

0x140a9f2a0 <(*host).recycle>
0x140a9f325  call   0x140a9afa0            # (*host).retire
```

这证明父进程不是因插件抛错而被动崩溃重启，而是在收到 `heavy` 事件后主动退休当前 host、启动替代 host。旧 host 按设计继续把已接收调用答完，因此会与新 host 重叠存活。

### 2.3 EADDRINUSE 是症状/放大器，不是初始触发者

- AI管理站与 fingerprint-lab 都把 HTTP 服务跑在 Bun host 进程内，并绑定固定回环端口。
- host 被 recycle 后，旧进程可能仍持有 3528/3497；新进程初始化时立即撞端口。
- 2.0.0 的 AI管理站单次 `listen` 失败即 reject，host 将该插件记为 `didn't load`；这不会杀死 host。
- fingerprint-lab 有主从/接管逻辑，最多等自身旧实例约 8s，仍占则报错；它没有 `process.exit`/kill 宿主逻辑（仅 `process.kill(pid, 0)` 活性探测）。
- `loadPlugins` 对每个插件用 `Promise.all + inTime` 隔离失败（`host-8527682384cf.js:1829-1869`）。bohrium-push/Document 的语法/入口错误只形成错误条目。
- 早期日志确有 `the plugins keep changing ... next host starts in ...` 的加载集合抖动退避；但 23:26 后的高频尾部没有该退避文案，主路径更符合 heavy recycle + 重叠排水。

结论：真正触发者是 magpie 父进程的 host 内存回收机制；端口冲突、插件加载失败和页面不可用是下游后果。并发 CLI host 会污染日志计数，但不改变主 GUI 下多 host 并存的事实。

## 3. 页面卡云朵：host 重启、iframe 失败，还是 boot.js 等 ready？

### 3.1 host JS 不加载 page/iframe

`host-8527682384cf.js` 是 stdin/stdout JSON-RPC 插件运行时，负责 provider/tool/auth/config 等；全文没有 iframe/page 导航加载器。页面壳与 `_magpie/bridge.js` 由 magpie 主程序提供。因此“host JS 里 iframe 加载失败”不是可直接定位的机制。

### 3.2 boot.js 存在无超时串行等待

装机 `page/boot.js` 关键路径：

```js
const opts = await window.magpie?.options?.get?.()   // L14，无超时
...
const current = await window.magpie?.ready           // L20，无超时
...
let service = window.magpie?.service                 // L27-31，ready 后才可靠
...
location.replace(url)                                // L52
```

内嵌 bridge 的语义：

```js
function call(method, params) {
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    parent.postMessage({ magpie: 1, id, method, params }, "*");
  });
}
api.ready = call("hello").then(({ context, service, visible, ...theme }) => { ... })
```

`call()` 没有超时/拒绝兜底；`magpie.service` 在 `ready` 后才设置。若父窗口在 host 重启/初始化抖动期间不回 `hello` 或 `options.get`，boot.js 会停在跳转前，外层页面壳持续显示加载态/云朵。

### 3.3 端口与降级路径也会造成“打不开”，但表现不同

- manifest 默认 `service.port=3527`，运行 options 为 3528；boot.js 的 `DEFAULT_PORT=3527`。若 `options.get` 失败被 catch 吞掉，可能回退 3527，而真实服务在 3528。
- 若 boot.js 已 `location.replace` 到死端口，iframe/浏览器通常显示连接拒绝/空白错误页，而不是永远停在带路页之前的云朵。
- 若服务短暂监听但 UI `/api/state` 失败，`ui/app.js` 有 `fatal()`/`boot-error` 可见错误，也不应只剩云朵。

判定：在禁止 GUI/CDP 取证的约束下，不能把云朵唯一归因到某一层；但代码证据最强指向 **boot.js/bridge 的无超时 ready/options/service 等待**，host 重启造成的服务空窗/端口漂移是诱因。iframe 网络失败是次级可能，且通常会有替换后的错误页而非持续云朵。

## 4. 2.0.1 并发修复的韧性缺陷

2.0.1 把单次 listen 改成 `bindRetryMs=90_000`、400ms 间隔重试。方向正确，但预算与宿主契约冲突：

1. host `loadWait` 默认/下发为 20s；`inTime` 超时只丢弃结果，不取消底层步骤（`host-8527682384cf.js:421-436`）。
2. 日志实测：23:40:58、23:42:12、23:49:40 均报 `the plugin's load didn't finish in 20s`，但重试继续到 attempt 100/200。
3. 23:41:31、23:48:17 出现“host 已判失败后服务仍晚绑定成功”。这会让旧/僵尸 host 继续占 3528，新 host 继续重试，形成端口所有权混乱。
4. `index.mjs` 的 `started` promise 在超时后仍可能晚 resolve；没有 abort/cleanup，也没有把晚到结果与当前 host 代际隔离。
5. 新增 `tests/bind.test.mjs` 只测 5s/300ms 自定义预算，不覆盖默认 90s 与 host 20s  deadline 的冲突、超时后清理、晚绑定抑制。

因此 2.0.1 不是完整修复，而是把“快速失败”改成“慢速僵尸”，可能延长端口冲突并增加 host 内存/事件循环负担。

## 5. 插件侧可做的最大韧性改进

### P0：启动预算必须小于 host 加载预算

- `startService` 总 deadline 建议 8–12s，bind 重试预算 2–5s，间隔 100–250ms 加 jitter。
- 接收/构造 AbortSignal；超时后 `server.close()`、清 timer、停 scheduler、拒绝 promise。
- `index.mjs` 用代际 token 丢弃晚到结果；超时后 `started=null`，绝不允许服务在 host 已判失败后继续监听。
- 默认 `bindRetryMs` 不得大于宿主 `loadMillis` 的安全比例；测试必须覆盖默认值与 20s host deadline。

### P0：端口所有权租约 + 健康探测

- 绑定前探测 `/api/health`：校验 `service/version/instance/storeIdentity/port/pid/generation`。
- 用原子租约文件记录 pid、instance、version、storeIdentity、port、generation、heartbeat、fencing token。
- 健康同服务实例存在：优先复用/重定向，或在短预算内等待交接；不要盲目杀进程。
- 租约陈旧才接管；写操作与 scheduler 必须校验 fencing token，防止旧 host 晚到后双写。
- 外部程序占端口：快速失败并给出可操作诊断；不要无限重试。

### P1：端口发现与 manifest 对齐

- 统一 `package.json magpie.page.service.port`、`options.port`、boot.js 默认值；当前 3527/3528 分裂是隐患。
- 优先使用 bridge 提供的真实 service URL；其次读租约/健康探测发现实际端口。
- 若宿主契约允许，支持 `port=0`/小范围 fallback，并把实际 URL 发布给页面；否则固定端口必须配租约与短预算。
- 发布 spec 固定 SHA，避免裸 ref 在并发会话中漂移。

### P1：页面自诊断与可见降级

- boot.js 对 `options.get`、`magpie.ready`、service 解析分别加 1–2s 超时，总预算约 3s；超时不阻断诊断。
- 跳转前 preflight `/api/health`（AbortSignal.timeout）；健康才 `location.replace`，否则留在带路页。
- 带路页显示阶段状态：bridge 是否存在、hello/ready 是否应答、options 是否超时、service URL、health 状态码/网络错误、实际端口。
- 提供重试、手动打开地址、复制诊断；捕获 `error`/`unhandledrejection`。
- 服务不可用时展示非敏感 last-known-good 缓存/只读降级视图，标注 stale 时间；禁用写操作。

### P2：降低 host 内存与重叠伤害

- 失败路径关闭 server/IPv6 candidate/scheduler/timers；定时器 unref；避免重试风暴。
- 服务健康响应加入 pid/generation/lease，便于识别僵尸监听。
- 页面 UI 请求加超时与单飞，避免 host 抖动时堆积 fetch。
- 明确边界：插件只能缓解固定端口与页面等待，不能阻止父进程因全宿主 RSS 超限而 recycle；宿主侧需调整 heavy 阈值/插件内存/加载数量。

## 6. 建议验收门

1. 占用端口在 2s 内释放：插件在 host 20s 预算内成功监听，health/version/instance/lease 一致。
2. 端口持续占用：插件在短预算内失败并清理，无晚绑定、无残留监听、无 scheduler。
3. 模拟 host init 超时：底层 startService 被 abort，晚到 resolve 被丢弃。
4. 旧 host 持端口排水：新 host 通过租约/健康探测复用或短等待接管，不产生双主双写。
5. bridge ready/options 不应答：boot.js 3s 内进入可见诊断/降级，不永久云朵。
6. health 拒绝/401/403/错误端口：页面显示对应层错误与重试入口。
7. 真实 GUI：插件页打开后可见业务 UI；host recycle 后页面可恢复或显示 stale 降级。

## 7. 最终判定

- **触发者**：magpie 父进程的 `heavy` 内存回收；Bun watchdog 发事件，Go dispatch 调 recycle/retire。
- **端口冲突**：固定端口服务随 host 重叠排水而争用；EADDRINUSE 是后果，2.0.1 长重试进一步放大。
- **卡云朵**：最强代码证据是 boot.js/bridge 无超时等待 ready/options/service；host 重启造成服务空窗与端口漂移。禁止 GUI 取证，不能唯一排除 iframe 层。
- **最大插件侧韧性**：短预算可取消启动、租约/健康/代际隔离、真实端口发现、页面超时自诊断与只读降级。
- **不可插件侧根治**：全宿主内存超限导致的 host recycle 需要 magpie 宿主侧治理。
