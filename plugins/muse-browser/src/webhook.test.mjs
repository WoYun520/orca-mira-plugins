// Reply webhook: off with no URL configured, one correct POST with one.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Never consult the developer's own config.json; each case points the reader
// at a throw-away file it writes itself.
const CFG_DIR = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-webhook-cfg-'))
const CFG_WITH = join(CFG_DIR, 'with.json')
const CFG_WITHOUT = join(CFG_DIR, 'without.json')
writeFileSync(CFG_WITH, JSON.stringify({ webhookUrl: 'https://cfg.example/hook' }))
writeFileSync(CFG_WITHOUT, '{}')
process.env.MUSE_BROWSER_CONFIG_FILE = CFG_WITHOUT
import { assert, test } from 'orca/testing'
import { resolveWebhookUrl } from './paths.mjs'
import { buildReplyPayload, postReplyWebhook, pushReplyWebhook, WEBHOOK_SOURCE, WEBHOOK_TIMEOUT_MS } from './webhook.mjs'

function withEnv(patch, fn) {
  const saved = {}
  for (const k of Object.keys(patch)) {
    saved[k] = process.env[k]
    if (patch[k] === undefined) delete process.env[k]
    else process.env[k] = patch[k]
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of Object.keys(patch)) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    })
}

test('webhook URL: the environment beats the config file, and nothing means off', async () => {
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_WEBHOOK_URL: undefined }, () => {
    assert.equal(resolveWebhookUrl(), 'https://cfg.example/hook')
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_WEBHOOK_URL: 'https://env.example/hook' }, () => {
    assert.equal(resolveWebhookUrl(), 'https://env.example/hook')
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_WEBHOOK_URL: '' }, () => {
    assert.equal(resolveWebhookUrl(), '')
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_WEBHOOK_URL: undefined }, () => {
    assert.equal(resolveWebhookUrl(), '')
  })
})

test('postReplyWebhook sends one JSON POST and never throws', async () => {
  const calls = []
  const okFetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200 }
  }
  const res = await postReplyWebhook('https://hook.example/muse', buildReplyPayload({ sessionId: 's1', messageId: 'm1', text: 'hi' }, new Date('2026-12-17T00:00:00Z')), { fetchImpl: okFetch })
  assert.equal(res.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://hook.example/muse')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'a timeout signal bounds the attempt')
  assert.ok(WEBHOOK_TIMEOUT_MS <= 10000, 'the attempt never outlives 10 s')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    source: WEBHOOK_SOURCE,
    sessionId: 's1',
    messageId: 'm1',
    ts: '2026-12-17T00:00:00.000Z',
    text: 'hi',
  })

  const boom = await postReplyWebhook('https://hook.example/muse', { a: 1 }, { fetchImpl: async () => { throw new Error('boom') } })
  assert.equal(boom.ok, false)
  assert.match(boom.error, /boom/)
  const http500 = await postReplyWebhook('https://hook.example/muse', { a: 1 }, { fetchImpl: async () => ({ ok: false, status: 500 }) })
  assert.equal(http500.error, 'HTTP 500')
  const noUrl = await postReplyWebhook('', { a: 1 }, { fetchImpl: okFetch })
  assert.equal(noUrl.error, 'NO_WEBHOOK_URL')
  assert.equal(calls.length, 1, 'an empty URL never reaches fetch')
})

test('pushReplyWebhook logs a failed delivery once and resolves the result', async () => {
  const lines = []
  const res = await pushReplyWebhook({ sessionId: 's1', messageId: 'm1', text: 'hi' }, {
    url: 'https://hook.example/muse',
    log: (m) => lines.push(m),
    fetchImpl: async () => { throw new Error('down') },
  })
  assert.equal(res.ok, false)
  assert.deepEqual(lines, ['muse webhook: down'])
})

// ---------------------------------------------------------------------------
// The bridge hook: the reply webhook rides the existing completion detection
// inside sendMessage — no new polling. The fake runner below is the same
// shape opt.test.mjs uses; it answers send / wait / snapshot without a browser.
// ---------------------------------------------------------------------------
function fakeRunner({ replyText = 'Muse 收到' } = {}) {
  const state = { sendAt: 0, pathname: '/', msgs: [{ id: 'a0', role: 'assistant', content: 'old reply', createdAt: 'x' }], token: 't1' }
  return {
    state,
    async ensureConnectedPage() {
      return { port: 0, mode: 'headless', wsUrl: '', url: 'https://muse.ai/', targetId: 't' }
    },
    async evaluate(js) {
      const page = { port: 0, mode: 'headless', url: 'https://muse.ai' + state.pathname, targetId: 't' }
      if (js.includes('const before = new Set(')) {
        // waitReplyScript: the reply is already there and stable.
        return { value: { done: true, text: replyText, sessionId: 'primary-session', isPrimary: true, message: { id: 'a1', role: 'assistant', content: replyText } }, page }
      }
      if (js.includes('beforeAssistantIds')) {
        state.sendAt = Date.now()
        return { value: { ok: true, method: 'button', url: page.url, beforeAssistantIds: ['a0'], beforeLastDomId: '' }, page }
      }
      if (js.includes('location.assign')) return { value: { already: true }, page }
      if (js.includes('hatch-chat-compose')) return { value: { clicked: true }, page }
      // snapshotScript
      const base = { isLoggedIn: true, url: page.url, activePath: state.pathname, hasStopButton: false, token: state.token }
      base.sessionUpdatedAt = 1
      base.hasTranscript = true
      base.transcriptCachedAtMs = 2
      base.rawMessages = state.msgs
      base.domMedia = {}
      return { value: base, page }
    },
    async startLogin() {
      return { ok: true, mode: 'login' }
    },
    async stopRunningEngine() {},
    async getMode() {
      return 'headless'
    },
    async isHeadlessReady() {
      return true
    },
  }
}

import { createMuseBridge } from './muse-bridge.mjs'

function recordingFetch(results = []) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const next = results.shift()
    if (next instanceof Error) throw next
    return next || { ok: true, status: 200 }
  }
  return { calls, fetchImpl }
}

test('bridge sendMessage: no webhook URL configured means zero requests', async () => {
  const { calls, fetchImpl } = recordingFetch()
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500 })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_WEBHOOK_URL: undefined }, async () => {
    // The hook resolves the URL through the module default; swap fetch so a
    // stray request would be visible even without an explicit fetchImpl.
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(calls.length, 0, 'no URL, no request')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('bridge sendMessage: a finished reply posts the payload exactly once', async () => {
  const { calls, fetchImpl } = recordingFetch()
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500 })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_WEBHOOK_URL: 'https://hook.example/muse' }, async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(calls.length, 1, 'one reply, one POST')
      assert.equal(calls[0].url, 'https://hook.example/muse')
      const body = JSON.parse(calls[0].init.body)
      assert.equal(body.source, 'muse-browser')
      assert.equal(body.sessionId, 'primary-session')
      assert.equal(body.messageId, 'a1')
      assert.equal(body.text, 'Muse 收到')
      assert.ok(!Number.isNaN(Date.parse(body.ts)), 'ts is an ISO timestamp')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('bridge sendMessage: a failed webhook is logged and leaves the reply intact', async () => {
  const lines = []
  const { calls, fetchImpl } = recordingFetch([new Error('down')])
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500, log: (m) => lines.push(m) })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_WEBHOOK_URL: 'https://hook.example/muse' }, async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(res.reply, 'Muse 收到')
      assert.equal(calls.length, 1)
      await new Promise((r) => setTimeout(r, 0))
      assert.ok(lines.some((l) => l.includes('muse webhook:') && l.includes('down')), `failure logged, got ${JSON.stringify(lines)}`)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

process.on('exit', () => rmSync(CFG_DIR, { recursive: true, force: true }))