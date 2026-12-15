import test from "node:test"
import assert from "node:assert/strict"
import http2 from "node:http2"
import { createUpstreamTransport } from "../lib/h2-transport.mjs"
import { PenguinGoPlugin } from "../index.mjs"
import { sseDataLines } from "../lib/mmsp.mjs"

function startH2Server(handler) {
  return new Promise((resolve) => {
    const server = http2.createServer(handler)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve({
        server,
        origin: `https://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

test("createUpstreamTransport 复用持久 HTTP/2 会话完成流式与 JSON 请求并清理非 H2 头", async () => {
  const seenHeaders = []
  let requestCount = 0
  const srv = await startH2Server((req, res) => {
    requestCount += 1
    seenHeaders.push(req.headers)
    if (req.url === "/api/v1/stream") {
      let raw = ""
      req.setEncoding("utf8")
      req.on("data", (c) => { raw += c })
      req.on("end", () => {
        const body = JSON.parse(raw)
        assert.equal(body.hello, "world")
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write('data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"hi"}]}\n\n')
        res.end("data: [DONE]\n\n")
      })
      return
    }
    if (req.url === "/empty") {
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(429, { "content-type": "application/json", "retry-after": "3" })
    res.end(JSON.stringify({ error: { message: "slow down", status: 429 } }))
  })

  const transport = createUpstreamTransport({
    connectImpl: (origin) => http2.connect(origin.replace("https://", "http://")),
    pingIntervalMs: 0,
    fetchImpl: () => {
      throw new Error("should not fall back to fetch on healthy H2")
    },
  })

  try {
    transport.warm(srv.origin)

    const r1 = await transport.fetch(`${srv.origin}/api/v1/stream`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        connection: "keep-alive",
        host: "evil.example",
      },
      body: JSON.stringify({ hello: "world" }),
    })
    assert.equal(r1.status, 200)
    const lines = []
    for await (const d of sseDataLines(r1.body)) lines.push(d)
    assert.equal(lines.length, 2)
    assert.equal(lines[1], "[DONE]")

    const r2 = await transport.fetch(`${srv.origin}/empty`, { method: "GET" })
    assert.equal(r2.status, 204)
    assert.equal(r2.body, null)

    const r3 = await transport.fetch(`${srv.origin}/rate-limit`, { method: "GET" })
    assert.equal(r3.status, 429)
    assert.equal(r3.headers.get("retry-after"), "3")
    const errJson = await r3.json()
    assert.equal(errJson.error.message, "slow down")

    assert.equal(requestCount, 3)
    assert.equal(transport.sessionCount, 1)
    assert.equal(seenHeaders[0].connection, undefined)
    assert.equal(seenHeaders[0].host, undefined)
  } finally {
    transport.closeAll()
    await srv.close()
  }
})

test("createUpstreamTransport 在请求头未到达前 H2 失败时自动回退 fetchImpl", async () => {
  let fallbackCalls = 0
  const transport = createUpstreamTransport({
    // 连接一个未监听的本地端口触发 ECONNREFUSED
    connectImpl: () => http2.connect("http://127.0.0.1:1"),
    pingIntervalMs: 0,
    fetchImpl: async (url, init) => {
      fallbackCalls += 1
      return Response.json({ ok: true, url: String(url), method: init.method }, { status: 200 })
    },
  })

  try {
    const res = await transport.fetch("https://127.0.0.1:1/api/v1/models", { method: "GET" })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.ok, true)
    assert.equal(fallbackCalls, 1)
  } finally {
    transport.closeAll()
  }
})

test("createUpstreamTransport 支持 AbortSignal 中断流式请求且不触发回退", async () => {
  let serverCancelled = false
  let fallbackCalled = false
  const srv = await startH2Server((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write('data: {"ok":1}\n\n')
    req.on("close", () => {
      serverCancelled = true
    })
  })

  const transport = createUpstreamTransport({
    connectImpl: (origin) => http2.connect(origin.replace("https://", "http://")),
    pingIntervalMs: 0,
    fetchImpl: async () => {
      fallbackCalled = true
      return new Response("unexpected", { status: 500 })
    },
  })

  try {
    const ac = new AbortController()
    const res = await transport.fetch(`${srv.origin}/stream`, {
      method: "POST",
      body: "{}",
      signal: ac.signal,
    })
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    ac.abort()
    await assert.rejects(() => reader.read(), (err) => err?.name === "AbortError")
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(serverCancelled, true)
    assert.equal(fallbackCalled, false)
  } finally {
    transport.closeAll()
    await srv.close()
  }
})

test("PenguinGoPlugin loader 在非流式与流式字符串 body 路径无需 clone 也能正确解析请求体", async () => {
  const savedFetch = globalThis.fetch
  let seenUrl = ""
  let seenAuth = ""
  globalThis.fetch = async (url, init = {}) => {
    seenUrl = String(url)
    seenAuth = init.headers?.authorization || ""
    const sse = [
      'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.done","text":"fast"}]}',
      'data: {"role":"assistant","event_type":"stop","finish_reason":"stop","usage_metadata":{"prompt_tokens":4,"response_tokens":1,"thoughts_tokens":0,"cached_tokens":0}}',
      "data: [DONE]",
      "",
    ].join("\n\n")
    return new Response(sse, { status: 200 })
  }

  try {
    const plugin = await PenguinGoPlugin()
    const loaded = await plugin.auth.loader(async () => ({ key: "ep_fast_test" }))
    const res = await loaded.fetch("https://go.penguin.ooo/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, "fast")
    assert.equal(seenUrl, "https://go.penguin.ooo/api/v1/stream")
    assert.equal(seenAuth, "Bearer ep_fast_test")
  } finally {
    globalThis.fetch = savedFetch
  }
})
