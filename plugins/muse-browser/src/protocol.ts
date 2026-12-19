export type MuseEnginePref = 'auto' | 'chrome' | 'headless'
export type MuseActiveEngine = 'chrome' | 'headless' | 'login' | 'none'

export interface MuseSession {
  sessionId: string
  title: string
  isPrimary: boolean
  pinned: boolean
  archived: boolean
  status: string
  snippet: string
  unreadCount: number
  createdAt: number
  updatedAt: number
  canSendMessages: boolean
}

export interface MuseMediaItem {
  mediaKey: string
  kind: 'video' | 'image' | 'file'
  label: string
  mimeType: string
  size?: number
  msgId: string
  blobUrl?: string
  posterBlobUrl?: string
  path?: string
}

export interface MuseMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string | null
  isStreaming: boolean
  media?: MuseMediaItem[]
  files?: { name: string; path?: string }[]
  imagesCount?: number
  /** Files Muse produced in an interactive card (a .md report, a .pdf...): sandbox:// paths. */
  attachments?: MuseAttachment[]
  /** Option-picker cards: the replies Muse offers. */
  choices?: { widgetId: string; kind: string; options: string[] }[]
}

export interface MuseAttachment {
  kind: 'file'
  label: string
  name: string
  path: string
  mimeType: string
  size?: number
}

export interface MuseBootstrapResult {
  connected: boolean
  needsLogin: boolean
  enginePref: MuseEnginePref
  activeEngine: MuseActiveEngine
  bridgeError: string | null
  sessions: MuseSession[]
  selectedSessionId: string | null
  messages: MuseMessage[]
  activeRunningSessionId: string | null
  stale?: boolean
}

export interface MuseHistoryResult {
  sessionId: string
  isPrimary: boolean
  messages: MuseMessage[]
  source: 'memory' | 'cache' | 'live'
  /** An outdated copy, shown at once; the panel refreshes it right after. */
  stale?: boolean
}

export interface MuseSyncResult {
  connected: boolean
  needsLogin: boolean
  enginePref: MuseEnginePref
  activeEngine: MuseActiveEngine
  bridgeError: string | null
  sessions: MuseSession[]
  sessionId: string | null
  isPrimary: boolean
  messages: MuseMessage[]
  isGenerating: boolean
  transcriptStale: boolean
  /** Opaque change token; pass it back as input.token to get `unchanged: true` cheaply. */
  token?: string | null
  /** True when nothing changed since the token the panel sent (sessions/messages omitted). */
  unchanged?: boolean
}

export interface MuseSendResult {
  ok: boolean
  sessionId: string | null
  reply: string | null
  messages: MuseMessage[]
  error?: string
}

/** An Orca agent chat open in the target workspace (from `orca agent list`). */
export interface DispatchChat {
  id: string
  agent: string
  title: string
  state: string
  snippet: string
  updatedAt: number
}

export interface OrcaDispatchTargets {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  /** `local`, `ssh:…` or `runtime:…` (a paired Orca server). */
  hostId?: string | null
  isRemote?: boolean
  /** The workspace is on a paired Orca server: its terminals come from `muse.chats`. */
  pairedServer?: boolean
  /** Agent a new chat is launched with, and the ones on offer. */
  agent?: string
  agents?: string[]
  terminals: { id: string; title: string; agent: string }[]
}

declare module 'orca' {
  interface PluginRequests {
    'muse.bootstrap': {
      input?: { forceLive?: boolean; enginePref?: MuseEnginePref }
      output: MuseBootstrapResult
    }
    'muse.peek': {
      input?: { sessionId?: string | null }
      output: { sessions: MuseSession[]; sessionId: string | null; messages: MuseMessage[] }
    }
    'muse.setEngine': {
      input: { enginePref: MuseEnginePref }
      output: { ok: boolean; enginePref: MuseEnginePref }
    }
    'muse.sessions': {
      input?: { forceLive?: boolean }
      output: {
        connected: boolean
        needsLogin: boolean
        enginePref: MuseEnginePref
        activeEngine: MuseActiveEngine
        bridgeError: string | null
        sessions: MuseSession[]
      }
    }
    'muse.history': {
      input: { sessionId: string; isPrimary?: boolean; forceLive?: boolean }
      output: MuseHistoryResult
    }
    'muse.sync': {
      input?: { sessionId?: string | null; isPrimary?: boolean; token?: string | null }
      output: MuseSyncResult
    }
    'muse.send': {
      input: { sessionId?: string | null; isPrimary?: boolean; newChat?: boolean; text: string }
      output: MuseSendResult
    }
    'muse.startLogin': {
      input?: Record<string, never>
      output: { ok: boolean; error?: string }
    }
    'muse.stopEngine': {
      input?: Record<string, never>
      output: { ok: boolean }
    }
    'muse.mediaPoster': {
      input: {
        sessionId: string
        isPrimary?: boolean
        msgId: string
        kind: 'video' | 'image'
        posterBlobUrl?: string
        blobUrl?: string
      }
      output: { dataUrl: string | null }
    }
    'muse.prepareMedia': {
      input: {
        sessionId: string
        isPrimary?: boolean
        msgId: string
        mediaKey: string
        kind: 'video' | 'image'
        label: string
        mimeType: string
        blobUrl?: string
        path?: string
      }
      output: {
        ok: boolean
        cacheKey: string | null
        size: number
        mimeType: string
        totalChunks: number
        chunkBytes: number
        error?: string
      }
    }
    'muse.readSandboxFile': {
      input: { sandboxPath: string; label?: string }
      output: {
        ok: boolean
        cacheKey: string | null
        name: string
        kind: 'markdown' | 'image' | 'video' | 'text' | 'binary'
        mimeType: string
        size: number
        text?: string
        chunked?: boolean
        totalChunks?: number
        chunkBytes?: number
        error?: string
      }
    }
    'muse.readMediaChunk': {
      input: { cacheKey: string; chunkIndex: number; chunkBytes?: number }
      output: { chunkIndex: number; totalChunks: number; base64: string; size: number }
    }
    'muse.openMediaSystem': {
      input: { cacheKey: string; saveToDownloads?: boolean; label?: string }
      /** `revealed`: the type is not on the open whitelist, so the file was shown in Finder instead; `reason` says why or why it was refused. */
      output: { ok: boolean; savedPath?: string; revealed?: boolean; reason?: string }
    }
    'muse.openWorkbench': {
      input?: { sessionId?: string | null }
      output: { ok: boolean }
    }
    'muse.openInChrome': {
      input?: { sessionId?: string | null; isPrimary?: boolean }
      output: { ok: boolean }
    }
    'muse.targets': {
      input?: Record<string, never>
      output: OrcaDispatchTargets
    }
    'muse.chats': {
      input: { workspaceId: string }
      output: { chats: DispatchChat[]; environment: string | null; terminals?: { id: string; title: string; agent: string }[] }
    }
    'muse.dispatch': {
      input: {
        text: string
        note?: string
        /** chat: a new agent chat; existing: send to the open chat `chatId`. */
        mode: 'terminal' | 'chat' | 'existing'
        terminalId?: string
        chatId?: string
        workspaceId?: string
        workspacePath?: string
        attachments?: MuseAttachment[]
        agent?: string
      }
      output: { ok: boolean; note?: string; error?: string }
    }
  }

  interface PluginPanelEvents {
    'muse.stream': {
      sessionId: string | null
      text: string
      isStreaming: boolean
      done?: boolean
      error?: string
    }
    'muse.loginComplete': {
      ok: boolean
    }
  }
}
