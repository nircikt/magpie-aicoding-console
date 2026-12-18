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
    this.classList = { toggle() {}, add() {}, remove() {} }
  }
  set innerHTML(value) {
    this.markup = value
    const options = [...String(value).matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)]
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
  setAttribute(name, value) { this.attributes[name] = String(value) }
  removeAttribute(name) { delete this.attributes[name] }
  focus() { this.focused = true }
}

async function harness({ selectedSiteId = "omniai", save, checkin } = {}) {
  const elements = new Map()
  for (const match of html.matchAll(/<(input|select|button|form|div|section|pre|p)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    elements.set("#" + match[3], new Element(match[3], match[2]))
  }
  const get = (selector) => {
    if (selector.startsWith("meta[")) return { content: "fixture-console-key" }
    assert.ok(elements.has(selector), "Unexpected selector: " + selector)
    return elements.get(selector)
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
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ path, method: init.method || "GET", body })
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
    assert.fail("Unexpected network operation: " + path)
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
  return { get, calls, fill, chooseSite, chooseKind, submit, status, resets: () => resets }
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
