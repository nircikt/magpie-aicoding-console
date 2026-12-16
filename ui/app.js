// 本地管理站 UI：所有来自服务端的文本都经 esc() 或 textContent，凭据只提交一次且不回填。
const key = document.querySelector('meta[name="acb-key"]')?.content || ""
const $ = (sel) => document.querySelector(sel)
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
const CAPABILITY_LABEL = { "supported-server": "可自动", experimental: "实验性", "manual-only": "需手动", "balance-only": "仅额度" }

let current = null
let busy = false

async function api(path, init = {}) {
  if (!key) throw new Error("页面缺少访问密钥，请从 magpie 重新打开 AI管理站。")
  let res
  try {
    res = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-acb-key": key, ...(init.headers || {}) } })
  } catch (error) {
    throw new Error("无法连接本地管理服务：" + (error?.message || error))
  }
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : {} } catch { body = null }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
  if (body === null) throw new Error("服务返回了非 JSON 响应")
  return body
}

function toast(text) {
  const el = $("#toast")
  if (!el) return
  el.textContent = text
  el.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { el.hidden = true }, 5000)
}

function fatal(message) {
  const el = $("#boot-error")
  if (el) { el.textContent = "本地管理服务异常：" + message; el.hidden = false }
  toast(message)
}

function statusBadge(outcome) {
  const ok = ["success", "already", "ok", "ready"].includes(outcome)
  const info = ["inactive", "cancelled", "quota_exhausted", "disabled", "manual_required"].includes(outcome)
  const cls = ok ? "ok" : info ? "info" : outcome ? "bad" : ""
  return `<span class="badge ${cls}">${esc(outcome || "idle")}</span>`
}

function fmtQuota(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  return "$" + (value / 500000).toFixed(2)
}
function fmtChange(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const sign = value > 0 ? "+" : value < 0 ? "−" : ""
  return sign + "$" + (Math.abs(value) / 500000).toFixed(2)
}
function fmtTime(ts) {
  if (!Number.isFinite(ts)) return "—"
  return new Date(ts).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
}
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

function renderStats(state) {
  const enabled = state.accounts.filter((a) => a.enabled).length
  $("#stats").innerHTML = [["站点", state.sites.length], ["账号", state.accounts.length], ["启用", enabled], ["事件", state.events.length]]
    .map(([name, value]) => `<div class="stat"><span>${name}</span><b>${value}</b></div>`).join("")
}

function renderSites(state) {
  $("#sites").innerHTML = state.sites.map((s) => {
    const active = s.id === state.selectedSiteId ? " active" : ""
    return `<button type="button" class="site${active}" data-site="${esc(s.id)}">
      <div class="name">${esc(s.name)} <span class="cap cap-${esc(s.capability)}">${esc(CAPABILITY_LABEL[s.capability] || s.capability)}</span></div>
      <div class="meta">${esc(s.id)} · ${s.accounts} 个账号 · ${esc(s.protocol)}${s.resetHour ? ` · ${s.resetHour}:00 重置` : ""}</div>
    </button>`
  }).join("")
  const select = $("#site")
  const previous = select.value
  select.innerHTML = state.sites.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}（${esc(CAPABILITY_LABEL[s.capability] || s.capability)}）</option>`).join("")
  select.value = state.selectedSiteId || previous || state.sites[0]?.id || ""
}

function renderDetail(state) {
  const site = state.sites.find((s) => s.id === state.selectedSiteId) || state.sites[0]
  if (!site) { $("#detail").innerHTML = "<p>没有站点。</p>"; return }
  const last = site.lastResult
  const done = Object.values(site.completed || {}).filter((d) => d === state.today).length
  $("#detail").innerHTML = `
    <div class="detail-head"><b>${esc(site.name)}</b> ${statusBadge(last?.outcome)}</div>
    <div class="meta">${esc(site.origin)} · ${esc(site.protocol)} · ${esc(CAPABILITY_LABEL[site.capability] || site.capability)}${site.verified ? "" : " · 未校准"}</div>
    <p class="hint">${esc(site.scheduleNote || "")}</p>
    <dl class="kv">
      <dt>今日已完成</dt><dd>${done} / ${site.accounts}</dd>
      <dt>下次自动</dt><dd>${site.nextAt ? esc(fmtTime(site.nextAt)) : "—"}</dd>
      <dt>失败重试</dt><dd>${site.retryAt ? esc(fmtTime(site.retryAt)) : "—"}</dd>
      <dt>额度复核</dt><dd>${site.reviewAt ? esc(fmtTime(site.reviewAt)) : "—"}</dd>
      <dt>最近结果</dt><dd>${last ? `${esc(last.outcome)} · ${esc(fmtTime(last.timestamp))}${last.message ? " · " + esc(last.message) : ""}` : "尚无记录"}</dd>
    </dl>
    <div class="actions">
      <button type="button" data-act="site-checkin" data-site-id="${esc(site.id)}">立即签到</button>
      <button type="button" data-act="site-balance" data-site-id="${esc(site.id)}">刷新额度</button>
      <button type="button" data-act="open" data-site-id="${esc(site.id)}">打开签到页</button>
    </div>`
}

function renderAccounts(state) {
  const siteName = (id) => state.sites.find((s) => s.id === id)?.name || id
  $("#accounts").innerHTML = state.accounts.length
    ? state.accounts.map((a) => `<div class="account">
        <div><b>${esc(a.label)}</b> <small>${esc(siteName(a.siteId))} · ${esc(a.credentialKind)} · ${a.hasSecret ? "凭据已保存" : "无凭据"}${a.enabled ? "" : " · 已停用"}</small></div>
        <div class="row-actions"><button type="button" data-account-checkin="${esc(a.id)}">签到</button><button type="button" data-del="${esc(a.id)}">删除</button></div>
      </div>`).join("")
    : `<p class="hint">还没有账号。先选择一个站点，保存对应的 Token / Refresh Token / 账号密码。</p>`
}

function renderSettings(state) {
  const settings = state.settings
  $("#auto-enabled").checked = Boolean(settings.enabled)
  $("#auto-time").value = settings.time
  $("#site-toggles").innerHTML = state.sites.map((s) => `<label class="check"><input type="checkbox" data-toggle-site="${esc(s.id)}" ${settings.siteEnabled[s.id] !== false ? "checked" : ""} ${["manual-only", "balance-only"].includes(s.capability) ? "disabled" : ""}> ${esc(s.name)}</label>`).join("")
  const next = state.sites.map((s) => s.nextAt).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)[0]
  $("#schedule-note").textContent = settings.enabled
    ? `每日 ${settings.time}（北京时间）自动签到；下次：${next ? fmtTime(next) : "—"}。Chatflows 等非零点重置站点在重置后执行。`
    : "自动签到已关闭，仍可手动签到。"
}

function renderLedger(state) {
  const rows = state.quotaLedger || []
  if (!rows.length) { $("#ledger").innerHTML = `<p class="hint">暂无额度记录。签到成功或刷新额度后会出现签到前后余额与证据。</p>`; return }
  const siteName = (id) => state.sites.find((s) => s.id === id)?.name || id
  const body = rows.slice(0, 40).map((r) => {
    const ev = evidenceOf(r)
    return `<tr>
      <td>${esc(r.day)}</td><td>${esc(siteName(r.siteId))}</td><td>${esc(r.account?.username || r.account?.id || "—")}</td>
      <td>${esc(fmtQuota(r.beforeQuota))}</td><td>${esc(fmtQuota(r.afterQuota))}</td>
      <td>${esc(fmtChange(ev.creditChange ?? ev.balanceChange))}</td><td><span class="badge ev-${esc(ev.kind)}">${esc(ev.kind)}</span></td>
      <td>${esc(r.apiStatus || "—")}</td>
    </tr>`
  }).join("")
  $("#ledger").innerHTML = `<table class="ledger"><thead><tr><th>周期</th><th>站点</th><th>账号</th><th>签到前</th><th>签到后</th><th>额度变化</th><th>证据</th><th>接口状态</th></tr></thead><tbody>${body}</tbody></table>`
}

function renderHistory(state) {
  const items = state.history || []
  $("#history").innerHTML = items.length
    ? items.slice(0, 30).map((h) => `<div class="history-item">${statusBadge(h.outcome)} <small>${esc(fmtTime(h.timestamp))} · ${esc(h.siteId || "")} · ${esc(h.reason || "")}</small> <span>${esc(h.message || "")}</span></div>`).join("")
    : `<p class="hint">暂无执行历史。</p>`
  $("#events").textContent = (state.events || []).map((e) => `${e.at}  ${e.type}  ${e.siteId || ""} ${e.accountId || ""} ${e.outcome || ""} ${e.message || ""}`).join("\n")
}

function renderAll(state) {
  renderStats(state); renderSites(state); renderDetail(state); renderAccounts(state); renderSettings(state); renderLedger(state); renderHistory(state)
}

async function render() {
  const state = await api("/api/state")
  current = state
  renderAll(state)
}

function setBusy(value) {
  busy = value
  for (const id of ["#refresh", "#checkin", "#balance"]) { const el = $(id); if (el) el.disabled = value }
  document.body.classList.toggle("busy", value)
}

async function runCheckin(body) {
  if (busy) return
  setBusy(true)
  try {
    const result = await api("/api/checkin", { method: "POST", body: JSON.stringify(body || {}) })
    const counts = result.summary?.counts || {}
    const parts = Object.entries(counts).map(([k, v]) => `${k}×${v}`)
    toast(`签到完成：${parts.length ? parts.join(" ") : "没有可执行的账号"}`)
    await render()
  } catch (error) { toast(error.message) }
  finally { setBusy(false) }
}

async function runBalance(body) {
  if (busy) return
  setBusy(true)
  try {
    const result = await api("/api/balance", { method: "POST", body: JSON.stringify(body || {}) })
    toast(`刷新完成：${result.results?.length ?? 0} 个账号`)
    await render()
  } catch (error) { toast(error.message) }
  finally { setBusy(false) }
}

function syncKindFields() {
  const kind = $("#kind").value
  const secret = $("#secret"), username = $("#username"), password = $("#password")
  const relogin = kind === "userPassword"
  secret.hidden = relogin
  username.hidden = !relogin
  password.hidden = !relogin
  secret.placeholder = kind === "refresh" ? "Refresh Token" : kind === "cookie" ? "Cookie 字符串" : "Bearer / Access Token"
}

$("#kind").addEventListener("change", syncKindFields)

$("#account-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  const form = new FormData(event.currentTarget)
  const kind = String(form.get("kind") || "bearer")
  const siteId = String(form.get("siteId") || "")
  const label = String(form.get("label") || "").trim()
  const userId = String(form.get("userId") || "").trim()
  let credential
  if (kind === "userPassword") {
    credential = { kind, username: String(form.get("username") || "").trim(), password: String(form.get("password") || "") }
    if (!credential.username || !credential.password) { toast("请填写用户名和密码"); return }
  } else if (kind === "refresh") {
    credential = { kind, refreshToken: String(form.get("secret") || "").trim() }
    if (!credential.refreshToken) { toast("请填写 Refresh Token"); return }
  } else {
    credential = { kind, value: String(form.get("secret") || "").trim() }
    if (!credential.value) { toast("请填写凭据"); return }
  }
  try {
    await api("/api/accounts", { method: "POST", body: JSON.stringify({ siteId, label, credential, metadata: userId ? { userId } : {} }) })
    event.currentTarget.reset()
    syncKindFields()
    toast("账号已保存")
    await render()
  } catch (error) { toast(error.message) }
})

$("#sites").addEventListener("click", async (event) => {
  const card = event.target.closest("[data-site]")
  if (!card) return
  try {
    await api(`/api/sites/${encodeURIComponent(card.dataset.site)}/select`, { method: "POST", body: "{}" })
    await render()
  } catch (error) { toast(error.message) }
})

$("#detail").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-act]")
  if (!button) return
  const siteId = button.dataset.siteId
  if (button.dataset.act === "site-checkin") return runCheckin({ siteId })
  if (button.dataset.act === "site-balance") return runBalance({ siteId })
  if (button.dataset.act === "open") {
    try {
      const result = await api("/api/open", { method: "POST", body: JSON.stringify({ siteId }) })
      window.open(result.url, "_blank", "noopener,noreferrer")
    } catch (error) { toast(error.message) }
  }
})

$("#accounts").addEventListener("click", async (event) => {
  const del = event.target.closest("[data-del]")
  if (del) {
    try {
      await api(`/api/accounts/${encodeURIComponent(del.dataset.del)}`, { method: "DELETE" })
      toast("账号已删除")
      await render()
    } catch (error) { toast(error.message) }
    return
  }
  const check = event.target.closest("[data-account-checkin]")
  if (check) return runCheckin({ accountId: check.dataset.accountCheckin })
})

$("#settings-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  const siteEnabled = {}
  for (const box of document.querySelectorAll("[data-toggle-site]")) siteEnabled[box.dataset.toggleSite] = box.checked
  try {
    await api("/api/settings", { method: "PATCH", body: JSON.stringify({ enabled: $("#auto-enabled").checked, time: $("#auto-time").value, siteEnabled }) })
    toast("设置已保存")
    await render()
  } catch (error) { toast(error.message) }
})

$("#refresh").addEventListener("click", () => render().catch((error) => fatal(error.message)))
$("#checkin").addEventListener("click", () => runCheckin({}))
$("#balance").addEventListener("click", () => runBalance({}))

window.addEventListener("error", (event) => fatal(event.message || "脚本错误"))
window.addEventListener("unhandledrejection", (event) => fatal(event.reason?.message || String(event.reason || "未知错误")))

syncKindFields()
render().catch((error) => fatal(error.message))
