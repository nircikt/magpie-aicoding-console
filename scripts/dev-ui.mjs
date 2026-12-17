// 本地开发/页面验收用：起一个可访问的服务实例，URL 与配置目录打印到 stdout。
// 端口被占用时自动向上找一个空闲端口，避免"以为在 3599，实际连到旧进程"的假验收。
// 用法：node scripts/dev-ui.mjs [port]
import { createServer } from "node:net"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startService } from "../lib/server.mjs"

const probe = (port) => new Promise((resolve) => {
  const server = createServer()
  server.once("error", () => resolve(false))
  server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
})

const requested = Number(process.argv[2] || 3599)
let port = requested
while (port < requested + 40 && !(await probe(port))) port += 1
if (port >= requested + 40) { console.error(`FATAL no free port near ${requested}`); process.exit(1) }

const configDir = process.env.AICODING_DEV_CONFIG || join(tmpdir(), "aicoding-dev-ui")
await mkdir(configDir, { recursive: true })
const handle = await startService({ port, configDir, enableScheduler: false })

// 只有真实响应 /api/ping 才算就绪：startService 会在端口占用时后台重试，不能据此宣布成功。
const deadline = Date.now() + 15000
let health = null
while (Date.now() < deadline) {
  try { const res = await fetch(`http://127.0.0.1:${port}/api/ping`); if (res.ok) { health = await res.json(); break } } catch {}
  await new Promise((done) => setTimeout(done, 150))
}
if (!health?.ok) { console.error(`FATAL port ${port} never answered`); await handle.close(); process.exit(1) }
console.log(`READY http://127.0.0.1:${port}/ instance=${health.instance} config=${configDir}`)
const stop = async () => { try { await handle.close() } catch {} ; process.exit(0) }
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
setInterval(() => {}, 1 << 30)
