// 非幂等写的持久化占位：pending/success/unknown 都阻止重提，无 TTL；只有能证明未执行的确定性失败才释放。
// phase 区分 pre-fetch（尚未派发 POST，可安全复位）与 posted（已派发，禁止复位）；损坏记录可经 reset 复位并留 .corrupt 备份。
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, readdirSync, statSync, openSync, fsyncSync, closeSync } from "node:fs"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"

const STATUSES = new Set(["pending", "success", "unknown"])
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 200]
const TMP_SWEEP_AGE_MS = 3_600_000
const CLAIM_TTL_MS = 7 * 86_400_000

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function renameWithRetry(tmp, file) {
  let lastError
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try { renameSync(tmp, file); return } catch (error) {
      lastError = error
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt === RENAME_RETRY_DELAYS_MS.length) break
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt])
    }
  }
  try { unlinkSync(tmp) } catch { /* tmp 可能已被并发清理 */ }
  throw lastError
}

function atomicWrite(file, record) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(tmp, "w", 0o600)
  try { writeFileSync(fd, JSON.stringify(record, null, 2)); fsyncSync(fd) } finally { closeSync(fd) }
  renameWithRetry(tmp, file)
}

function normalizePhase(value) {
  if (value === "posted") return "posted"
  if (value === "pre-fetch" || value == null) return "pre-fetch"
  return "unknown"
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") return null
  return { key: String(raw.key || ""), status: STATUSES.has(raw.status) ? raw.status : "unknown", at: raw.at || null, outcome: raw.outcome || null, day: raw.day || null, siteId: raw.siteId || null, accountId: raw.accountId || null, phase: normalizePhase(raw.phase) }
}

function releasable(record) {
  return Boolean(record) && record.status === "pending" && record.phase === "pre-fetch"
}

export function createMemoryClaims() {
  const map = new Map()
  return {
    kind: "memory",
    claim(key, meta = {}) {
      const existing = map.get(key)
      if (existing) return { claimed: false, existing: { ...existing } }
      const record = { key, status: "pending", at: new Date().toISOString(), ...meta, phase: normalizePhase(meta.phase) }
      map.set(key, record)
      return { claimed: true, existing: { ...record } }
    },
    finish(key, status, extra = {}) {
      const current = map.get(key)
      if (!current) return null
      const next = { ...current, ...extra, status: STATUSES.has(status) ? status : "unknown", phase: normalizePhase(extra.phase ?? current.phase) }
      map.set(key, next)
      return { ...next }
    },
    markPosted(key) {
      const current = map.get(key)
      if (!current) return null
      const next = { ...current, phase: "posted" }
      map.set(key, next)
      return { ...next }
    },
    reset(key) {
      const current = map.get(key)
      if (!releasable(current)) return false
      map.delete(key)
      return true
    },
    release(key) {
      const current = map.get(key)
      if (!releasable(current)) return false
      map.delete(key)
      return true
    },
    get(key) { return map.get(key) ? { ...map.get(key) } : null },
    list() { return [...map.values()].map((record) => ({ ...record })) },
    clear() { map.clear() },
  }
}

export function createFileClaims(dir) {
  mkdirSync(dir, { recursive: true })
  const fileOf = (key) => join(dir, `${createHash("sha256").update(String(key)).digest("hex")}.json`)
  const readFile = (file) => {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      const normalized = normalize(raw)
      return normalized ?? { key: "", status: "unknown", at: null, outcome: null, corrupted: true, phase: "unknown" }
    } catch { return { key: "", status: "unknown", at: null, outcome: null, corrupted: true, phase: "unknown" } }
  }

  // 启动清扫：7 天前的 success/unknown 记录与超过 1 小时的残留 tmp；pending 与损坏记录保留（需显式 reset）。
  const now = Date.now()
  let names = []
  try { names = readdirSync(dir) } catch { names = [] }
  for (const name of names) {
    const path = join(dir, name)
    let stat
    try { stat = statSync(path) } catch { continue }
    if (!stat.isFile()) continue
    if (name.endsWith(".tmp")) {
      if (now - stat.mtimeMs > TMP_SWEEP_AGE_MS) { try { unlinkSync(path) } catch { /* 忽略 */ } }
      continue
    }
    if (!name.endsWith(".json")) continue
    const record = readFile(path)
    if (record.corrupted || (record.status !== "success" && record.status !== "unknown")) continue
    const parsed = Date.parse(record.updatedAt || record.at || "")
    const stamp = Number.isFinite(parsed) ? parsed : stat.mtimeMs
    if (now - stamp > CLAIM_TTL_MS) { try { unlinkSync(path) } catch { /* 忽略 */ } }
  }

  return {
    kind: "file",
    dir,
    claim(key, meta = {}) {
      const file = fileOf(key)
      if (existsSync(file)) return { claimed: false, existing: readFile(file) }
      const record = { key, status: "pending", at: new Date().toISOString(), ...meta, phase: normalizePhase(meta.phase) }
      let fd
      try {
        fd = openSync(file, "wx", 0o600)
      } catch (error) {
        if (error?.code === "EEXIST") return { claimed: false, existing: readFile(file) }
        throw error
      }
      try {
        writeFileSync(fd, JSON.stringify(record, null, 2))
        fsyncSync(fd)
      } catch (error) {
        try { unlinkSync(file) } catch { /* 忽略 */ }
        throw error
      } finally { closeSync(fd) }
      return { claimed: true, existing: record }
    },
    finish(key, status, extra = {}) {
      const file = fileOf(key)
      const current = existsSync(file) ? readFile(file) : { key }
      const next = { ...current, ...extra, key, status: STATUSES.has(status) ? status : "unknown", updatedAt: new Date().toISOString(), phase: normalizePhase(extra.phase ?? current.phase) }
      delete next.corrupted
      atomicWrite(file, next)
      return next
    },
    markPosted(key) {
      const file = fileOf(key)
      if (!existsSync(file)) return null
      const current = readFile(file)
      if (current.corrupted) return null
      const next = { ...current, phase: "posted", updatedAt: new Date().toISOString() }
      atomicWrite(file, next)
      return next
    },
    reset(key) {
      const file = fileOf(key)
      if (!existsSync(file)) return false
      const current = readFile(file)
      if (current.corrupted) {
        // 损坏记录降级为可复位：原文件搬为 .corrupt 备份，不再永久阻止重提。
        try { renameSync(file, `${file}.corrupt`) } catch { return false }
        return true
      }
      if (!releasable(current)) return false
      const fresh = readFile(file)
      if (!releasable(fresh)) return false
      try { unlinkSync(file); return true } catch { return false }
    },
    release(key) {
      const file = fileOf(key)
      if (!existsSync(file)) return false
      const current = readFile(file)
      if (!releasable(current)) return false
      // 删除前重新读一次，确认仍是 pending 且 pre-fetch，避免删掉别的进程刚 finish 成 success 的记录。
      const fresh = readFile(file)
      if (!releasable(fresh)) return false
      try { unlinkSync(file); return true } catch { return false }
    },
    get(key) {
      const file = fileOf(key)
      return existsSync(file) ? readFile(file) : null
    },
    list() {
      const out = []
      let entries = []
      try { entries = readdirSync(dir) } catch { entries = [] }
      for (const name of entries) {
        if (name.endsWith(".json")) out.push(readFile(join(dir, name)))
      }
      return out
    },
  }
}