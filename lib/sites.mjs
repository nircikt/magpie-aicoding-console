// 站点注册表与安全分类。独立管理面板的事实层，不作为 provider 暴露模型。
// 协议与站点元数据以 anyrouter-auto-checkin 的实测表为唯一事实源；其余站点标注 capability。
export const SERVICE = "magpie-aicoding-console"
export const DEFAULT_PORT = 3527
export const VERSION = "2.0.1"
export const KEY_HEADER = "x-acb-key"
export const DEFAULT_SITE_ID = "anyrouter"
export const TIME_ZONE = "Asia/Shanghai"

export const SITES = Object.freeze([
  Object.freeze({
    id: "anyrouter", name: "AnyRouter", origin: "https://anyrouter.top", protocol: "newapi",
    capability: "supported-server", resetHour: 0, checkinPath: "/profile", balancePath: "/api/user/self",
    authKinds: ["bearer", "cookie"], verified: true, scheduleNote: "每日 00:00 重置（北京时间）",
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
    authKinds: ["userPassword"], verified: true, requiresCredentials: true, scheduleNote: "每日 00:00 重置 · 需退出重登；开启 Turnstile 时只能手动",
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
    id: "codebuddy-cn", name: "CodeBuddy CN", origin: "https://www.codebuddy.cn", protocol: "bearer-claim",
    capability: "experimental", resetHour: 0, checkinPath: "/v2/billing/meter/daily-checkin", balancePath: null,
    statusPath: "/v2/billing/meter/checkin-activity-status", authKinds: ["bearer"], verified: false,
    scheduleNote: "通用 Bearer 领取接口，未经一手协议校准，结果以站点返回为准",
  }),
  Object.freeze({
    id: "minimax", name: "MiniMax", origin: "https://agent.minimax.cn", protocol: "bearer-claim",
    capability: "experimental", resetHour: 0, checkinPath: "/minimax-cloud/api/v1/signin/claim", balancePath: null,
    statusPath: "/minimax-cloud/api/v1/signin/status", authKinds: ["bearer"], verified: false,
    scheduleNote: "通用 Bearer 领取接口，未经一手协议校准，结果以站点返回为准",
  }),
  Object.freeze({
    id: "zcode", name: "ZCode", origin: "https://zcode.z.ai", protocol: "bearer-claim",
    capability: "experimental", resetHour: 0, checkinPath: "/api/v1/zcode-plan/billing/claim", balancePath: null,
    statusPath: "/api/v1/zcode-plan/billing/current", authKinds: ["bearer"], verified: false, clientHeaders: true,
    scheduleNote: "需 ZCode 客户端身份头；未经一手协议校准，结果以站点返回为准",
  }),
  Object.freeze({
    id: "codearts", name: "CodeArts", origin: "https://snap-access.cn-north-4.myhuaweicloud.com", protocol: "manual-only",
    capability: "manual-only", resetHour: 0, checkinPath: "/v1/ops/claim", balancePath: null,
    statusPath: "/v1/ops/delivery?channel=IDE", authKinds: ["browserOnly"], verified: false,
    scheduleNote: "需要华为云 HMAC 签名，当前版本不自动签到，请在浏览器打开完成",
  }),
  Object.freeze({
    id: "stepcode", name: "StepCode", origin: "https://api.stepfun.com", protocol: "bearer-claim",
    capability: "balance-only", resetHour: 0, checkinPath: null, balancePath: "/step_plan/v1/usage",
    authKinds: ["bearer"], verified: false, scheduleNote: "仅支持只读额度查询，没有签到接口",
  }),
])

export const SITE_BY_ID = Object.freeze(Object.fromEntries(SITES.map((s) => [s.id, s])))

export function getSite(siteId) {
  return SITE_BY_ID[siteId] ?? null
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
