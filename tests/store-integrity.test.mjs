// 存储层数据完整性行为级回归：损坏恢复 / 只读降级 / 单写者锁 / rename 重试 / 迁移顺序 / 校验 / 淘汰 / batch / 缓存。
// 全部用系统临时目录 fixture；跨进程用真实子进程 + 结果文件（避免 Windows 管道捕获 EPERM）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, chmodSync, utimesSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, basename } from "node:path"
import { spawn } from "node:child_process"
import { createStore, normalizeAccount } from "../lib/store.mjs"
import { dayKey, retryPlan } from "../lib/state.mjs"
import { upsertQuotaRecord, normalizeQuotaRecords, quotaEvidence } from "../lib/quota-ledger.mjs"

const STORE_URL = new URL("../lib/store.mjs", import.meta.url).href
const isWindows = process.platform === "win32"

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "acb-integrity-"))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
async function withDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), "acb-integrity-"))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const stateFile = (dir) => join(dir, "aicoding-console-state.json")
const credFile = (dir) => join(dir, "aicoding-console-credentials.json")
const lockFile = (dir) => join(dir, "aicoding-console-store.lock")
const tmpFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith(".tmp"))
const bearer = (value) => ({ kind: "bearer", value })

function runChild(scriptLines, args) {
  const dir = mkdtempSync(join(tmpdir(), "acb-child-"))
  const script = join(dir, "child.mjs")
  const out = join(dir, "result.json")
  writeFileSync(script, scriptLines.join("\n"), "utf8")
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args, out], { stdio: "ignore" })
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("child timed out")) }, 20000)
    child.on("error", reject)
    child.on("exit", () => {
      clearTimeout(timer)
      try { resolve({ out: JSON.parse(readFileSync(out, "utf8")), dir }) }
      catch (error) { reject(error) }
      finally { rmSync(dir, { recursive: true, force: true }) }
    })
  })
}

// ---- P0-2 / P0-3 备份、恢复、只读降级 ----

test("write leaves a .bak backup of the prior valid state", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    store.upsertAccount({ id: "a2", siteId: "omniai", credential: bearer("s2") })
    const bak = `${stateFile(dir)}.bak`
    assert.ok(existsSync(bak), "state .bak created on second write")
    assert.deepEqual(JSON.parse(readFileSync(bak, "utf8")).accounts.map((a) => a.id), ["a1"])
    assert.ok(existsSync(`${credFile(dir)}.bak`), "credentials .bak created")
  })
})

test("corrupt state recovers from .bak and never wipes accounts", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    store.upsertAccount({ id: "a2", siteId: "omniai" })
    store.appendEvent({ type: "seed" }) // backs up state containing both accounts
    writeFileSync(stateFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.deepEqual(reopened.read().accounts.map((a) => a.id), ["a1", "a2"])
    assert.equal(reopened.degraded, false)
  })
})

test("corrupt state with no backup enters read-only degradation and refuses writes", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    rmSync(`${stateFile(dir)}.bak`, { force: true })
    writeFileSync(stateFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.equal(reopened.degraded, true)
    assert.equal(reopened.status().reason, "state-corrupt")
    assert.deepEqual(reopened.read().accounts, [])
    assert.throws(() => reopened.appendEvent({ type: "x" }), { code: "store_degraded" })
    assert.throws(() => reopened.upsertAccount({ id: "a9", siteId: "omniai" }), { code: "store_degraded" })
    // 绝不把空集合覆盖回去：磁盘仍是损坏原文。
    assert.equal(readFileSync(stateFile(dir), "utf8"), "{half json")
  })
})

test("corrupt state recovers from a residual tmp file", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    store.upsertAccount({ id: "a2", siteId: "omniai" })
    const good = readFileSync(stateFile(dir), "utf8")
    rmSync(`${stateFile(dir)}.bak`, { force: true })
    writeFileSync(stateFile(dir), "{half json")
    writeFileSync(join(dir, `${basename(stateFile(dir))}.999.recover.tmp`), good)
    const reopened = createStore(dir)
    assert.deepEqual(reopened.read().accounts.map((a) => a.id), ["a1", "a2"])
    assert.equal(reopened.degraded, false)
  })
})

test("corrupt credentials blocks writes instead of dropping other accounts", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    store.upsertAccount({ id: "a2", siteId: "omniai", credential: bearer("s2") })
    rmSync(`${credFile(dir)}.bak`, { force: true })
    writeFileSync(credFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.equal(reopened.status().reason, "credentials-corrupt")
    assert.throws(() => reopened.updateCredential("a1", bearer("new")), { code: "store_degraded" })
    assert.equal(readFileSync(credFile(dir), "utf8"), "{half json")
  })
})

test("corrupt credentials recovers from .bak preserving every account", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    store.upsertAccount({ id: "a2", siteId: "omniai", credential: bearer("s2") })
    store.updateCredential("a2", bearer("s2b")) // .bak 备份的是写前版本 {a1:s1, a2:s2}
    writeFileSync(credFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.equal(reopened.degraded, false)
    assert.equal(reopened.getCredential("a1").value, "s1")
    assert.equal(reopened.getCredential("a2").value, "s2")
    assert.equal(reopened.updateCredential("a1", bearer("s1new")), true)
    assert.equal(reopened.getCredential("a2").value, "s2")
  })
})

test("recovery clears the degraded flag and records a log entry", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    const good = readFileSync(stateFile(dir), "utf8")
    rmSync(`${stateFile(dir)}.bak`, { force: true })
    writeFileSync(stateFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.equal(reopened.degraded, true)
    writeFileSync(`${stateFile(dir)}.bak`, good)
    assert.deepEqual(reopened.read().accounts.map((a) => a.id), ["a1"])
    assert.equal(reopened.degraded, false)
    assert.ok(reopened.status().recentLogs.some((l) => /recover|readable again/i.test(l.message)))
  })
})

// ---- P0-4 单写者锁 ----

test("same-process stores coexist on one directory", () => {
  withDir((dir) => {
    const a = createStore(dir)
    a.upsertAccount({ id: "a1", siteId: "omniai" })
    const b = createStore(dir)
    assert.equal(b.degraded, false)
    assert.deepEqual(b.read().accounts.map((x) => x.id), ["a1"])
    b.appendEvent({ type: "from-b" })
    assert.ok(a.read().events.some((e) => e.type === "from-b"))
  })
})

test("cross-process second instance is read-only and has no lost writes", async () => {
  await withDirAsync(async (dir) => {
    const parent = createStore(dir)
    for (let i = 0; i < 40; i++) parent.appendEvent({ type: "parent", i })
    const { out } = await runChild([
      `import { createStore } from ${JSON.stringify(STORE_URL)}`,
      `import { writeFileSync } from "node:fs"`,
      `const dir = process.argv[2]; const out = process.argv[3]`,
      `const store = createStore(dir)`,
      `let writeCode = null`,
      `try { store.appendEvent({ type: "child" }) } catch (e) { writeCode = e.code }`,
      `writeFileSync(out, JSON.stringify({ degraded: store.degraded, reason: store.status().reason, writeCode, events: store.read().events.length }))`,
    ], [dir])
    assert.equal(out.degraded, true, JSON.stringify(out))
    assert.equal(out.reason, "lock-held")
    assert.equal(out.writeCode, "store_readonly")
    assert.equal(out.events, 40)
    // 父进程的 40 条事件一条不少。
    assert.equal(parent.read().events.filter((e) => e.type === "parent").length, 40)
    assert.equal(parent.read().events.some((e) => e.type === "child"), false)
  })
})

test("stale lock from a dead process is taken over", async () => {
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
  const deadPid = await new Promise((resolve) => dead.on("exit", () => resolve(dead.pid)))
  withDir((dir) => {
    writeFileSync(lockFile(dir), JSON.stringify({ pid: deadPid, bootTime: 0, token: "stale-token", at: new Date().toISOString() }))
    const store = createStore(dir)
    assert.equal(store.degraded, false)
    store.appendEvent({ type: "took-over" })
    assert.ok(store.read().events.some((e) => e.type === "took-over"))
    assert.equal(JSON.parse(readFileSync(lockFile(dir), "utf8")).pid, process.pid)
  })
})

test("releaseLock frees the directory for a new owner", () => {
  withDir((dir) => {
    const a = createStore(dir)
    assert.equal(a.status().lock.owned, true)
    assert.equal(a.releaseLock(), true)
    assert.equal(existsSync(lockFile(dir)), false)
    const b = createStore(dir)
    assert.equal(b.status().lock.owned, true)
    b.appendEvent({ type: "new-owner" })
    assert.ok(b.read().events.some((e) => e.type === "new-owner"))
  })
})

// ---- P1-13 rename 重试与 tmp 清扫 ----

test("rename failure retries then throws and cleans tmp; succeeds after release", { skip: !isWindows && "Windows read-only rename semantics" }, () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    chmodSync(stateFile(dir), 0o444) // 目标只读 → rename EPERM
    try {
      assert.throws(() => store.appendEvent({ type: "blocked" }), { code: "EPERM" })
      assert.deepEqual(tmpFiles(dir), [], "failed rename must not leave tmp residue")
    } finally { chmodSync(stateFile(dir), 0o666) }
    store.appendEvent({ type: "after-release" })
    assert.ok(store.read().events.some((e) => e.type === "after-release"))
  })
})

test("startup sweeps tmp older than one hour but keeps fresh tmp", () => {
  withDir((dir) => {
    const old = join(dir, "aicoding-console-state.json.1.old.tmp")
    const fresh = join(dir, "aicoding-console-state.json.2.fresh.tmp")
    writeFileSync(old, "{}"); writeFileSync(fresh, "{}")
    const past = new Date(Date.now() - 2 * 3_600_000)
    utimesSync(old, past, past)
    createStore(dir)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(fresh), true)
  })
})

// ---- P1-14 迁移顺序与重试 ----

test("migration writes credentials before state and cleans legacy plaintext", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "aicoding-console.json"), JSON.stringify({ version: 1, accounts: [{ id: "old", siteId: "omniai", label: "Old", secret: "LEGACY_SECRET", metadata: {} }], events: [] }))
    const store = createStore(dir)
    assert.equal(store.getCredential("old").value, "LEGACY_SECRET")
    assert.deepEqual(store.read().accounts.map((a) => a.id), ["old"])
    assert.equal(readFileSync(join(dir, "aicoding-console.json"), "utf8").includes("LEGACY_SECRET"), false)
    assert.equal(existsSync(join(dir, "migration-pending")), false)
  })
})

test("migration partial failure leaves marker, writes no state before creds, then retries", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "aicoding-console.json"), JSON.stringify({ version: 1, accounts: [{ id: "old", siteId: "omniai", label: "Old", secret: "LEGACY_SECRET", metadata: {} }], events: [] }))
    mkdirSync(credFile(dir)) // 凭据目标是目录 → creds 写入必失败
    createStore(dir)
    assert.ok(existsSync(join(dir, "migration-pending")), "marker left for retry")
    assert.equal(existsSync(stateFile(dir)), false, "state must not be written before credentials succeed")
    assert.ok(readFileSync(join(dir, "aicoding-console.json"), "utf8").includes("LEGACY_SECRET"), "legacy kept intact on failure")
    rmSync(credFile(dir), { recursive: true, force: true })
    const store = createStore(dir)
    assert.equal(store.getCredential("old").value, "LEGACY_SECRET")
    assert.deepEqual(store.read().accounts.map((a) => a.id), ["old"])
    assert.equal(readFileSync(join(dir, "aicoding-console.json"), "utf8").includes("LEGACY_SECRET"), false)
    assert.equal(existsSync(join(dir, "migration-pending")), false)
  })
})

// ---- P2 校验 ----

test("normalizeAccount rejects prototype-name and unsafe ids but keeps label-fallback ids", () => {
  for (const id of ["__proto__", "constructor", "prototype", "a/b", "a\\b", "a\"b", "a<b>", ".."]) {
    assert.equal(normalizeAccount({ id, siteId: "omniai" }), null, `reject ${id}`)
  }
  assert.equal(normalizeAccount({ id: "a1", siteId: "omniai" }).id, "a1")
  assert.equal(normalizeAccount({ id: "browser-abc123", siteId: "omniai" }).id, "browser-abc123")
  // UI 保存账号不带 id，accountKey 回退到 label（可含中文/空格），必须保留。
  assert.equal(normalizeAccount({ label: "主力 账号", siteId: "omniai" }).id, "主力 账号")
  assert.equal(normalizeAccount({ id: "a1", siteId: "zcode" }), null)
})

test("upsertAccount and selectSite reject prototype-name ids/siteIds", () => {
  withDir((dir) => {
    const store = createStore(dir)
    assert.throws(() => store.upsertAccount({ id: "__proto__", siteId: "omniai" }), { status: 400 })
    assert.throws(() => store.selectSite("__proto__"), { status: 400 })
    assert.throws(() => store.upsertAccount({ id: "ok", siteId: "__proto__" }), { status: 400 })
  })
})

test("duplicate ids are deduped keeping the first", () => {
  withDir((dir) => {
    writeFileSync(stateFile(dir), JSON.stringify({ version: 2, accounts: [
      { id: "a1", siteId: "omniai", label: "first" },
      { id: "a1", siteId: "omniai", label: "second" },
    ] }))
    const store = createStore(dir)
    const accounts = store.read().accounts
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].label, "first")
  })
})

test("unknown siteId account is dropped and its orphan credential cleaned", () => {
  withDir((dir) => {
    writeFileSync(stateFile(dir), JSON.stringify({ version: 2, accounts: [{ id: "ghost", siteId: "zcode" }, { id: "kept", siteId: "omniai" }] }))
    writeFileSync(credFile(dir), JSON.stringify({ version: 1, credentials: { ghost: { kind: "bearer", value: "GHOST_SECRET" }, kept: { kind: "bearer", value: "KEPT_SECRET" } } }))
    const store = createStore(dir)
    assert.deepEqual(store.read().accounts.map((a) => a.id), ["kept"])
    store.appendEvent({ type: "trigger-cleanup" })
    assert.equal(store.getCredential("ghost"), null)
    assert.equal(store.getCredential("kept").value, "KEPT_SECRET")
    assert.equal(readFileSync(credFile(dir), "utf8").includes("GHOST_SECRET"), false)
  })
})

test("updateSite returns false for unknown siteId instead of silent success", () => {
  withDir((dir) => {
    const store = createStore(dir)
    assert.equal(store.updateSite("nope", () => ({ touched: true })), false)
    assert.equal(store.updateSite("__proto__", () => ({ touched: true })), false)
    assert.equal(Object.hasOwn(store.read().sites, "nope"), false)
  })
})

test("credentials and completed maps are prototype-less", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    store.updateSite("omniai", (s) => { s.completed.a1 = "2026-12-06" })
    assert.equal(Object.getPrototypeOf(store.read().sites.omniai.completed), null)
    // 原型名写入不会污染 Object.prototype。
    store.updateSite("omniai", (s) => { s.completed["__proto__"] = "x" })
    assert.equal({}.polluted, undefined)
    assert.equal(Object.prototype.polluted, undefined)
  })
})

// ---- state.mjs retryPlan ----

test("retryPlan normalizes non-numeric attempt to 0 and caps at maxAttempts", () => {
  const ts = Date.parse("2026-12-06T02:02:00Z")
  const day = dayKey(ts, "omniai")
  const retryable = { retryable: true }
  const plan = retryPlan({ day, attempt: "not-a-number" }, retryable, ts, "omniai")
  assert.equal(plan.attempt, 1)
  assert.ok(Number.isFinite(plan.at))
  // 默认 maxAttempts=5：attempt 5 之后返回 null。
  assert.equal(retryPlan({ day, attempt: 5 }, retryable, ts, "omniai"), null)
  assert.equal(retryPlan({ day, attempt: 4 }, retryable, ts, "omniai").attempt, 5)
  // 显式 maxAttempts=3。
  assert.equal(retryPlan({ day, attempt: 3 }, retryable, ts, "omniai", undefined, 3), null)
  assert.equal(retryPlan({ day, attempt: 2 }, retryable, ts, "omniai", undefined, 3).attempt, 3)
})

// ---- quota-ledger 淘汰防复活 ----

const dayOf = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)
function fillLedger(count) {
  let records = []
  for (let i = 0; i < count; i++) {
    records = upsertQuotaRecord(records, { account: { id: "a" }, accountId: "a", day: dayOf(i), outcome: "success", posted: true, serverCheckedIn: true, balanceBeforeQuota: 1000, balanceQuota: 1100, timestamp: i }, "omniai")
  }
  return records
}

test("evicted ledger records are not revived as empty-evidence legacy by history", () => {
  const records = fillLedger(181) // 180 上限，最旧一天被淘汰
  const evictedDay = dayOf(0)
  assert.equal(records.length, 180)
  assert.equal(records.some((r) => r.day === evictedDay), false)
  const history = [{ account: { id: "a" }, day: evictedDay, status: "success", balanceQuota: 1100, timestamp: 0 }]
  const normalized = normalizeQuotaRecords(records, history, "omniai")
  assert.equal(normalized.some((r) => r.day === evictedDay), false, "evicted key must not be revived")
  assert.equal(normalized.length, 180)
  assert.equal(quotaEvidence(normalized.find((r) => r.day === dayOf(180))).kind, "increased")
})

test("eviction tombstones survive a JSON round-trip (restart)", () => {
  const records = fillLedger(181)
  const evictedDay = dayOf(0)
  const history = [{ account: { id: "a" }, day: evictedDay, status: "success", balanceQuota: 1100, timestamp: 0 }]
  const serialized = JSON.parse(JSON.stringify({ quotaRecords: records, quotaEvicted: records.evictedKeys }))
  const normalized = normalizeQuotaRecords(serialized.quotaRecords, history, "omniai", serialized.quotaEvicted)
  assert.equal(normalized.some((r) => r.day === evictedDay), false)
})

test("store persists eviction tombstones so history cannot revive after reopen", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.updateSite("omniai", (s) => {
      s.quotaRecords = fillLedger(181)
      s.history = [{ account: { id: "a" }, day: dayOf(0), status: "success", balanceQuota: 1100, timestamp: 0 }]
    })
    const site = store.read().sites.omniai
    assert.equal(site.quotaRecords.some((r) => r.day === dayOf(0)), false)
    assert.ok(site.quotaEvicted.includes(`omniai:a:${dayOf(0)}`))
    const reopened = createStore(dir)
    assert.equal(reopened.read().sites.omniai.quotaRecords.some((r) => r.day === dayOf(0)), false)
  })
})

// ---- batch 合并落盘 ----

test("batch defers writes and commits once at exit", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    assert.equal(JSON.parse(readFileSync(stateFile(dir), "utf8")).events.length, 0)
    store.batch((api) => {
      api.appendEvent({ type: "one" })
      api.appendEvent({ type: "two" })
      api.updateSite("omniai", (s) => { s.completed.a1 = "2026-12-06" })
      // 批内尚未落盘。
      assert.equal(JSON.parse(readFileSync(stateFile(dir), "utf8")).events.length, 0)
    })
    const after = JSON.parse(readFileSync(stateFile(dir), "utf8"))
    assert.equal(after.events.length, 2)
    assert.equal(after.sites.omniai.completed.a1, "2026-12-06")
  })
})

test("batch rollback on throw leaves disk unchanged", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    const before = readFileSync(stateFile(dir), "utf8")
    assert.throws(() => store.batch((api) => { api.appendEvent({ type: "x" }); throw new Error("boom") }), /boom/)
    assert.equal(readFileSync(stateFile(dir), "utf8"), before)
  })
})

test("batch refuses writes when degraded", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    rmSync(`${stateFile(dir)}.bak`, { force: true })
    writeFileSync(stateFile(dir), "{half json")
    const reopened = createStore(dir)
    assert.throws(() => reopened.batch((api) => api.appendEvent({ type: "x" })), { code: "store_degraded" })
  })
})

test("batch merges credential updates with state in one commit", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    store.batch((api) => {
      api.updateCredential("a1", bearer("rotated"))
      api.appendEvent({ type: "refresh" })
    })
    assert.equal(store.getCredential("a1").value, "rotated")
    assert.ok(store.read().events.some((e) => e.type === "refresh"))
  })
})

// ---- read 缓存与 publicAccounts 预读 ----

test("read cache reuses normalized state and invalidates on external edit", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai" })
    const s1 = store.read()
    const s2 = store.read()
    assert.equal(s1, s2, "unchanged file reuses cached normalized state")
    // 外部改写（尺寸不同）必须失效，即使发生在同一秒。
    writeFileSync(stateFile(dir), JSON.stringify({ version: 2, selectedSiteId: "xingchi" }))
    const s3 = store.read()
    assert.equal(s3.selectedSiteId, "xingchi")
    assert.notEqual(s3, s1)
  })
})

test("publicAccounts accepts a pre-read state and matches the no-arg form", () => {
  withDir((dir) => {
    const store = createStore(dir)
    store.upsertAccount({ id: "a1", siteId: "omniai", credential: bearer("s1") })
    const state = store.read()
    assert.deepEqual(store.publicAccounts(state), store.publicAccounts())
    assert.equal(store.publicAccounts(state)[0].hasSecret, true)
  })
})

test("refresh credentials do not surface access-token expiry as credential expiry", () => {
  withDir((dir) => {
    const store = createStore(dir)
    const past = Date.now() - 60_000
    store.upsertAccount({ id: "r1", siteId: "xingchi", credential: { kind: "refresh", refreshToken: "rt-1", accessToken: "at-1", expiresAt: past } })
    const byId = new Map(store.publicAccounts().map((a) => [a.id, a]))
    assert.equal(byId.get("r1").credentialExpiresAt, null, "refresh token remains valid even when access token expired")
    const saved = JSON.parse(readFileSync(credFile(dir), "utf8")).credentials.r1
    assert.equal(saved.expiresAt, past, "internal access-token expiry is retained for refresh rotation")
  })
})
