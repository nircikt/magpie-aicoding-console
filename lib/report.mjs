// 月度签到与流水核验报表。
// 口径：只把额度账本中「余额/积分流水确有增长且上游确认签到成功」的额度计入 confirmedQuota；
// 站点回报但无流水证据的奖励单列 reportedQuota，不混进确认收益。
import { SITES, SITE_BY_ID } from "./sites.mjs"
import { periodKey } from "./state.mjs"
import { quotaEvidence } from "./quota-ledger.mjs"

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const SUCCESS_OUTCOMES = new Set(["success", "ok"])
const ALREADY_OUTCOMES = new Set(["already"])
const QUOTA_PER_USD = 500_000

const round = (value, digits = 4) => Number(Number(value).toFixed(digits))
const quotaToUsd = (quota) => round(quota / QUOTA_PER_USD, 4)

function daysInMonth(month) {
  const [year, mon] = month.split("-").map(Number)
  return new Date(Date.UTC(year, mon, 0)).getUTCDate()
}

export function currentMonth(now = Date.now()) {
  return periodKey(now, 0).slice(0, 7)
}

export function buildMonthlyReport(state, month = currentMonth(), { now = Date.now() } = {}) {
  const target = MONTH_RE.test(String(month)) ? String(month) : currentMonth(now)
  const accounts = new Map((Array.isArray(state?.accounts) ? state.accounts : []).map((a) => [a.id, a]))
  const days = daysInMonth(target)
  const byDay = Array.from({ length: days }, (_, i) => ({
    day: `${target}-${String(i + 1).padStart(2, "0")}`,
    confirmedQuota: 0, reportedQuota: 0, successCount: 0, alreadyCount: 0, failureCount: 0,
  }))
  const dayIndex = new Map(byDay.map((d, i) => [d.day, i]))
  const siteMap = new Map()
  const accountMap = new Map()
  const quotaKey = (siteId, accountId) => `${siteId}:${accountId}`

  const ensureSite = (siteId) => {
    let entry = siteMap.get(siteId)
    if (!entry) {
      entry = { siteId, name: SITE_BY_ID[siteId]?.name || siteId, confirmedQuota: 0, reportedQuota: 0, successCount: 0, alreadyCount: 0, failureCount: 0 }
      siteMap.set(siteId, entry)
    }
    return entry
  }
  const ensureAccount = (siteId, accountId) => {
    const key = quotaKey(siteId, accountId)
    let entry = accountMap.get(key)
    if (!entry) {
      const account = accounts.get(accountId)
      entry = {
        accountId, siteId, label: account?.label || accountId,
        confirmedQuota: 0, reportedQuota: 0, successCount: 0, alreadyCount: 0, failureCount: 0,
      }
      accountMap.set(key, entry)
    }
    return entry
  }
  const touch = (siteId, accountId, day, field, amount = 1) => {
    const idx = dayIndex.get(day)
    if (idx === undefined) return
    byDay[idx][field] += amount
    if (field === "successCount" || field === "alreadyCount" || field === "failureCount") {
      ensureSite(siteId)[field] += amount
      ensureAccount(siteId, accountId)[field] += amount
    }
  }

  for (const site of SITES) {
    const siteState = state?.sites?.[site.id] || {}
    for (const item of Array.isArray(siteState.history) ? siteState.history : []) {
      const day = String(item?.day ?? "")
      const idx = dayIndex.get(day)
      if (idx === undefined || !item?.accountId) continue
      const field = SUCCESS_OUTCOMES.has(item.outcome) ? "successCount"
        : ALREADY_OUTCOMES.has(item.outcome) ? "alreadyCount" : "failureCount"
      touch(site.id, item.accountId, day, field)
    }
    for (const record of Array.isArray(siteState.quotaRecords) ? siteState.quotaRecords : []) {
      const day = String(record?.day ?? "")
      const idx = dayIndex.get(day)
      if (idx === undefined) continue
      const accountId = String(record.localAccountId || record.account?.id || "")
      if (!accountId || !accounts.has(accountId)) continue
      const evidence = quotaEvidence(record)
      const confirmed = evidence.kind === "increased" && record.apiStatus === "success"
        ? (evidence.creditChangeQuota ?? evidence.balanceChangeQuota)
        : null
      if (Number.isFinite(confirmed) && confirmed > 0) {
        byDay[idx].confirmedQuota += confirmed
        ensureSite(site.id).confirmedQuota += confirmed
        ensureAccount(site.id, accountId).confirmedQuota += confirmed
      } else if (Number.isFinite(record.reportedRewardQuota) && record.reportedRewardQuota > 0 && record.serverCheckedIn === true) {
        byDay[idx].reportedQuota += record.reportedRewardQuota
        ensureSite(site.id).reportedQuota += record.reportedRewardQuota
        ensureAccount(site.id, accountId).reportedQuota += record.reportedRewardQuota
      }
    }
  }

  const totals = {
    confirmedQuota: 0, reportedQuota: 0, successCount: 0, alreadyCount: 0, failureCount: 0,
    activeDays: 0, sitesActive: 0, accountsActive: 0, unconfirmedSuccess: 0,
  }
  for (const entry of byDay) {
    totals.confirmedQuota += entry.confirmedQuota
    totals.reportedQuota += entry.reportedQuota
    totals.successCount += entry.successCount
    totals.alreadyCount += entry.alreadyCount
    totals.failureCount += entry.failureCount
    if (entry.successCount || entry.alreadyCount || entry.confirmedQuota || entry.reportedQuota) totals.activeDays++
  }
  const activeAccounts = new Set()
  for (const entry of accountMap.values()) {
    if (entry.successCount || entry.alreadyCount || entry.confirmedQuota || entry.reportedQuota) activeAccounts.add(quotaKey(entry.siteId, entry.accountId))
  }
  totals.sitesActive = [...siteMap.values()].filter((s) => s.successCount || s.alreadyCount || s.confirmedQuota || s.reportedQuota).length
  totals.accountsActive = activeAccounts.size
  const decided = totals.successCount + totals.failureCount
  totals.successRate = decided > 0 ? round(totals.successCount / decided * 100, 1) : null
  for (const entry of accountMap.values()) {
    if (entry.successCount && !entry.confirmedQuota && !entry.reportedQuota) totals.unconfirmedSuccess += entry.successCount
  }

  const roundRow = (row) => ({
    ...row,
    confirmedQuota: round(row.confirmedQuota),
    confirmedUsd: quotaToUsd(row.confirmedQuota),
    reportedQuota: round(row.reportedQuota),
    reportedUsd: quotaToUsd(row.reportedQuota),
  })
  return {
    month: target,
    generatedAt: now,
    currency: "USD",
    totals: { ...roundRow(totals), confirmedQuota: round(totals.confirmedQuota), reportedQuota: round(totals.reportedQuota) },
    byDay: byDay.map(roundRow),
    bySite: [...siteMap.values()].map(roundRow).sort((a, b) => b.confirmedQuota - a.confirmedQuota || a.siteId.localeCompare(b.siteId)),
    byAccount: [...accountMap.values()].map(roundRow).sort((a, b) => b.confirmedQuota - a.confirmedQuota || a.label.localeCompare(b.label)),
  }
}

const csvCell = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`

export function reportToCsv(report) {
  const lines = [
    ["month", "confirmed_quota", "confirmed_usd", "reported_quota", "reported_usd", "success_count", "already_count", "failure_count"].join(","),
    ...report.byDay.map((r) => [
      r.day, r.confirmedQuota, r.confirmedUsd, r.reportedQuota, r.reportedUsd, r.successCount, r.alreadyCount, r.failureCount,
    ].map(csvCell).join(",")),
    "",
    ["site_id", "site_name", "confirmed_quota", "confirmed_usd", "reported_quota", "success_count", "already_count", "failure_count"].join(","),
    ...report.bySite.map((r) => [
      r.siteId, r.name, r.confirmedQuota, r.confirmedUsd, r.reportedQuota, r.successCount, r.alreadyCount, r.failureCount,
    ].map(csvCell).join(",")),
    "",
    ["account_id", "site_id", "label", "confirmed_quota", "confirmed_usd", "reported_quota", "success_count", "already_count", "failure_count"].join(","),
    ...report.byAccount.map((r) => [
      r.accountId, r.siteId, r.label, r.confirmedQuota, r.confirmedUsd, r.reportedQuota, r.successCount, r.alreadyCount, r.failureCount,
    ].map(csvCell).join(",")),
  ]
  return "\uFEFF" + lines.join("\r\n") + "\r\n"
}
