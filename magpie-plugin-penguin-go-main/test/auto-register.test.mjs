import test from "node:test"
import assert from "node:assert/strict"
import { createMailpoolClient, extractSixDigitCode } from "../lib/mailpool.mjs"
import { CookieJar, DEFAULT_INVITE_CODE, loginWithMailpool, parseInviteCode, silentOAuthRefresh } from "../lib/qying-auth.mjs"
import { createClient } from "../lib/api.mjs"
import { PenguinGoPlugin } from "../index.mjs"

test("extractSixDigitCode 与 parseInviteCode 解析正确", () => {
  assert.equal(extractSixDigitCode("您的验证码是 482910，10分钟内有效"), "482910")
  assert.equal(extractSixDigitCode("Verification code:\n\n739201\n"), "739201")
  assert.equal(extractSixDigitCode("没有数字"), "")
  assert.equal(DEFAULT_INVITE_CODE, "v7k1X6G2pOQ2")
  assert.equal(parseInviteCode("https://go.penguin.ooo/?invite=v7k1X6G2pOQ2"), "v7k1X6G2pOQ2")
  assert.equal(parseInviteCode("v7k1X6G2pOQ2"), "v7k1X6G2pOQ2")
})

test("createMailpoolClient 内置零依赖 mail.tm 与 shiroteam 建号收码（无本地依赖）", async () => {
  const mailTmFetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.origin === "https://api.mail.tm" && u.pathname === "/domains") {
      return Response.json([{ domain: "euploading.com", isActive: true }])
    }
    if (u.origin === "https://api.mail.tm" && u.pathname === "/accounts") {
      const b = JSON.parse(String(init.body))
      assert.match(b.address, /@euploading\.com$/)
      return Response.json({ id: "acc1", address: b.address }, { status: 201 })
    }
    if (u.origin === "https://api.mail.tm" && u.pathname === "/token") {
      return Response.json({ token: "tm_jwt_1" })
    }
    if (u.origin === "https://api.mail.tm" && u.pathname === "/messages") {
      return Response.json({ "hydra:member": [{ id: "m1", from: { address: "no-reply@qying.site" }, subject: "验证码" }] })
    }
    if (u.origin === "https://api.mail.tm" && u.pathname === "/messages/m1") {
      return Response.json({ from: { address: "no-reply@qying.site" }, subject: "登录验证码", text: "您的验证码是 556677" })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }

  const tmPool = createMailpoolClient({ fetchImpl: mailTmFetch })
  const mb = await tmPool.acquireMailbox({ preferredSources: ["mail.tm"] })
  assert.match(mb.address, /@euploading\.com$/)
  assert.ok(mb.handle?.password)
  const code = await tmPool.waitForCode(mb.address, { source: mb.source, handle: mb.handle, timeoutMs: 2000, intervalMs: 10 })
  assert.equal(code, "556677")

  // mail.tm 失败时自动回退到 shiroteam
  const fallbackFetch = async (url) => {
    const u = new URL(String(url))
    if (u.origin === "https://api.mail.tm") {
      return Response.json({ error: "down" }, { status: 503 })
    }
    if (u.origin === "https://mail.shiro.team" && u.pathname === "/api/register") {
      return Response.json({ code: 200, message: "ok" })
    }
    if (u.origin === "https://mail.shiro.team" && u.pathname === "/api/login") {
      return Response.json({ code: 200, data: { token: "shiro_tok_1" } })
    }
    if (u.origin === "https://mail.shiro.team" && u.pathname === "/api/my/loginUserInfo") {
      return Response.json({ code: 200, data: { account: { accountId: 901 } } })
    }
    if (u.origin === "https://mail.shiro.team" && u.pathname === "/api/email/list") {
      return Response.json({ code: 200, data: { list: [{ fromEmail: "no-reply@qying.site", subject: "验证", text: "验证码 889900" }] } })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }

  const fbPool = createMailpoolClient({ fetchImpl: fallbackFetch })
  const mb2 = await fbPool.acquireMailbox({ preferredSources: ["mail.tm", "shiroteam"] })
  assert.equal(mb2.source, "shiroteam")
  assert.match(mb2.address, /@shiro\.team$/)
  const code2 = await fbPool.waitForCode(mb2.address, { source: mb2.source, handle: mb2.handle, timeoutMs: 2000, intervalMs: 10 })
  assert.equal(code2, "889900")
})

test("CookieJar 正确区分域名并支持 Set-Cookie 过期删除", () => {
  const jar = new CookieJar()
  const h1 = new Headers()
  h1.append("set-cookie", "relay_oauth_state=st1; Path=/; HttpOnly")
  h1.append("set-cookie", "sid=abc; Domain=.qying.site; Path=/")
  jar.ingest({ headers: h1 }, "https://go.penguin.ooo/api/auth/oauth/login")
  assert.match(jar.headerFor("https://go.penguin.ooo/api/session"), /relay_oauth_state=st1/)
  assert.doesNotMatch(jar.headerFor("https://go.penguin.ooo/api/session"), /sid=abc/)
})

test("loginWithMailpool 完整模拟 OAuth -> qying.site 邮箱收码 -> 回调 -> 领 5 元通用余额", async () => {
  let noted = ""
  const fakeMailpool = {
    async acquireMailbox() {
      return { address: "newuser@euploading.com", source: "mail.tm", reused: false }
    },
    async waitForCode() {
      return "918273"
    },
    async markNote(addr, note) {
      noted = `${addr}:${note}`
    },
  }

  let confirmedChoice = ""
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/auth/oauth/login") {
      assert.equal(u.searchParams.get("invite"), DEFAULT_INVITE_CODE)
      assert.equal(u.searchParams.get("return_to"), "/")
      const h = new Headers({
        location: "https://qying.site/oauth/authorize?client_id=ema-powerbank&state=st_xyz",
      })
      h.append("set-cookie", "relay_oauth_state=st_xyz; Path=/; HttpOnly")
      return new Response(null, { status: 302, headers: h })
    }
    if (u.origin === "https://qying.site" && u.pathname === "/oauth/authorize" && (init.method || "GET") === "GET") {
      const hasSession = String(new Headers(init.headers).get("cookie") || "").includes("qy_sid=ok")
      if (!hasSession) {
        const h = new Headers({
          location: "/login?return_url=%2Foauth%2Fauthorize%3Fclient_id%3Dema-powerbank",
        })
        h.append("set-cookie", "qy_csrf=c_1; Path=/")
        return new Response(null, { status: 302, headers: h })
      }
      // 模拟出现授权确认页
      return new Response(
        '<form action="/oauth/authorize" method="POST"><input type="hidden" name="_csrf" value="csrf_tok_123"><input type="hidden" name="decision" value="allow"></form>',
        { status: 200, headers: { "content-type": "text/html" } },
      )
    }
    if (u.origin === "https://qying.site" && u.pathname === "/login") {
      const html = `
        <form id="code-login-form" action="/login/email" method="POST">
          <input type="hidden" id="login-return-url" name="return_url" value="/oauth/authorize?client_id=ema-powerbank">
          <input type="hidden" id="login-csrf" name="_csrf" value="csrf_tok_123">
        </form>
        <script>const turnstileEnabled = false; const emailVerificationEnabled = true;</script>
      `
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } })
    }
    if (u.origin === "https://qying.site" && u.pathname === "/api/auth/email/login-link") {
      const body = JSON.parse(String(init.body))
      assert.equal(body.email, "newuser@euploading.com")
      assert.equal(new Headers(init.headers).get("x-csrf-token"), "csrf_tok_123")
      return Response.json({ success: true, challenge_id: "11111111-2222-3333-4444-555555555555" })
    }
    if (u.origin === "https://qying.site" && u.pathname === "/login/email-code") {
      const params = new URLSearchParams(String(init.body))
      assert.equal(params.get("code"), "918273")
      assert.equal(params.get("email"), "newuser@euploading.com")
      const h = new Headers({ location: "/oauth/authorize?client_id=ema-powerbank" })
      h.append("set-cookie", "qy_sid=ok; Path=/; HttpOnly")
      return new Response(null, { status: 302, headers: h })
    }
    if (u.origin === "https://qying.site" && u.pathname === "/oauth/authorize" && init.method === "POST") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://go.penguin.ooo/api/auth/oauth/callback?code=cb_1&state=st_xyz" },
      })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/auth/oauth/callback") {
      assert.match(String(new Headers(init.headers).get("cookie") || ""), /relay_oauth_state=st_xyz/)
      const h = new Headers({ location: "/" })
      h.append("set-cookie", "relay_session=pg_sess_999; Path=/; HttpOnly")
      return new Response(null, { status: 302, headers: h })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/") {
      return new Response("<html>Penguin Go</html>", { status: 200 })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/session") {
      assert.match(String(new Headers(init.headers).get("cookie") || ""), /relay_session=pg_sess_999/)
      return Response.json({
        user: { id: 88, email: "newuser@euploading.com", username: "newuser" },
        csrfToken: "pg_csrf_1",
      })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/me/shell") {
      return Response.json({
        campaignReward: { id: 1, rewardAmount: 5000000000000, confirmedAt: null },
      })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/me/campaign-reward/confirm") {
      const body = JSON.parse(String(init.body))
      confirmedChoice = body.choice
      assert.equal(new Headers(init.headers).get("x-csrf-token"), "pg_csrf_1")
      return Response.json({
        claim: { id: 1, confirmedAt: "2026-12-11T07:00:00Z" },
        user: { id: 88, balance: 5000000000000 },
      })
    }
    return Response.json({ error: `unexpected ${url}` }, { status: 404 })
  }

  const res = await loginWithMailpool({ fetchImpl: fakeFetch, mailpool: fakeMailpool })
  assert.match(res.cookie, /relay_session=pg_sess_999/)
  assert.equal(res.email, "newuser@euploading.com")
  assert.equal(noted, "newuser@euploading.com:penguin-go")

  const client = createClient({ fetchImpl: fakeFetch })
  const reward = await client.confirmCampaignReward(res.cookie)
  assert.equal(reward.status, "claimed")
  assert.equal(confirmedChoice, "github")
})

test("PenguinGoPlugin 已屏蔽临时邮箱登录渠道，仅保留三种登录方式", async () => {
  const plugin = await PenguinGoPlugin({})
  assert.equal(plugin.auth.methods.length, 3)
  const labels = plugin.auth.methods.map((m) => m.label)
  assert.ok(labels.some((l) => /浏览器登录/.test(l)))
  assert.ok(labels.some((l) => /网页 Cookie/.test(l)))
  assert.ok(labels.some((l) => /API Key/.test(l)))
  assert.equal(labels.some((l) => /临时邮箱|邮箱池/.test(l)), false)
})

test("silentOAuthRefresh 与 auth.refresh / usage 401 自动续期", async () => {
  // 1) silentOAuthRefresh 利用 qyingCookie 静默拿新 relay_session
  const ssoFetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/auth/oauth/login") {
      const h = new Headers({ location: "https://qying.site/oauth/authorize?state=s1" })
      h.append("set-cookie", "relay_oauth_state=s1; Path=/; HttpOnly")
      return new Response(null, { status: 302, headers: h })
    }
    if (u.origin === "https://qying.site" && u.pathname === "/oauth/authorize") {
      assert.match(String(new Headers(init.headers).get("cookie") || ""), /qy_sid=alive/)
      return new Response(null, {
        status: 302,
        headers: { location: "https://go.penguin.ooo/api/auth/oauth/callback?code=c1&state=s1" },
      })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/auth/oauth/callback") {
      const h = new Headers({ location: "/" })
      h.append("set-cookie", "relay_session=fresh_sess; Max-Age=604800; Path=/; HttpOnly")
      return new Response(null, { status: 302, headers: h })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/") {
      return new Response("ok", { status: 200 })
    }
    if (u.origin === "https://go.penguin.ooo" && u.pathname === "/api/session") {
      return Response.json({ user: { id: 77, username: "u77" }, csrfToken: "csrf_77" })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }

  const sso = await silentOAuthRefresh({
    cookie: "relay_session=old_sess",
    authCookie: "qy_sid=alive",
    fetchImpl: ssoFetch,
  })
  assert.match(sso.cookie, /relay_session=fresh_sess/)
  assert.ok(sso.expiresAt > Date.now() + 6 * 86400_000)

  // 2) plugin.auth.refresh 与 usage() 401 自动续期并回写凭证
  const savedWrites = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    const ck = String(new Headers(init.headers).get("cookie") || "")
    if (u.pathname === "/api/session") {
      if (!ck.includes("relay_session=renewed_ck")) {
        return Response.json({ error: "expired" }, { status: 401 })
      }
      return Response.json({
        user: { id: 77, email: "u77@euploading.com", membershipTier: "standard" },
        currency: { displayCurrency: "CNY", cnyPerUsd: 7 },
      })
    }
    if (u.pathname === "/api/me/balance") {
      return Response.json({ accountUnits: 5e12, googleCreditUnits: 0 })
    }
    if (u.pathname === "/api/me/shell") {
      return Response.json({ dailyCheckin: { claimedToday: false } })
    }
    if (u.pathname === "/api/v1/models") {
      return Response.json({ object: "list", data: [{ id: "gemini-4-hydrogen" }] })
    }
    return Response.json({ error: "unexpected" }, { status: 404 })
  }

  try {
    const plugin = await PenguinGoPlugin(
      { client: { auth: { set: async ({ body }) => { savedWrites.push(body) } } } },
      {
        async silentOAuthRefreshImpl() {
          return null
        },
        async loginWithMailpoolImpl({ existingEmail }) {
          assert.equal(existingEmail, "u77@euploading.com")
          return {
            cookie: "relay_session=renewed_ck",
            authCookie: "qy_sid=new_qy",
            expiresAt: Date.now() + 7 * 86400_000,
            email: existingEmail,
            mailSource: "mail.tm",
          }
        },
      },
    )

    assert.equal(typeof plugin.auth.refresh, "function")
    assert.equal(plugin.auth.refreshLead, 6 * 3600_000)

    const staleAuth = {
      type: "oauth",
      access: "ep_77",
      key: "ep_77",
      refresh: "r",
      expires: Date.now() - 1000,
      uid: "77",
      accountId: "u77",
      metadata: {
        panelCookie: "relay_session=dead_ck",
        authCookie: "qy_sid=dead_qy",
        registeredEmail: "u77@euploading.com",
        mailSource: "mail.tm",
      },
    }

    const report = await plugin.auth.usage(async () => staleAuth)
    assert.equal(report.balance, "5.00 CNY")
    assert.equal(savedWrites.length, 1)
    assert.equal(savedWrites[0].metadata.panelCookie, "relay_session=renewed_ck")

    const directRefresh = await plugin.auth.refresh(staleAuth)
    assert.equal(directRefresh.access, "ep_77")
    assert.equal(directRefresh.metadata.panelCookie, "relay_session=renewed_ck")
  } finally {
    globalThis.fetch = savedFetch
  }
})

test("createMailpoolClient waitForCode 支持 ignoreSignatures 过滤历史旧验证码", async () => {
  const { messageSignature } = await import("../lib/mailpool.mjs")
  const oldMsg = { id: "m1", from: { address: "auth@qying.site" }, subject: "登录验证码", text: "验证码 111111" }
  const newMsg = { id: "m2", from: { address: "auth@qying.site" }, subject: "登录验证码", text: "验证码 222222" }
  let pollCount = 0
  const pool = createMailpoolClient({
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.pathname === "/token") return Response.json({ token: "t1" })
      if (u.pathname === "/messages") {
        pollCount += 1
        return Response.json({ "hydra:member": pollCount === 1 ? [oldMsg] : [oldMsg, newMsg] })
      }
      if (u.pathname === "/messages/m1") return Response.json(oldMsg)
      if (u.pathname === "/messages/m2") return Response.json(newMsg)
      return Response.json({}, { status: 404 })
    },
  })
  const baseline = await pool.snapshotMessages("a@euploading.com", { source: "mail.tm", handle: { password: "p" } })
  assert.ok(baseline.has(messageSignature({ from: "auth@qying.site", subject: "登录验证码", body: "验证码 111111", code: "111111" })))
  const code = await pool.waitForCode("a@euploading.com", {
    source: "mail.tm",
    handle: { password: "p" },
    timeoutMs: 2000,
    intervalMs: 10,
    ignoreSignatures: baseline,
  })
  assert.equal(code, "222222")
})
