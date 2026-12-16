import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER, VERSION, SERVICE } from "../lib/sites.mjs"
import { scriptedFetch } from "./helpers.mjs"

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
  const service = await startService({ port: 0, configDir: dir, enableScheduler: false, ...opts })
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
  assert.equal((await raw(base, "/api/state", { headers: { ...auth(key), origin: "null" } })).status, 200)
})

test("state payload has full shape and never exposes secrets", async (t) => {
  const { base, key } = await boot(t)
  const body = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(body.sites.length, 14)
  assert.deepEqual(body.accounts, [])
  assert.ok(body.settings)
  assert.ok(body.selectedSiteId)
  assert.ok(body.today)
  assert.deepEqual(body.quotaLedger, [])
  assert.deepEqual(body.history, [])
  assert.equal(body.version, VERSION)
})

test("body limit and malformed json are controlled errors", async (t) => {
  const { base, key } = await boot(t)
  const big = JSON.stringify({ siteId: "anyrouter", label: "x", secret: "A".repeat(70 * 1024) })
  const tooBig = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: big })
  assert.equal(tooBig.status, 413)
  const bad = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: "{not json" })
  assert.equal(bad.status, 400)
  assert.equal((await raw(base, "/api/nope", { headers: auth(key) })).status, 404)
})

test("static traversal is blocked and CSP is present", async (t) => {
  const { base, home } = await boot(t)
  assert.equal((await raw(base, "/ui/%2e%2e%2flib%2fstore.mjs")).status, 404)
  assert.equal((await raw(base, "/ui/../lib/store.mjs")).status, 404)
  const csp = home.headers["content-security-policy"]
  assert.ok(csp.includes("frame-ancestors"))
  assert.ok(csp.includes("script-src 'self'"))
  assert.equal(home.headers["x-content-type-options"], "nosniff")
})

test("account CRUD keeps secret out of API and state file", async (t) => {
  const { base, key, dir } = await boot(t)
  const save = await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "anyrouter", label: "A", credential: { kind: "bearer", value: "SERVER_SECRET_TOKEN" } }) })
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

test("checkin runs the protocol and persists result/ledger/completed", async (t) => {
  const fetchImpl = scriptedFetch([
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1000, used_quota: 0 } } },
    { method: "GET", includes: "/api/user/checkin?", body: { success: true, data: { stats: { checked_in_today: false, records: [] } } } },
    { method: "POST", includes: "/api/user/checkin", body: { success: true, message: "签到成功", data: { quota_awarded: 100 } } },
    { method: "GET", includes: "/api/user/self", body: { success: true, data: { id: 1, username: "u", quota: 1100, used_quota: 0 } } },
  ])
  const { base, key } = await boot(t, { fetchImpl })
  await raw(base, "/api/accounts", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "anyrouter", label: "A", credential: { kind: "bearer", value: "TOKEN" } }) })
  const run = await raw(base, "/api/checkin", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "anyrouter" }) })
  assert.equal(run.status, 200)
  const result = JSON.parse(run.body)
  assert.equal(result.summary.outcome, "ok")
  assert.equal(result.results[0].outcome, "success")
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.sites.find((s) => s.id === "anyrouter").lastResult.outcome, "success")
  assert.ok(state.quotaLedger.length >= 1)
  const ledger = JSON.parse((await raw(base, "/api/quota-ledger", { headers: auth(key) })).body)
  assert.ok(ledger.records.length >= 1)
  const history = JSON.parse((await raw(base, "/api/history", { headers: auth(key) })).body)
  assert.ok(history.history.length >= 1)
})

test("open endpoint only allows registered site origins", async (t) => {
  const { base, key } = await boot(t)
  const ok = await raw(base, "/api/open", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "anyrouter" }) })
  assert.equal(ok.status, 200)
  assert.ok(JSON.parse(ok.body).url.startsWith("https://anyrouter.top"))
  const evil = await raw(base, "/api/open", { method: "POST", headers: { ...auth(key), "content-type": "application/json" }, body: JSON.stringify({ siteId: "anyrouter", url: "https://evil.example/x" }) })
  assert.equal(evil.status, 400)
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
  assert.ok(JSON.parse(sched.body).sites.anyrouter)
})
