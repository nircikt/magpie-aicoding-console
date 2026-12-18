// 协议族 B：Sub2API 五个变体（custom / user / check-in / redeem / perks）。
// 凭据：refresh_token（自动换取并写回轮换后的 access_token/refresh_token）或直接提供的 access token。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, usdToQuota, alreadyMessage, disabledMessage, isSuccessBody, isExplicitFailure, sleep as interruptibleSleep } from "./http.mjs"

const PROTOCOLS = new Set(["sub2api-custom-checkin", "sub2api-user-checkin", "sub2api-check-in", "sub2api-redeem-checkin", "sub2api-perks-checkin"])

// P1-2: 按 account.id 的进程内单飞刷新。并发调用共用同一次 refresh POST，避免打死一次性 refresh token。
const refreshFlights = new Map()
export function resetSub2RefreshFlights() { refreshFlights.clear() }
function singleFlightRefresh(accountId, run) {
  if (!accountId) return run()
  const existing = refreshFlights.get(accountId)
  if (existing) return existing
  const promise = Promise.resolve().then(run).finally(() => { refreshFlights.delete(accountId) })
  refreshFlights.set(accountId, promise)
  return promise
}

function createSub2Session(ctx, transport) {
  const { site, credential, fetchImpl, signal, now = Date.now, sleep = (ms) => interruptibleSleep(ms, signal) } = ctx
  const { rawFetch, classify } = transport
  const kind = credential?.kind || "bearer"
  let accessToken = ""
  let refreshToken = ""
  let expiresAt = NaN
  if (kind === "bearer") {
    accessToken = String(credential.value ?? credential.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
  } else if (kind === "refresh") {
    refreshToken = String(credential.refreshToken ?? credential.value ?? "").trim()
    accessToken = String(credential.accessToken ?? "").trim()
    expiresAt = Number(credential.expiresAt)
  } else {
    return { error: makeResult("login_required", `不支持 ${kind} 凭据，请改用 Refresh Token 或 Access Token。`, { retryable: false }) }
  }
  async function refresh() {
    const accountId = ctx.localAccountId ?? ctx.account?.id
    const outcome = await singleFlightRefresh(accountId, async () => {
      // 拿锁后重读最新凭据；若已被他人轮换出可用新票，直接复用，绝不再用旧 RT 重复刷新。
      const latest = typeof ctx.getCredential === "function" ? await ctx.getCredential(accountId) : null
      if (latest && (latest.kind === "refresh" || latest.refreshToken)) {
        const latestRT = String(latest.refreshToken ?? latest.value ?? "").trim()
        const latestAT = String(latest.accessToken ?? "").trim()
        const latestExp = Number(latest.expiresAt)
        if (latestRT && latestRT !== refreshToken && latestAT && (!Number.isFinite(latestExp) || latestExp <= 0 || latestExp > now() + 30_000)) {
          return { ok: true, accessToken: latestAT, refreshToken: latestRT, expiresAt: Number.isFinite(latestExp) ? latestExp : NaN, adopted: true }
        }
      }
      if (!refreshToken) return { error: makeResult("login_required", `${site.name} 登录已失效，请更新 Refresh Token 后补签。`, { retryable: true }) }
      const usedRefreshToken = refreshToken
      const res = await rawFetch("/api/v1/auth/refresh", "POST", {}, JSON.stringify({ refresh_token: usedRefreshToken }))
      if (res.aborted) return { error: makeResult("cancelled", "已取消。", { posted: res.posted === true, ambiguous: res.posted === true, doNotRetry: res.posted === true }) }
      if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
      if (res.redirectError) return { error: classify(res).error }
      if (res.networkError) return { error: makeResult("network_error", res.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
      if (res.jsonValid && res.ok && isSuccessBody(res.data) && typeof res.data.data?.access_token === "string" && res.data.data.access_token.length > 0) {
        const payload = res.data.data
        const nextAccessToken = payload.access_token
        const nextRefreshToken = typeof payload.refresh_token === "string" && payload.refresh_token ? payload.refresh_token : usedRefreshToken
        const nextExpiresAt = typeof payload.expires_in === "number" && payload.expires_in > 0 ? now() + payload.expires_in * 1000 : NaN
        // 写回前比较代际：当前存储的 RT 已不等于本次使用的旧 RT，说明已被他人轮换，绝不用旧快照覆盖。
        const current = typeof ctx.getCredential === "function" ? await ctx.getCredential(accountId) : null
        const currentRT = current ? String(current.refreshToken ?? current.value ?? "").trim() : usedRefreshToken
        const stale = Boolean(currentRT && currentRT !== usedRefreshToken)
        if (!stale) {
          try { ctx.onCredential?.({ kind: "refresh", refreshToken: nextRefreshToken, accessToken: nextAccessToken, expiresAt: Number.isFinite(nextExpiresAt) ? nextExpiresAt : undefined }) } catch {}
        }
        return { ok: true, accessToken: nextAccessToken, refreshToken: nextRefreshToken, expiresAt: nextExpiresAt, persisted: !stale }
      }
      const classified = classify(res)
      if (classified.error) return classified
      return { error: makeResult("login_required", `${site.name} 登录已失效，请更新凭据后补签。`, { httpStatus: res.status, retryable: true }) }
    })
    if (outcome && outcome.ok) {
      accessToken = outcome.accessToken
      refreshToken = outcome.refreshToken
      expiresAt = outcome.expiresAt
      return { ok: true }
    }
    return outcome && outcome.error ? outcome : { error: makeResult("login_required", `${site.name} 登录已失效，请更新凭据后补签。`, { retryable: true }) }
  }
  async function request(path, method = "GET", requestOptions = {}) {
    const body = method === "POST" ? JSON.stringify(requestOptions.body ?? {}) : undefined
    const uiHeaders = site.protocol === "sub2api-redeem-checkin" || (site.protocol === "sub2api-perks-checkin" && path.startsWith("/api/v1/"))
      ? { "X-User-UI-Request": "1" } : {}
    let res = await rawFetch(path, method, { Authorization: `Bearer ${accessToken}`, ...uiHeaders }, body, { onDispatch: requestOptions.onDispatch })
    if (!res.aborted && !res.blocked && !res.networkError && !res.redirectError && (res.status === 401 || (res.jsonValid && res.code === 401))) {
      const refreshed = await refresh()
      if (refreshed.ok) {
        res = await rawFetch(path, method, { Authorization: `Bearer ${accessToken}`, ...uiHeaders }, body, { onDispatch: requestOptions.onDispatch })
      } else if (refreshed.error) {
        return refreshed
      }
    }
    return classify(res, requestOptions)
  }
  async function ensure() {
    if (!accessToken && refreshToken) {
      const refreshed = await refresh()
      if (refreshed.error) return refreshed
    } else if (accessToken && Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now() + 30_000 && refreshToken) {
      const refreshed = await refresh()
      if (refreshed.error && !accessToken) return refreshed
    }
    if (!accessToken) return { error: makeResult("login_required", `缺少 ${site.name} 访问令牌，请保存 Refresh Token 或 Access Token。`, { retryable: false }) }
    return { ok: true }
  }
  return { request, ensure, sleep }
}

export async function checkin(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now, claims, claimKey, day } = ctx
  if (!PROTOCOLS.has(site.protocol)) return makeResult("interface_changed", "未知的 Sub2API 变体。", { doNotRetry: true })
  const transport = createTransport({ site, fetchImpl, signal, now })
  const session = createSub2Session(ctx, transport)
  if (session.error) return session.error
  const ready = await session.ensure()
  if (ready.error) return ready.error
  const { request, sleep } = session

  const me = await request("/api/v1/auth/me?timezone=Asia%2FShanghai")
  if (me.error) return me.error
  if (!isSuccessBody(me.data) || !validId(me.data.data?.id)) {
    return makeResult("login_required", `未能验证 ${site.name} 当前账号，请更新凭据。`, { retryable: true })
  }
  const meUser = me.data.data
  const emailPrefix = typeof meUser.email === "string" && meUser.email.includes("@") ? meUser.email.split("@")[0] : ""
  const serverAccount = { id: String(meUser.id), username: clean(meUser.username || meUser.display_name || meUser.nickname || emailPrefix || account.label || "", 80) }
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  if (expectedUserId && serverAccount.id !== expectedUserId) {
    return makeResult("account_changed", "站点返回的账号与保存的 User ID 不一致，已停止。", { retryable: false, account: serverAccount })
  }
  const baseline = { balanceBeforeQuota: usdToQuota(meUser.balance), usedBeforeQuota: null, balanceBeforeAt: now() }
  const extra = { account: serverAccount, balanceQuota: baseline.balanceBeforeQuota, usedQuota: null, balanceCheckedAt: baseline.balanceBeforeAt, day }
  // P1-11: probe 在 claim 之前返回，只做只读 me，绝不发领取 POST。
  if (ctx.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", { ...extra })

  const currentPeriod = day
  let confirmedDay = currentPeriod
  let plannedRewardQuota = null
  let claimPath = "/api/checkin"
  const statusFailure = (statusRes) => {
    if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    if (statusRes.error) return { ...statusRes.error, ...extra }
    return null
  }

  if (site.protocol === "sub2api-custom-checkin") {
    const statusRes = await request("/api/checkin/status", "GET")
    const early = statusFailure(statusRes); if (early) return early
    if (!isSuccessBody(statusRes.data) || !statusRes.data.data || typeof statusRes.data.data !== "object") {
      if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
      return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", { ...extra, retryable: true, ...(statusRes.message ? { serverMessage: statusRes.message } : {}) })
    }
    const st = statusRes.data.data
    if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    confirmedDay = /^\d{4}-\d{2}-\d{2}$/.test(st.period_key) ? st.period_key : (transport.resolveConfirmedDay(statusRes.serverDate, now()) || currentPeriod)
    const historyItem = Array.isArray(st.history) ? st.history.find((item) => item?.date === confirmedDay) : null
    plannedRewardQuota = usdToQuota(historyItem?.amount ?? st.amount)
    if (st.checked_in === true) {
      return makeResult("already", statusRes.message && statusRes.message !== "success" ? statusRes.message : "今日已签到。", {
        ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, rewardQuota: plannedRewardQuota, serverCheckedIn: true,
      })
    }
    if (st.can_checkin === false) return makeResult("disabled", "当前不在可签到状态。", { ...extra })
    claimPath = "/api/checkin"
  } else if (site.protocol === "sub2api-check-in") {
    const statusRes = await request("/api/v1/check-in/status?timezone=Asia%2FShanghai", "GET")
    const early = statusFailure(statusRes); if (early) return early
    if (!isSuccessBody(statusRes.data) || !statusRes.data.data || typeof statusRes.data.data !== "object") {
      if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
      return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", { ...extra, retryable: true, ...(statusRes.message ? { serverMessage: statusRes.message } : {}) })
    }
    const st = statusRes.data.data
    if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    confirmedDay = /^\d{4}-\d{2}-\d{2}$/.test(st.check_in_date) ? st.check_in_date : (transport.resolveConfirmedDay(statusRes.serverDate, now()) || currentPeriod)
    plannedRewardQuota = usdToQuota(st.today_reward ?? st.amount)
    if (st.checked_in_today === true) {
      return makeResult("already", "今日已签到。", { ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, rewardQuota: plannedRewardQuota, serverCheckedIn: true })
    }
    claimPath = "/api/v1/check-in"
  } else if (site.protocol === "sub2api-redeem-checkin") {
    const statusRes = await request(`/api/v1/redeem/checkin?month=${currentPeriod.slice(0, 7)}&page=1&page_size=20&timezone=Asia%2FShanghai`, "GET")
    const early = statusFailure(statusRes); if (early) return early
    if (!isSuccessBody(statusRes.data) || !statusRes.data.data || typeof statusRes.data.data !== "object") {
      if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
      return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", { ...extra, retryable: true, ...(statusRes.message ? { serverMessage: statusRes.message } : {}) })
    }
    const st = statusRes.data.data
    if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    confirmedDay = /^\d{4}-\d{2}-\d{2}$/.test(st.date) ? st.date : (transport.resolveConfirmedDay(statusRes.serverDate, now()) || currentPeriod)
    const historyItems = Array.isArray(st.history?.items) ? st.history.items : []
    const todayHistory = historyItems.find((item) => item?.date === confirmedDay)
    plannedRewardQuota = usdToQuota(todayHistory?.reward ?? st.reward)
    if (st.checked_in === true) {
      return makeResult("already", "今日已签到。", { ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, rewardQuota: plannedRewardQuota, serverCheckedIn: true })
    }
    claimPath = "/api/v1/redeem/checkin"
  } else if (site.protocol === "sub2api-perks-checkin") {
    const statusRes = await request("/perks/api/status", "GET")
    const early = statusFailure(statusRes); if (early) return early
    const st = statusRes.data?.checkin
    if (!st || typeof st !== "object") {
      if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
      return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", { ...extra, retryable: true, ...(statusRes.message ? { serverMessage: statusRes.message } : {}) })
    }
    if (statusRes.data?.user?.banned === true) return makeResult("disabled", "当前不在可签到状态。", { ...extra })
    const rawToday = typeof st.today === "string" ? st.today.trim() : ""
    confirmedDay = /^\d{4}-\d{2}-\d{2}$/.test(rawToday) ? rawToday
      : /^\d{8}$/.test(rawToday) ? `${rawToday.slice(0, 4)}-${rawToday.slice(4, 6)}-${rawToday.slice(6, 8)}`
        : (transport.resolveConfirmedDay(statusRes.serverDate, now()) || currentPeriod)
    plannedRewardQuota = usdToQuota(st.amount)
    if (st.done === true) {
      return makeResult("already", "今日已签到。", { ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, rewardQuota: plannedRewardQuota, serverCheckedIn: true })
    }
    claimPath = "/perks/api/checkin"
  } else {
    const statusRes = await request("/api/v1/user/checkin?timezone=Asia%2FShanghai", "GET")
    const early = statusFailure(statusRes); if (early) return early
    if (!isSuccessBody(statusRes.data) || !statusRes.data.data || typeof statusRes.data.data !== "object") {
      if (disabledMessage(statusRes.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
      return makeResult("failure", statusRes.message || "无法读取签到状态，稍后重试。", { ...extra, retryable: true, ...(statusRes.message ? { serverMessage: statusRes.message } : {}) })
    }
    const st = statusRes.data.data
    if (st.enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    confirmedDay = /^\d{4}-\d{2}-\d{2}$/.test(st.today) ? st.today : (transport.resolveConfirmedDay(statusRes.serverDate, now()) || currentPeriod)
    plannedRewardQuota = usdToQuota(st.amount)
    if (st.claimed_today === true) {
      return makeResult("already", "今日已签到。", { ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, rewardQuota: plannedRewardQuota, serverCheckedIn: true })
    }
    claimPath = "/api/v1/user/checkin"
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)

  const markPosted = () => claims.markPosted?.(claimKey)
  const sign = await request(claimPath, "POST", { allowAlreadyConflict: true, onDispatch: markPosted })
  if (sign.disabled) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  if (sign.error) {
    const outcome = sign.error.outcome
    // P1-3: 已派发后的取消收口为 unknown + doNotRetry，只有未派发才 release。
    if (outcome === "cancelled" && sign.error.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return { ...sign.error, ...extra, ...baseline, posted: true, ambiguous: true, doNotRetry: true }
    }
    if (["cancelled", "login_required", "verification_required", "disabled"].includes(outcome)) claims.release(claimKey)
    else claims.finish(claimKey, "unknown", { outcome })
    return { ...sign.error, ...extra, ...(outcome === "cancelled" ? {} : baseline), posted: !["cancelled", "login_required", "verification_required"].includes(outcome), ambiguous: ["network_error", "server_error", "failure", "interface_changed"].includes(outcome) }
  }
  const isPerksProtocol = site.protocol === "sub2api-perks-checkin"
  // P0-7: 先排除明确失败体，再判 already。
  const already = !isExplicitFailure(sign.data) && Boolean(sign.alreadyClaimed || sign.data?.data?.already_checked_in === true || (isPerksProtocol && sign.data?.already === true) || alreadyMessage(sign.message))
  const perksSucceeded = isPerksProtocol && !sign.data?.error && (typeof sign.data?.amount === "number" || typeof sign.data?.streak === "number" || sign.data?.capped === true)
  if (!already && (isPerksProtocol ? !perksSucceeded : !isSuccessBody(sign.data))) {
    if (disabledMessage(sign.message)) { claims.release(claimKey); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
    claims.finish(claimKey, "unknown", { outcome: "failure" })
    return makeResult("failure", sign.message || "网站未确认签到成功，请稍后再试。", { ...extra, ...baseline, posted: true, retryable: true, ambiguous: true, ...(sign.message ? { serverMessage: sign.message } : {}) })
  }
  claims.finish(claimKey, "success", { outcome: already ? "already" : "success", day: confirmedDay })
  const koiBonus = sign.data?.data?.koi_win?.won && typeof sign.data.data.koi_win.amount === "number" ? sign.data.data.koi_win.amount : 0
  const rewardUsd = isPerksProtocol
    ? (typeof sign.data?.amount === "number" ? sign.data.amount : undefined)
    : typeof sign.data?.data?.reward_amount === "number" ? sign.data.data.reward_amount + koiBonus
      : typeof sign.data?.data?.reward === "number" ? sign.data.data.reward : sign.data?.data?.amount
  const cappedZero = Boolean(!already && isPerksProtocol && sign.data?.capped === true && !(rewardUsd > 0))
  // P1-8: capped 且实际 0 奖励时 rewardQuota 为 0，绝不拿计划奖励顶替。
  const rewardQuota = cappedZero ? 0 : (usdToQuota(rewardUsd) ?? plannedRewardQuota)
  const result = makeResult(already ? "already" : "success", already ? (sign.message && sign.message !== "success" ? sign.message : "今日已签到。") : "签到成功。", {
    ...extra, ...(cappedZero ? {} : baseline), posted: !cappedZero, serverCheckedIn: true, day: confirmedDay, httpStatus: sign.httpStatus, rewardQuota,
  })
  result.balanceFresh = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = await request("/api/v1/auth/me?timezone=Asia%2FShanghai")
    if (refreshed.error || !isSuccessBody(refreshed.data) || String(refreshed.data.data?.id) !== serverAccount.id) break
    result.balanceQuota = usdToQuota(refreshed.data.data.balance)
    result.balanceCheckedAt = now()
    result.balanceFresh = true
    const change = result.balanceQuota !== null && baseline.balanceBeforeQuota !== null ? result.balanceQuota - baseline.balanceBeforeQuota : null
    if ((change !== null && change > 0) || already || cappedZero) break
  }
  return result
}

export async function readBalance(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const session = createSub2Session({ ...ctx, now }, transport)
  if (session.error) return { error: session.error }
  const ready = await session.ensure()
  // P1-20: 刷新/传输错误显式上抛，不再统一吞成 null。
  if (ready.error) return { error: ready.error }
  const me = await session.request("/api/v1/auth/me?timezone=Asia%2FShanghai")
  if (me.error) return { error: me.error }
  if (!isSuccessBody(me.data) || !validId(me.data.data?.id)) {
    return { error: makeResult("login_required", `未能验证 ${site.name} 当前账号，请更新凭据。`, { retryable: true }) }
  }
  // P1-4: 复用 checkin 的账号归属判定，不匹配返回 accountChanged 标记。
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  const u = me.data.data
  const serverId = String(u.id)
  const serverAccount = { id: serverId, username: clean(u.username || u.display_name || u.nickname || account.label || "", 80) }
  if (expectedUserId && serverId !== expectedUserId) return { accountChanged: true, account: serverAccount }
  const value = usdToQuota(u.balance)
  if (value === null) return null
  return { value, field: "balance", usedQuota: null, account: serverAccount }
}