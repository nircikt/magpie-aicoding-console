// 一键启动带 CDP 的独立调试浏览器（独立 user-data-dir）：只使用本机 loopback 端口与固定六站签到/控制台 URL。
// 「接管」只复制本机 Chrome 的登录态文件（Cookies / Local Storage / 偏好），不读取、不上传、不复制密码库。
import { spawn, execFile } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync, renameSync, rmSync, statSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

export const DEBUG_PORT = 9222
export const DEBUG_ENDPOINT = `http://127.0.0.1:${DEBUG_PORT}`
export const LAUNCH_URLS = Object.freeze([
  "https://anyrouter.top/profile",
  "https://www.openastra.cloud/profile",
  "https://api.cn.com/profile",
  "https://freegg.app/profile",
  "https://aittbb.com/dashboard/overview",
  "https://chatanywhere.tech/console/overview",
  "https://agentrouter.org/console",
  "https://sub.omniai.cc/custom/daily-checkin",
  "https://xingchiapi.com/dashboard",
  "https://ai.chatflowsai.com/custom/daily-checkin",
  "https://gogo.aiqingxiang.xyz/check-in",
  "https://apifuli.com/checkin",
  "https://jarvisai.to/custom/perks",
  "https://nbapi.moyuhut.top/checkin",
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
      join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(local, "Vivaldi", "Application", "vivaldi.exe"),
    ]
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    ]
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser", "/usr/bin/vivaldi"]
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

// 会话文件最新写入时间：比较源与目标，目标更新时不盲目 force 覆盖。
function newestSessionMtime(base) {
  let newest = 0
  const visit = (path) => {
    try {
      const s = statSync(path)
      if (s.isDirectory()) { for (const name of readdirSync(path)) visit(join(path, name)) }
      else if (s.mtimeMs > newest) newest = s.mtimeMs
    } catch {}
  }
  for (const rel of ["Default/Network/Cookies", "Default/Cookies", "Default/Local Storage/leveldb", "Default/Session Storage"]) {
    visit(join(base, rel))
  }
  return newest
}

/**
 * 把默认 Chrome 的登录态复制到独立调试配置。复制一次后长期复用，不需要每次重新登录。
 * 只复制 Cookies（含 -journal/-wal/-shm）、Local Storage、Preferences / Local State；不复制 Login Data（密码库）。
 * 先复制到临时目录再原子 rename 替换；失败清理临时物并回滚旧配置；已有更新的调试会话不被旧源覆盖。
 */
export function takeoverChromeProfile({ configDir, sourceUserData = defaultBrowserUserData() } = {}) {
  const profile = debugProfileDir(configDir)
  const sourceDefault = join(String(sourceUserData), "Default")
  if (!existsSync(sourceDefault)) {
    throw Object.assign(new Error("未找到默认 Chrome 配置目录，请确认本机已安装并登录过 Chrome。"), { status: 404 })
  }
  if (profileHasLoginState(profile) && newestSessionMtime(profile) > newestSessionMtime(String(sourceUserData))) {
    return { status: "kept", port: DEBUG_PORT, urls: LAUNCH_URLS, profile, copied: [], keptExisting: true, message: "调试配置里已有更新的登录态，已保留现有会话，未用较旧的源文件覆盖。如需强制刷新，请先删除调试配置目录。" }
  }
  const suffix = randomBytes(6).toString("hex")
  const temp = `${profile}.tmp-${suffix}`
  const backup = `${profile}.old-${suffix}`
  let movedOld = false
  let renamed = false
  try {
    mkdirSync(join(temp, "Default", "Network"), { recursive: true })
    const copied = []
    if (copyIfExists(join(sourceUserData, "Local State"), join(temp, "Local State"))) copied.push("Local State")
    for (const rel of ["Network/Cookies", "Cookies", "Preferences", "Secure Preferences"]) {
      if (copyIfExists(join(sourceDefault, rel), join(temp, "Default", rel))) copied.push(rel)
      // SQLite 热日志必须一起拷，否则目标库可能是不一致快照。
      for (const extra of ["-journal", "-wal", "-shm"]) {
        if (copyIfExists(join(sourceDefault, rel + extra), join(temp, "Default", rel + extra))) copied.push(rel + extra)
      }
    }
    for (const rel of ["Local Storage", "Session Storage"]) {
      if (copyDirIfExists(join(sourceDefault, rel), join(temp, "Default", rel))) copied.push(rel)
    }
    if (!copied.length) {
      throw Object.assign(new Error("默认 Chrome 配置里没有可接管的登录态文件。"), { status: 404 })
    }
    writeFileSync(join(temp, ".acb-takeover.json"), JSON.stringify({ at: new Date().toISOString(), sourceUserData: String(sourceUserData), copied }), "utf8")
    if (existsSync(profile)) { renameSync(profile, backup); movedOld = true }
    renameSync(temp, profile)
    renamed = true
    if (movedOld) { try { rmSync(backup, { recursive: true, force: true }) } catch {} }
    return { status: "taken_over", port: DEBUG_PORT, urls: LAUNCH_URLS, profile, copied }
  } catch (error) {
    try { rmSync(temp, { recursive: true, force: true }) } catch {}
    if (movedOld && !renamed) {
      try { renameSync(backup, profile) } catch {}
      try { rmSync(backup, { recursive: true, force: true }) } catch {}
    }
    throw error
  }
}

// PowerShell 单引号串 + '' doubling：路径里的 $、反引号、双引号都保持字面量，绝不解释/注入。
export function buildShortcutScript({ lnk, executable, profile, port = DEBUG_PORT }) {
  const args = `--remote-debugging-port=${port} --user-data-dir="${profile}" --no-first-run --no-default-browser-check`
  const q = (value) => `'${String(value).replace(/'/g, "''")}'`
  return [
    "$ws = New-Object -ComObject WScript.Shell",
    `$sc = $ws.CreateShortcut(${q(lnk)})`,
    `$sc.TargetPath = ${q(executable)}`,
    `$sc.Arguments = ${q(args)}`,
    `$sc.WorkingDirectory = ${q(join(executable, ".."))}`,
    `$sc.IconLocation = ${q(executable + ",0")}`,
    "$sc.Description = '带远程调试端口的 Chrome（保留登录态）'",
    "$sc.Save()",
  ].join("; ")
}

// 异步创建桌面快捷方式：不阻塞请求线程；已存在则按需复用，不每次启动都重写。
export async function createShortcut(executable, profile, { execImpl, desktopDir } = {}) {
  if (process.platform !== "win32") return null
  const desktop = desktopDir || join(process.env.USERPROFILE || "", "Desktop")
  const lnk = join(desktop, "Google Chrome 调试版.lnk")
  if (existsSync(lnk)) return lnk
  const script = buildShortcutScript({ lnk, executable, profile })
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  const run = execImpl || ((file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15000, windowsHide: true }, (error) => error ? reject(error) : resolve())
  }))
  try {
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded])
    return lnk
  } catch { return null }
}

async function fetchDebugVersion(fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(`${DEBUG_ENDPOINT}/json/version`, {
      method: "GET", redirect: "error", headers: { accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
    if (!res || Number(res.status) !== 200) return null
    const body = await res.json()
    // 只认 CDP 形状：端口被普通 HTTP 服务占用时不能误判为调试浏览器。
    if (body && typeof body === "object" && (typeof body.webSocketDebuggerUrl === "string" || typeof body.Browser === "string")) return body
    return null
  } catch { return null }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function launchResultFields(profile, executable, shortcut, status = "launched") {
  const hasLoginState = profileHasLoginState(profile)
  return {
    status,
    port: DEBUG_PORT,
    endpoint: DEBUG_ENDPOINT, profile, executable, urls: LAUNCH_URLS, shortcut, hasLoginState,
    message: hasLoginState
      ? "已启动调试浏览器，已复用接管的 Chrome 登录态。"
      : "已启动调试浏览器。当前是空配置；点“接管现有 Chrome 登录态”可把原 Chrome 的登录态复制过来，不用重新登录。",
  }
}

/**
 * 生产路径（未注入 spawnImpl）返回 Promise：spawn 后在超时内轮询 GET /json/version，
 * 确认端口真的在监听才 resolve ok；spawn error 显式上抛；端口被占/未监听给明确提示。
 * 同步兼容仅用于旧测试注入（注入 spawnImpl 且未提供 fetchImpl/verify）：该路径不验证端口，
 * 返回的 ok 只代表 spawn 已派发，将来调用方不得把同步返回当作已验证。
 */
export function launchDebugBrowser(options = {}) {
  const { configDir, spawnImpl, createShortcutImpl, verify, verifyTimeoutMs = 10_000, pollIntervalMs = 250, urls } = options
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const profile = debugProfileDir(configDir)
  try { mkdirSync(profile, { recursive: true }) } catch {}
  const executable = browserCandidates().find((p) => p && existsSync(p))
  if (!executable) {
    throw Object.assign(new Error("未找到本机 Chrome/Edge 可执行文件，请手动按提示启动调试浏览器。"), { status: 404 })
  }
  const args = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(Array.isArray(urls) && urls.length ? urls : LAUNCH_URLS),
  ]
  const legacySync = typeof spawnImpl === "function" && options.fetchImpl === undefined && verify !== true
  if (legacySync) {
    // 旧测试注入契约：同步返回、不验证端口（见函数注释）。
    const shortcut = createShortcutImpl?.(executable, profile) || null
    try {
      const child = spawnImpl(executable, args, { detached: true, stdio: "ignore", windowsHide: false })
      child.on?.("error", () => {})
      child.unref?.()
    } catch (error) {
      throw Object.assign(new Error(`启动调试浏览器失败：${String(error?.message ?? error)}`), { status: 500 })
    }
    return { ok: true, ...launchResultFields(profile, executable, shortcut, "launched") }
  }
  return (async () => {
    const shortcut = (createShortcutImpl ? await createShortcutImpl(executable, profile) : await createShortcut(executable, profile)) || null
    // 端口已有可用 CDP 实例：复用，不再 spawn 第二个实例争端口。
    const existing = await fetchDebugVersion(fetchImpl, 1500)
    if (existing) {
      return { ok: true, reused: true, ...launchResultFields(profile, executable, shortcut, "reused"), message: "调试端口已有可用的 CDP 实例，已复用现有调试浏览器。" }
    }
    let spawnError = null
    try {
      const child = (spawnImpl || spawn)(executable, args, { detached: true, stdio: "ignore", windowsHide: false })
      child.on?.("error", (error) => { spawnError = error })
      child.unref?.()
    } catch (error) {
      throw Object.assign(new Error(`启动调试浏览器失败：${String(error?.message ?? error)}`), { status: 500, code: "spawn_error" })
    }
    const deadline = Date.now() + verifyTimeoutMs
    while (Date.now() < deadline) {
      if (spawnError) {
        throw Object.assign(new Error(`启动调试浏览器失败：${String(spawnError?.message ?? spawnError)}`), { status: 500, code: "spawn_error" })
      }
      const version = await fetchDebugVersion(fetchImpl, Math.min(1500, Math.max(1, deadline - Date.now())))
      if (version) {
        return { ok: true, verified: true, ...launchResultFields(profile, executable, shortcut, "launched") }
      }
      await sleep(pollIntervalMs)
    }
    if (spawnError) {
      throw Object.assign(new Error(`启动调试浏览器失败：${String(spawnError?.message ?? spawnError)}`), { status: 500, code: "spawn_error" })
    }
    throw Object.assign(new Error(`调试浏览器未在 ${verifyTimeoutMs} 毫秒内打开调试端口 ${DEBUG_PORT}：端口可能被其他程序占用，或浏览器启动失败。请检查端口占用后重试。`), { status: 504, code: "debug_port_unverified" })
  })()
}
