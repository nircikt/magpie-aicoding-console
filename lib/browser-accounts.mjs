// 浏览器网页登录态导入适配器（显式预览 → 显式导入；不自动签到，不读取密码/密码数据库）。
// 生产路径只走本机 CDP：GET http://127.0.0.1:9222/json/list → WebSocket Runtime.evaluate，
// 仅 exact supported origin；读取固定的 access/user 元数据字段，绝不读 password/refresh/整库。
// readPages 可用于离线测试注入 fixtures；生产代码不导航、不登录、不发任何上游请求。
import { createHash, randomBytes } from "node:crypto"
import { publicAccount } from "./store.mjs"
import { scanLocalBrowserSessions } from "./local-browser-accounts.mjs"

export const DEFAULT_BROWSER_ENDPOINT = "http://127.0.0.1:9222"
const SUPPORTED_SITE_IDS = ["omniai", "xingchi", "chatflows", "jarvis"]
const ORIGIN_BY_SITE = Object.freeze({
  omniai: "https://sub.omniai.cc",
  xingchi: "https://xingchiapi.com",
  chatflows: "https://ai.chatflowsai.com",
  jarvis: "https://jarvisai.to",
})
const SITE_BY_ORIGIN = Object.freeze(Object.fromEntries(Object.entries(ORIGIN_BY_SITE).map(([id, origin]) => [origin, id])))
const ACCESS_KEYS = Object.freeze(["auth_token", "access_token", "accessToken", "token", "auth", "authToken", "userToken", "sessionToken"])
const REFRESH_KEYS = Object.freeze(["refresh_token", "refreshToken"])
const META_KEYS = Object.freeze(["auth_user", "authUser", "user", "userInfo", "profile", "account", "email", "userId", "uid", "user_id", "expires_at", "token_expires_at", "expiresAt"])
const FORBIDDEN_KEY = /(?:pass|pwd|secret|credential|cookie|refresh|one[-_]?time|otp|recovery|private|authorization|header|storage|indexeddb|localstorage|sessionstorage|browser|profile|fetch|xhr|websocket|eval|function|prototype|constructor|globalthis|window\.|document\.)/i
const LOCAL_STORAGE_KEYS = Object.freeze([...ACCESS_KEYS, ...META_KEYS])
const TTL_MS = 2 * 60 * 1000
const MAX_CANDIDATES = 100
const CONNECT_TIMEOUT_MS = 5000
const EVAL_TIMEOUT_MS = 8000
const DISCOVER_PORTS = Object.freeze([9222, 9333])

const MESSAGES = Object.freeze({
  unavailable: "本机浏览器配置中没有发现受支持站点的登录态，也没检测到调试连接。可先在 Chrome/Edge 中登录目标站点后重试；也可点击“启动调试浏览器”作为备用方案，或用 chrome.exe --remote-debugging-port=9222 --user-data-dir=\"C:\\aicoding-browser-profile\"（Edge 换成 msedge.exe），登录后保持标签页打开再扫描。",
  invalid_endpoint: "只允许本机 loopback HTTP/WS 调试地址，已拒绝该地址。",
  no_session: "未从本机浏览器配置或已打开网页中读取到可用登录态。请确认 Chrome/Edge 配置文件中已登录目标站点；使用隔离配置时请先启动调试浏览器并登录。",
  store_unavailable: "管理站存储暂不可用，未导入任何账号。",
  scan_missing: "预览已过期或无效，请重新扫描网页登录态后再导入。",
  selection_invalid: "只能导入本次预览中明确勾选的候选项。",
  browser_error: "读取浏览器网页登录态失败，请确认调试浏览器已启动并重试。",
})

const text = (v) => typeof v === "string" ? v.trim() : ""
const object = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v))
function fail(code, message = MESSAGES.browser_error) {
  return Object.assign(new Error(message), { code, reason: code })
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex")
}
function maskEmail(value) {
  const s = text(value)
  const at = s.indexOf("@")
  if (at <= 0) return s ? `${s[0]}***${s.slice(at)}` : ""
  return ""
}
function jwtExpiresMs(token) {
  const parts = String(token ?? "").split(".")
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null
  } catch { return null }
}
function expiryMs(value, token) {
  const direct = Number(value)
  if (Number.isFinite(direct) && direct > 0) return direct < 1e11 ? direct * 1000 : direct
  return jwtExpiresMs(token)
}
export function firstJsonObject(value) {
  const source = String(value ?? "")
  const start = source.indexOf("{")
  if (start < 0) return null
  let depth = 0, quoted = false, escaped = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') quoted = false
      continue
    }
    if (ch === '"') quoted = true
    else if (ch === "{") depth++
    else if (ch === "}" && --depth === 0) return source.slice(start, i + 1)
  }
  return null
}
export function identityFrom(value) {
  if (!object(value)) return { uid: "", email: "" }
  const email = text(value.email) || text(value.mail) || text(value.userEmail)
  const rawUid = value.id ?? value.uid ?? value.userId ?? value.user_id ?? value.sub
  const uid = typeof rawUid === "number" && Number.isSafeInteger(rawUid) ? String(rawUid) : text(rawUid)
  return {
    uid: /^[\w.:@-]{1,120}$/.test(uid) && !FORBIDDEN_KEY.test(uid) ? uid : "",
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : "",
  }
}
function identityFromRaw(value) {
  const json = firstJsonObject(value)
  if (json) {
    try { return identityFrom(JSON.parse(json)) } catch {}
  }
  const source = String(value ?? "")
  const id = source.match(/"(?:id|uid|userId|user_id)"\s*:\s*"?([\w.:@-]{1,120})"?/)
  const email = source.match(/"email"\s*:\s*"([^"\\]{3,254})"/)
  return identityFrom({ id: id?.[1] || "", email: email?.[1] || "" })
}
function safeLabel(siteId, identity, token) {
  const safeIdentity = identity.uid && /^\d{1,30}$/.test(identity.uid) ? identity.uid : ""
  if (!safeIdentity || FORBIDDEN_KEY.test(safeIdentity) || token.includes(safeIdentity)) return `${siteId} · 网页登录`
  return `${siteId} · ${safeIdentity.slice(0, 120)}`
}
function safeUid(uid) {
  const value = text(uid)
  if (FORBIDDEN_KEY.test(value) || /sk-|Bearer|eyJ/i.test(value)) return ""
  return /^\d{1,30}$/.test(value) ? value : ""
}
function pickToken(values, keys) {
  for (const key of keys) {
    const value = text(values[key]).replace(/^Bearer\s+/i, "")
    if (value && value.length <= 8192 && !/^sk-/i.test(value)) return value
  }
  return ""
}
function matchesIdentity(candidate, account) {
  if (account.hostAccount) return false
  if (account.browserRef?.accountKey === candidate.fingerprint) return true
  if (account.siteId !== candidate.siteId) return false
  const uid = safeUid(candidate.identity.uid)
  if (uid && text(account.metadata?.userId) === uid) return true
  const email = candidate.identity.email
  return Boolean(email && text(account.label).includes(email))
}
function savedCredentialMatches(candidate, account, store) {
  if (account.hostAccount || account.siteId !== candidate.siteId) return false
  try {
    const credential = store.getCredential?.(account.id)
    if (!credential) return false
    const candidateRefresh = candidate.credential.kind === "refresh" ? candidate.credential.refreshToken : ""
    const candidateAccess = candidate.credential.kind === "refresh" ? candidate.credential.accessToken : candidate.credential.value
    return Boolean((candidateRefresh && credential.refreshToken === candidateRefresh) || (candidateAccess && (credential.value === candidateAccess || credential.accessToken === candidateAccess)))
  } catch { return false }
}
function isLoopbackHostname(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "")
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "::ffff:127.0.0.1"
}
function validEndpoint(url, { allowWs = false } = {}) {
  try {
    const u = new URL(String(url))
    if (!isLoopbackHostname(u.hostname)) return false
    if (u.port !== "9222") return false
    if (u.username || u.password || u.hash) return false
    return allowWs ? u.protocol === "ws:" : u.protocol === "http:"
  } catch { return false }
}
function wsEndpointFromPage(page) {
  const raw = text(page?.webSocketDebuggerUrl)
  if (!raw) return ""
  try {
    const u = new URL(raw)
    if (u.protocol !== "ws:" || !isLoopbackHostname(u.hostname) || !DISCOVER_PORTS.includes(Number(u.port)) || u.username || u.password) return ""
    return u.href
  } catch { return "" }
}

function browserReadScript(origin) {
  // 值是固定字面量；页面传来的数据不参与脚本源码，避免注入。结果只取白名单键与类型化值。
  const keys = JSON.stringify(LOCAL_STORAGE_KEYS)
  return `(() => {
    if (location.origin !== ${JSON.stringify(origin)}) return { origin: location.origin, values: {} };
    const keys = ${keys};
    const values = {};
    for (const key of keys) {
      try {
        const raw = localStorage.getItem(key);
        if (typeof raw === "string" && raw.length > 0 && raw.length <= 20000) values[key] = raw;
      } catch {}
    }
    return { origin: location.origin, values };
  })()`
}

function withTimeout(promise, ms, code) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail(code)), ms)
  })
  timeout.catch(() => {})
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function fetchJson(fetchImpl, url, timeoutMs = CONNECT_TIMEOUT_MS) {
  try {
    const res = await withTimeout(Promise.resolve().then(() => fetchImpl(url, {
      method: "GET", redirect: "error", headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })), timeoutMs + 500, "unavailable")
    if (!res || Number(res?.status) !== 200) return null
    return await withTimeout(Promise.resolve().then(() => res.json()), timeoutMs, "unavailable")
  } catch { return null }
}

function cdpConnect(WebSocketImpl, url) {
  return new Promise((resolve, reject) => {
    let settled = false
    let socket
    const cleanup = () => {
      clearTimeout(timer)
      socket?.removeEventListener?.("open", onOpen)
      socket?.removeEventListener?.("error", onError)
    }
    const onOpen = () => { if (!settled) { settled = true; cleanup(); resolve(socket) } }
    const onError = () => { if (!settled) { settled = true; cleanup(); try { socket?.close?.() } catch {}; reject(fail("unavailable")) } }
    const timer = setTimeout(() => {
      if (!settled) { settled = true; cleanup(); try { socket?.close?.() } catch {}; reject(fail("unavailable")) }
    }, CONNECT_TIMEOUT_MS)
    try {
      socket = new WebSocketImpl(url)
      // Bun exposes both WHATWG addEventListener and Node-style .on; support both.
      if (typeof socket.addEventListener === "function") {
        socket.addEventListener("open", onOpen, { once: true })
        socket.addEventListener("error", onError, { once: true })
        socket.addEventListener("close", onError, { once: true })
      } else if (typeof socket.on === "function") {
        socket.on("open", onOpen)
        socket.on("error", onError)
      } else { throw new Error("unsupported socket") }
    } catch { cleanup(); reject(fail("unavailable")) }
  })
}

function cdpEvaluate(socket, expression) {
  const payload = { id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: false, userGesture: false } }
  return new Promise((resolve, reject) => {
    let timer
    const finish = (fn, value) => {
      clearTimeout(timer)
      closeSocket(socket)
      fn(value)
    }
    const onMessage = (event) => {
      let msg
      try {
        const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "")
        msg = JSON.parse(raw)
      } catch { return }
      if (msg?.id !== 1) return
      if (!msg.result?.exceptionDetails) finish(resolve, msg.result?.result?.value ?? null)
      else finish(reject, fail("browser_error"))
    }
    const onError = () => finish(reject, fail("unavailable"))
    const onClose = () => finish(reject, fail("unavailable"))
    timer = setTimeout(() => finish(reject, fail("unavailable")), EVAL_TIMEOUT_MS)
    try {
      if (typeof socket.addEventListener === "function") {
        socket.addEventListener("message", onMessage)
        socket.addEventListener("error", onError)
        socket.addEventListener("close", onClose)
      } else if (typeof socket.on === "function") {
        socket.on("message", onMessage)
        socket.on("error", onError)
        socket.on("close", onClose)
      }
      socket.send(JSON.stringify(payload))
    } catch { finish(reject, fail("unavailable")) }
  })
}

function closeSocket(socket) {
  try {
    if (typeof socket.close === "function") socket.close()
    else if (typeof socket.terminate === "function") socket.terminate()
  } catch {}
}

async function defaultReadPages(endpoint, WebSocketImpl, fetchImpl) {
  if (!validEndpoint(endpoint)) throw fail("invalid_endpoint", MESSAGES.invalid_endpoint)
  const primary = String(endpoint).replace(/\/$/, "")
  const candidates = [primary]
  for (const port of DISCOVER_PORTS) {
    const alt = `http://127.0.0.1:${port}`
    if (!candidates.includes(alt)) candidates.push(alt)
  }
  let connected = false
  let combined = []
  for (const base of candidates) {
    const pages = await fetchJson(fetchImpl, `${base}/json/list`)
    if (!Array.isArray(pages)) continue
    connected = true
    for (const page of pages) combined.push({ ...(object(page) ? page : {}), cdpEndpoint: base })
    if (combined.length) break
  }
  if (!connected) throw fail("unavailable")
  const out = []
  for (const page of combined) {
    if (!object(page) || page.type !== "page") continue
    let origin
    try { origin = new URL(String(page.url ?? "")).origin } catch { continue }
    if (!SITE_BY_ORIGIN[origin]) continue
    const ws = wsEndpointFromPage(page)
    if (!ws) continue
    const endpointUrl = new URL(ws)
    if (!DISCOVER_PORTS.includes(Number(endpointUrl.port))) continue
    let socket
    try {
      socket = await cdpConnect(WebSocketImpl, ws)
      const values = await cdpEvaluate(socket, browserReadScript(origin))
      if (object(values) && values.origin === origin) out.push({ url: String(page.url ?? ""), origin, values: object(values.values) ? values.values : {}, cdpEndpoint: page.cdpEndpoint })
    } catch {
      // 单个页面失败不影响其它标签页；错误消息绝不外泄。
      closeSocket(socket)
    }
  }
  Object.defineProperty(out, "stats", {
    value: {
      scannedPages: combined.filter((page) => object(page) && page.type === "page").length,
      supportedPages: combined.filter((page) => {
        if (!object(page) || page.type !== "page") return false
        try { return Boolean(SITE_BY_ORIGIN[new URL(String(page.url ?? "")).origin]) } catch { return false }
      }).length,
    },
    enumerable: false,
  })
  return out
}

function parsePages(pages, now, seen) {
  const out = []
  for (const page of Array.isArray(pages) ? pages.slice(0, MAX_CANDIDATES * 4) : []) {
    if (!object(page)) continue
    let origin
    try { origin = new URL(String(page.url ?? "")).origin } catch { continue }
    const siteId = SITE_BY_ORIGIN[origin]
    if (!siteId || text(page.origin) !== origin) continue
    const values = object(page.values) ? page.values : {}
    const accessToken = pickToken(values, ACCESS_KEYS)
    const refreshToken = pickToken(values, REFRESH_KEYS)
    const token = refreshToken || accessToken
    if (!token || token.length < 12 || seen.has(token)) continue
    let identity = { uid: "", email: "" }
    for (const key of META_KEYS.filter((k) => !/expires/i.test(k))) {
      const value = values[key]
      if (typeof value === "string" && value.startsWith("{") && value.length <= 20000) {
        identity = identityFromRaw(value)
      } else {
        const direct = identityFrom({ id: value, email: value })
        if (direct.uid || direct.email) identity = direct
      }
      if (identity.uid || identity.email) break
    }
    const rawExpiry = META_KEYS.filter((k) => /expires/i.test(k)).map((k) => values[k]).find(Boolean)
    const expires = expiryMs(rawExpiry, token)
    if (expires !== null && expires <= now()) continue
    seen.add(token)
    const credential = refreshToken
      ? { kind: "refresh", refreshToken, ...(accessToken ? { accessToken } : {}), ...(expires !== null ? { expiresAt: expires } : {}) }
      : { kind: "bearer", value: accessToken }
    const fingerprint = hash(token).slice(0, 24)
    const stableIdentity = identity.uid || identity.email
    const id = `browser-${hash(`${siteId}:${stableIdentity || fingerprint}`).slice(0, 24)}`
    const source = object(page.source) ? { browser: text(page.source.browser).slice(0, 40), profile: text(page.source.profile).slice(0, 40), file: text(page.source.file).slice(0, 40) } : null
    out.push({ id, siteId, token, credential, fingerprint, identity, expires, source, label: safeLabel(siteId, identity, token) })
    if (out.length >= MAX_CANDIDATES) break
  }
  return out
}

/**
 * createBrowserAccountsAdapter({ store, endpoint?, now?, fetchImpl?, readPages? })
 * Public API: preview() -> {accounts,skipped,imported,existing,scanId,message?}
 *             importAccounts({scanId,ids}) -> {accounts,skipped,imported,existing,message?}
 * readPages(endpoint) returns [{url, origin, values}] fixtures in tests; no credentials in results.
 */
export function createBrowserAccountsAdapter(options = {}) {
  const { store, now = Date.now, fetchImpl = globalThis.fetch, env = process.env } = options
  const endpoint = options.endpoint || DEFAULT_BROWSER_ENDPOINT
  const WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket
  const readPages = typeof options.readPages === "function"
    ? options.readPages
    : (target) => defaultReadPages(target, WebSocketImpl, fetchImpl)
  const localRead = typeof options.localRead === "function"
    ? options.localRead
    : (origins) => scanLocalBrowserSessions({ origins, configDir: store?.dir, env })
  let cache = null
  let importing = null

  async function scan() {
    if (cache && now() - cache.at <= TTL_MS) return cache
    if (cache) cache = null
    let pages = []
    let localStats = null
    let localError = null
  const useLocal = options.localRead !== false && (typeof options.localRead === "function" || options.readPages === undefined)
  if (!validEndpoint(endpoint)) return { candidates: [], reason: "invalid_endpoint", message: MESSAGES.invalid_endpoint }
  if (useLocal) {
      try {
        pages = await withTimeout(Promise.resolve().then(() => localRead(Object.values(ORIGIN_BY_SITE))), CONNECT_TIMEOUT_MS + EVAL_TIMEOUT_MS, "browser_error")
        localStats = pages?.stats ?? null
      } catch (error) { localError = error }
    }
    if (!Array.isArray(pages) || pages.length === 0) {
      try {
        pages = await withTimeout(Promise.resolve().then(() => readPages(endpoint)), CONNECT_TIMEOUT_MS + EVAL_TIMEOUT_MS + 2000, "unavailable")
      } catch (error) {
        if (localError) return { candidates: [], reason: "unavailable", message: MESSAGES.unavailable }
        const code = error?.code === "invalid_endpoint" ? "invalid_endpoint" : "unavailable"
        return { candidates: [], reason: code, message: code === "invalid_endpoint" ? MESSAGES.invalid_endpoint : MESSAGES.unavailable }
      }
    }
    const candidates = parsePages(pages, now, new Set())
    const scannedPages = Number.isFinite(pages?.stats?.scannedPages) ? pages.stats.scannedPages : (Array.isArray(pages) ? pages.length : 0)
    const supportedPages = Number.isFinite(pages?.stats?.supportedPages) ? pages.stats.supportedPages : (Array.isArray(pages) ? pages.filter((p) => object(p) && SITE_BY_ORIGIN[text(p.origin)]).length : 0)
    cache = { at: now(), scanId: randomBytes(12).toString("hex"), candidates, scannedPages, supportedPages, localStats }
    return cache
  }

  async function preview() {
    let result
    try { result = await scan() } catch { return { accounts: [], skipped: [], imported: 0, existing: 0, scanId: "", message: MESSAGES.unavailable } }
    return {
      accounts: result.candidates.map((candidate) => ({
        id: candidate.id, siteId: candidate.siteId,
        account: publicAccount({ id: candidate.id, siteId: candidate.siteId, label: candidate.label, enabled: true, source: "browser", credentialKind: candidate.credential.kind, createdAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() }, false),
        reason: "available",
        preview: {
          uid: candidate.identity.uid ? `${candidate.identity.uid.slice(0, 1)}***` : "",
          email: maskEmail(candidate.identity.email),
          expiresAt: candidate.expires ? new Date(candidate.expires).toISOString() : null,
          credentialKind: candidate.credential.kind,
          source: candidate.source,
        },
      })),
      skipped: [], imported: 0, existing: 0, scanId: result.scanId,
      ...(result.reason ? { reason: result.reason, message: result.message } : {
        message: result.candidates.length
          ? "已读取本机浏览器登录态（直接复制 access / refresh / 过期时间），请逐项确认后再导入。"
          : `${MESSAGES.no_session}（已扫描 ${result.scannedPages ?? 0} 个标签页，其中受支持站点 ${result.supportedPages ?? 0} 个）`,
      }),
    }
  }

  async function doImport(input = {}) {
    if (!store || typeof store.listAccounts !== "function" || typeof store.upsertAccount !== "function") throw fail("store_unavailable", MESSAGES.store_unavailable)
    const requested = input && typeof input === "object" ? input : {}
    const result = cache && requested.scanId === cache.scanId ? cache : null
    if (!result || now() - result.at > TTL_MS) throw fail("scan_missing", MESSAGES.scan_missing)
    if (typeof cache.scanId !== "string" || cache.scanId !== requested.scanId) throw fail("scan_missing", MESSAGES.scan_missing)
    const ids = Array.isArray(requested.ids) ? requested.ids : []
    if (!ids.length) throw fail("selection_invalid", MESSAGES.selection_invalid)
    const selected = result.candidates.filter((candidate) => ids.includes(candidate.id))
    if (!selected.length) throw fail("selection_invalid", MESSAGES.selection_invalid)
    const accounts = [], skipped = []
    let imported = 0, existing = 0, updated = 0
    for (const candidate of selected) {
      const saved = store.listAccounts()
      const current = saved.find((a) => a.id === candidate.id || matchesIdentity(candidate, a) || savedCredentialMatches(candidate, a, store))
      if (current) {
        if (!current.hostAccount && current.source === "browser" && current.siteId === candidate.siteId) {
          try {
            const savedUpdate = store.upsertAccount({
              ...current, id: current.id, siteId: current.siteId,
              label: current.label, enabled: current.enabled, tags: current.tags, group: current.group, note: current.note,
              source: "browser", credentialKind: candidate.credential.kind,
              browserRef: { siteId: candidate.siteId, accountKey: candidate.fingerprint },
              metadata: { ...(current.metadata || {}), ...(safeUid(candidate.identity.uid) ? { userId: safeUid(candidate.identity.uid) } : {}) },
              credential: candidate.credential,
            })
            accounts.push({ account: publicAccount(savedUpdate, true), reason: "updated" })
            updated++
            continue
          } catch {}
        }
        existing++
        accounts.push({ account: publicAccount(current, Boolean(store.hasCredential?.(current.id))), reason: current.hostAccount ? "existing" : "manual_preserved" })
        continue
      }
      const uid = safeUid(candidate.identity.uid)
      try {
        const stored = store.upsertAccount({
          id: candidate.id, siteId: candidate.siteId, label: candidate.label, enabled: true, source: "browser", credentialKind: candidate.credential.kind,
          browserRef: { siteId: candidate.siteId, accountKey: candidate.fingerprint },
          metadata: uid ? { userId: uid } : {},
          credential: candidate.credential,
        })
        accounts.push({ account: publicAccount(stored, true), reason: "imported" })
        imported++
      } catch {
        skipped.push({ siteId: candidate.siteId, reason: "store_unavailable", message: MESSAGES.store_unavailable })
      }
    }
    return { accounts, skipped, imported, existing, updated, message: "已复制本机登录态（access / refresh / 过期时间），没有读取密码库，也没有调用站点接口。" }
  }

  return {
    preview,
    importAccounts(input) {
      if (!importing) importing = doImport(input).finally(() => { importing = null })
      return importing
    },
  }
}

export const BROWSER_ACCOUNTS_SUPPORTED_SITES = Object.freeze(SUPPORTED_SITE_IDS)
export const BROWSER_ACCOUNTS_MESSAGES = MESSAGES
