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
