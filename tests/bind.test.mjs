import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { startService } from "../lib/server.mjs"
import { KEY_HEADER, SERVICE, VERSION } from "../lib/sites.mjs"

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function listen(server, port = 0, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error) }
    const onListening = () => { server.off("error", onError); resolve(server.address().port) }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve()
    server.close((error) => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error)
      else resolve()
    })
  })
}

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers, timeout: 3000 }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { body += chunk })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("timeout", () => req.destroy(new Error("request timed out")))
    req.on("error", reject)
  })
}

function blockerServer() {
  return http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("busy")
  })
}

test("startService waits while the port is occupied and binds after release", { timeout: 15_000 }, async () => {
  const blocker = blockerServer()
  const port = await listen(blocker)
  const dir = mkdtempSync(join(tmpdir(), "acb-bind-wait-"))
  let service = null
  let blockerClosed = false
  try {
    let state = "pending"
    const pending = startService({ port, configDir: dir, enableScheduler: false, bindRetryMs: 5000 })
    pending.then(() => { state = "resolved" }, () => { state = "rejected" })

    await delay(650)
    assert.equal(state, "pending", "startService must keep waiting while the port is occupied")
    assert.equal((await request(port, "/")).body, "busy")

    await closeServer(blocker)
    blockerClosed = true
    service = await pending
    assert.equal(service.port, port)
    assert.equal(service.url, `http://127.0.0.1:${port}/`)

    const ping = await request(port, "/api/ping")
    assert.equal(ping.status, 200)
    const body = JSON.parse(ping.body)
    assert.equal(body.service, SERVICE)
    assert.equal(body.version, VERSION)
    assert.equal(body.port, port)
    assert.ok(body.instance)

    const home = await request(port, "/")
    assert.equal(home.status, 200)
    const key = home.body.match(/name="acb-key" content="([^"]+)"/)?.[1]
    assert.ok(key, "page key injected")
    const stateRes = await request(port, "/api/state", { [KEY_HEADER]: key })
    assert.equal(stateRes.status, 200)
    assert.equal(JSON.parse(stateRes.body).service, SERVICE)
  } finally {
    if (service) await service.close()
    if (!blockerClosed) await closeServer(blocker)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startService fails with EADDRINUSE after bindRetryMs when the port stays occupied", { timeout: 15_000 }, async () => {
  const blocker = blockerServer()
  const port = await listen(blocker)
  const dir = mkdtempSync(join(tmpdir(), "acb-bind-timeout-"))
  let service = null
  let failure = null
  try {
    const bindRetryMs = 300
    const startedAt = Date.now()
    try {
      service = await startService({ port, configDir: dir, enableScheduler: false, bindRetryMs })
    } catch (error) {
      failure = error
    }
    const elapsed = Date.now() - startedAt
    assert.ok(failure, "startService must reject while the port stays occupied")
    assert.equal(failure.code, "EADDRINUSE")
    assert.ok(elapsed >= bindRetryMs, `gave up too early: ${elapsed}ms < ${bindRetryMs}ms`)
    assert.ok(elapsed < 5000, `gave up too slowly: ${elapsed}ms`)
    assert.equal(blocker.listening, true)
  } finally {
    if (service) await service.close()
    await closeServer(blocker)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startService binds a free port and serves requests normally", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-bind-serve-"))
  let service = null
  try {
    service = await startService({ port: 0, configDir: dir, enableScheduler: false })
    assert.ok(Number.isInteger(service.port) && service.port > 0)
    assert.equal(service.url, `http://127.0.0.1:${service.port}/`)

    const ping = await request(service.port, "/api/ping")
    assert.equal(ping.status, 200)
    const body = JSON.parse(ping.body)
    assert.equal(body.ok, true)
    assert.equal(body.service, SERVICE)
    assert.equal(body.version, VERSION)
    assert.equal(body.port, service.port)
    assert.ok(body.instance)
  } finally {
    if (service) await service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
