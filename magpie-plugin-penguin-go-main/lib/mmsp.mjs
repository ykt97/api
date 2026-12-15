/**
 * OpenAI Chat Completions ↔ MMSP (/api/v1/stream) 协议转换器
 * 参考 @prismshadow/mmsp 协议规范与 penguin-bridge 验证逻辑。
 */
import crypto from "node:crypto"
import { supportsReasoning, supportsTemperature } from "./api.mjs"
import { isGeminiModel, normalizeGoogleSchema } from "./google-schema.mjs"

const THINKING_LEVELS = new Set(["none", "low", "medium", "high", "xhigh", "max"])
// Penguin Go MMSP 中 max_tokens 同时包含 thoughts_tokens 与 response_tokens。
// Gemini 思考模型（尤其是默认开启思考的 gemini-4-hydrogen）或显式开启 thinking_level 时，
// 若探针/客户端传入过小的 max_tokens（如 1~64），思考耗尽预算后上游会直接返回 502。
const MIN_THINKING_MAX_TOKENS = 1024
const THINKING_MODEL_RE = /^(?:gemini-|deepseek-v4-pro\b)/i
const EFFORT_ALIASES = {
  minimal: "none",
  off: "none",
  disable: "none",
  disabled: "none",
  false: "none",
  0: "none",
  med: "medium",
  mid: "medium",
  normal: "medium",
  moderate: "medium",
  "x-high": "xhigh",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  very_high: "xhigh",
  "very-high": "xhigh",
  maximum: "max",
}
// 进程内缓存：保存上游返回的 fidelity（如 Gemini thought_signature、DeepSeek encrypted_content）
// 以在多轮工具调用/思考回放时自动补齐，对客户端完全透明。
const MAX_FIDELITY_CACHE = 512
const toolFidelityCache = new Map()
const thinkingFidelityCache = new Map()

function cacheSet(map, key, value) {
  if (!key || !value || typeof value !== "object") return
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MAX_FIDELITY_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function thinkingDigest(text) {
  return crypto.createHash("sha1").update(String(text)).digest("hex").slice(0, 20)
}

const SCHEMA_SINGLE_KEYS = [
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
]
const SCHEMA_ARRAY_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"]
const SCHEMA_MAP_KEYS = ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"]

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function appendAllOfConstraint(schema, constraint) {
  schema.allOf = Array.isArray(schema.allOf) ? [...schema.allOf, constraint] : [constraint]
}

/** 递归把 Draft-07/2020-12 数值型与 Draft-04 布尔型 exclusiveMinimum/exclusiveMaximum 转换为上游兼容的等价约束 */
export function normalizeToolParameters(schema, seen = new WeakSet()) {
  if (!isPlainObject(schema) || seen.has(schema)) return schema
  seen.add(schema)
  try {
    const out = { ...schema }

    if (Array.isArray(out.items)) {
      out.items = out.items.map((item) => normalizeToolParameters(item, seen))
    } else if (isPlainObject(out.items)) {
      out.items = normalizeToolParameters(out.items, seen)
    }

    for (const key of SCHEMA_SINGLE_KEYS) {
      if (isPlainObject(out[key])) out[key] = normalizeToolParameters(out[key], seen)
    }

    for (const key of SCHEMA_ARRAY_KEYS) {
      if (Array.isArray(out[key])) {
        out[key] = out[key].map((item) => normalizeToolParameters(item, seen))
      }
    }

    for (const key of SCHEMA_MAP_KEYS) {
      if (isPlainObject(out[key])) {
        const mapped = {}
        for (const [prop, sub] of Object.entries(out[key])) {
          mapped[prop] = normalizeToolParameters(sub, seen)
        }
        out[key] = mapped
      }
    }

    if (isPlainObject(out.dependencies)) {
      const mapped = {}
      for (const [prop, dep] of Object.entries(out.dependencies)) {
        mapped[prop] = isPlainObject(dep) ? normalizeToolParameters(dep, seen) : dep
      }
      out.dependencies = mapped
    }

    const types = Array.isArray(out.type) ? out.type : typeof out.type === "string" ? [out.type] : []
    const integerOnly = types.includes("integer") && !types.includes("number")

    const rawExMin = out.exclusiveMinimum
    const exMinBound = typeof rawExMin === "number" && Number.isFinite(rawExMin)
      ? rawExMin
      : rawExMin === true && typeof out.minimum === "number" && Number.isFinite(out.minimum)
        ? out.minimum
        : null
    if (exMinBound !== null) {
      delete out.exclusiveMinimum
      if (integerOnly) {
        const nextMin = Math.floor(exMinBound) + 1
        out.minimum = typeof out.minimum === "number" && Number.isFinite(out.minimum)
          ? Math.max(out.minimum, nextMin)
          : nextMin
      } else {
        const hasMin = typeof out.minimum === "number" && Number.isFinite(out.minimum)
        if (!hasMin || out.minimum <= exMinBound) {
          out.minimum = exMinBound
          if (out.not === undefined) {
            out.not = { maximum: exMinBound }
          } else {
            appendAllOfConstraint(out, { not: { maximum: exMinBound } })
          }
        }
      }
    } else if (typeof rawExMin === "boolean" || typeof rawExMin === "number") {
      delete out.exclusiveMinimum
    }

    const rawExMax = out.exclusiveMaximum
    const exMaxBound = typeof rawExMax === "number" && Number.isFinite(rawExMax)
      ? rawExMax
      : rawExMax === true && typeof out.maximum === "number" && Number.isFinite(out.maximum)
        ? out.maximum
        : null
    if (exMaxBound !== null) {
      delete out.exclusiveMaximum
      if (integerOnly) {
        const nextMax = Math.ceil(exMaxBound) - 1
        out.maximum = typeof out.maximum === "number" && Number.isFinite(out.maximum)
          ? Math.min(out.maximum, nextMax)
          : nextMax
      } else {
        const hasMax = typeof out.maximum === "number" && Number.isFinite(out.maximum)
        if (!hasMax || out.maximum >= exMaxBound) {
          out.maximum = exMaxBound
          if (out.not === undefined) {
            out.not = { minimum: exMaxBound }
          } else {
            appendAllOfConstraint(out, { not: { minimum: exMaxBound } })
          }
        }
      }
    } else if (typeof rawExMax === "boolean" || typeof rawExMax === "number") {
      delete out.exclusiveMaximum
    }

    return out
  } finally {
    seen.delete(schema)
  }
}

function contentToItems(content) {
  if (content == null) return []
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text.done", text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const items = []
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      if (part.length > 0) items.push({ type: "text.done", text: part })
      continue
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      items.push({ type: "text.done", text: part.text })
    } else if (part.type === "input_text" && typeof part.text === "string" && part.text.length > 0) {
      items.push({ type: "text.done", text: part.text })
    } else if (part.type === "image_url" && part.image_url?.url) {
      items.push({ type: "image_url.done", image_url: part.image_url.url })
    } else if (part.type === "input_image" && (part.image_url || part.url)) {
      items.push({ type: "image_url.done", image_url: part.image_url || part.url })
    }
  }
  return items
}

function reasoningOf(message) {
  for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
    const value = message[field]
    if (typeof value === "string" && value.length > 0) return value
  }
  return ""
}

function toolChoiceOf(toolChoice) {
  if (toolChoice == null) return undefined
  if (typeof toolChoice === "string") return toolChoice
  if (typeof toolChoice === "object") {
    if (toolChoice.type === "function" && toolChoice.function?.name) return [toolChoice.function.name]
    if (toolChoice.type === "allowed_tools" || toolChoice.type === "allowed-tools") return "auto"
  }
  return undefined
}

function headerGet(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === "function") return headers.get(name) ?? undefined
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

function normalizeEffort(raw) {
  if (typeof raw !== "string") return undefined
  const level = raw.trim().toLowerCase()
  if (!level || level === "auto" || level === "default") return undefined
  if (THINKING_LEVELS.has(level)) return level
  return EFFORT_ALIASES[level]
}

function thinkingLevelOf(body, model, headers) {
  if (!supportsReasoning(model)) return undefined
  const headerEffort = headerGet(headers, "x-magpie-effort")
  const candidates = [
    body.thinking_level,
    headerEffort,
    body.reasoning_effort,
    body.reasoning?.effort,
  ]
  for (const raw of candidates) {
    const mapped = normalizeEffort(raw)
    if (mapped) return mapped
  }
  return undefined
}

function sessionIdOf(body, systemPrompt) {
  if (typeof body.session_id === "string" && body.session_id) return body.session_id
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) return body.prompt_cache_key
  if (typeof body.metadata?.session_id === "string" && body.metadata.session_id) return body.metadata.session_id
  if (systemPrompt) return crypto.createHash("sha1").update(systemPrompt).digest("hex").slice(0, 32)
  return undefined
}

/**
 * 将 OpenAI Chat Completions 请求体转换为 MMSP { model, messages, config }。
 */
export function toMmspRequest(body, modelOverride, options = {}) {
  const systemParts = []
  const messages = []

  const pushUserItems = (items) => {
    if (items.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role === "user") {
      last.content_items.push(...items)
    } else {
      messages.push({ role: "user", content_items: items })
    }
  }

  for (const message of body.messages || []) {
    if (!message || typeof message !== "object") continue
    const role = message.role

    if (role === "system" || role === "developer") {
      const text = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("")
          : ""
      if (text) systemParts.push(text)
      continue
    }

    if (role === "user") {
      pushUserItems(contentToItems(message.content))
      continue
    }

    if (role === "assistant") {
      const items = []
      const reasoning = reasoningOf(message)
      if (reasoning) {
        const fidelity = thinkingFidelityCache.get(thinkingDigest(reasoning))
        items.push({
          type: "thinking.done",
          thinking: reasoning,
          ...(fidelity ? { fidelity } : {}),
        })
      }
      items.push(...contentToItems(message.content))
      for (const call of message.tool_calls || []) {
        const name = call?.function?.name
        if (!name) continue
        const args = typeof call.function.arguments === "string"
          ? call.function.arguments
          : JSON.stringify(call.function.arguments ?? {})
        const callId = call.id || `call_${crypto.randomUUID()}`
        const sig = call.extra_content?.google?.thought_signature
        const cachedFidelity = toolFidelityCache.get(callId)
        const fidelity = sig ? { ...(cachedFidelity ?? {}), signature: sig } : cachedFidelity
        items.push({
          type: "tool_call.done",
          name,
          arguments: args && args.length > 0 ? args : "{}",
          tool_call_id: callId,
          ...(fidelity ? { fidelity } : {}),
        })
      }
      if (items.length > 0) messages.push({ role: "assistant", content_items: items })
      continue
    }

    if (role === "tool") {
      let text = ""
      if (typeof message.content === "string") {
        text = message.content
      } else if (Array.isArray(message.content)) {
        text = message.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("\n")
      }
      const images = Array.isArray(message.content)
        ? message.content
            .map((p) => (p?.type === "image_url" ? p.image_url?.url : p?.type === "input_image" ? (p.image_url || p.url) : ""))
            .filter((u) => typeof u === "string" && u.length > 0)
        : []
      pushUserItems([{
        type: "tool_result.done",
        text: text && text.length > 0 ? text : "(no tool output)",
        ...(images.length > 0 ? { images } : {}),
        tool_call_id: message.tool_call_id || "",
      }])
      continue
    }

    pushUserItems(contentToItems(message.content))
  }

  const resolvedModel = modelOverride || body.model
  const systemPrompt = systemParts.join("\n\n")
  const config = {}
  if (systemPrompt) config.system_prompt = systemPrompt

  const thinking = thinkingLevelOf(body, resolvedModel, options?.headers)
  if (thinking) {
    config.thinking_level = thinking
    config.thinking_summary = thinking !== "none"
  }

  const rawMaxTokens = body.max_completion_tokens ?? body.max_tokens
  const maxTokens = typeof rawMaxTokens === "string" && rawMaxTokens.trim() !== ""
    ? Number(rawMaxTokens)
    : rawMaxTokens
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
    const requested = Math.floor(maxTokens)
    const cleanModel = String(resolvedModel || "").trim().replace(/^penguin-go\//i, "")
    const needsThinkingFloor = THINKING_MODEL_RE.test(cleanModel) || Boolean(thinking && thinking !== "none")
    config.max_tokens = needsThinkingFloor ? Math.max(requested, MIN_THINKING_MAX_TOKENS) : requested
  }
  if (Number.isFinite(body.temperature) && supportsTemperature(resolvedModel)) {
    const cleanModel = String(resolvedModel ?? "").trim().toLowerCase().replace(/^penguin-go\//, "")
    if (!cleanModel.startsWith("minimax-") || (body.temperature >= 0 && body.temperature <= 1)) {
      config.temperature = body.temperature
    }
  }

  const tools = (body.tools || [])
    .map((tool) => tool?.function ?? tool)
    .filter((fn) => fn && typeof fn.name === "string" && fn.name.length > 0)
    .map((fn) => ({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: isPlainObject(fn.parameters)
        ? (isGeminiModel(resolvedModel) ? normalizeGoogleSchema(fn.parameters) : normalizeToolParameters(fn.parameters))
        : { type: "object", properties: {} },
    }))
  if (tools.length > 0) {
    config.tools = tools
    const choice = toolChoiceOf(body.tool_choice)
    if (choice !== undefined) config.tool_choice = choice
  }

  const sessionId = sessionIdOf(body, systemPrompt)
  if (sessionId) config.session_id = sessionId

  return { model: resolvedModel, messages, config }
}

function isCompleteJsonPayload(text) {
  const s = text.trim()
  if (!s) return false
  if (s === "[DONE]") return true
  if (!(s.startsWith("{") || s.startsWith("["))) return false
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

/** 逐条提取 SSE 事件（支持多行 data、\r\n/\r/\n 行尾、BOM 与取消释放） */
export async function* sseEvents(stream, { signal } = {}) {
  if (!stream || typeof stream.getReader !== "function") return
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  let eventName = ""
  let dataLines = []
  let firstLine = true

  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  if (signal?.aborted) {
    onAbort()
    try { reader.releaseLock() } catch {}
    return
  }
  signal?.addEventListener("abort", onAbort, { once: true })

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = ""
      return null
    }
    const data = dataLines.join("\n").trim()
    const event = eventName
    dataLines = []
    eventName = ""
    return data ? { event, data } : null
  }

  const processLine = (rawLine) => {
    let line = rawLine
    if (firstLine) {
      firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    if (line === "") return flush()
    if (line.startsWith(":")) return null
    const colon = line.indexOf(":")
    const field = colon >= 0 ? line.slice(0, colon) : line
    let value = colon >= 0 ? line.slice(colon + 1) : ""
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") {
      eventName = value.trim()
      return null
    }
    if (field === "data") {
      let early = null
      if (dataLines.length > 0 && isCompleteJsonPayload(dataLines.join("\n"))) {
        early = flush()
      }
      dataLines.push(value)
      return early
    }
    return null
  }

  try {
    for (;;) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })

      let start = 0
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer.charCodeAt(i)
        if (ch === 10) {
          const out = processLine(buffer.slice(start, i))
          if (out) yield out
          start = i + 1
        } else if (ch === 13) {
          if (i + 1 < buffer.length) {
            const out = processLine(buffer.slice(start, i))
            if (out) yield out
            if (buffer.charCodeAt(i + 1) === 10) i += 1
            start = i + 1
          } else if (done) {
            const out = processLine(buffer.slice(start, i))
            if (out) yield out
            start = i + 1
          } else {
            break
          }
        }
      }
      if (start > 0) buffer = buffer.slice(start)

      if (done) {
        if (buffer.length > 0) {
          const out = processLine(buffer)
          if (out) yield out
          buffer = ""
        }
        const tail = flush()
        if (tail) yield tail
        break
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch {}
  }
}

/** 逐条提取 SSE 里的 data 载荷 */
export async function* sseDataLines(stream, options) {
  for await (const ev of sseEvents(stream, options)) {
    yield ev.data
  }
}

function usageOf(metadata) {
  if (!metadata || typeof metadata !== "object") return undefined
  const prompt = Number(metadata.prompt_tokens) || 0
  const response = Number(metadata.response_tokens) || 0
  const thoughts = Number(metadata.thoughts_tokens) || 0
  const cached = Number(metadata.cached_tokens) || 0
  return {
    prompt_tokens: prompt + cached,
    completion_tokens: response + thoughts,
    total_tokens: prompt + cached + response + thoughts,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  }
}

function finishReasonOf(reason, hasToolCalls) {
  switch (reason) {
    case "stop": return "stop"
    case "length": return "length"
    case "tool_call": return "tool_calls"
    default: return hasToolCalls ? "tool_calls" : "stop"
  }
}

export class MmspTranslator {
  constructor(model) {
    this.id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
    this.created = Math.floor(Date.now() / 1000)
    this.model = model
    this.buffer = null
    this.textSent = ""
    this.thinkingSent = ""
    this.toolCalls = []
    this.toolIndex = -1
    this.usage = undefined
    this.finishReason = null
    this.emittedRole = false
  }

  chunk(delta, finishReason = null) {
    if (!this.buffer) return
    this.buffer.push({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })
  }

  push(event) {
    this.buffer = []
    if (event.role === "assistant" && !this.emittedRole) {
      this.emittedRole = true
      this.chunk({ role: "assistant", content: "" })
    }
    if (event.event_type === "stop") {
      this.usage = usageOf(event.usage_metadata)
      this.finishReason = finishReasonOf(event.finish_reason, this.toolCalls.length > 0)
    } else {
      for (const item of event.content_items || []) this.pushItem(item)
    }
    const out = this.buffer
    this.buffer = null
    return out
  }

  pushItem(item) {
    if (!item || typeof item.type !== "string") return
    const kind = item.type.replace(/\.(delta|done)$/, "")
    const isDone = item.type.endsWith(".done")

    if (kind === "text") {
      const value = typeof item.text === "string" ? item.text : ""
      if (isDone) {
        const piece = value.startsWith(this.textSent) ? value.slice(this.textSent.length) : value
        this.textSent = value
        if (piece.length > 0) this.chunk({ content: piece })
      } else {
        this.textSent += value
        if (value.length > 0) this.chunk({ content: value })
      }
      return
    }

    if (kind === "thinking") {
      const value = typeof item.thinking === "string" ? item.thinking : ""
      if (isDone) {
        if (item.fidelity && value) cacheSet(thinkingFidelityCache, thinkingDigest(value), item.fidelity)
        const piece = value.startsWith(this.thinkingSent) ? value.slice(this.thinkingSent.length) : value
        this.thinkingSent = value
        if (piece.length > 0) this.chunk({ reasoning_content: piece })
      } else {
        this.thinkingSent += value
        if (value.length > 0) this.chunk({ reasoning_content: value })
      }
      return
    }

    if (kind === "tool_call") {
      const name = typeof item.name === "string" ? item.name : ""
      const id = typeof item.tool_call_id === "string" ? item.tool_call_id : ""
      const args = typeof item.arguments === "string" ? item.arguments : ""
      const current = this.toolCalls[this.toolIndex]
      const opensNew = this.toolIndex < 0
        || Boolean(current?.done)
        || (!isDone && name.length > 0 && (id.length === 0 || id !== current?.id))
        || (!isDone && id.length > 0 && id !== current?.id)
        || (isDone && id.length > 0 && id !== current?.id)

      if (opensNew) {
        this.toolIndex += 1
        const call = {
          id: id || `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          name,
          args,
          done: isDone,
        }
        this.toolCalls.push(call)
        if (item.fidelity) cacheSet(toolFidelityCache, call.id, item.fidelity)
        const payload = {
          index: this.toolIndex,
          id: call.id,
          type: "function",
          function: { name, arguments: args },
        }
        if (item.fidelity?.signature) {
          payload.extra_content = { google: { thought_signature: item.fidelity.signature } }
        }
        this.chunk({ tool_calls: [payload] })
        return
      }

      if (item.fidelity && current?.id) cacheSet(toolFidelityCache, current.id, item.fidelity)

      if (!isDone) {
        current.args += args
        if (args.length > 0) {
          this.chunk({ tool_calls: [{ index: this.toolIndex, function: { arguments: args } }] })
        }
        return
      }

      const piece = args.startsWith(current.args) ? args.slice(current.args.length) : args
      if (args.length >= current.args.length) current.args = args
      current.done = true
      if (piece.length > 0) {
        this.chunk({ tool_calls: [{ index: this.toolIndex, function: { arguments: piece } }] })
      }
      return
    }

    if (kind === "webtool" && isDone && Array.isArray(item.webdata) && item.webdata.length > 0 && !this.textSent) {
      const refs = item.webdata
        .slice(0, 8)
        .map((w, idx) => `${idx + 1}. [${w?.title || w?.url || "来源"}](${w?.url || ""})${w?.content ? `\n${String(w.content).slice(0, 300)}` : ""}`)
        .join("\n\n")
      if (refs) {
        this.textSent = refs
        this.chunk({ content: refs })
      }
    }
  }

  finalize() {
    const finish = this.finishReason || (this.toolCalls.length > 0 ? "tool_calls" : "stop")
    return [
      {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.model,
        choices: [{ index: 0, delta: {}, finish_reason: finish }],
      },
      {
        id: this.id,
        object: "chat.completion.chunk",
        created: this.created,
        model: this.model,
        choices: [],
        usage: this.usage || {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      },
    ]
  }

  completion() {
    const message = { role: "assistant", content: this.textSent.length > 0 ? this.textSent : null }
    if (this.thinkingSent.length > 0) message.reasoning_content = this.thinkingSent
    if (this.toolCalls.length > 0) {
      message.tool_calls = this.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args || "{}" },
      }))
    }
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [{
        index: 0,
        message,
        finish_reason: this.finishReason || (this.toolCalls.length > 0 ? "tool_calls" : "stop"),
      }],
      usage: this.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }
  }
}

function normalizeUpstreamError(rawError, fallbackStatus = 502) {
  const errObj = rawError && typeof rawError === "object" ? rawError : null
  const rawStatus = Number(errObj?.status ?? errObj?.status_code ?? errObj?.statusCode)
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
    ? rawStatus
    : fallbackStatus
  const message = typeof rawError === "string"
    ? rawError
    : String(errObj?.message || "Penguin Go 上游流中报错")
  const type = String(errObj?.type || "upstream_error")
  const code = errObj?.code ?? null
  return { status, error: { message, type, code, status } }
}

/**
 * 将上游 MMSP 流响应实时转换为 OpenAI SSE ReadableStream 或 JSON Response。
 */
export async function mmspResponseToOpenAI(upstreamResponse, { model, stream = true, signal } = {}) {
  const translator = new MmspTranslator(model)
  let sawStop = false
  if (!stream) {
    if (signal?.aborted) {
      await upstreamResponse.body?.cancel?.().catch(() => {})
      throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError")
    }
    for await (const ev of sseEvents(upstreamResponse.body, { signal })) {
      const data = ev.data
      if (data === "[DONE]") break
      let event
      try {
        event = JSON.parse(data)
      } catch {
        if (ev.event === "error") {
          event = { error: { message: data, type: "upstream_error", status: 502, code: null } }
        } else {
          continue
        }
      }
      const errPayload = event?.error ?? (ev.event === "error" ? event : null)
      if (errPayload) {
        const normalized = normalizeUpstreamError(errPayload)
        return Response.json({ error: normalized.error }, { status: normalized.status })
      }
      if (event?.event_type === "stop") sawStop = true
      translator.push(event)
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError")
    }
    if (!sawStop && !translator.textSent && !translator.thinkingSent && translator.toolCalls.length === 0) {
      return Response.json(
        { error: { message: "Penguin Go 上游流未返回任何内容或结束事件", type: "upstream_error" } },
        { status: 502 },
      )
    }
    return Response.json(translator.completion(), { status: 200 })
  }

  const streamAbort = new AbortController()
  const forwardAbort = () => streamAbort.abort(signal?.reason)
  if (signal?.aborted) {
    streamAbort.abort(signal.reason)
  } else {
    signal?.addEventListener("abort", forwardAbort, { once: true })
  }

  const encoder = new TextEncoder()
  const readable = new ReadableStream({
    async start(controller) {
      const writeEvent = (chunk) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      }
      try {
        if (streamAbort.signal.aborted) {
          try { controller.close() } catch {}
          return
        }
        controller.enqueue(encoder.encode(": mmsp-open\n\n"))
        for await (const ev of sseEvents(upstreamResponse.body, { signal: streamAbort.signal })) {
          if (streamAbort.signal.aborted) {
            try { controller.close() } catch {}
            return
          }
          const data = ev.data
          if (data === "[DONE]") break
          let event
          try {
            event = JSON.parse(data)
          } catch {
            if (ev.event === "error") {
              event = { error: { message: data, type: "upstream_error", status: 502, code: null } }
            } else {
              continue
            }
          }
          const errPayload = event?.error ?? (ev.event === "error" ? event : null)
          if (errPayload) {
            const normalized = normalizeUpstreamError(errPayload)
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: normalized.error })}\n\n`))
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
            return
          }
          if (event?.event_type === "stop") sawStop = true
          for (const chunk of translator.push(event)) writeEvent(chunk)
        }
        if (streamAbort.signal.aborted) {
          try { controller.close() } catch {}
          return
        }
        if (!sawStop && !translator.textSent && !translator.thinkingSent && translator.toolCalls.length === 0) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            error: { message: "Penguin Go 上游流未返回任何内容或结束事件", type: "upstream_error" },
          })}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
          return
        }
        for (const chunk of translator.finalize()) writeEvent(chunk)
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      } catch (error) {
        if (streamAbort.signal.aborted || error?.name === "AbortError") {
          try { controller.close() } catch {}
          return
        }
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            error: { message: String(error?.message || error), type: "bridge_error" },
          })}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        } catch {}
      } finally {
        signal?.removeEventListener("abort", forwardAbort)
      }
    },
    cancel() {
      streamAbort.abort()
      signal?.removeEventListener("abort", forwardAbort)
      void upstreamResponse.body?.cancel?.().catch(() => {})
    },
  })

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
    },
  })
}
