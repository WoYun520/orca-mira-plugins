#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { createSdkBridgeClient, DEFAULT_BRIDGE_HANDLE_DIR, readBridgeHandle } from './sdk-bridge.mjs'

const execFileAsync = promisify(execFile)

const SERVER_INFO = {
  name: 'grok-bot',
  version: '0.7.2',
}

// Shown when neither engine is usable. The SDK session lives in the plugin
// worker (Orca's encrypted secrets); this process reaches it through the
// local bridge the worker starts, so "not logged in" means: open the
// Grok Bot (Unofficial) panel in Orca and sign in there.
const SDK_LOGIN_HINT = '请在 Orca 中启用 Grok Bot (Unofficial) 插件并在面板完成浏览器授权（或安装并登录 Grok Bot Anywhere）'

// Tunables (all optional). Defaults favour the lowest steady-state cost.
const ROSTER_TTL_MS = Number(process.env.GROK_BOT_ROSTER_TTL_MS || 120000)
const STATUS_TTL_MS = Number(process.env.GROK_BOT_STATUS_TTL_MS || 60000)
const CLI_RECHECK_MS = Number(process.env.GROK_BOT_CLI_RECHECK_MS || 300000)
const VERBOSE_DEFAULT = process.env.GROK_BOT_MCP_VERBOSE === '1'
const DEFAULT_MAX_CHARS = Number(process.env.GROK_BOT_MAX_TEXT_CHARS || 4000)

let cliResolved = null
let cliResolvedAt = 0
function resolveGrokBotCommand() {
  const now = Date.now()
  if (cliResolved && now - cliResolvedAt < CLI_RECHECK_MS) return cliResolved
  cliResolvedAt = now
  const envCli = process.env.GROK_BOT_CLI
  if (envCli && existsSync(envCli)) return (cliResolved = { bin: envCli, prefixArgs: [], available: true })
  const localBin = join(homedir(), '.local', 'bin', 'grok-bot')
  if (existsSync(localBin)) return (cliResolved = { bin: localBin, prefixArgs: [], available: true })
  const bundledScript =
    '/Applications/Grok Bot Anywhere.app/Contents/Resources/grok-bot-skill/grok-bot/bin/gba.mjs'
  if (existsSync(bundledScript)) return (cliResolved = { bin: process.execPath, prefixArgs: [bundledScript], available: true })
  // Last resort: a `grok-bot` on PATH. Checked once, so a missing CLI never
  // costs a failed spawn on every tool call.
  const onPath = (process.env.PATH || '').split(delimiter).some((d) => d && existsSync(join(d, 'grok-bot')))
  return (cliResolved = { bin: 'grok-bot', prefixArgs: [], available: onPath })
}

export function isCliAvailable() {
  return resolveGrokBotCommand().available
}

export async function defaultCliRunner(args, timeoutMs = 60000) {
  const { bin, prefixArgs, available } = resolveGrokBotCommand()
  if (!available) return { ok: false, code: 'APP_NOT_RUNNING', unavailable: true }
  try {
    const { stdout } = await execFileAsync(bin, [...prefixArgs, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim())
    if (parsed && parsed.ok) return { ok: true, data: parsed }
    return { ok: false, data: parsed, code: parsed?.error?.code || 'LOCAL_API_FAILED' }
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : ''
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout)
        return {
          ok: false,
          data: parsed,
          code: parsed?.error?.code || (err?.code === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'),
        }
      } catch {}
    }
    const code = err?.code === 4 || err?.status === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'
    return { ok: false, code }
  }
}

// The SDK engine: a client that forwards every call to the plugin worker over
// the local, token-authenticated bridge. No OAuth token is read or stored by
// this process. Rechecked at most every 5 s (the handle rarely changes); a
// bridge that vanished or rotated its token drops the cache at once.
let bridgeState = null // { handle, client, loggedIn, checkedAt }
let bridgeUnavailableReason = ''

function dropBridge() {
  if (bridgeState?.client) bridgeState.client.close()
  bridgeState = null
}

export async function defaultSdkLoader({ handleDir = DEFAULT_BRIDGE_HANDLE_DIR, recheckMs = 5000 } = {}) {
  const now = Date.now()
  if (bridgeState && now - bridgeState.checkedAt < recheckMs) return bridgeState.loggedIn ? bridgeState.client : null
  const handle = await readBridgeHandle(handleDir)
  if (!handle) {
    dropBridge()
    bridgeUnavailableReason = 'plugin worker not running'
    return null
  }
  if (!bridgeState || bridgeState.handle.port !== handle.port || bridgeState.handle.token !== handle.token) {
    dropBridge()
    bridgeState = { handle, client: createSdkBridgeClient(handle), loggedIn: false, checkedAt: 0 }
  }
  try {
    const status = await bridgeState.client.status()
    bridgeState.loggedIn = Boolean(status?.loggedIn)
    bridgeState.checkedAt = now
    bridgeUnavailableReason = bridgeState.loggedIn ? '' : 'SDK not logged in'
    return bridgeState.loggedIn ? bridgeState.client : null
  } catch (err) {
    dropBridge()
    bridgeUnavailableReason = err?.code === 'BRIDGE_UNAUTHORIZED' ? 'bridge token rotated' : 'bridge unreachable'
    return null
  }
}

export function sdkUnavailableReason() {
  return bridgeUnavailableReason
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function ensureAppRunning(runner) {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('open', ['-g', '-a', 'Grok Bot Anywhere'], { timeout: 10000 })
    } catch {}
  }
  for (let i = 0; i < 16; i++) {
    await delay(500)
    const st = await runner(['status', '--json'], 10000)
    if (st.ok && st.data?.result?.connected) return true
  }
  return false
}

function normalizeReplies(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item, idx) => {
      if (typeof item === 'string') return { id: `r-${idx}`, text: item }
      if (item && typeof item === 'object') {
        return {
          id: typeof item.id === 'string' ? item.id : `r-${idx}`,
          text: typeof item.text === 'string' ? item.text : '',
        }
      }
      return { id: `r-${idx}`, text: '' }
    })
    .filter((r) => r.text.trim().length > 0)
}

function extractBodyText(body) {
  if (!body || typeof body !== 'object') return ''
  if (body.kind === 'send-message') return String(body.message?.content || body.message?.text || '')
  return String(body.content || body.text || body.message?.content || '')
}

function clip(text, maxChars) {
  const s = String(text ?? '')
  if (!maxChars || s.length <= maxChars) return s
  return `${s.slice(0, maxChars)}…[+${s.length - maxChars} chars]`
}

// Compact by default: one line, no redundant fields. `verbose:true` restores
// the pretty, fully-populated v0.5 shape for humans or debugging.
function textResult(obj, verbose) {
  return { content: [{ type: 'text', text: verbose ? JSON.stringify(obj, null, 2) : JSON.stringify(obj) }] }
}

const VERBOSE_PROP = { type: 'boolean', description: 'Full fields, pretty JSON.' }
const MAXCHARS_PROP = { type: 'number', description: `Clip texts to N chars (default ${DEFAULT_MAX_CHARS}).` }

export const TOOLS = [
  {
    name: 'list_grok_bots',
    description: 'List cloud Grok Bots (id, name, desc). Cached 2 min; refresh:true to bypass.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword filter.' },
        pinnedOnly: { type: 'boolean', description: 'Only pinned/main bots.' },
        refresh: { type: 'boolean', description: 'Bypass cache.' },
        verbose: VERBOSE_PROP,
      },
    },
  },
  {
    name: 'ask_grok_bot',
    description: 'Send a message to a cloud Grok Bot and wait for its reply.',
    inputSchema: {
      type: 'object',
      required: ['bot', 'message'],
      properties: {
        bot: { type: 'string', description: 'Bot id or name.' },
        message: { type: 'string', description: 'Message text.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute local paths to attach.' },
        accountId: { type: 'string', description: 'Account id.' },
        timeoutSec: { type: 'number', description: 'Wait seconds (default 90, max 180).' },
        maxChars: MAXCHARS_PROP,
        verbose: VERBOSE_PROP,
      },
    },
  },
  {
    name: 'draft_grok_bot',
    description: 'Create a draft in Grok Bot Anywhere without sending.',
    inputSchema: {
      type: 'object',
      required: ['bot', 'message'],
      properties: {
        bot: { type: 'string', description: 'Bot id or name.' },
        message: { type: 'string', description: 'Draft text.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute local paths.' },
        accountId: { type: 'string', description: 'Account id.' },
      },
    },
  },
  {
    name: 'get_grok_bot_history',
    description: 'Recent transcript [{seq, role, text}], oldest first; afterSeq returns only newer entries.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot id or name.' },
        limit: { type: 'number', description: 'Default 20, max 50.' },
        afterSeq: { type: 'string', description: 'Only entries with seq > this.' },
        accountId: { type: 'string', description: 'Account id.' },
        maxChars: MAXCHARS_PROP,
        verbose: VERBOSE_PROP,
      },
    },
  },
  {
    name: 'list_grok_bot_files',
    description: 'List cloud sandbox files of a bot (SDK login required).',
    inputSchema: {
      type: 'object',
      required: ['bot'],
      properties: {
        bot: { type: 'string', description: 'Bot id or name.' },
        pageToken: { type: 'string', description: 'Pagination token.' },
        verbose: VERBOSE_PROP,
      },
    },
  },
  {
    name: 'list_grok_bot_skills',
    description: 'List skills configured on a bot (SDK login required).',
    inputSchema: {
      type: 'object',
      required: ['bot'],
      properties: {
        bot: { type: 'string', description: 'Bot id or name.' },
        verbose: VERBOSE_PROP,
      },
    },
  },
]

function sortBots(bots) {
  bots.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  return bots
}

export function createMcpHandler(
  runner = defaultCliRunner,
  timing = { pollMs: 800 },
  sdkLoader = defaultSdkLoader,
  options = {}
) {
  const rosterTtl = options.rosterTtlMs ?? ROSTER_TTL_MS
  const statusTtl = options.statusTtlMs ?? STATUS_TTL_MS
  const cliAvailable = options.cliAvailable ?? (runner === defaultCliRunner ? isCliAvailable : () => true)

  // Caches: the roster changes rarely, GBA status (pinned/main ids) even less.
  let rosterCache = null // { at, bots, defaultAccountId, engine }
  let rosterInFlight = null
  let statusCache = null // { at, res }

  async function gbaStatus(timeoutMs) {
    if (!cliAvailable()) return { ok: false, code: 'APP_NOT_RUNNING', unavailable: true }
    if (statusCache && Date.now() - statusCache.at < statusTtl) return statusCache.res
    const res = await runner(['status', '--json'], timeoutMs).catch(() => ({ ok: false }))
    if (res.ok) statusCache = { at: Date.now(), res }
    return res
  }

  function readAccounts(stRes, pinnedSet) {
    let mainId = ''
    let defaultAccountId = ''
    const accounts = Array.isArray(stRes?.data?.result?.accounts) ? stRes.data.result.accounts : []
    for (const row of accounts) {
      if (!defaultAccountId && row?.account?.id) defaultAccountId = String(row.account.id)
      if (row?.runtime?.mainAgentId && !mainId) mainId = String(row.runtime.mainAgentId)
      if (Array.isArray(row?.runtime?.pinnedAgentIds)) {
        for (const pid of row.runtime.pinnedAgentIds) pinnedSet.add(String(pid))
      }
    }
    return { mainId, defaultAccountId }
  }

  async function loadRoster(allowLaunch) {
    const [sdk, gbaSt] = await Promise.all([sdkLoader().catch(() => null), gbaStatus(2500)])
    const pinnedSet = new Set()
    let { mainId, defaultAccountId } = readAccounts(gbaSt.ok ? gbaSt : null, pinnedSet)

    if (sdk) {
      try {
        const { bots: rawSdkBots } = await sdk.listBots()
        const bots = sortBots(
          rawSdkBots.map((b) => ({
            id: b.id,
            name: b.name || b.id,
            description: (b.description || '').trim(),
            accountId: defaultAccountId || 'sdk',
            sessionId: b.sessionId || '',
            pinned: pinnedSet.has(b.id),
            isMain: b.id === mainId,
          }))
        )
        return { bots, defaultAccountId: defaultAccountId || 'sdk', sdk, engine: 'sdk' }
      } catch {}
    }

    let stRes = gbaSt
    if (!stRes.ok && stRes.code === 'APP_NOT_RUNNING' && allowLaunch && cliAvailable()) {
      if (await ensureAppRunning(runner)) {
        stRes = await runner(['status', '--json'], 15000)
        if (stRes.ok) statusCache = { at: Date.now(), res: stRes }
      }
    }
    if (!stRes.ok || !stRes.data?.result) {
      const why = sdkLoader === defaultSdkLoader && sdkUnavailableReason() ? `; SDK bridge: ${sdkUnavailableReason()}` : ''
      throw new Error(`Grok Bot SDK not logged in and GBA unavailable (${stRes.code || 'APP_NOT_RUNNING'}${why}). ${SDK_LOGIN_HINT}`)
    }
    ;({ mainId, defaultAccountId } = readAccounts(stRes, pinnedSet))

    const botsRes = await runner(['bots', 'list', '--json'], 20000)
    const rawBots = botsRes.ok && Array.isArray(botsRes.data?.result?.bots) ? botsRes.data.result.bots : []
    const bots = sortBots(
      rawBots.map((b) => {
        const id = String(b?.id || '')
        return {
          id,
          name: String(b?.name || id),
          description: String(b?.description || '').trim(),
          accountId: String(b?.accountId || defaultAccountId),
          sessionId: String(b?.sessionId || ''),
          pinned: pinnedSet.has(id),
          isMain: id === mainId,
        }
      })
    )
    return { bots, defaultAccountId, sdk: null, engine: 'gba' }
  }

  async function fetchBots(allowLaunch = true, { refresh = false } = {}) {
    if (!refresh && rosterCache && Date.now() - rosterCache.at < rosterTtl) {
      // Re-resolve the SDK client cheaply (bridge restart, logout) without a
      // roster RPC. A session that went away drops the roster with it: a stale
      // client must never keep talking to a port the worker no longer owns.
      if (rosterCache.engine !== 'sdk') return rosterCache
      const sdk = await sdkLoader().catch(() => null)
      // Same worker instance: reuse the roster. A new instance (restarted
      // worker, new handle) or none at all starts over.
      if (sdk && (!sdk.handleKey || sdk.handleKey === rosterCache.sdk?.handleKey)) return { ...rosterCache, sdk }
      rosterCache = null
    }
    if (!rosterInFlight) {
      rosterInFlight = loadRoster(allowLaunch)
        .then((r) => {
          rosterCache = { at: Date.now(), ...r }
          return rosterCache
        })
        .finally(() => {
          rosterInFlight = null
        })
    }
    return rosterInFlight
  }

  function matchBot(bots, q, explicitAccountId) {
    const byId = bots.find((b) => b.id === q && (!explicitAccountId || b.accountId === explicitAccountId))
    if (byId) return { target: byId }
    const exactName = bots.filter(
      (b) => b.name.toLowerCase() === q.toLowerCase() && (!explicitAccountId || b.accountId === explicitAccountId)
    )
    if (exactName.length === 1) return { target: exactName[0] }
    if (exactName.length > 1) {
      const choices = exactName
        .map((b) => `- ${b.name} (id: ${b.id}): ${b.description.slice(0, 60)}`)
        .join('\n')
      throw new Error(`Ambiguous bot name "${q}". Please pass the exact bot id:\n${choices}`)
    }
    const partial = bots.filter((b) => b.name.toLowerCase().includes(q.toLowerCase()))
    if (partial.length === 1) return { target: partial[0] }
    if (partial.length > 1) {
      const choices = partial.slice(0, 8).map((b) => `- ${b.name} (id: ${b.id})`).join('\n')
      throw new Error(`Multiple bots matched "${q}". Please specify one:\n${choices}`)
    }
    return null
  }

  async function resolveBot(botQuery, explicitAccountId) {
    const q = String(botQuery || '').trim()
    if (!q) throw new Error('bot is required')
    let roster = await fetchBots(true)
    let hit = matchBot(roster.bots, q, explicitAccountId)
    if (!hit) {
      // Unknown name: the roster may be stale (a bot created since). One refresh, then give up.
      roster = await fetchBots(true, { refresh: true })
      hit = matchBot(roster.bots, q, explicitAccountId)
    }
    if (!hit) {
      throw new Error(`Bot "${q}" not found (account: ${explicitAccountId || roster.defaultAccountId}). Call list_grok_bots first.`)
    }
    return { target: hit.target, sdk: roster.sdk }
  }

  async function askViaSdk(sdk, target, text, timeoutSec) {
    const sid = target.sessionId || ''
    const pre = await sdk.listTranscript({ botId: target.id, sessionId: sid, limit: 1 }).catch(() => null)
    const baseSeq = BigInt(pre?.entries?.[0]?.seq || '0')
    const deadline = Date.now() + timeoutSec * 1000
    const collected = []

    // Open the watch stream and send concurrently: the stream is anchored at the
    // pre-send cursor, so nothing can be missed, and the connect round trip
    // overlaps the send round trip instead of following it.
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutSec * 1000)
    const watcher = (async () => {
      try {
        for await (const ev of sdk.watchBot({
          botId: target.id,
          sessionId: sid,
          cursor: pre ? { generation: pre.generation, afterUpdatedSeq: baseSeq.toString() } : undefined,
          signal: ac.signal,
        })) {
          if (ev.type === 'message' && !ev.data.replay && ev.data.text) {
            collected.push({ id: ev.data.entryId || ev.id, text: ev.data.text })
            break
          }
        }
      } catch {
        // Fall back to one transcript read if the stream closed or timed out.
      }
    })()
    let sent
    try {
      sent = await sdk.sendMessage({ botId: target.id, sessionId: sid, text })
    } catch (err) {
      ac.abort()
      clearTimeout(timer)
      throw err
    }
    await watcher
    clearTimeout(timer)
    ac.abort()

    if (collected.length === 0 && Date.now() < deadline) {
      const tr = await sdk.listTranscript({ botId: target.id, sessionId: sid, limit: 10 }).catch(() => null)
      for (const e of (tr?.entries || []).reverse()) {
        if (BigInt(e.seq || '0') > baseSeq && e.body?.kind === 'send-message') {
          const t = extractBodyText(e.body).trim()
          if (t) collected.push({ id: e.entryId || e.seq, text: t })
        }
      }
    }
    return { sent, collected, timedOut: collected.length === 0 && Date.now() >= deadline }
  }

  async function callTool(name, args = {}) {
    const verbose = args.verbose === true || VERBOSE_DEFAULT
    const maxChars = Math.max(0, Number(args.maxChars) || DEFAULT_MAX_CHARS)

    if (name === 'list_grok_bots') {
      const { bots, engine } = await fetchBots(true, { refresh: args.refresh === true })
      const q = String(args.query || '').trim().toLowerCase()
      const filtered = bots.filter((b) => {
        if (args.pinnedOnly && !b.pinned && !b.isMain) return false
        if (!q) return true
        return b.name.toLowerCase().includes(q) || b.description.toLowerCase().includes(q)
      })
      if (verbose) return textResult({ engine, total: filtered.length, bots: filtered }, true)
      return textResult(
        {
          engine,
          total: filtered.length,
          bots: filtered.map((b) => {
            const o = { id: b.id, name: b.name }
            if (b.description) o.desc = clip(b.description, 80)
            if (b.isMain) o.main = true
            else if (b.pinned) o.pinned = true
            return o
          }),
        },
        false
      )
    }

    if (name === 'draft_grok_bot') {
      const { target } = await resolveBot(args.bot, args.accountId)
      const cliArgs = ['send', '--bot', target.id, '--text', String(args.message || ''), '--compose']
      if (target.accountId && target.accountId !== 'sdk') cliArgs.push('--account', target.accountId)
      if (Array.isArray(args.files)) {
        for (const f of args.files) if (f) cliArgs.push('--file', String(f))
      }
      cliArgs.push('--json')
      const res = await runner(cliArgs, 60000)
      if (!res.ok) throw new Error(`Draft failed: ${res.code || 'LOCAL_API_FAILED'}`)
      const receipt = res.data?.result?.receipt || res.data?.result
      return textResult({ ok: true, bot: target.name, receiptId: receipt?.id, status: receipt?.status }, verbose)
    }

    if (name === 'ask_grok_bot') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      const attachFiles = Array.isArray(args.files) ? args.files.filter(Boolean).map(String) : []
      const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 90, 5), 180)

      if (sdk && attachFiles.length === 0) {
        const { sent, collected, timedOut } = await askViaSdk(sdk, target, String(args.message || ''), timeoutSec)
        if (verbose) {
          return textResult(
            {
              ok: collected.length > 0,
              engine: 'sdk',
              bot: target.name,
              botId: target.id,
              messageId: sent.messageId,
              delivery: sent.delivery,
              replyText: collected.map((r) => r.text).join('\n\n'),
              replies: collected,
            },
            true
          )
        }
        const out = { ok: collected.length > 0, bot: target.name, replyText: clip(collected.map((r) => r.text).join('\n\n'), maxChars) }
        if (collected.length > 1) out.replies = collected.map((r) => clip(r.text, maxChars))
        if (!collected.length) {
          out.timedOut = timedOut
          out.note = 'Message delivered; no reply within timeout. Use get_grok_bot_history later.'
        }
        return textResult(out, false)
      }

      // GBA path (for local files or when SDK isn't logged in)
      const cliArgs = ['send', '--bot', target.id, '--text', String(args.message || '')]
      if (target.accountId && target.accountId !== 'sdk') cliArgs.push('--account', target.accountId)
      for (const f of attachFiles) cliArgs.push('--file', f)
      cliArgs.push('--json')
      const sendRes = await runner(cliArgs, 60000)
      if (!sendRes.ok) throw new Error(`Send failed: ${sendRes.code || 'LOCAL_API_FAILED'}`)
      const sent = sendRes.data?.result?.receipt || sendRes.data?.result
      const receiptId = sent?.id
      if (!receiptId) throw new Error('Send returned no receipt id')
      if (sent?.status === 'unconfirmed') {
        return textResult(
          {
            ok: false,
            status: 'unconfirmed',
            receiptId,
            note: 'Delivery unconfirmed; do not auto-retry. Ask the user to verify in Grok Bot Anywhere history.',
          },
          verbose
        )
      }

      const deadline = Date.now() + timeoutSec * 1000
      let finalReceipt = sent
      let replies = normalizeReplies(sent?.replies)
      // Each poll is a CLI process. Keep the quick cadence for the first
      // seconds (short replies stay as fast as before), then back off to 4 s:
      // a 2-minute reply costs ~45 polls instead of ~150.
      const fastWindowMs = timing.fastWindowMs ?? 10000
      const maxPollMs = timing.maxPollMs ?? Math.max(timing.pollMs, 4000)
      const pollStart = Date.now()
      let pollMs = timing.pollMs
      while (replies.length === 0 && Date.now() < deadline) {
        await delay(Math.min(pollMs, Math.max(50, deadline - Date.now())))
        if (Date.now() - pollStart > fastWindowMs) pollMs = Math.min(maxPollMs, Math.round(pollMs * 1.5))
        const getRes = await runner(['inbox', 'get', receiptId, '--json'], 15000)
        if (getRes.ok && getRes.data?.result?.receipt) {
          finalReceipt = getRes.data.result.receipt
          replies = normalizeReplies(finalReceipt.replies)
          if (finalReceipt.status === 'unconfirmed' || finalReceipt.status === 'failed') break
        }
      }

      if (verbose) {
        return textResult(
          {
            ok: replies.length > 0,
            engine: 'gba',
            bot: target.name,
            botId: target.id,
            receiptId,
            status: finalReceipt?.status || 'sent',
            timedOut: replies.length === 0 && Date.now() >= deadline,
            replyText: replies.map((r) => r.text).join('\n\n'),
            replies,
          },
          true
        )
      }
      const out = { ok: replies.length > 0, bot: target.name, receiptId, replyText: clip(replies.map((r) => r.text).join('\n\n'), maxChars) }
      if (replies.length > 1) out.replies = replies.map((r) => clip(r.text, maxChars))
      if (!replies.length) {
        out.status = finalReceipt?.status || 'sent'
        out.timedOut = Date.now() >= deadline
      }
      return textResult(out, false)
    }

    if (name === 'get_grok_bot_history') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
      const afterSeq = args.afterSeq !== undefined && args.afterSeq !== null && String(args.afterSeq).trim() !== '' ? BigInt(String(args.afterSeq)) : null
      if (args.bot) {
        const { target, sdk } = await resolveBot(args.bot, args.accountId)
        if (sdk) {
          const tr = await sdk.listTranscript({ botId: target.id, sessionId: target.sessionId || '', limit })
          const messages = [...tr.entries]
            .reverse()
            .map((e) => {
              const b = e.body || {}
              const role = b.kind === 'message' && b.role === 'user' ? 'user' : b.kind === 'send-message' ? 'assistant' : null
              const text = extractBodyText(b).trim()
              if (!role || !text) return null
              if (afterSeq !== null && BigInt(e.seq || '0') <= afterSeq) return null
              if (verbose) return { seq: e.seq, entryId: e.entryId, role, text, timestampMs: b.timestampMs ?? null }
              return { seq: e.seq, role, text: clip(text, maxChars) }
            })
            .filter(Boolean)
          const lastSeq = tr.entries.length ? tr.entries[0].seq : null
          if (verbose) return textResult({ engine: 'sdk', bot: target.name, messages }, true)
          return textResult({ bot: target.name, lastSeq, messages }, false)
        }
      }

      let botId = ''
      let accountId = args.accountId || ''
      if (args.bot) {
        const { target } = await resolveBot(args.bot, args.accountId)
        botId = target.id
        accountId = target.accountId
      }
      const cliArgs = ['inbox', 'list', '--limit', String(limit)]
      if (accountId && accountId !== 'sdk') cliArgs.push('--account', accountId)
      if (botId) cliArgs.push('--bot', botId)
      cliArgs.push('--json')
      const res = await runner(cliArgs, 20000)
      if (!res.ok) throw new Error(`History failed: ${res.code || 'LOCAL_API_FAILED'}`)
      const receipts = (res.data?.result?.receipts || []).map((r) =>
        verbose
          ? { id: r.id, botId: r.botId, botName: r.botName, text: r.text, status: r.status, createdAt: r.createdAt, replies: normalizeReplies(r.replies) }
          : { id: r.id, bot: r.botName || r.botId, text: clip(r.text, maxChars), status: r.status, replies: normalizeReplies(r.replies).map((x) => clip(x.text, maxChars)) }
      )
      return textResult(verbose ? { engine: 'gba', receipts } : { receipts }, verbose)
    }

    if (name === 'list_grok_bot_files') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      if (!sdk) throw new Error('list_grok_bot_files requires grok-bot-sdk login.')
      const res = await sdk.listAgentFiles({
        botId: target.id,
        ...(args.pageToken ? { pageToken: String(args.pageToken) } : {}),
      })
      return textResult({ bot: target.name, botId: target.id, ...res }, verbose)
    }

    if (name === 'list_grok_bot_skills') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      if (!sdk) throw new Error('list_grok_bot_skills requires grok-bot-sdk login.')
      const res = await sdk.listAgentSkills(target.id)
      return textResult({ bot: target.name, botId: target.id, skills: res.skills || [] }, verbose)
    }

    throw new Error(`Unknown tool: ${name}`)
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      if (method === 'tools/call') {
        const result = await callTool(params?.name, params?.arguments || {})
        return { jsonrpc: '2.0', id, result }
      }
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      if (id === undefined) return null
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message || err) } }
    }
  }
}

export function startStdioServer() {
  process.stdout.on('error', () => process.exit(0))
  const handle = createMcpHandler()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      const reply = await handle(msg)
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err?.message || err}` },
        }) + '\n'
      )
    }
  })
  // The client went away: never linger (an open watch stream would otherwise
  // keep this process alive until its timeout).
  rl.on('close', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGHUP', () => process.exit(0))
}

const isMain = process.argv[1] && process.argv[1].endsWith('mcp-server.mjs')
if (isMain) {
  startStdioServer()
}
