// 额度证据账本：移植自站点自动签到项目。
// 规则：绝不虚构签到前余额；POST 成功但额度未增加不写 increased；延迟复核保留原 before。
const acceptedStatuses = new Set(["success", "already"])
const finite = (value) => typeof value === "number" && Number.isFinite(value)
const safeQuota = (value) => (finite(value) && value >= 0 ? value : null)
// 淘汰墓碑上限：记住被 180 条上限挤出的 key，防止 history 把它们复活成空证据 legacy。
const EVICTED_KEY_CAP = 400

export function quotaEvidence(record) {
  if (!record) return { kind: "unknown", balanceChangeQuota: null, creditChangeQuota: null }
  const before = safeQuota(record.beforeQuota)
  const after = safeQuota(record.afterQuota)
  const usedBefore = safeQuota(record.usedBeforeQuota)
  const usedAfter = safeQuota(record.usedAfterQuota)
  const balanceChangeQuota = before !== null && after !== null ? after - before : null
  const creditChangeQuota = balanceChangeQuota !== null && usedBefore !== null && usedAfter !== null
    ? balanceChangeQuota + usedAfter - usedBefore : null
  const increase = creditChangeQuota ?? balanceChangeQuota
  const kind = increase !== null && increase > 0
    ? "increased"
    : acceptedStatuses.has(record.apiStatus)
      ? before === null || after === null
        ? !record.legacy && record.serverCheckedIn && before === null && (after !== null || record.noBalanceFeed === true) ? "confirmed" : "unknown"
        : "pending"
      : "unconfirmed"
  return { kind, balanceChangeQuota, creditChangeQuota }
}

export function quotaRecordKey(accountId, day, siteId = "omniai") {
  return `${siteId}:${accountId}:${day}`
}

export function latestQuotaRecord(records, accountId, day) {
  return records?.find((record) => String(record.account?.id ?? record.accountId) === String(accountId)
    && (!day || record.day === day)) ?? null
}

export function upsertQuotaRecord(records, result, siteId = result?.siteId ?? "omniai") {
  const accountId = result?.account?.id
  if (!accountId || !/^\d{4}-\d{2}-\d{2}$/.test(result.day)) return records
  const key = quotaRecordKey(accountId, result.day, siteId)
  const previous = records.find((record) => record.key === key)
  const hasPost = result.posted === true
  const serverConfirmed = hasPost || result.serverCheckedIn === true
  const record = {
    key, siteId, day: result.day, account: result.account,
    beforeQuota: null, usedBeforeQuota: null,
    afterQuota: null, usedAfterQuota: null,
    beforeAt: null, checkedAt: result.timestamp,
    apiStatus: null, message: "", lastCheckStatus: result.outcome ?? result.status,
    reportedRewardQuota: null, serverCheckedIn: false, noBalanceFeed: false, legacy: false,
    localAccountId: result.accountId ?? null,
    ...previous,
    key, siteId,
  }
  record.account = result.account
  if (result.accountId) record.localAccountId = result.accountId
  if (result.serverCheckedIn === true) record.serverCheckedIn = true
  if (result.noBalanceFeed === true) record.noBalanceFeed = true
  if (hasPost && record.beforeQuota === null && safeQuota(result.balanceBeforeQuota) !== null) {
    record.beforeQuota = safeQuota(result.balanceBeforeQuota)
    record.usedBeforeQuota = safeQuota(result.usedBeforeQuota)
    record.beforeAt = result.balanceBeforeAt ?? result.timestamp
    record.legacy = false
  }
  if (safeQuota(result.balanceQuota) !== null) {
    record.afterQuota = result.balanceQuota
    record.usedAfterQuota = safeQuota(result.usedQuota)
    record.checkedAt = result.balanceCheckedAt ?? result.timestamp
  }
  const status = result.outcome ?? result.status
  if ((acceptedStatuses.has(status) && serverConfirmed && record.apiStatus !== "success")
    || !record.apiStatus || (hasPost && !acceptedStatuses.has(record.apiStatus))) {
    record.apiStatus = status
    record.message = result.message ?? ""
  }
  if (safeQuota(result.rewardQuota) !== null) record.reportedRewardQuota = result.rewardQuota
  record.lastCheckStatus = status
  record.lastCheckMessage = result.message ?? ""
  record.updatedAt = result.timestamp
  const merged = [record, ...records.filter((item) => item !== previous && item.key !== key)]
    .sort((a, b) => b.day.localeCompare(a.day) || ((b.updatedAt ?? b.checkedAt ?? 0) - (a.updatedAt ?? a.checkedAt ?? 0)))
  const next = merged.slice(0, 180)
  // 数组附加属性不参与 JSON 序列化；normalizeQuotaRecords 读取后落盘为 site.quotaEvicted。
  next.evictedKeys = merged.slice(180).map((item) => item.key)
  return next
}

export function normalizeQuotaRecords(value, history = [], siteId = "omniai", evictedKeys = []) {
  const tombstones = new Set()
  for (const key of Array.isArray(evictedKeys) ? evictedKeys : []) if (typeof key === "string") tombstones.add(key)
  for (const key of Array.isArray(value?.evictedKeys) ? value.evictedKeys : []) if (typeof key === "string") tombstones.add(key)
  const valid = Array.isArray(value) ? value.filter((record) => record?.account?.id
    && /^\d{4}-\d{2}-\d{2}$/.test(record.day)) : []
  for (const record of valid.slice(180)) tombstones.add(quotaRecordKey(record.account.id, record.day, siteId))
  let records = valid.slice(0, 180).map((record) => ({
    ...record, siteId, key: quotaRecordKey(record.account.id, record.day, siteId),
  }))
  // 旧记录只有请求后余额，绝不把上一天的后值推成今天的前值。
  for (const result of [...history].reverse()) {
    if (!result?.account?.id || !result.day) continue
    const key = quotaRecordKey(result.account.id, result.day, siteId)
    if (records.some((record) => record.key === key)) continue
    // 已被账本上限淘汰的 key 不再从 history 复活成空证据 legacy（保留淘汰事实）。
    if (tombstones.has(key)) continue
    const candidates = history.filter((item) => item.account?.id === result.account.id && item.day === result.day)
    const latest = candidates[0] ?? result
    const accepted = candidates.find((item) => acceptedStatuses.has(item.status ?? item.outcome))
    records = upsertQuotaRecord(records, { ...latest, siteId, posted: false, serverCheckedIn: false }, siteId)
    for (const evicted of records.evictedKeys ?? []) tombstones.add(evicted)
    const record = records.find((item) => item.key === key)
    if (record) {
      record.legacy = true
      record.apiStatus = accepted?.status ?? accepted?.outcome ?? latest.status ?? latest.outcome
      record.message = accepted?.message ?? latest.message ?? ""
      record.afterQuota = safeQuota(latest.balanceQuota)
      record.checkedAt = latest.timestamp
    }
  }
  records.evictedKeys = [...tombstones].slice(-EVICTED_KEY_CAP)
  return records
}

export function shouldReviewBalance(record) {
  if (!record || !acceptedStatuses.has(record.apiStatus)) return false
  const { kind } = quotaEvidence(record)
  return kind !== "increased" && kind !== "confirmed"
}
