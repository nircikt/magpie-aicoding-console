// 协议共享传输层：origin 精确校验、15s 超时、redirect:error、JSON/HTML/HTTP 错误分类。
import { isPrivateUrl } from "../sites.mjs"
import { makeResult } from "../result.mjs"

export const clean = (value, limit = 240) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "")
export const validId = (value) => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0
export const quota = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null)
export const usdToQuota = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 500_000) : null)

export const isAuthMessage = (message) => /未登录|请.{0,3}登录|登录.{0,6}(过期|失效)|会话.{0,6}(过期|失效)|身份.{0,4}(无效|验证)|无权|access denied|unauthori[sz]ed|not logged|login required|session expired|invalid.{0,12}(session|user|token|auth)/i.test(String(message || ""))
export const isWrongCredentialsMessage = (message) => /用户名或密码错误|密码错误|账号或密码|密码不正确|用户不存在|invalid.{0,12}(username|password|credential)|incorrect.{0,12}password|wrong.{0,12}password/i.test(String(message || ""))
export const alreadyMessage = (message) => /(?:今日|今天|本轮)?(?:已经|已)(?:经)?(?:完成)?(?:签到|签过|签了|领取)|重复签到|明天.{0,8}再(?:来|领)|already\s+(?:been\s+)?(?:checked[ -]?in|signed[ -]?in|claimed)|already.{0,20}(?:check.?in|sign.?in|claim)/i.test(String(message || ""))
export const disabledMessage = (message) => /签到.{0,8}(未启用|未开启|已关闭|已暂停|不可用)|check.?in.{0,20}(disabled|not enabled|paused)/i.test(String(message || ""))
export const verificationMessage = (message) => /验证码|人机|浏览器验证|captcha|challenge|验证失败|安全验证|security check|turnstile|just a moment|checking your browser/i.test(String(message || ""))

export function createTransport({ site, fetchImpl = fetch, signal, timeoutMs = 15_000, defaultHeaders = {} } = {}) {
  if (!site || !site.origin) throw new Error("site is required")
  const origin = site.origin

  async function rawFetch(path, method = "GET", extraHeaders = {}, body) {
    if (signal?.aborted) return { aborted: true }
    let url
    try { url = new URL(path, origin) } catch { return { blocked: true } }
    if (url.origin !== origin || isPrivateUrl(url.href)) return { blocked: true }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    const onAbort = () => { try { controller.abort() } catch {} }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    try {
      const response = await fetchImpl(url.href, {
        method,
        cache: "no-store",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache, no-store",
          ...(method === "POST" ? { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" } : {}),
          ...defaultHeaders,
          ...extraHeaders,
        },
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      })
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
      }
    } catch {
      if (signal?.aborted) return { aborted: true }
      return { networkError: true, timedOut }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
    }
  }

  function classify(res, { allowNotFound = false, allowAlreadyConflict = false } = {}) {
    const name = site.name
    if (res.aborted) return { error: makeResult("cancelled", "已取消。") }
    if (res.blocked) return { error: makeResult("interface_changed", "站点地址未通过安全校验，未发起请求。", { doNotRetry: true }) }
    if (res.networkError) {
      return { error: makeResult("network_error", res.timedOut ? "请求超时，稍后自动重试。" : "网络连接失败或超时，稍后自动重试。", { retryable: true }) }
    }
    if (allowNotFound && res.status === 404) return { notFound: true, httpStatus: 404 }
    if (!res.jsonValid) {
      if (res.status === 429 || res.status >= 500) {
        return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，稍后自动重试。" : "网站暂时不可用，稍后自动重试。", { httpStatus: res.status, retryable: true }) }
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
    if (allowAlreadyConflict && (res.status === 409 || res.code === 409 || res.reason === "CHECKIN_ALREADY_CLAIMED"
      || /already[_-]?(?:checked[_-]?in|claimed)/i.test(String(res.code || ""))
      || /already[_-]?(?:checked[_-]?in|claimed)/i.test(res.reason)
      || alreadyMessage(res.message))) {
      return { alreadyClaimed: true, data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate }
    }
    if ((res.status === 400 || res.status === 403) && disabledMessage(res.message)) {
      return { disabled: true, data: res.data, message: res.message, httpStatus: res.status }
    }
    if (res.status === 401 || res.code === 401
      || (res.status === 403 && !verificationMessage(res.message))
      || ((res.data.success === false || (typeof res.code === "number" && res.code !== 0)) && isAuthMessage(res.message))) {
      return { error: makeResult("login_required", `${name} 登录已失效，请重新登录或更新凭据后补签。`, { httpStatus: res.status, retryable: true }) }
    }
    if (res.status === 429 || res.status >= 500) {
      return { error: makeResult("server_error", res.status === 429 ? "网站请求过于频繁，稍后自动重试。" : "网站暂时不可用，稍后自动重试。", { httpStatus: res.status, retryable: true }) }
    }
    if (res.status === 403 || verificationMessage(res.message)) {
      return { error: makeResult("verification_required", `请打开 ${name} 完成网页验证，再点击立即签到。`, { httpStatus: res.status, retryable: true }) }
    }
    if (!res.ok) {
      return { error: makeResult("interface_changed", `签到接口返回 HTTP ${res.status}，未确认签到。`, { httpStatus: res.status }) }
    }
    return { data: res.data, message: res.message, httpStatus: res.status, serverDate: res.serverDate }
  }

  function resolveConfirmedDay(serverDate, now = Date.now()) {
    const serverTime = Date.parse(serverDate)
    return Number.isFinite(serverTime) && Math.abs(serverTime - now) < 5 * 60_000
      ? new Date(serverTime + (8 - (site.resetHour || 0)) * 3_600_000).toISOString().slice(0, 10)
      : null
  }

  return { rawFetch, classify, resolveConfirmedDay }
}
