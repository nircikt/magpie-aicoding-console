// 浏览器网页登录态导入适配器（显式预览 → 显式导入；不自动签到，不读取密码/密码数据库）。
// 生产路径只走本机 CDP：GET http://127.0.0.1:9222/json/list → WebSocket Runtime.evaluate，
// 仅 exact supported origin；读取固定的 access/user 元数据字段，绝不读 password/refresh/整库。
// readPages 可用于离线测试注入 fixtures；生产代码不导航、不登录、不发任何上游请求。
import { createHash, randomBytes } from "node:crypto"
import { publicAccount } from "./store.mjs"
import { scanLocalBrowserSessionsAsync } from "./local-browser-accounts.mjs"
import { SITES } from "./sites.mjs"

export const DEFAULT_BROWSER_ENDPOINT = "http://127.0.0.1:9222"
// 显式注册的 origin 才能扫描；协议和凭据能力同步取站点表，避免 UI 已支持而扫描遗漏。
const BROWSER_SITES = SITES.filter((site) => site.authKinds.includes("bearer")
  && (/^(?:newapi(?:-relogin)?|nbapi-checkin|sub2api-.+)$/.test(site.protocol) || site.id === "chatanywhere"))
const SUPPORTED_SITE_IDS = BROWSER_SITES.map((site) => site.id)
const ORIGIN_BY_SITE = Object.freeze(Object.fromEntries(BROWSER_SITES.map((site) => [site.id, site.origin])))
// NBAPI 沿用 New API 的 Bearer 会话字段，但 access token 在顶层 auth_token。
const NEWAPI_SITE_IDS = new Set(BROWSER_SITES.filter((site) => /^(?:newapi(?:-relogin)?|nbapi-checkin)$/.test(site.protocol)).map((site) => site.id))
const CHATANYWHERE_SITE_IDS = new Set(["chatanywhere"])
const SITE_BY_ORIGIN = Object.freeze(Object.fromEntries(Object.entries(ORIGIN_BY_SITE).map(([id, origin]) => [origin, id])))
const ACCESS_KEYS = Object.freeze(["auth_token", "access_token", "accessToken", "token", "auth", "authToken", "userToken", "sessionToken"])
const REFRESH_KEYS = Object.freeze(["refresh_token", "refreshToken"])
const META_KEYS = Object.freeze(["auth_user", "authUser", "user", "userInfo", "profile", "account", "email", "userId", "uid", "user_id", "expires_at", "token_expires_at", "expiresAt"])
const FORBIDDEN_KEY = /(?:pass|pwd|secret|credential|cookie|refresh|one[-_]?time|otp|recovery|private|authorization|header|storage|indexeddb|localstorage|sessionstorage|browser|profile|fetch|xhr|websocket|eval|function|prototype|constructor|globalthis|window\.|document\.)/i
const CHATANYWHERE_SESSION_KEY = "chatanywhere-session"
const LOCAL_STORAGE_KEYS = Object.freeze([...ACCESS_KEYS, ...META_KEYS, CHATANYWHERE_SESSION_KEY])
// 这些站点的网页登录态在 HttpOnly Cookie（new_api_refresh / session）里；调试浏览器可通过 CDP 读到。
const COOKIE_SITE_IDS = new Set(["anyrouter", "openastra", "apicn", "freegg", "taotao", "chatanywhere"])
// new_api_refresh 的 Path 通常是 /api/user/auth，必须按 refresh 接口 URL 查询；
// acw_sc__v2/acw_tc/cdn_sec_tc 是 AnyRouter 的阿里云 ESA WAF 挑战 Cookie，缺了它会话会被 200 HTML 挑战拦截。
// WAF 挑战 Cookie 只影响当前请求能否过盾，通常短命且由响应自动续期；它们不决定登录凭据本身的寿命。
const WAF_COOKIE_NAMES = new Set(["acw_sc__v2", "acw_sc__v3", "acw_tc", "cdn_sec_tc", "cf_clearance", "__jsluid_s", "__jsl_clearance_s"])
// 真鉴权 Cookie：只有至少一个命中才构成可导入登录态；new_api_has_session 只是服务端写的会话提示，不是凭据。
const AUTH_COOKIE_NAMES = new Set(["new_api_refresh", "session", "token", "auth_token", "access_token", "ca_console_rt"])
const AUX_COOKIE_NAMES = new Set(["new_api_has_session", ...WAF_COOKIE_NAMES])
const NEWAPI_COOKIE_NAMES = new Set([...[...AUTH_COOKIE_NAMES].filter((name) => name !== "ca_console_rt"), ...AUX_COOKIE_NAMES])
const CHATANYWHERE_COOKIE_NAMES = new Set(["ca_console_rt"])
const COOKIE_AUTH_NAMES = new Set([...NEWAPI_COOKIE_NAMES, ...CHATANYWHERE_COOKIE_NAMES])
const cookieNamesForSite = (siteId) => siteId === "chatanywhere" ? CHATANYWHERE_COOKIE_NAMES : COOKIE_SITE_IDS.has(siteId) ? NEWAPI_COOKIE_NAMES : COOKIE_AUTH_NAMES
// new_api_refresh 的 Path 是 /api/user/auth，CDP Network.getCookies 是路径敏感的：
// 只查根 origin 会漏掉 Path 限定的换票 Cookie。ChatAnywhere 的换票接口在 /api/console/auth/refresh，
// 必须按站点查询对应换票地址，否则 ca_console_rt 这类 Path 限定 Cookie 读不到。
const DEFAULT_COOKIE_REFRESH_PATH = "/api/user/auth/refresh"
const COOKIE_REFRESH_PATHS = Object.freeze({ chatanywhere: "/api/console/auth/refresh" })
// New API 登录响应可保存在 user；不把 Sub2API refresh/auth_token 当作此协议凭据。
const NEWAPI_ACCESS_KEYS = Object.freeze(["access_token", "accessToken"])
const NEWAPI_STORAGE_KEYS = Object.freeze([...NEWAPI_ACCESS_KEYS, "user", "auth_user", "expires_at", "token_expires_at", "expiresAt"])
const NBAPI_SITE_IDS = new Set(["nbapi"])
const NBAPI_ACCESS_KEYS = Object.freeze(["auth_token", "access_token", "accessToken"])
const NBAPI_STORAGE_KEYS = Object.freeze(["auth_token", "auth_user", "token_expires_at"])
const TTL_MS = 2 * 60 * 1000
// 空结果短 TTL：登录后立刻重试能拿到新登录态，不被两分钟空缓存挡住。
const EMPTY_TTL_MS = 10 * 1000
const MAX_CDP_PAGES = 40
const MAX_CANDIDATES = 100
const CONNECT_TIMEOUT_MS = 5000
const EVAL_TIMEOUT_MS = 8000
const DISCOVER_PORTS = Object.freeze([9222, 9333])

const MESSAGES = Object.freeze({
  unavailable: "本机浏览器配置中没有发现受支持站点的登录态，也没检测到调试连接。可先在 Chrome/Edge 中登录目标站点后重试；也可点击“启动调试浏览器”作为备用方案，或用 chrome.exe --remote-debugging-port=9222 --user-data-dir=\"C:\\aicoding-browser-profile\"（Edge 换成 msedge.exe），登录后保持标签页打开再扫描。",
  invalid_endpoint: "只允许本机 loopback HTTP/WS 调试地址，已拒绝该地址。",
  no_session: "未从本机浏览器配置或已打开网页中读取到可用登录态。请确认 Chrome/Edge 配置文件中已登录目标站点；使用隔离配置时请先启动调试浏览器并登录。New API 站点必须有访问令牌；仅网页已登录或 user/Cookie 元数据不会被作为访问令牌导入。",
  store_unavailable: "管理站存储暂不可用，未导入任何账号。",
  scan_missing: "预览已过期或无效，请重新扫描网页登录态后再导入。",
  selection_invalid: "只能导入本次预览中明确勾选的候选项。",
  browser_error: "读取浏览器网页登录态失败，请确认调试浏览器已启动并重试。",
  busy_hint: "Chrome 正在独占占用登录态文件（EBUSY/权限不足），请完全退出 Chrome（包括后台进程）后重试，或改用“启动调试浏览器”。",
  identity_changed: "该浏览器账号与已保存账号的数字身份不一致，未覆盖更新；请确认后手动处理。",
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
  if (at <= 0) return ""
  return `${s[0]}***${s.slice(at)}`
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
function cookieHeaderOf(page, now, allowed = COOKIE_AUTH_NAMES, required = AUTH_COOKIE_NAMES) {
  const cookies = Array.isArray(page?.cookies) ? page.cookies : []
  const primary = []
  const auxiliary = []
  for (const cookie of cookies) {
    if (primary.length + auxiliary.length >= 20) break
    if (!object(cookie)) continue
    const name = text(cookie.name)
    const value = text(cookie.value)
    if (!name || !value || value.length > 8192 || !allowed.has(name)) continue
    const expires = Number(cookie.expires)
    if (Number.isFinite(expires) && expires > 0 && expires * 1000 <= now) continue
    ;(required.has(name) ? primary : auxiliary).push(`${name}=${value}`)
  }
  // 提示 Cookie 和 WAF Cookie 只能作为真鉴权 Cookie 的辅助项；单独出现不构成可导入会话。
  // 真鉴权项排在前面，避免大量辅助 Cookie 把关键凭据挤出长度上限。
  if (primary.length === 0) return ""
  return [...primary, ...auxiliary].join("; ").slice(0, 16_000)
}
function cookieFingerprintOf(page, allowed) {
  const auth = (Array.isArray(page?.cookies) ? page.cookies : [])
    .filter((cookie) => object(cookie) && AUTH_COOKIE_NAMES.has(text(cookie.name)) && allowed.has(text(cookie.name)))
    .map((cookie) => `${text(cookie.name)}=${text(cookie.value)}`)
    .sort()
  return hash(auth.join("; ")).slice(0, 24)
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
  const siteId = SITE_BY_ORIGIN[origin]
  const newapi = NEWAPI_SITE_IDS.has(siteId)
  const nbapi = NBAPI_SITE_IDS.has(siteId)
  const chatanywhere = CHATANYWHERE_SITE_IDS.has(siteId)
  const keys = JSON.stringify(nbapi ? NBAPI_STORAGE_KEYS : newapi ? NEWAPI_STORAGE_KEYS : LOCAL_STORAGE_KEYS)
  const nested = newapi
    ? `if (key === "user" || key === "auth_user") {
          const user = JSON.parse(raw);
          if (!user || typeof user !== "object" || Array.isArray(user)) continue;
          const safe = {};
          for (const field of ["id", "uid", "userId", "user_id", "email", "access_token", "accessToken"]) {
            if (typeof user[field] === "string" || typeof user[field] === "number") safe[field] = user[field];
          }
          values[key] = JSON.stringify(safe);
        } else values[key] = raw;`
    : chatanywhere
      ? `if (key === ${JSON.stringify(CHATANYWHERE_SESSION_KEY)}) {
          const session = JSON.parse(raw);
          if (!session || typeof session !== "object" || Array.isArray(session)) continue;
          const safe = {};
          for (const field of ["accessToken", "access_token", "refreshToken", "refresh_token", "expiresAt", "expires_at", "id", "uid", "userId", "email", "user", "profile"]) {
            const value = session[field];
            if (typeof value === "string" || typeof value === "number") safe[field] = value;
            else if ((field === "user" || field === "profile") && value && typeof value === "object" && !Array.isArray(value)) {
              const nestedUser = {};
              for (const nestedKey of ["id", "uid", "userId", "email", "username"]) {
                if (typeof value[nestedKey] === "string" || typeof value[nestedKey] === "number") nestedUser[nestedKey] = value[nestedKey];
              }
              safe[field] = nestedUser;
            }
          }
          values[key] = JSON.stringify(safe);
        } else values[key] = raw;`
      : "values[key] = raw;"
  return `(() => {
    if (location.origin !== ${JSON.stringify(origin)}) return { origin: location.origin, values: {} };
    const keys = ${keys};
    const values = {};
    for (const key of keys) {
      try {
        const raw = localStorage.getItem(key);
        if (typeof raw !== "string" || raw.length === 0 || raw.length > 20000) continue;
        ${nested}
      } catch {}
    }
    return { origin: location.origin, values };
  })()`
}

// 超时必须真正取消底层工作：把 AbortSignal 传给 worker/CDP，而不是只 race 一个被丢弃的 Promise。
function withTimeout(work, ms, code) {
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(fail(code)) }, ms)
  })
  timeout.catch(() => {})
  return Promise.race([Promise.resolve().then(() => work(controller.signal)), timeout]).finally(() => clearTimeout(timer))
}

async function fetchJson(fetchImpl, url, timeoutMs = CONNECT_TIMEOUT_MS, signal) {
  try {
    const res = await withTimeout((inner) => fetchImpl(url, {
      method: "GET", redirect: "error", headers: { accept: "application/json" },
      signal: AbortSignal.any([inner, AbortSignal.timeout(timeoutMs)]),
    }), timeoutMs + 500, "unavailable")
    if (!res || Number(res?.status) !== 200) return null
    return await withTimeout(() => res.json(), timeoutMs, "unavailable")
  } catch { return null }
}

function detachSocket(socket, listeners) {
  for (const [event, fn] of listeners) {
    if (typeof socket.removeEventListener === "function") socket.removeEventListener(event, fn)
    else if (typeof socket.removeListener === "function") socket.removeListener(event, fn)
  }
}

function cdpConnect(WebSocketImpl, url, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let socket
    // close/error/open 监听器全部移除：open 之后也不把连接期监听器泄漏到 evaluate 阶段。
    const cleanup = () => {
      clearTimeout(timer)
      if (socket) detachSocket(socket, [["open", onOpen], ["error", onError], ["close", onError]])
      signal?.removeEventListener?.("abort", onAbort)
    }
    const onOpen = () => { if (!settled) { settled = true; cleanup(); resolve(socket) } }
    const failClose = () => { if (!settled) { settled = true; cleanup(); closeSocket(socket); reject(fail("unavailable")) } }
    const onError = failClose
    const onAbort = failClose
    const timer = setTimeout(failClose, CONNECT_TIMEOUT_MS)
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
        socket.on("close", onError)
      } else { throw new Error("unsupported socket") }
      if (signal) {
        if (signal.aborted) failClose()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
    } catch { cleanup(); reject(fail("unavailable")) }
  })
}

function cdpCommand(socket, { id = 1, method, params = {} }, signal) {
  const payload = { id, method, params }
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    // finish 幂等（settled 守卫）+ 移除全部 message/error/close 监听器：close 后的迟到事件不再二次 settle。
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      detachSocket(socket, [["message", onMessage], ["error", onError], ["close", onClose]])
      signal?.removeEventListener?.("abort", onAbort)
      closeSocket(socket)
      fn(value)
    }
    const onMessage = (event) => {
      let msg
      try {
        const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "")
        msg = JSON.parse(raw)
      } catch { return }
      if (msg?.id !== id) return
      // CDP 协议层 error 与“evaluate 成功但值为 null”是两回事，不能混成 resolve(null)。
      if (msg.error) finish(reject, fail("browser_error"))
      else if (!msg.result?.exceptionDetails) finish(resolve, msg.result ?? null)
      else finish(reject, fail("browser_error"))
    }
    const onError = () => finish(reject, fail("unavailable"))
    const onClose = () => finish(reject, fail("unavailable"))
    const onAbort = () => finish(reject, fail("unavailable"))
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
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
      socket.send(JSON.stringify(payload))
    } catch { finish(reject, fail("unavailable")) }
  })
}

async function cdpEvaluate(socket, expression, signal) {
  const result = await cdpCommand(socket, {
    id: 1, method: "Runtime.evaluate",
    params: { expression, returnByValue: true, awaitPromise: false, userGesture: false },
  }, signal)
  return result?.result?.value ?? null
}

async function cdpCookies(socket, origin, signal, refreshPath = DEFAULT_COOKIE_REFRESH_PATH) {
  // Network.getCookies 是路径敏感的：只传根 origin 会漏掉 Path 限定的换票 Cookie。
  // 同时传根地址和该站点换票接口地址，浏览器返回对任一 URL 适用的 Cookie。
  const refreshUrl = new URL(refreshPath, origin).href
  const result = await cdpCommand(socket, { id: 2, method: "Network.getCookies", params: { urls: [origin, refreshUrl] } }, signal)
  if (!Array.isArray(result?.cookies)) return []
  // 按站点选白名单：New API 页面不收集 ChatAnywhere 的 ca_console_rt，反之亦然。
  const allowed = cookieNamesForSite(SITE_BY_ORIGIN[origin])
  return result.cookies
    .filter((cookie) => object(cookie) && allowed.has(String(cookie.name ?? "")) && typeof cookie.value === "string" && cookie.value.length > 0 && cookie.value.length <= 8192)
    .map((cookie) => ({
      name: String(cookie.name).slice(0, 80), value: cookie.value,
      domain: text(cookie.domain).slice(0, 200), path: text(cookie.path).slice(0, 200),
      expires: Number.isFinite(Number(cookie.expires)) ? Number(cookie.expires) : null,
      secure: cookie.secure === true, httpOnly: cookie.httpOnly === true,
    }))
}

function closeSocket(socket) {
  try {
    if (typeof socket.close === "function") socket.close()
    else if (typeof socket.terminate === "function") socket.terminate()
  } catch {}
}

export async function defaultReadPages(endpoint, WebSocketImpl, fetchImpl, { signal, maxPages = MAX_CDP_PAGES } = {}) {
  if (!validEndpoint(endpoint)) throw fail("invalid_endpoint", MESSAGES.invalid_endpoint)
  const primary = String(endpoint).replace(/\/$/, "")
  const candidates = [primary]
  for (const port of DISCOVER_PORTS) {
    const alt = `http://127.0.0.1:${port}`
    if (!candidates.includes(alt)) candidates.push(alt)
  }
  let connected = false
  const combined = []
  const seenPages = new Set()
  for (const base of candidates) {
    if (signal?.aborted) break
    const pages = await fetchJson(fetchImpl, `${base}/json/list`, CONNECT_TIMEOUT_MS, signal)
    if (!Array.isArray(pages)) continue
    connected = true
    let supportedHere = 0
    for (const page of pages) {
      if (!object(page)) continue
      const ws = text(page.webSocketDebuggerUrl)
      const dedupeKey = ws || `${base}\u0000${text(page.id) || text(page.url)}`
      if (seenPages.has(dedupeKey)) continue
      seenPages.add(dedupeKey)
      combined.push({ ...page, cdpEndpoint: base })
      if (page.type === "page") {
        try { if (SITE_BY_ORIGIN[new URL(String(page.url ?? "")).origin]) supportedHere++ } catch {}
      }
      if (combined.length >= MAX_CDP_PAGES * 4) break
    }
    // 只有该端口已含受支持站点页面才停止发现；否则继续探下一端口（目标标签可能在 9333）。
    if (supportedHere > 0) break
  }
  if (!connected) throw fail("unavailable")
  const out = []
  let opened = 0
  for (const page of combined) {
    if (signal?.aborted) break
    if (!object(page) || page.type !== "page") continue
    let origin
    try { origin = new URL(String(page.url ?? "")).origin } catch { continue }
    if (!SITE_BY_ORIGIN[origin]) continue
    const ws = wsEndpointFromPage(page)
    if (!ws) continue
    const endpointUrl = new URL(ws)
    if (!DISCOVER_PORTS.includes(Number(endpointUrl.port))) continue
    if (opened >= maxPages) break
    opened++
    let socket
    try {
      socket = await cdpConnect(WebSocketImpl, ws, signal)
      const values = await cdpEvaluate(socket, browserReadScript(origin), signal)
      let cookies = []
      if (COOKIE_SITE_IDS.has(SITE_BY_ORIGIN[origin])) {
        let cookieSocket
        try {
          cookieSocket = await cdpConnect(WebSocketImpl, ws, signal)
          const refreshPath = COOKIE_REFRESH_PATHS[SITE_BY_ORIGIN[origin]] ?? DEFAULT_COOKIE_REFRESH_PATH
          cookies = await cdpCookies(cookieSocket, origin, signal, refreshPath)
        } catch {
          cookies = []
        } finally {
          closeSocket(cookieSocket)
        }
      }
      if (object(values) && values.origin === origin) out.push({ url: String(page.url ?? ""), origin, values: object(values.values) ? values.values : {}, cookies, cdpEndpoint: page.cdpEndpoint })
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
  const seenIds = new Set()
  for (const page of Array.isArray(pages) ? pages.slice(0, MAX_CANDIDATES * 4) : []) {
    if (!object(page)) continue
    let origin
    try { origin = new URL(String(page.url ?? "")).origin } catch { continue }
    const siteId = SITE_BY_ORIGIN[origin]
    if (!siteId || text(page.origin) !== origin) continue
    const values = object(page.values) ? page.values : {}
    const newapi = NEWAPI_SITE_IDS.has(siteId)
    const chatanywhere = CHATANYWHERE_SITE_IDS.has(siteId)
    let newapiUser = null
    const newapiUserRaw = values.user || values.auth_user
    if (newapi && typeof newapiUserRaw === "string" && newapiUserRaw.length <= 20000) {
      try { const user = JSON.parse(newapiUserRaw); if (object(user)) newapiUser = user } catch {}
    }
    let chatanywhereSession = null
    if (chatanywhere && typeof values[CHATANYWHERE_SESSION_KEY] === "string" && values[CHATANYWHERE_SESSION_KEY].length <= 20000) {
      try { const session = JSON.parse(values[CHATANYWHERE_SESSION_KEY]); if (object(session)) chatanywhereSession = session } catch {}
    }
    const newapiKeys = NBAPI_SITE_IDS.has(siteId) ? NBAPI_ACCESS_KEYS : NEWAPI_ACCESS_KEYS
    const accessToken = newapi
      ? pickToken(values, newapiKeys) || pickToken(newapiUser || {}, newapiKeys)
      : chatanywhere
        ? pickToken(chatanywhereSession || {}, ACCESS_KEYS)
        : pickToken(values, ACCESS_KEYS)
    const refreshToken = newapi || chatanywhere ? "" : pickToken(values, REFRESH_KEYS)
    const token = chatanywhere ? (accessToken || refreshToken) : (refreshToken || accessToken)
    const source = object(page.source) ? { browser: text(page.source.browser).slice(0, 40), profile: text(page.source.profile).slice(0, 40), file: text(page.source.file).slice(0, 40) } : null
    const rawExpiryEarly = chatanywhere
      ? chatanywhereSession?.expiresAt ?? chatanywhereSession?.expires_at ?? ""
      : newapi ? META_KEYS.filter((k) => /expires/i.test(k)).map((k) => values[k]).find(Boolean) : ""
    const localExpiry = (newapi || chatanywhere) ? expiryMs(rawExpiryEarly, token) : null
    // 本地 token 缺失、过短或已过期都视为不可用；过期 token 不得再挡住 HttpOnly Cookie 回退。
    const localUsable = Boolean(token && token.length >= 12 && !(localExpiry !== null && localExpiry <= now()))
    // 五站 New API 与 ChatAnywhere 新前端的登录态都在 HttpOnly Cookie（new_api_refresh / ca_console_rt）里，Local Storage 只有 legacy 残留。
    const allowedCookies = cookieNamesForSite(siteId)
    const cookieHeader = (newapi || chatanywhere) && !localUsable
      ? cookieHeaderOf(page, now(), allowedCookies, AUTH_COOKIE_NAMES)
      : ""
    if (!localUsable && cookieHeader) {
      if (!seen.has(cookieHeader)) {
        const identity = chatanywhere
          ? identityFrom(chatanywhereSession?.user || chatanywhereSession?.profile || chatanywhereSession)
          : identityFrom(newapiUser)
        // 身份键只取真鉴权 Cookie；WAF 挑战刷新或会话提示变化不应让同一账号变成新候选。
        const fingerprint = cookieFingerprintOf(page, allowedCookies)
        const stableIdentity = identity.uid || identity.email
        const id = `browser-${hash(`${siteId}:${stableIdentity || fingerprint}`).slice(0, 24)}`
        if (!seenIds.has(id)) {
          seen.add(cookieHeader)
          seenIds.add(id)
          // 只取真鉴权 Cookie 的最早到期时间；WAF、会话提示与无关跟踪 Cookie 不污染凭据寿命。
          const selectedNames = new Set(cookieHeader.split("; ").map((pair) => pair.slice(0, pair.indexOf("="))).filter((name) => AUTH_COOKIE_NAMES.has(name)))
          const cookieExpiry = (Array.isArray(page.cookies) ? page.cookies : [])
            .filter((cookie) => selectedNames.has(text(cookie?.name)))
            .map((cookie) => Number(cookie?.expires))
            .filter((value) => Number.isFinite(value) && value > 0)
            .map((value) => value * 1000)
            .sort((a, b) => a - b)[0] ?? null
          out.push({
            id, siteId, token: cookieHeader,
            credential: { kind: "cookie", value: cookieHeader, ...(cookieExpiry ? { expiresAt: cookieExpiry } : {}) },
            fingerprint, identity, expires: cookieExpiry, source,
            label: `${SITES.find((site) => site.id === siteId)?.name || siteId} · Cookie 登录`,
          })
          if (out.length >= MAX_CANDIDATES) break
        }
      }
      continue
    }
    if (!localUsable || seen.has(token)) continue
    let identity = newapi ? identityFrom(newapiUser)
      : chatanywhere ? identityFrom(chatanywhereSession?.user || chatanywhereSession?.profile || chatanywhereSession)
        : { uid: "", email: "" }
    for (const key of (newapi || chatanywhere) ? [] : META_KEYS.filter((k) => !/expires/i.test(k))) {
      const value = values[key]
      if (typeof value === "string" && value.startsWith("{") && value.length <= 20000) {
        identity = identityFromRaw(value)
      } else {
        const direct = identityFrom({ id: value, email: value })
        if (direct.uid || direct.email) identity = direct
      }
      if (identity.uid || identity.email) break
    }
    const rawExpiry = chatanywhere
      ? chatanywhereSession?.expiresAt ?? chatanywhereSession?.expires_at ?? ""
      : META_KEYS.filter((k) => /expires/i.test(k)).map((k) => values[k]).find(Boolean)
    const expires = expiryMs(rawExpiry, token)
    // refresh 凭据的 expiresAt 只是 access token 到期时间；refresh token 仍可换票，不能因此丢弃候选。
    const renewable = Boolean(refreshToken) && !newapi && !chatanywhere
    if (expires !== null && expires <= now() && !renewable) continue
    seen.add(token)
    const credential = chatanywhere
      ? { kind: "bearer", value: token, ...(expires !== null ? { expiresAt: expires } : {}) }
      : refreshToken
        ? { kind: "refresh", refreshToken, ...(accessToken ? { accessToken } : {}), ...(expires !== null ? { expiresAt: expires } : {}) }
        : { kind: "bearer", value: accessToken }
    const fingerprint = hash(token).slice(0, 24)
    const stableIdentity = identity.uid || identity.email
    const id = `browser-${hash(`${siteId}:${stableIdentity || fingerprint}`).slice(0, 24)}`
    // 多 profile/多端口可能给出同一身份的候选：按 id 去重，保留先出现的（本地直读证据优先）。
    if (seenIds.has(id)) continue
    seenIds.add(id)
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
    : (target, opts = {}) => defaultReadPages(target, WebSocketImpl, fetchImpl, opts)
  const localRead = typeof options.localRead === "function"
    ? options.localRead
    : (origins, opts = {}) => scanLocalBrowserSessionsAsync({ origins, configDir: store?.dir, env, signal: opts?.signal })
  let cache = null
  let scanning = null
  const importInflight = new Map()
  let importQueue = Promise.resolve()

  async function runScan() {
    if (cache && now() - cache.at <= cache.ttl) return cache
    cache = null
    const useLocal = options.localRead !== false && (typeof options.localRead === "function" || options.readPages === undefined)
    if (!validEndpoint(endpoint)) return { candidates: [], reason: "invalid_endpoint", message: MESSAGES.invalid_endpoint, ttl: EMPTY_TTL_MS }
    let localPages = []
    let localStats = null
    if (useLocal) {
      try {
        localPages = await withTimeout((signal) => localRead(Object.values(ORIGIN_BY_SITE), { signal }), CONNECT_TIMEOUT_MS + EVAL_TIMEOUT_MS, "browser_error")
        localStats = localPages?.stats ?? null
      } catch { localPages = [] }
    }
    if (!Array.isArray(localPages)) localPages = []
    const localOrigins = new Set(localPages.map((page) => text(page?.origin)).filter(Boolean))
    const allOrigins = Object.values(ORIGIN_BY_SITE)
    // 本地页面即使覆盖全部 origin，也可能只有 user 空壳而没有 HttpOnly Cookie。
    // 只有本地已覆盖每个 Cookie 站点且该站确有可用候选时才跳过 CDP，否则仍读调试浏览器补全会话。
    const localCandidates = localPages.length ? parsePages(localPages, now, new Set()) : []
    const localCandidateSites = new Set(localCandidates.map((candidate) => candidate.siteId))
    const cookieSitesMissingLocally = [...COOKIE_SITE_IDS].some((siteId) => localOrigins.has(ORIGIN_BY_SITE[siteId]) && !localCandidateSites.has(siteId))
    const needCdp = !useLocal || localPages.length === 0 || allOrigins.some((origin) => !localOrigins.has(origin)) || cookieSitesMissingLocally
    let cdpPages = []
    let cdpError = null
    if (needCdp) {
      try {
        cdpPages = await withTimeout((signal) => readPages(endpoint, { signal }), CONNECT_TIMEOUT_MS + EVAL_TIMEOUT_MS + 2000, "unavailable")
      } catch (error) { cdpError = error }
    }
    if (!Array.isArray(cdpPages)) cdpPages = []
    let pages
    if (localPages.length === 0) {
      if (cdpError) {
        const code = cdpError?.code === "invalid_endpoint" ? "invalid_endpoint" : "unavailable"
        return { candidates: [], reason: code, message: code === "invalid_endpoint" ? MESSAGES.invalid_endpoint : MESSAGES.unavailable, ttl: EMPTY_TTL_MS }
      }
      pages = cdpPages
    } else {
      // 本地与 CDP 均保留原始页面边界，不按 origin 合并凭据。
      // 同 origin 不等于同身份，禁止跨 profile 拼接身份与 Cookie。
      // 独立解析全部页面，候选按身份或凭据去重；空壳本地页面不会压掉 CDP 会话。
      pages = [...localPages, ...cdpPages]
      const cdpStats = cdpPages?.stats ?? null
      const merged = {
        ...(localStats ?? {}),
        scannedPages: (Number(localStats?.scannedPages) || 0) + (Number(cdpStats?.scannedPages) || 0),
        supportedPages: (Number(localStats?.supportedPages) || 0) + (Number(cdpStats?.supportedPages) || 0),
      }
      Object.defineProperty(pages, "stats", { value: merged, enumerable: false })
    }
    const candidates = parsePages(pages, now, new Set())
    const scannedPages = Number.isFinite(pages?.stats?.scannedPages) ? pages.stats.scannedPages : (Array.isArray(pages) ? pages.length : 0)
    const supportedPages = Number.isFinite(pages?.stats?.supportedPages) ? pages.stats.supportedPages : (Array.isArray(pages) ? pages.filter((p) => object(p) && SITE_BY_ORIGIN[text(p.origin)]).length : 0)
    // 空结果用短 TTL：登录后 TTL 内重试不再恒空；非空保持两分钟预览窗口。
    cache = { at: now(), scanId: randomBytes(12).toString("hex"), candidates, scannedPages, supportedPages, localStats, ttl: candidates.length ? TTL_MS : EMPTY_TTL_MS }
    return cache
  }

  async function scan() {
    // preview 单飞：并发预览共享同一次扫描，不各跑一轮本地+CDP。
    if (!scanning) scanning = runScan().finally(() => { scanning = null })
    return scanning
  }

  async function preview() {
    let result
    try { result = await scan() } catch { return { accounts: [], skipped: [], imported: 0, existing: 0, scanId: "", message: MESSAGES.unavailable } }
    const found = new Set((result.candidates || []).map((candidate) => candidate.siteId))
    const missing = SUPPORTED_SITE_IDS.filter((id) => !found.has(id))
      .map((id) => SITES.find((site) => site.id === id)?.name || id)
    const missingHint = missing.length
      ? ` 未读到可导入的 Local Storage 令牌：${missing.join("、")}。这些站点多数使用 HttpOnly Cookie 或网页内存会话，普通 Chrome 不允许本机程序后台读取；请在对应站点详情用「粘贴 API 密钥 / Cookie 导入」，或启动调试浏览器登录后重试。`
      : ""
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
          ? `已读取本机浏览器登录态（直接复制 access / refresh / 过期时间），请逐项确认后再导入。${missingHint}`
          : `${MESSAGES.no_session}（已扫描 ${result.scannedPages ?? 0} 个标签页，其中受支持站点 ${result.supportedPages ?? 0} 个）${result.localStats?.busy || result.localStats?.permission ? ` ${MESSAGES.busy_hint}` : ""}`,
      }),
    }
  }

  async function doImport(input = {}) {
    if (!store || typeof store.listAccounts !== "function" || typeof store.upsertAccount !== "function") throw fail("store_unavailable", MESSAGES.store_unavailable)
    const requested = input && typeof input === "object" ? input : {}
    const result = cache && requested.scanId === cache.scanId ? cache : null
    if (!result || now() - result.at > (result.ttl ?? TTL_MS)) throw fail("scan_missing", MESSAGES.scan_missing)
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
          const candidateUid = safeUid(candidate.identity.uid)
          const savedUid = text(current.metadata?.userId)
          // 更新前身份守卫：已保存数字身份与候选冲突时不覆盖凭据/元数据，明确报 identity_changed。
          if (candidateUid && savedUid && savedUid !== candidateUid) {
            existing++
            accounts.push({ account: publicAccount(current, Boolean(store.hasCredential?.(current.id))), reason: "identity_mismatch" })
            skipped.push({ siteId: candidate.siteId, reason: "identity_changed", message: MESSAGES.identity_changed })
            continue
          }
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

  function importAccounts(input) {
    const requested = input && typeof input === "object" ? input : {}
    const ids = Array.isArray(requested.ids) ? [...requested.ids].sort() : []
    const key = JSON.stringify([String(requested.scanId ?? ""), ids])
    // 单飞只合并相同 input；不同勾选排队执行，绝不静默丢弃第二次选择。
    const inflight = importInflight.get(key)
    if (inflight) return inflight
    const run = importQueue.then(() => doImport(requested))
    importQueue = run.then(() => {}, () => {})
    const promise = run.finally(() => { importInflight.delete(key) })
    importInflight.set(key, promise)
    return promise
  }

  async function importForSite(siteId, { refresh = false } = {}) {
    const site = SITES.find((item) => item.id === siteId)
    if (!site || !SUPPORTED_SITE_IDS.includes(siteId)) {
      return {
        supported: false, siteId, candidateCount: 0, imported: 0, updated: 0, existing: 0,
        message: `${site?.name || siteId} 暂不支持自动读取浏览器登录态，请手动保存凭据。`,
      }
    }
    // 打开站点后轮询读取时，短 TTL 的空缓存会挡住新写入的登录态；调用方明确要求刷新时清掉它。
    if (refresh) cache = null
    const scanned = await preview()
    const candidates = scanned.accounts.filter((account) => account.siteId === siteId)
    if (!candidates.length) {
      return {
        supported: true, siteId, candidateCount: 0, imported: 0, updated: 0, existing: 0,
        needsCookie: COOKIE_SITE_IDS.has(siteId),
        message: `已打开 ${site.name}；该站点登录态保存在 HttpOnly Cookie，普通 Chrome 安全限制不允许后台读取。请在站点页面复制 API 密钥，再回到本页用「粘贴 API 密钥导入」保存；也可用调试浏览器打开后再读取。`,
      }
    }
    const result = await importAccounts({ scanId: scanned.scanId, ids: candidates.map((account) => account.id) })
    return {
      supported: true, siteId, candidateCount: candidates.length,
      imported: result.imported, updated: result.updated, existing: result.existing,
      accounts: result.accounts,
      message: result.imported || result.updated
        ? `已打开 ${site.name} 并自动读取 ${result.imported + result.updated} 个登录态。`
        : `已读取到 ${site.name} 的登录态，账号已存在。`,
    }
  }

  return {
    preview,
    importForSite,
    importAccounts,
  }
}

export const BROWSER_ACCOUNTS_SUPPORTED_SITES = Object.freeze(SUPPORTED_SITE_IDS)
export const BROWSER_ACCOUNTS_MESSAGES = MESSAGES
