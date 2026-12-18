// 本地管理服务（仅回环）。闸序：Host → Origin 三态 → OPTIONS 预检 → x-acb-key → body 限额 → 业务。
import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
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
import { openInDefaultBrowser } from "./browser-open.mjs"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const UI = resolve(join(ROOT, "ui"))
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" }
const MAX_BODY = 64 * 1024
const BODY_IDLE_MS = 10_000
const CLOSE_DEADLINE_MS = 3_000
// 剩余预算不足以安全跑完一次非幂等 POST 时，不要开始这个账号。
const MIN_ACCOUNT_BUDGET_MS = 5_000
// CSP 只放行本实例真正监听的端口，不再用通配端口把任意本机服务纳入可执行来源。
const cspFor = (bound) => {
  const own = `http://127.0.0.1:${bound} http://localhost:${bound}`
  return `default-src 'none'; script-src 'self' ${own} http://wails.localhost wails:; style-src 'self' ${own} http://wails.localhost; img-src 'self' data:; font-src 'self'; connect-src 'self' ${own} http://wails.localhost wails:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost ${own}`
}

function defaultConfigDir(configDir) {
  if (configDir) return configDir
  // 不能把宿主进程 cwd（input.directory）当数据目录：宿主重启/升级后 cwd 可能变化，账号与额度记录会“凭空消失”。
  const base = process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config")
  return join(base, "magpie", "aicoding-console")
}

// 控制台密钥跨宿主重启复用：旧页面仍带着旧密钥，若每次重启都换钥，页面会集体 401 变空白。
// 文件只落在当前用户配置目录（目录本身由 store 创建），并尽量收紧为 0600。
function loadOrCreateConsoleKey(dir, log = () => {}) {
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
    // Windows 上 mode/chmod 基本不生效：密钥实际受目录 ACL 保护，必须说清楚而不是假装 0600。
    if (process.platform === "win32") log("info", "console key stored under the current user's config directory; POSIX 0600 does not apply on Windows, access is governed by the directory ACL")
    else {
      try {
        const mode = statSync(file).mode & 0o777
        if (mode !== 0o600) log("warn", `console key file mode is ${mode.toString(8)}, expected 600`)
      } catch {}
    }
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

// 原型名会被普通对象的属性查找当成命中（SITE_BY_ID["__proto__"] 为真），
// 也会让 credentials["__proto__"] 触发 setter 而不是写入自有键：整条链路必须显式拒绝。
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"])
const safeId = (value) => typeof value === "string" && value.length > 0 && value.length <= 512
  && !PROTOTYPE_KEYS.has(value) && !/[\u0000-\u001f\u007f]/.test(value)
const siteOf = (id) => (typeof id === "string" && Object.hasOwn(SITE_BY_ID, id) ? SITE_BY_ID[id] : undefined)
const emptySiteState = { history: [], quotaRecords: [], completed: {}, retry: null, balanceReview: null, lastResult: null, autoPeriod: null }
const siteStateOf = (state, id) => state.sites[id] ?? emptySiteState
function decodePart(value) {
  try { return decodeURIComponent(value) } catch { throw httpError(400, "invalid path encoding") }
}
function pathId(value) {
  const id = decodePart(value)
  if (!safeId(id)) throw httpError(400, "invalid id")
  return id
}
// 设置里的字典只接受自有键：__proto__/constructor 这类键会污染归一化逻辑。
function ownKeysOnly(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "invalid settings object")
  const out = {}
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) throw httpError(400, "invalid settings key")
    out[key] = value[key]
  }
  return out
}
// 本机路径不该出现在回给页面的错误里：只保留文件名与错误码。
function publicMessage(error) {
  const text = String(error?.message ?? error)
  return sanitizeText(text.replace(/[A-Za-z]:\\[^\s"']*/g, "<path>").replace(/\/(?:Users|home|tmp|var|private)\/[^\s"']*/g, "<path>")).slice(0, 240)
}

async function readBody(req) {
  let size = 0
  const chunks = []
  // 慢 body 不能无限占住连接：每收到一块就重置空闲计时器，超时立刻结束读取。
  const iterator = req[Symbol.asyncIterator]()
  let idle = null
  const stop = () => { if (idle) { clearTimeout(idle); idle = null } }
  const guard = () => new Promise((_, reject) => {
    stop()
    idle = setTimeout(() => reject(httpError(408, "request body idle timeout")), BODY_IDLE_MS)
    idle.unref?.()
  })
  try {
    while (true) {
      let step
      try { step = await Promise.race([iterator.next(), guard()]) }
      catch (error) { stop(); try { await iterator.return?.() } catch {} ; throw error }
      stop()
      if (step.done) break
      size += step.value.length
      if (size > MAX_BODY) { try { await iterator.return?.() } catch {} ; throw httpError(413, "request too large") }
      chunks.push(step.value)
    }
  } finally { stop() }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
    return parsed
  } catch { throw httpError(400, "invalid json") }
}

export async function startService({ port, configDir, hostAccountsOptions = {}, browserAccountsOptions = {}, openImpl = openInDefaultBrowser, log = () => {}, fetchImpl = fetch, checkinTimeoutMs = 45_000, batchTimeoutMs = 240_000, balanceTimeoutMs = 20_000, enableScheduler = true, tickMs = 30_000, bindRetryMs = 90_000, loadBudgetMs = 12_000, now = Date.now } = {}) {
  const store = createStore(defaultConfigDir(configDir))
  // 在途请求的取消把手：close 必须能真正中止它们，否则上游挂死时 close 永不返回。
  const inflight = new Set()
  const hostAccounts = createHostAccountsAdapter({ ...hostAccountsOptions, store, now })
  const browserAccounts = createBrowserAccountsAdapter({ ...browserAccountsOptions, store, now })
  const resolveCredential = (account) => account.hostAccount ? hostAccounts.resolveCredential(account) : store.getCredential(account.id)
  const hostFailure = (account) => ({ siteId: account.siteId, accountId: account.id, outcome: "login_required", message: "magpie 登录状态不可用或已过期，请先在 magpie 刷新登录后重试。", retryable: false, timestamp: now(), day: dayKey(now(), account.siteId) })
  const claims = createFileClaims(join(store.dir, "claims"))
  const KEY = loadOrCreateConsoleKey(store.dir, log)
  const INSTANCE = randomBytes(8).toString("hex")
  let requestSeq = 0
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
    // 传入已读到的 state：避免一次 /api/state 里重复读盘与重复归一化。
    const accounts = store.publicAccounts(state)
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
    // 一轮签到几十个账号时，逐条 updateSite + appendEvent 会把整份 state 反复重写。
    // 有 batch 就合并成一次落盘；没有则退回逐条写入，行为不变。
    const write = (api) => {
      for (const result of results) {
      const ts = result.timestamp ?? now()
      // 只有上游确认过签到（serverCheckedIn）才算当日完成。
      // 未确认的占位、取消、模糊结果一律不写 completed，否则一次崩溃就能让账号当天永久显示成功并停止补签。
      const confirmed = (result.outcome === "success" || result.outcome === "already")
        && result.serverCheckedIn === true && /^\d{4}-\d{2}-\d{2}$/.test(result.day ?? "")
      let retryExhausted = false
      api.updateSite(site.id, (s, state) => {
        s.lastResult = result
        s.history = [{ ...result }, ...(s.history ?? [])].slice(0, 100)
        if (confirmed) {
          s.completed[result.accountId] = result.day
          s.retry = null
        } else if (result.retryable || result.outcome === "cancelled") {
          // 取消也要排下一次重试，否则会留下已过期的陈旧 retry，被下一个 tick 立刻整站重跑。
          const plan = retryPlan(s.retry, { ...result, retryable: true }, ts, site.id, state.settings.autoRetry.delaysMin)
          s.retry = plan
          retryExhausted = !plan
        } else if (result.outcome === "inactive" && result.unresolved) {
          s.retry = null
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
      api.appendEvent({ type: "checkin", reason, siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
      if (retryExhausted) api.appendEvent({ type: "checkin.retry_exhausted", siteId: site.id, accountId: result.accountId, message: "自动重试次数已用尽，需要人工处理。" })
      }
    }
    if (typeof store.batch === "function") store.batch(write)
    else write(store)
  }

  function applyProbeResult(site, result) {
    if (result.outcome !== "ready") {
      store.appendEvent({ type: "balance", siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
      return
    }
    const write = (api) => {
      api.updateSite(site.id, (s, state) => {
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
      api.appendEvent({ type: "balance", siteId: site.id, accountId: result.accountId, outcome: result.outcome, message: result.message })
    }
    if (typeof store.batch === "function") store.batch(write)
    else write(store)
  }

  // 预算是「每账号」的：整批共用一个 45s 计时器时，前几个账号就会耗尽预算，
  // 其余账号被标 cancelled 且当天不再自动补跑。整批另有总截止，避免请求挂到分钟级。
  const persistCredential = (account, cred) => {
    if (account.hostAccount) return
    try { store.updateCredential(account.id, cred) }
    catch (error) {
      log("error", `credential persist failed for ${account.id}: ${sanitizeText(String(error?.message ?? error))}`)
      try { store.appendEvent({ type: "credential.persist_failed", siteId: account.siteId, accountId: account.id, message: "轮换后的凭据未能写入本地，下次可能需要重新登录。" }) } catch {}
    }
  }
  const cancelled = (site, account, message) => ({ siteId: site.id, accountId: account.id, outcome: "cancelled", message, retryable: true, timestamp: now(), day: dayKey(now(), site.id) })

  async function runAccounts(site, accounts, { reason = "manual", force = false, operation = "checkin", timeoutMs = checkinTimeoutMs, deadline, signal } = {}) {
    const batchDeadline = Number.isFinite(deadline) ? deadline : now() + batchTimeoutMs
    const results = []
    // 结果整批落盘一次；即使中途抛错，finally 也把已拿到的结果写下去。
    // 每个账号的幂等占位由 claims 单独即时落盘，不依赖这里的批量写入。
    try {
      for (const account of accounts) {
        if (signal?.aborted) { results.push(cancelled(site, account, "已取消。")); continue }
        const remaining = batchDeadline - now()
        if (remaining < MIN_ACCOUNT_BUDGET_MS) {
          results.push(cancelled(site, account, "本轮总预算已用尽，已排入下一次重试。"))
          continue
        }
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; controller.abort() }, Math.min(timeoutMs, remaining))
      // 计时器不 unref 会把进程钉住整整一个预算周期：close 之后仍在跑的上游请求不该拖住退出。
      timer.unref?.()
      const entry = { controller, timer }
      inflight.add(entry)
      const relay = () => controller.abort()
      signal?.addEventListener?.("abort", relay, { once: true })
      try {
        const freshState = store.read()
        let credential
        try { credential = await resolveCredential(account) } catch {
          results.push(hostFailure(account))
          continue
        }
        const result = await checkAccount({
          account, site, credential, fetchImpl, signal: controller.signal, now,
          completed: siteStateOf(freshState, site.id).completed, force, operation, claims,
          onCredential: (cred) => persistCredential(account, cred),
          getCredential: (id) => store.getCredential(id),
        })
        const settled = timedOut && result.outcome === "cancelled"
          ? { ...result, message: "签到超时，已取消。", retryable: true }
          : result
        results.push(settled)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", relay)
        inflight.delete(entry)
      }
      }
    } finally {
      if (results.length) applyCheckinResults(site, results, reason)
    }
    return results
  }

  async function runProbe(siteId, accountId, { reason = "balance" } = {}) {
    const site = siteOf(siteId)
    if (!site) return []
    const state = store.read()
    const accounts = state.accounts.filter((a) => a.siteId === siteId && a.enabled && (!accountId || a.id === accountId))
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, balanceTimeoutMs)
    timer.unref?.()
    const entry = { controller, timer }
    inflight.add(entry)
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
        // 额度探针也会触发 token 轮换：不落盘就等于把新 refresh token 丢掉，下次签到必失效。
        const result = await probeBalance({
          account, site, credential, fetchImpl, signal: controller.signal, now,
          onCredential: (cred) => persistCredential(account, cred),
          getCredential: (id) => store.getCredential(id),
        })
        results.push(result)
        applyProbeResult(site, result)
      }
    } finally { clearTimeout(timer); inflight.delete(entry) }
    return results
  }

  scheduler = createScheduler({
    store, now, tickMs, log,
    runCheckin: async (siteId, opts = {}) => {
      const site = siteOf(siteId)
      if (!site) return []
      const accounts = store.read().accounts.filter((a) => a.siteId === siteId && a.enabled)
      return runAccounts(site, accounts, { reason: opts.reason ?? "auto" })
    },
    runProbe: async (siteId, accountId, opts = {}) => runProbe(siteId, accountId, opts),
  })

  async function handle(req, res) {
    if (!hostOk(req)) return send(res, 403, { error: "forbidden" })
    const method = req.method || "GET"
    const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`)
    const path = url.pathname
    // 首页 HTML 内嵌控制台密钥：这条路由绝不回显 CORS。
    // 否则任意站点用 sandbox iframe（Origin: null）就能 fetch 首页读走密钥，再调所有写接口。
    // /ui/* 与 /api/* 仍需回显：受限 iframe 里 module 脚本与 API 请求都带 opaque origin。
    const consoleDoc = path === "/" || path === "/index.html"
    if (!consoleDoc) for (const [name, value] of Object.entries(corsHeaders(req))) res.setHeader(name, value)
    if (method === "OPTIONS") {
      if (!originOk(req)) return send(res, 403, { error: "forbidden" })
      res.writeHead(204, consoleDoc ? { vary: "Origin" } : {
        ...corsHeaders(req), "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type, x-acb-key", "access-control-max-age": "600",
      })
      return res.end()
    }
    if (!originOk(req)) return send(res, 403, { error: "forbidden" })

    if ((path === "/api/ping" || path === "/api/health") && method === "GET") {
      return send(res, 200, { ok: true, service: SERVICE, version: VERSION, instance: INSTANCE, storeIdentity: store.identity, port: actualPort, startedAt })
    }

    if (consoleDoc && method === "GET") {
      const html = await readFile(join(UI, "index.html"), "utf8").catch(() => "<!doctype html><title>AI管理站</title><p>ui/index.html missing</p>")
      // 只有真正的文档/iframe 导航才注入密钥；跨站 fetch 的 Sec-Fetch-Dest 是 empty。
      const dest = String(req.headers["sec-fetch-dest"] || "")
      const navigation = dest === "" || dest === "document" || dest === "iframe" || dest === "frame"
      const injected = navigation
        ? html.replace(/<head[^>]*>/i, (h) => `${h}<meta name="acb-key" content="${KEY}"><meta name="acb-version" content="${VERSION}">`)
        : html
      return send(res, 200, injected, {
        type: MIME[".html"],
        headers: { "content-security-policy": cspFor(actualPort), "referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN" },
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
      return send(res, 200, await readFile(file), { type, headers: { "content-security-policy": cspFor(actualPort), "referrer-policy": "no-referrer" } })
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
      // launch 现在要轮询 /json/version 确认端口真的在监听才返回 ok，是异步的。
      return send(res, 200, await launchDebugBrowser({ configDir: store.dir }))
    } catch (error) {
      log("error", `browser launch: ${sanitizeText(String(error?.message ?? error))}`)
      return send(res, Number(error?.status) || 500, { ok: false, message: publicMessage(error) })
    }
  }
  if (path === "/api/browser-accounts/takeover" && method === "POST") {
    try {
      // 接管 = 复制登录态（best effort）+ 立即预览本机登录态；Chrome 正在运行导致复制失败也不阻断读取。
      let copied = null
      let copyError = null
      try { copied = await takeoverChromeProfile({ configDir: store.dir }) }
      catch (error) { copyError = publicMessage(error) }
      const preview = await browserAccounts.preview()
      return send(res, 200, {
        ok: true,
        ...(copied || {}),
        copyError,
        preview,
        message: preview.accounts?.length
          ? `已接管 Chrome 登录态并读取到 ${preview.accounts.length} 个候选，勾选后导入。`
          : (copyError ? `复制登录态失败：${copyError}。已改为直接读取本机登录态。` : "已接管 Chrome 登录态；未发现可导入候选。"),
      })
    } catch (error) {
      log("error", `browser takeover: ${sanitizeText(String(error?.message ?? error))}`)
      return send(res, Number(error?.status) || 500, { ok: false, message: publicMessage(error) })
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
      const siteId = pathId(path.slice("/api/sites/".length, -"/select".length))
      if (!siteOf(siteId)) throw httpError(400, "unknown siteId")
      store.selectSite(siteId)
      return send(res, 200, { ok: true, selectedSiteId: siteId })
    }

    if (path.startsWith("/api/sites/") && method === "GET") {
      const siteId = pathId(path.slice("/api/sites/".length))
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
      if (input.siteEnabled && typeof input.siteEnabled === "object") patch.siteEnabled = ownKeysOnly(input.siteEnabled)
      if (input.autoRetry && typeof input.autoRetry === "object") patch.autoRetry = ownKeysOnly(input.autoRetry)
      if (input.balanceReview && typeof input.balanceReview === "object") patch.balanceReview = ownKeysOnly(input.balanceReview)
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
      if (input.id !== undefined && !safeId(input.id)) throw httpError(400, "invalid account id")
      if (input.siteId !== undefined && !siteOf(input.siteId)) throw httpError(400, "unknown siteId")
      if (input.id && store.listAccounts().find((a) => a.id === input.id)?.hostAccount) throw httpError(400, "use profile editing for host accounts")
      input.source = "manual"
      const item = store.upsertAccount(input)
      if (!item) throw httpError(400, "invalid account")
      store.appendEvent({ type: "account.saved", siteId: item.siteId, accountId: item.id })
      return send(res, 200, { ok: true, account: store.publicAccountById(item.id) ?? item })
    }

    if (path.startsWith("/api/accounts/") && method === "PATCH") {
      const id = pathId(path.slice("/api/accounts/".length))
      const patch = await readBody(req)
      if (Object.hasOwn(patch, "source")) throw httpError(400, "source is immutable")
      if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw httpError(400, "enabled must be boolean")
      const account = store.updateAccount(id, patch)
      if (!account) throw httpError(404, "unknown account")
      store.appendEvent({ type: "account.updated", siteId: account.siteId, accountId: id })
      return send(res, 200, { ok: true, account: store.publicAccountById(id) ?? account })
    }

    if (path.startsWith("/api/accounts/") && method === "DELETE") {
      const id = pathId(path.slice("/api/accounts/".length))
      if (!store.listAccounts().some((a) => a.id === id)) throw httpError(404, "unknown account")
      store.deleteAccount(id)
      store.appendEvent({ type: "account.deleted", accountId: id })
      return send(res, 200, { ok: true })
    }

    if (path === "/api/checkin" && method === "POST") {
      const input = await readBody(req)
      const state = store.read()
      const operation = input.operation === "probe" ? "probe" : "checkin"
      const reason = typeof input.reason === "string" ? input.reason.slice(0, 20) : "manual"
      const deadline = now() + batchTimeoutMs
      const results = []
      if (Object.hasOwn(input, "accountIds")) {
        const selected = selectedAccounts(input.accountIds, state).filter((a) => a.enabled)
        for (const site of SITES) {
          const accounts = selected.filter((a) => a.siteId === site.id)
          if (accounts.length) results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation, deadline }))
        }
      } else if (input.accountId) {
        const account = state.accounts.find((a) => a.id === input.accountId)
        if (!account) return send(res, 404, { error: "unknown account" })
        const site = siteOf(account.siteId)
        results.push(...await runAccounts(site, [account], { reason, force: Boolean(input.force), operation, deadline }))
      } else if (input.siteId) {
        const site = siteOf(input.siteId)
        if (!site) return send(res, 400, { error: "unknown siteId" })
        const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
        results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation, deadline }))
      } else {
        for (const site of SITES) {
          const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
          if (!accounts.length) continue
          results.push(...await runAccounts(site, accounts, { reason, force: Boolean(input.force), operation, deadline }))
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
        if (!siteOf(input.siteId)) return send(res, 400, { error: "unknown siteId" })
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
      const site = siteOf(input.siteId)
      if (!site) return send(res, 400, { error: "unknown siteId" })
      let target
      try { target = input.url ? new URL(String(input.url)).href : new URL(site.checkinPath || "/", site.origin).href } catch { return send(res, 400, { error: "invalid url" }) }
      if (!isSiteUrl(target, site.id) || isPrivateUrl(target)) return send(res, 400, { error: "url not allowed" })
      let launch
      try {
        launch = await openImpl(target)
      } catch (error) {
        log("warn", `open site failed: ${sanitizeText(String(error?.message ?? error))}`)
        return send(res, 502, { error: "无法调用系统默认浏览器，请检查默认浏览器设置后重试。" })
      }
      return send(res, 200, {
        ok: true, url: target, opened: launch?.opened !== false,
        method: typeof launch?.method === "string" ? launch.method : undefined,
        message: "已打开站点，正在读取登录态。",
      })
    }

    if (path === "/api/browser-accounts/read-site" && method === "POST") {
      const input = await readBody(req)
      const site = siteOf(input.siteId)
      if (!site) return send(res, 400, { error: "unknown siteId" })
      try {
        const result = await browserAccounts.importForSite(site.id, { refresh: input.refresh === true })
        if (result.imported || result.updated) {
          store.appendEvent({ type: "browser.accounts.imported", message: `site=${site.id} imported=${result.imported} updated=${result.updated}` })
        }
        return send(res, 200, result)
      } catch {
        return send(res, 200, {
          supported: true, siteId: site.id, candidateCount: 0, imported: 0, updated: 0, existing: 0,
          message: `已打开 ${site.name}，但登录态读取失败；请刷新页面后重试。`,
        })
      }
    }

    if (path === "/api/history" && method === "GET") {
      const siteId = url.searchParams.get("siteId")
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200)
      const beforeRaw = url.searchParams.get("before")
      const before = beforeRaw !== null && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : null
      const state = store.read()
      const ids = siteId ? (siteOf(siteId) ? [siteId] : []) : SITES.map((s) => s.id)
      const history = ids.flatMap((id) => siteStateOf(state, id).history.map((h) => ({ ...h, siteId: id })))
        .filter((h) => before === null || (h.timestamp ?? 0) < before)
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).slice(0, limit)
      return send(res, 200, { history, before, exhausted: history.length < limit })
    }

    if (path === "/api/quota-ledger" && method === "GET") {
      const siteId = url.searchParams.get("siteId")
      const accountId = url.searchParams.get("accountId")
      const day = url.searchParams.get("day")
      const state = store.read()
      const ids = siteId ? (siteOf(siteId) ? [siteId] : []) : SITES.map((s) => s.id)
      const records = ids.flatMap((id) => siteStateOf(state, id).quotaRecords.map((r) => ({ ...r, siteId: id })))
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

    // 崩溃残留的占位必须能被看见、并且只允许复位「还没发出请求」的那一类。
    if (path === "/api/claims" && method === "GET") {
      const list = typeof claims.list === "function" ? claims.list() : []
      return send(res, 200, { claims: list })
    }
    if (path === "/api/claims/reset" && method === "POST") {
      const input = await readBody(req)
      const key = typeof input.key === "string" ? input.key.slice(0, 200) : ""
      if (!key) throw httpError(400, "invalid claim key")
      const record = claims.get(key)
      if (!record) throw httpError(404, "unknown claim")
      if (record.status !== "pending") throw httpError(409, "only pending claims can be reset")
      const ok = typeof claims.reset === "function" ? claims.reset(key) : false
      if (!ok) return send(res, 409, { ok: false, code: "claim_posted", error: "该占位已发出签到请求，结果未知，不能复位；请等上游确认后处理。" })
      store.appendEvent({ type: "claim.reset", message: key })
      return send(res, 200, { ok: true, key })
    }

    return send(res, 404, { error: "not found" })
  }

  const handler = (req, res) => {
    // 每个请求一个 id：慢请求与失败都能对上日志，页面也能拿它报给用户。
    const requestId = `${INSTANCE}-${(requestSeq += 1).toString(36)}`
    const began = Date.now()
    try { res.setHeader("x-request-id", requestId) } catch {}
    handle(req, res).then(() => {
      const ms = Date.now() - began
      if (ms >= 1_000) log("info", `${requestId} ${req.method} ${req.url} ${res.statusCode} ${ms}ms`)
    }).catch((error) => {
      const code = String(error?.code ?? "")
      // 存储进入只读降级时不能装作成功：明确告诉页面现在不能写，数据没有被覆盖。
      const degraded = code === "store_degraded" || code === "store_readonly"
      const status = degraded ? 503 : Number(error?.status) || 500
      const message = degraded
        ? (code === "store_readonly" ? "另一个实例正在写本地数据，本实例暂时只读。" : "本地数据文件损坏，已停止写入以保护现有数据，请先修复或恢复备份。")
        : status >= 500 ? "internal error" : String(error?.message ?? "error")
      log("error", `${requestId} ${req.method} ${req.url} ${status} ${Date.now() - began}ms ${sanitizeText(String(error?.message ?? error))}`)
      if (!res.headersSent) send(res, status, degraded ? { error: message, code, requestId } : { error: message, requestId })
      else try { res.end() } catch {}
    })
  }

  const server = createServer(handler)
  // 显式收紧请求接收窗口：慢 header / 慢 body 不该长期占住连接。
  server.requestTimeout = 60_000
  server.headersTimeout = 20_000
  server.keepAliveTimeout = 5_000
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
      // 先中止在途签到/额度请求，否则上游挂死时 server.close 永远等不到连接结束。
      for (const entry of inflight) {
        try { clearTimeout(entry.timer) } catch {}
        try { entry.controller.abort() } catch {}
      }
      inflight.clear()
      if (wakeSleep) wakeSleep()
      if (retryTimer) clearTimeout(retryTimer)
      const shut = (s) => new Promise((done) => {
        if (!s || !s.listening) return done()
        let settled = false
        const finish = () => { if (!settled) { settled = true; clearTimeout(guard); done() } }
        const guard = setTimeout(() => {
          try { s.closeIdleConnections?.() } catch {}
          try { s.closeAllConnections?.() } catch {}
          finish()
        }, CLOSE_DEADLINE_MS)
        guard.unref?.()
        try { s.close(() => finish()) } catch { finish() }
      })
      await Promise.all([
        Promise.race([bindLoop.catch(() => {}), new Promise((done) => setTimeout(done, 1500))]),
        shut(server),
        shut(server6),
      ])
      try { store.releaseLock?.() } catch {}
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
        await sleep(150)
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
  // 绑定结果的可观察入口：宿主据此在后台绑定失败时复位，而不是永远握着一个死句柄。
  serviceHandle.whenReady = bindLoop.then(() => ({ ok: true, port: actualPort }), (error) => ({ ok: false, error }))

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
