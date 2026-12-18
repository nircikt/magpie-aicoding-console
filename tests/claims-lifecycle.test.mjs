// claims 生命周期行为级回归：phase（pre-fetch/posted）、markPosted、仅 pre-fetch 可 reset/release、
// 损坏记录可复位并留 .corrupt 备份、list 查询、7 天 success/unknown 清理、1 小时 tmp 清扫。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { createMemoryClaims, createFileClaims } from "../lib/claims.mjs"

const fileOf = (dir, key) => join(dir, `${createHash("sha256").update(String(key)).digest("hex")}.json`)
const OLD = new Date(Date.now() - 8 * 86_400_000).toISOString()

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "acb-claims-life-"))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

// ---- phase 与 markPosted ----

test("claim defaults to pre-fetch and markPosted transitions to posted (memory)", () => {
  const claims = createMemoryClaims()
  const key = "omniai:a:2026-12-06"
  assert.equal(claims.claim(key).existing.phase, "pre-fetch")
  assert.equal(claims.get(key).phase, "pre-fetch")
  assert.equal(claims.markPosted(key).phase, "posted")
  assert.equal(claims.get(key).phase, "posted")
  assert.equal(claims.markPosted("missing"), null)
})

test("claim defaults to pre-fetch and markPosted persists across instances (file)", () => {
  withDir((dir) => {
    const a = createFileClaims(dir)
    const key = "omniai:a:2026-12-06"
    assert.equal(a.claim(key).existing.phase, "pre-fetch")
    const b = createFileClaims(dir)
    assert.equal(b.markPosted(key).phase, "posted")
    assert.equal(a.get(key).phase, "posted")
    assert.equal(b.markPosted("missing"), null)
  })
})

test("claim accepts an explicit posted phase and normalizes unknown phase", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    assert.equal(claims.claim("k1", { phase: "posted" }).existing.phase, "posted")
    writeFileSync(fileOf(dir, "k2"), JSON.stringify({ key: "k2", status: "pending", phase: "weird" }))
    assert.equal(claims.get("k2").phase, "unknown")
  })
})

// ---- reset 仅 pre-fetch ----

test("reset only releases pre-fetch pending; posted/success/unknown-phase are refused (file)", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    claims.claim("pre", { siteId: "omniai" })
    claims.claim("posted"); claims.markPosted("posted")
    claims.claim("done"); claims.finish("done", "success")
    writeFileSync(fileOf(dir, "weird"), JSON.stringify({ key: "weird", status: "pending", phase: "weird" }))
    assert.equal(claims.reset("posted"), false)
    assert.equal(claims.get("posted").status, "pending")
    assert.equal(claims.reset("done"), false)
    assert.equal(claims.reset("weird"), false)
    assert.equal(claims.reset("missing"), false)
    assert.equal(claims.reset("pre"), true)
    assert.equal(claims.get("pre"), null)
    assert.equal(claims.claim("pre").claimed, true)
  })
})

test("reset only releases pre-fetch pending (memory)", () => {
  const claims = createMemoryClaims()
  claims.claim("pre")
  claims.claim("posted"); claims.markPosted("posted")
  claims.claim("done"); claims.finish("done", "success")
  assert.equal(claims.reset("posted"), false)
  assert.equal(claims.reset("done"), false)
  assert.equal(claims.reset("missing"), false)
  assert.equal(claims.reset("pre"), true)
  assert.equal(claims.get("pre"), null)
})

// ---- release 重读确认 ----

test("release re-reads and refuses posted or finished records (file)", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    claims.claim("posted"); claims.markPosted("posted")
    claims.claim("done"); claims.finish("done", "success")
    claims.claim("pre")
    assert.equal(claims.release("posted"), false)
    assert.equal(claims.get("posted").phase, "posted")
    assert.equal(claims.release("done"), false)
    assert.equal(claims.get("done").status, "success")
    assert.equal(claims.release("pre"), true)
    assert.equal(claims.get("pre"), null)
  })
})

test("release refuses posted records (memory)", () => {
  const claims = createMemoryClaims()
  claims.claim("posted"); claims.markPosted("posted")
  assert.equal(claims.release("posted"), false)
  assert.equal(claims.get("posted").phase, "posted")
  claims.claim("pre")
  assert.equal(claims.release("pre"), true)
})

// ---- 损坏记录可复位 + .corrupt 备份 ----

test("corrupted claim stays blocked but reset recovers it with a .corrupt backup", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    const key = "chatflows:y:2026-12-06"
    claims.claim(key)
    const file = fileOf(dir, key)
    writeFileSync(file, "{corrupted bytes")
    const blocked = claims.claim(key)
    assert.equal(blocked.claimed, false)
    assert.equal(blocked.existing.status, "unknown")
    assert.equal(blocked.existing.corrupted, true)
    // 损坏记录不再永久阻止重提：reset 复位并保留原文备份。
    assert.equal(claims.reset(key), true)
    assert.equal(existsSync(file), false)
    assert.equal(readFileSync(`${file}.corrupt`, "utf8"), "{corrupted bytes")
    assert.equal(claims.claim(key).claimed, true)
  })
})

// ---- list 查询 ----

test("list returns every current record (file and memory)", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    claims.claim("k1", { siteId: "omniai" })
    claims.claim("k2"); claims.finish("k2", "success")
    const list = claims.list()
    assert.equal(list.length, 2)
    assert.deepEqual(list.map((r) => r.status).sort(), ["pending", "success"])
  })
  const mem = createMemoryClaims()
  mem.claim("m1"); mem.claim("m2"); mem.finish("m2", "unknown")
  assert.equal(mem.list().length, 2)
  mem.clear()
  assert.equal(mem.list().length, 0)
})

// ---- 7 天清理与 tmp 清扫 ----

test("startup cleans success/unknown older than 7 days but keeps pending, fresh and corrupted", () => {
  withDir((dir) => {
    const write = (key, status, at) => writeFileSync(fileOf(dir, key), JSON.stringify({ key, status, at, updatedAt: at, phase: "pre-fetch" }))
    write("old-success", "success", OLD)
    write("old-unknown", "unknown", OLD)
    write("old-pending", "pending", OLD)
    write("fresh-success", "success", new Date().toISOString())
    writeFileSync(fileOf(dir, "old-corrupt"), "{bad")
    createFileClaims(dir)
    assert.equal(existsSync(fileOf(dir, "old-success")), false)
    assert.equal(existsSync(fileOf(dir, "old-unknown")), false)
    assert.equal(existsSync(fileOf(dir, "old-pending")), true, "pending must not be auto-deleted")
    assert.equal(existsSync(fileOf(dir, "fresh-success")), true)
    assert.equal(existsSync(fileOf(dir, "old-corrupt")), true, "corrupted kept for explicit reset")
  })
})

test("startup sweeps claim tmp older than one hour but keeps fresh tmp", () => {
  withDir((dir) => {
    const old = join(dir, "x.1.tmp")
    const fresh = join(dir, "x.2.tmp")
    writeFileSync(old, "{}"); writeFileSync(fresh, "{}")
    const past = new Date(Date.now() - 2 * 3_600_000)
    utimesSync(old, past, past)
    createFileClaims(dir)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(fresh), true)
  })
})

test("finish preserves phase and a posted claim cannot be reset after success", () => {
  withDir((dir) => {
    const claims = createFileClaims(dir)
    claims.claim("k"); claims.markPosted("k")
    claims.finish("k", "success", { outcome: "success" })
    assert.equal(claims.get("k").phase, "posted")
    assert.equal(claims.reset("k"), false)
    assert.equal(claims.release("k"), false)
  })
})