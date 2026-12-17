import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readVarint, decodeLocalStorageValue, extractOriginKeys, scanLocalBrowserSessions } from "../lib/local-browser-accounts.mjs"

const origin = "https://xingchiapi.com"
const logRecord = (origin, key, value) => {
  const keyPrefix = Buffer.from(`_${origin}\x00\x01${key}`, "utf8")
  const valueBytes = Buffer.from(`\x01${value}`, "utf8")
  const length = valueBytes.length
  const varint = length < 128 ? Buffer.from([length]) : Buffer.from([0x80 | (length & 0x7f), Math.floor(length / 128)])
  return Buffer.concat([keyPrefix, varint, valueBytes])
}
const ldbRecord = (origin, key, value) => {
  const keyPrefix = Buffer.from(`_${origin}\x00\x01${key}`, "utf8")
  const internal = keyPrefix.length + 8
  const valueBytes = Buffer.from(`\x01${value}`, "utf8")
  const keyLen = Buffer.from([internal < 128 ? internal : [0x80 | (internal & 0x7f), Math.floor(internal / 128)]])
  const len = valueBytes.length
  const valueLen = Buffer.from([len < 128 ? len : [0x80 | (len & 0x7f), Math.floor(len / 128)]])
  return Buffer.concat([keyLen, valueLen, keyPrefix, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]), valueBytes])
}

test("varint and local storage value decoding stay bounded", () => {
  assert.deepEqual(readVarint(Buffer.from([0x81, 0x03]), 0), { value: 1 + 3 * 128, next: 2 })
  assert.equal(decodeLocalStorageValue(Buffer.from([1, 97, 98]), 0, 3), "ab")
  assert.equal(decodeLocalStorageValue(Buffer.from([0, 0x61, 0, 0x62, 0]), 0, 5), "ab")
  assert.equal(decodeLocalStorageValue(Buffer.from([1, 97]), 0, 3), null)
})

test("log records are parsed with the immediate value length", () => {
  const buffer = Buffer.concat([
    logRecord(origin, "auth_token", "access-token-value"),
    logRecord(origin, "auth_user", JSON.stringify({ id: 42, email: "a@b.com" })),
  ])
  assert.deepEqual(extractOriginKeys(buffer, origin, undefined, "log"), {
    auth_token: "access-token-value",
    auth_user: JSON.stringify({ id: 42, email: "a@b.com" }),
  })
})

test("ldb records use the internal key length and keep the latest value", () => {
  const buffer = Buffer.concat([
    ldbRecord(origin, "refresh_token", "rt-first"),
    ldbRecord(origin, "refresh_token", "rt-second"),
  ])
  assert.deepEqual(extractOriginKeys(buffer, origin, undefined, "ldb"), { refresh_token: "rt-second" })
})

test("scanLocalBrowserSessions merges profiles and reports only supported origins", () => {
  const root = mkdtempSync(join(tmpdir(), "acb-local-test-"))
  try {
    const leveldb = join(root, "Google", "Chrome", "User Data", "Default", "Local Storage", "leveldb")
    mkdirSync(leveldb, { recursive: true })
    writeFileSync(join(leveldb, "0001.ldb"), Buffer.concat([ldbRecord(origin, "auth_token", "access-token-value"), ldbRecord(origin, "auth_user", JSON.stringify({ id: 42 }))]))
    writeFileSync(join(leveldb, "0002.log"), logRecord(origin, "refresh_token", "rt-refresh"))
    const pages = scanLocalBrowserSessions({ origins: [origin], env: { LOCALAPPDATA: root } })
    assert.equal(pages.length, 1)
    assert.deepEqual(Object.keys(pages[0].values).sort(), ["auth_token", "auth_user", "refresh_token"])
    assert.equal(pages[0].source.browser, "Chrome")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
