/**
 * 基于 Node 原生 node:http2 的持久连接传输层，带预连接、PING 保活与自动回退 fetch。
 * - go.penguin.ooo 支持 ALPN h2 且拒收 gzip 请求体；持久 HTTP/2 可消除冷 TLS 握手（300–1700ms）
 *   并把 1.2MB 请求体上传+首包耗时从 ~1.1–1.4s 压到 ~0.55–0.67s。
 * - 所有定时器与会话均调用 .unref()，绝不阻塞进程或测试退出。
 */
import http2 from "node:http2"

const FORBIDDEN_H2_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "host",
])

const NULL_BODY_STATUS = new Set([204, 205, 304])
const DEFAULT_PING_INTERVAL_MS = 25_000
const DEFAULT_IDLE_TTL_MS = 180_000

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException("The operation was aborted", "AbortError")
}

function toH2Headers(method, urlObj, rawHeaders) {
  const out = {
    ":method": method,
    ":path": `${urlObj.pathname}${urlObj.search}`,
  }
  if (!rawHeaders) return out
  const hdrs = rawHeaders instanceof Headers ? rawHeaders : new Headers(rawHeaders)
  for (const [k, v] of hdrs.entries()) {
    const lower = k.toLowerCase()
    if (lower.startsWith(":") || FORBIDDEN_H2_HEADERS.has(lower)) continue
    out[lower] = v
  }
  return out
}

function fromH2Headers(rawHeaders) {
  const headers = new Headers()
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.startsWith(":") || v === undefined) continue
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item))
    } else {
      headers.set(k, String(v))
    }
  }
  return headers
}

function normalizeBody(body) {
  if (body == null) return { ok: true, buffer: null }
  if (typeof body === "string") return { ok: true, buffer: Buffer.from(body, "utf8") }
  if (Buffer.isBuffer(body)) return { ok: true, buffer: body }
  if (body instanceof Uint8Array) return { ok: true, buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) }
  if (body instanceof ArrayBuffer) return { ok: true, buffer: Buffer.from(body) }
  if (ArrayBuffer.isView(body)) return { ok: true, buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) }
  if (body instanceof URLSearchParams) return { ok: true, buffer: Buffer.from(body.toString(), "utf8") }
  return { ok: false, buffer: null }
}

export function createUpstreamTransport({
  fetchImpl = (...args) => globalThis.fetch(...args),
  canUseH2 = () => true,
  connectImpl = http2.connect,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
} = {}) {
  const sessions = new Map()

  function evictSession(origin, target) {
    const entry = sessions.get(origin)
    if (entry && (!target || entry === target)) {
      sessions.delete(origin)
      if (entry.timer) clearInterval(entry.timer)
    }
  }

  function acquireSession(origin) {
    const existing = sessions.get(origin)
    if (existing && !existing.session.destroyed && !existing.session.closed) {
      existing.lastUsed = Date.now()
      return existing
    }
    if (existing) evictSession(origin, existing)

    const session = connectImpl(origin)
    session.unref()
    const entry = {
      session,
      lastUsed: Date.now(),
      inFlight: 0,
      timer: null,
      retain() {
        entry.inFlight += 1
        try { session.ref() } catch {}
      },
      release() {
        if (entry.inFlight > 0) entry.inFlight -= 1
        if (entry.inFlight === 0 && !session.destroyed && !session.closed) {
          try { session.unref() } catch {}
        }
      },
    }

    const cleanup = () => {
      evictSession(origin, entry)
    }
    session.on("close", cleanup)
    session.on("goaway", cleanup)
    session.on("error", cleanup)

    if (pingIntervalMs > 0) {
      entry.timer = setInterval(() => {
        if (session.destroyed || session.closed) {
          cleanup()
          return
        }
        if (Date.now() - entry.lastUsed > idleTtlMs) {
          cleanup()
          try { session.close() } catch {}
          return
        }
        try {
          session.ping((err) => {
            if (err) {
              cleanup()
              try { session.destroy() } catch {}
            }
          })
        } catch {
          cleanup()
        }
      }, pingIntervalMs)
      entry.timer.unref?.()
    }

    sessions.set(origin, entry)
    return entry
  }

  function warm(rawUrl) {
    if (!canUseH2()) return
    try {
      const u = new URL(String(rawUrl))
      if (u.protocol !== "https:") return
      acquireSession(u.origin)
    } catch {}
  }

  function h2Once(urlObj, method, headers, bodyBuf, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(makeAbortError(signal))
        return
      }

      const entry = acquireSession(urlObj.origin)
      const session = entry.session
      entry.lastUsed = Date.now()
      entry.retain()

      let released = false
      const releaseOnce = () => {
        if (released) return
        released = true
        entry.release()
      }
      const h2Headers = toH2Headers(method, urlObj, headers)
      if (bodyBuf) {
        h2Headers["content-length"] = String(bodyBuf.byteLength)
      } else {
        delete h2Headers["content-length"]
      }
      let req
      try {
        req = session.request(h2Headers)
      } catch (err) {
        releaseOnce()
        evictSession(urlObj.origin, entry)
        reject(err)
        return
      }

      let responded = false
      let settled = false
      let streamClosed = false
      let streamController = null

      const onAbort = () => {
        const abortErr = makeAbortError(signal)
        releaseOnce()
        try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
        if (!responded) {
          if (!settled) {
            settled = true
            reject(abortErr)
          }
        } else if (!streamClosed && streamController) {
          streamClosed = true
          try { streamController.error(abortErr) } catch {}
        }
      }

      signal?.addEventListener("abort", onAbort, { once: true })

      req.on("error", (err) => {
        signal?.removeEventListener("abort", onAbort)
        releaseOnce()
        if (!responded) {
          evictSession(urlObj.origin, entry)
          if (!settled) {
            settled = true
            reject(signal?.aborted ? makeAbortError(signal) : err)
          }
          return
        }
        if (!streamClosed && streamController) {
          streamClosed = true
          try {
            streamController.error(signal?.aborted ? makeAbortError(signal) : err)
          } catch {}
        }
      })

      req.on("response", (rawResHeaders) => {
        responded = true
        entry.lastUsed = Date.now()
        const status = Number(rawResHeaders[":status"] ?? 200)
        const resHeaders = fromH2Headers(rawResHeaders)

        if (method === "HEAD" || NULL_BODY_STATUS.has(status)) {
          signal?.removeEventListener("abort", onAbort)
          releaseOnce()
          req.resume()
          if (!settled) {
            settled = true
            resolve(new Response(null, { status, headers: resHeaders }))
          }
          return
        }

        const readable = new ReadableStream({
          start(controller) {
            streamController = controller
            if (signal?.aborted) {
              streamClosed = true
              releaseOnce()
              try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
              controller.error(makeAbortError(signal))
              return
            }
            req.on("data", (chunk) => {
              if (streamClosed) return
              entry.lastUsed = Date.now()
              controller.enqueue(chunk)
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                req.pause()
              }
            })
            req.on("end", () => {
              signal?.removeEventListener("abort", onAbort)
              releaseOnce()
              if (streamClosed) return
              streamClosed = true
              try { controller.close() } catch {}
            })
            req.on("close", () => {
              signal?.removeEventListener("abort", onAbort)
              releaseOnce()
              if (streamClosed) return
              streamClosed = true
              if (signal?.aborted) {
                try { controller.error(makeAbortError(signal)) } catch {}
              } else if (!req.readableEnded) {
                try { controller.error(new Error("HTTP/2 stream closed prematurely")) } catch {}
              } else {
                try { controller.close() } catch {}
              }
            })
          },
          pull() {
            if (!streamClosed) req.resume()
          },
          cancel() {
            streamClosed = true
            signal?.removeEventListener("abort", onAbort)
            releaseOnce()
            try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
          },
        })

        if (!settled) {
          settled = true
          resolve(new Response(readable, { status, headers: resHeaders }))
        }
      })

      if (bodyBuf && bodyBuf.byteLength > 0) {
        req.end(bodyBuf)
      } else {
        req.end()
      }
    })
  }

  async function request(target, init = {}) {
    if (!canUseH2()) {
      return fetchImpl(target, init)
    }

    const isReq = target instanceof Request
    if (isReq && target.body !== null) {
      return fetchImpl(target, init)
    }

    const rawUrl = isReq ? target.url : String(target)
    let urlObj
    try {
      urlObj = new URL(rawUrl)
    } catch {
      return fetchImpl(target, init)
    }
    if (urlObj.protocol !== "https:") {
      return fetchImpl(target, init)
    }

    const method = String(init.method ?? (isReq ? target.method : "GET")).toUpperCase()
    const headers = init.headers ?? (isReq ? target.headers : undefined)
    const signal = init.signal ?? (isReq ? target.signal : undefined)
    const normalized = normalizeBody(init.body)
    if (!normalized.ok) {
      return fetchImpl(target, init)
    }

    try {
      return await h2Once(urlObj, method, headers, normalized.buffer, signal)
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error
      // 响应头到达前的任何 HTTP/2 传输层失败都自动回退到 fetch，确保可用性
      return fetchImpl(target, init)
    }
  }

  function closeAll() {
    for (const [origin, entry] of sessions.entries()) {
      if (entry.timer) clearInterval(entry.timer)
      try { entry.session.close() } catch {}
      sessions.delete(origin)
    }
  }

  return {
    fetch: request,
    warm,
    closeAll,
    get sessionCount() {
      return sessions.size
    },
  }
}
