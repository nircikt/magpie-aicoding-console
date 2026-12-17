// 本地管理服务（仅回环）。闸序：Host → Origin 三态 → OPTIONS 预检 → x-acb-key → body 限额 → 业务。
import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import os from "node:os"
import { DEFAULT_PORT, KEY_HEADER, SERVICE, SITES, SITE_BY_ID, VERSION, isSiteUrl, isPrivateUrl } from "./sites.mjs"
import { dayKey, pruneCompleted, retryPlan } from "./state.mjs"
import { createStore } from "./store.mjs"
import { checkAccount, probeBalance, summarize } from "./checkin.mjs"
import { upsertQuotaRecord, shouldReviewBalance } from "./quota-ledger.mjs"
import { createFileClaims } from "./claims.mjs"
import { createScheduler } from "./scheduler.mjs"
import { sanitizeText } from "./result.mjs"
import { createHostAccountsAdapter } from "./host-accounts.mjs"
import { createBrowserAccountsAdapter } from "./browser-accounts.mjs"
import { launchDebugBrowser, takeoverChromeProfile } from "./browser-launch.mjs"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const UI = resolve(join(ROOT, "ui"))
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" }
const MAX_BODY = 64 * 1024
const CSP = "default-src 'none'; script-src 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost wails:; style-src 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost; img-src 'self' data:; font-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost wails:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*"

function defaultConfigDir(configDir) {
  if (configDir) return configDir
  // 不能把宿主进程 cwd（input.directory）当数据目录：宿主重启/升级后 cwd 可能变化，账号与额度记录会“凭空消失”。
  const base = process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config")
  return join(base, "magpie", "aicoding-console")
}

// 控制台密钥跨宿主重启复用：旧页面仍带着旧密钥，若每次重启都换钥，页面会集体 401 变空白。
// 文件只落在当前用户配置目录（目录本身由 store 创建），并尽量收紧为 0600。
function loadOrCreateConsoleKey(dir) {
  const file = join(dir, ".console-key")
  try {
    const existing = readFileSync(file, "utf8").trim()
    if (/^[A-Za-z0-9_-]{32,128}$/.test(existing)) return existing
  } catch {}
  const key = randomBytes(24).toString("base64url")
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, key + "\n", { encoding: "utf8", mode: 0o600 })
    try { chmodSync(file, 0o600) } catch {}
  } catch {}
  return key
}

function send(res, status, body, { type = "application/json; charset=utf-8", headers = {} } = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers })
  res.end(data)
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw httpError(413, "request too large")
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
    return parsed
  } catch { throw httpError(400, "invalid json") }
}

export async function startService({ port, configDir, hostAccountsOptions = {}, browserAccountsOptions = {}, log = () => {}, fetchImpl = fetch, checkinTimeoutMs = 45_000, balanceTimeoutMs = 20_000, enableScheduler = true, tickMs = 30_000, bindRetryMs = 90_000, loadBudgetMs = 12_000, now = Date.now } = {}) {
  const store = createStore(defaultConfigDir(configDir))
  const hostAccounts = createHostAccountsAdapter({ ...hostAccountsOptions, store, now })
  const browserAccounts = createBrowserAccountsAdapter({ ...browserAccountsOptions, store, now })
  const resolveCredential = (account) => account.hostAccount ? hostAccounts.resolveCredential(account) : store.getCredential(account.id)
  const hostFailure = (account) => ({ siteId: account.siteId, accountId: account.id, outcome: "login_required", message: "magpie 登录状态不可用或已过期，请先在 magpie 刷新登录后重试。", retryable: false, timestamp: now(), day: dayKey(now(), account.siteId) })
  const claims = createFileClaims(join(store.dir, "claims"))
  const KEY = loadOrCreateConsoleKey(store.dir)
  const INSTANCE = randomBytes(8).toString("hex")
  const startedAt = new Date(now()).toISOString()
  let actualPort = Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_PORT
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
  const corsHeaders = (req) => {
    const origin = req.headers.origin
    const allow = origin && origins.has(String(origin).toLowerCase()) ? String(origin) : "null"
    return { "access-control-allow-origin": allow, vary: "Origin" }
  }

  let scheduler = null
  const due = () => (scheduler ? scheduler.nextDue(now()) : {})

  // Validate a complete selection before performing any mutation or upstream request.
  function selectedAccounts(ids, state = store.read()) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 512)) throw httpError(400, "invalid account selection")
    const selected = [...new Set(ids)].map((id) => state.accounts.find((a) => a.id === id))
    if (selected.some((a) => !a)) throw httpError(404, "unknown account")
    return selected
  }

  function statePayload() {
    const state = store.read()
    const accounts = store.publicAccounts()
    const dueMap = due()
    const today = dayKey(now())
    const sites = SITES.map((site) => {
      const siteState = state.sites[site.id]
      const d = dueMap[site.id] ?? {}
      return {
        ...site,
        accounts: accounts.filter((a) => a.siteId === site.id).length,
        nextAt: d.nextAt ?? null, retryAt: d.retryAt ?? null, reviewAt: d.reviewAt ?? null,
        lastResult: siteState?.lastResult ?? null,
        completed: siteState?.completed ?? {},
      }
    })
    const quotaLedger = SITES.flatMap((site) => (state.sites[site.id]?.quotaRecords ?? []).map((r) => ({ ...r, siteId: site.id })))
      .sort((a, b) => String(b.day).localeCompare(String(a.day)) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 80)
    const history = SITES.flatMap((site) => (state.sites[site.id]?.history ?? []).map((h) => ({ ...h, siteId: site.id })))
      .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).slice(0, 60)
    return {
      service: SERVICE, version: VERSION, instance: INSTANCE,
      settings: state.settings, selectedSiteId: state.selectedSiteId, today,
      running: Boolean(scheduler?.busy), sites, accounts,
      quotaLedger, history, events: state.events.slice(0, 40),
    }
  }

  function applyCheckinResults(site, results, reason) {
    for (const result of results) {
      const ts = result.timestamp ?? now()
      store.updateSite(site.id, (s, state) => {
        s.lastResult = result
        s.history = [{ ...result }, ...(s.history ?? [])].slice(0, 100)
        if ((result.outcome === "success" || result.outcome === "already") && /^\d{4}-\d{2}-\d{2}$/.test(result.day ?? "")) {
          s.completed[result.accountId] = result.day
          s.retry = null
        } else if (result.retryable) {
          s.retry = retryPlan(s.retry, result, ts, site.id, state.settings.autoRetry.delaysMin)
        }
        if (result.account?.id && result.day) {
          const before = s.quotaRecords
          s.quotaRecords = upsertQuotaRecord(before, result, site.id)
          const record = s.quotaRecords.find((r) => r.localAccountId === result.accountId && r.day === result.day)
          if (record && shouldReviewBalance(record)) {
            const delays = state.settings.balanceReview.delaysMin
            if (!s.balanceReview || s.balanceReview.accountId !== result.accountId || s.balanceReview.day !== result.day) {
              s.balanceReview = { accountId: result.accountId, day: result.day, attempt: 0, at: ts + delays[0] * 60_000 }
            }
          }
        }
        s.completed = pruneCompleted(s.completed, ts, site.id)
      })
      store.appendEvent({ type: "checkin", reason, siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
    }
  }

  function applyProbeResult(site, result) {
    if (result.outcome !== "ready") {
      store.appendEvent({ type: "balance", siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
      return
    }
    store.updateSite(site.id, (s, state) => {
      if (result.account?.id && result.day) s.quotaRecords = upsertQuotaRecord(s.quotaRecords, result, site.id)
      const record = s.quotaRecords.find((r) => r.localAccountId === result.accountId && r.day === result.day)
      const delays = state.settings.balanceReview.delaysMin
      const current = s.balanceReview && s.balanceReview.accountId === result.accountId ? s.balanceReview : null
      if (record && shouldReviewBalance(record)) {
        const attempt = (current?.attempt ?? 0) + 1
        s.balanceReview = attempt < delays.length
          ? { accountId: result.accountId, day: result.day, attempt, at: now() + delays[attempt] * 60_000 }
          : null
      } else if (current) s.balanceReview = null
    })
    store.appendEvent({ type: "balance", siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
  }

  async function runAccounts(site, accounts, { reason = "manual", force = false, operation = "checkin", timeoutMs = checkinTimeoutMs, signal } = {}) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    const onAbort = () => controller.abort()
    signal?.addEventListener?.("abort", onAbort, { once: true })
    const results = []
    try {
      for (const account of accounts) {
        if (controller.signal.aborted) {
          results.push({ siteId: site.id, accountId: account.id, outcome: "cancelled", message: timedOut ? "签到超时，已取消。" : "已取消。", timestamp: now(), day: dayKey(now(), site.id) })
          continue
        }
        const freshState = store.read()
        let credential
        try { credential = await resolveCredential(account) } catch {
          const result = hostFailure(account)
          results.push(result)
          applyCheckinResults(site, [result], reason)
          continue
        }
        const result = await checkAccount({
          account, site, credential, fetchImpl, signal: controller.signal, now,
          completed: freshState.sites[site.id]?.completed ?? {}, force, operation, claims,
          onCredential: (cred) => { if (!account.hostAccount) { try { store.updateCredential(account.id, cred) } catch {} } },
        })
        results.push(result)
        applyCheckinResults(site, [result], reason)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
    }
    return results
  }

  async function runProbe(siteId, accountId, { reason = "balance" } = {}) {
    const site = SITE_BY_ID[siteId]
    if (!site) return []
    const state = store.read()
    const accounts = state.accounts.filter((a) => a.siteId === siteId && a.enabled && (!accountId || a.id === accountId))
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, balanceTimeoutMs)
    const results = []
    try {
      for (const account of accounts) {
        if (controller.signal.aborted) {
          results.push({ siteId, accountId: account.id, outcome: "cancelled", message: timedOut ? "额度刷新超时，已取消。" : "已取消。", timestamp: now(), day: dayKey(now(), siteId) })
          continue
        }
        let credential
        try { credential = await resolveCredential(account) } catch {
          const result = hostFailure(account)
          results.push(result)
          applyProbeResult(site, result)
          continue
        }
        const result = await probeBalance({ account, site, credential, fetchImpl, signal: controller.signal, now })
        results.push(result)
        applyProbeResult(site, result)
      }
    } finally { clearTimeout(timer) }
    return results
  }

  scheduler = createScheduler({
    store, now, tickMs, log,
    runCheckin: async (siteId, opts = {}) => {
      const site = SITE_BY_ID[siteId]
      if (!site) return []
      const accounts = store.read().accounts.filter((a) => a.siteId === siteId && a.enabled)
      return runAccounts(site, accounts, { reason: opts.reason ?? "auto" })
    },
    runProbe: async (siteId, accountId, opts = {}) => runProbe(siteId, accountId, opts),
  })

  async function handle(req, res) {
    if (!hostOk(req)) return send(res, 403, { error: "forbidden" })
    // 沙箱 iframe / module 脚本会带 Origin: null；实际响应也必须回显 CORS，否则脚本与 API 被浏览器拦成空白页。
    for (const [name, value] of Object.entries(corsHeaders(req))) res.setHeader(name, value)
    const method = req.method || "GET"
    if (method === "OPTIONS") {
      if (!originOk(req)) return send(res, 403, { error: "forbidden" })
      res.writeHead(204, {
        ...corsHeaders(req), "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type, x-acb-key", "access-control-max-age": "600",
      })
      return res.end()
    }
    if (!originOk(req)) return send(res, 403, { error: "forbidden" })
    const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`)
    const path = url.pathname

    if ((path === "/api/ping" || path === "/api/health") && method === "GET") {
      return send(res, 200, { ok: true, service: SERVICE, version: VERSION, instance: INSTANCE, storeIdentity: store.identity, port: actualPort, startedAt })
    }

    if ((path === "/" || path === "/index.html") && method === "GET") {
      const html = await readFile(join(UI, "index.html"), "utf8").catch(() => "<!doctype html><title>AI管理站</title><p>ui/index.html missing</p>")
      const injected = html.replace(/<head[^>]*>/i, (h) => `${h}<meta name="acb-key" content="${KEY}"><meta name="acb-version" content="${VERSION}">`)
      return send(res, 200, injected, {
        type: MIME[".html"],
        headers: { "content-security-policy": CSP, "referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN" },
      })
    }

    if (path.startsWith("/ui/") && method === "GET") {
      let rel
      try { rel = decodeURIComponent(path.slice("/ui/".length)) } catch { return send(res, 404, { error: "not found" }) }
      if (!rel || rel.includes("..") || rel.includes("\\") || rel.startsWith("/")) return send(res, 404, { error: "not found" })
      const file = resolve(UI, rel)
      if (file !== UI && !file.startsWith(UI + sep)) return send(res, 404, { error: "not found" })
      const type = MIME[extname(file).toLowerCase()]
      if (!type) return send(res, 404, { error: "not found" })
      const info = await stat(file).catch(() => null)
      if (!info?.isFile()) return send(res, 404, { error: "not found" })
      return send(res, 200, await readFile(file), { type })
    }

    if (!path.startsWith("/api/")) return send(res, 404, { error: "not found" })
    if (!keyOk(req)) return send(res, 401, { error: "invalid console key" })

    if (path === "/api/state" && method === "GET") return send(res, 200, statePayload())

    if (path === "/api/sites" && method === "GET") return send(res, 200, { sites: statePayload().sites })

    if (path === "/api/host-accounts" && method === "GET") return send(res, 200, await hostAccounts.preview())
    if (path === "/api/host-accounts/import" && method === "POST") {
      await readBody(req)
      const result = await hostAccounts.importAccounts()
      store.appendEvent({ type: "host.accounts.imported", message: `imported=${result.imported} existing=${result.existing}` })
      return send(res, 200, result)
    }

  if (path === "/api/browser-accounts" && method === "GET") return send(res, 200, await browserAccounts.preview())
  if (path === "/api/browser-accounts/launch" && method === "POST") {
    try {
      return send(res, 200, launchDebugBrowser({ configDir: store.dir }))
    } catch (error) {
      return send(res, Number(error?.status) || 500, { ok: false, message: String(error?.message ?? error) })
    }
  }
  if (path === "/api/browser-accounts/takeover" && method === "POST") {
    try {
      const result = takeoverChromeProfile({ configDir: store.dir })
      return send(res, 200, { ok: true, ...result, message: "已复制 Chrome 登录态到调试配置；以后打开“Google Chrome 调试版”不用重新登录。" })
    } catch (error) {
      return send(res, Number(error?.status) || 500, { ok: false, message: String(error?.message ?? error) })
    }
  }
    if (path === "/api/browser-accounts/import" && method === "POST") {
      const input = await readBody(req)
      try {
        const result = await browserAccounts.importAccounts(input)
        store.appendEvent({ type: "browser.accounts.imported", message: `imported=${result.imported} existing=${result.existing}` })
        return send(res, 200, result)
      } catch (error) {
        if (error?.code === "scan_missing") return send(res, 409, { error: "预览已过期，请重新扫描浏览器登录态。", code: "scan_missing" })
        if (error?.code === "selection_invalid") return send(res, 400, { error: "请选择本次预览中的账号。", code: "selection_invalid" })
        return send(res, 500, { error: "浏览器账号导入失败，请重新预览后重试。" })
      }
    }

    if ((path === "/api/export" || path === "/api/accounts/export") && method === "GET") {
      const data = store.exportAccounts()
      return send(res, 200, { version: 1, exportedAt: data.exportedAt, accounts: data.accounts, settings: data.config.settings })
    }

    if (path === "/api/accounts/bulk" && method === "POST") {
      const input = await readBody(req)
      if (!["enable", "disable", "delete"].includes(input.action)) throw httpError(400, "invalid bulk action")
      const accounts = selectedAccounts(input.ids)
      for (const account of accounts) {
        if (input.action === "delete") store.deleteAccount(account.id)
        else store.updateAccount(account.id, { enabled: input.action === "enable" })
        store.appendEvent({ type: `account.${input.action}`, siteId: account.siteId, accountId: account.id })
      }
      return send(res, 200, { ok: true, action: input.action, affected: accounts.length, accounts: store.publicAccounts() })
    }

    if (path.startsWith("/api/sites/") && path.endsWith("/select") && method === "POST") {
      const siteId = decodeURIComponent(path.slice("/api/sites/".length, -"/select".length))
      store.selectSite(siteId)
      return send(res, 200, { ok: true, selectedSiteId: siteId })
    }

    if (path.startsWith("/api/sites/") && method === "GET") {
      const siteId = decodeURIComponent(path.slice("/api/sites/".length))
      const site = statePayload().sites.find((s) => s.id === siteId)
      if (!site) return send(res, 404, { error: "unknown siteId" })
      return send(res, 200, { site })
    }

    if (path === "/api/settings" && (method === "PATCH" || method === "POST")) {
      const input = await readBody(req)
      const patch = {}
      if (typeof input.enabled === "boolean") patch.enabled = input.enabled
      if (typeof input.time === "string") patch.time = input.time
      if (typeof input.locale === "string") patch.locale = input.locale
      if (input.siteEnabled && typeof input.siteEnabled === "object") patch.siteEnabled = input.siteEnabled
      if (input.autoRetry && typeof input.autoRetry === "object") patch.autoRetry = input.autoRetry
      if (input.balanceReview && typeof input.balanceReview === "object") patch.balanceReview = input.balanceReview
      const settings = store.updateSettings(patch)
      for (const site of SITES) {
        store.updateSite(site.id, (s) => {
          s.autoPeriod = null
          if (!settings.enabled || settings.siteEnabled[site.id] === false) s.retry = null
        })
      }
      store.appendEvent({ type: "settings.updated", message: `enabled=${settings.enabled} time=${settings.time}` })
      if (settings.enabled) setImmediate(() => { scheduler.tick().catch(() => {}) })
      return send(res, 200, { ok: true, settings })
    }

    if (path === "/api/accounts" && method === "POST") {
      const input = await readBody(req)
      if (Object.hasOwn(input, "hostAccount")) throw httpError(400, "host references must be imported from magpie")
      if (input.id && store.listAccounts().find((a) => a.id === input.id)?.hostAccount) throw httpError(400, "use profile editing for host accounts")
      input.source = "manual"
      const item = store.upsertAccount(input)
      store.appendEvent({ type: "account.saved", siteId: item.siteId, accountId: item.id })
      return send(res, 200, { ok: true, account: store.publicAccountById(item.id) ?? item })
    }

    if (path.startsWith("/api/accounts/") && method === "PATCH") {
      const id = decodeURIComponent(path.slice("/api/accounts/".length))
      const patch = await readBody(req)
      if (Object.hasOwn(patch, "source")) throw httpError(400, "source is immutable")
      if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw httpError(400, "enabled must be boolean")
      const account = store.updateAccount(id, patch)
      if (!account) throw httpError(404, "unknown account")
      store.appendEvent({ type: "account.updated", siteId: account.siteId, accountId: id })
      return send(res, 200, { ok: true, account: store.publicAccountById(id) ?? account })
    }

    if (path.startsWith("/api/accounts/") && method === "DELETE") {
      const id = decodeURIComponent(path.slice("/api/accounts/".length))
      store.deleteAccount(id)
      store.appendEvent({ type: "account.deleted", accountId: id })
      return send(res, 200, { ok: true })
    }

    if (path === "/api/checkin" && method === "POST") {
      const input = await readBody(req)
      const state = store.read()
      const operation = input.operation === "probe" ? "probe" : "checkin"
      const reason = typeof input.reason === "string" ? input.reason.slice(0, 20) : "manual"
      const results = []
      if (Object.hasOwn(input, "accountIds")) {
        const selected = selectedAccounts(input.accountIds, state).filter((a) => a.enabled)
        for (const site of SITES) {
          const accounts = selected.filter((a) => a.siteId === site.id)
          if (accounts.length) results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation }))
        }
      } else if (input.accountId) {
        const account = state.accounts.find((a) => a.id === input.accountId)
        if (!account) return send(res, 404, { error: "unknown account" })
        const site = SITE_BY_ID[account.siteId]
        results.push(...await runAccounts(site, [account], { reason, force: Boolean(input.force), operation }))
      } else if (input.siteId) {
        const site = SITE_BY_ID[input.siteId]
        if (!site) return send(res, 400, { error: "unknown siteId" })
        const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
        results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation }))
      } else {
        for (const site of SITES) {
          const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
          if (!accounts.length) continue
          results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation }))
        }
      }
      return send(res, 200, { summary: summarize(results), results })
    }

    if (path === "/api/balance" && method === "POST") {
      const input = await readBody(req)
      const state = store.read()
      const results = []
      if (Object.hasOwn(input, "accountIds")) {
        const selected = selectedAccounts(input.accountIds, state).filter((a) => a.enabled)
        for (const account of selected) results.push(...await runProbe(account.siteId, account.id))
      } else if (input.accountId) {
        const account = state.accounts.find((a) => a.id === input.accountId)
        if (!account) return send(res, 404, { error: "unknown account" })
        results.push(...await runProbe(account.siteId, account.id))
      } else if (input.siteId) {
        if (!SITE_BY_ID[input.siteId]) return send(res, 400, { error: "unknown siteId" })
        results.push(...await runProbe(input.siteId))
      } else {
        for (const site of SITES) {
          if (!state.accounts.some((a) => a.siteId === site.id && a.enabled)) continue
          results.push(...await runProbe(site.id))
        }
      }
      return send(res, 200, { summary: summarize(results), results })
    }

    if (path === "/api/open" && method === "POST") {
      const input = await readBody(req)
      const site = SITE_BY_ID[input.siteId]
      if (!site) return send(res, 400, { error: "unknown siteId" })
      let target
      try { target = input.url ? new URL(String(input.url)).href : new URL(site.checkinPath || "/", site.origin).href } catch { return send(res, 400, { error: "invalid url" }) }
      if (!isSiteUrl(target, site.id) || isPrivateUrl(target)) return send(res, 400, { error: "url not allowed" })
      return send(res, 200, { ok: true, url: target, opened: false })
    }

    if (path === "/api/history" && method === "GET") {
      const siteId = url.searchParams.get("siteId")
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200)
      const state = store.read()
      const ids = siteId ? (SITE_BY_ID[siteId] ? [siteId] : []) : SITES.map((s) => s.id)
      const history = ids.flatMap((id) => state.sites[id].history.map((h) => ({ ...h, siteId: id })))
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).slice(0, limit)
      return send(res, 200, { history })
    }

    if (path === "/api/quota-ledger" && method === "GET") {
      const siteId = url.searchParams.get("siteId")
      const accountId = url.searchParams.get("accountId")
      const day = url.searchParams.get("day")
      const state = store.read()
      const ids = siteId ? (SITE_BY_ID[siteId] ? [siteId] : []) : SITES.map((s) => s.id)
      const records = ids.flatMap((id) => state.sites[id].quotaRecords.map((r) => ({ ...r, siteId: id })))
        .filter((r) => (!accountId || r.localAccountId === accountId || String(r.account?.id) === String(accountId)) && (!day || r.day === day))
        .sort((a, b) => String(b.day).localeCompare(String(a.day)) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 200)
      return send(res, 200, { records })
    }

    if (path === "/api/scheduler" && method === "GET") {
      return send(res, 200, { running: Boolean(scheduler.busy), sites: scheduler.nextDue(now()) })
    }

    if (path === "/api/scheduler/run" && method === "POST") {
      await scheduler.tick()
      return send(res, 200, { ok: true, running: Boolean(scheduler.busy) })
    }

    return send(res, 404, { error: "not found" })
  }

  const handler = (req, res) => {
    handle(req, res).catch((error) => {
      const status = Number(error?.status) || 500
      const message = status >= 500 ? "internal error" : String(error?.message ?? "error")
      log("error", sanitizeText(String(error?.message ?? error)))
      if (!res.headersSent) send(res, status, { error: message })
      else try { res.end() } catch {}
    })
  }

  const server = createServer(handler)
  const listenOnce = (target, host) => new Promise((resolvePromise, reject) => {
    const onError = (error) => { target.off("listening", onListening); reject(error) }
    const onListening = () => { target.off("error", onError); resolvePromise() }
    target.once("error", onError)
    target.once("listening", onListening)
    target.listen(actualPort, host)
  })
  // magpie 重启 plugin host 时，上一个宿主进程可能还没释放端口：EADDRINUSE 时重试等待，而不是让插件加载失败。
  // 但不能把插件加载无限期卡住：超出 loadBudgetMs 先返回 pending 句柄，绑定在后台继续，成功后自动开始服务与调度。
  let server6 = null
  let retryTimer = null
  let wakeSleep = null
  let closed = false
  const serviceHandle = {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/`,
    ready: false,
    pending: true,
    close: async () => {
      closed = true
      scheduler.stop()
      if (wakeSleep) wakeSleep()
      if (retryTimer) clearTimeout(retryTimer)
      const shut = (s) => new Promise((done) => {
        if (!s || !s.listening) return done()
        try { s.close(() => done()) } catch { done() }
      })
      await Promise.all([
        Promise.race([bindLoop.catch(() => {}), new Promise((done) => setTimeout(done, 1500))]),
        shut(server),
        shut(server6),
      ])
    },
  }
  const sleep = (ms) => new Promise((resolvePromise) => {
    const wake = () => { clearTimeout(retryTimer); retryTimer = null; wakeSleep = null; resolvePromise() }
    wakeSleep = wake
    retryTimer = setTimeout(wake, ms)
  })
  const bindLoop = (async () => {
    const bindDeadline = Date.now() + Math.max(0, bindRetryMs)
    for (let attempt = 1; ; attempt += 1) {
      if (closed) return
      try {
        await listenOnce(server, "127.0.0.1")
        break
      } catch (error) {
        const busy = error?.code === "EADDRINUSE" || /EADDRINUSE|in use/i.test(String(error?.message ?? ""))
        if (!busy || Date.now() >= bindDeadline) throw error
        if (attempt === 1 || attempt % 25 === 0) log("info", `port ${actualPort} busy, waiting for previous host to release (attempt ${attempt})`)
        await sleep(400)
      }
    }
    if (closed) { try { await new Promise((done) => server.close(() => done())) } catch {} ; return }
    server.on("error", (error) => log("error", `server error: ${sanitizeText(String(error?.message ?? error))}`))
    own(server.address().port)
    // IPv6 回环 best-effort：localhost 可能先解析 ::1；失败不影响 IPv4 主监听。
    try {
      const candidate = createServer(handler)
      candidate.on("error", () => {})
      await listenOnce(candidate, "::1")
      server6 = candidate
    } catch { server6 = null }
    if (enableScheduler) scheduler.start()
    serviceHandle.port = actualPort
    serviceHandle.url = `http://127.0.0.1:${actualPort}/`
    serviceHandle.ready = true
    serviceHandle.pending = false
    log("info", `${SERVICE} ${VERSION} listening on 127.0.0.1:${actualPort}`)
  })()

  if (bindRetryMs > loadBudgetMs) {
    let failure = null
    const settled = bindLoop.then(() => null, (error) => { failure = error; serviceHandle.failure = error; serviceHandle.pending = false; return null })
    let budgetTimer = null
    const budget = new Promise((done) => { budgetTimer = setTimeout(done, Math.max(0, loadBudgetMs)); budgetTimer.unref?.() })
    await Promise.race([settled, budget])
    clearTimeout(budgetTimer)
    if (failure) throw failure
    if (!serviceHandle.ready) {
      log("info", `${SERVICE} ${VERSION} still waiting for port ${actualPort}; loaded in background`)
      settled.then(() => { if (failure) log("error", `${SERVICE} failed to bind ${actualPort}: ${sanitizeText(String(failure?.message ?? failure))}`) })
    }
    return serviceHandle
  }
  await bindLoop
  return serviceHandle
}
