// 沙箱带路页：只负责跳到插件自托管服务，不直连网关。
;(async () => {
  const DEFAULT_PORT = 3527
  const said = document.getElementById("said")
  const address = document.getElementById("address")
  const retry = document.getElementById("retry")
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
  const service = window.magpie?.service
  const base = typeof service === "string" && /^https?:\/\//.test(service) ? service : `http://127.0.0.1:${port}/`
  const url = base + (base.includes("?") ? "&" : "?") + query.toString()
  retry.hidden = false
  retry.addEventListener("click", () => location.reload())
  address.textContent = url
  setTimeout(() => { address.hidden = false; said.textContent = "若页面空白，请在本机浏览器打开上方地址。" }, 5000)
  location.replace(url)
})()
