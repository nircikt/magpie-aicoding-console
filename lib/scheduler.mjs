// 轻量调度器：30s 心跳，负责每日定时、失败重试、额度延迟复核（5/30/120 分钟，最多 3 次）。
// 进程内串行执行；持久化的 completed/retry/balanceReview 决定下次到期时间。
import { SITES } from "./sites.mjs"
import { dayKey, scheduledToday, nextScheduledAt, isSiteEnabled } from "./state.mjs"

const AUTOMATABLE = new Set(["supported-server", "experimental"])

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
      for (const site of SITES) {
        // 每个站点独立 try：一站抛错不能把后面所有站点的当日签到一起跳过。
        try {
          if (!AUTOMATABLE.has(site.capability)) continue
          if (!isSiteEnabled(state.settings, site.id)) continue
          const siteState = state.sites[site.id]
          const accounts = state.accounts.filter((a) => a.siteId === site.id && a.enabled)
          if (!accounts.length) continue
          const period = dayKey(ts, site.id)
          const dueRetry = siteState.retry && siteState.retry.day === period && siteState.retry.at <= ts
          if (dueRetry) {
            await runCheckin(site.id, { reason: "retry" })
            continue
          }
          if (siteState.autoPeriod === period) continue
          if (ts < scheduledToday(state.settings, ts, site.id)) continue
          if (accounts.every((a) => siteState.completed[a.id] === period)) continue
          const failedAt = autoFailure.get(site.id)
          if (failedAt && ts - failedAt < AUTO_FAILURE_BACKOFF_MS) continue
          // 先跑再落 autoPeriod：跑之前落盘，一次异常或崩溃就会让整天不再自动签到。
          const results = await runCheckin(site.id, { reason: "auto" })
          autoFailure.delete(site.id)
          if (Array.isArray(results)) store.updateSite(site.id, (s) => { s.autoPeriod = period })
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
    const out = {}
    for (const site of SITES) {
      const siteState = state.sites[site.id]
      const automatable = AUTOMATABLE.has(site.capability) && isSiteEnabled(state.settings, site.id)
      out[site.id] = {
        nextAt: automatable ? nextScheduledAt(state.settings, ts, site.id) : null,
        retryAt: siteState?.retry?.at ?? null,
        reviewAt: siteState?.balanceReview?.at ?? null,
        running: null,
      }
    }
    return out
  }

  return { start, stop, tick, nextDue, get busy() { return busy } }
}
