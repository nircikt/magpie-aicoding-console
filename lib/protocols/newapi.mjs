// 协议族 A：New API。Bearer 访问令牌或 Cookie 会话。
// 流程：鉴权 → /api/user/self → /api/user/checkin?month= 只读确认 → POST 领取 → 最多 3 次额度复核。
import { createHash } from "node:crypto"
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, quota, alreadyMessage, disabledMessage, verificationMessage, isSuccessBody, isExplicitFailure, sleep as interruptibleSleep } from "./http.mjs"

// P2: cookie 模式进程内换票缓存，避免每次 checkin/probe/balance 都重新 POST auth/refresh。
// 键含 origin 与 cookie 哈希，绝不跨账号串票；保守 TTL，提前 60s 失效。
const cookieTokenCache = new Map()
const COOKIE_TOKEN_TTL_MS = 5 * 60_000
export function resetNewapiCookieCache() { cookieTokenCache.clear() }

async function resolveAuth(ctx, transport) {
  const { account, credential } = ctx
  const now = ctx.now ?? Date.now
  const { rawFetch, classify, acceptCookies } = transport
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
    const cacheKey = `${ctx.site?.origin ?? ""}|${createHash("sha256").update(cookie).digest("hex")}`
    const cached = cookieTokenCache.get(cacheKey)
    if (cached && cached.expiresAt > now() + 60_000) {
      return { authHeaders: { Authorization: `Bearer ${cached.accessToken}` }, authMode: "bearer", expectedUserId: cached.userId ?? expectedUserId }
    }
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
    if (res.aborted) return { error: makeResult("cancelled", "已取消。", { posted: res.posted === true, ambiguous: res.posted === true, doNotRetry: res.posted === true }) }
    if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
    if (res.redirectError) return { error: classify(res).error }
    if (res.networkError) return { error: makeResult("network_error", res.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
    if (res.status === 404) {
      if (!expectedUserId) return { error: makeResult("login_required", "该站点使用旧版鉴权，需要同时保存 X-User-Id。", { retryable: false }) }
      return { authHeaders: { "New-Api-User": expectedUserId, Cookie: cookie }, authMode: "legacy", expectedUserId }
    }
    if (res.jsonValid && res.ok && isSuccessBody(res.data) && typeof res.data.data?.access_token === "string" && res.data.data.access_token.length > 0) {
      const bundle = res.data.data
      const userId = validId(bundle.user?.id) ? String(bundle.user.id) : expectedUserId
      cookieTokenCache.set(cacheKey, { accessToken: bundle.access_token, userId, expiresAt: now() + COOKIE_TOKEN_TTL_MS })
      // 吸收本次换票返回的会话 Cookie，供同一操作后续请求使用。
      acceptCookies(res)
      return { authHeaders: { Authorization: `Bearer ${bundle.access_token}` }, authMode: "bearer", expectedUserId: userId }
    }
    if (res.status === 401 || res.status === 409) {
      cookieTokenCache.delete(cacheKey)
      return { error: makeResult("login_required", "站点登录已失效，请更新 Cookie 后补签。", { httpStatus: res.status, retryable: true }) }
    }
    const classified = classify(res)
    if (classified.error) { cookieTokenCache.delete(cacheKey); return { error: classified.error } }
    return { error: makeResult("login_required", "未能通过 Cookie 换取访问令牌，请更新凭据。", { httpStatus: res.status, retryable: false }) }
  }
  return { error: makeResult("login_required", `不支持 ${kind} 凭据，请改用 Bearer Token 或 Cookie。`, { retryable: false }) }
}

export async function checkin(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now, sleep = (ms) => interruptibleSleep(ms, signal), claims, claimKey, day } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const { rawFetch, classify, resolveConfirmedDay } = transport
  const auth = await resolveAuth({ ...ctx, sleep }, transport)
  if (auth.error) return auth.error
  const { authHeaders, authMode, expectedUserId } = auth

  const request = async (path, method = "GET", requestOptions = {}) => {
    const res = await rawFetch(path, method, authHeaders, method === "POST" ? JSON.stringify(requestOptions.body ?? {}) : undefined, { onDispatch: requestOptions.onDispatch })
    return classify(res, requestOptions)
  }

  const self = await request("/api/user/self")
  if (self.error) return self.error
  if (!isSuccessBody(self.data) || !validId(self.data.data?.id)) {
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
  // P1-11: probe 在 claim 之前返回，只做只读 self，绝不发领取 POST。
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
    if (isSuccessBody(statusRes.data) && statusRes.data.data && typeof statusRes.data.data === "object") {
      const confirmedDay = resolveConfirmedDay(statusRes.serverDate, now()) || today
      const stats = statusRes.data.data.stats && typeof statusRes.data.data.stats === "object" ? statusRes.data.data.stats : statusRes.data.data
      const records = Array.isArray(stats?.records) ? stats.records : []
      // P2: 只按确认日匹配记录；不再兜底匹配本地 today，避免时钟落后时产生假 already。
      const todayRecord = records.find((item) => item?.checkin_date === confirmedDay)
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

  const markPosted = () => claims.markPosted?.(claimKey)
  let sign = await request("/api/user/checkin", "POST", { allowNotFound: true, allowAlreadyConflict: true, onDispatch: markPosted })
  if (sign.notFound) sign = await request("/api/user/sign_in", "POST", { allowAlreadyConflict: true, onDispatch: markPosted })
  if (sign.disabled) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  if (sign.error) {
    const outcome = sign.error.outcome
    // P1-3: 已派发后的取消收口为 unknown + doNotRetry，只有未派发才 release。
    if (outcome === "cancelled" && sign.error.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return { ...sign.error, ...extra, posted: true, ambiguous: true, doNotRetry: true }
    }
    if (["cancelled", "login_required", "verification_required", "disabled"].includes(outcome)) claims.release(claimKey)
    else claims.finish(claimKey, "unknown", { outcome })
    return { ...sign.error, ...extra, posted: !["cancelled", "login_required", "verification_required"].includes(outcome), ambiguous: ["network_error", "server_error", "failure", "interface_changed"].includes(outcome) }
  }
  if (disabledMessage(sign.message)) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  // P0-7: 先排除明确失败体，再判 already。
  const already = !isExplicitFailure(sign.data) && Boolean(sign.alreadyClaimed || alreadyMessage(sign.message) || sign.data?.data?.checked_in_today === true)
  if (!isSuccessBody(sign.data) && !already) {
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
    if (refreshed.error || !isSuccessBody(refreshed.data) || String(refreshed.data.data?.id) !== serverAccount.id) break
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
  const transport = createTransport({ site, fetchImpl, signal, now })
  const auth = await resolveAuth({ ...ctx, now, sleep: ctx.sleep ?? ((ms) => interruptibleSleep(ms, signal)) }, transport)
  // P1-20: 鉴权/传输错误显式上抛，不再统一吞成 null。
  if (auth.error) return { error: auth.error }
  const res = await transport.rawFetch("/api/user/self", "GET", auth.authHeaders)
  const classified = transport.classify(res)
  if (classified.error) return { error: classified.error }
  if (!isSuccessBody(classified.data) || !validId(classified.data.data?.id)) {
    return { error: makeResult("login_required", `未能验证当前账号，请更新 ${site.name} 凭据。`, { retryable: true }) }
  }
  // P1-4: 复用 checkin 的账号归属判定，不匹配返回 accountChanged 标记。
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  const serverId = String(classified.data.data.id)
  const serverAccount = { id: serverId, username: clean(classified.data.data.username || classified.data.data.display_name || account.label || "", 80) }
  if (expectedUserId && serverId !== expectedUserId) return { accountChanged: true, account: serverAccount }
  const value = quota(classified.data.data.quota)
  if (value === null) return null
  return { value, field: "quota", usedQuota: quota(classified.data.data.used_quota), account: serverAccount }
}