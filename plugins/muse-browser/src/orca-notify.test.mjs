// Orca reply notify: off with no chat configured, one correct orca-CLI send
// with one.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Never consult the developer's own config.json; each case points the reader
// at a throw-away file it writes itself.
const CFG_DIR = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-notify-cfg-'))
const CFG_WITH = join(CFG_DIR, 'with.json')
const CFG_WITHOUT = join(CFG_DIR, 'without.json')
const CFG_NOFLAG = join(CFG_DIR, 'noflag.json')
const CFG_NOCHAT = join(CFG_DIR, 'nochat.json')
writeFileSync(CFG_WITH, JSON.stringify({ orcaNotify: { enabled: true, chatId: 'chat-cfg' } }))
writeFileSync(CFG_WITHOUT, '{}')
writeFileSync(CFG_NOFLAG, JSON.stringify({ orcaNotify: { chatId: 'chat-x' } }))
writeFileSync(CFG_NOCHAT, JSON.stringify({ orcaNotify: { enabled: true } }))
process.env.MUSE_BROWSER_CONFIG_FILE = CFG_WITHOUT
import cp from 'node:child_process'
import { assert, test } from 'orca/testing'
import { resolveOrcaNotify } from './paths.mjs'
import { buildNotifyMessage, sendOrcaNotify, pushReplyNotify, NOTIFY_TARGET, NOTIFY_TIMEOUT_MS } from './orca-notify.mjs'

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

// A child process the test drives: it records kill() and exits or errors
// exactly when the test says so.
function fakeChild() {
  const handlers = {}
  const stream = () => {
    const fns = []
    return { on(ev, fn) { if (ev === 'data') fns.push(fn) }, write(s) { for (const f of fns) f(s) } }
  }
  const child = {
    stdout: stream(),
    stderr: stream(),
    killed: null,
    kill(sig) { child.killed = sig; return true },
    on(ev, fn) { handlers[ev] = fn; return child },
    emitExit(code) { if (handlers.exit) handlers.exit(code) },
    emitError(err) { if (handlers.error) handlers.error(err) },
  }
  return child
}

function recordingSpawn({ error = null } = {}) {
  const calls = []
  const spawnImpl = (bin, args, opts) => {
    const child = fakeChild()
    calls.push({ bin, args, opts, child })
    if (error) queueMicrotask(() => child.emitError(error))
    return child
  }
  return { calls, spawnImpl }
}

test('orca notify: the environment beats the config file, and nothing means off', async () => {
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, () => {
    assert.deepEqual(resolveOrcaNotify(), { enabled: true, chatId: 'chat-cfg' })
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_ORCA_NOTIFY_CHAT: 'chat-env', MUSE_ORCA_NOTIFY_ENABLED: undefined }, () => {
    assert.deepEqual(resolveOrcaNotify(), { enabled: true, chatId: 'chat-env' })
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: '0' }, () => {
    assert.equal(resolveOrcaNotify().enabled, false, 'an explicit off-word in the env beats the file')
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_NOFLAG, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: 'true' }, () => {
    assert.deepEqual(resolveOrcaNotify(), { enabled: true, chatId: 'chat-x' }, 'the env can turn the file half on')
  })
  // A chat id without the flag is off; the flag without a chat id has nowhere
  // to land; nothing configured is off.
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_NOFLAG, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, () => {
    assert.equal(resolveOrcaNotify().enabled, false)
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_NOCHAT, MUSE_ORCA_NOTIFY_CHAT: '', MUSE_ORCA_NOTIFY_ENABLED: undefined }, () => {
    assert.equal(resolveOrcaNotify().chatId, '')
  })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, () => {
    assert.deepEqual(resolveOrcaNotify(), { enabled: false, chatId: '' })
  })
})

test('buildNotifyMessage: the subject names the session, the body carries reply, id and ts', () => {
  const msg = buildNotifyMessage({ sessionId: 's1', messageId: 'm1', text: 'hi' }, new Date('2026-12-17T00:00:00Z'))
  assert.equal(msg.subject, 'Muse 新回復 s1')
  assert.ok(msg.body.includes('hi'), 'the reply text is carried')
  assert.ok(msg.body.includes('messageId: m1'))
  assert.ok(msg.body.includes('ts: 2026-12-17T00:00:00.000Z'))
  const bare = buildNotifyMessage({ text: 'x' })
  assert.equal(bare.subject, 'Muse 新回復', 'a reply without a session still notifies')
  assert.ok(bare.body.includes('messageId:'))
  assert.ok(bare.body.includes('ts:'))
})

test('sendOrcaNotify spawns exactly one orca send and never throws', async () => {
  const { calls, spawnImpl } = recordingSpawn()
  const msg = buildNotifyMessage({ sessionId: 's1', messageId: 'm1', text: 'hi' }, new Date('2026-12-17T00:00:00Z'))
  const p = sendOrcaNotify('chat-1', msg, { spawnImpl })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bin, 'orca')
  assert.deepEqual(calls[0].args, [
    'orchestration', 'send',
    '--to', NOTIFY_TARGET,
    '--chat', 'chat-1',
    '--type', 'question',
    '--subject', msg.subject,
    '--body', msg.body,
  ])
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe'])
  assert.equal(calls[0].opts.windowsHide, true, 'no console window flashes on Windows')
  assert.ok(NOTIFY_TIMEOUT_MS <= 10000, 'the attempt never outlives 10 s')
  calls[0].child.emitExit(0)
  assert.deepEqual(await p, { ok: true })

  const none = await sendOrcaNotify('  ', msg, { spawnImpl })
  assert.equal(none.error, 'NO_NOTIFY_CHAT')
  assert.equal(calls.length, 1, 'an empty chat id never reaches spawn')
})

test('sendOrcaNotify reports a failed or hung child as one error', async () => {
  // Non-zero exit: the last output line becomes the diagnosis.
  const a = recordingSpawn()
  const p1 = sendOrcaNotify('chat-1', { subject: 's', body: 'b' }, { spawnImpl: a.spawnImpl })
  a.calls[0].child.stderr.write('no such chat\n')
  a.calls[0].child.emitExit(1)
  const r1 = await p1
  assert.equal(r1.ok, false)
  assert.match(r1.error, /exited 1/)
  assert.match(r1.error, /no such chat/)

  // Spawn error (e.g. ENOENT): reported, not thrown.
  const b = recordingSpawn({ error: Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }) })
  const r2 = await sendOrcaNotify('chat-1', { subject: 's', body: 'b' }, { spawnImpl: b.spawnImpl })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /ENOENT/)

  // A hung child is signalled at the cap and reported as a timeout.
  const c = recordingSpawn()
  const p3 = sendOrcaNotify('chat-1', { subject: 's', body: 'b' }, { spawnImpl: c.spawnImpl, timeoutMs: 20 })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(c.calls[0].child.killed, 'SIGTERM', 'the hung child was signalled')
  c.calls[0].child.emitExit(0)
  const r3 = await p3
  assert.equal(r3.ok, false)
  assert.match(r3.error, /timed out/)
})

test('pushReplyNotify logs a failed send once and resolves the result', async () => {
  const lines = []
  const res = await pushReplyNotify({ sessionId: 's1', messageId: 'm1', text: 'hi' }, {
    chatId: 'chat-1',
    log: (m) => lines.push(m),
    spawnImpl: recordingSpawn({ error: new Error('down') }).spawnImpl,
  })
  assert.equal(res.ok, false)
  assert.deepEqual(lines, ['muse orca-notify: down'])
  const off = await pushReplyNotify({ text: 'x' }, { chatId: '' })
  assert.equal(off.error, 'NO_NOTIFY_CHAT')
})

// ---------------------------------------------------------------------------
// The bridge hook: the notify rides the existing completion detection inside
// sendMessage — no new polling. The fake runner below is the same shape
// opt.test.mjs uses; it answers send / wait / snapshot without a browser.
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

// The hook goes through the module default (cp.spawn); swap it so a stray
// spawn is visible, and answer every fake child right away so no timer outlives
// the test.
function swapSpawn(onSpawn) {
  const spawned = []
  const orig = cp.spawn
  cp.spawn = (bin, args, opts) => {
    const child = fakeChild()
    spawned.push({ bin, args, opts, child })
    onSpawn(child)
    return child
  }
  return { spawned, restore: () => { cp.spawn = orig } }
}

test('bridge sendMessage: no notify target configured means zero spawns', async () => {
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500 })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITHOUT, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, async () => {
    const { spawned, restore } = swapSpawn((child) => queueMicrotask(() => child.emitExit(0)))
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(spawned.length, 0, 'no target, no spawn')
    } finally {
      restore()
    }
  })
})

test('bridge sendMessage: a finished reply spawns the orca send exactly once', async () => {
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500 })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, async () => {
    const { spawned, restore } = swapSpawn((child) => queueMicrotask(() => child.emitExit(0)))
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(spawned.length, 1, 'one reply, one spawn')
      assert.equal(spawned[0].bin, 'orca')
      const a = spawned[0].args
      assert.deepEqual(a.slice(0, 5), ['orchestration', 'send', '--to', NOTIFY_TARGET, '--chat'])
      assert.equal(a[5], 'chat-cfg', 'the configured chat carries the message')
      assert.equal(a[a.indexOf('--type') + 1], 'question')
      assert.match(a[a.indexOf('--subject') + 1], /primary-session/)
      const body = a[a.indexOf('--body') + 1]
      assert.ok(body.includes('Muse 收到'), 'the reply text is carried')
      assert.ok(body.includes('messageId: a1'))
      assert.ok(!Number.isNaN(Date.parse((body.match(/ts: (\S+)/) || [])[1] || '')), 'ts is an ISO timestamp')
    } finally {
      restore()
    }
  })
})

test('bridge sendMessage: a failed notify is logged and leaves the reply intact', async () => {
  const lines = []
  const bridge = createMuseBridge({ headlessBrowser: fakeRunner(), enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500, log: (m) => lines.push(m) })
  await withEnv({ MUSE_BROWSER_CONFIG_FILE: CFG_WITH, MUSE_ORCA_NOTIFY_CHAT: undefined, MUSE_ORCA_NOTIFY_ENABLED: undefined }, async () => {
    const { spawned, restore } = swapSpawn((child) => queueMicrotask(() => child.emitExit(1)))
    try {
      const res = await bridge.sendMessage({ sessionId: 'primary-session', isPrimary: true, text: '你好', includeMessages: false })
      assert.equal(res.ok, true)
      assert.equal(res.reply, 'Muse 收到')
      assert.equal(spawned.length, 1)
      await new Promise((r) => setTimeout(r, 0))
      assert.ok(lines.some((l) => l.includes('muse orca-notify:')), `failure logged, got ${JSON.stringify(lines)}`)
    } finally {
      restore()
    }
  })
})

process.on('exit', () => rmSync(CFG_DIR, { recursive: true, force: true }))