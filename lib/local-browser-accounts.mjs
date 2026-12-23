// 本机浏览器登录态直读：只读 Local Storage 的 leveldb 文件，不启动浏览器、不读取密码库、不访问站点。
// 支持 New API 的 session/new-api 栈与 Sub2API 的 auth_token / refresh_token / token_expires_at / auth_user 组合。
// leveldb 的 .ldb 表是 SSTable（数据块多为 Snappy 压缩），.log 是 32KB 分块日志；必须按真实格式解析才能读全。
// 生产扫描走 scanLocalBrowserSessionsAsync（worker_threads，主线程不阻塞，deadline 可真正 terminate）；
// scanLocalBrowserSessions 是可注入 fs/roots 的同步核心，仅供测试注入与 worker 内部复用。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

// 白名单键：与 CDP 路径的 LOCAL_STORAGE_KEYS 对齐，只输出受支持站点的这些键，无关站点与非白名单键一律不读。
// 覆盖 New API（user/auth_user 内嵌 access_token/accessToken/id/email）、sub2api（auth_token/refresh_token/auth_user）、
// NBAPI（auth_token）与 ChatAnywhere（chatanywhere-session 内嵌 accessToken）。
const KEYS = Object.freeze([
  // 访问令牌：sub2api 顶层 auth_token；New API 顶层 access_token/accessToken；通用别名
  "auth_token", "access_token", "accessToken", "token", "auth", "authToken", "userToken", "sessionToken",
  // 刷新令牌（sub2api refresh 登录，导入为 refresh 凭据）
  "refresh_token", "refreshToken",
  // 过期时间
  "token_expires_at", "expires_at", "expiresAt",
  // 用户元数据：sub2api auth_user；New API user/auth_user（内嵌 access_token/accessToken/id/email）
  "auth_user", "authUser", "user", "userInfo", "profile", "account", "userId", "user_id", "uid", "email",
  // ChatAnywhere 会话（内嵌 accessToken）
  "chatanywhere-session",
])

// 解析预算：单块 Snappy 帽 64MB 之外，跨块累计解压、条目总数、WriteBatch 输出都必须有上限，畸形文件绝不 OOM。
export const SCAN_LIMITS = Object.freeze({
  maxFileBytes: 64 * 1024 * 1024,
  maxDecompressedBytesPerFile: 256 * 1024 * 1024,
  maxEntriesPerFile: 200_000,
  maxTotalEntries: 200_000,
  maxTotalReadBytes: 512 * 1024 * 1024,
  maxValueBytes: 1_000_000,
  maxFilesPerProfile: 40,
  maxProfilesPerRoot: 16,
  scanDeadlineMs: 13_000,
})

const SSTABLE_MAGIC = Buffer.from("57fb808b247547db", "hex")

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
  if (!(length > 0) || length > SCAN_LIMITS.maxValueBytes || start < 0 || start + length > buffer.length) return null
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
  // 值长度上限与 ldb 路径统一为 maxValueBytes：同一 auth_user 不能因来源文件类型不同而被丢。
  if (!varint || varint.value <= 0 || varint.value > SCAN_LIMITS.maxValueBytes) return null
  const value = decodeLocalStorageValue(buffer, varint.next, varint.value)
  return typeof value === "string" && value.length ? { value, end: varint.next + varint.value, style: "log" } : null
}

function internalSequence(buffer, keyStart, keyLength) {
  if (keyStart + keyLength + 8 > buffer.length) return null
  const seq = buffer.readBigUInt64LE(keyStart + keyLength) >> 8n
  return seq <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(seq) : null
}

function tableValue(buffer, keyStart, keyLength) {
  // .ldb 数据块入口是 keyLen varint + valueLen varint + internal key(user key + 8B tag) + value。
  const valueLen = readVarintBefore(buffer, keyStart)
  const keyLen = valueLen && readVarintBefore(buffer, valueLen.start)
  if (!keyLen || keyLen.value !== keyLength + 8) return null
  const valueStart = keyStart + keyLength + 8
  const value = decodeLocalStorageValue(buffer, valueStart, valueLen.value)
  if (typeof value !== "string" || !value.length) return null
  return { value, end: valueStart + valueLen.value, style: "ldb", seq: internalSequence(buffer, keyStart, keyLength) }
}

// 兼容入口：对未压缩的原始/旧格式字节做启发式提取（也被单元测试的合成样例使用）。
// ldb 内同一用户键按 sequence 降序排列：启发式必须优先真实 sequence，不能按偏移取最大（那会选到最旧版本）。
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
        const foundSeq = Number.isSafeInteger(found.seq) ? found.seq : null
        const priorSeq = prior && Number.isSafeInteger(prior.seq) ? prior.seq : null
        let better
        if (!prior) better = true
        else if (foundSeq !== null && priorSeq !== null) better = foundSeq > priorSeq || (foundSeq === priorSeq && found.end > prior.offset)
        else if (foundSeq !== null || priorSeq !== null) better = foundSeq !== null
        else better = found.end > prior.offset
        if (better) values[key] = { value: found.value, offset: found.end, seq: foundSeq }
        hits++
      }
      from = Math.max(at + 1, pos)
    }
  }
  return Object.fromEntries(Object.entries(values).map(([key, entry]) => [key, entry.value]))
}

// ---------------------------------------------------------------------------
// 真实 LevelDB 解析：Snappy 解压 + SSTable 块 + 32KB 分块日志
// ---------------------------------------------------------------------------

export function snappyUncompress(src) {
  let pos = 0
  let result = 0
  let shift = 0
  while (true) {
    if (pos >= src.length || shift > 28) throw new Error("snappy: bad length")
    const byte = src[pos++]
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) break
    shift += 7
  }
  if (!(result >= 0) || result > 64 * 1024 * 1024) throw new Error("snappy: oversized")
  const out = Buffer.alloc(result)
  let op = 0
  while (pos < src.length) {
    const tag = src[pos++]
    const type = tag & 3
    if (type === 0) {
      let len = tag >> 2
      if (len < 60) len += 1
      else {
        const n = len - 59
        if (pos + n > src.length || n > 4) throw new Error("snappy: literal length")
        len = 0
        for (let i = 0; i < n; i++) len += src[pos + i] * 2 ** (8 * i)
        pos += n
        len += 1
      }
      if (pos + len > src.length || op + len > result) throw new Error("snappy: literal overflow")
      src.copy(out, op, pos, pos + len)
      pos += len
      op += len
    } else {
      let len, offset
      if (type === 1) {
        if (pos >= src.length) throw new Error("snappy: copy1")
        len = ((tag >> 2) & 7) + 4
        offset = ((tag >> 5) << 8) | src[pos++]
      } else if (type === 2) {
        if (pos + 2 > src.length) throw new Error("snappy: copy2")
        len = (tag >> 2) + 1
        offset = src[pos] | (src[pos + 1] << 8)
        pos += 2
      } else {
        if (pos + 4 > src.length) throw new Error("snappy: copy4")
        len = (tag >> 2) + 1
        offset = src.readUInt32LE(pos)
        pos += 4
      }
      if (offset <= 0 || offset > op || op + len > result) throw new Error("snappy: copy overflow")
      for (let i = 0; i < len; i++) out[op + i] = out[op - offset + i]
      op += len
    }
  }
  if (op !== result) throw new Error("snappy: length mismatch")
  return out
}

// CRC-32C（Castagnoli），leveldb 日志记录校验多项式；Node 内置 zlib.crc32 是 IEEE 多项式，不能混用。
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32c(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC32C_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// Chromium 的 LevelDB 写日志校验是 type+data；更通用的 LevelDB 约定是 data+type。
// 两种字节序都按合法校验接受：真实 Chrome 只认前者，而只按后者校验会整块丢弃
// 尚未 compact 的最新登录态（例如刚写入、还在 .log 里的 AgentRouter user）。
function maskedLogCrc(bytes) {
  const c = crc32c(bytes)
  return (((c >>> 15) | (c << 17)) + 0xa282ead8) >>> 0
}
function logRecordCrcMatches(data, type, stored) {
  return maskedLogCrc(Buffer.concat([data, Buffer.from([type])])) === stored
    || maskedLogCrc(Buffer.concat([Buffer.from([type]), data])) === stored
}

function readHandle(buffer, offset) {
  const a = readVarint(buffer, offset)
  if (!a) return null
  const b = readVarint(buffer, a.next)
  if (!b) return null
  return { offset: a.value, size: b.value, next: b.next }
}

function blockEntries(block) {
  if (!block || block.length < 8) return []
  const numRestarts = block.readUInt32LE(block.length - 4)
  if (numRestarts < 1 || numRestarts > (block.length - 4) / 4) return []
  const limit = block.length - 4 - numRestarts * 4
  const entries = []
  let p = 0
  let prev = Buffer.alloc(0)
  while (p < limit) {
    const shared = readVarint(block, p); if (!shared) break; p = shared.next
    const nonShared = readVarint(block, p); if (!nonShared) break; p = nonShared.next
    const valueLen = readVarint(block, p); if (!valueLen) break; p = valueLen.next
    if (shared.value > prev.length || p + nonShared.value + valueLen.value > limit + 4) break
    const key = Buffer.concat([prev.subarray(0, shared.value), block.subarray(p, p + nonShared.value)])
    p += nonShared.value
    const value = block.subarray(p, p + valueLen.value)
    p += valueLen.value
    entries.push([key, value])
    prev = key
  }
  return entries
}

function decodeBlock(buffer, handle, budget, stats) {
  if (!handle || handle.size <= 0 || handle.offset < 0 || handle.offset + handle.size + 5 > buffer.length) return null
  const raw = buffer.subarray(handle.offset, handle.offset + handle.size)
  const compression = buffer[handle.offset + handle.size]
  let block = null
  if (compression === 0) block = raw
  else if (compression === 1) {
    // Snappy 解压失败不静默：计数并跳过该块，单块损坏不拖垮整表解析。
    try { block = snappyUncompress(raw) } catch {
      if (stats) stats.snappyFailed = (stats.snappyFailed ?? 0) + 1
      return null
    }
  }
  else {
    // 未知压缩类型（如新版本的 zstd）不再静默跳过：记 stats 供上层诊断。
    if (stats) stats.unknownCompression = (stats.unknownCompression ?? 0) + 1
    return null
  }
  if (budget) {
    if (budget.decompressed + block.length > budget.maxDecompressedBytes) {
      if (stats) stats.budgetExceeded = true
      return null
    }
    budget.decompressed += block.length
    if (stats) stats.decompressedBytes = (stats.decompressedBytes ?? 0) + block.length
  }
  return block
}

// 解析 SSTable (.ldb)：返回 [{ key: 用户键, value: 原始值字节, type, seq }]。
// opts: { stats, maxDecompressedBytes, maxEntries, filter }。filter 命中才保留，且复制键值以释放整块引用。
export function parseSSTableEntries(buffer, opts = {}) {
  const stats = opts.stats ?? null
  const maxEntries = Number.isSafeInteger(opts.maxEntries) ? opts.maxEntries : SCAN_LIMITS.maxEntriesPerFile
  if (!buffer || buffer.length < 48) return []
  // footer 末 8 字节是固定 magic；不校验会把任意二进制当索引块解析。
  if (!buffer.subarray(buffer.length - 8).equals(SSTABLE_MAGIC)) {
    if (stats) stats.badFooter = (stats.badFooter ?? 0) + 1
    return []
  }
  const budget = { decompressed: 0, maxDecompressedBytes: Number.isFinite(opts.maxDecompressedBytes) ? opts.maxDecompressedBytes : SCAN_LIMITS.maxDecompressedBytesPerFile }
  const entries = []
  const footerStart = buffer.length - 48
  let indexBlock = null
  for (const startPad of [1, 0]) {
    try {
      const meta = readHandle(buffer, footerStart + startPad)
      if (!meta) continue
      const index = readHandle(buffer, meta.next)
      if (!index) continue
      const block = decodeBlock(buffer, index, budget, stats)
      if (!block) continue
      const probe = blockEntries(block)
      if (probe.length) { indexBlock = block; break }
    } catch {
      if (stats) stats.decodeFailed = (stats.decodeFailed ?? 0) + 1
    }
  }
  if (!indexBlock) return []
  for (const [, handleBytes] of blockEntries(indexBlock)) {
    if (entries.length >= maxEntries) { if (stats) stats.entriesTruncated = true; break }
    if (stats?.budgetExceeded) break
    const handle = readHandle(handleBytes, 0)
    if (!handle) continue
    let block
    try { block = decodeBlock(buffer, handle, budget, stats) } catch {
      if (stats) stats.decodeFailed = (stats.decodeFailed ?? 0) + 1
      continue
    }
    if (!block) continue
    for (const [internalKey, value] of blockEntries(block)) {
      if (entries.length >= maxEntries) { if (stats) stats.entriesTruncated = true; break }
      if (internalKey.length < 8) continue
      const type = internalKey[internalKey.length - 8]
      // InternalKey 的末尾是 LE uint64: (sequence << 8) | type，不是高 32 位。
      const sequence = internalKey.readBigUInt64LE(internalKey.length - 8) >> 8n
      if (sequence > BigInt(Number.MAX_SAFE_INTEGER)) continue
      const key = internalKey.subarray(0, internalKey.length - 8)
      if (opts.filter && !opts.filter(key)) continue
      // 白名单命中才复制保留；未命中的块引用随 block 一起释放，避免 entries 长期钉住解压块。
      entries.push({
        key: opts.filter ? Buffer.from(key) : key,
        value: opts.filter ? Buffer.from(value) : value,
        type, seq: Number(sequence),
      })
      if (stats) stats.entriesSeen = (stats.entriesSeen ?? 0) + 1
    }
  }
  return entries
}

function parseWriteBatch(data, out, opts) {
  if (!data || data.length < 12) return
  const stats = opts?.stats ?? null
  const maxEntries = Number.isSafeInteger(opts?.maxEntries) ? opts.maxEntries : SCAN_LIMITS.maxEntriesPerFile
  const sequence = data.readBigUInt64LE(0)
  if (sequence > BigInt(Number.MAX_SAFE_INTEGER)) return
  const count = data.readUInt32LE(8)
  let p = 12
  for (let i = 0; i < count && p < data.length; i++) {
    // WriteBatch 的 count 字段不可信：输出条目数必须有硬上限。
    if (out.length >= maxEntries) { if (stats) stats.entriesTruncated = true; return }
    const type = data[p++]
    const keyLen = readVarint(data, p)
    if (!keyLen) break
    p = keyLen.next
    if (p + keyLen.value > data.length) break
    const key = data.subarray(p, p + keyLen.value)
    p += keyLen.value
    if (type === 1) {
      const valueLen = readVarint(data, p)
      if (!valueLen) break
      p = valueLen.next
      if (p + valueLen.value > data.length) break
      const seq = Number(sequence) + i
      if (!Number.isSafeInteger(seq)) break
      out.push({ key, value: data.subarray(p, p + valueLen.value), type: 1, seq })
      if (stats) stats.entriesSeen = (stats.entriesSeen ?? 0) + 1
      p += valueLen.value
    } else if (type === 0) {
      const seq = Number(sequence) + i
      if (!Number.isSafeInteger(seq)) break
      out.push({ key, value: null, type: 0, seq })
      if (stats) stats.entriesSeen = (stats.entriesSeen ?? 0) + 1
    } else break
  }
}

// 解析 leveldb 的 32KB 分块日志 (.log / MANIFEST 同格式)：重组跨块的 FIRST/MIDDLE/LAST 记录。
// 记录头 4 字节是 masked CRC-32C：非零 CRC 必须校验，损坏记录跳过并记 stats；
// 零 CRC 视为无校验的合成/旧样例（真实 leveldb 几乎不可能写出 0），兼容注入测试但单独计数。
export function parseLogEntries(buffer, opts = {}) {
  const out = []
  const stats = opts.stats ?? null
  const maxEntries = Number.isSafeInteger(opts.maxEntries) ? opts.maxEntries : SCAN_LIMITS.maxEntriesPerFile
  if (!buffer || !buffer.length) return out
  const BLOCK = 32768
  let pending = null
  for (let blockStart = 0; blockStart + 7 <= buffer.length; blockStart += BLOCK) {
    const blockEnd = Math.min(buffer.length, blockStart + BLOCK)
    let p = blockStart
    while (p + 7 <= blockEnd) {
      if (out.length >= maxEntries) { if (stats) stats.entriesTruncated = true; return out }
      const crc = buffer.readUInt32LE(p)
      const length = buffer.readUInt16LE(p + 4)
      const type = buffer[p + 6]
      if (type === 0 && length === 0) break
      if (p + 7 + length > blockEnd) break
      const data = buffer.subarray(p + 7, p + 7 + length)
      if (crc !== 0) {
        if (!logRecordCrcMatches(data, type, crc)) {
          if (stats) stats.crcBad = (stats.crcBad ?? 0) + 1
          pending = null
          break
        }
        if (stats) stats.crcChecked = (stats.crcChecked ?? 0) + 1
      } else if (stats) stats.crcUnchecked = (stats.crcUnchecked ?? 0) + 1
      p += 7 + length
      if (type === 1) { parseWriteBatch(data, out, opts); pending = null }
      else if (type === 2) pending = [data]
      else if (type === 3) { if (pending) pending.push(data) }
      else if (type === 4) {
        if (pending) { pending.push(data); parseWriteBatch(Buffer.concat(pending), out, opts); pending = null }
      } else break
    }
  }
  return out
}

// localStorage 的内部键：_<origin>\x00<编码标记><实际键>。返回 origin 与实际键。
function decodeStorageKey(userKey) {
  if (!userKey || userKey.length < 4 || userKey[0] !== 0x5f) return null
  const zero = userKey.indexOf(0)
  if (zero < 2) return null
  const origin = userKey.subarray(1, zero).toString("utf8")
  if (!/^https?:\/\//.test(origin)) return null
  const marker = userKey[zero + 1]
  let key
  if (marker === 0) key = userKey.subarray(zero + 2).toString("utf16le")
  else if (marker === 1) key = userKey.subarray(zero + 2).toString("utf8")
  else return null
  return { origin, key: key.replace(/\0+$/, "") }
}

function profileRank(file) {
  const name = file.split(/[\\/]/).pop() || ""
  const match = name.match(/^(\d+)\.(log|ldb)$/)
  const number = match ? Number(match[1]) : 0
  return (name.endsWith(".log") ? 10_000_000 : 0) + number
}

// 平台 roots 与 browser-launch 的平台分支对齐：darwin/linux 不再拼 AppData/Local。
export function browserUserDataRoots(env = process.env, configDir = "", platform = process.platform) {
  const roots = []
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), "AppData", "Local")
    roots.push(
      join(local, "Google", "Chrome", "User Data"),
      join(local, "Google", "Chrome Beta", "User Data"),
      join(local, "Google", "Chrome Dev", "User Data"),
      join(local, "Google", "Chrome SxS", "User Data"),
      join(local, "Microsoft", "Edge", "User Data"),
      join(local, "Chromium", "User Data"),
      join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      join(local, "Vivaldi", "User Data"),
      join(local, "browser-use", "chrome-profile"),
    )
  } else if (platform === "darwin") {
    const home = env.HOME || homedir()
    const support = join(home, "Library", "Application Support")
    roots.push(
      join(support, "Google", "Chrome"),
      join(support, "Google", "Chrome Beta"),
      join(support, "Google", "Chrome Dev"),
      join(support, "Google", "Chrome Canary"),
      join(support, "Microsoft Edge"),
      join(support, "Chromium"),
      join(support, "BraveSoftware", "Brave-Browser"),
      join(support, "Vivaldi"),
      join(home, ".config", "browser-use", "chrome-profile"),
    )
  } else {
    const home = env.HOME || homedir()
    const config = env.XDG_CONFIG_HOME || join(home, ".config")
    roots.push(
      join(config, "google-chrome"),
      join(config, "google-chrome-beta"),
      join(config, "google-chrome-dev"),
      join(config, "google-chrome-unstable"),
      join(config, "chromium"),
      join(config, "microsoft-edge"),
      join(config, "BraveSoftware", "Brave-Browser"),
      join(config, "vivaldi"),
      join(config, "browser-use", "chrome-profile"),
    )
  }
  if (configDir) roots.push(join(String(configDir), "browser-debug-profile"))
  return [...new Set(roots)]
}

function browserNameOf(userData) {
  if (/browser-use/i.test(userData)) return "browser-use"
  if (/Chrome SxS|Canary/i.test(userData)) return "Chrome Canary"
  if (/Chrome Beta|google-chrome-beta/i.test(userData)) return "Chrome Beta"
  if (/Chrome Dev|google-chrome-unstable/i.test(userData)) return "Chrome Dev"
  if (/Brave/i.test(userData)) return "Brave"
  if (/Vivaldi/i.test(userData)) return "Vivaldi"
  if (/Edge/i.test(userData)) return "Edge"
  if (/Chromium/i.test(userData)) return "Chromium"
  return "Chrome"
}

function hasLevelDb(dir, fs) {
  const target = join(dir, "Local Storage", "leveldb")
  if (typeof fs.existsSync === "function") { try { return fs.existsSync(target) } catch { return false } }
  try { fs.readdirSync(target); return true } catch { return false }
}

// profile 发现放宽：Default / Profile N / Guest Profile 之外，任何带 Local Storage/leveldb 的目录也算。
function profileDirs(userData, fs) {
  let entries
  try { entries = fs.readdirSync(userData, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const named = entry.name === "Default" || /^Profile \d+$/.test(entry.name) || entry.name === "Guest Profile"
    const candidate = join(userData, entry.name)
    if (named || hasLevelDb(candidate, fs)) out.push(candidate)
    if (out.length >= SCAN_LIMITS.maxProfilesPerRoot) break
  }
  return out
}

function newStats() {
  return {
    profiles: 0, files: 0, locked: 0, busy: 0, permission: 0, missing: 0, parsed: 0, fallback: 0,
    bytesRead: 0, decompressedBytes: 0, entriesSeen: 0,
    // 解析失败不静默：snappy 解压异常、块解码异常、整文件解析异常都计数，供上层诊断。
    snappyFailed: 0, decodeFailed: 0, parseFailed: 0,
  }
}

function classifyReadError(error, stats) {
  const code = error?.code
  if (code === "EBUSY") { stats.busy++; stats.locked++ }
  else if (code === "EACCES" || code === "EPERM") { stats.permission++; stats.locked++ }
  else if (code === "ENOENT") stats.missing++
  else stats.locked++
}

/**
 * 同步扫描核心。生产路径请用 scanLocalBrowserSessionsAsync（worker）；本函数保留可注入 fs/roots 供测试。
 * opts.deadline 是绝对毫秒时刻：逐文件检查，到期立即带部分结果返回（stats.deadlineHit）。
 * opts.maxTotalBytes 是跨文件总读取字节预算（stats.byteBudgetHit）。
 */
export function scanLocalBrowserSessions({
  origins = [], configDir = "", env = process.env,
  fs = { readFileSync, readdirSync, statSync, existsSync },
  roots = null, deadline = 0, maxTotalBytes = SCAN_LIMITS.maxTotalReadBytes,
} = {}) {
  const wanted = new Set(origins.map((origin) => {
    try { return new URL(String(origin)).origin } catch { return "" }
  }).filter(Boolean))
  if (!wanted.size) return Object.defineProperty([], "stats", { value: newStats(), enumerable: false })
  const groups = new Map()
  const stats = newStats()
  const wantedKeys = new Set(KEYS)
  const keyFilter = (userKey) => {
    const decoded = decodeStorageKey(userKey)
    return Boolean(decoded && wanted.has(decoded.origin) && wantedKeys.has(decoded.key))
  }
  const take = (browser, profileName, origin, localKey, value, rank, seq, file) => {
    const groupKey = `${browser}\u0000${profileName}\u0000${origin}`
    let group = groups.get(groupKey)
    if (!group) { group = { browser, profile: profileName, origin, best: new Map() }; groups.set(groupKey, group) }
    const prev = group.best.get(localKey)
    // 文件编号/扩展名不代表写入顺序：compaction 会把旧版本写进更新的文件。
    // 真正的 entry 永远优先于无序列号的启发式结果，真实 entry 之间只比 sequence。
    const real = Number.isSafeInteger(seq)
    const prevReal = Number.isSafeInteger(prev?.seq)
    const replace = !prev || (real && !prevReal) || (real && prevReal &&
      (seq > prev.seq || (seq === prev.seq && value === null))) ||
      (!real && !prevReal && rank > prev.rank)
    if (replace) group.best.set(localKey, { value, rank, seq, file })
  }
  const rootList = Array.isArray(roots) && roots.length ? roots : browserUserDataRoots(env, configDir)
  scanLoop:
  for (const userData of rootList) {
    const browser = browserNameOf(userData)
    for (const profile of profileDirs(userData, fs)) {
      const dir = join(profile, "Local Storage", "leveldb")
      let files
      try { files = fs.readdirSync(dir).filter((name) => /^\d+\.(log|ldb)$/.test(name)).sort((a, b) => profileRank(b) - profileRank(a)) } catch { continue }
      stats.profiles++
      const profileName = profile.split(/[\\/]/).pop()
      for (const name of files.slice(0, SCAN_LIMITS.maxFilesPerProfile)) {
        if (deadline && Date.now() > deadline) { stats.deadlineHit = true; break scanLoop }
        if (stats.entriesSeen >= SCAN_LIMITS.maxTotalEntries) { stats.entriesTruncated = true; break scanLoop }
        let buffer
        try {
          const file = join(dir, name)
          const size = fs.statSync(file).size
          if (size > SCAN_LIMITS.maxFileBytes) continue
          if (stats.bytesRead + size > maxTotalBytes) { stats.byteBudgetHit = true; break scanLoop }
          buffer = fs.readFileSync(file)
          stats.bytesRead += buffer.length
        } catch (error) { classifyReadError(error, stats); continue }
        stats.files++
        const rank = profileRank(name)
        let entries = []
        const parseOpts = { stats, maxEntries: SCAN_LIMITS.maxEntriesPerFile }
        try {
          entries = name.endsWith(".ldb")
            ? parseSSTableEntries(buffer, { ...parseOpts, filter: keyFilter })
            : parseLogEntries(buffer, parseOpts)
        } catch {
          // 解析失败不静默：计数后走启发式兜底，stats 暴露给上层诊断。
          if (stats) stats.parseFailed = (stats.parseFailed ?? 0) + 1
          entries = []
        }
        if (entries.length) {
          stats.parsed++
          for (const entry of entries) {
            if (entry.type !== 0 && entry.type !== 1) continue
            const decoded = decodeStorageKey(entry.key)
            if (!decoded || !wanted.has(decoded.origin) || !wantedKeys.has(decoded.key)) continue
            // 删除和显式空值也必须参加版本合并，才能盖住旧表里的 token。
            if (entry.type === 0 || entry.value?.length === 0) {
              take(browser, profileName, decoded.origin, decoded.key, null, rank, entry.seq, name)
              continue
            }
            if (!entry.value) continue
            const value = decodeLocalStorageValue(entry.value, 0, entry.value.length)
            if (typeof value !== "string") continue
            take(browser, profileName, decoded.origin, decoded.key, value.length ? value : null, rank, entry.seq, name)
          }
        } else if (!stats.deadlineHit) {
          // 旧格式/合成样例的兜底：原始字节启发式扫描。
          stats.fallback++
          for (const origin of wanted) {
            const values = extractOriginKeys(buffer, origin, KEYS, name.endsWith(".ldb") ? "ldb" : "log")
            for (const [key, value] of Object.entries(values)) {
              if (typeof value === "string" && value.length) take(browser, profileName, origin, key, value, rank, null, name)
            }
          }
        }
      }
    }
  }
  const out = []
  for (const group of groups.values()) {
    const values = {}
    let source = { browser: group.browser, profile: group.profile, file: "", rank: 0 }
    for (const [key, item] of group.best) {
      if (item.value === null) continue
      values[key] = item.value
      if (item.rank >= source.rank) source = { browser: group.browser, profile: group.profile, file: item.file, rank: item.rank }
    }
    if (Object.keys(values).length) out.push({ url: group.origin, origin: group.origin, values, source })
  }
  Object.defineProperty(out, "stats", { value: stats, enumerable: false })
  return out
}

function workerEnv(env) {
  const picked = {}
  for (const key of ["LOCALAPPDATA", "USERPROFILE", "HOME", "XDG_CONFIG_HOME"]) {
    if (typeof env?.[key] === "string") picked[key] = env[key]
  }
  return picked
}

/**
 * 生产扫描入口：worker_threads 承载同步核心，主线程事件循环不被阻塞。
 * deadline 到达时 worker.terminate() 真正中断；worker 内部也逐文件检查 deadline 与字节预算。
 * 注入 fs 的测试路径仍走同步核心（函数无法跨线程传递）；roots/env 可序列化，照常进 worker。
 */
export async function scanLocalBrowserSessionsAsync(options = {}) {
  if (options.fs) return scanLocalBrowserSessions(options)
  const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0 ? options.deadlineMs : SCAN_LIMITS.scanDeadlineMs
  const payload = {
    origins: Array.isArray(options.origins) ? options.origins : [],
    configDir: typeof options.configDir === "string" ? options.configDir : "",
    roots: Array.isArray(options.roots) ? options.roots : null,
    env: workerEnv(options.env ?? process.env),
    deadline: Date.now() + deadlineMs,
    maxTotalBytes: Number.isFinite(options.maxTotalBytes) ? options.maxTotalBytes : SCAN_LIMITS.maxTotalReadBytes,
  }
  const { Worker } = await import("node:worker_threads")
  const signal = options.signal ?? null
  return await new Promise((resolve, reject) => {
    let settled = false
    let worker = null
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      try { worker?.terminate() } catch {}
      fn(value)
    }
    const onAbort = () => finish(reject, Object.assign(new Error("local scan aborted"), { code: "cancelled" }))
    timer = setTimeout(() => finish(reject, Object.assign(new Error("local scan deadline exceeded"), { code: "browser_error" })), deadlineMs + 1500)
    timer.unref?.()
    try {
      worker = new Worker(new URL("./local-scan-worker.mjs", import.meta.url), { workerData: payload })
      worker.on("message", (msg) => {
        if (msg && msg.ok && Array.isArray(msg.pages)) {
          Object.defineProperty(msg.pages, "stats", { value: msg.stats ?? null, enumerable: false })
          finish(resolve, msg.pages)
        } else finish(reject, Object.assign(new Error("local scan failed"), { code: "browser_error" }))
      })
      worker.on("error", () => finish(reject, Object.assign(new Error("local scan worker error"), { code: "browser_error" })))
      worker.on("exit", (code) => finish(reject, Object.assign(new Error(`local scan worker exit ${code}`), { code: "browser_error" })))
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }
    } catch { finish(reject, Object.assign(new Error("local scan worker spawn failed"), { code: "browser_error" })) }
  })
}
