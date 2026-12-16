// 沙箱带路页：只负责跳到插件自托管服务，不直连网关、不加载业务 JS。
// window.magpie.service 兼容 string / function / Promise / {url}；失败时把诊断地址写进可见 DOM。
;(async () => {
  const DEFAULT_PORT = 3527
  const said = document.getElementById("said")
  const address = document.getElementById("address")
  const retry = document.getElementById("retry")
  const show = (text) => { if (said) said.textContent = text }
  const showAddress = (url) => { if (address) { address.textContent = url; address.hidden = false } }

  try {
    let port = DEFAULT_PORT
    try {
      const opts = await window.magpie?.options?.get?.()
      const value = Number(opts?.port)
      if (Number.isInteger(value) && value > 0 && value < 65536) port = value
    } catch {}
    const query = new URLSearchParams({ embedded: "1", _: String(Date.now()) })
    try {
      const current = await window.magpie?.ready
      if (current?.lang) query.set("lang", current.lang)
      if (current?.dark) query.set("theme", "dark")
    } catch {}

    let base = ""
    try {
      let service = window.magpie?.service
      if (typeof service === "function") service = await service.call(window.magpie)
      else if (service && typeof service.then === "function") service = await service
      if (service && typeof service === "object") service = service.url || service.base || service.href
      if (typeof service === "string" && /^https?:\/\//i.test(service)) base = service
    } catch (error) {
      show("读取宿主服务地址失败，改用默认端口…")
    }
    if (!base) base = `http://127.0.0.1:${port}/`

    let target
    try {
      target = new URL(base)
      for (const [key, value] of query) target.searchParams.set(key, value)
    } catch {
      target = new URL(`http://127.0.0.1:${port}/`)
      for (const [key, value] of query) target.searchParams.set(key, value)
    }
    const url = target.href
    showAddress(url)
    if (retry) {
      retry.hidden = false
      retry.addEventListener("click", () => { try { location.replace(url) } catch { location.reload() } })
    }
    let navigated = false
    try { location.replace(url); navigated = true } catch {}
    if (!navigated) show("无法自动跳转，请在本机浏览器打开上方地址。")
    setTimeout(() => {
      show("若页面空白，请在本机浏览器打开上方地址，或点击重试。")
      showAddress(url)
    }, 5000)
  } catch (error) {
    show("连接本地管理服务失败：" + (error?.message || error))
    if (address && address.textContent) address.hidden = false
    if (retry) retry.hidden = false
  }
})()
