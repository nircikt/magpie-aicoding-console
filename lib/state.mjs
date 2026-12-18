// 纯函数状态机：北京时间日切、12:00 重置周期、设置校验、调度与重试退避。
// 从站点自动签到项目移植，去掉 chrome.storage/alarms 依赖。
import { SITES, SITE_BY_ID, DEFAULT_SITE_ID, isSiteUrl } from "./sites.mjs"

export { SITES, DEFAULT_SITE_ID, isSiteUrl }
export const TIME_ZONE = "Asia/Shanghai"
export const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const UTC_OFFSET_HOURS = 8
export const RETRY_DELAYS = Object.freeze([10, 30, 120])
export const BALANCE_REVIEW_DELAYS = Object.freeze([5, 30, 120])
export const DEFAULT_TIME = "00:10"
export const LOCALES = Object.freeze(["zh-CN", "zh-TW", "en"])

export const DEFAULT_SITE_ENABLED = Object.freeze(Object.fromEntries(SITES.map((s) => [s.id, true])))

export function defaultSettings() {
  return {
    enabled: true,
    time: DEFAULT_TIME,
    locale: "zh-CN",
    siteEnabled: { ...DEFAULT_SITE_ENABLED },
    autoRetry: { delaysMin: [...RETRY_DELAYS] },
    balanceReview: { delaysMin: [...BALANCE_REVIEW_DELAYS] },
  }
}

function safeReset(resetHour) {
  return Number.isInteger(resetHour) && resetHour >= 0 && resetHour < 24 ? resetHour : 0
}

export function periodKey(timestamp = Date.now(), resetHour = 0) {
  const safe = safeReset(resetHour)
  return new Date(timestamp + (UTC_OFFSET_HOURS - safe) * HOUR_MS).toISOString().slice(0, 10)
}

export function dayKey(timestamp = Date.now(), siteId) {
  const site = typeof siteId === "string" ? (Object.hasOwn(SITE_BY_ID, siteId) ? SITE_BY_ID[siteId] : null) : siteId
  const resetHour = site && Number.isInteger(site.resetHour) ? site.resetHour : 0
  return periodKey(timestamp, resetHour)
}

export function periodStartAt(timestamp = Date.now(), resetHour = 0) {
  const safe = safeReset(resetHour)
  const shiftMs = (UTC_OFFSET_HOURS - safe) * HOUR_MS
  const shifted = new Date(timestamp + shiftMs)
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - shiftMs
}

function validDelays(value, fallback) {
  if (!Array.isArray(value) || !value.length) return [...fallback]
  const cleaned = value.filter((n) => Number.isInteger(n) && n > 0 && n <= 1440).slice(0, 6)
  return cleaned.length ? cleaned : [...fallback]
}

export function normalizeSettings(value = {}) {
  const source = value && typeof value === "object" ? value : {}
  const rawSites = source.siteEnabled && typeof source.siteEnabled === "object" ? source.siteEnabled : {}
  const siteEnabled = {}
  for (const site of SITES) {
    siteEnabled[site.id] = typeof rawSites[site.id] === "boolean" ? rawSites[site.id] : true
  }
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : true,
    time: /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(source.time) ? source.time : DEFAULT_TIME,
    locale: LOCALES.includes(source.locale) ? source.locale : "zh-CN",
    siteEnabled,
    autoRetry: { delaysMin: validDelays(source.autoRetry?.delaysMin, RETRY_DELAYS) },
    balanceReview: { delaysMin: validDelays(source.balanceReview?.delaysMin, BALANCE_REVIEW_DELAYS) },
  }
}

export function isSiteEnabled(settings, siteId = DEFAULT_SITE_ID) {
  const normalized = normalizeSettings(settings)
  if (!Object.hasOwn(SITE_BY_ID, siteId)) return false
  return normalized.enabled && normalized.siteEnabled[siteId] !== false
}

export function scheduledToday(settings, timestamp = Date.now(), siteId = DEFAULT_SITE_ID) {
  const site = Object.hasOwn(SITE_BY_ID, siteId) ? SITE_BY_ID[siteId] : SITE_BY_ID[DEFAULT_SITE_ID]
  const [hour, minute] = normalizeSettings(settings).time.split(":").map(Number)
  if (safeReset(site.resetHour) === 0) {
    const date = new Date(timestamp + UTC_OFFSET_HOURS * HOUR_MS)
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour - UTC_OFFSET_HOURS, minute)
  }
  // 非零点重置站点（如 Chatflows 12:00）：若设置的时刻晚于重置时刻则在当日执行，否则在重置后 1 分钟执行。
  const start = periodStartAt(timestamp, site.resetHour)
  const offsetMinutes = hour >= site.resetHour ? (hour - site.resetHour) * 60 + minute : 1
  return start + offsetMinutes * 60_000
}

export function nextSiteScheduledAt(settings, timestamp = Date.now(), siteId = DEFAULT_SITE_ID) {
  const current = scheduledToday(settings, timestamp, siteId)
  return current > timestamp ? current : current + DAY_MS
}

export function nextScheduledAt(settings, timestamp = Date.now(), siteId) {
  if (siteId) return nextSiteScheduledAt(settings, timestamp, siteId)
  const normalized = normalizeSettings(settings)
  if (!normalized.enabled) return nextSiteScheduledAt(normalized, timestamp, DEFAULT_SITE_ID)
  const enabledSites = SITES.filter((site) => normalized.siteEnabled[site.id] !== false)
  if (!enabledSites.length) return null
  return Math.min(...enabledSites.map((site) => nextSiteScheduledAt(normalized, timestamp, site.id)))
}

export function retryPlan(previous, result, timestamp = Date.now(), siteId = DEFAULT_SITE_ID, delaysMin = RETRY_DELAYS, maxAttempts = 5) {
  if (!result?.retryable) return null
  const day = dayKey(timestamp, siteId)
  // 非数字 attempt 归一为 0，避免 NaN 让重试永不触发；超过 maxAttempts 不再排重试。
  const prevAttempt = Number.isFinite(previous?.attempt) ? previous.attempt : 0
  const attempt = previous?.day === day ? prevAttempt + 1 : 1
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 5
  if (attempt > limit) return null
  const delays = validDelays(delaysMin, RETRY_DELAYS)
  const minutes = delays[Math.min(attempt - 1, delays.length - 1)]
  return { day, attempt, at: timestamp + minutes * 60_000 }
}

export function pruneCompleted(completed, timestamp = Date.now(), siteId = DEFAULT_SITE_ID) {
  const cutoff = dayKey(timestamp - 7 * DAY_MS, siteId)
  return Object.fromEntries(Object.entries(completed ?? {}).filter(([, day]) => typeof day === "string" && day >= cutoff))
}

export function formatTime(timestamp, includeDate = false) {
  if (!Number.isFinite(timestamp)) return "—"
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TIME_ZONE,
    ...(includeDate ? { month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(timestamp)
}

export function formatQuota(quota, currency = "USD") {
  if (typeof quota !== "number" || !Number.isFinite(quota)) return "—"
  const amount = quota / 500_000
  if (currency === "CNY") {
    return "¥" + new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount)
}

export function formatQuotaChange(quota, currency = "USD") {
  if (typeof quota !== "number" || !Number.isFinite(quota)) return "—"
  const sign = quota > 0 ? "+" : quota < 0 ? "−" : ""
  return sign + formatQuota(Math.abs(quota), currency)
}
