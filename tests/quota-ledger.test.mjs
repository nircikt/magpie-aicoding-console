import { test } from "node:test"
import assert from "node:assert/strict"
import { quotaEvidence, quotaRecordKey, upsertQuotaRecord, normalizeQuotaRecords, shouldReviewBalance } from "../lib/quota-ledger.mjs"

const acc = (id) => ({ id, username: "u" + id })

test("quotaEvidence classifies increased / pending / confirmed / unknown / unconfirmed", () => {
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1200, apiStatus: "success" }).kind, "increased")
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1200, apiStatus: "success" }).balanceChangeQuota, 200)
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1000, apiStatus: "success" }).kind, "pending")
  assert.equal(quotaEvidence({ beforeQuota: null, afterQuota: 1200, apiStatus: "success", serverCheckedIn: true }).kind, "confirmed")
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1000, usedBeforeQuota: 100, usedAfterQuota: 300, apiStatus: "success" }).kind, "increased")
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1000, usedBeforeQuota: 100, usedAfterQuota: 300, apiStatus: "success" }).creditChangeQuota, 200)
  assert.equal(quotaEvidence({ beforeQuota: 1000, afterQuota: 1000, apiStatus: "failure" }).kind, "unconfirmed")
  assert.equal(quotaEvidence(null).kind, "unknown")
  assert.equal(quotaEvidence({ beforeQuota: null, afterQuota: 1200, apiStatus: "success", serverCheckedIn: true, legacy: true }).kind, "unknown")
})

test("quotaRecordKey isolates account / site / day", () => {
  assert.notEqual(quotaRecordKey("101", "2026-12-06", "anyrouter"), quotaRecordKey("102", "2026-12-06", "anyrouter"))
  assert.notEqual(quotaRecordKey("101", "2026-12-06", "anyrouter"), quotaRecordKey("101", "2026-12-06", "chatflows"))
  assert.notEqual(quotaRecordKey("101", "2026-12-06", "anyrouter"), quotaRecordKey("101", "2026-12-07", "anyrouter"))
})

test("upsertQuotaRecord keeps independent records per account/site/day", () => {
  const day = "2026-12-06"
  let records = []
  records = upsertQuotaRecord(records, { account: acc("101"), accountId: "localA", day, outcome: "success", posted: true, serverCheckedIn: true, balanceBeforeQuota: 1000, balanceQuota: 1100, timestamp: 1 }, "anyrouter")
  records = upsertQuotaRecord(records, { account: acc("102"), accountId: "localB", day, outcome: "success", posted: true, serverCheckedIn: true, balanceBeforeQuota: 500, balanceQuota: 600, timestamp: 2 }, "anyrouter")
  records = upsertQuotaRecord(records, { account: acc("101"), accountId: "localA", day, outcome: "success", posted: true, serverCheckedIn: true, balanceBeforeQuota: 900, balanceQuota: 950, timestamp: 3 }, "chatflows")
  assert.equal(records.length, 3)
  const a = records.find((r) => r.key === quotaRecordKey("101", day, "anyrouter"))
  const b = records.find((r) => r.key === quotaRecordKey("102", day, "anyrouter"))
  const c = records.find((r) => r.key === quotaRecordKey("101", day, "chatflows"))
  assert.equal(a.beforeQuota, 1000); assert.equal(a.afterQuota, 1100); assert.equal(a.apiStatus, "success")
  assert.equal(b.beforeQuota, 500)
  assert.equal(c.beforeQuota, 900); assert.equal(c.siteId, "chatflows")
  assert.equal(a.localAccountId, "localA")
})

test("delayed balance probe updates afterQuota without inventing a baseline", () => {
  const day = "2026-12-06"
  let records = upsertQuotaRecord([], { account: acc("7"), accountId: "L", day, outcome: "success", posted: true, serverCheckedIn: true, balanceBeforeQuota: 1000, balanceQuota: 1000, timestamp: 10 }, "anyrouter")
  assert.equal(quotaEvidence(records[0]).kind, "pending")
  assert.equal(shouldReviewBalance(records[0]), true)
  records = upsertQuotaRecord(records, { account: acc("7"), accountId: "L", day, outcome: "ready", posted: false, balanceQuota: 1200, timestamp: 20 }, "anyrouter")
  assert.equal(records[0].beforeQuota, 1000)
  assert.equal(records[0].afterQuota, 1200)
  assert.equal(records[0].apiStatus, "success")
  assert.equal(quotaEvidence(records[0]).kind, "increased")
  assert.equal(shouldReviewBalance(records[0]), false)
})

test("normalizeQuotaRecords marks legacy history and never fabricates beforeQuota", () => {
  const day = "2026-12-06"
  const history = [{ account: acc("5"), day, status: "success", balanceQuota: 800, timestamp: 5 }]
  const records = normalizeQuotaRecords([], history, "anyrouter")
  assert.equal(records.length, 1)
  assert.equal(records[0].legacy, true)
  assert.equal(records[0].beforeQuota, null)
  assert.equal(records[0].afterQuota, 800)
  assert.equal(records[0].apiStatus, "success")
  assert.notEqual(quotaEvidence(records[0]).kind, "confirmed")
})

test("shouldReviewBalance only reviews accepted but unproven records", () => {
  assert.equal(shouldReviewBalance({ apiStatus: "success", beforeQuota: 1, afterQuota: 2 }), false)
  assert.equal(shouldReviewBalance({ apiStatus: "success", serverCheckedIn: true, beforeQuota: null, afterQuota: 2 }), false)
  assert.equal(shouldReviewBalance({ apiStatus: "success", beforeQuota: 1, afterQuota: 1 }), true)
  assert.equal(shouldReviewBalance({ apiStatus: "failure", beforeQuota: 1, afterQuota: 1 }), false)
  assert.equal(shouldReviewBalance(null), false)
})
