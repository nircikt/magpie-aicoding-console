# UI 只读审计报告 — magpie-aicoding-console

日期：2026-12-16（Asia/Singapore）  
仓库：`D:\DSH NEXT\Harness\workspace\default-workspace\magpie-aicoding-console`  
基线：HEAD `2f0deba`（VERSION `2.0.1`）。审计期间检测到工作树有并发修改（`index.mjs`、`lib/server.mjs`、`ui/app.js`、`lib/sites.mjs`、`package.json`、`tests/console.test.mjs` 及新增 `tests/bind.test.mjs`、`tests/resilience.test.mjs`，非本审计写入；工作树 VERSION/package 已升到 `2.0.2`，仅版本号变化，相关行号未漂移）；本报告行号与结论以最终读取的工作树为准。`page/boot.js`、`page/index.html`、`ui/index.html`、`ui/style.css` 未被并发修改。  
范围：`page/boot.js`、`page/index.html`、`ui/app.js`、`ui/index.html`、`ui/style.css`；为核对 CSP、鉴权、API 一致性，只读参照 `lib/server.mjs`、`lib/sites.mjs`、`lib/state.mjs`、`lib/store.mjs` 与参考插件 `magpie-fingerprint-lab`。  
约束执行：未改任何被审计文件；未运行 magpie；唯一写入为本文件。临时探针使用系统临时目录，结束后已关闭并删除。

## 0. 结论摘要

1. **本地直连的 API 路径与 `x-acb-key` 链路一致**：`GET /` 注入 `meta[name="acb-key"]`，`ui/app.js` 读取后以 `x-acb-key` 调 `/api/*`；Host、Origin 三态、OPTIONS、key 闸序与参考实现同型。探针证实带 key + `Origin: null` 的 `/api/state` 返回 200；OPTIONS 返回 204 且允许 `x-acb-key`。
2. **“页面壳/空白、内容不出现”的首要根因：实际响应缺 CORS，沙箱 opaque origin 下 module 脚本和 API 读取都会被浏览器拦。** `lib/server.mjs:48-52` 的 `send()` 没有默认 CORS；`corsHeaders(req)`（`:101-105`）只在 OPTIONS（`:257`）使用。`/ui/app.js`（`:289`）和 `/api/state`（`:295`）等实际响应都没有 `Access-Control-Allow-Origin`。magpie 页面 iframe 为 opaque origin（`sandbox allow-scripts`，无 `allow-same-origin`），模块脚本按 CORS 取，`Origin: null`，无 ACAO 直接失败；即使模块执行，跨源 fetch 预检虽过，实际响应无 ACAO 仍会被浏览器拦成网络错误。参考插件明确注明“模块脚本一律按 CORS 取；沙盒框架的 Origin 是 null，所以静态文件也要回显 CORS 头”（fingerprint-lab `lib/server.mjs:338-339`），且其 `send()` 默认 `cors:true`（`:280-288`）。
3. **CSP 只有 `'self'`，缺显式 `http://${Host}`**：参考实现注明 opaque origin 下 WebKit 的 `'self'` 不匹配，需要把实际 origin 加进 `script/style/img/font/connect-src`（fingerprint-lab `lib/server.mjs:318-331`）。本仓库 `lib/server.mjs:22` 只有 `'self'`。即使某些 Chromium 路径放行，U-01 的 CORS 缺失仍会拦。
4. **绝对路径 `/ui/*`、`/api/*` 在 magpie web 反向代理路径前缀下会逃逸前缀**：参考 UI 用 `./style.css`、`./app.js`，API 用 `new URL("api/", document.baseURI)`（fingerprint-lab `ui/index.html:8,13`、`ui/api.js:1,14`）。本仓库 `ui/index.html:7,76` 与 `ui/app.js` 全用根绝对路径；boot 虽保留 service base 的路径，UI 随后仍打代理根。
5. **boot 主跳转与真实 bridge 兼容，但健壮性不足**：真实 bridge 的 `ready` 是 Promise 属性，`service` 是 hello 后设置的字符串（magpie 内嵌 bridge 源码）。本仓库 `await window.magpie?.ready` 与 string/function/Promise/object 兼容处理可用；但 `options.get()` 在 `ready` 之前且无超时，parent 不应答时会永久停在“正在连接”。`location.replace` 后旧文档的 5 秒诊断定时器不能指望可见。
6. **未发现可利用 XSS**：所有 `innerHTML` 拼接的服务端字符串均经 `esc()`；`toast/fatal/events` 用 `textContent`；`window.open` 的 URL 由服务端白名单校验。残余风险是“任何未来 XSS 都会直接偷到 DOM 里的 console key”，以及少量裸插值依赖“字段必为数字/静态注册表”的假设。
7. **功能缺口明确**：账号只有新增/删除/签到，无编辑、启停、单账号额度刷新；调度无重试/复核参数、无立即运行、无运行态/实时刷新；历史/额度只截断展示，无筛选/分页/导出；签到无 force、无按 capability 收敛按钮，手动站点“打开签到页”依赖异步 `window.open`，在沙箱/弹窗拦截下可能静默失败。

## 1. 证据与方法

- 语法：`node --check page/boot.js`、`ui/app.js`、`lib/server.mjs` 均 exit 0。
- 临时 HTTP 探针（不启动 magpie；`startService({port:0, configDir:<系统临时目录>, enableScheduler:false})`，结束后 close + 删除临时目录；对最终工作树复测）：
  - `GET /` → 200，注入 `acb-key`；CSP 为 `default-src 'none'; script-src 'self'; style-src 'self'; ... connect-src 'self'; ... frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*`；`x-frame-options: SAMEORIGIN`。
  - `GET /ui/app.js`（`Origin: null`）→ 200，`text/javascript; charset=utf-8`，**无 ACAO**。
  - `GET /api/state`（`x-acb-key` + `Origin: null`）→ 200，**无 ACAO**。
  - `OPTIONS /api/state`（`Origin: null`，请求头 `x-acb-key`）→ 204，ACAO `null`，allow-headers `content-type, x-acb-key`。**预检有 ACAO，不等于实际响应有。**
  - `GET /ui/index.html` → 200，但不含注入的 `acb-key`（只有 `/`、`/index.html` 走注入分支）。
- 代码证据：`lib/server.mjs:48-52` 的 `send()` 不合并 `corsHeaders`；全文件 `corsHeaders` 只在 `:101` 定义、`:257` OPTIONS 使用。API 成功/错误响应均直接 `send(res, status, body)`，无 CORS 头。
- 运行环境旁证（只读日志，未操作 magpie）：`%LOCALAPPDATA%\magpie\logs\app.log` 23:40 附近出现 `port 3528 busy, waiting ... attempt 25/50` 与 `github:nircikt/magpie-aicoding-console didn't load: the plugin's load didn't finish in 20s`。当时服务绑定重试可超过宿主 20s 加载预算，表现为端口未稳定监听/反复重启。工作树已有并发修复：`loadBudgetMs=12_000` 时先返回 pending 句柄并后台绑定（`lib/server.mjs:456-524`，新增 resilience 测试）；但 pending 期间端口仍不可用，boot 跳过去仍可能暂时拒绝连接/空白。
- 参考实现：`D:\DSH NEXT\0\01-magpie\plugins\node_modules\magpie-fingerprint-lab` 的 `page/boot.js`、`ui/index.html`、`ui/api.js`、`lib/server.mjs`。其 CSP、静态/接口 CORS、相对路径写法是已验证对照。

## 2. 加载/空白链路 findings

### U-01 · P0 · 实际响应缺 CORS：module 脚本与 API 在沙箱 opaque origin 下被拦
- 位置：`lib/server.mjs:48-52`（`send` 无默认 CORS）、`:101-105`（`corsHeaders`）、`:257`（仅 OPTIONS 使用）、`:279-290`（静态 `/ui/*`）、`:295` 起所有 API；触发点 `ui/index.html:76`（module `/ui/app.js`）、`ui/app.js:15`（fetch）。
- 证据：最终工作树探针 `Origin: null` 请求 `/ui/app.js` 返回 200 但无 `access-control-allow-origin`；带 key 请求 `/api/state` 返回 200 也无 ACAO。参考 `lib/server.mjs:280-288` 的 `send()` 默认 `cors:true`，`:338-339` 明确静态文件也要回显 CORS。magpie 内嵌 bridge 注释与宿主字符串表明页面沙箱无 `allow-same-origin`，导航后 sandbox 标志仍生效，文档 origin 为 opaque/null。
- 影响：
  - `/ui/app.js` 是 module script，按 CORS 模式请求；无 ACAO → 浏览器拒绝执行 → `render()` 根本不运行 → 站点/账号/历史全空，只剩空容器，外观像空白/一直加载。
  - 即使脚本被执行，页面 fetch `/api/state` 是跨源请求，带 `x-acb-key` 触发预检；OPTIONS 虽返回 204 + ACAO `null`，实际 GET/POST 响应没有 ACAO → 浏览器拒绝把响应交给 JS，`fetch` 以 TypeError 拒绝，`api()` 显示“无法连接本地管理服务”。所以只修静态或只测 OPTIONS 都不够。
- 修法：让 `send()` 默认带 `...corsHeaders(req)`（或统一在 `handle()` 出口对实际响应加），覆盖 `/ui/*`、所有 API 成功与错误响应；`Origin: null` 回 `access-control-allow-origin: null` + `vary: Origin`，本机 origin 回显该 origin，不写 `*`。保留 `no-store`/`nosniff`/正确 MIME。不要给静态文件加 key 闸；key 只注入导航 HTML。回归：`Origin:null` 请求 `/ui/app.js`、`/api/state`（带 key）都必须见 ACAO，且 OPTIONS 仍 204。

### U-02 · P0/P1 · CSP 只有 `'self'`，opaque iframe/WebKit 下资源与 connect 失配
- 位置：`lib/server.mjs:22`。
- 证据：参考 `lib/server.mjs:318-331` 注释“沙盒框架里是 opaque origin，WebKit 上 'self' 不匹配”，并把 `http://${req.headers.host}` 加进 `script/style/img/font/connect-src`；本仓库 CSP 无显式 origin。探针确认当前 CSP 仅 `'self'`。
- 影响：在 opaque origin/WebKit 或代理重写不完整时，`/ui/style.css`、`/ui/app.js`、`/api/*` fetch 可被 CSP 拦；与 U-01 叠加即空白。`style-src` 无 `'unsafe-inline'` 本身不是当前 bug（`ui/index.html` 无 inline style/script），不要为修空白盲目放开 inline。
- 修法：按请求 Host 构造 `origin = "http://" + host.toLowerCase()`，CSP 改为 `script-src 'self' ${origin}; style-src 'self' ${origin}; img-src 'self' ${origin} data:; font-src 'self' ${origin}; connect-src 'self' ${origin}`。若未来引入 inline style 再单独评估 `'unsafe-inline'`/hash。同步测试断言显式 origin 与 Host/Origin 三处一致。

### U-03 · P1 · 绝对 `/ui/`、`/api/` 路径在反向代理前缀下失效
- 位置：`ui/index.html:7,76`；`ui/app.js:15,176,191,204,242,254,267,277,292`。
- 证据：参考 `ui/api.js:1` 注明“所有请求相对 document.baseURI（可能挂在反向代理的路径前缀下）”，`:14` `const BASE = new URL("api/", document.baseURI)`；参考 `ui/index.html:8,13` 用 `./style.css`、`./app.js`。本仓库 boot `page/boot.js:37-45` 会保留 service base 的 path，但 UI 资源/API 全用根绝对路径。
- 影响：桌面直连 `http://127.0.0.1:port/` 正常；magpie web 经代理挂在路径前缀时，HTML 能到，CSS/JS/API 却打到代理根 → 404/错误壳/空白。
- 修法：HTML 改 `./style.css`、`./app.js`；JS 建 `const BASE = new URL("api/", document.baseURI)`，所有 `api(path)` 用 `new URL(path, BASE)`，路径参数仍 `encodeURIComponent`。服务端本地路由不变；用带前缀的 baseURI 做回归。

### U-04 · P2 · boot 在 ready 前 await options.get，且无超时；诊断定时器不可靠
- 位置：`page/boot.js:13-17`（先 options.get）、`:20`（后 await ready）、`:25-35`（service 兼容）、`:51-57`（replace 后 5s 诊断）。
- 证据：真实 bridge `api.ready = call("hello").then(...)`，`api.service` 在 hello 后才赋值；`call()` 是 postMessage + 等待回复，无内置超时。参考 boot 先 `await magpie.ready` 再读 options/service（fingerprint-lab `page/boot.js:43-65`）。本仓库 service 的 string/function/Promise/object 兼容本身可用。
- 影响：正常宿主下可跳；若 parent 未就绪/旧 bridge/不应答，`options.get()` 永久挂起，停在“正在连接本地管理服务…”。`location.replace` 后旧文档的 5s 提示未必可见；服务拒绝连接时用户可能只看到错误页。
- 修法：先 `await window.magpie?.ready`（带超时兜底），再读 options/service；对 `options.get()`/service 解析加 `Promise.race` 超时，失败时显示“端口读取失败，使用默认端口”并继续；把目标地址/重试入口做成导航失败后仍可见的兜底（例如跳转前保留可复制地址，或失败页提供返回）。不要依赖已卸载文档的 setTimeout。

### U-05 · P2 · 首屏无 loading/超时/错误清除；并发重试只覆盖快速失败，不覆盖挂起
- 位置：`ui/app.js:11-31`（fetch 无 signal/timeout）、`:175-179`（render）、`:306-317`（并发新增的首轮重试）、`:42-46`（fatal 只设不清）；`ui/index.html:21-73` 初始全空容器；`ui/style.css` 无骨架/loading 态。
- 现状：并发修改已加 401 自动 reload 一次（`:22-27`）和首轮最多 6 次、800ms 递增重试（总等待约 16.8s，不含 fetch 时间）。这能缓解重启瞬时失败，但 `fetch` 本身无超时：若 `/api/state` 挂起，第一次 `await render()` 永不 reject，重试循环到不了下一轮，页面仍永久空壳；成功 render 也不隐藏旧 `#boot-error`。另：401 自动 reload 只有文档内 `reloadingForFreshKey` 标志，若持续 401，每次 reload 后标志重置，存在无限刷新循环风险（服务端 key 已改为跨重启持久化后概率降低，但仍应加 sessionStorage/时间窗抑制）。
- 修法：`api()` 支持 `AbortSignal.timeout(...)`/调用方 signal；初始渲染先放骨架与“加载中”，失败显示可重试错误态，成功隐藏 `#boot-error`；401 reload 加每会话一次/退避；对调度运行态加轮询或 SSE（见 U-12）。

### U-06 · 运行环境旁证 · pending 绑定期间端口仍不可用
- 位置：`lib/server.mjs:456-524`（并发修复：`loadBudgetMs` 默认 12s，超时返回 pending 句柄并后台继续绑定）；`index.mjs:12-20` 已不传 `input.directory`，数据目录改默认 `~/.config/magpie/aicoding-console`。
- 影响：宿主不再因 20s 超时杀掉加载，但 `server()` 返回 `{}` 时端口可能尚未监听；boot 跳到该端口会暂时 `ERR_CONNECTION_REFUSED`/空白，直到后台绑定成功。旧页面可能仍持有旧端口实例/旧 key（key 已持久化，旧 key 可用）。
- 建议：boot 在跳转前/跳转后无法可靠探测服务（宿主页面 CSP connect-src none）；可让 UI 首轮重试覆盖连接拒绝（当前已有），并确保后台绑定失败可见；根本方案仍是端口所有权/follower 或快速释放旧实例，不要让用户长期停在无监听端口。

## 3. 鉴权、CSP 与 API 一致性

### 3.1 `x-acb-key` 来源与闸序：本地链路正确
- 生成/复用：`lib/server.mjs:33-46` `loadOrCreateConsoleKey`（每用户配置目录 `.console-key`，0600；并发修改已从每进程随机改为跨重启复用），`:78` `const KEY`。
- 注入：`lib/server.mjs:270-277` 仅 `/`、`/index.html` 把 `<meta name="acb-key" content="KEY">` 插到 `<head>` 后。
- 读取：`ui/app.js:2` `document.querySelector('meta[name="acb-key"]')?.content`。
- 发送：`ui/app.js:15` 固定头 `x-acb-key`；常量 `lib/sites.mjs:6` 与 `lib/server.mjs:96-100` 定时安全比较一致。
- 闸序：Host `:252` → Origin 三态 `:262`（缺失/`null`/本机）→ OPTIONS `:254-261` 在 key 前 → key `:293` → body 限额。探针证实 `Origin:null` + key 的 state 200、OPTIONS 204。
- 结论：**“fetch 鉴权头来源错误/路径不一致”不是本地直连空白的主因**。主因是 U-01/U-02 让 app.js 不执行或 API 响应读不到。

### 3.2 直接打开 `/ui/index.html` 会缺 key
- 位置：`lib/server.mjs:279-290` 静态分支不注入；`ui/app.js:12` 缺 key 即抛“页面缺少访问密钥”。
- 影响：正常 boot 跳 `/` 不受影响；用户/调试直接开 `/ui/index.html` 会失败。探针证实 raw index 无 key。
- 修法：把 `/ui/index.html` 重定向到 `/`，或像参考一样只允许导航请求取注入页（`sec-fetch-mode` 闸，fingerprint-lab `lib/server.mjs:313-314`），避免“静态壳可开但无 key”的困惑。

### 3.3 API 路径对照（本地直连全部匹配）
| UI 调用 | 服务端路由（当前工作树） | 结论 |
|---|---|---|
| `GET /api/state` (`app.js:176`) | `server.mjs:295` | 路径匹配；响应缺 ACAO（U-01） |
| `POST /api/checkin` (`:191`) | `:347` | 路径匹配；响应缺 ACAO |
| `POST /api/balance` (`:204`) | `:373` | 路径匹配；响应缺 ACAO |
| `POST /api/accounts` (`:242`) | `:333` | 路径匹配；响应缺 ACAO |
| `POST /api/sites/:id/select` (`:254`) | `:299` | 路径匹配；响应缺 ACAO |
| `POST /api/open` (`:267`) | `:393` | 路径匹配；响应缺 ACAO |
| `DELETE /api/accounts/:id` (`:277`) | `:340` | 路径匹配；响应缺 ACAO |
| `PATCH /api/settings` (`:292`) | `:312` | 路径匹配；响应缺 ACAO |
| `/ui/style.css`、`/ui/app.js` | `:279-290` | 本地匹配；代理前缀见 U-03，CORS 见 U-01 |

### 3.4 CSP 与 X-Frame-Options 冲突/兼容性风险
- 位置：`lib/server.mjs:22`（frame-ancestors 允许 `wails:`、`http(s)://wails.localhost`、`127.0.0.1:*`、`localhost:*`）与 `:275`（`x-frame-options: SAMEORIGIN`）。
- 分析：现代 Chromium 在存在 `frame-ancestors` 时通常忽略 XFO，因此 Windows WebView2 未必因此拒载；但 `SAMEORIGIN` 与“允许 wails/跨端口本机祖先”的意图矛盾，在仍执行 XFO 的引擎、旧 WebKit 或代理剥离 CSP 的场景会拒嵌。参考实现不设 XFO。若 magpie web 经非回环主机名/LAN/远程代理访问，当前 frame-ancestors 也未覆盖该父 origin。
- 修法：以 `frame-ancestors` 为唯一 framing 闸，列出真实宿主/代理 origin；移除冲突的 `X-Frame-Options: SAMEORIGIN`（或仅在明确 same-origin 部署时保留）。不要把“放开所有祖先”当修复。

### 3.5 注入页缺导航请求闸（加固项）
- 位置：`lib/server.mjs:270-277` 对任意 GET `/` 注入 key；参考 `:313-314` 要求 `sec-fetch-mode` 缺失或 `navigate`。
- 分析：跨源 fetch 因无 ACAO 读不到 key，Host 闸也挡 rebinding，当前不构成直接 key 泄露；但导航闸能减少误用/探测面。
- 修法：对注入页加 `sec-fetch-mode` 导航闸（缺失时按兼容策略处理），保持 `no-store`。

## 4. 渲染与交互 bug

### U-07 · P2 · Chatflows“今日已完成”用全局 today，非零点重置周期错配
- 位置：`ui/app.js:107` `filter(d => d === state.today)`；服务端 `state.today = dayKey(now())`（`server.mjs:114`，resetHour=0），而 completed 写入 `result.day`（`server.mjs:145`），`result.day` 来自 `dayKey(now(), site.id)`（`state.mjs:37-41`，Chatflows resetHour=12）。
- 复现推理：北京时间 00:00–12:00，Chatflows 周期日是“昨天”的日期字符串，全局 today 是“今天”；已完成当前周期的账号会被显示为 0。12:00 后两者才一致。
- 修法：服务端按站点下发 `today/period`，或 UI 用 `site.resetHour` 计算周期日；不要用全局 midnight today 比较所有站点。

### U-08 · P2 · 时间显示用浏览器本地时区，文案却标北京时间
- 位置：`ui/app.js:64-67` `toLocaleString("zh-CN", ...)` 无 `timeZone`；调度文案 `:143` 标“北京时间”；服务端纯函数 `state.mjs:121-127` 明确 `timeZone: "Asia/Shanghai"`。
- 影响：非 UTC+8 环境下“下次自动/重试/复核/历史时间”与“每日 HH:mm（北京时间）”不一致，误导调度判断。
- 修法：UI `fmtTime` 加 `timeZone: "Asia/Shanghai"`，或由服务端下发已格式化/带时区字段；日期边界补年份。

### U-09 · P2 · busy 只挡鼠标，不挡键盘；删除无确认/无 busy 守卫
- 位置：`ui/app.js:181-185` 只 disable 三个头按钮；`ui/style.css:67` 用 `pointer-events:none` 挡 `data-act`/账号按钮；`ui/app.js:273-285` 删除分支不检查 `busy`；设置表单 `:287-296` 也不禁用。
- 影响：键盘 Enter/焦点激活仍可触发删除/设置；删除与正在执行的签到并发时，可能删掉正在用的账号，甚至 `onCredential` 写回已删账号的凭据（服务端 `updateCredential` 不校验账号存在）。无确认易误删。
- 修法：busy 时真正 `disabled` 所有动作控件（含删除/设置/站点选择），或在每个 handler 入口统一 `if (busy) return`；删除加确认；服务端删除/凭据写回与执行中账号做存在性/并发守卫（记录给后端）。

### U-10 · P2 · “打开签到页”异步 window.open，沙箱/弹窗拦截下静默失败
- 位置：`ui/app.js:265-269` 先 `await api("/api/open")` 再 `window.open(result.url, "_blank", "noopener,noreferrer")`；服务端 `server.mjs:393-401` 只返回 `{url, opened:false}`，并不真正打开。
- 影响：await 后失去部分浏览器的用户手势窗口；沙箱 iframe 若缺 `allow-popups`/`allow-popups-to-escape-sandbox` 会拦；`noopener` 使返回值为 null，无法区分成功/被拦。手动站点（KEY RUO/CodeArts）唯一入口可能“点了没反应”。
- 修法：用 state 中已有 `origin + checkinPath` 渲染真实 `<a target="_blank" rel="noopener noreferrer">`，点击即导航；或让宿主/服务端真正打开并回状态；至少提供可见 fallback 链接与“被拦截”提示。不要只依赖异步 window.open。

### U-11 · P2 · 凭据类型不按站点 authKinds 收敛；legacy cookie 的 userId 仍可选
- 位置：`ui/index.html:36-47` 静态 kind/userId；`ui/app.js:97-100` 站点下拉、`:211-219` 只随 kind 切换字段；站点注册表 `lib/sites.mjs` 各站 `authKinds`（如 AgentRouter 仅 `userPassword`，manual-only 为 `browserOnly`）；`lib/protocols/newapi.mjs:33` legacy cookie 缺 `X-User-Id` 直接 `login_required`。
- 影响：AgentRouter 默认 bearer 可保存但协议不匹配；AnyRouter cookie 旧鉴权缺 userId 到执行时才报错；manual-only/balance-only 仍可添加无意义凭据并点“签到”。
- 修法：站点 change 时按 `site.authKinds` 过滤 kind 选项并自动选默认；cookie+legacy 场景把 userId 设为必填/强提示；manual-only 隐藏凭据表单、只留打开站点；balance-only 只留额度刷新。

### U-12 · P2 · 调度/历史无实时态，state.running 未用
- 位置：`ui/app.js:136-145` 设置渲染、`:163-169` 历史；服务端 `statePayload.running`（`server.mjs:133`）、`/api/scheduler`（`:425`）、`/api/scheduler/run`（`:429`）均未被 UI 使用。
- 影响：自动签到/重试/复核在后台发生时页面不更新；用户不知道调度器是否忙、下次何时跑；只能手动刷新。
- 修法：显示 `running`/next/retry/review；加轮询或 SSE；提供“立即运行调度”按钮接 `/api/scheduler/run`；设置表单暴露 `autoRetry.delaysMin`、`balanceReview.delaysMin`、`locale`（服务端已支持）。

### U-13 · P3 · 其他渲染/UX 小缺陷
- `ui/app.js:42-46,175-179`：成功 render 不清 `#boot-error`，旧错误横幅残留。
- `ui/app.js:97-100`：每次 render 重置添加账号的站点下拉为 `selectedSiteId`，丢失用户未提交的选择。
- `ui/app.js:113`：分母 `site.accounts` 含停用账号，分子 completed 也可能含停用账号；启用/停用后“今日已完成 x/y”口径不清。
- `ui/app.js:200-209`：`runBalance` 只 toast 结果条数，不展示 `summary.outcome/counts`，失败也被说成“刷新完成”。
- `ui/app.js:83-87`：统计“事件”用 `state.events.length`（服务端截 40），不是总事件数，易误读。
- `page/boot.js:18-23` 传 `lang/theme/embedded`，但 `ui/app.js` 完全不读 query；`ui/style.css:1` 用 `color-scheme: light dark` 跟随系统而非 magpie 主题。暗色宿主+亮色系统时服务页仍亮色；语言不切换。
- `ui/app.js:68-81` 在 UI 重复实现额度证据算法，与服务端 `quota-ledger.mjs:7-25` 当前一致但易漂移；建议共享纯函数或由服务端下发 evidence。
- `ui/app.js:306-317` 首轮重试每次 `await render()` 无超时；`fatal` 只在 6 次都快速失败后显示，且加载期间页面没有任何“正在加载”文案。

## 5. XSS 审查

结论：**当前未发现可利用 XSS**。

- `innerHTML` sinks：`renderStats/renderSites/renderDetail/renderAccounts/renderSettings/renderLedger/renderHistory/statusBadge`。服务端字符串（name/id/protocol/capability/origin/scheduleNote/outcome/message/day/username/apiStatus/siteId/reason/label/credentialKind）均经 `esc()`（`app.js:4`，覆盖 `& < > " '`）。属性值用双引号且 esc 转义引号，不能 breakout。
- 裸插值仅数字/静态来源：stats 的数组 length、`site.accounts`、`done`、`resetHour`（静态注册表且服务端注册表整数）、`fmtQuota/fmtChange/fmtTime` 输出。当前不可由 API 用户输入控制成 HTML。若未来这些字段变成用户可控，必须补 esc/类型闸。
- `toast/fatal` 用 `textContent`（`:33-46`）；事件日志 `$("#events").textContent`（`:168`）；boot 诊断 `textContent`（`boot.js:8-9`）。无 `eval/new Function/innerHTML` 接收 URL/hash。
- `window.open(result.url)` 的 URL 由服务端 `isSiteUrl + isPrivateUrl` 校验（`server.mjs:397-399`），UI 不拼外部 URL。
- CSP `script-src 'self'`、无 inline script；`default-src 'none'`、`base-uri 'none'`、`form-action 'none'`。修 U-02 时只加显式 origin，不要顺手放开 inline script。
- 残余风险：console key 在 DOM meta 中，任何未来 XSS 都可直接读取并调用本地写 API；因此保持 esc 全覆盖、导航闸、静态资源完整性与 CSP 收紧很重要。CSS 无用户可控注入点；class 拼接的 `cls/ev.kind/capability` 为固定集合或已 esc。

## 6. 缺失功能矩阵

| 域 | 已有 | 缺失/不完整 | 可接的现有服务端能力 |
|---|---|---|---|
| 签到 | 全局/站点/单账号签到；历史/事件展示 | 无 force 重签；无 operation=probe；manual-only/balance-only 仍显示“立即签到”；手动站点打开不可靠（U-10）；无按 capability 收敛按钮 | `/api/checkin` 支持 `force/operation/accountId/siteId/reason`（`server.mjs:347-371`） |
| 额度 | 全局/站点刷新；额度账本前 40 条；证据四态 | 无单账号额度刷新；无按站点/账号/日期筛选；无分页/导出；失败详情被 toast 吞掉 | `/api/balance` 支持 `accountId`（`:377-380`）；`/api/quota-ledger` 支持 siteId/accountId/day/limit（`:413-423`） |
| 调度 | 启用开关、每日时间、站点开关；详情显示 next/retry/review | 无重试退避/额度复核参数编辑；无 locale；无“立即运行”；无 running/实时刷新；无调度失败可见性 | `/api/settings` 支持 locale/autoRetry/balanceReview（`:312-331`）；`/api/scheduler`、`/api/scheduler/run`（`:425-432`） |
| 历史 | state.history 前 30、events 前 40 | 无独立历史查询/筛选/分页/导出；无按站点/结果过滤；事件计数口径误导 | `/api/history` 支持 siteId/limit≤200（`:403-411`）；state 已带 history≤60/events≤40 |
| 账号管理 | 新增、删除、单账号签到；凭据不回填 | 无编辑 label/凭据/userId/deviceMid；无启用/停用；无单账号额度；删除无确认；kind 不按站点过滤；legacy cookie userId 非必填 | `POST /api/accounts` upsert 支持 `id/enabled/credential/metadata`（`store.mjs:192-225`）；`/api/balance` accountId；metadata 支持 userId/deviceMid（`store.mjs:50,208`） |

## 7. 建议修复顺序与验收

1. **先修 U-01 + U-02**：`send()` 默认回显 CORS 并覆盖所有 API/静态实际响应；CSP 加显式 `http://${Host}`。验收必须在真实 magpie 沙箱 iframe/CDP 里看 `app.js` 执行、`/api/state` 200 且能被 JS 读取、站点列表渲染；只 curl 200 或只看 OPTIONS 204 都不算过。
2. **修 U-03**：相对资源 + `document.baseURI` API base。桌面回环与 magpie web 代理前缀两种入口都验。
3. **修 U-04/U-05**：boot 先 ready、options/service 超时兜底；UI 首屏骨架 + fetch 超时 + 成功清错误 + 401 reload 防循环。验收包含“服务未监听/慢响应/缺 key”三种失败态可见。
4. **修 U-07/U-09/U-10/U-11**：周期日、busy 键盘守卫/删除确认、手动站点可靠打开、站点凭据类型收敛。
5. **补功能矩阵**：账号编辑/启停/单号额度；调度参数/运行态/立即运行；历史/额度筛选分页；force 重签。
6. **回归测试建议**：
   - server：`Origin:null` 取 `/ui/app.js`、`/api/state` 断言 ACAO；错误响应也带 ACAO；CSP 断言显式 origin；`/ui/index.html` 不泄 key 且重定向/导航闸；带前缀 baseURI 的路由测试。
   - UI：沙箱 iframe module 加载；state 超时/失败/成功清错；Chatflows 上午周期日；busy 时键盘删除被拒；XSS sink 扫描（所有 innerHTML 插值必须 esc 或证明数字/静态）。
   - 运行：真实 GUI 五层验收（监听→入口→iframe 导航→数据加载→只读交互），并核对 health version/instance 与装机版本一致。

## 8. 边界声明

本次为只读审计，未修改被审计源码，未运行 magpie，未宣称任何修复已生效。临时 HTTP 探针目录已删除；除本报告外无仓库写入。工作树并发修改由其他会话产生，本报告仅记录其对审计结论的影响。日志中的宿主加载超时/端口占用是运行环境旁证，需后端/宿主侧另行处理，不能由前端单独修复。
