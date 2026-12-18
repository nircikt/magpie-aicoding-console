import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { SITES } from "../lib/sites.mjs"

// 行为级回归：在 vm 沙箱里执行真实 ui/app.js（追加测试桥，不改发布文件），
// 用 DOM stub 断言筛选保持、busy 守卫、排序次数、乱序丢弃、CSV 中和、焦点归还等真实行为。
const appSource = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8")
const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
const css = readFileSync(new URL("../ui/style.css", import.meta.url), "utf8")

const turn = () => new Promise(setImmediate)
const flush = async () => { for (let i = 0; i < 12; i += 1) await turn() }

// 统计排序调用：区分全量 ledger sort（元素带 beforeQuota/afterQuota/apiStatus）与账号排序。
const SORT_PRELUDE = [
  "globalThis.__sorts = { ledger: 0, account: 0, other: 0 };",
  "{",
  "  const orig = Array.prototype.sort;",
  "  Array.prototype.sort = function (...args) {",
  "    const s = this[0];",
  "    if (s && typeof s === 'object' && ('beforeQuota' in s || 'afterQuota' in s || 'apiStatus' in s)) globalThis.__sorts.ledger++;",
  "    else if (s && typeof s === 'object' && (('a' in s && 'key' in s) || ('siteId' in s && 'label' in s))) globalThis.__sorts.account++;",
  "    else globalThis.__sorts.other++;",
  "    return orig.apply(this, args);",
  "  };",
  "}",
].join("\n")

const BRIDGE = [
  ";globalThis.__t = {",
  "  get current() { return current }, set current(v) { current = v },",
  "  get busy() { return busy },",
  "  get sortKey() { return sortKey }, set sortKey(v) { sortKey = v },",
  "  get sortDir() { return sortDir }, set sortDir(v) { sortDir = v },",
  "  get historyExtra() { return historyExtra },",
  "  get historyDone() { return historyDone },",
  "  get drawerId() { return drawerId },",
  "  get editingId() { return editingId },",
  "  get editDirty() { return editDirty }, set editDirty(v) { editDirty = v },",
  "  get accountDirty() { return accountDirty }, set accountDirty(v) { accountDirty = v },",
  "  get cmdIndex() { return cmdIndex },",
  "  get cmdItems() { return cmdItems },",
  "  get modalStack() { return modalStack },",
  "  get schedulerError() { return schedulerError },",
  "  get selectedAccounts() { return selectedAccounts },",
  "  selectAccounts(ids) { for (const id of ids) selectedAccounts.add(id) },",
  "  render, setPanel, renderAll, renderFilters, renderAccounts, renderDrawer, renderHistory, renderLedger,",
  "  openDrawer, closeDrawer, openCmd, closeCmd, renderCmd, cmdKeyNav, runCmd,",
  "  openEditor, closeEditor, submitAccount, submitEdit, submitSettings,",
  "  loadMoreHistory, loadScheduler, historyCursor, csvCell, exportLedgerCsv, exportHistoryCsv,",
  "  formDirty, setBusy, askAction, finishAction, submitAction, runBulk, bulkProfile, api,",
  "  filteredAccounts, latestBalances, deleteAccount, mutateAccount, runCheckin, runBalance, fatal,",
  "}",
].join("\n")

class Element extends EventTarget {
  constructor(id, attrs = "", doc = null) {
    super()
    this.id = id
    this.doc = doc
    this.name = attrs.match(/\bname="([^"]*)"/)?.[1] || ""
    this.value = attrs.match(/\bvalue="([^"]*)"/)?.[1] || ""
    this.defaultValue = this.value
    this.hidden = /\bhidden\b/.test(attrs)
    this.required = /\brequired\b/.test(attrs)
    this.disabled = false
    this.checked = false
    this.textContent = ""
    this.dataset = {}
    for (const m of attrs.matchAll(/\bdata-([a-z-]+)="([^"]*)"/g)) {
      const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      this.dataset[key] = m[2]
    }
    this.options = []
    this.attributes = {}
    this.childNodes = []
    this.sets = 0
    this.inert = false
    this.className = ""
    const classes = new Set((attrs.match(/\bclass="([^"]*)"/)?.[1] || "").split(/\s+/).filter(Boolean))
    this.classList = {
      toggle: (name, force) => {
        const want = force === undefined ? !classes.has(name) : Boolean(force)
        if (want) classes.add(name); else classes.delete(name)
        this.className = [...classes].join(" ")
        return want
      },
      add: (...names) => { for (const n of names) classes.add(n); this.className = [...classes].join(" ") },
      remove: (...names) => { for (const n of names) classes.delete(n); this.className = [...classes].join(" ") },
      contains: (name) => classes.has(name),
    }
  }
  set innerHTML(value) {
    this.markup = String(value)
    this.sets += 1
    const options = [...this.markup.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)]
    if (options.length) {
      this.options = options.map((match) => {
        const option = new Element("", match[1], this.doc)
        option.textContent = match[2]
        option.outerHTML = `<option value="${option.value}">${option.textContent}</option>`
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
  focus() { this.focused = true; if (this.doc) this.doc.activeElement = this }
  click() { if (this.doc) this.doc.lastClick = this }
  scrollIntoView() {}
  setCustomValidity() {}
  reportValidity() {}
  querySelector(selector) {
    if (selector === 'option[value=""]') return this.options.find((o) => o.value === "") || null
    return null
  }
  closest() { return null }
}

function siteStates(completed = {}) {
  return SITES.map((site) => ({ ...site, accounts: 0, completed: completed[site.id] || {}, lastResult: null, nextAt: null, retryAt: null, reviewAt: null }))
}
function stateOf(overrides = {}) {
  return {
    service: "magpie-aicoding-console", version: "fixture", instance: "fixture", running: false,
    settings: { enabled: false, time: "08:00", locale: "zh-CN", siteEnabled: {}, autoRetry: { delaysMin: [5] }, balanceReview: { delaysMin: [5] } },
    selectedSiteId: "chatflows", today: "2026-12-18",
    sites: siteStates(), accounts: [], quotaLedger: [], history: [], events: [],
    ...overrides,
  }
}
const account = (over = {}) => ({
  id: "a1", siteId: "chatflows", label: "账号一", enabled: true, hasSecret: true,
  credentialKind: "bearer", source: "manual", tags: [], group: "", note: "", metadata: {},
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  credentialExpiresAt: null, credentialUpdatedAt: null,
  ...over,
})
const ledgerRow = (over = {}) => ({
  siteId: "chatflows", accountId: "a1", day: "2026-12-17", apiStatus: "success",
  beforeQuota: 100000, afterQuota: 600000, timestamp: 1000, updatedAt: 1000,
  account: { id: "a1", username: "fixture-user" }, ...over,
})
const historyRow = (over = {}) => ({
  siteId: "chatflows", accountId: "a1", outcome: "success", message: "ok", reason: "auto", timestamp: 1000, day: "2026-12-17", ...over,
})

// routes: path -> (url, init) => {status, body} | Promise；未匹配路径默认报错。
async function boot({ state = stateOf(), routes = {}, timers = "record", sessionStorageSeed = null, cloneState = true } = {}) {
  const elements = new Map()
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    elements.set("#" + match[3], new Element(match[3], match[2]))
  }
  const doc = {
    activeElement: null,
    lastClick: null,
    listeners: {},
    querySelector(selector) {
      if (selector.startsWith("meta[")) return { content: "fixture-console-key" }
      if (elements.has(selector)) return elements.get(selector)
      const cmdOpt = selector.match(/^#(cmd-opt-\d+)$/)
      if (cmdOpt && (elements.get("#cmd-list")?.innerHTML || "").includes(`id="${cmdOpt[1]}"`)) {
        const stub = new Element(cmdOpt[1], "", doc)
        elements.set(selector, stub)
        return stub
      }
      return null
    },
    querySelectorAll(selector) {
      if (selector.includes("#action-dialog")) {
        const input = elements.get("#action-input")
        return [input, elements.get("#action-cancel"), elements.get("#action-confirm")].filter((el) => el && !el.hidden && !el.disabled)
      }
      if (selector.includes("#cmd-layer")) return [elements.get("#cmd-input")].filter(Boolean)
      if (selector === "#account-drawer [data-drawer-act]") {
        const markup = elements.get("#drawer-body")?.innerHTML || ""
        return [...markup.matchAll(/data-drawer-act="([^"]+)" data-id="([^"]+)"/g)].map((m) => {
          const el = new Element("", "", doc)
          el.dataset.drawerAct = m[1]
          el.dataset.id = m[2]
          return el
        })
      }
      if (selector.includes("#account-drawer")) return [elements.get("#drawer-close")].filter(Boolean)
      return []
    },
    createElement: (tag) => new Element(tag, "", doc),
    addEventListener(type, fn) { (doc.listeners[type] ||= []).push(fn) },
    baseURI: "http://fixture.invalid/",
    visibilityState: "visible",
    documentElement: { dataset: {} },
    dataset: {},
  }
  for (const el of elements.values()) el.doc = doc
  for (const match of html.matchAll(/<select\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const el = elements.get("#" + match[1])
    if (el) el.innerHTML = match[2]
  }
  const sidebar = new Element("sidebar", "", doc)
  const workspace = new Element("workspace", "", doc)
  elements.set("#sidebar", sidebar)
  elements.set("#workspace", workspace)
  const body = new Element("body", "", doc)
  body.childNodes = [sidebar, workspace, elements.get("#drawer-scrim"), elements.get("#account-drawer"), elements.get("#cmd-layer"), elements.get("#action-dialog"), elements.get("#toast")]
  doc.body = body
  doc.activeElement = body

  const form = elements.get("#account-form")
  form.reset = () => { for (const el of elements.values()) if (el.name) el.value = el.options.length ? el.options[0].value : el.defaultValue }
  const validity = () => [...elements.values()].every((el) => !el.name || el.disabled || !el.required || Boolean(el.value))
  form.reportValidity = form.checkValidity = validity
  const editForm = elements.get("#edit-form")
  editForm.reportValidity = editForm.checkValidity = () => true
  const settingsForm = elements.get("#settings-form")
  settingsForm.reportValidity = settingsForm.checkValidity = () => true
  const actionForm = elements.get("#action-form")
  actionForm.reportValidity = actionForm.checkValidity = () => true

  const timerQueue = []
  const setTimeoutStub = (fn, ms) => { timerQueue.push({ fn, ms, cleared: false }); return timerQueue.length }
  const clearTimeoutStub = (id) => { if (id && timerQueue[id - 1]) timerQueue[id - 1].cleared = true }
  const fireTimer = (ms) => {
    const pending = timerQueue.filter((t) => t && !t.cleared && t.ms === ms)
    assert.ok(pending.length, "没有待触发的 " + ms + "ms 定时器")
    for (const entry of pending) { entry.cleared = true; entry.fn() }
  }

  const storage = (seed) => {
    const map = new Map(seed ? Object.entries(seed) : [])
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), _map: map }
  }
  const sessionStorageStub = storage(sessionStorageSeed)
  const localStorageStub = storage()
  const reloads = { count: 0 }
  const blobs = new Map()
  let blobSeq = 0
  class FixtureBlob { constructor(parts, opts = {}) { this.text = parts.join(""); this.type = opts.type || "" } }
  class FixtureURL extends URL {}
  FixtureURL.createObjectURL = (blob) => { const url = "blob:fixture-" + (++blobSeq); blobs.set(url, blob); return url }
  FixtureURL.revokeObjectURL = () => {}

  const calls = []
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body })
  const fetchStub = async (url, init = {}) => {
    const parsed = new URL(url)
    const path = parsed.pathname
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ path, method: init.method || "GET", body, search: parsed.searchParams, signal: init.signal })
    const route = routes[path]
    if (route) {
      const result = await route(parsed, init, body)
      if (result && typeof result.then === "function") return result
      if (result && result.status !== undefined) return response(result.status, result.body)
      return response(200, result)
    }
    if (path === "/api/state") return response(200, cloneState ? structuredClone(state) : state)
    throw new Error("unexpected request: " + path)
  }

  const win = new EventTarget()
  win.matchMedia = () => ({ matches: false, addEventListener() {} })
  win.scrollTo = () => {}
  const context = {
    document: doc, window: win, location: { reload: () => { reloads.count += 1 }, replace: () => {} },
    URL: FixtureURL, Blob: FixtureBlob, FormData: class {
      constructor() { this.values = new Map([...elements.values()].filter((el) => el.name && !el.disabled).map((el) => [el.name, el.value])) }
      get(name) { return this.values.get(name) ?? null }
    },
    fetch: fetchStub, setTimeout: setTimeoutStub, clearTimeout: clearTimeoutStub,
    sessionStorage: sessionStorageStub, localStorage: localStorageStub,
    AbortController, Event, structuredClone,
  }
  vm.runInNewContext(SORT_PRELUDE + "\n" + appSource + "\n" + BRIDGE, context, { filename: "ui/app.js" })
  await flush()

  const el = (id) => elements.get(id)
  const markup = (id) => elements.get(id)?.innerHTML || ""
  const toasts = () => (el("#toast")?.childNodes || []).map((n) => n.textContent)
  const key = (event) => {
    const ev = { preventDefault() { this.defaultPrevented = true }, defaultPrevented: false, target: doc.activeElement, ...event }
    for (const fn of doc.listeners.keydown || []) fn(ev)
    return ev
  }
  const submit = (id) => elements.get(id).dispatchEvent(new Event("submit", { cancelable: true }))
  const input = (id) => elements.get(id).dispatchEvent(new Event("input"))
  const stateCalls = () => calls.filter((c) => c.path === "/api/state").length
  return { el, markup, toasts, key, submit, input, calls, stateCalls, context, t: context.__t, sorts: context.__sorts, reloads, fireTimer, timerQueue, blobs, doc, elements, sessionStorage: sessionStorageStub }
}

/* ─── P0-10 结果筛选保持 ─── */

test("ui_result_filter_survives_refresh：历史与账本结果筛选在刷新后保持", async () => {
  const state = stateOf({ history: [historyRow({ outcome: "failed" }), historyRow({ outcome: "success", timestamp: 900 })], quotaLedger: [ledgerRow({ apiStatus: "error" }), ledgerRow({ apiStatus: "success", timestamp: 900 })] })
  const h = await boot({ state })
  h.el("#history-result").value = "failed"
  h.el("#ledger-result").value = "error"
  await h.t.render()
  assert.equal(h.el("#history-result").value, "failed", "刷新不得重置历史结果筛选")
  assert.equal(h.el("#ledger-result").value, "error", "刷新不得重置账本结果筛选")
  assert.equal(h.el("#history-site").value, "", "站点筛选默认仍为全部")
})

test("结果筛选值在新数据中消失时回落到全部（与站点下拉同规则）", async () => {
  const state = stateOf({ history: [historyRow({ outcome: "failed" })] })
  const h = await boot({ state })
  h.el("#history-result").value = "failed"
  state.history = [historyRow({ outcome: "success" })]
  await h.t.render()
  assert.equal(h.el("#history-result").value, "", "选项不存在时回落全部而不是保留死值")
})

/* ─── P0-11 busy 守卫与保存链路 ─── */

test("ui_save_account_blocks_concurrent_writes：保存期间 busy，挡住并发写与轮询", async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const h = await boot({ routes: { "/api/accounts": async () => { await pending; return { status: 200, body: { ok: true, account: account({ id: "new-1" }) } } } } })
  h.el("#kind").value = "bearer"
  h.el("#secret").value = "fixture-token"
  h.submit("#account-form")
  await turn()
  assert.equal(h.t.busy, true, "保存期间必须 busy")
  assert.equal(h.el("#save-account").disabled, true)
  assert.equal(h.el("#refresh").disabled, true, "刷新按钮纳入 busy 禁用")
  assert.equal(h.el("#account-form").getAttribute("aria-busy"), "true")
  assert.equal(h.t.formDirty(), true, "formDirty 必须读表单自身 aria-busy")
  const before = h.calls.filter((c) => c.path === "/api/checkin").length
  await h.t.runCheckin({})
  assert.equal(h.calls.filter((c) => c.path === "/api/checkin").length, before, "busy 期间一键签到被拒绝")
  h.submit("#account-form")
  await turn()
  assert.equal(h.calls.filter((c) => c.path === "/api/accounts" && c.method === "POST").length, 1, "重复提交被拒绝")
  release()
  await flush()
  assert.equal(h.t.busy, false)
  assert.equal(h.el("#save-account").disabled, false)
  assert.equal(h.el("#account-form").getAttribute("aria-busy"), null)
  assert.equal(h.t.formDirty(), false)
})

test("formDirty 直接读表单自身 aria-busy 属性（后代选择器回归）", async () => {
  const h = await boot()
  assert.equal(h.t.formDirty(), false)
  h.el("#account-form").setAttribute("aria-busy", "true")
  assert.equal(h.t.formDirty(), true, "属性在表单自身，不是后代")
  h.el("#account-form").removeAttribute("aria-busy")
  assert.equal(h.t.formDirty(), false)
})

test("setBusy 禁用清单包含保存账号按钮", async () => {
  const h = await boot()
  h.t.setBusy(true)
  assert.equal(h.el("#save-account").disabled, true)
  h.t.setBusy(false)
  assert.equal(h.el("#save-account").disabled, false)
})

/* ─── P1-35 渲染性能与数字感知排序 ─── */

test("一次刷新的全量 ledger sort 降为 0，总排序次数为个位数", async () => {
  const accounts = Array.from({ length: 300 }, (_, i) => account({ id: "acc-" + i, label: "账号" + i, updatedAt: "2026-12-0" + (i % 9 + 1) + "T00:00:00.000Z" }))
  const quotaLedger = Array.from({ length: 300 }, (_, i) => ledgerRow({ accountId: "acc-" + i, account: { id: "acc-" + i, username: "u" + i }, afterQuota: 100000 + i * 1000, timestamp: 1000 + i }))
  const h = await boot({ state: stateOf({ accounts, quotaLedger }) })
  h.t.setPanel("accounts")
  h.t.sortKey = "balance"
  h.t.sortDir = -1
  await flush()
  h.sorts.ledger = 0; h.sorts.account = 0; h.sorts.other = 0
  await h.t.render()
  await flush()
  assert.equal(h.sorts.ledger, 0, "余额索引单趟构建，不得再全量排序 ledger")
  assert.ok(h.sorts.account <= 4, "账号排序应为 decorate-sort-undecorate 的个位数，实际 " + h.sorts.account)
  assert.ok(h.sorts.ledger + h.sorts.account + h.sorts.other <= 10, "总排序次数应为个位数")
  const rows = h.t.filteredAccounts()
  assert.equal(rows[0].id, "acc-299", "余额降序语义保持")
})

test("排序数字感知：账号2 排在 账号10 前", async () => {
  const accounts = [account({ id: "x10", label: "账号10" }), account({ id: "x2", label: "账号2" }), account({ id: "x1", label: "账号1" })]
  const h = await boot({ state: stateOf({ accounts }) })
  const rows = h.t.filteredAccounts()
  assert.deepEqual(Array.from(rows, (a) => a.label), ["账号1", "账号2", "账号10"])
})

test("隐藏面板跳过渲染，切回时补渲染", async () => {
  const h = await boot({ state: stateOf({ accounts: [account()] }) })
  const accountsSets = h.el("#accounts").sets
  const ledgerSets = h.el("#ledger").sets
  await h.t.render()
  assert.equal(h.el("#accounts").sets, accountsSets, "overview 活跃时不重绘账号面板")
  assert.equal(h.el("#ledger").sets, ledgerSets, "overview 活跃时不重绘账本面板")
  h.t.setPanel("accounts")
  assert.equal(h.el("#accounts").sets, accountsSets + 1, "切回账号面板补渲染")
  h.t.setPanel("ledger")
  assert.equal(h.el("#ledger").sets, ledgerSets + 1, "切回账本面板补渲染")
})

/* ─── P1-36 超时、乱序丢弃、站点卡片 busy ─── */

test("api 读请求 15 秒超时并真正 abort，写请求 45 秒", async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
  })
  const h = await boot({ routes: { "/api/state": hang, "/api/checkin": hang } })
  const readPromise = h.t.api("/api/state").catch((e) => e.message)
  h.fireTimer(15000)
  assert.match(await readPromise, /超时（15 秒）/, "读超时应为 15 秒且归因为超时")
  const writePromise = h.t.api("/api/checkin", { method: "POST", body: "{}" }).catch((e) => e.message)
  h.fireTimer(45000)
  assert.match(await writePromise, /超时（45 秒）/, "写超时应为 45 秒")
})

test("写超时后 busy 释放，不再永冻", async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
  })
  const h = await boot({ routes: { "/api/checkin": hang } })
  const running = h.t.runCheckin({})
  await turn()
  assert.equal(h.t.busy, true)
  h.fireTimer(45000)
  await running
  assert.equal(h.t.busy, false, "超时后必须解除 busy")
  assert.ok(h.toasts().some((t) => /超时/.test(t)), "超时有可见提示")
})

test("乱序响应被丢弃：后发先至的刷新不被过期响应覆盖", async () => {
  let resolveOld, resolveNew
  const oldPending = new Promise((r) => { resolveOld = r })
  const newPending = new Promise((r) => { resolveNew = r })
  let stateCall = 0
  const h = await boot({ routes: { "/api/state": () => {
    stateCall += 1
    if (stateCall === 1) return oldPending
    if (stateCall === 2) return newPending
    return { status: 200, body: stateOf({ accounts: [account({ label: "最新帧" })] }) }
  } } })
  stateCall = 0
  const first = h.t.render()
  const second = h.t.render()
  resolveNew({ status: 200, body: stateOf({ accounts: [account({ label: "最新帧" })] }) })
  await second
  resolveOld({ status: 200, body: stateOf({ accounts: [account({ label: "过期帧" })] }) })
  await first
  assert.equal(h.t.current.accounts[0].label, "最新帧", "过期响应必须被丢弃")
  h.t.setPanel("accounts")
  assert.match(h.markup("#accounts"), /最新帧/)
  assert.doesNotMatch(h.markup("#accounts"), /过期帧/)
})

test("站点卡片选择纳入 setBusy，双击只发一次 select", async () => {
  let release
  const pending = new Promise((r) => { release = r })
  const h = await boot({ routes: { "/api/sites/chatflows/select": async () => { await pending; return { status: 200, body: { ok: true } } } } })
  const card = { dataset: { site: "chatflows" }, closest: (sel) => (sel === "[data-site]" ? card : null) }
  const sitesEl = h.el("#sites")
  const click = () => sitesEl.dispatchEvent({ type: "click", target: card })
  click()
  await turn()
  assert.equal(h.t.busy, true, "选择站点期间必须 busy")
  click()
  await turn()
  assert.equal(h.calls.filter((c) => c.path === "/api/sites/chatflows/select").length, 1)
  release()
  await flush()
  assert.equal(h.t.busy, false)
})

/* ─── P1-37 统一 modal 层 ─── */

test("对话框：inert 背景、关闭归还焦点", async () => {
  const h = await boot()
  const trigger = h.el("#refresh")
  trigger.focus()
  const asking = h.t.askAction({ title: "确认", description: "测试", confirmLabel: "确认" })
  assert.equal(h.el("#action-dialog").hidden, false)
  assert.equal(h.el("#sidebar").inert, true)
  assert.equal(h.el("#workspace").inert, true)
  assert.ok(!h.el("#toast").inert, "toast 不 inert")
  assert.ok(!h.el("#action-dialog").inert)
  h.t.finishAction(null)
  assert.equal(await asking, null)
  assert.equal(h.el("#action-dialog").hidden, true)
  assert.equal(h.el("#sidebar").inert, false)
  assert.equal(h.doc.activeElement, trigger, "焦点归还触发元素")
})

test("抽屉：modal 管理、焦点在关闭按钮、关闭归还焦点", async () => {
  const h = await boot({ state: stateOf({ accounts: [account()] }) })
  const trigger = h.el("#refresh")
  trigger.focus()
  h.t.openDrawer("a1")
  assert.equal(h.el("#account-drawer").hidden, false)
  assert.equal(h.el("#drawer-scrim").hidden, false)
  assert.equal(h.el("#sidebar").inert, true)
  assert.ok(!h.el("#drawer-scrim").inert, "遮罩可点击关闭")
  assert.equal(h.doc.activeElement, h.el("#drawer-close"))
  h.t.closeDrawer()
  assert.equal(h.el("#account-drawer").hidden, true)
  assert.equal(h.el("#drawer-scrim").hidden, true)
  assert.equal(h.el("#sidebar").inert, false)
  assert.equal(h.doc.activeElement, trigger)
})

test("命令面板：option 语义 + aria-activedescendant + Tab 陷阱 + Esc 归还焦点", async () => {
  const h = await boot({ state: stateOf({ accounts: [account()] }) })
  const trigger = h.el("#cmd-open")
  trigger.focus()
  h.t.openCmd()
  assert.equal(h.el("#cmd-layer").hidden, false)
  assert.equal(h.el("#sidebar").inert, true)
  const list = h.markup("#cmd-list")
  assert.match(list, /role="option"/)
  assert.doesNotMatch(list, /<button[^>]*class="cmd-item/, "列表项不再是可 Tab 的按钮")
  assert.equal((list.match(/aria-selected="true"/g) || []).length, 1)
  assert.equal(h.el("#cmd-input").getAttribute("aria-activedescendant"), "cmd-opt-0")
  h.t.cmdKeyNav({ key: "ArrowDown", preventDefault() {} })
  assert.equal(h.t.cmdIndex, 1)
  assert.equal(h.el("#cmd-input").getAttribute("aria-activedescendant"), "cmd-opt-1")
  assert.match(h.markup("#cmd-list"), /id="cmd-opt-1"[^>]*aria-selected="true"/)
  // 焦点逃出容器后 Tab 被拉回，Esc 仍然关得掉。
  h.doc.activeElement = h.el("#sidebar")
  const tab = h.key({ key: "Tab" })
  assert.equal(tab.defaultPrevented, true)
  assert.equal(h.doc.activeElement, h.el("#cmd-input"), "Tab 陷阱把焦点拉回面板")
  h.key({ key: "Escape" })
  assert.equal(h.el("#cmd-layer").hidden, true)
  assert.equal(h.el("#sidebar").inert, false)
  assert.equal(h.doc.activeElement, trigger, "关闭归还焦点到触发元素")
})

test("抽屉之上叠对话框：嵌套 inert 逐层恢复", async () => {
  const h = await boot({ state: stateOf({ accounts: [account()] }) })
  h.t.openDrawer("a1")
  const asking = h.t.askAction({ title: "删除", description: "确认", danger: true })
  assert.equal(h.el("#account-drawer").inert, true, "顶层对话框使抽屉 inert")
  assert.equal(h.t.modalStack.length, 2)
  h.t.finishAction(true)
  assert.equal(await asking, true)
  assert.equal(h.el("#account-drawer").inert, false, "对话框关闭后抽屉恢复可交互")
  assert.equal(h.t.modalStack.length, 1)
  h.t.closeDrawer()
  assert.equal(h.t.modalStack.length, 0)
  assert.equal(h.el("#sidebar").inert, false)
})

/* ─── P1-38 抽屉指纹重绘与焦点 ─── */

test("抽屉数据指纹无变化不重绘；重绘时恢复焦点", async () => {
  const state = stateOf({ accounts: [account()], history: [historyRow()], quotaLedger: [ledgerRow()] })
  const h = await boot({ state })
  h.t.openDrawer("a1")
  const sets = h.el("#drawer-body").sets
  const checkin = h.doc.querySelectorAll("#account-drawer [data-drawer-act]").find((el) => el.dataset.drawerAct === "checkin")
  checkin.focus()
  h.t.renderDrawer(h.t.current)
  assert.equal(h.el("#drawer-body").sets, sets, "指纹无变化不得重绘")
  assert.equal(h.doc.activeElement, checkin, "焦点保持")
  h.t.current.accounts[0].updatedAt = "2026-12-18T10:00:00.000Z"
  h.t.renderDrawer(h.t.current)
  assert.equal(h.el("#drawer-body").sets, sets + 1, "数据变化必须重绘")
  assert.equal(h.doc.activeElement?.dataset?.drawerAct, "checkin", "重绘后焦点归还同一操作按钮")
  assert.equal(h.doc.activeElement?.dataset?.id, "a1")
})

test("drawerId 纳入轮询跳过条件；抽屉标题随账号", async () => {
  const h = await boot({ state: stateOf({ accounts: [account({ label: "主号甲" })] }) })
  assert.equal(h.t.formDirty(), false)
  h.t.openDrawer("a1")
  assert.equal(h.t.formDirty(), true, "抽屉打开时自动轮询跳过")
  assert.match(h.el("#drawer-title").textContent, /主号甲/, "抽屉标题随账号")
  h.t.closeDrawer()
  assert.equal(h.t.formDirty(), false)
})

/* ─── P1-39 刷新失败保留上一帧 ─── */

test("已有数据时刷新失败保留全部面板，只更新状态与提示", async () => {
  let fail = false
  const h = await boot({ state: stateOf({ accounts: [account()] }), routes: { "/api/state": () => {
    if (fail) throw new Error("fixture 网络抖动")
    return { status: 200, body: stateOf({ accounts: [account()] }) }
  } } })
  h.t.setPanel("accounts")
  const before = h.markup("#accounts")
  const sets = h.el("#accounts").sets
  fail = true
  await h.t.render()
  assert.equal(h.markup("#accounts"), before, "失败不得清空上一帧")
  assert.equal(h.el("#accounts").sets, sets)
  assert.match(h.el("#refresh-note").textContent, /同步失败.*fixture 网络抖动/)
  assert.ok(h.toasts().some((t) => /fixture 网络抖动/.test(t)), "失败有 toast")
  assert.match(h.el("#live-dot").className, /bad/, "连接指示灯变红")
  assert.match(h.el("#live-text").textContent, /连接中断/)
  fail = false
  await h.t.render()
  assert.doesNotMatch(h.el("#live-dot").className, /bad/, "恢复后指示灯回绿")
})

test("首屏无数据失败才显示空态并向外抛错", async () => {
  const h = await boot({ routes: { "/api/state": () => { throw new Error("fixture 首屏失败") } } })
  await assert.rejects(() => h.t.render(), /fixture 首屏失败/)
  assert.match(h.markup("#stats"), /数据尚未连接/)
  assert.match(h.el("#refresh-note").textContent, /同步失败/)
})

/* ─── P1-40 历史游标 ─── */

test("加载更多传最旧 timestamp 游标；空返回禁用按钮显示已加载全部", async () => {
  const pool = [80, 70, 60].map((ts) => historyRow({ timestamp: ts, message: "旧记录" + ts }))
  const h = await boot({ state: stateOf({ history: [historyRow({ timestamp: 100 }), historyRow({ timestamp: 90, message: "次新" })] }), routes: {
    "/api/history": (url) => {
      const before = Number(url.searchParams.get("before"))
      assert.equal(url.searchParams.get("limit"), "200")
      return { status: 200, body: { history: pool.filter((r) => r.timestamp < before) } }
    },
  } })
  await h.t.loadMoreHistory()
  const first = h.calls.find((c) => c.path === "/api/history")
  assert.equal(first.search.get("before"), "90", "游标为已加载记录最旧 timestamp")
  assert.equal(h.t.historyExtra.length, 3)
  assert.equal(h.el("#history-more").disabled, false)
  await h.t.loadMoreHistory()
  assert.equal(h.t.historyDone, true)
  assert.equal(h.el("#history-more").disabled, true, "空返回后禁用按钮")
  assert.equal(h.el("#history-more").textContent, "已加载全部")
  const count = h.calls.filter((c) => c.path === "/api/history").length
  await h.t.loadMoreHistory()
  assert.equal(h.calls.filter((c) => c.path === "/api/history").length, count, "禁用后不再发请求")
})

test("服务端未支持 before 时优雅退化：拿不到更旧记录即禁用", async () => {
  const latest = [historyRow({ timestamp: 100 }), historyRow({ timestamp: 90, message: "次新" })]
  const h = await boot({ state: stateOf({ history: latest }), routes: { "/api/history": () => ({ status: 200, body: { history: latest } }) } })
  await h.t.loadMoreHistory()
  assert.equal(h.t.historyDone, true)
  assert.equal(h.el("#history-more").disabled, true)
  assert.equal(h.el("#history-more").textContent, "已加载全部")
})

test("服务端 exhausted=true：最后一批有记录也收口禁用", async () => {
  const pool = [80, 70].map((ts) => historyRow({ timestamp: ts, message: "旧记录" + ts }))
  const h = await boot({ state: stateOf({ history: [historyRow({ timestamp: 100 })] }), routes: {
    "/api/history": (url) => ({ status: 200, body: { history: pool.filter((r) => r.timestamp < Number(url.searchParams.get("before"))), exhausted: true } }),
  } })
  await h.t.loadMoreHistory()
  assert.equal(h.t.historyExtra.length, 2, "最后一批记录仍要并入")
  assert.equal(h.t.historyDone, true)
  assert.equal(h.el("#history-more").disabled, true)
  assert.equal(h.el("#history-more").textContent, "已加载全部")
})
/* ─── P1-41 CSV 公式中和 ─── */

test("csvCell 中和 = + - @ 制表符 回车 前缀", async () => {
  const h = await boot()
  for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
    assert.equal(h.t.csvCell(prefix + "2+3"), `"${"'"}${prefix}2+3"`, "前缀 " + JSON.stringify(prefix) + " 应前置单引号")
  }
  assert.equal(h.t.csvCell("正常值"), '"正常值"')
  assert.equal(h.t.csvCell('a"b'), '"a""b"', "引号翻倍保持")
  assert.equal(h.t.csvCell(null), '""')
})

test("导出账本 CSV 时站点可控用户名被中和", async () => {
  const h = await boot({ state: stateOf({ quotaLedger: [ledgerRow({ account: { id: "a1", username: "=2+3" } })] }) })
  h.t.exportLedgerCsv()
  assert.equal(h.doc.lastClick?.download?.startsWith("aicoding-ledger-"), true)
  const blob = h.blobs.get(h.doc.lastClick.href)
  assert.ok(blob, "应产生下载 Blob")
  assert.match(blob.text, /"'=2\+3"/, "公式前缀在导出文件里被中和")
})

/* ─── P1-42 批量部分失败 ─── */

test("批量改分组：成功失败明细 + finally 回读对齐服务端", async () => {
  const serverState = stateOf({ accounts: [account({ id: "a1" }), account({ id: "a2", label: "二号" }), account({ id: "a3", label: "三号" })] })
  const h = await boot({ state: serverState, cloneState: false, routes: {
    "/api/accounts/a2": () => ({ status: 400, body: { error: "fixture 拒绝 a2" } }),
    "/api/accounts/a1": (url, init, body) => { Object.assign(serverState.accounts.find((a) => a.id === "a1"), body); return { status: 200, body: { ok: true } } },
    "/api/accounts/a3": (url, init, body) => { Object.assign(serverState.accounts.find((a) => a.id === "a3"), body); return { status: 200, body: { ok: true } } },
  } })
  h.t.selectAccounts(["a1", "a2", "a3"])
  const running = h.t.runBulk("group")
  await flush()
  assert.equal(h.el("#action-dialog").hidden, false, "批量分组先弹输入对话框")
  h.el("#action-input").value = "主力"
  h.t.submitAction({ preventDefault() {} })
  await running
  await flush()
  const summary = h.toasts().find((t) => /成功 \d+ 个，失败 \d+ 个/.test(t))
  assert.ok(summary, "应有成功/失败明细 toast，实际：" + JSON.stringify(h.toasts()))
  assert.match(summary, /成功 2 个，失败 1 个/)
  assert.match(summary, /fixture 拒绝 a2/, "带首个失败原因")
  assert.ok(h.stateCalls() >= 2, "finally 里回读服务端")
  assert.equal(h.t.current.accounts.find((a) => a.id === "a2").group, "", "UI 与服务端对齐，不在乐观旧值")
  assert.equal(h.t.current.accounts.find((a) => a.id === "a1").group, "主力")
  assert.equal(h.t.busy, false)
})

/* ─── P1-43 401 会话级抑制 ─── */

test("401 首次自动重载一次；60 秒内再 401 不 reload，改显式提示", async () => {
  const h = await boot({ routes: { "/api/state": () => ({ status: 401, body: { error: "unauthorized" } }) } })
  assert.equal(h.reloads.count, 1, "首次 401 自动重载")
  const message = await h.t.api("/api/state").catch((e) => e.message)
  assert.match(message, /密钥失效，请从 magpie 重新打开/)
  assert.equal(h.reloads.count, 1, "同文档持续 401 不再 reload")
})

test("sessionStorage 时间戳抑制跨文档刷新环；超过 60 秒允许再重载", async () => {
  const recent = await boot({ routes: { "/api/state": () => ({ status: 401, body: {} }) }, sessionStorageSeed: { "aicoding-console.keyReloadAt": String(Date.now() - 1000) } })
  assert.equal(recent.reloads.count, 0, "60 秒内新文档也不 reload")
  const message = await recent.t.api("/api/state").catch((e) => e.message)
  assert.match(message, /密钥失效/)
  const stale = await boot({ routes: { "/api/state": () => ({ status: 401, body: {} }) }, sessionStorageSeed: { "aicoding-console.keyReloadAt": String(Date.now() - 120000) } })
  assert.equal(stale.reloads.count, 1, "超过 60 秒允许再次自动重载")
})

/* ─── P2 前端体验 ─── */

test("Ctrl+R 不被当单键快捷键，普通 R 仍刷新", async () => {
  const h = await boot()
  const before = h.stateCalls()
  h.key({ key: "r", ctrlKey: true, target: { tagName: "BODY" } })
  await flush()
  assert.equal(h.stateCalls(), before, "Ctrl+R 留给浏览器")
  h.key({ key: "r", target: { tagName: "BODY" } })
  await flush()
  assert.equal(h.stateCalls(), before + 1, "单键 R 仍刷新")
})

test("编辑器切换丢输入前先问放弃修改；取消保持原输入", async () => {
  const h = await boot({ state: stateOf({ accounts: [account({ id: "a1", label: "甲" }), account({ id: "a2", label: "乙" })] }) })
  await h.t.openEditor("a1")
  h.el("#edit-label").value = "未保存的新名字"
  h.input("#edit-form")
  assert.equal(h.t.editDirty, true)
  const switching = h.t.openEditor("a2")
  await turn()
  assert.equal(h.el("#action-dialog").hidden, false, "切换前弹出放弃修改确认")
  h.t.finishAction(null)
  await switching
  assert.equal(h.t.editingId, "a1", "取消后留在原账号")
  assert.equal(h.el("#edit-label").value, "未保存的新名字", "未保存输入保留")
  const again = h.t.openEditor("a2")
  await turn()
  h.t.finishAction(true)
  await again
  assert.equal(h.t.editingId, "a2")
  assert.equal(h.el("#edit-label").value, "乙", "确认放弃后载入新账号")
})

test("loadScheduler 失败不再静默：运行态面板显示失败原因", async () => {
  const h = await boot({ routes: { "/api/scheduler": () => { throw new Error("fixture 调度读取失败") } } })
  h.t.setPanel("settings")
  await flush()
  assert.match(h.markup("#scheduler-detail"), /实时状态读取失败.*fixture 调度读取失败/)
})

test("fatal 归因：脚本错误不再冒充本地管理服务异常", async () => {
  const h = await boot()
  h.context.window.dispatchEvent(Object.assign(new Event("error"), { message: "fixture 脚本错误" }))
  assert.match(h.el("#boot-error").textContent, /^页面脚本异常：fixture 脚本错误/)
  h.t.fatal("fixture 服务错误")
  assert.match(h.el("#boot-error").textContent, /^本地管理服务异常：fixture 服务错误/)
})

test("排序表头带 aria-sort，账本截断有提示", async () => {
  const rows = Array.from({ length: 301 }, (_, i) => ledgerRow({ timestamp: 1000 + i, day: "2026-12-" + String(i % 28 + 1).padStart(2, "0") }))
  const h = await boot({ state: stateOf({ accounts: [account()], quotaLedger: rows }) })
  h.t.setPanel("accounts")
  const table = h.markup("#accounts")
  assert.match(table, /aria-sort="ascending"[^>]*>.*?按账号/, "当前排序列 ascending")
  assert.ok((table.match(/aria-sort="none"/g) || []).length >= 3, "非排序列 none")
  h.t.sortKey = "balance"; h.t.sortDir = -1
  h.t.renderAccounts(h.t.current)
  assert.match(h.markup("#accounts"), /aria-sort="descending"/)
  h.t.setPanel("ledger")
  assert.match(h.markup("#ledger"), /仅显示前 300 条（共 301 条）/, "截断必须可见")
})

test("静态守护：stats 无 aria-live、sticky 滚动容器、行数截断、连接灯与 combobox", async () => {
  assert.doesNotMatch(html, /id="stats"[^>]*aria-live/, "stats 轮询重绘不得 aria-live 噪声")
  assert.match(css, /\.table-wrap \{ overflow: auto; max-height/, "表格容器自身垂直滚动，sticky 表头生效")
  assert.match(css, /\.cell-note \{[^}]*-webkit-line-clamp: 2/, "note 两行截断")
  assert.match(css, /\.cell-label \{[^}]*text-overflow: ellipsis/, "label 单行截断")
  assert.match(css, /\.live-dot\.bad/, "断连红灯样式")
  assert.match(html, /id="cmd-input"[^>]*role="combobox"/)
  assert.match(html, /id="account-drawer"[^>]*aria-labelledby="drawer-title"/)
  assert.match(appSource, /numeric: true/, "排序数字感知")
})
