import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER } from "../lib/sites.mjs"
import { fixedNow, scriptedFetch } from "./helpers.mjs"

function raw(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path)
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let data = ""
      res.on("data", (chunk) => { data += chunk })
      res.on("end", () => resolve({ status: res.statusCode, body: data }))
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function auth(uid, access = `console-access-${uid}`) {
  return { type: "oauth", uid, accountId: `person-${uid}`, access, refresh: `private-refresh-${uid}`, key: `sk-inference-${uid}`, expires: 9999999999999 }
}

const secrets = (source) => Object.values(source).flatMap((entry) =>
  [entry.access, entry.refresh, entry.key, entry.accessToken, entry.refreshToken].filter((value) => typeof value === "string"))

async function boot(t, { readHostAccounts, getAuth, fetchImpl = async () => { throw new Error("unexpected network") }, now = fixedNow() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acb-host-routes-"))
  let service
  try {
    service = await startService({
      port: 0, configDir: dir, enableScheduler: false, fetchImpl, now,
      hostAccountsOptions: { readHostAccounts, getAuth },
    })
    const base = `http://127.0.0.1:${service.port}`
    const home = await raw(base, "/")
    const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
    assert.ok(key, "page key injected")
    return { dir, service, base, key }
  } catch (error) {
    if (service) await service.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

function bootCleanup(t, context) {
  t.after(async () => {
    await context.service.close()
    await rm(context.dir, { recursive: true, force: true })
  })
}

const authHeaders = (key, extra = {}) => ({ [KEY_HEADER]: key, "content-type": "application/json", ...extra })
const post = (base, path, key, value = {}) => raw(base, path, { method: "POST", headers: authHeaders(key), body: JSON.stringify(value) })

test("GET /api/host-accounts previews host slots without secrets, then POST imports idempotently", async (t) => {
  const source = { omniai: auth("1"), "omniai#second": auth("2"), keyruo: auth("3"), unrelated: { access: "unrelated-secret" } }
  const context = await boot(t, { readHostAccounts: async () => source })
  bootCleanup(t, context)
  const { base, key, dir } = context
  const hostSecrets = [...secrets(source.omniai), ...secrets(source["omniai#second"]), ...secrets(source.keyruo), "unrelated-secret"]

  const previewRes = await raw(base, "/api/host-accounts", { headers: authHeaders(key) })
  assert.equal(previewRes.status, 200)
  const preview = JSON.parse(previewRes.body)
  assert.equal(preview.accounts.length, 2)
  assert.equal(preview.imported, 0)
  assert.equal(preview.existing, 0)
  assert.deepEqual(preview.skipped.map((s) => s.reason), ["manual_only"])
  assert.ok(preview.accounts.every((item) => item.account.hasSecret && !("secret" in item.account) && !("credential" in item.account)))
  assert.ok(hostSecrets.every((secret) => !previewRes.body.includes(secret)), "preview must not contain host secrets")

  const stateBefore = JSON.parse((await raw(base, "/api/state", { headers: authHeaders(key) })).body)
  assert.deepEqual(stateBefore.accounts, [], "preview must not mutate state")

  const firstRes = await post(base, "/api/host-accounts/import", key)
  assert.equal(firstRes.status, 200)
  const first = JSON.parse(firstRes.body)
  assert.equal(first.imported, 2)
  assert.equal(first.existing, 0)
  assert.deepEqual(first.accounts.map((item) => item.reason), ["imported", "imported"])

  const secondRes = await post(base, "/api/host-accounts/import", key)
  assert.equal(secondRes.status, 200)
  const second = JSON.parse(secondRes.body)
  assert.equal(second.imported, 0)
  assert.equal(second.existing, 2)
  assert.deepEqual(second.accounts.map((item) => item.reason), ["existing", "existing"])

  const state = JSON.parse(await readFile(join(dir, "aicoding-console-state.json"), "utf8"))
  assert.equal(state.accounts.length, 2)
  assert.ok(state.accounts.every((account) => account.hostAccount && !("access" in account) && !("refresh" in account) && !("accessToken" in account) && !("refreshToken" in account)))
  assert.deepEqual(state.accounts.map((account) => account.hostAccount.providerId), ["omniai", "omniai"])
  const persisted = await readFile(join(dir, "aicoding-console-state.json"), "utf8")
  const credentials = await readFile(join(dir, "aicoding-console-credentials.json"), "utf8").catch(() => "")
  assert.ok(hostSecrets.every((secret) => !persisted.includes(secret) && !credentials.includes(secret)), "no local credential file may copy host secrets")
  assert.ok(hostSecrets.every((secret) => !secondRes.body.includes(secret)), "import response must not contain host secrets")
})

test("POST /api/balance follows freshly rotated host access; expired host access returns login_required with zero fetches", async (t) => {
  const source = { omniai: auth("1", "access-before") }
  const record = []
  const now = fixedNow()
  const fetchImpl = scriptedFetch([
    // 归属守卫要求上游返回的账号与保存的 User ID 一致；这里用与 fixture 相同的 uid=1。
    { method: "GET", includes: "/api/v1/auth/me", body: { code: 0, username: "host-user", balance: 1.5, data: { id: "1", username: "host-user", balance: 1.5 } } },
  ], { record })
  const context = await boot(t, { readHostAccounts: async () => source, fetchImpl, now })
  bootCleanup(t, context)
  const { base, key } = context

  const imported = JSON.parse((await post(base, "/api/host-accounts/import", key)).body)
  const account = imported.accounts.find((item) => item.reason === "imported").account
  source.omniai.access = "access-rotated"
  source.omniai.refresh = "refresh-rotated-one-time"

  const fresh = await post(base, "/api/balance", key, { accountId: account.id })
  assert.equal(fresh.status, 200)
  const body = JSON.parse(fresh.body)
  assert.equal(body.summary.outcome, "ok")
  assert.equal(body.results[0].outcome, "ready")
  assert.equal(body.results[0].account.id, "1")
  assert.equal(body.results[0].balanceQuota, 750000)
  assert.equal(record.length, 1)
  assert.equal(record[0].method, "GET")
  assert.equal(new URL(record[0].url).pathname, "/api/v1/auth/me")
  assert.equal(record[0].headers.Authorization, "Bearer access-rotated")

  source.omniai.expires = now() - 1000
  record.length = 0
  const expired = await post(base, "/api/balance", key, { accountId: account.id })
  assert.equal(expired.status, 200)
  const expiredBody = JSON.parse(expired.body)
  assert.equal(expiredBody.summary.outcome, "failed")
  assert.equal(expiredBody.results.length, 1)
  assert.equal(expiredBody.results[0].outcome, "login_required")
  assert.equal(expiredBody.results[0].message, "magpie 登录状态不可用或已过期，请先在 magpie 刷新登录后重试。")
  assert.deepEqual(record, [], "expired host tokens must not cause upstream fetches")
})

test("POST /api/accounts rejects invalid credential kinds and kinds unsupported by the site", async (t) => {
  const context = await boot(t, { readHostAccounts: async () => ({}) })
  bootCleanup(t, context)
  const { base, key } = context
  const invalid = await post(base, "/api/accounts", key, { siteId: "omniai", label: "A", credential: { kind: "bogus", value: "x" } })
  assert.equal(invalid.status, 400)
  assert.match(JSON.parse(invalid.body).error, /invalid credential kind/)
  const unsupported = await post(base, "/api/accounts", key, { siteId: "keyruo", label: "B", credential: { kind: "bearer", value: "x" } })
  assert.equal(unsupported.status, 400)
  assert.match(JSON.parse(unsupported.body).error, /not supported by this site/)
  const state = JSON.parse((await raw(base, "/api/state", { headers: authHeaders(key) })).body)
  assert.deepEqual(state.accounts, [])
})

test("POST /api/accounts rejects manual hostAccount references", async (t) => {
  const context = await boot(t, { readHostAccounts: async () => ({}) })
  bootCleanup(t, context)
  const { base, key } = context
  const spoof = await post(base, "/api/accounts", key, {
    siteId: "omniai", label: "spoofed", credential: { kind: "bearer", value: "manual-token" },
    hostAccount: { providerId: "omniai", accountKey: "omniai" },
  })
  assert.equal(spoof.status, 400)
  assert.match(JSON.parse(spoof.body).error, /host references must be imported from magpie/i)
  const state = JSON.parse((await raw(base, "/api/state", { headers: authHeaders(key) })).body)
  assert.deepEqual(state.accounts, [], "manual host references must never be persisted")
})
