// 服务层加固回归：密钥分发边界、原型名输入、坏编码、历史游标、预算与取消、关闭截止、占位复位。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import net from "node:net"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER } from "../lib/sites.mjs"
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
  const dir = mkdtempSync(join(tmpdir(), "acb-hardening-"))
  const service = await startService({ port: 0, configDir: dir, enableScheduler: false, ...opts })
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  assert.ok(key, "page key injected")
  return { dir, service, base, key }
}
const auth = (key, extra = {}) => ({ [KEY_HEADER]: key, ...extra })
const post = (base, path, key, payload, extra = {}) => raw(base, path, {
  method: "POST", headers: { ...auth(key), "content-type": "application/json", ...extra }, body: JSON.stringify(payload),
})

test("首页密钥不对 opaque origin 可读取，跨站 fetch 也拿不到密钥", async (t) => {
  const { base, key } = await boot(t)
  const opaque = await raw(base, "/", { headers: { origin: "null", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" } })
  assert.equal(opaque.status, 200)
  // 没有 ACAO，浏览器里的跨站脚本读不到响应体。
  assert.equal(opaque.headers["access-control-allow-origin"], undefined)
  // 纵深防御：dest=empty 的 fetch 连密钥都不注入。
  assert.equal(opaque.body.includes(key), false)
  const preflight = await raw(base, "/", { method: "OPTIONS", headers: { origin: "null", "access-control-request-headers": "x-acb-key" } })
  assert.equal(preflight.headers["access-control-allow-origin"], undefined)
  // 真正的 iframe 导航仍然拿得到密钥，页面功能不受影响。
  const nav = await raw(base, "/", { headers: { "sec-fetch-dest": "iframe" } })
  assert.ok(nav.body.includes(key))
  // API 与 module 脚本仍需对 opaque origin 回显，否则受限 iframe 里页面空白。
  const api = await raw(base, "/api/ping", { headers: { origin: "null" } })
  assert.equal(api.headers["access-control-allow-origin"], "null")
  const script = await raw(base, "/ui/app.js", { headers: { origin: "null" } })
  assert.equal(script.headers["access-control-allow-origin"], "null")
})

test("原型名 siteId 与账号 id 全链路被拒绝，凭据不会被静默丢弃", async (t) => {
  const { base, key, dir } = await boot(t)
  for (const name of ["__proto__", "constructor", "prototype"]) {
    assert.equal((await post(base, `/api/sites/${name}/select`, key, {})).status, 400, `select ${name}`)
    assert.equal((await raw(base, `/api/history?siteId=${name}`, { headers: auth(key) })).status, 200, `history ${name}`)
    assert.deepEqual(JSON.parse((await raw(base, `/api/history?siteId=${name}`, { headers: auth(key) })).body).history, [])
    assert.equal((await raw(base, `/api/quota-ledger?siteId=${name}`, { headers: auth(key) })).status, 200, `ledger ${name}`)
    assert.equal((await post(base, "/api/checkin", key, { siteId: name })).status, 400, `checkin ${name}`)
    assert.equal((await post(base, "/api/open", key, { siteId: name })).status, 400, `open ${name}`)
    const save = await post(base, "/api/accounts", key, { id: name, siteId: "omniai", label: "X", credential: { kind: "bearer", value: "PROBE_SECRET_VALUE" } })
    assert.equal(save.status, 400, `account id ${name}`)
  }
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.deepEqual(state.accounts, [])
  assert.equal(state.selectedSiteId, "omniai")
  const credFile = join(dir, "credentials.json")
  if (existsSync(credFile)) assert.equal(readFileSync(credFile, "utf8").includes("PROBE_SECRET_VALUE"), false)
})

test("路径坏百分号编码返回 400 而不是 500", async (t) => {
  const { base, key } = await boot(t)
  const bad = await raw(base, "/api/accounts/%E0%A4%A", { method: "PATCH", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(bad.status, 400)
  assert.equal((await raw(base, "/api/sites/%ff/select", { method: "POST", headers: auth(key) })).status, 400)
})

test("历史游标 before 只返回更旧记录，翻完给出 exhausted", async (t) => {
  const rules = [
    { includes: "/api/user/self", body: { success: true, data: { id: 7, username: "u", quota: 10, used_quota: 0 } }, once: false },
    { method: "POST", body: { success: false, message: "服务暂时不可用" }, once: false },
    { body: { success: true, data: {} }, once: false },
  ]
  const { base, key } = await boot(t, { fetchImpl: scriptedFetch(rules) })
  await post(base, "/api/accounts", key, { id: "h1", siteId: "omniai", label: "H", credential: { kind: "bearer", value: "CURSOR_SECRET_TOKEN" } })
  await post(base, "/api/checkin", key, { accountId: "h1" })
  await post(base, "/api/checkin", key, { accountId: "h1", force: true })
  const all = JSON.parse((await raw(base, "/api/history?limit=200", { headers: auth(key) })).body)
  assert.ok(all.history.length >= 1)
  const first = JSON.parse((await raw(base, "/api/history?limit=1", { headers: auth(key) })).body)
  assert.equal(first.history.length, 1)
  const oldest = first.history[0].timestamp
  const older = JSON.parse((await raw(base, `/api/history?limit=200&before=${oldest}`, { headers: auth(key) })).body)
  assert.ok(older.history.every((h) => h.timestamp < oldest), "cursor returns strictly older rows")
  assert.equal(typeof older.exhausted, "boolean")
  const tail = JSON.parse((await raw(base, "/api/history?limit=200&before=1", { headers: auth(key) })).body)
  assert.deepEqual(tail.history, [])
  assert.equal(tail.exhausted, true)
})

test("总预算不足时账号被标 cancelled 并排重试，绝不写成当日完成", async (t) => {
  const { base, key } = await boot(t, { batchTimeoutMs: 1, checkinTimeoutMs: 50 })
  await post(base, "/api/accounts", key, { id: "b1", siteId: "omniai", label: "B", credential: { kind: "bearer", value: "BUDGET_SECRET_TOKEN" } })
  const run = await post(base, "/api/checkin", key, { accountId: "b1" })
  assert.equal(run.status, 200)
  const body = JSON.parse(run.body)
  assert.equal(body.results[0].outcome, "cancelled")
  assert.equal(body.results[0].retryable, true)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  const site = state.sites.find((s) => s.id === "omniai")
  assert.deepEqual(site.completed, {})
  assert.ok(site.retryAt === null || typeof site.retryAt === "number")
  const ledger = JSON.parse((await raw(base, "/api/quota-ledger?siteId=omniai", { headers: auth(key) })).body)
  assert.equal(ledger.records.some((r) => r.serverCheckedIn === true), false)
})

test("close 会中止挂死的在途签到并在截止内返回", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-close-"))
  const hang = () => new Promise(() => {})
  const service = await startService({ port: 0, configDir: dir, enableScheduler: false, fetchImpl: hang })
  const base = `http://127.0.0.1:${service.port}`
  const home = await raw(base, "/")
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  await post(base, "/api/accounts", key, { id: "c1", siteId: "omniai", label: "C", credential: { kind: "bearer", value: "CLOSE_SECRET_TOKEN" } })
  const pending = post(base, "/api/checkin", key, { accountId: "c1" }).catch(() => null)
  await new Promise((done) => setTimeout(done, 120))
  const startedAt = Date.now()
  await service.close()
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 4_000, `close finished in ${elapsed}ms`)
  await pending
  rmSync(dir, { recursive: true, force: true })
})

test("删除未知账号返回 404，与 PATCH 口径一致", async (t) => {
  const { base, key } = await boot(t)
  assert.equal((await raw(base, "/api/accounts/nope", { method: "DELETE", headers: auth(key) })).status, 404)
})

test("设置字典拒绝原型名键，正常设置仍可写入", async (t) => {
  const { base, key } = await boot(t)
  const bad = await raw(base, "/api/settings", {
    method: "PATCH", headers: { ...auth(key), "content-type": "application/json" },
    body: '{"siteEnabled":{"__proto__":false}}',
  })
  assert.equal(bad.status, 400)
  const ok = await raw(base, "/api/settings", {
    method: "PATCH", headers: { ...auth(key), "content-type": "application/json" },
    body: JSON.stringify({ siteEnabled: { omniai: false }, time: "01:20" }),
  })
  assert.equal(ok.status, 200)
  const state = JSON.parse((await raw(base, "/api/state", { headers: auth(key) })).body)
  assert.equal(state.settings.siteEnabled.omniai, false)
  assert.equal(state.settings.time, "01:20")
})

test("每个响应带 request-id，便于把失败对上日志", async (t) => {
  const { base, key } = await boot(t)
  const ok = await raw(base, "/api/state", { headers: auth(key) })
  assert.match(ok.headers["x-request-id"], /^[0-9a-f]+-[0-9a-z]+$/)
  const bad = await raw(base, "/api/accounts/%E0%A4%A", { method: "PATCH", headers: { ...auth(key), "content-type": "application/json" }, body: "{}" })
  assert.equal(bad.status, 400)
  assert.ok(JSON.parse(bad.body).requestId)
})

test("占位可查询，已发出请求的占位不允许复位", async (t) => {
  const { base, key, dir } = await boot(t)
  const list = await raw(base, "/api/claims", { headers: auth(key) })
  assert.equal(list.status, 200)
  assert.ok(Array.isArray(JSON.parse(list.body).claims))
  assert.equal((await post(base, "/api/claims/reset", key, {})).status, 400)
  assert.equal((await post(base, "/api/claims/reset", key, { key: "omniai:x:2026-12-06" })).status, 404)
})

test("插件入口暴露可关闭句柄，关闭后可重新启动", async (t) => {
  const probe = net.createServer()
  await new Promise((done) => probe.listen(0, "127.0.0.1", done))
  const freePort = probe.address().port
  await new Promise((done) => probe.close(done))
  const mod = await import("../index.mjs")
  const handle = await mod.default.server({}, { port: freePort })
  t.after(async () => { try { await handle.close() } catch {} })
  assert.equal(typeof handle.close, "function")
  assert.equal(typeof handle.url, "string")
  assert.equal(handle.ready, true)
  assert.equal(handle.port, freePort)
  const ping = await raw(`http://127.0.0.1:${freePort}`, "/api/ping")
  assert.equal(ping.status, 200)
  await handle.close()
  const again = await mod.default.server({}, { port: freePort })
  assert.equal(again.ready, true)
  await again.close()
})
