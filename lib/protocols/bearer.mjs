// 受控通用 Bearer / 客户端身份头领取（CodeBuddy / MiniMax / ZCode / StepCode）与手动站点占位。
import { makeResult, blockedByClaim } from "../result.mjs"
import { createTransport, clean, quota, isExplicitFailure, verificationMessage } from "./http.mjs"
import { classify } from "../sites.mjs"

const ZCODE_VERSION = "3.16.2"
const DEFAULT_MID = "00000000-0000-4000-8000-000000000000"
const HTML_PAGE = /^\s*<(?:!doctype|html|head|body)/i
const FAILURE_WORDS = /失败|错误|异常|fail(?:ed|ure)?|error/i
const REGION_BLOCK = /region_not_supported|region_restricted|Mainland China network is not available/i
const regionBlocked = (res) => res?.status === 403 && REGION_BLOCK.test(`${res.text || ""} ${res.message || ""}`)

// 401 / 业务码 401xx（如 ChatAnywhere 的 40100）都表示登录失效，而不是「无响应」。
function isLoginCode(code) {
  const n = typeof code === "number" ? code : (typeof code === "string" && /^\d+$/.test(code.trim()) ? Number(code) : NaN)
  return n === 401 || (n >= 40100 && n <= 40199)
}

function bearerToken(credential) {
  return String(credential?.value ?? credential?.accessToken ?? "").trim().replace(/^Bearer\s+/i, "")
}

function bearerHeaders(ctx) {
  const { site, account, credential } = ctx
  const token = bearerToken(credential)
  const headers = { authorization: `Bearer ${token}` }
  if (account.metadata?.userId) headers["x-user-id"] = String(account.metadata.userId)
  if (site.id === "zcode") {
    headers["user-agent"] = `ZCode/${ZCODE_VERSION}`
    headers["x-zcode-app-version"] = ZCODE_VERSION
    headers["x-device-mid"] = account.metadata?.deviceMid || DEFAULT_MID
  }
  return headers
}

function accountRef(account) {
  return { id: String(account.metadata?.userId || account.id), username: clean(account.label || "", 80) }
}

// 通用 Bearer 签到响应分类：401 / 401xx → login_required，403 / HTML → verification_required，
// 5xx / 429 → server_error，其余沿用站点分类器（already / success / quota_exhausted / failure / interface_changed）。
function classifyCheckin(res) {
  const body = res.jsonValid ? res.data : null
  if (res.status === 401) return "login_required"
  if (res.status === 429 || res.status >= 500) return "server_error"
  if (body && isLoginCode(body.code)) return "login_required"
  if (regionBlocked(res)) return "region_blocked"
  if (res.status === 403) return "verification_required"
  if (!res.jsonValid && HTML_PAGE.test(String(res.text || ""))) return "verification_required"
  const base = classify(res.status, res.jsonValid ? body : res.text)
  if (base !== "inactive") return base
  if (verificationMessage(res.message)) return "verification_required"
  // 信封成功码 { code: 0 } 且无显式失败/失败文案 → 签到成功，不再落到 inactive。
  if (body && (body.code === 0 || body.code === "0") && !isExplicitFailure(body) && !FAILURE_WORDS.test(res.message || "")) return "success"
  return base
}

export async function checkin(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now, claims, claimKey, day } = ctx
  // 手动站点（ChatAnywhere / Telegram 机器人）：没有可自动调用的每日签到接口，只提示手动完成，绝不发上游签到请求。
  // 该判定先于 probe：checkAccount 的 probe 对手动站点同样返回 manual_required，不发任何网络请求。
  if (site.protocol === "manual-only" || site.protocol === "telegram-bot-checkin" || site.capability === "manual-only") {
    return makeResult("manual_required", `${site.name} 需要在浏览器中打开站点手动完成。`, { doNotRetry: true, manual: true, openPath: site.checkinPath || "/" })
  }
  // P1-11: probe 在 claim 之前只读取额度（GET，或站点声明的只读 POST balancePath），绝不发签到请求。
  if (ctx.operation === "probe") {
    const balance = await readBalance(ctx)
    if (balance?.error) return { ...balance.error, day: balance.error.day ?? day }
    if (balance && typeof balance.value === "number") {
      return makeResult("ready", "已刷新当前账号的额度。", { account: balance.account, balanceQuota: balance.value, usedQuota: balance.usedQuota ?? null, balanceCheckedAt: now(), balanceFresh: true, posted: false, day })
    }
    return makeResult("interface_changed", "该站点没有返回可读取的额度字段。", { retryable: true, posted: false, day })
  }
  // 通用 Bearer 站点按 capability 分流：balance-only 只刷新额度，绝不发签到写请求。
  if (site.capability === "balance-only" || !site.checkinPath) {
    return makeResult("inactive", "该站点没有签到接口，仅支持额度查询。", { doNotRetry: true, detail: "balance_only" })
  }
  const token = bearerToken(credential)
  if ((credential?.kind || "bearer") !== "bearer" || !token) {
    return makeResult("login_required", `缺少 ${site.name} 的 Bearer Token。`, { retryable: false })
  }
  const transport = createTransport({ site, fetchImpl, signal, now })
  const claim = claims.claim(claimKey, { siteId: site.id, accountId: account.id, day })
  if (!claim.claimed) return blockedByClaim(claim.existing, claimKey)
  // rawFetch 在请求派发时就把 claim 置为 posted；对于可证明上游未执行的响应（区域限制），
  // 必须先复位 phase，否则 release() 会因 phase!==pre-fetch 拒绝删除当天 claim。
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
  const accountRefValue = accountRef(account)
  const base = { account: accountRefValue, day, timestamp: now() }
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
  const outcome = classifyCheckin(res)
  const message = clean(res.message || (outcome === "already" ? "今日已签到。" : outcome === "success" ? "签到成功。" : outcome === "login_required" ? "登录已失效，请更新凭据。" : outcome === "verification_required" ? "需要网页验证，请打开站点完成。" : outcome === "region_blocked" ? "站点拒绝当前网络出口（区域限制），请切换非中国大陆网络后重试。" : outcome === "quota_exhausted" ? "今日名额已用完。" : outcome === "server_error" ? "网站暂时不可用。" : outcome === "interface_changed" ? "接口返回格式异常，未确认签到。" : outcome === "failure" ? "网站返回失败。" : "网站未明确返回签到结果。"), 300)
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
  if (outcome === "region_blocked") {
    releaseClaim()
    return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: false, retryable: true })
  }
  claims.release(claimKey)
  return makeResult(outcome, message, { ...base, httpStatus: res.status, posted: true, retryable: outcome === "login_required" || outcome === "verification_required" })
}

export async function readBalance(ctx) {
  const { site, account, credential, fetchImpl, signal, now = Date.now } = ctx
  if (!site.balancePath) return null
  if ((credential?.kind || "bearer") !== "bearer" || !bearerToken(credential)) return null
  const transport = createTransport({ site, fetchImpl, signal, now })
  const method = String(site.balanceMethod || "GET").toUpperCase() === "POST" ? "POST" : "GET"
  const res = await transport.rawFetch(site.balancePath, method, bearerHeaders(ctx), method === "POST" ? "{}" : undefined)
  if (res.aborted) return { error: makeResult("cancelled", "已取消。", { posted: false }) }
  if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验。", { doNotRetry: true }) }
  if (res.redirectError) return { error: transport.classify(res).error ?? makeResult("interface_changed", "额度接口被重定向。", { doNotRetry: true }) }
  if (res.networkError) return { error: makeResult("network_error", res.timedOut ? "额度请求超时，请稍后重试。" : "网络连接失败，请稍后重试。", { retryable: true }) }
  // 登录失效：HTTP 401，或 HTTP 200 + 业务码 401xx（ChatAnywhere 等站点的 { code, message, data } 信封）。
  if (res.status === 401 || (res.jsonValid && isLoginCode(res.data?.code))) {
    return { error: makeResult("login_required", clean(res.message, 300) || "登录已失效，请重新导入 Bearer 访问令牌。", { httpStatus: res.status, retryable: true }) }
  }
  // 服务端错误：5xx / 429。
  if (res.status >= 500 || res.status === 429) {
    return { error: makeResult("server_error", res.status === 429 ? "站点请求过于频繁，请稍后重试。" : "站点暂时不可用，请稍后重试。", { httpStatus: res.status, retryable: true, retryAfterMs: res.retryAfterMs ?? null }) }
  }
  // 区域限制不是人机验证：先识别 403 region_not_supported。
  if (regionBlocked(res)) {
    return { error: makeResult("region_blocked", `${site.name} 拒绝当前网络出口（区域限制），请切换非中国大陆网络后重试。`, { httpStatus: res.status, retryable: true }) }
  }
  // 网页验证：HTTP 403（含 JSON 空体与 HTML 挑战页）。
  if (res.status === 403) {
    return { error: makeResult("verification_required", `请打开 ${site.name} 完成网页验证后再刷新额度。`, { httpStatus: res.status, retryable: true }) }
  }
  if (!res.ok) {
    const classified = transport.classify(res)
    return { error: classified.error ?? makeResult("interface_changed", `额度接口返回 HTTP ${res.status}。`, { httpStatus: res.status }) }
  }
  // 非 JSON：HTML 挑战页（captcha/challenge/turnstile 等）归 verification_required；普通网页或其他形态归 interface_changed。
  if (!res.jsonValid) {
    const classified = transport.classify(res)
    return { error: classified.error ?? makeResult("interface_changed", "额度接口返回了非 JSON 页面。", { httpStatus: res.status }) }
  }
  // 兼容 { code: 0, data: { balance } } 信封与扁平对象两种形态，字段顺序按站点 quotaFields。
  const envelopes = [res.data?.data, res.data].filter((v) => v && typeof v === "object" && !Array.isArray(v))
  const fields = site.quotaFields ?? ["quota", "balance", "credit", "remaining", "usable"]
  for (const data of envelopes) {
    for (const key of fields) {
      const raw = data[key]
      if (raw === undefined || raw === null) continue
      const value = quota(typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw)
      if (value !== null) return { value, field: key, account: accountRef(account) }
    }
  }
  return { error: makeResult("interface_changed", "额度接口响应缺少有效额度字段。", { httpStatus: res.status, retryable: true }) }
}
