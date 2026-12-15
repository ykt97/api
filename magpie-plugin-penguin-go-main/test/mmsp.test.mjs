import test from "node:test"
import assert from "node:assert/strict"
import { toMmspRequest, MmspTranslator, mmspResponseToOpenAI, normalizeToolParameters } from "../lib/mmsp.mjs"
import { unitsToAmount, formatMoney, parseCookieInput, buildSeedModels } from "../lib/api.mjs"
import { PenguinGoPlugin } from "../index.mjs"

test("toMmspRequest 提取 system_prompt、合并相邻 user/tool_result 并映射 thinking_level", () => {
  const mmsp = toMmspRequest({
    model: "deepseek-v4-pro",
    reasoning_effort: "high",
    temperature: 0.2,
    max_tokens: 1024,
    messages: [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Check Beijing" },
      {
        role: "assistant",
        reasoning_content: "Let me call get_weather.",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Beijing\"}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "{\"temp\":20}" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
  })

  assert.equal(mmsp.model, "deepseek-v4-pro")
  assert.equal(mmsp.config.system_prompt, "You are concise.")
  assert.equal(mmsp.config.thinking_level, "high")
  assert.equal(mmsp.config.thinking_summary, true)
  assert.equal(mmsp.config.max_tokens, 1024)
  assert.equal(mmsp.messages.length, 3)
  assert.equal(mmsp.messages[1].content_items[0].type, "thinking.done")
  assert.equal(mmsp.messages[1].content_items[1].type, "tool_call.done")
  assert.equal(mmsp.messages[2].role, "user")
  assert.equal(mmsp.messages[2].content_items[0].type, "tool_result.done")
  assert.equal(mmsp.messages[2].content_items[0].tool_call_id, "call_1")
})

test("toMmspRequest 对思考模型或启用 thinking_level 的小 max_tokens 施加 1024 下限以避免上游 502", () => {
  // gemini-4-hydrogen 探针/小 max_tokens 自动抬升至 1024
  const probe = toMmspRequest({
    model: "gemini-4-hydrogen",
    max_tokens: 16,
    messages: [{ role: "user", content: "Say ok" }],
  })
  assert.equal(probe.config.max_tokens, 1024)

  // max_completion_tokens 同样受保护，且大于 1024 的值原样保留
  const large = toMmspRequest({
    model: "gemini-4-hydrogen",
    max_completion_tokens: 4096,
    messages: [{ role: "user", content: "Say ok" }],
  })
  assert.equal(large.config.max_tokens, 4096)

  // 未传 max_tokens 时保持省略，不凭空注入
  const omitted = toMmspRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "Say ok" }],
  })
  assert.equal(omitted.config.max_tokens, undefined)

  // 非 Gemini 模型在显式开启 thinking_level 时同样抬升至 1024
  const flashThinking = toMmspRequest({
    model: "deepseek-flash",
    reasoning_effort: "high",
    max_tokens: 64,
    messages: [{ role: "user", content: "Say ok" }],
  })
  assert.equal(flashThinking.config.max_tokens, 1024)

  // 非思考模型且未开启 thinking_level 时原样保留小 max_tokens
  const nonThinking = toMmspRequest({
    model: "deepseek-search",
    max_tokens: 64,
    messages: [{ role: "user", content: "Say ok" }],
  })
  assert.equal(nonThinking.config.max_tokens, 64)
})

test("MmspTranslator 对 delta + done 去重并保留 fidelity 缓存供下一轮回放", async () => {
  const events = [
    { role: "assistant", event_type: "delta", content_items: [{ type: "thinking.delta", thinking: "Plan" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "thinking.done", thinking: "Plan", fidelity: { encrypted_content: "enc_1" } }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "Hel" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.delta", text: "lo" }] },
    { role: "assistant", event_type: "delta", content_items: [{ type: "text.done", text: "Hello!" }] },
    {
      role: "assistant",
      event_type: "delta",
      content_items: [
        { type: "tool_call.done", name: "ping", arguments: "{\"x\":1}", tool_call_id: "call_abc", fidelity: { signature: "sig_123" } },
      ],
    },
    {
      role: "assistant",
      event_type: "stop",
      finish_reason: "tool_call",
      usage_metadata: { prompt_tokens: 10, thoughts_tokens: 2, response_tokens: 5, cached_tokens: 4 },
    },
  ]

  const translator = new MmspTranslator("gemini-3.6-flash")
  const chunks = []
  for (const ev of events) chunks.push(...translator.push(ev))
  chunks.push(...translator.finalize())

  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("")
  const thinking = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "").join("")
  assert.equal(text, "Hello!")
  assert.equal(thinking, "Plan")
  assert.equal(translator.toolCalls.length, 1)
  assert.equal(translator.toolCalls[0].args, "{\"x\":1}")

  const tailChunk = chunks.at(-1)
  assert.equal(tailChunk.usage.prompt_tokens, 14)
  assert.equal(tailChunk.usage.completion_tokens, 7)
  assert.equal(tailChunk.usage.total_tokens, 21)
  assert.equal(tailChunk.usage.prompt_tokens_details.cached_tokens, 4)
  assert.equal(tailChunk.usage.completion_tokens_details.reasoning_tokens, 2)

  // 验证下一轮回放自动带上缓存的 fidelity
  const replay = toMmspRequest({
    model: "gemini-3.6-flash",
    messages: [
      {
        role: "assistant",
        reasoning_content: "Plan",
        tool_calls: [{ id: "call_abc", type: "function", function: { name: "ping", arguments: "{\"x\":1}" } }],
      },
    ],
  })
  assert.deepEqual(replay.messages[0].content_items[0].fidelity, { encrypted_content: "enc_1" })
  assert.deepEqual(replay.messages[0].content_items[1].fidelity, { signature: "sig_123" })
})

test("mmspResponseToOpenAI 支持流式与非流式输出", async () => {
  const sseBody = [
    'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"OK"}]}',
    'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.done","text":"OK"}]}',
    'data: {"role":"assistant","event_type":"stop","finish_reason":"stop","usage_metadata":{"prompt_tokens":3,"response_tokens":1,"thoughts_tokens":0,"cached_tokens":0}}',
    "data: [DONE]",
    "",
  ].join("\n\n")

  const streamRes = await mmspResponseToOpenAI(new Response(sseBody, { status: 200 }), {
    model: "deepseek-v4-pro",
    stream: true,
  })
  const streamText = await streamRes.text()
  assert.match(streamText, /"content":"OK"/)
  assert.match(streamText, /\[DONE\]/)

  const jsonRes = await mmspResponseToOpenAI(new Response(sseBody, { status: 200 }), {
    model: "deepseek-v4-pro",
    stream: false,
  })
  const jsonBody = await jsonRes.json()
  assert.equal(jsonBody.choices[0].message.content, "OK")
  assert.equal(jsonBody.usage.total_tokens, 4)
})

test("余额换算、Cookie 解析与插件钩子契约", async () => {
  assert.equal(unitsToAmount(15000000000000, { displayCurrency: "CNY", cnyPerUsd: 7 }), 15)
  assert.equal(formatMoney(15, { displayCurrency: "CNY" }), "¥15.00")
  assert.equal(parseCookieInput("Cookie: sid=abc; x=1"), "sid=abc; x=1")
  assert.ok(buildSeedModels()["deepseek-v4-pro"])

  const plugin = await PenguinGoPlugin()
  assert.equal(plugin.auth.provider, "penguin-go")
  assert.equal(plugin.auth.methods.length, 3)
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.provider.models, "function")

  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider["penguin-go"].npm, "@ai-sdk/openai-compatible")
})

test("并行 tool_calls、webtool 兜底与空截断流拦截", async () => {
  // 1) 同轮多个 tool_calls（含先 name 后补 id 与连续两个调用）
  const t = new MmspTranslator("gemini-3.6-flash")
  t.push({ role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.delta", name: "a", arguments: "{\"x\":1", tool_call_id: "c1" }] })
  t.push({ role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.delta", name: "", arguments: "}", tool_call_id: "" }] })
  t.push({ role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.done", name: "a", arguments: "{\"x\":1}", tool_call_id: "c1" }] })
  t.push({ role: "assistant", event_type: "delta", content_items: [{ type: "tool_call.done", name: "b", arguments: "{\"y\":2}", tool_call_id: "c2" }] })
  assert.equal(t.toolCalls.length, 2)
  assert.equal(t.toolCalls[0].args, "{\"x\":1}")
  assert.equal(t.toolCalls[1].id, "c2")

  // 2) webtool 兜底输出
  const wt = new MmspTranslator("deepseek-search")
  wt.push({
    role: "assistant",
    event_type: "delta",
    content_items: [{ type: "webtool.done", webdata: [{ title: "MMSP", url: "https://mmsp.dev", content: "Protocol" }] }],
  })
  assert.match(wt.textSent, /\[MMSP\]\(https:\/\/mmsp\.dev\)/)

  // 3) 空流/提前断开（无任何有效输出且无 stop 事件）返回 502 错误
  const emptyRes = await mmspResponseToOpenAI(new Response("", { status: 200 }), {
    model: "deepseek-v4-pro",
    stream: false,
  })
  assert.equal(emptyRes.status, 502)
})

test("createClient 覆盖 usage/checkin/ensureApiKey 完整路径", async () => {
  const { createClient } = await import("../lib/api.mjs")
  const calls = []
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {} })
    const u = new URL(url)
    if (u.pathname === "/api/session") {
      return Response.json({
        user: { id: 7, email: "u@example.com", membershipTier: "vip" },
        csrfToken: "csrf-123",
        currency: { displayCurrency: "CNY", cnyPerUsd: 7 },
      })
    }
    if (u.pathname === "/api/me/overview") {
      return Response.json({ apiKeys: [{ id: 10, name: "Default", copyable: true }] })
    }
    if (u.pathname === "/api/keys/10/copy") {
      assert.equal(init.headers["x-csrf-token"], "csrf-123")
      return Response.json({ key: "ep_mock_key_123456" })
    }
    if (u.pathname === "/api/me/daily-checkin") {
      assert.equal(init.headers["x-csrf-token"], "csrf-123")
      return Response.json({ alreadyClaimed: false, generalAmount: 1.5, googleCreditAmount: 2 })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }
  const c = createClient({ fetchImpl: fakeFetch })
  const key = await c.ensureApiKey("sid=ok")
  assert.equal(key, "ep_mock_key_123456")
  const ck = await c.dailyCheckin("sid=ok")
  assert.equal(ck.generalAmount, 1.5)
  assert.equal(ck.googleCreditAmount, 2)
})

test("normalizeToolParameters 与 toMmspRequest 兼容转换 exclusiveMinimum/exclusiveMaximum 且不改写原始输入与示例数据", () => {
  const inputSchema = {
    type: "object",
    properties: {
      limit: { type: "integer", exclusiveMinimum: 0 },
      strictInt: { type: "integer", minimum: 5, exclusiveMinimum: 0, exclusiveMaximum: 10 },
      floatInt: { type: "integer", exclusiveMinimum: 1.2, exclusiveMaximum: 4.5 },
      timeout: { type: "number", exclusiveMinimum: 0, maximum: 120 },
      rate: { type: "number", exclusiveMinimum: 0, not: { const: 1 } },
      openInterval: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
      draft4Int: { type: "integer", minimum: 0, exclusiveMinimum: true },
      draft4Num: { type: "number", minimum: 0, exclusiveMinimum: true },
      nested: {
        type: "array",
        items: {
          anyOf: [
            { type: "integer", exclusiveMinimum: -1 },
            { type: "number", exclusiveMaximum: 5 },
          ],
        },
      },
      default: { type: "integer", exclusiveMinimum: 2 },
    },
    default: { exclusiveMinimum: 0 },
    examples: [{ exclusiveMinimum: 0, exclusiveMaximum: 10 }],
    $defs: {
      page: { type: "integer", exclusiveMinimum: 0 },
    },
  }
  const snapshot = structuredClone(inputSchema)

  const mmsp = toMmspRequest({
    model: "deepseek-v4-pro",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "glob", parameters: inputSchema } }],
  })

  // 调用方输入不被修改
  assert.deepEqual(inputSchema, snapshot)

  const out = mmsp.config.tools[0].parameters
  // 整数转换及既有更严格边界保留
  assert.deepEqual(out.properties.limit, { type: "integer", minimum: 1 })
  assert.deepEqual(out.properties.strictInt, { type: "integer", minimum: 5, maximum: 9 })
  assert.deepEqual(out.properties.floatInt, { type: "integer", minimum: 2, maximum: 4 })

  // 小数转换：webfetch.timeout 典型结构
  assert.deepEqual(out.properties.timeout, {
    type: "number",
    minimum: 0,
    not: { maximum: 0 },
    maximum: 120,
  })

  // 已有 not 时追加到 allOf，不覆盖原条件
  assert.deepEqual(out.properties.rate, {
    type: "number",
    minimum: 0,
    not: { const: 1 },
    allOf: [{ not: { maximum: 0 } }],
  })

  // 双开区间同时存在
  assert.deepEqual(out.properties.openInterval, {
    type: "number",
    minimum: 0,
    maximum: 1,
    not: { maximum: 0 },
    allOf: [{ not: { minimum: 1 } }],
  })

  // Draft-04 布尔型也同步兼容
  assert.deepEqual(out.properties.draft4Int, { type: "integer", minimum: 1 })
  assert.deepEqual(out.properties.draft4Num, { type: "number", minimum: 0, not: { maximum: 0 } })

  // 嵌套数组 items / anyOf / $defs / 名为 default 的属性均被转换
  assert.deepEqual(out.properties.nested.items.anyOf[0], { type: "integer", minimum: 0 })
  assert.deepEqual(out.properties.nested.items.anyOf[1], { type: "number", maximum: 5, not: { minimum: 5 } })
  assert.deepEqual(out.properties.default, { type: "integer", minimum: 3 })
  assert.deepEqual(out.$defs.page, { type: "integer", minimum: 1 })

  // 关键字 default / examples 中的普通数据不被当成 Schema 改写
  assert.deepEqual(out.default, { exclusiveMinimum: 0 })
  assert.deepEqual(out.examples, [{ exclusiveMinimum: 0, exclusiveMaximum: 10 }])

  // 已有更严格 minimum 时不生成多余 not
  assert.deepEqual(
    normalizeToolParameters({ type: "number", minimum: 5, exclusiveMinimum: 0 }),
    { type: "number", minimum: 5 },
  )
})

test("toMmspRequest 对低于 1024 的显式输出预算设下限，保留更高预算且不强加未指定预算", () => {
  const probeReq = toMmspRequest({
    model: "gemini-4-hydrogen",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(probeReq.config.max_tokens, 1024)

  const maxCompletionReq = toMmspRequest({
    model: "gemini-3.8-flash",
    max_completion_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(maxCompletionReq.config.max_tokens, 1024)

  const higherReq = toMmspRequest({
    model: "gemini-4-hydrogen",
    max_tokens: 4096,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(higherReq.config.max_tokens, 4096)

  const unsetReq = toMmspRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal("max_tokens" in unsetReq.config, false)
})

test("X-Magpie-Effort 映射与按模型能力省略不支持的 temperature", async () => {
  // 1) X-Magpie-Effort 映射到 MMSP thinking_level，Gemini/DeepSeek 省略 temperature
  const geminiReq = toMmspRequest(
    {
      model: "gemini-4-hydrogen",
      temperature: 0.7,
      messages: [{ role: "user", content: "hi" }],
    },
    "gemini-4-hydrogen",
    { headers: new Headers({ "X-Magpie-Effort": "x-high" }) },
  )
  assert.equal(geminiReq.config.thinking_level, "xhigh")
  assert.equal(geminiReq.config.thinking_summary, true)
  assert.equal("temperature" in geminiReq.config, false)

  // minimal / off -> none 且不请求 thinking_summary
  const minimalReq = toMmspRequest(
    {
      model: "gemini-3.8-flash",
      temperature: 1.0,
      messages: [{ role: "user", content: "hi" }],
    },
    "gemini-3.8-flash",
    { headers: { "x-magpie-effort": "minimal" } },
  )
  assert.equal(minimalReq.config.thinking_level, "none")
  assert.equal(minimalReq.config.thinking_summary, false)
  assert.equal("temperature" in minimalReq.config, false)

  // 非思考模型（deepseek-search）不附带 thinking_level
  const searchReq = toMmspRequest(
    {
      model: "deepseek-search",
      temperature: 0.5,
      messages: [{ role: "user", content: "news" }],
    },
    "deepseek-search",
    { headers: new Headers({ "X-Magpie-Effort": "high" }) },
  )
  assert.equal("thinking_level" in searchReq.config, false)
  assert.equal("temperature" in searchReq.config, false)

  // 支持 temperature 的模型（glm-*）正常保留
  const glmReq = toMmspRequest({
    model: "glm-5.4",
    temperature: 0.3,
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(glmReq.config.temperature, 0.3)

  // modelEntry 能力声明准确反映 temperature 支持情况
  const models = buildSeedModels()
  assert.equal(models["gemini-4-hydrogen"].capabilities.temperature, false)
  assert.equal(models["gemini-3.8-flash"].capabilities.temperature, false)
  assert.equal(models["deepseek-v4-pro"].capabilities.temperature, false)

  // 2) 插件 loader.fetch 把 X-Magpie-Effort 传给 MMSP 转换器且过滤掉不支持的 temperature
  const savedFetch = globalThis.fetch
  let capturedMmsp = null
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/stream") {
      capturedMmsp = JSON.parse(String(init.body))
      const sse = [
        'data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.done","text":"pong"}]}',
        'data: {"role":"assistant","event_type":"stop","finish_reason":"stop","usage_metadata":{"prompt_tokens":2,"response_tokens":1,"thoughts_tokens":0,"cached_tokens":0}}',
        "data: [DONE]",
        "",
      ].join("\n\n")
      return new Response(sse, { status: 200 })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }

  try {
    const plugin = await PenguinGoPlugin()
    const loaded = await plugin.auth.loader(async () => ({ key: "ep_test" }))
    const res = await loaded.fetch("https://go.penguin.ooo/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-magpie-effort": "high",
      },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        max_tokens: 16,
        temperature: 0.7,
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(capturedMmsp.config.max_tokens, 1024)
    assert.equal(capturedMmsp.config.thinking_level, "high")
    assert.equal("temperature" in capturedMmsp.config, false)
  } finally {
    globalThis.fetch = savedFetch
  }
})

test("保留上游 HTTP/SSE 错误 status 与 code，改进 SSE 解析，并在客户端取消时释放上游流", async () => {
  // 1) 非流式 SSE error 保留 status 与 code
  const sseErrBody = [
    'data: {"error":{"message":"rate limited","type":"rate_limit_error","code":"rate_limit_exceeded","status":429}}',
    "data: [DONE]",
    "",
  ].join("\n\n")
  const nonStreamErr = await mmspResponseToOpenAI(new Response(sseErrBody, { status: 200 }), {
    model: "gemini-4-hydrogen",
    stream: false,
  })
  assert.equal(nonStreamErr.status, 429)
  const nonStreamJson = await nonStreamErr.json()
  assert.equal(nonStreamJson.error.code, "rate_limit_exceeded")
  assert.equal(nonStreamJson.error.status, 429)

  // 2) 流式 SSE error 与 event: error 保留 status 与 code
  const streamErrRes = await mmspResponseToOpenAI(
    new Response(
      'event: error\r\ndata: {"message":"quota exceeded","type":"insufficient_quota","code":"quota_empty","status":402}\r\n\r\n',
      { status: 200 },
    ),
    { model: "gemini-3.8-flash", stream: true },
  )
  const streamErrText = await streamErrRes.text()
  assert.match(streamErrText, /"code":"quota_empty"/)
  assert.match(streamErrText, /"status":402/)

  // 3) 改进 SSE 解析：跨块 \r\n 拆分、多行 data、UTF-8 BOM
  const encoder = new TextEncoder()
  const fragmentedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('\uFEFFdata: {"role":"assistant",\r'))
      controller.enqueue(encoder.encode('\ndata: "event_type":"delta","content_items":[{"type":"text.done","text":"OK"}]}\r\n\r\n'))
      controller.enqueue(encoder.encode('data: {"role":"assistant","event_type":"stop","finish_reason":"stop"}\rdata: [DONE]\r'))
      controller.close()
    },
  })
  const parsedRes = await mmspResponseToOpenAI(new Response(fragmentedStream, { status: 200 }), {
    model: "gemini-3.8-flash",
    stream: false,
  })
  assert.equal(parsedRes.status, 200)
  const parsedJson = await parsedRes.json()
  assert.equal(parsedJson.choices[0].message.content, "OK")

  // 4) 客户端取消 stream 时真正释放（cancel）已被 reader 锁定的上游流
  let upstreamCancelled = false
  const hangingStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"hi"}]}\n\n'))
    },
    cancel() {
      upstreamCancelled = true
    },
  })
  const clientRes = await mmspResponseToOpenAI(new Response(hangingStream, { status: 200 }), {
    model: "gemini-4-hydrogen",
    stream: true,
  })
  const clientReader = clientRes.body.getReader()
  await clientReader.read()
  await clientReader.cancel("client stopped")
  assert.equal(upstreamCancelled, true)

  // 4b) AbortSignal 触发时同样释放流式与非流式上游流
  let abortedStreamCancelled = false
  const acStream = new AbortController()
  const abortableStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"hi"}]}\n\n'))
    },
    cancel() {
      abortedStreamCancelled = true
    },
  })
  const abortStreamRes = await mmspResponseToOpenAI(new Response(abortableStream, { status: 200 }), {
    model: "gemini-4-hydrogen",
    stream: true,
    signal: acStream.signal,
  })
  const r2 = abortStreamRes.body.getReader()
  await r2.read()
  acStream.abort()
  await r2.read()
  assert.equal(abortedStreamCancelled, true)

  let abortedNonStreamCancelled = false
  const acNonStream = new AbortController()
  const abortableNonStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"role":"assistant","event_type":"delta","content_items":[{"type":"text.delta","text":"hi"}]}\n\n'))
      setTimeout(() => acNonStream.abort(), 15)
    },
    cancel() {
      abortedNonStreamCancelled = true
    },
  })
  await assert.rejects(
    mmspResponseToOpenAI(new Response(abortableNonStream, { status: 200 }), {
      model: "gemini-4-hydrogen",
      stream: false,
      signal: acNonStream.signal,
    }),
    (err) => err?.name === "AbortError",
  )
  assert.equal(abortedNonStreamCancelled, true)
  // 5) HTTP 错误响应保留 status 与顶层/嵌套 code
  const savedFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json(
    { error: { message: "bad key", type: "authentication_error" }, code: "invalid_key" },
    { status: 403 },
  )
  try {
    const plugin = await PenguinGoPlugin()
    const loaded = await plugin.auth.loader(async () => ({ key: "ep_test" }))
    const httpErr = await loaded.fetch("https://go.penguin.ooo/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(httpErr.status, 403)
    const httpErrJson = await httpErr.json()
    assert.equal(httpErrJson.error.code, "invalid_key")
    assert.equal(httpErrJson.error.status, 403)
  } finally {
    globalThis.fetch = savedFetch
  }
})

test("auth.usage 在仅有 Google 额度时不让归零通用余额阻断 gemini 模型", async () => {
  const { UNITS_PER_CNY } = await import("../lib/api.mjs")
  const runUsageCase = async ({ generalCny, googleCny }) => {
    const savedFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(url)
      if (u.pathname === "/api/session") {
        return Response.json({
          user: { id: 1, email: "u@example.com", membershipTier: "standard", balance: Math.round(generalCny * UNITS_PER_CNY) },
          currency: { displayCurrency: "CNY", cnyPerUsd: 7 },
        })
      }
      if (u.pathname === "/api/me/balance") {
        return Response.json({
          accountUnits: Math.round(generalCny * UNITS_PER_CNY),
          googleCreditUnits: Math.round(googleCny * UNITS_PER_CNY),
        })
      }
      if (u.pathname === "/api/me/shell") {
        return Response.json({ dailyCheckin: { claimedToday: true, date: "2026-12-13" } })
      }
      return Response.json({}, { status: 404 })
    }
    try {
      const plugin = await PenguinGoPlugin()
      return await plugin.auth.usage(async () => ({
        key: "ep_test",
        metadata: { panelCookie: "relay_session=ok" },
      }))
    } finally {
      globalThis.fetch = savedFetch
    }
  }

  // 1) 通用余额=0 且 Google 额度>0：通用余额标记 aside，Google 额度启用并限定 gemini-
  const googleOnly = await runUsageCase({ generalCny: 0, googleCny: 196.22 })
  assert.equal(googleOnly.windows[0].name, "通用余额")
  assert.equal(googleOnly.windows[0].balance, 0)
  assert.equal(googleOnly.windows[0].aside, true)
  assert.equal(googleOnly.windows[1].name, "Google 额度")
  assert.equal(googleOnly.windows[1].balance, 196.22)
  assert.equal(googleOnly.windows[1].aside, undefined)
  assert.equal(googleOnly.windows[1].model, "gemini-")

  // 2) 通用余额>0 且 Google 额度=0：通用余额生效，Google 额度保持 aside 避免误拦
  const generalOnly = await runUsageCase({ generalCny: 9.1, googleCny: 0 })
  assert.equal(generalOnly.windows[0].aside, undefined)
  assert.equal(generalOnly.windows[0].balance, 9.1)
  assert.equal(generalOnly.windows[1].aside, true)

  // 3) 两者皆为 0：通用余额保持非 aside 以便本地及时拦截无额度账号
  const empty = await runUsageCase({ generalCny: 0, googleCny: 0 })
  assert.equal(empty.windows[0].aside, undefined)
  assert.equal(empty.windows[0].balance, 0)
  assert.equal(empty.windows[1].aside, true)
})
