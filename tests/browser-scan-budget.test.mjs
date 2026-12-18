// Behavior regressions for P0-5 / P0-6 / P1-27 / P1-28 and the P2 parse-robustness batch.
// All fixtures live in system temp dirs; no real browser profile, account data or network is touched.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  readVarint, extractOriginKeys, scanLocalBrowserSessions, scanLocalBrowserSessionsAsync,
  snappyUncompress, parseLogEntries, parseSSTableEntries, crc32c, browserUserDataRoots, SCAN_LIMITS,
} from "../lib/local-browser-accounts.mjs"

const origin = "https://xingchiapi.com"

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

// High-ratio Snappy block: a tiny seed expanded by repeated copy2 ops (3 compressed bytes -> up to 64 output bytes).
function snappyHighRatio(seed, totalLen) {
  const parts = [vint(totalLen), Buffer.from([(seed.length - 1) << 2]), seed]
  let produced = seed.length
  while (produced < totalLen) {
    const len = Math.min(64, totalLen - produced)
    parts.push(Buffer.from([((len - 1) << 2) | 2, seed.length & 0xff, (seed.length >> 8) & 0xff]))
    produced += len
  }
  return Buffer.concat(parts)
}
function craftedSstable({ dataRaw, compression = 1, handles, magic = true }) {
  const trailer = (type) => Buffer.from([type, 0, 0, 0, 0])
  const dataEnd = dataRaw.length + 5
  const meta = tableBlock([])
  const indexOffset = dataEnd + meta.length + 5
  const index = tableBlock(handles.map(([off, size], i) => [Buffer.from(`k${String(i).padStart(4, "0")}`), Buffer.concat([vint(off), vint(size)])]))
  const footer = Buffer.alloc(48)
  Buffer.concat([vint(dataEnd), vint(meta.length), vint(indexOffset), vint(index.length)]).copy(footer)
  if (magic) Buffer.from("57fb808b247547db", "hex").copy(footer, 40)
  return Buffer.concat([dataRaw, trailer(compression), meta, trailer(0), index, trailer(0), footer])
}
function maskCrc(data, type) {
  const c = crc32c(Buffer.concat([data, Buffer.from([type])]))
  return (((c >>> 15) | (c << 17)) + 0xa282ead8) >>> 0
}
async function withFixture(files, fn, profileRel = join("Google", "Chrome", "User Data", "Default")) {
  const root = mkdtempSync(join(tmpdir(), "acb-budget-test-"))
  try {
    const dir = join(root, profileRel, "Local Storage", "leveldb")
    mkdirSync(dir, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
    return await fn(root, dir)
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const ldbRecordSeq = (key, value, seq) => {
  const keyPrefix = storageKey(key)
  const tag = Buffer.alloc(8)
  tag.writeBigUInt64LE((BigInt(seq) << 8n) | 1n)
  const v = encodedValue(value)
  return Buffer.concat([vint(keyPrefix.length + 8), vint(v.length), keyPrefix, tag, v])
}
const logRecordBig = (key, value) => {
  const keyPrefix = storageKey(key)
  const v = encodedValue(value)
  return Buffer.concat([keyPrefix, vint(v.length), v])
}

// --- P0-6: cumulative decompression budget, entry caps, WriteBatch out cap ---

test("crafted sstable with repeated oversized blocks is rejected within a budget", () => {
  const seed = Buffer.alloc(32, 0x41)
  const dataRaw = snappyHighRatio(seed, 1024 * 1024)
  assert.ok(dataRaw.length < 60_000, "fixture must be high-ratio")
  assert.equal(snappyUncompress(dataRaw).length, 1024 * 1024)
  const handles = Array.from({ length: 400 }, () => [0, dataRaw.length])
  const buffer = craftedSstable({ dataRaw, handles })
  const stats = {}
  const started = Date.now()
  const entries = parseSSTableEntries(buffer, { stats, maxDecompressedBytes: 8 * 1024 * 1024 })
  const elapsed = Date.now() - started
  assert.equal(stats.budgetExceeded, true)
  assert.ok(stats.decompressedBytes <= 8 * 1024 * 1024, "cumulative decompression must stop at the budget")
  assert.ok(entries.length < 400, "must not walk every repeated block")
  assert.ok(elapsed < 5000, `budgeted parse must be fast, took ${elapsed}ms`)
  assert.equal(SCAN_LIMITS.maxDecompressedBytesPerFile, 256 * 1024 * 1024)
  assert.equal(SCAN_LIMITS.maxEntriesPerFile, 200_000)
})

test("sstable entry cap truncates and reports stats", () => {
  const entriesIn = Array.from({ length: 12 }, (_, i) => [`auth_token`, 100 + i, `value-${i}`])
  const buffer = sstable(entriesIn)
  const stats = {}
  const entries = parseSSTableEntries(buffer, { stats, maxEntries: 3 })
  assert.equal(entries.length, 3)
  assert.equal(stats.entriesTruncated, true)
})

test("WriteBatch out length is capped even when count claims more", () => {
  const ops = Array.from({ length: 10 }, (_, i) => [`auth_token`, `value-${i}`])
  const stats = {}
  const entries = parseLogEntries(wal(500, ops), { stats, maxEntries: 4 })
  assert.equal(entries.length, 4)
  assert.equal(stats.entriesTruncated, true)
})

test("scan keeps only whitelist hits and copies values so blocks can be released", async () => {
  const buffer = sstable([
    ["auth_token", 300, "synthetic-keep"],
    ["not_whitelisted_key", 301, "synthetic-drop"],
  ])
  const pages = await withFixture({ "0001.ldb": buffer }, (root) =>
    scanLocalBrowserSessions({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")] }))
  assert.equal(pages.length, 1)
  assert.deepEqual(Object.keys(pages[0].values), ["auth_token"])
  assert.equal(pages[0].values.auth_token, "synthetic-keep")
})

// --- P2 parse robustness: footer magic, log CRC, unknown compression, value caps, heuristic order ---

test("sstable footer magic is verified before parsing", () => {
  const good = sstable([["auth_token", 10, "synthetic-access"]])
  // flip the magic
  const bad = Buffer.from(good)
  bad[bad.length - 1] ^= 0xff
  const stats = {}
  assert.deepEqual(parseSSTableEntries(bad, { stats }), [])
  assert.equal(stats.badFooter, 1)
  const statsGood = {}
  assert.equal(parseSSTableEntries(good, { stats: statsGood }).length, 1)
  assert.equal(statsGood.badFooter, undefined)
})

test("log records with a wrong non-zero CRC are dropped and counted", () => {
  const buffer = wal(700, [["auth_token", "synthetic-access"]])
  const corrupted = Buffer.from(buffer)
  corrupted.writeUInt32LE(0xdeadbeef, 0)
  const stats = {}
  assert.deepEqual(parseLogEntries(corrupted, { stats }), [])
  assert.ok(stats.crcBad >= 1)
})

test("log records with a correct masked CRC-32C are accepted and counted", () => {
  const buffer = wal(701, [["auth_token", "synthetic-access"]])
  const signed = Buffer.from(buffer)
  const length = signed.readUInt16LE(4)
  const type = signed[6]
  const data = signed.subarray(7, 7 + length)
  signed.writeUInt32LE(maskCrc(data, type), 0)
  const stats = {}
  const entries = parseLogEntries(signed, { stats })
  assert.equal(entries.length, 1)
  assert.ok(stats.crcChecked >= 1)
  assert.equal(stats.crcBad, undefined)
})

test("zero-CRC synthetic log records stay parseable but are counted as unchecked", () => {
  const stats = {}
  const entries = parseLogEntries(wal(702, [["auth_token", "synthetic-access"]]), { stats })
  assert.equal(entries.length, 1)
  assert.ok(stats.crcUnchecked >= 1)
})

test("unknown compression types are recorded in stats instead of silently skipped", () => {
  const data = tableBlock([[Buffer.concat([storageKey("auth_token"), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])]), encodedValue("synthetic-access")]])
  const buffer = craftedSstable({ dataRaw: data, compression: 2, handles: [[0, data.length]] })
  const stats = {}
  assert.deepEqual(parseSSTableEntries(buffer, { stats }), [])
  assert.equal(stats.unknownCompression, 1)
})

test("log and ldb value length caps are unified at 1MB", () => {
  const big = "b".repeat(300_000)
  const values = extractOriginKeys(logRecordBig("auth_user", big), origin, undefined, "log")
  assert.equal(values.auth_user, big)
  assert.equal(SCAN_LIMITS.maxValueBytes, 1_000_000)
})

test("ldb heuristic prefers the real sequence, not the largest offset (oldest version)", () => {
  // newer seq at the LOWER offset, older seq at the higher offset: offset-max would pick the oldest.
  const buffer = Buffer.concat([
    ldbRecordSeq("auth_token", "synthetic-new-access", 900),
    ldbRecordSeq("auth_token", "synthetic-old-access", 100),
  ])
  assert.deepEqual(extractOriginKeys(buffer, origin, undefined, "ldb"), { auth_token: "synthetic-new-access" })
})

test("ldb heuristic ties on sequence keep the later offset (synthetic compat)", () => {
  const buffer = Buffer.concat([
    ldbRecordSeq("auth_token", "first", 0),
    ldbRecordSeq("auth_token", "second", 0),
  ])
  assert.deepEqual(extractOriginKeys(buffer, origin, undefined, "ldb"), { auth_token: "second" })
})

// --- P1-27: read failures classified into busy / permission / missing ---

test("locked, permission-denied and missing files are classified in stats", () => {
  withFixture({
    "0001.ldb": sstable([["auth_token", 10, "synthetic-access"]]),
    "0002.ldb": sstable([["auth_token", 11, "synthetic-access-two"]]),
    "0003.log": wal(12, [["auth_token", "synthetic-access-three"]]),
  }, (root, dir) => {
    const real = { readFileSync, readdirSync, statSync, existsSync }
    const fs = {
      ...real,
      readFileSync(file) {
        const name = String(file).split(/[\\/]/).pop()
        if (name === "0001.ldb") throw Object.assign(new Error("busy"), { code: "EBUSY" })
        if (name === "0002.ldb") throw Object.assign(new Error("denied"), { code: "EACCES" })
        if (name === "0003.log") throw Object.assign(new Error("gone"), { code: "ENOENT" })
        return real.readFileSync(file)
      },
    }
    const pages = scanLocalBrowserSessions({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")], fs })
    assert.deepEqual(pages, [])
    assert.equal(pages.stats.busy, 1)
    assert.equal(pages.stats.permission, 1)
    assert.equal(pages.stats.missing, 1)
    assert.equal(pages.stats.locked, 2)
  })
})

// --- P1-28: platform roots and widened profile discovery ---

test("darwin and linux roots never use AppData and align with browser-launch paths", () => {
  const darwin = browserUserDataRoots({ HOME: "/home/test" }, "", "darwin")
  assert.ok(darwin.some((r) => r.endsWith(join("Library", "Application Support", "Google", "Chrome"))))
  assert.ok(darwin.some((r) => r.endsWith(join("Library", "Application Support", "Google", "Chrome Canary"))))
  assert.ok(darwin.some((r) => r.endsWith(join("Library", "Application Support", "BraveSoftware", "Brave-Browser"))))
  assert.ok(darwin.every((r) => !r.includes("AppData")))
  const linux = browserUserDataRoots({ HOME: "/home/test" }, "", "linux")
  assert.ok(linux.some((r) => r.endsWith(join(".config", "google-chrome"))))
  assert.ok(linux.some((r) => r.endsWith(join(".config", "google-chrome-beta"))))
  assert.ok(linux.some((r) => r.endsWith(join(".config", "vivaldi"))))
  assert.ok(linux.every((r) => !r.includes("AppData")))
  const win = browserUserDataRoots({ LOCALAPPDATA: "X:\\Local" }, "", "win32")
  for (const rel of [join("Google", "Chrome SxS", "User Data"), join("Google", "Chrome Beta", "User Data"), join("Google", "Chrome Dev", "User Data"), join("BraveSoftware", "Brave-Browser", "User Data"), join("Vivaldi", "User Data")]) {
    assert.ok(win.some((r) => r.endsWith(rel)), `win roots must include ${rel}`)
  }
})

test("profile discovery accepts non-standard profile dirs that contain leveldb", () => {
  const root = mkdtempSync(join(tmpdir(), "acb-profile-test-"))
  try {
    for (const profile of ["Default", "WorkProfile"]) {
      const dir = join(root, "User Data", profile, "Local Storage", "leveldb")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "0001.ldb"), sstable([["auth_token", 10, `synthetic-${profile}`]]))
    }
    mkdirSync(join(root, "User Data", "Crashpad"), { recursive: true })
    const pages = scanLocalBrowserSessions({ origins: [origin], roots: [join(root, "User Data")] })
    assert.equal(pages.stats.profiles, 2)
    assert.equal(pages.length, 2)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("browser label follows the root family (Brave / Vivaldi / Edge / Canary)", async () => {
  for (const [rel, label] of [
    [join("BraveSoftware", "Brave-Browser", "User Data"), "Brave"],
    [join("Vivaldi", "User Data"), "Vivaldi"],
    [join("Microsoft", "Edge", "User Data"), "Edge"],
    [join("Google", "Chrome SxS", "User Data"), "Chrome Canary"],
  ]) {
    await withFixture({ "0001.ldb": sstable([["auth_token", 10, "synthetic-access"]]) }, (root) => {
      const pages = scanLocalBrowserSessions({ origins: [origin], roots: [join(root, rel)] })
      assert.equal(pages[0].source.browser, label)
    }, join(rel, "Default"))
  }
})

// --- P0-5: deadline, byte budget, worker off-main-thread, abort terminates ---

test("sync core stops at its deadline and reports partial stats", () => {
  withFixture({ "0001.ldb": sstable([["auth_token", 10, "synthetic-access"]]) }, (root) => {
    const pages = scanLocalBrowserSessions({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")], deadline: Date.now() - 1 })
    assert.deepEqual(pages, [])
    assert.equal(pages.stats.deadlineHit, true)
    assert.equal(pages.stats.files, 0)
  })
})

test("sync core stops at the total read-byte budget", () => {
  const file = sstable([["auth_token", 10, "synthetic-access"]])
  withFixture({ "0001.ldb": file, "0002.ldb": file, "0003.ldb": file }, (root) => {
    const pages = scanLocalBrowserSessions({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")], maxTotalBytes: file.length + 10 })
    assert.equal(pages.stats.byteBudgetHit, true)
    assert.equal(pages.stats.files, 1)
    assert.equal(pages[0].values.auth_token, "synthetic-access")
  })
})

test("injected fs keeps the synchronous test path (no worker required)", async () => {
  let reads = 0
  const fs = { readFileSync: (f) => { reads++; return readFileSync(f) }, readdirSync, statSync, existsSync }
  await withFixture({ "0001.ldb": sstable([["auth_token", 10, "synthetic-access"]]) }, async (root) => {
    const pages = await scanLocalBrowserSessionsAsync({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")], fs })
    assert.equal(pages[0].values.auth_token, "synthetic-access")
    assert.ok(reads >= 1)
  })
})

test("worker scan keeps the main event loop alive (heartbeat) and returns real results", async () => {
  const root = mkdtempSync(join(tmpdir(), "acb-heartbeat-"))
  try {
    const dir = join(root, "User Data", "Default", "Local Storage", "leveldb")
    mkdirSync(dir, { recursive: true })
    const big = "h".repeat(400_000)
    for (let i = 1; i <= 30; i++) {
      writeFileSync(join(dir, `${String(i).padStart(4, "0")}.ldb`), sstable([["auth_token", 100 + i, big]]))
    }
    let ticks = 0
    let maxGap = 0
    let last = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
      ticks++
    }, 5)
    const pages = await scanLocalBrowserSessionsAsync({ origins: [origin], roots: [join(root, "User Data")] })
    clearInterval(timer)
    assert.equal(pages.length, 1)
    assert.equal(pages[0].values.auth_token, big)
    assert.ok(ticks >= 3, `event loop must keep ticking during the scan, got ${ticks} ticks`)
    assert.ok(maxGap < 500, `main thread must not freeze, max gap ${maxGap}ms`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("worker scan past its deadline returns partial results with deadlineHit", async () => {
  await withFixture({ "0001.ldb": sstable([["auth_token", 10, "synthetic-access"]]) }, async (root) => {
    const pages = await scanLocalBrowserSessionsAsync({ origins: [origin], roots: [join(root, "Google", "Chrome", "User Data")], deadlineMs: 1 })
    assert.deepEqual(pages, [])
    assert.equal(pages.stats.deadlineHit, true)
  })
})

test("aborting a worker scan terminates the worker and rejects with cancelled", async () => {
  const root = mkdtempSync(join(tmpdir(), "acb-abort-"))
  try {
    const dir = join(root, "User Data", "Default", "Local Storage", "leveldb")
    mkdirSync(dir, { recursive: true })
    const big = "a".repeat(400_000)
    for (let i = 1; i <= 30; i++) writeFileSync(join(dir, `${String(i).padStart(4, "0")}.ldb`), sstable([["auth_token", 100 + i, big]]))
    const controller = new AbortController()
    const started = Date.now()
    const pending = scanLocalBrowserSessionsAsync({ origins: [origin], roots: [join(root, "User Data")], signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(pending, { code: "cancelled" })
    assert.ok(Date.now() - started < 5000, "abort must stop the work promptly")
    // a follow-up scan still works: no leaked worker state
    const pages = await scanLocalBrowserSessionsAsync({ origins: [origin], roots: [join(root, "User Data")] })
    assert.equal(pages.length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("varint reader stays bounded (regression guard)", () => {
  assert.deepEqual(readVarint(Buffer.from([0x81, 0x03]), 0), { value: 1 + 3 * 128, next: 2 })
})
