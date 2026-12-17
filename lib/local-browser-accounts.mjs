// 本机浏览器登录态直读：只读 Local Storage 的 leveldb 文件，不启动浏览器、不读取密码库、不访问站点。
// 支持 New API 的 session/new-api 栈与 Sub2API 的 auth_token / refresh_token / token_expires_at / auth_user 组合。
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const KEYS = Object.freeze([
  "auth_token", "access_token", "accessToken", "refresh_token", "refreshToken",
  "token_expires_at", "expires_at", "expiresAt",
  "auth_user", "authUser", "user", "userInfo", "profile", "account", "userId", "user_id", "uid", "email",
])

function text(value) { return typeof value === "string" ? value.trim() : "" }

export function readVarint(buffer, offset) {
  let result = 0
  let shift = 0
  let pos = offset
  for (let i = 0; i < 10 && pos < buffer.length; i++, pos++) {
    const byte = buffer[pos]
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value: result, next: pos + 1 }
    shift += 7
  }
  return null
}

function readVarintBefore(buffer, end) {
  if (!(end > 0)) return null
  let start = end - 1
  const floor = Math.max(0, end - 10)
  while (start > floor && (buffer[start - 1] & 0x80) !== 0) start--
  const parsed = readVarint(buffer, start)
  return parsed && parsed.next === end ? { value: parsed.value, start } : null
}

export function decodeLocalStorageValue(buffer, start, length) {
  if (!(length > 0) || length > 1_000_000 || start < 0 || start + length > buffer.length) return null
  const marker = buffer[start]
  if (marker === 1) return buffer.subarray(start + 1, start + length).toString("utf8")
  if (marker === 0) {
    const raw = buffer.subarray(start + 1, start + length)
    return raw.toString("utf16le").replace(/\0+$/, "")
  }
  // 少量旧版本没有编码前缀；只接受可打印文本，避免把二进制块塞进解析链。
  const raw = buffer.subarray(start, start + length).toString("utf8")
  return /[\u0000-\u0008\u000e-\u001f\ufffd]/.test(raw) ? null : raw
}

function logValue(buffer, keyStart, keyLength) {
  const varint = readVarint(buffer, keyStart + keyLength)
  if (!varint || varint.value <= 0 || varint.value > 200_000) return null
  const value = decodeLocalStorageValue(buffer, varint.next, varint.value)
  return typeof value === "string" && value.length ? { value, end: varint.next + varint.value, style: "log" } : null
}

function tableValue(buffer, keyStart, keyLength) {
  // .ldb 数据块入口是 keyLen varint + valueLen varint + internal key(user key + 8B tag) + value。
  const valueLen = readVarintBefore(buffer, keyStart)
  const keyLen = valueLen && readVarintBefore(buffer, valueLen.start)
  if (!keyLen || keyLen.value !== keyLength + 8) return null
  const valueStart = keyStart + keyLength + 8
  const value = decodeLocalStorageValue(buffer, valueStart, valueLen.value)
  return typeof value === "string" && value.length ? { value, end: valueStart + valueLen.value, style: "ldb" } : null
}

export function extractOriginKeys(buffer, origin, keys = KEYS, style = "auto") {
  const values = {}
  let hits = 0
  for (const key of keys) {
    const needle = Buffer.concat([Buffer.from(`_${origin}\x00\x01`, "utf8"), Buffer.from(key, "utf8")])
    let from = 0
    while (hits < 500) {
      const at = buffer.indexOf(needle, from)
      if (at < 0) break
      const pos = at + needle.length
      const found = style === "ldb" ? tableValue(buffer, at, needle.length)
        : style === "log" ? logValue(buffer, at, needle.length)
          : (logValue(buffer, at, needle.length) || tableValue(buffer, at, needle.length))
      if (found) {
        const prior = values[key]
        if (!prior || found.end > prior.offset) values[key] = { value: found.value, offset: found.end }
        hits++
      }
      from = Math.max(at + 1, pos)
    }
  }
  return Object.fromEntries(Object.entries(values).map(([key, entry]) => [key, entry.value]))
}

function profileRank(file) {
  const name = file.split(/[\\/]/).pop() || ""
  const match = name.match(/^(\d+)\.(log|ldb)$/)
  const number = match ? Number(match[1]) : 0
  return (name.endsWith(".log") ? 10_000_000 : 0) + number
}

function userDataRoots(env, configDir) {
  const local = env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  const roots = [
    join(local, "Google", "Chrome", "User Data"),
    join(local, "Microsoft", "Edge", "User Data"),
    join(local, "Chromium", "User Data"),
    join(local, "browser-use", "chrome-profile"),
  ]
  if (configDir) roots.push(join(String(configDir), "browser-debug-profile"))
  return [...new Set(roots)]
}

function profileDirs(userData) {
  try {
    return readdirSync(userData, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name)))
      .slice(0, 12)
      .map((entry) => join(userData, entry.name))
  } catch { return [] }
}

export function scanLocalBrowserSessions({
  origins = [], configDir = "", env = process.env,
  fs = { readFileSync, readdirSync, statSync },
} = {}) {
  const wanted = new Set(origins.map((origin) => {
    try { return new URL(String(origin)).origin } catch { return "" }
  }).filter(Boolean))
  if (!wanted.size) return []
  const out = []
  const stats = { profiles: 0, files: 0, locked: 0 }
  for (const userData of userDataRoots(env, configDir)) {
    const browser = /browser-use/i.test(userData) ? "browser-use" : /Edge/i.test(userData) ? "Edge" : /Chromium/i.test(userData) ? "Chromium" : "Chrome"
    for (const profile of profileDirs(userData)) {
      const dir = join(profile, "Local Storage", "leveldb")
      let files
      try { files = fs.readdirSync(dir).filter((name) => /^\d+\.(log|ldb)$/.test(name)).sort((a, b) => profileRank(b) - profileRank(a)) } catch { continue }
      stats.profiles++
      for (const name of files.slice(0, 40)) {
        let buffer
        try {
          const file = join(dir, name)
          if (fs.statSync(file).size > 64 * 1024 * 1024) continue
          buffer = fs.readFileSync(file)
        } catch { stats.locked++; continue }
        stats.files++
        for (const origin of wanted) {
          const values = extractOriginKeys(buffer, origin, KEYS, name.endsWith(".ldb") ? "ldb" : "log")
          if (!Object.keys(values).length) continue
          const profileName = profile.split(/[\\/]/).pop()
          const source = { browser, profile: profileName, file: name, rank: profileRank(name) }
          const existing = out.find((page) => page.origin === origin && page.source?.browser === browser && page.source?.profile === profileName)
          if (existing) {
            if (source.rank > existing.source.rank) existing.source = source
            Object.assign(existing.values, values)
          } else out.push({ url: origin, origin, values, source })
        }
      }
    }
  }
  Object.defineProperty(out, "stats", { value: stats, enumerable: false })
  return out
}
