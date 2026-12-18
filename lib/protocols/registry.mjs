// 协议注册表：站点 protocol 字段 → 适配器。所有适配器实现 { checkin, readBalance }。
import * as newapi from "./newapi.mjs"
import * as sub2api from "./sub2api.mjs"
import * as relogin from "./newapi-relogin.mjs"
import * as bearer from "./bearer.mjs"
import * as seanai from "./seanai.mjs"
import * as nbapi from "./nbapi.mjs"

const REGISTRY = Object.freeze({
  newapi,
  "newapi-relogin": relogin,
  "sub2api-custom-checkin": sub2api,
  "sub2api-user-checkin": sub2api,
  "sub2api-check-in": sub2api,
  "sub2api-redeem-checkin": sub2api,
  "sub2api-perks-checkin": sub2api,
  "seanai-checkin": seanai,
  "nbapi-checkin": nbapi,
  "bearer-claim": bearer,
  "telegram-bot-checkin": bearer,
  "manual-only": bearer,
})

export const PROTOCOL_IDS = Object.freeze(Object.keys(REGISTRY))

export function getProtocol(protocolId) {
  return REGISTRY[protocolId] ?? null
}

export function protocolFor(site) {
  return site ? getProtocol(site.protocol) : null
}
