import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { SITES } from "../lib/sites.mjs"

// Execute the shipped browser script, not a copy of its submit implementation.
// No real browser, credentials, filesystem writes, timers, or network are used.
const appSource = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8")
const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
const turn = () => new Promise(setImmediate)
const flush = async () => { for (let i = 0; i < 4; i++) await turn() }
// 导入/打开读取链路含多次 await（保存→渲染→额度→渲染），用更长的微任务排空确保收口。
const settle = async () => { for (let i = 0; i < 24; i++) await turn() }

class Element extends EventTarget {
  constructor(id, attrs = "") {
    super()
    this.id = id
    this.name = attrs.match(/\bname="([^"]*)"/)?.[1] || ""
    this.value = attrs.match(/\bvalue="([^"]*)"/)?.[1] || ""
    this.defaultValue = this.value
    this.hidden = /\bhidden\b/.test(attrs)
    this.required = /\brequired\b/.test(attrs)
    this.disabled = false
    this.checked = false
    this.textContent = ""
    this.dataset = {}
    this.options = []
    this.attributes = {}
    this.childNodes = []
    this.classList = { toggle() {}, add() {}, remove() {} }
  }
  set innerHTML(value) {
    this.markup = String(value)
    this.childNodes = []
    const options = [...this.markup.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)]
    if (options.length) {
      this.options = options.map((match) => {
        const option = new Element("", match[1])
        option.textContent = match[2]
        return option
      })
      this.value = this.options[0].value
    }
  }
  get innerHTML() { return this.markup || "" }
  get children() { return this.childNodes }
  appendChild(node) { this.childNodes.push(node); return node }
  remove() {}
  addEventListener(type, fn) { (this._handlers ||= {})[type] ||= []; this._handlers[type].push(fn) }
  dispatchEvent(ev) { for (const fn of [...(this._handlers?.[ev.type] || [])]) fn(ev); return true }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null }
  removeAttribute(name) { delete this.attributes[name] }
  focus() { this.focused = true }
  closest() { return null }
  querySelector(selector) {
    if (selector === 'option[value=""]') return this.options.find((o) => o.value === "") || null
    return null
  }
}

async function harness({ selectedSiteId = "omniai", save, checkin, balance, open, readSite, removeAccount } = {}) {
  const elements = new Map()
  for (const match of html.matchAll(/<(input|select|button|form|div|section|pre|p)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    elements.set("#" + match[3], new Element(match[3], match[2]))
  }
  // 粘贴导入表单是运行时 createElement 后 appendChild 到 #detail 的，输入框不在静态 HTML 里。
  let importInput = null
  const findImportInput = () => {
    const detail = elements.get("#detail")
    const present = (detail?.childNodes || []).some((c) => /id="token-import-secret"/.test(c.innerHTML || ""))
    if (!present) return null
    if (!importInput) importInput = new Element("token-import-secret")
    return importInput
  }
  const get = (selector) => {
    if (selector.startsWith("meta[")) return { content: "fixture-console-key" }
    if (selector === "#token-import-secret") return findImportInput()
    return elements.get(selector) || null
  }
  for (const match of html.matchAll(/<select\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) get("#" + match[1]).innerHTML = match[2]
  let resets = 0
  const form = get("#account-form")
  form.reset = () => {
    resets++
    for (const el of elements.values()) if (el.name) el.value = el.options.length ? el.options[0].value : el.defaultValue
  }
  form.reportValidity = form.checkValidity = () => [...elements.values()].every((el) => !el.name || el.disabled || !el.required || Boolean(el.value))
  const calls = []
  const state = {
    sites: SITES.map((s) => ({ ...s, accounts: 0, completed: {} })),
    selectedSiteId, accounts: [], events: [], history: [], quotaLedger: [],
    settings: { enabled: false, time: "08:00", siteEnabled: {} },
  }
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })
  const fetchStub = async (url, init = {}) => {
    const path = new URL(url).pathname
    const method = init.method || "GET"
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ path, method, body })
    if (path === "/api/state") return response(200, state)
    if (path === "/api/accounts") {
      const result = save ? await save(body) : null
      if (result) return response(result.status, result.body)
      const account = { id: "fixture-account", siteId: body.siteId, label: body.label || body.credential.username || "Fixture", credentialKind: body.credential.kind, hasSecret: true, enabled: true }
      state.accounts.push(account)
      return response(200, { ok: true, account })
    }
    if (path === "/api/checkin") {
      const result = checkin ? await checkin(body) : { outcome: "success", message: "Fixture login and check-in confirmed" }
      return response(200, { summary: { counts: { [result.outcome]: 1 } }, results: [{ accountId: body.accountId, ...result }] })
    }
    if (path === "/api/balance") {
      const result = balance ? await balance(body) : { outcome: "ok", message: "Fixture balance refreshed" }
      return response(200, { summary: { counts: { [result.outcome]: 1 } }, results: [{ accountId: body.accountIds?.[0], ...result }] })
    }
    if (path === "/api/open") {
      const result = open ? await open(body) : { ok: true }
      return response(200, result)
    }
    if (path === "/api/browser-accounts/read-site") {
      // 默认 supported:false 让 openSiteUrl 轮询首轮即收口，避免依赖真实定时器。
      const result = readSite ? await readSite(body) : { imported: 0, updated: 0, supported: false }
      return response(200, result)
    }
    if (method === "DELETE" && path.startsWith("/api/accounts/")) {
      const result = removeAccount ? await removeAccount(path) : { ok: true }
      return response(200, result)
    }
    assert.fail("Unexpected network operation: " + method + " " + path)
  }
  const context = {
    document: { querySelector: get, querySelectorAll: () => [], createElement: (tag) => new Element(tag), body: { classList: { toggle() {} } }, baseURI: "http://fixture.invalid/" },
    window: new EventTarget(), location: { reload() {} }, URL,
    FormData: class {
      constructor() { this.values = new Map([...elements.values()].filter((el) => el.name && !el.disabled).map((el) => [el.name, el.value])) }
      get(name) { return this.values.get(name) ?? null }
    },
    fetch: fetchStub, setTimeout: () => 0, clearTimeout() {},
  }
  vm.runInNewContext(appSource, context, { filename: "ui/app.js" })
  await flush()
  const chooseSite = async (id) => { get("#site").value = id; get("#site").dispatchEvent(new Event("change")); await flush() }
  const chooseKind = (kind) => { get("#kind").value = kind; get("#kind").dispatchEvent(new Event("change")) }
  const fill = (values) => { for (const [id, value] of Object.entries(values)) get("#" + id).value = value }
  const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }))
  const status = () => get("#account-status").textContent
  // 详情面板按钮经 event.target.closest("[data-act]") 分发，用合成 target 触发真实监听器。
  const clickDetail = (dataset) => {
    const button = { dataset, closest: (sel) => (sel === "[data-act]" ? button : null) }
    get("#detail").dispatchEvent({ type: "click", target: button })
  }
  const toasts = () => (get("#toast")?.childNodes || []).map((n) => n.textContent)
  const detail = () => get("#detail")?.innerHTML || ""
  const importForm = () => (get("#detail")?.childNodes || []).map((c) => c.innerHTML || "").find((m) => /id="token-import-secret"/.test(m)) || ""
  return { get, calls, fill, chooseSite, chooseKind, submit, status, resets: () => resets, clickDetail, toasts, detail, importForm }
}

const writes = (h, path = "/api/accounts") => h.calls.filter((c) => c.path === path)

test("actual UI saves then resets and refreshes after Event.currentTarget expires", async () => {
  const h = await harness()
  h.chooseKind("bearer")
  h.fill({ label: "Fixture", secret: "fixture-access" })
  h.submit()
  await flush()
  assert.equal(writes(h).length, 1)
  assert.equal(h.resets(), 1, "must retain form element before await")
  assert.ok(h.calls.filter((c) => c.path === "/api/state").length >= 2, "saved account must become visible")
  assert.doesNotMatch(h.status(), /Cannot read|TypeError/)
})

test("save failure preserves fields, shows persistent error, and permits retry", async () => {
  let fail = true
  const h = await harness({ save: async () => fail ? { status: 400, body: { error: "Fixture save rejected" } } : null })
  h.chooseKind("bearer")
  h.fill({ label: "Fixture", secret: "fixture-access" })
  h.submit()
  await flush()
  assert.equal(h.resets(), 0)
  assert.equal(h.get("#secret").value, "fixture-access")
  assert.match(h.status(), /Fixture save rejected/)
  assert.equal(h.get("#account-status").hidden, false)
  assert.equal(h.get("#save-account").disabled, false)
  fail = false
  h.submit()
  await flush()
  assert.equal(writes(h).length, 2)
  assert.equal(h.resets(), 1)
})

test("pending save disables submission and rejects duplicate submit events", async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const h = await harness({ save: async () => { await pending; return null } })
  h.chooseKind("bearer")
  h.fill({ label: "Fixture", secret: "fixture-access" })
  h.submit()
  await turn()
  assert.equal(h.get("#save-account").disabled, true)
  h.submit()
  await turn()
  assert.equal(writes(h).length, 1)
  release()
  await flush()
  assert.equal(h.get("#save-account").disabled, false)
})

test("userPassword saves before login/check-in and displays the detailed result", async () => {
  const h = await harness({ selectedSiteId: "agentrouter" })
  h.chooseKind("userPassword")
  h.fill({ label: "", username: "fixture-user", password: "fixture-pass" })
  h.submit()
  await flush()
  assert.equal(writes(h).length, 1)
  assert.equal(writes(h)[0].body.credential.kind, "userPassword")
  assert.equal(writes(h)[0].body.label, "fixture-user")
  assert.equal(writes(h, "/api/checkin").length, 1)
  assert.equal(writes(h, "/api/checkin")[0].body.accountId, "fixture-account")
  assert.ok(h.calls.findIndex((c) => c.path === "/api/accounts") < h.calls.findIndex((c) => c.path === "/api/checkin"))
  assert.match(h.status(), /Fixture login and check-in confirmed/)
})

test("refresh token is only saved and is not falsely reported as verified login", async () => {
  const h = await harness()
  h.chooseKind("refresh")
  h.fill({ label: "Fixture", secret: "fixture-refresh" })
  h.submit()
  await flush()
  assert.equal(writes(h)[0].body.credential.refreshToken, "fixture-refresh")
  assert.equal(writes(h, "/api/checkin").length, 0)
  assert.match(h.status(), /未验证/)
})

test("site authKinds select a compatible credential and hide unsupported choices", async () => {
  const h = await harness()
  await h.chooseSite("agentrouter")
  assert.equal(h.get("#kind").value, "bearer")
  h.chooseKind("userPassword")
  assert.equal(h.get("#username").hidden, false)
  assert.equal(h.get("#password").hidden, false)
  assert.equal(h.get("#secret").hidden, true)
  for (const option of h.get("#kind").options) {
    if (!["userPassword", "bearer"].includes(option.value)) assert.ok(option.disabled || option.hidden, "unsupported option " + option.value)
  }
  await h.chooseSite("omniai")
  assert.ok(["bearer", "refresh"].includes(h.get("#kind").value))
  assert.equal(h.get("#username").hidden, true)
})

test("missing username or password is visible locally without a save request", async () => {
  const h = await harness({ selectedSiteId: "agentrouter" })
  h.chooseKind("userPassword")
  h.fill({ username: "fixture-user", password: "" })
  h.submit()
  await flush()
  assert.equal(writes(h).length, 0)
  assert.match(h.status(), /用户名|密码/)
  assert.equal(h.get("#account-status").hidden, false)
})

test("login rejection remains visible instead of a generic saved/success message", async () => {
  const h = await harness({ selectedSiteId: "agentrouter", checkin: async () => ({ outcome: "login_required", message: "Fixture username or password rejected" }) })
  h.chooseKind("userPassword")
  h.fill({ username: "fixture-user", password: "fixture-pass" })
  h.submit()
  await flush()
  assert.equal(writes(h, "/api/checkin").length, 1)
  assert.match(h.status(), /Fixture username or password rejected/)
})

/* ─── 六站 UI 导入入口：粘贴 API / Cookie 导入行为 ─── */

const SECRET = "sk-FIXTURE-DO-NOT-LEAK-9f3a7c"
const COOKIE = "session=FIXTURE-COOKIE-DO-NOT-LEAK-4b8e1d; acw_sc__v2=xyz"
const noLeak = (h, secret) => {
  for (const t of h.toasts()) assert.ok(!t.includes(secret), "toast 泄露凭据：" + t)
  assert.ok(!h.detail().includes(secret), "详情面板泄露凭据")
  assert.ok(!h.importForm().includes(secret), "导入表单泄露凭据")
}

test("bearer+cookie 站点详情同时给出 API 与 Cookie 两个粘贴导入按钮", async () => {
  for (const siteId of ["anyrouter", "openastra", "apicn", "freegg", "taotao"]) {
    const h = await harness({ selectedSiteId: siteId })
    const d = h.detail()
    assert.match(d, /data-act="start-import-token"[^>]*data-kind="bearer"/, siteId + " 缺少 API 密钥导入按钮")
    assert.match(d, /data-act="start-import-token"[^>]*data-kind="cookie"/, siteId + " 缺少 Cookie 导入按钮")
    assert.match(d, /粘贴 API 密钥导入/, siteId)
    assert.match(d, /粘贴 Cookie 导入/, siteId)
  }
})

test("点击 API 导入按钮展开 Bearer 表单，保存并验证额度，toast 不泄露密钥", async () => {
  const h = await harness({ selectedSiteId: "anyrouter", balance: async () => ({ outcome: "ok", message: "Fixture balance ok" }) })
  h.clickDetail({ act: "start-import-token", siteId: "anyrouter", kind: "bearer" })
  assert.match(h.importForm(), /API 密钥（Bearer Token）/, "应展开 Bearer 粘贴表单")
  assert.match(h.importForm(), /data-act="import-token"[^>]*data-kind="bearer"/)
  const input = h.get("#token-import-secret")
  assert.ok(input, "粘贴输入框应存在")
  input.value = SECRET
  h.clickDetail({ act: "import-token", siteId: "anyrouter", kind: "bearer" })
  await settle()
  const saved = writes(h).filter((c) => c.method === "POST")
  assert.equal(saved.length, 1, "只提交一次保存")
  assert.equal(saved[0].body.siteId, "anyrouter")
  assert.equal(saved[0].body.credential.kind, "bearer")
  assert.equal(saved[0].body.credential.value, SECRET, "凭据只提交给本机服务")
  assert.equal(writes(h, "/api/balance").length, 1, "保存后应验证额度")
  assert.equal(writes(h, "/api/balance")[0].body.accountIds[0], "fixture-account")
  assert.ok(h.toasts().some((t) => /验证成功：额度已更新/.test(t)), "应有验证成功 toast：" + JSON.stringify(h.toasts()))
  assert.equal(input.value, "", "保存后清空粘贴输入，不回填")
  noLeak(h, SECRET)
})

test("点击 Cookie 导入按钮展开 Cookie 表单，按 cookie 凭据保存，toast 不泄露 Cookie", async () => {
  const h = await harness({ selectedSiteId: "openastra", balance: async () => ({ outcome: "ok", message: "Fixture balance ok" }) })
  h.clickDetail({ act: "start-import-token", siteId: "openastra", kind: "cookie" })
  assert.match(h.importForm(), /Cookie 会话/, "应展开 Cookie 粘贴表单")
  assert.match(h.importForm(), /data-act="import-token"[^>]*data-kind="cookie"/)
  const input = h.get("#token-import-secret")
  input.value = COOKIE
  h.clickDetail({ act: "import-token", siteId: "openastra", kind: "cookie" })
  await settle()
  const saved = writes(h).filter((c) => c.method === "POST")
  assert.equal(saved.length, 1)
  assert.equal(saved[0].body.credential.kind, "cookie")
  assert.equal(saved[0].body.credential.value, COOKIE)
  assert.ok(h.toasts().some((t) => /验证成功：额度已更新/.test(t)))
  assert.equal(input.value, "")
  noLeak(h, COOKIE)
})

test("仅 bearer 的 ChatAnywhere 只展开 API 表单，不出现 Cookie 导入按钮", async () => {
  const h = await harness({ selectedSiteId: "chatanywhere" })
  assert.match(h.detail(), /data-act="start-import-token"[^>]*data-kind="bearer"/)
  assert.doesNotMatch(h.detail(), /data-act="start-import-token"[^>]*data-kind="cookie"/)
  assert.doesNotMatch(h.detail(), /粘贴 Cookie 导入/)
  h.clickDetail({ act: "start-import-token", siteId: "chatanywhere", kind: "bearer" })
  assert.match(h.importForm(), /API 密钥（Bearer Token）/)
})

test("空粘贴被本地拦截：提示先粘贴且不发保存请求", async () => {
  const h = await harness({ selectedSiteId: "anyrouter" })
  h.clickDetail({ act: "start-import-token", siteId: "anyrouter", kind: "bearer" })
  h.get("#token-import-secret").value = "   "
  h.clickDetail({ act: "import-token", siteId: "anyrouter", kind: "bearer" })
  await settle()
  assert.equal(writes(h).filter((c) => c.method === "POST").length, 0, "空凭据不得提交")
  assert.ok(h.toasts().some((t) => /请先粘贴 API 密钥/.test(t)))
  h.clickDetail({ act: "cancel-import-token" })
  h.clickDetail({ act: "start-import-token", siteId: "anyrouter", kind: "cookie" })
  h.get("#token-import-secret").value = ""
  h.clickDetail({ act: "import-token", siteId: "anyrouter", kind: "cookie" })
  await settle()
  assert.ok(h.toasts().some((t) => /请先粘贴 Cookie/.test(t)))
  assert.equal(writes(h).filter((c) => c.method === "POST").length, 0)
})

test("保存被拒：导入失败 toast 可见且不泄露凭据，输入保留可重试", async () => {
  const h = await harness({ selectedSiteId: "anyrouter", save: async () => ({ status: 400, body: { error: "Fixture 拒绝保存该凭据" } }) })
  h.clickDetail({ act: "start-import-token", siteId: "anyrouter", kind: "bearer" })
  const input = h.get("#token-import-secret")
  input.value = SECRET
  h.clickDetail({ act: "import-token", siteId: "anyrouter", kind: "bearer" })
  await settle()
  assert.ok(h.toasts().some((t) => /导入失败：Fixture 拒绝保存该凭据/.test(t)), "应有导入失败 toast：" + JSON.stringify(h.toasts()))
  assert.equal(writes(h, "/api/balance").length, 0, "保存失败不应继续验证额度")
  noLeak(h, SECRET)
})

test("额度硬失败：撤销已保存账号，撤销 toast 不泄露凭据", async () => {
  const h = await harness({
    selectedSiteId: "apicn",
    balance: async () => ({ outcome: "login_required", message: "Fixture 凭据无效需重新登录" }),
  })
  h.clickDetail({ act: "start-import-token", siteId: "apicn", kind: "bearer" })
  h.get("#token-import-secret").value = SECRET
  h.clickDetail({ act: "import-token", siteId: "apicn", kind: "bearer" })
  await settle()
  const deletes = h.calls.filter((c) => c.method === "DELETE" && c.path === "/api/accounts/fixture-account")
  assert.equal(deletes.length, 1, "硬失败应撤销保存")
  assert.ok(h.toasts().some((t) => /未通过验证，已撤销保存：Fixture 凭据无效需重新登录/.test(t)), "应有撤销 toast：" + JSON.stringify(h.toasts()))
  noLeak(h, SECRET)
})

test("取消粘贴导入收起表单，不提交任何凭据", async () => {
  const h = await harness({ selectedSiteId: "anyrouter" })
  h.clickDetail({ act: "start-import-token", siteId: "anyrouter", kind: "bearer" })
  assert.ok(h.importForm(), "表单应展开")
  h.get("#token-import-secret").value = SECRET
  h.clickDetail({ act: "cancel-import-token" })
  assert.equal(h.importForm(), "", "取消后表单应收起")
  assert.equal(h.get("#token-import-secret"), null, "取消后输入框应移除")
  assert.equal(writes(h).filter((c) => c.method === "POST").length, 0)
  noLeak(h, SECRET)
})

/* ─── 打开并读取登录态 ─── */

test("打开并读取：命中登录态只回显新增/更新数量，不泄露凭据", async () => {
  const h = await harness({
    selectedSiteId: "anyrouter",
    readSite: async () => ({ imported: 2, updated: 1 }),
  })
  const href = h.detail().match(/data-act="open-site"[^>]*data-url="([^"]+)"/)?.[1]
  assert.ok(href, "详情应给出打开并读取按钮")
  h.clickDetail({ act: "open-site", siteId: "anyrouter", url: href })
  await settle()
  const opened = h.calls.filter((c) => c.path === "/api/open")
  assert.equal(opened.length, 1)
  assert.equal(opened[0].body.siteId, "anyrouter")
  assert.equal(opened[0].body.url, href)
  const reads = h.calls.filter((c) => c.path === "/api/browser-accounts/read-site")
  assert.ok(reads.length >= 1, "应轮询读取登录态")
  assert.equal(reads[0].body.refresh, true)
  assert.ok(h.toasts().some((t) => /已打开并读取登录态：新增 2，更新 1/.test(t)), "应回显数量：" + JSON.stringify(h.toasts()))
  for (const t of h.toasts()) assert.ok(!/sk-|session=|Bearer\s+[A-Za-z0-9]/.test(t), "读取提示不得含凭据样值：" + t)
})

test("打开并读取：HttpOnly Cookie 读不到时引导粘贴并展开导入表单", async () => {
  const h = await harness({ selectedSiteId: "anyrouter", readSite: async () => ({ imported: 0, updated: 0, needsCookie: true }) })
  const href = h.detail().match(/data-act="open-site"[^>]*data-url="([^"]+)"/)?.[1]
  h.clickDetail({ act: "open-site", siteId: "anyrouter", url: href })
  await settle()
  assert.ok(h.toasts().some((t) => /调试浏览器/.test(t) && /粘贴导入/.test(t)), "应引导用调试浏览器或粘贴导入：" + JSON.stringify(h.toasts()))
  assert.ok(h.importForm(), "needsCookie 应自动展开粘贴导入表单")
  assert.equal(writes(h).filter((c) => c.method === "POST" && c.path === "/api/accounts").length, 0, "引导阶段不提交凭据")
})

test("打开并读取：无可导入登录态时给出可粘贴类型提示", async () => {
  const h = await harness({ selectedSiteId: "freegg", readSite: async () => ({ imported: 0, updated: 0, supported: false, message: "Fixture 未读到登录态" }) })
  const href = h.detail().match(/data-act="open-site"[^>]*data-url="([^"]+)"/)?.[1]
  h.clickDetail({ act: "open-site", siteId: "freegg", url: href })
  await settle()
  assert.ok(h.toasts().some((t) => /Fixture 未读到登录态/.test(t) && /可粘贴/.test(t)), "应提示可粘贴类型：" + JSON.stringify(h.toasts()))
})

test("打开失败：错误 toast 可见且不泄露凭据", async () => {
  const h = await harness({ selectedSiteId: "anyrouter", open: async () => { throw new Error("Fixture 打开站点失败") } })
  const href = h.detail().match(/data-act="open-site"[^>]*data-url="([^"]+)"/)?.[1]
  h.clickDetail({ act: "open-site", siteId: "anyrouter", url: href })
  await settle()
  assert.ok(h.toasts().some((t) => /打开失败/.test(t) && /Fixture 打开站点失败/.test(t)), "应有打开失败 toast：" + JSON.stringify(h.toasts()))
  assert.equal(h.calls.filter((c) => c.path === "/api/browser-accounts/read-site").length, 0, "打开失败后不应继续读取")
})
