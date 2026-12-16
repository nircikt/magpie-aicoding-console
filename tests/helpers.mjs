// 测试辅助：JSON Response 与按 URL/方法脚本化的 fetch mock。
export function json(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), {
    status, headers: { "content-type": "application/json", ...headers },
  })
}

export function html(status, text) {
  return new Response(text, { status, headers: { "content-type": "text/html" } })
}

// rules: [{ method, includes, status, body, headers, delay, once }]
export function scriptedFetch(rules, { record = [] } = {}) {
  const used = new Set()
  return async (url, init = {}) => {
    const u = String(url)
    const method = init.method || "GET"
    record.push({ url: u, method, headers: init.headers || {}, body: init.body })
    const rule = rules.find((r, i) => !used.has(i)
      && (!r.method || r.method === method)
      && (r.includes ? u.includes(r.includes) : r.test ? r.test.test(u) : true))
    if (!rule) throw new Error(`unexpected request: ${method} ${u}`)
    if (rule.once !== false) used.add(rules.indexOf(rule))
    if (rule.delay) await new Promise((resolve) => setTimeout(resolve, rule.delay))
    const body = rule.body === undefined ? {} : rule.body
    const isHtml = typeof body === "string" && /^\s*</.test(body)
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: rule.status ?? 200,
      headers: { "content-type": isHtml ? "text/html" : "application/json", ...(rule.headers || {}) },
    })
  }
}

export const fixedNow = (iso = "2026-12-06T02:02:00.000Z") => {
  const t = Date.parse(iso)
  return () => t
}

export function baseAccount(overrides = {}) {
  return { id: "a1", siteId: "anyrouter", label: "A", enabled: true, metadata: {}, ...overrides }
}
