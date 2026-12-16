import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

import { fileURLToPath } from "node:url"
import { dirname } from "node:path"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)

check(pkg.magpie?.page?.file === "page/index.html", "page entry declared")
check(pkg.magpie?.page?.service?.port === 3527, "service port default")
check(pkg.magpie?.page?.service?.option === "port", "service option declared")
check(pkg.files.includes("ui") && pkg.files.includes("page"), "files include UI assets")
check(!pkg.magpie.providers, "no provider declaration (console only)")
check(!pkg.magpie.tools, "no tool declaration (console only)")

const files = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!["node_modules", ".git"].includes(name)) walk(p) }
    else if (/\.(mjs|js|html|css|json|md)$/.test(name)) files.push(p)
  }
}
walk(root)
for (const file of files) {
  const text = readFileSync(file, "utf8")
  const rel = file.replace(root, ".")
  check(!text.includes("\uFFFD"), `${rel} no U+FFFD`)
  const ctrl = text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
  check(!ctrl, `${rel} no control chars`)
  check(!/D:\\DSH|C:\\Users/.test(text), `${rel} no local paths`)
}

console.log(ok.map((x) => `  ✓ ${x}`).join("\n"))
if (problems.length) {
  console.log("FAIL:\n" + problems.map((x) => `  ✗ ${x}`).join("\n"))
  process.exit(1)
}
console.log(`\nAll ${ok.length} checks passed.`)
