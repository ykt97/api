/**
 * Penguin Go (go.penguin.ooo) Magpie / Agent2API 脚本插件入口。
 * 注意：此入口文件只导出 PenguinGoPlugin，辅助函数全部放在 lib/ 中，
 * 避免被宿主的 servers() 遍历当成重复插件调用。
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  ORIGIN,
  MMSP_BASE,
  PenguinError,
  buildSeedModels,
  createClient,
  formatMoney,
  modelEntry,
  nextBeijingDay,
  parseCookieInput,
  unitsToAmount,
} from "./lib/api.mjs"
import { openPenguinBrowserLogin } from "./lib/browser.mjs"
import { createUpstreamTransport } from "./lib/h2-transport.mjs"
import { mmspResponseToOpenAI, toMmspRequest } from "./lib/mmsp.mjs"
import { DEFAULT_INVITE_CODE, loginWithMailpool, parseInviteCode, silentOAuthRefresh } from "./lib/qying-auth.mjs"

const defaultGlobalFetch = globalThis.fetch

const PROVIDER = "penguin-go"
const DEFAULT_SESSION_TTL_MS = 7 * 86400_000

function keyOf(auth) {
  return String(auth?.key ?? auth?.access ?? "").trim()
}

function cookieOf(auth) {
  return String(auth?.panelCookie ?? auth?.metadata?.panelCookie ?? "").trim()
}

function authCookieOf(auth) {
  return String(auth?.metadata?.authCookie ?? "").trim()
}

function registeredEmailOf(auth) {
  return String(auth?.metadata?.registeredEmail ?? (String(auth?.email || "").includes("@") ? auth.email : "")).trim()
}

function mailSourceOf(auth) {
  return String(auth?.metadata?.mailSource ?? "").trim()
}

function mailHandleOf(auth) {
  const h = auth?.metadata?.mailHandle
  return h && typeof h === "object" ? h : null
}
function buildRefreshToken({ email = "", mailSource = "", hasAuthCookie = false } = {}) {
  return JSON.stringify({ email, mailSource, hasAuthCookie })
}

function safeBase(raw, fallback) {
  try {
    return new URL(raw ?? fallback).href.replace(/\/+$/, "")
  } catch {
    return fallback
  }
}

export const PenguinGoPlugin = async (input = {}, options = {}) => {
  const origin = safeBase(options.origin, ORIGIN)
  const mmspBase = safeBase(options.mmspBase, `${origin}/api/v1`)
  const explicitFetch = options.fetchImpl
  const transport = createUpstreamTransport({
    fetchImpl: (...args) => (explicitFetch ?? globalThis.fetch)(...args),
    canUseH2: () => !explicitFetch && options.http2 !== false && globalThis.fetch === defaultGlobalFetch,
  })
  const client = createClient({ origin, mmspBase, fetchImpl: transport.fetch })
  const claims = new Map()
  const renewals = new Map()
  const save = (body) => input?.client?.auth?.set?.({ path: { id: PROVIDER }, body })
  const runMailpoolLogin = options.loginWithMailpoolImpl ?? loginWithMailpool
  const runSilentRefresh = options.silentOAuthRefreshImpl ?? silentOAuthRefresh

  let iconDataUri
  try {
    const svg = readFileSync(new URL("./icon.svg", import.meta.url))
    iconDataUri = `data:image/svg+xml;base64,${svg.toString("base64")}`
  } catch {
    iconDataUri = undefined
  }

  async function renewSession(auth, signal) {
    const lockKey = String(auth?.uid || auth?.accountId || keyOf(auth) || "default")
    if (renewals.has(lockKey)) return renewals.get(lockKey)

    const work = (async () => {
      const cookie = cookieOf(auth)
      const authCookie = authCookieOf(auth)
      const registeredEmail = registeredEmailOf(auth)
      const mailSource = mailSourceOf(auth)
      const mailHandle = mailHandleOf(auth)
      let nextCookie = ""
      let nextAuthCookie = authCookie
      let nextExpires = 0

      if (authCookie) {
        const sso = await runSilentRefresh({ origin, cookie, authCookie, signal }).catch(() => null)
        if (sso?.cookie) {
          nextCookie = sso.cookie
          nextAuthCookie = sso.authCookie || authCookie
          nextExpires = sso.expiresAt || (Date.now() + DEFAULT_SESSION_TTL_MS)
        }
      }

      if (!nextCookie && registeredEmail) {
        const relogin = await runMailpoolLogin({
          origin,
          inviteCode: options.inviteCode ?? DEFAULT_INVITE_CODE,
          existingEmail: registeredEmail,
          existingMailSource: mailSource,
          existingMailHandle: mailHandle,
          preferredSources: options.mailSources ?? ["mail.tm", "shiroteam"],
          signal,
        })
        nextCookie = relogin.cookie
        nextAuthCookie = relogin.authCookie || nextAuthCookie
        nextExpires = relogin.expiresAt || (Date.now() + DEFAULT_SESSION_TTL_MS)
      }

      if (!nextCookie) {
        if (!cookie) throw new PenguinError("缺少 Penguin Go 网页会话，请重新登录", 401)
        await client.session(cookie, signal)
        nextCookie = cookie
        nextExpires = Date.now() + DEFAULT_SESSION_TTL_MS
      }

      let nextKey = keyOf(auth)
      try {
        if (!nextKey) throw new PenguinError("missing", 401)
        await client.models(nextKey, signal)
      } catch (err) {
        if (err instanceof PenguinError && err.status === 401) {
          nextKey = await client.ensureApiKey(nextCookie, { signal })
          await client.models(nextKey, signal)
        } else {
          throw err
        }
      }

      return {
        access: nextKey,
        key: nextKey,
        refresh: buildRefreshToken({
          email: registeredEmail,
          mailSource,
          hasAuthCookie: Boolean(nextAuthCookie),
        }),
        expires: nextExpires,
        metadata: {
          ...(auth?.metadata ?? {}),
          panelCookie: nextCookie,
          ...(nextAuthCookie ? { authCookie: nextAuthCookie } : {}),
          lastRefreshedAt: Date.now(),
        },
      }
    })()

    renewals.set(lockKey, work)
    try {
      return await work
    } finally {
      if (renewals.get(lockKey) === work) renewals.delete(lockKey)
    }
  }

  async function withCookieRecovery(auth, run, signal) {
    const cookie = cookieOf(auth)
    try {
      return await run(cookie, auth)
    } catch (error) {
      if (!(error instanceof PenguinError && error.status === 401)) throw error
      const hasRecovery = Boolean(authCookieOf(auth) || registeredEmailOf(auth))
      if (!hasRecovery) throw error
      const renewed = await renewSession(auth, signal)
      await save({ ...auth, ...renewed }).catch(() => {})
      return run(renewed.metadata.panelCookie, { ...auth, ...renewed })
    }
  }

  async function signInWithCookie(
    cookie,
    explicitApiKey = "",
    signal,
    { claimCampaign = true, authCookie = "", expiresAt = 0, existingEmail = "", mailSource = "", extraMetadata = {} } = {},
  ) {
    let campaignRewardStatus = "skipped"
    if (claimCampaign) {
      try {
        const res = await client.confirmCampaignReward(cookie, { signal })
        campaignRewardStatus = res.status
      } catch (err) {
        campaignRewardStatus = `failed:${err?.message || err}`
      }
    }
    const sess = await client.session(cookie, signal)
    const user = sess.user
    const apiKey = await client.ensureApiKey(cookie, { explicitKey: explicitApiKey, signal })
    await client.models(apiKey, signal)
    const label = user.email || user.username || `user-${user.id}`
    const resolvedExpires = Number.isFinite(expiresAt) && expiresAt > 0
      ? expiresAt
      : Date.now() + DEFAULT_SESSION_TTL_MS
    return {
      type: "success",
      access: apiKey,
      key: apiKey,
      refresh: buildRefreshToken({
        email: existingEmail,
        mailSource,
        hasAuthCookie: Boolean(authCookie),
      }),
      expires: resolvedExpires,
      uid: String(user.id),
      accountId: label,
      ...(user.email ? { email: user.email } : {}),
      name: user.username || label,
      metadata: {
        userId: String(user.id),
        email: label,
        username: user.username || "",
        panelCookie: cookie,
        ...(authCookie ? { authCookie } : {}),
        ...(existingEmail ? { registeredEmail: existingEmail } : {}),
        ...(mailSource ? { mailSource } : {}),
        campaignRewardStatus,
        ...extraMetadata,
      },
    }
  }

  async function loader(getAuth) {
    const initial = await getAuth()
    const initialKey = keyOf(initial)
    if (!initialKey) return {}

    transport.warm(mmspBase)

    return {
      baseURL: mmspBase,
      apiKey: initialKey,
      async fetch(target, init = {}) {
        const rawUrl = target instanceof Request ? target.url : String(target)
        const url = new URL(rawUrl, `${mmspBase}/`)

        // 只拦截发往 MMSP /chat/completions 的请求并转成 MMSP /stream；其他请求直通
        if (!/\/chat\/completions\/?$/i.test(url.pathname)) {
          const passthroughReq = target instanceof Request && Object.keys(init).length === 0
            ? target
            : new Request(target instanceof Request ? target : url, init)
          return transport.fetch(passthroughReq, { redirect: "manual" })
        }

        const isReq = target instanceof Request
        const reqSignal = init.signal ?? (isReq ? target.signal : undefined)
        if (reqSignal?.aborted) {
          throw reqSignal.reason instanceof Error
            ? reqSignal.reason
            : new DOMException("The operation was aborted", "AbortError")
        }

        const auth = await getAuth()
        const apiKey = keyOf(auth)
        if (!apiKey) {
          return Response.json(
            { error: { message: "Penguin Go API Key 缺失，请重新登录", type: "invalid_api_key" } },
            { status: 401 },
          )
        }

        let body
        let reqHeaders
        try {
          if (!isReq && typeof init.body === "string") {
            body = JSON.parse(init.body)
            reqHeaders = init.headers
          } else {
            const request = isReq && Object.keys(init).length === 0
              ? target
              : new Request(isReq ? target : url, init)
            body = await request.json()
            reqHeaders = request.headers
          }
        } catch {
          return Response.json(
            { error: { message: "请求体不是合法 JSON", type: "invalid_request_error" } },
            { status: 400 },
          )
        }

        const model = String(body?.model ?? "").trim()
        if (!model || !Array.isArray(body?.messages) || body.messages.length === 0) {
          return Response.json(
            { error: { message: "model 与非空 messages 均为必填", type: "invalid_request_error" } },
            { status: 400 },
          )
        }

        let mmspPayload
        try {
          mmspPayload = toMmspRequest(body, model, { headers: reqHeaders })
        } catch (error) {
          return Response.json(
            { error: { message: error?.message || "工具参数 Schema 不合法", type: "invalid_request_error" } },
            { status: 400 },
          )
        }
        const wantsStream = body.stream !== false

        let upstream
        try {
          upstream = await transport.fetch(`${mmspBase}/stream`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: JSON.stringify(mmspPayload),
            signal: reqSignal,
            redirect: "manual",
          })
        } catch (error) {
          if (reqSignal?.aborted || error?.name === "AbortError") throw error
          return Response.json(
            { error: { message: `连接 Penguin Go 失败：${error?.message || error}`, type: "upstream_error" } },
            { status: 502 },
          )
        }

        if (!upstream.ok) {
          const text = await upstream.text().catch(() => "")
          let parsed = null
          try { parsed = JSON.parse(text) } catch {}
          if (!parsed && text) {
            const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"))
            if (dataLine) {
              try { parsed = JSON.parse(dataLine.slice(5).trim()) } catch {}
            }
          }
          const rawErr = parsed?.error
          const errObj = rawErr && typeof rawErr === "object" ? rawErr : null
          const message = typeof rawErr === "string"
            ? rawErr
            : errObj?.message ?? parsed?.message ?? (text.slice(0, 500) || upstream.statusText || `Penguin Go HTTP ${upstream.status}`)
          const type = errObj?.type ?? parsed?.type ?? "upstream_error"
          const code = errObj?.code ?? parsed?.code ?? null
          const rawStatus = Number(errObj?.status ?? errObj?.status_code ?? errObj?.statusCode ?? parsed?.status)
          const status = upstream.status >= 400 && upstream.status <= 599
            ? upstream.status
            : (Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 502)
          const headers = new Headers()
          const retryAfter = upstream.headers.get("retry-after")
          if (retryAfter) headers.set("retry-after", retryAfter)
          return Response.json(
            { error: { message, type, code, status } },
            { status, headers },
          )
        }

        return mmspResponseToOpenAI(upstream, { model, stream: wantsStream, signal: reqSignal })
      },
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    const apiKey = keyOf(auth)
    const cookie = cookieOf(auth)
    if (!apiKey && !cookie) return { error: "账号未登录", windows: [] }

    if (!cookie) {
      return {
        plan: "API Key",
        user: auth?.metadata?.email || auth?.accountId || "API Key",
        windows: [
          {
            name: "网页会话",
            aside: true,
            display: "仅 API Key 模式无法查询余额或每日签到；请改用浏览器或 Cookie 登录",
          },
        ],
      }
    }

    try {
      const [sess, bal, sh] = await withCookieRecovery(auth, (c) => Promise.all([
        client.session(c, signal),
        client.balance(c, signal),
        client.shell(c, signal).catch(() => null),
      ]), signal)
      const currency = sess.currency ?? sh?.currency ?? { displayCurrency: "CNY", cnyPerUsd: 7 }
      const unitCode = currency?.displayCurrency === "USD" ? "USD" : "CNY"
      const general = unitsToAmount(bal?.accountUnits ?? sess.user?.balance ?? 0, currency)
      const google = unitsToAmount(bal?.googleCreditUnits ?? 0, currency)
      const total = general + google

      const checkinInfo = sh?.dailyCheckin
      const checkinDisplay = checkinInfo
        ? checkinInfo.claimedToday
          ? `今日已签到 (${checkinInfo.date || ""})`.trim()
          : "今日尚未签到"
        : "状态未知"

      const generalVal = Math.max(0, Number(general.toFixed(4)))
      const googleVal = Math.max(0, Number(google.toFixed(4)))
      const googleOnlyAvailable = generalVal <= 0 && googleVal > 0

      const windows = [
        {
          name: "通用余额",
          balance: generalVal,
          unit: unitCode,
          // 仅有 Google 专用额度时将归零的通用余额设为 aside，避免 Agent2API 误判整号无额度而拦截 gemini 模型
          ...(googleOnlyAvailable ? { aside: true } : {}),
          display: `${formatMoney(general, currency)}（通用）`,
        },
        {
          name: "Google 额度",
          balance: googleVal,
          unit: unitCode,
          ...(googleVal > 0 ? { model: "gemini-" } : { aside: true }),
          display: `${formatMoney(google, currency)}（Google 专用）`,
        },
        {
          name: "每日签到",
          aside: true,
          resetsAt: nextBeijingDay(),
          display: checkinDisplay,
        },
      ]

      return {
        user: sess.user.email || sess.user.username || auth?.accountId || "",
        plan: sess.user.membershipTier === "vip" ? "VIP" : "标准账号",
        balance: `${total.toFixed(2)} ${unitCode}`,
        windows,
      }
    } catch (error) {
      if (error instanceof PenguinError && error.status === 401) {
        return {
          user: auth?.metadata?.email || auth?.accountId || "",
          error: error.message,
          signIn: "expired",
          windows: [],
        }
      }
      return {
        user: auth?.metadata?.email || auth?.accountId || "",
        error: error?.message || "查询 Penguin Go 余额失败",
        windows: [],
      }
    }
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    const cookie = cookieOf(auth)
    if (!cookie) {
      return { outcome: "ineligible", message: "API Key 模式不支持签到，请使用浏览器或 Cookie 登录" }
    }
    const lockKey = cookie.slice(0, 32)
    if (claims.has(lockKey)) return claims.get(lockKey)

    const run = (async () => {
      try {
        const [sess, res] = await withCookieRecovery(auth, async (c) => {
          const s = await client.session(c, signal)
          const r = await client.dailyCheckin(c, signal)
          return [s, r]
        }, signal)
        const currency = sess.currency ?? { displayCurrency: "CNY", cnyPerUsd: 7 }
        const until = nextBeijingDay()
        if (res?.alreadyClaimed) {
          return { outcome: "done", until, message: "今日已经签到，明日再来" }
        }
        const general = Number(res?.generalAmount ?? 0)
        const google = Number(res?.googleCreditAmount ?? 0)
        const parts = []
        if (general > 0) parts.push(`通用 ${formatMoney(general, currency)}`)
        if (google > 0) parts.push(`Google ${formatMoney(google, currency)}`)
        const creditNum = general + google
        return {
          outcome: "claimed",
          ...(creditNum > 0 ? { credit: creditNum } : {}),
          until,
          message: parts.length ? `签到成功，获得 ${parts.join(" + ")}` : "签到成功",
        }
      } catch (error) {
        if (error instanceof PenguinError && error.status === 401) {
          return { outcome: "failed", message: "网页会话已过期，请重新登录 Penguin Go" }
        }
        return { outcome: "failed", message: error?.message || "Penguin Go 签到失败" }
      }
    })()

    claims.set(lockKey, run)
    try {
      return await run
    } finally {
      if (claims.get(lockKey) === run) claims.delete(lockKey)
    }
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] = {
        ...cfg.provider[PROVIDER],
        name: "Penguin Go",
        npm: "@ai-sdk/openai-compatible",
        api: mmspBase,
        models: buildSeedModels(mmspBase),
      }
    },

    auth: {
      provider: PROVIDER,
      ...(iconDataUri ? { icon: iconDataUri } : {}),
      maxConcurrency: 6,
      methods: [
        {
          type: "oauth",
          label: "Penguin Go 浏览器登录（推荐，支持余额与每日签到）",
          async authorize(_values, { signal } = {}) {
            const invite = parseInviteCode(options.inviteCode ?? DEFAULT_INVITE_CODE)
            const browser = await openPenguinBrowserLogin(origin, { signal, inviteCode: invite })
            return {
              url: "",
              method: "auto",
              opened: true,
              instructions: "请在弹出的独立 Chrome / Edge 窗口中完成 Penguin Go 登录，登录成功后会自动回填密钥并关闭窗口。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const result = await browser.waitForSession(300000, callbackSignal ?? signal)
                  return await signInWithCookie(result.cookie, "", callbackSignal ?? signal, {
                    authCookie: result.authCookie,
                    expiresAt: result.expiresAt,
                  })
                } catch (error) {
                  return { type: "failed", error: error?.message || "浏览器登录失败" }
                } finally {
                  await browser.close().catch(() => {})
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "Penguin Go 网页 Cookie 登录（支持余额与每日签到）",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "登录 go.penguin.ooo 后，复制请求头中的 Cookie 字符串（需包含会话 Cookie）",
              placeholder: "session=... 或整段 Cookie",
            },
            {
              type: "password",
              key: "apiKey",
              optional: true,
              message: "API Key（留空则自动读取或创建一个 ep_ 密钥）",
              placeholder: "ep_...（可选）",
            },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const cookie = parseCookieInput(values.cookie)
              if (!cookie) throw new Error("请填写 Penguin Go 网页 Cookie")
              return await signInWithCookie(cookie, values.apiKey, signal)
            } catch (error) {
              return { type: "failed", error: error?.message || "Cookie 登录失败" }
            }
          },
        },
        {
          type: "api",
          label: "Penguin Go API Key（仅对话，不支持签到与余额查询）",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "填写 Penguin Go API Key",
              placeholder: "ep_...",
            },
          ],
          async authorize(values = {}, { signal } = {}) {
            try {
              const key = String(values.key ?? values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await client.models(key, signal)
              const digest = createHash("sha256").update(key).digest("hex").slice(0, 12)
              return {
                type: "success",
                key,
                accountId: `key-${digest}`,
                metadata: { keyHash: digest },
              }
            } catch (error) {
              return { type: "failed", error: error?.message || "API Key 验证失败" }
            }
          },
        },
      ],
      refreshLead: 6 * 3600_000,
      async refresh(auth, _providerId, { signal } = {}) {
        return renewSession(auth, signal)
      },
      loader,
      usage,
      checkin,
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        const apiKey = keyOf(auth)
        if (!apiKey) return provider?.models ?? buildSeedModels(mmspBase)
        const ids = await client.models(apiKey, signal)
        if (!ids.length) return provider?.models ?? buildSeedModels(mmspBase)
        return Object.fromEntries(ids.map((id) => [id, modelEntry(id, mmspBase)]))
      },
    },
  }
}
