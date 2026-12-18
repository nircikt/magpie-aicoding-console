// magpie 宿主只加载这个对象：启动本地 page 服务。入口零顶层副作用。
import { startService } from "./lib/server.mjs"

let started = null

export default {
  id: "magpie-aicoding-console",
  server: async (input, options) => {
    if (!started) {
      const value = Number(options?.port)
      const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined
      const log = (level, message) => {
        try { input?.client?.app?.log?.({ body: { service: "aicoding-console", level, message } }) } catch {}
      }
      // 宿主注入的 fetch 可能带代理出口，优先用它而不是全局 fetch。
      const fetchImpl = typeof options?.fetch === "function" ? options.fetch : undefined
      started = startService({ port, log, ...(fetchImpl ? { fetchImpl } : {}) })
        .then((handle) => {
          // 后台绑定失败（端口一直被占）必须复位，否则后续 server() 永远返回一个零监听的句柄。
          handle?.whenReady?.then?.((outcome) => {
            if (outcome && outcome.ok === false) {
              started = null
              log("error", `service failed to bind: ${String(outcome.error?.message ?? outcome.error)}`)
            }
          })
          return handle
        })
        .catch((error) => { started = null; throw error })
    }
    const handle = await started
    // 宿主卸载/重载时必须能真正关掉服务并释放端口，否则新实例只会 EADDRINUSE。
    // 直接包装原句柄而不是浅拷贝：ready/pending/port 是绑定后才更新的可变字段。
    if (handle && !handle.__closeWrapped) {
      const original = handle.close
      handle.close = async () => {
        try { await original?.call(handle) } finally { started = null }
      }
      Object.defineProperty(handle, "__closeWrapped", { value: true, enumerable: false })
    }
    return handle
  },
}