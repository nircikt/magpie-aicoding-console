import { test } from "node:test"
import assert from "node:assert/strict"
import { SITES, getSite, findSiteByUrl } from "../lib/sites.mjs"
import { checkAccount, probeBalance } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { scriptedFetch, fixedNow, baseAccount } from "./helpers.mjs"

const now = fixedNow()
const sleep = async () => {}
const site = (id) => getSite(id)

test("requested sites are registered with verified endpoints", () => {
  const expected = [
    { id: "openastra", name: "OpenAstra", origin: "https://www.openastra.cloud", protocol: "newapi", path: "/profile" },
    { id: "nbapi", name: "NBAPI", origin: "https://nbapi.moyuhut.top", protocol: "nbapi-checkin", path: "/checkin" },
    { id: "apicn", name: "API.CN.COM", origin: "https://api.cn.com", protocol: "newapi", path: "/profile" },
    { id: "freegg", name: "FreeGG", origin: "https://freegg.app", protocol: "newapi", path: "/dashboard/overview" },
    { id: "taotao", name: "淘淘AI", origin: "https://aittbb.com", protocol: "newapi", path: "/dashboard/overview" },
    { id: "chatanywhere", name: "ChatAnywhere", origin: "https://chatanywhere.tech", protocol: "manual-only", path: "/console/overview" },
    { id: "seanai", name: "Sean AI", origin: "https://free.supxh.xin", protocol: "seanai-checkin", path: "/dashboard" },
  ]
  assert.equal(SITES.length, 16)
  for (const item of expected) {
    const registered = site(item.id)
    assert.ok(registered, `${item.id} registered`)
    assert.equal(registered.name, item.name)
    assert.equal(registered.origin, item.origin)
    assert.equal(registered.protocol, item.protocol)
    assert.equal(registered.checkinPath, item.path)
    assert.equal(findSiteByUrl(item.origin + item.path)?.id, item.id)
  }
  assert.equal(site("chatanywhere").capability, "manual-only")
  assert.deepEqual(site("openastra").authKinds, ["bearer", "cookie"])
  assert.deepEqual(site("nbapi").authKinds, ["bearer"])
  assert.deepEqual(site("seanai").authKinds, ["cookie"])
})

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
  assert.equal(record.some((r) => r.method === "POST"), false)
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
  assert.equal(record.some((r) => r.method === "POST"), false)
})

test("OpenAstra uses the New API checkin protocol with a bearer token", async () => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "astra", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?month=", body: { success: true, data: { checked_in_today: false, records: [] } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, data: { quota_awarded: 10 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 7, username: "astra", quota: 110, used_quota: 0 } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "astra1", siteId: "openastra" }), site: site("openastra"),
    credential: { kind: "bearer", value: "AT-ASTRA" }, fetchImpl, now, sleep, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.balanceQuota, 110)
  assert.equal(result.rewardQuota, 10)
  assert.ok(record.some((r) => r.headers.Authorization === "Bearer AT-ASTRA"))
})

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
  assert.equal(record.some((r) => r.method === "POST"), false)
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
  assert.equal(record.some((r) => r.method === "POST"), false)
})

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
})
