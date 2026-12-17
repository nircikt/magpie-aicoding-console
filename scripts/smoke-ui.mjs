// 真实进程冒烟：起本地服务、抓真实响应头与关键接口，验证页面能被真实浏览器加载。
// 用法：node scripts/smoke-ui.mjs [--keep]
import { createServer } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startService } from "../lib/server.mjs"

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once("error", reject)
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})

const checks = []
const check = (name, ok, detail = "") => { checks.push({ name, ok: Boolean(ok), detail }); if (!ok) process.exitCode = 1 }

const configDir = await mkdtemp(join(tmpdir(), "aicoding-smoke-"))
const port = await freePort()
const handle = await startService({ port, configDir, enableScheduler: false })
const base = `http://127.0.0.1:${port}`
try {
  const deadline = Date.now() + 15000
  let health = null
  while (Date.now() < deadline) {
    try { const res = await fetch(`${base}/api/ping`); if (res.ok) { health = await res.json(); break } } catch {}
    await new Promise((done) => setTimeout(done, 120))
  }
  check("服务监听 /api/ping", health?.ok === true, JSON.stringify(health))

  const page = await fetch(`${base}/`)
  const html = await page.text()
  check("首页 200", page.status === 200, `status=${page.status}`)
  check("首页带 CSP", /default-src 'none'/.test(page.headers.get("content-security-policy") || ""))
  check("首页带 no-referrer", page.headers.get("referrer-policy") === "no-referrer")
  const key = html.match(/name="acb-key" content="([^"]+)"/)?.[1] || ""
  check("注入访问密钥", key.length > 0)
  check("无内联 script", !/<script(?![^>]*\bsrc=)/i.test(html))
  check("无内联 style 属性", !/\sstyle="/i.test(html))

  for (const asset of ["ui/app.js", "ui/style.css"]) {
    const res = await fetch(`${base}/${asset}`)
    const body = await res.text()
    check(`${asset} 200 且非空`, res.status === 200 && body.length > 1000, `status=${res.status} bytes=${body.length}`)
  }

  const unauthorized = await fetch(`${base}/api/state`)
  check("无密钥 401", unauthorized.status === 401, `status=${unauthorized.status}`)

  const state = await fetch(`${base}/api/state`, { headers: { "x-acb-key": key } })
  const body = await state.json()
  check("带密钥 /api/state 200", state.status === 200, `status=${state.status}`)
  check("state 含站点", Array.isArray(body.sites) && body.sites.length >= 6, `sites=${body.sites?.length}`)
  check("state 含账号数组", Array.isArray(body.accounts))
  check("state 含 quotaLedger/history", Array.isArray(body.quotaLedger) && Array.isArray(body.history))
  check("state 不含凭据字段", !JSON.stringify(body).match(/"secret"|"refreshToken"|"accessToken"|"cookie"/), "出现疑似凭据键")

  const created = await fetch(`${base}/api/accounts`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-acb-key": key },
    body: JSON.stringify({ siteId: "chatflows", label: "冒烟账号", credential: { kind: "bearer", value: "smoke-token" } }),
  })
  const account = await created.json()
  check("新增账号 200", created.status === 200, `status=${created.status}`)
  check("账号到期字段存在（可空）", "credentialExpiresAt" in (account.account || {}), JSON.stringify(Object.keys(account.account || {})))

  const patched = await fetch(`${base}/api/accounts/${encodeURIComponent(account.account.id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-acb-key": key },
    body: JSON.stringify({ group: "主力", tags: ["冒烟"], note: "smoke" }),
  })
  const patchedBody = await patched.json()
  check("PATCH 资料 200", patched.status === 200, `status=${patched.status}`)
  check("分组标签已写入", patchedBody.account?.group === "主力" && patchedBody.account?.tags?.includes("冒烟"), JSON.stringify(patchedBody.account?.group))

  const exported = await fetch(`${base}/api/export`, { headers: { "x-acb-key": key } })
  const dump = await exported.json()
  check("导出 v1 且不含凭据", dump.version === 1 && !JSON.stringify(dump).includes("smoke-token"))

  for (const [name, path] of [["宿主登录态预览", "/api/host-accounts"], ["浏览器登录态预览", "/api/browser-accounts"]]) {
    const res = await fetch(`${base}${path}`, { headers: { "x-acb-key": key } })
    const preview = await res.json()
    check(`${name} 200`, res.status === 200, `status=${res.status}`)
    check(`${name} 结构可用且无凭据`, Array.isArray(preview.accounts)
      && !JSON.stringify(preview).match(/"(?:secret|refreshToken|accessToken|cookie|password)"/), `accounts=${preview.accounts?.length}`)
  }
} finally {
  if (!process.argv.includes("--keep")) await handle.close()
  await rm(configDir, { recursive: true, force: true }).catch(() => {})
}

const failed = checks.filter((c) => !c.ok)
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? "  · " + c.detail : ""}`)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
