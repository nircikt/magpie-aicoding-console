import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SITES, classify, isPrivateUrl, SERVICE, KEY_HEADER, VERSION, isSiteUrl } from "../lib/sites.mjs"
import { createStore, publicAccount } from "../lib/store.mjs"
import { checkAccount, summarize, resetDefaultClaims } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { scriptedFetch, fixedNow, baseAccount } from "./helpers.mjs"

const newapiFixture = Object.freeze({
  id: "newapi-fixture", name: "New API Fixture", origin: "https://newapi-fixture.example", protocol: "newapi",
  capability: "supported-server", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
  authKinds: ["bearer", "cookie"], verified: true,
})
const now = fixedNow()

test("14 site catalog with unique ids and protocol metadata", () => {
  assert.equal(SITES.length, 14)
  assert.equal(new Set(SITES.map((s) => s.id)).size, 14)
  for (const id of ["codebuddy-cn", "minimax", "zcode", "codearts", "stepcode"]) {
    assert.equal(SITES.some((s) => s.id === id), false)
  }
  for (const s of SITES) {
    assert.ok(s.protocol, s.id)
    assert.ok(["supported-server", "experimental", "manual-only", "balance-only"].includes(s.capability), s.id)
    assert.ok(Number.isInteger(s.resetHour) && s.resetHour >= 0 && s.resetHour < 24, s.id)
  }
  assert.equal(SITES.find((s) => s.id === "chatflows").resetHour, 12)
  assert.equal(SITES.find((s) => s.id === "xingchi").origin, "https://xingchiapi.com")
  assert.equal(SITES.find((s) => s.id === "jarvis").origin, "https://jarvisai.to")
  assert.equal(SITES.find((s) => s.id === "qingxiang").origin, "https://gogo.aiqingxiang.xyz")
  assert.equal(SITES.find((s) => s.id === "apifuli").origin, "https://apifuli.com")
  assert.equal(SITES.find((s) => s.id === "anyrouter").origin, "https://anyrouter.top")
  assert.ok(SITES.find((s) => s.id === "agentrouter").authKinds.includes("bearer"))
})

test("classify covers real check-in semantics", () => {
  assert.equal(classify(200, { message: "签到成功" }), "success")
  assert.equal(classify(200, { claim_result: 2 }), "already")
  assert.equal(classify(401, {}), "login_required")
  assert.equal(classify(403, { message: "captcha required" }), "verification_required")
  assert.equal(classify(200, { message: "名额已用完" }), "quota_exhausted")
  assert.equal(classify(503, {}), "server_error")
  assert.equal(classify(200, {}), "inactive")
  assert.equal(classify(200, { message: "<html>success</html>" }), "interface_changed")
  assert.equal(classify(200, { success: false, message: "签到失败" }), "failure")
  assert.equal(classify(200, { message: "今日已签到" }), "already")
  assert.equal(classify(409, { reason: "CHECKIN_ALREADY_CLAIMED" }), "already")
  assert.equal(classify(403, { message: "Turnstile verification failed" }), "verification_required")
})

test("private endpoints are rejected, public site urls accepted", () => {
  assert.equal(isPrivateUrl("http://127.0.0.1/x"), true)
  assert.equal(isPrivateUrl("http://169.254.169.254/latest/meta-data/"), true)
  assert.equal(isPrivateUrl("http://[::1]/x"), true)
  assert.equal(isPrivateUrl("http://[fe80::1]/x"), true)
  assert.equal(isPrivateUrl("http://10.1.2.3/x"), true)
  assert.equal(isPrivateUrl("https://sub.omniai.cc/api/v1/auth/me"), false)
  assert.equal(isSiteUrl("https://sub.omniai.cc/custom/daily-checkin", "omniai"), true)
  assert.equal(isSiteUrl("https://sub.omniai.cc/custom/daily-checkin", "xingchi"), false)
  assert.equal(isSiteUrl("https://evil.example/x", "omniai"), false)
})

test("store keeps secrets out of public view and state file", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-store-"))
  try {
    const store = createStore(dir)
    const saved = store.upsertAccount({ id: "a1", siteId: "omniai", label: "A", credential: { kind: "bearer", value: "super-secret-token" } })
    assert.equal(saved.hasSecret, true)
    assert.equal("secret" in saved, false)
    assert.equal("credential" in saved, false)
    const stateText = readFileSync(join(dir, "aicoding-console-state.json"), "utf8")
    assert.equal(stateText.includes("super-secret-token"), false)
    const credText = readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8")
    assert.ok(credText.includes("super-secret-token"))
    assert.equal("secret" in publicAccount(store.listAccounts()[0], true), false)
    store.deleteAccount("a1")
    assert.equal(readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8").includes("super-secret-token"), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("store migrates legacy plaintext accounts into separated credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-legacy-"))
  try {
    writeFileSync(join(dir, "aicoding-console.json"), JSON.stringify({ version: 1, accounts: [{ id: "old", siteId: "omniai", label: "Old", secret: "LEGACY_SECRET", metadata: {} }], events: [] }))
    const store = createStore(dir)
    const accounts = store.publicAccounts()
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].hasSecret, true)
    assert.equal("secret" in accounts[0], false)
    assert.equal(store.getCredential("old").value, "LEGACY_SECRET")
    assert.equal(readFileSync(join(dir, "aicoding-console.json"), "utf8").includes("LEGACY_SECRET"), false)
    assert.equal(readFileSync(join(dir, "aicoding-console-state.json"), "utf8").includes("LEGACY_SECRET"), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("store normalizes removed site state without discarding supported sites", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-removed-site-"))
  try {
    const file = join(dir, "aicoding-console-state.json")
    writeFileSync(file, JSON.stringify({
      version: 2, selectedSiteId: "zcode",
      settings: { siteEnabled: { zcode: false, omniai: false } },
      accounts: [{ id: "old", siteId: "zcode" }, { id: "kept", siteId: "omniai", label: "Kept" }],
      sites: { zcode: { completed: { old: "2026-12-06" } }, omniai: { completed: { kept: "2026-12-06" } } },
    }), "utf8")
    const store = createStore(dir)
    const state = store.read()
    assert.equal(state.selectedSiteId, "omniai")
    assert.deepEqual(state.accounts.map((a) => a.id), ["kept"])
    assert.equal(Object.hasOwn(state.sites, "zcode"), false)
    assert.equal(Object.hasOwn(state.settings.siteEnabled, "zcode"), false)
    assert.equal(state.settings.siteEnabled.omniai, false)
    // completed 改用 Object.create(null) 防原型污染（P1-21）；比较自有可枚举项，意图不变。
    assert.deepEqual({ ...state.sites.omniai.completed }, { kept: "2026-12-06" })
    assert.throws(() => store.selectSite("zcode"), { message: "unknown siteId", status: 400 })
    store.selectSite("xingchi")
    assert.equal(store.read().selectedSiteId, "xingchi")
    assert.equal(createStore(dir).read().selectedSiteId, "xingchi")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).selectedSiteId, "xingchi")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("newapi bearer checkin follows self -> status -> claim -> review", async () => {
  resetDefaultClaims()
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 100 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1100, used_quota: 0 } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount(), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" },
    fetchImpl, now, sleep: async () => {}, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "success")
  assert.equal(result.posted, true)
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.balanceBeforeQuota, 1000)
  assert.equal(result.balanceQuota, 1100)
  assert.equal(result.rewardQuota, 100)
  assert.equal(result.day, "2026-12-06")
  assert.equal(record[0].headers.Authorization, "Bearer TOKEN")
})

test("newapi already-today short-circuits before any claim POST", async () => {
  resetDefaultClaims()
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: true, records: [] }, quota_awarded: 50 } } },
  ], { record })
  const result = await checkAccount({
    account: baseAccount({ id: "already1" }), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" },
    fetchImpl, now, sleep: async () => {}, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "already")
  assert.equal(result.serverCheckedIn, true)
  assert.equal(record.some((r) => r.method === "POST"), false)
})

test("same site/account/day second run is deduped without fetch", async () => {
  resetDefaultClaims()
  const claims = createMemoryClaims()
  const account = baseAccount({ id: "dedupe1" })
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 9, username: "u", quota: 100, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: {} } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 9, username: "u", quota: 100, used_quota: 0 } } },
  ])
  const first = await checkAccount({ account, site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" }, fetchImpl, now, sleep: async () => {}, claims })
  assert.equal(first.outcome, "success")
  let called = false
  const second = await checkAccount({
    account, site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" },
    fetchImpl: async () => { called = true; throw new Error("should not fetch") }, now, claims,
  })
  assert.equal(second.outcome, "already")
  assert.equal(called, false)
  assert.ok(second.claimKey)
})

test("cancelled checkin never reports success", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const result = await checkAccount({
    account: baseAccount(), site: newapiFixture, credential: { kind: "bearer", value: "TOKEN" },
    signal: ctrl.signal, now, fetchImpl: async () => { throw new Error("should not be called") },
  })
  assert.equal(result.outcome, "cancelled")
  assert.equal(summarize([result]).outcome, "cancelled")
})

test("missing credential is login_required without fetch", async () => {
  let called = false
  const result = await checkAccount({ account: baseAccount(), site: newapiFixture, now, fetchImpl: async () => { called = true; throw new Error("no") } })
  assert.equal(result.outcome, "login_required")
  assert.equal(called, false)
})

test("manual-only sites never auto check in", async () => {
  const site = SITES.find((s) => s.id === "keyruo")
  let called = false
  const result = await checkAccount({ account: baseAccount({ siteId: "keyruo" }), site, now, fetchImpl: async () => { called = true; throw new Error("no") } })
  assert.equal(result.outcome, "manual_required")
  assert.equal(called, false)
})

test("messages are sanitized of credentials", async () => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: false, message: "error token SUPER_SECRET_VALUE leaked" } },
  ])
  const result = await checkAccount({
    account: baseAccount({ id: "san1" }), site: newapiFixture, credential: { kind: "bearer", value: "SUPER_SECRET_VALUE" },
    fetchImpl, now, sleep: async () => {}, claims: createMemoryClaims(),
  })
  assert.equal(result.outcome, "failure")
  assert.equal(result.message.includes("SUPER_SECRET_VALUE"), false)
  assert.ok(result.message.includes("***"))
})

test("console constants and version", () => {
  assert.equal(SERVICE, "magpie-aicoding-console")
  assert.equal(KEY_HEADER, "x-acb-key")
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
})
