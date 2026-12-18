// 协议层完整性回归：P0-7/8/9、P1-1/2/3/4/8/9/10/11/20 与 P2 协议项的行为级断言。
// 全部使用纯 mock fetch，绝不向真实站点发请求；断言真实 outcome / 凭据回调次数 / POST 次数。
import { test } from "node:test"
import assert from "node:assert/strict"
import { SITES } from "../lib/sites.mjs"
import { checkAccount, probeBalance } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { blockedByClaim, collectSecrets, sanitizeText, summarize } from "../lib/result.mjs"
import { createTransport, alreadyMessage, isSuccessBody, isExplicitFailure, sleep, parseRetryAfter, RETRY_AFTER_MAX_MS, RETRY_AFTER_MIN_MS } from "../lib/protocols/http.mjs"
import { resetNewapiCookieCache } from "../lib/protocols/newapi.mjs"
import { resetSub2RefreshFlights } from "../lib/protocols/sub2api.mjs"
import { periodStartAt } from "../lib/state.mjs"
import { scriptedFetch, fixedNow, baseAccount, json } from "./helpers.mjs"

const now = fixedNow()
const sleep0 = async () => {}
const site = (id) => SITES.find((s) => s.id === id)
const newapiFixture = { id: "newapi-fixture", name: "New API Fixture", origin: "https://newapi-fixture.example", protocol: "newapi", capability: "supported-server", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self", authKinds: ["bearer", "cookie"], verified: true }
const newapiFixture12 = { ...newapiFixture, id: "newapi-fixture-12", resetHour: 12 }
const bearerFixture = { id: "bearer-fixture", name: "Bearer Fixture", origin: "https://bearer-fixture.example", protocol: "bearer-claim", capability: "supported-server", resetHour: 0, checkinPath: "/api/claim", balancePath: "/api/balance", authKinds: ["bearer"], verified: true }
const noClaim = { claim: () => { throw new Error("claim must not be called") }, get: () => null }
const posts = (record) => record.filter((r) => r.method === "POST").length

// ---------- P0-7 alreadyMessage / 失败体不得判 already ----------
test("P0-7 alreadyMessage: 明天再来 alone is not already; only with checked-in semantics", () => {
  assert.equal(alreadyMessage("签到失败，请明天再来"), false)
  assert.equal(alreadyMessage("名额已用完，请明天再来"), false)
  assert.equal(alreadyMessage("明天再来"), false)
  assert.equal(alreadyMessage("今日已签到，请明天再来"), true)
  assert.equal(alreadyMessage("今天已经领取"), true)
  assert.equal(alreadyMessage("already checked in"), true)
})

test("P0-7 newapi failure body containing 明天再来 is failure, not already/completed", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "签到失败，请明天再来" } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p07a" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "failure")
  assert.notEqual(result.serverCheckedIn, true)
  assert.equal(posts(record), 1)
})

test("P0-7 newapi quota-exhausted 明天再来 is not already", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "名额已用完，请明天再来" } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p07b" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.notEqual(result.outcome, "already")
  assert.notEqual(result.serverCheckedIn, true)
})

test("P0-7 newapi explicit success:false vetoes already even with checked-in wording", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "今日已签到" } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p07c" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "failure")
  assert.notEqual(result.serverCheckedIn, true)
})

test("P0-7 sub2api explicit failure body is not already", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
    { method: "GET", includes: "/api/checkin/status", body: { code: 0, data: { enabled: true, checked_in: false, can_checkin: true, period_key: "2026-12-06", amount: 0.2, history: [] } } },
    { method: "POST", includes: "/api/checkin", body: { success: false, message: "签到失败，请明天再来" } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p07d", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "failure")
  assert.notEqual(result.serverCheckedIn, true)
})

// ---------- P0-8 blockedByClaim / adapter throw ----------
test("P0-8 blockedByClaim: only success is already; pending/unknown are inactive ambiguous unresolved doNotRetry", () => {
  const ok = blockedByClaim({ status: "success" }, "k")
  assert.equal(ok.outcome, "already")
  assert.equal(ok.serverCheckedIn, true)
  for (const status of ["pending", "unknown"]) {
    const r = blockedByClaim({ status }, "k")
    assert.equal(r.outcome, "inactive")
    assert.equal(r.ambiguous, true)
    assert.equal(r.unresolved, true)
    assert.equal(r.doNotRetry, true)
    assert.notEqual(r.serverCheckedIn, true)
  }
  assert.equal(summarize([blockedByClaim({ status: "pending" }, "k")]).outcome, "inactive")
})

test("P0-8 pending claim is never summarized as already/completed via checkAccount pre-check", async () => {
  const claims = createMemoryClaims()
  const account = baseAccount({ id: "p08pre" })
  const day = "2026-12-06"
  claims.claim(`${newapiFixture.id}:${account.id}:${day}`, { siteId: newapiFixture.id, accountId: account.id, day })
  let called = false
  const result = await checkAccount({ account, site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl: async () => { called = true; throw new Error("no") }, now, claims })
  assert.equal(result.outcome, "inactive")
  assert.equal(result.ambiguous, true)
  assert.equal(result.doNotRetry, true)
  assert.notEqual(result.serverCheckedIn, true)
  assert.equal(called, false)
})

test("P0-8 adapter throw closes pending claim as unknown and never completes", async () => {
  const claims = createMemoryClaims()
  const account = { id: "p08throw", siteId: bearerFixture.id, enabled: true, metadata: {} }
  Object.defineProperty(account, "label", { get() { throw new Error("boom") }, enumerable: true })
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/claim", body: { message: "签到成功" } },
  ])
  const result = await checkAccount({ account, site: bearerFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
  assert.equal(result.outcome, "interface_changed")
  assert.equal(result.ambiguous, true)
  assert.equal(result.doNotRetry, true)
  assert.notEqual(result.serverCheckedIn, true)
  assert.equal(claims.get(result.claimKey).status, "unknown")
})

// ---------- P0-9 probeBalance onCredential ----------
test("P0-9 probeBalance persists rotated refresh token via onCredential", async () => {
  const record = []
  let rotated = null, calls = 0
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/auth/refresh", body: { code: 0, data: { access_token: "AT2", refresh_token: "RT2", expires_in: 3600 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
  ], { record })
  const result = await probeBalance({ account: baseAccount({ id: "p09", siteId: "omniai" }), site: site("omniai"), credential: { kind: "refresh", refreshToken: "RT1" }, fetchImpl, now, onCredential: (c) => { calls++; rotated = c } })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 750000)
  assert.equal(calls, 1)
  assert.equal(rotated.refreshToken, "RT2")
  assert.equal(rotated.accessToken, "AT2")
  assert.equal(posts(record), 1)
})

// ---------- P1-1 relogin observedIncrease / log / startSec ----------
const reloginSite = site("agentrouter")
const reloginCred = { kind: "userPassword", username: "u@x.com", password: "pw" }
test("P1-1 relogin observed increase breaks early, succeeds, one self call", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: false, quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 13500000, used_quota: 0 } } },
    { method: "GET", includes: "/api/log/self", body: { success: true, data: { items: [], total: 0 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p11a", siteId: "agentrouter" }), site: reloginSite, credential: reloginCred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "success")
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.rewardSource, "observed_increase")
  assert.equal(record.filter((r) => r.url.includes("/api/user/self")).length, 1)
})

test("P1-1 relogin log paginates by total until hit on page 2", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: false, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 500, used_quota: 0 } }, once: false },
    { method: "GET", test: /\/api\/log\/self\?p=1&/, body: { success: true, data: { items: [{ content: "other" }], total: 40 } } },
    { method: "GET", test: /\/api\/log\/self\?p=2&/, body: { success: true, data: { items: [{ content: "每日签到 $25.00" }], total: 40 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p11b", siteId: "agentrouter" }), site: reloginSite, credential: reloginCred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "already")
  assert.equal(result.rewardQuota, 12500000)
  assert.equal(result.rewardSource, "log")
  assert.equal(record.filter((r) => r.url.includes("/api/log/self")).length, 2)
})

test("P1-1 relogin accepts array-form log data", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: false, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 500, used_quota: 0 } }, once: false },
    { method: "GET", includes: "/api/log/self", body: { success: true, data: [{ content: "每日签到 $10.00" }] } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p11c", siteId: "agentrouter" }), site: reloginSite, credential: reloginCred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "already")
  assert.equal(result.rewardQuota, 5000000)
  assert.equal(result.rewardSource, "log")
})

test("P1-1 relogin fallback reward only when log hit has no amount, marked fallback", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: false, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 500, used_quota: 0 } }, once: false },
    { method: "GET", includes: "/api/log/self", body: { success: true, data: { items: [{ content: "每日签到成功" }], total: 1 } } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p11d", siteId: "agentrouter" }), site: reloginSite, credential: reloginCred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "already")
  assert.equal(result.rewardQuota, 12500000)
  assert.equal(result.rewardSource, "fallback")
})

test("P1-1/P2 relogin startSec uses site resetHour, not hardcoded Beijing midnight", async () => {
  const record = []
  const fixture12 = { ...reloginSite, id: "agentrouter-12", resetHour: 12 }
  const at = () => Date.parse("2026-12-06T04:02:00Z")
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: true, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 500, used_quota: 0 } }, once: false },
    { method: "GET", includes: "/api/log/self", body: { success: true, data: { items: [], total: 0 } } },
  ], { record })
  await checkAccount({ account: baseAccount({ id: "p11e", siteId: "agentrouter" }), site: fixture12, credential: reloginCred, fetchImpl, now: at, sleep: sleep0, claims: createMemoryClaims() })
  const logCall = record.find((r) => r.url.includes("/api/log/self"))
  const startSec = Number(new URL(logCall.url).searchParams.get("start_timestamp"))
  assert.equal(startSec, Math.floor(periodStartAt(at(), 12) / 1000))
  assert.notEqual(startSec, Math.floor(Date.parse("2026-12-06T00:00:00+08:00") / 1000))
})

// ---------- P1-2 single-flight refresh ----------
test("P1-2 concurrent sub2api refresh posts once and both succeed", async () => {
  resetSub2RefreshFlights()
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/auth/refresh", body: { code: 0, data: { access_token: "AT2", refresh_token: "RT2", expires_in: 3600 } }, delay: 10 },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } }, once: false },
  ], { record })
  const account = baseAccount({ id: "p12sf", siteId: "omniai" })
  const cred = { kind: "refresh", refreshToken: "RT1" }
  const [a, b] = await Promise.all([
    probeBalance({ account, site: site("omniai"), credential: cred, fetchImpl, now }),
    probeBalance({ account, site: site("omniai"), credential: cred, fetchImpl, now }),
  ])
  assert.equal(a.outcome, "ready")
  assert.equal(b.outcome, "ready")
  assert.equal(posts(record), 1)
})

test("P1-2 after lock, newer stored credential is adopted without a refresh POST", async () => {
  resetSub2RefreshFlights()
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "p12adopt", siteId: "omniai" }), site: site("omniai"),
    credential: { kind: "refresh", refreshToken: "RT1" }, fetchImpl, now,
    getCredential: async () => ({ kind: "refresh", refreshToken: "RT-new", accessToken: "AT-new", expiresAt: now() + 3600000 }),
  })
  assert.equal(result.outcome, "ready")
  assert.equal(posts(record), 0)
  assert.equal(record[0].headers.Authorization, "Bearer AT-new")
})

test("P1-2 stale generation is not written back over a newer refresh token", async () => {
  resetSub2RefreshFlights()
  let reads = 0, persisted = 0
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/auth/refresh", body: { code: 0, data: { access_token: "AT2", refresh_token: "RT2", expires_in: 3600 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
  ])
  const result = await probeBalance({
    account: baseAccount({ id: "p12gen", siteId: "omniai" }), site: site("omniai"),
    credential: { kind: "refresh", refreshToken: "RT1" }, fetchImpl, now,
    getCredential: async () => { reads++; return reads === 1 ? { kind: "refresh", refreshToken: "RT1" } : { kind: "refresh", refreshToken: "RT-other", accessToken: "AT-other" } },
    onCredential: () => { persisted++ },
  })
  assert.equal(result.outcome, "ready")
  assert.equal(persisted, 0)
})

// ---------- P1-3 dispatched cancel ----------
test("P1-3 POST dispatched then aborted finishes unknown, never releases", async () => {
  const ctrl = new AbortController()
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (init.method === "POST") {
      record.push({ method: "POST", url: u })
      setTimeout(() => ctrl.abort(), 5).unref?.()
      return new Promise((_, reject) => { init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }) })
    }
    if (u.includes("/api/user/self")) return json(200, { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } })
    if (u.includes("/api/user/checkin?")) return json(200, { success: true, data: { stats: { checked_in_today: false, records: [] } } })
    throw new Error("unexpected " + u)
  }
  const result = await checkAccount({ account: baseAccount({ id: "p13" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, signal: ctrl.signal, now, sleep: sleep0, claims })
  assert.equal(result.outcome, "cancelled")
  assert.equal(result.posted, true)
  assert.equal(result.ambiguous, true)
  assert.equal(result.doNotRetry, true)
  assert.equal(claims.get(result.claimKey).status, "unknown")
  assert.equal(posts(record), 1)
})

test("P1-3 pre-dispatch abort never creates a claim and never fetches", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const claims = createMemoryClaims()
  let called = false
  const result = await checkAccount({ account: baseAccount({ id: "p13pre" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl: async () => { called = true; throw new Error("no") }, signal: ctrl.signal, now, claims })
  assert.equal(result.outcome, "cancelled")
  assert.equal(called, false)
  assert.equal(claims.list().length, 0)
})

// ---------- P1-4 readBalance ownership ----------
test("P1-4 newapi readBalance identity mismatch -> probeBalance account_changed", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "p14a", metadata: { userId: "999" } }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now })
  assert.equal(result.outcome, "account_changed")
  assert.equal(result.account.id, "1")
})

test("P1-4 sub2api readBalance identity mismatch -> probeBalance account_changed", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "p14b", siteId: "omniai", metadata: { userId: "999" } }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now })
  assert.equal(result.outcome, "account_changed")
})

test("P1-4 newapi readBalance identity match -> ready", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 321, used_quota: 12 } } },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "p14c", metadata: { userId: "7" } }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
})

// ---------- P1-8 perks cappedZero ----------
test("P1-8 perks capped with zero reward reports rewardQuota 0, not planned", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
    { method: "GET", includes: "/perks/api/status", body: { checkin: { today: "2026-12-06", amount: 0.5, done: false }, user: { banned: false } } },
    { method: "POST", includes: "/perks/api/checkin", body: { capped: true, amount: 0 } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p18", siteId: "jarvis" }), site: site("jarvis"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "success")
  assert.equal(result.rewardQuota, 0)
  assert.equal(result.posted, false)
})

// ---------- P1-9 redirect ----------
function redirectFetch(location, { method = "GET" } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, redirect: init.redirect })
    if (init.redirect === "manual") return new Response("", { status: 302, headers: { Location: location } })
    const error = new TypeError("fetch failed")
    error.cause = new Error("unexpected redirect")
    throw error
  }
  return { calls, fetchImpl }
}

test("P1-9 GET redirect to login page is login_required, not network_error", async () => {
  const { calls, fetchImpl } = redirectFetch("https://newapi-fixture.example/login")
  const transport = createTransport({ site: newapiFixture, fetchImpl, now })
  const classified = transport.classify(await transport.rawFetch("/api/user/self", "GET"))
  assert.equal(classified.error.outcome, "login_required")
  assert.ok(calls.some((c) => c.redirect === "manual"))
})

test("P1-9 GET redirect elsewhere is interface_changed doNotRetry", async () => {
  const { fetchImpl } = redirectFetch("https://newapi-fixture.example/somewhere")
  const transport = createTransport({ site: newapiFixture, fetchImpl, now })
  const classified = transport.classify(await transport.rawFetch("/api/user/self", "GET"))
  assert.equal(classified.error.outcome, "interface_changed")
  assert.equal(classified.error.doNotRetry, true)
})

test("P1-9 POST redirect is not auto-retried and not network_error", async () => {
  const { calls, fetchImpl } = redirectFetch("https://newapi-fixture.example/login")
  const transport = createTransport({ site: newapiFixture, fetchImpl, now })
  const classified = transport.classify(await transport.rawFetch("/api/user/checkin", "POST", {}, "{}"))
  assert.notEqual(classified.error.outcome, "network_error")
  assert.equal(classified.error.doNotRetry, true)
  assert.equal(calls.filter((c) => c.method === "POST").length, 1)
  assert.equal(calls.some((c) => c.redirect === "manual"), false)
})

// ---------- P1-10 isSuccessBody ----------
test("P1-10 isSuccessBody accepts 0/'0', true/'true'/1/'1' and rejects explicit failure", () => {
  for (const body of [{ code: 0 }, { code: "0" }, { success: true }, { success: "true" }, { success: 1 }, { success: "1" }]) assert.equal(isSuccessBody(body), true, JSON.stringify(body))
  for (const body of [{ success: false }, { success: "false" }, { success: 0 }, { code: 1 }, {}, null]) assert.equal(isSuccessBody(body), false, JSON.stringify(body))
  assert.equal(isExplicitFailure({ success: false }), true)
  assert.equal(isExplicitFailure({ success: true }), false)
})

test("P1-10 sub2api code:'0' POST is success, not failure/ambiguous", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
    { method: "GET", includes: "/api/checkin/status", body: { code: 0, data: { enabled: true, checked_in: false, can_checkin: true, period_key: "2026-12-06", amount: 0.2, history: [] } } },
    { method: "POST", includes: "/api/checkin", body: { code: "0", data: { reward_amount: 0.2 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.7, username: "u" } } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p110a", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "success")
  assert.equal(result.serverCheckedIn, true)
})

test("P1-10 newapi success:'true' POST is success", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: "true", data: { quota_awarded: 100 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 200, used_quota: 0 } } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "p110b" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "success")
})

// ---------- P1-11 probe before claim ----------
test("P1-11 bearer probe only reads balance, never claims or POSTs", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/balance", body: { quota: 500 } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p111a", siteId: bearerFixture.id }), site: bearerFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 500)
  assert.equal(posts(record), 0)
})

test("P1-11 relogin userPassword probe only reads self, never logs in or claims", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 321, used_quota: 12 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p111b", siteId: "agentrouter", metadata: { userId: "7" } }), site: reloginSite, credential: reloginCred, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
  assert.equal(posts(record), 0)
})

test("P1-11 newapi probe returns ready before any claim POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p111c" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
  assert.equal(result.outcome, "ready")
  assert.equal(posts(record), 0)
})

test("P1-11 sub2api probe returns ready before any claim POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p111d", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
  assert.equal(result.outcome, "ready")
  assert.equal(posts(record), 0)
})

// ---------- P1-20 probe error classification ----------
test("P1-20 probeBalance 401 is login_required, not generic inactive", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", status: 401, body: { code: 401, message: "unauthorized" } },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "p120a", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now })
  assert.equal(result.outcome, "login_required")
})

test("P1-20 probeBalance network failure is network_error", async () => {
  const fetchImpl = async () => { throw new TypeError("fetch failed") }
  const result = await probeBalance({ account: baseAccount({ id: "p120b", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now })
  assert.equal(result.outcome, "network_error")
})

test("P1-20 probeBalance HTML challenge is interface_changed", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: "<html><body>gateway</body></html>" },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "p120c", siteId: "omniai" }), site: site("omniai"), credential: { kind: "bearer", value: "AT" }, fetchImpl, now })
  assert.equal(result.outcome, "interface_changed")
})

// ---------- P2 items ----------
test("P2 403 empty JSON is verification_required, not login_required", async () => {
  const fetchImpl = scriptedFetch([{ method: "GET", includes: "/api/user/self", status: 403, body: {} }])
  const transport = createTransport({ site: newapiFixture, fetchImpl, now })
  const classified = transport.classify(await transport.rawFetch("/api/user/self", "GET"))
  assert.equal(classified.error.outcome, "verification_required")
})

test("P2 legacy combined Set-Cookie splits only on comma+space separator", async () => {
  const transport = createTransport({
    site: newapiFixture, now,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true }), headers: { get: (n) => n === "set-cookie" ? "a=1,b=2; Path=/" : null } }),
  })
  const res = await transport.rawFetch("/api/user/self", "GET")
  assert.equal(res.setCookies.length, 1)
  const transport2 = createTransport({
    site: newapiFixture, now,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true }), headers: { get: (n) => n === "set-cookie" ? "a=1; Path=/, b=2; Path=/" : null } }),
  })
  const res2 = await transport2.rawFetch("/api/user/self", "GET")
  assert.equal(res2.setCookies.length, 2)
})

test("P2 collectSecrets recognizes cookie key and sanitizes it", () => {
  const secrets = collectSecrets({ kind: "cookie", cookie: "SECRET_COOKIE_VALUE" }, {})
  assert.ok(secrets.includes("SECRET_COOKIE_VALUE"))
  assert.equal(sanitizeText("leak SECRET_COOKIE_VALUE here", secrets).includes("SECRET_COOKIE_VALUE"), false)
})

test("P2 sleep(ms, signal) is interruptible", async () => {
  const ctrl = new AbortController()
  const started = Date.now()
  const pending = sleep(10000, ctrl.signal)
  setTimeout(() => ctrl.abort(), 10).unref?.()
  await pending
  assert.ok(Date.now() - started < 1000)
})

test("P2 createTransport injects now into resolveConfirmedDay", () => {
  const transport = createTransport({ site: newapiFixture, fetchImpl: async () => { throw new Error("no") }, now })
  const day = transport.resolveConfirmedDay("2026-12-06T02:00:00Z")
  assert.equal(day, "2026-12-06")
})

test("P2 parseRetryAfter handles seconds and HTTP-date with bounds", () => {
  assert.equal(parseRetryAfter("2"), 2000)
  assert.equal(parseRetryAfter("0"), RETRY_AFTER_MIN_MS)
  assert.equal(parseRetryAfter("999999"), RETRY_AFTER_MAX_MS)
  assert.equal(parseRetryAfter("not-a-date"), null)
  assert.equal(parseRetryAfter(null), null)
  const at = Date.parse("2026-12-06T02:02:00Z")
  assert.equal(parseRetryAfter("Wed, 06 Dec 2026 02:02:30 GMT", at), 30000)
})

test("P2 read-only GET retries once per Retry-After; POST never retries", async () => {
  const getRecord = []
  const getFetch = async (url, init = {}) => {
    getRecord.push(init.method)
    if (getRecord.length === 1) return new Response(JSON.stringify({}), { status: 429, headers: { "content-type": "application/json", "Retry-After": "1" } })
    return json(200, { success: true })
  }
  const transport = createTransport({ site: newapiFixture, fetchImpl: getFetch, now, sleep: sleep0 })
  const res = await transport.rawFetch("/api/user/self", "GET")
  assert.equal(res.ok, true)
  assert.equal(getRecord.length, 2)
  const postRecord = []
  const postFetch = async (url, init = {}) => { postRecord.push(init.method); return new Response(JSON.stringify({}), { status: 429, headers: { "content-type": "application/json", "Retry-After": "1" } }) }
  const transport2 = createTransport({ site: newapiFixture, fetchImpl: postFetch, now, sleep: sleep0 })
  const res2 = await transport2.rawFetch("/api/user/checkin", "POST", {}, "{}")
  assert.equal(res2.status, 429)
  assert.equal(postRecord.length, 1)
})

test("P2 newapi cookie mode caches token, no repeat auth/refresh POST", async () => {
  resetNewapiCookieCache()
  const record = []
  const rules = [
    { method: "POST", includes: "/api/user/auth/refresh", body: { success: true, data: { access_token: "AT-cookie", user: { id: 1 } } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } }, once: false },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: true, records: [] }, quota_awarded: 50 } }, once: false },
  ]
  const fetchImpl = scriptedFetch(rules, { record })
  const account = baseAccount({ id: "p2cookie" })
  const cred = { kind: "cookie", value: "session=fixture-cookie" }
  const first = await checkAccount({ account, site: newapiFixture, credential: cred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  const second = await checkAccount({ account, site: newapiFixture, credential: cred, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims(), force: true })
  assert.equal(first.outcome, "already")
  assert.equal(second.outcome, "already")
  assert.equal(record.filter((r) => r.url.includes("/api/user/auth/refresh")).length, 1)
  resetNewapiCookieCache()
})

test("P2 newapi records do not fallback-match local today when confirmedDay differs", async () => {
  const at = () => Date.parse("2026-12-06T04:02:00Z")
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } }, once: false },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [{ checkin_date: "2026-12-06", quota_awarded: 50 }] } } }, headers: { Date: "2026-12-06T03:59:00Z" } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 100 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "p2rec" }), site: newapiFixture12, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now: at, sleep: sleep0, claims: createMemoryClaims() })
  assert.notEqual(result.outcome, "already")
  assert.equal(posts(record), 1)
})