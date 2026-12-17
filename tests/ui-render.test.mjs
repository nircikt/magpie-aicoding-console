import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { SITES } from "../lib/sites.mjs"

// 用冻结时钟在无浏览器环境里执行真实 ui/app.js，验证按站点重置周期计算「今日」、
// 北京时间格式化、凭据到期提醒与站点心跳渲染。
const appSource = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8")
const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
const DAY_MS = 86400000
const FIXED = Date.parse("2026-12-17T00:30:00+08:00") // 北京时间凌晨，Chatflows 仍在上一周期

const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise(setImmediate) }

class Element extends EventTarget {
  constructor(id, attrs = "") {
    super()
    this.id = id
    this.name = attrs.match(/\bname="([^"]*)"/)?.[1] || ""
    this.value = attrs.match(/\bvalue="([^"]*)"/)?.[1] || ""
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
    this.markup = String(value)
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
  setAttribute(name, value) { this.attributes[name] = String(value) }
  removeAttribute(name) { delete this.attributes[name] }
  focus() { this.focused = true }
}

function siteStates(completed = {}) {
  return SITES.map((site) => ({ ...site, accounts: 0, completed: completed[site.id] || {}, lastResult: null, nextAt: null, retryAt: null, reviewAt: null }))
}

function stateOf(overrides = {}) {
  return {
    service: "aicoding-console", version: "fixture", instance: "fixture", running: false,
    settings: { enabled: false, time: "08:00", locale: "zh-CN", siteEnabled: {}, autoRetry: { delaysMin: [5] }, balanceReview: { delaysMin: [5] } },
    selectedSiteId: "chatflows", today: "2026-12-17",
    sites: siteStates(), accounts: [], quotaLedger: [], history: [], events: [],
    ...overrides,
  }
}

const account = (over = {}) => ({
  id: "a1", siteId: "chatflows", label: "Chatflows 主号", enabled: true, hasSecret: true,
  credentialKind: "bearer", source: "manual", tags: [], group: "", note: "", metadata: {},
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  credentialExpiresAt: null, credentialUpdatedAt: null,
  ...over,
})

async function boot(state) {
  const elements = new Map()
  for (const match of html.matchAll(/<(input|select|button|form|div|section|pre|p)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    elements.set("#" + match[3], new Element(match[3], match[2]))
  }
  for (const select of html.matchAll(/<select\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const el = elements.get("#" + select[1])
    if (el) el.innerHTML = select[2]
  }
  const get = (selector) => {
    if (selector.startsWith("meta[")) return { content: "fixture-console-key" }
    return elements.get(selector) || null
  }
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })
  const fetchStub = async (url) => {
    const path = new URL(url).pathname
    if (path === "/api/state") return response(200, state)
    throw new Error("unexpected request: " + path)
  }
  class FrozenDate extends Date {
    constructor(...args) { super(...(args.length ? args : [FIXED])) }
    static now() { return FIXED }
  }
  const context = {
    document: {
      querySelector: get, querySelectorAll: () => [], createElement: (tag) => new Element(tag),
      body: { classList: { toggle() {} }, dataset: {} }, baseURI: "http://fixture.invalid/", dataset: {},
    },
    window: new EventTarget(), location: { reload() {} }, URL, Date: FrozenDate,
    FormData: class { constructor() { this.values = new Map() } get(name) { return this.values.get(name) ?? null } },
    fetch: fetchStub, setTimeout: () => 0, clearTimeout() {},
  }
  vm.runInNewContext(appSource, context, { filename: "ui/app.js" })
  await flush()
  const markup = (id) => elements.get(id)?.innerHTML || ""
  const el = (id) => elements.get(id)
  return { markup, el, elements }
}

test("北京时间凌晨：Chatflows 上一周期完成仍算「今日完成」", async () => {
  // Chatflows resetHour=12：此刻的周期日是 2026-12-16，而全局 today 是 2026-12-17。
  const fresh = await boot(stateOf({ accounts: [account()], sites: siteStates({ chatflows: { a1: "2026-12-16" } }) }))
  assert.match(fresh.markup("#accounts"), /今日完成/, "按站点周期应判定为已完成")

  const stale = await boot(stateOf({ accounts: [account()], sites: siteStates({ chatflows: { a1: "2026-12-17" } }) }))
  assert.doesNotMatch(stale.markup("#accounts"), /今日完成/, "非当前周期不应算完成")
})

test("凭据到期提醒在 7 天内出现，且带可点击筛选", async () => {
  const soon = await boot(stateOf({ accounts: [account({ credentialExpiresAt: FIXED + 3 * DAY_MS })] }))
  assert.equal(soon.el("#expiry-banner").hidden, false, "应显示到期横幅")
  assert.match(soon.markup("#expiry-banner"), /7 天内到期/)
  assert.match(soon.markup("#expiry-banner"), /data-quick="expiring"/)

  const idle = await boot(stateOf({ accounts: [account({ credentialExpiresAt: FIXED + 90 * DAY_MS })] }))
  assert.equal(idle.el("#expiry-banner").hidden, true, "远期到期不应打扰")

  const gone = await boot(stateOf({ accounts: [account({ credentialExpiresAt: FIXED - DAY_MS })] }))
  assert.match(gone.markup("#expiry-banner"), /已过期/)
  assert.match(gone.markup("#accounts"), /凭据已过期/)
})

test("历史时间按北京时间显示，不受宿主机时区影响", async () => {
  const history = [{ siteId: "chatflows", accountId: "a1", outcome: "success", message: "ok", timestamp: FIXED, reason: "auto" }]
  const view = await boot(stateOf({ accounts: [account()], history }))
  // FIXED 是 2026-12-17T00:30+08:00；若用 UTC 会渲染成 16:30。
  assert.match(view.markup("#history"), /00:30/)
  assert.doesNotMatch(view.markup("#history"), /16:30/)
})

test("每个站点卡片都渲染 7 格心跳", async () => {
  const view = await boot(stateOf())
  const bars = (view.markup("#sites").match(/class="hb /g) || []).length
  assert.equal(bars, SITES.length * 7, "心跳格数应为站点数 × 7")
})

test("快捷筛选与分组标签面板随账号数据渲染", async () => {
  const view = await boot(stateOf({ accounts: [account({ group: "主力", tags: ["付费"] }), account({ id: "a2", label: "备用", enabled: false })] }))
  const chips = view.markup("#quick-filters")
  assert.match(chips, /data-quick="pending"/)
  assert.match(chips, /data-quick="expiring"/)
  assert.match(chips, /data-quick="disabled"/)
  const facets = view.markup("#account-facets")
  assert.match(facets, /data-facet="group"[^>]*data-facet-value="主力"/)
  assert.match(facets, /data-facet="tag"[^>]*data-facet-value="付费"/)
})
