// 协议族 C：New API 重登型（AgentRouter）。先探测 /api/status 的 Turnstile，开启时绝不登出/登录。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, quota, usdToQuota, verificationMessage, isWrongCredentialsMessage, isSuccessBody, sleep as interruptibleSleep } from "./http.mjs"
import { readBalance as newapiReadBalance } from "./newapi.mjs"
import { periodStartAt } from "../state.mjs"

function parseLogReward(content) {
  const match = String(content || "").match(/[$＄]\s*(\d+(?:\.\d+)?)/)
  return match ? usdToQuota(Number(match[1])) : null
}

export async function checkin(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now, sleep = (ms) => interruptibleSleep(ms, signal), claims, claimKey, day } = ctx
  // 网页访问令牌只能读取额度；绝不把它送进密码重登或普通 New API 签到路径。
  if (credential?.kind === "bearer") {
    if (ctx.operation === "probe") {
      const balance = await readBalance(ctx)
      if (balance && balance.error) return balance.error
      if (!balance || typeof balance.value !== "number") return makeResult("login_required", "未能读取额度，请在网站登录后重新导入访问令牌。", { retryable: false, posted: false })
      return makeResult("ready", "已刷新当前账号的额度。", {
        account: balance.account, balanceQuota: balance.value, usedQuota: balance.usedQuota,
        balanceCheckedAt: now(), balanceFresh: true, posted: false,
      })
    }
    return makeResult("manual_required", `${site.name} 的访问令牌仅用于读取额度；签到需要打开网站手动退出重登，之后可重新扫描导入登录态。`, {
      retryable: false, posted: false, detail: "manual_relogin_required",
    })
  }
  // P1-11: 账号密码型 probe 只做带会话的只读 self，绝不登录 POST、绝不 claim。
  if (ctx.operation === "probe") {
    const probeTransport = createTransport({ site, fetchImpl, signal, now })
    const headers = {}
    if (account.metadata?.userId) headers["New-Api-User"] = String(account.metadata.userId)
    const sessionCookie = String(credential?.cookie ?? credential?.sessionCookie ?? "").trim()
    if (sessionCookie) headers.Cookie = sessionCookie
    const classified = probeTransport.classify(await probeTransport.rawFetch("/api/user/self", "GET", headers))
    if (classified.error) return classified.error
    if (!isSuccessBody(classified.data) || !validId(classified.data.data?.id)) {
      return makeResult("login_required", "未能读取额度，请先在网站登录后重新导入登录态。", { retryable: false, posted: false })
    }
    const expected = account.metadata?.userId ? String(account.metadata.userId) : null
    const serverId = String(classified.data.data.id)
    if (expected && serverId !== expected) {
      return makeResult("account_changed", "站点返回的账号与保存的 X-User-Id 不一致，已停止。", { retryable: false, posted: false })
    }
    return makeResult("ready", "已刷新当前账号的额度。", {
      account: { id: serverId, username: clean(classified.data.data.username || classified.data.data.display_name || account.label || "", 80) },
      balanceQuota: quota(classified.data.data.quota), usedQuota: quota(classified.data.data.used_quota),
      balanceCheckedAt: now(), balanceFresh: true, posted: false,
    })
  }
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

  const loginRaw = await rawFetch("/api/user/login?turnstile=", "POST", {}, JSON.stringify({ username, password }), { onDispatch: () => claims.markPosted?.(claimKey) })
  if (loginRaw.aborted) {
    // P1-3: 登录 POST 已派发后的取消收口为 unknown + doNotRetry，只有未派发才 release。
    if (loginRaw.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return makeResult("cancelled", "登录请求已发出，结果未知，请先刷新状态再决定是否重试。", { posted: true, ambiguous: true, doNotRetry: true })
    }
    claims.release(claimKey)
    return makeResult("cancelled", "已取消。")
  }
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
  if (!loginRaw.ok || !isSuccessBody(loginRaw.data) || !validId(loginRaw.data?.data?.id)) {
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
  // P1-1: 以登录响应（奖励到账前）的 quota/used 为基线，循环内算 Δquota + Δused > 0 即置位并提前 break。
  const baselineQuota = quota(loggedUser.quota)
  const baselineUsed = quota(loggedUser.used_quota)
  let balanceFresh = false
  let observedIncrease = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = classify(await rawFetch("/api/user/self", "GET", { "New-Api-User": serverAccount.id }))
    if (refreshed.error || !isSuccessBody(refreshed.data) || String(refreshed.data.data?.id) !== serverAccount.id) break
    const nextQuota = quota(refreshed.data.data.quota)
    const nextUsed = quota(refreshed.data.data.used_quota)
    afterExtra.balanceQuota = nextQuota
    afterExtra.usedQuota = nextUsed
    afterExtra.balanceCheckedAt = now()
    balanceFresh = true
    const deltaQuota = nextQuota !== null && baselineQuota !== null ? nextQuota - baselineQuota : null
    const deltaUsed = nextUsed !== null && baselineUsed !== null ? nextUsed - baselineUsed : null
    const creditDelta = deltaQuota !== null ? deltaQuota + (deltaUsed ?? 0) : null
    if (creditDelta !== null && creditDelta > 0) { observedIncrease = true; break }
    if (loginCheckedIn) break
  }

  // P1-1 / P2: 周期起点用站点 resetHour 计算，不再硬编码北京时间零点。
  const resetHour = Number.isInteger(site?.resetHour) && site.resetHour >= 0 && site.resetHour < 24 ? site.resetHour : 0
  const startSec = Math.floor(periodStartAt(now(), resetHour) / 1000)
  const endSec = Math.floor(now() / 1000) + 120
  let logRewardQuota = null
  let logFound = false
  let logRewardSource = null
  const pageSize = 20
  // 日志兼容 data.items 与数组形 data，按 total 翻页直到命中或翻完（有页数上限）。
  for (let page = 1; page <= 10; page++) {
    const logRes = classify(await rawFetch(`/api/log/self?p=${page}&page_size=${pageSize}&type=4&token_name=&model_name=&start_timestamp=${startSec}&end_timestamp=${endSec}&group=`, "GET", { "New-Api-User": serverAccount.id }))
    if (logRes.error || !isSuccessBody(logRes.data)) break
    const logData = logRes.data.data
    const items = Array.isArray(logData?.items) ? logData.items : Array.isArray(logData) ? logData : []
    const hit = items.find((item) => /每日签到|签到成功|check.?in|sign.?in/i.test(String(item?.content || "")))
    if (hit) {
      logFound = true
      const parsed = parseLogReward(hit.content)
      if (parsed !== null) { logRewardQuota = parsed; logRewardSource = "log" }
      else { logRewardQuota = 12_500_000; logRewardSource = "fallback" }
      break
    }
    const total = Number(logData?.total)
    if (!Number.isFinite(total) || items.length === 0 || page * pageSize >= total) break
  }

  if (loginCheckedIn || observedIncrease) {
    claims.finish(claimKey, "success", { outcome: "success", day: confirmedDay })
    return makeResult("success", "退出重登签到成功，奖励已到账。", {
      ...afterExtra, posted: false, serverCheckedIn: true, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status,
      rewardQuota: logRewardQuota, rewardSource: logRewardSource ?? (observedIncrease ? "observed_increase" : "checked_in"),
    })
  }
  if (logFound) {
    claims.finish(claimKey, "success", { outcome: "already", day: confirmedDay })
    return makeResult("already", "重新登录成功，日志已确认今日签到到账。", {
      ...afterExtra, posted: false, serverCheckedIn: true, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status,
      rewardQuota: logRewardQuota, rewardSource: logRewardSource,
    })
  }
  // 登录 POST 已派发（markPosted），奖励未确认属歧义：收口为 unknown，绝不 release 造成重复重登。
  claims.finish(claimKey, "unknown", { outcome: "failure" })
  return makeResult("failure", "已重新登录，但未在额度或日志中检测到今日签到奖励。", {
    ...afterExtra, posted: false, balanceFresh, day: confirmedDay, httpStatus: loginRaw.status, ambiguous: true, doNotRetry: true,
  })
}

export async function readBalance(ctx) {
  const kind = ctx.credential?.kind || ""
  if (kind === "bearer" || kind === "cookie" || kind === "session") {
    const balance = await newapiReadBalance(ctx)
    if (!balance) return null
    // P1-20: 传输/鉴权错误透传给 probeBalance；账号归属不匹配沿用 null 语义。
    if (balance.error) return balance
    if (balance.accountChanged) return null
    const expected = ctx.account?.metadata?.userId
    if (expected && String(balance.account?.id) !== String(expected)) return null
    return balance
  }
  return null
}