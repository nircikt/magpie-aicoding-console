// v2 存储：状态（无凭据）与凭据（独立文件，0600）分离；原子写入；旧版明文文件自动迁移。
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { SITES, SITE_BY_ID, DEFAULT_SITE_ID } from "./sites.mjs"
import { defaultSettings, normalizeSettings } from "./state.mjs"
import { normalizeQuotaRecords } from "./quota-ledger.mjs"

export const CREDENTIAL_KINDS = Object.freeze(["bearer", "refresh", "cookie", "userPassword", "browserOnly"])
const SECRET_KEYS = ["secret", "credential", "credentialValue", "password", "refreshToken", "accessToken", "token", "cookie", "value", "authorization"]
const ACCOUNT_SOURCES = Object.freeze(["manual", "browser"])
const PROFILE_PATCH_KEYS = Object.freeze(["label", "enabled", "tags", "group", "note", "source"])

export function accountKey(account) {
  return String(account?.id || account?.name || account?.label || "").trim()
}

export function publicAccount(account, hasCredential) {
  if (!account) return account
  const safe = { ...account }
  for (const key of SECRET_KEYS) delete safe[key]
  safe.hasSecret = typeof hasCredential === "boolean" ? hasCredential : Boolean(account.secret || account.hasSecret)
  return safe
}

export function emptySiteState() {
  return { completed: {}, retry: null, balanceReview: null, lastResult: null, history: [], quotaRecords: [], autoPeriod: null }
}

function normalizeSiteState(raw, siteId) {
  const source = raw && typeof raw === "object" ? raw : {}
  const history = Array.isArray(source.history)
    ? source.history.slice(0, 100).map((item) => (item && typeof item === "object" ? { siteId, ...item } : null)).filter(Boolean)
    : []
  return {
    completed: source.completed && typeof source.completed === "object" ? { ...source.completed } : {},
    retry: source.retry && typeof source.retry === "object" ? source.retry : null,
    balanceReview: source.balanceReview && typeof source.balanceReview === "object" ? source.balanceReview : null,
    lastResult: source.lastResult && typeof source.lastResult === "object" ? { siteId, ...source.lastResult } : null,
    history,
    quotaRecords: normalizeQuotaRecords(source.quotaRecords, history, siteId),
    autoPeriod: typeof source.autoPeriod === "string" ? source.autoPeriod : null,
  }
}

export function normalizeAccount(raw) {
  if (!raw || typeof raw !== "object") return null
  const id = accountKey(raw)
  if (!id || !SITE_BY_ID[raw.siteId]) return null
  const meta = raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {}
  const metadata = {}
  for (const key of ["userId", "deviceMid"]) {
    if (typeof meta[key] === "string" && meta[key]) metadata[key] = meta[key].slice(0, 120)
  }
  const hostAccount = normalizeHostAccount(raw.hostAccount, raw.siteId)
  const browserRef = normalizeBrowserRef(raw.browserRef, raw.siteId)
  return {
    id, siteId: raw.siteId, label: String(raw.label || id).slice(0, 120), enabled: raw.enabled !== false,
    tags: normalizeTags(raw.tags), group: normalizeText(raw.group, 40), note: normalizeText(raw.note, 300),
    source: ACCOUNT_SOURCES.includes(raw.source) ? raw.source : "manual",
    credentialKind: CREDENTIAL_KINDS.includes(raw.credentialKind) ? raw.credentialKind : "bearer",
    ...(hostAccount ? { hostAccount } : {}),
    ...(browserRef ? { browserRef } : {}),
    metadata, createdAt: raw.createdAt || raw.updatedAt || new Date().toISOString(), updatedAt: raw.updatedAt || new Date().toISOString(),
  }
}

export function normalizeHostAccount(value, siteId) {
  if (!value || typeof value !== "object") return null
  if (!SITE_BY_ID[value.providerId] || typeof value.accountKey !== "string" || !value.accountKey || value.accountKey.length > 512) return null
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
  const state = {
    version: 2,
    settings: normalizeSettings(source.settings),
    selectedSiteId: SITE_BY_ID[source.selectedSiteId] ? source.selectedSiteId : DEFAULT_SITE_ID,
    accounts: Array.isArray(source.accounts) ? source.accounts.map(normalizeAccount).filter(Boolean) : [],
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

function writeJsonAtomic(file, data, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode })
  renameSync(tmp, file)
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

export function createStore(configDir) {
  const dir = resolve(configDir)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "aicoding-console-state.json")
  const credFile = join(dir, "aicoding-console-credentials.json")
  const legacyFile = join(dir, "aicoding-console.json")
  const identity = createHash("sha256").update(dir.toLowerCase()).digest("hex").slice(0, 16)

  function readCreds() {
    try {
      const v = JSON.parse(readFileSync(credFile, "utf8"))
      return v && typeof v === "object" && v.credentials && typeof v.credentials === "object" ? v : { version: 1, credentials: {} }
    } catch { return { version: 1, credentials: {} } }
  }
  function writeCreds(creds) {
    writeJsonAtomic(credFile, { version: 1, credentials: creds.credentials }, 0o600)
  }
  function read() {
    try {
      return normalizeState(JSON.parse(readFileSync(file, "utf8")))
    } catch { return normalizeState(null) }
  }
  function write(state) {
    writeJsonAtomic(file, normalizeState(state), 0o600)
  }

  // 公开账号形状：剥掉凭据值，只保留 hasSecret 与凭据时间戳（到期提醒用）。
  function decorate(account, credential) {
    const safe = publicAccount(account, Boolean(account.hostAccount) || credentialFilled(credential))
    safe.credentialExpiresAt = credential && Number.isFinite(credential.expiresAt) ? credential.expiresAt : null
    safe.credentialUpdatedAt = credential?.updatedAt || null
    return safe
  }

  // 旧版 aicoding-console.json 含明文 secret：迁移到新状态 + 独立凭据文件，并清洗旧文件。
  if (!existsSync(file) && existsSync(legacyFile)) {
    try {
      const legacy = JSON.parse(readFileSync(legacyFile, "utf8"))
      const state = normalizeState({ settings: legacy.settings, accounts: legacy.accounts, events: legacy.events })
      const creds = { version: 1, credentials: {} }
      for (const raw of Array.isArray(legacy.accounts) ? legacy.accounts : []) {
        const account = normalizeAccount(raw)
        if (!account) continue
        if (raw.secret) {
          const kind = raw.authKind === "cookie" ? "cookie" : "bearer"
          creds.credentials[account.id] = { kind, value: String(raw.secret), updatedAt: new Date().toISOString() }
          account.credentialKind = kind
        }
      }
      write(state)
      writeCreds(creds)
      writeJsonAtomic(legacyFile, { version: 2, migrated: true, accounts: state.accounts, events: state.events }, 0o600)
    } catch { /* 迁移失败不阻塞启动；旧文件保持原样 */ }
  }

  return {
    dir, file, credFile, identity,
    read, write,
    getSettings() { return read().settings },
    updateSettings(patch = {}) {
      const state = read()
      const merged = {
        ...state.settings,
        ...patch,
        siteEnabled: { ...state.settings.siteEnabled, ...(patch.siteEnabled && typeof patch.siteEnabled === "object" ? patch.siteEnabled : {}) },
        autoRetry: { ...state.settings.autoRetry, ...(patch.autoRetry && typeof patch.autoRetry === "object" ? patch.autoRetry : {}) },
        balanceReview: { ...state.settings.balanceReview, ...(patch.balanceReview && typeof patch.balanceReview === "object" ? patch.balanceReview : {}) },
      }
      state.settings = normalizeSettings(merged)
      write(state)
      return state.settings
    },
    selectSite(siteId) {
      if (!SITE_BY_ID[siteId]) throw Object.assign(new Error("unknown siteId"), { status: 400 })
      const state = read()
      state.selectedSiteId = siteId
      write(state)
      return siteId
    },
    listAccounts() { return read().accounts },
    hasCredential(id) { return Boolean(read().accounts.find((a) => a.id === id)?.hostAccount) || credentialFilled(readCreds().credentials[id]) },
    getCredential(id) { return readCreds().credentials[id] ?? null },
    upsertAccount(input = {}) {
      const id = accountKey(input) || randomUUID()
      if (!SITE_BY_ID[input.siteId]) throw Object.assign(new Error("unknown siteId"), { status: 400 })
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
      const normalized = normalizeCredential(credential)
      if (!normalized || !credentialFilled(normalized)) return false
      const creds = readCreds()
      creds.credentials[id] = normalized
      writeCreds(creds)
      return true
    },
    deleteAccount(id) {
      const state = read()
      state.accounts = state.accounts.filter((a) => a.id !== id)
      for (const siteId of Object.keys(state.sites)) {
        const siteState = state.sites[siteId]
        if (siteState.completed) delete siteState.completed[id]
        siteState.history = siteState.history.filter((h) => h.accountId !== id)
      }
      write(state)
      const creds = readCreds()
      if (creds.credentials[id]) { delete creds.credentials[id]; writeCreds(creds) }
      return { ok: true }
    },
    updateSite(siteId, mutator) {
      const state = read()
      if (!state.sites[siteId]) state.sites[siteId] = emptySiteState()
      const result = mutator(state.sites[siteId], state)
      write(state)
      return result ?? state.sites[siteId]
    },
    appendEvent(event) {
      const state = read()
      state.events.unshift({ id: randomUUID(), at: new Date().toISOString(), ...stripEvent(event) })
      state.events = state.events.slice(0, 300)
      write(state)
    },
    publicAccounts() {
      const state = read()
      const creds = readCreds()
      return state.accounts.map((a) => decorate(a, creds.credentials[a.id]))
    },
    // 与列表同一形状，供 POST/PATCH 响应直接回给 UI。
    publicAccountById(id) {
      const account = read().accounts.find((a) => a.id === id)
      return account ? decorate(account, readCreds().credentials[id]) : null
    },
  }
}
