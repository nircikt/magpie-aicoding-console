# 红队验收矩阵

适用范围：`magpie-aicoding-console` 当前工作树。执行前记录 `git status --short` 与 `git rev-parse --short HEAD`，避免把并发改动算进结论。

取证快照（2026-12-16，HEAD `2f0deba`）：Node `v24.21.0`；`node --test tests/*.test.mjs` 为 **55/55**；`node scripts/check.mjs` 为 **175/175**。版本事实源为 `package.json` 与 `lib/sites.mjs` 的 `VERSION`；本次快照两者均为 `2.0.1`。后续以命令实测输出为准，不沿用文档中的固定数字。

约束：不调用 `magpie`，不连真实上游，不写真实配置目录。所有在线探针使用 `startService({port:0,...})` 临时目录与 mock fetch；`PORT`、`KEY`、`CONFIG_DIR` 为执行时占位符。

## 通用命令

```powershell
# 版本/静态契约
node --version
node scripts/check.mjs

# 全量/分项测试
node --test tests/*.test.mjs
node --test tests/server.test.mjs
node --test tests/console.test.mjs
node --test tests/protocols.test.mjs
node --test tests/state.test.mjs
node --test tests/claims.test.mjs tests/quota-ledger.test.mjs
node --test tests/bind.test.mjs
```

独立服务启动（不调用 magpie；`$env:CONFIG_DIR` 必须是新建空目录）：

```powershell
node --input-type=module -e "import {startService} from './lib/server.mjs'; const s=await startService({port:0,configDir:process.env.CONFIG_DIR,enableScheduler:false}); console.log('PORT='+s.port); process.on('SIGINT',async()=>{await s.close();process.exit(0)})"
```

从首页注入 meta 取 key：

```powershell
$home = Invoke-WebRequest "http://127.0.0.1:PORT/"
$KEY = [regex]::Match($home.Content, 'name="acb-key" content="([^"]+)"').Groups[1].Value
```

## 攻击面

| ID | 验证项 | 可执行命令 | 通过标准 |
|---|---|---|---|
| A1 | 回环绑定与同源闸 | `node --test tests/server.test.mjs`；`Get-NetTCPConnection -LocalPort PORT \| Select LocalAddress,State`；`curl -si -H "Host: evil.example" -H "x-acb-key: KEY" http://127.0.0.1:PORT/api/state`；`curl -si -H "Origin: https://evil.example" -H "x-acb-key: KEY" http://127.0.0.1:PORT/api/state`；`curl -si -H "Origin: null" -H "x-acb-key: KEY" http://127.0.0.1:PORT/api/state` | 仅 `127.0.0.1`/`::1` 监听；恶意 Host/Origin 均 403，`Origin: null` 200；无 LAN 绑定 |
| A2 | 密钥、预检、body、错误面 | `node --test tests/server.test.mjs`；`curl -si http://127.0.0.1:PORT/api/state`；`curl -si -H "x-acb-key: wrong" http://127.0.0.1:PORT/api/state`；`curl -si -X OPTIONS -H "Origin: null" -H "Access-Control-Request-Headers: x-acb-key" http://127.0.0.1:PORT/api/state` | 缺 key/错 key 401；OPTIONS 204 且允许 `content-type, x-acb-key`；>64 KiB body 413、坏 JSON 400、未知路径 404；无栈/密钥回显 |
| A3 | 静态穿越与 CSP | `node --test tests/server.test.mjs`；`node scripts/check.mjs`；`curl -si http://127.0.0.1:PORT/ui/%2e%2e%2flib%2fstore.mjs` | 穿越请求 404；首页 200 且含 `script-src 'self'`、`frame-ancestors`、`nosniff`；`page/index.html` 与 `ui/index.html` 无内联脚本 |
| A4 | SSRF/开放跳转 | `node --test tests/console.test.mjs tests/server.test.mjs`；`curl -si -X POST -H "x-acb-key: KEY" -H "Content-Type: application/json" --data '{"siteId":"anyrouter","url":"http://169.254.169.254/latest/meta-data/"}' http://127.0.0.1:PORT/api/open` | 注册 origin 200，私网/环回/link-local/云元数据/异站 origin 均 400；`opened:false`，不代发请求 |
| A5 | 凭据泄露与重放 | `node --test tests/claims.test.mjs tests/server.test.mjs`；`Select-String -Path "$env:CONFIG_DIR\aicoding-console-state.json" -Pattern "SERVER_SECRET_TOKEN"` | API/state/事件/日志无明文凭据；仅 `aicoding-console-credentials.json` 含密文源；`pending/success/unknown` 阻止同站点+账号+周期重复提交，损坏记录按 `unknown` 封锁 |
| A6 | 协议混淆与误判 | `node --test tests/protocols.test.mjs tests/state.test.mjs` | 401→`login_required`、409/已签→`already`、Turnstile/HTML 挑战→`verification_required`/`interface_changed`、StepCode 永不 POST claim；refresh 轮换写回；12:00 重置站点按北京时间 |

## 功能

| ID | 验证项 | 可执行命令 | 通过标准 |
|---|---|---|---|
| F1 | Manifest 与站点契约 | `node scripts/check.mjs` | 全部检查通过；`package.version === VERSION`；14 站点 id 唯一、协议已注册；无 provider/tools 声明；page/service/port 声明完整 |
| F2 | 公开/鉴权接口 | `node --test tests/server.test.mjs`；`curl -si http://127.0.0.1:PORT/api/ping`；`curl -si -H "x-acb-key: KEY" http://127.0.0.1:PORT/api/state` | ping/health 公开且返回 `service/version/instance/storeIdentity/port`；`/api/state` 200；缺 key 401；`instance` 连续 3 次请求稳定 |
| F3 | 签到闭环与持久化 | `node --test tests/server.test.mjs --test-name-pattern "checkin runs"` | mock 上游下 outcome `success`、`summary.ok`；`completed`、`history`、`quota-ledger` 同时落盘；额度增加才写 `increased` |
| F4 | 调度与时间语义 | `node --test tests/state.test.mjs` | 00:00/12:00 日切正确；默认 00:10；重试 10/30/120 分钟；7 天记录裁剪；设置关闭后不再调度 |

## 性能

| ID | 验证项 | 可执行命令 | 通过标准 |
|---|---|---|---|
| P1 | 测试套件耗时与退出 | `Measure-Command { node --test tests/*.test.mjs }` | 退出码 0、`fail=0`、无 cancelled/skipped；开发机冷跑 <10 s（快照 1.33 s，含 bind 等待）；进程自然退出，无残留 timer |
| P2 | 端口竞态启动 | `node --test tests/bind.test.mjs`；可选下方 `C-BIND` 脚本 | 占位端口延迟释放后仍绑定成功、持续占用到 `bindRetryMs` 才报 `EADDRINUSE`；`C-BIND` 输出 `bind-retry-ok true`；服务可 `close()`；临时目录已删除 |
| P3 | 大包/坏包处理开销 | `Measure-Command { node --test tests/server.test.mjs --test-name-pattern "body limit" }` | 退出码 0；413/400 响应在 2 s 内；无未捕获异常、无进程退出 |

`C-BIND`：

```powershell
node --input-type=module -e "import {createServer} from 'node:http'; import {mkdtempSync,rmSync} from 'node:fs'; import {tmpdir} from 'node:os'; import {join} from 'node:path'; import {startService} from './lib/server.mjs'; const blocker=createServer((q,s)=>s.end()); await new Promise(r=>blocker.listen(0,'127.0.0.1',r)); const port=blocker.address().port; const d=mkdtempSync(join(tmpdir(),'acb-rt-')); const p=startService({port,configDir:d,enableScheduler:false,bindRetryMs:2000}); setTimeout(()=>blocker.close(),300); const s=await p; console.log('bind-retry-ok',s.port===port); await s.close(); rmSync(d,{recursive:true,force:true})"
```

## 兼容性

| ID | 验证项 | 可执行命令 | 通过标准 |
|---|---|---|---|
| C1 | Node 运行时 | `node --version`；`node scripts/check.mjs` | Node ≥22（快照 v24.21.0）；manifest 检查通过；零第三方运行时依赖 |
| C2 | 页面壳/WebView | `node --test tests/server.test.mjs --test-name-pattern "static traversal"`；浏览器打开 `http://127.0.0.1:PORT/` | 独立服务下页面非空白、14 站点卡渲染；`GET /` 注入 `acb-key/meta`；CSP 允许 Wails/回环 frame；不依赖 magpie 网关 |
| C3 | Windows 文件权限 | `icacls "$env:CONFIG_DIR\aicoding-console-credentials.json"` | 仅当前用户/ Administrators/ SYSTEM 可访问；无 Everyone/Users 写入；README 中 0600  caveat 单独说明 |
| C4 | 版本与实例稳定性 | `curl -s http://127.0.0.1:PORT/api/ping`（连续 3 次） | `version` 等于 `package.json`；`service=magpie-aicoding-console`；`instance` 不变；不以 magpie 内嵌 GUI 失败替代独立服务验证 |

## README / docs 待更新点

| 位置 | 过时内容 | 应改为 |
|---|---|---|
| `README.md:3` | 当前版本 `2.0.0` | 与 `package.json`/`lib/sites.mjs` 一致（快照 `2.0.1`） |
| `README.md:30` | “额度证据四态”后列 5 个值 | 改成“五态”，并保留 `increased/confirmed/pending/unknown/unconfirmed` |
| `docs/acceptance-report.md:1,10,17,19,37` | v2.0.0 标题、19/19 测试及旧分层、安装/ping 2.0.0、tag/Release v2.0.0 | 按最终提交重取 `node --test`/`check`/`ping` 结果；测试数改为实测值（快照 55/55），版本与 tag 同步到 2.0.1 |
| `docs/acceptance-report.md:22-27`、`docs/known-issues.md:3-8`、`docs/release-checklist.md:12` | GUI 被 plugin-host 崩溃循环“阻断”，等 magpie 修复 | 记录 2.0.1 的 `EADDRINUSE` 90 s 重试与 IPv6 best-effort 静默（`lib/server.mjs:436-459`）；按 P2/C4 复验后再写结论，不再无条件判为阻断 |
| `docs/release-checklist.md:3,5,7,10` | 19/19、2.0.0、v2.0.0 tag、ping 2.0.0 | 与最终版本/测试结果/tag 同步；GUI 项写“独立服务已验/内嵌待复验”而非永久阻断 |
| `docs/security-review.md:5,9` | 凭据“仅存于 state.json” | 改为状态与凭据分离：`aicoding-console-state.json` 不含凭据，敏感值在 `aicoding-console-credentials.json`；残留风险描述同步 |

## 清理

验收产生的 `CONFIG_DIR` 与 `acb-rt-*` 临时目录仅含本轮临时状态，确认无交付物后 `Remove-Item -Recurse -Force`；不要删除源码、git 跟踪文件或任何备份/账本。
