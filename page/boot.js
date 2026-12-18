// 沙箱带路页：只负责把宿主页面带到插件自托管服务，不直连网关、不加载业务 JS。
// 关键：本地服务可能正在等上一个 plugin-host 释放端口（EADDRINUSE 重试）。此时直接 location.replace 会跳到
// 连接被拒的错误页 → 用户看到全白。所以先探测 /api/ping，确认可达才跳转；失败就显示进度并自动重试。
;(async () => {
  const DEFAULT_PORT = 3527
  const PROBE_INTERVAL_MS = 300
  const PROBE_MAX_INTERVAL_MS = 2000
  const PROBE_TIMEOUT_MS = 1200
  const GIVE_UP_MS = 90_000
  const said = document.getElementById("said")
  const address = document.getElementById("address")
  const retry = document.getElementById("retry")
  const show = (text) => { if (said) said.textContent = text }
  const showAddress = (url) => { if (address) { address.textContent = url; address.hidden = false } }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const race = (promise, fallback, ms) => Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ])

  // 若宿主 CSP 不允许 fetch 本机端口，会触发 securitypolicyviolation；此时改走直接跳转。
  let cspBlocked = false
  try {
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event && /127\.0\.0\.1|localhost/.test(String(event.blockedURI || ""))) cspBlocked = true
    })
  } catch {}

  function withSlash(url) { return /\/$/.test(url) ? url : `${url}/` }

  async function resolveBases() {
    let port = DEFAULT_PORT
    const bases = []
    try {
      let service = window.magpie?.service
      if (typeof service === "function") service = await race(service.call(window.magpie), null, 1200)
      else if (service && typeof service.then === "function") service = await race(service, null, 1200)
      if (service && typeof service === "object") service = service.url || service.base || service.href
      if (typeof service === "string" && /^https?:\/\//i.test(service)) bases.push(withSlash(service))
    } catch {}
    try {
      const opts = await race(window.magpie?.options?.get?.(), null, 1200)
      const value = Number(opts?.port)
      if (Number.isInteger(value) && value > 0 && value < 65536) port = value
    } catch {}
    for (const p of [port, DEFAULT_PORT]) {
      const base = `http://127.0.0.1:${p}/`
      if (!bases.includes(base)) bases.push(base)
    }
    return bases
  }

  function buildTarget(base) {
    let target
    try { target = new URL(base) } catch { target = new URL(`http://127.0.0.1:${DEFAULT_PORT}/`) }
    target.searchParams.set("embedded", "1")
    target.searchParams.set("_", String(Date.now()))
    return target.href
  }

  // cors 模式读 ping JSON 并断言服务身份：任何占用端口的陌生服务（404/500/别的产品）都不放行。
  // 服务对 opaque origin 回 access-control-allow-origin: null，沙箱 iframe 也能读到 body。
  async function reachable(base) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    try {
      const res = await Promise.race([
        fetch(`${withSlash(base)}api/ping`, { mode: "cors", cache: "no-store", signal: controller.signal }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), PROBE_TIMEOUT_MS + 200)),
      ])
      if (!res || !res.ok) return false
      const body = await res.json()
      return Boolean(body) && body.service === "magpie-aicoding-console"
    } catch { return false } finally { clearTimeout(timer) }
  }

  if (retry) {
    retry.hidden = false
    retry.textContent = "立即重试"
    retry.addEventListener("click", () => { if (address?.textContent) location.replace(address.textContent) })
  }

  const started = Date.now()
  let attempt = 0
  let delay = PROBE_INTERVAL_MS
  while (true) {
    attempt++
    let bases = []
    try { bases = await resolveBases() } catch {}
    const candidates = bases.map(buildTarget)
    if (candidates[0]) showAddress(candidates[0])
    if (cspBlocked) {
      // 探测被宿主 CSP 拦截：无法预知服务是否就绪，直接尝试跳转。
      for (const target of candidates) { try { location.replace(target); return } catch {} }
    }
    for (const base of bases) {
      if (await reachable(base)) {
        const target = buildTarget(base)
        show("本地管理服务已就绪，正在进入…")
        showAddress(target)
        try { location.replace(target); return } catch {}
      }
    }
    if (Date.now() - started > GIVE_UP_MS) {
      show("本地管理服务仍未就绪：请点击下方重试，或确认端口未被其它程序占用。")
      if (retry) retry.hidden = false
      await sleep(delay)
      delay = Math.min(delay * 2, PROBE_MAX_INTERVAL_MS)
      continue
    }
    show(`正在等待本地管理服务启动…（第 ${attempt} 次尝试）`)
    // 指数退避：300 → 600 → 1200 → 2000ms 封顶，服务长时间未就绪时不再密集打端口。
    await sleep(delay)
    delay = Math.min(delay * 2, PROBE_MAX_INTERVAL_MS)
  }
})()
