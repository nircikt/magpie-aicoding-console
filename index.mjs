// magpie 宿主只加载这个对象：启动本地 page 服务。入口零顶层副作用。
import { startService } from "./lib/server.mjs"

let started = null

export default {
  id: "magpie-aicoding-console",
  server: async (input, options) => {
    if (!started) {
      const value = Number(options?.port)
      const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined
      started = startService({
        port,
        configDir: input?.directory,
        log: (level, message) => {
          try { input?.client?.app?.log?.({ body: { service: "aicoding-console", level, message } }) } catch {}
        },
      }).catch((error) => { started = null; throw error })
    }
    await started
    return {}
  },
}
