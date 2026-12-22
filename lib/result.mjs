// 统一结果形状与脱敏。任何适配器返回值都必须经过这里，确保凭据永不进入消息/事件/历史。
export const OUTCOMES = Object.freeze([
  "success", "already", "ready", "login_required", "verification_required", "quota_exhausted",
  "network_error", "server_error", "interface_changed", "inactive", "cancelled", "disabled",
  "failure", "manual_required", "account_changed", "region_blocked",
])

const OUTCOME_SET = new Set(OUTCOMES)
const FAILED = new Set(["failure", "network_error", "server_error", "interface_changed", "login_required", "verification_required", "manual_required", "account_changed", "region_blocked"])

export function makeResult(outcome, message = "", extra = {}) {
  return { outcome, message: String(message ?? "").slice(0, 400), retryable: false, ...extra }
}

export function collectSecrets(credential, account) {
  const list = []
  if (account?.secret) list.push(String(account.secret))
  if (credential && typeof credential === "object") {
    for (const key of ["value", "password", "refreshToken", "accessToken", "secret", "cookie", "sessionCookie"]) {
      if (typeof credential[key] === "string" && credential[key]) list.push(credential[key])
    }
  }
  return [...new Set(list)].filter((s) => s.length >= 4)
}

export function sanitizeText(text, secrets = []) {
  let s = String(text ?? "")
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) s = s.split(secret).join("***")
  }
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer ***")
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "***")
  s = s.replace(/(password|passwd|pwd|refresh_token|access_token|token|cookie)=([^&\s;]+)/gi, "$1=***")
  return s.slice(0, 400)
}

export function sanitizeResult(result, secrets = []) {
  if (!result || typeof result !== "object") return result
  const safe = { ...result }
  for (const key of ["message", "detail", "serverMessage"]) {
    if (typeof safe[key] === "string") safe[key] = sanitizeText(safe[key], secrets)
  }
  return safe
}

export function blockedByClaim(existing, claimKey) {
  const status = existing?.status || "unknown"
  // P0-8: 只有 success 才是已签到；pending/unknown 是未确认，绝不能洗成 already/completed。
  if (status === "success") {
    return makeResult("already", "本轮已签到成功，无需重复请求。", { detail: "claimed this run", claimKey, cached: true, serverCheckedIn: true })
  }
  return makeResult("inactive", status === "pending" ? "本轮签到请求正在处理中，结果未确认，未重复提交。" : "本轮签到结果待确认，未重复提交。", {
    detail: status === "pending" ? "claim pending" : "claim unresolved", claimKey, cached: true,
    ambiguous: true, unresolved: true, doNotRetry: true,
  })
}

export function summarize(results) {
  const list = Array.isArray(results) ? results : []
  const counts = {}
  for (const r of list) counts[r?.outcome] = (counts[r?.outcome] || 0) + 1
  if (list.some((r) => r?.outcome === "cancelled")) return { outcome: "cancelled", counts }
  if (list.some((r) => !OUTCOME_SET.has(r?.outcome))) return { outcome: "invalid", counts }
  if (list.some((r) => FAILED.has(r?.outcome))) return { outcome: "failed", counts }
  if (counts.success || counts.already || counts.ready) return { outcome: "ok", counts }
  return { outcome: "inactive", counts }
}
