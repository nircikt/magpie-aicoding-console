import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { SITES } from "./sites.mjs"

export function accountKey(account) {
  return String(account?.id || account?.name || account?.label || "").trim()
}

export function createStore(configDir) {
  const file = join(configDir, "aicoding-console.json")
  const empty = { version: 1, accounts: [], events: [] }
  function read() {
    try {
      const v = JSON.parse(readFileSync(file, "utf8"))
      if (!v || typeof v !== "object" || !Array.isArray(v.accounts)) return structuredClone(empty)
      return { ...empty, ...v }
    } catch { return structuredClone(empty) }
  }
  function write(state) {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  }
  return {
    file,
    read,
    write,
    listAccounts() { return read().accounts },
    upsertAccount(input) {
      const state = read()
      const id = accountKey(input)
      if (!id) throw Object.assign(new Error("id is required"), { status: 400 })
      if (!SITES.some((s) => s.id === input.siteId)) throw Object.assign(new Error("unknown siteId"), { status: 400 })
      const item = {
        id,
        siteId: input.siteId,
        label: String(input.label || id).slice(0, 120),
        authKind: String(input.authKind || "bearer").slice(0, 40),
        secret: String(input.secret || "").slice(0, 20000),
        metadata: input.metadata && typeof input.metadata === "object" ? input.metadata : {},
        enabled: input.enabled !== false,
        updatedAt: new Date().toISOString(),
      }
      const idx = state.accounts.findIndex((a) => a.id === id)
      if (idx >= 0) state.accounts[idx] = { ...state.accounts[idx], ...item }
      else state.accounts.push(item)
      write(state)
      return publicAccount(item)
    },
    deleteAccount(id) {
      const state = read()
      state.accounts = state.accounts.filter((a) => a.id !== id)
      write(state)
      return { ok: true }
    },
    appendEvent(event) {
      const state = read()
      state.events.unshift({ id: randomUUID(), at: new Date().toISOString(), ...event })
      state.events = state.events.slice(0, 300)
      write(state)
    },
  }
}

export function publicAccount(account) {
  if (!account) return account
  const { secret: _secret, ...safe } = account
  return { ...safe, hasSecret: Boolean(account.secret) }
}
