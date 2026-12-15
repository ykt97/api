/**
 * 内置零依赖临时邮箱客户端（mail.tm + mail.shiro.team）。
 * 全程基于标准 fetch，跨平台可独立随插件分发，不依赖本机 Python 或外部脚本。
 */
import { randomBytes } from "node:crypto"

export const DEFAULT_MAILPOOL_SOURCES = ["mail.tm", "shiroteam"]

function randomAlphaNum(len = 12) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
  const bytes = randomBytes(len)
  let out = ""
  for (let i = 0; i < len; i++) {
    out += chars[bytes[i] % chars.length]
  }
  return out
}

function randomPassword(len = 14) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
  const bytes = randomBytes(len)
  let out = "Px"
  for (let i = 0; i < len; i++) {
    out += chars[bytes[i] % chars.length]
  }
  return `${out}#9`
}

export function stripHtml(html) {
  return String(html ?? "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function extractSixDigitCode(text) {
  const s = String(text ?? "")
  const m = s.match(/(?:验证码|verification\s*code|login\s*code|one-time\s*code|code)[^0-9]{0,24}(\d{6})\b/i)
    || s.match(/(?:^|\s)(\d{6})(?:\s|$)/m)
    || s.match(/\b(\d{6})\b/)
  return m ? m[1] : ""
}

export function messageSignature(item) {
  return [
    String(item?.from || "").trim(),
    String(item?.subject || "").trim(),
    String(item?.body || "").trim().slice(0, 160),
    String(item?.code || "").trim(),
  ].join("|")
}

async function fetchJson(fetchImpl, url, { method = "GET", headers = {}, body, timeoutMs = 15000, signal } = {}) {
  const mergedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  const res = await fetchImpl(url, {
    method,
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: mergedSignal,
    redirect: "manual",
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, ok: res.ok, json, text }
}

function createMailTmAdapter(fetchImpl) {
  const BASE = "https://api.mail.tm"

  async function domains(signal) {
    const res = await fetchJson(fetchImpl, `${BASE}/domains`, { signal })
    if (!res.ok) throw new Error(`mail.tm 域名拉取失败 (HTTP ${res.status})`)
    const list = Array.isArray(res.json) ? res.json : res.json?.["hydra:member"] ?? []
    return list
      .filter((d) => typeof d === "string" || d?.isActive !== false)
      .map((d) => (typeof d === "string" ? d : d?.domain))
      .filter(Boolean)
  }

  async function create(signal) {
    const doms = await domains(signal)
    if (!doms.length) throw new Error("mail.tm 暂无可用域名")
    const address = `${randomAlphaNum(12)}@${doms[0]}`
    const password = randomPassword(12)
    const res = await fetchJson(fetchImpl, `${BASE}/accounts`, {
      method: "POST",
      body: { address, password },
      signal,
    })
    if (!res.ok) {
      throw new Error(`mail.tm 建号失败 (HTTP ${res.status}): ${res.text.slice(0, 120)}`)
    }
    return { address, source: "mail.tm", handle: { password } }
  }

  async function fetchMessages(address, handle, signal) {
    const password = String(handle?.password || "")
    if (!password) throw new Error("mail.tm 缺少邮箱密码凭据")
    const tokRes = await fetchJson(fetchImpl, `${BASE}/token`, {
      method: "POST",
      body: { address, password },
      signal,
    })
    const token = tokRes.json?.token
    if (!tokRes.ok || !token) {
      throw new Error(`mail.tm 登录邮箱失败 (HTTP ${tokRes.status})`)
    }
    const headers = { authorization: `Bearer ${token}` }
    const listRes = await fetchJson(fetchImpl, `${BASE}/messages`, { headers, signal })
    if (!listRes.ok) {
      throw new Error(`mail.tm 拉取邮件列表失败 (HTTP ${listRes.status})`)
    }
    const items = Array.isArray(listRes.json) ? listRes.json : listRes.json?.["hydra:member"] ?? []
    const out = []
    for (const it of items.slice(0, 10)) {
      const id = it?.id
      if (!id) continue
      const detail = await fetchJson(fetchImpl, `${BASE}/messages/${encodeURIComponent(id)}`, { headers, signal })
      if (!detail.ok || !detail.json) continue
      const d = detail.json
      const rawHtml = Array.isArray(d.html) ? d.html.join("\n") : d.html
      const body = String(d.text || stripHtml(rawHtml) || d.intro || "")
      out.push({
        from: String(d.from?.address || it.from?.address || ""),
        subject: String(d.subject || it.subject || ""),
        body,
        code: extractSixDigitCode(`${d.subject || ""}\n${body}`),
      })
    }
    return out
  }

  return { name: "mail.tm", create, fetchMessages }
}

function createShiroAdapter(fetchImpl) {
  const BASE = "https://mail.shiro.team"

  async function create(signal) {
    const password = randomPassword(12)
    let lastMsg = ""
    for (let i = 0; i < 3; i++) {
      const address = `${randomAlphaNum(10)}@shiro.team`
      const res = await fetchJson(fetchImpl, `${BASE}/api/register`, {
        method: "POST",
        body: { email: address, password },
        signal,
      })
      if (res.json?.code === 200) {
        return { address, source: "shiroteam", handle: { password } }
      }
      lastMsg = String(res.json?.message || res.text.slice(0, 100) || `HTTP ${res.status}`)
    }
    throw new Error(`shiroteam 建号失败: ${lastMsg}`)
  }

  async function fetchMessages(address, handle, signal) {
    const password = String(handle?.password || "")
    if (!password) throw new Error("shiroteam 缺少邮箱密码凭据")
    const loginRes = await fetchJson(fetchImpl, `${BASE}/api/login`, {
      method: "POST",
      body: { email: address, password },
      signal,
    })
    const tok = loginRes.json?.data?.token
    if (!tok) {
      throw new Error(`shiroteam 登录邮箱失败: ${loginRes.json?.message || `HTTP ${loginRes.status}`}`)
    }
    // shiro.team 要求裸 token（不带 Bearer）
    const headers = { authorization: tok }
    const infoRes = await fetchJson(fetchImpl, `${BASE}/api/my/loginUserInfo`, { headers, signal })
    const accountId = infoRes.json?.data?.account?.accountId
    if (!accountId) {
      throw new Error("shiroteam 未返回 accountId")
    }
    const listRes = await fetchJson(
      fetchImpl,
      `${BASE}/api/email/list?accountId=${encodeURIComponent(accountId)}&allReceive=0&emailId=0&timeSort=0&size=50&type=0`,
      { headers, signal },
    )
    if (listRes.json?.code !== 200) {
      throw new Error(`shiroteam 拉取邮件失败: ${listRes.json?.message || `HTTP ${listRes.status}`}`)
    }
    const items = listRes.json?.data?.list ?? []
    return items.slice(0, 10).map((it) => {
      const rawText = String(it?.text || it?.textBody || "")
      const body = rawText || stripHtml(it?.content || it?.htmlBody || "") || JSON.stringify(it)
      const subject = String(it?.subject || it?.emailSubject || "")
      return {
        from: String(it?.fromEmail || it?.sendEmail || it?.from || ""),
        subject,
        body,
        code: extractSixDigitCode(`${subject}\n${body}`),
      }
    })
  }

  return { name: "shiroteam", create, fetchMessages }
}

export function createMailpoolClient({
  fetchImpl = globalThis.fetch,
} = {}) {
  const adapters = {
    "mail.tm": createMailTmAdapter(fetchImpl),
    shiroteam: createShiroAdapter(fetchImpl),
  }

  async function createMailbox({ source = "mail.tm", signal } = {}) {
    const adapter = adapters[source]
    if (!adapter) throw new Error(`不支持的邮箱源：${source}`)
    return adapter.create(signal)
  }

  async function acquireMailbox({ preferredSources = DEFAULT_MAILPOOL_SOURCES, exclude = new Set(), signal } = {}) {
    const errors = []
    for (const src of preferredSources) {
      if (!adapters[src]) continue
      try {
        const created = await adapters[src].create(signal)
        if (created?.address && !exclude.has(created.address)) return created
      } catch (err) {
        if (err?.name === "AbortError") throw err
        errors.push(`${src}: ${err.message}`)
      }
    }
    throw new Error(`临时邮箱创建失败（${errors.join("；") || "无可用邮箱源"}）`)
  }

  async function fetchMessages(address, { source = "", handle = null, signal } = {}) {
    const inferred = source || (String(address).endsWith("@shiro.team") ? "shiroteam" : "mail.tm")
    const adapter = adapters[inferred]
    if (!adapter) throw new Error(`不支持的邮箱源：${inferred}`)
    return adapter.fetchMessages(address, handle, signal)
  }

  async function snapshotMessages(address, { source = "", handle = null, signal } = {}) {
    try {
      const items = await fetchMessages(address, { source, handle, signal })
      return new Set(items.map(messageSignature))
    } catch {
      return new Set()
    }
  }

  async function markNote() {
    // 零本地依赖，内置保留接口以兼容调用方
  }

  async function waitForCode(address, { source = "", handle = null, timeoutMs = 120000, intervalMs = 3000, ignoreSignatures = null, signal } = {}) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      signal?.throwIfAborted?.()
      let items = []
      try {
        items = await fetchMessages(address, { source, handle, signal })
      } catch (err) {
        if (err?.name === "AbortError") throw err
      }
      const ordered = [...items].sort((a, b) => {
        const score = (m) => (/qying|penguin|auth\s*center|验证码|登录/i.test(`${m?.from || ""} ${m?.subject || ""}`) ? 1 : 0)
        return score(b) - score(a)
      })
      for (const item of ordered) {
        if (ignoreSignatures && ignoreSignatures.has(messageSignature(item))) continue
        const raw = `${item?.subject || ""}\n${item?.body || ""}`
        const code = extractSixDigitCode(raw) || String(item?.code || "").trim()
        if (/^\d{6}$/.test(code)) {
          return code
        }
      }
      await new Promise((done) => {
        const timer = setTimeout(done, intervalMs)
        const onAbort = () => {
          clearTimeout(timer)
          done()
        }
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
    throw new Error(`等待邮箱 ${address} 收取验证码超时`)
  }

  return {
    createMailbox,
    acquireMailbox,
    fetchMessages,
    snapshotMessages,
    markNote,
    waitForCode,
  }
}
