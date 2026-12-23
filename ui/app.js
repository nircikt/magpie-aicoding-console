// 本地管理站 UI：所有来自服务端的文本都经 esc() 或 textContent，凭据只提交一次且不回填。
const key = document.querySelector('meta[name="acb-key"]')?.content || ""
const $ = (sel) => { try { return document.querySelector(sel) } catch { return null } }
const $$ = (sel) => { try { return [...document.querySelectorAll(sel)] } catch { return [] } }
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
const CAPABILITY_LABEL = { "supported-server": "可自动", experimental: "实验性", "manual-only": "需手动", "balance-only": "仅额度" }
const SITE_CAP_DETAIL = {
  "supported-server": "可自动（服务端自动签到）",
  "balance-only": "仅额度（只刷新额度，签到需手动）",
  "manual-only": "需手动（在浏览器中完成）",
  experimental: "实验性（服务端签到，能力待校准）",
}
const TZ = "Asia/Shanghai"
const HOUR_MS = 3600000
const DAY_MS = 86400000
const PANELS = ["overview", "accounts", "sites", "ledger", "history", "report", "settings"]
const PANEL_TITLES = { overview: "工作空间概览", accounts: "账号管理", sites: "站点", ledger: "额度账本", history: "任务历史", report: "月报", settings: "自动化设置" }
const PANEL_SUBTITLES = {
  overview: "掌握每个账号的今日进度与额度变化。",
  accounts: "筛选、批量操作并维护账号资料。",
  sites: "查看站点自动能力、7 日心跳与今日进度。",
  ledger: "核对签到前后余额和证据。",
  history: "追踪每次签到与余额检查。",
  report: "按流水确认的奖励核对每日、站点与账号收益。",
  settings: "设置每日执行时间、重试与额度复核。",
}
const QUICK_FILTERS = [
  { id: "all", label: "全部" },
  { id: "pending", label: "今日未完成" },
  { id: "expiring", label: "凭据将到期" },
  { id: "nosecret", label: "缺少凭据" },
  { id: "disabled", label: "已停用" },
  { id: "anomaly", label: "最近异常" },
]

let current = null
let issuesData = null
let reportData = null
let reportMonth = ""
let busy = false
let reloadingForFreshKey = false
let savingAccount = false
let savingSettings = false
let savingEdit = false
let accountDirty = false
let settingsDirty = false
let editingId = null
let hostPreview = null
let browserPreview = null
let activePanel = "overview"
let sortKey = "label"
let sortDir = 1
let quickFilter = "all"
let facetGroup = ""
let facetTag = ""
let historyExtra = []
let historyDone = false
let drawerId = null
let drawerFingerprint = null
let cmdIndex = 0
let cmdItems = []
let schedulerInfo = null
let schedulerError = null
let actionResolve = null
let editDirty = false
let renderSeq = 0
let firstPaintDone = false
let tokenImportSiteId = null
let tokenImportKind = null
let tokenImportBusy = false
const stalePanels = new Set()
const modalStack = []
let viewCache = { state: null, balances: null, lastHistory: null }
const selectedAccounts = new Set()
const OUTCOMES = { success: "签到成功", already: "已签到", ok: "正常", ready: "可用", idle: "尚未执行", inactive: "未启用", cancelled: "已取消", quota_exhausted: "额度用尽", disabled: "已停用", manual_required: "需手动完成", login_required: "需重新登录", region_blocked: "区域限制", failed: "失败", error: "错误", unsupported: "暂不支持", increased: "额度增加", confirmed: "服务端已确认", unknown: "证据不足", pending: "待复核", unconfirmed: "未确认", balance: "余额检查" }
const outcomeLabel = (v) => OUTCOMES[v] || v || "尚未执行"
const put = (id, html) => { const el = $(id); if (el) el.innerHTML = html }
const valueOf = (id) => $(id)?.value || ""
const sourceOf = (a) => a.hostAccount ? "host" : a.source === "browser" ? "browser" : "manual"
const sourceLabel = (a) => ({ host: "magpie 宿主", browser: "浏览器导入", manual: "手动添加" }[sourceOf(a)])
const siteName = (id) => current?.sites.find((s) => s.id === id)?.name || id || "—"
// 站点允许粘贴的凭据类型：按 authKinds 决定，供 needsCookie 提示与详情入口共用。
function sitePasteKinds(siteId) {
  const site = siteById(current, siteId)
  const kinds = Array.isArray(site?.authKinds) ? site.authKinds : []
  const result = []
  if (kinds.includes("bearer")) result.push("API 密钥")
  if (kinds.includes("cookie") || kinds.includes("session")) result.push("Cookie")
  return result
}
const isGood = (o) => ["success", "already", "ok", "ready"].includes(o)
const empty = (title, note = "") => `<div class="empty"><b>${esc(title)}</b><p>${esc(note)}</p></div>`
const skeleton = () => '<div class="empty skeleton" aria-hidden="true"><span class="skeleton-line"></span><span class="skeleton-line"></span><span class="skeleton-line"></span></div>'

/* ─── 时间与周期：站点按自身 resetHour 划分「今日」 ─── */
function uiLocale() {
  const value = current?.settings?.locale
  return value === "zh-TW" || value === "en" ? value : "zh-CN"
}
function fmtTime(ts) {
  if (!Number.isFinite(ts)) return "—"
  try {
    return new Date(ts).toLocaleString(uiLocale(), { timeZone: TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
  } catch { return "—" }
}
function dayOf(ts) {
  try { return new Date(ts).toLocaleDateString("en-CA", { timeZone: TZ }) } catch { return "" }
}
// 与服务端 periodKey 等价：以 UTC+8 为基准，按站点重置小时回退后再取日期。
function periodKey(ts = Date.now(), resetHour = 0) {
  const safe = Number.isInteger(resetHour) && resetHour >= 0 && resetHour < 24 ? resetHour : 0
  try { return new Date(ts + (8 - safe) * HOUR_MS).toISOString().slice(0, 10) } catch { return "" }
}
function siteById(state, id) { return (state?.sites || []).find((s) => s.id === id) }
function periodOf(siteId, state = current, ts = Date.now()) {
  return periodKey(ts, siteById(state, siteId)?.resetHour ?? 0)
}
function completionOf(a, state = current) {
  const site = siteById(state, a.siteId)
  const done = site?.completed?.[a.id]
  return typeof done === "string" && done === periodKey(Date.now(), site?.resetHour ?? 0)
}
function expiryOf(a) {
  const at = a?.credentialExpiresAt
  if (!Number.isFinite(at)) return null
  const left = at - Date.now()
  return { at, days: Math.ceil(left / DAY_MS), level: left <= 0 ? "expired" : left <= 7 * DAY_MS ? "soon" : "later" }
}
function expiryBadge(a) {
  const e = expiryOf(a)
  if (!e) return ""
  if (e.level === "expired") return '<span class="badge bad">凭据已过期</span>'
  if (e.level === "soon") return `<span class="badge warn">${e.days <= 0 ? "今日到期" : `剩 ${e.days} 天到期`}</span>`
  return ""
}

// 单趟取每账号最新记录：时间戳更大者胜，平局保留原序首条（与稳定降序排序后取首条等价），不再全量排序。
function latestBalances(state) {
  const latest = new Map()
  for (const r of state?.quotaLedger || []) {
    const id = r.account?.id || r.accountId
    if (!id) continue
    const key = `${r.siteId}:${id}`
    const prev = latest.get(key)
    if (!prev || (r.timestamp || 0) > (prev.timestamp || 0)) latest.set(key, r)
  }
  return latest
}
function lastHistoryMap(state) {
  const map = new Map()
  for (const h of state?.history || []) {
    for (const id of new Set([h.accountId, h.account?.id])) {
      if (id && !map.has(id)) map.set(id, h)
    }
  }
  return map
}
// 同一 state 对象只算一次余额与最近历史，整轮渲染贯穿复用；新 state 到达时自动失效。
function viewOf(state) {
  if (!state) return { balances: new Map(), lastHistory: new Map() }
  if (viewCache.state !== state) viewCache = { state, balances: latestBalances(state), lastHistory: lastHistoryMap(state) }
  return viewCache
}
function balanceOf(a, state = current) { return viewOf(state).balances.get(`${a.siteId}:${a.id}`)?.afterQuota }
function lastHistoryOf(a, state = current) { return viewOf(state).lastHistory.get(a.id) || null }
function quickMatch(id, a, state = current) {
  if (id === "pending") return a.enabled !== false && !completionOf(a, state)
  if (id === "expiring") { const e = expiryOf(a); return Boolean(e) && e.level !== "later" }
  if (id === "nosecret") return !a.hasSecret
  if (id === "disabled") return a.enabled === false
  if (id === "anomaly") { const last = lastHistoryOf(a, state); return Boolean(last) && !isGood(last.outcome) }
  return true
}
function sortValue(a, state) {
  if (sortKey === "balance") return balanceOf(a, state) ?? -Infinity
  if (sortKey === "updated") return String(a.updatedAt || "")
  if (sortKey === "expiry") { const e = expiryOf(a); return e ? e.at : Infinity }
  if (sortKey === "site") return siteName(a.siteId)
  if (sortKey === "group") return a.group || "～未分组"
  return a.label || a.id
}
function filteredAccounts(state = current) {
  if (!state) return []
  const query = valueOf("#account-search").trim().toLowerCase()
  const siteFilter = valueOf("#account-site")
  const sourceFilter = valueOf("#account-source")
  const enabledFilter = valueOf("#account-enabled")
  const rows = state.accounts.filter((a) => (!siteFilter || a.siteId === siteFilter)
    && (!sourceFilter || sourceOf(a) === sourceFilter)
    && (!enabledFilter || String(a.enabled !== false) === enabledFilter)
    && (!facetGroup || a.group === facetGroup)
    && (!facetTag || (a.tags || []).includes(facetTag))
    && quickMatch(quickFilter, a, state)
    && (!query || [a.label, a.siteId, siteName(a.siteId), a.group, a.note, ...(a.tags || [])].join(" ").toLowerCase().includes(query)))
  // 先算排序键再比较（decorate-sort-undecorate）：余额键不再于比较器内反复重建账本索引。
  const decorated = rows.map((a) => ({ a, key: sortValue(a, state) }))
  decorated.sort((x, y) => {
    const va = x.key, vb = y.key
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * sortDir
    return String(va).localeCompare(String(vb), "zh-CN", { numeric: true }) * sortDir
  })
  return decorated.map((d) => d.a)
}
function filteredRecords(rows, prefix, statusKey) {
  const q = valueOf(`#${prefix}-search`).trim().toLowerCase()
  return rows.filter((r) => (!valueOf(`#${prefix}-site`) || r.siteId === valueOf(`#${prefix}-site`)) && (!valueOf(`#${prefix}-result`) || r[statusKey] === valueOf(`#${prefix}-result`)) && (!q || [r.day, r.siteId, siteName(r.siteId), r.account?.username, r.account?.id, r.message, r.reason, r[statusKey], outcomeLabel(r[statusKey])].join(" ").toLowerCase().includes(q)))
}
function historyKey(h) { return `${h.siteId || ""}|${h.accountId || ""}|${h.timestamp || ""}|${h.outcome || ""}` }
function historyRows(state = current) {
  const base = state?.history || []
  const seen = new Set(base.map(historyKey))
  return [...base, ...historyExtra.filter((h) => !seen.has(historyKey(h)))]
}

// 相邻的同站点、同结果、同文案合并为一条，重复次数以 ×N 呈现，避免长列表被刷屏。
function groupSimilar(rows, keyFn, windowMs = 10 * 60 * 1000) {
  const groups = []
  for (const row of rows) {
    const key = keyFn(row)
    const last = groups[groups.length - 1]
    const first = last?.rows[0]
    if (last && last.key === key && Math.abs((first?.timestamp || 0) - (row.timestamp || 0)) <= windowMs) last.rows.push(row)
    else groups.push({ key, rows: [row] })
  }
  return groups
}
function repeatBadge(count) { return count > 1 ? `<span class="repeat">×${count}</span>` : "" }
function renderEvents(events) {
  const el = $("#events")
  if (!el) return
  const rows = (events || []).slice(-120).reverse().map((e) => ({ ...e, timestamp: typeof e.at === "number" ? e.at : Date.parse(e.at) }))
  const groups = groupSimilar(rows, (e) => `${e.type || ""}|${e.siteId || ""}|${e.outcome || ""}|${e.message || ""}`)
  el.innerHTML = groups.length ? groups.map((g) => {
    const e = g.rows[0]
    const detail = [e.siteId, e.accountId, e.outcome].filter(Boolean).map((v) => esc(v)).join(" · ")
    const message = e.message ? ` · ${esc(e.message)}` : ""
    return `<div class="event-row"><small>${esc(fmtTime(e.timestamp))}</small><span class="event-type">${esc(e.type || "event")}${repeatBadge(g.rows.length)}</span><span>${detail}${message}</span></div>`
  }).join("") : '<p class="hint">暂无服务事件。</p>'
}

const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"])
const KEY_RELOAD_GAP_MS = 60000
function allowKeyReload() {
  // 宿主重启后旧密钥必 401：60 秒内只自动重载一次，持续 401 时改显式提示，避免无限刷新环。
  try {
    const last = Number(sessionStorage.getItem("aicoding-console.keyReloadAt") || 0)
    if (Number.isFinite(last) && last > 0 && Date.now() - last < KEY_RELOAD_GAP_MS) return false
    sessionStorage.setItem("aicoding-console.keyReloadAt", String(Date.now()))
    return true
  } catch { return !reloadingForFreshKey }
}
async function api(path, init = {}) {
  if (!key) throw new Error("页面缺少访问密钥，请从 magpie 重新打开 AI管理站。")
  // 相对 baseURI 解析，兼容宿主反代前缀与带查询串的根地址。
  const url = new URL(path.replace(/^\/+/, ""), document.baseURI).href
  const method = String(init.method || "GET").toUpperCase()
  const timeoutMs = WRITE_METHODS.has(method) ? 45000 : 15000
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const timer = controller ? setTimeout(() => { try { controller.abort() } catch {} }, timeoutMs) : null
  let res, text
  try {
    res = await fetch(url, { ...init, signal: controller ? controller.signal : init.signal, headers: { "content-type": "application/json", "x-acb-key": key, ...(init.headers || {}) } })
    text = await res.text()
  } catch (error) {
    if (controller?.signal?.aborted) throw new Error(`本地服务响应超时（${timeoutMs / 1000} 秒）：${method} ${path}`)
    throw new Error("无法连接本地管理服务：" + (error?.message || error))
  } finally { if (timer !== null) clearTimeout(timer) }
  let body = null
  try { body = text ? JSON.parse(text) : {} } catch { body = null }
  if (res.status === 401) {
    if (!reloadingForFreshKey && allowKeyReload()) {
      reloadingForFreshKey = true
      try { location.reload() } catch {}
      throw new Error("访问密钥已轮换，正在重新载入页面…")
    }
    throw new Error("密钥失效，请从 magpie 重新打开 AI管理站；可点击「刷新」手动重试。")
  }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
  if (body === null) throw new Error("服务返回了非 JSON 响应")
  return body
}

/* ─── 提示：可堆叠、带类型 ─── */
function toast(text, kind = "info") {
  const el = $("#toast")
  if (!el) return
  try {
    const node = document.createElement("div")
    node.className = "toast-item " + kind
    node.textContent = text
    el.appendChild(node)
    el.hidden = false
    setTimeout(() => {
      try { node.remove() } catch {}
      try { if (!el.childNodes || el.childNodes.length === 0) el.hidden = true } catch {}
    }, 5200)
    return
  } catch {
    // 极简 DOM 环境（单测或老宿主）降级为单行文本。
    el.textContent = text
    el.hidden = false
  }
}

function fatal(message, kind = "service") {
  const el = $("#boot-error")
  if (el) { el.textContent = (kind === "script" ? "页面脚本异常：" : "本地管理服务异常：") + message; el.hidden = false }
  toast(message, "bad")
}

// 连接指示灯：随每次同步成败更新，断连不再常绿。
function renderConnection(ok) {
  const dot = $("#live-dot")
  if (dot) dot.className = "live-dot" + (ok === true ? "" : ok === false ? " bad" : " unknown")
  const text = $("#live-text")
  if (text) text.textContent = ok === true ? "本地服务已连接" : ok === false ? "本地服务连接中断" : "正在连接本地服务…"
}

function statusBadge(outcome) {
  const ok = ["success", "already", "ok", "ready"].includes(outcome)
  const info = ["inactive", "cancelled", "quota_exhausted", "disabled", "manual_required"].includes(outcome)
  const cls = ok ? "ok" : info ? "info" : outcome ? "bad" : ""
  return `<span class="badge ${cls}" title="${esc(outcome || "idle")}">${esc(outcomeLabel(outcome))}</span>`
}

function balanceMeta(siteId) {
  const site = current?.sites?.find((s) => s.id === siteId)
  const scale = Number.isFinite(site?.balanceScale) && site.balanceScale > 0 ? site.balanceScale : 500000
  return {
    scale,
    symbol: typeof site?.balanceSymbol === "string" ? site.balanceSymbol : "$",
    suffix: typeof site?.balanceSuffix === "string" ? site.balanceSuffix : "",
  }
}
function fmtQuota(value, siteId) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const unit = balanceMeta(siteId)
  return unit.symbol + (value / unit.scale).toFixed(2) + unit.suffix
}
function fmtChange(value, siteId) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const sign = value > 0 ? "+" : value < 0 ? "−" : ""
  const unit = balanceMeta(siteId)
  return sign + unit.symbol + (Math.abs(value) / unit.scale).toFixed(2) + unit.suffix
}
const unitKey = (siteId) => { const u = balanceMeta(siteId); return `${u.scale}|${u.symbol}|${u.suffix}` }
function evidenceOf(record) {
  const before = typeof record.beforeQuota === "number" ? record.beforeQuota : null
  const after = typeof record.afterQuota === "number" ? record.afterQuota : null
  const balanceChange = before !== null && after !== null ? after - before : null
  const creditChange = balanceChange !== null && typeof record.usedBeforeQuota === "number" && typeof record.usedAfterQuota === "number"
    ? balanceChange + record.usedAfterQuota - record.usedBeforeQuota : null
  const increase = creditChange ?? balanceChange
  const accepted = ["success", "already"].includes(record.apiStatus)
  const kind = increase !== null && increase > 0 ? "increased"
    : accepted ? (before === null || after === null
      ? (!record.legacy && record.serverCheckedIn && before === null && (after !== null || record.noBalanceFeed === true) ? "confirmed" : "unknown")
      : "pending") : "unconfirmed"
  return { kind, balanceChange, creditChange }
}

/* ─── 站点心跳（Uptime Kuma 风格） ─── */
function heartbeat(site, state) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const ts = Date.now() - (6 - i) * DAY_MS
    const day = periodKey(ts, site.resetHour ?? 0)
    const rows = (state.history || []).filter((h) => h.siteId === site.id && periodKey(h.timestamp || 0, site.resetHour ?? 0) === day)
    return { day, ok: rows.filter((r) => isGood(r.outcome)).length, bad: rows.filter((r) => !isGood(r.outcome)).length }
  })
  return `<div class="heartbeat" aria-hidden="true">${days.map((d) => {
    const cls = d.ok && d.bad ? "mixed" : d.ok ? "ok" : d.bad ? "bad" : "none"
    const text = `${d.day.slice(5)}：成功 ${d.ok} · 其他 ${d.bad}`
    return `<span class="hb ${cls}" title="${esc(text)}"></span>`
  }).join("")}</div>`
}

function renderStats(state) {
  const enabled = state.accounts.filter((a) => a.enabled !== false)
  const completed = state.accounts.filter((a) => completionOf(a, state)).length
  const pending = enabled.filter((a) => !completionOf(a, state))
  const exceptions = (state.history || []).filter((h) => !isGood(h.outcome))
  const expiring = state.accounts.filter((a) => { const e = expiryOf(a); return Boolean(e) && e.level !== "later" }).length
  put("#stats", [
    ["管理账号", state.accounts.length, `${state.sites.length} 个站点 · ${enabled.length} 个启用`],
    ["今日已完成", completed, "按各站点重置周期计算"],
    ["今日待办", pending.length, `${enabled.length} 个已启用账号`],
    ["凭据将到期", expiring, "7 天内到期或已过期"],
    ["最近异常", issuesData?.counts?.total ?? exceptions.length, issuesData ? `${issuesData.counts?.high ?? 0} 项高优先级 · 异常中心` : `当前保留 ${exceptions.length} 条异常`],
  ].map(([name, value, note]) => `<div class="stat"><span>${esc(name)}</span><b>${esc(value)}</b><small>${esc(note)}</small></div>`).join(""))
  const latest = [...viewOf(state).balances.values()].filter((r) => state.accounts.some((a) => a.siteId === r.siteId && a.id === (r.account?.id || r.accountId)))
  const known = latest.filter((r) => Number.isFinite(r.afterQuota))
  const units = new Set(known.map((r) => unitKey(r.siteId)))
  const balanceTotal = !known.length ? "—" : units.size === 1 ? esc(fmtQuota(known.reduce((sum, r) => sum + r.afterQuota, 0), known[0].siteId)) : "多单位"
  const balanceHint = units.size > 1
    ? "各站点余额单位不同且不可互通，因此不合计为单一数字。仅展示每账号最新记录。"
    : "原始额度按站点单位换算。仅每账号最新记录，非历史累加；不同站点额度不可互通。"
  put("#balance-summary", `<div class="balance-total">${balanceTotal}</div><p>${known.length} / ${state.accounts.length} 个账号有余额快照</p><p class="hint">${esc(balanceHint)}</p>${known.slice(0, 4).map((r) => `<div class="summary-row"><span>${esc(siteName(r.siteId))}</span><b>${esc(fmtQuota(r.afterQuota, r.siteId))}</b></div>`).join("")}`)
  put("#todos", pending.length ? pending.slice(0, 6).map((a) => `<div class="summary-row"><div><b>${esc(a.label)}</b><small>${esc(siteName(a.siteId))} · ${a.hasSecret ? "待执行验证" : "需要登录凭据"}</small></div><button type="button" data-quick-checkin="${esc(a.id)}">签到</button></div>`).join("") : empty(state.accounts.length ? "今日没有待办" : "先添加一个账号", "已停用账号不会计入待办。"))
  put("#anomalies", exceptions.length ? groupSimilar(exceptions, (h) => `${h.siteId}|${h.outcome}|${h.message || h.reason || ""}`).slice(0, 5).map((g) => {
    const h = g.rows[0]
    return `<div class="summary-row"><div>${statusBadge(h.outcome)}${repeatBadge(g.rows.length)}<small>${esc(siteName(h.siteId))} · ${esc(fmtTime(h.timestamp))}</small><p>${esc(h.message || h.reason || "查看任务历史了解详情")}</p></div></div>`
  }).join("") : empty("暂无异常记录", "执行后的异常和需手动处理状态会显示在这里。"))
  renderIssues(state)
  const days = Array.from({ length: 7 }, (_, i) => {
    const ts = Date.now() - (6 - i) * DAY_MS
    const day = dayOf(ts)
    const rows = (state.history || []).filter((h) => dayOf(h.timestamp) === day)
    return { day, ok: rows.filter((h) => isGood(h.outcome)).length, other: rows.filter((h) => !isGood(h.outcome)).length }
  })
  const max = Math.max(1, ...days.map((d) => d.ok + d.other))
  // 原生 meter 以真实计数绘制条形图，避免 CSP 下的内联 style。
  put("#trend", (state.history || []).length ? days.map((d) => `<div class="trend-day"><span>${esc(d.day.slice(5))}</span><div class="trend-bars"><meter min="0" max="${max}" value="${d.ok}" title="成功或已完成 ${d.ok} 次">${d.ok}</meter><meter class="other" min="0" max="${max}" value="${d.other}" title="其他结果 ${d.other} 次">${d.other}</meter></div><b>${d.ok + d.other}</b></div>`).join("") + '<p class="hint">按执行次数统计，并非独立账号数。深色为成功，浅灰为其他结果。</p>' : empty("还没有签到趋势", "实际执行后，会在这里显示近 7 天记录。"))
}

function renderIssues() {
  const list = issuesData?.issues || []
  if (!list.length) return
  const high = issuesData.counts?.high ?? 0
  put("#anomalies", `<div class="summary-row"><div><b>异常中心</b><small>${high} 项高优先级 · ${issuesData.counts?.total ?? list.length} 项待处理</small></div></div>` + list.slice(0, 6).map((issue) => {
    const action = issue.action === "relogin"
      ? `<button type="button" data-issue-action="relogin" data-issue-account="${esc(issue.accountId)}">重新登录</button>`
      : `<button type="button" data-issue-action="open" data-issue-site="${esc(issue.siteId)}">打开站点</button>`
    return `<div class="summary-row"><div><span class="pill ${issue.severity === "high" ? "bad" : "warn"}">${esc(issue.severity === "high" ? "高" : "中")}</span><b>${esc(issue.title)}</b><small>${esc(issue.label)} · ${esc(siteName(issue.siteId))}</small><p>${esc(issue.message)}</p></div>${issue.accountId || issue.siteId ? action : ""}</div>`
  }).join(""))
}

function renderExpiry(state) {
  const el = $("#expiry-banner")
  if (!el) return
  const rows = state.accounts.map((a) => ({ a, e: expiryOf(a) })).filter((r) => r.e && r.e.level !== "later")
  if (!rows.length) { el.hidden = true; el.innerHTML = ""; el.className = "banner"; return }
  const expired = rows.filter((r) => r.e.level === "expired")
  const soon = rows.filter((r) => r.e.level === "soon")
  el.className = "banner " + (expired.length ? "bad" : "warn")
  el.hidden = false
  const lines = rows.slice(0, 3).map((r) => `${r.a.label}（${siteName(r.a.siteId)} · ${r.e.level === "expired" ? "已过期" : `剩 ${r.e.days} 天`}）`).join(" · ")
  el.innerHTML = `<div><p>${expired.length ? `${expired.length} 个凭据已过期` : `${soon.length} 个凭据将在 7 天内到期`}${expired.length && soon.length ? `，另有 ${soon.length} 个即将到期` : ""}</p><small>${esc(lines)}${rows.length > 3 ? ` 等 ${rows.length} 个` : ""}</small></div><div class="actions"><button type="button" data-quick="expiring">只看这些账号</button></div>`
}

function renderSchedulerPill(state) {
  const running = Boolean(state?.running)
  const next = (state?.sites || []).map((s) => s.nextAt).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)[0]
  const text = running ? "调度：执行中" : next ? `调度：下次 ${fmtTime(next)}` : "调度：未安排"
  put("#scheduler-state", esc(text))
  const pill = $("#scheduler-state")
  if (pill) pill.className = "pill" + (running ? " busy" : next ? " ok" : "")
}

function renderSites(state) {
  put("#sites", state.sites.map((s) => {
    const active = s.id === state.selectedSiteId ? " active" : ""
    const done = Object.values(s.completed || {}).filter((d) => d === periodKey(Date.now(), s.resetHour ?? 0)).length
    const capLabel = CAPABILITY_LABEL[s.capability] || s.capability
    return `<button type="button" class="site${active}" data-site="${esc(s.id)}">
      <div class="name">${esc(s.name)} <span class="cap cap-${esc(s.capability)}">${esc(capLabel)}</span></div>
      <div class="meta">${esc(s.id)} · ${s.accounts} 个账号 · ${esc(s.protocol)}</div>
      <div class="site-progress"><strong>${done}<small> / ${s.accounts} 今日完成</small></strong>${statusBadge(s.lastResult?.outcome)}</div>
      <div class="meta">下次：${s.nextAt ? esc(fmtTime(s.nextAt)) : "未安排"}</div>
      ${heartbeat(s, state)}
    </button>`
  }).join(""))
}

// 账号表单的站点下拉属于账号面板：站点面板隐藏时也要随账号面板渲染。
function renderSiteSelect(state) {
  const select = $("#site")
  if (select) {
    const previous = select.value
    select.innerHTML = state.sites.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}（${esc(CAPABILITY_LABEL[s.capability] || s.capability)}）</option>`).join("")
    select.value = accountDirty ? previous : state.selectedSiteId || previous || state.sites[0]?.id || ""
  }
  syncSiteKinds()
}

function openUrlOf(site) {
  try {
    const url = new URL(site.checkinPath || "/", site.origin)
    return /^https?:$/.test(url.protocol) ? url.href : ""
  } catch { return "" }
}

// 页面在 sandbox="allow-scripts" 的 iframe 里，没有 allow-popups，window.open 必被拦。
// 打开动作交给本机服务：服务端用系统默认浏览器打开，并立即扫描/导入该站点的登录态。
async function readBrowserSite(siteId, refresh = false) {
  return api("/api/browser-accounts/read-site", {
    method: "POST",
    body: JSON.stringify({ siteId, refresh }),
  })
}

async function openSiteUrl(siteId, href) {
  if (!siteId || busy) return
  setBusy(true)
  try {
    await api("/api/open", { method: "POST", body: JSON.stringify({ siteId, url: href }) })
    let read = null
    const deadline = Date.now() + 9000
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      read = await readBrowserSite(siteId, true)
      if (read.imported || read.updated) break
      if (read.supported === false || read.needsCookie) break
      await new Promise((resolve) => setTimeout(resolve, 1600))
    }
    const imported = Number(read?.imported) || 0
    const updated = Number(read?.updated) || 0
    if (imported || updated) {
      toast(`已打开并读取登录态：新增 ${imported}，更新 ${updated}`, "ok")
      await render()
    } else if (read?.needsCookie) {
      // 按该站点 authKinds 给出可粘贴的凭据类型，而不是一律让贴 API 密钥。
      const kinds = sitePasteKinds(siteId)
      tokenImportSiteId = siteId
      tokenImportKind = kinds.includes("cookie") ? "cookie" : "bearer"
      renderDetail(current || { sites: [] })
      toast(`已在调试浏览器打开${siteId}（只开当前站点一个标签；GitHub / Linux.do 只需登录一次，登录态会自动续期 30 天）。登录后再次点击「打开并读取登录态」即可导入；也可在站点页面复制${kinds.length ? kinds.join(" 或 ") : "凭据"}回本页粘贴导入。`, "warn")
    } else {
      const kinds = sitePasteKinds(siteId)
      toast((read?.message || "已打开站点；未发现可导入的登录态") + (kinds.length ? `；可粘贴${kinds.join(" 或 ")}导入` : ""), "warn")
    }
  } catch (error) {
    toast(`打开失败：${error.message}`, "bad")
  } finally {
    setBusy(false)
  }
}

async function copySiteUrl(href) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(href)
    else {
      const input = document.createElement("textarea")
      input.value = href
      input.style.cssText = "position:fixed;left:-9999px;top:0"
      document.body?.appendChild(input)
      input.select()
      document.execCommand?.("copy")
      input.remove()
    }
    toast("签到页地址已复制", "ok")
  } catch { toast("复制失败，请手动选中地址", "bad") }
}

function renderDetail(state) {
  const site = state.sites.find((s) => s.id === state.selectedSiteId) || state.sites[0]
  if (!site) { put("#detail", "<p>没有站点。</p>"); return }
  const last = site.lastResult
  const done = Object.values(site.completed || {}).filter((d) => d === periodKey(Date.now(), site.resetHour ?? 0)).length
  const canCheckin = ["supported-server", "experimental"].includes(site.capability)
  const canBalance = Boolean(site.balancePath)
  const href = openUrlOf(site)
  const kinds = Array.isArray(site.authKinds) ? site.authKinds : []
  const supportsBearer = kinds.includes("bearer")
  const supportsCookie = kinds.includes("cookie") || kinds.includes("session")
  const capability = SITE_CAP_DETAIL[site.capability] || CAPABILITY_LABEL[site.capability] || site.capability
  const importGuide = supportsBearer && supportsCookie
    ? "粘贴 API 密钥或 Cookie 均可；HttpOnly Cookie 无法后台读取时优先粘贴 Cookie，或启动调试浏览器。"
    : supportsBearer
      ? "粘贴 API 密钥；若站点启用 HttpOnly Cookie 且无 API 密钥，可启动调试浏览器读取。"
      : supportsCookie
        ? "粘贴 Cookie 会话；HttpOnly Cookie 无法后台读取，可启动调试浏览器读取。"
        : "该站点不支持粘贴凭据，请在浏览器中完成登录态相关操作。"
  put("#detail", `
    <div class="detail-head"><b>${esc(site.name)}</b> ${statusBadge(last?.outcome)}</div>
    <div class="meta">${esc(site.origin)} · ${esc(site.protocol)} · ${esc(capability)}${site.verified ? "" : " · 未校准"}</div>
    <p class="hint">${esc(site.scheduleNote || "")}</p>
    ${heartbeat(site, state)}
    <dl class="kv">
      <dt>今日已完成</dt><dd>${done} / ${site.accounts}</dd>
      <dt>重置周期</dt><dd>每日 ${site.resetHour ?? 0}:00（北京时间）</dd>
      <dt>下次自动</dt><dd>${site.nextAt ? esc(fmtTime(site.nextAt)) : "—"}</dd>
      <dt>失败重试</dt><dd>${site.retryAt ? esc(fmtTime(site.retryAt)) : "—"}</dd>
      <dt>额度复核</dt><dd>${site.reviewAt ? esc(fmtTime(site.reviewAt)) : "—"}</dd>
      <dt>凭据导入方式</dt><dd>${esc(importGuide)}</dd>
      <dt>最近结果</dt><dd>${last ? `${esc(outcomeLabel(last.outcome))} · ${esc(fmtTime(last.timestamp))}${last.message ? " · " + esc(last.message) : ""}` : "尚无记录"}</dd>
    </dl>
    <div class="actions">
      ${canCheckin ? `<button type="button" data-act="site-checkin" data-site-id="${esc(site.id)}">立即签到</button>` : '<span class="hint">该站点需在浏览器中手动完成</span>'}
      ${canBalance ? `<button type="button" data-act="site-balance" data-site-id="${esc(site.id)}">刷新额度</button>` : ""}
      ${href ? `<button type="button" data-act="open-site" data-site-id="${esc(site.id)}" data-url="${esc(href)}">打开并读取登录态 ↗</button>` : ""}
      ${supportsBearer ? `<button type="button" data-act="start-import-token" data-site-id="${esc(site.id)}" data-kind="bearer">粘贴 API 密钥导入</button>` : ""}
      ${supportsCookie ? `<button type="button" data-act="start-import-token" data-site-id="${esc(site.id)}" data-kind="cookie">粘贴 Cookie 导入</button>` : ""}
    </div>
    <p class="hint">一键读取会先打开站点并轮询本机登录态，命中即自动导入且只回显新增/更新数量；Token、Cookie 与密码不会出现在页面或提示中。</p>`)
  if (tokenImportSiteId === site.id && (supportsBearer || supportsCookie)) {
    // 按站点能力校正表单类型：站点不支持的类型不得回退成另一种入口。
    const formKind = tokenImportKind === "cookie" && supportsCookie ? "cookie" : tokenImportKind === "bearer" && supportsBearer ? "bearer" : supportsBearer ? "bearer" : "cookie"
    const box = document.createElement("form")
    box.id = "token-import-form"
    box.className = "form"
    box.innerHTML = formKind === "bearer"
      ? `<label for="token-import-secret">API 密钥（Bearer Token）</label><input id="token-import-secret" type="password" autocomplete="off" placeholder="粘贴站点 API 密钥，例如 sk-..." spellcheck="false"><div class="actions"><button type="button" class="primary" data-act="import-token" data-site-id="${esc(site.id)}" data-kind="bearer" ${tokenImportBusy ? "disabled" : ""}>${tokenImportBusy ? "正在保存并验证…" : "保存并验证额度"}</button><button type="button" data-act="cancel-import-token">取消</button></div><p class="hint">适用于支持 API 密钥 / Bearer 的站点；New API 站点的 HttpOnly Cookie 登录也可用此方式。密钥只保存在本机服务，不会显示在页面或日志里。</p>`
      : `<label for="token-import-secret">Cookie 会话</label><input id="token-import-secret" type="password" autocomplete="off" placeholder="粘贴完整 Cookie，例如 name=value; other=value" spellcheck="false"><div class="actions"><button type="button" class="primary" data-act="import-token" data-site-id="${esc(site.id)}" data-kind="cookie" ${tokenImportBusy ? "disabled" : ""}>${tokenImportBusy ? "正在保存并验证…" : "保存并验证额度"}</button><button type="button" data-act="cancel-import-token">取消</button></div><p class="hint">适用于只支持 Cookie 会话的站点（如 Sean AI）。可从调试浏览器读取，或在浏览器开发者工具 Application → Cookies 中复制该站点 Cookie。Cookie 只保存在本机服务，不会显示在页面或日志里。</p>`
    document.querySelector("#detail")?.appendChild(box)
    setTimeout(() => document.querySelector("#token-import-secret")?.focus(), 0)
  }
}

async function importApiKey(siteId, kind = "bearer") {
  if (tokenImportBusy || busy) return
  const input = document.querySelector("#token-import-secret")
  const token = String(input?.value || "").trim()
  if (!token) { toast(kind === "cookie" ? "请先粘贴 Cookie" : "请先粘贴 API 密钥", "warn"); return }
  const credentialKind = kind === "cookie" ? "cookie" : "bearer"
  tokenImportBusy = true
  setBusy(true)
  try {
    const site = current?.sites?.find((s) => s.id === siteId)
    const result = await api("/api/accounts", { method: "POST", body: JSON.stringify({ siteId, label: `${site?.name || siteId} ${credentialKind === "cookie" ? "Cookie" : "API"}`, credential: { kind: credentialKind, value: token } }) })
    if (input) input.value = ""
    tokenImportSiteId = null
    tokenImportKind = null
    toast(`正在保存并验证${credentialKind === "cookie" ? " Cookie" : " API 密钥"}…`, "info")
    await render()
    const accountId = result?.account?.id
    if (accountId) {
      try {
        const check = await api("/api/balance", { method: "POST", body: JSON.stringify({ accountIds: [accountId] }) })
        const outcome = check.results?.[0]
        const ok = outcome && ["ok", "done", "completed", "success", "ready"].includes(String(outcome.outcome || "").toLowerCase())
        const hardFailure = ["login_required", "verification_required", "interface_changed"].includes(String(outcome?.outcome || "").toLowerCase())
        if (!ok && hardFailure) {
          try {
            await api(`/api/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" })
            toast(`未通过验证，已撤销保存：${outcome?.message || outcome?.outcome || "凭据无效"}`, "bad")
          } catch (deleteError) {
            toast(`未通过验证，且撤销保存失败：${deleteError.message}`, "bad")
          }
          await render()
          return
        }
        toast(ok ? "验证成功：额度已更新" : `已保存；额度验证结果：${outcome ? (outcome.message || outcome.outcome || "未知") : "无返回"}`, ok ? "ok" : "warn")
      } catch (error) {
        toast(`已保存；验证暂未成功：${error.message}`, "warn")
      }
      await render()
    }
  } catch (error) {
    toast(`导入失败：${error.message}`, "bad")
  } finally {
    tokenImportBusy = false
    setBusy(false)
  }
}

function sortHeader(field, label, numeric = false) {
  const active = sortKey === field
  const ariaSort = active ? (sortDir > 0 ? "ascending" : "descending") : "none"
  return `<th scope="col" aria-sort="${ariaSort}"${numeric ? ' class="numeric"' : ""}><button type="button" class="sort${active ? " active" : ""}" data-sort="${field}" aria-label="按${esc(label)}排序">${esc(label)}${active ? (sortDir > 0 ? " ▲" : " ▼") : ""}</button></th>`
}

function renderAccounts(state) {
  for (const id of selectedAccounts) if (!state.accounts.some((a) => a.id === id)) selectedAccounts.delete(id)
  const rows = filteredAccounts(state)
  put("#accounts-count", `${rows.length} / ${state.accounts.length} 个账号`)
  put("#accounts", rows.length ? `<table class="account-table"><thead><tr><th scope="col">选择</th>${sortHeader("label", "账号 / 分组")}${sortHeader("site", "站点 / 来源")}${sortHeader("balance", "最新余额", true)}${sortHeader("expiry", "状态与最近验证")}<th scope="col">操作</th></tr></thead><tbody>${rows.map((a) => {
    const last = lastHistoryOf(a, state)
    const quota = viewOf(state).balances.get(`${a.siteId}:${a.id}`)
    return `<tr><td><input type="checkbox" data-select-account="${esc(a.id)}" aria-label="选择 ${esc(a.label)}" ${selectedAccounts.has(a.id) ? "checked" : ""}></td>
      <td><b class="cell-label" title="${esc(a.label)}">${esc(a.label)}</b><small>${esc(a.group || "未分组")}</small><div class="tags">${(a.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>${a.note ? `<small class="cell-note" title="${esc(a.note)}">${esc(a.note)}</small>` : ""}</td>
      <td>${esc(siteName(a.siteId))}<small>${esc(sourceLabel(a))} · ${esc(a.credentialKind)}</small></td>
      <td class="numeric">${esc(fmtQuota(quota?.afterQuota, a.siteId))}<small>${quota ? esc(fmtTime(quota.timestamp)) : "尚未检查"}</small></td>
      <td><span class="badge ${a.enabled !== false ? "ok" : "info"}">${a.enabled !== false ? "启用" : "停用"}</span> ${completionOf(a, state) ? '<span class="badge ok">今日完成</span>' : ""} ${expiryBadge(a)}<small>${a.hasSecret ? "凭据已保存，非登录证明" : "无可用凭据"}</small><small>${last ? `${esc(outcomeLabel(last.outcome))} · ${esc(fmtTime(last.timestamp))}` : quota ? `余额最近验证 · ${esc(fmtTime(quota.timestamp))}` : "尚未验证登录"}</small></td>
      <td><div class="row-actions"><button type="button" data-drawer-account="${esc(a.id)}">详情</button><button type="button" data-account-balance="${esc(a.id)}">余额</button><button type="button" data-account-checkin="${esc(a.id)}">签到</button><button type="button" data-account-toggle="${esc(a.id)}">${a.enabled !== false ? "停用" : "启用"}</button><button type="button" data-account-edit="${esc(a.id)}">编辑</button><button type="button" data-del="${esc(a.id)}" class="danger">删除</button></div></td></tr>`
  }).join("")}</tbody></table>` : empty(state.accounts.length ? "没有匹配的账号" : "还没有账号", state.accounts.length ? "调整搜索、快捷筛选或分组标签条件。" : "在下方手动添加，或先预览宿主与浏览器登录态。"))
  updateSelection(rows)
}

function renderQuickFilters(state) {
  const counts = {}
  for (const item of QUICK_FILTERS) counts[item.id] = item.id === "all" ? state.accounts.length : state.accounts.filter((a) => quickMatch(item.id, a, state)).length
  put("#quick-filters", QUICK_FILTERS.map((item) => `<button type="button" class="chip${quickFilter === item.id ? " active" : ""}" data-quick="${item.id}" aria-pressed="${quickFilter === item.id}">${esc(item.label)} <b>${counts[item.id]}</b></button>`).join(""))
}

function renderFacets(state) {
  const groups = new Map()
  const tags = new Map()
  for (const a of state.accounts) {
    if (a.group) groups.set(a.group, (groups.get(a.group) || 0) + 1)
    for (const t of a.tags || []) tags.set(t, (tags.get(t) || 0) + 1)
  }
  if (!groups.size && !tags.size) { put("#account-facets", ""); return }
  const row = (label, kind, map, active) => map.size
    ? `<div class="facet-row"><span>${esc(label)}</span>${[...map.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => `<button type="button" class="facet${active === name ? " active" : ""}" data-facet="${esc(kind)}" data-facet-value="${esc(name)}">${esc(name)} <em>${count}</em></button>`).join("")}</div>`
    : ""
  put("#account-facets", row("分组", "group", groups, facetGroup) + row("标签", "tag", tags, facetTag)
    + (facetGroup || facetTag ? '<div class="facet-row"><span></span><button type="button" class="facet" data-facet="clear">清除分组标签筛选</button></div>' : ""))
}

function renderSettings(state) {
  if (settingsDirty) return
  const settings = state.settings
  if ($("#auto-enabled")) $("#auto-enabled").checked = Boolean(settings.enabled)
  if ($("#auto-time")) $("#auto-time").value = settings.time
  if ($("#auto-extra-times")) $("#auto-extra-times").value = (settings.times || []).slice(1).join(", ")
  if ($("#auto-days")) $("#auto-days").value = (settings.days || []).length === 7 ? "" : (settings.days || []).join(", ")
  if ($("#auto-catchup")) $("#auto-catchup").checked = settings.catchUp?.enabled !== false
  if ($("#auto-catchup-window")) $("#auto-catchup-window").value = settings.catchUp?.maxDelayMinutes ?? 1440
  if ($("#auto-retry")) $("#auto-retry").value = (settings.autoRetry?.delaysMin || []).join(", ")
  if ($("#balance-review")) $("#balance-review").value = (settings.balanceReview?.delaysMin || []).join(", ")
  if ($("#locale")) $("#locale").value = settings.locale || "zh-CN"
  put("#site-toggles", state.sites.map((s) => {
    const manual = ["manual-only", "balance-only"].includes(s.capability)
    return `<label class="check" ${manual ? 'title="该站点仅支持手动签到，不参与自动调度"' : ""}><input type="checkbox" data-toggle-site="${esc(s.id)}" ${!manual && settings.siteEnabled[s.id] !== false ? "checked" : ""} ${manual ? "disabled" : ""}><span>${esc(s.name)}</span></label>`
  }).join(""))
  const next = state.sites.map((s) => s.nextAt).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)[0]
  put("#schedule-note", esc(settings.enabled
    ? `北京时间 ${(settings.times || [settings.time]).join(" / ")} 执行（星期 ${(settings.days || []).join(",")}）；${settings.catchUp?.enabled !== false ? `当日补签窗口 ${settings.catchUp?.maxDelayMinutes ?? 1440} 分钟；` : "关闭补签；"}下次：${next ? fmtTime(next) : "—"}。Chatflows 等非零点重置站点在重置后执行。`
    : "自动签到已关闭，仍可手动签到。"))
}

function renderSchedulerDetail(state) {
  if (!state) return
  const info = schedulerInfo || {}
  const rows = state.sites.map((s) => {
    const d = info.sites?.[s.id] || {}
    return `<div class="summary-row"><div><b>${esc(s.name)}</b><small>下次 ${d.nextAt ? esc(fmtTime(d.nextAt)) : "未安排"} · 重试 ${d.retryAt ? esc(fmtTime(d.retryAt)) : "—"} · 复核 ${d.reviewAt ? esc(fmtTime(d.reviewAt)) : "—"}</small></div>${statusBadge(s.lastResult?.outcome)}</div>`
  }).join("")
  const sourceNote = schedulerError ? `实时状态读取失败：${esc(schedulerError)}；可点「立即运行调度」重试` : schedulerInfo ? "已从 /api/scheduler 读取实时状态" : "点击「立即运行调度」可拉取实时状态"
  put("#scheduler-detail", `<div class="summary-row"><div><b>${info.running || state.running ? "调度执行中" : "调度空闲"}</b><small>${sourceNote}</small></div></div>${rows}`)
}

function renderReport() {
  const report = reportData
  if (!report) { put("#report-summary", skeleton()); put("#report-by-day", skeleton()); put("#report-by-site", skeleton()); return }
  if ($("#report-month") && $("#report-month").value !== report.month) $("#report-month").value = report.month
  const t = report.totals || {}
  put("#report-summary", [
    ["确认奖励", report.currency === "USD" ? `$${Number(t.confirmedUsd || 0).toFixed(2)}` : "—", `流水确认 ${t.confirmedQuota ?? 0} 原始额度`],
    ["站点回报", report.currency === "USD" ? `$${Number(t.reportedUsd || 0).toFixed(2)}` : "—", "无流水证据，未计入确认收益"],
    ["成功 / 已签", `${t.successCount ?? 0} / ${t.alreadyCount ?? 0}`, `失败 ${t.failureCount ?? 0} · 成功率 ${t.successRate === null || t.successRate === undefined ? "—" : t.successRate + "%"}`],
    ["活跃覆盖", `${t.activeDays ?? 0} 天`, `${t.sitesActive ?? 0} 个站点 · ${t.accountsActive ?? 0} 个账号`],
  ].map(([name, value, note]) => `<div class="stat"><span>${esc(name)}</span><b>${esc(value)}</b><small>${esc(note)}</small></div>`).join(""))
  const dayRows = (report.byDay || []).filter((r) => r.successCount || r.alreadyCount || r.failureCount || r.confirmedQuota || r.reportedQuota)
  put("#report-by-day", dayRows.length ? `<table><thead><tr><th>日期</th><th>确认奖励(USD)</th><th>站点回报(USD)</th><th>成功</th><th>已签</th><th>失败</th></tr></thead><tbody>${dayRows.map((r) => `<tr><td>${esc(r.day)}</td><td>${esc(r.confirmedUsd)}</td><td>${esc(r.reportedUsd)}</td><td>${esc(r.successCount)}</td><td>${esc(r.alreadyCount)}</td><td>${esc(r.failureCount)}</td></tr>`).join("")}</tbody></table>` : empty("本月暂无签到流水", "执行签到后，按流水确认的奖励会显示在月报中。"))
  const siteRows = report.bySite || []
  put("#report-by-site", siteRows.length ? `<table><thead><tr><th>站点</th><th>确认奖励(USD)</th><th>站点回报(USD)</th><th>成功</th><th>失败</th></tr></thead><tbody>${siteRows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.confirmedUsd)}</td><td>${esc(r.reportedUsd)}</td><td>${esc(r.successCount)}</td><td>${esc(r.failureCount)}</td></tr>`).join("")}</tbody></table>` : empty("本月暂无站点数据"))
}

function exportReportCsv() {
  const report = reportData
  if (!report) { toast("月报尚未加载", "warn"); return }
  const header = ["日期", "确认奖励(USD)", "站点回报(USD)", "成功", "已签", "失败"]
  const body = (report.byDay || []).map((r) => [r.day, r.confirmedUsd, r.reportedUsd, r.successCount, r.alreadyCount, r.failureCount])
  download(`aicoding-report-${report.month}.csv`, [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8")
  toast(`已导出 ${report.month} 月报 CSV`, "ok")
}

async function runIssueAction(button) {
  if (busy) return
  const action = button.dataset.issueAction
  setBusy(true)
  try {
    if (action === "relogin") {
      const result = await api("/api/accounts/relogin", { method: "POST", body: JSON.stringify({ accountId: button.dataset.issueAccount }) })
      toast(result.message || "已打开站点，请完成登录后点「读取登录态」", "ok")
    } else {
      const result = await api("/api/open", { method: "POST", body: JSON.stringify({ siteId: button.dataset.issueSite }) })
      toast(result.message || "已打开站点", "ok")
    }
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

function renderLedger(state) {
  const rows = filteredRecords(state.quotaLedger || [], "ledger", "apiStatus")
  const changes = rows.map((r) => { const ev = evidenceOf(r); return ev.creditChange ?? ev.balanceChange }).filter((v) => typeof v === "number")
  const total = changes.reduce((sum, v) => sum + v, 0)
  const changedRows = rows.filter((r) => { const ev = evidenceOf(r); return Number.isFinite(ev.creditChange ?? ev.balanceChange) })
  const changeUnits = new Set(changedRows.map((r) => unitKey(r.siteId)))
  const changeTotal = !changedRows.length ? "—" : changeUnits.size === 1 ? esc(fmtChange(total, changedRows[0].siteId)) : "多单位"
  put("#ledger-summary", `<div><span>记录数</span><b>${rows.length}</b></div><div class="${total > 0 ? "up" : total < 0 ? "down" : ""}"><span>额度变化合计</span><b>${changeTotal}</b></div><div><span>有变化记录</span><b>${changes.filter((v) => v !== 0).length}</b></div><div><span>站点</span><b>${new Set(rows.map((r) => r.siteId)).size}</b></div>`)
  if (!rows.length) { put("#ledger", '<p class="hint">暂无额度记录。签到成功或刷新额度后会出现签到前后余额与证据。</p>'); return }
  const shown = rows.slice(0, 300)
  const hasBefore = shown.some((r) => Number.isFinite(r.beforeQuota))
  const hasChange = shown.some((r) => { const ev = evidenceOf(r); return Number.isFinite(ev.creditChange ?? ev.balanceChange) })
  const body = shown.map((r) => {
    const ev = evidenceOf(r)
    const change = ev.creditChange ?? ev.balanceChange
    return `<tr>
      <td>${esc(r.day)}</td><td>${esc(siteName(r.siteId))}</td><td>${esc(r.account?.username || r.account?.id || "—")}</td>
      ${hasBefore ? `<td class="numeric">${esc(fmtQuota(r.beforeQuota, r.siteId))}</td>` : ""}<td class="numeric">${esc(fmtQuota(r.afterQuota, r.siteId))}</td>
      ${hasChange ? `<td class="numeric">${esc(fmtChange(change, r.siteId))}</td>` : ""}<td><span class="badge ev-${esc(ev.kind)}">${esc(outcomeLabel(ev.kind))}</span></td>
      <td>${esc(outcomeLabel(r.apiStatus))}</td>
    </tr>`
  }).join("")
  const truncated = rows.length > shown.length ? `<p class="hint">仅显示前 ${shown.length} 条（共 ${rows.length} 条）；用筛选缩小范围，或导出 CSV 查看全部筛选结果。</p>` : ""
  const head = `<tr><th>周期</th><th>站点</th><th>账号</th>${hasBefore ? '<th class="numeric">签到前</th>' : ""}<th class="numeric">签到后</th>${hasChange ? '<th class="numeric">额度变化</th>' : ""}<th>证据</th><th>接口状态</th></tr>`
  put("#ledger", `<table class="ledger"><thead>${head}</thead><tbody>${body}</tbody></table>${truncated}`)
}

function renderHistory(state) {
  const rows = historyRows(state)
  const items = filteredRecords(rows, "history", "outcome")
  const shown = items.slice(0, 300)
  const groups = groupSimilar(shown, (h) => `${h.siteId}|${h.outcome}|${h.message || h.reason || ""}`)
  const merged = shown.length - groups.length
  put("#history-count", `${shown.length} / ${items.length} 条${merged > 0 ? ` · 合并 ${merged} 条重复` : ""}${historyExtra.length ? " · 含扩展记录" : ""}${historyDone ? " · 已加载全部" : ""}`)
  put("#history", groups.length
    ? groups.map((g) => {
      const h = g.rows[0]
      return `<div class="history-item">${statusBadge(h.outcome)}${repeatBadge(g.rows.length)} <small>${esc(fmtTime(h.timestamp))} · ${esc(siteName(h.siteId))} · ${esc(h.reason || "")}</small> <span>${esc(h.message || "")}</span></div>`
    }).join("")
    : `<p class="hint">暂无执行历史。</p>`)
  renderEvents(state.events)
}

// 数据指纹：账号资料 + 相关 history/ledger 规模与最新时间；无变化不重绘，轮询不再丢焦点。
function drawerFingerprintOf(a, state) {
  const hist = (state.history || []).filter((h) => h.accountId === a.id || h.account?.id === a.id)
  const ledger = (state.quotaLedger || []).filter((r) => (r.account?.id || r.accountId) === a.id)
  const quota = viewOf(state).balances.get(`${a.siteId}:${a.id}`)
  return JSON.stringify([a.updatedAt, a.enabled !== false, a.label, a.group, a.tags || [], a.note, a.hasSecret,
    a.credentialExpiresAt, a.credentialUpdatedAt, siteById(state, a.siteId)?.completed?.[a.id] || "",
    hist.length, ledger.length, hist[0]?.timestamp || 0, ledger[0]?.timestamp || ledger[0]?.updatedAt || 0,
    quota?.afterQuota ?? null, quota?.timestamp || 0])
}
function renderDrawer(state) {
  if (!drawerId || !$("#drawer-body")) return
  const a = state?.accounts.find((x) => x.id === drawerId)
  if (!a) { closeDrawer(); return }
  const title = $("#drawer-title")
  if (title) title.textContent = `${a.label || a.id} · ${siteName(a.siteId)}`
  const fingerprint = drawerFingerprintOf(a, state)
  if (fingerprint === drawerFingerprint) return
  drawerFingerprint = fingerprint
  const active = document.activeElement
  const activeAct = active?.dataset?.drawerAct || ""
  const activeId = active?.dataset?.id || ""
  const site = siteById(state, a.siteId)
  const quota = viewOf(state).balances.get(`${a.siteId}:${a.id}`)
  const e = expiryOf(a)
  const records = (state.history || []).filter((h) => h.accountId === a.id || h.account?.id === a.id).slice(0, 8)
  const ledger = (state.quotaLedger || []).filter((r) => (r.account?.id || r.accountId) === a.id).slice(0, 5)
  put("#drawer-body", `
    <div class="drawer-block"><h3>资料</h3><dl class="drawer-facts">
      <dt>名称</dt><dd>${esc(a.label)}</dd>
      <dt>站点</dt><dd>${esc(siteName(a.siteId))}${site ? ` · ${esc(CAPABILITY_LABEL[site.capability] || site.capability)}` : ""}</dd>
      <dt>来源</dt><dd>${esc(sourceLabel(a))}${a.hostAccount ? " · 引用宿主登录" : ""}</dd>
      <dt>凭据类型</dt><dd>${esc(a.credentialKind)}${a.hasSecret ? " · 已保存（不回显）" : " · 未保存"}</dd>
      <dt>分组</dt><dd>${esc(a.group || "未分组")}</dd>
      <dt>标签</dt><dd>${(a.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("") || "—"}</dd>
      <dt>备注</dt><dd>${esc(a.note || "—")}</dd>
      <dt>状态</dt><dd>${a.enabled !== false ? "启用" : "停用"}${completionOf(a, state) ? " · 今日已完成" : " · 今日未完成"}</dd>
      <dt>凭据到期</dt><dd>${e ? `${esc(fmtTime(e.at))}（${e.level === "expired" ? "已过期" : `剩 ${e.days} 天`}）` : "未记录到期时间"}</dd>
      <dt>凭据更新</dt><dd>${a.credentialUpdatedAt ? esc(fmtTime(Date.parse(a.credentialUpdatedAt))) : "—"}</dd>
      <dt>创建 / 更新</dt><dd>${esc(fmtTime(Date.parse(a.createdAt)))} / ${esc(fmtTime(Date.parse(a.updatedAt)))}</dd>
      <dt>最新余额</dt><dd>${esc(fmtQuota(quota?.afterQuota, a.siteId))}${quota ? ` · ${esc(fmtTime(quota.timestamp))}` : ""}</dd>
    </dl></div>
    <div class="drawer-block"><h3>最近执行</h3><div class="timeline">${records.length ? records.map((h) => `<div class="timeline-row">${statusBadge(h.outcome)}<div>${esc(h.message || h.reason || "无附加说明")}<small>${esc(fmtTime(h.timestamp))}</small></div></div>`).join("") : '<p class="hint">还没有执行记录。</p>'}</div></div>
    <div class="drawer-block"><h3>额度记录</h3><div class="timeline">${ledger.length ? ledger.map((r) => `<div class="timeline-row"><span class="badge ev-${esc(evidenceOf(r).kind)}">${esc(outcomeLabel(evidenceOf(r).kind))}</span><div>${esc(r.day)} · ${esc(fmtQuota(r.beforeQuota, r.siteId || a.siteId))} → ${esc(fmtQuota(r.afterQuota, r.siteId || a.siteId))}<small>${esc(fmtChange(evidenceOf(r).creditChange ?? evidenceOf(r).balanceChange, r.siteId || a.siteId))}</small></div></div>`).join("") : '<p class="hint">还没有额度快照。</p>'}</div></div>
    <div class="drawer-block"><h3>操作</h3><div class="actions">
      <button type="button" data-drawer-act="checkin" data-id="${esc(a.id)}">签到</button>
      <button type="button" data-drawer-act="balance" data-id="${esc(a.id)}">检查余额</button>
      <button type="button" data-drawer-act="edit" data-id="${esc(a.id)}">编辑资料</button>
      <button type="button" data-drawer-act="toggle" data-id="${esc(a.id)}">${a.enabled !== false ? "停用" : "启用"}</button>
      <button type="button" class="danger" data-drawer-act="delete" data-id="${esc(a.id)}">删除</button>
    </div></div>`)
  // 必须重绘时把焦点归还到同一操作按钮，避免 activeElement 掉回 body。
  if (activeAct) {
    const match = $$("#account-drawer [data-drawer-act]").find((el) => el.dataset.drawerAct === activeAct && el.dataset.id === activeId)
    try { match?.focus() } catch {}
  }
}

function renderPanel(name, state) {
  if (!state) return
  if (name === "overview") { renderStats(state); renderExpiry(state) }
  else if (name === "accounts") { renderQuickFilters(state); renderFacets(state); renderAccounts(state); renderSiteSelect(state) }
  else if (name === "sites") { renderSites(state); renderDetail(state) }
  else if (name === "ledger") renderLedger(state)
  else if (name === "history") renderHistory(state)
  else if (name === "report") renderReport()
  else if (name === "settings") { renderSettings(state); renderSchedulerDetail(state) }
}

function renderAll(state) {
  renderFilters(state)
  renderSchedulerPill(state)
  renderConnection(true)
  // 首帧全量绘制；之后每轮只渲染可见面板，隐藏面板切回时补渲染。
  const full = !firstPaintDone
  firstPaintDone = true
  for (const name of PANELS) {
    if (full || name === activePanel) { renderPanel(name, state); stalePanels.delete(name) }
    else stalePanels.add(name)
  }
  renderDrawer(state)
}

async function render() {
  const seq = ++renderSeq
  if (!current) {
    renderConnection(null)
    for (const id of ["#stats", "#trend", "#balance-summary", "#todos", "#anomalies", "#sites", "#detail", "#accounts", "#ledger", "#history"]) put(id, skeleton())
  }
  let state
  try {
    const [stateRes, issuesRes, reportRes] = await Promise.allSettled([
      api("/api/state"),
      api("/api/issues"),
      api(`/api/report${reportMonth ? "?month=" + encodeURIComponent(reportMonth) : ""}`),
    ])
    if (stateRes.status === "rejected") throw stateRes.reason
    state = stateRes.value
    issuesData = issuesRes.status === "fulfilled" ? issuesRes.value : null
    reportData = reportRes.status === "fulfilled" ? reportRes.value : null
  }
  catch (error) {
    if (seq !== renderSeq) return
    renderConnection(false)
    if (current) {
      // 已有上一帧：保留全部面板，只更新同步状态与提示，网络抖动不清空数据。
      if ($("#refresh-note")) $("#refresh-note").textContent = `同步失败：${error.message}`
      toast(error.message, "bad")
      return
    }
    if ($("#stats")) {
      for (const id of ["#stats", "#trend", "#balance-summary", "#todos", "#anomalies", "#sites", "#detail", "#accounts", "#ledger", "#history"]) put(id, empty("数据尚未连接", "本地服务暂时不可用，请稍后刷新。"))
      renderEvents([])
      if ($("#refresh-note")) $("#refresh-note").textContent = `同步失败：${error.message}`
    }
    throw error
  }
  if (seq !== renderSeq) return
  current = state
  renderAll(state)
  const bootError = $("#boot-error")
  if (bootError) { bootError.hidden = true; bootError.textContent = "" }
  if ($("#refresh-note")) $("#refresh-note").textContent = `已同步 · ${new Date().toLocaleTimeString(uiLocale(), { hour12: false, timeZone: TZ })}${accountDirty || settingsDirty || editingId ? " · 已保留未保存输入" : ""}`
}

function setBusy(value) {
  busy = value
  for (const id of ["#refresh", "#checkin", "#balance", "#save-account"]) { const el = $(id); if (el) el.disabled = value }
  document.body.classList.toggle("busy", value)
  // 键盘激活同样被挡住：逐个 disabled，而不是只靠 CSS 指针拦截。
  for (const el of $$("[data-bulk], [data-del], [data-account-checkin], [data-account-balance], [data-account-toggle], [data-account-edit], [data-drawer-account], [data-sort], [data-act], [data-drawer-act], [data-quick], [data-quick-checkin], [data-facet], [data-cmd], [data-issue-action], #host-preview, #host-import, #browser-preview, #browser-import, #browser-launch, #browser-takeover, #edit-form button, #edit-form input, #edit-form select, #settings-form input, #settings-form select, #settings-form button, #scheduler-run, #history-more, #export-history, #export-ledger, #export-accounts, #overview-export, #report-export, #report-month")) el.disabled = value
  if (historyDone) { const more = $("#history-more"); if (more) more.disabled = true }
  if (!value) updateSelection()
}

async function runCheckin(body) {
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  setBusy(true)
  try {
    const result = await api("/api/checkin", { method: "POST", body: JSON.stringify(body || {}) })
    const counts = result.summary?.counts || {}
    const parts = Object.entries(counts).map(([k, v]) => `${outcomeLabel(k)} ${v}`)
    toast(`签到完成：${parts.length ? parts.join("，") : "没有可执行的账号"}`, "ok")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

async function runBalance(body) {
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  setBusy(true)
  try {
    const result = await api("/api/balance", { method: "POST", body: JSON.stringify(body || {}) })
    const counts = result.summary?.counts || {}
    const parts = Object.entries(counts).map(([k, v]) => `${outcomeLabel(k)} ${v}`)
    toast(parts.length ? `刷新额度：${parts.join("，")}` : `刷新完成：${result.results?.length ?? 0} 个账号`, "ok")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

function updateSelection(rows = null) {
  put("#selection-note", `已选 ${selectedAccounts.size} 个`)
  const all = $("#select-filtered")
  if (all) {
    const list = rows || filteredAccounts()
    all.checked = list.length > 0 && list.every((a) => selectedAccounts.has(a.id))
    all.indeterminate = !all.checked && list.some((a) => selectedAccounts.has(a.id))
    all.disabled = list.length === 0 || busy
  }
  for (const el of $$("[data-bulk]")) el.disabled = busy || selectedAccounts.size === 0
}

function setPanel(name) {
  if (!PANELS.includes(name)) return
  activePanel = name
  if ($("#page-title")) $("#page-title").textContent = PANEL_TITLES[name]
  if ($("#page-subtitle")) $("#page-subtitle").textContent = PANEL_SUBTITLES[name]
  for (const panel of $$(".view")) panel.hidden = panel.id !== `panel-${name}`
  for (const button of $$("[data-panel]")) {
    button.classList.toggle("active", button.dataset.panel === name)
    if (button.dataset.panel === name) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current")
  }
  $("#sidebar")?.classList.remove("open")
  if ($("#menu-toggle")) $("#menu-toggle").setAttribute("aria-expanded", "false")
  if (current && stalePanels.has(name)) { renderPanel(name, current); stalePanels.delete(name) }
  if (name === "settings") loadScheduler()
  try { window.scrollTo?.(0, 0) } catch {}
}

function renderFilters(state) {
  // 站点下拉只提供手动筛选，不跟随「当前站点」联动：否则账号列表会被静默过滤成空。
  for (const [selectId, ids] of [["#account-site", state.sites], ["#ledger-site", state.sites], ["#history-site", state.sites]]) {
    const el = $(selectId)
    if (!el) continue
    const previous = el.value
    const base = el.querySelector?.('option[value=""]')?.outerHTML || '<option value="">全部站点</option>'
    el.innerHTML = base + ids.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")
    el.value = previous && ids.some((s) => s.id === previous) ? previous : ""
  }
  const results = [...new Set((state.history || []).map((h) => h.outcome).filter(Boolean))]
  const statuses = [...new Set((state.quotaLedger || []).map((r) => r.apiStatus).filter(Boolean))]
  // 结果筛选与站点下拉同规则：保存并恢复 previous，刷新/轮询不得静默重置用户筛选。
  const fill = (id, all, values) => {
    const el = $(id)
    if (!el) return
    const previous = el.value
    el.innerHTML = all + values.map((v) => `<option value="${esc(v)}">${esc(outcomeLabel(v))}（${esc(v)}）</option>`).join("")
    el.value = previous && values.includes(previous) ? previous : ""
  }
  fill("#history-result", '<option value="">全部结果</option>', results)
  fill("#ledger-result", '<option value="">全部结果</option>', statuses)
}

async function openEditor(id) {
  const a = current?.accounts.find((x) => x.id === id)
  if (!a) return
  if (editingId === id && editDirty) {
    if ($("#edit-panel")) $("#edit-panel").hidden = false
    return
  }
  if (editingId && editingId !== id && editDirty) {
    const prev = current?.accounts.find((x) => x.id === editingId)
    const ok = await askAction({ title: "放弃未保存的修改？", description: `「${prev?.label || editingId}」的编辑内容尚未保存，切换到其他账号将丢弃这些输入。`, confirmLabel: "放弃修改", danger: true })
    if (!ok) return
  }
  editingId = id
  if ($("#edit-label")) $("#edit-label").value = a.label || ""
  if ($("#edit-group")) $("#edit-group").value = a.group || ""
  if ($("#edit-tags")) $("#edit-tags").value = (a.tags || []).join(", ")
  if ($("#edit-note")) $("#edit-note").value = a.note || ""
  if ($("#edit-enabled")) $("#edit-enabled").checked = a.enabled !== false
  if ($("#edit-schedule-mode")) $("#edit-schedule-mode").value = a.schedule?.mode || "inherit"
  if ($("#edit-schedule-times")) $("#edit-schedule-times").value = (a.schedule?.times || []).join(", ")
  if ($("#edit-schedule-days")) $("#edit-schedule-days").value = a.schedule?.mode === "custom" && a.schedule.days?.length !== 7 ? (a.schedule.days || []).join(", ") : ""
  if ($("#edit-retry-delays")) $("#edit-retry-delays").value = (a.retryDelaysMin || []).join(", ")
  if ($("#edit-status")) $("#edit-status").textContent = `正在编辑：${a.label}（${siteName(a.siteId)}）`
  if ($("#edit-panel")) { $("#edit-panel").hidden = false; try { $("#edit-panel").scrollIntoView?.({ behavior: "smooth", block: "nearest" }) } catch {} }
  editDirty = false
}

function closeEditor() {
  editingId = null
  editDirty = false
  if ($("#edit-panel")) $("#edit-panel").hidden = true
}

async function mutateAccount(id, patch, { keepEditor = false } = {}) {
  if (busy) return
  setBusy(true)
  try {
    await api(`/api/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })
    toast("账号资料已更新", "ok")
    await render()
  } catch (error) {
    toast(error.message, "bad")
    if (keepEditor) {
      editingId = id
      if ($("#edit-panel")) $("#edit-panel").hidden = false
      if ($("#edit-status")) $("#edit-status").textContent = `保存失败：${error.message}。输入已保留，可重试。`
    }
    return false
  }
  finally { setBusy(false) }
  if (!keepEditor && editingId === id) closeEditor()
  return true
}

function parseDelays(text) {
  return String(text || "").split(/[,，\s]+/).map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0 && v <= 1440).slice(0, 6)
}

function parseTimes(text) {
  return [...new Set(String(text || "").split(/[,，\s]+/).map((s) => s.trim())
    .filter((s) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s)))].sort().slice(0, 6)
}

function parseDays(text) {
  const raw = String(text || "").trim()
  if (!raw) return [0, 1, 2, 3, 4, 5, 6]
  return [...new Set(raw.split(/[,，\s]+/).map((v) => Number(v))
    .filter((v) => Number.isInteger(v) && v >= 0 && v <= 6))].sort()
}

async function runBulk(action) {
  if (busy || !selectedAccounts.size) return
  const requestedIds = [...selectedAccounts]
  if (action === "delete" && !(await askAction({ title: "删除选中账号", description: `将删除 ${selectedAccounts.size} 个账号及其本地凭据与资料，此操作不可撤销。`, confirmLabel: "删除", danger: true }))) return
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  const ids = requestedIds.filter((id) => selectedAccounts.has(id))
  if (!ids.length) { toast("选中账号已变化，请重新选择", "warn"); return }
  if (action === "group" || action === "tag") return bulkProfile(action, ids)
  if (action === "enable" || action === "disable" || action === "delete") {
    setBusy(true)
    try {
      await api("/api/accounts/bulk", { method: "POST", body: JSON.stringify({ action, ids }) })
      for (const id of ids) selectedAccounts.delete(id)
      toast(`已处理 ${ids.length} 个账号`, "ok")
      await render()
    } catch (error) { toast(error.message, "bad") }
    finally { setBusy(false) }
    return
  }
  const body = { accountIds: ids }
  if (action === "checkin") return runCheckin(body)
  if (action === "balance") return runBalance(body)
}

async function bulkProfile(field, ids) {
  const input = await askAction({
    title: field === "group" ? "设置分组" : "添加标签",
    description: field === "group" ? "留空表示清除选中账号的分组。" : "多个标签可用逗号分隔；已有标签不会丢失。",
    label: field === "group" ? "分组名称" : "标签",
    input: true, allowEmpty: field === "group", confirmLabel: "保存",
  })
  if (input === null) return
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  const value = String(input).trim()
  if (field === "tag" && !value) { toast("请输入至少一个标签", "warn"); return }
  ids = ids.filter((id) => selectedAccounts.has(id))
  if (!ids.length) { toast("选中账号已变化，请重新选择", "warn"); return }
  setBusy(true)
  let ok = 0
  const failures = []
  try {
    for (const id of ids) {
      const account = current?.accounts.find((a) => a.id === id)
      const patch = field === "group"
        ? { group: value.slice(0, 40) }
        : { tags: [...new Set([...(account?.tags || []), ...value.split(/[,，]/).map((t) => t.trim()).filter(Boolean)])].slice(0, 10) }
      try {
        await api(`/api/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })
        ok += 1
        if (account) Object.assign(account, patch)
      } catch (error) { failures.push({ id, message: error?.message || String(error) }) }
    }
    if (failures.length) toast(`成功 ${ok} 个，失败 ${failures.length} 个（首个原因：${failures[0].message}）`, ok ? "warn" : "bad")
    else toast(`已更新 ${ok} 个账号的资料`, "ok")
  } finally {
    // 无论成败都回读服务端对齐 UI，避免停在乐观旧值。
    try { await render() } catch {}
    setBusy(false)
  }
}

function download(name, text, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement("a")
  link.href = url; link.download = name; link.rel = "noopener"
  document.body.appendChild(link); link.click(); link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function csvCell(v) {
  // 中和电子表格公式注入：= + - @ 制表符 回车 开头的值前置单引号。
  let s = String(v ?? "")
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return `"${s.replace(/"/g, '""')}"`
}

function exportLedgerCsv() {
  const rows = filteredRecords(current?.quotaLedger || [], "ledger", "apiStatus")
  if (!rows.length) { toast("当前筛选没有可导出的额度记录", "warn"); return }
  const header = ["周期", "站点", "账号", "签到前", "签到后", "额度变化", "证据", "接口状态"]
  const body = rows.map((r) => { const ev = evidenceOf(r); return [r.day, siteName(r.siteId), r.account?.username || r.account?.id || "—", r.beforeQuota, r.afterQuota, ev.creditChange ?? ev.balanceChange, ev.kind, r.apiStatus] })
  download(`aicoding-ledger-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8")
  toast(`已导出 ${rows.length} 条脱敏额度记录`, "ok")
}

function exportHistoryCsv() {
  const rows = filteredRecords(historyRows(current || { history: [] }), "history", "outcome")
  if (!rows.length) { toast("当前筛选没有可导出的执行历史", "warn"); return }
  const header = ["时间", "站点", "账号", "结果", "原因", "说明"]
  const body = rows.map((h) => [fmtTime(h.timestamp), siteName(h.siteId), h.account?.username || h.accountId || "—", h.outcome, h.reason || "", h.message || ""])
  download(`aicoding-history-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8")
  toast(`已导出 ${rows.length} 条执行历史`, "ok")
}

async function exportAccounts() {
  if (busy) return
  setBusy(true)
  try {
    const data = await api("/api/export")
    if (data?.version !== 1 || !Array.isArray(data.accounts)) throw new Error("服务端导出格式不是版本 1 配置")
    download(`aicoding-accounts-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), "application/json;charset=utf-8")
    toast(`已导出 ${data.accounts.length} 个账号的脱敏配置`, "ok")
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

// 游标 = 已加载记录（含扩展）里最旧的 timestamp；服务端按 before 严格取更旧记录。
function historyCursor() {
  let oldest = Infinity
  for (const h of historyRows(current || {})) {
    if (Number.isFinite(h.timestamp) && h.timestamp < oldest) oldest = h.timestamp
  }
  return Number.isFinite(oldest) ? oldest : Date.now()
}
async function loadMoreHistory() {
  if (busy || historyDone) return
  setBusy(true)
  try {
    const before = historyCursor()
    const data = await api(`/api/history?limit=200&before=${before}`)
    const rows = Array.isArray(data?.history) ? data.history : []
    const seen = new Set(historyRows(current || {}).map(historyKey))
    const fresh = rows.filter((r) => !seen.has(historyKey(r)) && Number.isFinite(r.timestamp) && r.timestamp < before)
    if (fresh.length) {
      historyExtra = [...historyExtra, ...fresh]
      toast(`已加载 ${fresh.length} 条更旧历史`, "ok")
    }
    if (!fresh.length || data?.exhausted === true) {
      // 拿不到更旧记录或服务端明示 exhausted（含未支持 before 的退化情形）：禁用按钮，不再无限点。
      historyDone = true
      const more = $("#history-more")
      if (more) { more.disabled = true; more.textContent = "已加载全部" }
      if (!fresh.length) toast("已加载全部历史", "info")
    }
    renderHistory(current || { history: [], events: [], sites: [] })
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

async function loadScheduler() {
  try { schedulerInfo = await api("/api/scheduler"); schedulerError = null }
  catch (error) { schedulerInfo = null; schedulerError = error?.message || String(error) }
  renderSchedulerDetail(current)
  renderSchedulerPill(current)
}

/* ─── 统一 modal 层：inert + Tab 陷阱 + 焦点归还，对话框 / 抽屉 / 命令面板共用 ─── */
function modalOpen(id, { close, exclude = [], focus = null }) {
  const layer = $("#" + id)
  if (!layer) return null
  const entry = { id, close, returnFocus: document.activeElement, inerted: [] }
  const keep = new Set([id, "toast", ...exclude])
  for (const el of [...(document.body?.children || [])]) {
    if (keep.has(el.id)) continue
    entry.inerted.push(el)
    try { el.inert = true } catch {}
  }
  modalStack.push(entry)
  layer.hidden = false
  // 嵌套弹层：前一个弹层可能把这个层标成 inert，打开时必须先解除，否则对话框里的按钮无法交互。
  try { layer.inert = false } catch {}
  try { focus?.focus?.() } catch {}
  return entry
}
function modalClose(entry) {
  if (!entry) return
  const index = modalStack.indexOf(entry)
  if (index >= 0) modalStack.splice(index, 1)
  for (const el of entry.inerted) { try { el.inert = false } catch {} }
  const layer = $("#" + entry.id)
  if (layer) layer.hidden = true
  try { entry.returnFocus?.focus?.() } catch {}
}
function topModal() { return modalStack[modalStack.length - 1] || null }
function trapTab(event) {
  const top = topModal()
  if (!top || event.key !== "Tab") return
  const items = $$(`#${top.id} button, #${top.id} input, #${top.id} select, #${top.id} textarea, #${top.id} a[href]`).filter((el) => !el.hidden && !el.disabled)
  if (!items.length) return
  const first = items[0], last = items[items.length - 1]
  const active = document.activeElement
  // 焦点即使已逃出容器也拉回；Esc 由 document 级监听兜底，永远关得掉。
  if (event.shiftKey && (active === first || !items.includes(active))) { event.preventDefault?.(); last.focus() }
  else if (!event.shiftKey && (active === last || !items.includes(active))) { event.preventDefault?.(); first.focus() }
}

let actionModal = null
function finishAction(value) {
  const resolve = actionResolve
  actionResolve = null
  modalClose(actionModal)
  actionModal = null
  resolve?.(value)
}

function askAction({ title, description, label = "", input = false, allowEmpty = false, confirmLabel = "确认", danger = false }) {
  return new Promise((resolve) => {
    if (actionResolve) { resolve(null); return }
    actionResolve = resolve
    if ($("#action-title")) $("#action-title").textContent = title
    if ($("#action-description")) $("#action-description").textContent = description
    if ($("#action-input-label")) { $("#action-input-label").textContent = label || "输入内容"; $("#action-input-label").hidden = !input }
    const field = $("#action-input")
    if (field) {
      field.hidden = !input
      field.required = input && !allowEmpty
      field.value = ""
      try { field.setCustomValidity?.("") } catch {}
    }
    const confirm = $("#action-confirm")
    if (confirm) { confirm.textContent = confirmLabel; confirm.classList.toggle("danger", danger) }
    actionModal = modalOpen("action-dialog", { close: () => finishAction(null), focus: input ? field : confirm })
  })
}

async function deleteAccount(id, label) {
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  const ok = await askAction({ title: "删除账号", description: `确认删除账号「${label || id}」？本地凭据与资料将一并移除，此操作不可撤销。`, confirmLabel: "删除", danger: true })
  if (!ok) return
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  setBusy(true)
  try {
    await api(`/api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" })
    selectedAccounts.delete(id)
    if (drawerId === id) closeDrawer()
    if (editingId === id) closeEditor()
    toast("账号已删除", "ok")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

async function runScheduler() {
  if (busy) return
  setBusy(true)
  try {
    const result = await api("/api/scheduler/run", { method: "POST", body: "{}" })
    toast(result?.running ? "调度已触发，仍在执行" : "调度已执行一次", "ok")
    await render()
    await loadScheduler()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

function renderHostPreview() {
  const data = hostPreview
  if (!data) return
  const accounts = data.accounts || []
  put("#host-preview-list", `${data.message ? `<p class="hint">${esc(data.message)}</p>` : ""}${accounts.length ? `<p>发现 ${accounts.length} 个可引用的宿主登录：</p>${accounts.map((item) => `<div class="summary-row"><div><b>${esc(item.account?.label || item.id || "宿主账号")}</b><small>${esc(siteName(item.account?.siteId))} · 宿主引用</small></div></div>`).join("")}` : empty("没有可导入的宿主账号", data.message || "请先在 magpie 中登录支持的站点。")}${(data.skipped || []).map((s) => `<p class="hint">已跳过 ${esc(siteName(s.siteId))}：${esc(s.message || s.reason || "暂不可用")}</p>`).join("")}`)
  if ($("#host-import")) $("#host-import").hidden = accounts.length === 0
}

function renderBrowserPreview() {
  const data = browserPreview
  if (!data) return
  const accounts = data.accounts || []
  put("#browser-preview-list", `${data.message ? `<p class="hint">${esc(data.message)}</p>` : ""}${accounts.length ? `<p>发现 ${accounts.length} 个候选，勾选后导入：</p>${accounts.map((item) => `<label class="check import-choice"><input type="checkbox" data-browser-id="${esc(item.id || item.account?.id || "")}" ${item.reason === "available" ? "checked" : "disabled"}><span><b>${esc(item.account?.label || "浏览器账号")}</b> · ${esc(siteName(item.account?.siteId))}<small>${esc(item.preview?.uid || "未提供身份")} · ${esc(item.preview?.email || "未提供邮箱")} · ${esc(item.preview?.credentialKind || "凭据类型未知")} · ${esc(item.preview?.expiresAt ? fmtTime(Date.parse(item.preview.expiresAt)) : "有效期未知")}${item.preview?.source ? ` · ${esc(item.preview.source.browser || "")} ${esc(item.preview.source.profile || "")} ${esc(item.preview.source.file || "")}` : ""}</small></span></label>`).join("")}` : empty("没有发现候选账号", data.message || "请先在支持的站点完成浏览器登录。")}${(data.skipped || []).map((s) => `<p class="hint">已跳过 ${esc(siteName(s.siteId))}：${esc(s.message || s.reason || "暂不可用")}</p>`).join("")}`)
  if ($("#browser-import")) $("#browser-import").hidden = accounts.length === 0
}

async function previewHost() {
  if (busy) return
  setBusy(true)
  try { hostPreview = await api("/api/host-accounts"); renderHostPreview() }
  catch (error) { put("#host-preview-list", `<p class="notice bad">预览失败：${esc(error.message)}</p>`); if ($("#host-import")) $("#host-import").hidden = true }
  finally { setBusy(false) }
}

async function importHost() {
  if (busy || !hostPreview?.accounts?.length) return
  setBusy(true)
  try {
    const result = await api("/api/host-accounts/import", { method: "POST", body: JSON.stringify({}) })
    toast(`宿主导入完成：新增 ${result.imported || 0} 个，已存在 ${result.existing || 0} 个`, "ok")
    hostPreview = null
    if ($("#host-import")) $("#host-import").hidden = true
    put("#host-preview-list", "")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

async function previewBrowser() {
  if (busy) return
  setBusy(true)
  try {
    const data = await api("/api/browser-accounts")
    const ids = (data.accounts || []).filter((item) => item.reason === "available").map((item) => item.id || item.account?.id).filter(Boolean)
    if (ids.length && data.scanId) {
      try {
        const result = await api("/api/browser-accounts/import", { method: "POST", body: JSON.stringify({ scanId: data.scanId, ids }) })
        browserPreview = null
        if ($("#browser-import")) $("#browser-import").hidden = true
        put("#browser-preview-list", `<p class="notice ok">已读取并导入 ${ids.length} 个浏览器登录态：新增 ${Number(result.imported) || 0} 个，更新 ${Number(result.updated) || 0} 个，已存在 ${Number(result.existing) || 0} 个。${data.message ? `<br>${esc(data.message)}` : ""}</p>`)
        toast(`已读取并导入 ${ids.length} 个浏览器登录态`, "ok")
        await render()
        return
      } catch (importError) {
        browserPreview = data
        renderBrowserPreview()
        toast(`自动导入失败，请手动勾选：${importError.message}`, "bad")
        return
      }
    }
    browserPreview = data
    renderBrowserPreview()
  }
  catch (error) { put("#browser-preview-list", `<p class="notice bad">扫描失败：${esc(error.message)}</p>`); if ($("#browser-import")) $("#browser-import").hidden = true }
  finally { setBusy(false) }
}

async function launchBrowser() {
  if (busy) return
  setBusy(true)
  try {
    const result = await api("/api/browser-accounts/launch", { method: "POST", body: JSON.stringify({}) })
    put("#browser-preview-list", `<p class="notice ok">${esc(result.message || `已启动调试浏览器（${result.endpoint || "127.0.0.1:9222"}）。`)} 只开一个空白标签；要登录哪个站点，就在「站点」里点对应站点的「打开并读取登录态」。登录态会自动续期 30 天。${result.shortcut ? ` 桌面已创建“Google Chrome 调试版”，以后用它打开即可。` : ""}</p>`)
    toast("调试浏览器已启动（单标签）", "ok")
  } catch (error) {
    put("#browser-preview-list", `<p class="notice bad">启动失败：${esc(error.message)}</p>`)
  } finally { setBusy(false) }
}

async function takeoverBrowser() {
  if (busy) return
  setBusy(true)
  try {
    const result = await api("/api/browser-accounts/takeover", { method: "POST", body: JSON.stringify({}) })
    if (result.preview) {
      browserPreview = result.preview
      renderBrowserPreview()
      toast(result.message || "Chrome 登录态已接管", "ok")
    } else {
      put("#browser-preview-list", `<p class="notice ok">${esc(result.message)} 已复制：${esc((result.copied || []).join("、"))}。</p>`)
      toast("Chrome 登录态已接管", "ok")
    }
  } catch (error) {
    put("#browser-preview-list", `<p class="notice bad">接管失败：${esc(error.message)}</p>`)
  } finally { setBusy(false) }
}

async function importBrowser() {
  if (busy || !browserPreview?.scanId) return
  const ids = $$("[data-browser-id]:checked").map((el) => el.dataset.browserId).filter(Boolean)
  if (!ids.length) { toast("请先勾选至少一个候选账号", "warn"); return }
  setBusy(true)
  try {
    const result = await api("/api/browser-accounts/import", { method: "POST", body: JSON.stringify({ scanId: browserPreview.scanId, ids }) })
    toast(`浏览器导入完成：新增 ${result.imported || 0} 个，已更新 ${result.updated || 0} 个，已存在 ${result.existing || 0} 个`, "ok")
    browserPreview = null
    if ($("#browser-import")) $("#browser-import").hidden = true
    put("#browser-preview-list", "")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
}

/* ─── 详情抽屉 ─── */
let drawerModal = null
function openDrawer(id) {
  if (!current?.accounts.some((a) => a.id === id)) return
  drawerId = id
  drawerFingerprint = null
  if (drawerModal) {
    // 抽屉已打开（例如命令面板跳转另一账号）：复用同一 modal 层，只换内容。
    renderDrawer(current)
    try { $("#drawer-close")?.focus() } catch {}
    return
  }
  if ($("#drawer-scrim")) $("#drawer-scrim").hidden = false
  drawerModal = modalOpen("account-drawer", { close: closeDrawer, exclude: ["drawer-scrim"], focus: $("#drawer-close") })
  renderDrawer(current)
}

function closeDrawer() {
  drawerId = null
  drawerFingerprint = null
  modalClose(drawerModal)
  drawerModal = null
  if ($("#account-drawer")) $("#account-drawer").hidden = true
  if ($("#drawer-scrim")) $("#drawer-scrim").hidden = true
}

/* ─── 命令面板 ─── */
function buildCmdItems() {
  const items = PANELS.map((id) => ({ id: `panel:${id}`, title: `前往${PANEL_TITLES[id]}`, kind: "面板", run: () => setPanel(id) }))
  const actions = [
    ["刷新数据", () => render().catch((error) => fatal(error.message))],
    ["一键签到（全部）", () => runCheckin({})],
    ["刷新全部额度", () => runBalance({})],
    ["立即运行调度", runScheduler],
    ["导出脱敏账号配置", exportAccounts],
    ["导出额度账本 CSV", exportLedgerCsv],
    ["导出任务历史 CSV", exportHistoryCsv],
    ["导出月报 CSV", exportReportCsv],
    ["切换深色/浅色", () => { const next = valueOf("#theme") === "dark" ? "light" : "dark"; if ($("#theme")) $("#theme").value = next; applyTheme(next); toast(`已切换到${next === "dark" ? "深色" : "浅色"}`, "ok") }],
  ]
  for (const [title, run] of actions) items.push({ id: `act:${title}`, title, kind: "动作", run })
  for (const a of (current?.accounts || []).slice(0, 80)) items.push({ id: `acc:${a.id}`, title: a.label || a.id, kind: siteName(a.siteId), run: () => { setPanel("accounts"); openDrawer(a.id) } })
  return items
}

const cmdOptionId = (i) => `cmd-opt-${i}`
function renderCmd(query = "") {
  const q = query.trim().toLowerCase()
  const all = buildCmdItems()
  cmdItems = (q ? all.filter((item) => `${item.title} ${item.kind}`.toLowerCase().includes(q)) : all).slice(0, 12)
  if (cmdIndex >= cmdItems.length) cmdIndex = 0
  // listbox/option 语义：列表项不再是可 Tab 的按钮，键盘选择由 aria-activedescendant 表达。
  put("#cmd-list", cmdItems.length
    ? cmdItems.map((item, i) => `<div role="option" id="${cmdOptionId(i)}" class="cmd-item${i === cmdIndex ? " active" : ""}" data-cmd="${i}" aria-selected="${i === cmdIndex}" tabindex="-1"><span>${esc(item.title)}</span><small>${esc(item.kind)}</small></div>`).join("")
    : '<p class="hint">没有匹配项。</p>')
  const input = $("#cmd-input")
  if (input) {
    if (cmdItems.length) input.setAttribute("aria-activedescendant", cmdOptionId(cmdIndex))
    else input.removeAttribute("aria-activedescendant")
  }
  try { $("#" + cmdOptionId(cmdIndex))?.scrollIntoView?.({ block: "nearest" }) } catch {}
}

let cmdModal = null
function openCmd() {
  if (cmdModal) { try { $("#cmd-input")?.focus() } catch {}; return }
  cmdIndex = 0
  if ($("#cmd-input")) $("#cmd-input").value = ""
  cmdModal = modalOpen("cmd-layer", { close: closeCmd, focus: $("#cmd-input") })
  if ($("#cmd-input")) $("#cmd-input").setAttribute("aria-expanded", "true")
  renderCmd("")
}

function closeCmd() {
  if ($("#cmd-input")) { $("#cmd-input").setAttribute("aria-expanded", "false"); $("#cmd-input").removeAttribute("aria-activedescendant") }
  modalClose(cmdModal)
  cmdModal = null
  if ($("#cmd-layer")) $("#cmd-layer").hidden = true
  cmdItems = []
}

function runCmd(index = cmdIndex) {
  const item = cmdItems[index]
  closeCmd()
  if (!item) return
  try { Promise.resolve(item.run()).catch((error) => toast(error.message || String(error), "bad")) } catch (error) { toast(error.message || String(error), "bad") }
}

function cmdKeyNav(ev) {
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault?.()
    const delta = ev.key === "ArrowDown" ? 1 : -1
    if (cmdItems.length) cmdIndex = (cmdIndex + delta + cmdItems.length) % cmdItems.length
    renderCmd(valueOf("#cmd-input"))
    return true
  }
  if (ev.key === "Enter") { ev.preventDefault?.(); runCmd(); return true }
  return false
}

function applyTheme(mode) {
  const resolved = mode === "system" ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light") : mode
  if (document.documentElement?.dataset) document.documentElement.dataset.theme = resolved
  try { localStorage.setItem("aicoding-console.theme", mode) } catch {}
}

function applyDensity(mode) {
  const value = mode === "compact" ? "compact" : "normal"
  try { if (document.body?.dataset) document.body.dataset.density = value } catch {}
  try { localStorage.setItem("aicoding-console.density", value) } catch {}
}

function initTheme() {
  let mode = "system"
  try { const stored = localStorage.getItem("aicoding-console.theme"); if (["light", "dark", "system"].includes(stored)) mode = stored } catch {}
  if ($("#theme")) $("#theme").value = mode
  applyTheme(mode)
  $("#theme")?.addEventListener("change", (event) => applyTheme(event.target.value))
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => { if (valueOf("#theme") === "system") applyTheme("system") })
  let density = "normal"
  try { const stored = localStorage.getItem("aicoding-console.density"); if (["normal", "compact"].includes(stored)) density = stored } catch {}
  if ($("#density")) $("#density").value = density
  applyDensity(density)
}

function syncKindFields() {
  const kind = $("#kind")?.value
  if (!kind) return
  const secret = $("#secret"), username = $("#username"), passwordInput = $("#password"), userId = $("#userId")
  if (!secret || !username || !passwordInput) return
  const relogin = kind === "userPassword"
  const browserOnly = kind === "browserOnly"
  secret.hidden = relogin || browserOnly
  username.hidden = !relogin
  passwordInput.hidden = !relogin
  secret.disabled = relogin || browserOnly
  username.disabled = !relogin
  passwordInput.disabled = !relogin
  secret.required = !relogin && !browserOnly
  username.required = relogin
  passwordInput.required = relogin
  secret.placeholder = kind === "refresh" ? "Refresh Token" : kind === "cookie" ? "Cookie 字符串" : "Bearer / Access Token"
  if (userId) userId.placeholder = kind === "cookie" ? "X-User-Id（旧版 cookie 必填）" : "X-User-Id（可选）"
  if ($("#save-account")) $("#save-account").textContent = relogin ? "保存并登录签到" : "保存账号"
  if ($("#auth-note")) $("#auth-note").textContent = relogin
    ? "保存后立即尝试登录并签到；开启安全验证时会提示前往网站手动完成。"
    : browserOnly ? "该站点需在浏览器中手动完成，保存账号不会自动登录。"
      : kind === "cookie" ? "Cookie 会话可能随站点改版失效；旧版 NewAPI 需同时填写 X-User-Id。保存后请刷新额度验证。"
        : "保存凭据不会自动验证登录；保存后可刷新额度验证。"
}

function syncSiteKinds() {
  if (!$("#site") || !$("#kind")?.options) return
  const site = current?.sites.find((s) => s.id === $("#site").value)
  if (Array.isArray(site?.authKinds) && site.authKinds.length) {
    for (const option of $("#kind").options) {
      option.hidden = !site.authKinds.includes(option.value)
      option.disabled = option.hidden
    }
    if (!site.authKinds.includes($("#kind").value)) $("#kind").value = site.authKinds[0]
  }
  syncKindFields()
}

function accountStatus(message) {
  const el = $("#account-status")
  if (!el) return
  el.textContent = message
  el.hidden = false
  toast(message, /失败|异常|错误|未完成|rejected/.test(message) ? "bad" : "info")
}

$("#site")?.addEventListener("change", syncSiteKinds)
$("#kind")?.addEventListener("change", syncKindFields)
$("#account-form")?.addEventListener("input", () => { accountDirty = true })
$("#settings-form")?.addEventListener("input", () => { settingsDirty = true })

async function submitAccount(event) {
  event?.preventDefault?.()
  if (savingAccount || busy) return
  const formEl = $("#account-form")
  if (!formEl) return
  const form = new FormData(formEl)
  const kind = String(form.get("kind") || "bearer")
  const siteId = String(form.get("siteId") || "")
  const label = String(form.get("label") || "").trim()
  const userId = String(form.get("userId") || "").trim()
  let credential
  if (kind === "userPassword") {
    credential = { kind, username: String(form.get("username") || "").trim(), password: String(form.get("password") || "") }
    if (!credential.username || !credential.password) { accountStatus("请填写用户名和密码"); return }
  } else if (kind === "refresh") {
    credential = { kind, refreshToken: String(form.get("secret") || "").trim() }
    if (!credential.refreshToken) { accountStatus("请填写 Refresh Token"); return }
  } else if (kind === "browserOnly") {
    credential = { kind }
  } else {
    credential = { kind, value: String(form.get("secret") || "").trim() }
    if (!credential.value) { accountStatus("请填写凭据"); return }
  }
  if (formEl.checkValidity?.() === false) { try { formEl.reportValidity?.() } catch {}; return }
  savingAccount = true
  // 保存/登录/签到链路可长达 45 秒：全程 busy，挡住删除、批量、一键签到等并发写。
  setBusy(true)
  if ($("#save-account")) $("#save-account").disabled = true
  formEl.setAttribute("aria-busy", "true")
  let saved = false
  try {
    accountStatus("正在保存账号…")
    const result = await api("/api/accounts", { method: "POST", body: JSON.stringify({ siteId, label: label || credential.username || "", credential, metadata: userId ? { userId } : {} }) })
    saved = true
    formEl.reset()
    accountDirty = false
    if ($("#site")) $("#site").value = siteId
    syncSiteKinds()
    await render()
    if (kind === "userPassword") {
      accountStatus("账号已保存，正在登录并核对签到结果…")
      const check = await api("/api/checkin", { method: "POST", body: JSON.stringify({ accountId: result.account.id }) })
      const outcome = check.results?.[0]
      accountStatus(outcome ? `账号已保存 · ${outcome.message || outcomeOutcome(outcome)}` : "账号已保存，但未收到登录结果，请查看执行历史。")
      await render()
    } else accountStatus(kind === "browserOnly" ? "账号已保存，请打开站点手动完成。" : "账号已保存（未验证登录），可刷新额度验证。")
  } catch (error) {
    accountStatus((saved ? "账号已保存，但后续验证未完成：" : "保存失败：") + error.message)
  } finally {
    savingAccount = false
    setBusy(false)
    if ($("#save-account")) $("#save-account").disabled = false
    formEl.removeAttribute("aria-busy")
  }
}
$("#save-account")?.addEventListener("click", submitAccount)
$("#account-form")?.addEventListener("submit", submitAccount)

function outcomeOutcome(result) { return outcomeLabel(result?.outcome) }

$("#sites")?.addEventListener("click", async (event) => {
  if (busy) return
  const card = event.target.closest?.("[data-site]")
  if (!card) return
  setBusy(true)
  try {
    await api(`/api/sites/${encodeURIComponent(card.dataset.site)}/select`, { method: "POST", body: "{}" })
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { setBusy(false) }
})

$("#detail")?.addEventListener("click", async (event) => {
  if (busy) return
  const button = event.target.closest?.("[data-act]")
  if (!button) return
  const siteId = button.dataset.siteId
  if (button.dataset.act === "start-import-token") {
    tokenImportSiteId = siteId
    tokenImportKind = button.dataset.kind === "cookie" ? "cookie" : "bearer"
    renderDetail(current || { sites: [] })
    return
  }
  if (button.dataset.act === "cancel-import-token") {
    tokenImportSiteId = null
    tokenImportKind = null
    renderDetail(current || { sites: [] })
    return
  }
  if (button.dataset.act === "import-token") return importApiKey(siteId, button.dataset.kind || "bearer")
  if (button.dataset.act === "open-site") return openSiteUrl(button.dataset.siteId, button.dataset.url)
  if (button.dataset.act === "copy-site-url") return copySiteUrl(document.querySelector('[data-open-link-fallback] textarea')?.value || "")
  if (button.dataset.act === "site-checkin") return runCheckin({ siteId })
  if (button.dataset.act === "site-balance") return runBalance({ siteId })
})

$("#accounts")?.addEventListener("click", async (event) => {
  if (busy) return
  const sort = event.target.closest?.("[data-sort]")
  if (sort) {
    const field = sort.dataset.sort
    if (sortKey === field) sortDir = -sortDir
    else { sortKey = field; sortDir = field === "balance" || field === "updated" ? -1 : 1 }
    if ($("#account-sort") && [...($("#account-sort").options || [])].some((o) => o.value === field)) $("#account-sort").value = field
    renderAccounts(current || { accounts: [], sites: [], history: [], quotaLedger: [] })
    return
  }
  const del = event.target.closest?.("[data-del]")
  if (del) {
    const account = current?.accounts.find((a) => a.id === del.dataset.del)
    return deleteAccount(del.dataset.del, account?.label)
  }
  const drawer = event.target.closest?.("[data-drawer-account]")
  if (drawer) return openDrawer(drawer.dataset.drawerAccount)
  const check = event.target.closest?.("[data-account-checkin]")
  if (check) return runCheckin({ accountId: check.dataset.accountCheckin })
  const balance = event.target.closest?.("[data-account-balance]")
  if (balance) return runBalance({ accountIds: [balance.dataset.accountBalance] })
  const toggle = event.target.closest?.("[data-account-toggle]")
  if (toggle) {
    const account = current?.accounts.find((a) => a.id === toggle.dataset.accountToggle)
    if (!account) return
    return mutateAccount(account.id, { enabled: account.enabled === false })
  }
  const edit = event.target.closest?.("[data-account-edit]")
  if (edit) return openEditor(edit.dataset.accountEdit)
  if (event.target.matches?.("[data-select-account]")) {
    const box = event.target
    if (box.checked) selectedAccounts.add(box.dataset.selectAccount); else selectedAccounts.delete(box.dataset.selectAccount)
    updateSelection()
  }
})

function setQuickFilter(id) {
  quickFilter = typeof id === "string" && QUICK_FILTERS.some((q) => q.id === id) ? id : "all"
  renderQuickFilters(current || { accounts: [], sites: [], history: [] })
  renderAccounts(current || { accounts: [], sites: [], history: [], quotaLedger: [] })
}

$("#quick-filters")?.addEventListener("click", (event) => {
  const chip = event.target.closest?.("[data-quick]")
  if (!chip) return
  setQuickFilter(chip.dataset.quick)
})
$("#expiry-banner")?.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-quick]")
  if (!button) return
  setQuickFilter(button.dataset.quick)
  setPanel("accounts")
})
$("#account-facets")?.addEventListener("click", (event) => {
  const facet = event.target.closest?.("[data-facet]")
  if (!facet) return
  const kind = facet.dataset.facet
  const value = facet.dataset.facetValue || ""
  if (kind === "clear") { facetGroup = ""; facetTag = "" }
  else if (kind === "group") facetGroup = facetGroup === value ? "" : value
  else if (kind === "tag") facetTag = facetTag === value ? "" : value
  renderFacets(current || { accounts: [] })
  renderAccounts(current || { accounts: [], sites: [], history: [], quotaLedger: [] })
})

$("#drawer-close")?.addEventListener("click", closeDrawer)
$("#drawer-scrim")?.addEventListener("click", closeDrawer)
$("#drawer-body")?.addEventListener("click", (event) => {
  if (busy) return
  const button = event.target.closest?.("[data-drawer-act]")
  if (!button) return
  const id = button.dataset.id
  const account = current?.accounts.find((a) => a.id === id)
  if (!account) return
  const act = button.dataset.drawerAct
  if (act === "checkin") return runCheckin({ accountId: id })
  if (act === "balance") return runBalance({ accountIds: [id] })
  if (act === "edit") { closeDrawer(); return openEditor(id) }
  if (act === "toggle") return mutateAccount(id, { enabled: account.enabled === false })
  if (act === "delete") {
    return deleteAccount(id, account.label)
  }
})

async function submitSettings(event) {
  event?.preventDefault?.()
  if (busy || savingSettings) { toast("另一项操作正在执行，请稍候", "warn"); return }
  const formEl = $("#settings-form")
  if (!formEl || formEl.checkValidity?.() === false) { try { formEl?.reportValidity?.() } catch {}; return }
  const siteEnabled = {}
  for (const box of $$("[data-toggle-site]")) siteEnabled[box.dataset.toggleSite] = box.checked
  const primary = valueOf("#auto-time")
  const times = [...new Set([primary, ...parseTimes(valueOf("#auto-extra-times"))])].sort().slice(0, 6)
  const catchUpWindow = Number(valueOf("#auto-catchup-window"))
  const payload = {
    enabled: $("#auto-enabled")?.checked === true,
    time: primary,
    times,
    days: parseDays(valueOf("#auto-days")),
    catchUp: { enabled: $("#auto-catchup")?.checked === true, maxDelayMinutes: Number.isInteger(catchUpWindow) && catchUpWindow > 0 && catchUpWindow <= 1440 ? catchUpWindow : 1440 },
    siteEnabled,
  }
  const retry = parseDelays(valueOf("#auto-retry"))
  const review = parseDelays(valueOf("#balance-review"))
  if (retry.length) payload.autoRetry = { delaysMin: retry }
  if (review.length) payload.balanceReview = { delaysMin: review }
  if (valueOf("#locale")) payload.locale = valueOf("#locale")
  savingSettings = true
  setBusy(true)
  try {
    await api("/api/settings", { method: "PATCH", body: JSON.stringify(payload) })
    settingsDirty = false
    toast("设置已保存", "ok")
    await render()
  } catch (error) { toast(error.message, "bad") }
  finally { savingSettings = false; setBusy(false) }
}
$("#save-settings")?.addEventListener("click", submitSettings)
$("#settings-form")?.addEventListener("submit", submitSettings)

$("#refresh")?.addEventListener("click", () => {
  if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
  render().catch((error) => fatal(error.message))
})
$("#checkin")?.addEventListener("click", () => runCheckin({}))
$("#balance")?.addEventListener("click", () => runBalance({}))
$("#scheduler-run")?.addEventListener("click", runScheduler)
$("#history-more")?.addEventListener("click", loadMoreHistory)
$("#export-history")?.addEventListener("click", exportHistoryCsv)
$("#overview-export")?.addEventListener("click", exportLedgerCsv)

$("#menu-toggle")?.addEventListener("click", () => {
  const open = $("#sidebar")?.classList.toggle("open")
  if ($("#menu-toggle")) $("#menu-toggle").setAttribute("aria-expanded", String(Boolean(open)))
})
for (const button of $$("[data-panel]")) button.addEventListener("click", () => setPanel(button.dataset.panel))
for (const button of $$("[data-go]")) button.addEventListener("click", () => setPanel(button.dataset.go))

const rerenderAccounts = () => renderAccounts(current || { accounts: [], sites: [], history: [], quotaLedger: [] })
for (const id of ["#account-search", "#account-site", "#account-source", "#account-enabled"]) $(id)?.addEventListener("input", rerenderAccounts)
for (const id of ["#ledger-search", "#ledger-site", "#ledger-result"]) $(id)?.addEventListener("input", () => renderLedger(current || { quotaLedger: [], sites: [] }))
for (const id of ["#history-search", "#history-site", "#history-result"]) $(id)?.addEventListener("input", () => renderHistory(current || { history: [], events: [], sites: [] }))
$("#account-sort")?.addEventListener("input", () => {
  const value = valueOf("#account-sort")
  if (!value) return
  sortKey = value
  sortDir = value === "balance" || value === "updated" ? -1 : 1
  rerenderAccounts()
})
for (const button of $$("[data-bulk]")) button.addEventListener("click", () => runBulk(button.dataset.bulk))

$("#select-filtered")?.addEventListener("change", (event) => {
  for (const a of filteredAccounts()) { if (event.target.checked) selectedAccounts.add(a.id); else selectedAccounts.delete(a.id) }
  renderAccounts(current || { accounts: [], sites: [], history: [], quotaLedger: [] })
})
$("#export-ledger")?.addEventListener("click", exportLedgerCsv)
$("#export-accounts")?.addEventListener("click", exportAccounts)
$("#host-preview")?.addEventListener("click", previewHost)
$("#host-import")?.addEventListener("click", importHost)
$("#browser-preview")?.addEventListener("click", previewBrowser)
$("#browser-launch")?.addEventListener("click", launchBrowser)
$("#browser-takeover")?.addEventListener("click", takeoverBrowser)
$("#browser-import")?.addEventListener("click", importBrowser)
$("#todos")?.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-quick-checkin]")
  if (button) return runCheckin({ accountId: button.dataset.quickCheckin })
})
$("#anomalies")?.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-issue-action]")
  if (button) return runIssueAction(button)
})
$("#report-month")?.addEventListener("change", () => {
  reportMonth = valueOf("#report-month")
  render().catch((error) => toast(error.message, "bad"))
})
$("#report-export")?.addEventListener("click", exportReportCsv)
async function submitEdit(event) {
  event?.preventDefault?.()
  if (!editingId || savingEdit) return
  const formEl = $("#edit-form")
  if (!formEl || formEl.checkValidity?.() === false) { try { formEl?.reportValidity?.() } catch {}; return }
  savingEdit = true
  const tags = valueOf("#edit-tags").split(/[,，]/).map((tag) => tag.trim()).filter(Boolean).slice(0, 10)
  try {
    const mode = valueOf("#edit-schedule-mode") || "inherit"
    const schedule = mode === "custom"
      ? { mode, times: parseTimes(valueOf("#edit-schedule-times")), days: parseDays(valueOf("#edit-schedule-days")) }
      : { mode }
    const retryText = valueOf("#edit-retry-delays").trim()
    const patch = {
      label: valueOf("#edit-label").trim(), group: valueOf("#edit-group").trim(), tags,
      note: valueOf("#edit-note").trim(), enabled: $("#edit-enabled")?.checked !== false,
      schedule, retryDelaysMin: retryText ? parseDelays(retryText) : null,
    }
    const saved = await mutateAccount(editingId, patch, { keepEditor: true })
    if (saved) closeEditor()
  } finally { savingEdit = false }
}
$("#save-edit")?.addEventListener("click", submitEdit)
$("#edit-form")?.addEventListener("submit", submitEdit)
$("#edit-form")?.addEventListener("input", () => { editDirty = true })
$("#edit-cancel")?.addEventListener("click", async () => {
  if (editDirty && editingId) {
    const ok = await askAction({ title: "放弃未保存的修改？", description: "编辑内容尚未保存，取消将丢弃这些输入。", confirmLabel: "放弃修改", danger: true })
    if (!ok) return
  }
  closeEditor()
})

function submitAction(event) {
  event.preventDefault()
  if (!actionResolve) return
  const field = $("#action-input")
  if (field && !field.hidden && field.required && !field.value.trim()) {
    try { field.setCustomValidity?.("请输入内容"); field.reportValidity?.(); field.focus() } catch { toast("请输入内容", "warn") }
    return
  }
  finishAction(field && !field.hidden ? field.value : true)
}
// iframe 可能没有 allow-forms；按钮 click 与 Enter 共用同一提交逻辑，不依赖原生 form submit。
$("#action-confirm")?.addEventListener("click", submitAction)
$("#action-form")?.addEventListener("submit", submitAction)
$("#action-input")?.addEventListener("keydown", (event) => { if (event.key === "Enter") submitAction(event) })
$("#action-input")?.addEventListener("input", () => { try { $("#action-input")?.setCustomValidity?.("") } catch {} })
$("#action-cancel")?.addEventListener("click", () => finishAction(null))
$("#action-dialog")?.addEventListener("click", (event) => { if (event.target === $("#action-dialog")) finishAction(null) })

/* ─── 命令面板与快捷键 ─── */
$("#cmd-open")?.addEventListener("click", openCmd)
$("#cmd-layer")?.addEventListener("click", (event) => { if (event.target === $("#cmd-layer")) closeCmd() })
$("#cmd-input")?.addEventListener("input", () => { cmdIndex = 0; renderCmd(valueOf("#cmd-input")) })
$("#cmd-input")?.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault?.(); runCmd() } })
$("#cmd-list")?.addEventListener("click", (event) => {
  const item = event.target.closest?.("[data-cmd]")
  if (item) runCmd(Number(item.dataset.cmd))
})
$("#density")?.addEventListener("change", (event) => {
  applyDensity(event.target.value)
  toast(event.target.value === "compact" ? "已切换到紧凑密度" : "已切换到标准密度", "ok")
})
document.addEventListener?.("keydown", (event) => {
  const top = topModal()
  if (top && top.id === "action-dialog") {
    if (event.key === "Escape") { event.preventDefault?.(); finishAction(null) }
    else if (event.key === "Tab") trapTab(event)
    return
  }
  if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "k") { event.preventDefault?.(); openCmd(); return }
  if (top) {
    // Esc 在 document 级兜底：即使焦点逃出容器也关得掉。
    if (event.key === "Escape") { event.preventDefault?.(); top.close(); return }
    if (event.key === "Tab") { trapTab(event); return }
    if (top.id === "cmd-layer") cmdKeyNav(event)
    return
  }
  if (event.key === "Escape") return
  const tag = String(event.target?.tagName || "").toLowerCase()
  if (["input", "select", "textarea"].includes(tag)) return
  // Ctrl+R / Cmd+R 等组合键留给浏览器，不当单键快捷键。
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (event.key === "/") { event.preventDefault?.(); setPanel("accounts"); try { $("#account-search")?.focus() } catch {} return }
  if (String(event.key).toLowerCase() === "r") {
    if (busy) { toast("另一项操作正在执行，请稍候", "warn"); return }
    render().catch((error) => fatal(error.message))
  }
})

let autoRefreshTimer = null
function formDirty() {
  // aria-busy 设在表单自身，读自身属性；抽屉打开时也跳过自动轮询。
  return accountDirty || settingsDirty || Boolean(editingId) || Boolean(actionResolve) || Boolean(drawerId)
    || $("#account-form")?.getAttribute?.("aria-busy") === "true"
}
function startAutoRefresh() {
  if (typeof clearInterval !== "function" || typeof setInterval !== "function") return
  clearInterval(autoRefreshTimer)
  const enabled = $("#auto-refresh")?.checked === true
  if (enabled) autoRefreshTimer = setInterval(() => {
    try {
      if (busy || formDirty()) return
      if (typeof document.visibilityState === "string" && document.visibilityState !== "visible") return
      render().catch(() => {})
    } catch {}
  }, 30000)
}
$("#auto-refresh")?.addEventListener("change", () => {
  startAutoRefresh()
  try { localStorage.setItem("aicoding-console.autoRefresh", String($("#auto-refresh").checked)) } catch {}
  toast($("#auto-refresh").checked ? "可见页面将每 30 秒自动刷新；编辑时自动跳过。" : "自动刷新已关闭", "info")
})
try { if ($("#auto-refresh")) $("#auto-refresh").checked = localStorage.getItem("aicoding-console.autoRefresh") === "true" } catch {}
startAutoRefresh()
initTheme()
setPanel("overview")

window.addEventListener("error", (event) => fatal(event.message || "脚本错误", "script"))
window.addEventListener("unhandledrejection", (event) => fatal(event.reason?.message || String(event.reason || "未知错误"), "script"))

syncKindFields()
// 服务刚重启/端口还在后台绑定时首轮拉取可能瞬时失败：短暂重试，不把空白页直接判死。
;(async () => {
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { await render(); return } catch (error) {
      lastError = error
      if (reloadingForFreshKey) return
      await new Promise((done) => setTimeout(done, 800 * (attempt + 1)))
    }
  }
  if (lastError) fatal(lastError.message)
})()
