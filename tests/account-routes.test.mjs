import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER } from "../lib/sites.mjs"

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
  const dir = mkdtempSync(join(tmpdir(), "acb-account-routes-"))
  const service = await startService({ port: 0, configDir: dir, enableScheduler: false, ...opts })
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  assert.ok(key, "page key injected")
  return { dir, service, base, key }
}

const auth = (key, extra = {}) => ({ [KEY_HEADER]: key, "content-type": "application/json", ...extra })
const jsonBody = (value) => JSON.stringify(value)

async function createAccount(base, key, input) {
  const res = await raw(base, "/api/accounts", { method: "POST", headers: auth(key), body: jsonBody(input) })
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body).account
}

test("PATCH /api/accounts/:id updates profile fields and keeps disabled credentials", async (t) => {
  const { base, key } = await boot(t)
  const account = await createAccount(base, key, {
    siteId: "omniai", label: "old", enabled: true,
    credential: { kind: "bearer", value: "PATCH_DO_NOT_LEAK" },
  })
  const patch = await raw(base, `/api/accounts/${encodeURIComponent(account.id)}`, {
    method: "PATCH", headers: auth(key),
    body: jsonBody({ label: "new", enabled: false, tags: ["vip", "daily"], group: "team", note: "note" }),
  })
  assert.equal(patch.status, 200, patch.body)
  const patched = JSON.parse(patch.body).account
  assert.equal(patched.label, "new")
  assert.equal(patched.enabled, false)
  assert.deepEqual(patched.tags, ["vip", "daily"])
  assert.equal(patched.group, "team")
  assert.equal(patched.note, "note")
  assert.equal(patched.hasSecret, true)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  const saved = state.accounts.find((a) => a.id === account.id)
  assert.equal(saved.enabled, false)
  assert.equal(saved.hasSecret, true)
  assert.equal(JSON.stringify(state).includes("PATCH_DO_NOT_LEAK"), false)
  const forbidden = await raw(base, `/api/accounts/${encodeURIComponent(account.id)}`, {
    method: "PATCH", headers: auth(key), body: jsonBody({ siteId: "xingchi" }),
  })
  assert.equal(forbidden.status, 400)
})

test("POST /api/accounts/bulk validates all ids first, dedupes, caps at 200, and returns 404 for unknown ids", async (t) => {
  const { base, key } = await boot(t)
  const a1 = await createAccount(base, key, { siteId: "omniai", label: "a1" })
  const a2 = await createAccount(base, key, { siteId: "omniai", label: "a2" })
  const ids = [a1.id, a2.id]
  const disabled = await raw(base, "/api/accounts/bulk", { method: "POST", headers: auth(key), body: jsonBody({ ids: [...ids, a1.id], action: "disable" }) })
  assert.equal(disabled.status, 200, disabled.body)
  const disabledBody = JSON.parse(disabled.body)
  assert.ok([disabledBody.updated, disabledBody.count, disabledBody.affected].some((n) => n === 2))
  let state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.accounts.filter((a) => a.enabled === false).length, 2)
  const unknown = await raw(base, "/api/accounts/bulk", { method: "POST", headers: auth(key), body: jsonBody({ ids: [a1.id, "missing"], action: "enable" }) })
  assert.equal(unknown.status, 404)
  state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.accounts.find((a) => a.id === a1.id).enabled, false, "bulk must not partially apply after unknown id")
  for (const input of [
    { ids: [], action: "enable" },
    { ids: "a1", action: "enable" },
    { ids: [a1.id], action: "restart" },
    { ids: Array.from({ length: 201 }, (_, i) => `x${i}`), action: "enable" },
    { action: "enable" },
  ]) {
    const res = await raw(base, "/api/accounts/bulk", { method: "POST", headers: auth(key), body: jsonBody(input) })
    assert.equal(res.status, 400, JSON.stringify(input))
  }
  const enabled = await raw(base, "/api/accounts/bulk", { method: "POST", headers: auth(key), body: jsonBody({ ids, action: "enable" }) })
  assert.equal(enabled.status, 200, enabled.body)
  state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.accounts.every((a) => a.enabled), true)
  const deleted = await raw(base, "/api/accounts/bulk", { method: "POST", headers: auth(key), body: jsonBody({ ids: [a1.id], action: "delete" }) })
  assert.equal(deleted.status, 200, deleted.body)
  state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.accounts.some((a) => a.id === a1.id), false)
})

test("GET /api/export returns version 1 public accounts and settings with no credentials", async (t) => {
  const { base, key, dir } = await boot(t)
  await createAccount(base, key, {
    siteId: "omniai", label: "export", tags: ["a"], group: "g", note: "n",
    credential: { kind: "bearer", value: "EXPORT_DO_NOT_LEAK" },
  })
  const res = await raw(base, "/api/export", { headers: auth(key) })
  assert.equal(res.status, 200, res.body)
  const body = JSON.parse(res.body)
  assert.equal(body.version, 1)
  assert.ok(body.exportedAt)
  assert.ok(body.settings)
  assert.equal(body.accounts.length, 1)
  assert.equal(body.accounts[0].label, "export")
  assert.deepEqual(body.accounts[0].tags, ["a"])
  assert.equal("hasSecret" in body.accounts[0], false)
  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes("EXPORT_DO_NOT_LEAK"), false)
  assert.equal(serialized.includes("hasSecret"), false)
  assert.equal(readFileSync(join(dir, "aicoding-console-credentials.json"), "utf8").includes("EXPORT_DO_NOT_LEAK"), true)
})

test("POST /api/accounts rejects any hostAccount field from manual API", async (t) => {
  const { base, key } = await boot(t)
  const res = await raw(base, "/api/accounts", {
    method: "POST", headers: auth(key),
    body: jsonBody({ siteId: "omniai", label: "forged", hostAccount: { providerId: "omniai", accountKey: "omniai" } }),
  })
  assert.equal(res.status, 400)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.deepEqual(state.accounts, [])
})

test("POST /api/checkin accountIds only runs specified enabled accounts and validates fully", async (t) => {
  const { base, key } = await boot(t, { fetchImpl: async () => { throw new Error("unexpected-network") } })
  const a1 = await createAccount(base, key, { siteId: "keyruo", label: "run-manual" })
  const a2 = await createAccount(base, key, { siteId: "keyruo", label: "disabled" })
  await raw(base, `/api/accounts/${encodeURIComponent(a2.id)}`, { method: "PATCH", headers: auth(key), body: jsonBody({ enabled: false }) })
  const run = await raw(base, "/api/checkin", { method: "POST", headers: auth(key), body: jsonBody({ accountIds: [a1.id, a2.id] }) })
  assert.equal(run.status, 200, run.body)
  const result = JSON.parse(run.body)
  assert.ok(Array.isArray(result.results))
  assert.ok(result.results.every((r) => r.accountId === a1.id), "only specified enabled account is scheduled")
  assert.equal(result.results.some((r) => r.accountId === a2.id), false)
  for (const input of [{ accountIds: [] }, { accountIds: "a1" }, { accountIds: [a1.id, "missing"] }]) {
    const invalid = await raw(base, "/api/checkin", { method: "POST", headers: auth(key), body: jsonBody(input) })
    assert.ok([400, 404].includes(invalid.status), `${JSON.stringify(input)} -> ${invalid.status}`)
  }
})

test("POST /api/balance accountIds only runs specified enabled accounts and validates fully", async (t) => {
  const { base, key } = await boot(t, { fetchImpl: async () => { throw new Error("unexpected-network") } })
  const a1 = await createAccount(base, key, { siteId: "keyruo", label: "run-manual" })
  const a2 = await createAccount(base, key, { siteId: "keyruo", label: "disabled" })
  await raw(base, `/api/accounts/${encodeURIComponent(a2.id)}`, { method: "PATCH", headers: auth(key), body: jsonBody({ enabled: false }) })
  const run = await raw(base, "/api/balance", { method: "POST", headers: auth(key), body: jsonBody({ accountIds: [a1.id, a2.id] }) })
  assert.equal(run.status, 200, run.body)
  const result = JSON.parse(run.body)
  assert.ok(Array.isArray(result.results))
  assert.ok(result.results.every((r) => r.accountId === a1.id), "only specified enabled account is scheduled")
  assert.equal(result.results.some((r) => r.accountId === a2.id), false)
  for (const input of [{ accountIds: [] }, { accountIds: "a1" }, { accountIds: [a1.id, "missing"] }]) {
    const invalid = await raw(base, "/api/balance", { method: "POST", headers: auth(key), body: jsonBody(input) })
    assert.ok([400, 404].includes(invalid.status), `${JSON.stringify(input)} -> ${invalid.status}`)
  }
})
