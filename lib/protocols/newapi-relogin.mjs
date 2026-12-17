// 协议族 C：New API 重登型（AgentRouter）。先探测 /api/status 的 Turnstile，开启时绝不登出/登录。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, quota, usdToQuota, verificationMessage, isWrongCredentialsMessage } from "./http.mjs"
import { readBalance as newapiReadBalance } from "./newapi.mjs"

function parseLogReward(content) {
  const match = String(content || "").match(/[$＄]\s*(\d+(?:\.\d+)?)/)
  return match ? usdToQuota(Number(match[1])) : null
}

export async function checkin(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), claims, claimKey, day } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const { rawFetch, classify, resolveConfirmedDay, acceptCookies } = transport
  const username = String(credential?.username ?? "").trim()
  const password = String(credential?.password ?? "")
  if ((credential?.kind || "") !== "userPassword" || !username || !password) {
    return makeResult("login_required", `请先保存 ${site.name} 的邮箱与密码（重登凭据）。`, { retryable: false })
  }

  const statusCheck = classify(await rawFetch("/api/status", "GET"))
  if (statusCheck.error) return statusCheck.error
  if (statusCheck.data?.data?.turnstile_check === true) {
    return makeResult("verification_required", `${site.name} 已开启 Turnstile 验证，请打开网站手动退出重登。`, { retryable: true })
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)

  const loginRaw = await rawFetch("/api/user/login?turnstile=", "POST", {}, JSON.stringify({ username, password }))
  if (loginRaw.aborted) { claims.release(claimKey); return makeResult("cancelled", "已取消。") }
  if (loginRaw.networkError) { claims.release(claimKey); return makeResult("network_error", loginRaw.timedOut ? "重新登录超时，稍后自动重试。" : "重新登录时网络连接失败，稍后自动重试。", { retryable: true }) }
  if (!loginRaw.jsonValid) {
    claims.release(claimKey)
    const classified = classify(loginRaw)
    return classified.error ?? makeResult("interface_changed", "登录接口返回异常响应。", {})
  }
  if (loginRaw.status === 429 || loginRaw.status >= 500) {
    claims.release(claimKey)
    return makeResult("server_error", loginRaw.status === 429 ? "网站请求过于频繁，稍后自动重试。" : "网站暂时不可用，稍后自动重试。", { httpStatus: loginRaw.status, retryable: true })
  }
  if (verificationMessage(loginRaw.message)) {
    claims.release(claimKey)
    return makeResult("verification_required", `请打开 ${site.name} 完成安全验证后手动重登。`, { httpStatus: loginRaw.status, retryable: true })
  }
  if (!loginRaw.ok || loginRaw.data?.success !== true || !validId(loginRaw.data?.data?.id)) {
    claims.release(claimKey)
    const wrongCred = isWrongCredentialsMessage(loginRaw.message)
    return makeResult(wrongCred ? "login_required" : "failure",
      wrongCred ? `${loginRaw.message || "用户名或密码错误"}，请更新保存的 ${site.name} 凭据。` : loginRaw.message || `${site.name} 重新登录失败，请稍后重试。`, {
        httpStatus: loginRaw.status, retryable: !wrongCred, ...(loginRaw.message ? { serverMessage: loginRaw.message } : {}),
      })
  }

  // Fetch has no browser cookie jar. Only the verified successful login may seed this operation's session.
  acceptCookies(loginRaw)
  const loggedUser = loginRaw.data.data
  const serverAccount = { id: String(loggedUser.id), username: clean(loggedUser.username || loggedUser.display_name || account.label || "", 80) }
  const confirmedDay = resolveConfirmedDay(loginRaw.serverDate, now()) || day
  const loginCheckedIn = loggedUser.checked_in === true
  const afterExtra = { account: serverAccount, balanceQuota: quota(loggedUser.quota), usedQuota: quota(loggedUser.used_quota), balanceCheckedAt: now() }
  let balanceFresh = false
  let observedIncrease = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = classify(await rawFetch("/api/user/self", "GET", { "New-Api-User": serverAccount.id }))
    if (refreshed.error || refreshed.data?.success !== true || String(refreshed.data.data?.id) !== serverAccount.id) break
    afterExtra.balanceQuota = quota(refreshed.data.data.quota)
    afterExtra.usedQuota = quota(refreshed.data.data.used_quota)
    afterExtra.balanceCheckedAt = now()
    balanceFresh = true
    if (loginCheckedIn) break
  }

  const startSec = Math.floor(Date.parse(`${confirmedDay}T00:00:00+08:00`) / 1000)
  const endSec = Math.floor(now() / 1000) + 120
  const logRes = classify(await rawFetch(`/api/log/self?p=1&page_size=20&type=4&token_name=&model_name=&start_timestamp=${startSec}&end_timestamp=${endSec}&group=`, "GET", { "New-Api-User": serverAccount.id }))
  let logRewardQuota = null
  let logFound = false
  if (!logRes.error && logRes.data?.success === true) {
    const items = Array.isArray(logRes.data.data?.items) ? logRes.data.data.items : []
    const hit = items.find((item) => /每日签到|签到成功|check.?in|sign.?in/i.test(String(item?.content || "")))
    if (hit) { logFound = true; logRewardQuota = parseLogReward(hit.content) ?? 12_500_000 }
  }
  const rewardQuota = logRewardQuota ?? (loginCheckedIn || observedIncrease ? 12_500_000 : null)

  if (loginCheckedIn || observedIncrease) {
    claims.finish(claimKey, "success", { outcome: "success", day: confirmedDay })
    return makeResult("success", "退出重登签到成功，奖励已到账。", {
      ...afterExtra, posted: false, serverCheckedIn: true, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status, rewardQuota,
    })
  }
  if (logFound) {
    claims.finish(claimKey, "success", { outcome: "already", day: confirmedDay })
    return makeResult("already", "重新登录成功，日志已确认今日签到到账。", {
      ...afterExtra, posted: false, serverCheckedIn: true, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status, rewardQuota,
    })
  }
  claims.release(claimKey)
  return makeResult("failure", "已重新登录，但未在额度或日志中检测到今日签到奖励。", {
    ...afterExtra, posted: false, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status, retryable: true,
  })
}

export async function readBalance(ctx) {
  const kind = ctx.credential?.kind || ""
  if (kind === "bearer" || kind === "cookie" || kind === "session") return newapiReadBalance(ctx)
  return null
}
