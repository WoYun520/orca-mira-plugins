import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isOriginUrl } from './page-dom.mjs'

const MUSE_ORIGIN = process.env.MUSE_ORIGIN || 'https://muse.ai'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export function extractJsonFromCli(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {}

  const startObj = s.indexOf('{')
  const startArr = s.indexOf('[')
  let start = -1
  if (startObj >= 0 && startArr >= 0) start = Math.min(startObj, startArr)
  else start = Math.max(startObj, startArr)
  if (start < 0) return null

  const openCh = s[start]
  const closeCh = openCh === '{' ? '}' : ']'
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function resolveOpenCliBin() {
  const candidates = [
    process.env.OPENCLI_BIN,
    join(homedir(), '.hermes', 'node', 'bin', 'opencli'),
    join(homedir(), '.local', 'bin', 'opencli'),
    '/opt/homebrew/bin/opencli',
    '/usr/local/bin/opencli',
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return 'opencli'
}

export function defaultOpenCliRunner(args, timeoutMs = 22000) {
  const bin = resolveOpenCliBin()
  const extraPaths = [
    bin !== 'opencli' ? dirname(bin) : '',
    dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    process.env.PATH || '',
  ].filter(Boolean)

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: extraPaths.join(':'), NO_COLOR: '1' },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, stdout, stderr, code: 'TIMEOUT' })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: String(err?.message || err), code: 'OPENCLI_NOT_FOUND' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr, code: code === 0 ? undefined : `EXIT_${code}` })
    })
  })
}

export function createChromeOpenCliBrowser(options = {}) {
  const runner = options.runner || defaultOpenCliRunner
  let cachedTabId = null
  let cachedUrl = `${MUSE_ORIGIN}/`

  // Calls can come in parallel: they share one lookup (and never open two tabs).
  let finding = null
  function ensureMuseTab(forceRefresh = false) {
    if (!forceRefresh && cachedTabId) return Promise.resolve({ tabId: cachedTabId, url: cachedUrl })
    if (!finding) {
      finding = findMuseTab().finally(() => {
        finding = null
      })
    }
    return finding
  }

  async function findMuseTab() {
    const listRes = await runner(['browser', 'tab', 'list'], 10000)
    if (!listRes.ok) {
      cachedTabId = null
      const msg = (listRes.stderr || listRes.stdout || '').trim()
      throw new Error(
        msg.includes('Extension') || msg.includes('connect')
          ? '日常 Chrome 的 OpenCLI 扩展未连接（Chrome 可能已关闭或扩展未启用）'
          : msg || 'OpenCLI 浏览器桥接不可用'
      )
    }
    const tabs = extractJsonFromCli(listRes.stdout)
    if (Array.isArray(tabs)) {
      const museTab = tabs.find((t) => typeof t?.url === 'string' && isOriginUrl(t.url, MUSE_ORIGIN))
      if (museTab && museTab.page) {
        cachedTabId = String(museTab.page)
        cachedUrl = String(museTab.url)
        return { tabId: cachedTabId, url: cachedUrl }
      }
    }
    const openRes = await runner(['browser', 'open', `${MUSE_ORIGIN}/`], 18000)
    if (!openRes.ok) {
      cachedTabId = null
      throw new Error((openRes.stderr || openRes.stdout || '无法在 Chrome 打开 muse.ai').trim())
    }
    const opened = extractJsonFromCli(openRes.stdout)
    await sleep(1600)
    cachedTabId = opened?.page ? String(opened.page) : null
    cachedUrl = opened?.url ? String(opened.url) : `${MUSE_ORIGIN}/`
    return { tabId: cachedTabId, url: cachedUrl }
  }

  return {
    async ensureConnectedPage() {
      const tab = await ensureMuseTab(false)
      return { port: 0, mode: 'chrome', wsUrl: '', url: tab.url, targetId: tab.tabId || '' }
    },
    async evaluate(expression, timeoutMs = 18000) {
      let tab = await ensureMuseTab(false)
      let args = ['browser', 'eval']
      if (tab.tabId) args.push('--tab', tab.tabId)
      args.push(expression)
      let res = await runner(args, timeoutMs)
      if (!res.ok) {
        // Tab might have been closed or reloaded; refresh tab id once and retry
        cachedTabId = null
        tab = await ensureMuseTab(true)
        args = ['browser', 'eval']
        if (tab.tabId) args.push('--tab', tab.tabId)
        args.push(expression)
        res = await runner(args, timeoutMs)
      }
      if (!res.ok) {
        cachedTabId = null
        throw new Error((res.stderr || res.stdout || res.code || 'CHROME_EVAL_FAILED').trim())
      }
      return {
        value: extractJsonFromCli(res.stdout),
        page: { port: 0, mode: 'chrome', url: tab.url, targetId: tab.tabId || '' },
      }
    },
    async startLogin() {
      return { ok: false, mode: 'chrome' }
    },
    async stopRunningEngine() {},
    async getMode() {
      return 'chrome'
    },
  }
}
