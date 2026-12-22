// 协议共享传输层：origin 精确校验、15s 超时、redirect:error、JSON/HTML/HTTP 错误分类。
import { isPrivateUrl } from "../sites.mjs"
import { makeResult } from "../result.mjs"

export const clean = (value, limit = 240) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "")
export const validId = (value) => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0
export const quota = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null)
export const usdToQuota = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 500_000) : null)

export const isAuthMessage = (message) => /未登录|请.{0,3}登录|登录.{0,6}(过期|失效)|会话.{0,6}(过期|失效)|身份.{0,4}(无效|验证)|无权|access denied|unauthori[sz]ed|not logged|login required|session expired|invalid.{0,12}(session|user|token|auth)/i.test(String(message || ""))
export const isWrongCredentialsMessage = (message) => /用户名或密码错误|密码错误|账号或密码|密码不正确|用户不存在|invalid.{0,12}(username|password|credential)|incorrect.{0,12}password|wrong.{0,12}password/i.test(String(message || ""))
// P0-7: 「明天再来」不再独立成立；必须同时含已签到/已领取语义，失败或名额用完文案不得被判 already。
export const alreadyMessage = (message) => /(?:今日|今天|本轮)?(?:已经|已)(?:经)?(?:完成)?(?:签到|签过|签了|领取)|重复签到|already\s+(?:been\s+)?(?:checked[ -]?in|signed[ -]?in|claimed)|already.{0,20}(?:check.?in|sign.?in|claim)/i.test(String(message || ""))
export const disabledMessage = (message) => /签到.{0,8}(未启用|未开启|已关闭|已暂停|不可用)|check.?in.{0,20}(disabled|not enabled|paused)/i.test(String(message || ""))
export const verificationMessage = (message) => /验证码|人机|浏览器验证|captcha|challenge|验证失败|安全验证|security check|turnstile|just a moment|checking your browser/i.test(String(message || ""))

// P1-10: 业务码与布尔的宽松成功判定，接受 0/"0"、true/"true"/1/"1"；显式失败优先。
const SUCCESS_FLAGS = new Set([true, "true", 1, "1"])
const SUCCESS_CODES = new Set([0, "0"])
const FAILURE_FLAGS = new Set([false, "false", 0, "0"])
export const isExplicitFailure = (data) => Boolean(data && typeof data === "object" && !Array.isArray(data) && FAILURE_FLAGS.has(data.success))
export function isSuccessBody(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  if (FAILURE_FLAGS.has(data.success)) return false
  if (SUCCESS_FLAGS.has(data.success)) return true
  if (data.code !== undefined && data.code !== null && SUCCESS_CODES.has(data.code)) return true
  return false
}

// P2: 可中断 sleep；取消时立即 resolve，由调用方检查 signal.aborted 收尾。
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    let timer = null
    const done = () => { if (timer !== null) clearTimeout(timer); signal?.removeEventListener?.("abort", onAbort); resolve() }
    const onAbort = () => done()
    timer = setTimeout(done, ms)
    timer.unref?.()
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

// P2: Retry-After 解析（秒或 HTTP-date），设上下界，避免畸形值导致无限等待或零退避。
export const RETRY_AFTER_MIN_MS = 250
export const RETRY_AFTER_MAX_MS = 120_000
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (typeof value !== "string" || !value.trim()) return null
  const text = value.trim()
  let ms
  if (/^\d+$/.test(text)) {
    ms = Number(text) * 1000
  } else {
    const date = Date.parse(text)
    if (!Number.isFinite(date)) return null
    ms = date - nowMs
  }
  if (!Number.isFinite(ms)) return null
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, ms))
}

function responseCookies(headers) {
  const separate = headers?.getSetCookie?.()
  if (Array.isArray(separate)) return separate.filter((value) => typeof value === "string")
  const combined = headers?.get?.("set-cookie")
  // Legacy Headers 可能用 ", " 合并多个字段。只按「逗号+空白+新 cookie-name=」这一约定分隔符拆分；
  // 值内部无空格的裸逗号不是分隔符，Expires 日期里的逗号后面也不会跟 cookie-name=。
  return typeof combined === "string" ? combined.split(/,\s+(?=[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/) : []
}

function parseSessionCookie(line, source, now) {
  const [pair, ...parts] = line.split(";")
  const equal = pair.indexOf("=")
  if (equal < 1) return null
  const name = pair.slice(0, equal).trim()
  const value = pair.slice(equal + 1).trim()
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\x00-\x20\x7f;,]/.test(value)) return null
  const attrs = new Map(parts.map((part) => {
    const i = part.indexOf("=")
    return i < 0 ? [part.trim().toLowerCase(), ""] : [part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim()]
  }))
  const domain = (attrs.get("domain") || source.hostname).replace(/^\./, "").toLowerCase()
  const host = source.hostname.toLowerCase()
  if (host !== domain && !host.endsWith("." + domain)) return null
  const defaultPath = source.pathname.slice(0, source.pathname.lastIndexOf("/")) || "/"
  const path = attrs.get("path")?.startsWith("/") ? attrs.get("path") : defaultPath
  const secure = attrs.has("secure")
  if (secure && source.protocol !== "https:") return null
  if (name.startsWith("__Secure-") && !secure) return null
  if (name.startsWith("__Host-") && (!secure || attrs.has("domain") || path !== "/")) return null
  let expiresAt = Infinity
  const maxAge = attrs.get("max-age")
  if (/^-?\d+$/.test(maxAge || "") && Number.isFinite(Number(maxAge))) {
    expiresAt = Number(maxAge) <= 0 ? 0 : now + Math.min(Number(maxAge), 1e12) * 1000
  } else if (attrs.has("expires")) {
    const date = Date.parse(attrs.get("expires"))
    if (Number.isFinite(date)) expiresAt = date
  }
  return { name, value, domain, path, secure, expiresAt }
}

// P1-9: undici 在 redirect:error 时抛 TypeError("fetch failed")，cause 为 "unexpected redirect"。
function isRedirectError(error) {
  const causeMessage = String(error?.cause?.message || "")
  const message = String(error?.message || "")
  return /unexpected redirect/i.test(causeMessage) || /\bredirect\b/i.test(message) || /ERR_FR_TOO_MANY_REDIRECTS/i.test(String(error?.code || ""))
}
function redirectLocationOf(error) {
  return error?.location || error?.cause?.location || error?.response?.headers?.get?.("location") || null
}
const LOGIN_REDIRECT = /\/(?:login|signin|sign-in|auth|user\/login|account\/login|session\/new)(?:\?|#|$)/i

export function createTransport({ site, fetchImpl = fetch, signal, timeoutMs = 15_000, defaultHeaders = {}, now = Date.now, sleep: sleepImpl = sleep } = {}) {
  if (!site || !site.origin) throw new Error("site is required")
  const origin = site.origin
  // Per-operation and opt-in: never adopt error/challenge cookies or share sessions across accounts.
  const sessionCookies = new Map()
  function cookieHeader(url) {
    return [...sessionCookies.values()]
      .filter((cookie) => cookie.expiresAt > now() && (!cookie.secure || url.protocol === "https:")
        && (url.pathname === cookie.path || (url.pathname.startsWith(cookie.path) && (cookie.path.endsWith("/") || url.pathname[cookie.path.length] === "/"))))
      .sort((a, b) => b.path.length - a.path.length)
      .map((cookie) => `${cookie.name}=${cookie.value}`).join("; ")
  }
  function acceptCookies(res) {
    if (!res?.ok || !res.jsonValid || res.data?.success !== true) return false
    let source
    try { source = new URL(res.requestUrl) } catch { return false }
    if (source.origin !== origin || isPrivateUrl(source.href)) return false
    for (const line of res.setCookies || []) {
      const cookie = parseSessionCookie(line, source, now())
      if (!cookie) continue
      const key = `${cookie.name};${cookie.domain};${cookie.path}`
      if (cookie.expiresAt <= now()) sessionCookies.delete(key)
      else sessionCookies.set(key, cookie)
    }
    return sessionCookies.size > 0
  }

  async function rawFetch(path, method = "GET", extraHeaders = {}, body, { onDispatch } = {}) {
    if (signal?.aborted) return { aborted: true, dispatched: false }
    let url
    try { url = new URL(path, origin) } catch { return { blocked: true } }
    if (url.origin !== origin || isPrivateUrl(url.href)) return { blocked: true }
    const controller = new AbortController()
    let timedOut = false
    // 计时器 unref，避免钉住进程；signal abort 时同步清掉（timer 可能尚未赋值，用可变变量 + 守卫）。
    let timer = null
    const onAbort = () => { if (timer !== null) clearTimeout(timer); try { controller.abort() } catch {} }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    timer.unref?.()
    const headers = {
      Accept: "application/json",
      "Cache-Control": "no-cache, no-store",
      ...(method === "POST" ? { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" } : {}),
      ...(cookieHeader(url) ? { Cookie: cookieHeader(url) } : {}),
      ...defaultHeaders,
      ...extraHeaders,
    }
    const startedAt = now()
    // P1-3: dispatched 在调用 fetchImpl 前置 true；已派发后的取消是 ambiguous，不得当作未提交。
    let dispatched = false
    const send = (redirectMode) => {
      dispatched = true
      try { onDispatch?.() } catch {}
      return fetchImpl(url.href, {
        method,
        cache: "no-store",
        redirect: redirectMode,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      })
    }
    try {
      let response = await send("error")
      // P2: 只读 GET 遇 429/5xx 且带 Retry-After，可在剩余预算内按它重试一次；POST 绝不自动重试。
      if (method === "GET" && (response.status === 429 || response.status >= 500)) {
        const retryAfterMs = parseRetryAfter(response.headers?.get?.("retry-after"), now())
        const remaining = timeoutMs - (now() - startedAt)
        if (retryAfterMs !== null && retryAfterMs < remaining && !signal?.aborted && !timedOut) {
          await sleepImpl(retryAfterMs, signal)
          if (!signal?.aborted && !timedOut) response = await send("error")
        }
      }
      const text = await response.text()
      let data = null
      let jsonValid = false
      try {
        data = JSON.parse(text)
        jsonValid = Boolean(data && typeof data === "object" && !Array.isArray(data))
      } catch { jsonValid = false }
      return {
        ok: Boolean(response.ok), status: Number(response.status) || 0, text,
        data: jsonValid ? data : null, jsonValid, rawParsed: data,
        message: jsonValid ? clean(typeof data.message === "string" ? data.message : typeof data.msg === "string" ? data.msg : typeof data.error === "string" ? data.error : "") : "",
        code: jsonValid ? data.code : null,
        reason: jsonValid ? clean(data.reason, 80) : "",
        serverDate: response.headers?.get?.("Date") ?? null,
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after"), now()),
        requestUrl: url.href, setCookies: responseCookies(response.headers),
        dispatched: true,
      }
    } catch (error) {
      if (signal?.aborted) {
        return dispatched ? { aborted: true, posted: true, ambiguous: true, dispatched: true } : { aborted: true, dispatched: false }
      }
      // P1-9: redirect 错误不再一律 network_error；只读 GET 用一次 manual 重取读取 Location 以判定登录页。
      if (isRedirectError(error)) {
        let redirectStatus = 0
        let redirectLocation = redirectLocationOf(error)
        if (method === "GET" && !timedOut && !controller.signal.aborted) {
          try {
            const probe = await fetchImpl(url.href, { method: "GET", cache: "no-store", redirect: "manual", headers, signal: controller.signal })
            redirectStatus = Number(probe.status) || 0
            redirectLocation = probe.headers?.get?.("location") || redirectLocation
          } catch {}
        }
        return { redirectError: true, redirectStatus, redirectLocation, dispatched }
      }
      return { networkError: true, timedOut, dispatched }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
    }
  }

  function classify(res, { allowNotFound = false, allowAlreadyConflict = false } = {}) {
    const name = site.name
    if (res.aborted) {
      return { error: makeResult("cancelled", "已取消。", { posted: res.posted === true, ambiguous: res.posted === true, doNotRetry: res.posted === true, dispatched: res.dispatched === true }) }
    }
    if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
    if (res.redirectError) {
      const location = String(res.redirectLocation || "")
      if (LOGIN_REDIRECT.test(location)) {
        return { error: makeResult("login_required", `${name} 登录已失效（被重定向到登录页），请重新登录或更新凭据后补签。`, { httpStatus: res.redirectStatus || 302, retryable: true }) }
      }
      return { error: makeResult("interface_changed", "接口被重定向，未确认签到。", { httpStatus: res.redirectStatus || 302, doNotRetry: true }) }
    }
    if (res.networkError) {
      return { error: makeResult("network_error", res.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
    }
    if (allowNotFound && res.status === 404) return { notFound: true, httpStatus: 404 }
    if (!res.jsonValid) {
      if (res.status === 429 || res.status >= 500) {
        return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，稍后自动重试。" : "网站暂时不可用，稍后自动重试。", { httpStatus: res.status, retryable: true, retryAfterMs: res.retryAfterMs ?? null }) }
      }
      if (res.rawParsed !== null && (typeof res.rawParsed !== "object" || Array.isArray(res.rawParsed))) {
        return { error: makeResult("interface_changed", "网站返回的数据格式发生变化，未确认签到。", { httpStatus: res.status }) }
      }
      const challenge = /arg1|acw_sc__v2|captcha|challenge|aliyun|cloudflare|cf-chl|安全验证|人机验证|turnstile/i.test(res.text || "")
      return {
        error: makeResult(challenge || res.status === 403 ? "verification_required" : "interface_changed",
          challenge || res.status === 403 ? `请打开 ${name} 完成网页验证，再点击立即签到。` : "签到接口返回了网页，暂时无法确认结果。",
          { httpStatus: res.status, retryable: challenge || res.status >= 500 || res.status === 403 }),
      }
    }
    // P0-7: 显式失败体（success:false 等）绝不判 already。
    if (allowAlreadyConflict && !isExplicitFailure(res.data) && (res.status === 409 || res.code === 409 || res.reason === "CHECKIN_ALREADY_CLAIMED"
      || /already[_-]?(?:checked[_-]?in|claimed)/i.test(String(res.code || ""))
      || /already[_-]?(?:checked[_-]?in|claimed)/i.test(res.reason)
      || alreadyMessage(res.message))) {
      return { alreadyClaimed: true, data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate }
    }
    if ((res.status === 400 || res.status === 403) && disabledMessage(res.message)) {
      return { disabled: true, data: res.data, message: res.message, httpStatus: res.status }
    }
    // P2: 403 空 JSON 不再一律 login_required；仅 401、或 403/失败体带明确鉴权文案才判登录失效。
    if (res.status === 401 || res.code === 401
      || (res.status === 403 && isAuthMessage(res.message))
      || ((res.data.success === false || (typeof res.code === "number" && res.code !== 0)) && isAuthMessage(res.message))) {
      return { error: makeResult("login_required", `${name} 登录已失效，请重新登录或更新凭据后补签。`, { httpStatus: res.status, retryable: true }) }
    }
    if (res.status === 429 || res.status >= 500) {
      return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，稍后自动重试。" : "网站暂时不可用，稍后自动重试。", { httpStatus: res.status, retryable: true, retryAfterMs: res.retryAfterMs ?? null }) }
    }
    // 区域限制不是人机验证：淘淘AI 等站点对中国大陆出口返回 403 region_not_supported，提示切换网络而不是让用户做验证。
    if (res.status === 403 && /region_not_supported|region_restricted|Mainland China network is not available/i.test(`${res.text || ""} ${res.message || ""}`)) {
      return { error: makeResult("region_blocked", `${name} 拒绝当前网络出口（区域限制），请切换非中国大陆网络后重试。`, { httpStatus: res.status, retryable: true }) }
    }
    if (res.status === 403 || verificationMessage(res.message)) {
      return { error: makeResult("verification_required", `请打开 ${name} 完成网页验证，再点击立即签到。`, { httpStatus: res.status, retryable: true }) }
    }
    if (!res.ok) {
      return { error: makeResult("interface_changed", `签到接口返回 HTTP ${res.status}，未确认签到。`, { httpStatus: res.status }) }
    }
    return { data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate, retryAfterMs: res.retryAfterMs ?? null }
  }

  function resolveConfirmedDay(serverDate, at = now()) {
    const serverTime = Date.parse(serverDate)
    return Number.isFinite(serverTime) && Math.abs(serverTime - at) < 5 * 60_000
      ? new Date(serverTime + (8 - (site.resetHour || 0)) * 3_600_000).toISOString().slice(0, 10)
      : null
  }

  return { rawFetch, classify, resolveConfirmedDay, acceptCookies }
}
