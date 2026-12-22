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

/* ─── 六站 UI 导入入口与能力标签（渲染级） ─── */

// 本轮新增的六个站点：AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI / ChatAnywhere。
const SIX_SITES = ["anyrouter", "openastra", "apicn", "freegg", "taotao", "chatanywhere"]
const detailOf = async (siteId) => (await boot(stateOf({ selectedSiteId: siteId }))).markup("#detail")
const hasImport = (markup, kind) => new RegExp(`data-act="start-import-token"[^>]*data-kind="${kind}"`).test(markup)

test("六站详情：bearer+cookie 站点同时渲染 API 与 Cookie 两个导入入口", async () => {
  for (const siteId of ["anyrouter", "openastra", "apicn", "freegg", "taotao"]) {
    const d = await detailOf(siteId)
    assert.ok(hasImport(d, "bearer"), siteId + " 应有粘贴 API 密钥导入入口")
    assert.ok(hasImport(d, "cookie"), siteId + " 应有粘贴 Cookie 导入入口")
    assert.match(d, /粘贴 API 密钥导入/, siteId)
    assert.match(d, /粘贴 Cookie 导入/, siteId)
  }
})

test("六站详情：仅 bearer 的 ChatAnywhere 只渲染 API 导入，不渲染 Cookie 导入", async () => {
  const d = await detailOf("chatanywhere")
  assert.ok(hasImport(d, "bearer"), "ChatAnywhere 支持 bearer，应有 API 导入入口")
  assert.ok(!hasImport(d, "cookie"), "ChatAnywhere 不支持 cookie，不应有 Cookie 导入入口")
  assert.doesNotMatch(d, /粘贴 Cookie 导入/)
})

test("导入入口严格按 authKinds：纯手动 KEY RUO 无粘贴入口，refresh+bearer 站只有 API 入口", async () => {
  const keyruo = await detailOf("keyruo")
  assert.ok(!hasImport(keyruo, "bearer"), "browserOnly 站点不应有 API 导入")
  assert.ok(!hasImport(keyruo, "cookie"), "browserOnly 站点不应有 Cookie 导入")
  assert.doesNotMatch(keyruo, /data-act="start-import-token"/)
  const omniai = await detailOf("omniai")
  assert.ok(hasImport(omniai, "bearer"), "refresh+bearer 站点应有 API 导入")
  assert.ok(!hasImport(omniai, "cookie"), "refresh+bearer 站点不应有 Cookie 导入")
})

test("能力标签：站点卡片按 capability 标注可自动/需手动/仅额度", async () => {
  const sites = (await boot(stateOf())).markup("#sites")
  assert.match(sites, /cap-manual-only">需手动/, "manual-only 卡片应标注需手动")
  assert.match(sites, /cap-balance-only">仅额度/, "balance-only 卡片应标注仅额度")
  assert.match(sites, /cap-supported-server">可自动/, "supported-server 卡片应标注可自动")
})

test("能力标签：六站详情 meta 与 SITE_CAP_DETAIL 一致", async () => {
  const expected = {
    anyrouter: "可自动（服务端自动签到）",
    openastra: "可自动（服务端自动签到）",
    apicn: "仅额度（只刷新额度，签到需手动）",
    freegg: "仅额度（只刷新额度，签到需手动）",
    taotao: "仅额度（只刷新额度，签到需手动）",
    chatanywhere: "需手动（在浏览器中完成）",
  }
  for (const siteId of SIX_SITES) {
    const d = await detailOf(siteId)
    assert.ok(d.includes(expected[siteId]), siteId + " 详情应标注能力：" + expected[siteId])
  }
})

test("manual-only 详情只给手动说明，不渲染立即签到按钮", async () => {
  for (const siteId of ["chatanywhere", "keyruo"]) {
    const d = await detailOf(siteId)
    assert.doesNotMatch(d, /data-act="site-checkin"/, siteId + " 不应有立即签到")
    assert.match(d, /该站点需在浏览器中手动完成/, siteId + " 应给手动说明")
  }
})

test("纯手动 KEY RUO 既不渲染签到也不渲染刷新额度与粘贴入口", async () => {
  const d = await detailOf("keyruo")
  assert.doesNotMatch(d, /data-act="site-checkin"/)
  assert.doesNotMatch(d, /data-act="site-balance"/, "balancePath 为空不应有刷新额度")
  assert.doesNotMatch(d, /data-act="start-import-token"/)
})

test("balance-only 详情只给刷新额度，不渲染立即签到按钮", async () => {
  for (const siteId of ["apicn", "freegg", "taotao"]) {
    const d = await detailOf(siteId)
    assert.doesNotMatch(d, /data-act="site-checkin"/, siteId + " 不应有立即签到")
    assert.match(d, /data-act="site-balance"/, siteId + " 应有刷新额度")
    assert.match(d, /刷新额度/, siteId)
  }
})

test("supported-server 详情渲染立即签到按钮", async () => {
  for (const siteId of ["anyrouter", "openastra"]) {
    const d = await detailOf(siteId)
    assert.match(d, /data-act="site-checkin"/, siteId + " 应有立即签到")
    assert.match(d, /立即签到/, siteId)
  }
})

test("凭据导入方式说明按 authKinds 区分双类型/仅 API/不支持", async () => {
  const both = await detailOf("anyrouter")
  assert.match(both, /粘贴 API 密钥或 Cookie 均可/, "bearer+cookie 应说明两者均可")
  const bearerOnly = await detailOf("chatanywhere")
  assert.match(bearerOnly, /粘贴 API 密钥；若站点启用 HttpOnly Cookie/, "仅 bearer 应说明 API 优先")
  const none = await detailOf("keyruo")
  assert.match(none, /该站点不支持粘贴凭据/, "browserOnly 应说明不支持粘贴")
})

test("六站详情都提供打开并读取入口与凭据不外显提示", async () => {
  for (const siteId of SIX_SITES) {
    const d = await detailOf(siteId)
    assert.match(d, /data-act="open-site"/, siteId + " 应有打开并读取入口")
    assert.match(d, /打开并读取登录态/, siteId)
    assert.match(d, /Token、Cookie 与密码不会出现在页面或提示中/, siteId + " 应有凭据不外显提示")
  }
})

test("余额按站点单位显示：ChatAnywhere CA 不再除以 500000，OpenAstra 用 🍥，淘淘用 ¥", async () => {
  const state = stateOf({
    accounts: [
      account({ id: "ca1", siteId: "chatanywhere", label: "CA 账号" }),
      account({ id: "oa1", siteId: "openastra", label: "OpenAstra 账号" }),
    ],
    quotaLedger: [
      { siteId: "chatanywhere", accountId: "ca1", account: { id: "ca1" }, day: "2026-12-17", timestamp: FIXED, afterQuota: 12.5, apiStatus: "success" },
      { siteId: "openastra", accountId: "oa1", account: { id: "oa1" }, day: "2026-12-17", timestamp: FIXED, afterQuota: 625000, apiStatus: "success" },
      { siteId: "taotao", accountId: "tt1", account: { id: "tt1" }, day: "2026-12-17", timestamp: FIXED, beforeQuota: 0, afterQuota: 500000, apiStatus: "success" },
    ],
  })
  const view = await boot(state)
  const accountsMarkup = view.markup("#accounts")
  assert.match(accountsMarkup, /12\.50 CA/)
  assert.doesNotMatch(accountsMarkup, /\$0\.00/)
  assert.match(accountsMarkup, /🍥1\.25/)
  assert.match(view.markup("#balance-summary"), /多单位/)
  assert.match(view.markup("#ledger"), /¥1\.00/)
  assert.match(view.markup("#ledger"), /\+¥1\.00/)
})
