# 站点与协议覆盖只读审计

- 日期：2026-12-16
- 仓库：`magpie-aicoding-console`，HEAD `2f0deba`（v2.0.1）
- 审计对象：`lib/sites.mjs`、`lib/protocols/registry.mjs`、`lib/checkin.mjs`
- 交叉阅读：`lib/protocols/{newapi,sub2api,newapi-relogin,bearer,http}.mjs`、`lib/{store,state,scheduler,server,result}.mjs`、`ui/app.js`、`tests/*.test.mjs`
- 方式：静态逐行审计 + 现有测试 + 纯内存/脚本化 `fetchImpl` 探针；**未请求任何真实站点或账号**，未改动源码，唯一写入本文件。

## 0. 结论摘要

1. **内置目录有 14 个站点、10 个 protocol 字符串，但只有 4 个适配器模块**；其中 8 个 `supported-server`、3 个 `experimental`、2 个 `manual-only`、1 个 `balance-only`，`verified: true` 的只有 9 个。10 个 protocol 中 5 个是同一个 sub2api 模块的别名，`manual-only` / `telegram-bot-checkin` 也只是复用 bearer 模块返回“请手动完成”，不是真实自动化协议。
2. **当前不是配置驱动，而是编译期硬编码**：站点数组被 `Object.freeze`，协议表是静态对象，store/state/scheduler/server/UI 全部直接 import 这两个静态表。新增站点必须改源码、重新发布并重启插件；没有用户站点配置、加载器、运行时注册或站点 CRUD。
3. **字段不够用，而且部分字段是“装饰性”的**：`checkinPath` 同时表示浏览器页面、API POST 地址和手动占位链接；`balancePath` 只有 bearer 适配器读取，newapi/sub2api/relogin 全部忽略；`statusPath`、`clientHeaders`、`requiresCredentials`、`botUsername`、`triggerCommand` 在运行时代码里没有任何读取方；`authKinds` 不参与账号保存校验。缺少独立的 API base、method/body/headers、状态接口、响应字段映射、余额 JSON 路径/单位/换算、刷新流程配置、多 origin/备用域名、验证来源与时间。
4. **点名对象的真实覆盖**：AnyRouter 已内置且是 newapi 主适配器；new-api 只落地为 AnyRouter 与 AgentRouter 两个特例，不能直接接入其他 New API 实例；sub2api 有 5 个固定变体、覆盖 6 个站点，但路径/字段写死，新变体仍需改代码；CodeArts **只是 manual-only 占位**，没有 HMAC 签名适配器，且“打开签到页”会打开 API 路径 `/v1/ops/claim`。
5. **审计发现 3 个现有站点的确定性缺陷**：自定义站点 `resetHour != 0` 时 `dayKey(now(), site.id)` 取不到站点对象，日切/去重日期错误（checkin.mjs:24、64）；余额探针没有把轮换后的 refresh token 写回，可能使一次性 refresh token 失效（checkin.mjs:63-75）；AgentRouter 唯一声明的 `userPassword` 凭据在 `readBalance` 中恒返回 null，余额刷新永远失败（newapi-relogin.mjs:104-107）。
6. 现有 `node --test tests/*.test.mjs` **52/52 通过**，但测试没有覆盖余额探针、AgentRouter 余额、自定义 resetHour、端点覆盖、其余 sub2api 变体或任何动态站点路径，因此上述问题未被发现。

## 1. 当前内置覆盖清单

### 1.1 站点清单（`lib/sites.mjs:10-86`）

| id / 名称 | origin | protocol | capability | authKinds | verified / reset | 适配器实际行为与字段消费情况 |
| --- | --- | --- | --- | --- | --- | --- |
| `anyrouter` AnyRouter | `https://anyrouter.top` | `newapi` | supported-server | bearer, cookie | true / 0 | `newapi.mjs` 硬编码 `/api/user/self`、`/api/user/checkin?month=`、POST `/api/user/checkin`（404 回退 `/api/user/sign_in`）、Cookie 刷新 `/api/user/auth/refresh`。`checkinPath`/`balancePath` 不参与请求，只被“打开页面”使用。 |
| `omniai` OmniAi | `https://sub.omniai.cc` | `sub2api-custom-checkin` | supported-server | refresh, bearer | true / 0 | `sub2api.mjs:111-129` 硬编码 GET `/api/checkin/status`、POST `/api/checkin`；余额 `/api/v1/auth/me?timezone=Asia%2FShanghai`。 |
| `xingchi` 星驰API | `https://xingchiapi.com` | `sub2api-user-checkin` | supported-server | refresh, bearer | true / 0 | 落入 `sub2api.mjs:180-195` 的 else 分支，GET/POST `/api/v1/user/checkin`（带 timezone 查询）；余额同上。 |
| `chatflows` ChatflowsAI | `https://ai.chatflowsai.com` | `sub2api-custom-checkin` | supported-server | refresh, bearer | true / 12 | 与 omniai 共用 custom 分支；唯一使用 `resetHour: 12` 的站点。 |
| `agentrouter` AgentRouter | `https://agentrouter.org` | `newapi-relogin` | supported-server | userPassword | true / 0 | `newapi-relogin.mjs` 硬编码 `/api/status`、POST `/api/user/login?turnstile=`、`/api/user/self`、`/api/log/self`；奖励兜底硬编码 `12_500_000`。`readBalance` 只接受 bearer/cookie/session，而站点只声明 userPassword，**余额刷新恒失败**。 |
| `qingxiang` 轻享AI | `https://gogo.aiqingxiang.xyz` | `sub2api-check-in` | supported-server | refresh, bearer | true / 0 | `sub2api.mjs:130-144` 硬编码 GET `/api/v1/check-in/status?timezone=...`、POST `/api/v1/check-in`。 |
| `keyruo` KEY RUO | `https://web.telegram.org` | `telegram-bot-checkin` | manual-only | browserOnly | true / 0 | 复用 bearer，直接返回 `manual_required`，`openPath=/k/#@keyruobot`。`botUsername`、`triggerCommand` 无运行时读取方。 |
| `apifuli` AI福利站 | `https://apifuli.com` | `sub2api-redeem-checkin` | supported-server | refresh, bearer | true / 0 | `sub2api.mjs:145-161` 硬编码 GET/POST `/api/v1/redeem/checkin`；该变体所有请求附加 `X-User-UI-Request: 1`（`sub2api.mjs:48-49`）。 |
| `jarvis` 贾维斯 | `https://jarvisai.to` | `sub2api-perks-checkin` | supported-server | refresh, bearer | true / 0 | `sub2api.mjs:162-179` 硬编码 `/perks/api/status`、`/perks/api/checkin`；对 `/api/v1/*` 请求附加 UI 头。 |
| `codebuddy-cn` CodeBuddy CN | `https://www.codebuddy.cn` | `bearer-claim` | experimental | bearer | false / 0 | `bearer.mjs:37` 固定 POST `site.checkinPath`，body 固定 `"{}"`，只带 Authorization 与可选 `x-user-id`。`statusPath` 完全未使用。 |
| `minimax` MiniMax | `https://agent.minimax.cn` | `bearer-claim` | experimental | bearer | false / 0 | 同上；`statusPath` 未使用。 |
| `zcode` ZCode | `https://zcode.z.ai` | `bearer-claim` | experimental | bearer | false / 0 | 同上；客户端身份头由 `bearer.mjs:14-18` 判断 `site.id === "zcode"` 后硬编码（UA `ZCode/3.16.2`、`x-zcode-app-version`、`x-device-mid`）。`clientHeaders: true` 与 `statusPath` 都未读取。 |
| `codearts` CodeArts | `https://snap-access.cn-north-4.myhuaweicloud.com` | `manual-only` | manual-only | browserOnly | false / 0 | 复用 bearer，仅返回 `manual_required`，`openPath=/v1/ops/claim`；没有 HMAC 签名实现。`checkinPath` 是 API 路径而非浏览器页面，`/api/open` 会打开 API URL。 |
| `stepcode` StepCode | `https://api.stepfun.com` | `bearer-claim` | balance-only | bearer | false / 0 | `bearer.checkin` 在 `bearer.mjs:27-29` 直接返回 inactive；`readBalance` GET `/step_plan/v1/usage`，只按顶层键 `quota/balance/credit/remaining/usable` 找数字，未配置 `quotaFields`，无嵌套路径/单位换算。 |

统计（脚本核对）：`supported-server` 8 个：anyrouter、omniai、xingchi、chatflows、agentrouter、qingxiang、apifuli、jarvis；`experimental` 3 个：codebuddy-cn、minimax、zcode；`manual-only` 2 个：keyruo、codearts；`balance-only` 1 个：stepcode。所有站点的 `protocol` 都能在注册表找到映射，无未映射 protocol。

### 1.2 协议清单（`lib/protocols/registry.mjs:7-18`）

| protocol id | 映射模块 | 实际形态 | 备注 |
| --- | --- | --- | --- |
| `newapi` | `newapi.mjs` | 真实 New API 流程 | 支持 bearer / cookie；路径与响应字段固定 |
| `newapi-relogin` | `newapi-relogin.mjs` | AgentRouter 专用重登流程 | 先探测 Turnstile，再决定是否登录；奖励额度硬编码兜底 |
| `sub2api-custom-checkin` | `sub2api.mjs` | custom 分支 | `/api/checkin/status`、`/api/checkin` |
| `sub2api-user-checkin` | `sub2api.mjs` | 默认 else 分支 | `/api/v1/user/checkin` |
| `sub2api-check-in` | `sub2api.mjs` | check-in 分支 | `/api/v1/check-in/*` |
| `sub2api-redeem-checkin` | `sub2api.mjs` | redeem 分支 | `/api/v1/redeem/checkin`，强制 UI 头 |
| `sub2api-perks-checkin` | `sub2api.mjs` | perks 分支 | `/perks/api/*`，部分路径 UI 头 |
| `bearer-claim` | `bearer.mjs` | 通用盲 POST 领取 | 仅 Authorization + 可选 `x-user-id` + ZCode 特判 |
| `telegram-bot-checkin` | `bearer.mjs` | **非协议**，手动占位 | 返回 `manual_required` |
| `manual-only` | `bearer.mjs` | **非协议**，手动占位 | 返回 `manual_required` |

要点：

- 10 个 id 对应 4 个模块（`newapi`、`newapi-relogin`、`sub2api`、`bearer`）：前三个是专用协议模块，`bearer` 混合了通用 `bearer-claim` 自动化与两个手动占位 id 两种语义。
- `registry.mjs:22-28` 的 `getProtocol` / `protocolFor` 只做静态对象属性查找；没有适配器接口校验、版本、能力声明、别名归一或注册函数。注释声称“所有适配器实现 `{ checkin, readBalance }`”，但没有任何代码验证这一点。
- `sub2api.mjs:6` 另有一份 `PROTOCOLS` Set，与 registry 的 5 个 sub2api 键重复维护；只改 registry 不改这里，会在 `sub2api.mjs:77` 返回“未知的 Sub2API 变体”。这是双名单漂移风险。

## 2. 缺哪些常见 AI Coding 福利站 / 协议

### 2.1 点名对象的准确状态

| 对象 | 仓库现状 | 缺口 |
| --- | --- | --- |
| AnyRouter | 已内置，`newapi`，verified，支持 bearer/cookie | 仅是单实例硬编码；Cookie 刷新路径、checkin 路径、日志/重登逻辑不能配置给同类站点 |
| new-api | 只有 `newapi` 与 `newapi-relogin` 两个适配器 | 没有“通用 New API 实例”接入方式：其他 New API / One API 系部署的签到插件路径、字段、刷新流程不同就无法接入；`checkinPath`/`balancePath` 对 newapi 适配器无效 |
| sub2api | 一个模块 5 个变体，覆盖 omniai / xingchi / chatflows / qingxiang / apifuli / jarvis | 只覆盖这 5 种固定端点/响应形状；新增 sub2api 站点若变体路径或字段不同，必须改 `sub2api.mjs` 并加 protocol id；没有“sub2api 纯余额/无签到”的显式变体 |
| CodeArts | 仅 `manual-only` 占位，`verified: false` | 没有华为云 AK/SK HMAC 签名认证类型、签名实现、真实领取/状态适配器；名义在册，自动化覆盖为零 |

### 2.2 协议族缺口

1. **通用 New API / One API 系**：没有配置化的签到/状态/余额端点、响应字段映射、Cookie 刷新或旧版 `New-Api-User` 头配置。
2. **通用 Sub2API**：refresh 请求体、响应 code/字段、5 个变体的路径、响应字段名（`checked_in` / `checked_in_today` / `claimed_today` / `done` / `can_checkin` 等）、`X-User-UI-Request` 头均写死在代码里；不能靠配置扩展新变体或新版本。
3. **HMAC / AK-SK 签名类**（CodeArts 为代表）：无 `hmac-aksk` 认证类型、无规范请求签名适配器。需要按厂商官方文档实现并用官方样例签名校验，不能猜。
4. **可配置 API-Key 头类**：目前 bearer 适配器只会 `Authorization: Bearer`；不支持 `x-api-key`、`api-key`、自定义头名/前缀、多固定头。
5. **声明式 HTTP-JSON 长尾站点**：没有 `http-json` 这类由配置描述 method/path/body/headers、成功/已签/限流判定、余额 JSON 路径的通用适配器；每加一个形状不同的站点都要写新 JS。
6. **浏览器/OAuth/机器人会话类**：Telegram 机器人、需要网页人机验证/按钮交互的站点只能 `manual-only`；没有浏览器会话导入、设备码/OAuth 流程；CodeArts 与 keyruo 都被归为 manual-only，但原因完全不同（前者缺签名，后者是聊天按钮交互）。
7. **候选但需核实的协议/面板**：One API、Done Hub、Veloera、VoAPI 等分支是否与现有 newapi 兼容、签到端点是否一致，仓库没有任何声明或测试；应先拿公开文档/测试账号校准，再决定是 newapi profile 还是新适配器。

### 2.3 具体站点候选缺口（外部导航快照，未实测）

以下仅用于说明“福利站池子远大于内置 14 个”，**不是已验证可自动签到的清单**。来源为 2026-12-16 抓取的公开导航 README 与公益站表格；站点活动、在线状态、签到规则随时变化，很多依赖 QQ/TG 群、实名、充值或邀请，未必能服务端自动领取，未获取任何账号、未调用其接口。

- [panxunying/ai-coding-welfare](https://github.com/panxunying/ai-coding-welfare) 收录 19 站，其中已内置：AnyRouter、OmniAI、星驰API、ChatflowsAI、AgentRouter、KEY RUO、贾维斯。快照中未内置且标注有每日领取/签到或同类权益的代表：**Penguin Go**（每日签到）、**OpenMinds**（每日领取）、**Prime Relay**（支持每日签到）、**万家灯火**（充值后签到，且含 QQ 群绑定）、**Redapi**（QQ 群内 `/签到`，非 HTTP）、**DoCode**（New API 中转，但快照标注每日签到为否；另有 `api.docode.cc` 备用入口，可作为多 origin 需求样本）。其余如 Codex Relay、Matrix、Happy Code、Mirasim、Muse 等更多是注册/邀请/订阅或客户端权益，不一定是每日签到目标。
- [giorggios/ai-api-gongyi-nav 表格](https://github.com/giorggios/ai-api-gongyi-nav/blob/main/ai-api-sites-table.md)（快照标注更新 2026-12-03）中标注“签到”但未内置的站点包括：**aotera、Orbelis、中专大王、DawClaudeCode、JianZhiLe、词元枢阁、NianHua、moyuu、维云、猫羽霖、DGB、帮帮、52、北极星、UU、super、小白code** 等。它们大多基于 New API 或类似面板，但**具体版本、签到路径、认证方式均未核实**，不能直接写入 `verified: true`。
- 国内大厂 / IDE / 订阅型权益：仓库只覆盖 **CodeBuddy CN（experimental）**、**MiniMax（experimental）**、**ZCode（experimental）**、**StepCode（仅余额）**、**CodeArts（仅手动占位）**。同类常见的通义灵码/阿里百炼、百度 Comate/文心快码、字节 Trae/豆包 MarsCode、腾讯 CodeBuddy 其他区域版本、智谱 GLM Coding、Kimi Code、SiliconFlow 等均未建模；它们多数是订阅/额度包/活动领取而非“每日签到”，需先确认是否存在可服务端调用的权益接口，不能因为名字常见就归入签到协议。

> 建议把“目录覆盖”与“自动化覆盖”分开统计：`present-in-catalog`（有元数据）不等于 `automated-and-verified`（有适配器、有回放测试、有最近校准时间）。当前 14 个目录项里，真正服务端自动化且 verified 的只有 8 个 `supported-server`，其中 AgentRouter 余额还有确定性缺陷。

## 3. 配置字段充分性逐项审计

### 3.1 现有字段实际被谁消费

| 字段 | 定义位置 | 实际消费者 | 问题 |
| --- | --- | --- | --- |
| `id` / `name` | sites.mjs:12 等 | 全链路 | 基本够用；缺 schema 版本、别名、来源/维护者 |
| `origin` | sites.mjs:12 等 | `http.mjs:18-24` 精确同源校验；`/api/open`；UI 展示 | **一个 origin 同时承担“网页控制台”和“API base”**；不支持 API 子域、备用/镜像域名、登录/刷新跨域；keyruo 的 origin 是 `web.telegram.org`，codearts 是 API 域名，stepcode 是 `api.stepfun.com`，语义不统一 |
| `protocol` | sites.mjs:12 等 | `registry.mjs:26-28` | 封闭枚举；无协议版本/profile 选择；新增变体必须改代码 |
| `capability` | sites.mjs:13 等 | `scheduler.mjs:6,19,61`、`checkin.mjs:29`、`bearer.mjs:27`、UI/check 脚本 | 只有 4 个粗粒度值；`supported-server` 不保证余额可用（AgentRouter），`experimental` 被调度器当作可自动执行，`manual-only` 混合了两种完全不同的不可自动化原因 |
| `resetHour` | sites.mjs:13 等 | `state.mjs:37-41,80-91`、`http.mjs:117-121` | 仅整点 0-23，时区固定 Asia/Shanghai；`dayKey(now(), site.id)` 对动态站点失效；无分钟级重置或活动周期 |
| `checkinPath` | sites.mjs:13 等 | `bearer.mjs:25,37`、`server.mjs:379` | **语义过载**：对 bearer-claim 是 POST API 路径；对 newapi/sub2api/relogin 是给人看的页面路由且适配器不读；对 keyruo 是浏览器页；对 codearts 是 API 路径却被当作浏览器打开地址 |
| `balancePath` | sites.mjs:13 等 | 仅 `bearer.mjs:66,69` | newapi / sub2api / relogin 全部硬编码自己的余额路径，改这个字段对 8 个 supported-server 站点中的大多数无效 |
| `authKinds` | sites.mjs:14 等 | **无运行时消费者**；仅数据/测试/文档 | 不阻止给任意站点保存不支持的凭据类型；UI 的 kind 下拉是自由选择，运行时才失败 |
| `verified` | sites.mjs:14 等 | UI 文案、check 脚本 | 纯布尔值，无校准时间、来源、证据链接、过期策略；站点协议变化后仍显示已验证 |
| `scheduleNote` | sites.mjs:14 等 | 仅 UI 展示 | 可保留为展示文案，不应当作行为配置 |
| `requiresCredentials` | sites.mjs:34 | **无消费者** | 死字段；凭据要求由 `checkin.mjs:29-31` 另写一套规则 |
| `botUsername` / `triggerCommand` | sites.mjs:44 | **无消费者** | 死字段；Telegram 只返回 manual_required |
| `statusPath` | sites.mjs:60,66,72,78 | **无消费者** | 死字段；通用 bearer 从不先查状态，每次直接 POST，已签/名额结果只能靠响应文本猜 |
| `clientHeaders` | sites.mjs:72 | **无消费者** | 死字段；`bearer.mjs:14` 用 `site.id === "zcode"` 特判替代 |
| `quotaFields` | 未在 sites.mjs 声明 | `bearer.mjs:72` 读取 `site.quotaFields ?? [默认键]` | 事实上的隐藏字段，没有任何站点设置；只支持顶层字段，无单位、无换算、无嵌套路径 |

### 3.2 缺失的配置能力

1. **网页面与 API 面分离**：`webOrigin` + `openUrl/openPath` 与 `apiBaseUrl` + 每端点路径分离；支持 `allowedOrigins[]` 或每端点声明允许的 origin（登录/刷新/API 可能不同域），同时保持默认同源、防 SSRF。
2. **端点描述**：每个端点需要 `method`、`path`、`query`、`headers`、`body`（JSON 模板或原始文本）、`contentType`、超时；至少区分 `status`、`checkin/claim`、`profile/me`、`balance`、`refresh`、`login`、`log`、`reward-status`。
3. **响应映射**：业务码位置与成功值、已签到/已领取判定、未启用/未开始、登录失效、验证码/风控、名额耗尽、奖励金额字段路径；不能只靠全局正则或 `code === 0`。
4. **余额描述**：`valuePath`（如 `data.balance`）、`usedPath`、`unit`（usd/cny/native-quota/credits/tokens）、`scale`（如 USD→内部 quota ×500000）、`currency`、可选 `quotaFields` 兼容；否则不同站点的“1.5”可能被当成 quota 原值或 USD，显示差 50 万倍。
5. **认证描述**：每种 `kind` 的凭据字段（value / accessToken / refreshToken / expiresAt / username / password / apiKey / ak+sk / cookie）、注入位置（Authorization 前缀、自定义头、Cookie、query 签名）、刷新流程与轮换响应路径；站点声明的 `authKinds` 应与适配器能力求交集并在保存时校验。
6. **站点级固定头/模板**：ZCode 的 UA/版本/device-mid、sub2api 的 `X-User-UI-Request`、租户/项目头等，需要 `headers`（支持 `{account.metadata.xxx}` 模板）而不是 `if (site.id === ...)`。
7. **调度与周期**：`resetHour` 扩展为 `schedule: { resetHour, resetMinute?, timeZone }`；多次/间隔签到（例如每 N 小时一次）目前模型完全不支持，只能一天一次。
8. **验证与来源元数据**：`verifiedAt`、`verifiedBy/source`、`lastCheckedAt`、`notes`、`schemaVersion`；外部导航只作为发现候选，不能直接提升为 verified。
9. **可选运行参数**：代理策略、超时、限速/退避、是否允许自动重试、UI 排序/分组等；当前全部全局默认，无站点级覆盖。

## 4. 具体缺陷与证据

### F1【高】站点目录与协议表完全静态，无法配置扩展

- 证据：
  - `lib/sites.mjs:10-86` 整个 `SITES` 是 `Object.freeze([...])` 字面量；`:88` `SITE_BY_ID` 冻结；`:94-98` `findSiteByUrl` 只做静态数组精确 origin 匹配。
  - `lib/protocols/registry.mjs:7-18` 静态对象；`:22-24` 只读查找，无 register。
  - `lib/store.mjs:47,71,182-187,194` 以 `SITE_BY_ID` 拒绝未知站点并只为静态站点建状态；`lib/state.mjs:15,60` 只为静态 `SITES` 生成默认开关；`lib/scheduler.mjs:18,37,59` 只遍历静态 `SITES`；`lib/server.mjs:96,303,345,366` 全部遍历静态 `SITES`，站点接口只有 GET/select，没有创建/更新/删除；`ui/app.js:86-104` 只渲染后端返回的静态站点。
- 探针：直接调用 `checkAccount({ site: { id: "custom", origin: "https://example.com", protocol: "bearer-claim", ... } })` 可以发出 `POST https://example.com/api/claim` 并得到 success，但 `getSite("custom") === null`；即编排层能接受对象，持久化/服务/调度/状态层却不认识它。
- 影响：新增任何站点都要改 `sites.mjs`（以及可能的 registry/适配器/UI/测试）并重新发版装机；用户无法用自己的订阅/自建站配置。

### F2【高】自定义站点非零点重置时日期边界错误

- 证据：`lib/checkin.mjs:24` 与 `:64` 用 `dayKey(now(), site.id)`；`lib/state.mjs:37-41` 当第二个参数是字符串时查静态 `SITE_BY_ID[siteId]`，查不到则 `resetHour=0`。只有 `dayKey(now(), siteObject)` 才会用传入对象的 `resetHour`。
- 探针：`now = 2026-12-06T01:00:00Z`（北京 09:00），站点 `resetHour: 12`：
  - `periodKey(ts, 12) = 2026-12-05`
  - `dayKey(ts, siteObject) = 2026-12-05`
  - `dayKey(ts, "custom") = 2026-12-06`
  - `checkAccount` 返回 `day = 2026-12-06`（错误，应为 2026-12-05 周期）。
- 影响：自定义非零点站点会把跨重置时刻的签到记到错误日期，`claimKey`、`completed` 去重、额度账本与重试计划全部错位；当前内置站点因 id 都在静态表里而不触发。

### F3【高】余额探针轮换的 refresh token 不会持久化

- 证据：`lib/checkin.mjs:21` 的 `checkAccount` 接收并 `:54` 传递 `onCredential`；但 `lib/checkin.mjs:63-75` 的 `probeBalance` 参数表没有 `onCredential`，调用 `adapter.readBalance({ site, account, credential: cred, fetchImpl, signal, now })` 时也不传。`sub2api.mjs:24-27,39` 的 `persist()` 依赖 `ctx.onCredential?.()`，缺失时静默丢弃；`server.mjs:213` 的 `runProbe` 也没有传保存回调（对比 `runAccounts` 的 `:186`）。
- 影响：6 个 sub2api 站点（omniai/xingchi/chatflows/qingxiang/apifuli/jarvis）在余额探针中若 access token 缺失或临近过期而触发 refresh，上游可能一次性轮换 refresh token；新 token 不落盘，下一次签到用旧 refresh token 可能直接 `login_required`。这也使 `docs/known-issues.md:10` 的风险在探针路径上无缓解。

### F4【高】AgentRouter 余额刷新恒失败

- 证据：`lib/sites.mjs:32-34` AgentRouter `authKinds: ["userPassword"]`；`lib/protocols/newapi-relogin.mjs:104-107` 的 `readBalance` 只在 `kind === "bearer" || "cookie" || "session"` 时委托 newapi，否则 `return null`。`lib/checkin.mjs:75-78` 将 null 归为 `inactive`“未能读取额度”。
- 探针：`probeBalance({ site: getSite("agentrouter"), credential: { kind: "userPassword", username: "u", password: "p" }, fetchImpl: ... })` 结果 `inactive / 未能读取额度`，`fetchImpl` 从未被调用。
- 影响：8 个 supported-server 站点里唯一只能存 userPassword 的站点，其“刷新额度”按钮和额度复核永远无效；重登流程已拿到 quota/used_quota 却没有用于只读探针。

### F5【高】适配器硬编码端点，配置字段不生效

- 证据：
  - `newapi.mjs:63,83,108-109,136,154` 写死 `/api/user/self`、`/api/user/checkin`、`/api/user/sign_in`；Cookie 刷新 `:22` 写死 `/api/user/auth/refresh`。
  - `sub2api.mjs:30,85,112,131,146,163,181,231,249` 写死 refresh、me、status、claim 全部路径；`:48-49` 写死 UI 头条件。
  - `newapi-relogin.mjs:21,30,65,76` 写死 status/login/self/log 路径；`:74,82,84` 写死 +08:00 日界与 12_500_000 奖励兜底。
- 探针：把 anyrouter 的 `checkinPath` 改成 `/CUSTOM-CHECKIN`、`balancePath` 改成 `/CUSTOM-BALANCE`，`checkAccount` 实际请求仍为 `GET /api/user/self`、`GET /api/user/checkin?month=2026-12`；把 omniai 的 `checkinPath`/`balancePath` 改成自定义值，`probeBalance` 仍请求 `/api/v1/auth/me?timezone=Asia%2FShanghai`。
- 影响：`checkinPath`/`balancePath` 对主力协议族只是展示/打开链接，无法用于镜像路径、版本差异、私有部署或新变体；所谓“配置站点”实际只能配置名字和展示文案。

### F6【中高】CodeArts 仅名义覆盖，手动打开地址还是 API

- 证据：`lib/sites.mjs:75-80` protocol `manual-only`、capability `manual-only`、authKinds `["browserOnly"]`、verified false、checkinPath `/v1/ops/claim`；`lib/protocols/bearer.mjs:24-26` 对 manual-only 直接返回 `manual_required`；`lib/server.mjs:379` 用 `new URL(site.checkinPath || "/", site.origin)` 生成打开地址。`store.mjs:9` 的 `CREDENTIAL_KINDS` 没有 AK/SK/HMAC 类型，`newapi`/`sub2api`/`bearer` 均无签名逻辑。
- 探针：`new URL("/v1/ops/claim", "https://snap-access.cn-north-4.myhuaweicloud.com").href` = `https://snap-access.cn-north-4.myhuaweicloud.com/v1/ops/claim`。这不是人类签到页面；`statusPath` `/v1/ops/delivery?channel=IDE` 也未使用。
- 影响：CodeArts 既不能自动签到也不能自动查余额，甚至“打开签到页”跳的是 API 端点；属于覆盖缺口而非已支持站点。需要独立 `codearts-hmac`（或通用 `hmac-aksk`）适配器与官方签名校准，同时把浏览器入口与 API 路径拆开。

### F7【中】通用 bearer-claim 过于狭窄，statusPath/clientHeaders 失效

- 证据：`lib/protocols/bearer.mjs:9-19` 只组装 `Authorization: Bearer`、可选 `x-user-id`、以及按 `site.id === "zcode"` 硬编码的头；`:37` 永远 `POST`、body `"{}"`；不读取 `site.statusPath`、`site.clientHeaders`、不配置 method/body/headers。
- `lib/sites.mjs:107-133` 的 `classify` 是全局正则：2xx 只要 JSON/文本里出现 `success`、`claimed`、`granted` 等即 success（除非先命中 already/captcha/quota），`success:false` 才是 failure，其余 2xx 为 inactive；没有业务码、JSON 路径或站点自定义判定。
- 影响：CodeBuddy CN / MiniMax / ZCode 三个 experimental 站点的接口形状稍有差异（需要不同 body、额外头、先查 status、返回 `code:0` 而非 success 文案）就会误判或失败；新增长尾站点无法只靠配置接入。

### F8【中】余额读取单位/字段路径不可配置，显示口径不统一

- 证据：`lib/protocols/bearer.mjs:72-75` 只在 `res.data?.data ?? res.data` 的顶层找 `quota/balance/credit/remaining/usable`（或 `site.quotaFields`），把原始数字直接作为内部 quota 返回；`sub2api.mjs:251` 用 `usdToQuota(balance)` 乘 `500_000`；`http.mjs:8` 固定 `usdToQuota = round(value * 500_000)`；`state.mjs:130-137` 显示时固定除以 `500_000` 当 USD/CNY。
- StepCode（`sites.mjs:82-84`）只配了 `balancePath: "/step_plan/v1/usage"`，没有 `quotaFields`/路径/单位；如果 usage 接口返回嵌套对象、token 用量或非上述键，`readBalance` 会返回 null；如果返回 USD 数字如 `1.5`，会被当作 quota 原值显示成 `$0.000003`。
- 影响：不同站点计价单位（站内刀、积分、美元、原生 quota、token）无法准确建模；余额与额度账本可能量纲错误。探针用 `{data:{quota:123}}` 时 StepCode 可返回 `ready / 123`，但这只证明扁平数字路径可用，不证明真实响应匹配。

### F9【中】authKinds 不参与校验，错配凭据运行时才报错

- 证据：`lib/sites.mjs:14,19,34,44` 等声明 `authKinds`；`lib/store.mjs:9,55,77-90,194-224` 只校验 kind 在全局枚举内，不校验属于该站点；`ui/app.js:204-233` 的 kind 下拉不按站点过滤；`lib/checkin.mjs:29-31` 只检查“有没有某种非空字段”，不检查适配器支持。`bearer.mjs:67` 的 readBalance 只认 `credential.value`，而 `:11,30` 的 checkin 认 `value ?? accessToken`，同一 bearer 凭据在两处判定也不一致。
- 影响：用户可给 anyrouter 保存 refresh、给 omniai 保存 userPassword、给 keyruo 保存 bearer 等，保存成功，直到手动签到/探针才返回“不支持 X 凭据”。配置驱动后没有这层校验，错误配置会更普遍。

### F10【中】注册表缺少适配器契约校验，别名与重复名单易漂移

- 证据：`registry.mjs:7-18` 直接 import 模块对象；无 `registerProtocol`、无必需方法检查、无 capabilities 元数据。`sub2api.mjs:6` 自建 `PROTOCOLS` Set；`bearer.mjs:24-26` 把两个非协议字符串当协议处理。`checkAccount` 在 `:54` 调用 `adapter.checkin`，若模块缺方法会被 `:55-57` 捕获成“适配器内部错误”，而不是启动期失败。
- 影响：新增别名需同步多处；注册表不能告诉 UI/调度器某适配器支持签到、余额、状态查询、凭据刷新还是仅手动，`capability` 只能靠站点作者手工填并可能与实现不一致。

### F11【低中】验证状态无来源/时效，易把“在册”误当“可用”

- 证据：`sites.mjs:14` 等只有 `verified: true/false`，没有时间戳、来源或最近成功证据；外部导航快照中 ChatflowsAI 等站点短期内在“在线/归档/重新收录”间变动，说明福利站生命周期短。AgentRouter 声明 verified 但余额路径有 F4；CodeArts 标 false 却与 keyruo 同归 manual-only，UI 很难区分“暂未校准”“仅手动交互”“缺协议实现”。
- 影响：站点目录会随站点改版腐化，用户无法判断某个 verified 是何时、对哪个端点/版本验证的。

### 4.1 现有测试未覆盖的空白

`tests/protocols.test.mjs` 仅覆盖：sub2api custom 变体的 refresh+claim+复核、custom 已签短路、relogin 的 Turnstile 拒绝与成功日志、通用 bearer 领取、ZCode 头、newapi HTML 挑战、StepCode 不 POST。未覆盖：

- `probeBalance` / `readBalance` 的任何适配器路径（因此 F3、F4、F8 漏检）；
- newapi 的 bearer/cookie 刷新、旧版回退、真实签到分支；relogin 失败/日志-only 分支；
- sub2api 的 `user-checkin` / `check-in` / `redeem` / `perks` 四个变体与 401 重试；
- 自定义站点、resetHour≠0 的日切、端点覆盖、authKinds 错配、动态注册表。

## 5. 如何做到配置驱动、可扩展

### 5.1 目标分层

```text
内置站点目录（数据，可升级）
        +
用户站点配置（本地 JSON / 插件 options，可增删改）
        +
协议适配器（可信代码：newapi / sub2api / http-json / codearts-hmac / manual）
        ↓ 校验、合并、冻结
SiteRegistry（运行时唯一事实源）
        ↓ 注入
checkin / probe / store / state / scheduler / server / UI
```

原则：

- **目录是数据，流程是代码**。端点、头、响应映射、余额路径/单位放配置；签名、OAuth、重登奖励确认、复杂分支保留为有回放测试的代码适配器。不要做“配置里写 JS 表达式”的任意脚本，否则安全边界和可测试性都崩。
- **站点实例与协议 profile 分离**。`protocol: "sub2api", profile: "custom-checkin"` 或 `protocol: "newapi", profile: "anyrouter"`；内置 profile 提供默认端点/字段，站点可覆盖少量差异；完全不同的流程才写新适配器。
- **凭据仍只存凭据文件**。站点配置只声明“需要哪种凭据、字段是什么、如何注入”，绝不存 token/password；沿用现有 `store` 状态/凭据分离与脱敏。

### 5.2 建议的站点 schema（示例，仅示意字段）

```json
{
  "schemaVersion": 1,
  "id": "example-sub2api",
  "name": "Example 福利站",
  "enabled": true,
  "protocol": "sub2api",
  "profile": "custom-checkin",
  "capability": "experimental",
  "verified": { "state": false, "at": null, "source": "local-config" },
  "schedule": { "resetHour": 12, "timeZone": "Asia/Shanghai" },
  "web": {
    "origin": "https://console.example.com",
    "openPath": "/custom/daily-checkin"
  },
  "api": {
    "baseUrl": "https://console.example.com",
    "allowedOrigins": ["https://console.example.com"],
    "headers": { "X-User-UI-Request": "1" },
    "endpoints": {
      "refresh": {
        "method": "POST", "path": "/api/v1/auth/refresh",
        "body": { "refresh_token": "{credential.refreshToken}" }
      },
      "me": {
        "method": "GET", "path": "/api/v1/auth/me",
        "query": { "timezone": "Asia/Shanghai" }
      },
      "status": { "method": "GET", "path": "/api/checkin/status" },
      "checkin": { "method": "POST", "path": "/api/checkin", "body": {} },
      "balance": {
        "method": "GET", "path": "/api/v1/auth/me",
        "valuePath": "data.balance", "unit": "usd", "scale": 500000,
        "usedPath": null
      }
    }
  },
  "auth": {
    "defaultKind": "refresh",
    "kinds": {
      "refresh": {
        "fields": ["refreshToken", "accessToken", "expiresAt"],
        "refreshEndpoint": "refresh",
        "response": {
          "accessToken": "data.access_token",
          "refreshToken": "data.refresh_token",
          "expiresIn": "data.expires_in"
        }
      },
      "bearer": {
        "fields": ["value"],
        "inject": { "header": "Authorization", "scheme": "Bearer", "value": "{credential.value}" }
      }
    }
  },
  "responses": {
    "success": [{ "path": "code", "equals": 0 }],
    "already": [{ "path": "data.checked_in", "equals": true }],
    "disabled": [{ "path": "data.enabled", "equals": false }],
    "loginRequired": [{ "path": "code", "equals": 401 }]
  },
  "notes": "本地自定义站点；未校准前不参与自动调度"
}
```

字段说明（按优先级）：

- `web` / `api` 分离：`web.origin + web.openPath` 只用于打开人类页面；`api.baseUrl + endpoints.*` 只用于程序请求。每个解析后的 URL 仍需 `https`、非私网、命中 `allowedOrigins`，防重定向/跨域外带。
- `endpoints`：内置 profile 提供默认值，站点覆盖；适配器不再出现字面路径。方法/查询/头/体模板都做 schema 校验，头名/值禁止 CRLF，模板变量仅允许 `credential.*`、`account.*`、`day`、`month` 等白名单。
- `auth.kinds`：同时是 UI 表单生成、保存校验、适配器选择依据；`store.upsertAccount` 校验 `credential.kind` 是否在该站点允许集合内，缺字段直接 400，而不是运行时失败。
- `responses` / `balance`：声明式映射覆盖长尾；复杂协议（newapi-relogin 的日志确认、perks 的 capped/koi）继续由代码适配器处理，但端点与阈值尽量参数化。
- `verified` 用对象（state/at/source），并增加 `lastCheckedAt`、`protocolVersion`；UI 显示“已验证于某日/仅本地配置/未校准”。

### 5.3 适配器契约与注册表

```js
// 示意：lib/protocols/registry.mjs
const ADAPTERS = new Map()

export function registerAdapter(def) {
  // 校验 id/version/authKinds/capabilities，checkin/readBalance 至少实现其一或显式 manual
  // 重复 id 直接抛错；冻结后不可变
  // 返回 unregister（仅测试/可信热插拔使用）
}

export function getAdapter(id) { /* ... */ }
export function adapterFor(site) { /* 按 site.protocol + profile 取，校验 supports(site) */ }
```

每个适配器声明：

```js
{
  id: "sub2api", version: "1.0.0",
  authKinds: ["refresh", "bearer"],
  capabilities: { checkin: true, balance: true, status: true, refreshCredential: true, manual: false },
  profiles: { "custom-checkin": { /* 默认端点/响应字段 */ } },
  validateSite(site) { /* 返回错误列表 */ },
  checkin(ctx), readBalance(ctx)
}
```

- `manual` 独立成 `manual` 适配器（返回 `manual_required`，带 `reason: "human-interaction" | "missing-protocol"` 与 `openUrl`），不要复用 bearer。
- 删除 `sub2api.mjs` 的私有 `PROTOCOLS` Set，以注册表/profile 为唯一事实源。
- 注册表启动时做接口自检（例如对每个内置 profile 运行最小 mock 合约测试），不再把缺方法拖到运行时变成 `interface_changed`。

### 5.4 加载、合并与校验

1. **内置默认**：把当前 `SITES` 字面量抽为 `lib/sites.builtin.json`（或保留 JS 常量仅作为只读默认值），字段升级为新 schema；现有站点 id、origin、protocol、capability、resetHour 全部保持兼容。
2. **用户配置**：从 `configDir/aicoding-console-sites.json`（与现有 state/credentials 同目录，0600）读取 `{ schemaVersion, sites: [...] }`；可选从插件 options 只传路径/开关，不把大对象塞进 magpie 配置。首次生成空模板或由 UI 写入。
3. **合并规则**：按 `id` 合并；内置站点默认不可被用户覆盖 `origin/protocol`（或只允许白名单字段如 `enabled`、`notes`、`openPath`），防止升级后被本地脏配置劫持；自定义站点 id 不得与内置冲突；id 用 `^[a-z0-9][a-z0-9-]{1,39}$`，禁止改 id（改名视为新站点）。
4. **校验器**：手写零依赖校验或 JSON Schema；校验必填字段、枚举、URL、端点为相对路径或允许的绝对 URL、响应映射路径语法、凭据类型与适配器能力匹配、profile 存在；校验失败逐站报告并回退到内置，不让一个坏站点阻塞整个服务。
5. **运行期注入**：`createSiteRegistry({ builtin, userConfig, adapters })` 产出只读 `list()/get()/byOrigin()/byId()`；`checkAccount/probeBalance` 接受 `site` 对象并由调用方从 registry 取；`dayKey(now, site)` 改为接受站点对象（或 registry 参数），不要再按 id 查静态表。
6. **服务端与持久化改造点**：
   - `store.mjs`：`createStore(configDir, { registry })`；`normalizeAccount/upsertAccount` 用 registry 校验 `siteId` 与凭据 kind；`normalizeState` 遍历 registry；为自定义站点保存 `source: "user"` 状态；删除站点时默认拒绝或要求迁移账号，不能静默丢凭据。
   - `state.mjs`：`DEFAULT_SITE_ENABLED`/`normalizeSettings`/`nextScheduledAt` 从 registry 生成；自定义站点的 resetHour/timeZone 生效。
   - `scheduler.mjs`：遍历 registry 中 `capabilities.checkin && automatable` 的站点；`manual`、`balance-only`、未校准 experimental 默认不自动执行或明确按站点配置。
   - `server.mjs`：`statePayload`/批量签到/批量探针/history/quota-ledger 全用 registry；新增 `POST /api/sites`、`PATCH /api/sites/:id`、`DELETE /api/sites/:id`（仅本地 key 保护、仅写用户层）；`GET /api/sites` 可带 `?include=effective`；`/api/open` 用 `web.origin + web.openPath` 并校验 origin。
   - `ui/app.js`：站点列表、凭据表单 kind 下拉由 `site.auth.kinds` 动态生成；显示 `verified` 来源/时间、manual 原因、能力徽章；支持“新增自定义站点”表单/导入导出 JSON。
7. **适配器改造**：
   - newapi：把 `/api/user/self`、checkin/status、sign_in 回退、cookie refresh、日志路径改为 profile 默认 + `site.api.endpoints` 覆盖；字段名保持默认但允许映射。
   - sub2api：把 5 个变体抽为 5 个 profile（端点、UI 头条件、响应字段路径、成功判定）；refresh 端点和响应路径可配；新变体先尝试 profile 覆盖，不够再写适配器。
   - newapi-relogin：status/login/self/log 路径、Turnstile 字段路径、奖励额度/正则/兜底改为 profile 参数；补 userPassword 余额路径。
   - bearer：升级为通用 `http-json`/`bearer-claim` 配置执行器，支持 method/path/query/headers/body、状态预查、业务码/JSON 路径判定、奖励提取；ZCode 头移到站点 `headers` 模板。
   - codearts：新增 `codearts-hmac`（或通用 `hmac-aksk`）适配器，按官方文档实现签名；在未完成前保留 manual 但明确 `manualReason: "protocol-not-implemented"`，不要把 API 路径当 openPath。

### 5.5 安全与信任边界

- 自定义站点配置属于本机管理员输入，但仍必须做与内置站点相同的 SSRF/凭据保护：只允许 `https:`；解析后的每个请求 URL 必须匹配该站点声明的 `allowedOrigins` 且 `isPrivateUrl` 为 false；保持 `redirect: "error"`；禁止配置指向 `localhost`/私网/云元数据。
- 模板只做白名单变量替换，不做 `eval`/`Function`；不允许配置任意脚本或任意模块路径。需要新流程时由可信代码注册适配器，而不是从配置文件加载代码。
- `headers` 只允许合法头名/值，禁止 `Host`、`Content-Length`、`Connection` 等危险头覆盖；凭据字段只在发请求时注入，不进入 state/events/history/错误文本。
- 动态站点 id 不得进入文件路径或 HTML 未转义拼接；UI 继续使用现有 `esc`。
- 用户配置写入沿用原子写 + 0600；删除/改名要有明确语义，不能把已有账号悄悄变成孤儿。

### 5.6 落地顺序与验收

**P0（先修现有正确性，不动架构）**

1. `checkin.mjs:24,64` 改用站点对象计算日切；补 resetHour=12 自定义站点跨 00:00/12:00 的测试。
2. `probeBalance` 增加 `onCredential` 并传给 `readBalance`；`server.runProbe` 持久化轮换凭据；补一次性 refresh token 在探针中轮换的测试。
3. 修 AgentRouter `readBalance`（用 userPassword 重登会话或至少实现官方可用的只读余额路径；未实现前把该站点余额能力标为不可用并让 UI 不显示成功假象）；补测试。
4. 把 CodeArts 的 manual 原因、`openPath` 与 API 路径分开；在 README/UI 明确“仅占位，不支持自动化”，不再让 `/api/open` 打开 `/v1/ops/claim`。
5. 增加 `readBalance`、端点覆盖、authKinds 错配的回归测试。

**P1（让现有适配器真正吃配置）**

1. 定义站点 schema v1 与适配器契约；`sites.mjs` 导出规范化后的内置 registry；`registry.mjs` 加 `registerAdapter`/能力元数据/自检。
2. newapi、sub2api、relogin、bearer 全部改为读 `site.api.endpoints`/`headers`/响应映射，内置站点用 profile 默认值保持行为不变；补每个内置站点的脚本化回放测试（含 5 个 sub2api 变体、readBalance）。
3. 拆 `web` 与 `api`，`checkinPath` 迁移为 `web.openPath` 或 `endpoints.checkin.path`；删除或实现 `statusPath`、`clientHeaders`、`requiresCredentials`、`botUsername`、`triggerCommand`；余额支持 `valuePath/unit/scale`。
4. `store.upsertAccount` 按站点 `auth.kinds` 校验；UI 凭据表单由 schema 生成。

**P2（运行时配置与长尾扩展）**

1. 用户配置文件加载/合并/校验 + `/api/sites` CRUD + store/state/scheduler/server/UI 注入动态 registry；支持自定义非零点站点与账号生命周期。
2. 通用声明式 `http-json` 适配器覆盖简单 Bearer/API-Key/自定义头/JSON 映射的长尾站点；CodeArts HMAC 适配器完成并按官方签名向量测试。
3. 候选站点接入流程：导航发现 → 公开文档/授权测试账号确认协议与签到资格 → 写 profile/适配器 → 脚本化回放测试 → 标记 `verifiedAt/source` → 才进入自动调度。

验收硬条件：

- 不改任何 JS、只加一份用户 JSON，即可新增一个 `resetHour=12`、自定义端点/余额路径的简单站点，并正确日切、签到、查额、去重、进账本。
- 内置 14 站点在配置化重构前后的脚本化请求序列与结果逐项一致（golden fixtures）；AgentRouter 余额与 CodeArts 状态有明确、诚实的行为。
- 任何站点声明了 `statusPath`、`authKinds` 等字段，都必须有运行时消费者与测试；不允许再出现死字段。
- 私网/非 https/跨 origin 端点、凭据泄漏、错误 refresh 轮换均有负向测试。

## 6. 附录：只读探针输出摘录

运行环境：仓库根目录，Node v24.21.0，`node --test tests/*.test.mjs` → `tests 52 / pass 52 / fail 0`。以下探针均使用内存对象与 scripted `fetchImpl`，不触网：

```text
count 14 {"supported-server":["anyrouter","omniai","xingchi","chatflows","agentrouter","qingxiang","apifuli","jarvis"],"manual-only":["keyruo","codearts"],"experimental":["codebuddy-cn","minimax","zcode"],"balance-only":["stepcode"]}
protocols 10 newapi,newapi-relogin,sub2api-custom-checkin,sub2api-user-checkin,sub2api-check-in,sub2api-redeem-checkin,sub2api-perks-checkin,bearer-claim,telegram-bot-checkin,manual-only
adapter modules 4
site protocol unmapped []
periodKey(ts,12)= 2026-12-05 dayKey(ts,fake)= 2026-12-05 dayKey(ts,'custom')= 2026-12-06
fetch POST https://example.com/api/claim
custom checkin success day 2026-12-06 fetched 1
protocolFor(fake) ok getSite('custom') null
newapi custom paths result already urls GET /api/user/self | GET /api/user/checkin?month=2026-12
sub2api custom paths result ready 750000 urls /api/v1/auth/me?timezone=Asia%2FShanghai
agentrouter probe inactive 未能读取额度。
stepcode probe ready 123
open codearts -> https://snap-access.cn-north-4.myhuaweicloud.com/v1/ops/claim statusPath /v1/ops/delivery?channel=IDE
open keyruo -> https://web.telegram.org/k/#@keyruobot
open anyrouter -> https://anyrouter.top/profile
open agentrouter -> https://agentrouter.org/console
```

说明：`stepcode probe ready 123` 来自 mock 返回 `{ data: { quota: 123 } }`，只证明通用顶层键路径可工作，不代表 StepCode 真实接口已校准。外部站点名称仅来自公开导航快照，未对其发起任何请求，也未使用任何真实账号。
