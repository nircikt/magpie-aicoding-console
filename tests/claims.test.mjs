import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMemoryClaims, createFileClaims } from "../lib/claims.mjs"

test("memory claims dedupe pending/success and release deterministic failures", () => {
  const claims = createMemoryClaims()
  const key = "anyrouter:a:2026-12-06"
  assert.equal(claims.claim(key).claimed, true)
  assert.equal(claims.claim(key).claimed, false)
  assert.equal(claims.claim(key).existing.status, "pending")
  claims.finish(key, "success")
  assert.equal(claims.claim(key).claimed, false)
  assert.equal(claims.claim(key).existing.status, "success")
  const key2 = "anyrouter:b:2026-12-06"
  claims.claim(key2)
  claims.release(key2)
  assert.equal(claims.claim(key2).claimed, true)
  claims.finish(key, "unknown")
  assert.equal(claims.get(key).status, "unknown")
})

test("file claims persist across instances and block pending/success/unknown", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-claims-"))
  try {
    const key = "omniai:x:2026-12-06"
    const first = createFileClaims(dir)
    assert.equal(first.claim(key, { siteId: "omniai" }).claimed, true)
    const second = createFileClaims(dir)
    assert.equal(second.claim(key).claimed, false)
    assert.equal(second.claim(key).existing.status, "pending")
    second.finish(key, "success", { outcome: "success" })
    const third = createFileClaims(dir)
    assert.equal(third.claim(key).claimed, false)
    assert.equal(third.claim(key).existing.status, "success")
    assert.equal(third.get(key).outcome, "success")
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".json")).length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("file claims treat corrupted records as blocked unknown, never re-claim", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-claims-corrupt-"))
  try {
    const key = "chatflows:y:2026-12-06"
    const claims = createFileClaims(dir)
    claims.claim(key)
    const file = readdirSync(dir).find((f) => f.endsWith(".json"))
    writeFileSync(join(dir, file), "{not json")
    const again = createFileClaims(dir)
    const res = again.claim(key)
    assert.equal(res.claimed, false)
    assert.equal(res.existing.status, "unknown")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("file claims release only pending records", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-claims-release-"))
  try {
    const claims = createFileClaims(dir)
    claims.claim("s:a:2026-12-06")
    claims.finish("s:a:2026-12-06", "success")
    claims.release("s:a:2026-12-06")
    assert.equal(claims.get("s:a:2026-12-06").status, "success")
    claims.claim("s:b:2026-12-06")
    claims.release("s:b:2026-12-06")
    assert.equal(claims.get("s:b:2026-12-06"), null)
    assert.equal(claims.claim("s:b:2026-12-06").claimed, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
