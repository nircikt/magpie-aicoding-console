// 协议族 A：New API（AnyRouter）。Bearer 访问令牌或 Cookie 会话。
// 流程：鉴权 → /api/user/self → /api/user/checkin?month= 只读确认 → POST 领取 → 最多 3 次额度复核。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, quota, alreadyMessage, disabledMessage, verificationMessage } from "./http.mjs"

async function resolveAuth(ctx, transport) {
  const { account, credential } = ctx
  const { rawFetch, classify } = transport
  const kind = credential?.kind || "bearer"
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  if (kind === "bearer") {
    const value = String(credential.value ?? credential.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
    if (!value) return { error: makeResult("login_required", "缺少访问令牌，请保存 Bearer Token。", { retryable: false }) }
    return { authHeaders: { Authorization: `Bearer ${value}` }, authMode: "bearer", expectedUserId }
  }
  if (kind === "cookie" || kind === "session") {
    const cookie = String(credential.value ?? credential.cookie ?? "").trim()
    if (!cookie) return { error: makeResult("login_required", "缺少 Cookie，请保存站点会话 Cookie。", { retryable: false }) }
    const raceDelays = [80, 200, 500]
    let res
    for (let attempt = 0; ; attempt++) {
      res = await rawFetch("/api/user/auth/refresh", "POST", { Cookie: cookie })
      if (!res.networkError && res.status === 409 && clean(res.code, 80) === "AUTH_REFRESH_RACE" && attempt < raceDelays.length) {
        await ctx.sleep(raceDelays[attempt])
        continue
      }
      break
    }
    if (res.aborted) return { error: makeResult("cancelled", "已取消。") }
    if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
    if (res.networkError) return { error: makeResult("network_error", res.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
    if (res.status === 404) {
      if (!expectedUserId) return { error: makeResult("login_required", "该站点使用旧版鉴权，需要同时保存 X-User-Id。", { retryable: false }) }
      return { authHeaders: { "New-Api-User": expectedUserId, Cookie: cookie }, authMode: "legacy", expectedUserId }
    }
    if (res.jsonValid && res.ok && res.data.success === true && typeof res.data.data?.access_token === "string" && res.data.data.access_token.length > 0) {
      const bundle = res.data.data
      return { authHeaders: { Authorization: `Bearer ${bundle.access_token}` }, authMode: "bearer", expectedUserId: validId(bundle.user?.id) ? String(bundle.user.id) : expectedUserId }
    }
    if (res.status === 401 || res.status === 409) {
      return { error: makeResult("login_required", "站点登录已失效，请更新 Cookie 后补签。", { httpStatus: res.status, retryable: true }) }
    }
    const classified = classify(res)
    if (classified.error) return { error: classified.error }
    return { error: makeResult("login_required", "未能通过 Cookie 换取访问令牌，请更新凭据。", { httpStatus: res.status, retryable: false }) }
  }
  return { error: makeResult("login_required", `不支持 ${kind} 凭据，请改用 Bearer Token 或 Cookie。`, { retryable: false }) }
}

export async function checkin(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), claims, claimKey, day } = ctx
  const transport = createTransport({ site, fetchImpl, signal })
  const { rawFetch, classify, resolveConfirmedDay } = transport
  const auth = await resolveAuth({ ...ctx, sleep }, transport)
  if (auth.error) return auth.error
  const { authHeaders, authMode, expectedUserId } = auth

  const request = async (path, method = "GET", requestOptions = {}) => {
    const res = await rawFetch(path, method, authHeaders, method === "POST" ? JSON.stringify(requestOptions.body ?? {}) : undefined)
    return classify(res, requestOptions)
  }

  const self = await request("/api/user/self")
  if (self.error) return self.error
  if (self.data.success !== true || !validId(self.data.data?.id)) {
    return makeResult("login_required", `未能验证当前账号，请更新 ${site.name} 凭据。`, { retryable: true })
  }
  const user = self.data.data
  const serverAccount = { id: String(user.id), username: clean(user.username || user.display_name || account.label || "", 80) }
  if (expectedUserId && serverAccount.id !== expectedUserId) {
    return makeResult("account_changed", "站点返回的账号与保存的 X-User-Id 不一致，已停止。", { retryable: false, account: serverAccount })
  }
  if (authMode === "legacy" && expectedUserId && serverAccount.id !== expectedUserId) {
    return makeResult("account_changed", "旧版鉴权账号不一致，已停止。", { retryable: false, account: serverAccount })
  }
  const baseline = {
    balanceBeforeQuota: quota(user.quota), usedBeforeQuota: quota(user.used_quota), balanceBeforeAt: now(),
  }
  const extra = { account: serverAccount, balanceQuota: baseline.balanceBeforeQuota, usedQuota: baseline.usedBeforeQuota, balanceCheckedAt: baseline.balanceBeforeAt, day }
  if (ctx.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", { ...extra, messageKey: "res.balanceRefreshed" })

  const today = day
  const statusRes = await request(`/api/user/checkin?month=${today.slice(0, 7)}`, "GET", { allowNotFound: true })
  if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
  if (statusRes.error) {
    if (disabledMessage(statusRes.error.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    return { ...statusRes.error, ...extra }
  }
  if (!statusRes.notFound && statusRes.data) {
    if (disabledMessage(statusRes.message) || statusRes.data.data?.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    if (statusRes.data.success === true && statusRes.data.data && typeof statusRes.data.data === "object") {
      const confirmedDay = resolveConfirmedDay(statusRes.serverDate, now()) || today
      const stats = statusRes.data.data.stats && typeof statusRes.data.data.stats === "object" ? statusRes.data.data.stats : statusRes.data.data
      const records = Array.isArray(stats?.records) ? stats.records : []
      const todayRecord = records.find((item) => item?.checkin_date === confirmedDay) ?? records.find((item) => item?.checkin_date === today)
      if (stats?.checked_in_today === true || Boolean(todayRecord)) {
        return makeResult("already", statusRes.message || "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, serverCheckedIn: true,
          rewardQuota: quota(todayRecord?.quota_awarded ?? stats?.quota_awarded),
        })
      }
    }
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)

  let sign = await request("/api/user/checkin", "POST", { allowNotFound: true, allowAlreadyConflict: true })
  if (sign.notFound) sign = await request("/api/user/sign_in", "POST", { allowAlreadyConflict: true })
  if (sign.disabled) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  if (sign.error) {
    const outcome = sign.error.outcome
    if (["cancelled", "login_required", "verification_required", "disabled"].includes(outcome)) claims.release(claimKey)
    else claims.finish(claimKey, "unknown", { outcome })
    return { ...sign.error, ...extra, posted: !["cancelled", "login_required", "verification_required"].includes(outcome), ambiguous: ["network_error", "server_error", "failure", "interface_changed"].includes(outcome) }
  }
  if (disabledMessage(sign.message)) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  const already = Boolean(sign.alreadyClaimed || alreadyMessage(sign.message) || sign.data?.data?.checked_in_today === true)
  if (sign.data?.success !== true && !already) {
    claims.finish(claimKey, "unknown", { outcome: "failure" })
    return makeResult("failure", sign.message || "网站未确认签到成功，请稍后再试。", {
      ...extra, ...baseline, posted: true, retryable: true, ambiguous: true, httpStatus: sign.httpStatus,
      ...(sign.message ? { serverMessage: sign.message } : {}),
    })
  }
  claims.finish(claimKey, "success", { outcome: already ? "already" : "success", day })
  const confirmedDay = resolveConfirmedDay(sign.serverDate, now()) || today
  const result = makeResult(already ? "already" : "success", sign.message || (already ? "今日已签到。" : "签到成功。"), {
    ...extra, ...baseline, posted: true, serverCheckedIn: true, day: confirmedDay, httpStatus: sign.httpStatus,
    rewardQuota: quota(sign.data?.data?.quota_awarded ?? sign.data?.data?.reward_quota),
  })
  result.balanceFresh = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = await request("/api/user/self")
    if (refreshed.error || refreshed.data.success !== true || String(refreshed.data.data?.id) !== serverAccount.id) break
    result.balanceQuota = quota(refreshed.data.data.quota)
    result.usedQuota = quota(refreshed.data.data.used_quota)
    result.balanceCheckedAt = now()
    result.balanceFresh = true
    const change = result.balanceQuota !== null && baseline.balanceBeforeQuota !== null ? result.balanceQuota - baseline.balanceBeforeQuota : null
    const creditChange = change !== null && result.usedQuota !== null && baseline.usedBeforeQuota !== null ? change + result.usedQuota - baseline.usedBeforeQuota : change
    if (creditChange > 0 || already) break
  }
  return result
}

export async function readBalance(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now } = ctx
  const transport = createTransport({ site, fetchImpl, signal })
  const auth = await resolveAuth({ ...ctx, sleep: ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))) }, transport)
  if (auth.error) return null
  const res = await transport.rawFetch("/api/user/self", "GET", auth.authHeaders)
  const classified = transport.classify(res)
  if (classified.error || classified.data?.success !== true || !validId(classified.data.data?.id)) return null
  const value = quota(classified.data.data.quota)
  if (value === null) return null
  return { value, field: "quota", usedQuota: quota(classified.data.data.used_quota), account: { id: String(classified.data.data.id), username: clean(classified.data.data.username || classified.data.data.display_name || account.label || "", 80) } }
}
