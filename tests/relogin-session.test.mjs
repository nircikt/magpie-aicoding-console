import { test } from "node:test"
import assert from "node:assert/strict"
import { createTransport } from "../lib/protocols/http.mjs"
import { checkAccount } from "../lib/checkin.mjs"
import { createMemoryClaims } from "../lib/claims.mjs"
import { SITES } from "../lib/sites.mjs"

const site = SITES.find((s) => s.id === "agentrouter")
const now = () => Date.parse("2026-12-16T04:00:00Z")
const json = (body, cookies = [], status = 200) => {
  const headers = new Headers({ "content-type": "application/json" })
  for (const cookie of cookies) headers.append("set-cookie", cookie)
  return new Response(JSON.stringify(body), { status, headers })
}
const successfulLogin = { success: true, data: { id: 7, username: "Fixture", checked_in: false, quota: 500, used_quota: 0 } }

function sessionFixture({ cookies = ["session=fixture-session; Path=/; HttpOnly; Secure"], loginBody = successfulLogin, loginStatus = 200 } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname
    const cookie = new Headers(init.headers).get("cookie") || ""
    calls.push({ path, cookie, user: new Headers(init.headers).get("New-Api-User") })
    if (path === "/api/status") return json({ success: true, data: { turnstile_check: false } })
    if (path === "/api/user/login") return json(loginBody, cookies, loginStatus)
    if (path === "/api/user/self" || path === "/api/log/self") {
      if (cookie !== "session=fixture-session") return json({ success: false, message: "login required" }, [], 401)
      if (path === "/api/user/self") return json({ success: true, data: { id: 7, quota: 500, used_quota: 0 } })
      return json({ success: true, data: { items: [{ content: "每日签到 $25.00" }] } })
    }
    assert.fail("Unexpected fixture path: " + path)
  }
  return { calls, fetchImpl }
}

async function runFixture(fixture) {
  const claims = createMemoryClaims()
  const result = await checkAccount({
    account: { id: "fixture-local-account", siteId: site.id, label: "Fixture", enabled: true }, site,
    credential: { kind: "userPassword", username: "fixture-user", password: "fixture-pass" },
    fetchImpl: fixture.fetchImpl, now, sleep: async () => {}, claims,
  })
  return { result, claims }
}

test("successful login session is required by fixture self/log and follows both requests", async () => {
  const fixture = sessionFixture()
  const { result } = await runFixture(fixture)
  assert.equal(result.outcome, "already")
  assert.equal(result.balanceFresh, true)
  assert.equal(result.serverCheckedIn, true)
  assert.equal(result.rewardQuota, 12_500_000)
  assert.ok(fixture.calls.some((c) => c.path === "/api/log/self"))
  for (const call of fixture.calls) {
    if (["/api/user/self", "/api/log/self"].includes(call.path)) {
      assert.equal(call.cookie, "session=fixture-session")
      assert.equal(call.user, "7")
    } else assert.equal(call.cookie, "", "session must not predate successful login")
  }
  assert.doesNotMatch(JSON.stringify(result), /fixture-session|HttpOnly|Set-Cookie/i)
})

test("without login cookie, rejected self/log cannot turn login into check-in success", async () => {
  const fixture = sessionFixture({ cookies: [] })
  const { result, claims } = await runFixture(fixture)
  assert.equal(result.outcome, "failure")
  assert.equal(result.balanceFresh, false)
  assert.notEqual(result.serverCheckedIn, true)
  // login POST 已经派发，不能再释放占位；奖励未证实，收口为 unknown 而不是 success。
  const record = claims.get(result.claimKey)
  assert.ok(record, "posted claim must be retained")
  assert.equal(record.status, "unknown")
  assert.equal(record.phase, "posted")
  assert.equal(result.ambiguous, true)
  assert.equal(result.doNotRetry, true)
  assert.ok(fixture.calls.filter((c) => ["/api/user/self", "/api/log/self"].includes(c.path)).every((c) => c.cookie === ""))
})

test("business-rejected login cookie is not followed or exposed", async () => {
  const fixture = sessionFixture({ loginBody: { success: false, message: "invalid credentials" } })
  const { result } = await runFixture(fixture)
  assert.equal(result.outcome, "login_required")
  assert.equal(fixture.calls.length, 2)
  assert.doesNotMatch(JSON.stringify(result), /fixture-session/)
})

test("HTTP-rejected login cookie is not followed", async () => {
  const fixture = sessionFixture({ loginStatus: 401 })
  const { result } = await runFixture(fixture)
  assert.notEqual(result.outcome, "success")
  assert.notEqual(result.outcome, "already")
  assert.equal(fixture.calls.length, 2)
})

async function cookieTransport(cookies, { origin = site.origin, legacy = false } = {}) {
  const calls = []
  const transport = createTransport({
    site: { ...site, origin }, now,
    fetchImpl: async (url, init) => {
      calls.push({ url, cookie: new Headers(init.headers).get("cookie") || "" })
      if (legacy) return { ok: true, status: 200, text: async () => JSON.stringify({ success: true }), headers: { get: (name) => name === "set-cookie" ? cookies.join(", ") : null } }
      return json({ success: true }, cookies)
    },
  })
  const response = await transport.rawFetch("/api/user/login", "POST")
  return { transport, response, calls }
}

test("raw Set-Cookie fields remain separate and are opt-in until successful acceptance", async () => {
  const h = await cookieTransport(["one=first; Path=/", "two=second; Path=/"])
  assert.equal(h.response.setCookies.length, 2)
  await h.transport.rawFetch("/api/user/self")
  assert.equal(h.calls.at(-1).cookie, "")
  assert.equal(h.transport.acceptCookies(h.response), true)
  await h.transport.rawFetch("/api/user/self")
  assert.equal(h.calls.at(-1).cookie, "one=first; two=second")
})

test("session cookies never cross origin and blocked requests never invoke fetch", async () => {
  const h = await cookieTransport(["session=fixture-session; Domain=.agentrouter.org; Path=/; Secure"])
  h.transport.acceptCookies(h.response)
  const count = h.calls.length
  assert.equal((await h.transport.rawFetch("https://other.example/api/user/self")).blocked, true)
  assert.equal((await h.transport.rawFetch("https://sub.agentrouter.org/api/user/self")).blocked, true)
  assert.equal(h.calls.length, count)
  assert.equal(h.transport.acceptCookies({ ...h.response, requestUrl: "https://other.example/api/user/login" }), false)
})

test("cookie path boundary, default path, invalid domain, and expiry are enforced", async () => {
  const h = await cookieTransport([
    "all=root; Path=/; Secure",
    "api=api-value; Path=/api",
    "default=default-value",
    "wrong=wrong-value; Domain=not-agentrouter.org; Path=/",
    "expired=gone; Path=/; Expires=Wed, 01 Jan 2020 00:00:00 GMT",
    "deleted=gone; Path=/; Max-Age=0",
    "__Host-invalid=gone; Path=/api; Secure",
  ])
  h.transport.acceptCookies(h.response)
  await h.transport.rawFetch("/api/user/self")
  assert.equal(h.calls.at(-1).cookie, "default=default-value; api=api-value; all=root")
  await h.transport.rawFetch("/api/log/self")
  assert.equal(h.calls.at(-1).cookie, "api=api-value; all=root")
  await h.transport.rawFetch("/apiary")
  assert.equal(h.calls.at(-1).cookie, "all=root", "path prefix without slash boundary must not match")
})

test("Secure cookies and invalid secure-name prefixes are rejected over HTTP", async () => {
  const h = await cookieTransport(["secure=gone; Path=/; Secure", "__Secure-invalid=gone; Path=/", "plain=local; Path=/"], { origin: "http://fixture.example" })
  h.transport.acceptCookies(h.response)
  await h.transport.rawFetch("/api/user/self")
  assert.equal(h.calls.at(-1).cookie, "plain=local")
})

test("legacy combined Set-Cookie handles Expires comma without merging cookie pairs", async () => {
  const h = await cookieTransport(["session=fixture-session; Path=/; Expires=Tue, 01 Jan 2030 00:00:00 GMT", "second=other; Path=/"], { legacy: true })
  assert.equal(h.response.setCookies.length, 2)
  h.transport.acceptCookies(h.response)
  await h.transport.rawFetch("/api/log/self")
  assert.equal(h.calls.at(-1).cookie, "session=fixture-session; second=other")
})

test("unsuccessful responses cannot replace an already accepted session", async () => {
  const h = await cookieTransport(["session=fixture-session; Path=/"])
  h.transport.acceptCookies(h.response)
  assert.equal(h.transport.acceptCookies({ ...h.response, ok: false, setCookies: ["session=poison; Path=/"] }), false)
  assert.equal(h.transport.acceptCookies({ ...h.response, data: { success: false }, setCookies: ["session=poison; Path=/"] }), false)
  await h.transport.rawFetch("/api/log/self")
  assert.equal(h.calls.at(-1).cookie, "session=fixture-session")
})

test("cookie deletion and per-operation account isolation prevent stale session reuse", async () => {
  const h = await cookieTransport(["session=fixture-session; Path=/"])
  h.transport.acceptCookies(h.response)
  h.transport.acceptCookies({ ...h.response, setCookies: ["session=; Path=/; Max-Age=0"] })
  await h.transport.rawFetch("/api/user/self")
  assert.equal(h.calls.at(-1).cookie, "")
  const first = await runFixture(sessionFixture())
  assert.equal(first.result.outcome, "already")
  const second = await runFixture(sessionFixture({ cookies: [] }))
  assert.equal(second.result.outcome, "failure")
})
