import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_DIR, resolvePaths, resolveProxyServer } from './paths.mjs'
import { browserInstanceId, engineProfileDirs, identifyPid, processCommandLine } from './process-identity.mjs'
import { isOriginUrl, PAGE_DOM_SOURCE } from './page-dom.mjs'

const MUSE_ORIGIN = process.env.MUSE_ORIGIN || 'https://muse.ai'
const CLEAN_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

// Idle reaping: the headless browser is closed after this much inactivity and
// relaunched lazily on the next call (the profile keeps the login). 0 disables.
const IDLE_REAP_MS = (() => {
  const v = Number(process.env.MUSE_IDLE_REAP_MS ?? 10 * 60 * 1000)
  if (!(v > 0)) return 0
  return Math.max(v, 30000) // never shorter than two in-page wait segments
})()
// A CDP socket that has been quiet this long is closed (reconnect costs ~2 ms).
const CDP_IDLE_CLOSE_MS = Number(process.env.MUSE_CDP_IDLE_MS ?? 60000)
const DISK_CACHE_BYTES = Number(process.env.MUSE_CHROME_DISK_CACHE_BYTES ?? 32 * 1024 * 1024)
const REAPER_SCRIPT = fileURLToPath(new URL('./reaper.mjs', import.meta.url))
// Page expression that is true once muse.ai shows its signed-in UI (English
// or Chinese; the same check the bridge's page scripts use).
const LOGGED_IN_CHECK = `(() => { ${PAGE_DOM_SOURCE}\n return isLoggedInDom(document); })()`
// After a cold start of an engine that was logged in before, how long to wait
// for muse.ai to render its signed-in UI before the first call looks at it.
// Finite, 0 (no wait) to 60 s; anything else falls back to the default.
export function coldStartReadyMsFrom(raw) {
  const v = Number(raw ?? 12000)
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 60000) : 12000
}
const COLD_START_READY_MS = coldStartReadyMsFrom(process.env.MUSE_COLD_START_READY_MS)
// What the login window currently shows: signed-in state, URL, title and, on a
// Chrome error page, its ERR_* code.
const LOGIN_PAGE_PROBE = `({ loggedIn: ${LOGGED_IN_CHECK}, href: String(location.href), title: String(document.title || ''), errCode: String((document.querySelector('.error-code') || {}).textContent || '').trim() })`
const PROXY_HINT = `如果日常浏览器要开代理才能打开 muse.ai，请在 ${CONFIG_DIR}/config.json 里加 "proxyServer": "http://127.0.0.1:<端口>"（或设环境变量 MUSE_PROXY_SERVER）后重试`

// Why the visible login window cannot complete, from what its page shows.
// Returns null while the page is fine (still loading, or on the login form).
export function classifyLoginPage(page) {
  if (!page || typeof page !== 'object') return null
  const href = String(page.href || '')
  const title = String(page.title || '')
  const errCode = String(page.errCode || '')
  let host = ''
  try {
    host = new URL(href).host
  } catch {}
  if (errCode || href.startsWith('chrome-error://') || /无法访问此网站|can.t be reached|ERR_[A-Z_]+/.test(title)) {
    return `登录页 ${host || title || '（未知地址）'} 打不开${errCode ? `（${errCode}）` : ''}。${PROXY_HINT}`
  }
  if (/\/redirect-cycle\b/.test(href)) {
    return `Meta 登录在 ${host} 陷入重定向循环（通常是 auth.meta.com 连不上或连到了错误的节点）。${PROXY_HINT}`
  }
  return null
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// UI language the plugin's browsers are started with, so muse.ai renders the
// same wording every time (the page scripts understand English and Chinese
// either way; this is a second layer). MUSE_BROWSER_LANG=system keeps the
// system language; any other value is used as the locale.
export function browserLanguageArgs(env = process.env) {
  const raw = String(env.MUSE_BROWSER_LANG ?? 'en-US').trim()
  if (!raw || raw.toLowerCase() === 'system') return []
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(raw)) return []
  const base = raw.split('-')[0]
  // --accept-lang is what sets navigator.language(s) and Accept-Language (on
  // macOS --lang alone changes neither); --lang covers the other platforms.
  return [`--lang=${raw}`, `--accept-lang=${raw === base ? raw : `${raw},${base}`}`]
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

// Playwright keeps its browsers in one cache folder per platform (or wherever
// PLAYWRIGHT_BROWSERS_PATH points). chrome-headless-shell is the small
// headless-only build that `npx playwright install chromium` ships.
export function playwrightBrowsersDir() {
  const env = process.env.PLAYWRIGHT_BROWSERS_PATH
  if (env && env !== '0') return env
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches', 'ms-playwright')
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'ms-playwright')
  return join(process.env.XDG_CACHE_HOME || join(home, '.cache'), 'ms-playwright')
}

export function findPlaywrightHeadlessShell(root = playwrightBrowsersDir()) {
  const exe = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  try {
    const versions = readdirSync(root)
      .filter((n) => n.startsWith('chromium_headless_shell-'))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    for (const v of versions) {
      let archDirs = []
      try {
        archDirs = readdirSync(join(root, v)).filter((n) => n.startsWith('chrome-headless-shell'))
      } catch {
        continue
      }
      for (const a of archDirs) {
        const bin = join(root, v, a, exe)
        if (existsSync(bin)) return bin
      }
    }
  } catch {}
  return null
}

export function preferHeadlessShell() {
  return process.env.MUSE_PREFER_HEADLESS_SHELL === '1'
}

export function isHeadlessShellBinary(bin) {
  return /chrome-headless-shell/i.test(String(bin || ''))
}

// Full browser (needed for the one-time visible login window).
export function resolveChromeBinary() {
  const envBin = process.env.MUSE_CHROME_BIN || process.env.CHROME_BIN
  if (envBin && existsSync(envBin)) return envBin
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

// Binary for the silent engine. The default is the same full Chrome/Chromium
// build the login window uses, so the login state is simply shared through
// one profile. MUSE_PREFER_HEADLESS_SHELL=1 asks for Playwright's
// chrome-headless-shell instead (smaller, and it does not copy the app bundle
// into the system temp folder the way Google Chrome does on macOS); when the
// shell is not installed this quietly returns the standard engine.
export function resolveHeadlessBinary() {
  const envBin = process.env.MUSE_CHROME_BIN || process.env.CHROME_BIN
  if (envBin && existsSync(envBin)) return envBin
  if (preferHeadlessShell()) {
    const shell = findPlaywrightHeadlessShell()
    if (shell) return shell
  }
  return resolveChromeBinary()
}

async function fetchJson(url, timeoutMs = 3000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// One WebSocket per DevTools target, reused across calls. v0.6 opened a new
// socket (plus a /json/list lookup) for every single Runtime.evaluate.
export class CdpSession {
  constructor(wsUrl, { idleCloseMs = CDP_IDLE_CLOSE_MS } = {}) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.opening = null
    this.idleCloseMs = idleCloseMs
    this.idleTimer = null
    this.calls = 0
    this.connects = 0
  }

  #failAll(message) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(message))
    }
    this.pending.clear()
  }

  #armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.idleCloseMs > 0) {
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0) this.close()
      }, this.idleCloseMs)
      this.idleTimer.unref?.()
    }
  }

  open() {
    if (this.ws && this.ws.readyState === 1) return Promise.resolve()
    if (this.opening) return this.opening
    this.opening = new Promise((resolve, reject) => {
      let ws
      try {
        ws = new WebSocket(this.wsUrl)
      } catch (err) {
        reject(err)
        return
      }
      const connectTimer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new Error('CDP connect timeout'))
      }, 8000)
      ws.onopen = () => {
        clearTimeout(connectTimer)
        this.ws = ws
        this.connects++
        resolve()
      }
      ws.onmessage = (ev) => {
        let msg
        try {
          msg = JSON.parse(String(ev.data))
        } catch {
          return
        }
        if (msg.id === undefined) return
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
        if (this.pending.size === 0) this.#armIdle()
      }
      ws.onerror = () => {
        clearTimeout(connectTimer)
        if (this.ws !== ws) reject(new Error('CDP WebSocket error'))
        this.ws = null
        this.#failAll('CDP WebSocket error')
      }
      ws.onclose = () => {
        clearTimeout(connectTimer)
        if (this.ws !== ws) reject(new Error('CDP WebSocket closed'))
        this.ws = null
        this.#failAll('CDP WebSocket closed before reply')
      }
    }).finally(() => {
      this.opening = null
    })
    return this.opening
  }

  async call(method, params = {}, timeoutMs = 20000) {
    await this.open()
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const id = this.nextId++
    this.calls++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
        if (this.pending.size === 0) this.#armIdle()
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  close() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {}
    }
    this.#failAll('CDP session closed')
  }
}

// One-shot CDP call on a fresh socket (used for Browser.close on the browser endpoint).
function cdpOnce(wsUrl, method, params = {}, timeoutMs = 5000) {
  const s = new CdpSession(wsUrl, { idleCloseMs: 0 })
  return s.call(method, params, timeoutMs).finally(() => s.close())
}

export function createHeadlessBrowser(options = {}) {
  // The user's config is consulted only when no data dir was given.
  const paths = options.dataDir ? null : resolvePaths()
  const dataDir = options.dataDir || paths.dataDir
  // The headless shell and the full browser are different Chromium builds; a
  // profile opened by both ends up corrupted or stuck, so each gets its own.
  // The login window always runs the full browser, so `profileDir` holds the
  // login; the shell gets a copy of it through exportLoginState/importLoginState.
  const profileDir = options.dataDir ? join(options.dataDir, 'chrome-profile') : paths.chromeProfileDir
  const shellProfileDir = profileDir + '-shell'
  const cacheDir = options.dataDir ? join(options.dataDir, 'chrome-cache') : paths.chromeCacheDir
  const tmpDir = options.dataDir ? join(options.dataDir, 'tmp') : paths.tmpDir
  const stateFile = options.dataDir ? join(options.dataDir, 'engine.json') : paths.engineStateFile
  const readyFile = options.dataDir ? join(options.dataDir, 'headless-ready.json') : paths.readyFile
  // Remembers that the headless shell failed on this machine so later lazy
  // relaunches go straight to the standard engine instead of failing again.
  const engineChoiceFile = options.dataDir ? join(options.dataDir, 'engine-choice.json') : paths.engineChoiceFile
  const idleReapMs = options.idleReapMs ?? IDLE_REAP_MS
  const log = typeof options.log === 'function' ? options.log : (msg) => console.error(`[muse-browser] ${msg}`)
  // Injectable for tests: how a pid is signalled and how its command line is read.
  const kill = typeof options.kill === 'function' ? options.kill : (pid, signal) => process.kill(pid, signal)
  const readCommandLine = typeof options.processCommandLine === 'function' ? options.processCommandLine : processCommandLine
  // Injectable for tests, which must never start a real browser.
  const spawn = typeof options.spawn === 'function' ? options.spawn : nodeSpawn
  const coldStartReadyMs = options.coldStartReadyMs === undefined ? COLD_START_READY_MS : coldStartReadyMsFrom(options.coldStartReadyMs)
  // The only profile folders a browser of ours can run with: derived from the
  // data dir, never taken from the state file (which anyone could edit).
  const engineProfiles = engineProfileDirs(dataDir)
  let loginWatcherRunning = false
  let fallbackNoticeShown = false
  let proxyNoticeShown = false

  // Cached connection: port + the muse.ai page target + its CDP session.
  let page = null // { port, mode, wsUrl, targetId, url }
  let session = null
  let lastUsedAt = 0
  let lastTouchAt = 0
  let reapTimer = null
  let spawnedHere = false

  async function isHeadlessReady() {
    try {
      const txt = await readFile(readyFile, 'utf8')
      const parsed = JSON.parse(txt)
      return Boolean(parsed?.loggedIn)
    } catch {
      return false
    }
  }

  async function setHeadlessReady(loggedIn) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    if (loggedIn) {
      await writeFile(readyFile, JSON.stringify({ loggedIn: true, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
    } else {
      await rm(readyFile, { force: true }).catch(() => {})
    }
  }

  async function readEngineChoice() {
    try {
      const parsed = JSON.parse(await readFile(engineChoiceFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  // Called when the headless shell could not be used; from now on the silent
  // engine is the standard browser until the next successful login (or until
  // the file is deleted).
  async function markShellFallback(reason) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await writeFile(engineChoiceFile, JSON.stringify({ engine: 'chrome', reason: String(reason || ''), at: Date.now() }, null, 2) + '\n', 'utf8')
    log(`chrome-headless-shell 不可用，已回退到标准引擎：${reason}。重新登录一次会再试 headless-shell；删除 ${engineChoiceFile} 也可重试。`)
  }

  async function clearShellFallback() {
    await rm(engineChoiceFile, { force: true }).catch(() => {})
  }

  // Which binary the silent engine should use right now, and why.
  //   { bin, kind: 'shell' | 'chrome', reason }
  // Never throws for a missing shell: that is a fallback, not an error.
  async function pickHeadlessEngine() {
    const custom = process.env.MUSE_CHROME_BIN || process.env.CHROME_BIN
    if (custom && existsSync(custom)) return { bin: custom, kind: isHeadlessShellBinary(custom) ? 'shell' : 'chrome', reason: 'MUSE_CHROME_BIN' }
    const chrome = resolveChromeBinary()
    if (!preferHeadlessShell()) return { bin: chrome, kind: 'chrome', reason: 'default' }
    const choice = await readEngineChoice()
    if (choice?.engine === 'chrome') {
      if (!fallbackNoticeShown) {
        fallbackNoticeShown = true
        log(`MUSE_PREFER_HEADLESS_SHELL=1，但此前 headless-shell 失败过（${choice.reason || '未记录原因'}），本次继续用标准引擎。`)
      }
      return { bin: chrome, kind: 'chrome', reason: 'fallback-remembered' }
    }
    const shell = findPlaywrightHeadlessShell()
    if (shell) return { bin: shell, kind: 'shell', reason: 'MUSE_PREFER_HEADLESS_SHELL' }
    if (!fallbackNoticeShown) {
      fallbackNoticeShown = true
      log(`MUSE_PREFER_HEADLESS_SHELL=1，但在 ${playwrightBrowsersDir()} 下没找到 chrome-headless-shell（npx playwright install chromium 可安装），改用标准引擎。`)
    }
    return { bin: chrome, kind: 'chrome', reason: 'shell-missing' }
  }

  async function readState() {
    try {
      const txt = await readFile(stateFile, 'utf8')
      const parsed = JSON.parse(txt)
      if (parsed && typeof parsed.port === 'number') return parsed
    } catch {}
    return null
  }

  async function writeState(st) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await writeFile(stateFile, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
  }

  async function clearState() {
    await rm(stateFile, { force: true }).catch(() => {})
  }

  // Other processes (worker + MCP server) share the engine; the state file's
  // mtime is the shared "last used" clock. Touched at most every 5 s.
  async function touch() {
    const now = Date.now()
    lastUsedAt = now
    if (now - lastTouchAt < 5000) return
    lastTouchAt = now
    const t = new Date(now)
    await utimes(stateFile, t, t).catch(() => {})
    armReap()
  }

  function armReap() {
    if (!(idleReapMs > 0)) return
    if (reapTimer) clearTimeout(reapTimer)
    reapTimer = setTimeout(async () => {
      reapTimer = null
      if (!page) return
      // A call in flight (an in-page wait can last 15 s) is not idle.
      const idleHere = session && session.pending.size > 0 ? 0 : Date.now() - lastUsedAt
      if (idleHere < idleReapMs - 50) {
        armReap()
        return
      }
      // Someone else used the engine more recently? Then it is theirs to reap.
      try {
        const st = await stat(stateFile)
        if (Date.now() - st.mtimeMs < idleReapMs - 50) {
          armReap()
          return
        }
      } catch {
        page = null
        return
      }
      await stopRunningEngine().catch(() => {})
    }, idleReapMs + 100)
    reapTimer.unref?.()
  }

  async function listTargets(port) {
    const arr = await fetchJson(`http://127.0.0.1:${port}/json/list`, 2500)
    return Array.isArray(arr) ? arr : null
  }

  async function getBrowserVersion(port) {
    return fetchJson(`http://127.0.0.1:${port}/json/version`, 2500)
  }

  function dropConnection() {
    if (session) session.close()
    session = null
    page = null
  }

  // The page targets of the recorded engine, after confirming the DevTools
  // server on that port is the recorded instance; null otherwise. Everything
  // that acts on an engine through its port (login watch, cookie hand-over,
  // attach) goes through here so a reused port is never touched.
  async function verifiedTargets(st) {
    if (!st?.browserId) return null
    const ver = await getBrowserVersion(st.port)
    if (!ver?.webSocketDebuggerUrl || browserInstanceId(ver.webSocketDebuggerUrl) !== st.browserId) return null
    return listTargets(st.port)
  }

  // Removes the state file only while it still describes the engine we acted
  // on; a record a newer process wrote meanwhile is left alone.
  async function clearStateIf(st) {
    const now = await readState()
    if (now && (now.port !== st.port || now.pid !== st.pid)) return false
    await clearState()
    return true
  }

  // Stops the recorded engine. Nothing is closed or signalled on the strength
  // of the state file alone: Browser.close goes only to the browser instance
  // recorded at spawn (or, for a 0.7.0 record, one whose pid still runs our
  // profile), and SIGTERM only to a pid whose command line carries one of the
  // plugin's own profile folders. A pid whose identity cannot be read keeps
  // its record; a reused pid only loses the stale record.
  // Returns { stopped: true } when there is nothing left to stop, or
  // { stopped: false, reason } when the recorded engine's identity could not
  // be read: the record is kept and a caller must not start another engine on
  // the same profile.
  async function stopRunningEngine() {
    dropConnection()
    if (reapTimer) clearTimeout(reapTimer)
    reapTimer = null
    const st = await readState()
    if (!st) return { stopped: true }
    let identity = st.pid ? await identifyPid(st.pid, engineProfiles, { readCommandLine }) : 'gone'
    if (identity === 'unknown') {
      log(`无法读取 pid ${st.pid} 的命令行（ps 不可用？），保留 engine.json，不关闭也不发送信号`)
      return { stopped: false, reason: 'unknown-identity' }
    }
    const ver = await getBrowserVersion(st.port)
    const recorded = await isRecordedBrowser(st, ver, identity)
    if (ver?.webSocketDebuggerUrl && !recorded) {
      log(`CDP 端口 ${st.port} 上的浏览器不是本插件登记的实例，跳过 Browser.close`)
    }
    if (recorded) {
      // Graceful Browser.close so cookies & IndexedDB flush cleanly.
      await cdpOnce(ver.webSocketDebuggerUrl, 'Browser.close', {}, 4000).catch(() => {})
      for (let i = 0; i < 15; i++) {
        const alive = await getBrowserVersion(st.port)
        if (!alive) break
        await sleep(150)
      }
      // The browser may have exited (and its pid been handed out again) during
      // that wait: look again right before any signal.
      identity = await identifyPid(st.pid, engineProfiles, { readCommandLine })
      if (identity === 'unknown') {
        log(`Browser.close 之后无法再次确认 pid ${st.pid} 的身份，不发送信号`)
        await clearStateIf(st)
        return { stopped: true }
      }
    }
    if (identity === 'ours') {
      try {
        kill(st.pid, 'SIGTERM')
      } catch {}
    } else if (identity === 'foreign') {
      log(`engine.json 里的 pid ${st.pid} 已被其他进程复用，不发送信号，只清理状态文件`)
    }
    await sleep(200)
    await clearStateIf(st)
    return { stopped: true }
  }

  async function spawnChromeWith({ headless, bin, kind }) {
    if (!bin) {
      throw new Error('未找到 Google Chrome / Chromium，请先安装 Google Chrome（或用 MUSE_CHROME_BIN 指定浏览器）')
    }
    const useProfile = kind === 'shell' ? shellProfileDir : profileDir
    await mkdir(useProfile, { recursive: true, mode: 0o700 })
    await mkdir(cacheDir, { recursive: true, mode: 0o700 })
    await mkdir(tmpDir, { recursive: true, mode: 0o700 })
    const port = await getFreePort()
    const args = [
      `--user-data-dir=${useProfile}`,
      `--disk-cache-dir=${cacheDir}`,
      `--disk-cache-size=${DISK_CACHE_BYTES}`,
      `--media-cache-size=${DISK_CACHE_BYTES}`,
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-blink-features=AutomationControlled',
      `--user-agent=${CLEAN_MAC_UA}`,
      // Trim what a chat page never needs: fewer helper processes, no
      // background network chatter, no crash/metrics daemons, no GPU process.
      '--disable-extensions',
      '--disable-component-update',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-breakpad',
      '--disable-client-side-phishing-detection',
      '--disable-hang-monitor',
      '--disable-prompt-on-repost',
      '--metrics-recording-only',
      '--no-pings',
      '--mute-audio',
      '--renderer-process-limit=2',
      '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,InterestFeedContentSuggestions,AutofillServerCommunication,CalculateNativeWinOcclusion,BackForwardCache',
      ...browserLanguageArgs(),
    ]
    const proxy = resolveProxyServer()
    if (proxy) {
      args.push(`--proxy-server=${proxy}`)
      if (!proxyNoticeShown) {
        proxyNoticeShown = true
        log(`浏览器走代理 ${proxy}（来自 MUSE_PROXY_SERVER 或 config.json 的 proxyServer）`)
      }
    }
    if (headless) {
      args.push('--headless=new', '--disable-gpu', '--window-size=1024,720', `${MUSE_ORIGIN}/`)
    } else {
      args.push('--window-size=1100,780', `--app=${MUSE_ORIGIN}/`)
    }

    let spawnError = null
    const child = spawn(bin, args, {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, TMPDIR: tmpDir },
    })
    child.on('error', (err) => {
      spawnError = err
    })
    child.unref()
    spawnedHere = true

    // Wait until CDP endpoint responds with at least one page target
    let targets = null
    for (let i = 0; i < 50; i++) {
      if (spawnError) break
      targets = await listTargets(port)
      if (targets && targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break
      await sleep(150)
    }
    if (spawnError || !targets || !targets.length) {
      try {
        child.kill('SIGTERM') // the child we just spawned, never a pid from a file
      } catch {}
      throw new Error(spawnError ? `浏览器启动失败：${spawnError.message || spawnError}` : '后台静默浏览器启动超时，请重试')
    }

    // The per-instance DevTools id lets later stop/attach calls tell this
    // browser from whatever may listen on the same port after it is gone. A
    // browser that does not report one is not usable: it would only ever be
    // reachable through the weaker legacy checks.
    const ver = await getBrowserVersion(port)
    const browserId = browserInstanceId(ver?.webSocketDebuggerUrl)
    if (!browserId) {
      try {
        child.kill('SIGTERM')
      } catch {}
      throw new Error('浏览器没有报告 DevTools 实例标识，无法安全管理，已关闭')
    }
    const state = { pid: child.pid, port, mode: headless ? 'headless' : 'login', bin, engine: kind, profileDir: useProfile, browserId }
    await writeState(state)
    lastTouchAt = Date.now()
    return state
  }

  // The login window is always the full browser. The silent engine is whatever
  // pickHeadlessEngine() says; if that is the headless shell and it fails to
  // come up, fall back to the standard engine once instead of failing the call.
  async function spawnChrome({ headless }) {
    if (!headless) {
      return spawnChromeWith({ headless: false, bin: resolveChromeBinary(), kind: 'chrome' })
    }
    const choice = await pickHeadlessEngine()
    try {
      return await spawnChromeWith({ headless: true, bin: choice.bin, kind: choice.kind })
    } catch (err) {
      if (choice.kind !== 'shell' || choice.reason === 'MUSE_CHROME_BIN') throw err
      await markShellFallback(`启动失败：${err?.message || err}`)
      const chrome = resolveChromeBinary()
      if (!chrome) throw err
      return spawnChromeWith({ headless: true, bin: chrome, kind: 'chrome' })
    }
  }

  // True when the muse.ai page of the recorded engine `st` shows the
  // signed-in UI within `timeoutMs`. Only the browser instance recorded in
  // `st` is asked (a port taken over by another browser is never probed), and
  // the CDP call and the pauses are bounded by the time left (the HTTP lookups
  // and the WebSocket handshake keep their own short timeouts, so the total
  // can run a few seconds over when the engine is unresponsive).
  async function pageLoggedIn(st, timeoutMs = 12000) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    while (Date.now() < deadline) {
      const targets = (await verifiedTargets(st)) || []
      const p = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && isOriginUrl(t.url, MUSE_ORIGIN))
      const left = deadline - Date.now()
      if (p && left > 0) {
        const chk = await cdpOnce(p.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: LOGGED_IN_CHECK, returnByValue: true }, Math.min(5000, left)).catch(() => null)
        if (chk?.result?.value === true) return true
      }
      const rest = deadline - Date.now()
      if (rest <= 0) break
      await sleep(Math.min(1200, rest))
    }
    return false
  }

  // Wait (bounded) for a freshly started, previously logged-in engine to show
  // its signed-in UI. Applies to whoever reaches the engine first after its
  // start (this process spawned it, or attached within the window), so a
  // second caller does not report "not logged in" either.
  async function waitColdStart(st, { justSpawned = false } = {}) {
    if (!(coldStartReadyMs > 0) || !st?.browserId || !(await isHeadlessReady())) return
    const startedAt = Number(st.updatedAt || 0)
    // Clamped to [0, coldStartReadyMs]: a clock change or a future timestamp
    // never stretches the wait.
    const left = Math.min(coldStartReadyMs, Math.max(0, justSpawned ? coldStartReadyMs : startedAt > 0 ? startedAt + coldStartReadyMs - Date.now() : 0))
    if (left <= 0) return
    const ready = await pageLoggedIn(st, left)
    if (!ready) log(`后台静默引擎启动 ${Math.round(coldStartReadyMs / 1000)} 秒内 muse.ai 还没显示已登录界面，按当前页面状态继续`)
  }

  // Is the DevTools server answering on the recorded port the browser we
  // started? Compared by the per-instance id recorded at spawn. A record
  // without one (0.7.0) is trusted only when the pid still runs our profile.
  async function isRecordedBrowser(st, ver, identity) {
    if (!ver?.webSocketDebuggerUrl) return false
    if (st.browserId) return browserInstanceId(ver.webSocketDebuggerUrl) === st.browserId
    return identity === 'ours'
  }

  async function resolvePage() {
    let st = await readState()
    let targets = null
    if (st) {
      const ver = await getBrowserVersion(st.port)
      const identity = ver?.webSocketDebuggerUrl && !st.browserId ? await identifyPid(st.pid, engineProfiles, { readCommandLine }) : 'unknown'
      if (ver?.webSocketDebuggerUrl && !(await isRecordedBrowser(st, ver, identity))) {
        log(`CDP 端口 ${st.port} 上的浏览器不是本插件登记的实例（pid ${st.pid || '?'}），不接管，另起静默引擎`)
      } else if (ver?.webSocketDebuggerUrl) {
        // Attaching to an engine another process started moments ago: it may
        // still be rendering, so honour what is left of its cold-start wait.
        if (st.mode !== 'login') await waitColdStart(st)
        // Re-verify after the wait: the browser may have gone and its port
        // been taken over meanwhile. (A 0.7.0 record has no id to check.)
        targets = st.browserId ? await verifiedTargets(st) : await listTargets(st.port)
      }
    }
    if (!targets) {
      st = await spawnChrome({ headless: true })
      // A cold start renders the signed-in UI only after a few seconds; if
      // this engine was logged in before, wait for it (bounded) so the first
      // status call does not report "not logged in". Otherwise just give the
      // page a moment to boot IndexedDB/React.
      if (coldStartReadyMs > 0 && (await isHeadlessReady())) await waitColdStart(st, { justSpawned: true })
      else await sleep(1400)
      // Only the instance just started: if it died and the port was reused
      // meanwhile, stop here rather than drive someone else's browser.
      targets = await verifiedTargets(st)
      if (!targets) throw new Error('后台静默浏览器启动后不可用（进程已退出或端口被占用），请重试')
    }

    const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    let target = pages.find((t) => isOriginUrl(t.url, MUSE_ORIGIN)) || pages[0]
    if (!target) {
      throw new Error('未找到可用的 Muse 后台页面')
    }

    if (!isOriginUrl(target.url, MUSE_ORIGIN)) {
      await cdpOnce(target.webSocketDebuggerUrl, 'Page.navigate', { url: `${MUSE_ORIGIN}/` }, 15000)
      await sleep(1800)
      const fresh = await listTargets(st.port)
      const updated = (fresh || []).find((t) => t.id === target.id && t.webSocketDebuggerUrl)
      if (updated) target = updated
    }

    return {
      port: st.port,
      mode: st.mode || 'headless',
      wsUrl: target.webSocketDebuggerUrl,
      url: target.url || `${MUSE_ORIGIN}/`,
      targetId: target.id,
    }
  }

  // Cached: the target survives in-page navigations, so /json/list is only
  // consulted when there is no connection yet or the socket failed.
  // Calls can come in parallel: they share one lookup (and one browser start).
  let connecting = null
  function ensureConnectedPage() {
    if (page) return Promise.resolve(page)
    if (!connecting) {
      connecting = connectPage().finally(() => {
        connecting = null
      })
    }
    return connecting
  }

  async function connectPage() {
    page = await resolvePage()
    if (session && session.wsUrl !== page.wsUrl) session.close()
    if (!session || session.wsUrl !== page.wsUrl) session = new CdpSession(page.wsUrl, { idleCloseMs: options.cdpIdleCloseMs ?? CDP_IDLE_CLOSE_MS })
    armReap()
    return page
  }

  async function evaluateOnce(expression, timeoutMs) {
    const p = await ensureConnectedPage()
    const res = await session.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page evaluation failed'
      throw new Error(msg)
    }
    return { value: res?.result?.value, page: p }
  }

  async function evaluate(expression, timeoutMs = 20000) {
    await touch()
    try {
      const out = await evaluateOnce(expression, timeoutMs)
      lastUsedAt = Date.now()
      return out
    } catch (err) {
      const msg = String(err?.message || err)
      // Socket gone (browser restarted, tab closed, reaped elsewhere): rediscover once.
      if (/WebSocket|CDP connect|closed|ECONNREFUSED|fetch failed/i.test(msg)) {
        dropConnection()
        return evaluateOnce(expression, timeoutMs)
      }
      throw err
    }
  }

  // Opens the visible login window and watches it until the person is signed
  // in (then hands over to the silent engine), or until it clearly cannot work:
  // the window was closed, its page is a browser error page or a Meta redirect
  // loop, or five minutes passed. Every outcome is logged and reported through
  // onLoggedIn / onLoginFailed so the panel never waits on a window that is gone.
  async function startLogin({ onLoggedIn, onLoginFailed } = {}) {
    const stopped = await stopRunningEngine()
    if (!stopped.stopped) throw new Error('上一个引擎的状态无法确认（读不到进程信息），为避免两个浏览器争用同一个 profile，本次没有打开登录窗口；请稍后重试')
    let st
    try {
      st = await spawnChrome({ headless: false })
    } catch (err) {
      log(`登录窗口没能打开：${err?.message || err}`)
      throw err
    }
    log(`登录窗口已打开（${st.bin}，CDP 端口 ${st.port}），等待在窗口里完成登录`)

    if (!loginWatcherRunning) {
      loginWatcherRunning = true
      void (async () => {
        const fail = async (reason) => {
          log(`登录未完成：${reason}`)
          await stopRunningEngine().catch(() => {})
          if (typeof onLoginFailed === 'function') onLoginFailed(reason)
        }
        try {
          const deadline = Date.now() + 5 * 60 * 1000
          let emptyTicks = 0
          let lastPageNote = ''
          while (Date.now() < deadline) {
            await sleep(1400)
            const cur = await readState()
            if (!cur || cur.port !== st.port || cur.mode !== 'login') {
              log('登录窗口被另一次操作接管，停止这轮等待')
              return
            }
            const targets = await verifiedTargets(st)
            if (!targets) {
              await fail('登录窗口已关闭（浏览器已退出），没有完成登录')
              return
            }
            const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
            if (!pages.length) {
              // Chrome on macOS keeps running with no window after the last one is closed.
              if (++emptyTicks >= 3) {
                await fail('登录窗口已被关闭，没有完成登录')
                return
              }
              continue
            }
            emptyTicks = 0
            const p = pages.find((t) => isOriginUrl(t.url, MUSE_ORIGIN)) || pages[0]
            const probe = await cdpOnce(p.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: LOGIN_PAGE_PROBE, returnByValue: true }, 5000).catch(() => null)
            const page = probe?.result?.value || { href: p.url || '', title: p.title || '' }
            const note = `${page.href || ''} ${page.errCode || ''}`.trim()
            if (note && note !== lastPageNote) {
              lastPageNote = note
              log(`登录窗口当前页面：${note}`)
            }
            const reason = classifyLoginPage(page)
            if (reason) {
              await fail(reason)
              return
            }
            if (page.loggedIn === true && isOriginUrl(page.href, MUSE_ORIGIN)) {
              // Wait briefly for Muse CVM credentials & IndexedDB cache to flush cleanly
              await sleep(2800)
              await switchToSilentEngine(p.webSocketDebuggerUrl)
              log('登录完成，已切换到后台静默引擎')
              if (typeof onLoggedIn === 'function') onLoggedIn()
              return
            }
          }
          await fail('5 分钟内没有完成登录，已关闭登录窗口；需要时再点一次「弹窗登录」')
        } catch (err) {
          await fail(`登录流程出错：${err?.message || err}`).catch(() => {})
        } finally {
          loginWatcherRunning = false
        }
      })()
    }

    return { ok: true, mode: 'login', port: st.port }
  }

  // After a successful visible login: close the login window and bring the
  // silent engine up with that login. A fresh login retries the headless shell
  // even if it failed before; when the hand-over does not stick, the standard
  // engine takes over (its profile is the one the login window just used, so
  // it is logged in already) and the failure is remembered.
  async function switchToSilentEngine(loginPageWsUrl) {
    await clearShellFallback()
    const choice = await pickHeadlessEngine()
    let handoff = null
    if (choice.kind === 'shell') {
      handoff = await exportLoginState(loginPageWsUrl).catch((err) => {
        log(`导出登录态失败：${err?.message || err}`)
        return null
      })
    }
    await setHeadlessReady(true)
    const stoppedLogin = await stopRunningEngine()
    if (!stoppedLogin.stopped) throw new Error('登录窗口的状态无法确认（读不到进程信息），没有启动静默引擎；请稍后重试')
    let silent
    try {
      silent = await spawnChrome({ headless: true })
    } catch (err) {
      log(`静默引擎启动失败：${err?.message || err}`)
      throw err
    }
    // Same cold-start wait as resolvePage, so the first status after login is
    // right. The standard engine runs on the login window's own profile, so a
    // timeout is logged, not treated as a failed login.
    const awaitStandardReady = async (std) => {
      if (coldStartReadyMs > 0 && !(await pageLoggedIn(std, coldStartReadyMs))) {
        log(`登录已完成，但后台静默引擎 ${Math.round(coldStartReadyMs / 1000)} 秒内还没显示已登录界面；如面板仍提示未登录，请稍后刷新或重新弹窗登录`)
      } else if (!(coldStartReadyMs > 0)) {
        await sleep(1600)
      }
      return std
    }
    if (silent.engine !== 'shell') return awaitStandardReady(silent)
    await sleep(1600)
    let ok = false
    if (handoff) {
      await importLoginState(silent, handoff).catch((err) => {
        log(`导入登录态失败：${err?.message || err}`)
      })
      ok = await pageLoggedIn(silent, 12000)
    }
    if (ok) return silent
    await stopRunningEngine().catch(() => {})
    await markShellFallback(handoff ? '登录态交接后 muse.ai 仍未登录' : '无法从登录窗口导出登录态')
    const std = await spawnChrome({ headless: true })
    return awaitStandardReady(std)
  }

  async function exportLoginState(pageWsUrl) {
    const sess = new CdpSession(pageWsUrl, { idleCloseMs: 0 })
    try {
      const cookies = (await sess.call('Storage.getCookies', {}, 8000))?.cookies || []
      const ls = await sess.call('Runtime.evaluate', { expression: 'JSON.stringify(Object.entries(localStorage))', returnByValue: true }, 8000)
      let localStorageEntries = []
      try {
        localStorageEntries = JSON.parse(ls?.result?.value || '[]')
      } catch {}
      return { cookies, localStorageEntries }
    } finally {
      sess.close()
    }
  }

  // Writes the login cookies only into the browser instance we just started
  // (checked by its DevTools id), never into whatever answers on the port.
  async function importLoginState(engine, state) {
    const targets = (await verifiedTargets(engine)) || []
    const target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (!target) throw new Error('静默引擎不是刚启动的那个实例，登录态没有交接')
    const sess = new CdpSession(target.webSocketDebuggerUrl, { idleCloseMs: 0 })
    try {
      const cookies = (state.cookies || []).map((c) => {
        const o = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly }
        if (c.sameSite) o.sameSite = c.sameSite
        if (c.expires && c.expires > 0) o.expires = c.expires
        return o
      })
      if (cookies.length) await sess.call('Storage.setCookies', { cookies }, 8000)
      if (Array.isArray(state.localStorageEntries) && state.localStorageEntries.length) {
        await sess.call('Runtime.evaluate', { expression: `for (const [k, v] of ${JSON.stringify(state.localStorageEntries)}) localStorage.setItem(k, v); true`, returnByValue: true }, 8000)
      }
      await sess.call('Page.reload', {}, 8000).catch(() => {})
      await sleep(1500)
    } finally {
      sess.close()
    }
  }

  // When this process goes away the in-process reap timer dies with it. Hand
  // the job to a tiny detached `sh` that sleeps for the idle window and then
  // runs reaper.mjs once (which closes the browser only if nobody touched the
  // engine in the meantime).
  function scheduleReaperOnExit() {
    if (!(idleReapMs > 0) || !page) return
    try {
      const sec = Math.max(1, Math.ceil(idleReapMs / 1000))
      const child = spawn('/bin/sh', ['-c', 'sleep "$1"; exec "$2" "$3" "$4" "$5"', 'muse-reaper', String(sec), process.execPath, REAPER_SCRIPT, stateFile, String(idleReapMs)], {
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
    } catch {}
  }

  return {
    ensureConnectedPage,
    evaluate,
    startLogin,
    stopRunningEngine,
    isHeadlessReady,
    setHeadlessReady,
    scheduleReaperOnExit,
    touch,
    getMode: async () => (await readState())?.mode || 'stopped',
    // Which silent engine would run now, and whether a shell fallback is in force.
    engineInfo: async () => {
      const choice = await pickHeadlessEngine()
      const remembered = await readEngineChoice()
      const running = await readState()
      return {
        preferShell: preferHeadlessShell(),
        engine: choice.kind,
        bin: choice.bin,
        reason: choice.reason,
        proxyServer: resolveProxyServer() || null,
        fallbackReason: remembered?.engine === 'chrome' ? remembered.reason || '' : null,
        running: running ? { mode: running.mode || 'headless', engine: running.engine || (isHeadlessShellBinary(running.bin) ? 'shell' : 'chrome') } : null,
      }
    },
    pickHeadlessEngine,
    markShellFallback,
    clearShellFallback,
    // Introspection for tests and benchmarks.
    stats: () => ({ cdpConnects: session?.connects || 0, cdpCalls: session?.calls || 0, hasPage: Boolean(page), spawnedHere }),
    paths: { dataDir, profileDir, shellProfileDir, cacheDir, tmpDir, stateFile, readyFile, engineChoiceFile },
  }
}
