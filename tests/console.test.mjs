import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SITES, classify, isPrivateUrl, SERVICE, KEY_HEADER } from "../lib/sites.mjs"
import { createStore, publicAccount } from "../lib/store.mjs"
import { checkAccount, summarize } from "../lib/checkin.mjs"

const anyrouter = SITES.find((s) => s.id === "anyrouter")
const account = { id: "a", secret: "TOKEN", enabled: true, metadata: {} }

test("14 site catalog", () => {
  assert.equal(SITES.length, 14)
  assert.equal(new Set(SITES.map((s) => s.id)).size, 14)
})

test("classify covers real check-in semantics", () => {
  assert.equal(classify(200, { message: "签到成功" }), "success")
  assert.equal(classify(200, { claim_result: 2 }), "already")
  assert.equal(classify(401, {}), "login_required")
  assert.equal(classify(403, { message: "captcha required" }), "verification_required")
  assert.equal(classify(200, { message: "名额已用完" }), "quota_exhausted")
  assert.equal(classify(503, {}), "server_error")
})

test("private endpoints are rejected", () => {
  assert.equal(isPrivateUrl("http://127.0.0.1/x"), true)
  assert.equal(isPrivateUrl("http://169.254.169.254/latest/meta-data/"), true)
  assert.equal(isPrivateUrl("https://anyrouter.top/api/user/checkin"), false)
})

test("store never returns secret in public view", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-store-"))
  try {
    const store = createStore(dir)
    const saved = store.upsertAccount({ id: "a1", siteId: "anyrouter", label: "A", secret: "super-secret" })
    assert.equal(saved.hasSecret, true)
    assert.equal("secret" in saved, false)
    assert.equal("secret" in publicAccount(store.listAccounts()[0]), false)
    assert.ok(readFileSync(join(dir, "aicoding-console.json"), "utf8").includes("super-secret"))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("checkAccount calls site endpoint with bearer token", async () => {
  let seen
  const result = await checkAccount({
    account,
    site: anyrouter,
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return new Response(JSON.stringify({ message: "签到成功" }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  assert.equal(result.outcome, "success")
  assert.match(String(seen.url), /anyrouter\.top\/api\/user\/checkin/)
  assert.equal(seen.init.headers.authorization, "Bearer TOKEN")
})

test("cancelled checkin never reports success", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const result = await checkAccount({
    account,
    site: anyrouter,
    signal: ctrl.signal,
    fetchImpl: async () => { throw new Error("should not be called") },
  })
  assert.equal(result.outcome, "cancelled")
  assert.equal(summarize([result]).outcome, "cancelled")
})

test("console constants", () => {
  assert.equal(SERVICE, "magpie-aicoding-console")
  assert.equal(KEY_HEADER, "x-acb-key")
})
