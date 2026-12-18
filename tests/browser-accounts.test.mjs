import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createBrowserAccountsAdapter, DEFAULT_BROWSER_ENDPOINT } from "../lib/browser-accounts.mjs"

const tokenFor = (n) => `site-access-token-${n}-abcdefghijklmnop`
const jwt = (exp) => `header.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`
const page = (origin, values, extra = {}) => ({ url: `${origin}/dashboard`, origin, values, ...extra })
const omniai = (values, extra) => page("https://sub.omniai.cc", values, extra)

function memoryStore(seed = []) {
  const accounts = seed.map((a) => structuredClone(a))
  const credentials = Object.create(null)
  return {
    accounts, credentials,
    listAccounts: () => accounts.map((a) => structuredClone(a)),
    hasCredential: (id) => Boolean(credentials[id]),
    getCredential: (id) => credentials[id] ?? null,
    upsertAccount(account) {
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
const makeAdapter = (pages, options = {}) => createBrowserAccountsAdapter({
  store: options.store || memoryStore(),
  now: options.now || (() => 1_700_000_000_000),
  readPages: options.readPages || (async () => pages),
  localRead: false,
  ...options,
})

test("all four supported sub2api origins preview public metadata only", async () => {
  const origins = [
    ["https://sub.omniai.cc", "omniai"],
    ["https://xingchiapi.com", "xingchi"],
    ["https://ai.chatflowsai.com", "chatflows"],
    ["https://jarvisai.to", "jarvis"],
  ]
  const pages = origins.map(([origin], i) => page(origin, {
    auth_token: tokenFor(i), auth_user: JSON.stringify({ id: i + 1, email: `user${i}@example.com` }),
    refresh_token: `refresh-secret-${i}`, password: `password-secret-${i}`,
  }))
  const adapter = makeAdapter(pages)
  const result = await adapter.preview()
  assert.equal(result.accounts.length, 4)
  assert.deepEqual(result.accounts.map((a) => a.siteId), origins.map(([, id]) => id))
  assert.equal(result.accounts.every((a) => a.account.hasSecret === false), true)
  assert.equal(result.accounts.every((a) => a.id.startsWith("browser-")), true)
  assert.ok(result.scanId)
  const serialized = JSON.stringify(result)
  for (let i = 0; i < pages.length; i++) {
    assert.equal(serialized.includes(tokenFor(i)), false)
    assert.equal(serialized.includes(`refresh-secret-${i}`), false)
    assert.equal(serialized.includes(`password-secret-${i}`), false)
    assert.equal(serialized.includes(`user${i}@example.com`), false)
  }
  assert.ok(serialized.includes("1***"))
})

test("only exact supported origin pages are scanned; agentrouter/keyruo/unknown skipped", async () => {
  const adapter = makeAdapter([
    omniai({ auth_token: tokenFor(1) }, { origin: "https://evil.example" }),
    page("https://sub.omniai.cc.evil.example", { auth_token: tokenFor(2) }, { origin: "https://sub.omniai.cc.evil.example" }),
    page("https://agentrouter.org", { auth_token: tokenFor(3), userPassword: "up" }, { origin: "https://agentrouter.org" }),
    page("https://web.telegram.org", { auth_token: tokenFor(4) }, { origin: "https://web.telegram.org" }),
    page("https://example.com", { auth_token: tokenFor(5) }, { origin: "https://example.com" }),
  ])
  assert.deepEqual((await adapter.preview()).accounts, [])
})

test("refresh token is imported as a refresh credential; password/cookie are never imported", async () => {
  const store = memoryStore()
  const adapter = makeAdapter([omniai({
    auth_token: tokenFor(9), refresh_token: "refresh-one-time-value", refreshToken: "refresh-two", password: "account-password-value",
    cookie: "session-cookie-value", auth_user: JSON.stringify({ id: 42, email: "person@example.com" }),
  })], { store })
  const { accounts, scanId } = await adapter.preview()
  const result = await adapter.importAccounts({ scanId, ids: [accounts[0].id] })
  assert.equal(result.imported, 1)
  const credential = store.getCredential(accounts[0].id)
  assert.equal(credential.kind, "refresh")
  assert.equal(credential.refreshToken, "refresh-one-time-value")
  assert.equal(credential.accessToken, tokenFor(9))
  const serialized = JSON.stringify([result, store.accounts, store.credentials])
  for (const word of ["refresh-two", "account-password-value", "session-cookie-value"]) {
    assert.equal(serialized.includes(word), false)
  }
})

test("exhausted and missing-access candidates are ignored", async () => {
  const adapter = makeAdapter([
    omniai({ auth_token: tokenFor(1), token_expires_at: "1000" }),
    omniai({ auth_token: jwt(100), token_expires_at: "100000" }),
    omniai({ refresh_token: "rt-short", auth_user: JSON.stringify({ id: 7 }) }),
    omniai({ auth_token: "sk-inference-key-must-not-import" }),
  ])
  assert.deepEqual((await adapter.preview()).accounts, [])
})

test("expired access token with a valid refresh token is still previewed", async () => {
  const adapter = makeAdapter([
    omniai({ auth_token: tokenFor(11), refresh_token: "rt-still-valid-123", token_expires_at: "1000", auth_user: JSON.stringify({ id: 11 }) }),
  ])
  const { accounts } = await adapter.preview()
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].preview.credentialKind, "refresh")
})

test("preview requires explicit selection and valid fresh scanId", async () => {
  const store = memoryStore()
  const adapter = makeAdapter([omniai({ auth_token: tokenFor(3), auth_user: JSON.stringify({ id: 3 }) })], { store })
  const { accounts, scanId } = await adapter.preview()
  await assert.rejects(adapter.importAccounts({ scanId, ids: [] }), { code: "selection_invalid" })
  await assert.rejects(adapter.importAccounts({ scanId, ids: ["browser-forged-id"] }), { code: "selection_invalid" })
  await assert.rejects(adapter.importAccounts({ scanId: "stale-scan", ids: [accounts[0].id] }), { code: "scan_missing" })
  assert.equal(store.accounts.length, 0)
})

test("import only selected fresh candidate, dedupe and preserve manual hosts", async () => {
  const store = memoryStore([{ id: "manual-a", siteId: "xingchi", label: "manual", metadata: { userId: "89" }, enabled: true }])
  const pages = [
    omniai({ auth_token: tokenFor(4), auth_user: JSON.stringify({ id: 88 }) }),
    page("https://xingchiapi.com", { auth_token: tokenFor(5), auth_user: JSON.stringify({ id: 89 }) }, { origin: "https://xingchiapi.com" }),
  ]
  const adapter = makeAdapter(pages, { store })
  const first = await adapter.preview()
  assert.equal(first.accounts.length, 2)
  const result = await adapter.importAccounts({ scanId: first.scanId, ids: [first.accounts[0].id] })
  assert.equal(result.imported, 1)
  const second = await adapter.preview()
  const again = await adapter.importAccounts({ scanId: second.scanId, ids: second.accounts.map((a) => a.id) })
  assert.equal(again.updated, 1)
  assert.equal(again.existing, 1)
  assert.deepEqual(again.accounts.map((a) => a.reason), ["updated", "manual_preserved"])
  assert.equal(store.accounts.find((a) => a.id === "manual-a").label, "manual")
  assert.equal(Object.keys(store.credentials).length, 1)
})

test("candidate credentials expire after two minutes and memory is capped", async () => {
  let clock = 1_700_000_000_000
  const store = memoryStore()
  const pages = Array.from({ length: 105 }, (_, i) => omniai({ auth_token: tokenFor(100 + i), auth_user: JSON.stringify({ id: i + 1 }) }))
  const adapter = makeAdapter(pages, { store, now: () => clock })
  const first = await adapter.preview()
  assert.equal(first.accounts.length, 100)
  clock += 2 * 60 * 1000 + 1
  await assert.rejects(adapter.importAccounts({ scanId: first.scanId, ids: [first.accounts[0].id] }), { code: "scan_missing" })
  const second = await adapter.preview()
  assert.equal(second.accounts.length, 100)
  assert.notEqual(second.scanId, first.scanId)
  assert.equal(store.accounts.length, 0)
})

test("all non-loopback or non-CDP endpoints are rejected with fixed Chinese message", async () => {
  for (const endpoint of ["http://example.com:9222", "http://127.0.0.1:9333", "ws://127.0.0.1:9222", "http://user:password@127.0.0.1:9222", "not-a-url"]) {
    const adapter = createBrowserAccountsAdapter({ endpoint, readPages: async () => { throw new Error("must not read") }, localRead: false })
    const result = await adapter.preview()
    assert.equal(result.reason, "invalid_endpoint")
    assert.equal(JSON.stringify(result).includes("password"), false)
    assert.ok(result.message.includes("只允许本机 loopback"))
  }
  assert.equal(DEFAULT_BROWSER_ENDPOINT, "http://127.0.0.1:9222")
})

test("no debug connection returns actionable Chrome/Edge steps without raw error", async () => {
  const adapter = createBrowserAccountsAdapter({ readPages: async () => { throw new Error("connect ECONNREFUSED secret-internal-detail") }, localRead: false })
  const result = await adapter.preview()
  assert.deepEqual(result.accounts, [])
  assert.ok(result.message.includes("--remote-debugging-port=9222"))
  assert.ok(result.message.includes("--user-data-dir="))
  assert.ok(result.message.includes("Chrome/Edge"))
  assert.equal(JSON.stringify(result).includes("secret-internal-detail"), false)
})

test("production read script is bounded and requests only fixed whitelist keys", async () => {
  const sent = []
  const responses = [{ status: 200, json: async () => [{ type: "page", url: "https://sub.omniai.cc/dashboard", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }] }]
  class FakeSocket {
    constructor(url) {
      this.url = url
      this.handlers = {}
      setTimeout(() => this.handlers.open?.(), 1)
    }
    addEventListener(type, fn) { this.handlers[type] = fn }
    send(raw) {
      const msg = JSON.parse(raw)
      sent.push(msg)
      assert.equal(msg.method, "Runtime.evaluate")
      assert.equal(msg.params.userGesture, false)
      assert.equal(msg.params.awaitPromise, false)
      assert.ok(!/fetch|XMLHttpRequest|navigate|login|refresh|cookie/i.test(msg.params.expression))
      for (const key of ["auth_token", "access_token", "accessToken", "auth_user", "user"]) assert.ok(msg.params.expression.includes(key))
      const payload = {
        id: 1,
        result: {
          result: {
            value: {
              origin: "https://sub.omniai.cc",
              values: { auth_token: tokenFor(77), auth_user: JSON.stringify({ id: 77 }) },
            },
          },
        },
      }
      const event = JSON.stringify(payload)
      setTimeout(() => this.handlers.message?.({ data: event }), 0)
    }
    close() {}
  }
  const adapter = createBrowserAccountsAdapter({
    localRead: false,
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => responses.shift(),
  })
  const result = await adapter.preview()
  assert.equal(result.accounts.length, 1)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].params.expression.includes("JSON.stringify"), false)
  assert.equal(JSON.stringify(result).includes(tokenFor(77)), false)
})

test("injected readPages is a pure fixture boundary; store secret file receives bearer only", async () => {
  const store = memoryStore()
  let endpoint
  const adapter = createBrowserAccountsAdapter({
    store,
    endpoint: "http://127.0.0.1:9222",
    localRead: false,
    readPages: async (e) => { endpoint = e; return [omniai({ token: tokenFor(11), user: JSON.stringify({ id: 11 }) }) ] },
  })
  const { accounts, scanId } = await adapter.preview()
  await adapter.importAccounts({ scanId, ids: [accounts[0].id] })
  assert.equal(endpoint, "http://127.0.0.1:9222")
  const digest = createHash("sha256").update(`omniai:11`).digest("hex").slice(0, 24)
  assert.equal(accounts[0].id, `browser-${digest}`)
  assert.equal(store.credentials[accounts[0].id].kind, "bearer")
  assert.equal(store.credentials[accounts[0].id].value, tokenFor(11))
})

test("importForSite imports only the requested site and reports a clear no-candidate result", async () => {
  const store = memoryStore()
  const adapter = makeAdapter([
    omniai({ auth_token: tokenFor(21), auth_user: JSON.stringify({ id: 21 }) }),
    page("https://xingchiapi.com", { auth_token: tokenFor(22), auth_user: JSON.stringify({ id: 22 }) }, { origin: "https://xingchiapi.com" }),
  ], { store })
  const imported = await adapter.importForSite("omniai")
  assert.equal(imported.supported, true)
  assert.equal(imported.candidateCount, 1)
  assert.equal(imported.imported, 1)
  assert.equal(store.accounts.length, 1)
  assert.equal(store.accounts[0].siteId, "omniai")
  const none = await adapter.importForSite("chatflows")
  assert.equal(none.supported, true)
  assert.equal(none.candidateCount, 0)
  assert.equal(none.imported, 0)
  const unsupported = await adapter.importForSite("seanai")
  assert.equal(unsupported.supported, false)
  assert.equal(unsupported.imported, 0)
})

test("New API HttpOnly cookie login is imported as a cookie credential", async () => {
  const store = memoryStore()
  const adapter = makeAdapter([{
    url: "https://www.openastra.cloud/profile",
    origin: "https://www.openastra.cloud",
    values: {},
    cookies: [{ name: "new_api_refresh", value: "cookie-refresh-value-123456", domain: "www.openastra.cloud", path: "/", expires: 1_800_000_000, secure: true, httpOnly: true }],
  }], { store })
  const { accounts, scanId } = await adapter.preview()
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].siteId, "openastra")
  assert.equal(accounts[0].preview.credentialKind, "cookie")
  assert.equal(JSON.stringify(accounts).includes("cookie-refresh-value-123456"), false)
  const result = await adapter.importAccounts({ scanId, ids: [accounts[0].id] })
  assert.equal(result.imported, 1)
  assert.equal(store.getCredential(accounts[0].id).kind, "cookie")
  assert.equal(store.getCredential(accounts[0].id).value, "new_api_refresh=cookie-refresh-value-123456")
})

test("default CDP path reports unavailable with launch steps instead of no-session", async () => {
  const adapter = createBrowserAccountsAdapter({
    localRead: false,
    fetchImpl: async () => { throw new Error("ECONNREFUSED secret-detail") },
    WebSocketImpl: class { addEventListener() {} send() {} close() {} },
  })
  const result = await adapter.preview()
  assert.deepEqual(result.accounts, [])
  assert.equal(result.reason, "unavailable")
  assert.ok(result.message.includes("启动调试浏览器"))
  assert.ok(result.message.includes("--remote-debugging-port=9222"))
  assert.equal(JSON.stringify(result).includes("secret-detail"), false)
})

test("default CDP path discovers a loopback debugging port other than 9222", async () => {
  const token = tokenFor(501)
  const list = [{ type: "page", url: "https://sub.omniai.cc/dashboard", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/1" }]
  class FakeSocket {
    constructor(url) { this.url = url; this.handlers = {}; setTimeout(() => this.handlers.open?.(), 1) }
    addEventListener(type, fn) { this.handlers[type] = fn }
    send(raw) {
      const payload = { id: 1, result: { result: { value: { origin: "https://sub.omniai.cc", values: { auth_token: token, auth_user: JSON.stringify({ id: 501 }) } } } } }
      setTimeout(() => this.handlers.message?.({ data: JSON.stringify(payload) }), 0)
    }
    close() {}
  }
  const adapter = createBrowserAccountsAdapter({
    localRead: false,
    WebSocketImpl: FakeSocket,
    fetchImpl: async (url) => String(url).includes(":9222/")
      ? Promise.reject(new Error("refused"))
      : { status: 200, json: async () => list },
  })
  const result = await adapter.preview()
  assert.equal(result.accounts.length, 1)
  assert.equal(result.accounts[0].siteId, "omniai")
  assert.equal(JSON.stringify(result).includes(token), false)
})

test("local browser read is preferred and can import refresh login state", async () => {
  const store = memoryStore()
  const adapter = createBrowserAccountsAdapter({
    store,
    localRead: async () => [page("https://xingchiapi.com", {
      auth_token: tokenFor(31), refresh_token: "rt-refresh-state", token_expires_at: "1900000000000",
      auth_user: JSON.stringify({ id: 31, email: "local-user@example.com" }),
    }, { source: { browser: "Chrome", profile: "Default", file: "003457.ldb" } })],
    readPages: async () => { throw new Error("CDP must not run when local read succeeds") },
  })
  const { accounts, scanId } = await adapter.preview()
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].preview.credentialKind, "refresh")
  assert.deepEqual(accounts[0].preview.source, { browser: "Chrome", profile: "Default", file: "003457.ldb" })
  assert.equal(JSON.stringify(accounts).includes(tokenFor(31)), false)
  const result = await adapter.importAccounts({ scanId, ids: [accounts[0].id] })
  assert.equal(result.imported, 1)
  assert.equal(store.getCredential(accounts[0].id).kind, "refresh")
  assert.equal(store.getCredential(accounts[0].id).refreshToken, "rt-refresh-state")
  assert.equal(store.getCredential(accounts[0].id).accessToken, tokenFor(31))
})

test("repeated local browser import updates an existing browser account without losing identity", async () => {
  const store = memoryStore()
  const pages = [omniai({
    auth_token: tokenFor(41), refresh_token: "rt-new-refresh", auth_user: JSON.stringify({ id: 41, email: "keep@example.com" }),
  })]
  const adapter = createBrowserAccountsAdapter({ store, localRead: async () => pages, readPages: async () => [] })
  const first = await adapter.preview()
  await adapter.importAccounts({ scanId: first.scanId, ids: [first.accounts[0].id] })
  const second = await adapter.preview()
  const result = await adapter.importAccounts({ scanId: second.scanId, ids: [second.accounts[0].id] })
  assert.equal(result.updated, 1)
  assert.equal(result.existing, 0)
  const account = store.listAccounts().find((a) => a.id === first.accounts[0].id)
  assert.equal(account.label, first.accounts[0].account.label)
  assert.equal(store.getCredential(account.id).refreshToken, "rt-new-refresh")
})
