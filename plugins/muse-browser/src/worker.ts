import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { createMuseBridge, type MuseBridge } from './muse-bridge.mjs'
import { decideOpenAction } from './open-policy.mjs'
import { CONFIG_DIR as DEFAULT_CONFIG_DIR, resolvePaths } from './paths.mjs'
import { resolveSafeSavePath, sanitizeFileName, writeFileAtomically } from './safe-path.mjs'
import type { MuseBootstrapResult, MuseEnginePref, MuseHistoryResult, MuseSendResult, MuseSyncResult, OrcaDispatchTargets, DispatchChat } from './protocol'

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.muse-browser'
const STATUS_BAR_ID = 'muse-browser-status'
// Short and visible wherever the plugin names itself: a community plugin, not
// affiliated with or endorsed by muse.ai or Meta.
const STATUS_BAR_LABEL = 'Muse (非官方)'
// Resolved on first use, not at import: the user's config.json is read only
// when a default path is actually needed (tests inject their own folders).
let cachedPaths: ReturnType<typeof resolvePaths> | null = null
function userPaths(): ReturnType<typeof resolvePaths> {
  if (!cachedPaths) cachedPaths = resolvePaths()
  return cachedPaths
}
const DEFAULT_CHUNK_BYTES = 36 * 1024 // 36 KiB raw -> 48 KiB base64 (safely under 64 KiB IPC cap)
// Orca's host API takes an agent prompt of at most 4096 characters.
const HOST_PROMPT_MAX = 4000
// Past this, a local dispatch hands the agent a file instead of a huge argv.
const LOCAL_PROMPT_MAX = 12000
const DISPATCH_AGENTS = ['antigravity', 'claude', 'codex', 'gemini', 'opencode']
const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i
const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv', '.html', '.py', '.js', '.ts', '.css', '.sql', '.xml'])

export interface DispatchAttachment { label?: string; name?: string; path: string; mimeType?: string; size?: number }
export interface DispatchFile { label: string; name: string; sandboxPath: string; localPath: string | null; text: string | null; error?: string }

// The prompt an Orca agent gets: the request, the Muse text, then each file
// Muse produced. Text files are inlined; others are named with their local
// copy, which a remote host cannot read (it is told so).
export function buildDispatchPrompt(text: string, note: string, files: DispatchFile[], remote: boolean): string {
  const body = String(text || '').trim()
  const head = note && note.trim()
    ? `${note.trim()}\n\n--- 来自浏览器版 Muse 的参考内容 ---`
    : '请基于以下来自 Muse 的方案/内容继续执行：'
  const parts = [head]
  if (body) parts.push(body)
  for (const f of files) {
    const where = f.localPath ? (remote ? `（已存到发起派发的电脑：${f.localPath}，远程主机无法直接读取）` : `（本机路径：${f.localPath}）`) : ''
    if (f.text != null) {
      parts.push(`--- Muse 生成的文件：${f.label}（${f.name}）${remote ? '' : where} ---\n${f.text.trim()}\n--- 文件结束 ---`)
    } else {
      parts.push(`--- Muse 生成的文件：${f.label}（${f.name}）${f.error ? `，同步失败：${f.error}` : where} ---`)
    }
  }
  return parts.join('\n\n')
}

// Cuts a prompt to `max` characters, saying where the whole text is.
export function clipPrompt(prompt: string, max: number, whereFull: string): string {
  if (prompt.length <= max) return prompt
  const tail = `\n\n…（内容过长已截断，原文共 ${prompt.length} 字${whereFull ? `；完整内容：${whereFull}` : ''}）`
  return prompt.slice(0, Math.max(0, max - tail.length)) + tail
}

// A long local prompt goes into a file the agent is asked to read.
export async function spillPromptToFile(prompt: string, dlDir: string): Promise<string> {
  const baseDir = join(dlDir, 'Muse')
  await mkdir(baseDir, { recursive: true })
  const dir = join(baseDir, 'dispatch')
  const suffix = randomBytes(4).toString('hex')
  const file = join(dir, `muse-dispatch-${new Date().toISOString().replace(/[:.]/g, '-')}-${suffix}.md`)
  await writeFileAtomically(file, prompt, { baseDir })
  return file
}

export type OrcaCliRunner = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; data?: any; code?: string }>

export function resolveOrcaBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  execPath: string = process.execPath,
  fileExists: (p: string) => boolean = existsSync,
): string {
  if (env.ORCA_CLI_COMMAND && fileExists(env.ORCA_CLI_COMMAND)) {
    return env.ORCA_CLI_COMMAND
  }
  if (platform === 'win32') {
    const candidates = [
      join(cwd, 'resources', 'bin', 'orca.exe'),
      join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      env.ProgramFiles ? join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe') : '',
    ].filter(Boolean)
    for (const p of candidates) {
      if (fileExists(p)) return p
    }
    return 'orca.exe'
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (fileExists(appBin)) return appBin
  return 'orca'
}

export function defaultOrcaCliRunner(args: string[], timeoutMs = 20000): Promise<{ ok: boolean; data?: any; code?: string }> {
  const bin = resolveOrcaBin()
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let stdout = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, code: 'TIMEOUT' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 'ORCA_CLI_UNAVAILABLE' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const parsed = JSON.parse(stdout.trim())
        if (parsed && parsed.ok) { resolve({ ok: true, data: parsed }); return }
        resolve({ ok: false, data: parsed, code: parsed?.error?.code || 'ORCA_CLI_FAILED' })
      } catch {
        resolve(code === 0 ? { ok: true } : { ok: false, code: 'ORCA_CLI_FAILED' })
      }
    })
  })
}

export interface WorkerOptions {
  bridge?: MuseBridge
  orcaCli?: OrcaCliRunner
  writeMcpPointer?: boolean
  /** Where mcp-entry.json and workbench.musechat go; defaults to ~/.config/orca-muse-browser (tests pass a temp dir). */
  configDir?: string
  /** Runs macOS `open` with these arguments; tests inject a recorder. */
  systemOpen?: (args: string[]) => Promise<void>
  /** Where downloaded media and sandbox files are cached; defaults to <dataDir>/media-cache. */
  mediaCacheDir?: string
  /** Where dispatched Muse files are saved (<downloadDir>/Muse); defaults to the configured download dir. */
  downloadDir?: string
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: WorkerOptions = {}): void {
  const bridge = options.bridge || createMuseBridge({ log: (message: string) => orca.log(message), cacheFile: userPaths().historyCacheFile })
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  const CONFIG_DIR = options.configDir || DEFAULT_CONFIG_DIR
  // Media previews used to go to the system temp folder; now they live next to
  // the browser profile (MUSE_BROWSER_DATA_DIR), so an external disk takes them.
  // Resolved on first use so the user's config is only read when needed.
  const mediaCacheDir = (): string => options.mediaCacheDir || userPaths().mediaCacheDir
  const downloadDir = (): string => options.downloadDir || userPaths().downloadDir
  const systemOpen = options.systemOpen || (async (args: string[]) => { await execFileAsync('open', args, { timeout: 6000 }) })
  let cachedSelfPluginKey: string | null = null
  let activeRunningSessionId: string | null = null
  const mediaFiles = new Map<string, { path: string; mimeType: string; size: number; label: string }>()
  const posterCache = new Map<string, string | null>()

  if (options.writeMcpPointer !== false) {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const mcpPath = join(here, 'mcp-server.mjs')
      if (existsSync(mcpPath)) {
        void mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
          .then(() => writeFile(join(CONFIG_DIR, 'mcp-entry.json'), JSON.stringify({ path: mcpPath }, null, 2) + '\n', 'utf8'))
          .catch(() => {})
      }
    } catch {}
  }

  async function resolveSelfPluginKey(): Promise<string> {
    if (cachedSelfPluginKey) return cachedSelfPluginKey
    try {
      const res = await orcaCli(['plugin', 'list', '--json'], 6000)
      const plugins = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
      const matches = plugins.filter((p: any) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
      const active = matches.find((p: any) => p.status === 'running') || matches[0]
      if (active?.pluginKey) {
        cachedSelfPluginKey = String(active.pluginKey)
        return cachedSelfPluginKey
      }
    } catch {}
    return `local${PLUGIN_ID_SUFFIX}`
  }

  function updateStatusBar(connected: boolean, count: number, needsLogin = false, activeEngine = 'none'): void {
    const tag = activeEngine === 'headless' ? '静默' : activeEngine === 'chrome' ? 'Chrome' : ''
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: connected ? `${STATUS_BAR_LABEL}${tag ? ' · ' + tag : ''} (${count})` : needsLogin ? `${STATUS_BAR_LABEL} · 需登录` : `${STATUS_BAR_LABEL} · 未连接`,
        tone: connected ? 'neutral' : 'warning',
        tooltip: '打开非官方 Muse 面板 (Cmd+Shift+M)',
      })
      .catch(() => {})
  }

  async function syncStoredEnginePref(override?: MuseEnginePref): Promise<MuseEnginePref> {
    if (override === 'auto' || override === 'chrome' || override === 'headless') {
      bridge.setEnginePref(override)
      await orca.storage.set('enginePref', override).catch(() => {})
      return override
    }
    const saved = await orca.storage.get('enginePref').catch(() => null)
    const pref: MuseEnginePref = saved === 'chrome' || saved === 'headless' ? saved : 'auto'
    bridge.setEnginePref(pref)
    return pref
  }

  orca.commands.register('muse-browser.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'muse-browser-chat', '--json'], 10000)
    return { opened: true }
  })

  orca.panels.handle('muse.setEngine', async ({ enginePref }) => {
    const pref = await syncStoredEnginePref(enginePref)
    await bridge.clearCache?.()
    if (pref === 'chrome') {
      // Stop idle headless process when user explicitly switches to daily Chrome to save memory
      void bridge.stopEngine().catch(() => {})
    }
    return { ok: true, enginePref: pref }
  })

  // First paint: whatever is cached, while the browser may still be starting.
  orca.panels.handle('muse.peek', async (input) => {
    const stored = input?.sessionId || (await orca.storage.get('selectedSessionId').catch(() => null))
    const res = await bridge.peek?.({ sessionId: typeof stored === 'string' ? stored : null })
    return res || { sessions: [], sessionId: null, messages: [] }
  })

  // After a chat is opened: bring the hidden page there a moment later (so
  // quick clicking through chats moves it once). Never waited for.
  let focusTimer: ReturnType<typeof setTimeout> | null = null
  function focusSoon(sessionId: string, isPrimary: boolean): void {
    if (!bridge.focusSession) return
    if (focusTimer) clearTimeout(focusTimer)
    focusTimer = setTimeout(() => {
      focusTimer = null
      void bridge.focusSession?.({ sessionId, isPrimary })
    }, 700)
    ;(focusTimer as any).unref?.()
  }

  orca.panels.handle('muse.bootstrap', async (input): Promise<MuseBootstrapResult> => {
    await syncStoredEnginePref(input?.enginePref)
    const sessRes = await bridge.listSessions({ forceLive: Boolean(input?.forceLive) })
    updateStatusBar(sessRes.connected, sessRes.sessions.length, sessRes.needsLogin, sessRes.activeEngine)
    if (!sessRes.connected) {
      return {
        connected: false,
        needsLogin: sessRes.needsLogin,
        enginePref: sessRes.enginePref,
        activeEngine: sessRes.activeEngine,
        bridgeError: sessRes.error,
        sessions: [],
        selectedSessionId: null,
        messages: [],
        activeRunningSessionId,
      }
    }

    const stored = await orca.storage.get('selectedSessionId').catch(() => null)
    const savedId = typeof stored === 'string' ? stored : null
    const chosen =
      (savedId && sessRes.sessions.find((s) => s.sessionId === savedId)) ||
      sessRes.sessions.find((s) => s.isPrimary) ||
      sessRes.sessions[0] ||
      null

    let messages = [] as MuseBootstrapResult['messages']
    let stale = false
    if (chosen) {
      try {
        const hist = await bridge.readHistory({
          sessionId: chosen.sessionId,
          isPrimary: chosen.isPrimary,
          forceLive: Boolean(input?.forceLive),
          allowStale: true,
        })
        messages = hist.messages
        stale = Boolean(hist.stale)
        focusSoon(chosen.sessionId, chosen.isPrimary)
      } catch {
        messages = []
      }
    }

    void bridge.prefetch?.()
    return {
      connected: true,
      stale,
      needsLogin: false,
      enginePref: sessRes.enginePref,
      activeEngine: sessRes.activeEngine,
      bridgeError: null,
      sessions: sessRes.sessions,
      selectedSessionId: chosen?.sessionId || null,
      messages,
      activeRunningSessionId,
    }
  })

  orca.panels.handle('muse.sessions', async (input) => {
    await syncStoredEnginePref()
    const sessRes = await bridge.listSessions({ forceLive: Boolean(input?.forceLive) })
    updateStatusBar(sessRes.connected, sessRes.sessions.length, sessRes.needsLogin, sessRes.activeEngine)
    return {
      connected: sessRes.connected,
      needsLogin: sessRes.needsLogin,
      enginePref: sessRes.enginePref,
      activeEngine: sessRes.activeEngine,
      bridgeError: sessRes.error,
      sessions: sessRes.sessions,
    }
  })

  orca.panels.handle('muse.startLogin', async () => {
    orca.log('login: opening the visible Muse login window')
    const res = await bridge.startLogin({
      onLoggedIn() {
        orca.log('login: completed, silent engine is up')
        orca.panels.post('muse.loginComplete', { ok: true })
        void orca.host
          .call('notifications.show', {
            title: 'Muse 登录成功',
            body: '已自动切回后台静默模式，关掉日常 Chrome 也能继续用',
          })
          .catch(() => {})
      },
      onLoginFailed(reason: string) {
        orca.log(`login: not completed: ${reason}`)
        orca.panels.post('muse.loginFailed', { error: reason })
        void orca.host
          .call('notifications.show', { title: 'Muse 登录未完成', body: reason.slice(0, 200) })
          .catch(() => {})
      },
    })
    if (!res.ok) orca.log(`login: could not open the login window: ${res.error || 'unknown error'}`)
    return res
  })

  orca.panels.handle('muse.stopEngine', async () => {
    const res = await bridge.stopEngine()
    updateStatusBar(false, 0, false)
    return res
  })

  orca.panels.handle('muse.history', async ({ sessionId, isPrimary, forceLive }): Promise<MuseHistoryResult> => {
    if (sessionId) {
      void orca.storage.set('selectedSessionId', sessionId).catch(() => {})
    }
    const res = await bridge.readHistory({ sessionId, isPrimary, forceLive, allowStale: true })
    if (sessionId) focusSoon(sessionId, Boolean(isPrimary))
    return res
  })

  orca.panels.handle('muse.sync', async (input): Promise<MuseSyncResult> => {
    await syncStoredEnginePref()
    const res = await bridge.syncSnapshot({
      sessionId: input?.sessionId || null,
      isPrimary: Boolean(input?.isPrimary),
      token: input?.token || null,
    })
    if (res.unchanged) {
      return {
        connected: res.connected,
        needsLogin: res.needsLogin,
        enginePref: res.enginePref,
        activeEngine: res.activeEngine,
        bridgeError: res.error,
        sessions: [],
        sessionId: input?.sessionId || null,
        isPrimary: Boolean(input?.isPrimary),
        messages: [],
        isGenerating: Boolean(res.isGenerating),
        transcriptStale: false,
        token: res.token ?? null,
        unchanged: true,
      }
    }
    updateStatusBar(res.connected, res.sessions.length, res.needsLogin, res.activeEngine)
    if (res.connected) void bridge.prefetch?.()
    return {
      connected: res.connected,
      needsLogin: res.needsLogin,
      enginePref: res.enginePref,
      activeEngine: res.activeEngine,
      bridgeError: res.error,
      sessions: res.sessions,
      sessionId: res.sessionId,
      isPrimary: res.isPrimary,
      messages: res.messages,
      isGenerating: res.isGenerating,
      transcriptStale: res.transcriptStale,
      token: res.token ?? null,
    }
  })

  orca.panels.handle('muse.mediaPoster', async ({ sessionId, isPrimary, msgId, kind, posterBlobUrl, blobUrl }) => {
    const cacheId = `${sessionId}::${msgId}::${kind}`
    if (posterCache.has(cacheId)) {
      return { dataUrl: posterCache.get(cacheId) ?? null }
    }
    try {
      await mkdir(mediaCacheDir(), { recursive: true })
      const hash = createHash('sha256').update(cacheId).digest('hex').slice(0, 14)
      const rawImgPath = join(mediaCacheDir(), `poster-raw-${hash}.img`)
      const outJpg = join(mediaCacheDir(), `poster-${hash}.jpg`)

      if (!existsSync(outJpg)) {
        const preferred = kind === 'video' ? posterBlobUrl : blobUrl
        const ex = await bridge.extractBlobToFile({
          sessionId,
          isPrimary,
          msgId,
          kind: 'image',
          preferredBlobUrl: preferred,
          destPath: rawImgPath,
          fastOnly: true,
        })
        if (ex.ok && existsSync(rawImgPath)) {
          if (process.platform === 'darwin') {
            await execFileAsync('sips', ['-Z', '420', '-s', 'format', 'jpeg', '-s', 'formatOptions', '66', rawImgPath, '--out', outJpg], {
              timeout: 5000,
            }).catch(() => {})
          }
        }
      }

      if (existsSync(outJpg)) {
        const raw = await readFile(outJpg)
        if (raw.length > 0 && raw.length <= 44 * 1024) {
          const dataUrl = `data:image/jpeg;base64,${raw.toString('base64')}`
          posterCache.set(cacheId, dataUrl)
          return { dataUrl }
        }
      }
    } catch {}
    return { dataUrl: null }
  })

  function classifySandboxFile(filePath: string): { kind: 'markdown' | 'image' | 'video' | 'text' | 'binary'; mimeType: string; ext: string } {
    const ext = extname(filePath).toLowerCase()
    if (ext === '.md' || ext === '.markdown') return { kind: 'markdown', mimeType: 'text/markdown; charset=utf-8', ext }
    if (ext === '.png') return { kind: 'image', mimeType: 'image/png', ext }
    if (ext === '.jpg' || ext === '.jpeg') return { kind: 'image', mimeType: 'image/jpeg', ext }
    if (ext === '.webp') return { kind: 'image', mimeType: 'image/webp', ext }
    if (ext === '.gif') return { kind: 'image', mimeType: 'image/gif', ext }
    if (ext === '.svg') return { kind: 'image', mimeType: 'image/svg+xml', ext }
    if (ext === '.mp4' || ext === '.m4v') return { kind: 'video', mimeType: 'video/mp4', ext }
    if (ext === '.mov') return { kind: 'video', mimeType: 'video/quicktime', ext }
    if (ext === '.webm') return { kind: 'video', mimeType: 'video/webm', ext }
    if (ext === '.txt' || ext === '.json' || ext === '.yaml' || ext === '.yml' || ext === '.csv' || ext === '.html' || ext === '.py' || ext === '.js' || ext === '.ts' || ext === '.css') {
      return { kind: 'text', mimeType: 'text/plain; charset=utf-8', ext }
    }
    return { kind: 'binary', mimeType: 'application/octet-stream', ext: ext || '.bin' }
  }

  orca.panels.handle('muse.prepareMedia', async ({ sessionId, isPrimary, msgId, mediaKey, kind, label, mimeType, blobUrl, path: sandboxPath }) => {
    const cacheKey = createHash('sha256').update(`${sessionId}::${mediaKey}`).digest('hex').slice(0, 16)
    const ext = kind === 'video' ? '.mp4' : '.jpg'
    const destPath = join(mediaCacheDir(), `${cacheKey}${ext}`)

    try {
      await mkdir(mediaCacheDir(), { recursive: true })
      let size = 0
      let resolvedMime = mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg')

      if (existsSync(destPath)) {
        const st = await stat(destPath)
        if (st.size > 0) size = st.size
      }
      if (!size) {
        const ex = await bridge.extractBlobToFile({
          sessionId,
          isPrimary,
          msgId,
          kind,
          preferredBlobUrl: blobUrl,
          sandboxPath,
          destPath,
        })
        if (!ex.ok) {
          return {
            ok: false,
            cacheKey: null,
            size: 0,
            mimeType: resolvedMime,
            totalChunks: 0,
            chunkBytes: DEFAULT_CHUNK_BYTES,
            error: ex.error || '无法读取媒体文件',
          }
        }
        size = ex.size
        if (ex.mimeType) resolvedMime = ex.mimeType
      }

      let playPath = destPath
      if (kind === 'video' && existsSync(destPath)) {
        // Ensure web-playable H.264/yuv420p + faststart if source is HEVC/hvc1 or incompatible codec
        const ffprobeBin = existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe'
        const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
        const probe = await execFileAsync(
          ffprobeBin,
          ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'default=noprint_wrappers=1:nokey=1', destPath],
          { timeout: 4000 }
        ).catch(() => null)
        const lines = (probe?.stdout || '').trim().split(/\s+/)
        const codec = (lines[0] || '').toLowerCase()
        const pixFmt = (lines[1] || '').toLowerCase()
        if (codec && (codec !== 'h264' || (pixFmt && pixFmt !== 'yuv420p'))) {
          const compatPath = join(mediaCacheDir(), `${cacheKey}-h264.mp4`)
          if (!existsSync(compatPath)) {
            await execFileAsync(
              ffmpegBin,
              ['-y', '-i', destPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', compatPath],
              { timeout: 25000 }
            ).catch(() => null)
          }
          if (existsSync(compatPath)) {
            const cst = await stat(compatPath).catch(() => null)
            if (cst && cst.size > 0) {
              playPath = compatPath
              size = cst.size
              resolvedMime = 'video/mp4'
            }
          }
        }
      }

      mediaFiles.set(cacheKey, { path: playPath, mimeType: resolvedMime, size, label: label || `${cacheKey}${ext}` })
      return {
        ok: true,
        cacheKey,
        size,
        mimeType: resolvedMime,
        totalChunks: Math.max(1, Math.ceil(size / DEFAULT_CHUNK_BYTES)),
        chunkBytes: DEFAULT_CHUNK_BYTES,
      }
    } catch (err: any) {
      return {
        ok: false,
        cacheKey: null,
        size: 0,
        mimeType: mimeType || 'video/mp4',
        totalChunks: 0,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        error: String(err?.message || err || '读取失败'),
      }
    }
  })

  orca.panels.handle('muse.readSandboxFile', async ({ sandboxPath, label }) => {
    const clean = String(sandboxPath || '').trim()
    const info = classifySandboxFile(clean)
    const fileName = basename(clean.replace(/^sandbox:\/\//i, '')) || label || 'muse-file'
    const cacheKey = createHash('sha256').update(`sandbox::${clean}`).digest('hex').slice(0, 16)
    const destPath = join(mediaCacheDir(), `sb-${cacheKey}${info.ext}`)

    try {
      await mkdir(mediaCacheDir(), { recursive: true })
      let size = 0
      if (existsSync(destPath)) {
        const st = await stat(destPath)
        if (st.size > 0) size = st.size
      }
      if (!size) {
        const res = await bridge.readSandboxFile({ sandboxPath: clean, destPath })
        if (!res.ok) {
          return {
            ok: false,
            cacheKey: null,
            name: fileName,
            kind: info.kind,
            mimeType: info.mimeType,
            size: 0,
            error: res.error || '无法从 Muse 拉取该文件',
          }
        }
        size = res.size
      }

      mediaFiles.set(cacheKey, { path: destPath, mimeType: info.mimeType, size, label: fileName })

      if (info.kind === 'markdown' || info.kind === 'text') {
        if (size <= 36 * 1024) {
          const text = await readFile(destPath, 'utf8')
          return {
            ok: true,
            cacheKey,
            name: fileName,
            kind: info.kind,
            mimeType: info.mimeType,
            size,
            text,
          }
        }
        return {
          ok: true,
          cacheKey,
          name: fileName,
          kind: info.kind,
          mimeType: info.mimeType,
          size,
          chunked: true,
          totalChunks: Math.max(1, Math.ceil(Math.min(size, 512 * 1024) / DEFAULT_CHUNK_BYTES)),
          chunkBytes: DEFAULT_CHUNK_BYTES,
        }
      }

      return {
        ok: true,
        cacheKey,
        name: fileName,
        kind: info.kind,
        mimeType: info.mimeType,
        size,
        chunked: true,
        totalChunks: Math.max(1, Math.ceil(size / DEFAULT_CHUNK_BYTES)),
        chunkBytes: DEFAULT_CHUNK_BYTES,
      }
    } catch (err: any) {
      return {
        ok: false,
        cacheKey: null,
        name: fileName,
        kind: info.kind,
        mimeType: info.mimeType,
        size: 0,
        error: String(err?.message || err || '同步文件失败'),
      }
    }
  })

  orca.panels.handle('muse.readMediaChunk', async ({ cacheKey, chunkIndex, chunkBytes }) => {
    const entry = mediaFiles.get(cacheKey)
    if (!entry || !existsSync(entry.path)) {
      const err: any = new Error('Cached media not found')
      err.code = 'invalid_params'
      throw err
    }
    const perChunk = Math.min(Math.max(Number(chunkBytes) || DEFAULT_CHUNK_BYTES, 4096), 42 * 1024)
    const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0))
    const st = await stat(entry.path)
    const totalChunks = Math.max(1, Math.ceil(st.size / perChunk))
    const offset = idx * perChunk
    if (offset >= st.size) {
      return { chunkIndex: idx, totalChunks, base64: '', size: st.size }
    }
    const toRead = Math.min(perChunk, st.size - offset)
    const fh = await open(entry.path, 'r')
    try {
      const buf = Buffer.alloc(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, offset)
      return {
        chunkIndex: idx,
        totalChunks,
        base64: buf.subarray(0, bytesRead).toString('base64'),
        size: st.size,
      }
    } finally {
      await fh.close()
    }
  })

  // Hands a downloaded file to the system. Only plain media and documents
  // (see open-policy.mjs) go to the default app; anything else is shown in
  // Finder with `open -R` so a .command/.sh/.app/.webloc/… can never run.
  orca.panels.handle('muse.openMediaSystem', async ({ cacheKey, saveToDownloads, label }) => {
    const entry = mediaFiles.get(cacheKey)
    if (!entry || !existsSync(entry.path)) return { ok: false, reason: '缓存文件不存在' }
    try {
      // Only a regular file in the cache is ever copied or handed to `open`.
      const st = await lstat(entry.path).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        orca.log(`openMediaSystem refused ${entry.path}: not a regular file`)
        return { ok: false, reason: '缓存文件不是普通文件' }
      }
      if (saveToDownloads) {
        const isVideo = entry.mimeType.includes('video')
        const destDir = join(userPaths().downloadDir, isVideo ? '视频' : 'Muse')
        await mkdir(destDir, { recursive: true })
        const origExt = extname(entry.path) || (isVideo ? '.mp4' : '')
        const safeBase = String(label || entry.label || cacheKey)
          .replace(/[\/\\:*?"<>|]/g, '_')
          .slice(0, 80)
        const finalName = extname(safeBase) ? safeBase : `${safeBase}${origExt}`
        const savedPath = join(destDir, finalName)
        await copyRegularFile(entry.path, savedPath)
        let revealed = false
        if (process.platform === 'darwin') {
          revealed = await systemOpen(['-R', savedPath]).then(() => true, () => false)
        }
        return { ok: true, savedPath, revealed }
      }
      if (process.platform !== 'darwin') return { ok: false, reason: '仅支持 macOS' }
      const decision = decideOpenAction(entry.path, st)
      if (decision.action === 'refuse') {
        orca.log(`openMediaSystem refused ${entry.path}: ${decision.reason}`)
        return { ok: false, reason: decision.reason }
      }
      if (decision.action === 'reveal') {
        orca.log(`openMediaSystem revealed instead of opening ${entry.path}: ${decision.reason}`)
        await systemOpen(['-R', entry.path])
        return { ok: true, revealed: true, reason: decision.reason }
      }
      await systemOpen([entry.path])
      return { ok: true }
    } catch (err: any) {
      return { ok: false, reason: String(err?.message || err || '打开失败') }
    }
  })

  orca.panels.handle('muse.send', async ({ sessionId, isPrimary, newChat, text }): Promise<MuseSendResult> => {
    activeRunningSessionId = newChat ? '__new__' : (sessionId || '__primary__')
    orca.panels.post('muse.stream', {
      sessionId: sessionId || null,
      text: '',
      isStreaming: true,
    })

    try {
      const res = await bridge.sendMessage({
        sessionId,
        isPrimary,
        newChat,
        text,
        onProgress(ev) {
          orca.panels.post('muse.stream', {
            sessionId: ev.sessionId,
            text: ev.text,
            isStreaming: ev.isStreaming,
          })
        },
      })
      activeRunningSessionId = null
      if (res.sessionId) {
        void orca.storage.set('selectedSessionId', res.sessionId).catch(() => {})
      }
      const doneEvent: any = {
        sessionId: res.sessionId,
        text: res.reply || '',
        isStreaming: false,
        done: true,
      }
      if (res.error) doneEvent.error = res.error
      orca.panels.post('muse.stream', doneEvent)
      if (res.ok && res.reply) {
        void orca.host
          .call('notifications.show', {
            title: 'Muse 已回复',
            body: res.reply.replace(/\s+/g, ' ').slice(0, 90),
          })
          .catch(() => {})
      }
      return res
    } catch (err: any) {
      activeRunningSessionId = null
      const msg = String(err?.message || err || '发送失败')
      orca.panels.post('muse.stream', {
        sessionId: sessionId || null,
        text: '',
        isStreaming: false,
        done: true,
        error: msg,
      })
      return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: msg }
    }
  })

  orca.panels.handle('muse.openWorkbench', async (input) => {
    const filePath = join(CONFIG_DIR, 'workbench.musechat')
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
    await writeFile(
      filePath,
      JSON.stringify({ type: 'muse-browser', version: 1, sessionId: input?.sessionId || null }, null, 2) + '\n',
      'utf8'
    )
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(['plugin', 'open', pluginKey, '--editor', filePath, '--json'], 12000)
    return { ok: res.ok }
  })

  orca.panels.handle('muse.openInChrome', async (input) => {
    const url = input?.sessionId && !input?.isPrimary
      ? `https://muse.ai/thread/${encodeURIComponent(input.sessionId)}`
      : 'https://muse.ai/'
    try {
      if (process.platform === 'darwin') {
        await execFileAsync('open', ['-a', 'Google Chrome', url], { timeout: 6000 })
        return { ok: true }
      }
      return { ok: false }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('muse.targets', async (): Promise<OrcaDispatchTargets> => {
    const [focused, wsRes, agentsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
      orca.host.call('agents.list').catch(() => null),
    ])
    const ws = focused?.workspaceId ? (wsRes?.workspaces || []).find((w: any) => w.id === focused.workspaceId) : null
    const terminals: { id: string; title: string; agent: string }[] = []
    const seen = new Set<string>()
    for (const a of agentsRes?.agents || []) {
      if (!a?.terminalId || seen.has(a.terminalId)) continue
      seen.add(a.terminalId)
      terminals.push({ id: a.terminalId, title: String(a.title || a.agent || 'Agent'), agent: String(a.agent || 'agent') })
    }
    for (const t of focused?.terminals || []) {
      if (!t?.id || seen.has(t.id)) continue
      seen.add(t.id)
      terminals.push({ id: t.id, title: String(t.title || 'Terminal'), agent: 'terminal' })
    }
    // Focused but not in this Orca's list: a workspace on a paired Orca server.
    const onPairedServer = Boolean(focused?.workspaceId && wsRes && !ws)
    const hostId = ws?.hostId ? String(ws.hostId) : onPairedServer ? '已配对的 Orca 服务器' : null
    const saved = await orca.storage.get('dispatchAgent').catch(() => null)
    const agents = [...new Set([...DISPATCH_AGENTS, ...(agentsRes?.agents || []).map((a: any) => String(a?.agent || '')).filter((a: string) => AGENT_NAME_RE.test(a))])]
    return {
      pairedServer: onPairedServer,
      workspaceId: focused?.workspaceId || null,
      workspaceName: focused?.displayName || ws?.name || null,
      workspacePath: ws?.path || null,
      hostId,
      isRemote: Boolean(hostId && hostId !== 'local'),
      agent: typeof saved === 'string' && AGENT_NAME_RE.test(saved) ? saved : 'antigravity',
      agents,
      terminals,
    }
  })

  async function findWorkspace(workspaceId?: string, workspacePath?: string): Promise<any | null> {
    const wsRes = await orca.host.call('workspace.list').catch(() => null)
    const rows = wsRes?.workspaces || []
    return rows.find((w: any) => workspaceId && w.id === workspaceId) || rows.find((w: any) => workspacePath && w.path === workspacePath) || null
  }

  // Same rule as Orca's own host API: identity:… stays as is, anything else is an id.
  function worktreeSelector(id: string): string {
    return id.startsWith('identity:') ? id : `id:${id}`
  }

  // A workspace on a paired Orca server (`orca environment list`, e.g. a Mac)
  // has that server's id: neither this Orca's host API nor the local CLI knows
  // it. Ask each saved server, all at once, which one has it.
  const workspaceEnvironments = new Map<string, { id: string; name: string }>()
  async function findWorkspaceEnvironment(workspaceId: string): Promise<{ id: string; name: string } | null> {
    const known = workspaceEnvironments.get(workspaceId)
    if (known) return known
    const list = await orcaCli(['environment', 'list', '--json'], 8000).catch(() => null)
    const envs: any[] = list?.ok && Array.isArray(list.data?.result?.environments) ? list.data.result.environments : []
    const selector = worktreeSelector(workspaceId)
    const hits = await Promise.all(
      envs
        .filter((e) => typeof e?.id === 'string' && e.id)
        .slice(0, 8)
        .map(async (e) => {
          const res = await orcaCli(['worktree', 'show', '--environment', e.id, '--worktree', selector, '--json'], 15000).catch(() => null)
          return res?.ok && res.data?.result?.worktree ? { id: String(e.id), name: String(e.name || e.id) } : null
        })
    )
    const found = hits.find(Boolean) || null
    if (found) workspaceEnvironments.set(workspaceId, found)
    return found
  }

  // Agent chats already open in a workspace, newest first: the first one is
  // what the user was last talking to there ("当前对话").
  orca.panels.handle('muse.chats', async ({ workspaceId }: any): Promise<{ chats: DispatchChat[]; environment: string | null; terminals?: { id: string; title: string; agent: string }[] }> => {
    const id = typeof workspaceId === 'string' ? workspaceId : ''
    if (!id) return { chats: [], environment: null }
    const ws = await findWorkspace(id)
    const env = ws ? null : await findWorkspaceEnvironment(id)
    const where = [...(env ? ['--environment', env.id] : []), '--worktree', worktreeSelector(id)]
    // This Orca's host API only sees its own terminals: a paired server's
    // are listed by the CLI, on that server.
    const [res, termRes] = await Promise.all([
      orcaCli(['agent', 'list', ...where, '--json'], 15000).catch(() => null),
      env ? orcaCli(['terminal', 'list', ...where, '--limit', '20', '--json'], 15000).catch(() => null) : Promise.resolve(null),
    ])
    const agents: any[] = res?.ok && Array.isArray(res.data?.result?.agents) ? res.data.result.agents : []
    const chats = agents
      .filter((a) => a?.kind === 'chat' && typeof a.orcaSessionId === 'string' && a.orcaSessionId)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, 6)
      .map((a) => ({
        id: String(a.orcaSessionId),
        agent: String(a.agent || 'agent'),
        title: String(a.title || a.workspace || '').slice(0, 60),
        state: String(a.state || ''),
        snippet: String(a.lastAssistantMessage || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        updatedAt: Number(a.updatedAt) || 0,
      }))
    if (!env) return { chats, environment: null }
    const rows: any[] = termRes?.ok && Array.isArray(termRes.data?.result?.terminals) ? termRes.data.result.terminals : []
    const terminals = rows
      .filter((t) => typeof t?.handle === 'string' && t.handle && t.handle.length <= 1024)
      .slice(0, 8)
      .map((t) => ({ id: String(t.handle), title: String(t.title || t.paneTitle || 'Terminal').slice(0, 60), agent: 'terminal' }))
    return { chats, environment: env.name, terminals }
  })

  // Pulls each Muse file into <Downloads>/Muse (the same folder muse_read_file
  // uses); text files up to 64 KiB come back as text for the prompt.
  async function collectDispatchFiles(attachments: DispatchAttachment[]): Promise<DispatchFile[]> {
    const saveDir = join(downloadDir(), 'Muse')
    const out: DispatchFile[] = []
    for (const a of (Array.isArray(attachments) ? attachments : []).slice(0, 8)) {
      const sandboxPath = String(a?.path || '').trim()
      if (!sandboxPath) continue
      const name = sanitizeFileName(basename(sandboxPath.replace(/^sandbox:\/\//i, '')))
      const label = String(a?.label || name)
      const wantText = TEXT_EXTS.has(extname(name).toLowerCase()) || /^text\/|markdown|json/.test(String(a?.mimeType || ''))
      try {
        await mkdir(saveDir, { recursive: true })
        const destPath = await resolveSafeSavePath({ baseDir: saveDir, requested: undefined, defaultName: name })
        const res = await bridge.readSandboxFile({ sandboxPath, destPath, baseDir: saveDir, wantText })
        if (!res.ok) {
          out.push({ label, name, sandboxPath, localPath: null, text: null, error: res.error || '同步失败' })
          continue
        }
        out.push({ label, name, sandboxPath, localPath: destPath, text: wantText && typeof res.text === 'string' ? res.text : null })
      } catch (err: any) {
        out.push({ label, name, sandboxPath, localPath: null, text: null, error: String(err?.message || err) })
      }
    }
    return out
  }

  orca.panels.handle('muse.dispatch', async ({ text, note, mode, terminalId, chatId, workspaceId, workspacePath, attachments, agent }: any) => {
    const cleanReply = String(text || '').trim()
    const atts: DispatchAttachment[] = Array.isArray(attachments) ? attachments : []
    if (!cleanReply && !atts.length) return { ok: false, error: '没有可派发的内容' }

    const ws = await findWorkspace(workspaceId, workspacePath)
    // Not in this Orca's list: it may live on a paired Orca server.
    const env = (mode === 'chat' || mode === 'existing' || mode === 'terminal') && !ws && workspaceId ? await findWorkspaceEnvironment(String(workspaceId)) : null
    const hostId = env ? `environment:${env.name}` : ws?.hostId ? String(ws.hostId) : 'local'
    // A workspace on an SSH host or a paired Orca server: local file paths do
    // not reach it. SSH hosts go through the host API, paired servers through
    // `orca agent launch --environment`.
    const remote = hostId !== 'local'
    const files = await collectDispatchFiles(atts)
    let prompt = buildDispatchPrompt(cleanReply, String(note || ''), files, remote)

    const validArgAgent = typeof agent === 'string' && AGENT_NAME_RE.test(agent) ? agent : ''
    const savedAgent = await orca.storage.get('dispatchAgent').catch(() => null)
    const chosenAgent = validArgAgent
      || (typeof savedAgent === 'string' && AGENT_NAME_RE.test(savedAgent) ? savedAgent : 'antigravity')
    if (validArgAgent) void orca.storage.set('dispatchAgent', validArgAgent).catch(() => {})

    let spilled: string | null = null
    if (!remote && prompt.length > LOCAL_PROMPT_MAX) {
      spilled = await spillPromptToFile(prompt, downloadDir()).catch(() => null)
      if (spilled) prompt = `${String(note || '').trim() || '请基于 Muse 的方案/内容继续执行。'}\n\n完整内容（含 Muse 生成的文件）在本机文件：${spilled}\n请先读取该文件再开始。`
    }
    const failed = files.filter((f) => f.error).map((f) => f.name)
    const notes: string[] = []
    if (files.length) notes.push(`附带 ${files.length - failed.length}/${files.length} 个文件`)
    if (failed.length) notes.push(`未同步：${failed.join('、')}`)

    try {
      if (mode === 'terminal' && terminalId && env) {
        if (prompt.length > LOCAL_PROMPT_MAX) notes.push(`内容超过 ${LOCAL_PROMPT_MAX} 字已截断`)
        const res = await orcaCli(
          ['terminal', 'send', '--environment', env.id, '--terminal', String(terminalId), '--text', clipPrompt(prompt, LOCAL_PROMPT_MAX, 'Muse 对话原文'), '--enter', '--json'],
          30000
        )
        if (res.ok) return { ok: true, note: [`已发到 ${env.name} 的终端`, ...notes].join('，') }
        const why = String(res.data?.error?.message || res.code || '未知错误')
        orca.log(`dispatch: terminal send on ${env.name} failed (${res.code})`)
        return { ok: false, error: `发送到 ${env.name} 的终端失败：${why}` }
      }
      if (mode === 'terminal' && terminalId) {
        const res = await orca.host.call('terminal.sendText', {
          terminalId,
          text: remote ? clipPrompt(prompt, LOCAL_PROMPT_MAX, 'Muse 对话原文') : prompt,
          enter: true,
        })
        return res?.accepted
          ? { ok: true, note: notes.join('，') }
          : { ok: false, note: notes.join('，'), error: '终端没有接收' }
      }
      if (mode === 'existing') {
        const sessionId = String(chatId || '').replace(/^orca_session_id:/, '')
        if (!/^[0-9a-z-]{8,80}$/i.test(sessionId)) return { ok: false, error: '没有选中要派发的对话' }
        const body = remote ? clipPrompt(prompt, LOCAL_PROMPT_MAX, 'Muse 对话原文') : prompt
        if (remote && prompt.length > LOCAL_PROMPT_MAX) notes.push(`内容超过 ${LOCAL_PROMPT_MAX} 字已截断`)
        const res = await orcaCli(
          ['agent', 'send', ...(env ? ['--environment', env.id] : []), `orca_session_id:${sessionId}`, '--text', body, '--json'],
          30000
        )
        if (res.ok) return { ok: true, note: notes.join('，') }
        const why = String(res.data?.error?.message || res.code || '未知错误')
        orca.log(`dispatch: agent send to ${sessionId}${env ? ` on ${env.name}` : ''} failed (${res.code})`)
        return { ok: false, error: `发送到对话失败：${why}` }
      }
      if (mode !== 'chat' || !(ws || workspaceId || workspacePath)) return { ok: false, error: '没有找到目标工作区' }

      if (env) {
        const res = await orcaCli(
          ['agent', 'launch', '--environment', env.id, '--agent', chosenAgent, '--worktree', worktreeSelector(String(workspaceId)), '--surface', 'chat', '--prompt', clipPrompt(prompt, LOCAL_PROMPT_MAX, 'Muse 对话原文'), '--json'],
          45000
        )
        if (prompt.length > LOCAL_PROMPT_MAX) notes.push(`内容超过 ${LOCAL_PROMPT_MAX} 字已截断`)
        if (res.ok) return { ok: true, note: [`已在 ${env.name} 上启动 ${chosenAgent}`, ...notes].join('，') }
        orca.log(`dispatch: agent launch on environment ${env.name} failed (${res.code})`)
        return { ok: false, error: `在 ${env.name} 上启动 ${chosenAgent} 失败：${res.code || '未知错误'}` }
      }
      if (!remote) {
        const selector = workspacePath || ws?.path ? `path:${workspacePath || ws?.path}` : `id:${workspaceId}`
        const res = await orcaCli(
          ['agent', 'launch', '--agent', chosenAgent, '--worktree', selector, '--surface', 'chat', '--prompt', prompt, '--focus', '--json'],
          30000
        )
        if (res.ok) return { ok: true, note: notes.join('，') }
        orca.log(`dispatch: orca agent launch failed (${res.code}), falling back to host agent.launch`)
      }
      const id = ws?.id || workspaceId
      if (!id) return { ok: false, error: '远程工作区缺少 workspaceId' }
      const res = await orca.host.call('agent.launch', {
        workspaceId: id,
        agent: chosenAgent,
        prompt: clipPrompt(prompt, HOST_PROMPT_MAX, spilled || (remote ? 'Muse 对话原文' : '')),
      })
      if (prompt.length > HOST_PROMPT_MAX) notes.push('内容超过 4000 字已截断')
      return { ok: Boolean(res?.terminalId), note: notes.join('，') }
    } catch (err: any) {
      const msg = String(err?.message || err || '派发失败')
      orca.log(`dispatch failed on host ${hostId}: ${msg}`)
      return { ok: false, error: msg }
    }
  })
}

// Copies through descriptors, never by path: the source is opened without
// following symlinks and must be a regular file; the bytes go to an exclusive
// temp file next to the destination that is renamed into place.
async function copyRegularFile(src: string, dest: string): Promise<void> {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const input = await open(src, fsConstants.O_RDONLY | noFollow)
  try {
    const st = await input.stat()
    if (!st.isFile()) throw new Error('source is not a regular file')
    const existing = await lstat(dest).catch(() => null)
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error('destination is not a regular file')
    const tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.part`)
    let output = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600)
    try {
      await pipeline(input.createReadStream({ autoClose: false }), output.createWriteStream({ autoClose: false }))
      await output.close()
      output = null as any
      await rename(tmp, dest)
    } catch (err) {
      if (output) await output.close().catch(() => {})
      await rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  } finally {
    await input.close().catch(() => {})
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  registerWorkerHandlers(orca)
}
