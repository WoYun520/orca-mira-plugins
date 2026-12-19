import type { MuseActiveEngine, MuseEnginePref, MuseMessage, MuseSession } from './protocol'

export interface PageRunner {
  ensureConnectedPage(): Promise<{ port: number; mode: string; wsUrl: string; url: string; targetId: string }>
  evaluate(expression: string, timeoutMs?: number): Promise<{ value: any; page: { port: number; mode: string; url: string; targetId: string } }>
  startLogin(opts?: { onLoggedIn?: () => void; onLoginFailed?: (reason: string) => void }): Promise<{ ok: boolean; mode: string; port?: number }>
  stopRunningEngine(): Promise<{ stopped: boolean; reason?: string } | void>
  getMode(): Promise<string>
  isHeadlessReady?: () => Promise<boolean>
  scheduleReaperOnExit?: () => void
  touch?: () => Promise<void>
  stats?: () => { cdpConnects: number; cdpCalls: number; hasPage: boolean; spawnedHere: boolean }
}

export interface MuseBridgeOptions {
  /** Where engine notices go (the worker passes orca.log; the MCP server uses stderr). */
  log?: (message: string) => void
  chromeBrowser?: PageRunner
  headlessBrowser?: PageRunner
  enginePref?: MuseEnginePref
  /** In-page poll interval while waiting for a reply (default 300 ms). */
  waitPollMs?: number
  /** Longest single in-page wait before control returns to the worker (default 15 s). */
  waitSegmentMs?: number
  /** Consecutive quiet polls before a reply counts as finished (default 3). */
  stableTicks?: number
  /** Path to the optional local chat history cache file. */
  cacheFile?: string
  replyTimeoutMs?: number
}

export interface MuseBridge {
  getEnginePref(): MuseEnginePref
  setEnginePref(pref: MuseEnginePref): void
  stats(): { evaluates: number; headless: any }
  scheduleReaperOnExit(): void
  checkStatus(): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    tabId: string | null
    url: string | null
  }>
  listSessions(opts?: { forceLive?: boolean }): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    sessions: MuseSession[]
  }>
  readHistory(opts: { sessionId: string; isPrimary?: boolean; forceLive?: boolean; limit?: number; afterId?: string; allowStale?: boolean }): Promise<{
    sessionId: string
    isPrimary: boolean
    messages: MuseMessage[]
    source: 'memory' | 'cache' | 'live'
    /** An outdated copy was returned (allowStale); ask again with forceLive. */
    stale?: boolean
    token?: string | null
  }>
  /** What can be shown without touching the browser (memory, or the cache file). */
  peek?(opts?: { sessionId?: string | null }): Promise<{ sessions: MuseSession[]; sessionId: string | null; messages: MuseMessage[] }>
  /** Fetches the chats that changed, so opening them is instant. */
  prefetch?(max?: number): Promise<number>
  clearCache?(): void | Promise<void>
  /** Moves the page to a chat in the background (live updates, images). */
  focusSession?(opts: { sessionId: string; isPrimary?: boolean }): Promise<void>
  syncSnapshot(opts?: { sessionId?: string | null; isPrimary?: boolean; token?: string | null; limit?: number }): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    sessions: MuseSession[]
    sessionId: string | null
    isPrimary: boolean
    messages: MuseMessage[]
    isGenerating: boolean
    transcriptStale: boolean
    token?: string | null
    unchanged?: boolean
  }>
  extractBlobToFile(opts: {
    sessionId: string
    isPrimary?: boolean
    msgId: string
    kind: 'video' | 'image'
    preferredBlobUrl?: string
    sandboxPath?: string
    destPath: string
    fastOnly?: boolean
  }): Promise<{ ok: boolean; size: number; mimeType: string; error?: string }>
  readSandboxFile(opts: {
    sandboxPath: string
    destPath: string
    maxBytes?: number
    /** When set, destPath's ancestors are verified to lie inside it right before the write. */
    baseDir?: string
    /** Return the downloaded bytes as `text` (UTF-8) when they fit in 64 KiB. */
    wantText?: boolean
  }): Promise<{ ok: boolean; size: number; resolvedPath?: string; text?: string; error?: string }>
  sendMessage(opts: {
    sessionId?: string | null
    isPrimary?: boolean
    newChat?: boolean
    text: string
    /** false skips the final transcript read (MCP callers only need the reply). */
    includeMessages?: boolean
    onProgress?: (ev: { sessionId: string | null; text: string; isStreaming: boolean }) => void
  }): Promise<{
    ok: boolean
    sessionId: string | null
    reply: string | null
    messages: MuseMessage[]
    error?: string
  }>
  startLogin(opts?: { onLoggedIn?: () => void; onLoginFailed?: (reason: string) => void }): Promise<{ ok: boolean; error?: string }>
  engineInfo?(): Promise<Record<string, unknown> | null>
  stopEngine(): Promise<{ ok: boolean; error?: string }>
}

export function createMuseBridge(options?: MuseBridgeOptions): MuseBridge
export function cleanMuseText(raw: string, widgetTexts?: Record<string, string> | null): string
export function extractWidgets(m: any): { texts: Record<string, string>; choices: { widgetId: string; kind: string; options: string[] }[]; attachments: import('./protocol').MuseAttachment[] }
export function describeNoComposer(data?: { isLoggedIn?: boolean; lang?: string; path?: string; url?: string }): string
