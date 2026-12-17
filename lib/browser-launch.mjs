// 一键启动带 CDP 的独立调试浏览器：只使用本机 loopback 端口与固定站点 URL。
// 「接管」只复制本机 Chrome 的登录态文件（Cookies / Local Storage / 偏好），不读取、不上传、不复制密码库。
import { spawn, execFileSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const DEBUG_PORT = 9222
export const DEBUG_ENDPOINT = `http://127.0.0.1:${DEBUG_PORT}`
export const LAUNCH_URLS = Object.freeze([
  "https://sub.omniai.cc",
  "https://xingchiapi.com",
  "https://ai.chatflowsai.com",
  "https://jarvisai.to",
])

function browserCandidates() {
  const local = process.env.LOCALAPPDATA || ""
  const pf = process.env.ProgramFiles || "C:\\Program Files"
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  if (process.platform === "win32") {
    return [
      join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      join(local, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    ]
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
}

export function defaultBrowserUserData() {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || ""
    const chrome = join(local, "Google", "Chrome", "User Data")
    const edge = join(local, "Microsoft", "Edge", "User Data")
    if (existsSync(chrome)) return chrome
    if (existsSync(edge)) return edge
    return chrome
  }
  if (process.platform === "darwin") return join(process.env.HOME || "", "Library/Application Support/Google/Chrome")
  return join(process.env.HOME || "", ".config/google-chrome")
}

export function debugProfileDir(configDir) {
  return join(String(configDir || process.cwd()), "browser-debug-profile")
}

export function profileHasLoginState(profileDir) {
  const base = join(String(profileDir), "Default")
  return ["Network/Cookies", "Cookies", "Local Storage/leveldb"].some((rel) => existsSync(join(base, rel)))
}

function copyIfExists(src, dst) {
  if (!existsSync(src)) return false
  mkdirSync(join(dst, ".."), { recursive: true })
  try { copyFileSync(src, dst) } catch (error) {
    if (["EBUSY", "EPERM", "EACCES"].includes(error?.code)) {
      throw Object.assign(new Error("Chrome 正在运行，登录态文件被占用。请先完全退出 Chrome（包括后台），再点一次“接管现有 Chrome 登录态”。"), { status: 409, code: "chrome_running" })
    }
    throw error
  }
  return true
}

function copyDirIfExists(src, dst) {
  if (!existsSync(src)) return false
  mkdirSync(dst, { recursive: true })
  try { cpSync(src, dst, { recursive: true, force: true, errorOnExist: false }) } catch (error) {
    if (["EBUSY", "EPERM", "EACCES"].includes(error?.code)) {
      throw Object.assign(new Error("Chrome 正在运行，登录态目录被占用。请先完全退出 Chrome（包括后台），再点一次“接管现有 Chrome 登录态”。"), { status: 409, code: "chrome_running" })
    }
    throw error
  }
  return true
}

/**
 * 把默认 Chrome 的登录态复制到独立调试配置。复制一次后长期复用，不需要每次重新登录。
 * 只复制 Cookies、Local Storage、Preferences / Local State；不复制 Login Data（密码库）。
 */
export function takeoverChromeProfile({ configDir, sourceUserData = defaultBrowserUserData() } = {}) {
  const profile = debugProfileDir(configDir)
  const sourceDefault = join(String(sourceUserData), "Default")
  if (!existsSync(sourceDefault)) {
    throw Object.assign(new Error("未找到默认 Chrome 配置目录，请确认本机已安装并登录过 Chrome。"), { status: 404 })
  }
  mkdirSync(join(profile, "Default", "Network"), { recursive: true })
  const copied = []
  if (copyIfExists(join(sourceUserData, "Local State"), join(profile, "Local State"))) copied.push("Local State")
  for (const rel of ["Network/Cookies", "Cookies", "Preferences", "Secure Preferences"]) {
    if (copyIfExists(join(sourceDefault, rel), join(profile, "Default", rel))) copied.push(rel)
  }
  for (const rel of ["Local Storage", "Session Storage"]) {
    if (copyDirIfExists(join(sourceDefault, rel), join(profile, "Default", rel))) copied.push(rel)
  }
  if (!copied.length) {
    throw Object.assign(new Error("默认 Chrome 配置里没有可接管的登录态文件。"), { status: 404 })
  }
  writeFileSync(join(profile, ".acb-takeover.json"), JSON.stringify({ at: new Date().toISOString(), sourceUserData: String(sourceUserData), copied }), "utf8")
  return { profile, copied }
}

function createShortcut(executable, profile) {
  if (process.platform !== "win32") return null
  const desktop = join(process.env.USERPROFILE || "", "Desktop")
  const lnk = join(desktop, "Google Chrome 调试版.lnk")
  const args = `--remote-debugging-port=${DEBUG_PORT} --user-data-dir="${profile}" --no-first-run --no-default-browser-check`
  const script = [
    "$ws = New-Object -ComObject WScript.Shell",
    `$sc = $ws.CreateShortcut(${JSON.stringify(lnk)})`,
    `$sc.TargetPath = ${JSON.stringify(executable)}`,
    `$sc.Arguments = ${JSON.stringify(args)}`,
    `$sc.WorkingDirectory = ${JSON.stringify(join(executable, ".."))}`,
    `$sc.IconLocation = ${JSON.stringify(executable + ",0")}`,
    "$sc.Description = '带远程调试端口的 Chrome（保留登录态）'",
    "$sc.Save()",
  ].join("; ")
  try {
    const encoded = Buffer.from(script, "utf16le").toString("base64")
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { stdio: "ignore", timeout: 15000 })
    return lnk
  } catch { return null }
}

export function launchDebugBrowser({ configDir, spawnImpl = spawn, createShortcutImpl = createShortcut } = {}) {
  const profile = debugProfileDir(configDir)
  try { mkdirSync(profile, { recursive: true }) } catch {}
  const executable = browserCandidates().find((p) => p && existsSync(p))
  if (!executable) {
    throw Object.assign(new Error("未找到本机 Chrome/Edge 可执行文件，请手动按提示启动调试浏览器。"), { status: 404 })
  }
  const shortcut = createShortcutImpl?.(executable, profile) || null
  const args = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...LAUNCH_URLS,
  ]
  try {
    const child = spawnImpl(executable, args, { detached: true, stdio: "ignore", windowsHide: false })
    child.on?.("error", () => {})
    child.unref?.()
  } catch (error) {
    throw Object.assign(new Error(`启动调试浏览器失败：${String(error?.message ?? error)}`), { status: 500 })
  }
  return {
    ok: true, endpoint: DEBUG_ENDPOINT, profile, executable, urls: LAUNCH_URLS, shortcut,
    hasLoginState: profileHasLoginState(profile),
    message: profileHasLoginState(profile)
      ? "已启动调试浏览器，已复用接管的 Chrome 登录态。"
      : "已启动调试浏览器。当前是空配置；点“接管现有 Chrome 登录态”可把原 Chrome 的登录态复制过来，不用重新登录。",
  }
}
