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
import { collectIssues } from "./issues.mjs"
import { buildMonthlyReport, reportToCsv } from "./report.mjs"
import { createHostAccountsAdapter } from "./host-accounts.mjs"
import { createBrowserAccountsAdapter } from "./browser-accounts.mjs"
import { launchDebugBrowser, takeoverChromeProfile } from "./browser-launch.mjs"
import { persistLoginCookies } from "./cookie-persist.mjs"
import { openInDefaultBrowser, openInCdpBrowser } from "./browser-open.mjs"
import { prepareConfigDir, defaultConfigDir } from "./config-dir.mjs"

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

export { defaultConfigDir }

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
const emptySiteState = { history: [], quotaRecords: [], completed: {}, retry: null, accountRetry: {}, balanceReview: null, lastResult: null, autoPeriod: null, autoSlots: [] }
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

// ── 浏览器登录态路由：严格输入校验 + 响应脱敏 ───────────────────────────────
// 预览/导入/读取站点只允许白名单字段回给页面：Token / Cookie / refresh / 密码绝不出现在响应里。
const MAX_SCAN_ID_LEN = 128
const MAX_SELECTED_IDS = 200
const CDP_ENDPOINT_MESSAGE = "只允许本机 loopback HTTP/WS 调试地址，已拒绝该地址。"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"])
const BROWSER_REASONS = new Set(["available", "existing", "manual_preserved", "updated", "imported", "identity_mismatch"])
const CREDENTIAL_KINDS = new Set(["bearer", "refresh", "cookie"])
const textField = (value, max = 240) => typeof value === "string" ? value.slice(0, max) : ""
const nonNegativeInt = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0
}
// 与 browser-accounts.mjs 的 validEndpoint 同口径：仅 http + loopback 主机 + 9222 端口，拒绝 userinfo/锚点/任意路径。
function isLoopbackCdpEndpoint(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return false
  try {
    const u = new URL(value)
    if (u.protocol !== "http:") return false
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    if (!LOOPBACK_HOSTS.has(host)) return false
    if (u.port !== "9222") return false
    if (u.username || u.password || u.hash) return false
    return u.pathname === "/" || u.pathname === ""
  } catch { return false }
}
// 幂等脱敏：无论上游给的是原始值还是已打码值，回给页面的都只有首字符 + ***。
const maskUid = (value) => {
  const s = textField(value, 120)
  return s ? `${s.slice(0, 1)}***` : ""
}
const maskEmail = (value) => {
  const s = textField(value, 254)
  const at = s.indexOf("@")
  return at > 0 ? `${s[0]}***${s.slice(at)}` : ""
}
function publicBrowserAccount(account, fallbackId, fallbackSiteId) {
  if (!account || typeof account !== "object" || Array.isArray(account)) return null
  const id = safeId(account.id) ? account.id : (safeId(fallbackId) ? fallbackId : "")
  const siteId = siteOf(account.siteId) ? account.siteId : (siteOf(fallbackSiteId) ? fallbackSiteId : "")
  if (!id || !siteId) return null
  const out = {
    id, siteId,
    label: textField(account.label, 120) || id,
    enabled: account.enabled !== false,
    source: textField(account.source, 20) || "browser",
    credentialKind: CREDENTIAL_KINDS.has(account.credentialKind) ? account.credentialKind : "bearer",
    hasSecret: account.hasSecret === true,
    createdAt: textField(account.createdAt, 40),
    updatedAt: textField(account.updatedAt, 40),
  }
  if (typeof account.group === "string") out.group = textField(account.group, 40)
  if (typeof account.note === "string") out.note = textField(account.note, 300)
  if (Array.isArray(account.tags)) out.tags = account.tags.filter((t) => typeof t === "string").slice(0, 10).map((t) => t.slice(0, 24))
  if (account.metadata && typeof account.metadata === "object" && !Array.isArray(account.metadata)) {
    const metadata = {}
    for (const key of ["userId", "deviceMid"]) if (typeof account.metadata[key] === "string") metadata[key] = account.metadata[key].slice(0, 120)
    out.metadata = metadata
  }
  if (account.hostAccount && typeof account.hostAccount === "object" && !Array.isArray(account.hostAccount)
    && siteOf(account.hostAccount.providerId) && typeof account.hostAccount.accountKey === "string") {
    out.hostAccount = { providerId: account.hostAccount.providerId, accountKey: textField(account.hostAccount.accountKey, 200) }
  }
  if (account.browserRef && typeof account.browserRef === "object" && !Array.isArray(account.browserRef)) {
    out.browserRef = { siteId: siteOf(account.browserRef.siteId) ? account.browserRef.siteId : siteId, accountKey: textField(account.browserRef.accountKey, 64) }
  }
  if (Number.isFinite(account.credentialExpiresAt)) out.credentialExpiresAt = account.credentialExpiresAt
  else if (account.credentialExpiresAt === null) out.credentialExpiresAt = null
  if (typeof account.credentialUpdatedAt === "number" && Number.isFinite(account.credentialUpdatedAt)) out.credentialUpdatedAt = account.credentialUpdatedAt
  else if (account.credentialUpdatedAt === null) out.credentialUpdatedAt = null
  return out
}
function publicBrowserCandidate(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null
  const id = safeId(item.id) ? item.id : (safeId(item.account?.id) ? item.account.id : "")
  const siteId = siteOf(item.siteId) ? item.siteId : (siteOf(item.account?.siteId) ? item.account.siteId : "")
  if (!id || !siteId) return null
  const account = publicBrowserAccount(item.account, id, siteId)
  const preview = item.preview && typeof item.preview === "object" && !Array.isArray(item.preview) ? item.preview : {}
  const rawSource = preview.source && typeof preview.source === "object" && !Array.isArray(preview.source) ? preview.source : null
  return {
    id, siteId,
    ...(account ? { account } : {}),
    reason: BROWSER_REASONS.has(item.reason) ? item.reason : "available",
    preview: {
      uid: maskUid(preview.uid),
      email: maskEmail(preview.email),
      expiresAt: typeof preview.expiresAt === "string" && preview.expiresAt.length <= 40 ? preview.expiresAt : null,
      credentialKind: CREDENTIAL_KINDS.has(preview.credentialKind) ? preview.credentialKind : "",
      source: rawSource ? { browser: textField(rawSource.browser, 40), profile: textField(rawSource.profile, 40), file: textField(rawSource.file, 40) } : null,
    },
  }
}
function publicBrowserSkipped(list) {
  return (Array.isArray(list) ? list : []).slice(0, 200).map((item) => ({
    siteId: siteOf(item?.siteId) ? item.siteId : "",
    reason: textField(item?.reason, 40) || "unavailable",
    message: textField(item?.message, 300),
  })).filter((item) => item.siteId)
}
function publicBrowserAccounts(list) {
  return (Array.isArray(list) ? list : []).slice(0, 200).map((item) => {
    const account = publicBrowserAccount(item?.account, item?.account?.id, item?.account?.siteId)
    if (!account) return null
    return { account, reason: BROWSER_REASONS.has(item?.reason) ? item.reason : "existing" }
  }).filter(Boolean)
}
function publicBrowserPreview(result) {
  const src = result && typeof result === "object" && !Array.isArray(result) ? result : {}
  const out = {
    accounts: (Array.isArray(src.accounts) ? src.accounts : []).slice(0, 200).map(publicBrowserCandidate).filter(Boolean),
    skipped: publicBrowserSkipped(src.skipped),
    imported: nonNegativeInt(src.imported),
    existing: nonNegativeInt(src.existing),
    scanId: typeof src.scanId === "string" && src.scanId.length <= MAX_SCAN_ID_LEN ? src.scanId : "",
    message: textField(src.message, 1000),
  }
  if (typeof src.reason === "string" && /^[a-z_]{1,40}$/.test(src.reason)) {
    out.reason = src.reason
    out.code = src.reason
  }
  return out
}
function publicBrowserImportResult(result) {
  const src = result && typeof result === "object" && !Array.isArray(result) ? result : {}
  return {
    accounts: publicBrowserAccounts(src.accounts),
    skipped: publicBrowserSkipped(src.skipped),
    imported: nonNegativeInt(src.imported),
    updated: nonNegativeInt(src.updated),
    existing: nonNegativeInt(src.existing),
    message: textField(src.message, 1000),
  }
}
function publicReadSiteResult(result, siteId) {
  const src = result && typeof result === "object" && !Array.isArray(result) ? result : {}
  const out = {
    supported: src.supported !== false,
    siteId,
    candidateCount: nonNegativeInt(src.candidateCount),
    imported: nonNegativeInt(src.imported),
    updated: nonNegativeInt(src.updated),
    existing: nonNegativeInt(src.existing),
    message: textField(src.message, 1000),
  }
  if (src.needsCookie === true) out.needsCookie = true
  if (Array.isArray(src.accounts)) out.accounts = publicBrowserAccounts(src.accounts)
  return out
}
function browserRouteError(res, status, code, message) {
  return send(res, status, { ok: false, error: message, code, message })
}
const isStrictScanId = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_SCAN_ID_LEN
  && !PROTOTYPE_KEYS.has(value) && !/[\u0000-\u001f\u007f\s]/.test(value)
const isStrictSelectedId = (value) => typeof value === "string" && value.length > 0 && value.length <= 512
  && !PROTOTYPE_KEYS.has(value) && !/[\u0000-\u001f\u007f]/.test(value)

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

export async function startService({ port, configDir, hostAccountsOptions = {}, browserAccountsOptions = {},
  openImpl, openInCdpImpl, launchBrowserImpl, takeoverImpl, persistCookiesImpl,
  log = () => {}, fetchImpl = fetch, checkinTimeoutMs = 45_000, batchTimeoutMs = 240_000, balanceTimeoutMs = 20_000, enableScheduler = true, tickMs = 30_000, bindRetryMs = 90_000, loadBudgetMs = 12_000, now = Date.now } = {}) {
  // 测试进程（node --test 会注入 NODE_TEST_CONTEXT）默认禁止真实浏览器副作用：
  // 不复制本机 Chrome 配置、不启动调试浏览器、不访问 9222。显式传入的实现优先。
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT)
  const openExternal = openImpl || (inTest ? async () => ({ opened: false, method: "test-stub" }) : openInDefaultBrowser)
  const openInCdp = openInCdpImpl || (inTest ? async () => null : openInCdpBrowser)
  const browserDisabled = async () => { throw Object.assign(new Error("real browser access is disabled in test process"), { status: 503, code: "browser_disabled_in_test" }) }
  const launchBrowser = launchBrowserImpl || (inTest ? browserDisabled : launchDebugBrowser)
  const takeoverProfile = takeoverImpl || (inTest ? browserDisabled : takeoverChromeProfile)
  const persistCookies = persistCookiesImpl || (inTest
    ? async () => ({ ok: false, skipped: "test-process", persisted: 0 })
    : persistLoginCookies)
  // 数据目录固定锚定在 ~/.config/magpie/aicoding-console；旧 XDG 目录有数据且固定目录为空时自动迁入一次。
  const store = createStore(prepareConfigDir({ configDir, log }))
  // 在途请求的取消把手：close 必须能真正中止它们，否则上游挂死时 close 永不返回。
  const inflight = new Set()
  const hostAccounts = createHostAccountsAdapter({ ...hostAccountsOptions, store, now })
  const browserAccounts = createBrowserAccountsAdapter({ ...browserAccountsOptions, store, now })
  const resolveCredential = (account) => account.hostAccount ? hostAccounts.resolveCredential(account) : store.getCredential(account.id)
  const hostFailure = (account) => ({ siteId: account.siteId, accountId: account.id, outcome: "login_required", message: "magpie 登录状态不可用或已过期，请先在 magpie 刷新登录后重试。", retryable: false, timestamp: now(), day: dayKey(now(), account.siteId) })
  const claims = createFileClaims(join(store.dir, "claims"))
  const KEY = loadOrCreateConsoleKey(store.dir, log)
  const INSTANCE = randomBytes(8).toString("hex")
  // 后台每 60 秒把调试浏览器里的 GitHub / Linux.do / 站点会话 Cookie 续期 30 天，
  // 用户只要登录一次，哪怕之后不回管理站页面也不会掉登录态。
  const cookieTimer = setInterval(() => { persistCookies({ fetchImpl }).catch(() => {}) }, 60_000)
  cookieTimer.unref?.()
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

  function applyCheckinResults(site, results, reason, opts = {}) {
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
        const account = state.accounts.find((a) => a.id === result.accountId)
        s.lastResult = result
        s.history = [{ ...result }, ...(s.history ?? [])].slice(0, 100)
        if (confirmed) {
          s.completed[result.accountId] = result.day
          s.retry = null
          if (!s.accountRetry) s.accountRetry = Object.create(null)
          delete s.accountRetry[result.accountId]
          if (Array.isArray(opts.slotKeys) && opts.slotKeys.length) {
            s.autoSlots = [...new Set([...(Array.isArray(s.autoSlots) ? s.autoSlots : []), ...opts.slotKeys])].slice(-60)
          }
        } else if (result.retryable || result.outcome === "cancelled") {
          // 取消也要排下一次重试，否则会留下已过期的陈旧 retry，被下一个 tick 立刻整站重跑。
          if (!s.accountRetry) s.accountRetry = Object.create(null)
          if (account?.retryDelaysMin) {
            const plan = retryPlan(s.accountRetry[result.accountId], { ...result, retryable: true }, ts, site.id, account.retryDelaysMin)
            s.accountRetry[result.accountId] = plan
            s.retry = null
            retryExhausted = !plan
          } else {
            delete s.accountRetry[result.accountId]
            const plan = retryPlan(s.retry, { ...result, retryable: true }, ts, site.id, state.settings.autoRetry.delaysMin)
            s.retry = plan
            retryExhausted = !plan
          }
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

  async function runAccounts(site, accounts, { reason = "manual", force = false, operation = "checkin", timeoutMs = checkinTimeoutMs, deadline, signal, slotKeys } = {}) {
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
      if (results.length) applyCheckinResults(site, results, reason, { slotKeys })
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
      const wanted = Array.isArray(opts.accountIds) ? new Set(opts.accountIds) : null
      const accounts = store.read().accounts.filter((a) => a.siteId === siteId && a.enabled && (!wanted || wanted.has(a.id)))
      return runAccounts(site, accounts, { reason: opts.reason ?? "auto", slotKeys: opts.slotKeys })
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

    if (path === "/api/browser-accounts" && method === "GET") {
      // 查询串若携带调试地址，只接受 loopback CDP；非法地址直接拒绝，不进入扫描。
      const endpointParam = url.searchParams.get("endpoint")
      if (endpointParam !== null && !isLoopbackCdpEndpoint(endpointParam)) {
        return browserRouteError(res, 400, "invalid_endpoint", CDP_ENDPOINT_MESSAGE)
      }
      // 只回脱敏候选：id / siteId / 公开账号字段 / 打码后的 uid、email；Token/Cookie 不离开适配器。
      const preview = await browserAccounts.preview()
      // 顺手把调试浏览器里的会话 Cookie 续期，GitHub / Linux.do 及各站点登录态跨重启保留。
      persistCookies({ fetchImpl }).catch(() => {})
      return send(res, 200, publicBrowserPreview(preview))
    }
    if (path === "/api/browser-accounts/persist" && method === "POST") {
      return send(res, 200, await persistCookies({ fetchImpl }))
    }
    if (path === "/api/browser-accounts/launch" && method === "POST") {
      try {
        // 可选 urls：只打开指定页面（默认一个空白标签），避免一次弹出全部站点标签。
        let input = {}
        try { input = await readBody(req) } catch { input = {} }
        const requested = Array.isArray(input.urls) ? input.urls.filter((u) => typeof u === "string" && (u === "about:blank" || SITES.some((s) => u.startsWith(`${s.origin}/`)))) : []
        const launched = await launchBrowser({ configDir: store.dir, ...(requested.length ? { urls: requested } : { urls: ["about:blank"] }) })
        persistCookies({ fetchImpl }).catch(() => {})
        return send(res, 200, launched)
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
        try { copied = await takeoverProfile({ configDir: store.dir }) }
        catch (error) { copyError = publicMessage(error) }
        const preview = publicBrowserPreview(await browserAccounts.preview())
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
      if (Object.hasOwn(input, "endpoint") && input.endpoint !== undefined && !isLoopbackCdpEndpoint(input.endpoint)) {
        return browserRouteError(res, 400, "invalid_endpoint", CDP_ENDPOINT_MESSAGE)
      }
      // scanId 必须是本次预览下发的短字符串；格式/类型不对直接 400，过期或不匹配交给适配器判 409 scan_missing。
      if (!isStrictScanId(input.scanId)) {
        return browserRouteError(res, 400, "invalid_scan_id", "scanId 无效，请重新扫描网页登录态后再导入。")
      }
      if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MAX_SELECTED_IDS || !input.ids.every(isStrictSelectedId)) {
        return browserRouteError(res, 400, "selection_invalid", "只能导入本次预览中明确勾选的候选项。")
      }
      const ids = [...new Set(input.ids)]
      try {
        const result = await browserAccounts.importAccounts({ scanId: input.scanId, ids })
        store.appendEvent({ type: "browser.accounts.imported", message: `imported=${nonNegativeInt(result?.imported)} updated=${nonNegativeInt(result?.updated)} existing=${nonNegativeInt(result?.existing)}` })
        return send(res, 200, publicBrowserImportResult(result))
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : ""
        if (code === "scan_missing") return browserRouteError(res, 409, "scan_missing", "预览已过期或无效，请重新扫描网页登录态后再导入。")
        if (code === "selection_invalid") return browserRouteError(res, 400, "selection_invalid", "只能导入本次预览中明确勾选的候选项。")
        if (code === "store_unavailable") return browserRouteError(res, 503, "store_unavailable", "管理站存储暂不可用，未导入任何账号。")
        if (code === "store_degraded" || code === "store_readonly") {
          return browserRouteError(res, 503, code, code === "store_readonly" ? "另一个实例正在写本地数据，本实例暂时只读。" : "本地数据文件损坏，已停止写入以保护现有数据，请先修复或恢复备份。")
        }
        log("error", `browser import: ${sanitizeText(String(error?.message ?? error))}`)
        return browserRouteError(res, 500, "import_failed", "浏览器账号导入失败，请重新预览后重试。")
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
      if (Array.isArray(input.times)) patch.times = input.times
      if (Array.isArray(input.days)) patch.days = input.days
      if (input.catchUp && typeof input.catchUp === "object") patch.catchUp = ownKeysOnly(input.catchUp)
      if (typeof input.locale === "string") patch.locale = input.locale
      if (input.siteEnabled && typeof input.siteEnabled === "object") patch.siteEnabled = ownKeysOnly(input.siteEnabled)
      if (input.autoRetry && typeof input.autoRetry === "object") patch.autoRetry = ownKeysOnly(input.autoRetry)
      if (input.balanceReview && typeof input.balanceReview === "object") patch.balanceReview = ownKeysOnly(input.balanceReview)
      const settings = store.updateSettings(patch)
      for (const site of SITES) {
        store.updateSite(site.id, (s) => {
          s.autoPeriod = null
          s.autoSlots = []
          s.accountRetry = Object.create(null)
          if (!settings.enabled || settings.siteEnabled[site.id] === false) s.retry = null
        })
      }
      store.appendEvent({ type: "settings.updated", message: `enabled=${settings.enabled} times=${settings.times.join(",")} days=${settings.days.join(",")} catchUp=${settings.catchUp.enabled}` })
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

    // /api/open 与「一键重新登录」共用同一套精确 URL 校验和调试浏览器打开逻辑。
    async function openRegisteredSite(site, requestedUrl) {
      let base
      let registered
      try {
        base = new URL(site.origin)
        registered = new URL(site.checkinPath || "/", base.origin)
      } catch { return { error: { status: 400, code: "invalid_site_origin", message: "站点配置无效。" } } }
      let target = registered
      if (requestedUrl !== undefined && requestedUrl !== null && requestedUrl !== "") {
        if (typeof requestedUrl !== "string" || requestedUrl.length > 2048) return { error: { status: 400, code: "invalid_url", message: "url 无效。" } }
        let parsed
        try { parsed = new URL(requestedUrl) } catch { return { error: { status: 400, code: "invalid_url", message: "url 无效。" } } }
        // 精确 origin + 已注册路径：拒绝任意主机、userinfo、未注册查询串与未注册 hash。
        const pathOk = parsed.pathname === registered.pathname
          && parsed.search === registered.search
          && (registered.hash ? (parsed.hash === registered.hash || parsed.hash === "") : parsed.hash === "")
        if (parsed.protocol !== base.protocol || parsed.origin !== base.origin || parsed.username || parsed.password || !pathOk) {
          return { error: { status: 400, code: "url_not_allowed", message: "只允许打开已注册站点的精确地址。" } }
        }
        target = parsed
      }
      const href = target.href
      if (!isSiteUrl(href, site.id) || isPrivateUrl(href)) return { error: { status: 400, code: "url_not_allowed", message: "只允许打开已注册站点的精确地址。" } }
      // 登录态在 HttpOnly Cookie 的站点：优先在带 CDP 的浏览器里打开，插件才能读到 Cookie。
      const cookieCapable = /^(?:newapi(?:-relogin)?|nbapi-checkin|sub2api-.+)$/.test(site.protocol) || site.id === "chatanywhere"
      let launch = await openInCdp(href, { fetchImpl })
      if (!launch && cookieCapable) {
        // Chrome 136+ 禁止默认用户目录开启远程调试，因此统一使用独立调试配置；
        // 首次自动接管本机 Chrome 登录态，之后登录态都保存在该配置并自动续期。
        try { await takeoverProfile({ configDir: store.dir }) } catch (error) { log("warn", `browser takeover skipped: ${sanitizeText(String(error?.message ?? error))}`) }
        try { await launchBrowser({ configDir: store.dir, urls: [href] }) } catch (error) { log("warn", `browser launch skipped: ${sanitizeText(String(error?.message ?? error))}`) }
        launch = await openInCdp(href, { fetchImpl })
        persistCookies({ fetchImpl }).catch(() => {})
      }
      if (!launch) {
        try {
          launch = await openExternal(href)
        } catch (error) {
          log("warn", `open site failed: ${sanitizeText(String(error?.message ?? error))}`)
          return { error: { status: 502, code: "open_failed", message: "无法调用系统默认浏览器，请检查默认浏览器设置后重试。" } }
        }
      }
      return { ok: true, url: href, opened: launch?.opened !== false, method: typeof launch?.method === "string" ? launch.method : undefined }
    }

    if (path === "/api/open" && method === "POST") {
      const input = await readBody(req)
      if (typeof input.siteId !== "string" || !safeId(input.siteId)) return browserRouteError(res, 400, "invalid_site_id", "站点 id 无效。")
      const site = siteOf(input.siteId)
      if (!site) return browserRouteError(res, 400, "unknown_site", "未注册的站点 id。")
      const opened = await openRegisteredSite(site, input.url)
      if (opened.error) return browserRouteError(res, opened.error.status, opened.error.code, opened.error.message)
      return send(res, 200, { ...opened, message: "已打开站点，正在读取登录态。" })
    }

    if (path === "/api/accounts/relogin" && method === "POST") {
      const input = await readBody(req)
      if (typeof input.accountId !== "string" || !safeId(input.accountId)) return browserRouteError(res, 400, "invalid_account_id", "账号 id 无效。")
      const account = store.listAccounts().find((a) => a.id === input.accountId)
      if (!account) return browserRouteError(res, 404, "unknown_account", "找不到该账号。")
      const site = siteOf(account.siteId)
      if (!site) return browserRouteError(res, 400, "unknown_site", "未注册的站点 id。")
      const opened = await openRegisteredSite(site)
      if (opened.error) return browserRouteError(res, opened.error.status, opened.error.code, opened.error.message)
      let imported = 0
      let updated = 0
      let existing = 0
      let needsCookie = false
      try {
        const read = await browserAccounts.importForSite(site.id, { refresh: true })
        imported = read.imported ?? 0
        updated = read.updated ?? 0
        existing = read.existing ?? 0
        needsCookie = read.needsCookie === true
      } catch (error) {
        log("warn", `relogin read skipped: ${sanitizeText(String(error?.message ?? error))}`)
      }
      if (imported || updated) store.appendEvent({ type: "browser.accounts.imported", message: `site=${site.id} relogin imported=${imported} updated=${updated}` })
      return send(res, 200, {
        ok: true, siteId: site.id, accountId: account.id, url: opened.url, opened: opened.opened,
        imported, updated, existing, needsCookie,
        message: imported || updated
          ? "已在调试浏览器读到新登录态并刷新凭据。"
          : needsCookie
            ? "已打开站点，该站需要 Cookie 登录，请在浏览器完成登录后点「读取登录态」。"
            : "已打开站点，请在浏览器完成登录后点「读取登录态」。",
      })
    }

    if (path === "/api/issues" && method === "GET") {
      return send(res, 200, collectIssues(store.read(), { now, credentialOf: (id) => store.getCredential(id) }))
    }

    if (path === "/api/report" && method === "GET") {
      const month = url.searchParams.get("month")
      const report = buildMonthlyReport(store.read(), month, { now })
      if (url.searchParams.get("format") === "csv") {
        return send(res, 200, reportToCsv(report), {
          type: "text/csv; charset=utf-8",
          headers: { "content-disposition": `attachment; filename="aicoding-report-${report.month}.csv"` },
        })
      }
      return send(res, 200, report)
    }

    if (path === "/api/browser-accounts/read-site" && method === "POST") {
      const input = await readBody(req)
      if (Object.hasOwn(input, "endpoint") && input.endpoint !== undefined && !isLoopbackCdpEndpoint(input.endpoint)) {
        return browserRouteError(res, 400, "invalid_endpoint", CDP_ENDPOINT_MESSAGE)
      }
      if (typeof input.siteId !== "string" || !safeId(input.siteId)) return browserRouteError(res, 400, "invalid_site_id", "站点 id 无效。")
      const site = siteOf(input.siteId)
      if (!site) return browserRouteError(res, 400, "unknown_site", "未注册的站点 id。")
      if (input.refresh !== undefined && typeof input.refresh !== "boolean") {
        return browserRouteError(res, 400, "invalid_refresh", "refresh 必须是布尔值。")
      }
      try {
        const result = await browserAccounts.importForSite(site.id, { refresh: input.refresh === true })
        const publicResult = publicReadSiteResult(result, site.id)
        if (publicResult.imported || publicResult.updated) {
          store.appendEvent({ type: "browser.accounts.imported", message: `site=${site.id} imported=${publicResult.imported} updated=${publicResult.updated}` })
          persistCookies({ fetchImpl }).catch(() => {})
        }
        return send(res, 200, publicResult)
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : ""
        if (code === "scan_missing") return browserRouteError(res, 409, "scan_missing", "预览已过期或无效，请重新扫描网页登录态后再读取。")
        if (code === "selection_invalid") return browserRouteError(res, 400, "selection_invalid", "只能导入本次预览中明确勾选的候选项。")
        if (code === "store_unavailable") return browserRouteError(res, 503, "store_unavailable", "管理站存储暂不可用，未导入任何账号。")
        if (code === "store_degraded" || code === "store_readonly") {
          return browserRouteError(res, 503, code, code === "store_readonly" ? "另一个实例正在写本地数据，本实例暂时只读。" : "本地数据文件损坏，已停止写入以保护现有数据，请先修复或恢复备份。")
        }
        log("error", `browser read-site: ${sanitizeText(String(error?.message ?? error))}`)
        return send(res, 500, {
          ok: false, supported: true, siteId: site.id, candidateCount: 0, imported: 0, updated: 0, existing: 0,
          code: "read_failed", error: "读取站点登录态失败，请刷新页面后重试。", message: "读取站点登录态失败，请刷新页面后重试。",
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
