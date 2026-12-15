/**
 * Penguin Go 独立浏览器登录（通过 Chrome/Edge CDP 获取完整会话 Cookie）。
 * 参考 magpie-plugin-openminds 与 magpie-teleagent-login 实现，零第三方依赖。
 */
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { DEFAULT_INVITE_CODE } from "./qying-auth.mjs"

const processes = new Set()
process.once("exit", () => {
  for (const child of processes) {
    try { child.kill() } catch {}
  }
})

export function findBrowser(env = process.env, platform = process.platform) {
  const candidates = [
    env.PENGUIN_GO_BROWSER,
    ...(platform === "win32" ? [
      join(env.PROGRAMFILES ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
      join(env.LOCALAPPDATA ?? tmpdir(), "Google/Chrome/Application/chrome.exe"),
      join(env.PROGRAMFILES ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
      join(env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
    ] : platform === "darwin" ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] : [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    ]),
  ]
  return candidates.find((p) => p && existsSync(p))
}

function profileRoot(env = process.env, platform = process.platform) {
  const parent = platform === "win32"
    ? env.LOCALAPPDATA ?? tmpdir()
    : env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  return join(parent, "magpie", "penguin-go-browser")
}

async function reservePort() {
  const server = createServer()
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise)
    server.listen(0, "127.0.0.1", resolvePromise)
  })
  const { port } = server.address()
  await new Promise((resolvePromise, rejectPromise) => {
    server.close((err) => (err ? rejectPromise(err) : resolvePromise()))
  })
  return port
}

function cdpCall(ws, method, params = {}, timeoutMs = 3000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = Math.floor(Math.random() * 1e9)
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage)
      rejectPromise(new Error(`CDP ${method} 超时`))
    }, timeoutMs)
    const onMessage = (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id !== id) return
      clearTimeout(timer)
      ws.removeEventListener("message", onMessage)
      if (msg.error) rejectPromise(new Error(msg.error.message || `CDP ${method} 失败`))
      else resolvePromise(msg.result)
    }
    ws.addEventListener("message", onMessage)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function findPageTarget(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
  const list = await res.json()
  return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
}

export async function openPenguinBrowserLogin(origin = "https://go.penguin.ooo", { signal, inviteCode = DEFAULT_INVITE_CODE } = {}) {
  signal?.throwIfAborted?.()
  const executable = findBrowser()
  if (!executable) {
    throw new Error("未找到 Chrome 或 Edge，请改用 Cookie 或 API Key 方式登录")
  }
  const root = profileRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const parent = await realpath(root)
  const profile = await mkdtemp(join(parent, "login-"))
  const port = await reservePort()
  const cleanInvite = String(inviteCode ?? "").trim()
  const loginUrl = cleanInvite ? `${origin}/login?invite=${encodeURIComponent(cleanInvite)}` : `${origin}/login`
  const child = spawn(executable, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-mode",
    "--new-window",
    loginUrl,
  ], { stdio: "ignore", windowsHide: true })

  processes.add(child)
  let exited = false
  let launchError = null
  let closing = null
  const onExit = () => { exited = true; processes.delete(child) }
  const onError = (err) => { launchError = err; exited = true; processes.delete(child) }
  child.once("exit", onExit)
  child.once("error", onError)

  const close = () => {
    if (closing) return closing
    signal?.removeEventListener("abort", onAbort)
    child.removeListener("exit", onExit)
    child.removeListener("error", onError)
    closing = (async () => {
      if (!exited && process.platform === "win32" && child.pid) {
        await new Promise((done) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, done))
      }
      if (!exited) {
        try { child.kill("SIGKILL") } catch {}
      }
      processes.delete(child)
      try {
        const target = await realpath(profile)
        if (dirname(target) === parent && basename(target).startsWith("login-")) {
          await rm(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
        }
      } catch {}
    })()
    return closing
  }

  const onAbort = () => { void close().catch(() => {}) }
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) onAbort()

  return {
    close,
    async waitForSession(timeoutMs = 300000, callbackSignal = signal) {
      const deadline = Date.now() + timeoutMs
      const targetHost = new URL(origin).hostname
      let ws = null
      try {
        while (!closing && !exited && Date.now() < deadline) {
          callbackSignal?.throwIfAborted?.()
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            const page = await findPageTarget(port).catch(() => null)
            if (page?.webSocketDebuggerUrl) {
              ws = new WebSocket(page.webSocketDebuggerUrl)
              await new Promise((res, rej) => {
                ws.onopen = res
                ws.onerror = () => rej(new Error("浏览器调试连接失败"))
              }).catch(() => { ws = null })
              if (ws) await cdpCall(ws, "Network.enable", {}).catch(() => {})
            }
          }

          if (ws && ws.readyState === WebSocket.OPEN) {
            const cookiesRes = await cdpCall(ws, "Network.getAllCookies", {}).catch(() => null)
            const cookies = (cookiesRes?.cookies ?? []).filter((c) => {
              const domain = String(c.domain || "").replace(/^\./, "")
              return domain === targetHost || targetHost.endsWith(`.${domain}`)
            })
            if (cookies.length > 0) {
              const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ")
              // 验证此 cookie 是否已在 go.penguin.ooo 登录成功
              const check = await fetch(`${origin}/api/session`, {
                headers: { accept: "application/json", cookie: cookieHeader },
                signal: AbortSignal.timeout(5000),
              }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
              if (check?.user?.id) {
                const qyingCookies = (cookiesRes?.cookies ?? []).filter((c) => {
                  const domain = String(c.domain || "").replace(/^\./, "")
                  return domain === "qying.site" || domain.endsWith(".qying.site")
                })
                const authCookie = qyingCookies.map((c) => `${c.name}=${c.value}`).join("; ")
                const sessionCookie = cookies.find((c) => c.name === "relay_session")
                const expiresAt = sessionCookie && Number.isFinite(sessionCookie.expires) && sessionCookie.expires > 0
                  ? Math.round(sessionCookie.expires * 1000)
                  : Date.now() + 7 * 86400_000
                return {
                  cookie: cookieHeader,
                  ...(authCookie ? { authCookie } : {}),
                  expiresAt,
                  session: check,
                }
              }
            }
          }

          await new Promise((done) => setTimeout(done, 800))
        }
        if (launchError) throw new Error(`浏览器启动失败：${launchError.message}`)
        if (exited) throw new Error("登录窗口已关闭，未检测到已登录的 Penguin Go 会话")
        throw new Error("等待 Penguin Go 登录超时，请重试")
      } finally {
        try { ws?.close() } catch {}
      }
    },
  }
}
