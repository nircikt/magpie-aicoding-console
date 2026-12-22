// 六站（AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI / ChatAnywhere）注册表、
// 登录态候选与签到/额度协议回归。全部使用 fixtures 与脚本化 fetch，绝不接触真实网络或凭据。
import { test } from "node:test"
import assert from "node:assert/strict"
import { SITES, getSite, findSiteByUrl } from "../lib/sites.mjs"
import { checkAccount, probeBalance } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { BROWSER_ACCOUNTS_SUPPORTED_SITES } from "../lib/browser-accounts.mjs"
import { scriptedFetch, fixedNow, baseAccount } from "./helpers.mjs"

const now = fixedNow()
const sleep = async () => {}
const site = (id) => getSite(id)
const posts = (record) => record.filter((r) => r.method === "POST")

// 站点元数据事实表（来自 lib/sites.mjs 当前注册值）。
const SIX_SITES = [
  { id: "anyrouter", name: "AnyRouter", origin: "https://anyrouter.top", protocol: "newapi", capability: "supported-server", authKinds: ["bearer", "cookie"], checkinPath: "/profile", balancePath: "/api/user/self" },
  { id: "openastra", name: "OpenAstra", origin: "https://www.openastra.cloud", protocol: "newapi", capability: "supported-server", authKinds: ["bearer", "cookie"], checkinPath: "/profile", balancePath: "/api/user/self" },
  { id: "apicn", name: "API.CN.COM", origin: "https://api.cn.com", protocol: "newapi", capability: "balance-only", authKinds: ["bearer", "cookie"], checkinPath: "/profile", balancePath: "/api/user/self" },
  { id: "freegg", name: "FreeGG", origin: "https://freegg.app", protocol: "newapi", capability: "balance-only", authKinds: ["bearer", "cookie"], checkinPath: "/profile", balancePath: "/api/user/self" },
  { id: "taotao", name: "淘淘AI", origin: "https://aittbb.com", protocol: "newapi", capability: "balance-only", authKinds: ["bearer", "cookie"], checkinPath: "/dashboard/overview", balancePath: "/api/user/self" },
  { id: "chatanywhere", name: "ChatAnywhere", origin: "https://chatanywhere.tech", protocol: "manual-only", capability: "manual-only", authKinds: ["browserOnly", "bearer"], checkinPath: "/console/overview", balancePath: "/api/console/overview" },
]

// ---------- 站点注册元数据 ----------
test("six sites are registered with exact origin/protocol/capability/authKinds/checkinPath/balancePath", () => {
  assert.equal(SITES.length, 16)
  for (const item of SIX_SITES) {
    const registered = site(item.id)
    assert.ok(registered, `${item.id} registered`)
    assert.equal(registered.name, item.name, `${item.id} name`)
    assert.equal(registered.origin, item.origin, `${item.id} origin`)
    assert.equal(registered.protocol, item.protocol, `${item.id} protocol`)
    assert.equal(registered.capability, item.capability, `${item.id} capability`)
    assert.deepEqual(registered.authKinds, item.authKinds, `${item.id} authKinds`)
    assert.equal(registered.checkinPath, item.checkinPath, `${item.id} checkinPath`)
    assert.equal(registered.balancePath, item.balancePath, `${item.id} balancePath`)
    assert.equal(findSiteByUrl(item.origin + item.checkinPath)?.id, item.id, `${item.id} url lookup`)
  }
})

test("six sites are browser login-state candidates and use bearer as a candidate kind", () => {
  for (const item of SIX_SITES) {
    assert.equal(BROWSER_ACCOUNTS_SUPPORTED_SITES.includes(item.id), true, `${item.id} is a browser login-state candidate`)
    assert.equal(site(item.id).authKinds.includes("bearer"), true, `${item.id} declares a bearer candidate`)
  }
  assert.deepEqual(site("chatanywhere").authKinds, ["browserOnly", "bearer"])
  assert.equal(site("chatanywhere").balanceMethod, "POST")
  assert.deepEqual(site("chatanywhere").quotaFields, ["balance"])
})

// ---------- New API 协议三态：OpenAstra 真实站点 + API.CN.COM 能力克隆 ----------
// API.CN.COM 当前注册为 balance-only，编排层不会调用适配器；这里克隆为 supported-server
// 直接驱动 newapi.checkin，覆盖其 success/already/disabled 三态协议行为（仍为纯 mock fetch）。
const apicnProtocolTarget = Object.freeze({ ...site("apicn"), capability: "supported-server" })
const newApiTargets = [
  ["OpenAstra", site("openastra")],
  ["API.CN.COM protocol clone", apicnProtocolTarget],
]

for (const [label, target] of newApiTargets) {
  test(`${label}: New API checkin success awards quota and reads back balance`, async () => {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 100, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
      { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 10 } } },
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 110, used_quota: 0 } } },
    ], { record })
    const result = await checkAccount({
      account: baseAccount({ id: `${target.id}-success`, siteId: target.id }), site: target,
      credential: { kind: "bearer", value: `fixture-${target.id}-token` }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    })
    assert.equal(result.outcome, "success")
    assert.equal(result.posted, true)
    assert.equal(result.serverCheckedIn, true)
    assert.equal(result.rewardQuota, 10)
    assert.equal(result.balanceQuota, 110)
    assert.ok(record.some((r) => r.headers.Authorization === `Bearer fixture-${target.id}-token`))
    assert.equal(posts(record).length, 1)
  })

  test(`${label}: New API already state skips the claim POST`, async () => {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 120, used_quota: 0 } } },
      { method: "GET", includes: "/api/user/checkin?month=", body: { success: true, data: { stats: { checked_in_today: true, records: [] }, quota_awarded: 10 } } },
    ], { record })
    const result = await checkAccount({
      account: baseAccount({ id: `${target.id}-already`, siteId: target.id }), site: target,
      credential: { kind: "bearer", value: `fixture-${target.id}-token` }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    })
    assert.equal(result.outcome, "already")
    assert.equal(result.serverCheckedIn, true)
    assert.equal(posts(record).length, 0)
  })

  test(`${label}: New API disabled state makes no claim POST`, async () => {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 100, used_quota: 0, checkin_enabled: false } } },
    ], { record })
    const result = await checkAccount({
      account: baseAccount({ id: `${target.id}-disabled`, siteId: target.id }), site: target,
      credential: { kind: "bearer", value: `fixture-${target.id}-token` }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    })
    assert.equal(result.outcome, "disabled")
    assert.equal(result.checkinEnabled, false)
    assert.equal(record.length, 1)
    assert.equal(posts(record).length, 0)
  })
}

// ---------- API.CN.COM 当前 balance-only：编排层不 POST，额度走只读 GET ----------
test("API.CN.COM registration stays balance-only: checkin is inactive with no fetch and no POST", async () => {
  let called = false
  const fetchImpl = async () => { called = true; throw new Error("unexpected request") }
  const result = await checkAccount({
    account: baseAccount({ id: "apicn-inactive", siteId: "apicn" }), site: site("apicn"),
    credential: { kind: "bearer", value: "fixture-apicn-token" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "inactive")
  assert.equal(result.detail, "balance_only")
  assert.equal(called, false)
})

test("API.CN.COM refreshes balance via GET /api/user/self with no POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "cn", quota: 500, used_quota: 10 } } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "apicn-balance", siteId: "apicn" }), site: site("apicn"),
    credential: { kind: "bearer", value: "fixture-apicn-token" }, fetchImpl, now,
  })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 500)
  assert.equal(record.length, 1)
  assert.equal(record[0].method, "GET")
  assert.equal(posts(record).length, 0)
})

// ---------- FreeGG / 淘淘AI 当前关闭签到：balance-only 或 disabled，绝不自动 POST ----------
for (const id of ["freegg", "taotao"]) {
  test(`${id}: closed checkin is balance-only with no fetch and no POST`, async () => {
    assert.equal(site(id).capability, "balance-only")
    let called = false
    const fetchImpl = async () => { called = true; throw new Error("unexpected request") }
    const result = await checkAccount({
      account: baseAccount({ id: `${id}-inactive`, siteId: id }), site: site(id),
      credential: { kind: "bearer", value: `fixture-${id}-token` }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    })
    assert.ok(["inactive", "disabled"].includes(result.outcome))
    assert.equal(called, false)
  })

  test(`${id}: balance probe reads quota by GET only`, async () => {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 321, used_quota: 2 } } },
    ], { record })
    const result = await probeBalance({
      account: baseAccount({ id: `${id}-balance`, siteId: id }), site: site(id),
      credential: { kind: "bearer", value: `fixture-${id}-token` }, fetchImpl, now,
    })
    assert.equal(result.outcome, "ready")
    assert.equal(result.balanceQuota, 321)
    assert.equal(record.length, 1)
    assert.equal(record[0].method, "GET")
    assert.equal(posts(record).length, 0)
  })

  test(`${id}: New API protocol reports disabled with no POST when site switch is off`, async () => {
    const record = []
    const fetchImpl = scriptedFetch([
      { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 100, used_quota: 0, checkin_enabled: false } } },
    ], { record })
    const result = await checkAccount({
      account: baseAccount({ id: `${id}-disabled`, siteId: id }), site: { ...site(id), capability: "supported-server" },
      credential: { kind: "bearer", value: `fixture-${id}-token` }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    })
    assert.equal(result.outcome, "disabled")
    assert.equal(record.length, 1)
    assert.equal(posts(record).length, 0)
  })
}

// ---------- NBAPI 专用协议 ----------
test("NBAPI claims daily USD reward and refreshes the USD balance as quota", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/user/profile", body: { id: 9, username: "nb", balance: 1.25 } },
    { method: "GET", includes: "/api/v1/user/daily-checkin", body: { checked_in: false, balance: 1.25, min_reward: 0.05, max_reward: 0.2 } },
    { method: "POST", includes: "/api/v1/user/daily-checkin/claim", body: { claimed: true, reward: 0.5 } },
    { method: "GET", includes: "/api/v1/user/profile", body: { id: 9, username: "nb", balance: 1.75 } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "nb1", siteId: "nbapi" }), site: site("nbapi"),
    credential: { kind: "bearer", value: "NB-TOKEN" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.rewardQuota, 250_000)
  assert.equal(result.balanceBeforeQuota, 625_000)
  assert.equal(result.balanceQuota, 875_000)
  assert.equal(record[0].headers.Authorization, "Bearer NB-TOKEN")
})

test("NBAPI already-checked-in state skips the claim POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/user/profile", body: { id: 9, username: "nb", balance: 2 } },
    { method: "GET", includes: "/api/v1/user/daily-checkin", body: { checked_in: true, reward: 0.1 } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "nb2", siteId: "nbapi" }), site: site("nbapi"),
    credential: { kind: "bearer", value: "NB-TOKEN" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "already")
  assert.equal(result.posted, undefined)
  assert.equal(result.rewardQuota, 50_000)
  assert.equal(posts(record).length, 0)
})

test("NBAPI read-only balance probe never claims", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/v1/user/profile", body: { id: 9, username: "nb", balance: 3.2 } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "nb3", siteId: "nbapi" }), site: site("nbapi"),
    credential: { kind: "bearer", value: "NB-TOKEN" }, fetchImpl, now,
  })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 1_600_000)
  assert.equal(posts(record).length, 0)
})

// ---------- Sean AI 专用协议 ----------
test("Sean AI reads sign-in state from /api/auth/me and posts /api/user/signin", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 100, hasSignedInToday: false } } },
    { method: "POST", includes: "/api/user/signin", body: { success: true, message: "签到成功", data: { bonus: 5000 } } },
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 5100, hasSignedInToday: true } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sean1", siteId: "seanai" }), site: site("seanai"),
    credential: { kind: "cookie", value: "session=abc" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.posted, true)
  assert.equal(result.rewardQuota, 5000)
  assert.equal(result.balanceQuota, 5100)
  assert.equal(record[0].headers.Cookie, "session=abc")
  assert.equal(record[1].method, "POST")
})

test("Sean AI already-signed-in state short-circuits the claim POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 5100, hasSignedInToday: true } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sean2", siteId: "seanai" }), site: site("seanai"),
    credential: { kind: "cookie", value: "session=abc" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "already")
  assert.equal(result.posted, false)
  assert.equal(posts(record).length, 0)
})

test("Sean AI probe only reads the profile", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 321 } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sean3", siteId: "seanai" }), site: site("seanai"),
    credential: { kind: "cookie", value: "session=abc" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
    operation: "probe",
  })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
  assert.equal(posts(record).length, 0)
})

test("Sean AI logs in with saved username/password, reuses the session cookie, then signs in", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/auth/login", body: { success: true, message: "登录成功", data: { id: 88, username: "sean" } }, headers: { "set-cookie": "session=sean-session-xyz; Path=/; HttpOnly; Secure" } },
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 100, hasSignedInToday: false } } },
    { method: "POST", includes: "/api/user/signin", body: { success: true, message: "签到成功", data: { bonus: 5000 } } },
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 5100, hasSignedInToday: true } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "sean4", siteId: "seanai", metadata: { userId: "88" } }), site: site("seanai"),
    credential: { kind: "userPassword", username: "sean@example.invalid", password: "fixture-password" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.rewardQuota, 5000)
  assert.equal(result.balanceQuota, 5100)
  assert.equal(record[0].method, "POST")
  assert.equal(JSON.parse(record[0].body).username, "sean@example.invalid")
  assert.match(record[1].headers.Cookie, /session=sean-session-xyz/)
  assert.match(record[2].headers.Cookie, /session=sean-session-xyz/)
})

test("Sean AI password probe logs in for a session but never signs in", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/auth/login", body: { success: true, data: { id: 88 } }, headers: { "set-cookie": "session=sean-probe-session; Path=/; HttpOnly; Secure" } },
    { method: "GET", includes: "/api/auth/me", body: { success: true, data: { id: 88, username: "sean", quota: 321 } } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "sean5", siteId: "seanai" }), site: site("seanai"),
    credential: { kind: "userPassword", username: "sean@example.invalid", password: "fixture-password" }, fetchImpl, now,
  })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
  assert.equal(record.some((r) => r.url.includes("/api/user/signin")), false)
})

// ---------- ChatAnywhere：manual-only 不自动签到，Bearer 通过 POST 概览读余额 ----------
test("ChatAnywhere reports manual_required without issuing a POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "ca1", siteId: "chatanywhere" }), site: site("chatanywhere"),
    credential: { kind: "browserOnly" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "manual_required")
  assert.equal(result.openPath, "/console/overview")
  assert.equal(record.length, 0)
  assert.equal(posts(record).length, 0)
})

test("ChatAnywhere stays manual even when a bearer credential is present: no POST", async () => {
  const record = []
  const fetchImpl = scriptedFetch([], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "ca-bearer", siteId: "chatanywhere" }), site: site("chatanywhere"),
    credential: { kind: "bearer", value: "ca-console-access-token" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "manual_required")
  assert.equal(result.openPath, "/console/overview")
  assert.equal(record.length, 0)
  assert.equal(posts(record).length, 0)
})

test("ChatAnywhere reads overview balance with a Bearer token via POST /api/console/overview", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/console/overview", body: { code: 0, data: { balance: 12.5, freePointsRemaining: 100, freeRequestsRemaining: 20 } } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "ca2", siteId: "chatanywhere" }), site: site("chatanywhere"),
    credential: { kind: "bearer", value: "ca-console-access-token" }, fetchImpl, now,
  })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 12.5)
  assert.equal(record.length, 1)
  assert.equal(record[0].method, "POST")
  assert.equal(record[0].url, "https://chatanywhere.tech/api/console/overview")
  assert.equal(record[0].headers.authorization, "Bearer ca-console-access-token")
  assert.equal(record.some((r) => r.url.includes("/api/user/signin")), false)
})

test("Bearer balance 403 region restriction is region_blocked, not verification_required", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/console/overview", status: 403, body: { error: { code: "region_not_supported", message: "Access from Mainland China network is not available." } } },
  ], { record })
  const result = await probeBalance({
    account: baseAccount({ id: "ca-region", siteId: "chatanywhere" }), site: site("chatanywhere"),
    credential: { kind: "bearer", value: "ca-console-access-token" }, fetchImpl, now,
  })
  assert.equal(result.outcome, "region_blocked")
  assert.match(result.message, /区域限制|非中国大陆/)
  assert.equal(record.length, 1)
})

test("Bearer checkin 403 region restriction releases the posted claim for immediate retry", async () => {
  const claims = createMemoryClaims()
  const fixture = {
    id: "bearer-region-fixture", name: "Bearer Region Fixture", origin: "https://bearer-region.example",
    protocol: "bearer-claim", capability: "supported-server", resetHour: 0,
    checkinPath: "/claim", balancePath: "/api/user/self", authKinds: ["bearer"], verified: true,
  }
  const regionBody = { error: { code: "region_not_supported", message: "Access from Mainland China network is not available." } }
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/claim", status: 403, body: regionBody },
    { method: "POST", includes: "/claim", status: 403, body: regionBody },
  ])
  const account = baseAccount({ id: "bearer-region-checkin", siteId: fixture.id })
  const ctx = { account, site: fixture, credential: { kind: "bearer", value: "BEARER-TOKEN" }, fetchImpl, now, sleep, claims }
  const first = await checkAccount(ctx)
  assert.equal(first.outcome, "region_blocked")
  assert.equal(first.posted, false)
  assert.equal(claims.get(first.claimKey), null)
  const second = await checkAccount(ctx)
  assert.equal(second.outcome, "region_blocked")
  assert.notEqual(second.outcome, "blocked")
})
