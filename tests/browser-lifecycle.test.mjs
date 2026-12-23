// Behavior regressions for P1-29..P1-34 and the P2 lifecycle / coverage batch.
// Launch uses mock spawn + mock fetch only: the user's real Chrome is never started or killed.
// CDP fixtures use fake sockets; takeover/shortcut/host fixtures live in system temp dirs.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, utimesSync, readFileSync } from "node:fs"
import { writeFile, rm, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  launchDebugBrowser, takeoverChromeProfile, profileHasLoginState, buildShortcutScript, createShortcut,
  DEBUG_ENDPOINT, LAUNCH_URLS,
} from "../lib/browser-launch.mjs"
import { createBrowserAccountsAdapter, defaultReadPages } from "../lib/browser-accounts.mjs"
import { createHostAccountsAdapter } from "../lib/host-accounts.mjs"

const tokenFor = (n) => `fixture-access-token-${n}-abcdefghijklmnop`
const omniai = (values) => ({ url: "https://sub.omniai.cc/dashboard", origin: "https://sub.omniai.cc", values })
const xingchi = (values) => ({ url: "https://xingchiapi.com/dashboard", origin: "https://xingchiapi.com", values })

function memoryStore(seed = []) {
  const accounts = seed.map((a) => structuredClone(a))
  const credentials = Object.create(null)
  let upserts = 0
  return {
    accounts, credentials,
    upsertCount: () => upserts,
    listAccounts: () => accounts.map((a) => structuredClone(a)),
    hasCredential: (id) => Boolean(credentials[id]),
    getCredential: (id) => credentials[id] ?? null,
    upsertAccount(account) {
      upserts++
      const idx = accounts.findIndex((a) => a.id === account.id)
      const saved = structuredClone(account)
      delete saved.credential
      if (idx >= 0) accounts[idx] = saved
      else accounts.push(saved)
      if (account.credential) credentials[account.id] = structuredClone(account.credential)
      return structuredClone(saved)
    },
  }
}

class TraceSocket {
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closeCount = 0
    this.sent = []
    TraceSocket.instances.push(this)
    if (TraceSocket.openDelay === 0) queueMicrotask(() => this.emit("open"))
    else setTimeout(() => this.emit("open"), TraceSocket.openDelay)
  }
  addEventListener(type, fn) { const arr = this.listeners.get(type) ?? []; arr.push(fn); this.listeners.set(type, arr) }
  removeEventListener(type, fn) { const arr = this.listeners.get(type) ?? []; const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
  emit(type, event) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event) }
  send(raw) { this.sent.push(JSON.parse(raw)); TraceSocket.behavior?.(this) }
  close() { this.closeCount++ }
}
TraceSocket.instances = []
TraceSocket.behavior = null
TraceSocket.openDelay = 0
function resetSockets(behavior, openDelay = 0) {
  TraceSocket.instances = []
  TraceSocket.behavior = behavior
  TraceSocket.openDelay = openDelay
}
const respond = (sock) => {
  const n = sock.url.split("/").pop()
  const request = sock.sent[sock.sent.length - 1]
  const payload = request?.method === "Network.getCookies"
    ? { data: JSON.stringify({ id: request.id, result: { cookies: [] } }) }
    : { data: JSON.stringify({ id: request?.id ?? 1, result: { result: { value: { origin: "https://sub.omniai.cc", values: { auth_token: tokenFor(n), auth_user: JSON.stringify({ id: Number(n) || 1 }) } } } } }) }
  queueMicrotask(() => sock.emit("message", payload))
}
const pageList = (count, port = 9222) => Array.from({ length: count }, (_, i) => ({
  type: "page", url: "https://sub.omniai.cc/dashboard", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${i + 1}`,
}))
const listFetch = (list) => async () => ({ status: 200, json: async () => list })

// --- P1-29: launch verifies the debug port before reporting ok ---

test("launch resolves ok only after /json/version confirms the port (mock spawn + fetch)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-verify-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  let spawned = false
  const fakeSpawn = (exe, args, options) => {
    calls.push({ exe, args, options })
    spawned = true
    return { on() {}, unref() {} }
  }
  const result = await launchDebugBrowser({
    configDir: dir, spawnImpl: fakeSpawn, createShortcutImpl: async () => null, pollIntervalMs: 10,
    fetchImpl: async () => {
      if (!spawned) throw new Error("refused-before-spawn")
      return { status: 200, json: async () => ({ Browser: "Chrome/120.0", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/fixture" }) }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.verified, true)
  assert.equal(result.endpoint, DEBUG_ENDPOINT)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args.includes("--remote-debugging-port=9222"))
  for (const url of LAUNCH_URLS) assert.ok(calls[0].args.includes(url))
  assert.equal(calls[0].options.detached, true)
})

test("launch surfaces spawn errors instead of swallowing them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-spawnerr-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let child
  const fakeSpawn = () => {
    child = { on(event, fn) { this.handler = fn }, unref() {} }
    setTimeout(() => child.handler?.(new Error("ENOENT fake-spawn-failure")), 5)
    return child
  }
  await assert.rejects(launchDebugBrowser({
    configDir: dir, spawnImpl: fakeSpawn, createShortcutImpl: async () => null,
    fetchImpl: async () => { throw new Error("refused") }, verifyTimeoutMs: 3000, pollIntervalMs: 10,
  }), (error) => {
    assert.equal(error.code, "spawn_error")
    assert.equal(error.status, 500)
    assert.ok(error.message.includes("启动调试浏览器失败"))
    assert.ok(error.message.includes("ENOENT fake-spawn-failure"))
    return true
  })
})

test("launch reports a clear port-occupied hint when the port never listens", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-noport-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(launchDebugBrowser({
    configDir: dir, spawnImpl: () => ({ on() {}, unref() {} }), createShortcutImpl: async () => null,
    fetchImpl: async () => { throw new Error("refused") }, verifyTimeoutMs: 150, pollIntervalMs: 20,
  }), (error) => {
    assert.equal(error.code, "debug_port_unverified")
    assert.equal(error.status, 504)
    assert.ok(error.message.includes("端口"))
    return true
  })
})

test("launch reuses an existing CDP instance without spawning a second browser", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-reuse-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  const result = await launchDebugBrowser({
    configDir: dir, spawnImpl: (...a) => { calls.push(a); return { on() {}, unref() {} } }, createShortcutImpl: async () => null,
    fetchImpl: async () => ({ status: 200, json: async () => ({ Browser: "Chrome/120.0", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/existing" }) }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.reused, true)
  assert.equal(calls.length, 0)
})

test("a non-CDP service occupying the port is not mistaken for a debug browser", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-occupant-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  await assert.rejects(launchDebugBrowser({
    configDir: dir, spawnImpl: (...a) => { calls.push(a); return { on() {}, unref() {} } }, createShortcutImpl: async () => null,
    fetchImpl: async () => ({ status: 200, json: async () => ({ hello: "not-cdp" }) }), verifyTimeoutMs: 120, pollIntervalMs: 20,
  }), { code: "debug_port_unverified" })
  assert.equal(calls.length, 1)
})

test("legacy injected-spawn sync mode stays synchronous and is documented as unverified", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-legacy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const result = launchDebugBrowser({ configDir: dir, spawnImpl: () => ({ on() {}, unref() {} }), createShortcutImpl: () => null })
  assert.equal(typeof result.then, "undefined")
  assert.equal(result.ok, true)
  assert.equal(result.verified, undefined)
})

// --- P1-30: takeover is atomic, cleans temp artifacts, copies SQLite sidecars, keeps newer sessions ---

test("takeover copies Cookies journal/WAL sidecars and leaves no temp artifacts", (t) => {
  const src = mkdtempSync(join(tmpdir(), "acb-takeover-src-"))
  const dst = mkdtempSync(join(tmpdir(), "acb-takeover-dst-"))
  t.after(() => { for (const p of [src, dst]) rmSync(p, { recursive: true, force: true }) })
  mkdirSync(join(src, "Default", "Network"), { recursive: true })
  mkdirSync(join(src, "Default", "Local Storage", "leveldb"), { recursive: true })
  writeFileSync(join(src, "Local State"), "{}")
  writeFileSync(join(src, "Default", "Network", "Cookies"), "cookie-db")
  writeFileSync(join(src, "Default", "Network", "Cookies-journal"), "journal-data")
  writeFileSync(join(src, "Default", "Network", "Cookies-wal"), "wal-data")
  writeFileSync(join(src, "Default", "Local Storage", "leveldb", "000001.log"), "token-data")
  const result = takeoverChromeProfile({ configDir: dst, sourceUserData: src })
  assert.ok(result.copied.includes("Network/Cookies"))
  assert.ok(result.copied.includes("Network/Cookies-journal"))
  assert.ok(result.copied.includes("Network/Cookies-wal"))
  assert.ok(result.copied.includes("Local Storage"))
  assert.equal(profileHasLoginState(result.profile), true)
  assert.deepEqual(readdirSync(dst), ["browser-debug-profile"])
})

test("takeover failure cleans the temp directory and never leaves a half profile", (t) => {
  const src = mkdtempSync(join(tmpdir(), "acb-takeover-fail-src-"))
  const dst = mkdtempSync(join(tmpdir(), "acb-takeover-fail-dst-"))
  t.after(() => { for (const p of [src, dst]) rmSync(p, { recursive: true, force: true }) })
  mkdirSync(join(src, "Default", "Network"), { recursive: true })
  writeFileSync(join(src, "Default", "Network", "Cookies"), "cookie-db")
  // Local Storage as a regular file makes the recursive copy fail mid-takeover.
  writeFileSync(join(src, "Default", "Local Storage"), "not-a-directory")
  assert.throws(() => takeoverChromeProfile({ configDir: dst, sourceUserData: src }))
  assert.deepEqual(readdirSync(dst), [])
})

test("takeover keeps an existing debug session that is newer than the source", (t) => {
  const src = mkdtempSync(join(tmpdir(), "acb-takeover-newer-src-"))
  const dst = mkdtempSync(join(tmpdir(), "acb-takeover-newer-dst-"))
  t.after(() => { for (const p of [src, dst]) rmSync(p, { recursive: true, force: true }) })
  mkdirSync(join(src, "Default", "Network"), { recursive: true })
  writeFileSync(join(src, "Default", "Network", "Cookies"), "older-cookie")
  const old = new Date(Date.now() - 100_000)
  utimesSync(join(src, "Default", "Network", "Cookies"), old, old)
  const profile = join(dst, "browser-debug-profile")
  mkdirSync(join(profile, "Default", "Network"), { recursive: true })
  writeFileSync(join(profile, "Default", "Network", "Cookies"), "newer-cookie")
  const result = takeoverChromeProfile({ configDir: dst, sourceUserData: src })
  assert.equal(result.keptExisting, true)
  assert.deepEqual(result.copied, [])
  assert.equal(readdirSync(join(profile, "Default", "Network")).includes("Cookies"), true)
  assert.equal(readFileSync(join(profile, "Default", "Network", "Cookies"), "utf8"), "newer-cookie")
  assert.deepEqual(readdirSync(dst), ["browser-debug-profile"])
})

test("takeover replaces an existing debug session that is older than the source", (t) => {
  const src = mkdtempSync(join(tmpdir(), "acb-takeover-older-src-"))
  const dst = mkdtempSync(join(tmpdir(), "acb-takeover-older-dst-"))
  t.after(() => { for (const p of [src, dst]) rmSync(p, { recursive: true, force: true }) })
  mkdirSync(join(src, "Default", "Network"), { recursive: true })
  writeFileSync(join(src, "Default", "Network", "Cookies"), "fresh-cookie")
  const profile = join(dst, "browser-debug-profile")
  mkdirSync(join(profile, "Default", "Network"), { recursive: true })
  writeFileSync(join(profile, "Default", "Network", "Cookies"), "stale-cookie")
  const old = new Date(Date.now() - 100_000)
  utimesSync(join(profile, "Default", "Network", "Cookies"), old, old)
  const result = takeoverChromeProfile({ configDir: dst, sourceUserData: src })
  assert.equal(result.keptExisting, undefined)
  assert.ok(result.copied.includes("Network/Cookies"))
  assert.equal(readFileSync(join(profile, "Default", "Network", "Cookies"), "utf8"), "fresh-cookie")
  assert.deepEqual(readdirSync(dst), ["browser-debug-profile"])
})

// --- P1-33: shortcut script uses single-quote doubling and async once-only creation ---

test("shortcut script escapes $, backtick and single quotes via PS single-quote doubling", () => {
  const profile = 'C:\\Users\\test\\$dir`with\'quote'
  const executable = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  const lnk = "C:\\Users\\test\\Desktop\\debug.lnk"
  const script = buildShortcutScript({ lnk, executable, profile })
  const q = (s) => "'" + s.replace(/'/g, "''") + "'"
  assert.ok(script.includes("$sc.TargetPath = " + q(executable)))
  assert.ok(script.includes("$sc.CreateShortcut(" + q(lnk)) || script.includes("$ws.CreateShortcut(" + q(lnk)))
  const args = '--remote-debugging-port=9222 --user-data-dir="' + profile + '" --no-first-run --no-default-browser-check'
  assert.ok(script.includes("$sc.Arguments = " + q(args)))
  assert.ok(script.includes("$dir`with''quote"))
  assert.ok(!script.includes('$sc.TargetPath = "'))
  assert.ok(!script.includes("$sc.Arguments = \""))
})

test("createShortcut is async, creates once and reuses an existing shortcut", async (t) => {
  if (process.platform !== "win32") {
    assert.equal(await createShortcut("chrome", "profile"), null)
    return
  }
  const desktop = mkdtempSync(join(tmpdir(), "acb-shortcut-desktop-"))
  t.after(() => rmSync(desktop, { recursive: true, force: true }))
  let calls = 0
  const execImpl = async () => { calls++ }
  const lnk = await createShortcut("C:\\fake\\chrome.exe", "C:\\fake\\profile", { execImpl, desktopDir: desktop })
  assert.ok(lnk.endsWith(".lnk"))
  assert.equal(calls, 1)
  writeFileSync(lnk, "")
  const again = await createShortcut("C:\\fake\\chrome.exe", "C:\\fake\\profile", { execImpl, desktopDir: desktop })
  assert.equal(again, lnk)
  assert.equal(calls, 1)
})

// --- P1-31: CDP abort, page cap, listener cleanup, idempotent finish, error vs null ---

test("aborting a CDP read closes open sockets and stops opening new ones", async () => {
  resetSockets(() => {})
  const controller = new AbortController()
  const pending = defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(3)), { signal: controller.signal })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(TraceSocket.instances.length, 1)
  controller.abort()
  const out = await pending
  assert.deepEqual(out, [])
  assert.equal(TraceSocket.instances.length, 1)
  for (const sock of TraceSocket.instances) {
    assert.ok(sock.closeCount >= 1, "socket must be closed on abort")
    for (const type of ["open", "error", "close", "message"]) {
      assert.equal(sock.listeners.get(type)?.length ?? 0, 0, `${type} listeners must be removed`)
    }
  }
})

test("abort during CDP connect closes the pending socket", async () => {
  resetSockets(() => {}, 60)
  const controller = new AbortController()
  const pending = defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(1)), { signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const out = await pending
  assert.deepEqual(out, [])
  assert.equal(TraceSocket.instances.length, 1)
  assert.ok(TraceSocket.instances[0].closeCount >= 1)
  assert.equal(TraceSocket.instances[0].listeners.get("open")?.length ?? 0, 0)
})

test("CDP finish is idempotent and removes every listener; late events do not re-settle", async () => {
  resetSockets((sock) => {
    const payload = { data: JSON.stringify({ id: 1, result: { result: { value: { origin: "https://sub.omniai.cc", values: { auth_token: tokenFor(7) } } } } }) }
    queueMicrotask(() => {
      sock.emit("message", payload)
      sock.emit("message", payload)
      sock.emit("close")
      sock.emit("error")
    })
  })
  const out = await defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(1)))
  assert.equal(out.length, 1)
  const sock = TraceSocket.instances[0]
  assert.equal(sock.closeCount, 1)
  for (const type of ["message", "error", "close"]) {
    assert.equal(sock.listeners.get(type)?.length ?? 0, 0)
  }
})

test("CDP protocol error and null evaluate value are both handled without crashing", async () => {
  resetSockets((sock) => queueMicrotask(() => sock.emit("message", { data: JSON.stringify({ id: 1, error: { code: -32000, message: "fixture" } }) })))
  assert.deepEqual(await defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(1))), [])
  resetSockets((sock) => queueMicrotask(() => sock.emit("message", { data: JSON.stringify({ id: 1, result: { result: { value: null } } }) })))
  assert.deepEqual(await defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(1))), [])
})

test("CDP read caps the number of opened pages", async () => {
  resetSockets(respond)
  const out = await defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(pageList(60)), { maxPages: 5 })
  assert.equal(out.length, 5)
  assert.equal(TraceSocket.instances.length, 5)
})

test("port discovery keeps looking when the first port has no supported pages", async () => {
  resetSockets(respond)
  const fetched = []
  const fetchImpl = async (url) => {
    fetched.push(String(url))
    if (String(url).includes(":9222/")) {
      return { status: 200, json: async () => [{ type: "page", url: "https://example.com/", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/other" }] }
    }
    return { status: 200, json: async () => pageList(1, 9333) }
  }
  const out = await defaultReadPages("http://127.0.0.1:9222", TraceSocket, fetchImpl)
  assert.equal(out.length, 1)
  assert.equal(out[0].origin, "https://sub.omniai.cc")
  assert.ok(fetched.some((u) => u.includes(":9333/")))
})

// --- P1-32 / P2: concurrent imports, preview single-flight, empty TTL, merge, dedupe, identity guard ---

test("concurrent imports with different selections both take effect (nothing silently dropped)", async () => {
  const store = memoryStore()
  const pages = [
    omniai({ auth_token: tokenFor(1), auth_user: JSON.stringify({ id: 1 }) }),
    omniai({ auth_token: tokenFor(2), auth_user: JSON.stringify({ id: 2 }) }),
  ]
  const adapter = createBrowserAccountsAdapter({ store, localRead: async () => pages, readPages: async () => [], now: () => 1_700_000_000_000 })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 2)
  const [a, b] = preview.accounts
  const [r1, r2] = await Promise.all([
    adapter.importAccounts({ scanId: preview.scanId, ids: [a.id] }),
    adapter.importAccounts({ scanId: preview.scanId, ids: [b.id] }),
  ])
  assert.equal(r1.imported + r2.imported, 2)
  assert.equal(store.accounts.length, 2)
})

test("concurrent identical imports coalesce into a single store write", async () => {
  const store = memoryStore()
  const pages = [omniai({ auth_token: tokenFor(3), auth_user: JSON.stringify({ id: 3 }) })]
  const adapter = createBrowserAccountsAdapter({ store, localRead: async () => pages, readPages: async () => [], now: () => 1_700_000_000_000 })
  const preview = await adapter.preview()
  const input = { scanId: preview.scanId, ids: [preview.accounts[0].id] }
  const [r1, r2] = await Promise.all([adapter.importAccounts(input), adapter.importAccounts({ ...input })])
  assert.equal(r1.imported, 1)
  assert.equal(r2.imported, 1)
  assert.equal(store.upsertCount(), 1)
})

test("a queued import with a stale scanId fails explicitly, not silently", async () => {
  const store = memoryStore()
  const pages = [omniai({ auth_token: tokenFor(4), auth_user: JSON.stringify({ id: 4 }) })]
  const adapter = createBrowserAccountsAdapter({ store, localRead: async () => pages, readPages: async () => [], now: () => 1_700_000_000_000 })
  const preview = await adapter.preview()
  const results = await Promise.allSettled([
    adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] }),
    adapter.importAccounts({ scanId: "stale-scan", ids: [preview.accounts[0].id] }),
  ])
  assert.equal(results[0].status, "fulfilled")
  assert.equal(results[1].status, "rejected")
  assert.equal(results[1].reason.code, "scan_missing")
})

test("concurrent previews share one scan (single-flight)", async () => {
  let localCalls = 0
  const pages = [omniai({ auth_token: tokenFor(5), auth_user: JSON.stringify({ id: 5 }) })]
  const adapter = createBrowserAccountsAdapter({
    store: memoryStore(), now: () => 1_700_000_000_000,
    localRead: async () => { localCalls++; return pages }, readPages: async () => [],
  })
  const [p1, p2] = await Promise.all([adapter.preview(), adapter.preview()])
  assert.equal(localCalls, 1)
  assert.equal(p1.scanId, p2.scanId)
})

test("empty scan results use a short TTL so a fresh login is picked up quickly", async () => {
  let clock = 1_700_000_000_000
  let localCalls = 0
  const adapter = createBrowserAccountsAdapter({
    store: memoryStore(), now: () => clock, readPages: async () => [],
    localRead: async () => {
      localCalls++
      return localCalls === 1 ? [] : [omniai({ auth_token: tokenFor(6), auth_user: JSON.stringify({ id: 6 }) })]
    },
  })
  assert.equal((await adapter.preview()).accounts.length, 0)
  clock += 5000
  assert.equal((await adapter.preview()).accounts.length, 0)
  assert.equal(localCalls, 1)
  clock += 6000
  const third = await adapter.preview()
  assert.equal(third.accounts.length, 1)
  assert.equal(localCalls, 2)
})

test("partial local success still merges CDP results by origin, local wins per origin", async () => {
  const store = memoryStore()
  const localToken = tokenFor(31)
  const adapter = createBrowserAccountsAdapter({
    store, now: () => 1_700_000_000_000,
    localRead: async () => [xingchi({ auth_token: localToken, auth_user: JSON.stringify({ id: 31 }) })],
    readPages: async () => [
      xingchi({ auth_token: tokenFor(32), auth_user: JSON.stringify({ id: 31 }) }),
      omniai({ auth_token: tokenFor(77), auth_user: JSON.stringify({ id: 77 }) }),
    ],
  })
  const preview = await adapter.preview()
  assert.deepEqual(preview.accounts.map((a) => a.siteId).sort(), ["omniai", "xingchi"])
  const xingchiId = preview.accounts.find((a) => a.siteId === "xingchi").id
  await adapter.importAccounts({ scanId: preview.scanId, ids: [xingchiId] })
  assert.equal(store.getCredential(xingchiId).value, localToken)
})

test("candidates from multiple profiles are deduped by account id", async () => {
  const adapter = createBrowserAccountsAdapter({
    store: memoryStore(), now: () => 1_700_000_000_000, readPages: async () => [],
    localRead: async () => [
      omniai({ auth_token: tokenFor(41), auth_user: JSON.stringify({ id: 41 }) }),
      omniai({ auth_token: tokenFor(42), auth_user: JSON.stringify({ id: 41 }) }),
    ],
  })
  assert.equal((await adapter.preview()).accounts.length, 1)
})

test("browser update refuses to overwrite a conflicting stored identity", async () => {
  const store = memoryStore([{ id: "browser-saved", siteId: "omniai", source: "browser", label: "person@example.com", metadata: { userId: "1" }, enabled: true, credentialKind: "bearer" }])
  store.credentials["browser-saved"] = { kind: "bearer", value: "old-token-value-abcdefgh" }
  const adapter = createBrowserAccountsAdapter({
    store, now: () => 1_700_000_000_000, readPages: async () => [],
    localRead: async () => [omniai({ auth_token: tokenFor(9), auth_user: JSON.stringify({ id: 2, email: "person@example.com" }) })],
  })
  const preview = await adapter.preview()
  const result = await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
  assert.equal(result.imported, 0)
  assert.equal(result.updated, 0)
  assert.equal(result.accounts[0].reason, "identity_mismatch")
  assert.equal(result.skipped[0].reason, "identity_changed")
  assert.equal(store.getCredential("browser-saved").value, "old-token-value-abcdefgh")
  assert.equal(store.listAccounts().find((a) => a.id === "browser-saved").metadata.userId, "1")
})

test("busy read stats surface an actionable exit-Chrome hint in the preview message", async () => {
  const empty = []
  Object.defineProperty(empty, "stats", { value: { busy: 2, permission: 0 }, enumerable: false })
  const adapter = createBrowserAccountsAdapter({
    store: memoryStore(), now: () => 1_700_000_000_000,
    localRead: async () => empty, readPages: async () => [],
  })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 0)
  assert.ok(preview.message.includes("退出 Chrome"))
  assert.ok(preview.message.includes("调试浏览器"))
})

// --- P1-34: host credential hot path cache + inflight, freshness and identity guard preserved ---

const hostAuth = (uid, access = `console-access-${uid}`) => ({ type: "oauth", uid, accountId: `person-${uid}`, access, refresh: `private-refresh-${uid}`, key: `sk-inference-${uid}`, expires: 9999999999999 })

test("concurrent host credential resolves share one inflight file read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acb-host-inflight-"))
  try {
    const file = join(dir, "plugin-auth.json")
    await writeFile(file, JSON.stringify({ omniai: hostAuth("1") }), "utf8")
    let reads = 0
    const { readFile } = await import("node:fs/promises")
    const store = memoryStore()
    const adapter = createHostAccountsAdapter({ store, authFile: file, readFileImpl: async (...a) => { reads++; return readFile(...a) } })
    const { accounts } = await adapter.importAccounts()
    const before = reads
    const [c1, c2] = await Promise.all([adapter.resolveCredential(accounts[0].account), adapter.resolveCredential(accounts[0].account.id)])
    assert.deepEqual(c1, { kind: "bearer", value: "console-access-1" })
    assert.deepEqual(c2, c1)
    assert.equal(reads - before, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("identical host file content is parsed once within the short TTL (parse cache)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acb-host-parsecache-"))
  try {
    const file = join(dir, "plugin-auth.json")
    await writeFile(file, JSON.stringify({ omniai: hostAuth("1") }), "utf8")
    const store = memoryStore()
    const adapter = createHostAccountsAdapter({ store, authFile: file })
    const { accounts } = await adapter.importAccounts()
    const originalParse = JSON.parse
    let parses = 0
    JSON.parse = function (...args) { parses++; return originalParse.apply(this, args) }
    try {
      await adapter.resolveCredential(accounts[0].account)
      await adapter.resolveCredential(accounts[0].account.id)
    } finally { JSON.parse = originalParse }
    assert.equal(parses, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("host credential cache never hides rotation, identity change or recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acb-host-fresh-"))
  try {
    const file = join(dir, "plugin-auth.json")
    await writeFile(file, JSON.stringify({ omniai: hostAuth("1", "access-first") }), "utf8")
    const store = memoryStore()
    const adapter = createHostAccountsAdapter({ store, authFile: file })
    const { accounts } = await adapter.importAccounts()
    const account = accounts[0].account
    assert.deepEqual(await adapter.resolveCredential(account), { kind: "bearer", value: "access-first" })
    await writeFile(file, JSON.stringify({ omniai: hostAuth("1", "access-rotated") }), "utf8")
    assert.deepEqual(await adapter.resolveCredential(account.id), { kind: "bearer", value: "access-rotated" })
    await writeFile(file, JSON.stringify({ omniai: hostAuth("2") }), "utf8")
    await assert.rejects(adapter.resolveCredential(account), { code: "host_changed" })
    await writeFile(file, JSON.stringify({ omniai: hostAuth("1", "access-recovered") }), "utf8")
    assert.deepEqual(await adapter.resolveCredential(account), { kind: "bearer", value: "access-recovered" })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("host redaction set covers metadata refresh tokens (superset of token fields)", async () => {
  const secret = "super-secret-refresh-value"
  const adapter = createHostAccountsAdapter({ readHostAccounts: async () => ({ omniai: { access: "console-x", metadata: { refresh_token: secret }, accountId: secret } }) })
  const result = await adapter.preview()
  assert.equal(result.accounts[0].account.label, "omniai · magpie")
  assert.equal(JSON.stringify(result).includes(secret), false)
})

test("CDP cookie whitelist is site-specific: ChatAnywhere keeps ca_console_rt, not New API cookies", async () => {
  const origin = "https://chatanywhere.tech"
  resetSockets((sock) => {
    const msg = sock.sent.at(-1)
    const payload = msg?.id === 1
      ? { id: 1, result: { result: { value: { origin, values: {} } } } }
      : { id: 2, result: { cookies: [
        { name: "ca_console_rt", value: "ca-refresh-cookie", domain: "chatanywhere.tech", path: "/", expires: 1_800_000_000, secure: true, httpOnly: true },
        { name: "new_api_refresh", value: "wrong-site-cookie", domain: "chatanywhere.tech", path: "/", expires: 1_800_000_000 },
      ] } }
    queueMicrotask(() => sock.emit("message", { data: JSON.stringify(payload) }))
  })
  const list = [{ type: "page", url: `${origin}/console/overview`, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/ca" }]
  const out = await defaultReadPages("http://127.0.0.1:9222", TraceSocket, listFetch(list))
  assert.equal(out.length, 1)
  assert.deepEqual(out[0].cookies.map((c) => c.name), ["ca_console_rt"])
})
