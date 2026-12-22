// 签到编排器：根据站点 protocol 分派到适配器，统一去重、取消语义、脱敏与摘要。
import { SITE_BY_ID, isPrivateUrl } from "./sites.mjs"
import { dayKey } from "./state.mjs"
import { createMemoryClaims } from "./claims.mjs"
import { protocolFor } from "./protocols/registry.mjs"
import { makeResult, sanitizeResult, collectSecrets, summarize, blockedByClaim } from "./result.mjs"

export { summarize }

const defaultClaims = createMemoryClaims()

export function resetDefaultClaims() { defaultClaims.clear() }

function credentialOf(account, credential) {
  if (credential && typeof credential === "object") return credential
  if (account?.secret) return { kind: "bearer", value: String(account.secret) }
  if (account?.credential && typeof account.credential === "object") return account.credential
  return null
}

export async function checkAccount({ account, site, credential, fetchImpl = fetch, signal, now = Date.now, sleep, claims = defaultClaims, completed, force = false, operation = "checkin", onCredential, getCredential } = {}) {
  const siteId = site?.id ?? account?.siteId
  const accountId = account?.id
  const base = { siteId, accountId, timestamp: now(), day: site ? dayKey(now(), site.id) : undefined }
  if (!account) return makeResult("invalid", "缺少账号。", base)
  if (!site) return makeResult("interface_changed", "未知站点。", { ...base, doNotRetry: true })
  // balance-only 站点（如 Turnstile 签到或站点关闭签到开关）只允许额度刷新，绝不发签到写请求。
  if (operation !== "probe" && site.capability === "balance-only") {
    return makeResult("inactive", "该站点仅支持额度查询，不执行签到。", { ...base, doNotRetry: true, detail: "balance_only" })
  }
  if (account.enabled === false) return makeResult("inactive", "账号已停用。", { ...base, detail: "disabled" })
  const cred = credentialOf(account, credential)
  const needsCredential = site.capability !== "manual-only" && site.protocol !== "telegram-bot-checkin"
  if (needsCredential && (!cred || (cred.kind === "userPassword" ? (!cred.username || !cred.password) : !String(cred.value ?? cred.refreshToken ?? cred.accessToken ?? "").trim()))) {
    return makeResult("login_required", "缺少凭据，请先保存该站点的 Token / Refresh Token / 账号密码。", { ...base, detail: "missing credential", retryable: false })
  }
  const adapter = protocolFor(site)
  if (!adapter) return makeResult("interface_changed", `站点协议 ${site.protocol} 尚未实现。`, { ...base, doNotRetry: true })
  if (isPrivateUrl(site.origin) || !String(site.origin).startsWith("https://")) {
    return makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { ...base, detail: "unsafe endpoint", doNotRetry: true })
  }
  const secrets = collectSecrets(cred, account)
  const day = base.day
  const claimKey = `${site.id}:${account.id}:${day}`
  if (signal?.aborted) return makeResult("cancelled", "已取消。", { ...base, claimKey })
  if (operation !== "probe" && !force && completed?.[account.id] === day) {
    return makeResult("already", "本轮已完成签到，无需重复请求。", { ...base, claimKey, cached: true, detail: "completed today", serverCheckedIn: true })
  }
  if (operation !== "probe" && !force) {
    const existing = claims.get?.(claimKey)
    if (existing && existing.status) {
      const blocked = blockedByClaim(existing, claimKey)
      return { ...sanitizeResult(blocked, secrets), siteId, accountId, timestamp: base.timestamp, day, claimKey }
    }
  }
  let result
  try {
    result = await adapter.checkin({ site, account, credential: cred, localAccountId: account.id, fetchImpl, signal, now, sleep, claims, claimKey, day, completed, force, operation, onCredential, getCredential })
  } catch (error) {
    // P0-8: 适配器抛错时若占位仍是 pending，收口为 unknown，绝不留 pending 被下一次洗成 already。
    const existing = claims.get?.(claimKey)
    if (existing && existing.status === "pending") claims.finish?.(claimKey, "unknown", { outcome: "adapter_error" })
    result = makeResult("interface_changed", `适配器内部错误：${error?.message ?? error}`, { ...base, retryable: false, doNotRetry: true, ambiguous: true })
  }
  if (!result || typeof result !== "object") result = makeResult("interface_changed", "适配器未返回结果。", base)
  const safe = sanitizeResult(result, secrets)
  return { ...safe, siteId, accountId, timestamp: safe.timestamp ?? base.timestamp, day: safe.day ?? day, claimKey: safe.claimKey ?? claimKey }
}

export async function probeBalance({ account, site, credential, fetchImpl = fetch, signal, now = Date.now, sleep, onCredential, getCredential } = {}) {
  const base = { siteId: site?.id ?? account?.siteId, accountId: account?.id, timestamp: now(), day: site ? dayKey(now(), site.id) : undefined }
  if (!account) return makeResult("invalid", "缺少账号。", base)
  if (!site) return makeResult("interface_changed", "未知站点。", base)
  if (account.enabled === false) return makeResult("inactive", "账号已停用。", { ...base, detail: "disabled" })
  const cred = credentialOf(account, credential)
  const adapter = protocolFor(site)
  if (!adapter) return makeResult("interface_changed", "站点协议尚未实现。", base)
  if (isPrivateUrl(site.origin) || !String(site.origin).startsWith("https://")) return makeResult("interface_changed", "站点地址未通过安全校验。", base)
  if (signal?.aborted) return makeResult("cancelled", "已取消。", base)
  if (!cred) return makeResult("login_required", "缺少凭据。", { ...base, retryable: false })
  const secrets = collectSecrets(cred, account)
  let value = null
  // P0-9: onCredential 透传给 readBalance，内部刷新轮换出的 refresh_token 必须落盘。
  try { value = await adapter.readBalance({ site, account, credential: cred, localAccountId: account.id, fetchImpl, signal, now, sleep, onCredential, getCredential }) } catch { value = null }
  // P1-4: 账号归属不匹配时 readBalance 返回 accountChanged 标记，报 account_changed 而非记入他人余额。
  if (value && value.accountChanged === true) {
    return makeResult("account_changed", "站点返回的账号与保存的 User ID 不一致，已停止刷新额度。", { ...base, account: value.account, retryable: false, doNotRetry: true })
  }
  // P1-20: 区分 login_required / network_error / interface_changed / server_error，不再统一吞成「未能读取额度」。
  if (value && value.error && typeof value.error === "object") {
    return { ...sanitizeResult(value.error, secrets), ...base, day: value.error.day ?? base.day }
  }
  if (!value || typeof value.value !== "number" || !Number.isFinite(value.value)) {
    return makeResult(signal?.aborted ? "cancelled" : "inactive", "未能读取额度。", base)
  }
  return makeResult("ready", "已刷新额度。", {
    ...base,
    account: value.account ?? { id: String(account.metadata?.userId || account.id), username: account.label || "" },
    balanceQuota: value.value, usedQuota: value.usedQuota ?? null, balanceCheckedAt: now(), balanceFresh: true,
  })
}
