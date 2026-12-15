/**
 * Penguin Go (go.penguin.ooo) ↔ Auth Center (qying.site) 纯协议邮箱验证码建号登录。
 * 依赖本机邮箱池（lib/mailpool.mjs）自动建号并收取 6 位数字验证码，全程无需浏览器。
 */
import { createMailpoolClient } from "./mailpool.mjs"

const DEFAULT_ORIGIN = "https://go.penguin.ooo"
export const DEFAULT_INVITE_CODE = "v7k1X6G2pOQ2"

export function parseInviteCode(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return ""
  if (/^https?:\/\//i.test(text)) {
    try {
      return new URL(text).searchParams.get("invite")?.trim() || ""
    } catch {
      return ""
    }
  }
  return text
}
export class CookieJar {
  constructor() {
    this.store = new Map()
  }

  ingest(response, requestUrl) {
    const reqUrl = new URL(requestUrl)
    const rawList = typeof response?.headers?.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : []
    const fallback = rawList.length === 0 && response?.headers?.get("set-cookie")
      ? [response.headers.get("set-cookie")]
      : []

    for (const line of [...rawList, ...fallback]) {
      if (!line) continue
      const parts = String(line).split(";").map((s) => s.trim()).filter(Boolean)
      if (!parts.length) continue
      const eq = parts[0].indexOf("=")
      if (eq <= 0) continue
      const name = parts[0].slice(0, eq).trim()
      const value = parts[0].slice(eq + 1).trim()
      let domain = reqUrl.hostname.toLowerCase()
      let hostOnly = true
      let path = "/"
      let expires = null
      let remove = false

      for (const attr of parts.slice(1)) {
        const idx = attr.indexOf("=")
        const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase()
        const v = idx >= 0 ? attr.slice(idx + 1).trim() : ""
        if (k === "domain" && v) {
          domain = v.replace(/^\./, "").toLowerCase()
          hostOnly = false
        } else if (k === "path" && v) {
          path = v.startsWith("/") ? v : "/"
        } else if (k === "max-age") {
          const sec = Number(v)
          if (Number.isFinite(sec)) {
            if (sec <= 0) remove = true
            else expires = Date.now() + sec * 1000
          }
        } else if (k === "expires" && v) {
          const t = Date.parse(v)
          if (Number.isFinite(t)) {
            if (t <= Date.now()) remove = true
            else expires = t
          }
        }
      }

      const key = `${domain}|${path}|${name}`
      if (remove || value === "") {
        this.store.delete(key)
      } else {
        this.store.set(key, { name, value, domain, hostOnly, path, expires })
      }
    }
  }

  headerFor(urlStr) {
    const u = new URL(urlStr)
    const host = u.hostname.toLowerCase()
    const path = u.pathname || "/"
    const now = Date.now()
    const matched = []
    for (const [key, c] of this.store.entries()) {
      if (c.expires && c.expires <= now) {
        this.store.delete(key)
        continue
      }
      const hostOk = c.hostOnly
        ? c.domain === host
        : host === c.domain || host.endsWith(`.${c.domain}`)
      if (!hostOk) continue
      if (!(path === c.path || path.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`) || c.path === "/")) {
        continue
      }
      matched.push(c)
    }
    matched.sort((a, b) => b.path.length - a.path.length)
    const dedup = new Map()
    for (const c of matched) {
      if (!dedup.has(c.name)) dedup.set(c.name, c.value)
    }
    return [...dedup.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
  }

  seedCookieHeader(urlStr, header) {
    const domain = new URL(urlStr).hostname.toLowerCase()
    for (const part of String(header ?? "").split(";")) {
      const s = part.trim()
      const eq = s.indexOf("=")
      if (eq <= 0) continue
      const name = s.slice(0, eq).trim()
      const value = s.slice(eq + 1).trim()
      if (!name || !value) continue
      this.store.set(`${domain}|/|${name}`, { name, value, domain, hostOnly: true, path: "/", expires: null })
    }
  }

  expiresFor(urlStr, cookieName) {
    const host = new URL(urlStr).hostname.toLowerCase()
    let latest = 0
    for (const c of this.store.values()) {
      if (c.name !== cookieName) continue
      const hostOk = c.hostOnly ? c.domain === host : host === c.domain || host.endsWith(`.${c.domain}`)
      if (!hostOk) continue
      if (c.expires && c.expires > latest) latest = c.expires
    }
    return latest
  }
}

function decodeHtmlAttr(s) {
  return String(s ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
}

function extractInputValue(html, idOrName) {
  const patterns = [
    new RegExp(`<input[^>]*\\bid=["']${idOrName}["'][^>]*>`, "i"),
    new RegExp(`<input[^>]*\\bname=["']${idOrName}["'][^>]*>`, "i"),
  ]
  for (const re of patterns) {
    const tag = html.match(re)?.[0]
    if (!tag) continue
    const val = tag.match(/\bvalue=["']([^"']*)["']/i)?.[1]
    if (val !== undefined) return decodeHtmlAttr(val)
  }
  return ""
}

function extractAlertError(html) {
  const m = html.match(/class=["'][^"']*alert-error[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)
  if (!m) return ""
  return m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

function extractConsentForm(html, pageUrl) {
  const formMatch = html.match(/<form[^>]*action=["']([^"']*oauth\/authorize[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i)
  if (!formMatch) return null
  const action = new URL(decodeHtmlAttr(formMatch[1]), pageUrl).href
  const inner = formMatch[2]
  const params = new URLSearchParams()
  for (const tag of inner.match(/<input[^>]*>/gi) || []) {
    const name = tag.match(/\bname=["']([^"']+)["']/i)?.[1]
    const value = decodeHtmlAttr(tag.match(/\bvalue=["']([^"']*)["']/i)?.[1] ?? "")
    const type = (tag.match(/\btype=["']([^"']+)["']/i)?.[1] || "").toLowerCase()
    if (!name) continue
    if (type === "submit" && /deny|cancel/i.test(name + value)) continue
    params.append(name, value)
  }
  return { action, body: params.toString() }
}

async function makeOAuthSession({ cleanOrigin, jar, fetchImpl, signal }) {
  async function hop(url, init = {}) {
    const cookie = jar.headerFor(url)
    const headers = new Headers(init.headers || {})
    if (cookie) headers.set("cookie", cookie)
    if (!headers.has("user-agent")) {
      headers.set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
    }
    const mergedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
    const res = await fetchImpl(url, {
      ...init,
      headers,
      signal: mergedSignal,
      redirect: "manual",
    })
    jar.ingest(res, url)
    return res
  }

  async function followRedirects(startUrl, { initialRes = null, maxHops = 12 } = {}) {
    let currentUrl = startUrl
    let res = initialRes ?? (await hop(currentUrl, { method: "GET" }))
    if (res.url) currentUrl = res.url
    for (let i = 0; i < maxHops; i++) {
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location")
        if (!loc) break
        currentUrl = new URL(loc, currentUrl).href
        res = await hop(currentUrl, { method: "GET" })
        if (res.url) currentUrl = res.url
        continue
      }
      break
    }
    return { url: currentUrl, res }
  }

  return { hop, followRedirects, cleanOrigin }
}

/**
 * 尝试利用已保存的 qying.site 登录态进行静默 OAuth 续期（无需邮件验证码）。
 */
export async function silentOAuthRefresh({
  origin = DEFAULT_ORIGIN,
  cookie = "",
  authCookie = "",
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  if (!authCookie) return null
  const cleanOrigin = String(origin || DEFAULT_ORIGIN).replace(/\/+$/, "")
  const jar = new CookieJar()
  if (cookie) jar.seedCookieHeader(cleanOrigin, cookie)
  const { hop, followRedirects } = await makeOAuthSession({ cleanOrigin, jar, fetchImpl, signal })

  const startRes = await hop(`${cleanOrigin}/api/auth/oauth/login?return_to=%2F`, { method: "GET" })
  if (startRes.status < 300 || startRes.status >= 400) return null
  const loc = startRes.headers.get("location")
  if (!loc) return null
  const authUrl = new URL(loc, cleanOrigin).href
  const authOrigin = new URL(authUrl).origin
  jar.seedCookieHeader(authOrigin, authCookie)

  let { url: landedUrl, res: landedRes } = await followRedirects(authUrl)
  if (new URL(landedUrl).origin !== cleanOrigin) {
    const html = await landedRes.text()
    const consent = extractConsentForm(html, landedUrl)
    if (!consent) return null
    const postRes = await hop(consent.action, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: authOrigin,
        referer: landedUrl,
      },
      body: consent.body,
    })
    ;({ url: landedUrl, res: landedRes } = await followRedirects(consent.action, { initialRes: postRes }))
    if (new URL(landedUrl).origin !== cleanOrigin) return null
  }

  const nextCookie = jar.headerFor(cleanOrigin)
  if (!nextCookie) return null
  const sessRes = await hop(`${cleanOrigin}/api/session`, {
    method: "GET",
    headers: { accept: "application/json" },
  })
  const sessJson = await sessRes.json().catch(() => null)
  if (!sessRes.ok || !sessJson?.user?.id) return null

  return {
    cookie: nextCookie,
    authCookie: jar.headerFor(authOrigin) || authCookie,
    expiresAt: jar.expiresFor(cleanOrigin, "relay_session") || (Date.now() + 7 * 86400_000),
    session: sessJson,
  }
}

export async function loginWithMailpool({
  origin = DEFAULT_ORIGIN,
  inviteCode = DEFAULT_INVITE_CODE,
  existingEmail = "",
  existingMailSource = "",
  existingMailHandle = null,
  fetchImpl = globalThis.fetch,
  mailpool = createMailpoolClient({ fetchImpl }),
  preferredSources = ["mail.tm", "shiroteam"],
  codeTimeoutMs = 120000,
  signal,
} = {}) {
  const cleanOrigin = String(origin || DEFAULT_ORIGIN).replace(/\/+$/, "")
  const jar = new CookieJar()

  const { hop, followRedirects } = await makeOAuthSession({ cleanOrigin, jar, fetchImpl, signal })

  async function followToPage(startUrl, { maxHops = 12 } = {}) {
    const { url, res } = await followRedirects(startUrl, { maxHops })
    const html = await res.text()
    return { url, status: res.status, html }
  }

  // 1) 从 Penguin Go 发起 OAuth（携带内置邀请码）并走到 qying.site 登录页
  const resolvedInvite = parseInviteCode(inviteCode)
  const loginParams = new URLSearchParams()
  if (resolvedInvite) loginParams.set("invite", resolvedInvite)
  loginParams.set("return_to", "/")
  const loginPage = await followToPage(`${cleanOrigin}/api/auth/oauth/login?${loginParams.toString()}`)
  const authOrigin = new URL(loginPage.url).origin
  const csrf = extractInputValue(loginPage.html, "login-csrf") || extractInputValue(loginPage.html, "_csrf")
  const returnUrl = extractInputValue(loginPage.html, "login-return-url") || extractInputValue(loginPage.html, "return_url")

  if (/const\s+turnstileEnabled\s*=\s*true\b/i.test(loginPage.html)) {
    throw new Error("当前认证中心开启了人机验证（Turnstile），请改用「浏览器登录」")
  }
  if (/const\s+emailVerificationEnabled\s*=\s*false\b/i.test(loginPage.html)) {
    throw new Error("当前认证中心暂未开放邮箱验证码登录/注册，请改用「浏览器登录」")
  }
  if (!csrf) {
    throw new Error("未能从认证页面提取 CSRF Token，请改用「浏览器登录」")
  }

  // 2) 从邮箱池取号并请求发送 6 位邮箱验证码（若当前域名被拦截，换源重试一次）
  const triedEmails = new Set()
  let mailbox = null
  let challengeId = ""
  let lastSendErr = ""

  let ignoreSignatures = null
  if (existingEmail) {
    mailbox = {
      address: existingEmail,
      source: existingMailSource || (String(existingEmail).endsWith("@shiro.team") ? "shiroteam" : "mail.tm"),
      handle: existingMailHandle,
      reused: true,
    }
    ignoreSignatures = typeof mailpool.snapshotMessages === "function"
      ? await mailpool.snapshotMessages(existingEmail, { source: mailbox.source, handle: mailbox.handle, signal })
      : null
    const sendRes = await hop(`${authOrigin}/api/auth/email/login-link`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-csrf-token": csrf,
        origin: authOrigin,
        referer: loginPage.url,
      },
      body: JSON.stringify({
        email: mailbox.address,
        return_url: returnUrl,
        turnstileToken: null,
      }),
    })
    const sendData = await sendRes.json().catch(() => ({}))
    if (sendRes.ok && sendData?.success && sendData?.challenge_id) {
      challengeId = String(sendData.challenge_id)
    } else {
      lastSendErr = sendData?.message || sendData?.error || `HTTP ${sendRes.status}`
      mailbox = null
    }
  } else {
    for (let attempt = 0; attempt < 2; attempt++) {
      mailbox = await mailpool.acquireMailbox({
        preferredSources,
        exclude: triedEmails,
        signal,
      })
      triedEmails.add(mailbox.address)

      const sendRes = await hop(`${authOrigin}/api/auth/email/login-link`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-csrf-token": csrf,
          origin: authOrigin,
          referer: loginPage.url,
        },
        body: JSON.stringify({
          email: mailbox.address,
          return_url: returnUrl,
          turnstileToken: null,
        }),
      })
      const sendData = await sendRes.json().catch(() => ({}))
      if (sendRes.ok && sendData?.success && sendData?.challenge_id) {
        challengeId = String(sendData.challenge_id)
        break
      }
      lastSendErr = sendData?.message || sendData?.error || `HTTP ${sendRes.status}`
      await mailpool.markNote(mailbox.address, `penguin-err:${lastSendErr.slice(0, 30)}`, { signal })
      mailbox = null
    }
  }

  if (!mailbox || !challengeId) {
    throw new Error(`发送邮箱验证码失败：${lastSendErr || "未知错误"}`)
  }

  // 3) 轮询本机邮箱池获取 6 位验证码（存量邮箱忽略历史旧信）
  const code = await mailpool.waitForCode(mailbox.address, {
    source: mailbox.source,
    handle: mailbox.handle,
    timeoutMs: codeTimeoutMs,
    ...(ignoreSignatures ? { ignoreSignatures } : {}),
    signal,
  })
  // 4) 提交邮箱验证码登录/自动建号，并跟踪 OAuth 回调回到 Penguin Go
  const formBody = new URLSearchParams({
    _csrf: csrf,
    return_url: returnUrl,
    challenge_id: challengeId,
    phone: "",
    email: mailbox.address,
    code,
  }).toString()

  let currentUrl = `${authOrigin}/login/email-code`
  let nextRes = await hop(currentUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: authOrigin,
      referer: loginPage.url,
    },
    body: formBody,
  })
  if (nextRes.url) currentUrl = nextRes.url

  for (let i = 0; i < 12; i++) {
    if (nextRes.status >= 300 && nextRes.status < 400) {
      const loc = nextRes.headers.get("location")
      if (!loc) break
      currentUrl = new URL(loc, currentUrl).href
      nextRes = await hop(currentUrl, { method: "GET" })
      if (nextRes.url) currentUrl = nextRes.url
      continue
    }
    if (new URL(currentUrl).origin === cleanOrigin) {
      break
    }
    const html = await nextRes.text()
    const alert = extractAlertError(html)
    if (alert) {
      throw new Error(`认证中心登录失败：${alert}`)
    }
    const consent = extractConsentForm(html, currentUrl)
    if (consent) {
      const targetUrl = consent.action
      nextRes = await hop(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: authOrigin,
          referer: currentUrl,
        },
        body: consent.body,
      })
      currentUrl = nextRes.url || targetUrl
      continue
    }
    break
  }

  // 5) 校验 go.penguin.ooo 会话是否已建立
  const cookieHeader = jar.headerFor(cleanOrigin)
  if (!cookieHeader) {
    throw new Error("未获取到 Penguin Go 登录会话 Cookie")
  }
  const sessRes = await hop(`${cleanOrigin}/api/session`, {
    method: "GET",
    headers: { accept: "application/json" },
  })
  const sessJson = await sessRes.json().catch(() => null)
  if (!sessRes.ok || !sessJson?.user?.id) {
    throw new Error("邮箱验证已完成，但未能建立 Penguin Go 登录会话")
  }

  if (!existingEmail && typeof mailpool.markNote === "function") {
    await mailpool.markNote(mailbox.address, "penguin-go", { signal })
  }
  const authCookie = jar.headerFor(authOrigin)
  const expiresAt = jar.expiresFor(cleanOrigin, "relay_session") || (Date.now() + 7 * 86400_000)
  return {
    cookie: cookieHeader,
    ...(authCookie ? { authCookie } : {}),
    expiresAt,
    session: sessJson,
    email: mailbox.address,
    mailSource: mailbox.source,
    ...(mailbox.handle ? { mailHandle: mailbox.handle } : {}),
    ...(resolvedInvite ? { inviteCode: resolvedInvite } : {}),
  }
}
