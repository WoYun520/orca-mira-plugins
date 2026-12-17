// Reply webhook: when a Muse Assistant reply finishes, POST one small JSON
// envelope to a configurable URL so other tools (Orca automations, bots) can
// react without polling muse.ai themselves. No URL configured -> the whole
// feature is off: no request, no log, nothing else changes. One attempt per
// reply: a failure is logged once, never retried, and the reply flow never
// waits for the request.
import { resolveWebhookUrl } from './paths.mjs'

// Fixed marker carried by every payload, so receivers know the origin.
export const WEBHOOK_SOURCE = 'muse-browser'
// Hard cap for a single attempt; never longer than 10 s.
export const WEBHOOK_TIMEOUT_MS = 10000

export function buildReplyPayload({ sessionId, messageId, text }, now = new Date()) {
  return {
    source: WEBHOOK_SOURCE,
    sessionId: sessionId ? String(sessionId) : null,
    messageId: messageId ? String(messageId) : null,
    ts: now.toISOString(),
    text: String(text ?? ''),
  }
}

// One POST, one attempt. Never throws: resolves { ok: true, status } or
// { ok: false, error }. `fetchImpl` exists for tests; production uses fetch.
export async function postReplyWebhook(url, payload, { fetchImpl, timeoutMs } = {}) {
  const target = String(url || '').trim()
  if (!target) return { ok: false, error: 'NO_WEBHOOK_URL' }
  try {
    const res = await (fetchImpl || globalThis.fetch)(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs || WEBHOOK_TIMEOUT_MS),
    })
    if (!res || res.ok === false) return { ok: false, error: `HTTP ${res?.status ?? '?'}` }
    return { ok: true, status: res.status ?? 200 }
  } catch (err) {
    return { ok: false, error: String(err?.message || err || 'WEBHOOK_FAILED') }
  }
}

// Fire-and-forget entry for the reply flow: resolves the configured URL,
// builds the payload, runs the single attempt and logs a failure once.
// Callers on the critical path ignore the promise; tests may await it.
export function pushReplyWebhook(reply, { url, log, fetchImpl, timeoutMs } = {}) {
  const target = url === undefined ? resolveWebhookUrl() : String(url || '').trim()
  if (!target) return Promise.resolve({ ok: false, error: 'NO_WEBHOOK_URL' })
  // Same stderr notice style the headless engine uses when no logger is given.
  const emit = typeof log === 'function' ? log : (msg) => console.error(`[muse-browser] ${msg}`)
  return postReplyWebhook(target, buildReplyPayload(reply), { fetchImpl, timeoutMs }).then((res) => {
    if (!res.ok) emit(`muse webhook: ${res.error}`)
    return res
  })
}