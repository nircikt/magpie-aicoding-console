import { test } from "node:test"
import assert from "node:assert/strict"
import { SITES } from "../lib/sites.mjs"
import { dayKey, periodKey, periodStartAt, normalizeSettings, isSiteEnabled, scheduledToday, nextSiteScheduledAt, nextScheduledAt, retryPlan, pruneCompleted, formatQuota, formatQuotaChange, DEFAULT_TIME } from "../lib/state.mjs"

const T = (iso) => Date.parse(iso)
const chatflows = SITES.find((s) => s.id === "chatflows")
const settings = normalizeSettings({ enabled: true, time: "10:01" })

test("dayKey uses Beijing time for midnight-reset sites", () => {
  assert.equal(dayKey(T("2026-11-09T15:59:59Z")), "2026-11-09")
  assert.equal(dayKey(T("2026-11-09T16:00:00Z")), "2026-11-10")
  assert.equal(periodKey(T("2026-11-09T16:00:00Z"), 0), "2026-11-10")
})

test("dayKey and periodStartAt honor 12:00 reset (Chatflows)", () => {
  assert.equal(dayKey(T("2026-12-06T03:59:59Z"), "chatflows"), "2026-12-05")
  assert.equal(dayKey(T("2026-12-06T04:00:00Z"), "chatflows"), "2026-12-06")
  assert.equal(periodStartAt(T("2026-12-06T02:02:00Z"), 12), T("2026-12-05T04:00:00Z"))
  assert.equal(chatflows.resetHour, 12)
})

test("normalizeSettings falls back on invalid values", () => {
  const bad = normalizeSettings({ enabled: "yes", time: "99:99", locale: "xx", siteEnabled: { anyrouter: false }, autoRetry: { delaysMin: [] } })
  assert.equal(bad.enabled, true)
  assert.equal(bad.time, DEFAULT_TIME)
  assert.equal(bad.locale, "zh-CN")
  assert.equal(bad.siteEnabled.anyrouter, false)
  assert.deepEqual(bad.autoRetry.delaysMin, [10, 30, 120])
  assert.equal(normalizeSettings(null).time, DEFAULT_TIME)
})

test("isSiteEnabled respects global and per-site switches", () => {
  assert.equal(isSiteEnabled(settings, "anyrouter"), true)
  assert.equal(isSiteEnabled(normalizeSettings({ enabled: false }), "anyrouter"), false)
  assert.equal(isSiteEnabled(normalizeSettings({ siteEnabled: { anyrouter: false } }), "anyrouter"), false)
  assert.equal(isSiteEnabled(settings, "nope"), false)
})

test("scheduledToday / nextSiteScheduledAt for reset-0 and reset-12", () => {
  const now = T("2026-12-06T02:02:00Z")
  assert.equal(scheduledToday(settings, now, "anyrouter"), T("2026-12-06T02:01:00Z"))
  assert.equal(scheduledToday(settings, now, "chatflows"), T("2026-12-05T04:01:00Z"))
  assert.equal(nextSiteScheduledAt(settings, now, "chatflows"), T("2026-12-06T04:01:00Z"))
})

test("nextScheduledAt picks earliest enabled site and rolls to next day", () => {
  assert.equal(nextScheduledAt(settings, T("2026-12-06T02:02:00Z")), T("2026-12-06T04:01:00Z"))
  assert.equal(nextScheduledAt(settings, T("2026-12-06T04:02:00Z")), T("2026-12-07T02:01:00Z"))
  assert.equal(nextScheduledAt(settings, T("2026-12-06T01:55:00Z")), T("2026-12-06T02:01:00Z"))
})

test("single-site 00:10 schedule rolls across Beijing midnight", () => {
  const single = normalizeSettings({ time: "00:10" })
  assert.equal(nextScheduledAt(single, T("2026-11-09T15:59:00Z"), "anyrouter"), T("2026-11-09T16:10:00Z"))
  assert.equal(nextScheduledAt(single, T("2026-11-09T16:10:00Z"), "anyrouter"), T("2026-11-10T16:10:00Z"))
})

test("retryPlan backs off 10/30/120 minutes within the same period", () => {
  const ts = T("2026-12-06T02:02:00Z")
  const retryable = { retryable: true }
  const first = retryPlan(null, retryable, ts, "anyrouter")
  assert.deepEqual(first, { day: "2026-12-06", attempt: 1, at: ts + 10 * 60_000 })
  const second = retryPlan(first, retryable, ts, "anyrouter")
  assert.deepEqual(second, { day: "2026-12-06", attempt: 2, at: ts + 30 * 60_000 })
  const third = retryPlan(second, retryable, ts, "anyrouter")
  assert.deepEqual(third, { day: "2026-12-06", attempt: 3, at: ts + 120 * 60_000 })
  const fourth = retryPlan(third, retryable, ts, "anyrouter")
  assert.equal(fourth.at, ts + 120 * 60_000)
  assert.equal(retryPlan(null, { retryable: false }, ts), null)
})

test("pruneCompleted drops entries older than 7 days", () => {
  const now = T("2026-12-06T02:02:00Z")
  const kept = pruneCompleted({ a: "2026-12-05", b: "2026-11-01", c: "2026-11-30" }, now)
  assert.deepEqual(Object.keys(kept).sort(), ["a", "c"])
})

test("quota formatting", () => {
  assert.equal(formatQuota(500000), "$1.00")
  assert.equal(formatQuota(0), "$0.00")
  assert.equal(formatQuota(null), "—")
  assert.equal(formatQuotaChange(500000), "+$1.00")
  assert.equal(formatQuotaChange(-500000), "−$1.00")
  assert.equal(formatQuotaChange(0), "$0.00")
})
