import test from "node:test"
import assert from "node:assert/strict"
import { persistLoginCookies } from "../lib/cookie-persist.mjs"

test("persistLoginCookies only extends whitelisted auth session cookies", async () => {
  const sent = []
  const now = Math.floor(Date.now() / 1000)
  class FakeSocket {
    constructor() { setTimeout(() => this.handlers?.open?.(), 0) }
    addEventListener(type, fn) { (this.handlers ??= {})[type] = fn }
    send(raw) {
      const msg = JSON.parse(raw)
      sent.push(msg)
      if (msg.method === "Network.getAllCookies") {
        queueMicrotask(() => this.handlers.message?.({ data: JSON.stringify({
          id: msg.id, result: { cookies: [
            { name: "user_session", value: "gh-auth", domain: "github.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
            { name: "session", value: "linuxdo-auth", domain: ".linux.do", path: "/", expires: -1, httpOnly: true, secure: true },
            { name: "new_api_refresh", value: "already-long", domain: "api.cn.com", path: "/api/user/auth", expires: now + 90 * 86400 },
            { name: "_ga", value: "tracker", domain: "api.cn.com", path: "/", expires: -1 },
            { name: "user_session", value: "other", domain: "evil.example", path: "/", expires: -1 },
          ] },
        }) }))
      } else if (msg.method === "Network.setCookie") {
        queueMicrotask(() => this.handlers.message?.({ data: JSON.stringify({ id: msg.id, result: { success: true } }) }))
      }
    }
    close() {}
  }
  const fetchImpl = async () => ({ status: 200, json: async () => [{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }] })
  const result = await persistLoginCookies({ fetchImpl, WebSocketImpl: FakeSocket })
  assert.equal(result.ok, true)
  assert.equal(result.persisted, 2)
  assert.deepEqual(result.domains, [".linux.do", "github.com"])
  const sets = sent.filter((m) => m.method === "Network.setCookie")
  assert.equal(sets.length, 2)
  for (const s of sets) assert.ok(s.params.expires > now + 29 * 86400)
  assert.ok(sets.some((s) => s.params.name === "user_session" && s.params.domain === "github.com"))
  assert.ok(sets.some((s) => s.params.name === "session" && s.params.domain === ".linux.do"))
})
