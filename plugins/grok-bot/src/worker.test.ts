import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { isSdkLoginUrl, registerWorkerHandlers, type CliRunner, type OrcaCliRunner, type SdkManagerLike, type WorkerTiming } from './worker'
import { transcriptToReceipts, type SdkClientLike } from './sdk-adapter'

// Tests never touch ~/.config/orca-grok-bot-sdk: the pointer file, the
// workbench file and the bridge handle all go to a throw-away folder.
const TEST_CONFIG_DIR = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'grok-bot-test-'))
process.on('exit', () => rmSync(TEST_CONFIG_DIR, { recursive: true, force: true }))

const FAST_TIMING: WorkerTiming = {
  waitTimeoutMs: 400,
  followupWatchMs: 40,
  fastPollMs: 10,
  mediumPollMs: 15,
  slowPollMs: 20,
}

const NO_SDK: SdkManagerLike = {
  async getClient() { return null },
  invalidate() {},
  startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
}

function createMockWorker(
  runner: CliRunner,
  opts: {
    storage?: Record<string, any>
    results?: Record<string, any>
    orcaCli?: OrcaCliRunner
    sdk?: SdkManagerLike
    launcher?: () => Promise<void>
    openUrl?: (url: string) => Promise<void>
    bridgeHandleDir?: string | null
  } = {}
) {
  const host = mockHost({
    storage: opts.storage || {},
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      ...(opts.results || {}),
    },
  })
  const defaultMockOrca: OrcaCliRunner = async () => ({ ok: false, code: 'MOCK_UNSET' })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(
        orca,
        runner,
        opts.launcher || (async () => {}),
        FAST_TIMING,
        opts.orcaCli || defaultMockOrca,
        opts.sdk || NO_SDK,
        opts.openUrl || (async () => {}),
        { configDir: TEST_CONFIG_DIR, bridgeHandleDir: opts.bridgeHandleDir === undefined ? null : opts.bridgeHandleDir, writeMcpPointer: false }
      )
    },
  }
  return { host, mod }
}

// Exactly what the vendored SDK's createLogin() builds (core.mjs): sha256 challenge
// in base64url (43 chars), a v4 UUID, and three fixed parameters.
const CHALLENGE = createHash('sha256').update('verifier-for-tests').digest('base64url')
const GOOD_LOGIN_URL = `https://cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`

test('isSdkLoginUrl accepts only the exact createLogin() shape and refuses injection attempts', () => {
  assert.equal(CHALLENGE.length, 43)
  assert.equal(isSdkLoginUrl(GOOD_LOGIN_URL), true)
  for (let i = 0; i < 50; i++) {
    const url = new URL('/loginDeepControl', 'https://cursor.com')
    url.search = new URLSearchParams({ challenge: createHash('sha256').update(String(Math.random())).digest('base64url'), uuid: randomUUID(), mode: 'login', redirectTarget: 'sand', supportsSelectedTeamLogin: 'true' }).toString()
    assert.equal(isSdkLoginUrl(url.toString()), true, url.toString())
  }
  // Every one of the five keys is required; none may vary from what createLogin() sets.
  assert.equal(isSdkLoginUrl(`https://cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login`), false, 'fixed keys missing')
  assert.equal(isSdkLoginUrl(GOOD_LOGIN_URL.replace('redirectTarget=sand', 'redirectTarget=web')), false)
  assert.equal(isSdkLoginUrl(GOOD_LOGIN_URL.replace('supportsSelectedTeamLogin=true', 'supportsSelectedTeamLogin=false')), false)
  assert.equal(isSdkLoginUrl(GOOD_LOGIN_URL.replace('uuid=5d41402a-bc4b-4a2e', 'uuid=5d41402a-bc4b-1a2e')), false, 'not a v4 uuid')
  const bad: unknown[] = [
    // wrong site / scheme / path
    `https://evil.example/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    `http://cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    `https://cursor.com/other?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    `https://cursor.com.evil.example/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    `https://user:pw@cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    `https://cursor.com:8443/loginDeepControl?challenge=${CHALLENGE}&uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10&mode=login&redirectTarget=sand&supportsSelectedTeamLogin=true`,
    'https://cursor.com/loginDeepControl',
    // shell metacharacters, whitespace, control characters, percent-encoding
    GOOD_LOGIN_URL + '&x=1|calc',
    GOOD_LOGIN_URL + '^',
    GOOD_LOGIN_URL + ';rm',
    GOOD_LOGIN_URL + '%26calc',
    GOOD_LOGIN_URL + '"',
    GOOD_LOGIN_URL + "'",
    GOOD_LOGIN_URL + ' ',
    GOOD_LOGIN_URL + '\n',
    GOOD_LOGIN_URL + '\u0000',
    GOOD_LOGIN_URL + '#frag',
    GOOD_LOGIN_URL.replace('redirectTarget=sand', 'redirectTarget=sand%20calc'),
    GOOD_LOGIN_URL.replace('mode=login', 'mode=login=1'),
    // unknown, repeated or malformed keys / values
    GOOD_LOGIN_URL + '&evil=1',
    GOOD_LOGIN_URL + '&mode=login',
    GOOD_LOGIN_URL.replace('mode=login', 'mode=logout'),
    GOOD_LOGIN_URL.replace('uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10', 'uuid=not-a-uuid'),
    GOOD_LOGIN_URL.replace('supportsSelectedTeamLogin=true', 'supportsSelectedTeamLogin=yes'),
    GOOD_LOGIN_URL.replace(`challenge=${CHALLENGE}`, 'challenge=short'),
    GOOD_LOGIN_URL.replace(`challenge=${CHALLENGE}`, `challenge=${CHALLENGE}A`),
    'not a url',
    42,
    null,
    'x'.repeat(2000),
  ]
  for (const b of bad) assert.equal(isSdkLoginUrl(b), false, `refused: ${String(b).slice(0, 100)}`)
})

test('sdk.openLoginUrl opens only the pending authorization link this worker generated, through the injected opener, and logs it', async () => {
  const opened: string[] = []
  const runner: CliRunner = async () => ({ ok: false, code: 'MOCK_UNSET' })
  let finishLogin: ((ok: boolean) => void) | null = null
  const sdk: SdkManagerLike = {
    async getClient() { return null },
    invalidate() {},
    startBrowserLogin(onComplete) {
      finishLogin = (ok) => onComplete(ok, ok ? undefined : 'LOGIN_TIMED_OUT')
      return { loginUrl: GOOD_LOGIN_URL }
    },
  }
  const { host, mod } = createMockWorker(runner, { sdk, openUrl: async (url) => { opened.push(url) } })
  const worker = await mountWorker(mod, { host })
  const good = GOOD_LOGIN_URL
  // Before loginStart nothing is pending: even a well-formed link is refused.
  const early: any = await worker.request('sdk.openLoginUrl', { url: good })
  assert.equal(early.ok, false)
  const flow: any = await worker.request('sdk.loginStart')
  assert.equal(flow.loginUrl, good)
  const ok: any = await worker.request('sdk.openLoginUrl', { url: good })
  assert.equal(ok.ok, true)
  assert.deepEqual(opened, [good])
  // Another well-formed cursor.com link that this worker did not generate is refused.
  const other = good.replace('uuid=5d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10', 'uuid=1d41402a-bc4b-4a2e-9a3f-0c7e2b1d9f10')
  assert.equal(isSdkLoginUrl(other), true)
  const foreign: any = await worker.request('sdk.openLoginUrl', { url: other })
  assert.equal(foreign.ok, false)
  for (const bad of ['https://evil.example/loginDeepControl', 'http://cursor.com/loginDeepControl?x=1', 'https://cursor.com/other', good + '&a=1|calc', 'not a url', 42]) {
    const r: any = await worker.request('sdk.openLoginUrl', { url: bad as any })
    assert.equal(r.ok, false, `refused: ${String(bad)}`)
  }
  assert.equal(opened.length, 1)
  assert.ok(worker.logs.some((l) => /authorization link opened/.test(String(l))))
  assert.ok(worker.logs.some((l) => /refused to open/.test(String(l))))
  // Once the login finished, the link is no longer pending.
  finishLogin!(true)
  await new Promise((r) => setTimeout(r, 10))
  const late: any = await worker.request('sdk.openLoginUrl', { url: good })
  assert.equal(late.ok, false)
  assert.equal(opened.length, 1)
})

test('bootstrap sorts main and pinned bots first and restores selection', async () => {
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            version: '0.1.5',
            connected: true,
            accounts: [
              {
                account: { id: 'acct-1', name: 'owner@test.com' },
                connected: true,
                checked: true,
                runtime: {
                  mainAgentId: 'bot-main',
                  pinnedAgentIds: ['bot-pin', 'bot-main'],
                  statuses: [{ agentId: 'bot-a' }, { agentId: 'bot-pin' }, { agentId: 'bot-main' }],
                },
              },
            ],
          },
        },
      }
    }
    if (args[0] === 'bots') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            bots: [
              { id: 'bot-a', name: 'Design Assistant', description: 'Design', accountId: 'acct-1', avatar: { character: { baseHex: '#9159FE' } } },
              { id: 'bot-pin', name: 'Web Ops', description: 'Maintenance', accountId: 'acct-1', avatar: { character: { baseHex: '#FF6700' } } },
              { id: 'bot-main', name: 'Alpha Bot', description: 'Main Bot', accountId: 'acct-1', avatar: { character: { baseHex: '#111111' } } },
            ],
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(runner, { storage: { selectedBotId: 'bot-pin' } })
  const worker = await mountWorker(mod, { host })
  const res = await worker.request('gba.bootstrap')

  assert.equal(res.connected, true)
  assert.deepEqual(
    res.bots.map((b: any) => b.id),
    ['bot-main', 'bot-pin', 'bot-a']
  )
  assert.equal(res.selectedBotId, 'bot-pin')

  await worker.request('gba.selectBot', { botId: 'bot-a' })
  assert.equal(host.data().storage.selectedBotId, 'bot-a')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('sendMulti sends in parallel, pushes replies, and fires desktop notification', async () => {
  let polls = 0
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') return { ok: true, data: { ok: true, result: { connected: true, accounts: [] } } }
    if (args[0] === 'send') {
      const botId = args[args.indexOf('--bot') + 1]
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: `rcpt-${botId}`,
              accountId: 'acct-1',
              botId,
              botName: botId === 'b1' ? 'Alpha Bot' : 'Design Assistant',
              text: '对比测试',
              status: 'sent',
              phase: 'done',
              createdAt: 1000,
              replies: [],
            },
          },
        },
      }
    }
    if (args[0] === 'inbox' && args[1] === 'get') {
      polls += 1
      const rid = args[2]
      const botId = rid.replace('rcpt-', '')
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: rid,
              accountId: 'acct-1',
              botId,
              botName: botId === 'b1' ? 'Alpha Bot' : 'Design Assistant',
              text: '对比测试',
              status: 'sent',
              phase: 'done',
              createdAt: 1000,
              replies: polls >= 2 ? [{ id: `rep-${botId}`, text: `${botId} 的回复` }] : [],
            },
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(runner)
  const worker = await mountWorker(mod, { host })
  const res = await worker.request('gba.sendMulti', {
    targets: [
      { accountId: 'acct-1', botId: 'b1', botName: 'Alpha Bot' },
      { accountId: 'acct-1', botId: 'b2', botName: 'Design Assistant' },
    ],
    text: '对比测试',
  })

  assert.equal(res.items.length, 2)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(worker.posts.length >= 2, true)
  const notifCalls = host.calls.filter((c: any) => c.method === 'notifications.show')
  assert.equal(notifCalls.length >= 1, true)
  await worker.deactivate()
})

test('stageAttachment writes temp file cleanly and presets/notify persist in storage', async () => {
  const noop: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const { host, mod } = createMockWorker(noop)
  const worker = await mountWorker(mod, { host })

  const staged = await worker.request('gba.stageAttachment', {
    filename: 'shot.png',
    base64: Buffer.from('hello-image').toString('base64'),
  })
  assert.equal(staged.size, 11)
  assert.equal(existsSync(staged.path), true)
  unlinkSync(staged.path)

  // Multi-chunk upload (e.g. large Retina screenshot > 256 KiB IPC cap)
  const bigBuf = Buffer.alloc(300 * 1024)
  for (let i = 0; i < bigBuf.length; i++) bigBuf[i] = i & 0xff
  const CHUNK = 96 * 1024
  const totalChunks = Math.ceil(bigBuf.length / CHUNK)
  let uploadId: string | undefined
  let finalStaged: any = null
  for (let i = 0; i < totalChunks; i++) {
    const slice = bigBuf.subarray(i * CHUNK, Math.min(bigBuf.length, (i + 1) * CHUNK))
    finalStaged = await worker.request('gba.stageAttachment', {
      filename: 'retina-shot.png',
      base64: slice.toString('base64'),
      chunkIndex: i,
      totalChunks,
      ...(uploadId ? { uploadId } : {}),
    })
    if (finalStaged.uploadId) uploadId = finalStaged.uploadId
  }
  assert.equal(finalStaged.size, bigBuf.length)
  assert.equal(Buffer.compare(readFileSync(finalStaged.path), bigBuf), 0)
  unlinkSync(finalStaged.path)

  await worker.request('gba.presets.save', {
    botId: 'bot-1',
    presets: [{ id: 'p1', label: '润色', prefix: '帮我润色：\n' }],
  })
  await worker.request('gba.notify.set', { enabled: false })

  const prefs = await worker.request('gba.prefs.get')
  assert.equal(prefs.notifyOnReply, false)
  assert.equal(prefs.presetsByBot['bot-1'][0].label, '润色')
  await worker.deactivate()
})

test('orca.targets filters out proxy-shell bots and supports sendToBot & contextSnapshot', async () => {
  const noopRunner: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const orcaCalls: { args: string[]; input?: string }[] = []
  const mockOrcaCli: OrcaCliRunner = async (args, options) => {
    orcaCalls.push({ args, input: options?.input })
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            bots: [
              { id: 'bot-atlas', name: 'Atlas', agent: 'claude', paused: false, specialty: 'Project lead' },
              { id: 'bot-proxy', name: 'Alpha Bot', agent: 'claude', paused: false, specialty: '云端 Grok Bot「Alpha Bot」的极速侧边栏代理。' },
            ],
          },
        },
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            worktrees: [
              { botHome: true, bot: 'Atlas', worktreeId: 'folder:atlas-1', path: '/tmp/bots/atlas' },
              { botHome: true, bot: 'Alpha Bot', worktreeId: 'folder:proxy-1', path: '/tmp/bots/bot-14' },
            ],
          },
        },
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return { ok: true, data: { ok: true, result: { terminalId: 'chat-tab-1' } } }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(noopRunner, {
    orcaCli: mockOrcaCli,
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'Demo Workspace',
        terminals: [],
      },
      'workspace.list': {
        workspaces: [
          { id: 'ws-1', kind: 'worktree', name: 'Demo Workspace', project: 'Demo Workspace', branch: 'main', path: '/tmp/demo', hostId: 'local' },
        ],
        truncated: false,
      },
      'agents.list': { agents: [] },
    },
  })

  const worker = await mountWorker(mod, { host })
  const targets = await worker.request('orca.targets')
  assert.equal(targets.orcaBots.length, 1)
  assert.equal(targets.orcaBots[0].name, 'Atlas')

  const snap = await worker.request('orca.contextSnapshot')
  assert.equal(snap.ok, true)
  assert.equal(snap.markdown.includes('Demo Workspace'), true)

  const botRes = await worker.request('orca.sendToBot', {
    botId: 'bot-atlas',
    worktreeId: 'folder:atlas-1',
    agent: 'claude',
    text: '执行测试',
  })
  assert.equal(botRes.ok, true)

  const resolvedShort = await worker.request('orca.resolveContext', {
    kind: 'bot',
    name: 'UI',
    lastAsked: '改一下按钮',
    lastSaid: '已把主按钮改成圆角石墨黑。',
  })
  assert.equal(resolvedShort.ok, true)
  assert.equal(resolvedShort.label, '💬 UI 刚才的回复')
  assert.equal(resolvedShort.attachmentPath, undefined)

  const resolvedLong = await worker.request('orca.resolveContext', {
    kind: 'bot',
    name: 'UI',
    lastAsked: '长方案',
    lastSaid: '很长的回复内容。'.repeat(300),
  })
  assert.equal(resolvedLong.ok, true)
  assert.equal(Boolean(resolvedLong.attachmentPath && existsSync(resolvedLong.attachmentPath)), true)
  if (resolvedLong.attachmentPath) unlinkSync(resolvedLong.attachmentPath)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('SDK direct engine loads full cloud transcript, handles proactive bot messages, and pushes SSE updates', async () => {
  const parsed = transcriptToReceipts(
    [
      {
        seq: '12',
        updatedSeq: '12',
        entryId: 'e-reply',
        entryKind: 'send-message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: 'SDK 直连回复' } },
      },
      {
        seq: '11',
        updatedSeq: '11',
        entryId: 'e-user',
        entryKind: 'message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '手机端发的消息' },
      },
      {
        seq: '10',
        updatedSeq: '10',
        entryId: 'e-proactive',
        entryKind: 'send-message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'send-message', timestampMs: 500, message: { type: 'text', content: '早报主动推送' } },
      },
    ],
    'bot-1',
    'Alpha Bot'
  )

  assert.equal(parsed.receipts.length, 2)
  assert.equal(parsed.receipts[0].text, '')
  assert.equal(parsed.receipts[0].replies[0].text, '早报主动推送')
  assert.equal(parsed.receipts[1].text, '手机端发的消息')
  assert.equal(parsed.receipts[1].replies[0].text, 'SDK 直连回复')

  const sdkSent: string[] = []
  const mockSdkClient: SdkClientLike = {
    async getMe() { return {} },
    async listBots() {
      return {
        bots: [
          {
            id: 'bot-1',
            name: 'Alpha Bot',
            description: '主 Bot',
            sessionId: '',
            avatarShape: 'circle',
            avatarColor: 'pink',
            avatar: { character: { baseHex: '#FF309B', shape: 'circle', color: 'pink' } } as any,
          } as any,
        ],
      }
    },
    async listAgentStatuses() { return { statuses: [{ agentId: 'bot-1', isRunning: false, client: { unreadCount: 0, lastActivityAtMs: '2000' } }] } },
    async listTranscript() {
      return {
        generation: 0,
        entries: [
          {
            seq: '12',
            updatedSeq: '12',
            entryId: 'e-reply',
            entryKind: 'send-message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: 'SDK 直连回复' } },
          },
          {
            seq: '11',
            updatedSeq: '11',
            entryId: 'e-user',
            entryKind: 'message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '手机端发的消息' },
          },
        ],
      }
    },
    async sendMessage({ text }) {
      sdkSent.push(text)
      return { botId: 'bot-1', messageId: 'sdk-msg-1', delivery: 'accepted-temporal', dispatched: true }
    },
    async *watchBot() {
      yield {
        type: 'message',
        id: 'cur-1',
        data: {
          botId: 'bot-1',
          sessionId: '',
          generation: 0,
          seq: '13',
          updatedSeq: '13',
          entryId: 'e-live-1',
          replay: false,
          operation: 'upsert',
          text: '实时 SSE 推送回复',
        },
      }
    },
  }

  const sdkMgr: SdkManagerLike = {
    async getClient() { return mockSdkClient },
    invalidate() {},
    startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
  }

  // GBA completely offline -> SDK still works 100%!
  const offlineGba: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const { host, mod } = createMockWorker(offlineGba, { sdk: sdkMgr })
  const worker = await mountWorker(mod, { host })

  const boot = await worker.request('gba.bootstrap')
  assert.equal(boot.connected, true)
  assert.equal(boot.engine, 'sdk')
  assert.equal(boot.bots[0].name, 'Alpha Bot')

  const hist = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1' })
  assert.equal(hist.engine, 'sdk')
  assert.equal(hist.receipts.length, 1)

  const sent = await worker.request('gba.send', { accountId: 'sdk', botId: 'bot-1', text: '无 GBA 发送' })
  assert.equal(sent.engine, 'sdk')
  assert.deepEqual(sdkSent, ['无 GBA 发送'])

  await new Promise((r) => setTimeout(r, 40))
  assert.equal(worker.posts.some((p: any) => p.event === 'sdk.historySync'), true)
  await worker.deactivate()
})

test('v0.5.0: openWorkbench, history beforeSeq pagination, agent.state sdk.botRunning, and file auto-launch GBA', async () => {
  const orcaCalls: string[][] = []
  const mockOrcaCli: OrcaCliRunner = async (args) => {
    orcaCalls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            plugins: [{ pluginKey: 'woyun520.grok-bot-direct', status: 'running' }],
          },
        },
      }
    }
    if (args[0] === 'plugin' && args[1] === 'open') {
      return { ok: true, data: { ok: true } }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  let gbaLaunched = false
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return gbaLaunched
        ? { ok: true, data: { ok: true, result: { connected: true, accounts: [] } } }
        : { ok: false, code: 'APP_NOT_RUNNING' }
    }
    if (args[0] === 'send') {
      if (!gbaLaunched) return { ok: false, code: 'APP_NOT_RUNNING' }
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: 'rcpt-file-1',
              accountId: 'acct-1',
              botId: 'bot-1',
              botName: 'Alpha Bot',
              text: '看这张图',
              files: ['/tmp/demo.png'],
              status: 'sent',
              phase: 'done',
              createdAt: 3000,
              replies: [{ id: 'rep-1', text: '收到图片' }],
            },
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const seenBeforeSeqs: Array<string | undefined> = []
  const mockSdkClient: SdkClientLike = {
    async getMe() { return {} },
    async listBots() { return { bots: [{ id: 'bot-1', name: 'Alpha Bot', description: 'Main Bot', sessionId: '' } as any] } },
    async listAgentStatuses() { return { statuses: [{ agentId: 'bot-1', isRunning: true, client: { unreadCount: 0 } }] } },
    async listTranscript({ beforeSeq }) {
      seenBeforeSeqs.push(beforeSeq)
      if (beforeSeq === '10') {
        return {
          generation: 0,
          entries: [
            {
              seq: '9',
              updatedSeq: '9',
              entryId: 'e-old-reply',
              entryKind: 'send-message',
              bodyOmitted: false,
              blobHash: null,
              body: { kind: 'send-message', requestId: 'req-0', timestampMs: 200, message: { type: 'text', content: '更早的回复' } },
            },
            {
              seq: '8',
              updatedSeq: '8',
              entryId: 'e-old-user',
              entryKind: 'message',
              bodyOmitted: false,
              blobHash: null,
              body: { kind: 'message', role: 'user', requestId: 'req-0', timestampMs: 100, content: '更早的问题' },
            },
          ],
        }
      }
      return {
        generation: 0,
        entries: [
          {
            seq: '11',
            updatedSeq: '11',
            entryId: 'e-reply',
            entryKind: 'send-message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: '新回复' } },
          },
          {
            seq: '10',
            updatedSeq: '10',
            entryId: 'e-user',
            entryKind: 'message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '新问题' },
          },
        ],
      }
    },
    async sendMessage() {
      return { botId: 'bot-1', messageId: 'm1', delivery: 'accepted', dispatched: true }
    },
    async *watchBot() {
      yield {
        type: 'agent.state',
        id: 'st-1',
        data: { botId: 'bot-1', live: [{ isRunning: true, isComposingMessage: false }] },
      }
      yield {
        type: 'message',
        id: 'm-1',
        data: {
          botId: 'bot-1',
          sessionId: '',
          generation: 0,
          seq: '12',
          updatedSeq: '12',
          entryId: 'e-live-done',
          replay: false,
          operation: 'upsert',
          text: '回答已完成',
        },
      }
    },
  }

  const sdkMgr: SdkManagerLike = {
    async getClient() { return mockSdkClient },
    invalidate() {},
    startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
  }

  const { host, mod } = createMockWorker(runner, {
    orcaCli: mockOrcaCli,
    sdk: sdkMgr,
    launcher: async () => { gbaLaunched = true },
  })
  const worker = await mountWorker(mod, { host })

  // 1. orca.openWorkbench resolves dynamic GitHub publisher pluginKey
  const wb = await worker.request('orca.openWorkbench', { botId: 'bot-1' })
  assert.equal(wb.ok, true)
  const openCall = orcaCalls.find((a) => a[0] === 'plugin' && a[1] === 'open')
  assert.equal(Boolean(openCall && openCall[2] === 'woyun520.grok-bot-direct' && openCall.includes('--editor')), true)
  const editorPath = openCall![openCall!.indexOf('--editor') + 1]
  assert.equal(existsSync(editorPath), true)

  // 2. gba.history pagination (limit=2 -> hasMore true, oldestSeq '10') + SSE sdk.botRunning
  const page1 = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1', limit: 2 })
  assert.equal(page1.oldestSeq, '10')
  assert.equal(page1.hasMore, true)

  const page2 = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1', limit: 2, beforeSeq: '10' })
  assert.equal(page2.oldestSeq, '8')
  assert.equal(page2.receipts[0].text, '更早的问题')
  assert.equal(seenBeforeSeqs.includes('10'), true)

  await new Promise((r) => setTimeout(r, 40))
  const runningPosts = worker.posts.filter((p: any) => p.event === 'sdk.botRunning' && p.payload.botId === 'bot-1')
  assert.equal(runningPosts.some((p: any) => p.payload.isRunning === true), true)
  assert.equal(runningPosts[runningPosts.length - 1].payload.isRunning, false)

  // 3. gba.send with local file auto-launches GBA when APP_NOT_RUNNING
  const fileRes = await worker.request('gba.send', {
    accountId: 'sdk',
    botId: 'bot-1',
    text: '看这张图',
    files: ['/tmp/demo.png'],
  })
  assert.equal(gbaLaunched, true)
  assert.equal(fileRes.engine, 'gba')
  assert.equal(fileRes.receipt.id, 'rcpt-file-1')

  await worker.deactivate()
})

 test('Issue 11: one deduplicated retry, honest SDK errors and conditional GBA fallback', async () => {
 for (const mode of ['recover','offline','fallback','fallback-fails','uncertain']) {
 let sends=0; let gbaSends=0; let invalidations=0; const ids:string[]=[]
 const client:any = {
 getMe:async()=>({}), listTranscript:async()=>({generation:0,entries:[]}),
 async *watchBot(){},
 sendMessage:async(args:any)=>{ sends++; ids.push(args.messageId); if(mode==='recover' && sends===2) return {messageId:'ok'};
 throw Object.assign(new Error('failed'),{code:'SEND_UNCONFIRMED',httpStatus:mode==='uncertain'?502:401,serverCode:'unauthenticated',detail:'session expired',retrySafe:mode!=='uncertain'}) }
 }
 const runner:CliRunner=async(args)=>{
 if(args[0]==='status') return {ok:mode!=='offline',data:{result:{connected:mode!=='offline'}}}
 gbaSends++; return mode==='fallback'?{ok:true,data:{result:{receipt:{id:'gba-ok',status:'sent',replies:[{text:'ok'}]}}}}:{ok:false,code:'GBA_FAILED'}
 }
 const {mod}=createMockWorker(runner,{sdk:{...NO_SDK,getClient:async()=>client,invalidate(){invalidations++}}})
 const w=await mountWorker(mod)
 const res:any=await w.request('gba.send',{accountId:'sdk',botId:'bot-1',text:'context kept'})
 assert.equal(sends,2); assert.equal(ids[0],ids[1]); assert.equal(invalidations,1)
 if(mode==='recover'||mode==='fallback') assert.ok(res.receipt)
 else {assert.equal(res.error.code,'SEND_UNCONFIRMED');assert.equal(res.error.httpStatus,mode==='uncertain'?502:401); assert.ok(res.error.message.includes('session expired'));assert.ok(!JSON.stringify(res).includes('undefined'))}
 assert.equal(gbaSends,mode==='fallback'||mode==='fallback-fails'?1:0)

 }
 })
