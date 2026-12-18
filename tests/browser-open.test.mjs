import test from "node:test"
import assert from "node:assert/strict"
import { openInDefaultBrowser } from "../lib/browser-open.mjs"

function fakeSpawn({ fail = false, spawnEvent = true } = {}) {
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options })
    const handlers = {}
    const child = {
      once(event, fn) { handlers[event] = fn; return child },
      unref() {},
    }
    queueMicrotask(() => {
      if (fail) handlers.error?.(new Error("not found"))
      else if (spawnEvent) handlers.spawn?.()
    })
    return child
  }
  return { spawnImpl, calls }
}

test("Windows uses rundll32 without a shell or URL re-interpretation", async () => {
  const { spawnImpl, calls } = fakeSpawn()
  const result = await openInDefaultBrowser("https://www.openastra.cloud/profile?from=console&x=1", { platform: "win32", spawnImpl })
  assert.equal(result.opened, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, "rundll32.exe")
  assert.deepEqual(calls[0].args, ["url.dll,FileProtocolHandler", "https://www.openastra.cloud/profile?from=console&x=1"])
  assert.equal(calls[0].options.stdio, "ignore")
  assert.equal(calls[0].options.detached, true)
})

test("macOS and Linux use their native openers", async () => {
  for (const [platform, command] of [["darwin", "open"], ["linux", "xdg-open"]]) {
    const { spawnImpl, calls } = fakeSpawn()
    await openInDefaultBrowser("https://sub.omniai.cc/custom/daily-checkin", { platform, spawnImpl })
    assert.equal(calls[0].command, command)
    assert.deepEqual(calls[0].args, ["https://sub.omniai.cc/custom/daily-checkin"])
  }
})

test("unsafe, non-http and unsupported-platform URLs are rejected before spawn", async () => {
  for (const url of ["javascript:alert(1)", "file:///C:/Windows/win.ini", "https://user:password@example.com/"]) {
    let called = false
    await assert.rejects(openInDefaultBrowser(url, { platform: "win32", spawnImpl: () => { called = true } }))
    assert.equal(called, false, url)
  }
  await assert.rejects(openInDefaultBrowser("https://sub.omniai.cc", { platform: "aix", spawnImpl: () => null }))
})

test("spawn errors surface instead of reporting a fake success", async () => {
  const { spawnImpl } = fakeSpawn({ fail: true })
  await assert.rejects(openInDefaultBrowser("https://sub.omniai.cc", { platform: "win32", spawnImpl }), /not found/)
})
