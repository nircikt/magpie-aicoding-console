// 受控通用 Bearer / 客户端身份头领取（CodeBuddy / MiniMax / ZCode / StepCode）与手动站点占位。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, quota, alreadyMessage, verificationMessage } from "./http.mjs"
import { classify } from "../sites.mjs"

const ZCODE_VERSION = "3.16.2"
const DEFAULT_MID = "00000000-0000-4000-8000-000000000000"

function bearerHeaders(ctx) {
  const { site, account, credential } = ctx
  const token = String(credential?.value ?? credential?.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
  const headers = { authorization: `Bearer ${token}` }
  if (account.metadata?.userId) headers["x-user-id"] = String(account.metadata.userId)
  if (site.id === "zcode") {
    headers["user-agent"] = `ZCode/${ZCODE_VERSION}`
    headers["x-zcode-app-version"] = ZCODE_VERSION
    headers["x-device-mid"] = account.metadata?.deviceMid || DEFAULT_MID
  }
  return headers
}

export async function checkin(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now, claims, claimKey, day } = ctx
  if (site.protocol === "manual-only" || site.protocol === "telegram-bot-checkin") {
    return makeResult("manual_required", `${site.name} 需要在浏览器中打开站点手动完成。`, { doNotRetry: true, manual: true, openPath: site.checkinPath || "/" })
  }
  // P1-11: probe 在 claim 之前只做只读 GET，绝不发领取 POST。
  if (ctx.operation === "probe") {
    const balance = await readBalance(ctx)
    if (balance && typeof balance.value === "number") {
      return makeResult("ready", "已刷新当前账号的额度。", { account: balance.account, balanceQuota: balance.value, usedQuota: balance.usedQuota ?? null, balanceCheckedAt: now(), balanceFresh: true, posted: false, day })
    }
    return makeResult("inactive", "该站点没有可读取的额度接口。", { doNotRetry: true, posted: false, day })
  }
  if (site.capability === "balance-only" || !site.checkinPath) {
    return makeResult("inactive", "该站点没有签到接口，仅支持额度查询。", { doNotRetry: true })
  }
  const token = String(credential?.value ?? credential?.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
  if ((credential?.kind || "bearer") !== "bearer" || !token) {
    return makeResult("login_required", `缺少 ${site.name} 的 Bearer Token。`, { retryable: false })
  }
  const transport = createTransport({ site, fetchImpl, signal, now })
  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)
  const accountRef = { id: String(account.metadata?.userId || account.id), username: clean(account.label || "", 80) }
  const base = { account: accountRef, day, timestamp: now() }
  const res = await transport.rawFetch(site.checkinPath, "POST", bearerHeaders(ctx), "{}", { onDispatch: () => claims.markPosted?.(claimKey) })
  if (res.aborted) {
    // P1-3: 已派发后的取消收口为 unknown + doNotRetry，只有未派发才 release。
    if (res.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return makeResult("cancelled", "请求已发出，结果未知，请先刷新状态再决定是否重试。", { ...base, posted: true, ambiguous: true, doNotRetry: true })
    }
    claims.release(claimKey)
    return makeResult("cancelled", "已取消。", { ...base })
  }
  if (res.blocked) { claims.release(claimKey); return makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
  // P1-9: redirect 错误按登录页/接口变化分类，不再一律 network_error。
  if (res.redirectError) {
    const classified = transport.classify(res)
    claims.finish?.(claimKey, "unknown", { outcome: classified.error?.outcome })
    return { ...classified.error, ...base, posted: false }
  }
  if (res.networkError) {
    claims.finish(claimKey, "unknown", { outcome: "network_error" })
    return makeResult("network_error", res.timedOut ? "请求超时，签到结果未知，请先刷新状态再决定是否重试。" : "网络中断，签到结果未知，请先刷新状态再决定是否重试。", { ...base, retryable: false, posted: true, ambiguous: true, doNotRetry: true })
  }
  const outcome = classify(res.status, res.jsonValid ? res.data : res.text)
  const message = clean(res.message || (outcome === "already" ? "今日已签到。" : outcome === "success" ? "签到成功。" : outcome === "login_required" ? "登录已失效，请更新凭据。" : outcome === "verification_required" ? "需要网页验证，请打开站点完成。" : outcome === "quota_exhausted" ? "今日名额已用完。" : outcome === "server_error" ? "网站暂时不可用。" : outcome === "interface_changed" ? "接口返回格式异常，未确认签到。" : outcome === "failure" ? "网站返回失败。" : "网站未明确返回签到结果。"), 300)
  if (outcome === "success" || outcome === "already") {
    claims.finish(claimKey, "success", { outcome, day })
    return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: true, serverCheckedIn: true, retryable: false })
  }
  if (outcome === "network_error" || outcome === "server_error") {
    claims.finish(claimKey, "unknown", { outcome })
    return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: true, retryable: false, ambiguous: true, doNotRetry: true })
  }
  if (outcome === "inactive") {
    claims.finish(claimKey, "unknown", { outcome })
    return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: true, ambiguous: true, doNotRetry: true })
  }
  claims.release(claimKey)
  return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: true, retryable: outcome === "login_required" || outcome === "verification_required" })
}

export async function readBalance(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now } = ctx
  if (!site.balancePath) return null
  if ((credential?.kind || "bearer") !== "bearer" || !credential?.value) return null
  const transport = createTransport({ site, fetchImpl, signal, now })
  const res = await transport.rawFetch(site.balancePath, "GET", bearerHeaders(ctx))
  if (!res.ok || !res.jsonValid) return null
  const data = res.data?.data ?? res.data
  for (const key of site.quotaFields ?? ["quota", "balance", "credit", "remaining", "usable"]) {
    if (data?.[key] !== undefined) {
      const value = quota(data[key])
      if (value !== null) return { value, field: key, account: { id: String(account.metadata?.userId || account.id), username: clean(account.label || "", 80) } }
    }
  }
  return null
}