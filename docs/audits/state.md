# 状态与持久化红队一致性审计

## 0. 范围、基线与结论

- 审计对象：`lib/store.mjs`、`lib/state.mjs`、`lib/claims.mjs`、`lib/quota-ledger.mjs`、`lib/result.mjs`。
- 方式：只读静态审计 + `node --test tests/*.test.mjs` + 仅在系统临时目录创建隔离样本的 Node 复现脚本；未修改任何被测源码或测试。本文件是本次审计唯一写入仓库的文件。
- 环境：Windows，Node `v24.21.0`。
- 代码基线：`HEAD = 2f0deba9bc37340c2536bcf30b9d9a6abc2c9fef`。审计期间五个目标文件 SHA-256 与开始时一致：

| 文件 | SHA-256 |
|---|---|
| `lib/store.mjs` | `EDB0EA028988E74426E5D1EC8C2CCDAD629F370A508D713B33A57FEEB2FB8B48` |
| `lib/state.mjs` | `4DC2AD30171DC5D537551FBEB89CC2F047331C2A801F79F7E92B5EC4112DFC89` |
| `lib/claims.mjs` | `6F60534924226CBD133B2DFC1E0BBA0BA8B7D3B75104EC5E387122F143AA680F` |
| `lib/quota-ledger.mjs` | `E77AC5514AC576DD5F2DA88EC2EEE8AB7A3A839669526795DF0C7BB25549DFAB` |
| `lib/result.mjs` | `1135C346B3436CA626C71F5A0D2454F8F0BBAEB98FC0BA970E4FD358F7CFDD27` |

- 基线测试：`node --test tests/*.test.mjs`，**52/52 通过**。现有测试全部通过并不代表下列路径有覆盖；尤其是跨进程、损坏后写入、并发 pending claim 的终态归类没有回归测试。
- 结论：存在 **3 个 P0**（损坏后静默清空、pending/unknown 被记为已完成、跨进程无锁且 Windows 并发 rename 直接报错）、**3 个 P1**（迁移可丢失凭据且残留明文、claims 生命周期无 CAS、账本可被旧结果回滚）以及若干 P2。核心北京时间日切函数本身在本次边界检查中未发现错误。

严重度是数据完整性与业务一致性口径：P0 = 可静默丢失/伪造关键状态或阻断核心写入；P1 = 特定并发、故障或输入下造成持久化错误；P2 = 防御纵深、兼容或低概率边界。

---

## 1. P0：状态/凭据 JSON 损坏或暂时读失败时“故障开放”，下一次普通写入会清空其余数据

**位置：** `lib/store.mjs:126-139`（`readCreds`/`read`），放大点在 `lib/store.mjs:140-142`、`169-258`。

### 机制

`readCreds()` 与 `read()` 的 `catch` 不区分 `ENOENT`、JSON 截断、schema 错误、`EACCES/EBUSY` 等读取错误，一律返回空对象；`normalizeState(null)` 生成空账号、空事件、空历史、空账本、空 completed 的合法默认状态。随后任意写路径都会把这份空状态写回：

- `updateSettings`、`selectSite`、`upsertAccount`、`deleteAccount`、`updateSite`、`appendEvent` 都先 `read()` 再 `write()`。
- 凭据文件损坏后，`hasCredential()` 直接报“没有凭据”；`updateCredential()`/`upsertAccount()` 会以只含当前条目的 map 覆盖整个凭据文件。
- `appendEvent()` 这类与账号无关的日常写入，也会把状态文件中的全部账号、历史、额度证据一并覆盖掉。

### 实测证据

隔离临时目录中保存两个账号及 `completed`，截断状态文件后：

```text
corrupt-state read accounts= 0
after unrelated settings write accounts= 0 completedKeys= 0
corrupt-creds hasCredential(a1)= false hasCredential(a2)= false
after updateCredential(a1) credentialKeys= a1
```

即：仅调用一次 `updateSettings({time:"01:23"})`，原有账号和签到完成记录即从磁盘消失；损坏凭据文件后更新一个账号，另一个账号的凭据被永久删除。

### 修法

1. 仅将 `ENOENT` 当作首次启动的默认空状态；JSON 解析失败、结构不合法、其他 I/O 错误必须抛出或进入只读恢复态，**绝不返回可被后续写入覆盖的空默认值**。
2. 写入前保留上一代已知良好副本（如 `.bak` 或带代次文件），读取损坏时保留原文件供取证并尝试从备份恢复，记录告警；凭据文件失败必须 fail-closed。
3. `read` 增加 schema/version 校验；不要让 `normalizeState` 在读取阶段静默吞掉不合法账号/历史后再由写入固化。
4. 为“损坏后读、再写”增加回归：损坏文件字节不得被空状态覆盖，其他账号/凭据不得减少。

---

## 2. P0：`pending`/`unknown` 占位被 `blockedByClaim` 返回为 `already`，上游据此记为“今日已完成”

**位置：** `lib/result.mjs:47-55`（尤其 `52-54`）；协同放大点 `lib/server.mjs:125-127`、`lib/checkin.mjs:42-49`、`lib/result.mjs:57-66`。

### 机制

`blockedByClaim` 对三种完全不同的状态都返回 `outcome: "already"`：

- `success`：合理，且显式带 `serverCheckedIn: true`。
- `pending`：实际只是别的请求持有占位，结果尚未知，却同样是 `already`。
- `unknown`/损坏记录：同样返回 `already`。

`summarize()` 将任何 `already` 计入 `ok`。更严重的是，`server.mjs` 的 `applyCheckinResults` 只看 `result.outcome === "success" || result.outcome === "already"` 就写入 `completed[accountId] = result.day` 并清空 `retry`，没有要求 `serverCheckedIn === true`。之后 `checkin.mjs` 的 completed 短路会把后续请求直接返回为已签到成功。

### 端到端实测证据

用真实 `startService`、临时 `configDir`、一个已保存账号和可控 `fetchImpl`：两个并发 `POST /api/checkin`，首次 POST 延迟 500ms 后抛网络错误，其余只读接口正常。结果：

```text
first-pass results: [[{"outcome":"network_error","ambiguous":true}],[{"outcome":"already","cached":true,"ambiguous":false,"detail":"claim pending"}]]
after first pass: {"completed":{"a1":"2026-12-16"},"retry":{"attempt":1,"at":1797394200000},"claim":"unknown","posts":1}
third call: {"outcomes":[{"outcome":"already","cached":true,"serverCheckedIn":true,"detail":"completed today"}],"summary":"ok","posts":1}
```

实际只有 1 次 POST，结果未知，claim 最终是 `unknown`，但状态已把账号记为当天 completed；第三次请求不发网络请求、不回显任何服务器确认，却被包装成 `serverCheckedIn: true`，摘要为 `ok`。这会把“结果待确认”伪装成成功，并让本周期后续重试/手动补签被 completed 短路。

### 修法

1. `blockedByClaim` 对 `pending`/`unknown` 返回独立的非成功语义（例如新增 `pending` / `unresolved` outcome），仅 `success` 映射为可确认的 `already`。
2. `server.mjs` 只有在 `serverCheckedIn === true` 且 claim 为 `success`（或协议明确确认）时才写 `completed`、清 `retry`；缓存命中或待确认不得入 completed。
3. `summarize` 不应把 pending/unresolved 统计为 `ok`；至少单列“进行中/待确认”。
4. 回归覆盖：并发手动/调度、首请求网络错误、claim pending/unknown、损坏 claim 四种场景都不得产生 completed。

---

## 3. P0：state/credentials 的读改写无跨进程互斥；Windows 并发 `renameSync` 还会直接抛 EPERM 并泄漏临时文件

**位置：** `lib/store.mjs:101-106`（原子写）、`lib/store.mjs:169-258`（全部读改写）、`lib/store.mjs:132-134`。

### 机制

1. 每个 mutator 都独立执行 `read -> 修改内存对象 -> write`，没有进程间锁、线程锁、版本号 CAS、队列或单写者仲裁。`identity`（124 行）只是目录哈希并用于展示，不参与锁。两个进程、两个 worker thread、或两个共享同一 `configDir` 的 host/实例同时写时，后写者用旧快照覆盖先写者的更新。
2. `writeJsonAtomic` 使用同目录随机 tmp + `renameSync`，能降低单写撕裂概率，但不是并发安全：在 Windows 上目标被另一进程替换/读取时，`renameSync` 实测会抛 `EPERM`。代码没有重试、没有在 `finally` 清理 tmp，也没有把失败转成可恢复结果。
3. `writeFileSync` 后没有 `fsync` 文件与目录；对掉电/系统崩溃的持久性没有保证。即使 rename 成功，旧良好副本也没有保留。
4. `server.mjs` 的“先 store 后 appendEvent”、设置更新循环多站点更新等由多个独立快照写入组成；跨进程时同样可能只落一部分。

### 实测证据

两个独立 Node 子进程共享同一临时目录，各循环 120 次 `appendEvent`，捕获每次错误；同步起跑，三轮结果：

| 轮 | A 成功/EPERM | B 成功/EPERM | 最终落盘 events | 按成功写入计丢失 | 残留 `.tmp` |
|---|---|---|---|---|---|
| 1 | 100 / 20 | 112 / 8 | 121 | 91 | 28 |
| 2 | 104 / 16 | 114 / 6 | 121 | 97 | 22 |
| 3 | 108 / 12 | 111 / 9 | 121 | 98 | 21 |

这是两个普通本地进程的真实并发写，不是注入故障。未捕获时的原始错误为：

```text
Error: EPERM: operation not permitted, rename '...aicoding-console-state.json.<pid>.<uuid>.tmp' -> '...aicoding-console-state.json'
```

即使给 rename 加无限重试，也无法解决丢失更新（每轮成功约 212–222 次，最终只剩 121 条）；重试只能解决 EPERM，互斥/CAS 才能解决覆盖。

### 修法

1. 采用真正的单写者模型：跨进程锁文件/命名互斥（带 owner、超时与陈旧锁回收）包住整个 `read -> modify -> write`；或改用 SQLite WAL/事务、单写线程服务。仅锁 rename 不够。
2. 所有 mutator（含 settings、accounts、site、event、credentials）都必须在同一事务/锁内完成；多文件操作另行做一致性设计（见第 4 条）。
3. Windows `renameSync` 对 `EPERM/EBUSY/EACCES` 做有界退避重试；失败时在 `finally` 清理本次 tmp，记录告警并保留旧文件，不得静默丢事件。
4. 需要崩溃持久性时对 tmp `fsync` 后再 rename，并对目录做可用的同步；维护上一代备份。
5. 加真实多进程回归：并发 append/updateSite/updateSettings，断言无 EPERM、无 tmp 残留、无成功写入丢失。

---

## 4. P1：旧版迁移非原子、错误被吞；失败后既永久残留明文凭据，又永久漏迁凭据

**位置：** `lib/store.mjs:145-163`；相关的双文件非事务写入 `lib/store.mjs:222-224`、`234-245`。

### 机制

迁移顺序是：写新 state → 写 credentials → 清洗旧明文文件；整个 try/catch 吞掉所有异常。且下次启动只看 `!existsSync(file)`，一旦 state 已写出，就认为迁移完成，永不重试。

- 在写 credentials 前崩溃/失败：state 已有账号，凭据未迁出；旧明文仍在。
- 在写 credentials 后、清洗旧文件前崩溃/失败：旧明文永久保留。
- `upsertAccount` 也是先写 state 再写 credentials；后者失败时 API 报错但账号元数据已生效，且旧凭据/新凭据与 `credentialKind` 可能不一致。`deleteAccount` 先 state 后 credentials，后者失败会留下孤儿秘密。

### 实测证据

隔离目录预置旧版 `aicoding-console.json`（含假明文 secret），并把目标凭据文件路径预先占为目录以让凭据写入失败：

```text
first create threw= false stateExists= true legacyStillHasSecret= true
second create: {"accounts":["old"],"hasCred":false,"legacyStillHasSecret":true}
```

第一次 `createStore` 不抛错；第二次启动不再迁移。结果是账号存在但 `hasCredential=false`，旧文件中的明文 secret 仍在。

### 修法

1. 迁移做成可重入事务/迁移日志：以旧文件里的 `migrated` 标记或独立 journal 判定完成，而不是只判新 state 是否存在。
2. 先安全写 credentials（合并已有条目、fsync），再写 state，最后才原子清洗旧文件；任一步失败保留 journal，下次启动继续补齐，不能空 catch。
3. 对每个账号幂等 upsert，确保重复迁移不会覆盖已轮换的新凭据；成功后验证旧文件不再含 secret。
4. state 与 credentials 的普通增删改也需明确一致性策略（单事务存储、写前日志，或至少可补偿的 journal + 孤儿清理）。

---

## 5. P1：claims 的 `finish`/`release` 生命周期无所有权与 CAS；终态可被降级/伪造，释放错误被吞，pending 会长期泄漏

**位置：** `lib/claims.mjs:53-79`（重点 `65-78`）。

### 已确认正确的部分

`claim()` 使用 `writeFileSync(..., {flag:"wx"})`，并处理 `EEXIST`，跨进程“同一 key 只允许一个领取者”的排他创建是正确的；损坏记录按 `unknown` 阻止重提也是保守安全方向。

### 问题与实测

1. **`finish` 无条件覆盖终态，且文件不存在时会凭空创建记录。** 它不检查当前是否仍为 `pending`、不验证调用者是否是 claim 的 owner。实测：

   ```text
   after stale finish: {"status":"unknown","outcome":"stale-write"}
   finish without claim creates: {"exists":"success","reclaim":false}
   ```

   即已 `success` 的记录可被迟到的 `finish(..., "unknown")` 降级；没有 claim 的 key 调一次 `finish("ghost","success")` 就产生永久 `success` 占位，后续 claim 被阻止。当前单 owner 顺序调用通常不会触发，但这是库级状态机的完整性缺口，任何迟到回调、重试或适配器误用都可触发。
2. **`release` 非 CAS 且吞错。** 先 `existsSync`/读取，再判断 `pending` 后 `unlinkSync`，失败被 `catch {}` 完全吞掉并返回 `undefined`。调用方以为已释放，实际上 pending 文件仍在，之后所有 claim 都被阻止直到日 key 变化；并发 `finish` 落在“读到 pending”和“unlink”之间时，release 还会删掉刚写入的终态。
3. **`claim` 直接写最终路径。** `flag:"wx"` 只保证排他创建，不保证完整 JSON 已落盘；创建后崩溃、短写或磁盘满可留下空/半截文件，后续被当作损坏 `unknown` 阻止。这里没有 tmp+rename，也没有 fsync。
4. **无清理/无恢复。** 进程在 claim 后、POST 前崩溃会留下永久 pending；这是“不自动重提”的刻意取舍，但没有任何 owner/租约/人工对账出口，且 claims 目录从不清垃圾，文件数按账号×周期无限增长。`finish` 的 tmp+rename 也继承了 Windows 并发 EPERM 风险；若 POST 已成功而 finish 抛错，协议层会把异常包装为 `interface_changed`，claim 停在 pending。
5. 内存实现只适合单进程测试；服务端已使用文件实现，但库默认 `checkin.mjs` 仍用 memory claims，进程重启即失去去重记忆，调用方需明确。

### 修法

1. 为每个 key 使用带 owner token/generation 的记录与互斥操作：`finish` 仅在当前 `pending` 且 owner 匹配时允许迁移到终态，终态不可逆；缺失记录不得被 `finish` 创建为成功。
2. `release` 改为锁内 compare-and-delete，并返回布尔/抛错；unlink 失败必须上抛或返回失败，不能吞。
3. claim 记录用临时文件写完整、fsync，再以排他方式发布（或使用 SQLite/事务/WAL 统一承载 claims），避免半截 JSON；rename 做有界重试与 tmp 清理。
4. 保持“结果未知不自动重提”的安全默认，但增加 owner/lease 信息、陈旧 pending 的显式人工/诊断恢复入口，并定期清理已过期终态文件；不要用简单 TTL 自动重放非幂等 POST。

---

## 6. P1：额度账本无时间单调保护，迟到/乱序的旧结果会把新证据回滚

**位置：** `lib/quota-ledger.mjs:64-68`、`76-80`。

### 机制

`upsertQuotaRecord` 对任何带合法 `balanceQuota` 的 result 都直接覆盖 `afterQuota/usedAfterQuota/checkedAt`，并无条件把 `updatedAt` 设为 `result.timestamp`，不比较 incoming timestamp 是否早于已存 `updatedAt/checkedAt`。并发手动刷新、延迟复核、多 host 或重试响应乱序时，旧观测会覆盖新观测。`apiStatus` 仍保持 `success`，于是同一记录从“已证明增加”退回“待复核”。

### 实测证据

先写入 timestamp=200 的成功记录（before=1000, after=1200），再写入 timestamp=100 的旧 `ready` 探测（balance=1000）：

```text
newer: {"before":1000,"after":1200,"updatedAt":200,"apiStatus":"success","kind":"increased","review":false}
after older probe: {"before":1000,"after":1000,"updatedAt":100,"apiStatus":"success","kind":"pending","review":true}
```

### 修法

1. 对 `afterQuota/usedAfterQuota/checkedAt/updatedAt/lastCheck*` 采用时间单调合并：仅接受不早于当前证据时点的余额快照；旧结果至多补充缺失字段，不能回退已有更新值。
2. `updatedAt` 取 `max(旧 updatedAt, 新 timestamp)`；对同一时刻可加序号/来源优先级。
3. 不因旧探测改变 `shouldReviewBalance` 结论；若需要记录乱序事件，另存审计字段而不覆盖主证据。
4. 增加乱序 upsert 单测：新后旧、旧后新、同时间戳、不同来源（checkin/probe/legacy）。

---

## 7. P2：账本规范化不去重既有记录；旧历史重建会丢掉已确认余额并错配检查时间

**位置：** `lib/quota-ledger.mjs:84-108`。

### 7.1 既有重复 key 不合并

`normalizeQuotaRecords` 直接 `map` 持久化的 `value`，不按 `key` 去重；只有之后某个 key 再次 upsert 时才会顺带过滤该 key 的重复项。实测两个同 key 记录规范化后长度仍为 `2`。影响：API/页面重复展示，`latestQuotaRecord` 只取第一条，后续合并/排序不确定。

**修法：** 规范化时按 key 归并（保留最新有效证据，合并 before/after 时同样遵守时间单调），再截断 180；测试重复、损坏混合输入。

### 7.2 legacy 重建用“最新历史项”的余额覆盖“较旧已成功项”的余额

循环对每个缺失记录取 `latest = candidates[0]`（假定最新在前），却从 `candidates` 任取一个 accepted 只用于覆盖 `apiStatus/message`；随后 `record.afterQuota = safeQuota(latest.balanceQuota)`、`checkedAt = latest.timestamp`。若最新一项是无余额的失败/探测，较旧成功项的余额就丢失。实测：

```text
legacy accepted with older balance: {"after":null,"apiStatus":"success","checkedAt":20,"kind":"unknown"}
```

输入较旧项为成功且 `balanceQuota=800`，较新项为无余额 failure；输出 `apiStatus=success`、`afterQuota=null`、`checkedAt` 却是 failure 的 20，证据被判 unknown。

**修法：** 状态来源与余额来源分开选取：`apiStatus` 取最新可信 accepted 状态，`afterQuota/checkedAt` 取最新带合法余额的观测；不要把失败项时间当成已确认余额的检查时间。legacy 仍须保持 `beforeQuota=null`，不推造基线。

### 7.3 其他账本注意点

- 排序用 `(b.updatedAt ?? b.checkedAt) - (a.updatedAt ?? a.checkedAt)`，假定时间戳均为 number；若旧数据/外部输入为 ISO 字符串会得到 NaN，排序退化为不稳定。应在规范化时统一为有限 epoch ms。
- key 以服务端 `account.id` 为维度（site+day），同服务端账号绑定到多个本地条目时会合并为一条，`localAccountId` 被最后写入者覆盖。若这是产品预期的“服务端账号去重”，应在文档和 UI 明示；否则 key 需带本地账号维度。
- 正面确认：`beforeQuota` 仅在首次有 POST 证据且为空时写入，后续探测不会重写基线；已为 `success` 时，新来的非 accepted 状态不会直接把 `apiStatus` 降级；`quotaEvidence` 对非法/负数余额返回 null。这些不变量应保留并补测试。

---

## 8. P2：`state.mjs` 日切/周期算法正确，但损坏的 retry 形状可制造永久到期/NaN 退避

**位置：** `lib/state.mjs:107-114`；输入校验缺口在 `lib/store.mjs:33-41`（`normalizeSiteState` 直接信任任意 object）。

### 时间/时区核验

- `TIME_ZONE="Asia/Shanghai"`、固定 UTC+8、`periodKey`/`periodStartAt`/`scheduledToday` 对 resetHour=0 与 resetHour=12 的日切和调度符合现有测试与代码注释；`formatTime` 午夜实测为 `"00:00"`，未出现 24:00。
- 额外对 resetHour 0..23 × 7 个跨年/跨日/边界时刻检查：`periodStartAt(ts,r)` 的周期标签等于 ts 的标签，且 start-1 属于上一周期，共 **168 项，0 不符**。现代 Asia/Shanghai 无夏令时，固定 +8 的假设成立；若未来支持其他时区需改用 IANA 时区规则。
- 提示：`nextSiteScheduledAt` 在 `timestamp` 恰好等于当日计划时刻时返回次日（`current > timestamp` 为假）。调度器 `tick` 用 `scheduledToday` 判定，仍会在该刻执行；仅 UI `nextAt` 在该毫秒显示次日，属低风险显示边界。

### 损坏 retry 的放大

`retryPlan` 只比较 `previous.day === day`，随后直接 `previous.attempt + 1`。若持久化 JSON 合法但 `attempt` 是非数字字符串，结果是字符串拼接、`minutes` 为 undefined、`at` 为 NaN（JSON 序列化后变 `null`）。实测：

```text
malformed previous.attempt -> {"day":"2026-12-16","attempt":"oops1","at":null}
```

随后调度器 `siteState.retry.at <= ts` 中 `null <= ts` 为真，每个 tick 都可能当作到期重试，绕过 10/30/120 分钟退避。`balanceReview` 同样只被类型检查为 object，未校验 `attempt/at`。

**修法：**

1. `retryPlan` 仅接受 `Number.isInteger(previous.attempt) && previous.attempt >= 0`，否则按首次重试处理；计算后确认 `Number.isFinite(at)`。
2. `normalizeSiteState` 对 `retry`、`balanceReview`、`completed` 的值做结构/类型/有限数校验，不合法置 null 或丢弃，避免损坏值进入调度。
3. 调度器消费 `retry.at`/`review.at` 前再次要求 `Number.isFinite`，不要依赖 `null` 的数值强制转换。

---

## 9. P2：`result.mjs` 的脱敏只覆盖少量顶层字段，短凭据会漏过

**位置：** `lib/result.mjs:15-24`、`26-36`、`38-45`、`11-13`。

### 实测与机制

- `collectSecrets` 只收集长度 ≥4 的已知秘密；`sanitizeText` 也只替换长度 ≥4 的已知 secret。短密码/短 token 原样保留。
- Bearer 正则要求 token 至少 6 字符，因此短 Bearer 也不匹配。
- `sanitizeResult` 只清洗顶层 `message/detail/serverMessage`；其他顶层字符串与嵌套对象完全不清洗。
- `makeResult` 不验证 outcome 是否在 `OUTCOMES`，非法值到 `summarize` 才变成 `invalid`。

```text
short known secret: "pw is abc!"
short bearer: "Bearer abc"
nested unsanitized: {"message":"Bearer ***","nested":{"message":"Bearer abcdefgh"},"other":"Bearer abcdefgh"}
makeResult invalid outcome accepted: not_an_outcome
```

当前内置协议主要返回受控字段，因此定为 P2 防御纵深问题；但插件适配器/服务器回显一旦把敏感内容放进其他字段，现有保证“凭据永不进入消息/事件/历史”不成立。

**修法：** 对已知 secret 不做长度豁免（空串除外）；收紧短 token 模式；对结果对象递归清洗所有字符串或采用字段白名单后重建；`makeResult` 拒绝/归一化非法 outcome。补充短密码、短 token、嵌套字段、URL 编码回显的脱敏测试。

---

## 10. 其他低风险观察

1. **删除账号只清一部分派生状态（`lib/store.mjs:234-245`）。** 清除了 accounts、completed、history，但 `quotaRecords`、`lastResult`、`retry`、`balanceReview` 未按账号清理；删除后账本仍可能展示旧账号记录，账号 id 重用还可能继承旧本地账本记录并干扰 `find(localAccountId === ...)`。建议同事务清理/匿名化相关记录或保留明确 tombstone。
2. **规范化时 siteId 可被记录自身覆盖（`lib/store.mjs:31`、`37`）。** `{ siteId, ...item }` 的展开顺序让 `item.siteId` 覆盖调用者指定的站点；应写成 `{ ...item, siteId }` 或丢弃 item 中的 siteId，防止错站数据进入账本/历史。
3. **账号列表未按 id 去重（`lib/store.mjs:60-72`）。** 旧数据中重复 id 会保留；claim key/凭据均以 id 为键，可能让两个显示账号共用一条凭据/占位。规范化时应对 id 做确定性归并。
4. **账本/claims 文件权限。** `mode: 0o600` 在 Windows 不保证 ACL 收紧，README 已注明需自行收紧目录权限；这不是代码竞态，但仍是本地多用户场景的残余风险。

---

## 11. 建议修复顺序与验收

1. **先修数据安全网：** 第 1 条 fail-open + 备份/只读恢复；第 4 条迁移可重入。验收以“损坏/写入失败后原账号、凭据、历史不减少，明文最终被清洗”为准。
2. **再修正确性口径：** 第 2 条 pending/unknown 非成功 + completed 仅由服务端确认写入；补并发 HTTP 端到端回归。
3. **再收口并发：** 第 3 条跨进程单写者/事务与 Windows rename 重试清理；用两进程压力测试断言无 EPERM、无 tmp 残留、成功写入数等于预期。
4. **随后修状态机与证据：** 第 5 条 claims owner/CAS/发布原子性；第 6、7 条账本单调合并、去重、legacy 字段来源；第 8 条损坏 retry 校验。
5. **最后补防御纵深：** 第 9 条递归脱敏/短秘密，第 10 条清理一致性，并为所有修复保留正向不变量测试。

本次审计未修改被测代码，未对真实站点发请求，所有复现均在系统临时目录完成并在 `finally` 中删除。
