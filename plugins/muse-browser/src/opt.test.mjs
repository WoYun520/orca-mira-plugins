import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

// Never consult the developer's own ~/.config/orca-muse-browser/config.json:
// point the config reader at a file that does not exist before paths.mjs loads.
process.env.MUSE_BROWSER_CONFIG_FILE = join(process.env.TMPDIR || '/tmp', `muse-no-config-${process.pid}.json`)
import { assert, test } from 'orca/testing'
import { CdpSession, createHeadlessBrowser } from './headless-browser.mjs'

// Unit tests must never start a real browser: every headless engine under
// test gets this spawn, which fails the call instead of launching Chrome.
function noSpawn(bin) {
  throw new Error(`test tried to start a real browser: ${bin}`)
}

// A binary that exists on every platform for the fake spawns below: on
// Windows /bin/sh does not, and the binary resolver insists on existsSync.
function fakeChromeBin() {
  return process.platform === 'win32' ? process.execPath : '/bin/sh'
}
import { createMuseBridge } from './muse-bridge.mjs'
import { classifyMacChromeJxaError, createChromeOpenCliBrowser } from './chrome-opencli-browser.mjs'
import { createMcpHandler } from './mcp-server.mjs'
import { resolvePaths } from './paths.mjs'

// A stand-in for the browser's DevTools socket: answers every Runtime.evaluate
// by running the expression in this process with a fake `document`/`location`.
function installFakeWebSocket(handler) {
  const Orig = globalThis.WebSocket
  const sockets = []
  class FakeWS {
    constructor(url) {
      this.url = url
      this.readyState = 0
      sockets.push(this)
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.()
      }, 1)
    }
    send(raw) {
      const msg = JSON.parse(raw)
      Promise.resolve(handler(msg)).then((result) => this.onmessage?.({ data: JSON.stringify({ id: msg.id, result }) }))
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }
  globalThis.WebSocket = FakeWS
  return { sockets, restore: () => (globalThis.WebSocket = Orig) }
}

test('CdpSession reuses one socket for many calls and reconnects after a close', async () => {
  const fake = installFakeWebSocket((msg) => ({ echo: msg.params.expression }))
  try {
    const s = new CdpSession('ws://fake/devtools/page/1', { idleCloseMs: 0 })
    for (let i = 0; i < 25; i++) {
      const r = await s.call('Runtime.evaluate', { expression: `e${i}` })
      assert.equal(r.echo, `e${i}`)
    }
    assert.equal(fake.sockets.length, 1, '25 calls, one WebSocket handshake')
    assert.equal(s.calls, 25)
    s.close()
    const r = await s.call('Runtime.evaluate', { expression: 'again' })
    assert.equal(r.echo, 'again')
    assert.equal(fake.sockets.length, 2, 'one reconnect after an explicit close')
  } finally {
    fake.restore()
  }
})

// Fake page runner that models the pieces of the in-page scripts the bridge
// relies on, without a browser. It interprets the scripts by looking at
// which helper the generated code calls (snapshot / send / wait).
function fakeRunner({ replyText = 'Muse 收到', replyDelayMs = 60 } = {}) {
  const state = { evaluates: 0, sendAt: 0, pathname: '/', sessions: [{ session_id: 'primary-session', title: 'Main chat', is_primary: true, updated_at: 1, created_at: 1 }], msgs: [{ id: 'a0', role: 'assistant', content: 'old reply', createdAt: 'x' }], token: 't1' }
  return {
    state,
    async ensureConnectedPage() {
      return { port: 0, mode: 'headless', wsUrl: '', url: 'https://muse.ai/', targetId: 't' }
    },
    async evaluate(js) {
      state.evaluates++
      const page = { port: 0, mode: 'headless', url: 'https://muse.ai' + state.pathname, targetId: 't' }
      if (js.includes('const before = new Set(')) {
        // waitReplyScript: reply appears after replyDelayMs, then is stable.
        const elapsed = Date.now() - state.sendAt
        if (elapsed < replyDelayMs) {
          await new Promise((r) => setTimeout(r, replyDelayMs - elapsed + 5))
        }
        state.msgs.push({ id: 'a1', role: 'assistant', content: replyText, createdAt: 'y' })
        return { value: { done: true, text: replyText, sessionId: 'primary-session', isPrimary: true, message: { id: 'a1', role: 'assistant', content: replyText } }, page }
      }
      if (js.includes('beforeAssistantIds')) {
        state.sendAt = Date.now()
        state.msgs.push({ id: 'u1', role: 'user', content: 'hi', createdAt: 'y' })
        return { value: { ok: true, method: 'button', url: page.url, beforeAssistantIds: ['a0'], beforeLastDomId: '' }, page }
      }
      if (js.includes('location.assign')) return { value: { already: true }, page }
      if (js.includes('hatch-chat-compose')) return { value: { clicked: true }, page }
      // snapshotScript
      const o = JSON.parse(js.match(/const o = (\{"sessions".*?\});/)[1])
      const base = { isLoggedIn: true, url: page.url, activePath: state.pathname, hasStopButton: false, token: state.token }
      if (o.token && o.token === state.token) return { value: { ...base, unchanged: true }, page }
      base.sessionUpdatedAt = 1
      base.hasTranscript = true
      base.transcriptCachedAtMs = 2
      if (o.sessions) base.sessions = state.sessions
      if (o.tail > 0) {
        let list = state.msgs
        if (o.afterId) {
          const i = list.findIndex((m) => m.id === o.afterId)
          if (i >= 0) list = list.slice(i + 1)
        }
        base.rawMessages = list.slice(-o.tail)
        base.domMedia = {}
      }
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

test('sendMessage waits inside the page: a reply costs a handful of evaluates, not one per poll', async () => {
  const runner = fakeRunner({ replyDelayMs: 120 })
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 500 })
  const progress = []
  const res = await bridge.sendMessage({ isPrimary: true, text: '你好', onProgress: (p) => progress.push(p) })
  assert.equal(res.ok, true)
  assert.equal(res.reply, 'Muse 收到')
  assert.ok(runner.state.evaluates <= 4, `expected <= 4 evaluates, got ${runner.state.evaluates}`)
  assert.ok(progress.some((p) => p.isStreaming === false))
  const n = runner.state.evaluates
  const lean = await bridge.sendMessage({ isPrimary: true, text: '再来', includeMessages: false })
  assert.equal(lean.ok, true)
  assert.equal(runner.state.evaluates - n, 3, 'nav probe + send + wait, no final transcript read')
})

test('syncSnapshot returns unchanged for a matching token; readHistory supports afterId and limit', async () => {
  const runner = fakeRunner()
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const first = await bridge.syncSnapshot({ isPrimary: true })
  assert.equal(first.connected, true)
  assert.equal(first.unchanged, undefined)
  assert.equal(first.token, 't1')
  assert.equal(first.messages.length, 1)
  const second = await bridge.syncSnapshot({ isPrimary: true, token: first.token })
  assert.equal(second.unchanged, true)
  assert.equal(second.sessions, undefined)
  runner.state.token = 't2'
  const third = await bridge.syncSnapshot({ isPrimary: true, token: first.token })
  assert.equal(third.unchanged, undefined)
  assert.equal(third.token, 't2')

  runner.state.msgs.push({ id: 'u9', role: 'user', content: 'q', createdAt: 'z' }, { id: 'a9', role: 'assistant', content: 'r', createdAt: 'z' })
  const inc = await bridge.readHistory({ sessionId: 'primary-session', isPrimary: true, afterId: 'a0', limit: 10 })
  assert.deepEqual(inc.messages.map((m) => m.id), ['u9', 'a9'])
  const lim = await bridge.readHistory({ sessionId: 'primary-session', isPrimary: true, limit: 1 })
  assert.deepEqual(lim.messages.map((m) => m.id), ['a9'])
})

test('MCP tools are compact by default (no snippets, no constant fields) and verbose on request', async () => {
  const runner = fakeRunner()
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const handle = createMcpHandler(bridge)
  const parse = (r) => JSON.parse(r.content[0].text)
  const list = parse(await handle('muse_list_chats', { limit: 10 }))
  assert.equal(list.count, 1)
  assert.deepEqual(list.chats[0], { id: 'primary-session', title: 'Main chat', main: true, updatedAt: 1 })
  assert.ok(!list.sessions)
  const listV = parse(await handle('muse_list_chats', { limit: 10, verbose: true }))
  assert.equal(listV.sessions[0].canSendMessages, true)
  const read = parse(await handle('muse_read_chat', { limit: 5, maxChars: 3 }))
  assert.equal(read.sessionId, 'primary-session')
  assert.equal(read.lastId, 'a0')
  assert.equal(read.messages[0].text, 'old…[+6 chars]')
  assert.ok(!('createdAt' in read.messages[0]))
  const ask = parse(await handle('muse_ask', { message: 'hi' }))
  assert.deepEqual(Object.keys(ask).sort(), ['reply', 'sessionId'])
  assert.equal(ask.reply, 'Muse 收到')
  const st = parse(await handle('muse_status', {}))
  assert.deepEqual(st, { connected: true, engine: 'headless' })
})

test('paths: data dir, downloads and media cache follow MUSE_BROWSER_DATA_DIR / MUSE_DOWNLOAD_DIR', () => {
  const prevData = process.env.MUSE_BROWSER_DATA_DIR
  const prevDl = process.env.MUSE_DOWNLOAD_DIR
  try {
    process.env.MUSE_BROWSER_DATA_DIR = '/Volumes/ext/muse-data'
    process.env.MUSE_DOWNLOAD_DIR = '/Volumes/ext/dl'
    const p = resolvePaths()
    assert.equal(p.dataDir, '/Volumes/ext/muse-data')
    // join(): the separators are the platform's own (a Windows build spells
    // the same volume with backslashes).
    assert.equal(p.chromeProfileDir, join('/Volumes/ext/muse-data', 'chrome-profile'))
    assert.equal(p.mediaCacheDir, join('/Volumes/ext/muse-data', 'media-cache'))
    assert.equal(p.tmpDir, join('/Volumes/ext/muse-data', 'tmp'))
    assert.equal(p.downloadDir, '/Volumes/ext/dl')
    assert.ok(!p.mediaCacheDir.startsWith('/var/') && !p.mediaCacheDir.startsWith('/tmp'))
  } finally {
    if (prevData === undefined) delete process.env.MUSE_BROWSER_DATA_DIR
    else process.env.MUSE_BROWSER_DATA_DIR = prevData
    if (prevDl === undefined) delete process.env.MUSE_DOWNLOAD_DIR
    else process.env.MUSE_DOWNLOAD_DIR = prevDl
  }
})

test('headless engine: idle reap never fires while a call is in flight, and attaches to a running engine without spawning', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-reap-'))
  let closedBrowser = false
  const fake = installFakeWebSocket(async (msg) => {
    if (msg.method === 'Browser.close') {
      closedBrowser = true
      return {}
    }
    if (msg.params?.expression === 'slow') {
      await new Promise((r) => setTimeout(r, 400))
      return { result: { value: 'slow-done' } }
    }
    return { result: { value: 'ok' } }
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/json/list')) return { ok: true, json: async () => [{ type: 'page', id: 'T1', url: 'https://muse.ai/', webSocketDebuggerUrl: 'ws://fake/page/T1' }] }
    if (u.endsWith('/json/version')) return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/devtools/browser/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) }
    return { ok: false }
  }
  try {
    mkdirSync(dir, { recursive: true })
    // The record names the DevTools instance it belongs to; the engine on the port must match it to be attached to.
    writeFileSync(join(dir, 'engine.json'), JSON.stringify({ pid: 0, port: 1, mode: 'headless', browserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }))
    const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 300, cdpIdleCloseMs: 0 })
    const r1 = await hb.evaluate('fast')
    assert.equal(r1.value, 'ok')
    assert.equal(hb.stats().spawnedHere, false, 'attached to the existing engine')
    const slow = await hb.evaluate('slow', 5000)
    assert.equal(slow.value, 'slow-done')
    assert.equal(closedBrowser, false, 'a 400 ms call outlives the 300 ms idle window without being reaped')
    assert.equal(fake.sockets.length, 1)
    // Make the shared clock look idle too, then wait for the reap.
    const old = new Date(Date.now() - 10000)
    utimesSync(join(dir, 'engine.json'), old, old)
    await new Promise((r) => setTimeout(r, 900))
    assert.equal(closedBrowser, true, 'reaped after the idle window')
    assert.equal(hb.stats().hasPage, false)
  } finally {
    fake.restore()
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Silent-engine choice: standard browser by default; chrome-headless-shell only
// on request, with a remembered fallback when it cannot be used.
// ---------------------------------------------------------------------------
import { findPlaywrightHeadlessShell, isHeadlessShellBinary } from './headless-browser.mjs'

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

function makeFakePlaywright(root, versions = ['1208', '1300']) {
  const exe = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  const bins = {}
  for (const v of versions) {
    const dir = join(root, `chromium_headless_shell-${v}`, 'chrome-headless-shell-mac-arm64')
    mkdirSync(dir, { recursive: true })
    bins[v] = join(dir, exe)
    writeFileSync(bins[v], '#!/bin/sh\nexit 0\n')
  }
  return bins
}

test('findPlaywrightHeadlessShell picks the newest shell build and tolerates a missing cache', () => {
  const root = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-pw-'))
  try {
    assert.equal(findPlaywrightHeadlessShell(join(root, 'nope')), null)
    const bins = makeFakePlaywright(root)
    assert.equal(findPlaywrightHeadlessShell(root), bins['1300'])
    assert.equal(isHeadlessShellBinary(bins['1300']), true)
    assert.equal(isHeadlessShellBinary('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('silent engine defaults to the standard browser and never logs about the shell', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-engine-'))
  const logs = []
  try {
    await withEnv({ MUSE_PREFER_HEADLESS_SHELL: undefined, MUSE_CHROME_BIN: undefined, CHROME_BIN: undefined }, async () => {
      const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: (m) => logs.push(m) })
      const choice = await hb.pickHeadlessEngine()
      assert.equal(choice.kind, 'chrome')
      assert.equal(choice.reason, 'default')
      assert.equal(hb.paths.shellProfileDir, hb.paths.profileDir + '-shell')
      const info = await hb.engineInfo()
      assert.equal(info.preferShell, false)
      assert.equal(info.fallbackReason, null)
    })
    assert.deepEqual(logs, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MUSE_PREFER_HEADLESS_SHELL=1 without a shell install falls back to the standard engine with one clear log line', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-engine-'))
  const pw = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-pw-'))
  const logs = []
  try {
    await withEnv({ MUSE_PREFER_HEADLESS_SHELL: '1', PLAYWRIGHT_BROWSERS_PATH: pw, MUSE_CHROME_BIN: undefined, CHROME_BIN: undefined }, async () => {
      const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: (m) => logs.push(m) })
      const a = await hb.pickHeadlessEngine()
      const b = await hb.pickHeadlessEngine()
      assert.equal(a.kind, 'chrome')
      assert.equal(a.reason, 'shell-missing')
      assert.equal(b.reason, 'shell-missing')
      assert.equal(logs.length, 1, 'the notice is printed once per process, not per call')
      assert.match(logs[0], /chrome-headless-shell/)
      assert.match(logs[0], /标准引擎/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(pw, { recursive: true, force: true })
  }
})

test('MUSE_PREFER_HEADLESS_SHELL=1 uses the shell when installed, and a remembered fallback overrides it until cleared', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-engine-'))
  const pw = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-pw-'))
  const logs = []
  try {
    const bins = makeFakePlaywright(pw, ['1250'])
    await withEnv({ MUSE_PREFER_HEADLESS_SHELL: '1', PLAYWRIGHT_BROWSERS_PATH: pw, MUSE_CHROME_BIN: undefined, CHROME_BIN: undefined }, async () => {
      const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: (m) => logs.push(m) })
      const shell = await hb.pickHeadlessEngine()
      assert.equal(shell.kind, 'shell')
      assert.equal(shell.bin, bins['1250'])
      assert.equal(logs.length, 0)

      await hb.markShellFallback('登录态交接后 muse.ai 仍未登录')
      assert.equal(logs.length, 1)
      assert.match(logs[0], /回退到标准引擎/)
      const remembered = JSON.parse(readFileSync(hb.paths.engineChoiceFile, 'utf8'))
      assert.equal(remembered.engine, 'chrome')
      const after = await hb.pickHeadlessEngine()
      assert.equal(after.kind, 'chrome')
      assert.equal(after.reason, 'fallback-remembered')
      assert.equal(logs.length, 2, 'the remembered fallback is announced once')
      await hb.pickHeadlessEngine()
      assert.equal(logs.length, 2)
      const info = await hb.engineInfo()
      assert.equal(info.preferShell, true)
      assert.equal(info.engine, 'chrome')
      assert.equal(info.fallbackReason, '登录态交接后 muse.ai 仍未登录')

      await hb.clearShellFallback()
      assert.equal(existsSync(hb.paths.engineChoiceFile), false)
      assert.equal((await hb.pickHeadlessEngine()).kind, 'shell')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(pw, { recursive: true, force: true })
  }
})

test('an explicit MUSE_CHROME_BIN wins over the shell preference and is never subject to fallback', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-engine-'))
  const pw = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-pw-'))
  try {
    makeFakePlaywright(pw, ['1250'])
    const custom = join(dir, 'my-chromium')
    writeFileSync(custom, '#!/bin/sh\nexit 0\n')
    await withEnv({ MUSE_PREFER_HEADLESS_SHELL: '1', PLAYWRIGHT_BROWSERS_PATH: pw, MUSE_CHROME_BIN: custom }, async () => {
      const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: () => {} })
      await hb.markShellFallback('x')
      const choice = await hb.pickHeadlessEngine()
      assert.equal(choice.bin, custom)
      assert.equal(choice.reason, 'MUSE_CHROME_BIN')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(pw, { recursive: true, force: true })
  }
})

test('muse_status reports the silent engine only when the shell was requested', async () => {
  const base = { connected: true, needsLogin: false, enginePref: 'auto', activeEngine: 'headless', error: null }
  const call = async (info) => {
    const handle = createMcpHandler({ checkStatus: async () => base, engineInfo: async () => info })
    const r = await handle('muse_status', {})
    return JSON.parse(r.content[0].text)
  }
  const quiet = await call({ preferShell: false, engine: 'chrome', fallbackReason: null })
  assert.deepEqual(quiet, { connected: true, engine: 'headless' })
  const shell = await call({ preferShell: true, engine: 'shell', fallbackReason: null })
  assert.equal(shell.silentEngine, 'headless-shell')
  assert.equal(shell.shellFallback, undefined)
  const fb = await call({ preferShell: true, engine: 'chrome', fallbackReason: 'shell-missing' })
  assert.equal(fb.silentEngine, 'chrome')
  assert.equal(fb.shellFallback, 'shell-missing')
})

// ---------------------------------------------------------------------------
// Login window diagnostics and the proxy option.
// ---------------------------------------------------------------------------
import { classifyLoginPage } from './headless-browser.mjs'
import { resolveProxyServer } from './paths.mjs'

test('classifyLoginPage tells a browser error page and a Meta redirect loop from a healthy login page', () => {
  assert.equal(classifyLoginPage({ href: 'https://muse.ai/', title: 'Muse', errCode: '', loggedIn: false }), null)
  assert.equal(classifyLoginPage({ href: 'https://auth.muse.ai/aymh/?origin=https%3A%2F%2Fmuse.ai', title: 'auth.muse.ai', errCode: '' }), null)
  const closed = classifyLoginPage({ href: 'https://auth.muse.ai/aymh/?origin=x', title: 'auth.muse.ai', errCode: 'ERR_CONNECTION_CLOSED' })
  assert.match(closed, /auth\.muse\.ai/)
  assert.match(closed, /ERR_CONNECTION_CLOSED/)
  assert.match(closed, /proxyServer/)
  const errPage = classifyLoginPage({ href: 'chrome-error://chromewebdata/', title: '无法访问此网站', errCode: '' })
  assert.match(errPage, /打不开/)
  const loop = classifyLoginPage({ href: 'https://auth.meta.com/aymh/redirect-cycle/?t=6&rcs=abc', title: 'auth.meta.com', errCode: '' })
  assert.match(loop, /重定向循环/)
  assert.match(loop, /auth\.meta\.com/)
  assert.equal(classifyLoginPage(null), null)
})

test('MUSE_PROXY_SERVER reaches the browser command line as --proxy-server', async () => {
  await withEnv({ MUSE_PROXY_SERVER: 'http://127.0.0.1:7897' }, async () => {
    assert.equal(resolveProxyServer(), 'http://127.0.0.1:7897')
    assert.equal(resolvePaths().proxyServer, 'http://127.0.0.1:7897')
  })
  await withEnv({ MUSE_PROXY_SERVER: undefined }, async () => {
    assert.equal(typeof resolveProxyServer(), 'string')
  })
})

// ---------------------------------------------------------------------------
// 0.7.2: muse.ai in Chinese. The page helpers run against a fake DOM; the
// same source is what the page scripts embed.
// ---------------------------------------------------------------------------
import { findComposer, findSendButton, hasStopDom, isLoggedInDom, isMainChatLabel, isOriginUrl, pickSendButton, PAGE_DOM_SOURCE } from './page-dom.mjs'
import { describeNoComposer } from './muse-bridge.mjs'
import { browserLanguageArgs, coldStartReadyMsFrom } from './headless-browser.mjs'
import { isDirectRun } from './mcp-server.mjs'
import { pathToFileURL } from 'node:url'

// A tiny DOM: elements with attributes, a parent chain, and querySelector(All)
// for the selector shapes page-dom.mjs uses: tag, [attr="v"], [attr*="v" i].
function fakeEl(tag, attrs = {}, { children = [], disabled = false, readOnly = false, visible = true } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs,
    disabled,
    readOnly,
    parentElement: null,
    children,
    clicked: 0,
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    getClientRects: () => (visible ? [{}] : []),
    click() {
      el.clicked++
    },
    closest(sel) {
      for (let e = el; e; e = e.parentElement) if (matches(e, sel)) return e
      return null
    },
    querySelectorAll: (sel) => descendants(el).filter((e) => matches(e, sel)),
    querySelector: (sel) => descendants(el).find((e) => matches(e, sel)) || null,
  }
  for (const c of children) c.parentElement = el
  return el
}
function descendants(root) {
  const out = []
  for (const c of root.children) out.push(c, ...descendants(c))
  return out
}
function matches(el, selector) {
  return selector.split(',').some((part) => {
    const m = part.trim().match(/^([a-z]+)?(?:\[([\w-]+)(?:(\*?=)"([^"]*)"(\s+i)?)?\])?$/)
    if (!m) throw new Error(`fake DOM cannot parse ${part}`)
    const [, tag, attr, op, val, ci] = m
    if (tag && el.tagName !== tag.toUpperCase()) return false
    if (!attr) return true
    const have = el.getAttribute(attr)
    if (have == null) return false
    if (!op) return true
    const a = ci ? have.toLowerCase() : have
    const b = ci ? val.toLowerCase() : val
    return op === '=' ? a === b : a.includes(b)
  })
}
function fakeDoc(children) {
  return fakeEl('html', {}, { children })
}
const rail = () => fakeEl('div', { 'data-testid': 'hatch-dock-rail' })
// The composer as muse.ai renders it in Chinese: no <form>, the buttons three
// levels up, only attach + voice until text is typed.
function zhComposer({ withSend = false } = {}) {
  const ta = fakeEl('textarea', { placeholder: '消息', 'aria-label': '消息' })
  const buttons = [fakeEl('button', { 'aria-label': '附加文件' }), fakeEl('button', { 'aria-label': '语音输入一条消息' })]
  if (withSend) buttons.push(fakeEl('button', { 'aria-label': '发送' }))
  const box = fakeEl('div', {}, { children: [fakeEl('div', {}, { children: [fakeEl('div', {}, { children: [ta] })] }), ...buttons] })
  return { ta, buttons, box }
}

test('composer is found in the Chinese UI (消息) and the English UI (Message)', () => {
  const zh = zhComposer()
  const docZh = fakeDoc([rail(), zh.box])
  assert.equal(findComposer(docZh), zh.ta)
  assert.equal(isLoggedInDom(docZh), true)
  const en = fakeEl('textarea', { placeholder: 'Message' })
  assert.equal(findComposer(fakeDoc([en])), en)
  const enAria = fakeEl('textarea', { 'aria-label': 'Message' })
  assert.equal(findComposer(fakeDoc([enAria])), enAria)
  assert.equal(isLoggedInDom(fakeDoc([en])), true)
})

test('composer fallback: the one visible enabled textarea, only on a signed-in page', () => {
  const other = fakeEl('textarea', { placeholder: 'Nachricht' })
  const otherBox = fakeEl('div', {}, { children: [fakeEl('div', {}, { children: [other] }), fakeEl('button', { 'aria-label': 'Datei anhängen (attach)' })] })
  assert.equal(findComposer(fakeDoc([rail(), otherBox])), other, 'unknown wording, signed in, composer controls nearby: structural fallback')
  assert.equal(findComposer(fakeDoc([fakeEl('textarea', { placeholder: 'Nachricht' })])), null, 'no rail: no guess')
  assert.equal(findComposer(fakeDoc([rail(), fakeEl('textarea', {}), fakeEl('textarea', {})])), null, 'two candidates: no guess')
  const hidden = fakeEl('textarea', {}, { visible: false })
  const off = fakeEl('textarea', {}, { disabled: true })
  const live = fakeEl('textarea', {})
  const liveBox = fakeEl('div', {}, { children: [live, fakeEl('button', { 'aria-label': 'Voice' })] })
  assert.equal(findComposer(fakeDoc([rail(), hidden, off, liveBox])), live, 'hidden and disabled ones do not count')
  assert.equal(findComposer(fakeDoc([rail()])), null, 'no textarea at all')
  assert.equal(isLoggedInDom(fakeDoc([rail()])), true)
  assert.equal(isLoggedInDom(fakeDoc([fakeEl('div', {})])), false)
})

test('send button: 发送 / Send / submit only; attach and voice are never pressed', () => {
  const only = zhComposer()
  assert.equal(pickSendButton(only.buttons), null)
  assert.equal(findSendButton(only.ta), null, 'only 附加文件 + 语音输入: no button, the caller presses Enter')
  assert.equal(only.buttons.reduce((n, b) => n + b.clicked, 0), 0)

  const zh = zhComposer({ withSend: true })
  assert.equal(findSendButton(zh.ta).getAttribute('aria-label'), '发送')
  const send = fakeEl('button', { 'aria-label': 'Send message' })
  assert.equal(pickSendButton([fakeEl('button', { 'aria-label': 'Attach' }), send]), send)
  const disabledSend = fakeEl('button', { 'aria-label': '发送' }, { disabled: true })
  assert.equal(pickSendButton([disabledSend]), null)
  const submitAttach = fakeEl('button', { type: 'submit', 'aria-label': '附加文件' })
  assert.equal(pickSendButton([submitAttach]), null, 'a submit button labelled attach is not send')
  const submit = fakeEl('button', { type: 'submit' })
  assert.equal(pickSendButton([fakeEl('button', { 'aria-label': 'Voice' }), submit]), submit)
  // Inside a <form>, the form's own buttons are used first.
  const ta = fakeEl('textarea', { placeholder: 'Message' })
  const formSend = fakeEl('button', { 'aria-label': 'Send' })
  fakeEl('form', {}, { children: [ta, formSend] })
  assert.equal(findSendButton(ta), formSend)
})

test('stop button is recognised as generating in both languages; main chat row by either name', () => {
  assert.equal(hasStopDom(fakeDoc([fakeEl('button', { 'aria-label': '停止生成' })])), true)
  assert.equal(hasStopDom(fakeDoc([fakeEl('button', { 'aria-label': 'Stop generating' })])), true)
  assert.equal(hasStopDom(fakeDoc([fakeEl('button', { 'aria-label': '发送' })])), false)
  assert.equal(isMainChatLabel('主聊天'), true)
  assert.equal(isMainChatLabel(' Main chat\n'), true)
  assert.equal(isMainChatLabel('金融跟踪与X账号对接'), false)
})

test('the embedded page source is self-contained and behaves like the module', () => {
  assert.ok(!/`|\$\{/.test(PAGE_DOM_SOURCE), 'no backticks or ${} (it is pasted into template strings)')
  const run = new Function('document', `${PAGE_DOM_SOURCE}\nreturn { loggedIn: isLoggedInDom(document), composer: findComposer(document), stop: hasStopDom(document) };`)
  const zh = zhComposer()
  const out = run(fakeDoc([rail(), zh.box, fakeEl('button', { 'aria-label': '停止' })]))
  assert.equal(out.loggedIn, true)
  assert.equal(out.composer, zh.ta)
  assert.equal(out.stop, true)
})

test('NO_TEXTAREA on a signed-in page says so instead of asking to log in', async () => {
  const signedIn = describeNoComposer({ isLoggedIn: true, lang: 'zh-CN', path: '/thread/abc' })
  assert.match(signedIn, /已登录/)
  assert.match(signedIn, /zh-CN/)
  assert.match(signedIn, /\/thread\/abc/)
  assert.ok(!/请先登录|请确认当前引擎已登录/.test(signedIn))
  assert.match(describeNoComposer({ isLoggedIn: false }), /没有登录/)

  const runner = fakeRunner()
  const orig = runner.evaluate
  runner.evaluate = async (js) => {
    if (js.includes('beforeAssistantIds')) return { value: { ok: false, error: 'NO_TEXTAREA', url: 'https://muse.ai/thread/abc', path: '/thread/abc', lang: 'zh-CN', isLoggedIn: true }, page: {} }
    return orig(js)
  }
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const res = await bridge.sendMessage({ sessionId: 'abc', text: 'hi' })
  assert.equal(res.ok, false)
  assert.match(res.error, /页面已登录/)
})

test('the send script finds the Chinese composer and never clicks attach or voice', async () => {
  // Runs the real generated send script against the fake DOM.
  let script = ''
  const runner = fakeRunner()
  const orig = runner.evaluate
  runner.evaluate = async (js) => {
    if (js.includes('beforeAssistantIds') && !js.includes('const before = new Set(')) {
      script = js
      return { value: { ok: false, error: 'STOP_HERE' }, page: {} }
    }
    return orig(js)
  }
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  await bridge.sendMessage({ sessionId: 'abc', text: '这是插件发送测试' })
  assert.ok(script, 'send script captured')
  const zh = zhComposer()
  const keys = []
  zh.ta.focus = () => {}
  zh.ta.dispatchEvent = (ev) => keys.push(ev.key || ev.type)
  const doc = fakeDoc([rail(), zh.box])
  doc.documentElement = { lang: 'zh-CN' }
  const g = {
    document: doc,
    location: { href: 'https://muse.ai/thread/abc', pathname: '/thread/abc', origin: 'https://muse.ai' },
    navigator: { language: 'zh-CN' },
    indexedDB: { open: () => { const r = {}; setTimeout(() => r.onerror?.()); return r } },
    window: { HTMLTextAreaElement: { prototype: {} } },
    Event: class { constructor(type) { this.type = type } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; this.key = init.key } },
  }
  const fn = new Function(...Object.keys(g), `return ${script}`)
  const out = await fn(...Object.values(g))
  assert.equal(out.ok, true)
  assert.equal(out.method, 'enter', 'no send button yet: Enter, not a guessed button')
  assert.equal(zh.ta.value, '这是插件发送测试')
  assert.deepEqual(keys, ['input', 'Enter'])
  assert.equal(zh.buttons.reduce((n, b) => n + b.clicked, 0), 0)

  const noBox = fakeDoc([rail()])
  noBox.documentElement = { lang: 'zh-CN' }
  const miss = await new Function(...Object.keys(g), `return ${script}`)(...Object.values({ ...g, document: noBox }))
  assert.equal(miss.error, 'NO_TEXTAREA')
  assert.equal(miss.isLoggedIn, true)
  assert.equal(miss.lang, 'zh-CN')

  // The send button appears only after typing (as on the live page); an
  // unrelated form with a submit button sits next to the composer.
  const late = zhComposer()
  const save = fakeEl('button', { type: 'submit', 'aria-label': '保存' })
  const side = fakeEl('form', {}, { children: [fakeEl('input', {}), save] })
  late.ta.focus = () => {}
  late.ta.dispatchEvent = (ev) => {
    if (ev.type === 'input' && !late.box.children.some((c) => c.getAttribute('aria-label') === '发送')) {
      const send = fakeEl('button', { 'aria-label': '发送' })
      send.parentElement = late.box
      late.box.children.push(send)
    }
  }
  const lateDoc = fakeDoc([rail(), late.box, side])
  lateDoc.documentElement = { lang: 'zh-CN' }
  const sent = await new Function(...Object.keys(g), `return ${script}`)(...Object.values({ ...g, document: lateDoc }))
  assert.equal(sent.method, 'button')
  const sendBtn = late.box.children.find((c) => c.getAttribute('aria-label') === '发送')
  assert.equal(sendBtn.clicked, 1)
  assert.equal(save.clicked, 0)
  assert.equal(late.buttons.reduce((n, b) => n + b.clicked, 0), 0)

  // Wrong site or wrong chat: nothing is typed.
  const z2 = zhComposer()
  z2.ta.focus = () => {}
  z2.ta.dispatchEvent = () => {}
  const d2 = fakeDoc([rail(), z2.box])
  d2.documentElement = { lang: 'zh-CN' }
  const evil = await new Function(...Object.keys(g), `return ${script}`)(...Object.values({ ...g, document: d2, location: { href: 'https://muse.ai.example.com/thread/abc', pathname: '/thread/abc', origin: 'https://muse.ai.example.com' } }))
  assert.equal(evil.error, 'WRONG_ORIGIN')
  const other = await new Function(...Object.keys(g), `return ${script}`)(...Object.values({ ...g, document: d2, location: { href: 'https://muse.ai/thread/zzz', pathname: '/thread/zzz', origin: 'https://muse.ai' } }))
  assert.equal(other.error, 'WRONG_PATH')
  assert.equal(z2.ta.value, undefined, 'nothing typed on the wrong page')
})

test('composer and send button are not confused with hidden boxes, feedback boxes or other forms', () => {
  const hiddenZh = fakeEl('textarea', { placeholder: '消息' }, { visible: false })
  const zh = zhComposer()
  assert.equal(findComposer(fakeDoc([rail(), hiddenZh, zh.box])), zh.ta, 'a hidden 消息 box is skipped')
  const feedback = fakeEl('textarea', { placeholder: '反馈' })
  const fbBox = fakeEl('div', {}, { children: [feedback, fakeEl('button', { 'aria-label': '提交反馈' })] })
  assert.equal(findComposer(fakeDoc([rail(), fbBox])), null, 'a lone textarea without composer controls is not the composer')
  // No form around the composer; a neighbouring form's submit is never used.
  const c = zhComposer()
  const save = fakeEl('button', { type: 'submit', 'aria-label': '保存' })
  fakeEl('div', {}, { children: [c.box, fakeEl('form', {}, { children: [save] })] })
  assert.equal(findSendButton(c.ta), null)
  // Inside its own form, a form without a send button yields nothing beyond it.
  const ta = fakeEl('textarea', { placeholder: 'Message' })
  const outside = fakeEl('button', { 'aria-label': 'Send feedback' })
  fakeEl('div', {}, { children: [fakeEl('form', {}, { children: [ta, fakeEl('button', { 'aria-label': 'Attach' })] }), outside] })
  assert.equal(findSendButton(ta), null)
  assert.equal(isOriginUrl('https://muse.ai/thread/x', 'https://muse.ai'), true)
  assert.equal(isOriginUrl('https://muse.ai.example.com/', 'https://muse.ai'), false)
  assert.equal(isOriginUrl('not a url', 'https://muse.ai'), false)
  assert.equal(coldStartReadyMsFrom(Infinity), 12000)
  assert.equal(coldStartReadyMsFrom('0'), 0)
  assert.equal(coldStartReadyMsFrom(-5), 12000)
  assert.equal(coldStartReadyMsFrom(1e9), 60000)
  assert.equal(coldStartReadyMsFrom(undefined), 12000)
})

test('browsers are started with a pinned UI language unless MUSE_BROWSER_LANG=system', () => {
  assert.deepEqual(browserLanguageArgs({}), ['--lang=en-US', '--accept-lang=en-US,en'])
  assert.deepEqual(browserLanguageArgs({ MUSE_BROWSER_LANG: 'system' }), [])
  assert.deepEqual(browserLanguageArgs({ MUSE_BROWSER_LANG: 'zh-CN' }), ['--lang=zh-CN', '--accept-lang=zh-CN,zh'])
  assert.deepEqual(browserLanguageArgs({ MUSE_BROWSER_LANG: 'en --evil' }), [], 'anything that is not a locale is ignored')
})

test('mcp-server direct-run check works for an install path with spaces', () => {
  const file = '/Users/x/Library/Application Support/orca/plugins/woyun520.muse-browser/src/mcp-server.mjs'
  const url = pathToFileURL(file).href
  assert.ok(url.includes('%20'), 'the module URL encodes the space')
  assert.equal(isDirectRun(file, url), true)
  assert.equal(isDirectRun('/Users/x/other.mjs', url), false)
  assert.equal(isDirectRun(undefined, url), false)
  assert.equal(isDirectRun('', url), false)
})

test('cold start of a previously logged-in engine waits for the signed-in UI before the first call', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-cold-'))
  let checks = 0
  const spawned = []
  const fake = installFakeWebSocket(async (msg) => {
    const expr = String(msg.params?.expression || '')
    if (expr.includes('isLoggedInDom(document)')) {
      checks++
      return { result: { value: checks >= 2 } }
    }
    return { result: { value: 'ok' } }
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (!spawned.length) return { ok: false }
    if (u.endsWith('/json/list')) return { ok: true, json: async () => [{ type: 'page', id: 'T1', url: 'https://muse.ai/', webSocketDebuggerUrl: 'ws://fake/page/T1' }] }
    if (u.endsWith('/json/version')) return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/devtools/browser/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) }
    return { ok: false }
  }
  const fakeSpawn = (bin, args) => {
    spawned.push(args)
    return { pid: 0, on() {}, unref() {}, kill() {} }
  }
  try {
    writeFileSync(join(dir, 'headless-ready.json'), JSON.stringify({ loggedIn: true }))
    await withEnv({ MUSE_CHROME_BIN: fakeChromeBin(), MUSE_BROWSER_LANG: undefined }, async () => {
      const hb = createHeadlessBrowser({ dataDir: dir, idleReapMs: 0, cdpIdleCloseMs: 0, coldStartReadyMs: 5000, spawn: fakeSpawn, log: () => {} })
      const r = await hb.evaluate('x')
      assert.equal(r.value, 'ok')
    })
    assert.equal(spawned.length, 1)
    assert.ok(spawned[0].includes('--accept-lang=en-US,en'), 'language pinned on the command line')
    assert.ok(spawned[0].includes('--headless=new'))
    assert.ok(checks >= 2, `waited for the signed-in UI (${checks} checks)`)
  } finally {
    fake.restore()
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second caller attaching during a cold start waits too; a reused port after spawn is never driven', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-cold2-'))
  const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let checks = 0
  let versionId = ID
  const fake = installFakeWebSocket(async (msg) => {
    if (String(msg.params?.expression || '').includes('isLoggedInDom(document)')) {
      checks++
      return { result: { value: checks >= 2 } }
    }
    return { result: { value: 'ok' } }
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/json/list')) return { ok: true, json: async () => [{ type: 'page', id: 'T1', url: 'https://muse.ai/', webSocketDebuggerUrl: 'ws://fake/page/T1' }] }
    if (u.endsWith('/json/version')) return { ok: true, json: async () => ({ webSocketDebuggerUrl: `ws://fake/devtools/browser/${versionId}` }) }
    return { ok: false }
  }
  try {
    writeFileSync(join(dir, 'headless-ready.json'), JSON.stringify({ loggedIn: true }))
    writeFileSync(join(dir, 'engine.json'), JSON.stringify({ pid: 0, port: 1, mode: 'headless', browserId: ID, updatedAt: Date.now() }))
    const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, cdpIdleCloseMs: 0, coldStartReadyMs: 5000, log: () => {} })
    assert.equal((await hb.evaluate('x')).value, 'ok')
    assert.ok(checks >= 2, `attached caller waited for the signed-in UI (${checks} checks)`)
    assert.equal(hb.stats().spawnedHere, false)

    // An old record (started long ago) is attached to without waiting.
    checks = 0
    writeFileSync(join(dir, 'engine.json'), JSON.stringify({ pid: 0, port: 1, mode: 'headless', browserId: ID, updatedAt: Date.now() - 60000 }))
    const hb2 = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, cdpIdleCloseMs: 0, coldStartReadyMs: 5000, log: () => {} })
    await hb2.evaluate('x')
    assert.equal(checks, 0)

    // Spawned engine whose port then answers as another browser: refused.
    rmSync(join(dir, 'engine.json'))
    let spawnedCount = 0
    const hb3 = createHeadlessBrowser({
      dataDir: dir,
      idleReapMs: 0,
      cdpIdleCloseMs: 0,
      coldStartReadyMs: 1500,
      log: () => {},
      spawn: () => {
        spawnedCount++
        setTimeout(() => (versionId = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 50)
        return { pid: 0, on() {}, unref() {}, kill() {} }
      },
    })
    await withEnv({ MUSE_CHROME_BIN: fakeChromeBin() }, async () => {
      await assert.rejects(() => hb3.evaluate('x'), /端口被占用|不可用/)
    })
    assert.equal(spawnedCount, 1)
  } finally {
    fake.restore()
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

// Captures the send script the bridge generates for one sendMessage call.
async function captureSendScript(args) {
  let script = ''
  const runner = fakeRunner()
  const orig = runner.evaluate
  runner.evaluate = async (js) => {
    if (js.includes('beforeAssistantIds') && !js.includes('const before = new Set(')) {
      script = js
      return { value: { ok: false, error: 'STOP_HERE' }, page: {} }
    }
    return orig(js)
  }
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const res = await bridge.sendMessage({ text: 'hi', ...args })
  return { script, res, runner }
}
function pageGlobals(doc, pathname, origin = 'https://muse.ai') {
  return {
    document: doc,
    location: { href: origin + pathname, pathname, origin },
    navigator: { language: 'zh-CN' },
    indexedDB: { open: () => { const r = {}; setTimeout(() => r.onerror?.()); return r } },
    window: { HTMLTextAreaElement: { prototype: {} } },
    Event: class { constructor(type) { this.type = type } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; this.key = init.key } },
  }
}
async function runScript(script, g) {
  return new Function(...Object.keys(g), `return ${script}`)(...Object.values(g))
}
function zhPage() {
  const c = zhComposer({ withSend: true })
  c.ta.focus = () => {}
  c.ta.dispatchEvent = () => {}
  const doc = fakeDoc([rail(), c.box])
  doc.documentElement = { lang: 'zh-CN' }
  return { c, doc }
}

test('main chat sends pass the path check even when the main chat id is given too', async () => {
  // The panel and muse_ask pass both isPrimary and the main chat's sessionId.
  const { script } = await captureSendScript({ isPrimary: true, sessionId: 'primary-session' })
  const p = zhPage()
  const out = await runScript(script, pageGlobals(p.doc, '/'))
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.method, 'button')
  const side = zhPage()
  const wrong = await runScript(script, pageGlobals(side.doc, '/thread/some-other'))
  assert.equal(wrong.error, 'WRONG_PATH', 'a thread page (even one named 主聊天) never takes a main-chat send')
  assert.equal(side.c.ta.value, undefined)
})

test('the send is dropped and the box cleared when the page changes between typing and submitting', async () => {
  const { script } = await captureSendScript({ sessionId: 'abc' })
  const p = zhPage()
  const loc = { href: 'https://muse.ai/thread/abc', pathname: '/thread/abc', origin: 'https://muse.ai' }
  p.c.ta.dispatchEvent = (ev) => {
    if (ev.type === 'input' && p.c.ta.value) loc.pathname = '/thread/elsewhere'
  }
  const out = await runScript(script, { ...pageGlobals(p.doc, '/thread/abc'), location: loc })
  assert.equal(out.error, 'PAGE_CHANGED')
  assert.equal(p.c.ta.value, 'hi', 'the chat changed: the box is not touched (it may be another chat\'s now)')
  assert.equal(p.c.buttons.reduce((n, b) => n + b.clicked, 0), 0)

  // Same chat, but the composer was re-rendered: our text is taken back out.
  const r = zhPage()
  let swapped = false
  r.c.ta.dispatchEvent = (ev) => {
    if (ev.type === 'input' && r.c.ta.value === 'hi' && !swapped) {
      swapped = true
      const fresh = fakeEl('textarea', { placeholder: '消息' })
      fresh.parentElement = r.c.box.children[0]
      r.c.box.children[0].children.push(fresh)
      r.c.box.children[0].children.shift()
    }
  }
  const out3 = await runScript(script, pageGlobals(r.doc, '/thread/abc'))
  assert.equal(out3.error, 'PAGE_CHANGED')
  assert.equal(r.c.ta.value, '', 'our text removed from the old box')

  // If the box already shows another chat's draft, it is left alone.
  const q = zhPage()
  const loc2 = { href: 'https://muse.ai/thread/abc', pathname: '/thread/abc', origin: 'https://muse.ai' }
  q.c.ta.dispatchEvent = (ev) => {
    if (ev.type === 'input' && q.c.ta.value === 'hi') {
      loc2.pathname = '/thread/elsewhere'
      q.c.ta.value = 'draft of the other chat'
    }
  }
  const out2 = await runScript(script, { ...pageGlobals(q.doc, '/thread/abc'), location: loc2 })
  assert.equal(out2.error, 'PAGE_CHANGED')
  assert.equal(q.c.ta.value, 'draft of the other chat')
  assert.equal(p.c.buttons.reduce((n, b) => n + b.clicked, 0), 0)
})

test('new chat: no compose button means no send; still on the old thread means no send', async () => {
  const runner = fakeRunner()
  const orig = runner.evaluate
  runner.evaluate = async (js) => (js.includes('hatch-chat-compose') ? { value: { clicked: false, fromPath: '/thread/old' }, page: {} } : orig(js))
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const res = await bridge.sendMessage({ newChat: true, text: 'hi' })
  assert.equal(res.ok, false)
  assert.match(res.error, /新建对话/)

  let script = ''
  const r2 = fakeRunner()
  const o2 = r2.evaluate
  r2.evaluate = async (js) => {
    if (js.includes('hatch-chat-compose')) return { value: { clicked: true, fromPath: '/thread/old', knownIds: ['b-existing'] }, page: {} }
    if (js.includes('beforeAssistantIds') && !js.includes('const before = new Set(')) {
      script = js
      return { value: { ok: false, error: 'STOP_HERE' }, page: {} }
    }
    return o2(js)
  }
  await createMuseBridge({ headlessBrowser: r2, enginePref: 'headless' }).sendMessage({ newChat: true, text: 'hi' })
  const stuck = zhPage()
  assert.equal((await runScript(script, pageGlobals(stuck.doc, '/thread/old'))).error, 'WRONG_PATH')
  const elsewhere = zhPage()
  assert.equal((await runScript(script, pageGlobals(elsewhere.doc, '/thread/b-existing'))).error, 'WRONG_PATH', 'moved to another existing chat')
  const fresh = zhPage()
  assert.equal((await runScript(script, pageGlobals(fresh.doc, '/thread/brand-new'))).ok, true, 'a thread created by new chat is fine')
  const moved = zhPage()
  assert.equal((await runScript(script, pageGlobals(moved.doc, '/'))).error, 'WRONG_PATH', 'new-chat must never send to Main chat')
})

test('a feedback box with a "send feedback" button is neither the composer nor its send button; visibility:hidden is skipped', () => {
  const fb = fakeEl('textarea', { placeholder: 'Tell us more' })
  const fbSend = fakeEl('button', { 'aria-label': 'Send feedback' })
  fakeEl('div', {}, { children: [fb, fbSend] })
  assert.equal(findComposer(fakeDoc([rail(), fb.parentElement])), null)
  assert.equal(pickSendButton([fbSend], false), null)
  const ghost = fakeEl('textarea', { placeholder: '消息' })
  ghost.ownerDocument = { defaultView: { getComputedStyle: () => ({ visibility: 'hidden', display: 'block' }) } }
  const zh = zhComposer()
  assert.equal(findComposer(fakeDoc([rail(), ghost, zh.box])), zh.ta)
})

test('attaching after a cold-start wait re-verifies the instance; a future start time never stretches the wait', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'muse-cold3-'))
  const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  let versionId = ID
  let checks = 0
  const fake = installFakeWebSocket(async (msg) => {
    if (String(msg.params?.expression || '').includes('isLoggedInDom(document)')) {
      checks++
      versionId = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee' // the port changes hands during the wait
      return { result: { value: false } }
    }
    return { result: { value: 'ok' } }
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/json/list')) return { ok: true, json: async () => [{ type: 'page', id: 'T1', url: 'https://muse.ai/', webSocketDebuggerUrl: 'ws://fake/page/T1' }] }
    if (u.endsWith('/json/version')) return { ok: true, json: async () => ({ webSocketDebuggerUrl: `ws://fake/devtools/browser/${versionId}` }) }
    return { ok: false }
  }
  try {
    writeFileSync(join(dir, 'headless-ready.json'), JSON.stringify({ loggedIn: true }))
    writeFileSync(join(dir, 'engine.json'), JSON.stringify({ pid: 0, port: 1, mode: 'headless', browserId: ID, updatedAt: Date.now() + 10 * 60 * 1000 }))
    const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, cdpIdleCloseMs: 0, coldStartReadyMs: 1500, log: () => {} })
    const t0 = Date.now()
    await withEnv({ MUSE_CHROME_BIN: process.execPath, MUSE_PREFER_HEADLESS_SHELL: undefined }, async () => {
      await assert.rejects(() => hb.evaluate('x'), /real browser/, 'the other browser is not driven; a new engine would be started instead')
    })
    assert.ok(Date.now() - t0 < 6000, `future timestamp clamped (${Date.now() - t0} ms)`)
    assert.ok(checks >= 1)
  } finally {
    fake.restore()
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('interactive cards: option widgets become choices, file presentations become attachments', async () => {
  const runner = fakeRunner()
  runner.state.msgs = [
    {
      id: 'a-opt',
      role: 'assistant',
      content: '要不要转成固定预检？\n\n[[hatch_widget:widget-1]]',
      widgets: [{ widgetId: 'widget-1', kind: 'option', displayText: '转 / 不转', data: { options: ['转成每日固定预检', '不用'] } }],
    },
    {
      id: 'a-file',
      role: 'assistant',
      content: '',
      presentations: [
        { presentationId: 'widget-f', kind: 'file', displayText: '补齐方案', data: { file: { path: 'sandbox://workspace/p/plan.md', label: '补齐方案', mime: 'text/markdown', byteLen: 1948 } } },
        { presentationId: 'widget-i', kind: 'file', data: { file: { path: 'sandbox://workspace/p/cover.png', label: '封面', mime: 'image/png', byteLen: 10 } } },
      ],
    },
    { id: 'a-unknown', role: 'assistant', content: 'x [[hatch_widget:widget-zz]]' },
  ]
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless' })
  const res = await bridge.readHistory({ isPrimary: true, limit: 10 })
  const opt = res.messages.find((m) => m.id === 'a-opt')
  assert.deepEqual(opt.choices[0].options, ['转成每日固定预检', '不用'])
  assert.match(opt.content, /- 转成每日固定预检/)
  assert.doesNotMatch(opt.content, /hatch_widget/)
  const file = res.messages.find((m) => m.id === 'a-file')
  assert.ok(file, 'a message carrying only a file card is kept')
  assert.equal(file.attachments.length, 1)
  assert.equal(file.attachments[0].path, 'sandbox://workspace/p/plan.md')
  assert.equal(file.attachments[0].name, 'plan.md')
  assert.equal(file.media.length, 1, 'an image file card is shown as media')
  assert.equal(file.media[0].kind, 'image')
  assert.match(res.messages.find((m) => m.id === 'a-unknown').content, /\[Muse 交互卡片\]/)
})

test('new chat opens the side-chats panel when "New side chat" is not mounted yet', async () => {
  const runner = fakeRunner()
  const scripts = []
  const orig = runner.evaluate
  runner.evaluate = async (js) => {
    if (js.includes('hatch-chat-compose')) {
      scripts.push(js)
      // Run the real in-page script against a page whose compose button only
      // appears once the chat switcher has been clicked.
      let opened = false
      let composeClicked = false
      const compose = { getAttribute: (k) => (k === 'aria-label' ? 'New side chat' : null), click: () => { composeClicked = true } }
      const trigger = { click: () => { opened = true } }
      const document = {
        querySelector: (sel) => (sel.includes('hatch-chat-compose') ? (opened ? compose : null) : sel.includes('hatch-chat-switcher-trigger') ? trigger : null),
        querySelectorAll: () => (opened ? [compose] : []),
      }
      const fn = new Function('document', 'location', 'indexedDB', 'return ' + js)
      const value = await fn(document, { pathname: '/' }, undefined)
      assert.equal(composeClicked, true)
      return { value, page: {} }
    }
    return orig(js)
  }
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 300 })
  const res = await bridge.sendMessage({ newChat: true, text: 'hi' })
  assert.equal(scripts.length, 1)
  assert.notEqual(res.error, '没找到 Muse 的「新建对话」按钮，没有发送')
})

// A page for the real in-page history script: a React root whose gateway
// client answers chat.history from `events`, counting the requests.
function gatewayRunner(events, requests) {
  const base = fakeRunner()
  base.state.sessions = [
    { session_id: 'm', title: 'Main chat', is_primary: true, updated_at: 1000, created_at: 1 },
    { session_id: 's1', title: 'Side', updated_at: 1, created_at: 1 },
  ]
  const orig = base.evaluate
  base.evaluate = async (js) => {
    if (js.includes("send('chat.history'")) {
      const rail = { __reactFiber$x: { memoizedProps: { value: { sendRequest: async (method, params) => { requests.push({ method, params }); return { chat_events: events } } } } } }
      const document = { querySelector: (q) => (q.includes('hatch-dock-rail') ? rail : null), querySelectorAll: () => [], body: {} }
      return { value: await new Function('document', 'location', 'return ' + js)(document, { origin: 'https://muse.ai', pathname: '/' }), page: {} }
    }
    if (js.includes('location.assign')) throw new Error('reading a chat must not navigate')
    return orig(js)
  }
  return base
}

const HISTORY_EVENTS = [
  { event_name: 'message.user', message_id: 'u1', role: 'user', occurred_at_ms: 1700000000000, visibility: 'public', payload: { content: '写个方案', metadata: { attachments: [{ filename: 'a.png', mime_type: 'image/png', path: 'workspace/a.png' }] } } },
  { event_name: 'message.assistant', message_id: 'a1', role: 'assistant', visibility: 'public', resources: [{ kind: 'citation', label: 'Source', uri: 'https://x.test' }], payload: { content: '选一个\n[[hatch_widget:w1]]', widgets: [{ widget_id: 'w1', kind: 'option', data: { options: ['A', 'B'] } }] } },
  { event_name: 'delta.presentation', message_id: 'p1', role: 'assistant', visibility: 'public', payload: { id: 'w2', kind: 'file', data: { file: { path: 'sandbox://workspace/plan.md', label: '方案', mime: 'text/markdown', byte_len: 12 } } } },
  { event_name: 'message.assistant', message_id: 'hidden', role: 'assistant', visibility: 'internal', payload: { content: 'x' } },
]

test('chats are fetched through chat.history without navigating, then open from memory', async () => {
  const requests = []
  const bridge = createMuseBridge({ headlessBrowser: gatewayRunner(HISTORY_EVENTS, requests), enginePref: 'headless' })
  const live = await bridge.readHistory({ sessionId: 's1', forceLive: true })
  assert.equal(live.source, 'live')
  assert.deepEqual(live.messages.map((m) => m.id), ['u1', 'a1', 'p1'])
  assert.equal(live.messages[0].media[0].path, 'workspace/a.png')
  assert.deepEqual(live.messages[1].choices[0].options, ['A', 'B'])
  assert.equal(live.messages[1].files[0].name, 'Source')
  assert.equal(live.messages[2].attachments[0].size, 12)
  assert.deepEqual(requests[0], { method: 'chat.history', params: { limit: 60, transcript_mode: 'messages', session_id: 's1' } })

  await bridge.listSessions()
  assert.equal(await bridge.prefetch(), 1, 'only the main chat is still missing')
  assert.equal(requests[1].params.session_id, undefined, 'the main chat has no session_id')
  const before = requests.length
  const again = await bridge.readHistory({ sessionId: 's1', allowStale: true })
  assert.equal(again.source, 'memory')
  assert.equal(again.stale, false)
  assert.equal(await bridge.prefetch(), 0)
  assert.equal(requests.length, before)
})

test('the cache file gives a first paint to a new process and is emptied on sign-out', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || process.env.TEMP || '/tmp', 'muse-hist-'))
  const cacheFile = join(dir, 'history-cache.json')
  try {
    const first = createMuseBridge({ headlessBrowser: gatewayRunner(HISTORY_EVENTS, []), enginePref: 'headless', cacheFile })
    await first.listSessions()
    await first.prefetch()
    await new Promise((r) => setTimeout(r, 1900))
    const off = { evaluate: async () => { throw new Error('browser touched') } }
    const second = createMuseBridge({ headlessBrowser: off, enginePref: 'headless', cacheFile })
    const peek = await second.peek({ sessionId: 's1' })
    assert.equal(peek.sessionId, 's1')
    assert.equal(peek.messages.length, 3)

    const out = { evaluate: async () => ({ value: { isLoggedIn: false }, page: {} }) }
    const third = createMuseBridge({ headlessBrowser: out, enginePref: 'headless', cacheFile })
    assert.equal((await third.peek()).sessions.length, 2)
    assert.equal((await third.listSessions()).needsLogin, true)
    assert.equal((await third.peek()).sessions.length, 0)
    await new Promise((r) => setTimeout(r, 1900))
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).chats.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('attachment-only reply returns ok: true without a timeout error', async () => {
  const runner = fakeRunner()
  const orig = runner.evaluate
  runner.evaluate = async (js) => {
    if (js.includes('const before = new Set(')) {
      return {
        value: {
          done: true,
          text: '',
          sessionId: 's-att',
          isPrimary: false,
          message: {
            id: 'a-file-only',
            role: 'assistant',
            content: '',
            presentations: [
              {
                presentationId: 'pres-1',
                kind: 'file',
                displayText: '分析报告',
                data: { file: { path: 'sandbox://workspace/out/report.md', label: '分析报告', mime: 'text/markdown', byteLen: 512 } },
              },
            ],
          },
        },
        page: {},
      }
    }
    return orig(js)
  }
  const bridge = createMuseBridge({ headlessBrowser: runner, enginePref: 'headless', waitPollMs: 10, waitSegmentMs: 200 })
  const res = await bridge.sendMessage({ sessionId: 's-att', text: '给我报告', includeMessages: false })
  assert.equal(res.ok, true)
  assert.equal(res.reply, null)
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'error'), false, 'attachment-only reply must not carry a timeout error')
  assert.equal(res.messages.length, 1)
  assert.equal(res.messages[0].attachments.length, 1)
  assert.equal(res.messages[0].attachments[0].path, 'sandbox://workspace/out/report.md')
})

test('clearCache immediately flushes an empty cache file without waiting for the debounce timer, and histCache caps at 40 chats', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || process.env.TEMP || '/tmp', 'muse-clear-'))
  const cacheFile = join(dir, 'history-cache.json')
  try {
    const manyChats = Array.from({ length: 50 }, (_, i) => [
      `s-${i}`,
      { raw: [{ id: `m-${i}`, role: 'assistant', content: `msg ${i}` }], updatedAt: 1000 + i, fetchedAt: 2000 + i },
    ])
    const manySessions = Array.from({ length: 50 }, (_, i) => ({
      sessionId: `s-${i}`,
      title: `Chat ${i}`,
      isPrimary: i === 49,
      pinned: false,
      archived: false,
      status: 'completed',
      snippet: '',
      unreadCount: 0,
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
      canSendMessages: true,
    }))
    writeFileSync(cacheFile, JSON.stringify({ v: 1, sessions: manySessions, chats: manyChats }))

    const off = { evaluate: async () => { throw new Error('browser touched') } }
    const bridge = createMuseBridge({ headlessBrowser: off, enginePref: 'headless', cacheFile })
    const recent = await bridge.peek({ sessionId: 's-49' })
    assert.equal(recent.messages.length, 1, 'newest chat kept within the 40-chat cap')
    const evicted = await bridge.peek({ sessionId: 's-0' })
    assert.equal(evicted.messages.length, 0, 'oldest chat beyond 40 is evicted')

    const t0 = Date.now()
    await bridge.clearCache()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `clearCache flushed immediately (${elapsed} ms)`)
    const onDisk = JSON.parse(readFileSync(cacheFile, 'utf8'))
    assert.equal(onDisk.sessions.length, 0)
    assert.equal(onDisk.chats.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daily Chrome JXA transport reuses muse.ai tab, rediscovers closed tab, and reports clear errors', async () => {
  assert.equal(classifyMacChromeJxaError('Executing JavaScript through AppleScript is turned off (12)').code, 'APPLE_EVENTS_JS_DISABLED')
  assert.equal(classifyMacChromeJxaError('Not authorized to send Apple events (-1743)').code, 'AUTOMATION_PERMISSION_DENIED')
  assert.equal(classifyMacChromeJxaError('CHROME_NOT_RUNNING').code, 'CHROME_NOT_RUNNING')

  const calls = []
  let evalCount = 0
  const jxaRunner = async (script) => {
    calls.push(script)
    if (script.includes('opened: false')) {
      const id = evalCount === 0 ? 'tab-1' : 'tab-2'
      return { ok: true, stdout: JSON.stringify({ ok: true, tabId: id, url: 'https://muse.ai/chat', opened: false }), stderr: '' }
    }
    evalCount++
    if (evalCount === 1) {
      return { ok: true, stdout: JSON.stringify({ ok: false, code: 'TAB_NOT_FOUND' }), stderr: '' }
    }
    return {
      ok: true,
      stdout: JSON.stringify({ ok: true, evalOk: true, value: { isLoggedIn: true, count: 3 }, url: 'https://muse.ai/chat' }),
      stderr: '',
    }
  }
  const openCliTouched = []
  const browser = createChromeOpenCliBrowser({
    platform: 'darwin',
    jxaRunner,
    runner: async (args) => {
      openCliTouched.push(args)
      return { ok: false, stdout: '', stderr: 'should not be called' }
    },
  })
  const res = await browser.evaluate('(() => ({ isLoggedIn: true }))()')
  assert.deepEqual(res.value, { isLoggedIn: true, count: 3 })
  assert.equal(res.page.targetId, 'tab-2')
  assert.equal(openCliTouched.length, 0, 'working JXA transport never touches OpenCLI')
})

test('daily Chrome falls back from disabled Apple Events JS to OpenCLI v2 named session', async () => {
  const seenOpenCliArgs = []
  const browser = createChromeOpenCliBrowser({
    platform: 'darwin',
    jxaRunner: async (script) => {
      if (script.includes('opened: false')) {
        return { ok: true, stdout: JSON.stringify({ ok: true, tabId: 'tab-1', url: 'https://muse.ai/', opened: false }), stderr: '' }
      }
      return { ok: false, stdout: '', stderr: 'Executing JavaScript through AppleScript is turned off (12)' }
    },
    runner: async (args) => {
      seenOpenCliArgs.push(args)
      // OpenCLI v1 syntax fails with v1.0.28+ extension error
      if (args[1] !== 'muse-browser') {
        return { ok: false, stdout: '', stderr: '✖  Browser session is required.' }
      }
      if (args[2] === 'tab' && args[3] === 'list') {
        return { ok: true, stdout: JSON.stringify([{ page: '99', url: 'https://muse.ai/' }]), stderr: '' }
      }
      if (args[2] === 'eval') {
        return { ok: true, stdout: JSON.stringify({ ok: true, via: 'opencli-v2' }), stderr: '' }
      }
      return { ok: false, stdout: '', stderr: 'unexpected' }
    },
  })

  const first = await browser.evaluate('({ ok: true })')
  assert.deepEqual(first.value, { ok: true, via: 'opencli-v2' })
  assert.equal(first.page.targetId, '99')
  // Second call goes directly to OpenCLI v2 session without retrying v1 or JXA
  seenOpenCliArgs.length = 0
  const second = await browser.evaluate('({ ok: true })')
  assert.deepEqual(second.value, { ok: true, via: 'opencli-v2' })
  assert.equal(seenOpenCliArgs.length, 1)
  assert.equal(seenOpenCliArgs[0][1], 'muse-browser')
})

test('OpenCLI v1 CLI + v2 extension mismatch surfaces clear upgrade hint', async () => {
  const browser = createChromeOpenCliBrowser({
    platform: 'linux',
    runner: async (args) => {
      if (args[1] === 'muse-browser') {
        return { ok: false, stdout: '', stderr: "error: unknown command 'muse-browser'" }
      }
      return { ok: false, stdout: '', stderr: '✖  Browser session is required.' }
    },
  })
  let errMsg = ''
  try {
    await browser.evaluate('1')
  } catch (err) {
    errMsg = String(err?.message || err)
  }
  assert.match(errMsg, /版本不匹配.*npm install -g @jackwener\/opencli/)
})

// Issue #10: execute the real polling program, including stale-turn guards.
async function issue10WaitScript() {
  let script = ''
  const r = fakeRunner()
  const orig = r.evaluate
  r.evaluate = async (js) => {
    if (js.includes('const before = new Set(')) script = js
    return orig(js)
  }
  await createMuseBridge({headlessBrowser:r,enginePref:'headless',waitSegmentMs:1,waitPollMs:1,stableTicksNeeded:1}).sendMessage({sessionId:'side',text:'hi',includeMessages:false})
  return script
}
async function runIssue10Wait(script, messages) {
  const transcript = {messageIds: messages.map(m=>m.id),messagesById:Object.fromEntries(messages.map(m=>[m.id,m]))}
  // Cache loading is independently tested; inject its deterministic result so
  // this regression exercises the actual turn selection and completion code.
  script = script.replace('const { transcript } = await H.load(targetId, wantPrimary, false, true);', 'const transcript = '+JSON.stringify(transcript)+';')
  return runScript(script, pageGlobals(zhPage().doc, '/thread/side'))
}
test('Issue 10: directed send accepts only a reply after the newly submitted user turn', async () => {
  const script = await issue10WaitScript()
  const out = await runIssue10Wait(script,[{id:'a0',role:'assistant',content:'old'},{id:'u2',role:'user',content:'hi'},{id:'a2',role:'assistant',content:'fresh'}])
  assert.equal(out.done,true)
  assert.equal(out.text,'fresh')
  assert.equal(out.sessionId,'side')
})
test('Issue 10: unchanged history and unrelated user turns never return old replies', async () => {
  const script = await issue10WaitScript()
  for (const raw of [[{id:'a-old-unseen',role:'assistant',content:'stale'}],[{id:'u2',role:'user',content:'different'},{id:'a2',role:'assistant',content:'stale'}]]) {
    const out = await runIssue10Wait(script, raw)
    assert.equal(out.done,false)
    assert.equal(out.text,'')
  }
  const r=fakeRunner(); const orig=r.evaluate
  r.evaluate=async(js)=>js.includes('const before = new Set(')?{value:{done:false,text:'partial',stable:0},page:{}}:orig(js)
  const result=await createMuseBridge({headlessBrowser:r,enginePref:'headless',replyTimeoutMs:20}).sendMessage({sessionId:'side',text:'hi',includeMessages:false})
  assert.equal(result.ok,false)
  assert.equal(result.reply,null)
  assert.ok(result.error)
})

import { findNewChatButton } from './page-dom.mjs'
test('Issue 10: Chinese, English and semantic new-chat buttons; disclosure excluded', () => {
  for (const attrs of [{'aria-label':'新旁聊'},{'title':'旁聊 +'},{'aria-label':'New conversation'},{'aria-label':'Side chat'},{'data-testid':'hatch-chat-compose'}]) {
    const b=fakeEl('button', attrs)
    assert.equal(findNewChatButton(fakeDoc([b])), b)
  }
  const disclosure=fakeEl('button', {'aria-expanded':'true','aria-label':'旁聊'})
  assert.equal(findNewChatButton(fakeDoc([disclosure])),null)
})
