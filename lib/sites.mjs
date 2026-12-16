// 站点注册表与安全分类。独立管理面板的事实层，不作为 provider 暴露模型。
export const SERVICE = "magpie-aicoding-console"
export const DEFAULT_PORT = 3527
export const VERSION = "1.0.0"
export const KEY_HEADER = "x-acb-key"

export const SITES = [
  { id: "anyrouter", name: "AnyRouter", kind: "newapi", origin: "https://anyrouter.top", checkin: "/api/user/checkin", balance: "/api/user/self", quotaFields: ["quota", "balance", "credit"] },
  { id: "omniai", name: "OmniAI", kind: "sub2api", origin: "https://sub.omniai.cc", checkin: "/custom/daily-checkin", balance: "/api/v1/auth/me" },
  { id: "xingchi", name: "星驰", kind: "sub2api", origin: "https://api.xingchi.ai", checkin: "/api/v1/check-in", balance: "/api/v1/user/info" },
  { id: "chatflows", name: "ChatFlows", kind: "sub2api", origin: "https://chatflows.ai", checkin: "/custom/daily-checkin", balance: "/api/v1/user/info", resetHour: 12 },
  { id: "agentrouter", name: "AgentRouter", kind: "newapi", origin: "https://agentrouter.org", checkin: "/api/user/checkin", balance: "/api/user/self" },
  { id: "qingxiang", name: "轻享", kind: "sub2api", origin: "https://qingxiangapi.com", checkin: "/check-in", balance: "/api/v1/user/info" },
  { id: "keyruo", name: "KeyRuo", kind: "telegram", origin: "https://t.me/keyruobot", command: "/start" },
  { id: "apifuli", name: "AI 福利站", kind: "sub2api", origin: "https://apifuli.com", checkin: "/checkin", balance: "/api/v1/user/info" },
  { id: "jarvis", name: "Jarvis", kind: "sub2api", origin: "https://jarvis.ai", checkin: "/perks/api/checkin", balance: "/perks/api/status" },
  { id: "codebuddy-cn", name: "CodeBuddy CN", kind: "bearer", origin: "https://www.codebuddy.cn", checkin: "/v2/billing/meter/daily-checkin", status: "/v2/billing/meter/checkin-activity-status" },
  { id: "minimax", name: "MiniMax", kind: "bearer", origin: "https://agent.minimax.cn", checkin: "/minimax-cloud/api/v1/signin/claim", status: "/minimax-cloud/api/v1/signin/status" },
  { id: "zcode", name: "ZCode", kind: "client", origin: "https://zcode.z.ai", checkin: "/api/v1/zcode-plan/billing/claim", status: "/api/v1/zcode-plan/billing/current" },
  { id: "codearts", name: "CodeArts", kind: "hmac", origin: "https://snap-access.cn-north-4.myhuaweicloud.com", checkin: "/v1/ops/claim", status: "/v1/ops/delivery?channel=IDE" },
  { id: "stepcode", name: "StepCode", kind: "bearer", origin: "https://api.stepfun.com", balance: "/step_plan/v1/usage" },
]

export const SITE_BY_ID = Object.fromEntries(SITES.map((s) => [s.id, s]))

const SUCCESS = /claimed|签到成功|领取成功|已到账|success|granted/i
const ALREADY = /already|已签|已领取|claimed today|claim_result["':\s]*2/i
const AUTH = /未登录|login required|unauthor|401|token expired/i
const CAPTCHA = /captcha|challenge|cloudflare|verification|验证码|人机/i
const QUOTA = /quota.?exhaust|名额|用完|out of stock|sold out/i

export function classify(status, payload = {}) {
  const text = JSON.stringify(payload)
  if (status === 401 || AUTH.test(text)) return "login_required"
  if (status === 403 || CAPTCHA.test(text)) return "verification_required"
  if (status === 409 || ALREADY.test(text)) return "already"
  if (QUOTA.test(text)) return "quota_exhausted"
  if (status >= 500) return "server_error"
  if (status >= 200 && status < 300) {
    if (ALREADY.test(text)) return "already"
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
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
    if (/^169\.254\./.test(host) || /^0\./.test(host)) return true
    return false
  } catch { return true }
}
