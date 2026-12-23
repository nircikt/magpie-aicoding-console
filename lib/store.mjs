// v2 存储：状态（无凭据）与凭据（独立文件，0600）分离；原子写入；旧版明文文件自动迁移。
// 数据完整性：写前留 .bak、写后 fsync、rename 失败重试；损坏不可恢复时只读降级，绝不落盘空集合。
// 跨进程单写者锁（pid 活性探测，同进程实例共存）；read 带 mtime+size 缓存；batch 合并多次 mutator 为一次落盘。
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, unlinkSync, readdirSync, statSync, openSync, fsyncSync, closeSync } from "node:fs"
import { dirname, join, resolve, basename } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { SITES, SITE_BY_ID, DEFAULT_SITE_ID } from "./sites.mjs"
import { defaultSettings, normalizeSettings, normalizeTimes, normalizeDays, normalizeCatchUp, validDelays, RETRY_DELAYS } from "./state.mjs"
import { normalizeQuotaRecords } from "./quota-ledger.mjs"

export const CREDENTIAL_KINDS = Object.freeze(["bearer", "refresh", "cookie", "userPassword", "browserOnly"])
const SECRET_KEYS = ["secret", "credential", "credentialValue", "password", "refreshToken", "accessToken", "token", "cookie", "value", "authorization"]
const ACCOUNT_SOURCES = Object.freeze(["manual", "browser"])
const PROFILE_PATCH_KEYS = Object.freeze(["label", "enabled", "tags", "group", "note", "source", "schedule", "retryDelaysMin"])

// 账号 id 拒绝原型名与危险字符。注意：UI 保存账号不带 id，accountKey 会回退到 label（可含中文/空格），
// 因此用危险字符黑名单而非 ASCII 白名单，避免把合法的真实账号静默丢弃。
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"])
const UNSAFE_ID_CHARS = /[\u0000-\u001f\u007f/\\'"<>`|;&$]/
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 200]
const TMP_SWEEP_AGE_MS = 3_600_000
const LOCK_NAME = "aicoding-console-store.lock"
const MIGRATION_MARKER = "migration-pending"
const PROCESS_BOOT_MS = Date.now() - Math.round(process.uptime() * 1000)

export function accountKey(account) {
  return String(account?.id || account?.name || account?.label || "").trim()
}

function validAccountId(id) {
  return Boolean(id) && id.length <= 200 && !FORBIDDEN_IDS.has(id) && !UNSAFE_ID_CHARS.test(id) && !/^\.+$/.test(id)
}

export function publicAccount(account, hasCredential) {
  if (!account) return account
  const safe = { ...account }
  for (const key of SECRET_KEYS) delete safe[key]
  safe.hasSecret = typeof hasCredential === "boolean" ? hasCredential : Boolean(account.secret || account.hasSecret)
  return safe
}

export function emptySiteState() {
  return {
    completed: Object.create(null), retry: null, accountRetry: Object.create(null),
    balanceReview: null, lastResult: null, history: [], quotaRecords: [], quotaEvicted: [],
    autoPeriod: null, autoSlots: [],
  }
}

function normalizeSiteState(raw, siteId) {
  const source = raw && typeof raw === "object" ? raw : {}
  const history = Array.isArray(source.history)
    ? source.history.slice(0, 100).map((item) => (item && typeof item === "object" ? { siteId, ...item } : null)).filter(Boolean)
    : []
  const quotaRecords = normalizeQuotaRecords(source.quotaRecords, history, siteId, source.quotaEvicted)
  return {
    completed: Object.assign(Object.create(null), source.completed && typeof source.completed === "object" ? source.completed : {}),
    retry: source.retry && typeof source.retry === "object" ? source.retry : null,
    accountRetry: Object.assign(Object.create(null), source.accountRetry && typeof source.accountRetry === "object" ? source.accountRetry : {}),
    balanceReview: source.balanceReview && typeof source.balanceReview === "object" ? source.balanceReview : null,
    lastResult: source.lastResult && typeof source.lastResult === "object" ? { siteId, ...source.lastResult } : null,
    history,
    quotaRecords,
    quotaEvicted: Array.isArray(quotaRecords.evictedKeys) ? quotaRecords.evictedKeys : [],
    autoPeriod: typeof source.autoPeriod === "string" ? source.autoPeriod : null,
    autoSlots: Array.isArray(source.autoSlots) ? source.autoSlots.filter((key) => typeof key === "string").slice(0, 60) : [],
  }
}

export function normalizeAccountSchedule(value) {
  if (!value || typeof value !== "object") return null
  const mode = ["inherit", "custom", "off"].includes(value.mode) ? value.mode : "inherit"
  if (mode === "inherit") return { mode }
  if (mode === "off") return { mode: "off" }
  return { mode: "custom", times: normalizeTimes(value.times), days: normalizeDays(value.days) }
}

export function normalizeRetryDelays(value) {
  if (value === null || value === undefined || value === false) return null
  return value === true || (Array.isArray(value) && !value.length) ? [...RETRY_DELAYS] : validDelays(value, RETRY_DELAYS)
}

export function normalizeAccount(raw) {
  if (!raw || typeof raw !== "object") return null
  const id = accountKey(raw)
  if (!validAccountId(id) || !Object.hasOwn(SITE_BY_ID, raw.siteId)) return null
  const meta = raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {}
  const metadata = {}
  for (const key of ["userId", "deviceMid"]) {
    if (typeof meta[key] === "string" && meta[key]) metadata[key] = meta[key].slice(0, 120)
  }
  const hostAccount = normalizeHostAccount(raw.hostAccount, raw.siteId)
  const browserRef = normalizeBrowserRef(raw.browserRef, raw.siteId)
  const schedule = normalizeAccountSchedule(raw.schedule)
  const retryDelaysMin = normalizeRetryDelays(raw.retryDelaysMin)
  return {
    id, siteId: raw.siteId, label: String(raw.label || id).slice(0, 120), enabled: raw.enabled !== false,
    tags: normalizeTags(raw.tags), group: normalizeText(raw.group, 40), note: normalizeText(raw.note, 300),
    source: ACCOUNT_SOURCES.includes(raw.source) ? raw.source : "manual",
    credentialKind: CREDENTIAL_KINDS.includes(raw.credentialKind) ? raw.credentialKind : "bearer",
    ...(hostAccount ? { hostAccount } : {}),
    ...(browserRef ? { browserRef } : {}),
    ...(schedule ? { schedule } : {}),
    ...(retryDelaysMin ? { retryDelaysMin } : {}),
    metadata, createdAt: raw.createdAt || raw.updatedAt || new Date().toISOString(), updatedAt: raw.updatedAt || new Date().toISOString(),
  }
}

export function normalizeHostAccount(value, siteId) {
  if (!value || typeof value !== "object") return null
  if (!Object.hasOwn(SITE_BY_ID, value.providerId) || typeof value.accountKey !== "string" || !value.accountKey || value.accountKey.length > 512) return null
  // A host reference can only point at its own site; reject cross-site credential references.
  if (siteId && value.providerId !== siteId) return null
  return Object.freeze({ providerId: value.providerId, accountKey: value.accountKey })
}

export function normalizeBrowserRef(value, siteId) {
  if (!value || typeof value !== "object") return null
  if (typeof value.accountKey !== "string" || !value.accountKey || value.accountKey.length > 512) return null
  if (siteId && value.siteId && value.siteId !== siteId) return null
  return Object.freeze({ siteId: siteId || value.siteId, accountKey: value.accountKey })
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return []
  const tags = []
  for (const item of value) {
    const tag = normalizeText(item, 24)
    if (tag && !tags.includes(tag)) tags.push(tag)
    if (tags.length === 10) break
  }
  return tags
}

function normalizeText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function normalizeState(raw) {
  const source = raw && typeof raw === "object" ? raw : {}
  // 重复 id 去重保留首个；未知 siteId / 非法 id 的账号丢弃。
  const seen = new Set()
  const accounts = []
  for (const rawAccount of Array.isArray(source.accounts) ? source.accounts : []) {
    const account = normalizeAccount(rawAccount)
    if (!account || seen.has(account.id)) continue
    seen.add(account.id)
    accounts.push(account)
  }
  const state = {
    version: 2,
    settings: normalizeSettings(source.settings),
    selectedSiteId: Object.hasOwn(SITE_BY_ID, source.selectedSiteId) ? source.selectedSiteId : DEFAULT_SITE_ID,
    accounts,
    sites: {},
    events: Array.isArray(source.events) ? source.events.slice(0, 300).filter((e) => e && typeof e === "object") : [],
  }
  const rawSites = source.sites && typeof source.sites === "object" ? source.sites : {}
  for (const site of SITES) state.sites[site.id] = normalizeSiteState(rawSites[site.id], site.id)
  return state
}

function normalizeCredential(input) {
  if (!input || typeof input !== "object") return null
  const kind = CREDENTIAL_KINDS.includes(input.kind) ? input.kind : null
  if (!kind) return null
  const str = (v, max = 20000) => (typeof v === "string" ? v.slice(0, max) : "")
  const base = { kind, updatedAt: new Date().toISOString() }
  if (kind === "bearer") return { ...base, value: str(input.value ?? input.secret).trim() }
  if (kind === "cookie") return { ...base, value: str(input.value ?? input.cookie).trim() }
  if (kind === "refresh") {
    const cred = { ...base, refreshToken: str(input.refreshToken ?? input.value).trim() }
    if (input.accessToken) cred.accessToken = str(input.accessToken).trim()
    if (typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt)) cred.expiresAt = input.expiresAt
    return cred
  }
  if (kind === "userPassword") return { ...base, username: str(input.username, 200).trim(), password: str(input.password, 500) }
  return base
}

function credentialFilled(cred) {
  if (!cred) return false
  if (cred.kind === "bearer" || cred.kind === "cookie") return Boolean(cred.value)
  if (cred.kind === "refresh") return Boolean(cred.refreshToken || cred.accessToken)
  if (cred.kind === "userPassword") return Boolean(cred.username && cred.password)
  return true
}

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

function fsyncDir(directory) {
  try { const fd = openSync(directory, "r"); try { fsyncSync(fd) } finally { closeSync(fd) } } catch { /* Windows 目录 fsync 可能失败 */ }
}

// 仅当现有文件是合法 JSON 时才覆盖 .bak，避免把损坏内容盖掉上一份好备份。
function backupValidFile(file, mode) {
  try {
    const text = readFileSync(file, "utf8")
    JSON.parse(text)
    writeFileSync(`${file}.bak`, text, { encoding: "utf8", mode })
  } catch { /* 文件缺失或损坏时保留旧 .bak */ }
}

function writeJsonAtomic(file, data, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true })
  backupValidFile(file, mode)
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(tmp, "w", mode)
  try { writeFileSync(fd, JSON.stringify(data, null, 2)); fsyncSync(fd) } finally { closeSync(fd) }
  renameWithRetry(tmp, file)
  fsyncDir(dirname(file))
}

function tmpCandidates(file) {
  const directory = dirname(file)
  const base = basename(file)
  try {
    return readdirSync(directory)
      .filter((name) => name.startsWith(`${base}.`) && name.endsWith(".tmp"))
      .map((name) => ({ path: join(directory, name), mtime: statSync(join(directory, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map((item) => item.path)
  } catch { return [] }
}

// 主文件解析失败时依次尝试 .bak 与残留 tmp；ENOENT 视为缺失（非损坏）。
function readJsonRecovering(file) {
  let text
  try { text = readFileSync(file, "utf8") } catch (error) {
    if (error?.code === "ENOENT") return { missing: true, value: null }
    return { corrupt: true, value: null }
  }
  try { return { value: JSON.parse(text) } } catch {
    for (const candidate of [`${file}.bak`, ...tmpCandidates(file)]) {
      try { return { value: JSON.parse(readFileSync(candidate, "utf8")), recoveredFrom: candidate } } catch { /* 试下一个 */ }
    }
    return { corrupt: true, value: null }
  }
}

function sweepOldTmp(directory) {
  const now = Date.now()
  let names = []
  try { names = readdirSync(directory) } catch { return }
  for (const name of names) {
    if (!name.endsWith(".tmp")) continue
    const path = join(directory, name)
    try {
      const stat = statSync(path)
      if (stat.isFile() && now - stat.mtimeMs > TMP_SWEEP_AGE_MS) unlinkSync(path)
    } catch { /* 忽略 */ }
  }
}

function stripEvent(event) {
  const safe = {}
  for (const [key, value] of Object.entries(event || {})) {
    if (/secret|token|password|cookie|credential|authorization/i.test(key)) continue
    if (value === undefined || typeof value === "function") continue
    safe[key] = value
  }
  return safe
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === "EPERM" }
}

export function createStore(configDir) {
  const dir = resolve(configDir)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "aicoding-console-state.json")
  const credFile = join(dir, "aicoding-console-credentials.json")
  const legacyFile = join(dir, "aicoding-console.json")
  const lockFile = join(dir, LOCK_NAME)
  const identity = createHash("sha256").update(dir.toLowerCase()).digest("hex").slice(0, 16)

  let stateCache = null
  let corruptState = false
  let corruptCreds = false
  let lockHeld = false
  let lockToken = null
  let batch = null
  const logs = []

  function log(message) {
    const entry = { at: new Date().toISOString(), message }
    logs.push(entry)
    if (logs.length > 50) logs.shift()
    console.error(`[aicoding-console] ${message}`)
  }

  function degradedReason() {
    return lockHeld ? "lock-held" : corruptState ? "state-corrupt" : corruptCreds ? "credentials-corrupt" : null
  }
  function assertWritable() {
    const reason = degradedReason()
    if (reason) throw Object.assign(new Error(`store is read-only (${reason})`), { code: reason === "lock-held" ? "store_readonly" : "store_degraded", status: 503 })
  }

  function readLock() {
    try { return JSON.parse(readFileSync(lockFile, "utf8")) } catch { return null }
  }
  function tryCreateLock() {
    const token = randomUUID()
    const payload = JSON.stringify({ pid: process.pid, bootTime: PROCESS_BOOT_MS, token, at: new Date().toISOString() })
    try { writeFileSync(lockFile, payload, { flag: "wx", mode: 0o600 }); lockToken = token; return true }
    catch (error) { if (error?.code === "EEXIST") return false; throw error }
  }
  function acquireLock() {
    try {
      if (tryCreateLock()) { lockHeld = false; return }
      let existing = readLock()
      if (!existing) { sleepSync(50); existing = readLock() }
      // 同进程实例视为同一写者，允许共存（基线测试会在同进程对同一目录建多个 store）。
      if (existing && existing.pid === process.pid) { lockHeld = false; return }
      if (existing && pidAlive(existing.pid)) { lockHeld = true; return }
      // 陈旧锁：rename 原子搬走再独占创建，避免 compare-then-unlink 竞态。
      const aside = `${lockFile}.${process.pid}.${randomUUID()}.stale`
      try { renameSync(lockFile, aside) } catch (error) {
        if (error?.code === "ENOENT" && tryCreateLock()) { lockHeld = false; return }
        lockHeld = true; return
      }
      let moved = null
      try { moved = JSON.parse(readFileSync(aside, "utf8")) } catch { moved = null }
      if (existing && moved && (moved.token !== existing.token || moved.pid !== existing.pid)) {
        try { if (!existsSync(lockFile)) renameSync(aside, lockFile) } catch { /* 忽略 */ }
        lockHeld = true; return
      }
      try { unlinkSync(aside) } catch { /* 忽略 */ }
      if (tryCreateLock()) { lockHeld = false; return }
      lockHeld = true
    } catch {
      lockHeld = true // 锁文件系统错误绝不抛崩宿主
    }
  }
  function releaseLock() {
    if (!lockToken) return false
    const current = readLock()
    if (current && current.token === lockToken) { try { unlinkSync(lockFile) } catch { /* 忽略 */ } }
    lockToken = null
    return true
  }

  function readCreds() {
    if (batch) return batch.creds
    const res = readJsonRecovering(credFile)
    if (res.corrupt) {
      if (!corruptCreds) { corruptCreds = true; log("credentials file corrupt and unrecoverable; entering read-only degradation") }
      return { version: 1, credentials: Object.create(null) }
    }
    if (res.recoveredFrom) {
      if (corruptCreds) log(`credentials recovered from ${basename(res.recoveredFrom)}`)
      corruptCreds = false
    } else if (corruptCreds) {
      corruptCreds = false
      log("credentials file readable again; leaving read-only degradation")
    }
    const value = res.value
    const source = value && typeof value === "object" && value.credentials && typeof value.credentials === "object" ? value.credentials : {}
    return { version: 1, credentials: Object.assign(Object.create(null), source) }
  }

  function writeCreds(creds, { allowShrink = false } = {}) {
    assertWritable()
    if (batch) {
      batch.credsDirty = true
      batch.credsAllowShrink = batch.credsAllowShrink || Boolean(allowShrink)
      return
    }
    if (!allowShrink) {
      const disk = readJsonRecovering(credFile)
      if (disk.corrupt) {
        if (!corruptCreds) { corruptCreds = true; log("credentials file corrupt and unrecoverable; entering read-only degradation") }
        throw Object.assign(new Error("credentials file unreadable; refusing write"), { code: "store_degraded", status: 503 })
      }
      const current = disk.value && typeof disk.value === "object" ? disk.value.credentials : null
      if (current && typeof current === "object") {
        for (const id of Object.keys(current)) {
          if (!Object.hasOwn(creds.credentials, id)) throw Object.assign(new Error("credential write would drop existing accounts"), { code: "credential_shrink_blocked", status: 500 })
        }
      }
    }
    writeJsonAtomic(credFile, { version: 1, credentials: creds.credentials }, 0o600)
  }

  function read() {
    if (batch) return batch.state
    if (lockHeld) acquireLock()
    let stat = null
    try { stat = statSync(file) } catch { stat = null }
    // mtimeMs + size 双重校验：外部改写（含同秒不同尺寸）必失效；写后亦失效。
    if (stat && stateCache && stateCache.mtimeMs === stat.mtimeMs && stateCache.size === stat.size) return stateCache.state
    const res = readJsonRecovering(file)
    if (res.corrupt) {
      if (!corruptState) { corruptState = true; log("state file corrupt and unrecoverable; entering read-only degradation") }
      stateCache = null
      return normalizeState(null)
    }
    if (res.recoveredFrom) {
      if (corruptState) log(`state recovered from ${basename(res.recoveredFrom)}`)
      corruptState = false
      stateCache = null
      return normalizeState(res.value)
    }
    if (corruptState) { corruptState = false; log("state file readable again; leaving read-only degradation") }
    const state = normalizeState(res.value)
    stateCache = stat ? { mtimeMs: stat.mtimeMs, size: stat.size, state } : null
    return state
  }

  function write(state) {
    assertWritable()
    if (batch) { batch.stateDirty = true; return }
    stateCache = null
    const normalized = normalizeState(state)
    writeJsonAtomic(file, normalized, 0o600)
    // 孤儿凭据清理：被 normalize 丢弃的账号（未知 siteId / 重复 / 已删除）不留凭据。
    const creds = readCreds()
    if (corruptCreds) return
    const ids = new Set(normalized.accounts.map((a) => a.id))
    const orphans = Object.keys(creds.credentials).filter((id) => !ids.has(id))
    if (orphans.length) {
      for (const id of orphans) delete creds.credentials[id]
      writeCreds(creds, { allowShrink: true })
    }
  }

  // 公开账号形状：剥掉凭据值，只保留 hasSecret 与凭据时间戳（到期提醒用）。
  function decorate(account, credential) {
    const safe = publicAccount(account, Boolean(account.hostAccount) || credentialFilled(credential))
    // refresh 凭据的 expiresAt 记录的是 access_token 到期时间，不代表 refresh token 失效；
    // 不能拿它给账号打“凭据已过期”，否则可继续刷新的账号会被误判。
    const kind = credential?.kind || account.credentialKind || "bearer"
    safe.credentialExpiresAt = kind !== "refresh" && credential && Number.isFinite(credential.expiresAt) ? credential.expiresAt : null
    safe.credentialUpdatedAt = credential?.updatedAt || null
    return safe
  }

  function writeMarker(markerFile, data) {
    writeFileSync(markerFile, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 })
  }

  // 旧版 aicoding-console.json 含明文 secret：先写凭据、再写状态、最后清洗 legacy；任一步失败留 marker 供重试。
  function runMigration() {
    if (lockHeld) return
    const markerFile = join(dir, MIGRATION_MARKER)
    const hasMarker = existsSync(markerFile)
    if (!hasMarker && (existsSync(file) || !existsSync(legacyFile))) return
    let marker = null
    if (hasMarker) { try { marker = JSON.parse(readFileSync(markerFile, "utf8")) } catch { marker = null } }
    try {
      const legacy = JSON.parse(readFileSync(legacyFile, "utf8"))
      if (!hasMarker && legacy && legacy.migrated === true) return
      const state = normalizeState({ settings: legacy.settings, accounts: legacy.accounts, events: legacy.events })
      const creds = { version: 1, credentials: Object.create(null) }
      for (const raw of Array.isArray(legacy.accounts) ? legacy.accounts : []) {
        const account = normalizeAccount(raw)
        if (!account) continue
        if (raw.secret) {
          const kind = raw.authKind === "cookie" ? "cookie" : "bearer"
          creds.credentials[account.id] = { kind, value: String(raw.secret), updatedAt: new Date().toISOString() }
          account.credentialKind = kind
        }
      }
      const phase = marker && typeof marker.phase === "string" ? marker.phase : "start"
      if (phase === "start") {
        const existingCreds = readCreds()
        const merged = { version: 1, credentials: Object.assign(Object.create(null), creds.credentials, existingCreds.credentials) }
        writeCreds(merged)
        writeMarker(markerFile, { phase: "creds-done", at: new Date().toISOString() })
      }
      if (phase === "start" || phase === "creds-done") {
        if (!existsSync(file)) write(state)
        writeMarker(markerFile, { phase: "state-done", at: new Date().toISOString() })
      }
      writeJsonAtomic(legacyFile, { version: 2, migrated: true, accounts: state.accounts, events: state.events }, 0o600)
      try { unlinkSync(markerFile) } catch { /* 忽略 */ }
      log("legacy plaintext migration completed")
    } catch (error) {
      try { writeMarker(markerFile, { phase: marker?.phase ?? "start", error: String(error?.message ?? error), at: new Date().toISOString() }) } catch { /* 忽略 */ }
      log(`legacy migration deferred: ${error?.message ?? error}`)
    }
  }

  // batch：多个 mutator 作用于同一份内存状态，退出时统一落盘一次；fn 抛错则不落盘。
  function runBatch(fn) {
    assertWritable()
    if (typeof fn !== "function") throw Object.assign(new Error("batch requires a function"), { status: 400 })
    if (batch) return fn(api)
    const tx = { state: read(), creds: readCreds(), stateDirty: false, credsDirty: false, credsAllowShrink: false }
    batch = tx
    let result
    try {
      result = fn(api)
    } catch (error) {
      batch = null
      stateCache = null
      throw error
    }
    batch = null
    if (tx.credsDirty) writeCreds(tx.creds, { allowShrink: tx.credsAllowShrink })
    write(tx.state)
    return result
  }

  sweepOldTmp(dir)
  acquireLock()
  runMigration()
  // 启动即探测完整性，使 degraded/status() 在任何 read 之前就可查询（损坏即降级，绝不落盘空集合）。
  read()
  readCreds()

  const api = {
    dir, file, credFile, identity,
    read, write,
    batch: runBatch,
    get degraded() { return Boolean(degradedReason()) },
    status() {
      const reason = degradedReason()
      return {
        degraded: Boolean(reason), readonly: Boolean(reason), reason,
        lock: { held: lockHeld, owned: Boolean(lockToken), file: lockFile },
        recentLogs: logs.slice(),
      }
    },
    releaseLock,
    getSettings() { return read().settings },
    updateSettings(patch = {}) {
      assertWritable()
      const state = read()
      const merged = {
        ...state.settings,
        ...patch,
        siteEnabled: { ...state.settings.siteEnabled, ...(patch.siteEnabled && typeof patch.siteEnabled === "object" ? patch.siteEnabled : {}) },
        autoRetry: { ...state.settings.autoRetry, ...(patch.autoRetry && typeof patch.autoRetry === "object" ? patch.autoRetry : {}) },
        balanceReview: { ...state.settings.balanceReview, ...(patch.balanceReview && typeof patch.balanceReview === "object" ? patch.balanceReview : {}) },
        catchUp: { ...state.settings.catchUp, ...(patch.catchUp && typeof patch.catchUp === "object" ? patch.catchUp : {}) },
      }
      // 旧接口只改 time 时同步 times，避免旧 times 反过来盖掉新的单点时间。
      if (patch.time !== undefined && patch.times === undefined) merged.times = [patch.time]
      state.settings = normalizeSettings(merged)
      write(state)
      return state.settings
    },
    selectSite(siteId) {
      assertWritable()
      if (!Object.hasOwn(SITE_BY_ID, siteId)) throw Object.assign(new Error("unknown siteId"), { status: 400 })
      const state = read()
      state.selectedSiteId = siteId
      write(state)
      return siteId
    },
    listAccounts() { return read().accounts },
    hasCredential(id) { return Boolean(read().accounts.find((a) => a.id === id)?.hostAccount) || credentialFilled(readCreds().credentials[id]) },
    getCredential(id) { return readCreds().credentials[id] ?? null },
    upsertAccount(input = {}) {
      assertWritable()
      const id = accountKey(input) || randomUUID()
      if (!validAccountId(id)) throw Object.assign(new Error("invalid account id"), { status: 400 })
      if (!Object.hasOwn(SITE_BY_ID, input.siteId)) throw Object.assign(new Error("unknown siteId"), { status: 400 })
      const state = read()
      const creds = readCreds()
      const idx = state.accounts.findIndex((a) => a.id === id)
      const existing = idx >= 0 ? state.accounts[idx] : null
      if (existing && existing.siteId !== input.siteId) throw Object.assign(new Error("account siteId is immutable"), { status: 400 })
      let credential = null
      if (input.credential !== undefined) credential = normalizeCredential(input.credential)
      else if (typeof input.secret === "string") credential = normalizeCredential({ kind: input.authKind === "cookie" ? "cookie" : "bearer", value: input.secret })
      if (input.credential !== undefined && !credential) throw Object.assign(new Error("invalid credential kind"), { status: 400 })
      if (credential && !SITE_BY_ID[input.siteId].authKinds.includes(credential.kind)) throw Object.assign(new Error("credential kind is not supported by this site"), { status: 400 })
      if (credential) {
        if (!credentialFilled(credential)) throw Object.assign(new Error("credential is empty"), { status: 400 })
        creds.credentials[id] = credential
      }
      const meta = input.metadata && typeof input.metadata === "object" ? input.metadata : {}
      const metadata = existing ? { ...existing.metadata } : {}
      for (const key of ["userId", "deviceMid"]) {
        if (typeof meta[key] === "string" && meta[key]) metadata[key] = meta[key].slice(0, 120)
      }
      const hostAccount = normalizeHostAccount(input.hostAccount ?? existing?.hostAccount, input.siteId)
      if ((input.hostAccount !== undefined || existing?.hostAccount) && !hostAccount) throw Object.assign(new Error("invalid hostAccount reference"), { status: 400 })
      const browserRef = normalizeBrowserRef(input.browserRef ?? existing?.browserRef, input.siteId)
      if ((input.browserRef !== undefined || existing?.browserRef) && !browserRef) throw Object.assign(new Error("invalid browserRef reference"), { status: 400 })
      const schedule = normalizeAccountSchedule(input.schedule !== undefined ? input.schedule : existing?.schedule)
      const retryDelaysMin = normalizeRetryDelays(input.retryDelaysMin !== undefined ? input.retryDelaysMin : existing?.retryDelaysMin)
      const item = {
        id, siteId: input.siteId,
        label: String(input.label || existing?.label || id).slice(0, 120),
        enabled: input.enabled !== false,
        tags: normalizeTags(input.tags ?? existing?.tags),
        group: normalizeText(input.group ?? existing?.group, 40),
        note: normalizeText(input.note ?? existing?.note, 300),
        source: ACCOUNT_SOURCES.includes(input.source) ? input.source : existing?.source || "manual",
        credentialKind: credential?.kind || existing?.credentialKind || "bearer",
        metadata,
        ...(hostAccount ? { hostAccount } : {}),
        ...(browserRef ? { browserRef } : {}),
        ...(schedule ? { schedule } : {}),
        ...(retryDelaysMin ? { retryDelaysMin } : {}),
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      if (idx >= 0) state.accounts[idx] = item
      else state.accounts.push(item)
      write(state)
      if (credential) writeCreds(creds)
      return publicAccount(item, Boolean(item.hostAccount) || credentialFilled(creds.credentials[id]))
    },
    updateAccount(id, patch = {}) {
      assertWritable()
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null
      const state = read()
      const idx = state.accounts.findIndex((a) => a.id === id)
      if (idx < 0) return null
      const forbidden = Object.keys(patch).find((key) => !PROFILE_PATCH_KEYS.includes(key))
      if (forbidden) throw Object.assign(new Error(`field is immutable: ${forbidden}`), { status: 400 })
      const allowed = PROFILE_PATCH_KEYS.filter((key) => patch[key] !== undefined)
      if (!allowed.length) return publicAccount(state.accounts[idx], this.hasCredential(id))
      if (patch.source !== undefined && !ACCOUNT_SOURCES.includes(patch.source)) throw Object.assign(new Error("invalid source"), { status: 400 })
      const current = state.accounts[idx]
      const updated = {
        ...current,
        ...(patch.label !== undefined ? { label: String(patch.label).trim().slice(0, 120) || current.label } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
        ...(patch.group !== undefined ? { group: normalizeText(patch.group, 40) } : {}),
        ...(patch.note !== undefined ? { note: normalizeText(patch.note, 300) } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.schedule !== undefined ? { schedule: normalizeAccountSchedule(patch.schedule) ?? undefined } : {}),
        ...(patch.retryDelaysMin !== undefined ? { retryDelaysMin: normalizeRetryDelays(patch.retryDelaysMin) ?? undefined } : {}),
        updatedAt: new Date().toISOString(),
      }
      state.accounts[idx] = updated
      write(state)
      return publicAccount(updated, this.hasCredential(id))
    },
    exportAccounts() {
      const state = read()
      return {
        exportedAt: new Date().toISOString(),
        config: { version: 2, settings: state.settings, selectedSiteId: state.selectedSiteId },
        accounts: this.publicAccounts().map(({ hasSecret, ...account }) => account),
      }
    },
    updateCredential(id, credential) {
      assertWritable()
      if (!validAccountId(id)) return false
      const normalized = normalizeCredential(credential)
      if (!normalized || !credentialFilled(normalized)) return false
      const creds = readCreds()
      creds.credentials[id] = normalized
      writeCreds(creds)
      return true
    },
    deleteAccount(id) {
      assertWritable()
      const state = read()
      state.accounts = state.accounts.filter((a) => a.id !== id)
      for (const siteId of Object.keys(state.sites)) {
        const siteState = state.sites[siteId]
        if (siteState.completed) delete siteState.completed[id]
        siteState.history = siteState.history.filter((h) => h.accountId !== id)
      }
      write(state)
      const creds = readCreds()
      if (Object.hasOwn(creds.credentials, id)) { delete creds.credentials[id]; writeCreds(creds, { allowShrink: true }) }
      return { ok: true }
    },
    updateSite(siteId, mutator) {
      assertWritable()
      if (!Object.hasOwn(SITE_BY_ID, siteId)) return false
      const state = read()
      if (!state.sites[siteId]) state.sites[siteId] = emptySiteState()
      const result = mutator(state.sites[siteId], state)
      write(state)
      return result ?? state.sites[siteId]
    },
    appendEvent(event) {
      assertWritable()
      const state = read()
      state.events.unshift({ id: randomUUID(), at: new Date().toISOString(), ...stripEvent(event) })
      state.events = state.events.slice(0, 300)
      write(state)
    },
    publicAccounts(preRead) {
      const state = preRead && typeof preRead === "object" ? preRead : read()
      const creds = readCreds()
      return state.accounts.map((a) => decorate(a, creds.credentials[a.id]))
    },
    // 与列表同一形状，供 POST/PATCH 响应直接回给 UI。
    publicAccountById(id) {
      const account = read().accounts.find((a) => a.id === id)
      return account ? decorate(account, readCreds().credentials[id]) : null
    },
  }
  return api
}
