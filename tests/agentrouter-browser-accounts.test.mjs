// Acceptance: node --test tests/agentrouter-browser-accounts.test.mjs
// All fixtures are synthetic; no browser process, cookie store, network or filesystem credentials are used.
import test from "node:test"
import assert from "node:assert/strict"
import { runInNewContext } from "node:vm"
import { createBrowserAccountsAdapter, BROWSER_ACCOUNTS_SUPPORTED_SITES } from "../lib/browser-accounts.mjs"
import { checkin, readBalance } from "../lib/protocols/newapi-relogin.mjs"
import { checkAccount, probeBalance } from "../lib/checkin.mjs"
import { SITES } from "../lib/sites.mjs"

const origin = "https://agentrouter.org"
const token = "fixture-agentrouter-access-abcdefghijklmnop"
const clock = () => 1_800_000_000_000
const site = { id: "agentrouter", name: "AgentRouter", origin, protocol: "newapi-relogin", capability: "supported-server", resetHour: 0 }
const account = { id: "agentrouter-fixture", siteId: site.id, enabled: true, label: "Fixture", metadata: { userId: "731" } }
const credential = { kind: "bearer", value: token }
const page = (values, url = origin, pageOrigin = origin, extra = {}) => ({ url, origin: pageOrigin, values, ...extra })
const user = (extra = {}) => JSON.stringify({ id: 731, email: "synthetic-private@example.invalid", access_token: token, ...extra })
const noSideEffects = () => { throw new Error("unexpected side effect") }

function memoryStore() {
  const accounts = new Map(), credentials = new Map()
  return {
    listAccounts: () => [...accounts.values()],
    getCredential: (id) => credentials.get(id),
    hasCredential: (id) => credentials.has(id),
    upsertAccount(input) {
      const { credential: secret, ...saved } = structuredClone(input)
      accounts.set(saved.id, saved)
      credentials.set(saved.id, secret)
      return saved
    },
  }
}

const adapterFor = (pages, options = {}) => createBrowserAccountsAdapter({
  store: memoryStore(), localRead: false, readPages: async () => pages,
  fetchImpl: noSideEffects, now: clock, ...options,
})

test("AgentRouter nested user.access_token imports bearer only with masked preview", async () => {
  assert.ok(BROWSER_ACCOUNTS_SUPPORTED_SITES.includes("agentrouter"))
  const store = memoryStore()
  const adapter = adapterFor([page({
    user: user({ password: "fixture-never-copy-password", refresh_token: "fixture-never-copy-refresh" }),
    refresh_token: "fixture-top-level-refresh", cookie: "fixture-never-copy-cookie",
  })], { store })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 1)
  assert.equal(store.listAccounts().length, 0)
  assert.equal(preview.accounts[0].siteId, site.id)
  assert.equal(preview.accounts[0].preview.credentialKind, "bearer")
  const result = await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
  assert.equal(result.imported, 1)
  const saved = store.listAccounts()[0]
  assert.deepEqual(saved.metadata, { userId: "731" })
  assert.deepEqual(store.getCredential(saved.id), credential)
  const publicJson = JSON.stringify({ preview, result })
  for (const secret of [token, "synthetic-private@example.invalid", "fixture-never-copy-password", "fixture-never-copy-refresh", "fixture-top-level-refresh", "fixture-never-copy-cookie"]) {
    assert.equal(publicJson.includes(secret), false)
  }
})

for (const field of ["access_token", "accessToken"]) {
  test(`AgentRouter accepts explicit ${field} access token at root or in user`, async () => {
    for (const values of [{ [field]: `Bearer ${token}`, user: user({ access_token: null }) }, { user: user({ access_token: null, [field]: token }) }]) {
      const store = memoryStore()
      const adapter = adapterFor([page(values)], { store })
      const preview = await adapter.preview()
      assert.equal(preview.accounts.length, 1)
      await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
      assert.deepEqual(store.getCredential(preview.accounts[0].id), credential)
    }
  })
}

test("AgentRouter rejects other origins and spoofed page origin", async () => {
  for (const badOrigin of ["http://agentrouter.org", "https://www.agentrouter.org", "https://agentrouter.org.evil.invalid", "https://agentrouter.org:8443"]) {
    assert.deepEqual((await adapterFor([page({ user: user() }, badOrigin, badOrigin)]).preview()).accounts, [])
  }
  assert.deepEqual((await adapterFor([page({ user: user() }, origin, "https://evil.invalid")]).preview()).accounts, [])
})

test("AgentRouter requires access token, not user metadata, inference key, refresh, cookie or password", async () => {
  for (const values of [
    { user: user({ access_token: null }) }, { user: "not-json" }, { user: "[]" },
    { user: user({ access_token: "sk-fixture-inference-key-123456" }) },
    { user: user({ access_token: "short" }) },
    { auth_token: token }, { token }, { refresh_token: token }, { cookie: token },
    { user: user({ access_token: null, password: token, refresh_token: token }) },
  ]) assert.deepEqual((await adapterFor([page(values)]).preview()).accounts, [])
})

test("AgentRouter expired JWT access token is not offered for import", async () => {
  const expired = `header.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.sig`
  assert.deepEqual((await adapterFor([page({ user: user({ access_token: expired }) })]).preview()).accounts, [])
})

test("AgentRouter imports its HttpOnly New API cookie when user carries no access token", async () => {
  const store = memoryStore()
  const adapter = adapterFor([page({
    user: user({ access_token: null, checked_in: true }),
  }, origin, origin, {
    cookies: [{ name: "new_api_refresh", value: "fixture-cookie-refresh-abcdefghijklmnop", expires: clock() / 1000 + 86400, domain: ".agentrouter.org", path: "/api/user/auth" }],
  })], { store })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 1)
  assert.equal(preview.accounts[0].preview.credentialKind, "cookie")
  const result = await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
  assert.equal(result.imported, 1)
  const saved = store.listAccounts()[0]
  assert.equal(saved.metadata.userId, "731")
  assert.equal(store.getCredential(saved.id).kind, "cookie")
})

test("logged-in AgentRouter user metadata without access token stays missing with an explicit explanation", async () => {
  const preview = await adapterFor([page({ user: user({ access_token: null, checked_in: true }) })]).preview()
  assert.deepEqual(preview.accounts, [])
  assert.match(preview.message, /必须有访问令牌/)
  assert.match(preview.message, /user\/Cookie 元数据不会/)
})

test("local scanner receives explicit AgentRouter allowlist without CDP or upstream fallback", async () => {
  const adapter = adapterFor([], {
    localRead: async (origins) => {
      assert.ok(origins.includes(origin))
      assert.equal(origins.includes("https://www.agentrouter.org"), false)
      return [page({ user: user() })]
    },
    readPages: noSideEffects,
  })
  assert.equal((await adapter.preview()).accounts.length, 1)
})

test("AgentRouter CDP reads only fixed keys and returns whitelisted nested user fields", async () => {
  const keyReads = [], cdpCalls = [], httpCalls = []
  const sensitiveUser = user({ password: "fixture-hidden-password", refresh_token: "fixture-hidden-refresh", setting: "fixture-private-setting" })
  let extracted
  class Socket {
    constructor() { this.handlers = {}; queueMicrotask(() => this.handlers.open?.()) }
    addEventListener(type, fn) { this.handlers[type] = fn }
    removeEventListener() {}
    close() {}
    send(raw) {
      const request = JSON.parse(raw)
      cdpCalls.push(request.method)
      if (request.method === "Runtime.evaluate") {
        extracted = runInNewContext(request.params.expression, {
          location: { origin },
          localStorage: { getItem(key) { keyReads.push(key); return key === "user" ? sensitiveUser : null } },
          get document() { throw new Error("document/cookie access forbidden") },
          fetch: noSideEffects, XMLHttpRequest: noSideEffects,
        })
        queueMicrotask(() => this.handlers.message?.({ data: JSON.stringify({ id: 1, result: { result: { value: extracted } } }) }))
      } else if (request.method === "Network.getCookies") {
        queueMicrotask(() => this.handlers.message?.({ data: JSON.stringify({ id: 2, result: { cookies: [] } }) }))
      }
    }
  }
  const adapter = createBrowserAccountsAdapter({
    localRead: false, WebSocketImpl: Socket, now: clock,
    fetchImpl: async (url, init) => {
      httpCalls.push([url, init.method])
      assert.equal(url, "http://127.0.0.1:9222/json/list")
      return { status: 200, json: async () => [
        { type: "page", url: `${origin}/console`, webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/fixture" },
        { type: "page", url: "https://agentrouter.org.evil.invalid/console", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/untrusted" },
      ] }
    },
  })
  assert.equal((await adapter.preview()).accounts.length, 1)
  assert.deepEqual(cdpCalls, ["Runtime.evaluate", "Network.getCookies"])
  assert.equal(httpCalls.length, 1)
  assert.deepEqual(keyReads, ["access_token", "accessToken", "user", "auth_user", "expires_at", "token_expires_at", "expiresAt"])
  assert.deepEqual(Object.keys(JSON.parse(extracted.values.user)).sort(), ["access_token", "email", "id"])
  assert.equal(JSON.stringify(extracted).includes("fixture-hidden"), false)
  assert.equal(JSON.stringify(extracted).includes("fixture-private"), false)
})

test("relogin bearer checkin asks for manual relogin without upstream calls or claims", async () => {
  const result = await checkin({ site, account, credential, now: clock, fetchImpl: noSideEffects, claims: { claim: noSideEffects } })
  assert.equal(result.outcome, "manual_required")
  assert.equal(result.retryable, false)
  assert.equal(result.posted, false)
  assert.match(result.message, /仅用于读取额度/)
  assert.match(result.message, /手动退出重登/)
  assert.doesNotMatch(result.message, /保存.*密码/)
  assert.equal(JSON.stringify(result).includes(token), false)
})

function balanceFetch(id = 731) {
  let count = 0
  return {
    count: () => count,
    fetchImpl: async (url, init) => {
      count++
      assert.equal(String(url), `${origin}/api/user/self`)
      assert.equal(init.method, "GET")
      assert.equal(init.headers.Authorization, `Bearer ${token}`)
      assert.equal(init.headers.Cookie, undefined)
      return new Response(JSON.stringify({ success: true, data: { id, username: "fixture", quota: 321, used_quota: 12 } }), { status: 200, headers: { "content-type": "application/json" } })
    },
  }
}

test("relogin bearer balance is exactly one authenticated read-only GET", async () => {
  const transport = balanceFetch()
  const result = await readBalance({ site, account, credential, now: clock, fetchImpl: transport.fetchImpl })
  assert.equal(result.value, 321)
  assert.equal(result.usedQuota, 12)
  assert.equal(result.account.id, "731")
  assert.equal(transport.count(), 1)
})

test("relogin bearer refuses mismatched returned balance identity", async () => {
  const transport = balanceFetch(999)
  assert.equal(await readBalance({ site, account, credential, fetchImpl: transport.fetchImpl }), null)
  assert.equal(transport.count(), 1)
})

test("relogin balance does not convert saved username/password to a bearer or run login", async () => {
  assert.equal(await readBalance({ site, account, credential: { kind: "userPassword", username: "fixture", password: "fixture" }, fetchImpl: noSideEffects }), null)
})

test("relogin bearer probe path reads quota rather than entering password login", async () => {
  const transport = balanceFetch()
  const result = await checkin({ site, account, credential, operation: "probe", now: clock, fetchImpl: transport.fetchImpl, claims: { claim: noSideEffects } })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
  assert.equal(result.posted, false)
  assert.equal(transport.count(), 1)
})

test("public orchestrator supports imported bearer balance and manual checkin independently", async () => {
  const transport = balanceFetch()
  const result = await probeBalance({ site, account, credential, now: clock, fetchImpl: transport.fetchImpl })
  assert.equal(result.outcome, "ready")
  assert.equal(result.balanceQuota, 321)
  const check = await checkAccount({ site, account, credential, now: clock, fetchImpl: noSideEffects, claims: { get: () => null, claim: noSideEffects } })
  assert.equal(check.outcome, "manual_required")
  assert.equal(check.posted, false)
})

test("browser support follows registered bearer protocols including all supported websites", () => {
  assert.deepEqual(new Set(BROWSER_ACCOUNTS_SUPPORTED_SITES), new Set([
    "anyrouter", "omniai", "xingchi", "chatflows", "agentrouter", "qingxiang", "apifuli", "jarvis",
    "openastra", "apicn", "freegg", "taotao", "nbapi", "chatanywhere",
  ]))
  assert.equal(BROWSER_ACCOUNTS_SUPPORTED_SITES.includes("keyruo"), false)
  assert.equal(BROWSER_ACCOUNTS_SUPPORTED_SITES.includes("seanai"), false)
  for (const id of BROWSER_ACCOUNTS_SUPPORTED_SITES) {
    const registered = SITES.find((s) => s.id === id)
    assert.ok(registered.authKinds.includes("bearer"))
    assert.equal(new URL(registered.origin).protocol, "https:")
  }
})

test("AnyRouter imports only explicit access tokens and does not mistake cookie metadata for a session", async () => {
  const anyrouterOrigin = "https://anyrouter.top"
  for (const values of [{ access_token: token }, { accessToken: token }, { user: user() }]) {
    const store = memoryStore()
    const adapter = adapterFor([page(values, anyrouterOrigin, anyrouterOrigin)], { store })
    const preview = await adapter.preview()
    assert.equal(preview.accounts.length, 1)
    assert.equal(preview.accounts[0].siteId, "anyrouter")
    await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
    assert.deepEqual(store.getCredential(preview.accounts[0].id), credential)
  }
  for (const values of [{ user: user({ access_token: null }) }, { auth_token: token }, { cookie: token }, { refresh_token: token }]) {
    assert.deepEqual((await adapterFor([page(values, anyrouterOrigin, anyrouterOrigin)]).preview()).accounts, [])
  }
})

test("ChatAnywhere imports the nested accessToken from chatanywhere-session", async () => {
  const chatOrigin = "https://chatanywhere.tech"
  const store = memoryStore()
  const session = JSON.stringify({
    accessToken: token,
    refreshToken: "fixture-never-copy-refresh",
    user: { id: 991, email: "synthetic-private@example.invalid" },
  })
  const adapter = adapterFor([page({ "chatanywhere-session": session }, `${chatOrigin}/console/overview`, chatOrigin)], { store })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 1)
  assert.equal(preview.accounts[0].siteId, "chatanywhere")
  assert.equal(preview.accounts[0].preview.credentialKind, "bearer")
  assert.equal(preview.accounts[0].preview.uid, "9***")
  await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
  assert.deepEqual(store.getCredential(preview.accounts[0].id), { kind: "bearer", value: token })
  const spoof = `${chatOrigin}.evil.invalid`
  assert.deepEqual((await adapterFor([page({ "chatanywhere-session": session }, spoof, spoof)]).preview()).accounts, [])
})

test("NBAPI imports auth_token with auth_user identity and refresh metadata is not used", async () => {
  const nbOrigin = "https://nbapi.moyuhut.top"
  const nbToken = "fixture-nbapi-access-abcdefghijklmnop"
  const store = memoryStore()
  const adapter = adapterFor([page({
    auth_token: nbToken,
    auth_user: JSON.stringify({ id: 424, username: "fixture" }),
    refresh_token: "fixture-never-copy-refresh",
    token_expires_at: String(clock() + 600_000),
  }, `${nbOrigin}/checkin`, nbOrigin)], { store })
  const preview = await adapter.preview()
  assert.equal(preview.accounts.length, 1)
  assert.equal(preview.accounts[0].siteId, "nbapi")
  assert.equal(preview.accounts[0].preview.credentialKind, "bearer")
  assert.equal(preview.accounts[0].preview.uid, "4***")
  await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
  assert.deepEqual(store.getCredential(preview.accounts[0].id), { kind: "bearer", value: nbToken })
})

for (const [id, subOrigin] of [["qingxiang", "https://gogo.aiqingxiang.xyz"], ["apifuli", "https://apifuli.com"]]) {
  test(`${id} reuses Sub2API access/refresh import on its exact registered origin`, async () => {
    const store = memoryStore()
    const refresh = `fixture-refresh-${id}-abcdefghijklmnop`
    const values = { auth_token: token, refresh_token: refresh, auth_user: JSON.stringify({ id: 731 }) }
    const adapter = adapterFor([page(values, subOrigin, subOrigin)], { store })
    const preview = await adapter.preview()
    assert.equal(preview.accounts.length, 1)
    assert.equal(preview.accounts[0].siteId, id)
    await adapter.importAccounts({ scanId: preview.scanId, ids: [preview.accounts[0].id] })
    assert.deepEqual(store.getCredential(preview.accounts[0].id), { kind: "refresh", accessToken: token, refreshToken: refresh })
    const spoof = `${subOrigin}.evil.invalid`
    assert.deepEqual((await adapterFor([page(values, spoof, spoof)]).preview()).accounts, [])
  })
}
