import { classify, isPrivateUrl } from "./sites.mjs"

const OUTCOMES = new Set(["success", "already", "login_required", "verification_required", "quota_exhausted", "network_error", "server_error", "interface_changed", "inactive", "cancelled"])
export const VOID_CLAIMS = new Map()

export async function checkAccount({ account, site, fetchImpl = fetch, signal, now = Date.now }) {
  if (!account.enabled) return { accountId: account.id, siteId: site.id, outcome: "inactive", detail: "disabled" }
  if (!account.secret) return { accountId: account.id, siteId: site.id, outcome: "login_required", detail: "missing credential" }
  if (!site.checkin) return { accountId: account.id, siteId: site.id, outcome: "inactive", detail: "no check-in endpoint" }
  const url = new URL(site.checkin, site.origin)
  if (isPrivateUrl(url.href)) return { accountId: account.id, siteId: site.id, outcome: "interface_changed", detail: "unsafe endpoint" }
  const day = new Date(now()).toISOString().slice(0, 10)
  const claimKey = `${site.id}:${account.id}:${day}`
  if (signal?.aborted) return { accountId: account.id, siteId: site.id, outcome: "cancelled" }
  if (VOID_CLAIMS.has(claimKey)) return { accountId: account.id, siteId: site.id, outcome: "already", detail: "claimed this run", claimKey }

  const headers = { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${account.secret.replace(/^Bearer\s+/i, "")}` }
  if (account.metadata?.userId) headers["x-user-id"] = account.metadata.userId
  if (site.id === "zcode") {
    headers["user-agent"] = "ZCode/3.16.2"
    headers["x-zcode-app-version"] = "3.16.2"
    headers["x-device-mid"] = account.metadata?.deviceMid || "00000000-0000-4000-8000-000000000000"
  }
  try {
    const res = await fetchImpl(url, { method: "POST", headers, body: "{}", signal })
    const text = await res.text().catch(() => "")
    let payload
    try { payload = JSON.parse(text) } catch { payload = { message: text } }
    const outcome = classify(res.status, payload)
    if (outcome === "success" || outcome === "already") VOID_CLAIMS.set(claimKey, { at: now(), outcome })
    return { accountId: account.id, siteId: site.id, outcome, status: res.status, message: String(payload?.message ?? payload?.msg ?? "").slice(0, 300), claimKey: VOID_CLAIMS.has(claimKey) ? claimKey : undefined }
  } catch (error) {
    const outcome = signal?.aborted || error?.name === "AbortError" ? "cancelled" : "network_error"
    return { accountId: account.id, siteId: site.id, outcome, message: String(error?.message ?? error).slice(0, 300) }
  }
}

export async function readBalance({ account, site, fetchImpl = fetch, signal }) {
  if (!account.secret || !site.balance) return null
  const url = new URL(site.balance, site.origin)
  if (isPrivateUrl(url.href)) return null
  try {
    const res = await fetchImpl(url, { headers: { accept: "application/json", authorization: `Bearer ${account.secret.replace(/^Bearer\s+/i, "")}` }, signal })
    if (!res.ok) return null
    const payload = await res.json()
    const data = payload?.data ?? payload
    for (const key of site.quotaFields ?? ["quota", "balance", "credit", "remaining", "usable"]) {
      if (data?.[key] !== undefined) return { value: data[key], field: key }
    }
    return null
  } catch { return null }
}

export function summarize(results) {
  const list = Array.isArray(results) ? results : []
  const counts = {}
  for (const r of list) counts[r.outcome] = (counts[r.outcome] || 0) + 1
  if (list.some((r) => r.outcome === "cancelled")) return { outcome: "cancelled", counts }
  if (list.some((r) => !OUTCOMES.has(r.outcome))) return { outcome: "invalid", counts }
  if (counts.failure || counts.network_error || counts.server_error || counts.interface_changed || counts.login_required || counts.verification_required) return { outcome: "failed", counts }
  if (counts.success || counts.already) return { outcome: "ok", counts }
  return { outcome: "inactive", counts }
}
