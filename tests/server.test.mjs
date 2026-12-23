import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER, VERSION, SERVICE } from "../lib/sites.mjs"
import { scriptedFetch, fixedNow } from "./helpers.mjs"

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

async function boot(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "acb-server-"))
  const service = await startService({
    port: 0, configDir: dir, enableScheduler: false,
    openImpl: async () => ({ opened: true }),
    openInCdpImpl: async () => null,
    launchBrowserImpl: async () => ({ ok: true, port: 9222, urls: [], stub: true }),
    takeoverImpl: async () => ({ status: "stub" }),
    persistCookiesImpl: async () => ({ ok: false, persisted: 0, skipped: "test-stub" }),
    ...opts,
  })
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  assert.ok(key, "page key injected")
  return { dir, service, base, key, home }
}

const auth = (key, extra = {}) => ({ [KEY_HEADER]: key, ...extra })

test("ping and health are public and report version/identity", async (t) => {
  const { base } = await boot(t)
  for (const path of ["/api/ping", "/api/health"]) {
    const res = await raw(base, path)
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.service, SERVICE)
    assert.equal(body.version, VERSION)
    assert.ok(body.storeIdentity)
    assert.ok(body.instance)
  }
})

test("OPTIONS preflight succeeds without key and advertises headers", async (t) => {
  const { base } = await boot(t)
  const res = await raw(base, "/api/state", { method: "OPTIONS", headers: { origin: "null", "access-control-request-headers": "x-acb-key" } })
  assert.equal(res.status, 204)
  assert.ok(res.headers["access-control-allow-methods"].includes("POST"))
  assert.ok(res.headers["access-control-allow-headers"].includes("x-acb-key"))
})

test("key gate rejects missing and wrong keys", async (t) => {
  const { base, key } = await boot(t)
  assert.equal((await raw(base, "/api/state")).status, 401)
  assert.equal((await raw(base, "/api/state", { headers: auth("wrong-key") })).status, 401)
  assert.equal((await raw(base, "/api/state", { headers: auth(key) })).status, 200)
})

test("Host and Origin gates", async (t) => {
  const { base, key } = await boot(t)
  assert.equal((await raw(base, "/api/state", { headers: { ...auth(key), host: "evil.example" } })).status, 403)
  assert.equal((await raw(base, "/api/state", { headers: { ...auth(key), origin: "https://evil.example" } })).status, 403)
  const opaque = await raw(base, "/api/state", { headers: { ...auth(key), origin: "null" } })
  assert.equal(opaque.status, 200)
  assert.equal(opaque.headers["access-control-allow-origin"], "null")
  const script = await raw(base, "/ui/app.js", { headers: { origin: "null" } })
  assert.equal(script.status, 200)
  assert.equal(script.headers["access-control-allow-origin"], "null")
})

test("state payload has full shape and never exposes secrets", async (t) => {
  const { base, key } = await boot(t)
  const body = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(body.sites.length, 16)
  assert.deepEqual(body.accounts, [])
  assert.ok(body.settings)
  assert.equal(body.selectedSiteId, "omniai")
  assert.equal(body.sites.some((s) => s.id === "anyrouter"), true)
  assert.ok(body.today)
  assert.deepEqual(body.quotaLedger, [])
  assert.deepEqual(body.history, [])
  assert.equal(body.version, VERSION)
})

test("body limit and malformed json are controlled errors", async (t) => {
  const { base, key } = await boot(t)
  const big = JSON.stringify({ siteId: "omniai", label: "x", secret: "A".repeat(70 * 1024) })
  const tooBig = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: big })
  assert.equal(tooBig.status, 413)
  const bad = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{not json" })
  assert.equal(bad.status, 400)
  assert.equal((await raw(base, "/api/nope", { headers: auth(key) })).status, 404)
})

test("static traversal is blocked and CSP pins the actual port", async (t) => {
  const { base, home } = await boot(t)
  assert.equal((await raw(base, "/ui/%2e%2e%2flib%2fstore.mjs")).status, 404)
  assert.equal((await raw(base, "/ui/../lib/store.mjs")).status, 404)
  const csp = home.headers["content-security-policy"]
  assert.ok(csp.includes("frame-ancestors"))
  assert.ok(csp.includes("script-src 'self'"))
  // CSP 必须钉在真正监听的端口上，不用通配端口把任意本机服务纳入可执行来源。
  const port = new URL(base).port
  assert.ok(csp.includes(`http://127.0.0.1:${port}`))
  assert.equal(csp.includes("http://127.0.0.1:*"), false)
  assert.ok(csp.includes("connect-src 'self'"))
  assert.equal(home.headers["x-content-type-options"], "nosniff")
  const asset = await raw(base, "/ui/app.js")
  assert.ok(asset.headers["content-security-policy"].includes(`http://127.0.0.1:${port}`))
})

test("account CRUD keeps secret out of API and state file", async (t) => {
  const { base, key, dir } = await boot(t)
  const save = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai", label: "A", credential: { kind: "bearer", value: "SERVER_SECRET_TOKEN" } }) })
  assert.equal(save.status, 200)
  const account = JSON.parse(save.body).account
  assert.equal(account.hasSecret, true)
  assert.equal("secret" in account, false)
  assert.equal("credential" in account, false)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.accounts[0].hasSecret, true)
  assert.equal(JSON.stringify(state).includes("SERVER_SECRET_TOKEN"), false)
  assert.equal(readFileSync(join(dir, "aicoding-console-state.json"), "utf8").includes("SERVER_SECRET_TOKEN"), false)
  assert.ok(readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8").includes("SERVER_SECRET_TOKEN"))
  const del = await raw(base, `/api/accounts/${account.id}`, { method: "DELETE", headers: auth(key) })
  assert.equal(del.status, 200)
  assert.equal(readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8").includes("SERVER_SECRET_TOKEN"), false)
})

test("OmniAi Sub2API checkin refreshes credentials and persists result/ledger/completed", async (t) => {
  const record = []
  const fetchImpl = scriptedFetch([
    { method: "POST", includes: "/api/v1/auth/refresh", body: { code: 0, data: { access_token: "AT1", refresh_token: "RT2", expires_in: 3600 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, username: "u", balance: 1.5 } } },
    { method: "GET", includes: "/api/checkin/status", body: { code: 0, data: { enabled: true, checked_in: false, can_checkin: true, period_key: "2026-12-06", amount: 0.2, history: [] } } },
    { method: "POST", includes: "/api/checkin", body: { code: 0, data: { reward_amount: 0.2 } } },
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, data: { id: 42, username: "u", balance: 1.7 } } },
  ], { record })
  const now = fixedNow()
  const { base, key, dir } = await boot(t, { fetchImpl, now })
  const saved = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai", label: "A", credential: { kind: "refresh", refreshToken: "RT" } }) })
  assert.equal(saved.status, 200)
  const account = JSON.parse(saved.body).account
  const run = await raw(base, "/api/checkin", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai" }) })
  assert.equal(run.status, 200)
  const result = JSON.parse(run.body)
  assert.equal(result.summary.outcome, "ok")
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].outcome, "success")
  assert.equal(result.results[0].posted, true)
  assert.equal(result.results[0].serverCheckedIn, true)
  assert.equal(result.results[0].balanceBeforeQuota, 750000)
  assert.equal(result.results[0].balanceQuota, 850000)
  assert.equal(result.results[0].rewardQuota, 100000)
  assert.deepEqual(record.map((r) => [r.method, new URL(r.url).pathname]), [
    ["POST", "/api/v1/auth/refresh"], ["GET", "/api/v1/auth/me"], ["GET", "/api/checkin/status"],
    ["POST", "/api/checkin"], ["GET", "/api/v1/auth/me"],
  ])
  assert.ok(record.every((r) => new URL(r.url).origin === "https://sub.omniai.cc"))
  assert.deepEqual(JSON.parse(record[0].body), { refresh_token: "RT" })
  assert.ok(record.slice(1).every((r) => r.headers.Authorization === "Bearer AT1"))
  const credential = JSON.parse(readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8")).credentials[account.id]
  assert.equal(credential.refreshToken, "RT2")
  assert.equal(credential.accessToken, "AT1")
  assert.equal(credential.expiresAt, now() + 3600000)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.sites.find((s) => s.id === "omniai").lastResult.outcome, "success")
  assert.equal(state.sites.find((s) => s.id === "omniai").completed[account.id], "2026-12-06")
  assert.equal(state.quotaLedger.length, 1)
  const ledger = JSON.parse((await raw(base, "/api/quota-ledger", { headers: auth(key) })).body)
  assert.equal(ledger.records.length, 1)
  assert.equal(ledger.records[0].siteId, "omniai")
  assert.equal(ledger.records[0].localAccountId, account.id)
  assert.equal(ledger.records[0].beforeQuota, 750000)
  assert.equal(ledger.records[0].afterQuota, 850000)
  assert.equal(ledger.records[0].apiStatus, "success")
  const history = JSON.parse((await raw(base, "/api/history", { headers: auth(key) })).body)
  assert.equal(history.history.length, 1)
  assert.equal(history.history[0].accountId, account.id)
  assert.equal(history.history[0].outcome, "success")
  const persisted = JSON.parse(readFileSync(join(dir, "aicoding-console-state.json"), "utf8"))
  assert.equal(persisted.sites.omniai.completed[account.id], "2026-12-06")
  assert.deepEqual(persisted.sites.omniai.quotaRecords, ledger.records)
})

test("registered AnyRouter selection persists and its site routes resolve", async (t) => {
  const record = []
  const { base, key, dir } = await boot(t, { fetchImpl: scriptedFetch([], { record }) })
  writeFileSync(join(dir, "aicoding-console-state.json"), JSON.stringify({ version: 2, selectedSiteId: "anyrouter" }), "utf8")
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.selectedSiteId, "anyrouter")
  const sites = JSON.parse((await raw(base, "/api/sites", { headers: auth(key) })).body).sites
  assert.equal(sites.some((s) => s.id === "anyrouter"), true)
  assert.equal((await raw(base, "/api/sites/anyrouter", { headers: auth(key) })).status, 200)
  const moved = await raw(base, "/api/sites/xingchi/select", { method: "POST", headers: auth(key) })
  assert.equal(moved.status, 200)
  assert.deepEqual(record, [], "site metadata routes must never reach upstream")
})

test("open endpoint only allows registered site origins", async (t) => {
  const { base, key } = await boot(t)
  const ok = await raw(base, "/api/open", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai" }) })
  assert.equal(ok.status, 200)
  assert.ok(JSON.parse(ok.body).url.startsWith("https://sub.omniai.cc"))
  assert.equal(JSON.parse(ok.body).opened, true)
  const evil = await raw(base, "/api/open", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai", url: "https://evil.example/x" }) })
  assert.equal(evil.status, 400)
})

test("open on cookie site uses injected browser implementations only (never real Chrome)", async (t) => {
  const calls = { cdp: 0, launch: 0, takeover: 0, external: 0, persist: 0 }
  const { base, key } = await boot(t, {
    openImpl: async () => { calls.external++; return { opened: true, method: "stub-external" } },
    openInCdpImpl: async () => { calls.cdp++; return null },
    launchBrowserImpl: async ({ configDir, urls }) => {
      calls.launch++
      assert.ok(configDir, "launch receives the temp store dir, not the real profile")
      assert.equal(urls.length, 1)
      assert.ok(urls[0].startsWith("https://sub.omniai.cc/"), `registered omniai url expected, got ${urls[0]}`)
      return { ok: true, port: 9222, urls, stub: true }
    },
    takeoverImpl: async ({ configDir }) => { calls.takeover++; assert.ok(configDir); return { status: "stub" } },
    persistCookiesImpl: async () => { calls.persist++; return { ok: false, persisted: 0 } },
  })
  const res = await raw(base, "/api/open", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "omniai" }) })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).opened, true)
  assert.equal(calls.cdp, 2, "probe CDP before and after launching the debug browser")
  assert.equal(calls.takeover, 1)
  assert.equal(calls.launch, 1)
  assert.equal(calls.external, 1, "stub CDP never reports a live endpoint, so the default opener stub is used")
})

test("browser launch and takeover routes call injected implementations", async (t) => {
  const calls = { launch: 0, takeover: 0 }
  const { base, key } = await boot(t, {
    launchBrowserImpl: async (input) => { calls.launch++; return { ok: true, stub: true, urls: input.urls } },
    takeoverImpl: async (input) => { calls.takeover++; return { status: "stub", configDir: input.configDir } },
  })
  const launched = await raw(base, "/api/browser-accounts/launch", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(launched.status, 200)
  assert.deepEqual(JSON.parse(launched.body).urls, ["about:blank"])
  const takeover = await raw(base, "/api/browser-accounts/takeover", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(takeover.status, 200)
  assert.equal(calls.launch, 1)
  assert.equal(calls.takeover, 1)
})

test("test process default guard refuses real browser launch and cookie persistence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-server-guard-"))
  const service = await startService({ port: 0, configDir: dir, enableScheduler: false })
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  assert.ok(key)
  const launch = await raw(base, "/api/browser-accounts/launch", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(launch.status, 503)
  assert.match(JSON.parse(launch.body).message, /disabled in test process/)
  const persist = await raw(base, "/api/browser-accounts/persist", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(persist.status, 200)
  assert.equal(JSON.parse(persist.body).skipped, "test-process")
})

test("read-site imports available browser state and flags New API cookie-only login", async (t) => {
  const pages = [
    { url: "https://nbapi.moyuhut.top/checkin", origin: "https://nbapi.moyuhut.top", values: { auth_token: "nbapi-live-token-123456", auth_user: JSON.stringify({ id: 2024 }) } },
  ]
  const { base, key } = await boot(t, {
    browserAccountsOptions: { localRead: false, readPages: async () => pages },
  })
  const nbapi = await raw(base, "/api/browser-accounts/read-site", {
    method: "POST", headers: { ...auth(key), "content-type": "application/json" },
    body: JSON.stringify({ siteId: "nbapi", refresh: true }),
  })
  assert.equal(nbapi.status, 200)
  const nbapiBody = JSON.parse(nbapi.body)
  assert.equal(nbapiBody.imported, 1)
  assert.equal(nbapiBody.candidateCount, 1)
  const openastra = await raw(base, "/api/browser-accounts/read-site", {
    method: "POST", headers: { ...auth(key), "content-type": "application/json" },
    body: JSON.stringify({ siteId: "openastra", refresh: true }),
  })
  assert.equal(openastra.status, 200)
  const openastraBody = JSON.parse(openastra.body)
  assert.equal(openastraBody.imported, 0)
  assert.equal(openastraBody.needsCookie, true)
})

test("settings update normalizes and scheduler endpoint responds", async (t) => {
  const { base, key } = await boot(t)
  const patch = await raw(base, "/api/settings", { method: "PATCH", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ enabled: false, time: "09:30" }) })
  assert.equal(patch.status, 200)
  const settings = JSON.parse(patch.body).settings
  assert.equal(settings.enabled, false)
  assert.equal(settings.time, "09:30")
  const sched = await raw(base, "/api/scheduler", { headers: auth(key) })
  assert.equal(sched.status, 200)
  assert.ok(JSON.parse(sched.body).sites.omniai)
})
