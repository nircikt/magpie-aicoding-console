// Read-only bridge to magpie sign-ins. Refresh ownership ALWAYS stays with magpie.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { createHash } from "node:crypto"
import { publicAccount } from "./store.mjs"

export const HOST_PROVIDER_IDS = Object.freeze(["omniai", "xingchi", "chatflows", "agentrouter", "jarvis", "keyruo"])
const SUPPORTED = new Set(HOST_PROVIDER_IDS)
const SUB2API = new Set(["omniai", "xingchi", "chatflows", "jarvis"])
const object = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v))
const text = (v) => typeof v === "string" ? v.trim() : ""
const identityText = (v) => text(v) || (typeof v === "number" && Number.isFinite(v) ? String(v) : "")
const hash = (v) => createHash("sha256").update(v).digest("hex")
const secretLike = (v) => /(?:\bsk-[\w-]+|\bBearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i.test(v)
const REASONS = Object.freeze({
  host_unavailable: "暂时无法读取 magpie 登录状态，请稍后重试。",
  host_invalid: "magpie 登录状态文件损坏，未导入任何账号。",
  host_missing: "magpie 中已找不到此登录，请在宿主重新登录后导入。",
  host_changed: "magpie 中的账号身份已变化，请重新导入。",
  host_expired: "magpie 的访问令牌已过期，请先在宿主刷新登录。",
  host_refresh_required: "magpie 暂无控制台访问令牌，请先在宿主刷新登录。",
  inference_key_only: "推理 API Key 不是网站控制台登录令牌。",
  unsupported_protocol: "AgentRouter 的自动签到需要退出重登，宿主会话不能代替用户名密码。",
  manual_only: "KEY RUO 签到需要 Telegram 浏览器会话，宿主推理登录不能直接签到。",
})

// Token fields and the redaction set share one definition: secretValues is a strict superset of tokenOf's sources.
const TOKEN_FIELDS = Object.freeze([
  ["access"], ["accessToken"], ["access_token"],
  ["metadata", "consoleToken"], ["metadata", "accessToken"], ["metadata", "access_token"],
])
const EXTRA_SECRET_FIELDS = Object.freeze([
  ["key"], ["refresh"], ["refreshToken"], ["refresh_token"], ["cookie"], ["cookieHeader"], ["token"],
  ["metadata", "key"], ["metadata", "refresh"], ["metadata", "refreshToken"], ["metadata", "refresh_token"],
  ["metadata", "cookieHeader"],
])
function fieldValues(auth, fields) {
  const out = []
  for (const path of fields) {
    let value = auth
    for (const part of path) {
      if (!object(value)) { value = null; break }
      value = value[part]
    }
    if (typeof value === "string" && value.trim()) out.push(value)
  }
  return out
}

function fail(reason) {
  return Object.assign(new Error(REASONS[reason] || REASONS.host_unavailable), { code: reason, reason })
}

export function defaultHostAuthFile(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "plugin-auth.json")
}

function rowsOf(input) {
  // Never recursively traverse unrelated providers or metadata looking for a key.
  if (Array.isArray(input)) return input.flatMap((row) => {
    if (!object(row) || !SUPPORTED.has(row.providerId)) return []
    const slot = text(row.accountKey) || row.providerId
    return [{ providerId: row.providerId, slot, auth: row.auth }]
  })
  if (!object(input)) throw fail("host_invalid")
  return Object.keys(input).flatMap((slot) => {
    const providerId = slot.split("#", 1)[0]
    return SUPPORTED.has(providerId) ? [{ providerId, slot, auth: input[slot] }] : []
  })
}

function identityOf(auth) {
  const meta = object(auth?.metadata) ? auth.metadata : {}
  return identityText(auth?.uid) || identityText(meta.uid) || identityText(meta.userId) || identityText(auth?.userId)
    || identityText(auth?.accountId) || text(meta.email) || text(auth?.email)
}

function accountId(row) {
  const identity = identityOf(row.auth)
  // The same identified account in two host slots is one console account, not two daily claims.
  return `magpie-${hash(JSON.stringify([row.providerId, identity ? ["identity", identity] : ["slot", row.slot]])).slice(0, 24)}`
}

function tokenOf(auth) {
  // `key` is intentionally absent: sk inference credentials cannot authenticate /auth/me.
  const value = fieldValues(auth, TOKEN_FIELDS).map(text).find(Boolean) || ""
  const token = value.replace(/^Bearer\s+/i, "")
  return /^sk-/i.test(token) ? "" : token
}

function expiryOf(auth, token) {
  const raw = auth?.expires ?? auth?.expiresAt ?? auth?.expires_at
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN
  if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) return payload.exp * 1000
  } catch {}
  return null
}

function unavailableReason(row, now) {
  if (!object(row.auth)) return "host_invalid"
  if (row.providerId === "keyruo") return "manual_only"
  const token = tokenOf(row.auth)
  if (!token) return row.auth.refresh || row.auth.refreshToken || row.auth.refresh_token ? "host_refresh_required" : "inference_key_only"
  // AgentRouter 宿主访问令牌可以导入用于余额查询；自动签到仍需独立保存账号密码走重登协议。
  if (!SUB2API.has(row.providerId) && row.providerId !== "agentrouter") return "unsupported_protocol"
  const expires = expiryOf(row.auth, token)
  return expires !== null && expires <= now ? "host_expired" : null
}

function secretValues(a) {
  return fieldValues(a, [...TOKEN_FIELDS, ...EXTRA_SECRET_FIELDS])
    .flatMap((v) => [v, v.trim().replace(/^Bearer\s+/i, "")]).filter(Boolean)
}

function safeSlot(row) {
  if (!row.slot || row.slot.length > 240 || /[\u0000-\u001f\u007f]/.test(row.slot) || secretLike(row.slot)) return false
  return !secretValues(row.auth).some((v) => row.slot.includes(v))
}

function safeLabel(row) {
  const a = row.auth
  const label = text(a?.metadata?.email) || text(a?.email) || text(a?.accountId)
  if (!label || secretLike(label) || secretValues(a).some((v) => label.includes(v))) return `${row.providerId} · magpie`
  return label.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120)
}

function accountOf(row) {
  const metadata = {}
  const uid = identityText(row.auth?.metadata?.userId) || identityText(row.auth?.metadata?.uid) || identityText(row.auth?.uid)
  // Only numeric site ids are useful to the protocol identity guard; never copy arbitrary metadata.
  if (/^\d{1,30}$/.test(uid) && !secretValues(row.auth).includes(uid)) metadata.userId = uid
  return {
    id: accountId(row), siteId: row.providerId, label: safeLabel(row), enabled: true,
    credentialKind: "bearer", metadata,
    hostAccount: { providerId: row.providerId, accountKey: row.slot },
  }
}

/**
 * readHostAccounts(): provider-keyed map or [{providerId,accountKey,auth}].
 * getAuth({providerId,accountKey}): optional, account-specific fresh read (not a guessed client API).
 * preview/importAccounts are PUBLIC; resolveCredential is INTERNAL ONLY and must not be serialized.
 * No refresh endpoint, auth.set, writeFile or credential persistence exists in this adapter.
 */
export function createHostAccountsAdapter(options = {}) {
  const { store, readHostAccounts, getAuth, now = Date.now } = options
  const authFile = options.authFile || (options.configDir ? join(options.configDir, "plugin-auth.json") : defaultHostAuthFile())
  const readFileImpl = options.readFileImpl || readFile
  const credentialTtlMs = Number.isFinite(options.credentialTtlMs) && options.credentialTtlMs >= 0 ? options.credentialTtlMs : 5000
  let importing = null
  // Hot-path cache: the raw bytes are always read fresh (Windows mtime granularity makes
  // stamp-only invalidation unsafe, and the identity guard must never trust stale rows),
  // but JSON.parse + row normalization is cached by exact content with a short TTL, and
  // concurrent readers share one inflight read. host_changed / host_missing invalidate explicitly.
  let parseCache = null
  let rowsInflight = null

  async function readRows() {
    try {
      if (typeof readHostAccounts === "function") return rowsOf(await readHostAccounts())
      const raw = await readFileImpl(authFile, "utf8")
      if (parseCache && parseCache.raw === raw && now() - parseCache.at <= credentialTtlMs) return parseCache.rows
      let parsed
      try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) } catch { throw fail("host_invalid") }
      const rows = rowsOf(parsed)
      parseCache = { raw, rows, at: now() }
      return rows
    } catch (error) {
      if (error?.code === "host_invalid") throw fail("host_invalid")
      throw fail("host_unavailable")
    }
  }

  async function readRowsShared() {
    if (rowsInflight) return rowsInflight
    const p = readRows().finally(() => { if (rowsInflight === p) rowsInflight = null })
    rowsInflight = p
    return p
  }

  async function scan() {
    let rows
    try { rows = await readRows() } catch (error) {
      return { rows: [], skipped: [], reason: error.reason || "host_unavailable" }
    }
    const ready = [], skipped = [], seen = new Set()
    for (const row of rows) {
      const reason = !safeSlot(row) ? "host_invalid" : unavailableReason(row, now())
      if (reason) { skipped.push({ siteId: row.providerId, reason, message: REASONS[reason] }); continue }
      const id = accountId(row)
      if (seen.has(id)) continue
      seen.add(id)
      ready.push(row)
    }
    return { rows: ready, skipped }
  }

  async function preview() {
    const result = await scan()
    return {
      accounts: result.rows.map((row) => ({ account: publicAccount(accountOf(row), true), reason: "available" })),
      skipped: result.skipped, imported: 0, existing: 0,
      ...(result.reason ? { reason: result.reason, message: REASONS[result.reason] } : {}),
    }
  }

  async function doImport() {
    if (!store || typeof store.listAccounts !== "function" || typeof store.upsertAccount !== "function") throw fail("host_unavailable")
    const result = await scan()
    const accounts = [], skipped = [...result.skipped]
    let imported = 0, existing = 0
    for (const row of result.rows) {
      const candidate = accountOf(row)
      const savedAccounts = store.listAccounts()
      const changed = savedAccounts.find((a) => a.id !== candidate.id && a.hostAccount?.providerId === row.providerId && a.hostAccount?.accountKey === row.slot)
      if (changed) {
        parseCache = null
        skipped.push({ siteId: row.providerId, reason: "host_changed", message: "宿主此槽的账号身份已变化，请删除管理站中的旧引用后重新导入。" })
        continue
      }
      const current = savedAccounts.find((a) => {
        if (a.id === candidate.id) return true
        if (a.hostAccount || a.siteId !== candidate.siteId) return false
        if (candidate.metadata.userId && a.metadata?.userId === candidate.metadata.userId) return true
        try {
          const credential = store.getCredential?.(a.id)
          return credential?.kind === "bearer" && text(credential.value).replace(/^Bearer\s+/i, "") === tokenOf(row.auth)
        } catch { return false }
      })
      if (current) {
        // Existing manual credentials and user edits are never overwritten, including an id collision.
        existing++
        accounts.push({ account: publicAccount(current, Boolean(current.hostAccount) || Boolean(store.hasCredential?.(current.id))), reason: current.hostAccount ? "existing" : "manual_preserved" })
        continue
      }
      try {
        const saved = store.upsertAccount(candidate)
        accounts.push({ account: publicAccount(saved, true), reason: "imported" })
        imported++
      } catch { skipped.push({ siteId: row.providerId, reason: "store_unavailable" }) }
    }
    return { accounts, skipped, imported, existing, ...(result.reason ? { reason: result.reason, message: REASONS[result.reason] } : {}) }
  }

  async function resolveCredential(accountOrId) {
    const account = typeof accountOrId === "string" ? store?.listAccounts?.().find((a) => a.id === accountOrId) : accountOrId
    if (!account?.hostAccount) return null
    const ref = account.hostAccount
    if (!SUPPORTED.has(ref.providerId) || account.siteId !== ref.providerId) throw fail("host_missing")
    let row
    if (typeof getAuth === "function") {
      try { row = { providerId: ref.providerId, slot: ref.accountKey, auth: await getAuth({ ...ref }) } } catch { throw fail("host_unavailable") }
    } else {
      const rows = await readRowsShared()
      row = rows.find((r) => r.providerId === ref.providerId && r.slot === ref.accountKey)
    }
    if (!row || !object(row.auth)) { parseCache = null; throw fail("host_missing") }
    if (account.id !== accountId(row)) { parseCache = null; throw fail("host_changed") }
    const reason = unavailableReason(row, now())
    if (reason) throw fail(reason)
    // Never attach refreshToken: Sub2API then cannot race the host's one-time refresh rotation.
    return { kind: "bearer", value: tokenOf(row.auth) }
  }

  return {
    preview,
    importAccounts() {
      if (!importing) importing = doImport().finally(() => { importing = null })
      return importing
    },
    resolveCredential,
  }
}
