import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isOriginUrl } from './page-dom.mjs'

const MUSE_ORIGIN = process.env.MUSE_ORIGIN || 'https://muse.ai'
const DEFAULT_OPENCLI_SESSION = process.env.MUSE_OPENCLI_SESSION || 'muse-browser'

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

export function isOpenCliSessionRequiredError(raw) {
  return /Browser session is required|session_required/i.test(String(raw || ''))
}

export function classifyMacChromeJxaError(rawError) {
  const text = String(rawError?.stderr || rawError?.message || rawError || '')
  if (
    /Allow JavaScript from Apple Events|Executing JavaScript through AppleScript is turned off|允许.*Apple.*事件.*JavaScript|通过 AppleScript 执行 JavaScript 的功能已关闭|support\.google\.com\/chrome\/\?p=applescript|\(12\)/i.test(
      text,
    )
  ) {
    return {
      code: 'APPLE_EVENTS_JS_DISABLED',
      canFallbackToOpenCli: true,
      message:
        '请在 Chrome 顶部菜单勾选「查看 → 开发者 → 允许来自 Apple 事件的 JavaScript」（View → Developer → Allow JavaScript from Apple Events），即可免扩展直连日常 Chrome',
    }
  }
  if (/Not authorized to send Apple events|不允许发送 Apple 事件|\(-1743\)/i.test(text)) {
    return {
      code: 'AUTOMATION_PERMISSION_DENIED',
      canFallbackToOpenCli: true,
      message: '请在 macOS「系统设置 → 隐私与安全性 → 自动化」中允许 Orca 控制 Google Chrome（或切到「后台静默」引擎）',
    }
  }
  if (/Application isn['’]?t running|应用程序未运行|CHROME_NOT_RUNNING|\(-600\)/i.test(text)) {
    return {
      code: 'CHROME_NOT_RUNNING',
      canFallbackToOpenCli: false,
      message: '日常 Google Chrome 未运行，请先打开已登录 muse.ai 的 Google Chrome（或切到「后台静默」引擎）',
    }
  }
  if (/NO_CHROME_WINDOW/i.test(text)) {
    return {
      code: 'NO_CHROME_WINDOW',
      canFallbackToOpenCli: false,
      message: '日常 Google Chrome 当前没有打开窗口，请先打开一个 Chrome 窗口并访问 muse.ai',
    }
  }
  return {
    code: 'JXA_ERROR',
    canFallbackToOpenCli: true,
    message: text.trim().slice(0, 220) || '与日常 Google Chrome 通信失败，请重试',
  }
}

export function defaultMacChromeJxaRunner(script, timeoutMs = 22000) {
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {}
      resolve({ ok: false, stdout, stderr: '日常 Chrome Apple Events 执行超时', code: 'TIMEOUT' })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: String(err?.message || err), code: 'OSASCRIPT_ERROR' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr, code: code === 0 ? undefined : `EXIT_${code}` })
    })

    try {
      child.stdin.write(String(script || ''), 'utf8')
      child.stdin.end()
    } catch (err) {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, stdout, stderr: String(err?.message || err), code: 'STDIN_ERROR' })
      }
    }
  })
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

function buildJxaFindOrOpenScript(origin, preferredTabId) {
  const targetOrigin = new URL(origin).origin
  const openUrl = `${targetOrigin}/`
  return `(() => {
  const chrome = Application('Google Chrome');
  if (!chrome.running()) return JSON.stringify({ ok: false, code: 'CHROME_NOT_RUNNING' });
  const targetOrigin = ${JSON.stringify(targetOrigin)};
  const preferredTabId = ${JSON.stringify(String(preferredTabId || ''))};
  const matchesOrigin = (raw) => {
    try {
      const s = String(raw || '');
      if (!s.startsWith(targetOrigin)) return false;
      const next = s.charAt(targetOrigin.length);
      return !next || next === '/' || next === '?' || next === '#';
    } catch { return false; }
  };
  const wins = chrome.windows();
  if (!wins || !wins.length) return JSON.stringify({ ok: false, code: 'NO_CHROME_WINDOW' });
  const found = [];
  for (let wi = 0; wi < wins.length; wi++) {
    const tabs = wins[wi].tabs();
    for (let ti = 0; ti < tabs.length; ti++) {
      const t = tabs[ti];
      const u = String(t.url() || '');
      if (matchesOrigin(u)) {
        found.push({ tabId: String(t.id()), url: u });
      }
    }
  }
  if (found.length) {
    const picked =
      (preferredTabId && found.find((x) => x.tabId === preferredTabId)) ||
      found.find((x) => !/\\/oidc\\//i.test(x.url)) ||
      found[0];
    return JSON.stringify({ ok: true, tabId: picked.tabId, url: picked.url, opened: false });
  }
  const w = wins[0];
  let prevIdx = 0;
  try { prevIdx = Number(w.activeTabIndex() || 0); } catch {}
  const nt = chrome.Tab({ url: ${JSON.stringify(openUrl)} });
  w.tabs.push(nt);
  try { if (prevIdx >= 1) w.activeTabIndex = prevIdx; } catch {}
  return JSON.stringify({ ok: true, tabId: String(nt.id()), url: ${JSON.stringify(openUrl)}, opened: true });
})()`
}

function buildJxaEvaluateScript(origin, tabId, expression, timeoutMs) {
  const targetOrigin = new URL(origin).origin
  const exprClean = String(expression || '').trim().replace(/;+$/, '')
  const evalKey = `__orcaMuseEval_${randomBytes(6).toString('hex')}`
  const startJs = `(() => {
    const __k = ${JSON.stringify(evalKey)};
    const __box = (window.__orcaMuseEvals = window.__orcaMuseEvals || {});
    try {
      const __r = (
${exprClean}
      );
      if (__r && typeof __r.then === 'function') {
        __box[__k] = { done: false };
        __r.then(
          (v) => { __box[__k] = { done: true, ok: true, value: v }; },
          (e) => { __box[__k] = { done: true, ok: false, error: String((e && e.message) || e) }; }
        );
        return JSON.stringify({ pending: true });
      }
      return JSON.stringify({ done: true, ok: true, value: __r });
    } catch (e) {
      return JSON.stringify({ done: true, ok: false, error: String((e && e.message) || e) });
    }
  })()`
  const pollJs = `(() => {
    const __box = window.__orcaMuseEvals;
    const __item = __box && __box[${JSON.stringify(evalKey)}];
    if (!__item) return JSON.stringify({ lost: true });
    if (!__item.done) return '';
    delete __box[${JSON.stringify(evalKey)}];
    return JSON.stringify(__item);
  })()`
  const cleanupJs = `(() => {
    try { if (window.__orcaMuseEvals) delete window.__orcaMuseEvals[${JSON.stringify(evalKey)}]; } catch {}
    return '';
  })()`

  return `(() => {
  const chrome = Application('Google Chrome');
  if (!chrome.running()) return JSON.stringify({ ok: false, code: 'CHROME_NOT_RUNNING' });
  const targetOrigin = ${JSON.stringify(targetOrigin)};
  const wantId = ${JSON.stringify(String(tabId || ''))};
  const matchesOrigin = (raw) => {
    try {
      const s = String(raw || '');
      if (!s.startsWith(targetOrigin)) return false;
      const next = s.charAt(targetOrigin.length);
      return !next || next === '/' || next === '?' || next === '#';
    } catch { return false; }
  };
  let target = null;
  const wins = chrome.windows();
  for (let wi = 0; wi < wins.length && !target; wi++) {
    const tabs = wins[wi].tabs();
    for (let ti = 0; ti < tabs.length; ti++) {
      const t = tabs[ti];
      if (String(t.id()) === wantId) {
        if (matchesOrigin(t.url())) target = t;
        break;
      }
    }
  }
  if (!target) return JSON.stringify({ ok: false, code: 'TAB_NOT_FOUND' });
  const startRaw = target.execute({ javascript: ${JSON.stringify(startJs)} });
  if (!startRaw) return JSON.stringify({ ok: false, code: 'EMPTY_RESULT', error: '日常 Chrome 页面执行返回空结果' });
  const first = JSON.parse(String(startRaw));
  if (first.done) {
    return JSON.stringify({
      ok: true,
      evalOk: Boolean(first.ok),
      value: first.value,
      error: first.error || null,
      url: String(target.url() || ''),
    });
  }
  const deadline = Date.now() + ${Math.max(1000, Number(timeoutMs) || 18000)};
  let step = 0;
  while (Date.now() < deadline) {
    delay(step < 10 ? 0.04 : step < 30 ? 0.1 : 0.2);
    step++;
    const pollRaw = target.execute({ javascript: ${JSON.stringify(pollJs)} });
    if (!pollRaw) continue;
    const item = JSON.parse(String(pollRaw));
    if (item.lost) {
      return JSON.stringify({ ok: false, code: 'PAGE_NAVIGATED', error: 'Muse 页面在执行期间发生了刷新或跳转' });
    }
    if (item.done) {
      return JSON.stringify({
        ok: true,
        evalOk: Boolean(item.ok),
        value: item.value,
        error: item.error || null,
        url: String(target.url() || ''),
      });
    }
  }
  try { target.execute({ javascript: ${JSON.stringify(cleanupJs)} }); } catch {}
  return JSON.stringify({ ok: false, code: 'TIMEOUT', error: '日常 Chrome 页面执行超时' });
})()`
}

export function createChromeOpenCliBrowser(options = {}) {
  const runner = options.runner || defaultOpenCliRunner
  const jxaRunner = options.jxaRunner || defaultMacChromeJxaRunner
  const hasCustomRunner = typeof options.runner === 'function'
  const hasCustomJxa = typeof options.jxaRunner === 'function'
  const platform = options.platform || process.platform
  const allowMacJxa = hasCustomJxa || (!hasCustomRunner && platform === 'darwin' && process.env.MUSE_CHROME_BRIDGE !== 'opencli')
  const opencliSessionName = String(options.opencliSession || DEFAULT_OPENCLI_SESSION).trim() || 'muse-browser'

  // 'jxa' (macOS native Apple Events) or 'opencli'
  let activeTransport = allowMacJxa ? 'jxa' : 'opencli'
  let cachedTabId = null
  let cachedUrl = `${MUSE_ORIGIN}/`
  // Set once OpenCLI v2 named-session syntax (`opencli browser <session> ...`) succeeds.
  let opencliSession = null

  function formatOpenCliError(res, fallback) {
    const msg = (res?.stderr || res?.stdout || '').trim()
    if (isOpenCliSessionRequiredError(msg)) {
      return 'OpenCLI CLI 与 Chrome 扩展版本不匹配（扩展已要求 session 参数，请运行 npm install -g @jackwener/opencli 升级）'
    }
    if (msg.includes('Extension') || msg.includes('connect')) {
      return '日常 Chrome 的 OpenCLI 扩展未连接（Chrome 可能已关闭或扩展未启用）'
    }
    return msg || fallback
  }

  async function runOpenCliBrowser(subArgs, timeoutMs) {
    if (opencliSession) {
      return runner(['browser', opencliSession, ...subArgs], timeoutMs)
    }
    const res = await runner(['browser', ...subArgs], timeoutMs)
    if (res.ok) return res
    const msg = `${res.stderr || ''}\n${res.stdout || ''}`
    if (!isOpenCliSessionRequiredError(msg)) return res
    // OpenCLI v2 extension requires a named session (`opencli browser <session> <cmd>`).
    const v2Res = await runner(['browser', opencliSessionName, ...subArgs], timeoutMs)
    if (v2Res.ok) {
      opencliSession = opencliSessionName
      return v2Res
    }
    // If CLI itself is v1.x, v2 syntax returns "unknown command"; surface the mismatch clearly.
    const v2Msg = `${v2Res.stderr || ''}\n${v2Res.stdout || ''}`
    if (/unknown command/i.test(v2Msg)) return res
    return v2Res
  }

  // ---- macOS Native JXA Transport ----------------------------------------
  let findingJxa = null
  function ensureMuseTabJxa(forceRefresh = false) {
    if (!forceRefresh && cachedTabId) return Promise.resolve({ tabId: cachedTabId, url: cachedUrl })
    if (!findingJxa) {
      findingJxa = findMuseTabJxa().finally(() => {
        findingJxa = null
      })
    }
    return findingJxa
  }

  async function findMuseTabJxa() {
    const res = await jxaRunner(buildJxaFindOrOpenScript(MUSE_ORIGIN, cachedTabId), 12000)
    if (!res.ok) {
      cachedTabId = null
      const info = classifyMacChromeJxaError(res.stderr || res.stdout || res.code)
      const err = new Error(info.message)
      err.code = info.code
      err.canFallbackToOpenCli = info.canFallbackToOpenCli
      throw err
    }
    const parsed = extractJsonFromCli(res.stdout)
    if (!parsed || !parsed.ok) {
      cachedTabId = null
      const info = classifyMacChromeJxaError(parsed?.code || parsed?.error || res.stdout)
      const err = new Error(info.message)
      err.code = info.code
      err.canFallbackToOpenCli = info.canFallbackToOpenCli
      throw err
    }
    if (parsed.opened) await sleep(1600)
    cachedTabId = String(parsed.tabId)
    cachedUrl = String(parsed.url || `${MUSE_ORIGIN}/`)
    return { tabId: cachedTabId, url: cachedUrl }
  }

  async function evaluateJxa(expression, timeoutMs = 18000) {
    let tab = await ensureMuseTabJxa(false)
    let res = await jxaRunner(buildJxaEvaluateScript(MUSE_ORIGIN, tab.tabId, expression, timeoutMs), timeoutMs + 4000)
    let parsed = res.ok ? extractJsonFromCli(res.stdout) : null
    if (parsed && !parsed.ok && parsed.code === 'TAB_NOT_FOUND') {
      cachedTabId = null
      tab = await ensureMuseTabJxa(true)
      res = await jxaRunner(buildJxaEvaluateScript(MUSE_ORIGIN, tab.tabId, expression, timeoutMs), timeoutMs + 4000)
      parsed = res.ok ? extractJsonFromCli(res.stdout) : null
    }
    if (!res.ok) {
      cachedTabId = null
      const info = classifyMacChromeJxaError(res.stderr || res.stdout || res.code)
      const err = new Error(info.message)
      err.code = info.code
      err.canFallbackToOpenCli = info.canFallbackToOpenCli
      throw err
    }
    if (!parsed || !parsed.ok) {
      if (parsed?.code === 'CHROME_NOT_RUNNING' || parsed?.code === 'NO_CHROME_WINDOW' || parsed?.code === 'TAB_NOT_FOUND') {
        cachedTabId = null
      }
      const info =
        parsed?.code === 'CHROME_NOT_RUNNING' || parsed?.code === 'NO_CHROME_WINDOW'
          ? classifyMacChromeJxaError(parsed.code)
          : null
      const err = new Error(info?.message || parsed?.error || 'CHROME_EVAL_FAILED')
      err.code = info?.code || parsed?.code || 'CHROME_EVAL_FAILED'
      err.canFallbackToOpenCli = info ? info.canFallbackToOpenCli : false
      throw err
    }
    if (!parsed.evalOk) {
      throw new Error(parsed.error || 'Page evaluation failed')
    }
    if (parsed.url) cachedUrl = String(parsed.url)
    return {
      value: parsed.value,
      page: { port: 0, mode: 'chrome', url: cachedUrl, targetId: tab.tabId || '' },
    }
  }

  // ---- OpenCLI Transport -------------------------------------------------
  // Calls can come in parallel: they share one lookup (and never open two tabs).
  let findingOpenCli = null
  function ensureMuseTabOpenCli(forceRefresh = false) {
    if (!forceRefresh && cachedTabId) return Promise.resolve({ tabId: cachedTabId, url: cachedUrl })
    if (!findingOpenCli) {
      findingOpenCli = findMuseTabOpenCli().finally(() => {
        findingOpenCli = null
      })
    }
    return findingOpenCli
  }

  async function findMuseTabOpenCli() {
    const listRes = await runOpenCliBrowser(['tab', 'list'], 10000)
    if (!listRes.ok) {
      cachedTabId = null
      throw new Error(formatOpenCliError(listRes, 'OpenCLI 浏览器桥接不可用'))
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
    const openRes = await runOpenCliBrowser(['open', `${MUSE_ORIGIN}/`], 18000)
    if (!openRes.ok) {
      cachedTabId = null
      throw new Error(formatOpenCliError(openRes, '无法在 Chrome 打开 muse.ai'))
    }
    const opened = extractJsonFromCli(openRes.stdout)
    await sleep(1600)
    cachedTabId = opened?.page ? String(opened.page) : null
    cachedUrl = opened?.url ? String(opened.url) : `${MUSE_ORIGIN}/`
    return { tabId: cachedTabId, url: cachedUrl }
  }

  async function evaluateOpenCli(expression, timeoutMs = 18000) {
    let tab = await ensureMuseTabOpenCli(false)
    let args = ['eval']
    if (tab.tabId) args.push('--tab', tab.tabId)
    args.push(expression)
    let res = await runOpenCliBrowser(args, timeoutMs)
    if (!res.ok) {
      // Tab might have been closed or reloaded; refresh tab id once and retry
      cachedTabId = null
      tab = await ensureMuseTabOpenCli(true)
      args = ['eval']
      if (tab.tabId) args.push('--tab', tab.tabId)
      args.push(expression)
      res = await runOpenCliBrowser(args, timeoutMs)
    }
    if (!res.ok) {
      cachedTabId = null
      throw new Error(formatOpenCliError(res, res.code || 'CHROME_EVAL_FAILED'))
    }
    return {
      value: extractJsonFromCli(res.stdout),
      page: { port: 0, mode: 'chrome', url: tab.url, targetId: tab.tabId || '' },
    }
  }

  return {
    async ensureConnectedPage() {
      if (activeTransport === 'jxa') {
        try {
          const tab = await ensureMuseTabJxa(false)
          return { port: 0, mode: 'chrome', wsUrl: '', url: tab.url, targetId: tab.tabId || '' }
        } catch (jxaErr) {
          if (!jxaErr?.canFallbackToOpenCli) throw jxaErr
          try {
            cachedTabId = null
            const tab = await ensureMuseTabOpenCli(true)
            activeTransport = 'opencli'
            return { port: 0, mode: 'chrome', wsUrl: '', url: tab.url, targetId: tab.tabId || '' }
          } catch (ocErr) {
            throw new Error(`${jxaErr.message}；OpenCLI 备用通道也不可用：${ocErr?.message || ocErr}`)
          }
        }
      }
      const tab = await ensureMuseTabOpenCli(false)
      return { port: 0, mode: 'chrome', wsUrl: '', url: tab.url, targetId: tab.tabId || '' }
    },
    async evaluate(expression, timeoutMs = 18000) {
      if (activeTransport === 'jxa') {
        try {
          return await evaluateJxa(expression, timeoutMs)
        } catch (jxaErr) {
          if (!jxaErr?.canFallbackToOpenCli) throw jxaErr
          try {
            cachedTabId = null
            const out = await evaluateOpenCli(expression, timeoutMs)
            activeTransport = 'opencli'
            return out
          } catch (ocErr) {
            throw new Error(`${jxaErr.message}；OpenCLI 备用通道也不可用：${ocErr?.message || ocErr}`)
          }
        }
      }
      return evaluateOpenCli(expression, timeoutMs)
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
