/**
 * Penguin Go (https://go.penguin.ooo) 面板与 MMSP 接口封装
 */
export const ORIGIN = "https://go.penguin.ooo"
export const MMSP_BASE = `${ORIGIN}/api/v1`
export const UNITS_PER_CNY = 1e12

// 来自 @prismshadow/mmsp registry.js 与 go.penguin.ooo 实测
const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
const CHAT_MODEL_SPECS = {
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    context: 1000000,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    images: false,
  },
  "deepseek-flash": {
    name: "DeepSeek Flash",
    context: 1000000,
    output: 65536,
    reasoning: true,
    efforts: ["none", "low", "medium", "high"],
    images: true,
  },
  "deepseek-search": {
    name: "DeepSeek Search",
    context: 128000,
    output: 16384,
    reasoning: false,
    images: false,
  },
  "gemini-4-argon": {
    name: "Gemini 4 Argon",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-4-hydrogen": {
    name: "Gemini 4 Hydrogen",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.8-flash": {
    name: "Gemini 3.8 Flash",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.6-flash": {
    name: "Gemini 3.6 Flash",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.5-flash": {
    name: "Gemini 3.5 Flash",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.5-flash-lite": {
    name: "Gemini 3.5 Flash Lite",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.1-pro-preview": {
    name: "Gemini 3.1 Pro Preview",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-3.1-flash-lite": {
    name: "Gemini 3.1 Flash Lite",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high", "max"],
    images: true,
  },
  "gemini-omni-1.2-flash": {
    name: "Gemini Omni 1.2 Flash",
    context: 1048576,
    output: 65536,
    reasoning: true,
    efforts: ["low", "medium", "high"],
    images: true,
  },
}

const NON_CHAT_RE = /(?:embedding|^deepseek-(?:asr|tts|fetch)$|-tts$|image|nano-banana)/i

function normalizeModelKey(id) {
  return String(id ?? "").trim().toLowerCase().replace(/^penguin-go\//, "")
}

/** 根据 MMSP 客户端能力判断模型是否接受自定义 temperature */
export function supportsTemperature(id) {
  const clean = normalizeModelKey(id)
  if (!clean) return false
  const spec = CHAT_MODEL_SPECS[clean]
  if (spec && typeof spec.temperature === "boolean") return spec.temperature
  if (/^(glm-|minimax-)/.test(clean)) return true
  if (/^(gemini-|deepseek-|claude-|gpt-|o1|o3|o4|kimi-)/.test(clean)) return false
  return false
}

/** 判断模型是否支持思考等级参数 */
export function supportsReasoning(id) {
  const clean = normalizeModelKey(id)
  if (!clean) return true
  const spec = CHAT_MODEL_SPECS[clean]
  if (spec && typeof spec.reasoning === "boolean") return spec.reasoning
  if (NON_CHAT_RE.test(clean) || /^deepseek-(?:search|fetch|tts|asr)$/.test(clean)) return false
  return true
}

export function modelEntry(id, baseUrl = MMSP_BASE) {
  const clean = normalizeModelKey(id)
  const spec = CHAT_MODEL_SPECS[id] ?? CHAT_MODEL_SPECS[clean]
  const efforts = spec?.efforts ?? (spec?.reasoning ? EFFORTS : [])
  const images = spec ? spec.images : !/deepseek-v4/i.test(id)
  const reasoning = Boolean(spec?.reasoning)
  return {
    id,
    name: spec?.name ?? id,
    api: { id, url: baseUrl, npm: "@ai-sdk/openai-compatible" },
    limit: { context: spec?.context ?? 128000, output: spec?.output ?? 32768 },
    reasoning,
    tool_call: true,
    modalities: { input: images ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: supportsTemperature(id),
      reasoning,
      toolcall: true,
      input: { text: true, image: images },
      output: { text: true },
    },
    variants: Object.fromEntries(efforts.map((level) => [level, { reasoningEffort: level }])),
  }
}

export function buildSeedModels(baseUrl = MMSP_BASE) {
  return Object.fromEntries(
    Object.keys(CHAT_MODEL_SPECS).map((id) => [id, modelEntry(id, baseUrl)]),
  )
}

export function nextBeijingDay(now = Date.now()) {
  return new Date((Math.floor((now + 28800000) / 86400000) + 1) * 86400000 - 28800000).toISOString()
}

export function parseCookieInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return ""
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text)
    if (typeof parsed.cookie === "string" && parsed.cookie.trim()) return parsed.cookie.trim()
    if (typeof parsed.session === "string" && parsed.session.trim()) return parsed.session.trim()
    throw new Error("JSON 中未包含 cookie 字段")
  }
  const cleaned = text.replace(/^cookie\s*:\s*/i, "").trim()
  if (!cleaned) throw new Error("Cookie 不能为空")
  return cleaned
}

export function unitsToAmount(units, currency = { displayCurrency: "CNY", cnyPerUsd: 7 }) {
  const num = Number(units ?? 0)
  if (!Number.isFinite(num)) return 0
  const cny = num / UNITS_PER_CNY
  if (currency?.displayCurrency === "USD" && Number(currency?.cnyPerUsd) > 0) {
    return cny / Number(currency.cnyPerUsd)
  }
  return cny
}

export function formatMoney(amount, currency = { displayCurrency: "CNY" }) {
  const symbol = currency?.displayCurrency === "USD" ? "$" : "¥"
  const digits = Math.abs(amount) > 0 && Math.abs(amount) < 0.01 ? 4 : 2
  return `${symbol}${amount.toFixed(digits)}`
}

export class PenguinError extends Error {
  constructor(message, status = 0, code = "") {
    super(message)
    this.name = "PenguinError"
    this.status = status
    this.code = code
    if (status === 401) this.signIn = "expired"
  }
}

export function createClient({ origin = ORIGIN, mmspBase = MMSP_BASE, fetchImpl = globalThis.fetch } = {}) {
  async function panelRequest(path, { cookie, method = "GET", csrfToken, body, signal } = {}) {
    const headers = {
      accept: "application/json",
      ...(cookie ? { cookie } : {}),
      ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }
    const timeout = AbortSignal.timeout(15000)
    const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetchImpl(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: mergedSignal,
      redirect: "manual",
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) {
      const msg = typeof data?.error === "string"
        ? data.error
        : data?.error?.message ?? data?.message ?? `Penguin Go HTTP ${response.status}`
      throw new PenguinError(msg, response.status, String(data?.code ?? ""))
    }
    return data
  }

  async function session(cookie, signal) {
    const data = await panelRequest("/api/session", { cookie, signal })
    if (!data?.user) throw new PenguinError("Penguin Go 网页会话已过期，请重新登录", 401)
    return data
  }

  async function overview(cookie, signal) {
    return panelRequest("/api/me/overview", { cookie, signal })
  }

  async function balance(cookie, signal) {
    return panelRequest("/api/me/balance", { cookie, signal })
  }

  async function shell(cookie, signal) {
    return panelRequest("/api/me/shell", { cookie, signal })
  }

  async function dailyCheckin(cookie, signal) {
    const s = await session(cookie, signal)
    if (!s.csrfToken) throw new PenguinError("未获取到 CSRF Token，请重新登录", 401)
    return panelRequest("/api/me/daily-checkin", {
      cookie,
      method: "POST",
      csrfToken: s.csrfToken,
      body: {},
      signal,
    })
  }

  async function createApiKey(cookie, name, signal) {
    const s = await session(cookie, signal)
    return panelRequest("/api/keys", {
      cookie,
      method: "POST",
      csrfToken: s.csrfToken,
      body: { name },
      signal,
    })
  }

  async function copyApiKey(cookie, keyId, signal) {
    const s = await session(cookie, signal)
    const data = await panelRequest(`/api/keys/${encodeURIComponent(keyId)}/copy`, {
      cookie,
      method: "POST",
      csrfToken: s.csrfToken,
      body: {},
      signal,
    })
    if (typeof data?.key !== "string" || !data.key.trim()) {
      throw new PenguinError("未能复制完整 API Key")
    }
    return data.key.trim()
  }

  async function ensureApiKey(cookie, { explicitKey = "", signal } = {}) {
    const cleanExplicit = String(explicitKey ?? "").trim()
    if (cleanExplicit) return cleanExplicit
    const ov = await overview(cookie, signal).catch(() => null)
    const list = Array.isArray(ov?.apiKeys) ? ov.apiKeys : []
    for (const item of list) {
      if (item?.copyable && item?.id != null) {
        try {
          return await copyApiKey(cookie, item.id, signal)
        } catch {}
      }
    }
    // 创建一个专用密钥（带时间戳避免重名冲突）
    const tag = `agent2api-${Date.now().toString(36)}`
    const created = await createApiKey(cookie, tag, signal)
    if (typeof created?.key === "string" && created.key.trim()) return created.key.trim()
    const createdId = created?.id ?? created?.apiKey?.id
    if (createdId != null) return copyApiKey(cookie, createdId, signal)
    // 再读一次 overview 尝试找新建的可复制 key
    const nextOv = await overview(cookie, signal)
    const found = (nextOv?.apiKeys ?? []).find((k) => k?.name === tag && k?.copyable)
      ?? (nextOv?.apiKeys ?? []).find((k) => k?.copyable)
    if (found?.id != null) return copyApiKey(cookie, found.id, signal)
    throw new PenguinError("账号暂无可复制的 API Key，请手动在 Penguin Go 面板创建并粘贴 API Key")
  }

  async function models(apiKey, signal) {
    const response = await fetchImpl(`${mmspBase}/models`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      redirect: "manual",
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      const msg = payload?.error?.message ?? payload?.message ?? `拉取模型列表失败 (HTTP ${response.status})`
      throw new PenguinError(msg, response.status)
    }
    const rawList = Array.isArray(payload?.data) ? payload.data : []
    const chatIds = rawList
      .map((m) => String(m?.id ?? "").trim())
      .filter((id) => id && !NON_CHAT_RE.test(id))
    return chatIds
  }

  async function confirmCampaignReward(cookie, { choice = "github", signal } = {}) {
    const sh = await shell(cookie, signal).catch(() => null)
    const reward = sh?.campaignReward
    if (!reward) return { status: "unavailable" }
    if (reward.confirmedAt) {
      return { status: "already_claimed", claim: reward }
    }
    const s = await session(cookie, signal)
    const res = await panelRequest("/api/me/campaign-reward/confirm", {
      cookie,
      method: "POST",
      ...(s.csrfToken ? { csrfToken: s.csrfToken } : {}),
      body: { choice },
      signal,
    })
    return {
      status: "claimed",
      claim: res?.claim ?? reward,
      user: res?.user ?? null,
    }
  }

  return {
    session,
    overview,
    balance,
    shell,
    dailyCheckin,
    confirmCampaignReward,
    createApiKey,
    copyApiKey,
    ensureApiKey,
    models,
  }
}
