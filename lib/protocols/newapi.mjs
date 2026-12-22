// 协议族 A：New API（AnyRouter / OpenAstra / API.CN.COM / FreeGG / 淘淘AI）。
// 鉴权：Bearer 访问令牌或 Cookie 会话（支持 new_api_refresh 等 HttpOnly Cookie）。
// 流程：鉴权 → /api/user/self 校验账号与额度 → /api/user/checkin?month= 只读确认 → POST 领取 → 最多 3 次额度复核。
import { createHash } from "node:crypto"
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, validId, quota, alreadyMessage, disabledMessage, verificationMessage, isAuthMessage, isSuccessBody, isExplicitFailure, sleep as interruptibleSleep } from "./http.mjs"

// P2: cookie 模式进程内换票缓存，避免每次 checkin/probe/balance 都重新 POST auth/refresh。
// 键含 origin 与 cookie 哈希，绝不跨账号串票；保守 TTL，提前 60s 失效。
const cookieTokenCache = new Map()
const COOKIE_TOKEN_TTL_MS = 5 * 60_000
export function resetNewapiCookieCache() { cookieTokenCache.clear() }

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function parseCookiePairs(header) {
  const map = new Map()
  for (const part of String(header || "").split(";")) {
    const text = part.trim()
    if (!text) continue
    const equal = text.indexOf("=")
    if (equal < 1) continue
    const name = text.slice(0, equal).trim()
    if (!COOKIE_NAME_RE.test(name)) continue
    map.set(name, text.slice(equal + 1).trim())
  }
  return map
}

// 吸收 Set-Cookie 轮换：按 name 覆盖原 Cookie 串；Max-Age<=0 / Expires 已过期 / 空值视为删除。
function absorbSetCookies(cookieHeader, setCookies, at = Date.now(), origin) {
  if (!Array.isArray(setCookies) || setCookies.length === 0) return cookieHeader
  const map = parseCookiePairs(cookieHeader)
  let changed = false
  for (const line of setCookies) {
    if (typeof line !== "string") continue
    const [pair, ...attrs] = line.split(";")
    const equal = pair.indexOf("=")
    if (equal < 1) continue
    const name = pair.slice(0, equal).trim()
    const value = pair.slice(equal + 1).trim()
    if (!COOKIE_NAME_RE.test(name)) continue
    const attributes = new Map()
    for (const attr of attrs) {
      const i = attr.indexOf("=")
      const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase()
      const val = i < 0 ? "" : attr.slice(i + 1).trim()
      attributes.set(key, val)
    }
    const host = new URL(origin).hostname.toLowerCase()
    const domain = (attributes.get("domain") || host).replace(/^\./, "").toLowerCase()
    if (host !== domain && !host.endsWith("." + domain)) continue
    if (/[\x00-\x20\x7f;,]/.test(value)) continue
    // 此罐只供 /api/user/* 使用，不收其他路径的 Cookie；HttpOnly 不妨碍服务器请求。
    const path = attributes.get("path") || "/api/user"
    if (!["/", "/api", "/api/", "/api/user", "/api/user/"].includes(path)) continue
    const maxAge = attributes.get("max-age")
    const expires = Date.parse(attributes.get("expires") || "")
    const remove = value === "" || (/^-?\d+$/.test(maxAge || "")
      ? Number(maxAge) <= 0 : Number.isFinite(expires) && expires <= at)
    if (remove) {
      if (map.delete(name)) changed = true
    } else if (map.get(name) !== value) {
      map.set(name, value)
      changed = true
    }
  }
  if (!changed) return cookieHeader
  return [...map.entries()].map(([name, value]) => `${name}=${value}`).join("; ")
}

function persistCookie(ctx, previous, next) {
  if (!next || next === previous) return
  try { Promise.resolve(ctx.onCredential?.({ kind: "cookie", value: next })).catch(() => {}) } catch {}
}

function looksLikeVerification(res) {
  if (!res) return false
  if (verificationMessage(res.message) || verificationMessage(String(res.code ?? ""))) return true
  const payload = res.data && typeof res.data === "object" ? res.data : null
  const inner = payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : null
  return payload?.turnstile_required === true || payload?.need_turnstile === true || payload?.captcha_required === true
    || inner?.turnstile_required === true || inner?.need_turnstile === true || inner?.captcha_required === true
}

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
      const cachedCookie = cached.cookie ?? cookie
      const headers = { Authorization: `Bearer ${cached.accessToken}` }
      if (cachedCookie) headers.Cookie = cachedCookie
      return { authHeaders: headers, authMode: "bearer", expectedUserId: expectedUserId ?? cached.userId ?? null, cookie: cachedCookie }
    }
    // Cookie 直连优先：新版 New API 接受会话 Cookie 直接访问 /api/user/self，
    // 不必每次先 POST refresh（也避免刷新令牌轮换导致旧 Cookie 失效）。
    // 只有直连未拿到有效用户数据时，才用 Cookie 换 access_token 或回退旧版 X-User-Id。
    const directHeaders = { Cookie: cookie, Origin: ctx.site.origin, Referer: `${ctx.site.origin}/` }
    const direct = await rawFetch("/api/user/self", "GET", directHeaders)
    if (direct.aborted) return { error: makeResult("cancelled", "已取消。", { posted: direct.posted === true, ambiguous: direct.posted === true, doNotRetry: direct.posted === true }) }
    if (direct.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
    if (direct.redirectError) return { error: classify(direct).error }
    if (direct.networkError) return { error: makeResult("network_error", direct.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
    if (direct.ok && direct.jsonValid && isSuccessBody(direct.data) && validId(direct.data.data?.id)) {
      if (expectedUserId && String(direct.data.data.id) !== expectedUserId) {
        return { error: makeResult("account_changed", "站点返回的账号与保存的 X-User-Id 不一致，已停止。", {
          retryable: false, account: { id: String(direct.data.data.id), username: clean(direct.data.data.username, 80) },
        }) }
      }
      const rotated = absorbSetCookies(cookie, direct.setCookies, now(), ctx.site.origin)
      if (rotated !== cookie) {
        directHeaders.Cookie = rotated
        persistCookie(ctx, cookie, rotated)
      }
      return { authHeaders: directHeaders, authMode: "cookie", expectedUserId, preflight: direct, cookie: rotated }
    }
    // WAF/Turnstile 挑战、限流、服务端故障或网页响应不是“换票能修”的登录失败，直接按分类返回，不再发 refresh POST。
    const directChallenge = !direct.jsonValid || direct.status === 429 || direct.status >= 500
      || verificationMessage(direct.message) || verificationMessage(String(direct.code ?? ""))
      || (direct.status === 403 && !isAuthMessage(direct.message))
    if (directChallenge) {
      const classifiedDirect = classify(direct)
      if (classifiedDirect.error) return { error: classifiedDirect.error }
    }
    const raceDelays = [80, 200, 500]
    let res
    for (let attempt = 0; ; attempt++) {
      // 部分 New API fork 对 refresh 做 Origin 校验；缺 Origin 会返回 403 AUTH_ORIGIN_FORBIDDEN。
      // 与浏览器同源请求一致，带上站点自身 Origin/Referer（绝不接受外部传入的 Origin）。
      res = await rawFetch("/api/user/auth/refresh", "POST", {
        Cookie: cookie,
        Origin: ctx.site?.origin ?? "",
        Referer: `${ctx.site?.origin ?? ""}/`,
      })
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
      return { authHeaders: { "New-Api-User": expectedUserId, Cookie: cookie }, authMode: "legacy", expectedUserId, cookie }
    }
    if (res.jsonValid && res.ok && isSuccessBody(res.data) && typeof res.data.data?.access_token === "string" && res.data.data.access_token.length > 0) {
      const bundle = res.data.data
      const cacheUserId = validId(bundle.user?.id) ? String(bundle.user.id) : expectedUserId
      if (expectedUserId && cacheUserId !== expectedUserId) {
        return { error: makeResult("account_changed", "换票返回的账号与保存的 X-User-Id 不一致，已停止。", {
          retryable: false, account: { id: cacheUserId, username: clean(bundle.user?.username, 80) },
        }) }
      }
      // 换票成功：吸收本次响应轮换的 Set-Cookie（如 new_api_refresh），后续请求继续携带新 Cookie，并写回凭据存储。
      try { acceptCookies(res) } catch {}
      const rotated = absorbSetCookies(cookie, res.setCookies, now(), ctx.site.origin)
      if (rotated !== cookie) persistCookie(ctx, cookie, rotated)
      cookieTokenCache.set(cacheKey, { accessToken: bundle.access_token, userId: cacheUserId, expiresAt: now() + COOKIE_TOKEN_TTL_MS, cookie: rotated })
      const headers = { Authorization: `Bearer ${bundle.access_token}`, Origin: ctx.site.origin, Referer: `${ctx.site.origin}/` }
      if (rotated) headers.Cookie = rotated
      return { authHeaders: headers, authMode: "bearer", expectedUserId, cookie: rotated }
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
  let authHeaders = { Origin: site.origin, Referer: `${site.origin}/`, ...auth.authHeaders }
  const { expectedUserId } = auth
  let currentCookie = auth.cookie ?? ""

  const absorb = (res) => {
    if (!currentCookie || !res || !res.ok || !res.jsonValid || !isSuccessBody(res.data)) return
    const next = absorbSetCookies(currentCookie, res.setCookies, now(), site.origin)
    if (next === currentCookie) return
    const previous = currentCookie
    currentCookie = next
    authHeaders = { ...authHeaders, Cookie: next }
    persistCookie(ctx, previous, next)
  }

  const request = async (path, method = "GET", requestOptions = {}) => {
    const res = await rawFetch(path, method, authHeaders, method === "POST" ? JSON.stringify(requestOptions.body ?? {}) : undefined, { onDispatch: requestOptions.onDispatch })
    absorb(res)
    const classified = classify(res, requestOptions)
    // Turnstile/人机验证：无论 HTTP 状态还是 200 业务信封，都明确归为 verification_required。
    if (looksLikeVerification(res) && !(isSuccessBody(res.data) && !res.data?.data?.turnstile_required
      && !res.data?.data?.need_turnstile && !res.data?.data?.captcha_required
      && !res.data?.turnstile_required && !res.data?.need_turnstile && !res.data?.captcha_required)) {
      return { error: makeResult("verification_required", `请打开 ${site.name} 完成网页验证，再点击立即签到。`, { httpStatus: res.status, retryable: true }) }
    }
    // 400/422 的显式失败体（success:false 等）是业务失败，不是“接口变化”。
    if (classified.error && classified.error.outcome === "interface_changed" && res.jsonValid && isExplicitFailure(res.data)
      && (res.status === 400 || res.status === 422)) {
      return { data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate, retryAfterMs: res.retryAfterMs ?? null }
    }
    return classified
  }

  // Cookie 直连时 resolveAuth 已经完成一次只读 self，直接复用该响应，避免重复请求。
  const self = auth.preflight
    ? { data: auth.preflight.data, message: auth.preflight.message, httpStatus: auth.preflight.status, serverDate: auth.preflight.serverDate }
    : await request("/api/user/self")
  if (self.error) return self.error
  if (!isSuccessBody(self.data)) {
    if (isExplicitFailure(self.data)) {
      return makeResult("failure", self.message || `未能验证 ${site.name} 当前账号。`, {
        retryable: true, httpStatus: self.httpStatus, ...(self.message ? { serverMessage: self.message } : {}),
      })
    }
    return makeResult("login_required", `未能验证当前账号，请更新 ${site.name} 凭据。`, { retryable: true, httpStatus: self.httpStatus })
  }
  if (!validId(self.data.data?.id)) {
    return makeResult("interface_changed", `${site.name} 账号接口缺少有效用户 ID。`, { retryable: true, httpStatus: self.httpStatus })
  }
  const user = self.data.data
  const balanceBeforeQuota = quota(user.quota)
  const usedBeforeQuota = quota(user.used_quota)
  // 签到前先验证账号与额度字段：额度缺失时不能假装基线为 0。
  if (balanceBeforeQuota === null) {
    return makeResult("interface_changed", "账号接口缺少额度字段。", { retryable: true, httpStatus: self.httpStatus })
  }
  const serverAccount = { id: String(user.id), username: clean(user.username || user.display_name || account.label || "", 80) }
  if (expectedUserId && serverAccount.id !== expectedUserId) {
    return makeResult("account_changed", "站点返回的账号与保存的 X-User-Id 不一致，已停止。", { retryable: false, account: serverAccount })
  }
  const baseline = { balanceBeforeQuota, usedBeforeQuota, balanceBeforeAt: now() }
  const extra = { account: serverAccount, balanceQuota: baseline.balanceBeforeQuota, usedQuota: baseline.usedBeforeQuota, balanceCheckedAt: baseline.balanceBeforeAt, day }
  // P1-11: probe 在 claim 之前返回，只做只读 self，绝不发领取 POST。
  if (ctx.operation === "probe") return makeResult("ready", "已刷新当前账号的额度。", { ...extra, messageKey: "res.balanceRefreshed" })
  // self 明确告知签到功能关闭时，不读取签到状态、不占位、不发 POST。
  if (user.checkin_enabled === false) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, checkinEnabled: false })

  const today = typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? day
    : new Date(now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const statusRes = await request(`/api/user/checkin?month=${today.slice(0, 7)}`, "GET", { allowNotFound: true })
  if (statusRes.disabled) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
  if (statusRes.error) {
    if (disabledMessage(statusRes.error.message)) return makeResult("disabled", "网站当前未开启签到功能。", { ...extra })
    return { ...statusRes.error, ...extra }
  }
  if (!statusRes.notFound && statusRes.data) {
    const payload = statusRes.data.data && typeof statusRes.data.data === "object" && !Array.isArray(statusRes.data.data) ? statusRes.data.data : null
    const stats = payload && payload.stats && typeof payload.stats === "object" && !Array.isArray(payload.stats) ? payload.stats : payload
    if (disabledMessage(statusRes.message) || payload?.enabled === false || stats?.enabled === false) {
      return makeResult("disabled", "网站当前未开启签到功能。", { ...extra, checkinEnabled: false })
    }
    if (isSuccessBody(statusRes.data) && stats) {
      const confirmedDay = resolveConfirmedDay(statusRes.serverDate, now()) || today
      const records = Array.isArray(stats.records) ? stats.records : (Array.isArray(payload?.records) ? payload.records : [])
      // P2: 只按确认日匹配记录；不再兜底匹配本地 today，避免时钟落后时产生假 already。
      const todayRecord = records.find((item) => item && item.checkin_date === confirmedDay)
      const checkedToday = stats.checked_in_today === true || payload?.checked_in_today === true
      if (checkedToday || Boolean(todayRecord)) {
        return makeResult("already", statusRes.message || "今日已签到。", {
          ...extra, day: confirmedDay, httpStatus: statusRes.httpStatus, serverCheckedIn: true, balanceFresh: true,
          rewardQuota: quota(todayRecord?.quota_awarded ?? todayRecord?.reward_quota ?? stats.quota_awarded ?? payload?.quota_awarded ?? payload?.reward_quota),
        })
      }
    } else {
      // 明确的 success:false / 畸形响应体不能当作“未签到”继续 POST。
      return makeResult("failure", statusRes.message || "未能确认今日签到状态，已停止自动签到。", {
        ...extra, retryable: true, httpStatus: statusRes.httpStatus,
        ...(statusRes.message ? { serverMessage: statusRes.message } : {}),
      })
    }
  }

  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)

  const markPosted = () => claims.markPosted?.(claimKey)
  const resetPostedPhase = () => {
    try {
      const existing = claims.get?.(claimKey)
      if (existing && existing.status === "pending" && existing.phase === "posted") claims.finish?.(claimKey, "pending", { phase: "pre-fetch" })
    } catch {}
  }
  const releaseClaim = () => {
    resetPostedPhase()
    try { claims.release?.(claimKey) } catch {}
  }
  let sign = await request("/api/user/checkin", "POST", { allowNotFound: true, allowAlreadyConflict: true, onDispatch: markPosted })
  if (sign.notFound) {
    // 第一个端点 404 说明请求未被执行：恢复为未派发，再回退旧版 /api/user/sign_in。
    resetPostedPhase()
    sign = await request("/api/user/sign_in", "POST", { allowAlreadyConflict: true, onDispatch: markPosted })
  }
  if (sign.disabled) { releaseClaim(); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
  if (sign.error) {
    const outcome = sign.error.outcome
    // P1-3: 已派发后的取消收口为 unknown + doNotRetry，只有未派发才 release。
    if (outcome === "cancelled" && sign.error.posted) {
      claims.finish?.(claimKey, "unknown", { outcome: "cancelled" })
      return { ...sign.error, ...extra, posted: true, ambiguous: true, doNotRetry: true }
    }
    if (["cancelled", "login_required", "verification_required", "disabled", "region_blocked"].includes(outcome)) releaseClaim()
    else claims.finish(claimKey, "unknown", { outcome })
    return { ...sign.error, ...extra, posted: !["cancelled", "login_required", "verification_required", "region_blocked"].includes(outcome), ambiguous: ["network_error", "server_error", "failure", "interface_changed"].includes(outcome) }
  }
  if (disabledMessage(sign.message)) { releaseClaim(); return makeResult("disabled", "网站当前未开启签到功能。", { ...extra }) }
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
  let rewardQuota = quota(sign.data?.data?.quota_awarded ?? sign.data?.data?.reward_quota)
  const result = makeResult(already ? "already" : "success", sign.message || (already ? "今日已签到。" : "签到成功。"), {
    ...extra, ...baseline, posted: true, serverCheckedIn: true, day: confirmedDay, httpStatus: sign.httpStatus,
    rewardQuota,
  })
  result.balanceFresh = false
  // 签到成功后最多 3 次只读 /api/user/self 回读 quota/used_quota，以 Δquota + Δused 判断实际到账。
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 1500)
    if (signal?.aborted) break
    const refreshed = await request("/api/user/self")
    if (refreshed.error || !isSuccessBody(refreshed.data) || String(refreshed.data.data?.id) !== serverAccount.id) break
    const nextBalance = quota(refreshed.data.data.quota)
    if (nextBalance === null) break
    result.balanceQuota = nextBalance
    result.usedQuota = quota(refreshed.data.data.used_quota)
    result.balanceCheckedAt = now()
    result.balanceFresh = true
    const change = result.balanceQuota !== null && baseline.balanceBeforeQuota !== null ? result.balanceQuota - baseline.balanceBeforeQuota : null
    const creditChange = change !== null && result.usedQuota !== null && baseline.usedBeforeQuota !== null ? change + result.usedQuota - baseline.usedBeforeQuota : change
    if (creditChange !== null && creditChange > 0) {
      // 服务端未回传奖励数额时，以实际余额增量（计入期间消耗）作为 rewardQuota。
      if (rewardQuota === null) { rewardQuota = creditChange; result.rewardQuota = creditChange }
      break
    }
    if (already) break
  }
  return result
}

export async function readBalance(ctx) {
  const { site, account, fetchImpl, signal, now = Date.now } = ctx
  const transport = createTransport({ site, fetchImpl, signal, now })
  const auth = await resolveAuth({ ...ctx, now, sleep: ctx.sleep ?? ((ms) => interruptibleSleep(ms, signal)) }, transport)
  // P1-20: 鉴权/传输错误显式上抛，不再统一吞成 null。
  if (auth.error) return { error: auth.error }
  let authHeaders = { Origin: site.origin, Referer: `${site.origin}/`, ...auth.authHeaders }
  let currentCookie = auth.cookie ?? ""
  let classified
  if (auth.preflight) {
    classified = { data: auth.preflight.data, message: auth.preflight.message, httpStatus: auth.preflight.status, serverDate: auth.preflight.serverDate }
  } else {
    const res = await transport.rawFetch("/api/user/self", "GET", authHeaders)
    if (currentCookie && res && res.ok && res.jsonValid && isSuccessBody(res.data)) {
      const next = absorbSetCookies(currentCookie, res.setCookies, now(), site.origin)
      if (next !== currentCookie) {
        const previous = currentCookie
        currentCookie = next
        authHeaders = { ...authHeaders, Cookie: next }
        persistCookie(ctx, previous, next)
      }
    }
    classified = transport.classify(res)
  }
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
  if (value === null) return { error: makeResult("interface_changed", "账号接口缺少额度字段。", { retryable: true }) }
  return { value, field: "quota", usedQuota: quota(classified.data.data.used_quota), account: serverAccount }
}
