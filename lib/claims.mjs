// 非幂等写的持久化占位：pending/success/unknown 都阻止重提，无 TTL；只有能证明未执行的确定性失败才释放。
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from "node:fs"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"

const STATUSES = new Set(["pending", "success", "unknown"])

function normalize(raw) {
  if (!raw || typeof raw !== "object") return null
  return { key: String(raw.key || ""), status: STATUSES.has(raw.status) ? raw.status : "unknown", at: raw.at || null, outcome: raw.outcome || null, day: raw.day || null, siteId: raw.siteId || null, accountId: raw.accountId || null }
}

export function createMemoryClaims() {
  const map = new Map()
  return {
    kind: "memory",
    claim(key, meta = {}) {
      const existing = map.get(key)
      if (existing) return { claimed: false, existing: { ...existing } }
      const record = { key, status: "pending", at: new Date().toISOString(), ...meta }
      map.set(key, record)
      return { claimed: true, existing: { ...record } }
    },
    finish(key, status, extra = {}) {
      const current = map.get(key)
      if (!current) return null
      const next = { ...current, ...extra, status: STATUSES.has(status) ? status : "unknown" }
      map.set(key, next)
      return { ...next }
    },
    release(key) {
      const current = map.get(key)
      if (current && current.status === "pending") map.delete(key)
    },
    get(key) { return map.get(key) ? { ...map.get(key) } : null },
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
      return normalized ?? { key: "", status: "unknown", at: null, outcome: null, corrupted: true }
    } catch { return { key: "", status: "unknown", at: null, outcome: null, corrupted: true } }
  }
  return {
    kind: "file",
    dir,
    claim(key, meta = {}) {
      const file = fileOf(key)
      if (existsSync(file)) return { claimed: false, existing: readFile(file) }
      const record = { key, status: "pending", at: new Date().toISOString(), ...meta }
      try {
        writeFileSync(file, JSON.stringify(record, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 })
        return { claimed: true, existing: record }
      } catch (error) {
        if (error?.code === "EEXIST") return { claimed: false, existing: readFile(file) }
        throw error
      }
    },
    finish(key, status, extra = {}) {
      const file = fileOf(key)
      const current = existsSync(file) ? readFile(file) : { key }
      const next = { ...current, ...extra, key, status: STATUSES.has(status) ? status : "unknown", updatedAt: new Date().toISOString() }
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
      renameSync(tmp, file)
      return next
    },
    release(key) {
      const file = fileOf(key)
      if (!existsSync(file)) return
      const current = readFile(file)
      if (current.status === "pending") { try { unlinkSync(file) } catch {} }
    },
    get(key) {
      const file = fileOf(key)
      return existsSync(file) ? readFile(file) : null
    },
  }
}
