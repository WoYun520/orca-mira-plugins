import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogin, GrokBotClient, pollLogin, type Bot, type BotEvent, type TranscriptEntry } from './vendor/grok-bot-sdk/sdk.mjs'
import type { GrokBotItem, GrokReceipt, GrokReply } from './protocol'
import { keepAliveFetch } from './keepalive-fetch.mjs'

/** Key of the one secret this plugin keeps in Orca's encrypted store (`secrets:own`). */
export const SDK_CREDENTIALS_SECRET_KEY = 'sdk.credentials'
/** Where releases before 0.6.1 kept the OAuth tokens in plaintext. Read once to migrate, never written. */
export const LEGACY_CREDENTIALS_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'credentials.json')

export interface SdkCredentials {
  accessToken: string
  refreshToken?: string
  selectedTeamId?: number
}

/** The subset of Orca's SecretsApi the session manager needs. */
export interface SecretsLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export function parseSdkCredentials(raw: unknown): SdkCredentials | null {
  let obj: any = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object' || typeof obj.accessToken !== 'string' || !obj.accessToken.trim()) return null
  const creds: SdkCredentials = { accessToken: obj.accessToken.trim() }
  if (typeof obj.refreshToken === 'string' && obj.refreshToken) creds.refreshToken = obj.refreshToken
  if (typeof obj.selectedTeamId === 'number' && Number.isFinite(obj.selectedTeamId)) creds.selectedTeamId = obj.selectedTeamId
  return creds
}

export interface SdkClientLike {
  getMe(): Promise<Record<string, unknown>>
  listBots(): Promise<{ bots: Bot[] }>
  listAgentStatuses(agentIds?: string[]): Promise<{ statuses: any[] }>
  listTranscript(options: { botId: string; sessionId?: string; limit?: number; beforeSeq?: string }): Promise<{
    generation: number
    entries: TranscriptEntry[]
  }>
  sendMessage(options: { botId: string; sessionId?: string; text: string; messageId?: string }): Promise<{
    botId: string
    messageId: string
    delivery: string
    dispatched: boolean
  }>
  watchBot(options: {
    botId: string
    sessionId?: string
    cursor?: { generation: number; afterUpdatedSeq: string }
    signal?: AbortSignal
  }): AsyncGenerator<BotEvent, void, unknown>
}

export function extractTextFromBody(body: Record<string, any> | null | undefined): string {
  if (!body || typeof body !== 'object') return ''
  if (body.kind === 'send-message') {
    if (typeof body.message?.content === 'string') return body.message.content
    if (typeof body.message?.text === 'string') return body.message.text
  }
  if (typeof body.content === 'string') return body.content
  if (typeof body.text === 'string') return body.text
  if (typeof body.message?.content === 'string') return body.message.content
  return ''
}

export function isUserTranscriptBody(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false
  return body.kind === 'message' && body.role === 'user'
}

export function isBotReplyTranscriptBody(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false
  if (body.kind === 'send-message') return true
  if (body.kind === 'message' && body.role && body.role !== 'user') return true
  return false
}

function toTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return Date.now()
}

/**
 * Converts cloud TranscriptEntry rows (which arrive newest-first from listTranscript)
 * into chronological GrokReceipt turns compatible with the Orca plugin UI.
 */
export function transcriptToReceipts(
  entries: TranscriptEntry[],
  botId: string,
  botName: string
): { receipts: GrokReceipt[]; lastUpdatedSeq: string; oldestSeq: string | null } {
  const sorted = [...entries].sort((a, b) => {
    const sa = BigInt(a.seq || '0')
    const sb = BigInt(b.seq || '0')
    return sa < sb ? -1 : sa > sb ? 1 : 0
  })

  let maxUpdatedSeq = '0'
  let oldestSeq: string | null = null
  for (const e of sorted) {
    if (e.seq && (oldestSeq === null || BigInt(e.seq) < BigInt(oldestSeq))) {
      oldestSeq = String(e.seq)
    }
    const u = BigInt(e.updatedSeq || e.seq || '0')
    if (u > BigInt(maxUpdatedSeq)) maxUpdatedSeq = u.toString()
  }

  const turns: GrokReceipt[] = []
  const byRequestId = new Map<string, GrokReceipt>()

  for (const entry of sorted) {
    const body = entry.body as Record<string, any> | null
    if (!body) continue
    const text = extractTextFromBody(body).trim()
    if (!text) continue

    const ts = toTimestampMs(body.timestampMs ?? body.createdAtMs ?? body.createdAt)
    const reqId = typeof body.requestId === 'string' && body.requestId ? body.requestId : ''
    const eid = entry.entryId || (typeof body.id === 'string' ? body.id : `seq-${entry.seq}`)

    if (isUserTranscriptBody(body)) {
      const turn: GrokReceipt = {
        id: reqId || eid,
        accountId: 'sdk',
        botId,
        botName,
        text,
        files: [],
        status: 'sent',
        phase: 'done',
        createdAt: ts,
        sentAt: ts,
        replies: [],
        error: null,
      }
      turns.push(turn)
      if (reqId) byRequestId.set(reqId, turn)
    } else if (isBotReplyTranscriptBody(body)) {
      const reply: GrokReply = { id: eid, text }
      let target: GrokReceipt | undefined = reqId ? byRequestId.get(reqId) : undefined
      if (!target && turns.length > 0) {
        const last = turns[turns.length - 1]
        // Attach to the immediately preceding user turn if close in time (within 10 minutes)
        if (last.text && ts - last.createdAt >= -5000 && ts - last.createdAt <= 10 * 60 * 1000) {
          target = last
        }
      }
      if (target) {
        const existingIdx = target.replies.findIndex((r) => r.id === reply.id)
        if (existingIdx >= 0) target.replies[existingIdx] = reply
        else target.replies.push(reply)
      } else {
        // Proactive cloud bot message (e.g. scheduled digest with no user prompt)
        const proactive: GrokReceipt = {
          id: eid,
          accountId: 'sdk',
          botId,
          botName,
          text: '',
          files: [],
          status: 'sent',
          phase: 'done',
          createdAt: ts,
          sentAt: ts,
          replies: [reply],
          error: null,
        }
        turns.push(proactive)
        if (reqId) byRequestId.set(reqId, proactive)
      }
    }
  }

  return { receipts: turns, lastUpdatedSeq: maxUpdatedSeq, oldestSeq }
}

export function normalizeSdkBot(
  b: Bot,
  meta: { pinnedSet: Set<string>; mainAgentId: string; statusById: Map<string, any> }
): GrokBotItem {
  const status = meta.statusById.get(b.id)
  const lastActivityMs = status?.client?.lastActivityAtMs ? Number(status.client.lastActivityAtMs) : 0
  return {
    id: b.id,
    accountId: 'sdk',
    accountName: 'Grok Bot SDK',
    sessionId: b.sessionId || '',
    name: b.name || b.id,
    description: (b.description || '').trim(),
    pinned: meta.pinnedSet.has(b.id),
    isMain: b.id === meta.mainAgentId,
    colorHex: /^#[0-9a-fA-F]{3,8}$/.test(String(b.avatar?.character?.baseHex || ''))
      ? String(b.avatar?.character?.baseHex)
      : '#6366F1',
    shape: b.avatarShape || b.avatar?.character?.shape || 'circle',
    isRunning: Boolean(status?.isRunning),
    unreadCount: Number(status?.client?.unreadCount || 0),
    lastActivityAtMs: Number.isFinite(lastActivityMs) ? lastActivityMs : 0,
  }
}

export interface SdkSessionManagerOptions {
  /** Orca's `orca.secrets` (the plugin declares `secrets:own`). */
  secrets: SecretsLike
  /** A plaintext credentials file an older release left; imported into secrets once, then deleted. `null` disables. */
  legacyCredentialsPath?: string | null
  log?: (message: string) => void
  /** Test hooks: the browser login flow and the SDK client factory. */
  login?: { createLogin: typeof createLogin; pollLogin: typeof pollLogin }
  createClient?: (creds: SdkCredentials) => SdkClientLike
}

const SECRET_CACHE_MS = 5000

type SecretRead = { ok: true; value: string | null } | { ok: false }

/**
 * Holds the SDK session for the worker. Credentials live only in Orca's
 * encrypted secrets (OS keyring); nothing here writes a plaintext file.
 */
export class SdkSessionManager {
  private readonly secrets: SecretsLike
  private readonly legacyPath: string | null
  private readonly log: (message: string) => void
  private readonly login: { createLogin: typeof createLogin; pollLogin: typeof pollLogin }
  private readonly createClient: (creds: SdkCredentials) => SdkClientLike
  private cached: { raw: string; client: SdkClientLike } | null = null
  private cachedAt = 0
  /** Bumped by every write; a read that started before a write never installs its stale result. */
  private generation = 0
  private legacyDone = false
  private legacyWork: Promise<void> | null = null
  private secretsErrorLogged = false
  /** Every write to the secret (login, logout, migration) runs through here, one at a time. */
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(options: SdkSessionManagerOptions) {
    this.secrets = options.secrets
    this.legacyPath = options.legacyCredentialsPath === undefined ? LEGACY_CREDENTIALS_PATH : options.legacyCredentialsPath
    this.log = options.log || (() => {})
    this.login = options.login || { createLogin, pollLogin }
    this.createClient =
      options.createClient ||
      ((creds) => {
        const opts: any = { accessToken: creds.accessToken, fetchImpl: keepAliveFetch }
        if (typeof creds.selectedTeamId === 'number') opts.teamId = creds.selectedTeamId
        return new GrokBotClient(opts)
      })
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(work, work)
    this.writeQueue = run.catch(() => {})
    return run
  }

  /** A failed read is reported as such, never as "no credentials": that would let a legacy import overwrite a stored account. Only an API `null` means absent. */
  private async readSecret(): Promise<SecretRead> {
    try {
      const value = await this.secrets.get(SDK_CREDENTIALS_SECRET_KEY)
      return { ok: true, value: value === null || value === undefined ? null : String(value) }
    } catch (err: any) {
      if (!this.secretsErrorLogged) {
        this.secretsErrorLogged = true
        this.log(`sdk: Orca secrets unavailable (${err?.code || err?.message || err}); the SDK engine stays off`)
      }
      return { ok: false }
    }
  }

  /**
   * One-time handling of a plaintext credentials file left by a release before
   * 0.6.1. With no stored secret it is imported (written, read back and
   * compared, then deleted). With a stored secret for the same token it is a
   * leftover of an interrupted import and is deleted; for a different token it
   * is left alone and logged. If the secret store refuses, the file stays as is
   * and is never used. Runs once per process (shared by concurrent callers).
   */
  private reconcileLegacyFile(stored: string | null): Promise<void> {
    if (this.legacyDone || !this.legacyPath) return Promise.resolve()
    if (!this.legacyWork) {
      this.legacyWork = this.reconcileLegacyFileOnce(stored).finally(() => {
        this.legacyWork = null
      })
    }
    return this.legacyWork
  }

  private async reconcileLegacyFileOnce(stored: string | null): Promise<void> {
    const legacyPath = this.legacyPath!
    if (!existsSync(legacyPath)) {
      this.legacyDone = true
      return
    }
    let fileCreds: SdkCredentials | null
    try {
      fileCreds = parseSdkCredentials(await readFile(legacyPath, 'utf8'))
    } catch {
      fileCreds = null
    }
    if (!fileCreds) {
      this.legacyDone = true
      this.log(`sdk: ignored unreadable legacy credentials file ${legacyPath}`)
      return
    }
    const serialized = JSON.stringify(fileCreds)
    const sameAsStored = (raw: string | null) => {
      const storedCreds = raw === null ? null : parseSdkCredentials(raw)
      return Boolean(storedCreds) && JSON.stringify(storedCreds) === serialized
    }
    if (stored !== null) {
      if (sameAsStored(stored)) {
        await this.removeLegacyFile('the same credentials are already in Orca secrets')
      } else {
        this.log(`sdk: legacy credentials file ${legacyPath} differs from what Orca secrets hold; left untouched and not used`)
      }
      this.legacyDone = true
      return
    }
    // The write runs in the same queue as logins and logouts, and re-reads the
    // key first: a login that landed since the read above wins over the file.
    const outcome = await this.enqueueWrite(async (): Promise<'written' | 'login-won' | 'refused' | 'read-failed'> => {
      const now = await this.readSecret()
      if (!now.ok) return 'read-failed'
      if (now.value !== null) return 'login-won'
      try {
        await this.secrets.set(SDK_CREDENTIALS_SECRET_KEY, serialized)
        return 'written'
      } catch (err: any) {
        this.log(`sdk: legacy credentials file not migrated (${err?.code || err?.message || err}); it was left untouched and is not used`)
        return 'refused'
      }
    })
    if (outcome === 'refused' || outcome === 'read-failed') return // not marked done: may clear up later
    if (outcome === 'login-won') {
      const now = await this.readSecret()
      if (now.ok && sameAsStored(now.value)) await this.removeLegacyFile('the same credentials are already in Orca secrets')
      else this.log(`sdk: a login completed while the legacy file was being checked; ${legacyPath} left untouched and not used`)
      this.legacyDone = true
      return
    }
    const check = await this.readSecret()
    if (!check.ok || check.value !== serialized) {
      this.log('sdk: credentials written to Orca secrets but the read-back did not match; the plaintext file was kept')
      this.legacyDone = true
      return
    }
    this.generation++
    await this.removeLegacyFile('migrated into Orca secrets')
    this.legacyDone = true
  }

  private async removeLegacyFile(why: string): Promise<void> {
    try {
      await unlink(this.legacyPath!)
      this.log(`sdk: removed the plaintext credentials file (${why})`)
    } catch (err: any) {
      this.log(`sdk: ${why}, but the plaintext file could not be removed (${err?.code || err?.message}); delete ${this.legacyPath} by hand`)
    }
  }

  async getClient(): Promise<SdkClientLike | null> {
    const now = Date.now()
    if (this.cached && now - this.cachedAt < SECRET_CACHE_MS) return this.cached.client
    const startGeneration = this.generation
    const first = await this.readSecret()
    if (!first.ok) {
      this.cached = null
      return null
    }
    let raw = first.value
    if (this.legacyPath && !this.legacyDone) {
      await this.reconcileLegacyFile(raw)
      if (raw === null) {
        const again = await this.readSecret()
        raw = again.ok ? again.value : null
      }
    }
    if (startGeneration !== this.generation && this.cached) {
      // A login landed meanwhile; what we read is stale. The next call sees the new secret.
      return this.cached.client
    }
    if (!raw) {
      this.cached = null
      return null
    }
    if (this.cached && this.cached.raw === raw) {
      this.cachedAt = now
      return this.cached.client
    }
    const creds = parseSdkCredentials(raw)
    if (!creds) {
      this.cached = null
      this.log('sdk: stored credentials are malformed; sign in again')
      return null
    }
    const client = this.createClient(creds)
    if (startGeneration !== this.generation) return client
    this.cached = { raw, client }
    this.cachedAt = now
    return client
  }

  invalidate(): void {
    this.cached = null
    this.cachedAt = 0
    this.legacyDone = false
  }

  async saveCredentials(creds: SdkCredentials): Promise<void> {
    const clean = parseSdkCredentials(creds)
    if (!clean) throw Object.assign(new Error('CREDENTIALS_INVALID'), { code: 'CREDENTIALS_INVALID' })
    const serialized = JSON.stringify(clean)
    try {
      await this.enqueueWrite(() => this.secrets.set(SDK_CREDENTIALS_SECRET_KEY, serialized))
    } catch (err: any) {
      throw Object.assign(new Error(`SECRETS_UNAVAILABLE: ${err?.message || err}`), { code: 'SECRETS_UNAVAILABLE' })
    }
    this.generation++
    this.invalidate()
    this.cached = { raw: serialized, client: this.createClient(clean) }
    this.cachedAt = Date.now()
  }

  async clearCredentials(): Promise<void> {
    await this.enqueueWrite(() => this.secrets.delete(SDK_CREDENTIALS_SECRET_KEY))
    this.generation++
    this.invalidate()
  }

  async refresh(): Promise<SdkClientLike | null> {
    this.invalidate()
    const client = await this.getClient()
    if (client) await client.getMe()
    return client
  }

  startBrowserLogin(onComplete: (ok: boolean, error?: string) => void): { loginUrl: string } {
    const flow = this.login.createLogin()
    void (async () => {
      try {
        const result = await this.login.pollLogin(flow, { maxAttempts: 120 })
        await this.saveCredentials({
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          selectedTeamId: typeof result.selectedTeamId === 'number' ? result.selectedTeamId : undefined,
        })
        await this.refresh().catch(() => null)
        onComplete(true)
      } catch (err: any) {
        await this.refresh().catch(() => null)
        onComplete(false, err?.code || err?.message || 'LOGIN_FAILED')
      }
    })()
    return { loginUrl: flow.loginUrl }
  }
}
