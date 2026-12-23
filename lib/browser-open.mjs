// 用系统默认浏览器打开受支持的站点地址。
// 不经过网页 iframe 的 window.open（沙箱没有 allow-popups，必然被拦），也不再依赖宿主 bridge。
import { spawn } from "node:child_process"

const PLATFORM_LAUNCHERS = Object.freeze({
  win32: { command: "rundll32.exe", args: (url) => ["url.dll,FileProtocolHandler", url] },
  darwin: { command: "open", args: (url) => [url] },
  linux: { command: "xdg-open", args: (url) => [url] },
})

/**
 * 只接受已经过站点白名单校验的 http(s) 地址。
 * 返回 Promise：spawn 事件到达才算派发成功；找不到浏览器时拒绝，由路由层给可读错误。
 */
export function openInDefaultBrowser(url, { platform = process.platform, spawnImpl = spawn, timeoutMs = 3000 } = {}) {
  let parsed
  try { parsed = new URL(String(url)) } catch { return Promise.reject(new Error("invalid url")) }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    return Promise.reject(new Error("url not allowed"))
  }
  const launcher = PLATFORM_LAUNCHERS[platform]
  if (!launcher) return Promise.reject(new Error(`unsupported platform: ${platform}`))
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    let child
    try {
      child = spawnImpl(launcher.command, launcher.args(parsed.href), {
        detached: true, stdio: "ignore", windowsHide: true,
      })
    } catch (error) {
      finish(reject, error)
      return
    }
    child.once?.("error", (error) => finish(reject, error))
    child.once?.("spawn", () => finish(resolve, { ok: true, opened: true, method: launcher.command }))
    // 某些平台不触发 spawn 事件时，不把请求线程永久挂住；只标记派发未验证。
    timer = setTimeout(() => finish(resolve, { ok: true, opened: true, verified: false, method: launcher.command }), timeoutMs)
    timer.unref?.()
    child.unref?.()
  })
}

const CDP_PORTS = Object.freeze([9222, 9333])

function sanitizeTarget(value) {
  try {
    const parsed = new URL(String(value))
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null
    return parsed.href
  } catch { return null }
}

async function cdpVersion(fetchImpl, endpoint, timeoutMs = 1500) {
  try {
    const res = await fetchImpl(`${endpoint}/json/version`, {
      method: "GET", redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || Number(res.status) !== 200) return null
    const body = await res.json()
    return body && typeof body === "object" && (typeof body.webSocketDebuggerUrl === "string" || typeof body.Browser === "string") ? body : null
  } catch { return null }
}

async function firstReachableCdpEndpoint(fetchImpl, signal) {
  for (const port of CDP_PORTS) {
    const endpoint = `http://127.0.0.1:${port}`
    const version = await cdpVersion(fetchImpl, endpoint)
    if (version) return endpoint
    if (signal?.aborted) return null
  }
  return null
}

/**
 * 在带 CDP 的浏览器里打开站点（优先使用调试端口）。返回 {opened, method:"cdp", endpoint}；
 * 没有任何 CDP 实例时返回 null，由调用方决定是否启动调试浏览器或回退系统默认浏览器。
 * 已有同站点标签时复用并导航，不再每次新建标签，避免一次弹出一堆网页。
 */
export async function openInCdpBrowser(url, { fetchImpl = globalThis.fetch, signal } = {}) {
  const target = sanitizeTarget(url)
  if (!target) return null
  const endpoint = await firstReachableCdpEndpoint(fetchImpl, signal)
  if (!endpoint) return null
  const origin = new URL(target).origin
  try {
    const listRes = await fetchImpl(`${endpoint}/json/list`, {
      method: "GET", redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(3000),
    })
    const tabs = listRes && Number(listRes.status) === 200 ? await listRes.json() : null
    const existing = Array.isArray(tabs)
      ? tabs.find((t) => t && t.type === "page" && typeof t.url === "string" && (t.url === target || t.url.startsWith(`${origin}/`)))
      : null
    if (existing && typeof existing.id === "string") {
      await fetchImpl(`${endpoint}/json/activate/${existing.id}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(2000),
      }).catch(() => {})
      if (existing.url !== target && typeof existing.webSocketDebuggerUrl === "string") {
        await navigateCdpTab(existing.webSocketDebuggerUrl, target).catch(() => {})
      }
      return { ok: true, opened: true, method: "cdp", endpoint, reused: true }
    }
  } catch { /* 列表失败时退回新建标签 */ }
  try {
    const res = await fetchImpl(`${endpoint}/json/new?${encodeURIComponent(target)}`, {
      method: "PUT", redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    })
    if (!res || Number(res.status) >= 300) return null
    return { ok: true, opened: true, method: "cdp", endpoint }
  } catch { return null }
}

function navigateCdpTab(wsUrl, target) {
  return new Promise((resolve, reject) => {
    let ws
    try { ws = new WebSocket(wsUrl) } catch (error) { reject(error); return }
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error("navigate timeout")) }, 4000)
    timer.unref?.()
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: target } }))
    }, { once: true })
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(event.data)
        if (msg && msg.id === 1) { clearTimeout(timer); try { ws.close() } catch {} ; resolve(msg.result) }
      } catch { /* ignore */ }
    })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws error")) }, { once: true })
  })
}

export { firstReachableCdpEndpoint }
