// 协议族：Sean AI（free.supxh.xin）。Cookie 会话；GET /api/auth/me 读身份与签到态，
// POST /api/user/signin 领取每日额度。响应为 { success, message, data }，与 New API/Sub2API 不同。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, quota, alreadyMessage, isSuccessBody, isExplicitFailure } from "./http.mjs"

function cookieHeaders(ctx) {
  const credential = ctx.credential ?? {}
  const kind = credential.kind || "cookie"
  if (kind !== "cookie" && kind !== "session") {
    return { error: makeResult("login_required", `不支持 ${kind} 凭据，请保存 ${ctx.site.name} 的会话 Cookie。`, { retryable: false }) }
  }
  const cookie = String(credential.value ?? credential.cookie ?? "").trim()
  if (!cookie) {
    return { error: makeResult("login_required", `缺少 ${ctx.site.name} 会话 Cookie，请更新凭据。`, { retryable: false }) }
  }
  return { headers: { Cookie: cookie }, cookie }
}

function signedInToday(user, message) {
  if (user?.hasSignedInToday === true || user?.signedInToday === true || user?.checkedInToday === true) return true
  return alreadyMessage(message)
}

function accountOf(user, account) {
  const id = user?.id ?? user?.userId ?? user?.uid
  return {
    id: id === undefined || id === null || id === "" ? "" : String(id),
    username: clean(user?.username || user?.nickname || user?.email || account.label || "", 80),
  }
}

async function readMe(ctx, transport, headers) {
  const res = await transport.rawFetch("/api/auth/me", "GET", headers)
  const classified = transport.classify(res)
  if (classified.error) return { error: classified.error }
  // 未登录响应形如 { success:false, message:"未登录" }，classify 不一定能识别，显式兜底。
  if (!isSuccessBody(res.data) || isExplicitFailure(res.data) || !res.data?.data || typeof res.data.data !== "object") {
    return { error: makeResult("login_required", `${ctx.site.name} 登录已失效，请更新 Cookie 后补签。`, { httpStatus: res.status, retryable: true }) }
  }
  return { user: res.data.data, message: res.message || "", httpStatus: res.status, serverDate: res.serverDate }
}

export async function checkin(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now, claims, claimKey, day } = ctx
  const auth = cookieHeaders(ctx)
  if (auth.error) return auth.error
  const transport = createTransport({ site, fetchImpl, signal, now })

  const me = await readMe(ctx, transport, auth.headers)
  if (me.error) return me.error
  const serverAccount = accountOf(me.user, account)
  const expectedUserId = account.metadata?.userId ? String(account.metadata.userId) : null
  if (expectedUserId && serverAccount.id && serverAccount.id !== expectedUserId) {
    return makeResult("account_changed", "站点返回的账号与保存的 User ID 不一致，已停止。", { retryable: false, account: serverAccount })
  }
  const extra = {
    account: serverAccount, day,
    balanceQuota: quota(me.user.quota ?? me.user.credit ?? me.user.balance),
    usedQuota: quota(me.user.usedQuota ?? me.user.used_quota),
    balanceCheckedAt: now(),
  }
  if (ctx.operation === "probe") {
    return makeResult("ready", "已刷新当前账号的额度。", { ...extra, balanceFresh: true, posted: false })
  }
  if (signedInToday(me.user, me.message)) {
    return makeResult("already", "今日已签到。", { ...extra, posted: false, serverCheckedIn: true })
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)
  const markPosted = () => claims.markPosted?.(claimKey)
  const res = await transport.rawFetch("/api/user/signin", "POST", auth.headers, "{}", { onDispatch: markPosted })
  const classified = transport.classify(res, { allowAlreadyConflict: true })
  if (classified.alreadyClaimed) {
    claims.finish?.(claimKey, "success", { outcome: "already", day })
    return makeResult("already", classified.message || "今日已签到。", { ...extra, posted: true, serverCheckedIn: true, httpStatus: classified.httpStatus })
  }
  if (classified.error) {
    const outcome = classified.error.outcome
    if (outcome === "cancelled" && classified.error.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return { ...classified.error, ...extra, posted: true, ambiguous: true, doNotRetry: true }
    }
    if (["cancelled", "login_required", "verification_required", "disabled"].includes(outcome)) claims.release(claimKey)
    else claims.finish(claimKey, "unknown", { outcome })
    return { ...classified.error, ...extra, posted: outcome !== "cancelled" && outcome !== "login_required" && outcome !== "verification_required" }
  }
  if (!isSuccessBody(res.data) || isExplicitFailure(res.data)) {
    claims.finish(claimKey, "unknown", { outcome: "failure" })
    return makeResult("failure", res.message || "网站未确认签到成功，请稍后再试。", {
      ...extra, posted: true, retryable: true, ambiguous: true, httpStatus: res.status,
      ...(res.message ? { serverMessage: res.message } : {}),
    })
  }
  claims.finish(claimKey, "success", { outcome: "success", day })
  const bonus = res.data.data?.bonus
  // 领取后回读一次额度；失败不掩盖已确认的签到成功。
  let result = makeResult("success", res.message || (typeof bonus === "number" ? `签到成功，获得 +${bonus} 额度。` : "签到成功。"), {
    ...extra, posted: true, serverCheckedIn: true, httpStatus: res.status,
    ...(typeof bonus === "number" ? { rewardQuota: bonus } : {}),
  })
  const fresh = await readMe(ctx, transport, auth.headers)
  if (!fresh.error) {
    result.balanceQuota = quota(fresh.user.quota ?? fresh.user.credit ?? fresh.user.balance)
    result.usedQuota = quota(fresh.user.usedQuota ?? fresh.user.used_quota)
    result.balanceCheckedAt = now()
    result.balanceFresh = true
  }
  return result
}

export async function readBalance(ctx) {
  const auth = cookieHeaders(ctx)
  if (auth.error) return { error: auth.error }
  const transport = createTransport({ site: ctx.site, fetchImpl: ctx.fetchImpl, signal: ctx.signal, now: ctx.now ?? Date.now })
  const me = await readMe(ctx, transport, auth.headers)
  if (me.error) return { error: me.error }
  const value = quota(me.user.quota ?? me.user.credit ?? me.user.balance)
  if (value === null) return null
  const serverAccount = accountOf(me.user, ctx.account)
  const expectedUserId = ctx.account?.metadata?.userId ? String(ctx.account.metadata.userId) : null
  if (expectedUserId && serverAccount.id && serverAccount.id !== expectedUserId) return { accountChanged: true, account: serverAccount }
  return { value, field: "quota", account: serverAccount }
}
