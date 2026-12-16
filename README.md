# AI管理站

magpie **page 插件**（不是 provider）。一个本地管理页面，集中管理 AI Coding 福利站点的账号、签到、额度与执行记录。当前版本 `2.0.0`。

## 架构
- `page/index.html` + `page/boot.js`：沙箱带路页，只通过 `window.magpie.service()` 跳到插件自托管服务，不直连网关、不含内联脚本。
- `lib/server.mjs`：唯一服务端执行点，仅监听回环（IPv4 `127.0.0.1` 主绑 + IPv6 `::1` best-effort）。闸序：Host → Origin 三态（缺失 / `null` / 本机）→ OPTIONS 预检 → `x-acb-key` 定时安全比较 → body 限额 → 业务。
- `lib/protocols/*`：按站点协议分派的纯函数适配器（`newapi` / `sub2api` 五变体 / `newapi-relogin` / 通用 `bearer-claim` / 手动占位），依赖注入 `fetchImpl/now/sleep/claims`，可单测回放。
- `lib/state.mjs`、`lib/quota-ledger.mjs`、`lib/claims.mjs`、`lib/scheduler.mjs`：北京时间日切、额度证据账本、非幂等写持久化占位、每日/重试/额度复核调度。
- `ui/*`：站点网格、当前站点状态卡、凭据表单、自动签到设置、额度记录表、执行历史与事件。

## 站点与自动化能力
- `supported-server`（可用导入凭据在服务端完成）：AnyRouter（newapi）、OmniAi / 星驰API / ChatflowsAI / 轻享AI / AI福利站 / 贾维斯（sub2api 五变体）、AgentRouter（newapi-relogin，开启 Turnstile 时只能手动）。
- `experimental`（通用 Bearer/客户端头，未经一手协议校准，结果以站点返回为准）：CodeBuddy CN、MiniMax、ZCode。
- `manual-only`（只能在浏览器打开站点完成）：KEY RUO（Telegram 机器人）、CodeArts（需 HMAC 签名）。
- `balance-only`（仅只读额度查询）：StepCode。

站点 origin、重置时刻以 `anyrouter-auto-checkin` 实测表为准；ChatflowsAI 每日 12:00（北京时间）重置，其余每日 00:00 重置。

## 凭据与安全
- 状态与凭据分离：`aicoding-console-state.json` 不含任何凭据；`aicoding-console-credentials.json` 独立保存，权限 `0600`（Windows 上 `0600` 不保证生效，请自行收紧目录权限）。旧版明文 `aicoding-console.json` 会在首次启动时自动迁移并清洗。
- API / UI / 日志 / 历史 / 事件永不返回凭据；消息经脱敏（Bearer / sk- / JWT / 密码等）。
- 凭据类型：`bearer`（Access Token / API Key）、`refresh`（Sub2API Refresh Token，自动换取并写回轮换后的 token）、`cookie`（NewAPI 会话 Cookie）、`userPassword`（重登型邮箱/密码）。
- 上游端点必须精确等于注册表 origin；拒绝 localhost / 私有 / link-local / 云元数据地址。
- 非幂等写先落持久化占位（pending/success/unknown），同站点+账号+周期不重复提交；只有能证明未执行的确定性失败才释放。

## 调度
- 每日按设置时间（默认 `00:10`，北京时间）自动签到；非零点重置站点在重置后执行。
- 失败重试退避 10 / 30 / 120 分钟；签到成功但额度未增加时，按 5 / 30 / 120 分钟只读复核额度，最多 3 次，绝不虚构签到前余额。
- 额度证据四态：`increased` / `confirmed` / `pending` / `unknown` / `unconfirmed`；`creditChange = (after-before) + (usedAfter-usedBefore)`。

## 主要接口
`GET /api/ping`、`GET /api/health`（公开）；`GET /`（注入 page key）；`GET /ui/*`（静态）。
需 `x-acb-key`：`GET /api/state`、`GET /api/sites`、`POST /api/sites/:id/select`、`PATCH /api/settings`、`POST /api/accounts`、`DELETE /api/accounts/:id`、`POST /api/checkin`、`POST /api/balance`、`POST /api/open`、`GET /api/history`、`GET /api/quota-ledger`、`GET /api/scheduler`、`POST /api/scheduler/run`。

## 安装
```text
magpie plugin add github:nircikt/magpie-aicoding-console#<commit-sha>
```
page 插件无需 provider 登录；首次使用需在页面中手动录入各站点凭据。默认服务端口 `3527`，可通过插件 `port` 选项修改。

## 开发
```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
```

## 空白页排查
1. 确认服务在跑：`curl http://127.0.0.1:3527/api/ping` 应返回 `version`/`instance`/`storeIdentity`。
2. 带路页会显示目标地址；若 5 秒后仍空白，按提示在本机浏览器打开该地址或点“重试”。
3. 端口被旧实例占用时，`/api/ping` 的 `version`/`instance` 应与装机包一致；必要时 `magpie plugin off/on`（不要重启 magpie）。
4. 页面壳出现但内容空白，多为 CSP/资源加载问题；本版本 CSP 用 `script-src 'self'` 并补 `frame-ancestors`，Origin 三态与 OPTIONS 预检均已处理。
