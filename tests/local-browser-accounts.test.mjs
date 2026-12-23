import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readVarint, decodeLocalStorageValue, extractOriginKeys, scanLocalBrowserSessions, snappyUncompress, parseLogEntries, parseSSTableEntries, crc32c } from "../lib/local-browser-accounts.mjs"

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

test("snappy compressed blocks are decoded (literal + copy)", () => {
  // 未压缩长度 10；字面量 "hello"；类型2复制回引 5 字节偏移 5 → "hellohello"
  const compressed = Buffer.from([10, 0x10, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x12, 0x05, 0x00])
  assert.equal(snappyUncompress(compressed).toString("utf8"), "hellohello")
})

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

// 真实二进制格式的合成样例；只创建临时 profile，不读取用户浏览器或网络。
function vint(value) {
  const out = []
  do {
    const byte = value % 128
    value = Math.floor(value / 128)
    out.push(byte | (value ? 128 : 0))
  } while (value)
  return Buffer.from(out)
}
const u32 = (n) => { const out = Buffer.alloc(4); out.writeUInt32LE(n); return out }
const storageKey = (key) => Buffer.from(`_${origin}\x00\x01${key}`)
const encodedValue = (value) => Buffer.isBuffer(value) ? value : Buffer.from(`\x01${value}`)
function writeBatch(sequence, operations) {
  const header = Buffer.alloc(12)
  header.writeBigUInt64LE(BigInt(sequence))
  header.writeUInt32LE(operations.length, 8)
  return Buffer.concat([header, ...operations.map(([key, value]) => {
    const k = storageKey(key)
    if (value === null) return Buffer.concat([Buffer.from([0]), vint(k.length), k])
    const v = encodedValue(value)
    return Buffer.concat([Buffer.from([1]), vint(k.length), k, vint(v.length), v])
  })])
}
function wal(sequence, operations) {
  const batch = writeBatch(sequence, operations)
  const fragments = []
  let pos = 0
  while (pos < batch.length) {
    const length = Math.min(32768 - 7, batch.length - pos)
    const header = Buffer.alloc(7)
    header.writeUInt16LE(length, 4)
    const first = pos === 0, last = pos + length === batch.length
    header[6] = first ? (last ? 1 : 2) : (last ? 4 : 3)
    fragments.push(header, batch.subarray(pos, pos + length))
    pos += length
  }
  return Buffer.concat(fragments)
}
function tableBlock(entries) {
  const chunks = [], restarts = []
  let offset = 0, previous = Buffer.alloc(0)
  for (const [key, value] of entries) {
    let shared = 0
    if (chunks.length % 2 === 0) restarts.push(offset)
    else while (shared < previous.length && shared < key.length && previous[shared] === key[shared]) shared++
    const entry = Buffer.concat([vint(shared), vint(key.length - shared), vint(value.length), key.subarray(shared), value])
    chunks.push(entry)
    offset += entry.length
    previous = key
  }
  if (!restarts.length) restarts.push(0)
  return Buffer.concat([...chunks, ...restarts.map(u32), u32(restarts.length)])
}
function snappyLiteral(raw) {
  let length = raw.length - 1
  if (length < 60) return Buffer.concat([vint(raw.length), Buffer.from([length << 2]), raw])
  const bytes = []
  do { bytes.push(length % 256); length = Math.floor(length / 256) } while (length)
  return Buffer.concat([vint(raw.length), Buffer.from([(59 + bytes.length) << 2, ...bytes]), raw])
}
function sstable(entries, compressed = false) {
  const data = tableBlock(entries.map(([key, seq, value]) => {
    const tag = Buffer.alloc(8)
    tag.writeBigUInt64LE((BigInt(seq) << 8n) | (value === null ? 0n : 1n))
    return [Buffer.concat([storageKey(key), tag]), value === null ? Buffer.alloc(0) : encodedValue(value)]
  }))
  const raw = compressed ? snappyLiteral(data) : data
  const trailer = (type) => Buffer.from([type, 0, 0, 0, 0])
  const dataEnd = raw.length + 5
  const meta = tableBlock([])
  const indexOffset = dataEnd + meta.length + 5
  const index = tableBlock([[Buffer.from("z"), Buffer.concat([vint(0), vint(raw.length)])]])
  const footer = Buffer.alloc(48)
  Buffer.concat([vint(dataEnd), vint(meta.length), vint(indexOffset), vint(index.length)]).copy(footer)
  Buffer.from("57fb808b247547db", "hex").copy(footer, 40)
  return Buffer.concat([raw, trailer(compressed ? 1 : 0), meta, trailer(0), index, trailer(0), footer])
}
function scanFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "acb-leveldb-order-"))
  try {
    const dir = join(root, "Google", "Chrome", "User Data", "Default", "Local Storage", "leveldb")
    mkdirSync(dir, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
    return scanLocalBrowserSessions({ origins: [origin], env: { LOCALAPPDATA: root } })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test("real WriteBatch preserves safe 53-bit sequence and per-operation increments", () => {
  const seq = 2 ** 40 + 11
  const entries = parseLogEntries(wal(seq, [["auth_token", "synthetic-access"], ["refresh_token", null]]))
  assert.deepEqual(entries.map(({ seq, type }) => ({ seq, type })), [{ seq, type: 1 }, { seq: seq + 1, type: 0 }])
  assert.equal(entries[0].value.toString(), "\x01synthetic-access")
})

test("fragmented WriteBatch is reassembled across FIRST/MIDDLE/LAST frames", () => {
  const large = "a".repeat(70_000)
  const entries = parseLogEntries(wal(91, [["auth_user", large], ["auth_token", "synthetic-access"]]))
  assert.equal(entries.length, 2)
  assert.equal(entries[0].value.toString(), `\x01${large}`)
  assert.deepEqual(entries.map((entry) => entry.seq), [91, 92])
})

test("Chrome-style type-first masked CRC-32C is accepted, not dropped as corrupt", () => {
  const buffer = wal(911, [["auth_token", "synthetic-access"]])
  const length = buffer.readUInt16LE(4)
  const type = buffer[6]
  const data = buffer.subarray(7, 7 + length)
  const c = crc32c(Buffer.concat([Buffer.from([type]), data]))
  buffer.writeUInt32LE((((c >>> 15) | (c << 17)) + 0xa282ead8) >>> 0, 0)
  const stats = {}
  const entries = parseLogEntries(buffer, { stats })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].value.toString(), "\x01synthetic-access")
  assert.ok(stats.crcChecked >= 1)
  assert.equal(stats.crcBad, undefined)
})

test("real Snappy SSTable decodes prefix keys and the full internal sequence tag", () => {
  const entries = parseSSTableEntries(sstable([
    ["auth_token", 2 ** 40 + 7, "synthetic-new"],
    ["auth_token", 99, "synthetic-old"],
    ["refresh_token", 101, null],
  ], true))
  assert.deepEqual(entries.map(({ seq, type }) => ({ seq, type })), [
    { seq: 2 ** 40 + 7, type: 1 }, { seq: 99, type: 1 }, { seq: 101, type: 0 },
  ])
  assert.equal(entries[1].key.toString(), storageKey("auth_token").toString())
})

test("newest sequence wins within a newest-first SSTable, not the last visited version", () => {
  const pages = scanFixture({ "0001.ldb": sstable([
    ["auth_token", 200, "synthetic-new-access"], ["auth_token", 100, "synthetic-old-access"],
  ]) })
  assert.equal(pages[0].values.auth_token, "synthetic-new-access")
})

test("sequence outranks newer compaction filenames and stale log priority", () => {
  const pages = scanFixture({
    "0001.ldb": sstable([["auth_token", 300, "synthetic-new-access"]]),
    "9999.ldb": sstable([["auth_token", 200, "synthetic-old-access"]]),
    "9998.log": wal(100, [["auth_token", "synthetic-stale-log"]]),
  })
  assert.equal(pages[0].values.auth_token, "synthetic-new-access")
})

for (const [name, latest] of [
  ["log deletion", wal(200, [["auth_token", null]])],
  ["log empty string", wal(200, [["auth_token", ""]])],
  ["log empty bytes", wal(200, [["auth_token", Buffer.alloc(0)]])],
  ["table deletion", sstable([["auth_token", 200, null]])],
  ["table empty string", sstable([["auth_token", 200, ""]])],
]) {
  test(`${name} suppresses older table and heuristic credentials`, () => {
    const pages = scanFixture({
      "0001.ldb": sstable([["auth_token", 100, "synthetic-old-access"]]),
      [`0002.${name.startsWith("log") ? "log" : "ldb"}`]: latest,
      "9999.log": logRecord(origin, "auth_token", "synthetic-fallback-access"),
    })
    assert.deepEqual(pages, [])
  })
}

test("a tombstone in a newest-first SSTable is not resurrected by its older value", () => {
  assert.deepEqual(scanFixture({ "0001.ldb": sstable([
    ["auth_token", 200, null], ["auth_token", 100, "synthetic-old-access"],
  ]) }), [])
})

test("real entry outranks heuristic data even when the heuristic file rank is higher", () => {
  const pages = scanFixture({
    "0001.ldb": sstable([["auth_token", 1, "synthetic-real-access"]]),
    "9999.log": logRecord(origin, "auth_token", "synthetic-fallback-access"),
  })
  assert.equal(pages[0].values.auth_token, "synthetic-real-access")
})
