// 固定数据目录 + 旧目录迁移。
// 背景：宿主进程的 XDG_CONFIG_HOME / cwd 会随启动方式（安装版、开发版、旧宿主）变化。
// 若数据目录跟着环境变量漂移，新目录会被初始化成 0 账号，旧账号看起来“凭空消失”。
// 规则：
//   1. 显式传入 configDir（测试、独立进程 node index.mjs）永远原样使用，不做任何迁移。
//   2. 默认目录固定锚定在 ~/.config/magpie/aicoding-console，与 XDG_CONFIG_HOME / cwd 无关。
//   3. 固定目录里还没有任何账号/事件/凭据时，才从旧 XDG 目录（<xdg>/magpie/aicoding-console、
//      <xdg>/aicoding-console）迁入；固定目录已有数据时绝不覆盖、也不反复合并，避免已删除账号复活。
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const STATE_FILE = "aicoding-console-state.json"
export const CRED_FILE = "aicoding-console-credentials.json"
export const CONSOLE_KEY_FILE = ".console-key"

const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
const object = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

export function stableConfigDir({ env = process.env, home = homedir() } = {}) {
  return join(home, ".config", "magpie", "aicoding-console")
}

export function defaultConfigDir(configDir, options = {}) {
  if (configDir) return resolve(String(configDir))
  return resolve(stableConfigDir(options))
}

// 旧版宿主可能把 XDG_CONFIG_HOME 指到 ~/.config，也可能直接指到一个 magpie 配置根目录。
// 两种布局都列为候选，去重并排除固定目录自身。
export function legacyConfigDirs({ env = process.env, home = homedir() } = {}) {
  const stable = resolve(stableConfigDir({ env, home }))
  const out = []
  const xdg = env.XDG_CONFIG_HOME
  if (typeof xdg === "string" && xdg.trim()) {
    const base = resolve(xdg)
    out.push(join(base, "magpie", "aicoding-console"))
    out.push(join(base, "aicoding-console"))
  }
  const seen = new Set()
  const result = []
  for (const dir of out) {
    const resolved = resolve(dir)
    const key = resolved.toLowerCase()
    if (key === stable.toLowerCase() || seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  return result
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return null }
}

function credentialCount(creds) {
  return object(creds?.credentials) ? Object.keys(creds.credentials).length : 0
}

// 判定一个目录是否承载过真实数据：有账号、有事件、或有凭据都算。
// 仅存在 settings 的空状态文件（4KB 默认态）不算数据，否则会挡住旧目录迁移。
export function storeHasData(dir) {
  const state = readJson(join(dir, STATE_FILE))
  if (Array.isArray(state?.accounts) && state.accounts.length > 0) return true
  if (Array.isArray(state?.events) && state.events.length > 0) return true
  if (credentialCount(readJson(join(dir, CRED_FILE))) > 0) return true
  return false
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.migrate.tmp`
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 可能已被清理 */ }
    throw error
  }
}

function backupBeforeOverwrite(file, stamp) {
  if (!existsSync(file)) return null
  const target = `${file}.before-migrate-${stamp}.bak`
  copyFileSync(file, target)
  return target
}

function eventKey(event) {
  return [event?.at, event?.type, event?.siteId, event?.accountId, event?.message].map((v) => String(v ?? "")).join("\u0000")
}

function mergeFromInto(toState, fromState, toCreds, fromCreds) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const state = object(toState) ? { ...toState } : {}
  const creds = object(toCreds) ? { ...toCreds } : { version: 1, credentials: {} }
  const nextCreds = object(creds.credentials) ? { ...creds.credentials } : {}
  const nextAccounts = Array.isArray(state.accounts) ? [...state.accounts] : []
  const knownIds = new Set(nextAccounts.map((a) => String(a?.id ?? "")))
  let addedAccounts = 0
  let addedCredentials = 0
  for (const account of Array.isArray(fromState?.accounts) ? fromState.accounts : []) {
    const id = String(account?.id ?? "")
    if (!id || knownIds.has(id)) continue
    nextAccounts.push(account)
    knownIds.add(id)
    addedAccounts++
  }
  for (const [id, credential] of Object.entries(object(fromCreds?.credentials) ? fromCreds.credentials : {})) {
    if (!Object.hasOwn(nextCreds, id)) { nextCreds[id] = credential; addedCredentials++ }
  }
  state.accounts = nextAccounts
  // 事件按 (at,type,siteId,accountId,message) 去重，按时间稳定排序。
  const seenEvents = new Set()
  const events = []
  for (const event of [...(Array.isArray(state.events) ? state.events : []), ...(Array.isArray(fromState?.events) ? fromState.events : [])]) {
    if (!object(event)) continue
    const key = eventKey(event)
    if (seenEvents.has(key)) continue
    seenEvents.add(key)
    events.push(event)
  }
  events.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))
  state.events = events
  // 站点历史/额度记录：只合并新增账号的条目，已有账号的数据以目标目录为准。
  const fromSites = object(fromState?.sites) ? fromState.sites : {}
  const sites = object(state.sites) ? { ...state.sites } : {}
  const addedIds = new Set(nextAccounts.slice(nextAccounts.length - addedAccounts).map((a) => String(a?.id ?? "")))
  for (const [siteId, fromSite] of Object.entries(fromSites)) {
    if (!object(fromSite)) continue
    const target = object(sites[siteId]) ? { ...sites[siteId] } : {}
    if (object(fromSite.completed)) {
      target.completed = { ...(object(target.completed) ? target.completed : {}) }
      for (const id of addedIds) {
        if (Object.hasOwn(fromSite.completed, id) && !Object.hasOwn(target.completed, id)) target.completed[id] = fromSite.completed[id]
      }
    }
    for (const listKey of ["history", "quotaRecords"]) {
      const existing = Array.isArray(target[listKey]) ? [...target[listKey]] : []
      const seen = new Set(existing.map((item) => JSON.stringify(item)))
      for (const item of Array.isArray(fromSite[listKey]) ? fromSite[listKey] : []) {
        if (!addedIds.has(String(item?.accountId ?? ""))) continue
        const key = JSON.stringify(item)
        if (seen.has(key)) continue
        seen.add(key)
        existing.push(item)
      }
      if (existing.length || Array.isArray(target[listKey])) target[listKey] = existing
    }
    sites[siteId] = target
  }
  state.sites = sites
  return { state, creds: { version: 1, credentials: nextCreds }, addedAccounts, addedCredentials, stamp }
}

/**
 * 把旧目录的数据迁入目标目录。
 * - 目标目录没有真实数据：整体复制旧状态/凭据/控制台密钥（覆盖前备份目标已有文件）。
 * - 两边都有数据：按账号 id 并集合并，目标目录已有账号/设置/凭据优先，只补缺失项。
 * 返回 { migrated, mode, from, to, addedAccounts, addedCredentials, backups }。
 */
export function migrateLegacyStore(from, to, { now = Date.now } = {}) {
  const source = resolve(String(from))
  const target = resolve(String(to))
  if (samePath(source, target)) return { migrated: false, reason: "same-dir", from: source, to: target, addedAccounts: 0, addedCredentials: 0 }
  if (!storeHasData(source)) return { migrated: false, reason: "source-empty", from: source, to: target, addedAccounts: 0, addedCredentials: 0 }
  const fromState = readJson(join(source, STATE_FILE))
  const fromCreds = readJson(join(source, CRED_FILE))
  if (!object(fromState) && !object(fromCreds)) return { migrated: false, reason: "source-invalid", from: source, to: target, addedAccounts: 0, addedCredentials: 0 }
  mkdirSync(target, { recursive: true })
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-")
  const backups = []
  const targetHasData = storeHasData(target)
  if (!targetHasData) {
    for (const file of [STATE_FILE, CRED_FILE, CONSOLE_KEY_FILE]) {
      const src = join(source, file)
      if (!existsSync(src)) continue
      const dst = join(target, file)
      const backup = backupBeforeOverwrite(dst, stamp)
      if (backup) backups.push(backup)
      writeAtomic(dst, readFileSync(src))
    }
    const accounts = Array.isArray(fromState?.accounts) ? fromState.accounts.length : 0
    const credentials = credentialCount(fromCreds)
    return { migrated: true, mode: "replace-empty", from: source, to: target, addedAccounts: accounts, addedCredentials: credentials, backups }
  }
  const merged = mergeFromInto(readJson(join(target, STATE_FILE)), fromState, readJson(join(target, CRED_FILE)), fromCreds)
  if (merged.addedAccounts === 0 && merged.addedCredentials === 0) {
    return { migrated: false, reason: "nothing-new", from: source, to: target, addedAccounts: 0, addedCredentials: 0 }
  }
  const stateFile = join(target, STATE_FILE)
  const credFile = join(target, CRED_FILE)
  const stateBackup = backupBeforeOverwrite(stateFile, stamp)
  if (stateBackup) backups.push(stateBackup)
  writeAtomic(stateFile, JSON.stringify(merged.state, null, 2))
  if (merged.addedCredentials > 0 || existsSync(join(target, CRED_FILE))) {
    const credBackup = backupBeforeOverwrite(credFile, stamp)
    if (credBackup) backups.push(credBackup)
    writeAtomic(credFile, JSON.stringify(merged.creds, null, 2))
  }
  return { migrated: true, mode: "merge", from: source, to: target, addedAccounts: merged.addedAccounts, addedCredentials: merged.addedCredentials, backups }
}

/**
 * 解析本次服务应使用的数据目录。
 * 显式 configDir 原样返回；否则固定目录为空时尝试从旧 XDG 目录迁入一次。
 */
export function prepareConfigDir({ configDir, env = process.env, home = homedir(), log = () => {}, now = Date.now } = {}) {
  if (configDir) return resolve(String(configDir))
  const stable = resolve(stableConfigDir({ env, home }))
  mkdirSync(stable, { recursive: true })
  if (storeHasData(stable)) return stable
  for (const legacy of legacyConfigDirs({ env, home })) {
    if (!storeHasData(legacy)) continue
    try {
      const result = migrateLegacyStore(legacy, stable, { now })
      if (result.migrated) {
        log("info", `store migrated from legacy config dir (${result.mode}, accounts +${result.addedAccounts}, credentials +${result.addedCredentials})`)
        return stable
      }
    } catch (error) {
      // 迁移失败不能挡住启动：继续用固定目录，旧目录保持原样可人工恢复。
      try { log("warn", `legacy store migration skipped: ${String(error?.message ?? error)}`) } catch { /* 日志失败不影响启动 */ }
    }
  }
  return stable
}

export function storeFileSizes(dir) {
  try {
    return { state: statSync(join(dir, STATE_FILE)).size, credentials: existsSync(join(dir, CRED_FILE)) ? statSync(join(dir, CRED_FILE)).size : 0 }
  } catch { return { state: 0, credentials: 0 } }
}
