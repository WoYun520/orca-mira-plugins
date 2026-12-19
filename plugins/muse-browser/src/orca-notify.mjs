// Orca reply notify: when a Muse Assistant reply finishes, spawn the local
// orca CLI once and drop a question-style message into a configured Orca
// chat, so Orca bots and automations can react without polling muse.ai
// themselves. Nothing configured -> the whole feature is off: no spawn, no
// log, nothing else changes. One attempt per reply: a failure is logged
// once, never retried, and the reply flow never waits for the child process.
import cp from 'node:child_process'
import { resolveOrcaNotify } from './paths.mjs'

// Fixed recipient: the replies land in the Muse bot's chat.
export const NOTIFY_TARGET = 'bot:Muse'
// Hard cap for a single attempt; never longer than 10 s.
export const NOTIFY_TIMEOUT_MS = 10000

export function buildNotifyMessage({ sessionId, messageId, text }, now = new Date()) {
  const sid = sessionId == null ? '' : String(sessionId)
  const mid = messageId == null ? '' : String(messageId)
  return {
    subject: sid ? `Muse 新回復 ${sid}` : 'Muse 新回復',
    body: `${String(text ?? '')}\n\nmessageId: ${mid}\nts: ${now.toISOString()}`,
  }
}

// One spawn, one attempt. Never throws: resolves { ok: true } or
// { ok: false, error }. `spawnImpl` exists for tests; production spawns the
// orca CLI found on PATH.
export function sendOrcaNotify(chatId, message, { spawnImpl, bin, timeoutMs } = {}) {
  const target = String(chatId || '').trim()
  if (!target) return Promise.resolve({ ok: false, error: 'NO_NOTIFY_CHAT' })
  const args = [
    'orchestration', 'send',
    '--to', NOTIFY_TARGET,
    '--chat', target,
    '--type', 'question',
    '--subject', message.subject,
    '--body', message.body,
  ]
  const cap = timeoutMs || NOTIFY_TIMEOUT_MS
  return new Promise((resolve) => {
    let child
    try {
      child = (spawnImpl || cp.spawn)(bin || 'orca', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) {
      return resolve({ ok: false, error: String(err?.message || err || 'SPAWN_FAILED') })
    }
    let settled = false
    let timedOut = false
    let output = ''
    const finish = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch {}
    }, cap)
    const drain = (chunk) => { if (output.length < 4000) output += String(chunk || '') }
    if (child.stdout) child.stdout.on('data', drain)
    if (child.stderr) child.stderr.on('data', drain)
    child.on('error', (err) => finish({ ok: false, error: String(err?.message || err || 'SPAWN_FAILED') }))
    child.on('exit', (code) => {
      if (timedOut) return finish({ ok: false, error: `timed out after ${cap}ms` })
      // The last non-empty line is the most useful one-line diagnosis.
      const tail = output.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      if (code === 0) return finish({ ok: true })
      return finish({ ok: false, error: `orca exited ${code}${tail ? `: ${tail.slice(0, 160)}` : ''}` })
    })
  })
}

// Fire-and-forget entry for the reply flow: resolves the configured chat,
// builds the message, runs the single attempt and logs a failure once.
// Callers on the critical path ignore the promise; tests may await it.
// An explicit chatId overrides the resolved config (tests use it).
export function pushReplyNotify(reply, { chatId, log, spawnImpl, bin, timeoutMs } = {}) {
  let target
  if (chatId === undefined) {
    const cfg = resolveOrcaNotify()
    target = cfg.enabled && cfg.chatId ? cfg.chatId : ''
  } else {
    target = String(chatId || '').trim()
  }
  if (!target) return Promise.resolve({ ok: false, error: 'NO_NOTIFY_CHAT' })
  // Same stderr notice style the headless engine uses when no logger is given.
  const emit = typeof log === 'function' ? log : (msg) => console.error(`[muse-browser] ${msg}`)
  return sendOrcaNotify(target, buildNotifyMessage(reply), { spawnImpl, bin, timeoutMs }).then((res) => {
    if (!res.ok) emit(`muse orca-notify: ${res.error}`)
    return res
  })
}