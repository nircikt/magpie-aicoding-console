// 把本机调试浏览器里的会话 Cookie（GitHub / Linux.do / 各 AI 站点的登录态）
// 自动续成持久 Cookie，避免 Chrome 重启后又要一遍遍登录。
// 只处理白名单域名 + 白名单鉴权 Cookie 名，绝不把普通追踪 Cookie 持久化。
import { SITES } from "./sites.mjs"

const AUTH_NAMES = new Set([
  "user_session", "__Host-user_session_same_site", "_gh_sess", "dotcom_user", "logged_in",
  "session", "new_api_refresh", "token", "auth_token", "access_token", "ca_console_rt",
  "remember_user_token", "sessionid", "sid", "auth", "jwt", "refresh_token",
])

const EXTRA_DOMAINS = new Set(["github.com", ".github.com", "linux.do", ".linux.do"])

function siteDomains() {
  const set = new Set(EXTRA_DOMAINS)
  for (const site of SITES) {
    try {
      const host = new URL(site.origin).hostname
      set.add(host)
      set.add(`.${host}`)
    } catch {}
  }
  return set
}

const DISCOVER_PORTS = [9222, 9333]

function cdpCommand(socket, id, method, params = {}, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(reject, new Error("cdp timeout")), timeoutMs)
    const onMessage = (raw) => {
      let msg
      try { msg = JSON.parse(String(raw.data ?? raw)) } catch { return }
      if (msg.id !== id) return
      finish(msg.error ? reject : resolve, msg.error ? new Error(msg.error.message || "cdp error") : msg.result)
    }
    const finish = (fn, value) => {
      clearTimeout(timer)
      socket.removeEventListener?.("message", onMessage)
      fn(value)
    }
    socket.addEventListener?.("message", onMessage)
    try { socket.send(JSON.stringify({ id, method, params })) } catch (error) { finish(reject, error) }
  })
}

async function firstPageSocket(fetchImpl, WebSocketImpl, signal) {
  for (const port of DISCOVER_PORTS) {
    const endpoint = `http://127.0.0.1:${port}`
    try {
      const res = await fetchImpl(`${endpoint}/json/list`, {
        method: "GET", redirect: "error", signal: signal ?? AbortSignal.timeout(1500),
      })
      if (!res || Number(res.status) !== 200) continue
      const pages = await res.json()
      const page = Array.isArray(pages) ? pages.find((p) => p && p.type === "page" && p.webSocketDebuggerUrl) : null
      if (!page) continue
      const socket = new WebSocketImpl(page.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        socket.addEventListener?.("open", resolve, { once: true })
        socket.addEventListener?.("error", reject, { once: true })
      })
      return socket
    } catch {}
  }
  return null
}

/**
 * 把白名单鉴权会话 Cookie 续期为 days 天；返回 {ok, persisted, domains}。
 * 任何失败都静默降级（不影响登录态读取）。
 */
export async function persistLoginCookies(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    days = 30,
    signal,
  } = options
  let socket
  try {
    socket = await firstPageSocket(fetchImpl, WebSocketImpl, signal)
    if (!socket) return { ok: false, persisted: 0, domains: [] }
    const { cookies } = await cdpCommand(socket, 1, "Network.getAllCookies")
    if (!Array.isArray(cookies)) return { ok: false, persisted: 0, domains: [] }
    const allowedDomains = siteDomains()
    const expires = Math.floor(Date.now() / 1000) + days * 86400
    const touched = new Set()
    let id = 2
    for (const cookie of cookies) {
      if (!cookie || typeof cookie.name !== "string" || !AUTH_NAMES.has(cookie.name)) continue
      const domain = typeof cookie.domain === "string" ? cookie.domain : ""
      if (!allowedDomains.has(domain)) continue
      const current = Number(cookie.expires)
      if (Number.isFinite(current) && current > expires) continue
      const params = {
        name: cookie.name, value: String(cookie.value ?? ""), expires,
        httpOnly: cookie.httpOnly === true, secure: cookie.secure === true,
      }
      if (domain) params.domain = domain
      else params.url = cookie.sourceScheme ? `${cookie.sourceScheme}://${cookie.sourceHost || ""}` : ""
      if (cookie.path) params.path = cookie.path
      if (cookie.sameSite && ["Strict", "Lax", "None"].includes(cookie.sameSite)) params.sameSite = cookie.sameSite
      try {
        await cdpCommand(socket, id++, "Network.setCookie", params)
        touched.add(domain)
      } catch {}
    }
    return { ok: true, persisted: touched.size, domains: [...touched].sort() }
  } catch {
    return { ok: false, persisted: 0, domains: [] }
  } finally {
    try { socket?.close?.() } catch {}
  }
}
