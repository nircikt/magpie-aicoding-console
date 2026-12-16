import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import os from "node:os"
import { DEFAULT_PORT, KEY_HEADER, SERVICE, SITES, VERSION } from "./sites.mjs"
import { createStore, publicAccount } from "./store.mjs"
import { checkAccount, readBalance, summarize } from "./checkin.mjs"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const UI = join(ROOT, "ui")
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" }
const MAX_BODY = 256 * 1024

function defaultConfigDir(configDir) {
  if (configDir) return configDir
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie")
  return join(os.homedir(), ".config", "magpie")
}

function send(res, status, body, { type = "application/json; charset=utf-8", headers = {} } = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers })
  res.end(data)
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error("request too large")
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  return text ? JSON.parse(text) : {}
}

export async function startService({ port, configDir, log = () => {} } = {}) {
  const store = createStore(defaultConfigDir(configDir))
  const KEY = randomBytes(24).toString("base64url")
  const INSTANCE = randomBytes(8).toString("hex")
  let actualPort = port || DEFAULT_PORT
  let hosts = new Set()
  let origins = new Set()
  const own = (bound) => {
    actualPort = bound
    hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`, `[::1]:${bound}`])
    origins = new Set([`http://127.0.0.1:${bound}`, `http://localhost:${bound}`, `http://[::1]:${bound}`])
  }
  own(actualPort)

  const hostOk = (req) => hosts.has(String(req.headers.host || "").toLowerCase())
  const originOk = (req) => {
    const origin = req.headers.origin
    return origin === undefined || origin === "null" || origins.has(String(origin).toLowerCase())
  }
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers[KEY_HEADER] || ""))
    const want = Buffer.from(KEY)
    return got.length === want.length && timingSafeEqual(got, want)
  }

  async function handle(req, res) {
    if (!hostOk(req) || !originOk(req)) return send(res, 403, { error: "forbidden" })
    const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`)
    const path = url.pathname
    if (path === "/api/ping") return send(res, 200, { ok: true, service: SERVICE, version: VERSION, instance: INSTANCE, port: actualPort })

    if (path === "/" || path === "/index.html") {
      const html = await readFile(join(UI, "index.html"), "utf8").catch(() => "<!doctype html><title>AI Coding Console</title><p>ui/index.html missing</p>")
      const injected = html.replace(/<head[^>]*>/i, (h) => `${h}<meta name="acb-key" content="${KEY}">`)
      const origin = `http://${String(req.headers.host).toLowerCase()}`
      return send(res, 200, injected, { type: MIME[".html"], headers: { "content-security-policy": `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin} 'unsafe-inline'; img-src 'self' ${origin} data:; font-src 'self' ${origin}; connect-src 'self' ${origin}; base-uri 'none'; form-action 'none'`, "referrer-policy": "no-referrer" } })
    }
    if (!path.startsWith("/ui/") && !path.startsWith("/api/")) return send(res, 404, { error: "not found" })

    if (path.startsWith("/ui/")) {
      const rel = path.slice("/ui/".length).replace(/(^|\/)\.\./g, "")
      const file = join(UI, rel)
      const info = await stat(file).catch(() => null)
      if (!info?.isFile()) return send(res, 404, { error: "not found" })
      return send(res, 200, await readFile(file), { type: MIME[extname(file).toLowerCase()] || "application/octet-stream", headers: { "access-control-allow-origin": req.headers.origin && origins.has(String(req.headers.origin).toLowerCase()) ? String(req.headers.origin) : "null", vary: "Origin" } })
    }

    if (!keyOk(req)) return send(res, 401, { error: "invalid console key" })
    const method = req.method || "GET"

    if (path === "/api/state" && method === "GET") {
      const state = store.read()
      const accounts = state.accounts.map(publicAccount)
      const sites = SITES.map((s) => ({ ...s, accounts: accounts.filter((a) => a.siteId === s.id).length }))
      return send(res, 200, { service: SERVICE, version: VERSION, sites, accounts, events: state.events.slice(0, 40) })
    }

    if (path === "/api/accounts" && method === "POST") {
      const input = await readBody(req)
      const item = store.upsertAccount(input)
      store.appendEvent({ type: "account.saved", siteId: item.siteId, accountId: item.id })
      return send(res, 200, { ok: true, account: item })
    }

    if (path.startsWith("/api/accounts/") && method === "DELETE") {
      const id = decodeURIComponent(path.slice("/api/accounts/".length))
      store.deleteAccount(id)
      store.appendEvent({ type: "account.deleted", accountId: id })
      return send(res, 200, { ok: true })
    }

    if (path === "/api/checkin" && method === "POST") {
      const input = await readBody(req)
      const accounts = input.accountId ? store.listAccounts().filter((a) => a.id === input.accountId) : store.listAccounts().filter((a) => a.enabled)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("checkin timeout")), 45_000)
      try {
        const results = []
        for (const account of accounts) {
          const site = SITES.find((s) => s.id === account.siteId)
          if (!site) continue
          const result = await checkAccount({ account, site, fetchImpl: fetch, signal: controller.signal })
          results.push(result)
          store.appendEvent({ type: "checkin", siteId: site.id, accountId: account.id, outcome: result.outcome, message: result.message })
        }
        return send(res, 200, { summary: summarize(results), results })
      } finally { clearTimeout(timer) }
    }

    if (path === "/api/balance" && method === "POST") {
      const input = await readBody(req)
      const accounts = input.accountId ? store.listAccounts().filter((a) => a.id === input.accountId) : store.listAccounts().filter((a) => a.enabled)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error("balance timeout")), 20_000)
      try {
        const results = []
        for (const account of accounts) {
          const site = SITES.find((s) => s.id === account.siteId)
          if (!site) continue
          results.push({ accountId: account.id, siteId: site.id, balance: await readBalance({ account, site, fetchImpl: fetch, signal: controller.signal }) })
        }
        return send(res, 200, { results })
      } finally { clearTimeout(timer) }
    }

    return send(res, 404, { error: "not found" })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log("error", String(error?.message ?? error))
      if (!res.headersSent) send(res, 500, { error: String(error?.message ?? error) })
    })
  })
  await new Promise((resolvePromise, reject) => {
    const target = actualPort
    const onError = (error) => { server.off("listening", onListening); reject(error) }
    const onListening = () => { server.off("error", onError); own(server.address().port); log("info", `${SERVICE} listening on ${actualPort}`); resolvePromise() }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(target, "127.0.0.1")
  })
  return {
    port: actualPort,
    close: () => new Promise((done) => server.close(done)),
  }
}
