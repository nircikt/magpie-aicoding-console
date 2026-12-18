// NBAPI（nbapi.moyuhut.top）专属协议：Bearer Token + 美元余额。
// 流程：/api/v1/user/profile 鉴权与余额 → /api/v1/user/daily-checkin 只读确认 → /api/v1/user/daily-checkin/claim 领取 → 回读余额。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, usdToQuota, alreadyMessage, disabledMessage, isExplicitFailure, sleep as interruptibleSleep } from "./http.mjs"

const unwrap = (body) => body && typeof body === "object" && body.data && typeof body.data === "object" ? body.data : body
const moneyQuota = (value) => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) && n >= 0 ? usdToQuota(n) : null
}

function resolveAuth(credential) {
  const kind = credential?.kind || "bearer"
  if (kind !== "bearer") {
    return { error: makeResult("login_required", "NBAPI 只支持 Bearer 访问令牌，请保存登录后的 access token。", { retryable: false }) }
  }
  const value = String(credential?.value ?? credential?.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
  if (!value) return { error: makeResult("login_required", "缺少访问令牌，请保存 NBAPI 的 Bearer Token。", { retryable: false }) }
  return { authHeaders: { Authorization: `Bearer ${value}` } }
}

function userOf(profile) {
  const user = unwrap(profile)
  if (!user || typeof user !== "object") return null
  const id = [user.id, user.user_id, user.uid].find((value) => validId(value))
  if (!id) return null
  return {
    id: String(id),
    username: clean(user.username || user.display_name || user.email || "", 80),
    balance: user.balance,
  }
}

export async function checkin(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now, sleep = (ms) => interruptibleSleep(ms, signal), claims, claimKey, day } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const auth = resolveAuth(ctx.credential)
  if (auth.error) return auth.error

  const request = async (path, method = "GET", requestOptions = {}) => {
    const res = await transport.rawFetch(path, method, auth.authHeaders, requestOptions.body !== undefined ? JSON.stringify(requestOptions.body) : undefined, { onDispatch: requestOptions.onDispatch })
    return transport.classify(res, requestOptions)
  }

  const profileRes = await request("/api/v1/user/profile")
  if (profileRes.error) return profileRes.error
  const user = userOf(profileRes.data)
  if (!user) return makeResult("login_required", `未能验证当前账号，请更新 ${site.name} 凭据。`, { retryable: true })
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  if (expectedUserId && user.id !== expectedUserId) {
    return makeResult("account_changed", "站点返回的账号与保存的 User ID 不一致，已停止。", { retryable: false, account: { id: user.id, username: user.username } })
  }
  const serverAccount = { id: user.id, username: user.username || account.label || "" }
  const balanceBeforeQuota = moneyQuota(user.balance)
  const extra = { account: serverAccount, balanceBeforeQuota, balanceQuota: balanceBeforeQuota, usedQuota: null, balanceCheckedAt: now(), day }
  if (ctx.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", extra)

  const statusRes = await request("/api/v1/user/daily-checkin")
  if (statusRes.error) return { ...statusRes.error, ...extra }
  const status = unwrap(statusRes.data) || {}
  if (status.enabled === false || disabledMessage(statusRes.message || status.message)) return makeResult("disabled", "网站当前未开启签到功能。", extra)
  if (status.checked_in === true) {
    return makeResult("already", statusRes.message || "今日已签到。", {
      ...extra, serverCheckedIn: true, httpStatus: statusRes.httpStatus,
      rewardQuota: moneyQuota(status.reward ?? status.last_reward ?? status.reward_quota),
    })
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)
  const markPosted = () => claims.markPosted?.(claimKey)
  const sign = await request("/api/v1/user/daily-checkin/claim", "POST", { allowAlreadyConflict: true, onDispatch: markPosted })
  if (sign.disabled) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", extra) }
  if (sign.error) {
    const outcome = sign.error.outcome
    if (outcome === "cancelled" && sign.error.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return { ...sign.error, ...extra, posted: true, ambiguous: true, doNotRetry: true }
    }
    if (["cancelled", "login_required", "verification_required", "disabled"].includes(outcome)) claims.release(claimKey)
    else claims.finish(claimKey, "unknown", { outcome })
    return {
      ...sign.error, ...extra,
      posted: !["cancelled", "login_required", "verification_required"].includes(outcome),
      ambiguous: ["network_error", "server_error", "failure", "interface_changed"].includes(outcome),
    }
  }

  const payload = unwrap(sign.data) || {}
  const message = sign.message || payload.message || ""
  if (disabledMessage(message)) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", extra) }
  if (isExplicitFailure(sign.data)) {
    claims.finish(claimKey, "unknown", { outcome: "failure" })
    return makeResult("failure", message || "网站未确认签到成功，请稍后再试。", { ...extra, posted: true, retryable: true, ambiguous: true, httpStatus: sign.httpStatus })
  }
  const already = sign.alreadyClaimed || payload.claimed === false || alreadyMessage(message)
  const success = payload.claimed === true || (payload.claimed === undefined && payload.reward !== undefined)
  if (!success && !already) {
    claims.finish(claimKey, "unknown", { outcome: "failure" })
    return makeResult("failure", message || "网站未确认签到成功，请稍后再试。", { ...extra, posted: true, retryable: true, ambiguous: true, httpStatus: sign.httpStatus })
  }
  claims.finish(claimKey, "success", { outcome: already ? "already" : "success", day })
  const result = makeResult(already ? "already" : "success", message || (already ? "今日已签到。" : "签到成功。"), {
    ...extra, posted: true, serverCheckedIn: true, httpStatus: sign.httpStatus,
    rewardQuota: moneyQuota(payload.reward ?? payload.reward_quota),
  })
  result.balanceFresh = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = await request("/api/v1/user/profile")
    const next = refreshed.error ? null : userOf(refreshed.data)
    if (!next || next.id !== user.id) break
    result.balanceQuota = moneyQuota(next.balance)
    result.balanceCheckedAt = now()
    result.balanceFresh = true
    if (already || result.balanceQuota !== balanceBeforeQuota) break
  }
  return result
}

export async function readBalance(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const auth = resolveAuth(ctx.credential)
  if (auth.error) return { error: auth.error }
  const res = await transport.rawFetch("/api/v1/user/profile", "GET", auth.authHeaders)
  const classified = transport.classify(res)
  if (classified.error) return { error: classified.error }
  const user = userOf(classified.data)
  if (!user) return { error: makeResult("login_required", `未能验证当前账号，请更新 ${site.name} 凭据。`, { retryable: true }) }
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  if (expectedUserId && user.id !== expectedUserId) return { accountChanged: true, account: { id: user.id, username: user.username } }
  const value = moneyQuota(user.balance)
  if (value === null) return null
  return { value, field: "balance", account: { id: user.id, username: user.username || account.label || "" } }
}
