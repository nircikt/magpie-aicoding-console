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

test("P2 newapi cookie mode uses Cookie directly and never calls auth/refresh when self succeeds", async () => {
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
  assert.equal(record.filter((r) => r.url.includes("/api/user/auth/refresh")).length, 0)
  assert.equal(record.filter((r) => r.method === "GET" && r.url.includes("/api/user/self")).length, 2)
  assert.equal(record[0].url, "https://newapi-fixture.example/api/user/self")
  assert.equal(record[0].headers.Cookie, "session=fixture-cookie")
  assert.equal(record[0].headers.Authorization, undefined)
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

test("P3 cookie direct fails 401 -> refresh with same-site Origin -> bearer self; never trusts a cross-site Origin", async () => {
  resetNewapiCookieCache()
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
    { method: "POST", includes: "/api/user/auth/refresh", body: { success: true, data: { access_token: "AT-after-refresh", user: { id: 7 } } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 120, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: true, records: [] } } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "p3direct", metadata: { userId: "7" } }),
    site: newapiFixture,
    credential: { kind: "cookie", value: "session=fixture-direct-cookie" },
    fetchImpl, now, sleep: sleep0, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "already")
  const refresh = record.find((r) => r.url.includes("/api/user/auth/refresh"))
  assert.ok(refresh)
  assert.equal(refresh.headers.Origin, newapiFixture.origin)
  assert.equal(refresh.headers.Referer, `${newapiFixture.origin}/`)
  assert.equal(refresh.headers.Cookie, "session=fixture-direct-cookie")
  assert.equal(record.filter((r) => r.url.includes("/api/user/self")).length, 2)
  assert.equal(record[2].headers.Authorization, "Bearer AT-after-refresh")
  assert.equal(record.filter((r) => r.method === "POST" && r.url.includes("/api/user/checkin")).length, 0)
  resetNewapiCookieCache()
})

test("P3 self.checkin_enabled=false short-circuits before status GET, claim and POST", async () => {
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, quota: 100, used_quota: 0, checkin_enabled: false } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "p3disabled" }), site: newapiFixture,
    credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims,
  })
  assert.equal(result.outcome, "disabled")
  assert.equal(record.length, 1)
  assert.equal(posts(record), 0)
  assert.equal(claims.list().length, 0)
})

test("P3 status success:false is not treated as unchecked and never proceeds to claim POST", async () => {
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: false, message: "状态查询失败" } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "p3statusfail" }), site: newapiFixture,
    credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: sleep0, claims,
  })
  assert.equal(result.outcome, "failure")
  assert.equal(posts(record), 0)
  assert.equal(claims.list().length, 0)
})

test("P3 ChatAnywhere balance 401 is login_required, not inactive", async () => {
  const site = SITES.find((s) => s.id === "chatanywhere")
  const record = []
  const result = await probeBalance({
    account: baseAccount({ id: "ca401", siteId: "chatanywhere" }), site,
    credential: { kind: "bearer", value: "FIXTURE-CA-TOKEN" },
    fetchImpl: scriptedFetch([{ method: "POST", includes: "/api/console/overview", status: 401, body: { code: 40100, message: "请先登录或登录已失效", data: null } }], { record }),
    now,
  })
  assert.equal(result.outcome, "login_required")
  assert.equal(record.length, 1)
  assert.equal(record[0].url, "https://chatanywhere.tech/api/console/overview")
  assert.equal(record[0].method, "POST")
})

// ---------- P4 站点协议回归：AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI 的 New API 与 ChatAnywhere Bearer 额度 ----------
const newapiSiteIds = ["anyrouter", "openastra", "apicn", "freegg", "taotao"]
const checkinSiteIds = ["anyrouter", "openastra"]
const balanceOnlySiteIds = ["apicn", "freegg", "taotao"]
const chatanywhereSite = site("chatanywhere")

// ----- R1: New API Bearer 签到成功 / already / disabled / Turnstile / 401 / 余额回读 -----
test("R1 New API bearer check-in succeeds on AnyRouter/OpenAstra and reads back the refreshed balance", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    const record = []
    const claims = createMemoryClaims()
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 20 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 500 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1500, used_quota: 20 } } },
    ], { record })
    // openastra 额外验证带 "Bearer " 前缀的令牌不会被拼成双 Bearer。
    const credentialValue = id === "openastra" ? "Bearer AR-BEARER-TOKEN" : "AR-BEARER-TOKEN"
    const result = await checkAccount({
      account: baseAccount({ id: `r1-success-${id}`, siteId: id }), site: target,
      credential: { kind: "bearer", value: credentialValue }, fetchImpl, now, sleep: sleep0, claims,
    })
    assert.equal(result.outcome, "success", `${id} outcome`)
    assert.equal(result.posted, true)
    assert.equal(result.serverCheckedIn, true)
    assert.equal(result.rewardQuota, 500)
    assert.equal(result.balanceBeforeQuota, 1000)
    assert.equal(result.balanceQuota, 1500)
    assert.equal(result.usedQuota, 20)
    assert.equal(result.balanceFresh, true)
    assert.equal(result.balanceCheckedAt, now())
    assert.equal(result.account.id, "7")
    assert.equal(record.length, 4, `${id} request count`)
    assert.equal(record[0].method, "GET")
    assert.equal(record[0].url, `${target.origin}/api/user/self`)
    assert.equal(record[0].headers.Authorization, "Bearer AR-BEARER-TOKEN")
    assert.equal(record[1].method, "GET")
    assert.equal(record[1].url, `${target.origin}/api/user/checkin?month=2026-12`)
    assert.equal(record[1].headers.Authorization, "Bearer AR-BEARER-TOKEN")
    assert.equal(record[2].method, "POST")
    assert.equal(record[2].url, `${target.origin}/api/user/checkin`)
    assert.equal(record[2].headers.Authorization, "Bearer AR-BEARER-TOKEN")
    assert.equal(record[2].headers["Content-Type"], "application/json")
    assert.equal(record[2].body, "{}")
    assert.equal(record[3].method, "GET")
    assert.equal(record[3].url, `${target.origin}/api/user/self`)
    assert.equal(record[3].headers.Authorization, "Bearer AR-BEARER-TOKEN")
    assert.equal(posts(record), 1)
    assert.equal(claims.get(result.claimKey).status, "success")
  }
})

test("R1 New API bearer already state reads today's reward and never POSTs", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    const record = []
    const claims = createMemoryClaims()
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1500, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [{ checkin_date: "2026-12-06", quota_awarded: 500 }] } } } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: `r1-already-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
    assert.equal(result.outcome, "already")
    assert.equal(result.serverCheckedIn, true)
    assert.equal(result.posted, undefined)
    assert.equal(result.rewardQuota, 500)
    assert.equal(result.balanceQuota, 1500)
    assert.equal(result.day, "2026-12-06")
    assert.equal(record.length, 2)
    assert.equal(posts(record), 0)
    assert.equal(record.some((r) => r.url.includes("/api/user/checkin") && r.method === "POST"), false)
    assert.equal(claims.list().length, 0)
  }
})

test("R1 New API bearer POST CHECKIN_ALREADY_CLAIMED 409 is already, not failure, and refreshes balance", async () => {
  const id = "anyrouter"
  const target = site(id)
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", status: 409, body: { code: "CHECKIN_ALREADY_CLAIMED", message: "今日已签到" } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1500, used_quota: 0 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "r1-already409", siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
  assert.equal(result.outcome, "already")
  assert.equal(result.posted, true)
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.httpStatus, 409)
  assert.equal(result.message, "今日已签到")
  assert.equal(result.balanceQuota, 1500)
  assert.equal(result.balanceFresh, true)
  assert.equal(posts(record), 1)
  assert.equal(record[2].url, `${target.origin}/api/user/checkin`)
  assert.equal(claims.get(result.claimKey).status, "success")
})

test("R1 New API bearer disabled: self.checkin_enabled=false, status enabled=false, and POST disabled all return disabled", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    // (a) self.checkin_enabled=false：只发一次 GET，不读状态、不占位、不发 POST。
    {
      const record = []
      const claims = createMemoryClaims()
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0, checkin_enabled: false } } },
      ], { record })
      const result = await checkAccount({ account: baseAccount({ id: `r1-disabled-self-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
      assert.equal(result.outcome, "disabled")
      assert.equal(result.checkinEnabled, false)
      assert.notEqual(result.serverCheckedIn, true)
      assert.equal(record.length, 1)
      assert.equal(posts(record), 0)
      assert.equal(claims.list().length, 0)
    }
    // (b) 签到状态体明确 enabled:false。
    {
      const record = []
      const claims = createMemoryClaims()
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
        { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { enabled: false } } },
      ], { record })
      const result = await checkAccount({ account: baseAccount({ id: `r1-disabled-status-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
      assert.equal(result.outcome, "disabled")
      assert.equal(record.length, 2)
      assert.equal(posts(record), 0)
      assert.equal(claims.list().length, 0)
    }
  }
  // (c) POST 返回 403 + 签到未开启文案。
  {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", status: 403, body: { success: false, message: "签到功能未开启" } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r1-disabled-post", siteId: "openastra" }), site: site("openastra"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "disabled")
    assert.notEqual(result.serverCheckedIn, true)
    assert.equal(posts(record), 1)
    assert.equal(record[2].url, "https://www.openastra.cloud/api/user/checkin")
  }
})

test("R1 New API bearer Turnstile/verification returns verification_required and never marks checked in", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    // (a) POST 403 空 JSON（Turnstile 闸门）。
    {
      const record = []
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
        { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
        { method: "POST", includes: "/api/user/checkin", status: 403, body: {} },
      ], { record })
      const result = await checkAccount({ account: baseAccount({ id: `r1-verify-403-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "verification_required")
      assert.equal(result.httpStatus, 403)
      assert.equal(result.retryable, true)
      assert.equal(result.posted, false)
      assert.notEqual(result.serverCheckedIn, true)
      assert.match(result.message, /验证/)
      assert.equal(posts(record), 1)
    }
    // (b) POST 200 success:false 且带 Turnstile 文案。
    {
      const record = []
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
        { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
        { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "请完成 Turnstile 人机验证" } },
      ], { record })
      const result = await checkAccount({ account: baseAccount({ id: `r1-verify-turnstile-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "verification_required")
      assert.equal(result.httpStatus, 200)
      assert.equal(result.posted, false)
      assert.notEqual(result.serverCheckedIn, true)
      assert.equal(posts(record), 1)
    }
  }
  // (c) AnyRouter WAF HTML 挑战（acw_sc__v2）在 self 阶段即判 verification_required，而非 login_required/network_error。
  {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 403, body: "<html><body><script>var arg1='acw_sc__v2'</script>challenge</body></html>" },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r1-anyrouter-waf", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "verification_required")
    assert.equal(result.httpStatus, 403)
    assert.equal(result.retryable, true)
    assert.match(result.message, /验证/)
    assert.equal(record.length, 1)
    assert.equal(posts(record), 0)
  }
})

test("R1 New API bearer 401 / auth-expired maps to login_required for self, probe, status and POST", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    // self 401 → checkin login_required
    {
      const record = []
      const fetchImpl = scriptedFetch([{ method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } }], { record })
      const result = await checkAccount({ account: baseAccount({ id: `r1-401-self-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "login_required")
      assert.equal(result.httpStatus, 401)
      assert.equal(result.retryable, true)
      assert.notEqual(result.serverCheckedIn, true)
      assert.equal(record.length, 1)
      assert.equal(posts(record), 0)
    }
    // self 401 → probeBalance login_required
    {
      const record = []
      const fetchImpl = scriptedFetch([{ method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } }], { record })
      const result = await probeBalance({ account: baseAccount({ id: `r1-401-probe-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now })
      assert.equal(result.outcome, "login_required")
      assert.equal(result.httpStatus, 401)
      assert.equal(posts(record), 0)
    }
  }
  // 403 + 鉴权文案是 login_required，而不是 verification_required。
  {
    const fetchImpl = scriptedFetch([{ method: "GET", includes: "/api/user/self", status: 403, body: { success: false, message: "未登录" } }])
    const result = await checkAccount({ account: baseAccount({ id: "r1-403-auth", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "login_required")
    assert.equal(result.httpStatus, 403)
  }
  // POST 401 → login_required，posted:false，绝不标记已签到。
  {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", status: 401, body: { success: false, message: "Unauthorized" } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r1-401-post", siteId: "openastra" }), site: site("openastra"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "login_required")
    assert.equal(result.httpStatus, 401)
    assert.equal(result.posted, false)
    assert.notEqual(result.serverCheckedIn, true)
    assert.equal(posts(record), 1)
  }
})

test("R1 New API bearer balance readback retries until credit lands, and never reports stale balance as fresh", async () => {
  // (a) 延迟到账：第一次回读未变，第二次回读增加。
  {
    const record = []
    const sleeps = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 500 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1500, used_quota: 0 } } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r1-readback-retry", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: async (ms) => { sleeps.push(ms) }, claims: createMemoryClaims() })
    assert.equal(result.outcome, "success")
    assert.equal(result.balanceQuota, 1500)
    assert.equal(result.balanceFresh, true)
    assert.equal(result.rewardQuota, 500)
    assert.deepEqual(sleeps, [1500])
    assert.equal(record.filter((r) => r.method === "GET" && r.url.endsWith("/api/user/self")).length, 3)
    assert.equal(posts(record), 1)
  }
  // (b) 回读失败（500）：余额停留在基线，balanceFresh=false。
  {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 500 } } },
      { method: "GET", includes: "/api/user/self", status: 500, body: { success: false, message: "server error" } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r1-readback-fail", siteId: "openastra" }), site: site("openastra"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "success")
    assert.equal(result.balanceFresh, false)
    assert.equal(result.balanceQuota, 1000)
    assert.equal(result.rewardQuota, 500)
    assert.equal(posts(record), 1)
  }
  // (c) 回读返回另一个账号 id：忽略，不把他人的余额记到本账号。
  {
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 500 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 999, username: "other", quota: 9999, used_quota: 0 } } },
    ])
    const result = await checkAccount({ account: baseAccount({ id: "r1-readback-other", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "success")
    assert.equal(result.balanceFresh, false)
    assert.equal(result.balanceQuota, 1000)
    assert.equal(result.account.id, "7")
  }
})

// ----- R2: New API Cookie 直连 / 换票 / Set-Cookie 轮换 / 409 AUTH_REFRESH_RACE / 登录失效 -----
test("R2 New API cookie direct: self succeeds with Cookie only, no refresh POST, check-in already", async () => {
  for (const id of checkinSiteIds) {
    resetNewapiCookieCache()
    const target = site(id)
    const record = []
    const cookie = `session=direct-cookie-${id}`
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 800, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [], quota_awarded: 50 } } } },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: `r2-direct-${id}`, siteId: id }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "already")
      assert.equal(result.rewardQuota, 50)
      assert.equal(result.balanceQuota, 800)
      assert.equal(record.length, 2)
      assert.equal(record[0].url, `${target.origin}/api/user/self`)
      assert.equal(record[0].headers.Cookie, cookie)
      assert.equal(record[0].headers.Authorization, undefined)
      assert.equal(record[1].headers.Cookie, cookie)
      assert.equal(record[1].headers.Authorization, undefined)
      assert.equal(record.some((r) => r.url.includes("/api/user/auth/refresh")), false)
      assert.equal(posts(record), 0)
    } finally { resetNewapiCookieCache() }
  }
})

test("R2 New API cookie direct check-in success posts with Cookie only and reads back balance", async () => {
  resetNewapiCookieCache()
  const target = site("openastra")
  const record = []
  const cookie = "session=direct-success-cookie"
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 5 } } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 300 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1300, used_quota: 5 } } },
  ], { record })
  try {
    const result = await checkAccount({ account: baseAccount({ id: "r2-direct-success", siteId: "openastra" }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "success")
    assert.equal(result.rewardQuota, 300)
    assert.equal(result.balanceBeforeQuota, 1000)
    assert.equal(result.balanceQuota, 1300)
    assert.equal(result.balanceFresh, true)
    assert.equal(result.posted, true)
    assert.equal(record.length, 4)
    assert.deepEqual(record.map((r) => r.method), ["GET", "GET", "POST", "GET"])
    for (const r of record) {
      assert.equal(r.headers.Cookie, cookie)
      assert.equal(r.headers.Authorization, undefined)
    }
    assert.equal(record.some((r) => r.url.includes("/api/user/auth/refresh")), false)
    assert.equal(posts(record), 1)
  } finally { resetNewapiCookieCache() }
})

test("R2 New API cookie exchange: direct 401 -> refresh with same-site Origin/Referer, Set-Cookie rotation is used on later calls", async () => {
  for (const id of checkinSiteIds) {
    resetNewapiCookieCache()
    const target = site(id)
    const record = []
    const original = `session=original-cookie-${id}`
    const rotated = `session=rotated-cookie-${id}`
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", body: { success: true, data: { access_token: "AT-rotated-1", user: { id: 7 } } }, headers: { "set-cookie": `${rotated}; Path=/; HttpOnly; Secure` } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 2000, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 200 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 2200, used_quota: 0 } } },
    ], { record })
    try {
      const account = baseAccount({ id: `r2-exchange-${id}`, siteId: id, metadata: { userId: "7" } })
      const persisted = []
      const result = await checkAccount({ account, site: target, credential: { kind: "cookie", value: original }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims(), onCredential: (c) => persisted.push(c) })
      assert.equal(result.outcome, "success")
      assert.equal(result.rewardQuota, 200)
      assert.equal(result.balanceQuota, 2200)
      assert.equal(result.balanceFresh, true)
      // Set-Cookie 轮换必须写回凭据存储，且写回的是轮换后的新 Cookie，绝不回写旧 Cookie。
      assert.equal(persisted.length, 1, `${id} onCredential calls`)
      assert.equal(persisted[0].kind, "cookie")
      assert.equal(persisted[0].value, rotated)
      assert.equal(persisted.some((c) => c.value === original), false)
      // 结果/消息不得泄漏 Cookie 或换到的 access_token。
      assert.equal(JSON.stringify(result).includes(original), false)
      assert.equal(JSON.stringify(result).includes(rotated), false)
      assert.equal(JSON.stringify(result).includes("AT-rotated-1"), false)
      assert.equal(record.length, 6)
      assert.equal(record[0].method, "GET")
      assert.equal(record[0].url, `${target.origin}/api/user/self`)
      assert.equal(record[0].headers.Cookie, original)
      assert.equal(record[0].headers.Authorization, undefined)
      const refresh = record[1]
      assert.equal(refresh.method, "POST")
      assert.equal(refresh.url, `${target.origin}/api/user/auth/refresh`)
      assert.equal(refresh.headers.Cookie, original)
      assert.equal(refresh.headers.Origin, target.origin)
      assert.equal(refresh.headers.Referer, `${target.origin}/`)
      assert.equal(refresh.headers.Authorization, undefined)
      // 换票后：后续请求带上换票得到的 Bearer，并使用 Set-Cookie 轮换后的新 Cookie，而不是旧 Cookie。
      for (const r of record.slice(2)) {
        assert.equal(r.headers.Cookie, rotated, `${id} rotated cookie on ${r.method} ${r.url}`)
        assert.equal(r.headers.Authorization, "Bearer AT-rotated-1")
        assert.notEqual(r.headers.Cookie, original)
      }
      assert.equal(record[2].method, "GET")
      assert.equal(record[3].method, "GET")
      assert.equal(record[4].method, "POST")
      assert.equal(record[5].method, "GET")
      assert.equal(posts(record), 2)
      assert.equal(record.filter((r) => r.url.includes("/api/user/auth/refresh")).length, 1)

      // 进程内换票缓存：紧随其后的操作直接复用 access_token 与轮换后的 Cookie，不再 POST refresh。
      const secondRecord = []
      const secondPersisted = []
      const secondFetch = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 2200, used_quota: 0 } } },
        { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [] } } } },
      ], { record: secondRecord })
      const second = await checkAccount({ account, site: target, credential: { kind: "cookie", value: original }, fetchImpl: secondFetch, now, sleep: sleep0, claims: createMemoryClaims(), force: true, onCredential: (c) => secondPersisted.push(c) })
      assert.equal(second.outcome, "already")
      assert.equal(secondRecord.length, 2)
      assert.equal(secondRecord.some((r) => r.url.includes("/api/user/auth/refresh")), false)
      assert.equal(secondRecord[0].headers.Authorization, "Bearer AT-rotated-1")
      // 缓存命中时仍携带轮换后的 Cookie（避免 refresh 轮换丢失），而不是旧 Cookie 或空。
      assert.equal(secondRecord[0].headers.Cookie, rotated)
      assert.notEqual(secondRecord[0].headers.Cookie, original)
      assert.equal(secondRecord[1].headers.Cookie, rotated)
      assert.equal(secondPersisted.length, 0)
      assert.equal(posts(secondRecord), 0)
    } finally { resetNewapiCookieCache() }
  }
})

test("R2 New API cookie exchange is triggered by a non-success direct self body too", async () => {
  resetNewapiCookieCache()
  const record = []
  const cookie = "session=direct-soft-fail-cookie"
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: false, message: "请先登录" } },
    { method: "POST", includes: "/api/user/auth/refresh", body: { success: true, data: { access_token: "AT-soft-fail", user: { id: 7 } } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 640, used_quota: 0 } } },
  ], { record })
  try {
    const result = await probeBalance({ account: baseAccount({ id: "r2-soft-fail", siteId: "openastra" }), site: site("openastra"), credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: sleep0 })
    assert.equal(result.outcome, "ready")
    assert.equal(result.balanceQuota, 640)
    assert.equal(record.length, 3)
    assert.equal(record[0].headers.Cookie, cookie)
    assert.equal(record[1].method, "POST")
    assert.equal(record[1].url, "https://www.openastra.cloud/api/user/auth/refresh")
    assert.equal(record[1].headers.Origin, "https://www.openastra.cloud")
    assert.equal(record[2].headers.Authorization, "Bearer AT-soft-fail")
    assert.equal(posts(record), 1)
  } finally { resetNewapiCookieCache() }
})

test("R2 New API cookie 409 AUTH_REFRESH_RACE retries with backoff and succeeds", async () => {
  for (const id of checkinSiteIds) {
    resetNewapiCookieCache()
    const target = site(id)
    const record = []
    const sleeps = []
    const cookie = `session=race-cookie-${id}`
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", status: 409, body: { success: false, code: "AUTH_REFRESH_RACE", message: "refresh race" } },
      { method: "POST", includes: "/api/user/auth/refresh", status: 409, body: { code: "AUTH_REFRESH_RACE" } },
      { method: "POST", includes: "/api/user/auth/refresh", body: { success: true, data: { access_token: "AT-after-race", user: { id: 7 } } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 900, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [] } } } },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: `r2-race-${id}`, siteId: id }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: async (ms) => { sleeps.push(ms) }, claims: createMemoryClaims() })
      assert.equal(result.outcome, "already")
      assert.equal(result.balanceQuota, 900)
      assert.deepEqual(sleeps, [80, 200])
      const refreshes = record.filter((r) => r.url.includes("/api/user/auth/refresh"))
      assert.equal(refreshes.length, 3)
      for (const r of refreshes) {
        assert.equal(r.method, "POST")
        assert.equal(r.headers.Cookie, cookie)
        assert.equal(r.headers.Origin, target.origin)
        assert.equal(r.headers.Referer, `${target.origin}/`)
      }
      assert.equal(record.length, 6)
      assert.equal(record[4].headers.Authorization, "Bearer AT-after-race")
      assert.equal(record[5].headers.Authorization, "Bearer AT-after-race")
      assert.equal(posts(record), 3)
    } finally { resetNewapiCookieCache() }
  }
})

test("R2 New API cookie AUTH_REFRESH_RACE retry is bounded and non-race 409 is not retried", async () => {
  // 连续 4 次 race → 耗尽重试后 login_required，sleep 序列 [80,200,500]。
  {
    resetNewapiCookieCache()
    const record = []
    const sleeps = []
    const race = { method: "POST", includes: "/api/user/auth/refresh", status: 409, body: { code: "AUTH_REFRESH_RACE", message: "race" } }
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      race, { ...race }, { ...race }, { ...race },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: "r2-race-exhaust", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "cookie", value: "session=race-exhaust-cookie" }, fetchImpl, now, sleep: async (ms) => { sleeps.push(ms) }, claims: createMemoryClaims() })
      assert.equal(result.outcome, "login_required")
      assert.equal(result.httpStatus, 409)
      assert.equal(result.retryable, true)
      assert.deepEqual(sleeps, [80, 200, 500])
      assert.equal(record.filter((r) => r.url.includes("/api/user/auth/refresh")).length, 4)
      assert.equal(record.length, 5)
      assert.equal(posts(record), 4)
    } finally { resetNewapiCookieCache() }
  }
  // 非 race 的 409：只尝试一次、不 sleep、直接 login_required。
  {
    resetNewapiCookieCache()
    const record = []
    const sleeps = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", status: 409, body: { code: "AUTH_ORIGIN_FORBIDDEN", message: "forbidden" } },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: "r2-race-other", siteId: "openastra" }), site: site("openastra"), credential: { kind: "cookie", value: "session=other-409-cookie" }, fetchImpl, now, sleep: async (ms) => { sleeps.push(ms) }, claims: createMemoryClaims() })
      assert.equal(result.outcome, "login_required")
      assert.equal(result.httpStatus, 409)
      assert.deepEqual(sleeps, [])
      assert.equal(record.filter((r) => r.url.includes("/api/user/auth/refresh")).length, 1)
      assert.equal(record.length, 2)
    } finally { resetNewapiCookieCache() }
  }
})

test("R2 New API cookie login invalid: refresh 401, refresh auth failure, and missing access_token are login_required", async () => {
  const cases = [
    { name: "refresh-401", refresh: { status: 401, body: { success: false, message: "Unauthorized" } }, httpStatus: 401, retryable: true },
    { name: "refresh-auth-message", refresh: { status: 200, body: { success: false, message: "未登录" } }, httpStatus: 200, retryable: true },
    { name: "refresh-missing-token", refresh: { status: 200, body: { success: true, data: {} } }, httpStatus: 200, retryable: false },
  ]
  for (const item of cases) {
    resetNewapiCookieCache()
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", ...item.refresh },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: `r2-invalid-${item.name}`, siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "cookie", value: `session=invalid-cookie-${item.name}` }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "login_required", item.name)
      assert.equal(result.httpStatus, item.httpStatus, item.name)
      assert.equal(result.retryable, item.retryable, item.name)
      assert.notEqual(result.serverCheckedIn, true)
      assert.equal(record.length, 2, item.name)
      assert.equal(posts(record), 1, item.name)
      assert.equal(record[1].url, "https://anyrouter.top/api/user/auth/refresh", item.name)
    } finally { resetNewapiCookieCache() }
  }
})

test("R2 New API cookie refresh 404 falls back to legacy New-Api-User only when userId is saved", async () => {
  // 有 userId → 旧版 New-Api-User + Cookie 头。
  {
    resetNewapiCookieCache()
    const record = []
    const cookie = "session=legacy-cookie"
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", status: 404, body: { success: false, message: "not found" } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 300, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [] } } } },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: "r2-legacy-ok", siteId: "anyrouter", metadata: { userId: "7" } }), site: site("anyrouter"), credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "already")
      assert.equal(result.balanceQuota, 300)
      assert.equal(record.length, 4)
      assert.equal(record[2].headers["New-Api-User"], "7")
      assert.equal(record[2].headers.Cookie, cookie)
      assert.equal(record[2].headers.Authorization, undefined)
      assert.equal(record[3].headers["New-Api-User"], "7")
      assert.equal(posts(record), 1)
    } finally { resetNewapiCookieCache() }
  }
  // 无 userId → 明确 login_required 要求 X-User-Id，不继续发请求。
  {
    resetNewapiCookieCache()
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: 401, body: { success: false, message: "Unauthorized" } },
      { method: "POST", includes: "/api/user/auth/refresh", status: 404, body: { success: false, message: "not found" } },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: "r2-legacy-missing", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "cookie", value: "session=legacy-missing-cookie" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "login_required")
      assert.equal(result.retryable, false)
      assert.match(result.message, /X-User-Id/)
      assert.equal(record.length, 2)
    } finally { resetNewapiCookieCache() }
  }
})

// ----- R3: balance-only New API 站点（API.CN.COM / FreeGG / 淘淘AI） -----
test("R3 balance-only New API sites (API.CN.COM / FreeGG / 淘淘AI) never POST check-in and stay probe-able", async () => {
  for (const id of balanceOnlySiteIds) {
    const target = site(id)
    // 正常签到编排在任何网络 I/O 之前就被拒绝（scriptedFetch([]) 一旦被调用会直接抛错）。
    for (const credential of [{ kind: "bearer", value: "BO-TOKEN" }, { kind: "cookie", value: `session=bo-${id}` }]) {
      const record = []
      const result = await checkAccount({ account: baseAccount({ id: `r3-${id}`, siteId: id }), site: target, credential, fetchImpl: scriptedFetch([], { record }), now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, "inactive", id)
      assert.equal(result.detail, "balance_only", id)
      assert.equal(result.doNotRetry, true, id)
      assert.equal(result.posted, undefined, id)
      assert.equal(record.length, 0, id)
      assert.equal(posts(record), 0, id)
    }
    // probeBalance：Bearer 只读 GET /api/user/self。
    {
      const record = []
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 9, username: "bo", quota: 4321, used_quota: 12 } } },
      ], { record })
      const result = await probeBalance({ account: baseAccount({ id: `r3-probe-bearer-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "BO-TOKEN" }, fetchImpl, now })
      assert.equal(result.outcome, "ready", id)
      assert.equal(result.balanceQuota, 4321, id)
      assert.equal(result.usedQuota, 12, id)
      assert.equal(result.balanceFresh, true, id)
      assert.equal(record.length, 1, id)
      assert.equal(record[0].method, "GET", id)
      assert.equal(record[0].url, `${target.origin}/api/user/self`, id)
      assert.equal(record[0].headers.Authorization, "Bearer BO-TOKEN", id)
      assert.equal(posts(record), 0, id)
    }
    // probeBalance：Cookie 直连，同样零 POST（不换票、不签到）。
    {
      resetNewapiCookieCache()
      const record = []
      const cookie = `session=bo-probe-${id}`
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 9, username: "bo", quota: 777, used_quota: 0 } } },
      ], { record })
      try {
        const result = await probeBalance({ account: baseAccount({ id: `r3-probe-cookie-${id}`, siteId: id }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now })
        assert.equal(result.outcome, "ready", id)
        assert.equal(result.balanceQuota, 777, id)
        assert.equal(record.length, 1, id)
        assert.equal(record[0].method, "GET", id)
        assert.equal(record[0].url, `${target.origin}/api/user/self`, id)
        assert.equal(record[0].headers.Cookie, cookie, id)
        assert.equal(posts(record), 0, id)
      } finally { resetNewapiCookieCache() }
    }
  }
})

// ----- R4: probe 绝不发 POST/签到 + ChatAnywhere Bearer 额度协议 -----
test("R4 probe never sends POST or check-in: New API bearer probe is a single read-only GET on all five sites", async () => {
  for (const id of newapiSiteIds) {
    const target = site(id)
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 4321, used_quota: 12 } } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: `r4-probe-bearer-${id}`, siteId: id }), site: target, credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
    assert.equal(result.outcome, "ready", id)
    assert.equal(result.balanceQuota, 4321, id)
    assert.equal(result.usedQuota, 12, id)
    assert.equal(result.balanceCheckedAt, now(), id)
    assert.equal(record.length, 1, id)
    assert.equal(record[0].method, "GET", id)
    assert.equal(record[0].url, `${target.origin}/api/user/self`, id)
    assert.equal(record[0].headers.Authorization, "Bearer AR-BEARER-TOKEN", id)
    assert.equal(posts(record), 0, id)
    assert.equal(record.some((r) => /checkin|sign_in|signin|claim/i.test(r.url)), false, id)
  }
})

test("R4 probe never sends POST or check-in: New API cookie probe uses direct GET only, no refresh or check-in POST", async () => {
  for (const id of checkinSiteIds) {
    const target = site(id)
    const cookie = `session=probe-cookie-${id}`
    for (const mode of ["checkAccount", "probeBalance"]) {
      resetNewapiCookieCache()
      const record = []
      const fetchImpl = scriptedFetch([
        { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1234, used_quota: 56 } } },
      ], { record })
      try {
        const result = mode === "checkAccount"
          ? await checkAccount({ account: baseAccount({ id: `r4-probe-cookie-${id}`, siteId: id }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now, sleep: sleep0, claims: noClaim, operation: "probe" })
          : await probeBalance({ account: baseAccount({ id: `r4-probe-cookie-${id}`, siteId: id }), site: target, credential: { kind: "cookie", value: cookie }, fetchImpl, now })
        assert.equal(result.outcome, "ready", `${id}/${mode}`)
        assert.equal(result.balanceQuota, 1234, `${id}/${mode}`)
        assert.equal(result.usedQuota, 56, `${id}/${mode}`)
        assert.equal(record.length, 1, `${id}/${mode}`)
        assert.equal(record[0].method, "GET", `${id}/${mode}`)
        assert.equal(record[0].url, `${target.origin}/api/user/self`, `${id}/${mode}`)
        assert.equal(record[0].headers.Cookie, cookie, `${id}/${mode}`)
        assert.equal(record[0].headers.Authorization, undefined, `${id}/${mode}`)
        assert.equal(posts(record), 0, `${id}/${mode}`)
      } finally { resetNewapiCookieCache() }
    }
  }
})

test("R4 ChatAnywhere has no check-in endpoint: manual_required with zero network requests for bearer and browserOnly", async () => {
  for (const credential of [{ kind: "bearer", value: "ca-console-token" }, { kind: "browserOnly" }]) {
    const record = []
    const result = await checkAccount({ account: baseAccount({ id: "r4-chatanywhere-manual", siteId: "chatanywhere" }), site: chatanywhereSite, credential, fetchImpl: scriptedFetch([], { record }), now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, "manual_required")
    assert.equal(result.manual, true)
    assert.equal(result.doNotRetry, true)
    assert.equal(result.openPath, "/console/overview")
    assert.equal(result.posted, undefined)
    assert.equal(record.length, 0)
    assert.equal(posts(record), 0)
  }
})

test("R4 ChatAnywhere checkAccount probe still reports manual_required without any POST", async () => {
  const record = []
  const result = await checkAccount({ account: baseAccount({ id: "r4-ca-probe", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl: scriptedFetch([], { record }), now, sleep: sleep0, claims: noClaim, operation: "probe" })
  assert.equal(result.outcome, "manual_required")
  assert.equal(result.openPath, "/console/overview")
  assert.equal(record.length, 0)
  assert.equal(posts(record), 0)
})

test("R4 ChatAnywhere bearer balance uses POST /api/console/overview with code:0 envelope", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/console/overview", body: { code: 0, data: { balance: 12.5, freePointsRemaining: 100, freeRequestsRemaining: 20 } } },
  ], { record })
  const result = await probeBalance({ account: baseAccount({ id: "r4-ca-code0", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 12.5)
  assert.equal(result.balanceFresh, true)
  assert.equal(result.balanceCheckedAt, now())
  assert.equal(result.account.id, "r4-ca-code0")
  assert.equal(record.length, 1)
  assert.equal(record[0].method, "POST")
  assert.equal(record[0].url, "https://chatanywhere.tech/api/console/overview")
  assert.equal(record[0].headers.authorization, "Bearer ca-console-token")
  assert.equal(record[0].headers["Content-Type"], "application/json")
  assert.equal(record[0].headers["X-Requested-With"], "XMLHttpRequest")
  assert.equal(record[0].body, "{}")
  assert.equal(posts(record), 1)
  assert.equal(record.some((r) => /checkin|sign_in|signin/i.test(r.url)), false)
})

test("R4 ChatAnywhere 401xx business codes on HTTP 200 are login_required for all variants", async () => {
  for (const code of [40100, 40101, 40102, "40100"]) {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "POST", includes: "/api/console/overview", body: { code, message: "请先登录或登录已失效", data: null } },
    ], { record })
    const result = await probeBalance({ account: baseAccount({ id: `r4-ca-${code}`, siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "login_required", String(code))
    assert.equal(result.httpStatus, 200, String(code))
    assert.equal(result.retryable, true, String(code))
    assert.equal(result.message, "请先登录或登录已失效", String(code))
    assert.equal(result.balanceQuota, undefined, String(code))
    assert.equal(record.length, 1, String(code))
    assert.equal(record[0].method, "POST", String(code))
    assert.equal(record[0].url, "https://chatanywhere.tech/api/console/overview", String(code))
  }
  // 不带 401xx 业务码的纯 HTTP 401 同样归为 login_required。
  {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", status: 401, body: { code: 401, message: "Unauthorized" } }])
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-http401", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "login_required")
    assert.equal(result.httpStatus, 401)
    assert.equal(result.retryable, true)
  }
})

test("R4 ChatAnywhere 401xx message never leaks the bearer token in probe results", async () => {
  const token = "ca-secret-token-123"
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/console/overview", body: { code: 40100, message: `token ${token} expired`, data: null } },
  ])
  const result = await probeBalance({ account: baseAccount({ id: "r4-ca-redact", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: token }, fetchImpl, now })
  assert.equal(result.outcome, "login_required")
  assert.equal(result.message, "token *** expired")
  assert.equal(JSON.stringify(result).includes(token), false)
})

test("R4 ChatAnywhere balance accepts numeric strings and zero, rejects missing balance field", async () => {
  const cases = [
    { body: { code: 0, data: { balance: "7.25" } }, outcome: "ready", balance: 7.25 },
    { body: { code: 0, data: { balance: 0 } }, outcome: "ready", balance: 0 },
    { body: { code: 0, data: { freePointsRemaining: 10 } }, outcome: "interface_changed", balance: undefined },
  ]
  for (const item of cases) {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", body: item.body }])
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-balance-shape", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, item.outcome, JSON.stringify(item.body))
    assert.equal(result.balanceQuota, item.balance, JSON.stringify(item.body))
    if (item.outcome === "interface_changed") {
      assert.equal(result.httpStatus, 200)
      assert.equal(result.retryable, true)
    }
  }
})

test("R4 ChatAnywhere balance transport errors are classified: non-JSON / 403 / 5xx / network", async () => {
  {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", body: "<html>gateway page</html>" }])
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-html", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "interface_changed")
    assert.equal(result.httpStatus, 200)
    assert.equal(result.retryable, false)
  }
  {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", status: 403, body: {} }])
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-403", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "verification_required")
    assert.equal(result.httpStatus, 403)
    assert.equal(result.retryable, true)
  }
  {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", status: 502, body: {} }])
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-502", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "server_error")
    assert.equal(result.httpStatus, 502)
    assert.equal(result.retryable, true)
  }
  {
    const result = await probeBalance({ account: baseAccount({ id: "r4-ca-net", siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl: async () => { throw new TypeError("fetch failed") }, now })
    assert.equal(result.outcome, "network_error")
    assert.equal(result.retryable, true)
  }
})

// ----- R5: 实现新增行为的回归（直连挑战不换票 / Set-Cookie 持久化 / 业务失败 / Turnstile 标记 / 404 回退 / 奖励兜底） -----
test("R5 New API cookie direct WAF/429/5xx/HTML challenge is classified without any refresh POST", async () => {
  const cases = [
    { status: 403, body: "<html><body>acw_sc__v2 challenge</body></html>", outcome: "verification_required" },
    { status: 200, body: "<html><body>turnstile verification</body></html>", outcome: "verification_required" },
    { status: 429, body: { success: false, message: "too many requests" }, outcome: "server_error" },
    { status: 502, body: {}, outcome: "server_error" },
  ]
  for (const item of cases) {
    resetNewapiCookieCache()
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", status: item.status, body: item.body },
    ], { record })
    try {
      const result = await checkAccount({ account: baseAccount({ id: `r5-direct-challenge-${item.status}`, siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "cookie", value: "session=direct-challenge-cookie" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
      assert.equal(result.outcome, item.outcome, String(item.status))
      assert.equal(result.httpStatus, item.status, String(item.status))
      assert.equal(record.length, 1, String(item.status))
      assert.equal(record[0].method, "GET", String(item.status))
      assert.equal(record.some((r) => r.url.includes("/api/user/auth/refresh")), false, String(item.status))
      assert.equal(posts(record), 0, String(item.status))
    } finally { resetNewapiCookieCache() }
  }
})

test("R5 New API cookie direct success absorbs Set-Cookie rotation, persists it, and uses it on later requests", async () => {
  resetNewapiCookieCache()
  const record = []
  const persisted = []
  const original = "session=direct-original"
  const rotated = "session=direct-rotated"
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 500, used_quota: 0 } }, headers: { "set-cookie": `${rotated}; Path=/; HttpOnly; Secure` } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: true, records: [], quota_awarded: 40 } } } },
  ], { record })
  try {
    const result = await checkAccount({ account: baseAccount({ id: "r5-direct-rotate", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "cookie", value: original }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims(), onCredential: (c) => persisted.push(c) })
    assert.equal(result.outcome, "already")
    assert.equal(result.rewardQuota, 40)
    assert.equal(record.length, 2)
    assert.equal(record[0].headers.Cookie, original)
    assert.equal(record[1].headers.Cookie, rotated)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].kind, "cookie")
    assert.equal(persisted[0].value, rotated)
    assert.equal(persisted.some((c) => c.value === original), false)
    assert.equal(record.some((r) => r.url.includes("/api/user/auth/refresh")), false)
    assert.equal(posts(record), 0)
  } finally { resetNewapiCookieCache() }
})

test("R5 New API cookie probeBalance direct Set-Cookie rotation persists via onCredential with a single GET", async () => {
  resetNewapiCookieCache()
  const record = []
  const persisted = []
  const original = "session=probe-original"
  const rotated = "session=probe-rotated"
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 999, used_quota: 0 } }, headers: { "set-cookie": `${rotated}; Path=/; HttpOnly; Secure` } },
  ], { record })
  try {
    const result = await probeBalance({ account: baseAccount({ id: "r5-probe-rotate", siteId: "openastra" }), site: site("openastra"), credential: { kind: "cookie", value: original }, fetchImpl, now, onCredential: (c) => persisted.push(c) })
    assert.equal(result.outcome, "ready")
    assert.equal(result.balanceQuota, 999)
    assert.equal(record.length, 1)
    assert.equal(record[0].method, "GET")
    assert.equal(record[0].headers.Cookie, original)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].kind, "cookie")
    assert.equal(persisted[0].value, rotated)
    assert.equal(posts(record), 0)
  } finally { resetNewapiCookieCache() }
})

test("R5 New API POST 400/422 explicit failure body is business failure, not interface_changed", async () => {
  for (const status of [400, 422]) {
    const record = []
    const claims = createMemoryClaims()
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", status, body: { success: false, message: "签到失败，请稍后再试" } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: `r5-business-fail-${status}`, siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
    assert.equal(result.outcome, "failure", String(status))
    assert.equal(result.httpStatus, status, String(status))
    assert.equal(result.posted, true, String(status))
    assert.equal(result.ambiguous, true, String(status))
    assert.equal(result.retryable, true, String(status))
    assert.notEqual(result.serverCheckedIn, true)
    assert.equal(posts(record), 1, String(status))
    assert.equal(claims.get(result.claimKey).status, "unknown", String(status))
  }
})

test("R5 New API POST 200 turnstile_required/need_turnstile/captcha_required flag is verification_required and releases the claim", async () => {
  for (const flag of ["turnstile_required", "need_turnstile", "captcha_required"]) {
    const record = []
    const claims = createMemoryClaims()
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "", data: { [flag]: true } } },
    ], { record })
    const result = await checkAccount({ account: baseAccount({ id: `r5-turnstile-${flag}`, siteId: "openastra" }), site: site("openastra"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
    assert.equal(result.outcome, "verification_required", flag)
    assert.equal(result.httpStatus, 200, flag)
    assert.equal(result.posted, false, flag)
    assert.equal(result.retryable, true, flag)
    assert.notEqual(result.serverCheckedIn, true)
    assert.equal(posts(record), 1, flag)
    assert.equal(claims.list().length, 0, flag)
  }
})

test("R5 New API POST /api/user/checkin 404 falls back to /api/user/sign_in and succeeds", async () => {
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", status: 404, body: { success: false, message: "not found" } },
    { method: "POST", includes: "/api/user/sign_in", body: { success: true, message: "签到成功", data: { quota_awarded: 400 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 500, used_quota: 0 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "r5-signin-fallback", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
  assert.equal(result.outcome, "success")
  assert.equal(result.posted, true)
  assert.equal(result.rewardQuota, 400)
  assert.equal(result.balanceQuota, 500)
  assert.equal(result.balanceFresh, true)
  assert.equal(record.length, 5)
  assert.deepEqual(record.map((r) => r.method), ["GET", "GET", "POST", "POST", "GET"])
  assert.equal(record[2].url, "https://anyrouter.top/api/user/checkin")
  assert.equal(record[3].url, "https://anyrouter.top/api/user/sign_in")
  assert.equal(posts(record), 2)
  assert.equal(claims.get(result.claimKey).status, "success")
})

test("R5 New API rewardQuota falls back to observed balance increase when POST omits quota_awarded", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: {} } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 1500, used_quota: 0 } } },
  ])
  const result = await checkAccount({ account: baseAccount({ id: "r5-reward-fallback", siteId: "openastra" }), site: site("openastra"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
  assert.equal(result.outcome, "success")
  assert.equal(result.rewardQuota, 500)
  assert.equal(result.balanceQuota, 1500)
  assert.equal(result.balanceFresh, true)
})

test("R5 New API self invalid shapes: success:false is failure, missing quota or id is interface_changed", async () => {
  const cases = [
    { body: { success: false, message: "账号异常" }, outcome: "failure" },
    { body: { success: true, data: { id: 7, username: "u" } }, outcome: "interface_changed" },
    { body: { success: true, data: { username: "u", quota: 100 } }, outcome: "interface_changed" },
  ]
  for (const item of cases) {
    const record = []
    const fetchImpl = scriptedFetch([{ method: "GET", includes: "/api/user/self", body: item.body }], { record })
    const result = await checkAccount({ account: baseAccount({ id: "r5-self-shape", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims: createMemoryClaims() })
    assert.equal(result.outcome, item.outcome, JSON.stringify(item.body))
    assert.equal(result.httpStatus, 200, JSON.stringify(item.body))
    assert.equal(record.length, 1, JSON.stringify(item.body))
    assert.equal(posts(record), 0, JSON.stringify(item.body))
  }
})

test("R5 New API status payload-level checked_in_today (no stats) is already with payload reward", async () => {
  const record = []
  const claims = createMemoryClaims()
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "fixture-user", quota: 200, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?month=2026-12", body: { success: true, data: { checked_in_today: true, quota_awarded: 60 } } },
  ], { record })
  const result = await checkAccount({ account: baseAccount({ id: "r5-payload-already", siteId: "anyrouter" }), site: site("anyrouter"), credential: { kind: "bearer", value: "AR-BEARER-TOKEN" }, fetchImpl, now, sleep: sleep0, claims })
  assert.equal(result.outcome, "already")
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.rewardQuota, 60)
  assert.equal(result.posted, undefined)
  assert.equal(posts(record), 0)
  assert.equal(claims.list().length, 0)
})

test("R5 ChatAnywhere isLoginCode boundary: 401/40199 login_required, 40000/40200 not login", async () => {
  for (const code of [401, 40199, "40199"]) {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", body: { code, message: "请先登录或登录已失效", data: null } }])
    const result = await probeBalance({ account: baseAccount({ id: `r5-ca-login-${code}`, siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "login_required", String(code))
    assert.equal(result.httpStatus, 200, String(code))
    assert.equal(result.retryable, true, String(code))
  }
  for (const code of [40000, 40200]) {
    const fetchImpl = scriptedFetch([{ method: "POST", includes: "/api/console/overview", body: { code, message: "其他错误", data: null } }])
    const result = await probeBalance({ account: baseAccount({ id: `r5-ca-nonlogin-${code}`, siteId: "chatanywhere" }), site: chatanywhereSite, credential: { kind: "bearer", value: "ca-console-token" }, fetchImpl, now })
    assert.equal(result.outcome, "interface_changed", String(code))
    assert.equal(result.httpStatus, 200, String(code))
    assert.equal(result.retryable, true, String(code))
  }
})
