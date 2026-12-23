// 异常中心：从状态文件派生当前需要人工处理的异常与会话到期提醒，不额外落盘。
// 只输出脱敏文本与可执行动作，不暴露任何凭据或完整响应体。
import { SITES, SITE_BY_ID } from "./sites.mjs"
import { sanitizeText } from "./result.mjs"

const DAY_MS = 86_400_000
const SESSION_WARN_MS = 7 * DAY_MS
const RECENT_MS = 48 * 3_600_000
const MAX_ISSUES = 60
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 }

const AUTH_OUTCOMES = new Set(["login_required", "invalid", "account_changed", "adapter_error"])
const MANUAL_OUTCOMES = new Set(["captcha", "interface_changed"])
const RETRY_OUTCOMES = new Set(["failed", "cancelled"])

function redact(text) {
  return sanitizeText(String(text ?? ""))
    .replace(/\bsk-[\w-]+/gi, "<redacted>")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<redacted>")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "<path>")
    .slice(0, 240)
}

export function collectIssues(state, { now = Date.now(), credentialOf = () => null } = {}) {
  const accounts = Array.isArray(state?.accounts) ? state.accounts : []
  const byId = new Map(accounts.map((a) => [a.id, a]))
  const issues = []
  const add = (issue) => {
    if (!issue) return
    issues.push({
      key: issue.key,
      severity: issue.severity,
      kind: issue.kind,
      action: issue.action ?? "manual",
      siteId: issue.siteId,
      accountId: issue.accountId,
      label: issue.label,
      title: issue.title,
      message: redact(issue.message),
      at: issue.at ?? now,
      daysLeft: Number.isFinite(issue.daysLeft) ? issue.daysLeft : null,
    })
  }

  for (const site of SITES) {
    const siteState = state?.sites?.[site.id] || {}
    const history = Array.isArray(siteState.history) ? siteState.history : []
    const latest = new Map()
    for (const item of history) {
      if (!item || !item.accountId || latest.has(item.accountId)) continue
      latest.set(item.accountId, item)
    }
    for (const [accountId, item] of latest.entries()) {
      const account = byId.get(accountId)
      if (!account || !account.enabled) continue
      const outcome = String(item.outcome ?? "")
      const ts = Number.isFinite(item.timestamp) ? item.timestamp : now
      if (ts < now - RECENT_MS) continue
      const recovered = outcome === "success" || outcome === "ok" || outcome === "already" || outcome === "ready"
      if (recovered) continue
      const base = { siteId: site.id, accountId, label: account.label || accountId, at: ts }
      if (AUTH_OUTCOMES.has(outcome)) {
        add({ ...base, key: `auth:${accountId}`, severity: "high", kind: "login_required", action: "relogin", title: "登录态失效，需要重新登录", message: item.message || "签到或额度读取未通过身份验证。" })
      } else if (MANUAL_OUTCOMES.has(outcome)) {
        add({ ...base, key: `manual:${accountId}`, severity: "medium", kind: outcome, action: "open", title: outcome === "captcha" ? "需要人工完成验证码" : "站点接口变化待核对", message: item.message || "请打开站点手动处理一次。" })
      } else if (RETRY_OUTCOMES.has(outcome) && (siteState.accountRetry?.[accountId]?.attempt ?? 0) >= 2) {
        add({ ...base, key: `retry:${accountId}`, severity: "medium", kind: "retry_exhausted", action: "open", title: "多次重试仍未成功", message: item.message || "自动重试已多次失败，请检查站点状态。" })
      }
    }
    for (const [accountId, plan] of Object.entries(siteState.accountRetry || {})) {
      const account = byId.get(accountId)
      if (!account || !account.enabled || !plan) continue
      if (plan.attempt >= 3) {
        add({ key: `retry:${accountId}`, severity: "medium", kind: "retry_exhausted", action: "open", siteId: site.id, accountId, label: account.label || accountId, title: "自动重试次数已用尽", message: "请检查站点或凭据后手动签到一次。", at: now })
      }
    }
  }

  for (const event of Array.isArray(state?.events) ? state.events : []) {
    if (event?.type !== "checkin.retry_exhausted" || !event.accountId) continue
    const account = byId.get(event.accountId)
    if (!account || !account.enabled) continue
    const latestOutcome = latestOf(state, account.siteId, account.id)?.outcome
    if (latestOutcome === "success" || latestOutcome === "ok" || latestOutcome === "already" || latestOutcome === "ready") continue
    add({ key: `retry:${event.accountId}`, severity: "medium", kind: "retry_exhausted", action: "open", siteId: account.siteId, accountId: account.id, label: account.label || account.id, title: "自动重试次数已用尽", message: "需要人工处理。", at: now })
  }

  for (const account of accounts) {
    if (!account.enabled) continue
    const cred = credentialOf(account.id)
    if (!cred || cred.kind === "refresh" || cred.kind === "userPassword" || cred.kind === "browserOnly") continue
    const expiresAt = Number(cred.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
    const daysLeft = Math.ceil((expiresAt - now) / DAY_MS)
    if (daysLeft > 7) continue
    const expired = expiresAt <= now
    add({
      key: `session:${account.id}`,
      severity: expired ? "high" : "medium",
      kind: expired ? "session_expired" : "session_expiring",
      action: "relogin",
      siteId: account.siteId,
      accountId: account.id,
      label: account.label || account.id,
      title: expired ? "会话已过期" : `会话将在 ${daysLeft} 天内到期`,
      message: expired ? "请重新登录并导入该站点登录态。" : "建议尽快重新登录，避免自动签到中断。",
      at: now,
      daysLeft,
    })
  }

  const unique = []
  const seen = new Set()
  for (const issue of issues.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || b.at - a.at)) {
    if (seen.has(issue.key)) continue
    seen.add(issue.key)
    unique.push(issue)
  }
  const counts = { high: 0, medium: 0, low: 0, total: 0 }
  for (const issue of unique.slice(0, MAX_ISSUES)) counts[issue.severity]++
  counts.total = unique.length
  return { issues: unique.slice(0, MAX_ISSUES), counts, generatedAt: now }
}

export function siteOfIssue(issue) {
  return SITE_BY_ID[issue?.siteId] ?? null
}

function latestOf(state, siteId, accountId) {
  const history = state?.sites?.[siteId]?.history
  if (!Array.isArray(history)) return null
  return history.find((item) => item?.accountId === accountId) ?? null
}
