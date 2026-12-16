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

export async function checkAccount({ account, site, credential, fetchImpl = fetch, signal, now = Date.now, sleep, claims = defaultClaims, completed, force = false, operation = "checkin", onCredential } = {}) {
  const siteId = site?.id ?? account?.siteId
  const accountId = account?.id
  const base = { siteId, accountId, timestamp: now(), day: site ? dayKey(now(), site.id) : undefined }
  if (!account) return makeResult("invalid", "缺少账号。", base)
  if (!site) return makeResult("interface_changed", "未知站点。", { ...base, doNotRetry: true })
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
    result = await adapter.checkin({ site, account, credential: cred, localAccountId: account.id, fetchImpl, signal, now, sleep, claims, claimKey, day, completed, force, operation, onCredential })
  } catch (error) {
    result = makeResult("interface_changed", `适配器内部错误：${error?.message ?? error}`, { ...base, retryable: false, doNotRetry: true })
  }
  if (!result || typeof result !== "object") result = makeResult("interface_changed", "适配器未返回结果。", base)
  const safe = sanitizeResult(result, secrets)
  return { ...safe, siteId, accountId, timestamp: safe.timestamp ?? base.timestamp, day: safe.day ?? day, claimKey: safe.claimKey ?? claimKey }
}

export async function probeBalance({ account, site, credential, fetchImpl = fetch, signal, now = Date.now } = {}) {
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
  let value = null
  try { value = await adapter.readBalance({ site, account, credential: cred, fetchImpl, signal, now }) } catch { value = null }
  if (!value || typeof value.value !== "number" || !Number.isFinite(value.value)) {
    return makeResult(signal?.aborted ? "cancelled" : "inactive", "未能读取额度。", base)
  }
  return makeResult("ready", "已刷新额度。", {
    ...base,
    account: value.account ?? { id: String(account.metadata?.userId || account.id), username: account.label || "" },
    balanceQuota: value.value, usedQuota: value.usedQuota ?? null, balanceCheckedAt: now(), balanceFresh: true,
  })
}
