// 站点注册表与安全分类。独立管理面板的事实层，不作为 provider 暴露模型。
// 协议与站点元数据以 anyrouter-auto-checkin 的实测表为唯一事实源；其余站点标注 capability。
export const SERVICE = "magpie-aicoding-console"
export const DEFAULT_PORT = 3527
export const VERSION = "2.6.0"
export const KEY_HEADER = "x-acb-key"
export const DEFAULT_SITE_ID = "omniai"
export const TIME_ZONE = "Asia/Shanghai"

export const SITES = Object.freeze([
  Object.freeze({
    id: "anyrouter", name: "AnyRouter", origin: "https://anyrouter.top", protocol: "newapi",
    capability: "supported-server", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, scheduleNote: "每日 00:00 重置 · 全站有阿里云 ESA WAF，自动请求需导入含 acw_sc__v2 的整段浏览器 Cookie；被挑战时改为浏览器手动签到",
  }),
  Object.freeze({
    id: "omniai", name: "OmniAi", origin: "https://sub.omniai.cc", protocol: "sub2api-custom-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/custom/daily-checkin", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "xingchi", name: "星驰API", origin: "https://xingchiapi.com", protocol: "sub2api-user-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/dashboard", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "chatflows", name: "ChatflowsAI", origin: "https://ai.chatflowsai.com", protocol: "sub2api-custom-checkin",
    capability: "supported-server", resetHour: 12, checkinPath: "/custom/daily-checkin", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 12:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "agentrouter", name: "AgentRouter", origin: "https://agentrouter.org", protocol: "newapi-relogin",
    capability: "supported-server", resetHour: 0, checkinPath: "/console", balancePath: "/api/user/self",
    authKinds: ["userPassword", "bearer"], verified: true, requiresCredentials: true, scheduleNote: "每日 00:00 重置 · 密码路径可重登签到；浏览器令牌只刷新余额；开启 Turnstile 时只能手动",
  }),
  Object.freeze({
    id: "qingxiang", name: "轻享AI", origin: "https://gogo.aiqingxiang.xyz", protocol: "sub2api-check-in",
    capability: "supported-server", resetHour: 0, checkinPath: "/check-in", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "keyruo", name: "KEY RUO", origin: "https://web.telegram.org", protocol: "telegram-bot-checkin",
    capability: "manual-only", resetHour: 0, checkinPath: "/k/#@keyruobot", balancePath: null,
    authKinds: ["browserOnly"], verified: true, botUsername: "keyruobot", triggerCommand: "/start",
    scheduleNote: "Telegram 机器人签到依赖浏览器登录态与聊天按钮，只能在浏览器打开完成",
  }),
  Object.freeze({
    id: "apifuli", name: "AI福利站", origin: "https://apifuli.com", protocol: "sub2api-redeem-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/checkin", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "jarvis", name: "贾维斯", origin: "https://jarvisai.to", protocol: "sub2api-perks-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/custom/perks", balancePath: "/api/v1/auth/me",
    authKinds: ["refresh", "bearer"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
  }),
  Object.freeze({
    id: "openastra", name: "OpenAstra", origin: "https://www.openastra.cloud", protocol: "newapi",
    capability: "supported-server", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, balanceSymbol: "🍥",
    scheduleNote: "每日 00:00 重置 · New API 签到接口已确认启用 · 500,000 quota = 1 🍥",
  }),
  Object.freeze({
    id: "nbapi", name: "NBAPI", origin: "https://nbapi.moyuhut.top", protocol: "nbapi-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/checkin", balancePath: "/api/v1/user/profile",
    authKinds: ["bearer"], verified: true, scheduleNote: "每日签到 · Bearer 访问令牌 · 美元余额按 500,000 = $1 换算",
  }),
  Object.freeze({
    id: "apicn", name: "API.CN.COM", origin: "https://api.cn.com", protocol: "newapi",
    capability: "balance-only", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, scheduleNote: "仅额度 · 站点 turnstile_check=true，签到 POST 必须带真实 Turnstile token，纯 HTTP 无法自动；余额可自动刷新，签到请在浏览器手动完成",
  }),
  Object.freeze({
    id: "freegg", name: "FreeGG", origin: "https://freegg.app", protocol: "newapi",
    capability: "balance-only", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, scheduleNote: "仅额度 · 站点当前 checkin_enabled=false，不进入每日自动签到；turnstile_check=true，签到 POST 需真实 Turnstile token，开启签到后纯 HTTP 仍不能自动完成。余额可自动刷新（500,000 quota = $1），须同时确认签到开启且关闭 Turnstile 并实测成功后再评估转自动",
  }),
  Object.freeze({
    id: "taotao", name: "淘淘AI", origin: "https://aittbb.com", protocol: "newapi",
    capability: "balance-only", resetHour: 0, checkinPath: "/dashboard/overview", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, balanceSymbol: "¥",
    scheduleNote: "仅额度 · 站点当前 checkin_enabled=false，不进入每日自动签到；余额仍可刷新（500,000 quota = ¥1）· 当前拒绝中国大陆网络出口，额度刷新需非 CN 网络；站点开启签到并实测成功后再改回自动",
  }),
  Object.freeze({
    id: "seanai", name: "Sean AI", origin: "https://free.supxh.xin", protocol: "seanai-checkin",
    capability: "supported-server", resetHour: 0, checkinPath: "/dashboard", balancePath: "/api/auth/me",
    authKinds: ["userPassword", "cookie"], verified: true,
    scheduleNote: "每日签到 · 支持 Cookie 或账号密码自动登录（/api/auth/login）· 以站点 hasSignedInToday 为准",
  }),
  Object.freeze({
    id: "chatanywhere", name: "ChatAnywhere", origin: "https://chatanywhere.tech", protocol: "manual-only",
    capability: "manual-only", resetHour: 0, checkinPath: "/console/overview", balancePath: "/api/console/overview",
    balanceMethod: "POST", quotaFields: ["balance"], balanceScale: 1, balanceSymbol: "", balanceSuffix: " CA",
    authKinds: ["browserOnly", "bearer"], verified: true,
    scheduleNote: "无每日签到接口 · 可读取概览余额与免费额度（7 天点数 / 24 小时请求数）· 免费 Key 需在网页绑定 GitHub 领取",
  }),
])

// 无原型字典：普通对象会把 "__proto__"/"constructor" 当成命中的站点，
// 让幽灵站点一路穿过路由、存储与调度。这里从源头断掉。
export const SITE_BY_ID = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(SITES.map((s) => [s.id, s]))))

export function getSite(siteId) {
  return (typeof siteId === "string" && Object.hasOwn(SITE_BY_ID, siteId) ? SITE_BY_ID[siteId] : null) ?? null
}

export function findSiteByUrl(value) {
  try {
    const u = new URL(value)
    return SITES.find((s) => s.origin === u.origin) ?? null
  } catch { return null }
}

export function isSiteUrl(value, siteId) {
  const matched = findSiteByUrl(value)
  if (!matched) return false
  return siteId ? matched.id === siteId : true
}

const SUCCESS = /claimed|签到成功|领取成功|已到账|success|granted/i
const ALREADY = /already|已签|已领取|claimed today|claim_result["':\s]*2|CHECKIN_ALREADY_CLAIMED/i
const AUTH = /未登录|login required|unauthor|token expired|session expired/i
const CAPTCHA = /captcha|challenge|cloudflare|turnstile|verification|验证码|人机|安全验证/i
const QUOTA = /quota.?exhaust|名额|用完|out of stock|sold out/i
const HTML = /^\s*<(?:!doctype|html|head|body)/i

// 仅用于通用 bearer-claim 站点；newapi/sub2api/relogin 由各自适配器精确判定。
export function classify(status, payload = {}) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? {})
  const body = payload && typeof payload === "object" ? payload : {}
  const message = typeof body.message === "string" ? body.message : typeof body.msg === "string" ? body.msg : ""
  if (HTML.test(text) || HTML.test(message)) return status === 403 ? "verification_required" : "interface_changed"
  if (status === 401) return "login_required"
  if (status === 409) return "already"
  if (ALREADY.test(text)) return "already"
  if (CAPTCHA.test(text)) return "verification_required"
  if (status === 403) return "verification_required"
  if (QUOTA.test(text)) return "quota_exhausted"
  if (status >= 500) return "server_error"
  if (status >= 200 && status < 300) {
    if (body.success === false) return "failure"
    if (SUCCESS.test(text)) return "success"
    return "inactive"
  }
  return "interface_changed"
}

export function isPrivateUrl(url) {
  try {
    const u = new URL(url)
    if (!["http:", "https:"].includes(u.protocol)) return true
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    if (!host) return true
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true
    if (host === "::1" || host === "::" || host === "0:0:0:0:0:0:0:1") return true
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateIPv4(mapped[1])
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateIPv4(host)
    return false
  } catch { return true }
}

function isPrivateIPv4(host) {
  const parts = host.split(".").map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}
