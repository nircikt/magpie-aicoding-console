import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// 纯静态回归：抓住会静默破坏页面的结构问题（缺 id、CSP 违规、导航失配、外部资源）。
const root = new URL("../ui/", import.meta.url)
const html = readFileSync(new URL("index.html", root), "utf8")
const app = readFileSync(new URL("app.js", root), "utf8")
const css = readFileSync(new URL("style.css", root), "utf8")

const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))
const referenced = [...app.matchAll(/(?:\$|put|valueOf)\(\s*"(#[A-Za-z0-9_-]+)"/g)].map((m) => m[1].slice(1))

test("app.js 引用的每个 id 都存在于 index.html", () => {
  const missing = [...new Set(referenced)].filter((id) => !ids.has(id))
  assert.deepEqual(missing, [], "缺失的 id：" + missing.join(", "))
})

test("密码输入框的 id 在 HTML 与脚本中一致", () => {
  const match = html.match(/<input id="([^"]+)"[^>]*type="password"/)
  assert.ok(match, "找不到 type=password 的输入框")
  assert.ok(app.includes(`"#${match[1]}"`), "脚本未按同一 id 引用密码输入框")
})

test("没有内联样式、内联事件或内联脚本（CSP: default-src 'none'）", () => {
  assert.doesNotMatch(html, /\sstyle="/, "禁止内联 style 属性")
  assert.doesNotMatch(html, /\son[a-z]+="/, "禁止内联事件处理器")
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)]
  assert.ok(scripts.length > 0, "页面应加载 js 模块")
  for (const [, attrs] of scripts) assert.match(attrs, /\bsrc="ui\/app\.js"/, "只允许外链脚本：" + attrs)
})

test("每个导航项都有对应的视图分区", () => {
  const panels = [...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1])
  assert.ok(panels.length >= 6, "主导航项数量异常")
  for (const panel of panels) assert.ok(ids.has(`panel-${panel}`), `缺少分区 panel-${panel}`)
})

test("每个带 id 的输入控件都有可访问名称", () => {
  const controls = [...html.matchAll(/<(input|select)\b([^>]*\bid="([^"]+)"[^>]*)>/g)]
  const broken = []
  for (const [, , attrs, id] of controls) {
    if (/\baria-label=/.test(attrs)) continue
    if (html.includes(`for="${id}"`)) continue
    const wrapped = new RegExp(`<label\\b[^>]*>(?:(?!</label>)[\\s\\S])*id="${id}"`).test(html)
    if (!wrapped) broken.push(id)
  }
  assert.deepEqual(broken, [], "缺少 label/aria-label：" + broken.join(", "))
})

test("不引用任何外部资源（字体、图片、CDN）", () => {
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\//, "HTML 不应外链")
  assert.doesNotMatch(css, /url\(\s*['"]?https?:/, "CSS 不应外链")
  assert.doesNotMatch(css, /@import/, "CSS 不应 @import")
})

test("受限 iframe 不依赖会被静默拒绝的原生模态框", () => {
  assert.doesNotMatch(app, /(?<!\.)\b(?:confirm|prompt|alert)\s*\(/, "使用页面内 #action-dialog 替代原生模态框")
  for (const id of ["action-dialog", "action-form", "action-input", "action-confirm", "action-cancel"]) assert.ok(ids.has(id), `缺少 ${id}`)
})

test("概览导出只绑定一次，避免一次点击下载两份", () => {
  assert.doesNotMatch(html, /id="overview-export"[^>]*data-export=/)
  assert.doesNotMatch(app, /\$\$\("\[data-export\]"\)/)
})

test("受限 iframe 的保存按钮不依赖原生表单提交", () => {
  for (const id of ["save-account", "save-settings", "save-edit", "action-confirm"]) {
    const match = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`))
    assert.ok(match, `缺少 ${id}`)
    assert.match(match[0], /type="button"/, `${id} 必须是 click 可直接触发的普通按钮`)
    assert.ok(app.includes(`$("#${id}")?.addEventListener("click"`), `${id} 缺少 click 处理`)
  }
})
