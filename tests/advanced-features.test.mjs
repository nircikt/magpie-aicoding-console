import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { createScheduler } from "../lib/scheduler.mjs"
import { collectIssues } from "../lib/issues.mjs"
import { buildMonthlyReport, reportToCsv } from "../lib/report.mjs"
import { createStore } from "../lib/store.mjs"
import {
  normalizeSettings, scheduledSlotsToday, nextSiteScheduledAt, isDayAllowed, catchUpWindowMs,
} from "../lib/state.mjs"
import { KEY_HEADER } from "../lib/sites.mjs"

const T = (iso) => Date.parse(iso)
const DAY = 86_400_000

function raw(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path)
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let data = ""
      res.on("data", (c) => { data += c })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    r.on("error", reject)
    if (body !== undefined) r.write(body)
    r.end()
  })
}

function memoryStore(settings, accounts, sites) {
  const state = { settings: normalizeSettings(settings), selectedSiteId: "omniai", accounts, sites, events: [] }
  return {
    state,
    read: () => state,
    updateSite(id, fn) { fn(state.sites[id], state); return state.sites[id] },
    appendEvent(event) { state.events.unshift(event) },
  }
}

const siteState = () => ({
  completed: {}, retry: null, accountRetry: {}, balanceReview: null, lastResult: null,
  history: [], quotaRecords: [], autoPeriod: null, autoSlots: [],
})

test("normalizeSettings supports multiple times, weekdays and catch-up window", () => {
  const s = normalizeSettings({ times: ["12:10", "00:10", "00:10", "bad"], days: [2, 4, 4, 99], catchUp: { enabled: false, maxDelayMinutes: 30 } })
  assert.deepEqual(s.times, ["00:10", "12:10"])
  assert.equal(s.time, "00:10")
  assert.deepEqual(s.days, [2, 4])
  assert.deepEqual(s.catchUp, { enabled: false, maxDelayMinutes: 30 })
  assert.equal(catchUpWindowMs(s), 5 * 60_000)
  assert.equal(isDayAllowed(s.days, T("2026-12-07T02:00:00Z")), false) // Beijing Monday, not allowed
  assert.equal(isDayAllowed(s.days, T("2026-12-08T02:00:00Z")), true)  // Beijing Tuesday
  assert.equal(normalizeSettings({ times: ["08:00", "20:00"] }).time, "08:00")
})

test("scheduledSlotsToday and nextSiteScheduledAt honor multiple times and weekdays", () => {
  const s = normalizeSettings({ times: ["00:10", "12:10"], days: [0, 1, 2, 3, 4, 5, 6], catchUp: { enabled: true, maxDelayMinutes: 1440 } })
  const now = T("2026-12-06T02:02:00Z") // Beijing Dec 6 10:02
  const slots = scheduledSlotsToday(s, now, "omniai")
  assert.equal(slots.length, 2)
  assert.equal(nextSiteScheduledAt(s, now, "omniai"), slots[1])
  assert.equal(nextSiteScheduledAt(s, slots[1] + 1000, "omniai"), slots[0] + DAY)
  const weekdays = normalizeSettings({ times: ["00:10"], days: [2] })
  assert.deepEqual(scheduledSlotsToday(weekdays, now, "omniai"), []) // Beijing Sunday
  assert.equal(nextSiteScheduledAt(weekdays, now, "omniai"), T("2026-12-07T16:10:00Z")) // Beijing Tuesday Dec8 00:10
})

test("scheduler runs multiple slots per day and never repeats a completed slot", async () => {
  const t0 = T("2026-12-06T00:00:00Z") // Beijing 08:00
  let clock = t0
  const settings = { times: ["00:10", "12:10"], days: [0, 1, 2, 3, 4, 5, 6], catchUp: { enabled: true, maxDelayMinutes: 1440 } }
  const store = memoryStore(settings, [{ id: "a1", siteId: "omniai", enabled: true }], { omniai: siteState() })
  const calls = []
  const scheduler = createScheduler({
    store, now: () => clock, log: () => {},
    runCheckin: async (_id, opts) => { calls.push(opts); return [] },
    runProbe: async () => [],
  })
  clock = T("2026-12-06T02:02:00Z") // Beijing 10:02
  await scheduler.tick()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].accountIds, ["a1"])
  assert.equal(store.state.sites.omniai.autoSlots.length, 1)
  await scheduler.tick()
  assert.equal(calls.length, 1, "same slot must not run twice")
  clock = T("2026-12-06T06:00:00Z") // Beijing 14:00
  await scheduler.tick()
  assert.equal(calls.length, 2, "second slot must run")
  assert.equal(store.state.sites.omniai.autoSlots.length, 2)
  await scheduler.tick()
  assert.equal(calls.length, 2)
})

test("catchUp disabled skips stale slots outside strict window", async () => {
  const settings = { times: ["00:10"], days: [0, 1, 2, 3, 4, 5, 6], catchUp: { enabled: false, maxDelayMinutes: 1440 } }
  const store = memoryStore(settings, [{ id: "a1", siteId: "omniai", enabled: true }], { omniai: siteState() })
  let calls = 0
  const scheduler = createScheduler({
    store, now: () => T("2026-12-06T04:02:00Z"), log: () => {},
    runCheckin: async () => { calls++; return [] },
    runProbe: async () => [],
  })
  await scheduler.tick()
  assert.equal(calls, 0, "strict window must skip 3h-old slot")
})

test("scheduler honors per-account custom schedule and off mode", async () => {
  const settings = { times: ["00:10"], days: [0, 1, 2, 3, 4, 5, 6], catchUp: { enabled: true, maxDelayMinutes: 1440 } }
  const accounts = [
    { id: "inherit", siteId: "omniai", enabled: true },
    { id: "custom", siteId: "omniai", enabled: true, schedule: { mode: "custom", times: ["12:10"], days: [0, 1, 2, 3, 4, 5, 6] } },
    { id: "off", siteId: "omniai", enabled: true, schedule: { mode: "off" } },
  ]
  const store = memoryStore(settings, accounts, { omniai: siteState() })
  const calls = []
  let clock = T("2026-12-06T02:02:00Z")
  const scheduler = createScheduler({
    store, now: () => clock, log: () => {},
    runCheckin: async (_id, opts) => { calls.push(opts.accountIds); return [] },
    runProbe: async () => [],
  })
  await scheduler.tick()
  assert.deepEqual(calls, [["inherit"]])
  calls.length = 0
  clock = T("2026-12-06T06:00:00Z")
  await scheduler.tick()
  assert.deepEqual(calls, [["custom"]], "custom account runs at its own time; off account never runs")
})

test("collectIssues flags auth failures and session expiry, clears recovered accounts", () => {
  const now = T("2026-12-06T04:00:00Z")
  const state = {
    accounts: [
      { id: "a1", siteId: "omniai", label: "甲", enabled: true },
      { id: "a2", siteId: "xingchi", label: "乙", enabled: true },
      { id: "a3", siteId: "chatflows", label: "丙", enabled: true },
    ],
    sites: {
      omniai: { history: [{ accountId: "a1", outcome: "login_required", message: "token invalid sk-SECRET", timestamp: now - 1000 }] },
      xingchi: { history: [{ accountId: "a2", outcome: "success", message: "ok", timestamp: now - 1000 }] },
      chatflows: { history: [{ accountId: "a3", outcome: "captcha", message: "Turnstile", timestamp: now - 1000 }] },
    },
    events: [{ type: "checkin.retry_exhausted", accountId: "a1" }],
  }
  const creds = {
    a1: { kind: "bearer", value: "SK", expiresAt: now - 1000 },
    a2: { kind: "refresh", refreshToken: "RT", expiresAt: now - 1000 }, // refresh kind auto-renews, no expiry issue
    a3: { kind: "cookie", value: "CK", expiresAt: now + 3 * DAY },
  }
  const issues = collectIssues(state, { now, credentialOf: (id) => creds[id] ?? null })
  assert.equal(issues.counts.high >= 2, true, "auth failure and expired session are high severity")
  assert.equal(issues.issues.some((i) => i.kind === "session_expiring" && i.daysLeft === 3), true)
  assert.equal(issues.issues.some((i) => i.accountId === "a2"), false, "recovered refresh account has no issue")
  assert.equal(JSON.stringify(issues).includes("sk-SECRET"), false, "no secret in issue payload")
})

test("buildMonthlyReport counts ledger-confirmed rewards only, separates reported rewards and exports CSV", () => {
  const now = T("2026-12-24T04:00:00Z")
  const day = "2026-12-20"
  const state = {
    accounts: [{ id: "a1", siteId: "omniai", label: "甲" }, { id: "a2", siteId: "xingchi", label: "乙" }],
    sites: {
      omniai: {
        history: [
          { accountId: "a1", day, outcome: "success", timestamp: now },
          { accountId: "a1", day, outcome: "already", timestamp: now - 1000 },
        ],
        quotaRecords: [{
          day, account: { id: "a1" }, localAccountId: "a1", apiStatus: "success", serverCheckedIn: true,
          beforeQuota: 1_000_000, afterQuota: 1_250_000, usedBeforeQuota: 0, usedAfterQuota: 0,
        }],
      },
      xingchi: {
        history: [{ accountId: "a2", day, outcome: "success", timestamp: now }],
        quotaRecords: [{
          day, account: { id: "a2" }, localAccountId: "a2", apiStatus: "success", serverCheckedIn: true,
          beforeQuota: 1_000_000, afterQuota: null, reportedRewardQuota: 500_000,
        }],
      },
    },
  }
  const report = buildMonthlyReport(state, "2026-12", { now })
  assert.equal(report.byDay.length, 31)
  assert.equal(report.totals.confirmedQuota, 250_000, "only ledger-confirmed increase is counted")
  assert.equal(report.totals.reportedQuota, 500_000, "site-reported reward without ledger evidence is separate")
  assert.equal(report.totals.successCount, 2)
  assert.equal(report.totals.alreadyCount, 1)
  assert.equal(report.bySite.find((s) => s.siteId === "omniai").confirmedQuota, 250_000)
  assert.equal(report.byAccount.find((a) => a.accountId === "a2").reportedQuota, 500_000)
  const csv = reportToCsv(report)
  assert.equal(csv.startsWith("\uFEFFmonth,confirmed_quota"), true)
  assert.match(csv, /"2026-12-20","250000","0\.5"/)
})

test("server exposes issues, monthly report CSV, per-account schedule and relogin action", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-advanced-"))
  const calls = { cdp: 0, launch: 0, takeover: 0 }
  const service = await startService({
    port: 0, configDir: dir, enableScheduler: false,
    openImpl: async () => ({ opened: true, method: "stub-open" }),
    openInCdpImpl: async () => { calls.cdp++; return null },
    launchBrowserImpl: async () => { calls.launch++; return { ok: true, stub: true } },
    takeoverImpl: async () => { calls.takeover++; return { status: "stub" } },
    persistCookiesImpl: async () => ({ ok: false, persisted: 0 }),
  })
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  const headers = { [KEY_HEADER]: key, "content-type": "application/json" }

  const created = await raw(base, "/api/accounts", {
    method: "POST", headers,
    body: JSON.stringify({ id: "acc-1", siteId: "omniai", label: "甲", credential: { kind: "bearer", value: "token-123456" } }),
  })
  assert.equal(created.status, 200)

  const patched = await raw(base, "/api/accounts/acc-1", {
    method: "PATCH", headers,
    body: JSON.stringify({ schedule: { mode: "custom", times: ["12:10"], days: [1, 2, 3] }, retryDelaysMin: [5, 15] }),
  })
  assert.equal(patched.status, 200)
  const patchedAccount = JSON.parse(patched.body).account
  assert.equal(patchedAccount.schedule.mode, "custom")
  assert.deepEqual(patchedAccount.schedule.times, ["12:10"])
  assert.deepEqual(patchedAccount.retryDelaysMin, [5, 15])

  const settings = await raw(base, "/api/settings", {
    method: "PATCH", headers,
    body: JSON.stringify({ times: ["00:10", "12:10"], days: [0, 1, 2, 3, 4, 5, 6], catchUp: { enabled: false, maxDelayMinutes: 60 } }),
  })
  assert.equal(settings.status, 200)
  const body = JSON.parse(settings.body).settings
  assert.deepEqual(body.times, ["00:10", "12:10"])
  assert.equal(body.catchUp.enabled, false)

  const issues = await raw(base, "/api/issues", { headers })
  assert.equal(issues.status, 200)
  assert.equal(JSON.parse(issues.body).issues.length, 0)

  const report = await raw(base, "/api/report?month=2026-12", { headers })
  assert.equal(report.status, 200)
  assert.equal(JSON.parse(report.body).month, "2026-12")
  const csv = await raw(base, "/api/report?month=2026-12&format=csv", { headers })
  assert.equal(csv.status, 200)
  assert.match(csv.headers["content-type"], /text\/csv/)
  assert.equal(csv.body.startsWith("\uFEFFmonth,"), true)

  const relogin = await raw(base, "/api/accounts/relogin", { method: "POST", headers, body: JSON.stringify({ accountId: "acc-1" }) })
  assert.equal(relogin.status, 200)
  const reloginBody = JSON.parse(relogin.body)
  assert.equal(reloginBody.accountId, "acc-1")
  assert.equal(reloginBody.opened, true)
  assert.equal(calls.takeover, 1)
  assert.equal(calls.launch, 1)
  assert.equal(calls.cdp, 2)
})
