import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { SITES, VERSION, SERVICE, KEY_HEADER } from "../lib/sites.mjs"
import { PROTOCOL_IDS } from "../lib/protocols/registry.mjs"
import { OUTCOMES } from "../lib/result.mjs"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)

check(pkg.magpie?.page?.file === "page/index.html", "page entry declared")
check(pkg.magpie?.page?.service?.port === 3527, "service port default")
check(pkg.magpie?.page?.service?.option === "port", "service option declared")
check(pkg.files.includes("ui") && pkg.files.includes("page") && pkg.files.includes("lib"), "files include UI/page/lib assets")
check(!pkg.magpie.providers, "no provider declaration (console only)")
check(!pkg.magpie.tools, "no tool declaration (console only)")
check(pkg.version === VERSION, `version consistent (pkg ${pkg.version} === lib ${VERSION})`)
const svg = readFileSync(join(root, "page/icon.svg"), "utf8").trim()
check(/^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[\s\S]*<\/svg>$/.test(svg), "icon is a raw SVG document")
check(pkg.magpie.icon?.startsWith("data:image/svg+xml;base64,"), "plugin icon has a valid SVG data URL prefix")
check(pkg.magpie.page.icon === "page/icon.svg", "page icon refers to the packaged SVG asset")
check(Buffer.from((pkg.magpie.icon ?? "").split(",")[1] ?? "", "base64").toString("utf8").trim() === svg, "embedded icon matches the SVG asset")

// 协议注册表覆盖全部站点；手动/仅额度站点不得被当作可自动。
const AUTOMATABLE = new Set(["supported-server", "experimental"])
check(SITES.length === 16, "16 sites")
check(new Set(SITES.map((s) => s.id)).size === 16, "unique site ids")
for (const site of SITES) {
  check(PROTOCOL_IDS.includes(site.protocol), `protocol registered: ${site.id} -> ${site.protocol}`)
  check(["supported-server", "experimental", "manual-only", "balance-only"].includes(site.capability), `capability valid: ${site.id}`)
}
check(SITES.find((s) => s.id === "keyruo").capability === "manual-only", "telegram site is manual-only")
check(!SITES.some((s) => ["codearts", "stepcode", "codebuddy-cn", "minimax", "zcode"].includes(s.id)), "removed sites are not registered")
check(SITES.find((s) => s.id === "chatflows").resetHour === 12, "chatflows resets at 12:00")
check(SITES.find((s) => s.id === "chatanywhere").capability === "manual-only", "chatanywhere is manual-only")
for (const id of ["openastra", "apicn", "freegg"]) {
  const site = SITES.find((s) => s.id === id)
  check(site?.protocol === "newapi" && site.balancePath === "/api/user/self", `newapi site wired: ${id}`)
}
check(SITES.find((s) => s.id === "taotao")?.protocol === "newapi", "taotao is wired as newapi")
check(SITES.find((s) => s.id === "nbapi")?.protocol === "nbapi-checkin", "nbapi uses its dedicated protocol")

// 结果枚举包含取消/手动/歧义相关状态。
for (const outcome of ["success", "already", "cancelled", "manual_required", "login_required", "verification_required", "interface_changed", "region_blocked"]) {
  check(OUTCOMES.includes(outcome), `outcome enum has ${outcome}`)
}

// 服务端契约关键断言（静态）。
const server = readFileSync(join(root, "lib", "server.mjs"), "utf8")
check(server.includes("frame-ancestors"), "CSP frame-ancestors present")
check(server.includes("OPTIONS"), "OPTIONS preflight handled")
check(server.includes('origin === "null"'), "Origin null accepted")
check(server.includes("timingSafeEqual"), "constant-time key compare")
check(server.includes('"127.0.0.1"'), "binds loopback IPv4")
check(server.includes('"::1"'), "best-effort IPv6 loopback")
check(server.includes("x-content-type-options"), "nosniff header")
const store = readFileSync(join(root, "lib", "store.mjs"), "utf8")
check(store.includes("aicoding-console-credentials.json"), "credentials stored separately")
check(store.includes("SECRET_KEYS"), "public account strips secret keys")

// 页面壳无内联脚本。
for (const rel of ["page/index.html", "ui/index.html"]) {
  const html = readFileSync(join(root, rel), "utf8")
  const inline = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html)
  check(!inline, `${rel} has no inline script`)
}

const files = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!["node_modules", ".git"].includes(name)) walk(p) }
    else if (/\.(mjs|js|html|css|json|md|svg)$/.test(name)) files.push(p)
  }
}
walk(root)
for (const file of files) {
  const text = readFileSync(file, "utf8")
  const rel = file.replace(root, ".")
  check(!text.includes("\uFFFD"), `${rel} no U+FFFD`)
  const ctrl = text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
  check(!ctrl, `${rel} no control chars`)
  // 本地审计证据不发布；运行代码与发布文件不得泄漏本机路径。
  if (!file.startsWith(join(root, "docs", "audits"))) {
    check(!/D:\\DSH|C:\\Users/.test(text), `${rel} no local paths`)
  }
}
check(SERVICE === "magpie-aicoding-console", "service id")
check(KEY_HEADER === "x-acb-key", "key header")

console.log(ok.map((x) => `  ✓ ${x}`).join("\n"))
if (problems.length) {
  console.log("FAIL:\n" + problems.map((x) => `  ✗ ${x}`).join("\n"))
  process.exit(1)
}
console.log(`\nAll ${ok.length} checks passed.`)
