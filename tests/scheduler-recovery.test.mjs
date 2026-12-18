// 调度器恢复回归：autoPeriod 必须在跑完之后才落盘；单站失败不能连带跳过其他站点。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createScheduler } from "../lib/scheduler.mjs"
import { SITES } from "../lib/sites.mjs"
import { dayKey } from "../lib/state.mjs"

function memoryStore(siteIds, accounts) {
  const state = {
    settings: { enabled: true, time: "00:10", locale: "zh", siteEnabled: {}, autoRetry: { delaysMin: [10, 30, 120] }, balanceReview: { delaysMin: [5, 30, 120] } },
    selectedSiteId: siteIds[0],
    accounts,
    sites: Object.fromEntries(siteIds.map((id) => [id, { completed: {}, retry: null, balanceReview: null, lastResult: null, history: [], quotaRecords: [], autoPeriod: null }])),
    events: [],
  }
  return {
    state,
    read: () => state,
    updateSite(id, fn) { fn(state.sites[id], state); return state.sites[id] },
    appendEvent(event) { state.events.unshift(event) },
  }
}

const BASE = Date.parse("2026-12-06T02:02:00.000Z") // 北京 10:02，已过 00:10

test("runCheckin 抛错时不落 autoPeriod，退避后仍会补跑", async () => {
  const store = memoryStore(["omniai"], [{ id: "a1", siteId: "omniai", enabled: true }])
  let clock = BASE
  let calls = 0
  const scheduler = createScheduler({
    store, now: () => clock, log: () => {},
    runCheckin: async () => { calls += 1; if (calls === 1) throw new Error("upstream exploded"); return [] },
    runProbe: async () => [],
  })
  await scheduler.tick()
  assert.equal(calls, 1)
  assert.equal(store.state.sites.omniai.autoPeriod, null, "失败不得把当日标记成已跑")
  // 退避窗口内不重复打上游
  clock += 30_000
  await scheduler.tick()
  assert.equal(calls, 1)
  // 退避结束后补跑，成功才落 autoPeriod
  clock += 60_000
  await scheduler.tick()
  assert.equal(calls, 2)
  assert.equal(store.state.sites.omniai.autoPeriod, dayKey(clock, "omniai"))
  // 已跑过的周期不再重复
  clock += 60_000
  await scheduler.tick()
  assert.equal(calls, 2)
})

test("一个站点抛错不影响后续站点的当日签到", async () => {
  const ids = ["omniai", "xingchi", "anyrouter"]
  const store = memoryStore(ids, ids.map((id) => ({ id: `acc-${id}`, siteId: id, enabled: true })))
  const ran = []
  const scheduler = createScheduler({
    store, now: () => BASE, log: () => {},
    runCheckin: async (siteId) => { ran.push(siteId); if (siteId === "omniai") throw new Error("boom"); return [] },
    runProbe: async () => [],
  })
  await scheduler.tick()
  assert.deepEqual([...ran].sort(), [...ids].sort(), "每个站点都要被尝试")
  assert.equal(store.state.sites.omniai.autoPeriod, null)
  assert.equal(store.state.sites.xingchi.autoPeriod, dayKey(BASE, "xingchi"))
  assert.equal(store.state.sites.anyrouter.autoPeriod, dayKey(BASE, "anyrouter"))
})

test("额度复核单站失败不影响其他站点", async () => {
  const ids = ["omniai", "xingchi"]
  const store = memoryStore(ids, ids.map((id) => ({ id: `acc-${id}`, siteId: id, enabled: true })))
  for (const id of ids) {
    store.state.sites[id].autoPeriod = dayKey(BASE, id)
    store.state.sites[id].balanceReview = { accountId: `acc-${id}`, day: dayKey(BASE, id), attempt: 0, at: BASE - 1 }
  }
  const probed = []
  const scheduler = createScheduler({
    store, now: () => BASE, log: () => {},
    runCheckin: async () => [],
    runProbe: async (siteId) => { probed.push(siteId); if (siteId === "omniai") throw new Error("probe boom"); return [] },
  })
  await scheduler.tick()
  assert.deepEqual([...probed].sort(), [...ids].sort())
})

test("全局关闭时不调度任何站点", async () => {
  const store = memoryStore(["omniai"], [{ id: "a1", siteId: "omniai", enabled: true }])
  store.state.settings.enabled = false
  let calls = 0
  const scheduler = createScheduler({ store, now: () => BASE, log: () => {}, runCheckin: async () => { calls += 1; return [] }, runProbe: async () => [] })
  await scheduler.tick()
  assert.equal(calls, 0)
  assert.equal(scheduler.nextDue(BASE).omniai.nextAt, null)
})

test("到期重试优先于每日周期，且不会重复标记 autoPeriod", async () => {
  const store = memoryStore(["omniai"], [{ id: "a1", siteId: "omniai", enabled: true }])
  const period = dayKey(BASE, "omniai")
  store.state.sites.omniai.retry = { day: period, attempt: 1, at: BASE - 1 }
  const reasons = []
  const scheduler = createScheduler({
    store, now: () => BASE, log: () => {},
    runCheckin: async (_id, opts) => { reasons.push(opts.reason); return [] },
    runProbe: async () => [],
  })
  await scheduler.tick()
  assert.deepEqual(reasons, ["retry"])
  assert.equal(store.state.sites.omniai.autoPeriod, null)
})

test("所有账号当日已完成时不再自动跑", async () => {
  const store = memoryStore(["omniai"], [{ id: "a1", siteId: "omniai", enabled: true }])
  store.state.sites.omniai.completed.a1 = dayKey(BASE, "omniai")
  let calls = 0
  const scheduler = createScheduler({ store, now: () => BASE, log: () => {}, runCheckin: async () => { calls += 1; return [] }, runProbe: async () => [] })
  await scheduler.tick()
  assert.equal(calls, 0)
})

test("站点清单里的自动能力集合与站点定义一致", () => {
  const automatable = SITES.filter((s) => s.capability === "supported-server" || s.capability === "experimental")
  assert.ok(automatable.length >= 8)
  assert.equal(SITES.some((s) => s.id === "keyruo" && s.capability === "manual-only"), true)
})
