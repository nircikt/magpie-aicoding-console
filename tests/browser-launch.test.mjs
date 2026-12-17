import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchDebugBrowser, takeoverChromeProfile, profileHasLoginState, DEBUG_ENDPOINT, LAUNCH_URLS } from "../lib/browser-launch.mjs"

test("launchDebugBrowser uses loopback CDP port, dedicated profile and fixed site URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-launch-"))
  const calls = []
  const fakeSpawn = (exe, args, options) => {
    calls.push({ exe, args, options })
    return { on() {}, unref() {} }
  }
  const result = launchDebugBrowser({ configDir: dir, spawnImpl: fakeSpawn, createShortcutImpl: () => null })
  assert.equal(result.ok, true)
  assert.equal(result.endpoint, DEBUG_ENDPOINT)
  assert.equal(result.hasLoginState, false)
  assert.equal(calls.length, 1)
  const { args, options } = calls[0]
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.some((a) => a.startsWith("--user-data-dir=") && a.includes("browser-debug-profile")))
  assert.ok(args.includes("--no-first-run"))
  for (const url of LAUNCH_URLS) assert.ok(args.includes(url))
  assert.equal(options.detached, true)
  assert.deepEqual(options.stdio, "ignore")
})

test("takeoverChromeProfile copies login files once and reports them", () => {
  const src = mkdtempSync(join(tmpdir(), "acb-src-profile-"))
  const dir = mkdtempSync(join(tmpdir(), "acb-dst-profile-"))
  mkdirSync(join(src, "Default", "Network"), { recursive: true })
  mkdirSync(join(src, "Default", "Local Storage", "leveldb"), { recursive: true })
  writeFileSync(join(src, "Local State"), "{}")
  writeFileSync(join(src, "Default", "Network", "Cookies"), "cookie-db")
  writeFileSync(join(src, "Default", "Local Storage", "leveldb", "000001.log"), "token-data")
  const result = takeoverChromeProfile({ configDir: dir, sourceUserData: src })
  assert.ok(result.copied.includes("Local State"))
  assert.ok(result.copied.includes("Network/Cookies"))
  assert.ok(result.copied.includes("Local Storage"))
  assert.equal(profileHasLoginState(result.profile), true)
  assert.equal(existsSync(join(result.profile, "Default", "Local Storage", "leveldb", "000001.log")), true)
})

test("takeoverChromeProfile rejects a missing source profile", () => {
  const dir = mkdtempSync(join(tmpdir(), "acb-empty-profile-"))
  assert.throws(() => takeoverChromeProfile({ configDir: dir, sourceUserData: join(dir, "missing") }), /未找到默认 Chrome 配置目录/)
})
