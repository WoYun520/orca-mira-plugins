import { realpathSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createMuseBridge } from './muse-bridge.mjs'
import { resolveDownloadDir } from './paths.mjs'
import { resolveSafeSavePath, sanitizeFileName } from './safe-path.mjs'

const SERVER_INFO = { name: 'muse-browser', version: '0.8.10' }
const PROTOCOL_VERSION = '2024-11-05'
const VERBOSE_DEFAULT = process.env.MUSE_MCP_VERBOSE === '1'
const DEFAULT_MAX_CHARS = Number(process.env.MUSE_MAX_TEXT_CHARS || 4000)

function clip(text, maxChars) {
  const s = String(text ?? '')
  if (!maxChars || s.length <= maxChars) return s
  return `${s.slice(0, maxChars)}…[+${s.length - maxChars} chars]`
}

// Compact by default: single-line JSON, defaults omitted. verbose:true gives
// the full pretty v0.6 shape.
function textResult(obj, verbose, isError = false) {
  return { content: [{ type: 'text', text: verbose ? JSON.stringify(obj, null, 2) : JSON.stringify(obj) }], isError }
}

function compactSession(s, snippetChars) {
  const o = { id: s.sessionId, title: s.title }
  if (s.isPrimary) o.main = true
  if (s.pinned) o.pinned = true
  if (s.status && s.status !== 'completed') o.status = s.status
  if (s.unreadCount) o.unread = s.unreadCount
  if (s.updatedAt) o.updatedAt = s.updatedAt
  if (snippetChars > 0 && s.snippet) o.snippet = clip(s.snippet, snippetChars)
  if (s.canSendMessages === false) o.readOnly = true
  return o
}

function compactMessage(m, maxChars) {
  const o = { id: m.id, role: m.role === 'user' ? 'user' : 'assistant', text: clip(m.content, maxChars) }
  if (m.isStreaming) o.streaming = true
  if (Array.isArray(m.media) && m.media.length) o.media = m.media.map((x) => ({ kind: x.kind, label: x.label, path: x.path, size: x.size }))
  if (Array.isArray(m.files) && m.files.length) o.files = m.files.map((f) => f.path || f.name)
  if (m.imagesCount) o.images = m.imagesCount
  // Interactive cards: generated files (read them with muse_read_file) and option pickers.
  if (Array.isArray(m.attachments) && m.attachments.length) o.attachments = m.attachments.map((a) => ({ label: a.label, path: a.path, mime: a.mimeType, size: a.size }))
  if (Array.isArray(m.choices) && m.choices.length) o.choices = m.choices.map((c) => c.options)
  return o
}

const VERBOSE_PROP = { type: 'boolean', description: '完整字段、带缩进。' }
const MAXCHARS_PROP = { type: 'number', description: `每条文本截到 N 字（默认 ${DEFAULT_MAX_CHARS}）。` }

export const TOOLS = [
  {
    name: 'muse_status',
    description: '检查浏览器版 Muse (muse.ai) 是否已连接。',
    inputSchema: { type: 'object', properties: { verbose: VERBOSE_PROP }, additionalProperties: false },
  },
  {
    name: 'muse_list_chats',
    description: '列出 Muse 对话（id、标题、更新时间）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '默认 20' },
        snippetChars: { type: 'number', description: '附带摘要字数，默认 0' },
        verbose: VERBOSE_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_read_chat',
    description: '读某个对话的最近消息（oldest first）；不填 sessionId 读 Main chat；afterId 只取之后的新消息。交互卡片里的文件在 attachments（path 可交给 muse_read_file），选项卡片在 choices。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '对话 id；不填则 Main chat' },
        isPrimary: { type: 'boolean', description: '读 Main chat' },
        limit: { type: 'number', description: '默认 20，上限 60' },
        afterId: { type: 'string', description: '只取此消息 id 之后的' },
        maxChars: MAXCHARS_PROP,
        verbose: VERBOSE_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_ask',
    description: '给 Muse 发消息并等完整回复；sessionId 继续线程，newChat 新开。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '要发送的内容' },
        sessionId: { type: 'string', description: '继续的线程 id；不填发给 Main chat' },
        newChat: { type: 'boolean', description: '新开线程' },
        maxChars: MAXCHARS_PROP,
        verbose: VERBOSE_PROP,
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'muse_read_file',
    description: '把 Muse 云端 sandbox://workspace/... 文件同步到本机 <下载目录>/Muse/ 下（小文本直接返回内容）。只能写进这个目录。',
    inputSchema: {
      type: 'object',
      properties: {
        sandboxPath: { type: 'string', description: 'sandbox://workspace/... 或 workspace/... 路径' },
        savePath: {
          type: 'string',
          description: '保存位置，只接受 <下载目录>/Muse/ 内的文件名或相对子路径（如 "report.md"、"sub/a.png"）；默认 <下载目录>/Muse/<文件名>。含 ".." 的路径、目录外的绝对路径、符号链接一律拒绝。',
        },
        maxChars: MAXCHARS_PROP,
        verbose: VERBOSE_PROP,
      },
      required: ['sandboxPath'],
      additionalProperties: false,
    },
  },
]

export function createMcpHandler(bridge = createMuseBridge(), opts = {}) {
  return async function handleToolCall(name, args = {}) {
    const verbose = args.verbose === true || VERBOSE_DEFAULT
    const maxChars = Math.max(0, Number(args.maxChars) || DEFAULT_MAX_CHARS)

    if (name === 'muse_status') {
      const st = await bridge.checkStatus()
      const info = bridge.engineInfo ? await bridge.engineInfo() : null
      if (verbose) return textResult(info ? { ...st, silentEngine: info } : st, true, !st.connected)
      const o = { connected: st.connected, engine: st.activeEngine || 'none' }
      if (st.error) o.error = st.error
      if (st.needsLogin) o.needsLogin = true
      // Only worth a field when the user asked for the shell: says which binary
      // actually runs and whether the plugin fell back to the standard browser.
      if (info?.preferShell) {
        o.silentEngine = info.engine === 'shell' ? 'headless-shell' : 'chrome'
        if (info.fallbackReason) o.shellFallback = info.fallbackReason
      }
      return textResult(o, false, !st.connected)
    }

    if (name === 'muse_list_chats') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
      const snippetChars = Math.max(0, Math.min(400, Number(args.snippetChars) || 0))
      const res = await bridge.listSessions()
      if (!res.connected) {
        return { content: [{ type: 'text', text: res.error || 'Muse 未连接' }], isError: true }
      }
      const sliced = res.sessions.slice(0, limit)
      if (verbose) return textResult({ count: res.sessions.length, sessions: sliced }, true)
      return textResult({ count: res.sessions.length, chats: sliced.map((s) => compactSession(s, snippetChars)) }, false)
    }

    if (name === 'muse_read_chat') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 60)
      let sessionId = args.sessionId ? String(args.sessionId) : ''
      let isPrimary = args.isPrimary === true || !sessionId
      if (isPrimary && !sessionId) {
        const list = await bridge.listSessions()
        const primary = list.sessions.find((s) => s.isPrimary)
        sessionId = primary?.sessionId || 'primary'
      }
      const res = await bridge.readHistory({ sessionId, isPrimary, limit, afterId: args.afterId ? String(args.afterId) : '' })
      const msgs = res.messages.slice(-limit)
      if (verbose) return textResult({ sessionId: res.sessionId, isPrimary: res.isPrimary, messages: msgs }, true)
      const out = { sessionId: res.sessionId, messages: msgs.map((m) => compactMessage(m, maxChars)) }
      if (msgs.length) out.lastId = msgs[msgs.length - 1].id
      return textResult(out, false)
    }

    if (name === 'muse_ask') {
      const text = String(args.message || '').trim()
      if (!text) return { content: [{ type: 'text', text: 'message 不能为空' }], isError: true }
      const newChat = Boolean(args.newChat)
      let sessionId = args.sessionId ? String(args.sessionId) : null
      let isPrimary = !newChat && !sessionId
      if (isPrimary) {
        const list = await bridge.listSessions()
        const primary = list.sessions.find((s) => s.isPrimary)
        if (primary) sessionId = primary.sessionId
      }
      const res = await bridge.sendMessage({ sessionId, isPrimary, newChat, text, includeMessages: false })
      if (!res.ok) {
        return { content: [{ type: 'text', text: res.error || '发送失败' }], isError: true }
      }
      const last = Array.isArray(res.messages) ? res.messages[res.messages.length - 1] : null
      const extra = {}
      if (last?.attachments?.length) extra.attachments = last.attachments.map((x) => ({ label: x.label, path: x.path, mime: x.mimeType, size: x.size }))
      if (last?.choices?.length) extra.choices = last.choices.map((c) => c.options)
      if (verbose) return textResult({ sessionId: res.sessionId, reply: res.reply, ...extra }, true)
      return textResult({ sessionId: res.sessionId, reply: clip(res.reply, maxChars), ...extra }, false)
    }

    if (name === 'muse_read_file') {
      const sandboxPath = String(args.sandboxPath || '').trim()
      if (!sandboxPath) return { content: [{ type: 'text', text: 'sandboxPath 不能为空' }], isError: true }
      const fname = sanitizeFileName(basename(sandboxPath.replace(/^sandbox:\/\//i, '')))
      const saveDir = opts.saveDir || join(resolveDownloadDir(), 'Muse')
      let destPath
      try {
        destPath = await resolveSafeSavePath({ baseDir: saveDir, requested: args.savePath, defaultName: fname })
      } catch (err) {
        return { content: [{ type: 'text', text: `savePath 不可用（${err?.code || 'INVALID'}）：${err?.message || err}。只能保存到 ${saveDir} 目录内。` }], isError: true }
      }
      const ext = extname(fname).toLowerCase()
      const previewable = ['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(ext)
      const res = await bridge.readSandboxFile({ sandboxPath, destPath, baseDir: saveDir, wantText: previewable })
      if (!res.ok) {
        return { content: [{ type: 'text', text: res.error || '同步文件失败' }], isError: true }
      }
      // Preview straight from the downloaded bytes (never re-read from the path).
      const textPreview = previewable && typeof res.text === 'string' ? res.text : undefined
      if (verbose) return textResult({ ok: true, savedPath: destPath, size: res.size, text: textPreview }, true)
      const o = { ok: true, savedPath: destPath, size: res.size }
      if (textPreview !== undefined) o.text = clip(textPreview, maxChars)
      return textResult(o, false)
    }

    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  }
}

export function startStdioServer(bridge = createMuseBridge()) {
  const handleToolCall = createMcpHandler(bridge)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      return
    }
    const id = req.id
    const method = req.method

    if (method === 'notifications/initialized' || id === undefined) return

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        })
        return
      }
      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
        return
      }
      if (method === 'tools/call') {
        const name = req.params?.name
        const args = req.params?.arguments || {}
        const result = await handleToolCall(name, args)
        send({ jsonrpc: '2.0', id, result })
        return
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(err?.message || err) }], isError: true },
      })
    }
  })

  // Client gone: leave at once, and let a detached sleeper close the browser
  // after the idle window if nobody else picks it up.
  const leave = () => {
    try {
      bridge.scheduleReaperOnExit?.()
    } catch {}
    process.exit(0)
  }
  rl.on('close', leave)
  process.stdout.on('error', leave)
  process.on('SIGTERM', leave)
  process.on('SIGHUP', leave)
}

// True when this file is the script node was started with (`node mcp-server.mjs`).
// Compared as resolved real paths: the install folder lives under
// "Application Support" (a space, which a hand-built file:// string gets
// wrong), and argv[1] may be relative or reached through a symlink.
export function isDirectRun(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false
  const real = (p) => {
    try {
      return realpathSync(p)
    } catch {
      return p
    }
  }
  return real(resolve(argv1)) === real(fileURLToPath(moduleUrl))
}

// Allow direct CLI execution for smoke testing
if (isDirectRun()) {
  startStdioServer()
}
