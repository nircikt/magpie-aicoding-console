import { test } from "node:test"
import assert from "node:assert/strict"
import { SITES } from "../lib/sites.mjs"
import { checkAccount } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { scriptedFetch, fixedNow, baseAccount } from "./helpers.mjs"

const now = fixedNow()
const site = (id) => SITES.find((s) => s.id === id)
const sleep = async () => {}

test("sub2api refresh rotates tokens, claims, then reviews balance", async () => {
  const record = []
  let rotated = null
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/auth/refresh", body: { code: 0, data: { access_token: "AT1", refresh_token: "RT2", expires_in: 3600 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
    { method: "GET", includes: "/api/checkin/status", body: { code: 0, data: { enabled: true, checked_in: false, can_checkin: true, period_key: "2026-12-06", amount: 0.2, history: [] } } },
    { method: "POST", includes: "/api/checkin", body: { code: 0, data: { reward_amount: 0.2 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.7, username: "u" } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sub1", siteId: "omniai" }), site: site("omniai"),
    credential: { kind: "refresh", refreshToken: "RT" }, fetchImpl, now, sleep,
    claims: createMemoryClaims(), onCredential: (c) => { rotated = c },
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.posted, true)
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.balanceBeforeQuota, 750000)
  assert.equal(result.balanceQuota, 850000)
  assert.equal(result.rewardQuota, 100000)
  assert.equal(result.day, "2026-12-06")
  assert.equal(rotated.refreshToken, "RT2")
  assert.equal(rotated.accessToken, "AT1")
  assert.ok(record.some((r) => r.headers.Authorization === "Bearer AT1"))
})

test("sub2api already-today status short-circuits the claim POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, balance: 1.5, username: "u" } } },
    { method: "GET", includes: "/api/checkin/status", body: { code: 0, data: { enabled: true, checked_in: true, period_key: "2026-12-06", amount: 0.2, history: [] } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sub2", siteId: "omniai" }), site: site("omniai"),
    credential: { kind: "bearer", value: "AT" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "already")
  assert.equal(result.serverCheckedIn, true)
  assert.equal(record.some((r) => r.method === "POST"), false)
})

test("relogin refuses to log in when Turnstile is enabled", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: true } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "re1", siteId: "agentrouter" }), site: site("agentrouter"),
    credential: { kind: "userPassword", username: "u@x.com", password: "pw" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "verification_required")
  assert.equal(record.some((r) => r.method === "POST"), false)
})

test("relogin success confirms reward via checked_in and log", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/status", body: { success: true, data: { turnstile_check: false } } },
    { method: "POST", includes: "/api/user/login", body: { success: true, data: { id: 7, username: "u", checked_in: true, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, quota: 500, used_quota: 0 } } },
    { method: "GET", includes: "/api/log/self", body: { success: true, data: { items: [{ content: "每日签到 $25.00" }] } } },
  ])
  const result = await checkAccount({
    account: baseAccount({ id: "re2", siteId: "agentrouter" }), site: site("agentrouter"),
    credential: { kind: "userPassword", username: "u@x.com", password: "pw" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.rewardQuota, 12500000)
})

test("generic bearer claim posts to site endpoint with Bearer header", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/v2/billing/meter/daily-checkin", body: { message: "签到成功" } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "cb1", siteId: "codebuddy-cn" }), site: site("codebuddy-cn"),
    credential: { kind: "bearer", value: "TOK" }, fetchImpl, now, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(record[0].headers.authorization, "Bearer TOK")
})

test("zcode claim sends client identity headers", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/zcode-plan/billing/claim", body: { message: "签到成功" } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "zc1", siteId: "zcode", metadata: { deviceMid: "dev-1" } }), site: site("zcode"),
    credential: { kind: "bearer", value: "TOK" }, fetchImpl, now, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(record[0].headers["user-agent"], "ZCode/3.16.2")
  assert.equal(record[0].headers["x-device-mid"], "dev-1")
})

test("newapi HTML challenge response is interface_changed, not success", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: "<html><body>please wait</body></html>" },
  ])
  const result = await checkAccount({
    account: baseAccount({ id: "html1" }), site: site("anyrouter"),
    credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "interface_changed")
  assert.ok(!result.serverCheckedIn)
})

test("stepcode is balance-only and never claims", async () => {
  let called = false
  const result = await checkAccount({
    account: baseAccount({ id: "sc1", siteId: "stepcode" }), site: site("stepcode"),
    credential: { kind: "bearer", value: "TOK" }, now, fetchImpl: async () => { called = true; throw new Error("no") },
  })
  assert.equal(result.outcome, "inactive")
  assert.equal(called, false)
})
