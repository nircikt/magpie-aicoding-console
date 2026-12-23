import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CONSOLE_KEY_FILE, CRED_FILE, STATE_FILE,
  defaultConfigDir, legacyConfigDirs, migrateLegacyStore, prepareConfigDir, stableConfigDir, storeHasData,
} from "../lib/config-dir.mjs"
import { createStore } from "../lib/store.mjs"

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "acb-cfg-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const xdg = join(root, "xdg-legacy")
  mkdirSync(home, { recursive: true })
  mkdirSync(xdg, { recursive: true })
  return { root, home, xdg, env: { XDG_CONFIG_HOME: xdg } }
}

function seedStore(dir, account, { events = [], extraAccounts = [] } = {}) {
  const store = createStore(dir)
  for (const item of [account, ...extraAccounts]) {
    const saved = store.upsertAccount(item)
    if (item.credential) assert.equal(store.getCredential(saved.id)?.kind, item.credential.kind)
  }
  for (const event of events) store.appendEvent(event)
  return store
}

test("defaultConfigDir 锚定 home，不受 XDG_CONFIG_HOME 漂移影响；显式目录原样使用", () => {
  const home = join(tmpdir(), "acb-home-a")
  const xdg = join(tmpdir(), "acb-xdg-a")
  assert.equal(stableConfigDir({ env: { XDG_CONFIG_HOME: xdg }, home }), join(home, ".config", "magpie", "aicoding-console"))
  assert.equal(defaultConfigDir(null, { env: { XDG_CONFIG_HOME: xdg }, home }), join(home, ".config", "magpie", "aicoding-console"))
  assert.equal(defaultConfigDir(null, { env: {}, home }), join(home, ".config", "magpie", "aicoding-console"))
  assert.equal(defaultConfigDir("D:\\custom\\dir", { env: { XDG_CONFIG_HOME: xdg }, home }), "D:\\custom\\dir")
})

test("legacyConfigDirs 覆盖 <xdg>/magpie/aicoding-console 与旧布局 <xdg>/aicoding-console，并去重排除固定目录", () => {
  const home = join(tmpdir(), "acb-home-b")
  const xdg = join(tmpdir(), "acb-xdg-b")
  const dirs = legacyConfigDirs({ env: { XDG_CONFIG_HOME: xdg }, home })
  assert.deepEqual(dirs, [join(xdg, "magpie", "aicoding-console"), join(xdg, "aicoding-console")])
  // XDG 指向标准 ~/.config 时，<xdg>/magpie/aicoding-console 就是固定目录，不应列为旧目录
  const standard = legacyConfigDirs({ env: { XDG_CONFIG_HOME: join(home, ".config") }, home })
  assert.deepEqual(standard, [join(home, ".config", "aicoding-console")])
  assert.deepEqual(legacyConfigDirs({ env: {}, home }), [])
})

test("prepareConfigDir：固定目录为空时自动从旧 XDG 目录迁入账号、凭据、事件与控制台密钥", (t) => {
  const { home, xdg, env } = sandbox(t)
  const legacy = join(xdg, "magpie", "aicoding-console")
  seedStore(legacy, {
    id: "browser-legacy-1", siteId: "nbapi", label: "nbapi · 2024", source: "browser",
    metadata: { userId: "2024" }, credential: { kind: "bearer", value: "legacy-secret-token-123456" },
  }, { events: [{ type: "account.saved", siteId: "nbapi", accountId: "browser-legacy-1" }] })
  writeFileSync(join(legacy, CONSOLE_KEY_FILE), "legacy-console-key-0123456789abcdef\n")
  // 固定目录里已有一次空态写入（复现事故现场）：应被备份后替换
  const stable = join(home, ".config", "magpie", "aicoding-console")
  mkdirSync(stable, { recursive: true })
  writeFileSync(join(stable, STATE_FILE), JSON.stringify({ version: 2, settings: {}, accounts: [], events: [], sites: {} }))

  assert.equal(storeHasData(legacy), true)
  assert.equal(storeHasData(stable), false)
  const logs = []
  const dir = prepareConfigDir({ env, home, log: (level, message) => logs.push({ level, message }) })
  assert.equal(dir, stable)
  assert.equal(logs.some((l) => /migrated from legacy/.test(l.message)), true)
  assert.equal(readFileSync(join(stable, CONSOLE_KEY_FILE), "utf8").trim(), "legacy-console-key-0123456789abcdef")
  const backups = readdirSync(stable).filter((name) => name.startsWith(`${STATE_FILE}.before-migrate-`))
  assert.equal(backups.length, 1, "existing empty state must be backed up before overwrite")

  const store = createStore(stable)
  assert.equal(store.listAccounts().length, 1)
  assert.equal(store.getCredential("browser-legacy-1")?.value, "legacy-secret-token-123456")
  assert.equal(store.read().events.some((e) => e.type === "account.saved"), true)
})

test("prepareConfigDir：兼容旧宿主直接把 XDG_CONFIG_HOME 当配置根（<xdg>/aicoding-console）", (t) => {
  const { home, xdg, env } = sandbox(t)
  const legacy = join(xdg, "aicoding-console")
  seedStore(legacy, {
    id: "browser-legacy-2", siteId: "chatflows", label: "chatflows · 11037", source: "browser",
    credential: { kind: "refresh", refreshToken: "legacy-refresh-token-123456" },
  })
  const dir = prepareConfigDir({ env, home })
  assert.equal(dir, join(home, ".config", "magpie", "aicoding-console"))
  const store = createStore(dir)
  assert.equal(store.listAccounts().length, 1)
  assert.equal(store.getCredential("browser-legacy-2")?.kind, "refresh")
})

test("prepareConfigDir：固定目录已有数据时不被旧目录覆盖，也不重复合并", (t) => {
  const { home, xdg, env } = sandbox(t)
  const stable = join(home, ".config", "magpie", "aicoding-console")
  seedStore(stable, {
    id: "browser-current-1", siteId: "xingchi", label: "xingchi · 72519", source: "browser",
    credential: { kind: "refresh", refreshToken: "current-refresh-token-123456" },
  })
  const legacy = join(xdg, "magpie", "aicoding-console")
  seedStore(legacy, {
    id: "browser-old-1", siteId: "jarvis", label: "jarvis · 16548", source: "browser",
    credential: { kind: "refresh", refreshToken: "old-refresh-token-123456" },
  })
  const dir = prepareConfigDir({ env, home })
  assert.equal(dir, stable)
  const store = createStore(dir)
  const ids = store.listAccounts().map((a) => a.id)
  assert.deepEqual(ids, ["browser-current-1"])
  assert.equal(store.getCredential("browser-current-1")?.refreshToken, "current-refresh-token-123456")
})

test("prepareConfigDir：没有旧数据时返回固定目录且保持空态", (t) => {
  const { home, xdg, env } = sandbox(t)
  const dir = prepareConfigDir({ env, home })
  assert.equal(dir, join(home, ".config", "magpie", "aicoding-console"))
  assert.equal(storeHasData(dir), false)
  assert.equal(existsSync(join(dir, STATE_FILE)), false)
})

test("migrateLegacyStore：两边都有数据时按账号并集合并，目标优先、凭据只补缺失", (t) => {
  const { root } = sandbox(t)
  const from = join(root, "from")
  const to = join(root, "to")
  const fromStore = seedStore(from, {
    id: "browser-shared", siteId: "xingchi", label: "xingchi · old", source: "browser",
    credential: { kind: "refresh", refreshToken: "old-refresh-token-123456" },
  }, {
    extraAccounts: [{
      id: "browser-only-old", siteId: "jarvis", label: "jarvis · 16548", source: "browser",
      credential: { kind: "refresh", refreshToken: "old-jarvis-refresh-123456" },
    }],
    events: [{ type: "checkin", siteId: "jarvis", accountId: "browser-only-old", outcome: "ok", at: "2026-12-20T00:00:00.000Z" }],
  })
  fromStore.updateSite("jarvis", (site) => {
    site.history.push({ accountId: "browser-only-old", outcome: "ok", at: "2026-12-20T00:00:00.000Z" })
  })
  const toStore = seedStore(to, {
    id: "browser-shared", siteId: "xingchi", label: "xingchi · new", source: "browser",
    credential: { kind: "refresh", refreshToken: "new-refresh-token-123456" },
  }, { events: [{ type: "checkin", siteId: "xingchi", accountId: "browser-shared", outcome: "ok", at: "2026-12-23T00:00:00.000Z" }] })
  toStore.updateSite("xingchi", (site) => { site.completed = { "browser-shared": "2026-12-23" } })

  const result = migrateLegacyStore(from, to)
  assert.equal(result.migrated, true)
  assert.equal(result.mode, "merge")
  assert.equal(result.addedAccounts, 1)
  assert.equal(result.addedCredentials, 1)

  const merged = createStore(to)
  const accounts = merged.listAccounts()
  assert.equal(accounts.length, 2)
  assert.equal(accounts.find((a) => a.id === "browser-shared").label, "xingchi · new")
  assert.equal(merged.getCredential("browser-shared")?.refreshToken, "new-refresh-token-123456", "target credential wins")
  assert.equal(merged.getCredential("browser-only-old")?.refreshToken, "old-jarvis-refresh-123456")
  const state = merged.read()
  assert.equal(state.events.length, 2)
  assert.equal(state.sites.xingchi.completed["browser-shared"], "2026-12-23")
  assert.equal(state.sites.jarvis.history.some((h) => h.accountId === "browser-only-old"), true)
  // 再次合并无事可做
  const again = migrateLegacyStore(from, to)
  assert.equal(again.migrated, false)
  assert.equal(again.reason, "nothing-new")
})
