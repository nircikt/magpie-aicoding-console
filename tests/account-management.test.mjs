import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore, normalizeAccount } from "../lib/store.mjs"

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "aicoding-account-management-"))
  try { return await fn(createStore(dir), dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test("normalizeAccount clamps profile fields and normalizes source/tags", () => {
  const account = normalizeAccount({
    id: "a1", siteId: "omniai", label: "primary", enabled: false,
    tags: [" alpha ", "alpha", "beta", 1, null, ...Array.from({ length: 12 }, (_, i) => `t${i}`)],
    group: "  ".padEnd(50, "g"), note: "x".repeat(400), source: "browser",
    secret: "never-persist", credential: "private", token: "private-token",
  })
  assert.deepEqual(account.tags, ["alpha", "beta", "t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"])
  assert.equal(account.group.length, 40)
  assert.equal(account.note.length, 300)
  assert.equal(account.source, "browser")
  assert.equal(account.enabled, false)
  for (const key of ["secret", "credential", "token"]) assert.equal(key in account, false)
})

test("normalizeAccount rejects a host reference from another site", () => {
  const account = normalizeAccount({ id: "a1", siteId: "xingchi", hostAccount: { providerId: "omniai", accountKey: "omniai" } })
  assert.equal("hostAccount" in account, false)
})

test("upsertAccount rejects cross-site host references without corrupting an existing account", async () => {
  await withStore((store) => {
    const created = store.upsertAccount({ id: "a1", siteId: "omniai", label: "main", hostAccount: { providerId: "omniai", accountKey: "omniai" } })
    assert.deepEqual(created.hostAccount, { providerId: "omniai", accountKey: "omniai" })
    assert.throws(() => store.upsertAccount({ id: "a1", siteId: "omniai", hostAccount: { providerId: "xingchi", accountKey: "xingchi" } }), { status: 400 })
    const current = store.listAccounts()[0]
    assert.deepEqual(current.hostAccount, { providerId: "omniai", accountKey: "omniai" })
    assert.equal(current.siteId, "omniai")
  })
})

test("profile edits preserve credentials, host reference, identity, and disabled state", async () => {
  await withStore((store) => {
    store.upsertAccount({ id: "a1", siteId: "omniai", label: "main", enabled: false, credential: { kind: "bearer", value: "secret-value-do-not-leak" } })
    const updated = store.updateAccount("a1", { label: "renamed", tags: ["vip", "daily"], group: "work", note: "note", source: "browser" })
    assert.equal(updated.label, "renamed")
    assert.deepEqual(updated.tags, ["vip", "daily"])
    assert.equal(updated.group, "work")
    assert.equal(updated.note, "note")
    assert.equal(updated.source, "browser")
    assert.equal(updated.enabled, false)
    assert.equal(updated.hasSecret, true)
    assert.equal(store.hasCredential("a1"), true)
    const saved = store.listAccounts()[0]
    assert.equal(saved.siteId, "omniai")
    assert.equal(saved.enabled, false)
    assert.equal(saved.metadata.userId, undefined)
  })
})

test("updateAccount only accepts profile fields; unknown ids return null", async () => {
  await withStore((store) => {
    store.upsertAccount({ id: "a2", siteId: "xingchi", credential: { kind: "bearer", value: "hidden-secret" }, hostAccount: undefined })
    assert.throws(() => store.updateAccount("a2", { siteId: "omniai" }), { status: 400 })
    assert.throws(() => store.updateAccount("a2", { id: "changed" }), { status: 400 })
    assert.throws(() => store.updateAccount("a2", { credential: { kind: "bearer", value: "new" } }), { status: 400 })
    assert.throws(() => store.updateAccount("a2", { hostAccount: { providerId: "omniai", accountKey: "omniai" } }), { status: 400 })
    assert.throws(() => store.updateAccount("a2", { source: "unknown" }), { status: 400 })
    assert.equal(store.updateAccount("missing", { label: "x" }), null)
    assert.equal(store.listAccounts()[0].siteId, "xingchi")
    assert.equal(store.hasCredential("a2"), true)
    assert.equal(store.listAccounts()[0].credentialKind, "bearer")
  })
})

test("host references survive profile edits and never become secrets in state", async () => {
  await withStore((store) => {
    store.upsertAccount({ id: "a3", siteId: "xingchi", hostAccount: { providerId: "xingchi", accountKey: "xingchi#slot" } })
    store.updateAccount("a3", { label: "edited", enabled: false, tags: ["host"] })
    assert.deepEqual(store.listAccounts()[0].hostAccount, { providerId: "xingchi", accountKey: "xingchi#slot" })
    assert.equal(store.hasCredential("a3"), true)
  })
})

test("exportAccounts carries public accounts plus config with no secrets or hasSecret", async () => {
  await withStore(async (store, dir) => {
    store.upsertAccount({ id: "a4", siteId: "omniai", label: "export-me", note: "public", credential: { kind: "bearer", value: "top-secret-credential" } })
    store.updateAccount("a4", { tags: ["export"], group: "team" })
    const exported = store.exportAccounts()
    const serialized = JSON.stringify(exported)
    assert.equal(serialized.includes("top-secret-credential"), false)
    assert.equal(serialized.includes("hasSecret"), false)
    assert.equal(exported.config.version, 2)
    assert.ok(exported.config.settings)
    assert.equal(exported.accounts.length, 1)
    assert.equal(exported.accounts[0].label, "export-me")
    assert.deepEqual(exported.accounts[0].tags, ["export"])
    assert.equal(exported.accounts[0].group, "team")
    assert.equal(exported.accounts[0].note, "public")
    const stateFile = await readFile(store.file, "utf8")
    assert.equal(stateFile.includes("top-secret-credential"), false)
    assert.equal(JSON.parse(stateFile).accounts[0].credentialKind, "bearer")
  })
})
