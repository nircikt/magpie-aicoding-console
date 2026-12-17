import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER, VERSION } from "../lib/sites.mjs"

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers, timeout: 3000 }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { body += chunk })
      res.on("end", () => resolve({ status: res.statusCode, body }))
    })
    req.on("timeout", () => req.destroy(new Error("request timed out")))
    req.on("error", reject)
  })
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error) }
    const onListening = () => { server.off("error", onError); resolve(server.address().port) }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
}

const closeServer = (server) => new Promise((resolve) => {
  if (!server.listening) return resolve()
  server.close(() => resolve())
})

const keyOf = async (port) => {
  const home = await request(port, "/")
  assert.equal(home.status, 200)
  const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
  assert.ok(key, "page key injected")
  return key
}

test("console key survives a host restart so already-open pages keep working", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-key-persist-"))
  let first = null
  let second = null
  try {
    first = await startService({ port: 0, configDir: dir, enableScheduler: false })
    const key1 = await keyOf(first.port)
    const instance1 = JSON.parse((await request(first.port, "/api/ping")).body).instance
    await first.close()
    first = null

    second = await startService({ port: 0, configDir: dir, enableScheduler: false })
    const key2 = await keyOf(second.port)
    const instance2 = JSON.parse((await request(second.port, "/api/ping")).body).instance
    assert.notEqual(instance1, instance2, "restart produces a new instance")
    assert.equal(key2, key1, "key is reused across restarts")
    assert.equal(readFileSync(join(dir, ".console-key"), "utf8").trim(), key1)

    // 旧页面继续用旧密钥访问新实例必须成功。
    const state = await request(second.port, "/api/state", { [KEY_HEADER]: key1 })
    assert.equal(state.status, 200)
    assert.equal(JSON.parse(state.body).version, VERSION)
  } finally {
    if (first) await first.close()
    if (second) await second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startService resolves pending within loadBudgetMs and finishes binding in background", { timeout: 15_000 }, async () => {
  const blocker = http.createServer((req, res) => { res.writeHead(200); res.end("busy") })
  const port = await listen(blocker)
  const dir = mkdtempSync(join(tmpdir(), "acb-bind-pending-"))
  let service = null
  try {
    const startedAt = Date.now()
    service = await startService({ port, configDir: dir, enableScheduler: false, bindRetryMs: 5000, loadBudgetMs: 150 })
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 1500, `plugin load blocked too long: ${elapsed}ms`)
    assert.equal(service.ready, false)
    assert.equal(service.pending, true)
    assert.equal(service.port, port)

    await closeServer(blocker)
    const deadline = Date.now() + 4000
    while (!service.ready && Date.now() < deadline) await delay(50)
    assert.equal(service.ready, true, "background bind completes after the port is released")
    assert.equal(service.pending, false)
    const ping = await request(port, "/api/ping")
    assert.equal(ping.status, 200)
    assert.equal(JSON.parse(ping.body).port, port)
  } finally {
    if (service) await service.close()
    await closeServer(blocker)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("closing a pending service cancels the background bind", { timeout: 15_000 }, async () => {
  const blocker = http.createServer((req, res) => { res.writeHead(200); res.end("busy") })
  const port = await listen(blocker)
  const dir = mkdtempSync(join(tmpdir(), "acb-bind-cancel-"))
  let service = null
  try {
    service = await startService({ port, configDir: dir, enableScheduler: false, bindRetryMs: 5000, loadBudgetMs: 100 })
    assert.equal(service.pending, true)
    await service.close()
    await closeServer(blocker)
    await delay(900)
    await assert.rejects(request(port, "/api/ping"), /ECONNREFUSED|connect/)
    assert.equal(service.ready, false)
  } finally {
    if (service) await service.close()
    await closeServer(blocker)
    rmSync(dir, { recursive: true, force: true })
  }
})
