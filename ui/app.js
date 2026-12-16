const key = document.querySelector('meta[name="acb-key"]')?.content || ""
const $ = (sel) => document.querySelector(sel)
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-acb-key": key, ...(init.headers || {}) } })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `${res.status}`)
  return body
}

function toast(text) {
  const el = $("#toast")
  el.textContent = text
  el.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { el.hidden = true }, 5000)
}

function statusBadge(outcome) {
  const ok = ["success", "already", "ok"].includes(outcome)
  const info = ["inactive", "cancelled", "quota_exhausted"].includes(outcome)
  const cls = ok ? "ok" : info ? "info" : outcome ? "bad" : ""
  return `<span class="badge ${cls}">${esc(outcome || "idle")}</span>`
}

async function render() {
  const state = await api("/api/state")
  const enabled = state.accounts.filter((a) => a.enabled).length
  $("#stats").innerHTML = [
    ["站点", state.sites.length],
    ["账号", state.accounts.length],
    ["启用", enabled],
    ["事件", state.events.length],
  ].map(([name, value]) => `<div class="stat"><span>${name}</span><b>${value}</b></div>`).join("")
  $("#sites").innerHTML = state.sites.map((s) => `<div class="site"><div class="name">${esc(s.name)} ${statusBadge()}</div><div class="meta">${esc(s.id)} · ${s.accounts} 个账号 · ${esc(s.kind)}</div></div>`).join("")
  $("#site").innerHTML = state.sites.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")
  $("#accounts").innerHTML = state.accounts.length ? state.accounts.map((a) => `<div class="account"><div><b>${esc(a.label)}</b> <small>${esc(a.siteId)} · ${esc(a.authKind)} · ${a.hasSecret ? "凭据已保存" : "无凭据"}</small></div><button data-del="${esc(a.id)}">删除</button></div>`).join("") : `<p>还没有账号。先保存一个站点的 Bearer token。</p>`
  $("#events").textContent = state.events.map((e) => `${e.at}  ${e.type}  ${e.siteId || ""} ${e.accountId || ""} ${e.outcome || ""} ${e.message || ""}`).join("\n")
  for (const button of document.querySelectorAll("[data-del]")) button.onclick = async () => {
    await api(`/api/accounts/${encodeURIComponent(button.dataset.del)}`, { method: "DELETE" })
    toast("账号已删除")
    await render()
  }
}

$("#account-form").onsubmit = async (event) => {
  event.preventDefault()
  const form = new FormData(event.currentTarget)
  await api("/api/accounts", { method: "POST", body: JSON.stringify({
    siteId: form.get("siteId"), label: form.get("label"), secret: form.get("secret"),
    metadata: form.get("userId") ? { userId: form.get("userId") } : {},
  }) })
  event.currentTarget.reset()
  toast("账号已保存")
  await render()
}

async function run(path) {
  const buttons = document.querySelectorAll("header button")
  buttons.forEach((b) => { b.disabled = true })
  try {
    const result = await api(path, { method: "POST", body: "{}" })
    if (result.summary) toast(`签到完成：${JSON.stringify(result.summary.counts)}`)
    else toast(`刷新完成：${result.results?.length ?? 0} 个账号`)
    await render()
  } catch (error) { toast(error.message) }
  finally { buttons.forEach((b) => { b.disabled = false }) }
}

$("#refresh").onclick = () => render().catch((e) => toast(e.message))
$("#checkin").onclick = () => run("/api/checkin")
$("#balance").onclick = () => run("/api/balance")
render().catch((e) => toast(e.message))
