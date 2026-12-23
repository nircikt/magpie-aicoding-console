// 轻量调度器：30s 心跳，负责多时间点定时、错过补签、按账号自定义计划与重试、额度延迟复核。
// 进程内串行执行；持久化的 completed/autoSlots/accountRetry/retry/balanceReview 决定下次到期时间。
// 兼容旧版 autoPeriod（单时间点字符串日界）；单时间点且无自定义账号时保持原有落盘语义。
import { SITES } from "./sites.mjs"
import {
  dayKey, scheduledSlotsToday, scheduledSlotsForDay, nextSiteScheduledAt, nextScheduledAt,
  isSiteEnabled, catchUpWindowMs, normalizeSettings, DAY_MS,
} from "./state.mjs"

const AUTOMATABLE = new Set(["supported-server", "experimental"])

export const slotKeyOf = (siteId, slot) => `${siteId}:${slot}`
export const accountSlotKeyOf = (siteId, slot, accountId) => `${siteId}:${slot}:${accountId}`

function customSettings(account, settings) {
  return {
    ...settings,
    times: account.schedule?.times ?? settings.times,
    days: account.schedule?.days ?? settings.days,
  }
}

function dueSlots(settings, ts, siteId) {
  const window = catchUpWindowMs(settings)
  // 只补签当前周期内的漏检时间点：跨日/跨周期的旧奖励不应被新周期补领。
  return scheduledSlotsForDay(settings, ts, siteId)
    .filter((slot) => slot <= ts && ts - slot <= window)
}

export function createScheduler({ store, now = Date.now, tickMs = 30_000, log = () => {}, runCheckin, runProbe }) {
  let timer = null
  let busy = false
  // 自动跑失败时不要每 30s 重试同一站点：记一个进程内退避，避免把上游打爆。
  const autoFailure = new Map()
  const AUTO_FAILURE_BACKOFF_MS = 60_000

  async function tick() {
    if (busy) return
    busy = true
    try {
      const ts = now()
      const state = store.read()
      const settings = normalizeSettings(state.settings)
      for (const site of SITES) {
        // 每个站点独立 try：一站抛错不能把后面所有站点的当日签到一起跳过。
        try {
          if (!AUTOMATABLE.has(site.capability) || !isSiteEnabled(settings, site.id)) continue
          const siteState = state.sites[site.id] || {}
          const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
          if (!accounts.length) continue
          const period = dayKey(ts, site.id)
          const autoSlots = Array.isArray(siteState.autoSlots) ? siteState.autoSlots : []
          const completed = siteState.completed || {}

          // 1) 按账号独立重试优先于站点级重试与每日计划。
          const customRetry = Object.entries(siteState.accountRetry || {})
            .filter(([accountId, plan]) => plan && plan.day === period && Number.isFinite(plan.at) && plan.at <= ts
              && accounts.some((a) => a.id === accountId))
          if (customRetry.length) {
            for (const [accountId] of customRetry) {
              await runCheckin(site.id, { reason: "retry", accountIds: [accountId], slotKeys: [] })
            }
            continue
          }

          // 2) 站点级遗留重试。
          const dueRetry = siteState.retry && siteState.retry.day === period && siteState.retry.at <= ts
          if (dueRetry) {
            await runCheckin(site.id, { reason: "retry" })
            continue
          }

          const hasCustom = accounts.some((a) => a.schedule && a.schedule.mode !== "inherit")
          const legacySimple = settings.times.length <= 1 && settings.days.length === 7 && !hasCustom
          if (legacySimple && siteState.autoPeriod === period) continue

          // 3) 收集所有到期时间点（站点全局 + 各账号自定义），按时间点分组执行。
          const bySlot = new Map()
          const addDue = (slot, accountId, slotKey) => {
            if (completed[accountId] === period) return
            let group = bySlot.get(slot)
            if (!group) { group = { ids: new Set(), keys: new Set() }; bySlot.set(slot, group) }
            group.ids.add(accountId)
            group.keys.add(slotKey)
          }
          const globalSlots = dueSlots(settings, ts, site.id)
          const inheritAccounts = accounts.filter((a) => !a.schedule || a.schedule.mode === "inherit")
          for (const slot of globalSlots) {
            const key = slotKeyOf(site.id, slot)
            for (const account of inheritAccounts) {
              if (!autoSlots.includes(key)) addDue(slot, account.id, key)
            }
          }
          for (const account of accounts) {
            if (!account.schedule || account.schedule.mode !== "custom") continue
            const own = customSettings(account, settings)
            for (const slot of dueSlots(own, ts, site.id)) {
              const key = accountSlotKeyOf(site.id, slot, account.id)
              if (!autoSlots.includes(key)) addDue(slot, account.id, key)
            }
          }

          for (const [slot, group] of [...bySlot.entries()].sort((a, b) => a[0] - b[0])) {
            const failedAt = autoFailure.get(site.id)
            if (failedAt && ts - failedAt < AUTO_FAILURE_BACKOFF_MS) continue
            const slotKeys = [...group.keys]
            // 先跑再落 autoSlots：跑之前落盘，一次异常或崩溃就会让整个时间点不再补跑。
            const results = await runCheckin(site.id, { reason: "auto", accountIds: [...group.ids], slotKeys, slot })
            autoFailure.delete(site.id)
            if (Array.isArray(results)) {
              store.updateSite(site.id, (s) => {
                s.autoSlots = [...new Set([...(Array.isArray(s.autoSlots) ? s.autoSlots : []), ...slotKeys])].slice(-60)
                if (legacySimple && inheritAccounts.length === accounts.length) s.autoPeriod = period
              })
            }
          }
        } catch (error) {
          autoFailure.set(site.id, ts)
          log("error", `scheduler ${site.id}: ${error?.message ?? error}`)
        }
      }
      const fresh = store.read()
      for (const site of SITES) {
        try {
          const review = fresh.sites[site.id]?.balanceReview
          if (!review || !Number.isFinite(review.at) || review.at > ts) continue
          const account = fresh.accounts.find((a) => a.id === review.accountId && a.siteId === site.id && a.enabled)
          if (!account) { store.updateSite(site.id, (s) => { s.balanceReview = null }); continue }
          await runProbe(site.id, account.id, { reason: "balance-review" })
        } catch (error) {
          log("error", `scheduler review ${site.id}: ${error?.message ?? error}`)
        }
      }
    } catch (error) {
      log("error", `scheduler: ${error?.message ?? error}`)
    } finally { busy = false }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => { tick().catch(() => {}) }, tickMs)
    timer.unref?.()
  }
  function stop() { if (timer) clearInterval(timer); timer = null }

  function nextDue(ts = now()) {
    const state = store.read()
    const settings = normalizeSettings(state.settings)
    const out = {}
    for (const site of SITES) {
      const siteState = state.sites[site.id] || {}
      const automatable = AUTOMATABLE.has(site.capability) && isSiteEnabled(settings, site.id)
      let nextAt = automatable ? nextSiteScheduledAt(settings, ts, site.id) : null
      if (automatable) {
        for (const account of state.accounts) {
          if (account.siteId !== site.id || !account.enabled || account.schedule?.mode !== "custom") continue
          const candidate = nextSiteScheduledAt(customSettings(account, settings), ts, site.id)
          if (candidate !== null && (nextAt === null || candidate < nextAt)) nextAt = candidate
        }
      }
      out[site.id] = {
        nextAt,
        retryAt: siteState.retry?.at ?? null,
        reviewAt: siteState.balanceReview?.at ?? null,
        running: null,
      }
    }
    return out
  }

  return { start, stop, tick, nextDue, get busy() { return busy } }
}

export { nextScheduledAt }
