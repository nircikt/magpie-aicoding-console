import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostAccountsAdapter, defaultHostAuthFile } from "../lib/host-accounts.mjs"
import { createStore } from "../lib/store.mjs"

const auth = (uid, access = `console-access-${uid}`) => ({ type: "oauth", uid, accountId: `person-${uid}`, access, refresh: `private-refresh-${uid}`, key: `sk-inference-${uid}`, expires: 9999999999999 })
function memoryStore() {
  const accounts = []
  return { accounts, listAccounts: () => accounts.map((a) => structuredClone(a)), hasCredential: () => false,
    upsertAccount(a) { const saved = structuredClone(a); accounts.push(saved); return saved } }
}

test("multiple supported host slots import once; no secrets in public result", async () => {
  const store = memoryStore()
  const source = { omniai: auth("1"), "omniai#second": auth("2"), xingchi: auth("3"), chatflows: auth("4"), jarvis: auth("5"), unrelated: { access: "unrelated-secret" } }
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => source })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 5)
  assert.equal(store.accounts.length, 0)
  const result = await adapter.importAccounts()
  assert.equal(result.imported, 5)
  const again = await adapter.importAccounts()
  assert.equal(again.imported, 0)
  assert.equal(again.existing, 5)
  const serialized = JSON.stringify([preview, result, again, store.accounts])
  for (const word of ["console-access", "private-refresh", "sk-inference", "unrelated-secret"]) assert.equal(serialized.includes(word), false)
  assert.equal(result.accounts.every((r) => r.account.hasSecret), true)
})

test("unknown providers are never dereferenced", async () => {
  const source = { omniai: auth("1") }
  Object.defineProperty(source, "unrelated", { enumerable: true, get() { throw new Error("must not inspect") } })
  const adapter = createHostAccountsAdapter({ readHostAccounts: async () => source })
  assert.equal((await adapter.preview()).accounts.length, 1)
})

test("sk inference keys and refresh-only credentials cannot masquerade as console login", async () => {
  const adapter = createHostAccountsAdapter({ readHostAccounts: async () => ({ omniai: { key: "sk-only-inference" }, xingchi: { access: "sk-also-inference" }, jarvis: { refresh: "one-time-refresh" } }) })
  const result = await adapter.preview()
  assert.equal(result.accounts.length, 0)
  assert.deepEqual(result.skipped.map((s) => s.reason), ["inference_key_only", "inference_key_only", "host_refresh_required"])
})

test("AgentRouter host access imports as balance-only bearer while KeyRuo stays manual", async () => {
  const adapter = createHostAccountsAdapter({ store: memoryStore(), readHostAccounts: async () => ({ agentrouter: { cookie: "session-private", ...auth("1") }, keyruo: auth("2") }) })
  const result = await adapter.importAccounts()
  assert.equal(result.imported, 1)
  const imported = result.accounts.find((item) => item.reason === "imported")?.account
  assert.equal(imported.siteId, "agentrouter")
  assert.equal(imported.credentialKind, "bearer")
  assert.deepEqual(result.skipped.map((s) => s.reason), ["manual_only"])
  assert.equal(JSON.stringify(result).includes("session-private"), false)
})

test("read-only following uses freshly rotated access and never exposes refresh", async () => {
  const store = memoryStore()
  const source = { omniai: auth("1", "access-first") }
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => source })
  const result = await adapter.importAccounts()
  const account = result.accounts[0].account
  assert.deepEqual(await adapter.resolveCredential(account), { kind: "bearer", value: "access-first" })
  source.omniai.access = "access-rotated"
  source.omniai.refresh = "refresh-rotated-one-time"
  assert.deepEqual(await adapter.resolveCredential(account.id), { kind: "bearer", value: "access-rotated" })
  delete source.omniai
  await assert.rejects(adapter.resolveCredential(account), { code: "host_missing" })
})

test("account identity changes are not silently adopted", async () => {
  const source = { omniai: auth("1") }
  const adapter = createHostAccountsAdapter({ store: memoryStore(), readHostAccounts: async () => source })
  const { accounts } = await adapter.importAccounts()
  source.omniai = auth("2")
  await assert.rejects(adapter.resolveCredential(accounts[0].account), { code: "host_changed" })
  const again = await adapter.importAccounts()
  assert.equal(again.imported, 0)
  assert.equal(again.existing, 0)
  assert.equal(again.skipped[0].reason, "host_changed")
})

test("same identity in multiple slots is deduplicated and numeric identity is preserved", async () => {
  const store = memoryStore()
  const first = auth(42)
  const source = { omniai: first, "omniai#duplicate": { ...first, access: "another-current-access" } }
  const before = structuredClone(source)
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => source })
  const result = await adapter.importAccounts()
  assert.equal(result.imported, 1)
  assert.equal(result.accounts[0].account.metadata.userId, "42")
  assert.deepEqual(source, before)
})

test("expired host access is not imported or independently refreshed", async () => {
  const source = { omniai: auth("1") }
  const adapter = createHostAccountsAdapter({ store: memoryStore(), now: () => 2000000000000, readHostAccounts: async () => source })
  const { accounts } = await adapter.importAccounts()
  source.omniai.expires = 1000000000000
  assert.equal((await adapter.preview()).skipped[0].reason, "host_expired")
  await assert.rejects(adapter.resolveCredential(accounts[0].account), { code: "host_expired" })
})

test("injected account-specific auth reader is preferred at execution time", async () => {
  const source = { "omniai#second": auth("2") }
  let called
  const adapter = createHostAccountsAdapter({ store: memoryStore(), readHostAccounts: async () => source,
    getAuth: async (ref) => { called = ref; return auth("2", "injected-current-access") } })
  const { accounts } = await adapter.importAccounts()
  assert.deepEqual(await adapter.resolveCredential(accounts[0].account), { kind: "bearer", value: "injected-current-access" })
  assert.deepEqual(called, { providerId: "omniai", accountKey: "omniai#second" })
})

test("manual account id collision is preserved with no writes", async () => {
  const store = memoryStore()
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => ({ omniai: auth("1") }) })
  const { accounts } = await adapter.preview()
  store.accounts.push({ id: accounts[0].account.id, siteId: "omniai", label: "hand edited", metadata: {}, enabled: false })
  const before = structuredClone(store.accounts)
  const result = await adapter.importAccounts()
  assert.equal(result.accounts[0].reason, "manual_preserved")
  assert.deepEqual(store.accounts, before)
  assert.equal(await adapter.resolveCredential(store.accounts[0]), null)
})

test("matching manual site identity is preserved rather than imported twice", async () => {
  const store = memoryStore()
  store.accounts.push({ id: "hand-entered", siteId: "omniai", label: "manual", metadata: { userId: "42" } })
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => ({ omniai: auth(42) }) })
  const result = await adapter.importAccounts()
  assert.equal(result.imported, 0)
  assert.equal(result.accounts[0].reason, "manual_preserved")
  assert.equal(store.accounts.length, 1)
})

test("concurrent imports coalesce and preserve user edits", async () => {
  const store = memoryStore()
  const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => ({ omniai: auth("1") }) })
  await Promise.all([adapter.importAccounts(), adapter.importAccounts(), adapter.importAccounts()])
  assert.equal(store.accounts.length, 1)
  store.accounts[0].label = "my name"
  store.accounts[0].enabled = false
  await adapter.importAccounts()
  assert.equal(store.accounts[0].label, "my name")
  assert.equal(store.accounts[0].enabled, false)
})

test("malformed files and reader exceptions do not leak secret-bearing error messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aicoding-host-test-"))
  try {
    const file = join(dir, "plugin-auth.json")
    await writeFile(file, '{"omniai":{"access":"hidden-malformed-secret"', "utf8")
    const original = await readFile(file, "utf8")
    const adapter = createHostAccountsAdapter({ store: memoryStore(), authFile: file })
    assert.equal((await adapter.importAccounts()).reason, "host_invalid")
    assert.equal(await readFile(file, "utf8"), original)
    const failed = createHostAccountsAdapter({ readHostAccounts: async () => { throw new Error("Bearer private-exception-secret") } })
    const result = await failed.preview()
    assert.equal(result.reason, "host_unavailable")
    assert.equal(JSON.stringify(result).includes("private-exception-secret"), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("secret-bearing labels and host slots are not returned", async () => {
  const a = auth("1")
  a.accountId = a.access
  const adapter = createHostAccountsAdapter({ readHostAccounts: async () => ({ omniai: a, "xingchi#sk-secret-slot": auth("2") }) })
  const result = await adapter.preview()
  assert.equal(result.accounts[0].account.label, "omniai · magpie")
  assert.equal(result.skipped[0].reason, "host_invalid")
  assert.equal(JSON.stringify(result).includes(a.access), false)
  const snake = { access_token: "plain-console-secret", refresh_token: "plain-refresh-secret", accountId: "plain-refresh-secret" }
  const other = createHostAccountsAdapter({ readHostAccounts: async () => ({ omniai: snake }) })
  const snakeResult = await other.preview()
  assert.equal(snakeResult.accounts[0].account.label, "omniai · magpie")
  assert.equal(JSON.stringify(snakeResult).includes(snake.refresh_token), false)
  const short = createHostAccountsAdapter({ readHostAccounts: async () => ({ omniai: { access: "short", accountId: "short" } }) })
  assert.equal((await short.preview()).accounts[0].account.label, "omniai · magpie")
})

test("array reader shape and default XDG path are deterministic", async () => {
  const adapter = createHostAccountsAdapter({ readHostAccounts: async () => [{ providerId: "omniai", accountKey: "omniai#two", auth: auth("2") }, { providerId: "unknown", auth: { key: "unrelated" } }] })
  assert.equal((await adapter.preview()).accounts.length, 1)
  assert.equal(defaultHostAuthFile({ XDG_CONFIG_HOME: "config-root" }), join("config-root", "magpie", "plugin-auth.json"))
})

test("explicit authFile wins over configDir; numeric accountId change is guarded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aicoding-host-path-test-"))
  try {
    const file = join(dir, "plugin-auth.json")
    await writeFile(file, JSON.stringify({ omniai: { access: "console-number-access", accountId: 42 } }), "utf8")
    const store = memoryStore()
    const adapter = createHostAccountsAdapter({ store, configDir: dir })
    const { accounts } = await adapter.importAccounts()
    assert.equal(accounts.length, 1)
    await writeFile(file, JSON.stringify({ omniai: { access: "console-number-access", accountId: 43 } }), "utf8")
    await assert.rejects(adapter.resolveCredential(accounts[0].account), { code: "host_changed" })
    const alternate = join(dir, "alternate-auth.json")
    await writeFile(alternate, JSON.stringify({ xingchi: auth("99") }), "utf8")
    const explicit = createHostAccountsAdapter({ configDir: dir, authFile: alternate })
    assert.equal((await explicit.preview()).accounts[0].account.siteId, "xingchi")
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("real store integration persists host reference without copying host secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aicoding-host-store-test-"))
  try {
    const store = createStore(dir)
    const adapter = createHostAccountsAdapter({ store, readHostAccounts: async () => ({ omniai: auth("1") }) })
    const result = await adapter.importAccounts()
    assert.equal(result.imported, 1)
    const account = store.listAccounts()[0]
    assert.deepEqual(account.hostAccount, { providerId: "omniai", accountKey: "omniai" })
    assert.deepEqual(await adapter.resolveCredential(account.id), { kind: "bearer", value: "console-access-1" })
    const saved = await readFile(store.file, "utf8")
    assert.equal(/console-access|private-refresh|sk-inference/.test(saved), false)
    assert.equal((await adapter.importAccounts()).imported, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
