import { sdkErrorPayload } from './vendor/grok-bot-sdk/errors.mjs'
// Local SDK bridge: lets the stdio MCP server (a separate process started by
// the MCP client) use the Grok Bot SDK session that lives in the plugin
// worker, so the OAuth token never leaves the worker and never touches disk.
//
// Server side (worker): an HTTP server bound to 127.0.0.1 on a random port,
// guarded by one random bearer token per worker lifetime. The handle file
// <handleDir>/sdk-bridge.json holds only { protocol, port, token, pid }: no
// OAuth material. The directory must be private (0700, owned by this user);
// the file is created exclusively with mode 0600 and published by rename, so
// an existing file or symlink at that path is never followed. It is removed
// when the worker stops. Every request must arrive from a loopback address,
// carry the token, and name one of the whitelisted SDK methods with JSON
// arguments. The worker only forwards the call to its own SDK client.
//
// Before a client ever sends the token it makes the server prove it knows
// it: POST /hello with a random nonce is answered with HMAC(token, nonce).
// A process that merely bound the port after the worker died cannot answer,
// so the bearer and the request contents never reach it.
//
// Trust boundary: the OS user. Any process running as the same user can read
// the handle and use the bridge, exactly as it could read the user's Orca
// secrets file or keychain; other users and remote peers cannot. On Windows
// the file-mode checks below do not apply; the handle folder lives under the
// user's profile, which is private by default.
//
// Client side (MCP server): an object shaped like the SDK client that sends
// each call over keep-alive HTTP; watchBot streams NDJSON events back on its
// own connection pool so long-lived subscriptions never starve plain calls.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const BRIDGE_PROTOCOL = 1
export const BRIDGE_HANDLE_NAME = 'sdk-bridge.json'
export const DEFAULT_BRIDGE_HANDLE_DIR = join(homedir(), '.config', 'orca-grok-bot-sdk')
const MAX_BODY_BYTES = 1024 * 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_LINE_BYTES = 4 * 1024 * 1024
const MAX_WATCHES = 6
const CALL_TIMEOUT_MS = 60000
const HELLO_PREFIX = 'grok-bot-sdk-bridge-hello:'

// SDK methods the bridge forwards, and how each takes its JSON arguments.
const UNARY_METHODS = {
  getMe: (client) => client.getMe(),
  listBots: (client, args) => client.listBots(args),
  listAgentStatuses: (client, args) => client.listAgentStatuses(Array.isArray(args.agentIds) ? args.agentIds.map(String) : []),
  listTranscript: (client, args) => client.listTranscript(args),
  sendMessage: (client, args) => client.sendMessage(args),
  listAgentFiles: (client, args) => client.listAgentFiles(args),
  listAgentSkills: (client, args) => client.listAgentSkills(String(args.botId || '')),
}
export const BRIDGE_METHODS = Object.freeze(Object.keys(UNARY_METHODS))

export function isLoopbackAddress(address) {
  const a = String(address || '')
  if (a === '::1' || a === '::ffff:127.0.0.1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
}

function tokenMatches(header, token) {
  const m = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(String(header || ''))
  if (!m) return false
  const given = Buffer.from(m[1])
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** The proof the server returns for a client nonce: HMAC-SHA256 keyed with the bridge token. */
export function helloProof(token, nonce) {
  return createHmac('sha256', token).update(HELLO_PREFIX + nonce).digest('hex')
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = text ? JSON.parse(text) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
        resolve(parsed)
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON body: ${err?.message || err}`), { code: 'BAD_BODY' }))
      }
    })
    req.on('error', reject)
  })
}

function errorPayload(err) {
  const out = { ok: false, ...sdkErrorPayload(err) }
  if (typeof err?.httpStatus === 'number') out.httpStatus = err.httpStatus
  return out
}

/** Resolves when the response can take more data, or when the peer went away. */
function waitForDrain(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

/**
 * The request handler alone, so tests can drive it with a fake socket.
 * `getClient` returns the worker's SDK client or null when nobody is logged in.
 */
export function createBridgeRequestHandler({ token, getClient, log = () => {}, maxWatches = MAX_WATCHES }) {
  if (typeof token !== 'string' || token.length < 16) throw new Error('bridge token too short')
  if (typeof getClient !== 'function') throw new Error('getClient is required')
  let activeWatches = 0
  return async function handleBridgeRequest(req, res) {
    try {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        log(`sdk bridge: refused a request from ${String(req.socket?.remoteAddress || 'unknown')}`)
        sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'loopback only' })
        req.destroy()
        return
      }
      // Server proof, before any token is sent: HMAC of the client's nonce.
      if (req.method === 'POST' && req.url === '/hello') {
        let body
        try {
          body = await readJsonBody(req, 4096)
        } catch (err) {
          sendJson(res, 400, { ok: false, code: err?.code || 'BAD_BODY', message: String(err?.message || err) })
          return
        }
        const nonce = typeof body.nonce === 'string' && /^[0-9a-f]{32,128}$/.test(body.nonce) ? body.nonce : ''
        if (!nonce) {
          sendJson(res, 400, { ok: false, code: 'BAD_NONCE', message: 'nonce must be 32-128 hex characters' })
          return
        }
        sendJson(res, 200, { ok: true, result: { protocol: BRIDGE_PROTOCOL, proof: helloProof(token, nonce) } })
        return
      }
      if (!tokenMatches(req.headers?.authorization, token)) {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'bad bridge token' })
        return
      }
      if (req.method !== 'POST' || (req.url !== '/call' && req.url !== '/watch')) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'POST /call, /watch or /hello' })
        return
      }
      let body
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES)
      } catch (err) {
        sendJson(res, 400, { ok: false, code: err?.code || 'BAD_BODY', message: String(err?.message || err) })
        return
      }
      const method = typeof body.method === 'string' ? body.method : ''
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {}

      if (req.url === '/call' && method === 'status') {
        const client = await getClient()
        sendJson(res, 200, { ok: true, result: { protocol: BRIDGE_PROTOCOL, loggedIn: Boolean(client) } })
        return
      }

      if (req.url === '/watch') {
        if (method !== 'watchBot') {
          sendJson(res, 400, { ok: false, code: 'UNKNOWN_METHOD', message: '/watch takes watchBot' })
          return
        }
        if (activeWatches >= maxWatches) {
          sendJson(res, 429, { ok: false, code: 'TOO_MANY_WATCHES', message: `at most ${maxWatches} watch streams at a time` })
          return
        }
        // Listen for the peer leaving before anything slow happens, so an
        // early disconnect is never missed.
        const controller = new AbortController()
        res.on('close', () => controller.abort())
        const client = await getClient()
        if (!client) {
          sendJson(res, 200, { ok: false, code: 'SDK_NOT_LOGGED_IN', message: 'Grok Bot SDK is not logged in; sign in from the plugin panel in Orca' })
          return
        }
        if (controller.signal.aborted) return
        activeWatches++
        try {
          res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
          res.flushHeaders?.()
          try {
            const { signal: _ignored, ...watchArgs } = args
            for await (const event of client.watchBot({ ...watchArgs, signal: controller.signal })) {
              if (controller.signal.aborted) break
              if (!res.write(JSON.stringify(event) + '\n')) await waitForDrain(res)
              if (controller.signal.aborted) break
            }
          } catch (err) {
            if (!controller.signal.aborted && !res.writableEnded) {
              res.write(JSON.stringify({ type: 'bridge.error', data: errorPayload(err) }) + '\n')
            }
          }
          if (!res.writableEnded) res.end()
        } finally {
          activeWatches--
        }
        return
      }

      const call = Object.hasOwn(UNARY_METHODS, method) ? UNARY_METHODS[method] : null
      if (!call) {
        sendJson(res, 400, { ok: false, code: 'UNKNOWN_METHOD', message: `unknown SDK method: ${method.slice(0, 40)}` })
        return
      }
      const client = await getClient()
      if (!client) {
        sendJson(res, 200, { ok: false, code: 'SDK_NOT_LOGGED_IN', message: 'Grok Bot SDK is not logged in; sign in from the plugin panel in Orca' })
        return
      }
      try {
        const result = await call(client, args)
        sendJson(res, 200, { ok: true, result: result === undefined ? null : result })
      } catch (err) {
        sendJson(res, 200, errorPayload(err))
      }
    } catch (err) {
      log(`sdk bridge: request failed: ${err?.message || err}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'BRIDGE_ERROR', message: String(err?.message || err) })
      else if (!res.writableEnded) res.end()
    }
  }
}

const POSIX = process.platform !== 'win32'
const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

/** The handle directory must be ours and private; it is created or tightened when needed. */
async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!POSIX) return
  let st = await lstat(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) throw Object.assign(new Error(`${dir} is not a directory`), { code: 'HANDLE_DIR_INVALID' })
  if ((st.mode & 0o077) !== 0) {
    await chmod(dir, 0o700)
    st = await lstat(dir)
  }
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw Object.assign(new Error(`${dir} must be a private directory owned by this user`), { code: 'HANDLE_DIR_INVALID' })
  }
}

/** Creates the handle exclusively (0600, never following a symlink) and publishes it by rename. */
async function publishHandle(handlePath, payload) {
  const tmp = `${handlePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fh
  try {
    fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
    await fh.writeFile(JSON.stringify(payload) + '\n')
    await fh.close()
    fh = null
    await rename(tmp, handlePath)
  } catch (err) {
    if (fh) await fh.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Starts the bridge in this process and writes its handle file. Returns
 * { port, token, handlePath, close() }; close() stops the server and removes
 * the handle file when it still belongs to this bridge.
 */
export async function startSdkBridge({ handleDir = DEFAULT_BRIDGE_HANDLE_DIR, getClient, log = () => {}, maxWatches }) {
  const token = randomBytes(32).toString('base64url')
  const server = http.createServer(createBridgeRequestHandler({ token, getClient, log, maxWatches }))
  // Idle keep-alive connections are dropped after a minute on both sides so a
  // test or a stopped client never leaves a socket holding the process open.
  server.keepAliveTimeout = 60000
  server.headersTimeout = 65000
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()
  const port = server.address().port
  const handlePath = join(handleDir, BRIDGE_HANDLE_NAME)
  try {
    await ensurePrivateDir(handleDir)
    await publishHandle(handlePath, { protocol: BRIDGE_PROTOCOL, port, token, pid: process.pid })
  } catch (err) {
    server.close()
    throw err
  }
  let closed = false
  return {
    port,
    token,
    handlePath,
    async close() {
      if (closed) return
      closed = true
      try {
        const current = JSON.parse(await readFile(handlePath, 'utf8'))
        if (current?.token === token) await rm(handlePath, { force: true })
      } catch {}
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

/**
 * Reads and validates the handle file; null when absent, malformed, not a
 * private regular file owned by this user, or left by a dead process. The
 * checks and the read go through one open descriptor (no path re-resolution).
 */
export async function readBridgeHandle(handleDir = DEFAULT_BRIDGE_HANDLE_DIR) {
  const handlePath = join(handleDir, BRIDGE_HANDLE_NAME)
  let fh
  try {
    fh = await open(handlePath, constants.O_RDONLY | O_NOFOLLOW)
  } catch {
    return null
  }
  let parsed
  let st
  try {
    st = await fh.stat()
    if (!st.isFile()) return null
    if (POSIX && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null
    if (st.size > 4096) return null
    parsed = JSON.parse(await fh.readFile('utf8'))
  } catch {
    return null
  } finally {
    await fh.close().catch(() => {})
  }
  if (!parsed || parsed.protocol !== BRIDGE_PROTOCOL) return null
  if (!Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null
  if (typeof parsed.token !== 'string' || parsed.token.length < 16) return null
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
  try {
    process.kill(parsed.pid, 0)
  } catch (err) {
    if (err?.code === 'ESRCH') return null
  }
  return { port: parsed.port, token: parsed.token, pid: parsed.pid, mtimeMs: st.mtimeMs }
}

function bridgeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

/**
 * An SDK-client-shaped object whose calls run in the worker through the bridge.
 * The first call makes the server prove it holds the token (see /hello) before
 * the token is ever sent. Throws errors with `code` BRIDGE_UNAVAILABLE
 * (nothing listening), BRIDGE_UNVERIFIED (the listener could not prove it is
 * our worker), BRIDGE_UNAUTHORIZED (token no longer valid) or the SDK's own.
 */
export function createSdkBridgeClient(handle, { agent, watchAgent } = {}) {
  // Plain calls share a small keep-alive pool; each watch stream gets its own
  // socket from a separate pool, so subscriptions never block sends.
  const rpcAgent = agent || new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4, timeout: 55000, scheduling: 'lifo' })
  const streamAgent = watchAgent || new http.Agent({ keepAlive: false, maxSockets: Infinity })
  const headers = { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' }
  let verified = null // Promise<void> once the handshake ran

  function request(path, payload, { signal, timeoutMs = CALL_TIMEOUT_MS, useAgent = rpcAgent, withToken = true } = {}) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(payload)
      const req = http.request(
        {
          host: '127.0.0.1',
          port: handle.port,
          method: 'POST',
          path,
          agent: useAgent,
          headers: { ...(withToken ? headers : { 'content-type': 'application/json' }), 'content-length': Buffer.byteLength(body) },
          timeout: timeoutMs,
          signal,
        },
        (res) => resolve(res)
      )
      req.on('timeout', () => req.destroy(bridgeError('BRIDGE_TIMEOUT', 'sdk bridge call timed out')))
      req.on('error', (err) => {
        if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET') reject(bridgeError('BRIDGE_UNAVAILABLE', 'sdk bridge is not running'))
        else if (err?.name === 'AbortError') reject(bridgeError('ABORTED', 'aborted'))
        else reject(err)
      })
      req.end(body)
    })
  }

  async function readAll(res, limit = MAX_RESPONSE_BYTES) {
    const chunks = []
    let size = 0
    for await (const chunk of res) {
      size += chunk.length
      if (size > limit) {
        res.destroy()
        throw bridgeError('BRIDGE_ERROR', 'sdk bridge response too large')
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  function parseEnvelope(res, text) {
    if (res.statusCode === 401) throw bridgeError('BRIDGE_UNAUTHORIZED', 'sdk bridge rejected the token')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw bridgeError('BRIDGE_ERROR', `sdk bridge returned HTTP ${res.statusCode}`)
    }
    if (res.statusCode !== 200 || !parsed || parsed.ok !== true) {
      throw bridgeError(parsed?.code || 'BRIDGE_ERROR', parsed?.message || `sdk bridge returned HTTP ${res.statusCode}`, { httpStatus: parsed?.httpStatus ?? null, serverCode: parsed?.serverCode || '', detail: parsed?.detail || '' })
    }
    return parsed.result
  }

  // The listener must prove it knows the token before the token is sent to it.
  function ensureVerified() {
    if (!verified) {
      verified = (async () => {
        const nonce = randomBytes(32).toString('hex')
        const res = await request('/hello', { nonce }, { withToken: false, timeoutMs: 10000 }) // ECONNREFUSED etc. keep their code
        let result
        try {
          result = parseEnvelope(res, await readAll(res, 65536))
        } catch (err) {
          throw bridgeError('BRIDGE_UNVERIFIED', `listener did not answer the bridge handshake (${err?.code || err?.message || err})`)
        }
        const expected = Buffer.from(helloProof(handle.token, nonce))
        const given = Buffer.from(String(result?.proof || ''))
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
          throw bridgeError('BRIDGE_UNVERIFIED', 'listener on the bridge port is not our worker')
        }
      })().catch((err) => {
        verified = null // a later call may retry once the real worker is back
        throw err
      })
    }
    return verified
  }

  async function call(method, args = {}) {
    await ensureVerified()
    const res = await request('/call', { method, args })
    return parseEnvelope(res, await readAll(res))
  }

  async function* watchBot(options = {}) {
    const { signal, ...args } = options
    await ensureVerified()
    const res = await request('/watch', { method: 'watchBot', args }, { signal, timeoutMs: 0, useAgent: streamAgent })
    const type = String(res.headers['content-type'] || '')
    if (res.statusCode !== 200 || !type.startsWith('application/x-ndjson')) {
      // A refusal (not logged in, too many watches, unknown method) is a JSON envelope, not a stream.
      parseEnvelope(res, await readAll(res))
      throw bridgeError('BRIDGE_ERROR', 'sdk bridge did not open a watch stream')
    }
    const abort = () => res.destroy()
    signal?.addEventListener('abort', abort, { once: true })
    // Events are UTF-8 split at arbitrary TCP boundaries: decode as a stream,
    // and bound the bytes of a single line, not the JavaScript string length.
    const decoder = new TextDecoder('utf-8')
    const emitLine = (line) => {
      const event = JSON.parse(line)
      if (event?.type === 'bridge.error') throw bridgeError(event.data?.code || 'SDK_ERROR', event.data?.message || 'watch failed')
      return event
    }
    try {
      let buffered = ''
      let bufferedBytes = 0
      for await (const chunk of res) {
        buffered += decoder.decode(chunk, { stream: true })
        bufferedBytes += chunk.length
        let nl
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).trim()
          buffered = buffered.slice(nl + 1)
          bufferedBytes = Buffer.byteLength(buffered)
          if (line) yield emitLine(line)
        }
        if (bufferedBytes > MAX_LINE_BYTES) throw bridgeError('BRIDGE_ERROR', 'sdk bridge event too large')
      }
      buffered += decoder.decode()
      const tail = buffered.trim()
      if (tail) yield emitLine(tail)
    } catch (err) {
      if (signal?.aborted) return
      throw err
    } finally {
      signal?.removeEventListener('abort', abort)
      res.destroy()
    }
  }

  return {
    bridge: true,
    /** Identifies the worker instance this client talks to; a different handle means a different roster. */
    handleKey: `${handle.port}:${handle.token}`,
    status: () => call('status'),
    getMe: () => call('getMe'),
    listBots: (args = {}) => call('listBots', args),
    listAgentStatuses: (agentIds = []) => call('listAgentStatuses', { agentIds }),
    listTranscript: (args = {}) => call('listTranscript', args),
    sendMessage: (args = {}) => call('sendMessage', args),
    listAgentFiles: (args = {}) => call('listAgentFiles', args),
    listAgentSkills: (botId) => call('listAgentSkills', { botId }),
    watchBot,
    close: () => {
      rpcAgent.destroy()
      streamAgent.destroy()
    },
  }
}
