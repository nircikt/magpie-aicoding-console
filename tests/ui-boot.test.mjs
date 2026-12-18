import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"

// 行为级回归：在 vm 沙箱里执行真实 page/boot.js，验证探针身份断言、CSP 兜底与指数退避。
const bootSource = readFileSync(new URL("../page/boot.js", import.meta.url), "utf8")
const flush = async (turns = 600) => { for (let i = 0; i < turns; i += 1) await new Promise(setImmediate) }

async function run({ fetchImpl, magpie = undefined, cspViolation = false } = {}) {
  const clock = { t: Date.parse("2026-12-18T12:00:00Z") }
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.t])) }
    static now() { return clock.t }
  }
  const said = { textContent: "", history: [] }
  Object.defineProperty(said, "text", { get() { return this.textContent } })
  const saidStub = {
    get textContent() { return said.textContent },
    set textContent(v) { said.textContent = v; said.history.push(v) },
  }
  const address = { textContent: "", hidden: true }
  const retry = { hidden: true, textContent: "", addEventListener() {} }
  const docListeners = {}
  const replaces = []
  const timers = []
  const calls = []
  const context = {
    document: {
      getElementById: (id) => ({ said: saidStub, address, retry }[id] || null),
      addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn) },
    },
    window: { magpie },
    location: { replace: (url) => { replaces.push(url) } },
    fetch: async (url, init) => { calls.push({ url, mode: init?.mode }); return fetchImpl(url, init, calls.length) },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); const id = timers.length; setImmediate(() => { if (!timers[id - 1].cleared) { clock.t += ms; fn() } }); return id },
    clearTimeout: (id) => { if (id && timers[id - 1]) timers[id - 1].cleared = true },
    AbortController, URL, Date: FakeDate,
  }
  vm.runInNewContext(bootSource, context, { filename: "page/boot.js" })
  if (cspViolation) {
    for (const fn of docListeners.securitypolicyviolation || []) fn({ blockedURI: "http://127.0.0.1:3527/api/ping" })
  }
  await flush()
  // 退避间隔 = sleep 的 Promise resolve（原生函数）定时器；探针 abort/race 定时器都是箭头函数，排除。
  const delays = timers.filter((t) => !t.cleared && String(t.fn).includes("[native code]")).map((t) => t.ms)
  return { replaces, calls, said, address, retry, delays, clock }
}

const pingOk = { ok: true, status: 200, json: async () => ({ ok: true, service: "magpie-aicoding-console", version: "fixture" }) }

test("探针 cors 读 ping 并断言 service 身份后才跳转", async () => {
  const h = await run({ fetchImpl: async () => pingOk })
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].mode, "cors", "必须 cors 模式才能读 JSON")
  assert.match(h.calls[0].url, /api\/ping$/)
  assert.equal(h.replaces.length, 1)
  const target = new URL(h.replaces[0])
  assert.equal(target.searchParams.get("embedded"), "1")
  assert.ok(target.searchParams.get("_"), "带缓存穿透时间戳")
  assert.match(h.said.textContent, /已就绪/)
})

test("陌生服务占用端口（service 不符或 404/500）不放行", async () => {
  let n = 0
  const h = await run({ fetchImpl: async () => {
    n += 1
    if (n === 1) return { ok: true, status: 200, json: async () => ({ service: "other-product" }) }
    if (n === 2) return { ok: false, status: 404, json: async () => ({}) }
    if (n === 3) return { ok: false, status: 500, json: async () => ({}) }
    return pingOk
  } })
  assert.equal(h.replaces.length, 1, "只有身份匹配的那一次才跳转")
  assert.ok(n >= 4, "前三次探测都被拒绝")
})

test("重试指数退避：300 → 600 → 1200 → 2000 封顶", async () => {
  let n = 0
  const h = await run({ fetchImpl: async () => { n += 1; if (n <= 5) throw new Error("ECONNREFUSED"); return pingOk } })
  assert.deepEqual(h.delays.slice(0, 5), [300, 600, 1200, 2000, 2000])
  assert.equal(h.replaces.length, 1)
})

test("宿主 CSP 拦截探测时保留直跳兜底", async () => {
  const h = await run({ fetchImpl: async () => { throw new Error("csp blocked") }, cspViolation: true })
  assert.equal(h.replaces.length, 1, "CSP 被拦时直接尝试跳转")
  assert.equal(h.calls.length, 0, "不再做被 CSP 拦截的探测")
  assert.match(h.replaces[0], /embedded=1/)
})

test("超过 90 秒仍未就绪：显示可操作提示并继续退避重试", async () => {
  const h = await run({ fetchImpl: async (url, init, n) => {
    if (n < 40) throw new Error("ECONNREFUSED")
    return pingOk
  } })
  assert.ok(h.said.history.some((t) => /仍未就绪/.test(t)), "给出超时提示")
  assert.equal(h.retry.hidden, false, "重试按钮可见")
  assert.equal(h.replaces.length, 1, "服务最终就绪后仍会进入")
  assert.ok(h.delays.every((d) => d <= 2000), "退避不超过 2 秒上限")
})