# magpie-aicoding-console 安全审计报告

- 审计日期：2026-12-16
- 审计对象：本地回环 HTTP 服务 `magpie-aicoding-console`
- 重点文件：`lib/server.mjs`、`lib/store.mjs`、`lib/claims.mjs`、`ui/app.js`、`page/boot.js`
- 关联核对：`lib/sites.mjs`、`lib/state.mjs`、`lib/result.mjs`、`lib/protocols/http.mjs`、`lib/protocols/registry.mjs`、`ui/index.html`、`page/index.html`、相关测试与 README
- 方式与边界：只读静态审计 + Node 纯函数探针；未连接真实上游、未调用 magpie、未读取真实配置目录、未启动会写临时配置目录的在线测试。除本报告外未修改仓库文件。

## 1. 结论摘要

**未发现无需 `x-acb-key` 即可远程利用的预认证 RCE、任意文件读取、任意服务端 SSRF 或可利用 XSS。** Host 精确白名单、仅回环监听、静态资源路径边界、`esc()`/`textContent` 输出编码和 `x-acb-key` 随机性总体实现正确。

主要风险集中在**本地凭据静态保护、浏览器侧隔离策略过宽、潜在校验器缺陷，以及原型链键名处理**：

| ID | 级别 | 结论 | 主要位置 |
|---|---|---|---|
| S-01 | 中 | 凭据明文落盘，`0600` 在 Windows 不形成 ACL 保护 | `lib/store.mjs:101-105,132-133,223-231` |
| S-02 | 中 | 旧明文迁移中途失败后不再重试，旧明文文件可长期残留 | `lib/store.mjs:145-162` |
| S-03 | 中 | CSP `frame-ancestors` 放行任意 localhost 端口，可点击劫持；`X-Frame-Options` 被 CSP 覆盖 | `lib/server.mjs:21,256` |
| S-04 | 中低 | `Origin: null` 与缺失 Origin 被信任，预检回显 `ACAO: null`；利用需先取得 key | `lib/server.mjs:73-75,82-85,235-240` |
| S-05 | 中（潜在） | `isPrivateUrl` 漏判 IPv4-mapped IPv6、尾点 localhost 等；当前受固定 origin 约束，不能直接注入 | `lib/sites.mjs:135-148` |
| S-06 | 中低 | `SITE_BY_ID[...]` 原型链误判可绕过站点校验；凭据映射动态键 `__proto__` 可改本地原型 | `lib/server.mjs:199,288,340,363,376,388,399`；`lib/store.mjs:47,65,183,194,204,249` |
| S-07 | 低 | `/ui/*.html` 未附带 CSP/referrer/XFO 安全头；当前无 key 注入，不能直接利用 | `lib/server.mjs:260-270` |
| S-08 | 低 | `boot.js` 接受任意 `http(s)` 的宿主 service 地址并跳转 | `page/boot.js:31,39-52` |
| S-09 | 低 | `stripEvent` 仅过滤顶层键；旧事件未经字段白名单清洗 | `lib/store.mjs:68,108-115,148,161` |
| S-10 | 低 | 凭据文件解析失败被静默当成空集，下一次写回可能覆盖其余凭据 | `lib/store.mjs:126-133,204,230` |

> 当前代码没有已确认的、独立于本地信任边界的 key/XSS/路径穿越利用链。S-04 的严重度因此按条件风险处理，而不是按可直接接管处理。

## 2. 审计快照与取证

审计时 `git rev-parse HEAD`：`2f0deba9bc37340c2536bcf30b9d9a6abc2c9fef`。`git status --short` 显示 `?? docs/audits/` 与 `?? tests/bind.test.mjs`（其他工作产生的未跟踪项）；重点文件均为跟踪文件且未改动。Node：`v24.21.0`。

重点文件 SHA-256 前 16 位：

| 文件 | SHA-256 前 16 位 |
|---|---|
| `lib/server.mjs` | `38a27c6be9f18b02` |
| `lib/store.mjs` | `edb0ea028988e744` |
| `lib/claims.mjs` | `6f60534924226cbd` |
| `ui/app.js` | `8f5248352abf0cf5` |
| `page/boot.js` | `367a78f8d7cb4566` |

下文行号均以该快照为准。

## 3. 详细发现

### S-01 凭据明文落盘，Windows 上 `0600` 不提供 ACL 隔离（中）

**位置**：`lib/store.mjs:75-90`（凭据形状）、`101-105`（原子写与 mode）、`132-133`（写凭据）、`204,230`（保存/轮换）、`lib/store.mjs:121-122`（状态与凭据文件路径）。

**证据**：

- `normalizeCredential` 将 bearer/cookie 的 `value`、refresh 的 `refreshToken`/`accessToken`、userPassword 的 `username`/`password` 原样保存为 JSON 字段。
- `writeCreds` 调用 `writeJsonAtomic(credFile, ..., 0o600)`；`writeJsonAtomic` 把 `mode` 交给 `writeFileSync`。
- README 第 21 行也承认 Windows 上 `0600` 不保证生效。
- 凭据文件在配置目录内为可直接读取的明文 JSON，没有 DPAPI、系统钥匙串或应用层加密。

**影响**：POSIX 上新建临时文件通常为 `0600`；Windows 上 Node 的 `mode` 不等于 NTFS ACL，安全性完全依赖配置目录继承的 ACL。若 `input.directory` 指向共享/自定义目录，或其他本地用户对目录有读权限，bearer token、refresh token、cookie、账号密码可被直接读取。同用户恶意进程读取也无需经过服务。这是本地静态凭据的纵深防御缺口，不是远程可利用漏洞。

**修法**：

1. Windows 用 DPAPI（`ProtectedData`/`safeStorage` 等）加密凭据值；跨平台优先系统 keychain。
2. 无法加密时，启动/写文件后显式收紧目录与文件 ACL，仅允许当前用户、SYSTEM、Administrators；不要只依赖 `mode`。
3. 尽可能不持久化 `userPassword`，或保存为可撤销的独立凭据；轮换后覆盖旧值并限制备份范围。

### S-02 旧明文迁移失败后不再重试，旧明文可残留（中）

**位置**：`lib/store.mjs:144-163`（迁移），关键顺序 `159 write(state)` → `160 writeCreds(creds)` → `161 writeJsonAtomic(legacyFile, ...)`；`145` 的重试条件。

**证据**：

```js
if (!existsSync(file) && existsSync(legacyFile)) {
  try {
    ...
    write(state)       // 159：先创建新状态文件
    writeCreds(creds)  // 160：若此处抛错……
    writeJsonAtomic(legacyFile, { version: 2, migrated: true, ... }, 0o600) // 161：清洗不会执行
  } catch { /* 迁移失败不阻塞启动；旧文件保持原样 */ }
}
```

**影响**：若 `writeCreds` 或最后一步重写因磁盘满、权限、杀软占用、进程崩溃失败，异常被吞掉且服务继续启动；但第 159 行已创建 `aicoding-console-state.json`。下次启动第 145 行 `!existsSync(file)` 为假，迁移不再尝试，含旧 `raw.secret` 的 `aicoding-console.json` 长期保留。即便迁移成功，覆盖写也不会擦除备份、卷影副本或未分配块中的旧明文。

**修法**：

1. 迁移改为幂等状态机，不要仅凭“新状态文件存在”判断完成；检查旧文件是否仍含 secret/是否已写迁移标记。
2. 先把新凭据写成功，再清洗/删除旧文件，最后写完成标记；任一步失败记录告警并在下次启动重试。
3. 迁移完成后轮换曾以明文保存的 token/密码，并按需要清理旧备份与卷影副本；不要宣称覆盖写等于安全擦除。

### S-03 CSP `frame-ancestors` 过宽，存在点击劫持（中）

**位置**：`lib/server.mjs:21`（CSP 常量）、`256`（首页响应同时发 CSP 与 `X-Frame-Options: SAMEORIGIN`）。

**证据**：

```text
frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost
                http://127.0.0.1:* http://localhost:*
```

- `frame-ancestors` 显式允许任意 localhost/127.0.0.1 端口作为祖先，且包含 `wails:` 自定义 scheme。
- 现代浏览器中 `frame-ancestors` 优先于 `X-Frame-Options`；`SAMEORIGIN` 不能把实际策略收窄回同源。
- UI 的删除、签到、保存设置均为单击操作，无二次确认；例如 `ui/app.js:124` 的删除按钮与 `266-274` 的点击处理。

**影响**：任何运行在本机其他端口、提供用户可控 HTML 的 HTTP 页面（本地开发服务器、预览服务等），或可注册 `wails:` 的本地内容，都可嵌入控制台并用透明覆盖层诱导用户点击，触发删除账号、切换自动签到或立即签到。攻击者无需读取页面或 key。纯远程站点不能直接满足该祖先白名单，因此定为中风险而非高危。

**修法**：

1. 独立打开的控制台改 `frame-ancestors 'none'`，同时 `X-Frame-Options: DENY`。
2. 若确需 Wails 内嵌，只列实际嵌入所需的精确 scheme/host/port；删除 `http://127.0.0.1:*`、`http://localhost:*` 通配。
3. 可补 `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin` 作隔离加固。

### S-04 信任 `Origin: null` 与缺失 Origin，CORS 回显 `null`（中低，条件利用）

**位置**：`lib/server.mjs:73-75`（`originOk`）、`82-85`（`corsHeaders`）、`233-243`（闸序与预检）。

**证据**：

```js
return origin === undefined || origin === "null" || origins.has(String(origin).toLowerCase())
```

```js
const allow = origin && origins.has(String(origin).toLowerCase()) ? String(origin) : "null"
```

- 所有方法（包括 `POST/PATCH/DELETE` 与 `OPTIONS`）都接受 `Origin: null`；缺失 Origin 也放行。
- `OPTIONS` 在 key 校验前返回 204，对 `Origin: null` 回 `Access-Control-Allow-Origin: null`，并允许 `content-type, x-acb-key` 及全部写方法。
- 测试 `tests/server.test.mjs:51-57,66-71` 明确把 `Origin: null` 的预检与 API 200 当成期望行为。

**影响**：`Origin: null` 来自 sandbox iframe、`data:`、部分 `file:` 等不透明来源，不能作为可信身份。缺失 Origin 也会放行非浏览器客户端。当前真正的写入门槛是 192-bit `x-acb-key`；本次未发现可绕过 key 的 CSRF：普通跨站表单无法设置自定义头，攻击者 origin 的预检被 403，GET 路由不改状态，首页响应无 ACAO 且带 `nosniff`/`no-referrer`/`no-store`。但如果 key 经其他途径（扩展、XSS、本地代理、同用户进程）泄露，不透明来源可凭 `ACAO: null` 完整读写 API。

**修法**：

1. `Origin === "null"` 一律拒绝（至少拒绝所有 `/api/` 与预检）；不要回显 `Access-Control-Allow-Origin: null`。
2. 仅对 `origins` 精确集合回显 ACAO；预检只允许实际需要的方法/头，并校验 `Access-Control-Request-Method`。
3. 缺失 Origin 的本地 CLI 可保留 key 要求，但写操作可额外要求 `Sec-Fetch-Site: same-origin` 或自定义 CSRF 头；同步修正测试预期。

### S-05 `isPrivateUrl` 可被多种回环/私网表示绕过（中，潜在；当前不能直接注入）

**位置**：`lib/sites.mjs:135-148`；调用点 `lib/server.mjs:380`、`lib/protocols/http.mjs:24`、`lib/checkin.mjs:35,71`。

**证据**：Node `v24.21.0` 纯函数探针输出：

```text
http://localhost./                 hostname=localhost.          isPrivateUrl=false
http://[::ffff:127.0.0.1]/         hostname=[::ffff:7f00:1]     isPrivateUrl=false
http://[::ffff:7f00:1]/            hostname=[::ffff:7f00:1]     isPrivateUrl=false
http://[::ffff:a9fe:a9fe]/         hostname=[::ffff:a9fe:a9fe]  isPrivateUrl=false
http://169.254.169.254/            hostname=169.254.169.254     isPrivateUrl=true
http://[fd00:ec2::254]/            hostname=[fd00:ec2::254]     isPrivateUrl=true
http://198.18.0.1/                 hostname=198.18.0.1          isPrivateUrl=false
http://224.0.0.1/                  hostname=224.0.0.1           isPrivateUrl=false
http://[fec0::1]/                  hostname=[fec0::1]           isPrivateUrl=false
```

- 第 144 行的 `/^::ffff:(\d+\.\d+\.\d+\.\d+)$/` 实际匹配不到 WHATWG URL 规范化后的十六进制 mapped 形式 `::ffff:7f00:1`，是近似死代码。
- 未去掉尾点；`localhost.`、`foo.localhost.` 等漏判。
- 未覆盖 IPv4-mapped IPv6 十六进制、`198.18.0.0/15`、组播 `224.0.0.0/4`、保留段、`fec0::/10` 等非全局单播。
- 只检查 URL 字面 host，不做 DNS 解析；解析到 `127.0.0.1`/私网的名字也不会被识别，更未固定解析结果以防重绑定。

**当前可利用性**：不能仅凭此缺陷通过现有入口发起 SSRF。`/api/open` 先要求 `isSiteUrl(target, site.id)` 命中固定站点 origin，私网 URL 不命中；`rawFetch` 要求 `url.origin === origin`（固定注册表 origin）且 `redirect: "error"`；`checkin/probe` 的 origin 来自静态 `SITES`。因此这是**校验器契约缺陷/潜在 SSRF 原语**，一旦 origin 变为可配置、新增调用点或注册域被攻陷即可被利用。

**附带观察**：`isSiteUrl("https://user:REDACTED@anyrouter.top/profile", "anyrouter")` 返回 `true`（WHATWG `origin` 忽略 userinfo），`/api/open` 会原样返回带 userinfo 的 URL 给前端 `window.open`。目标仍是注册域，不构成开放跳转，但建议一并拒绝。

**修法**：

1. 用成熟 IP 分类库或完整 CIDR 判断，先去掉尾点并规范化；拒绝所有非全局单播、mapped/compatible IPv6、NAT64/6to4 内嵌私网等。
2. 对域名解析全部 A/AAAA，任一结果为非公网即拒绝；连接时固定已验证的 IP（防 DNS rebinding TOCTOU）。
3. `isSiteUrl` 额外拒绝 `u.username || u.password`；保留精确 origin、`redirect:"error"` 与 HTTPS 约束。

### S-06 `SITE_BY_ID` 原型链误判与凭据映射动态键（中低）

**位置**：

- `lib/sites.mjs:88`：`SITE_BY_ID = Object.freeze(Object.fromEntries(...))`，是普通对象，继承 `Object.prototype`。
- `lib/server.mjs:199,224,288,340,363,376,388,399` 等用 `SITE_BY_ID[x]` 真值/对象判断。
- `lib/store.mjs:47,65,183,194` 同样用原型链查找；`204,230` 以账号 id 动态写 `creds.credentials[id]`；`249` 以 `siteId` 动态索引 `state.sites`。

**纯函数探针**：

```text
["__proto__","constructor","toString"].map(k => [k, Boolean(SITE_BY_ID[k]), typeof SITE_BY_ID[k]])
=> [['__proto__', true, 'object'], ['constructor', true, 'function'], ['toString', true, 'function']]
Object.hasOwn(SITE_BY_ID, "__proto__") => false
```

**可达影响（静态路径推演）**：

1. `POST /api/accounts` 传 `siteId:"__proto__"`（或 `constructor`/`toString`）：`store.upsertAccount:194` 与 `normalizeAccount:47` 的真值检查都通过，畸形账号可被持久化并在 `/api/state` 返回。对该账号触发 `/api/checkin`（`accountId`）时 `SITE_BY_ID[account.siteId]` 取到 `Object.prototype`/函数，`site.id` 为 `undefined`，后续按未定义站点写状态/事件，属于状态污染与逻辑异常；`protocolFor` 返回空，未发现外发请求或代码执行。
2. `POST /api/sites/__proto__/select`：`store.selectSite:183` 放行；`normalizeState:65` 也放行，`selectedSiteId` 可持久化为 `"__proto__"`。UI 只是匹配不到并回退首个站点，暂无脚本执行。
3. `GET /api/history?siteId=__proto__` / `GET /api/quota-ledger?siteId=__proto__`：`server.mjs:388-389,399-400` 放行后访问 `state.sites["__proto__"].history` 或 `.quotaRecords`，得到 `undefined.map` → 单请求 500。无持久 DoS。
4. 账号 `id:"__proto__"` 时 `creds.credentials[id] = credential`（`store.mjs:204,230`）触发 `__proto__` setter，改变该凭据映射对象的原型；`JSON.stringify` 不序列化原型，导致新凭据/轮换后的 token 实际未落盘。`hasCredential("__proto__")` 还会从 `Object.prototype` 取得真值，`credentialFilled` 对未知 kind 默认 `true`（`:98`），出现“无凭据却显示已保存”的假阳性。`constructor`/`toString` 等继承键也可造成假阳性。
5. `store.updateSite("__proto__")` 会拿到继承的 `Object.prototype` 并把它作为 `s` 交给 mutator，存在原型污染原语；但当前全部调用方（`server.mjs:122,153,304`、`scheduler.mjs:33,41`）传入静态 `site.id`，未发现可达路径。`settings` 合并经 `normalizeSettings` 生成固定字段新对象；探针确认 JSON 自有 `__proto__` 经对象展开不会污染全局原型。

**结论**：未发现完整全局 `Object.prototype` 污染链或提权/RCE，但存在明确的站点白名单绕过、畸形状态持久化、凭据写入失效和 500 触发。

**修法**：

1. `SITE_BY_ID` 改 `Map` 或 `Object.assign(Object.create(null), ...)`，所有查表用 `Map.get`/`Object.hasOwn`，不要用继承属性做真值判断。
2. 账号 id 限制为安全字符集并拒绝 `__proto__`、`prototype`、`constructor`；`credentials`、`completed`、`sites` 等动态字典用 `Map` 或 `Object.create(null)`。
3. `updateSite` 只接受 `Object.hasOwn(SITE_BY_ID, siteId)` 的静态站点；`normalizeAccount`、`selectSite`、`normalizeState` 同步修复。
4. 添加 `siteId/accountId = __proto__/constructor/toString` 的 API 回归测试，预期 400/404 且不落盘。

### S-07 `/ui/*.html` 响应缺少 CSP 等安全头（低）

**位置**：`lib/server.mjs:260-270` 静态服务；安全头只在 `251-257` 首页分支添加。

**证据**：`/ui/index.html` 命中静态分支，扩展名白名单包含 `.html`，响应只经 `send` 加 `nosniff`/`no-store`，没有 CSP、`Referrer-Policy`、`X-Frame-Options`。原始 `ui/index.html` 不含注入的 key meta。

**影响**：当前直接打开 `/ui/index.html` 时 `ui/app.js:11` 因缺少 key 直接抛错，且页面无用户数据/动态 HTML，所以不能直接利用；但策略不一致，未来若该页出现 DOM 数据或内联逻辑会缺少 CSP 第二道防线。

**修法**：所有 HTML 响应统一加 CSP/`Referrer-Policy`/`X-Frame-Options`；更稳妥是不直接暴露未注入的 `ui/index.html`，仅由 `/` 提供带 key 与统一安全头的页面。

### S-08 `boot.js` 对宿主 service 地址校验过宽（低）

**位置**：`page/boot.js:31`（仅 `/^https?:\/\//i`）、`39-52`（拼参数后 `location.replace`）。

**证据**：`window.magpie.service` 返回任意 `http(s)` URL 都会被当作 base；脚本只信任宿主 bridge，没有限制 loopback 主机或与 `port` 一致。地址展示用 `textContent`，不构成 XSS。

**影响**：若同上下文任何脚本能影响 `service`，用户会被带路页重定向到任意外部站点（钓鱼），查询参数只含 `embedded/_/lang/theme`，不含 key 或凭据。默认无此能力，因此低风险。

**修法**：限制 base 为 `http://127.0.0.1:<port>/`、`http://localhost:<port>/`（或与宿主约定的精确白名单）；拒绝 userinfo、非根路径与非预期端口。

### S-09 事件脱敏仅顶层，旧事件未经白名单清洗（低）

**位置**：`lib/store.mjs:108-115`（`stripEvent`）、`68`（读取旧事件）、`148,161`（迁移时带入并重写旧事件）、`254-258`（追加）。

**证据**：`stripEvent` 只遍历 `Object.entries(event)` 并按键名正则丢弃敏感顶层键；嵌套对象不递归清洗。`normalizeState` 直接保留 `source.events` 对象，不调用 `stripEvent`；迁移也把 `legacy.events` 带入新状态和重写后的旧文件。

**当前可利用性**：现有 `appendEvent` 调用点均传扁平、服务端构造的字段，`message` 已由 `checkin/result` 的 `sanitizeResult` 按已知秘密替换；未发现可把凭据写进事件的路径。风险在于未来调用方传嵌套对象或旧事件本身含 secret。

**修法**：事件采用字段白名单（`type/reason/siteId/accountId/outcome/message`）并递归脱敏；读取旧事件和迁移时也过滤未知字段。`server.mjs:422` 错误日志只有正则脱敏而无逐请求秘密列表，虽当前未见错误消息含凭据，建议日志同样只记录错误码/受控摘要。

### S-10 凭据文件读取失败静默返回空集，后续写入可覆盖（低，完整性）

**位置**：`lib/store.mjs:126-133`（`readCreds` catch 返回空）、`204,230`（之后写回）。

**证据**：JSON 损坏、权限临时错误或读取失败都进入 `catch { return { version: 1, credentials: {} } }`。若随后 `upsertAccount`/`updateCredential` 成功写回，会把原有其他账号凭据整体覆盖为空加新值。

**修法**：区分 `ENOENT` 与解析/IO 错误；非不存在错误应 fail-closed 并告警/保留备份，不要返回可写空集。写入前可保留 `.bak`，恢复时校验 JSON。

## 4. 逐项攻击面核对

### 4.1 Host / Origin / DNS rebinding / CSRF

| 检查项 | 结论 | 证据 |
|---|---|---|
| 监听范围 | 通过 | `server.mjs:440` 仅绑 `127.0.0.1`；`457` best-effort 绑 `::1`；无 `0.0.0.0`/LAN 监听 |
| Host 白名单 | 通过 | `server.mjs:63-72` 只允许当前端口的 `127.0.0.1`、`localhost`、`[::1]`；小写精确匹配；缺失/外部域名/尾点均拒绝 |
| DNS rebinding | 未发现绕过 | 浏览器访问攻击者域名时 Host 为攻击者域名，被 72 行拒绝；`*.localhost` 也不在白名单 |
| Origin 同源 | 有弱点 S-04 | 缺失/`null` 放行；攻击者普通 origin 403 |
| CORS | 有条件风险 | 正常 API 响应不发 ACAO；仅预检对 `null` 回 `ACAO: null`，见 S-04 |
| CSRF | 当前未发现无 key 利用 | 写接口全部要求 `x-acb-key`；普通表单不能设该头；GET 无状态变更；错误 origin 预检 403 |
| key 熵/比较 | 通过 | `server.mjs:59` `randomBytes(24)`（192-bit）；`77-81` 长度检查 + `timingSafeEqual` |

**边界说明**：`GET /`、`GET /index.html` 在 Host/Origin 闸后把 key 注入 HTML；任何本机进程都可用 `Host: 127.0.0.1:<port>` 无 Origin 获取 key。这是“本机进程可管理服务”的设计信任边界，不应把 key 当作抵御同用户本地进程的隔离。`/api/ping`、`/api/health` 无需 key，只暴露版本、实例、端口和配置路径截断哈希，敏感度低。

### 4.2 `x-acb-key` 泄露面

- **未发现服务端日志/URL/Referer 泄露**：`server.mjs:422,445,449,462` 只记错误消息/端口/版本；不记请求头或 body。首页有 `Referrer-Policy: no-referrer`、`Cache-Control: no-store`；key 只在 meta 与 `x-acb-key` 请求头，不在 URL。
- **前端**：`ui/app.js:14` 只对同源硬编码 `/api/*` 发 key；`innerHTML` 中没有插入 key；`toast/fatal/events` 用 `textContent`。未发现可读取 meta 的第三方脚本或 DOM XSS。
- **静态资源**：`/ui/*` 仅白名单扩展名，未发现映射到配置目录；`/ui/index.html` 原始页不含 key。
- **残余**：回环明文 HTTP 可被同机管理员、抓包驱动、代理或浏览器扩展读取；若浏览器被恶意扩展控制，任何页面内 token 都不安全。属于本地/客户端信任边界。

### 4.3 CSP 与点击劫持

- 强项：`default-src 'none'`、`script-src 'self'`、`style-src 'self'`、`connect-src 'self'`、`base-uri 'none'`、`form-action 'none'`、`object-src` 由 default 拒绝、无 `unsafe-inline`/`unsafe-eval`；首页 `nosniff`、`no-store`。
- 问题：`frame-ancestors` 过宽且与 XFO 不一致（S-03）；`/ui/*.html` 无头（S-07）；无 Trusted Types（非漏洞，可作为 `innerHTML` 加固）。

### 4.4 路径穿越

**结论：未发现可利用的目录穿越/任意文件读取。**

- `server.mjs:262` 只解码一次；`263` 拒绝空值、含 `..`、反斜杠、前导 `/`；`264-265` `resolve` 后再次做目录前缀校验；`266-267` 扩展名仅 `.html/.js/.css/.svg`；`268-269` 要求 `stat.isFile()`。
- URL 解析会先规范化明文点段；编码的 `%2e%2e`、`%5c`、`%2f` 解码后仍被 `..`/反斜杠/前导斜杠或目录前缀拦住；双重编码只留下字面 `%` 字符，不会二次解码。
- 残余风险：前缀校验是词法检查，`readFile` 会跟随 `ui/` 内已有的符号链接/junction。若攻击者已能在 `ui/` 写入链接，通常已具备本地文件写权限；仍可在 `realpath` 后再次确认位于 `UI` 目录内并拒绝链接。

### 4.5 XSS（`innerHTML` 专项）

**结论：未发现可利用 XSS。**

- `ui/app.js:4` 的 `esc` 覆盖 `& < > " '`，用于文本与双引号属性上下文。`renderStats` 的 name/value 为静态标签/数字；`renderSites` 的 id/name/capability/protocol 均转义，`resetHour` 未转义但来自静态 `SITES` 数值；`renderDetail`、`renderAccounts`、`renderSettings`、`renderLedger`、`renderHistory` 的服务器/上游文本全部经 `esc`。
- `statusBadge` 的 class 由固定白名单计算，文本转义；`fmtTime/fmtQuota/fmtChange` 只输出数值/固定格式。`toast`、`fatal`、`events` 使用 `textContent`；`api()` 错误文本也只进入 `textContent`。
- 事件委托的 `dataset` 值经 `esc` 转义后再 `encodeURIComponent` 拼路径；未发现拼接未转义字符串到 HTML/JS URL。
- `window.open(result.url, "_blank", "noopener,noreferrer")` 的 URL 经服务端固定 origin 校验，非 `javascript:`；`boot.js` 的 `show/showAddress` 同样用 `textContent`。
- 建议：仍把 `ui/app.js:87` 的 `s.resetHour` 经 `esc()` 或 `Number` 归一化；后续若引入富文本/第三方脚本，启用 Trusted Types 并继续禁止 inline。

### 4.6 Token 落盘、API 返回与日志

- **正向**：状态与凭据分文件；`normalizeAccount` 字段白名单、`publicAccount` 删除顶层秘密字段、`publicAccounts` 仅返回元数据与 `hasSecret`；`/api/state` 不返回明文；`/api/checkin`/`balance` 返回的是适配器结果，当前适配器 `account` 仅含 id/username，`sanitizeResult` 对 message/detail/serverMessage 做精确 secret 替换及 Bearer/sk-/JWT/query token 正则脱敏。
- **问题**：S-01、S-02、S-09、S-10。`stripEvent` 正则覆盖顶层 `secret|token|password|cookie|credential|authorization`，但非递归。
- **日志**：服务端不主动记录请求头/body；未发现 `KEY`、`x-acb-key` 或凭据被写日志的代码。`index.mjs:15-17` 将 `log(level,message)` 转发给 magpie；只应继续传脱敏摘要，避免未来把异常对象整体序列化。

### 4.7 SSRF（`isPrivateUrl` / `isSiteUrl`）

- `isSiteUrl` 用 `new URL(value).origin` 与注册表 origin 精确比较，能拒绝 `https://anyrouter.top.evil.example`、不同端口/协议、私网字面地址；对注册 origin 的 userinfo 放行（低风险，建议拒绝）。
- `rawFetch` 在 `lib/protocols/http.mjs:24` 同时校验 `url.origin === origin` 与 `isPrivateUrl`，`redirect:"error"` 禁止重定向跟随；`checkin.mjs:35,71` 另要求站点 origin 为 `https://` 且非私网。当前所有 origin 来自静态 `SITES`，没有用户可控 host 入口。
- `/api/open` 只在 `server.mjs:374-382` 校验并返回 URL，`opened:false`，不代发请求；实际由用户浏览器 `window.open` 打开。
- `isPrivateUrl` 本身有 S-05 所列漏判，且不做 DNS 解析/固定；应修复后再视为可复用安全边界。

### 4.8 原型污染（含 `claims.mjs`）

- **全局污染**：未发现可达的 `Object.prototype` 写入链。`normalizeSettings`（`state.mjs:56-71`）只生成固定字段新对象，`siteEnabled` 布尔化、延迟数组仅接受有限正整数；`normalizeAccount`/`normalizeCredential` 字段白名单；`claims.mjs:8-11` 的 `normalize` 返回固定字段。纯函数探针确认对象展开自有 `__proto__` 不污染全局原型，而 `obj["__proto__"]=...` 只改变该对象原型（S-06 的本地凭据映射问题）。
- **原型链误判**：S-06，`SITE_BY_ID`/`REGISTRY`/普通对象映射均继承 `Object.prototype`；`REGISTRY[undefined]` 暂只得到 `undefined`，未发现代码执行链，但应统一 null-prototype/Map。
- **claims.mjs 专项**：`fileOf(key)` 用 SHA-256 十六进制作为文件名，键不能穿越目录；`claim` 用 `flag:"wx"` 原子抢占，`EEXIST` 返回既有记录；损坏/不可读按 `unknown` 封锁；`finish` 先写临时文件再 rename；`STATUSES` 白名单限制状态。当前元数据只有 siteId/accountId/day/outcome，无凭据。观察项：`claim` 中 `...meta` 位于 `status:"pending"` 之后，若未来调用方传入 `status` 可覆盖初始状态，建议把受控字段放在 spread 之后；`0600` 在 Windows 同样只是声明性 mode，但 claims 不含秘密。

### 4.9 `page/boot.js`

- 端口读取校验 `Number.isInteger && >0 && <65536`；URL 参数由 `URLSearchParams` 生成；DOM 文本用 `textContent`；无 key、无凭据、无 `innerHTML`/`eval`。
- 唯一问题是 service URL 校验过宽（S-08），建议限制回环和端口。

## 5. 修复优先级建议

1. **P1（凭据静态保护）**：处理 S-01/S-02/S-10——Windows DPAPI/ACL、迁移可重试且可验证清洗、凭据读取失败 fail-closed。
2. **P1（浏览器隔离）**：处理 S-03/S-04/S-07——收紧 `frame-ancestors`、拒绝 `Origin: null`、所有 HTML 加安全头；同步调整断言 `Origin:null` 成功的测试。
3. **P1（输入校验）**：处理 S-05/S-06——重写 `isPrivateUrl`（IP 分类 + DNS 解析固定）并把站点/凭据动态字典改成 `Map`/null-prototype + `hasOwn`。
4. **P2（纵深）**：S-08/S-09、事件递归白名单、日志只记受控错误摘要、`/api/open` 拒绝 userinfo；补安全回归测试。

## 6. 文档漂移与残余风险

- `docs/security-review.md` 仍是旧描述（称凭据在 `state.json`、Origin/Referer 同源校验等），与当前实现不一致；本次范围只允许新增本报告，未改动该文件，建议后续同步或删除过时表述。
- 本报告不覆盖依赖供应链、magpie 宿主 bridge/`wails:` 自身安全、浏览器扩展、操作系统账户隔离与真实上游站点返回内容；`ui/style.css`、其余协议适配器仅在与上述数据流相关处核对。
- 所有“不可利用/未发现”结论均基于当前快照静态数据流和纯函数探针；若并发改动重点文件，应以新哈希重新评估。

## 7. 关键探针原始输出（摘录）

```text
HEAD 2f0deba9bc37340c2536bcf30b9d9a6abc2c9fef
node v24.21.0
proto-site: [['__proto__', true, 'object'], ['constructor', true, 'function'], ['toString', true, 'function']]
http://localhost./ hostname=localhost. isPrivateUrl=false
http://[::ffff:127.0.0.1]/ hostname=[::ffff:7f00:1] isPrivateUrl=false
http://[::ffff:a9fe:a9fe]/ hostname=[::ffff:a9fe:a9fe] isPrivateUrl=false
http://169.254.169.254/ hostname=169.254.169.254 isPrivateUrl=true
http://[fd00:ec2::254]/ hostname=[fd00:ec2::254] isPrivateUrl=true
own __proto__= false lookup truthy= true
spread own __proto__= true global polluted= undefined
bracket assign prototype changed= true global polluted= undefined
```

