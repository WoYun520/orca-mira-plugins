import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { cleanMuseText, type MuseBridge } from './muse-bridge.mjs'
import { createMcpHandler } from './mcp-server.mjs'
import { registerWorkerHandlers, spillPromptToFile, type OrcaCliRunner } from './worker'

// Tests never write into ~/.config/orca-muse-browser: the workbench file goes to a throw-away folder.
const TEST_CONFIG_DIR = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-browser-test-'))
process.on('exit', () => rmSync(TEST_CONFIG_DIR, { recursive: true, force: true }))

function createFakeBridge(): MuseBridge {
  const sessions = [
    {
      sessionId: 'sess-main',
      title: 'Main chat',
      isPrimary: true,
      pinned: false,
      archived: false,
      status: 'completed',
      snippet: '欢迎来到主对话',
      unreadCount: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000100000,
      canSendMessages: true,
    },
    {
      sessionId: 'sess-video',
      title: 'Replicate viral videos with Meta Muse',
      isPrimary: false,
      pinned: false,
      archived: false,
      status: 'completed',
      snippet: '视频复刻质检结果',
      unreadCount: 0,
      createdAt: 1700000050000,
      updatedAt: 1700000200000,
      canSendMessages: true,
    },
  ]
  const historyMap: Record<string, any[]> = {
    'sess-main': [
      { id: 'u1', role: 'user', content: '你好 Muse', createdAt: '2026-12-08T00:00:00Z', isStreaming: false },
      { id: 'a1', role: 'assistant', content: '你好！有什么可以帮你？', createdAt: '2026-12-08T00:00:05Z', isStreaming: false },
    ],
    'sess-video': [
      { id: 'u2', role: 'user', content: '复刻视频', createdAt: '2026-12-08T00:01:00Z', isStreaming: false },
      { id: 'a2', role: 'assistant', content: '已完成首帧与质检。', createdAt: '2026-12-08T00:01:10Z', isStreaming: false },
    ],
  }
  let pref: 'auto' | 'chrome' | 'headless' = 'auto'
  return {
    getEnginePref() { return pref },
    setEnginePref(next) { pref = next },
    async checkStatus() {
      return { connected: true, needsLogin: false, enginePref: pref, activeEngine: pref === 'headless' ? 'headless' : 'chrome', error: null, tabId: 'TAB-1', url: 'https://muse.ai/' }
    },
    async listSessions() {
      return { connected: true, needsLogin: false, enginePref: pref, activeEngine: pref === 'headless' ? 'headless' : 'chrome', error: null, sessions }
    },
    async readHistory({ sessionId, isPrimary }) {
      return {
        sessionId,
        isPrimary: Boolean(isPrimary),
        messages: historyMap[sessionId] || [],
        source: 'cache',
      }
    },
    async syncSnapshot(opts) {
      const sid = opts?.sessionId || 'sess-main'
      return {
        connected: true,
        needsLogin: false,
        enginePref: pref,
        activeEngine: pref === 'headless' ? 'headless' : 'chrome',
        error: null,
        sessions,
        sessionId: sid,
        isPrimary: Boolean(opts?.isPrimary),
        messages: historyMap[sid] || [],
        isGenerating: false,
        transcriptStale: false,
      }
    },
    async extractBlobToFile({ destPath }) {
      const sample = Buffer.alloc(90 * 1024, 0x55)
      await writeFile(destPath, sample)
      return { ok: true, size: sample.length, mimeType: 'video/mp4' }
    },
    async readSandboxFile({ sandboxPath, destPath, wantText }) {
      const body = `# Prompt for ${sandboxPath}\n详细提示词正文`
      await writeFile(destPath, body, 'utf8')
      return { ok: true, size: Buffer.byteLength(body, 'utf8'), resolvedPath: sandboxPath, ...(wantText ? { text: body } : {}) }
    },
    async sendMessage({ sessionId, newChat, text, onProgress }) {
      const targetId = newChat ? 'sess-new-1' : (sessionId || 'sess-main')
      onProgress?.({ sessionId: targetId, text: '正在思考…', isStreaming: true })
      const reply = `Muse 收到：${text}`
      onProgress?.({ sessionId: targetId, text: reply, isStreaming: false })
      const msgs = [
        ...(historyMap[targetId] || []),
        { id: 'u-new', role: 'user' as const, content: text, createdAt: '2026-12-08T00:05:00Z', isStreaming: false },
        { id: 'a-new', role: 'assistant' as const, content: reply, createdAt: '2026-12-08T00:05:03Z', isStreaming: false },
      ]
      historyMap[targetId] = msgs
      return { ok: true, sessionId: targetId, reply, messages: msgs }
    },
    async startLogin(opts) {
      opts?.onLoggedIn?.()
      return { ok: true }
    },
    async stopEngine() {
      return { ok: true }
    },
  }
}

test('cleanMuseText replaces hatch widget tags cleanly', () => {
  const cleaned = cleanMuseText('正文内容\n\n[[hatch_widget:widget-123]]\n\n结尾')
  assert.ok(cleaned.includes('[Muse 交互卡片]'))
  assert.ok(!cleaned.includes('[[hatch_widget'))
})

test('muse.bootstrap restores selected session, muse.send streams progress and notifies', async () => {
  const host = mockHost({
    storage: { selectedSessionId: 'sess-video' },
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const boot: any = await worker.request('muse.bootstrap', {})
  assert.deepEqual(worker.refusals, [])
  assert.equal(boot.connected, true)
  assert.equal(boot.enginePref, 'auto')
  assert.equal(boot.activeEngine, 'chrome')
  assert.equal(boot.selectedSessionId, 'sess-video')
  assert.equal(boot.messages.length, 2)

  const sw: any = await worker.request('muse.setEngine', { enginePref: 'headless' })
  assert.equal(sw.ok, true)
  assert.equal(sw.enginePref, 'headless')

  const sendRes: any = await worker.request('muse.send', {
    sessionId: 'sess-video',
    isPrimary: false,
    text: '把镜头放慢一点',
  })
  assert.equal(sendRes.ok, true)
  assert.equal(sendRes.reply, 'Muse 收到：把镜头放慢一点')
  assert.ok(worker.posts.some((p) => p.event === 'muse.stream' && (p.payload as any)?.done === true))
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('muse.startLogin triggers loginComplete panel event and notification after silent handoff', async () => {
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })
  const res: any = await worker.request('muse.startLogin', {})
  assert.equal(res.ok, true)
  assert.ok(worker.posts.some((p) => p.event === 'muse.loginComplete' && (p.payload as any)?.ok === true))
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('muse.startLogin reports a failed login window to the panel and the log instead of waiting silently', async () => {
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const bridge = createFakeBridge()
  bridge.startLogin = async (opts) => {
    opts?.onLoginFailed?.('登录页 auth.muse.ai 打不开（ERR_CONNECTION_CLOSED）')
    return { ok: true }
  }
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge, writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })
  const res: any = await worker.request('muse.startLogin', {})
  assert.equal(res.ok, true)
  const failed = worker.posts.find((p) => p.event === 'muse.loginFailed')
  assert.ok(failed, 'panel is told the login failed')
  assert.match(String((failed!.payload as any).error), /auth\.muse\.ai/)
  assert.equal(worker.posts.some((p) => p.event === 'muse.loginComplete'), false)
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.ok(worker.logs.some((l) => /login: not completed/.test(String(l))), 'orca plugin logs shows why')
})

test('muse.openWorkbench and muse.dispatch route to terminal or new Orca chat', async () => {
  const cliCalls: string[][] = []
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return { ok: true, data: { ok: true, result: { plugins: [{ pluginKey: 'local.muse-browser', status: 'running' }] } } }
    }
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'Demo', terminals: [{ id: 't-2', title: 'Shell' }] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'Demo', path: '/tmp/demo', branch: 'main', hostId: 'local' }], truncated: false },
      'agents.list': { agents: [{ terminalId: 't-1', title: 'Antigravity', agent: 'antigravity', state: 'done', stateStartedAt: Date.now() }] },
      'terminal.sendText': { accepted: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
    },
  }
  const worker = await mountWorker(mod, { host })

  const wb: any = await worker.request('muse.openWorkbench', { sessionId: 'sess-video' })
  assert.equal(wb.ok, true)
  assert.ok(cliCalls.some((c) => c[0] === 'plugin' && c[2] === 'local.muse-browser' && c[3] === '--editor'))

  const targets: any = await worker.request('muse.targets', {})
  assert.equal(targets.workspaceId, 'ws-1')
  assert.equal(targets.terminals.length, 2)

  const termRes: any = await worker.request('muse.dispatch', { text: '方案 A', mode: 'terminal', terminalId: 't-1' })
  assert.equal(termRes.ok, true)

  const chatRes: any = await worker.request('muse.dispatch', { text: '方案 B', note: '按这个实现', mode: 'chat', workspacePath: '/tmp/demo' })
  assert.equal(chatRes.ok, true)
  assert.ok(cliCalls.some((c) => c[0] === 'agent' && c[1] === 'launch' && c.includes('path:/tmp/demo')))
})

test('MCP handler exposes muse_status, muse_list_chats, muse_read_chat, and muse_ask cleanly', async () => {
  const handle = createMcpHandler(createFakeBridge())

  const st: any = await handle('muse_status', {})
  assert.equal(st.isError, false)
  assert.equal(JSON.parse(st.content[0].text).connected, true)

  const list: any = await handle('muse_list_chats', { limit: 10 })
  assert.equal(JSON.parse(list.content[0].text).count, 2)

  const read: any = await handle('muse_read_chat', {})
  assert.equal(JSON.parse(read.content[0].text).sessionId, 'sess-main')

  const ask: any = await handle('muse_ask', { message: '测试联动提问', newChat: true })
  const askData = JSON.parse(ask.content[0].text)
  assert.equal(askData.sessionId, 'sess-new-1')
  assert.equal(askData.reply, 'Muse 收到：测试联动提问')
})

test('muse.prepareMedia and muse.readMediaChunk stream cached video in 36KB chunks without non-JSON fields', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false, mediaCacheDir: join(TEST_CONFIG_DIR, 'media-cache') })
    },
  }
  const worker = await mountWorker(mod, { host })

  const prep: any = await worker.request('muse.prepareMedia', {
    sessionId: 'sess-video',
    isPrimary: false,
    msgId: 'm-vid-1',
    mediaKey: 'm-vid-1::0',
    kind: 'video',
    label: 'demo.mp4',
    mimeType: 'video/mp4',
  })
  assert.equal(prep.ok, true)
  assert.ok(prep.cacheKey)
  assert.equal(prep.totalChunks, 3)

  let totalBytes = 0
  for (let i = 0; i < prep.totalChunks; i++) {
    const ch: any = await worker.request('muse.readMediaChunk', {
      cacheKey: prep.cacheKey,
      chunkIndex: i,
      chunkBytes: prep.chunkBytes,
    })
    totalBytes += Buffer.from(ch.base64, 'base64').length
  }
  assert.equal(totalBytes, 90 * 1024)
})

test('muse.readSandboxFile syncs Markdown and image files cleanly from Muse CVM', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false, mediaCacheDir: join(TEST_CONFIG_DIR, 'media-cache') })
    },
  }
  const worker = await mountWorker(mod, { host })

  const md: any = await worker.request('muse.readSandboxFile', {
    sandboxPath: 'sandbox://workspace/your_files/demo/prompt.md',
    label: '详细提示词',
  })
  assert.equal(md.ok, true)
  assert.equal(md.kind, 'markdown')
  assert.ok(md.text.includes('详细提示词正文'))
})

test('muse.sync returns lightweight live sessions and current messages for auto-sync without navigation', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const syncRes: any = await worker.request('muse.sync', { sessionId: 'sess-video', isPrimary: false })
  assert.deepEqual(worker.refusals, [])
  assert.equal(syncRes.connected, true)
  assert.equal(syncRes.activeEngine, 'chrome')
  assert.equal(syncRes.sessions.length, 2)
  assert.equal(syncRes.messages.length, 2)
  assert.equal(syncRes.isGenerating, false)
  assert.equal(syncRes.transcriptStale, false)
})

test('muse.openMediaSystem opens only whitelisted media and reveals or refuses everything else', async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-open-'))
  const opened: string[][] = []
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const bridge = createFakeBridge()
  // readSandboxFile in the fake bridge writes whatever name we ask for; the
  // worker caches it under MEDIA_CACHE_DIR with the sandbox file's extension.
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge, writeMcpPointer: false, configDir: dir, mediaCacheDir: join(dir, 'media-cache'), systemOpen: async (args) => { opened.push(args) } })
    },
  }
  const worker = await mountWorker(mod, { host })
  const png: any = await worker.request('muse.readSandboxFile', { sandboxPath: 'sandbox://workspace/out/frame.png', label: 'frame' })
  assert.equal(png.ok, true)
  const cmd: any = await worker.request('muse.readSandboxFile', { sandboxPath: 'sandbox://workspace/out/run.command', label: 'script' })
  assert.equal(cmd.ok, true)
  if (process.platform === 'darwin') {
    const r1: any = await worker.request('muse.openMediaSystem', { cacheKey: png.cacheKey, saveToDownloads: false })
    assert.equal(r1.ok, true)
    assert.equal(r1.revealed, undefined)
    assert.equal(opened.length, 1)
    assert.equal(opened[0].length, 1, 'a .png goes straight to `open <file>`')
    assert.ok(opened[0][0].endsWith('.png'))
    const r2: any = await worker.request('muse.openMediaSystem', { cacheKey: cmd.cacheKey, saveToDownloads: false })
    assert.equal(r2.ok, true)
    assert.equal(r2.revealed, true)
    assert.ok(/Finder/.test(r2.reason))
    assert.deepEqual(opened[1][0], '-R', 'a .command is only revealed in Finder')
    assert.ok(opened[1][1].endsWith('.command'))
    assert.ok(worker.logs.some((l) => /revealed instead of opening/.test(String(l))))
  }
  const missing: any = await worker.request('muse.openMediaSystem', { cacheKey: 'nope', saveToDownloads: false })
  assert.equal(missing.ok, false)
  assert.ok(missing.reason)
  rmSync(dir, { recursive: true, force: true })
})

test('muse.dispatch to a workspace on a remote host uses the host API and inlines Muse files', async () => {
  const cliCalls: string[][] = []
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: 'ws-r', branch: 'main', displayName: 'Box', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-r', kind: 'worktree', name: 'Box', path: '/home/me/app', branch: 'main', hostId: 'ssh:box' }], truncated: false },
      'agents.list': { agents: [] },
      'agent.launch': { terminalId: 't-remote' },
    },
  })
  const dl = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-dl-'))
  try {
    const mod = {
      default(orca: OrcaWorkerApi) {
        registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR, downloadDir: dl })
      },
    }
    const worker = await mountWorker(mod, { host })
    const targets: any = await worker.request('muse.targets', {})
    assert.equal(targets.isRemote, true, JSON.stringify(targets))
    assert.equal(targets.hostId, 'ssh:box')

    const res: any = await worker.request('muse.dispatch', {
      text: '方案见附件',
      mode: 'chat',
      workspaceId: 'ws-r',
      workspacePath: '/home/me/app',
      agent: 'codex',
      attachments: [{ kind: 'file', label: '补齐方案', name: 'plan.md', path: 'sandbox://workspace/p/plan.md', mimeType: 'text/markdown' }],
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(cliCalls.some((c) => c[0] === 'agent'), false, 'the local CLI is not used for a remote workspace')
    const launch = host.callsOf('agent.launch')
    assert.equal(launch.length, 1)
    const params: any = (launch[0] as any).params ?? launch[0]
    assert.equal(params.workspaceId, 'ws-r')
    assert.equal(params.agent, 'codex')
    assert.match(params.prompt, /方案见附件/)
    assert.match(params.prompt, /# Prompt for sandbox:\/\/workspace\/p\/plan\.md/, 'the Markdown file is inlined')
    assert.ok(params.prompt.length <= 4096)
  } finally {
    rmSync(dl, { recursive: true, force: true })
  }
})

test('muse.dispatch to a workspace on a paired Orca server launches it there with --environment', async () => {
  const cliCalls: string[][] = []
  const wsId = 'repo-mac::/Users/me/app'
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'environment' && args[1] === 'list') {
      return { ok: true, data: { ok: true, result: { environments: [{ id: 'env-off', name: 'apple' }, { id: 'env-mac', name: 'mac' }] } } }
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      const env = args[args.indexOf('--environment') + 1]
      return env === 'env-mac' && args.includes(`id:${wsId}`)
        ? { ok: true, data: { ok: true, result: { worktree: { id: wsId } } } }
        : { ok: false, code: env === 'env-off' ? 'remote_runtime_unavailable' : 'selector_not_found' }
    }
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: wsId, branch: 'main', displayName: 'Mac app', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'Demo', path: '/tmp/demo', branch: 'main', hostId: 'local' }], truncated: false },
      'agents.list': { agents: [] },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
    },
  }
  const worker = await mountWorker(mod, { host })
  const targets: any = await worker.request('muse.targets', {})
  assert.equal(targets.isRemote, true, JSON.stringify(targets))

  const res: any = await worker.request('muse.dispatch', { text: '方案 C', mode: 'chat', workspaceId: wsId, agent: 'claude' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.match(String(res.note), /mac/)
  const launch = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')
  assert.ok(launch, JSON.stringify(cliCalls))
  assert.equal(launch![launch!.indexOf('--environment') + 1], 'env-mac')
  assert.equal(launch![launch!.indexOf('--worktree') + 1], `id:${wsId}`)
  assert.match(launch![launch!.indexOf('--prompt') + 1], /方案 C/)
  assert.equal(host.callsOf('agent.launch').length, 0, 'the local host API is not asked for a workspace it does not have')

  // Second dispatch reuses the server found the first time.
  cliCalls.length = 0
  await worker.request('muse.dispatch', { text: '方案 D', mode: 'chat', workspaceId: wsId })
  assert.equal(cliCalls.some((c) => c[0] === 'worktree'), false)
})

test('muse.chats lists the open chats newest first and muse.dispatch existing sends into one, here or on a paired server', async () => {
  const cliCalls: string[][] = []
  const macWs = 'repo-mac::/Users/me/app'
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'environment') return { ok: true, data: { ok: true, result: { environments: [{ id: 'env-mac', name: 'mac' }] } } }
    if (args[0] === 'worktree' && args[1] === 'show') {
      return args.includes(`id:${macWs}`) ? { ok: true, data: { ok: true, result: { worktree: { id: macWs } } } } : { ok: false, code: 'selector_not_found' }
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return {
        ok: true,
        data: { ok: true, result: { agents: [
          { orcaSessionId: 'old-chat-1', kind: 'chat', agent: 'codex', state: 'done', title: 'Demo', lastAssistantMessage: 'old', updatedAt: 100 },
          { kind: 'terminal', agent: 'claude', state: 'working', updatedAt: 999 },
          { orcaSessionId: 'new-chat-2', kind: 'chat', agent: 'claude', state: 'working', title: 'Demo', lastAssistantMessage: '最新的回复\n第二行', updatedAt: 500 },
        ] } },
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') return { ok: true, data: { ok: true, result: { requestId: 'r1' } } }
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'Demo', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'Demo', path: '/tmp/demo', branch: 'main', hostId: 'local' }], truncated: false },
      'agents.list': { agents: [] },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
    },
  }
  const worker = await mountWorker(mod, { host })

  const listed: any = await worker.request('muse.chats', { workspaceId: 'ws-1' })
  assert.deepEqual(listed.chats.map((c: any) => c.id), ['new-chat-2', 'old-chat-1'], 'chats only, newest first')
  assert.equal(listed.chats[0].snippet, '最新的回复 第二行')
  assert.equal(listed.environment, null)
  assert.deepEqual(cliCalls.find((c) => c[1] === 'list'), ['agent', 'list', '--worktree', 'id:ws-1', '--json'])

  const res: any = await worker.request('muse.dispatch', { text: '方案 E', note: '照做', mode: 'existing', chatId: 'new-chat-2', workspaceId: 'ws-1' })
  assert.equal(res.ok, true, JSON.stringify(res))
  const send = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'send')!
  assert.equal(send[2], 'orca_session_id:new-chat-2')
  assert.match(send[send.indexOf('--text') + 1], /方案 E/)
  assert.equal(send.includes('--environment'), false)
  assert.equal(cliCalls.some((c) => c[1] === 'launch'), false, 'no new chat is started')

  // On a paired server: listed and sent there.
  cliCalls.length = 0
  const macList: any = await worker.request('muse.chats', { workspaceId: macWs })
  assert.equal(macList.environment, 'mac')
  const macListCall = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'list')!
  assert.equal(macListCall[macListCall.indexOf('--environment') + 1], 'env-mac')
  const macRes: any = await worker.request('muse.dispatch', { text: '方案 F', mode: 'existing', chatId: 'new-chat-2', workspaceId: macWs })
  assert.equal(macRes.ok, true, JSON.stringify(macRes))
  const macSend = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'send')!
  assert.deepEqual(macSend.slice(0, 5), ['agent', 'send', '--environment', 'env-mac', 'orca_session_id:new-chat-2'])

  const bad: any = await worker.request('muse.dispatch', { text: 'x', mode: 'existing', chatId: '', workspaceId: 'ws-1' })
  assert.equal(bad.ok, false)
})

test('terminals of a workspace on a paired Orca server are listed and written to on that server', async () => {
  const cliCalls: string[][] = []
  const macWs = 'repo-mac::/Users/me/app'
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'environment') return { ok: true, data: { ok: true, result: { environments: [{ id: 'env-mac', name: 'mac' }] } } }
    if (args[0] === 'worktree') return { ok: true, data: { ok: true, result: { worktree: { id: macWs } } } }
    if (args[0] === 'agent' && args[1] === 'list') return { ok: true, data: { ok: true, result: { agents: [] } } }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return { ok: true, data: { ok: true, result: { terminals: [{ handle: 'term_mac_1', title: 'zsh' }, { handle: '', title: 'bad' }] } } }
    }
    if (args[0] === 'terminal' && args[1] === 'send') return { ok: true, data: { ok: true, result: {} } }
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: macWs, branch: 'main', displayName: 'Mac app', terminals: [{ id: 'local-only', title: 'x' }] },
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      'terminal.sendText': { accepted: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
    },
  }
  const worker = await mountWorker(mod, { host })
  const targets: any = await worker.request('muse.targets', {})
  assert.equal(targets.pairedServer, true)

  const listed: any = await worker.request('muse.chats', { workspaceId: macWs })
  assert.deepEqual(listed.terminals, [{ id: 'term_mac_1', title: 'zsh', agent: 'terminal' }])
  const termList = cliCalls.find((c) => c[0] === 'terminal' && c[1] === 'list')!
  assert.equal(termList[termList.indexOf('--environment') + 1], 'env-mac')

  const res: any = await worker.request('muse.dispatch', { text: '方案 G', mode: 'terminal', terminalId: 'term_mac_1', workspaceId: macWs })
  assert.equal(res.ok, true, JSON.stringify(res))
  const send = cliCalls.find((c) => c[0] === 'terminal' && c[1] === 'send')!
  assert.deepEqual(send.slice(0, 6), ['terminal', 'send', '--environment', 'env-mac', '--terminal', 'term_mac_1'])
  assert.ok(send.includes('--enter'))
  assert.match(send[send.indexOf('--text') + 1], /方案 G/)
  assert.equal(host.callsOf('terminal.sendText').length, 0, 'not sent to a local terminal')
})

test('local terminal dispatch returns strict JSON without undefined error field', async () => {
  const handlers = new Map<string, (input: any) => Promise<any>>()
  let accepted = true
  const fakeOrca: any = {
    log() {},
    storage: {
      async get() { return null },
      async set() {},
    },
    commands: { register() {} },
    panels: {
      handle(name: string, fn: (input: any) => Promise<any>) { handlers.set(name, fn) },
      post() {},
    },
    host: {
      async call(method: string) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-1', name: 'Demo', path: '/tmp/demo', hostId: 'local' }] }
        if (method === 'terminal.sendText') return { accepted }
        return { ok: true }
      },
    },
  }
  registerWorkerHandlers(fakeOrca, { bridge: createFakeBridge(), writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
  const dispatch = handlers.get('muse.dispatch')!
  const okRes = await dispatch({ text: '方案 H', mode: 'terminal', terminalId: 't-1', workspaceId: 'ws-1' })
  assert.equal(okRes.ok, true)
  assert.equal(Object.prototype.hasOwnProperty.call(okRes, 'error'), false, 'no error: undefined key on success')

  accepted = false
  const failRes = await dispatch({ text: '方案 H', mode: 'terminal', terminalId: 't-1', workspaceId: 'ws-1' })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.error, '终端没有接收')
})

test('spillPromptToFile writes atomically with 0600 mode, random suffix, and refuses symlink escape', async () => {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'muse-spill-'))
  const dl = join(root, 'downloads')
  const outside = join(root, 'outside')
  mkdirSync(dl, { recursive: true })
  mkdirSync(outside, { recursive: true })
  try {
    const f1 = await spillPromptToFile('prompt one', dl)
    const f2 = await spillPromptToFile('prompt two', dl)
    assert.notEqual(f1, f2, 'random suffix prevents same-millisecond collision')
    assert.equal(readFileSync(f1, 'utf8'), 'prompt one')
    assert.equal(readFileSync(f2, 'utf8'), 'prompt two')
    if (process.platform !== 'win32') {
      assert.equal(statSync(f1).mode & 0o777, 0o600, 'spilled prompt is owner-read/write only')
    }

    const dlSym = join(root, 'downloads-sym')
    mkdirSync(join(dlSym, 'Muse'), { recursive: true })
    let linked = false
    try {
      symlinkSync(outside, join(dlSym, 'Muse', 'dispatch'))
      linked = true
    } catch {}
    if (linked) {
      await assert.rejects(() => spillPromptToFile('escape', dlSym), (err: any) => err?.code === 'SYMLINK')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('default dispatch agent is antigravity, remembers manual switch, and muse.setEngine clears cache', async () => {
  const cliCalls: string[][] = []
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'Demo', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'Demo', path: '/tmp/demo', branch: 'main', hostId: 'local' }], truncated: false },
      'agents.list': { agents: [] },
    },
  })
  let cacheCleared = 0
  const bridge = createFakeBridge()
  bridge.clearCache = () => { cacheCleared += 1 }
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge, orcaCli, writeMcpPointer: false, configDir: TEST_CONFIG_DIR })
    },
  }
  const worker = await mountWorker(mod, { host })

  const t1: any = await worker.request('muse.targets', {})
  assert.equal(t1.agent, 'antigravity')
  assert.equal(t1.agents[0], 'antigravity')

  await worker.request('muse.dispatch', { text: '默认派发', mode: 'chat', workspacePath: '/tmp/demo' })
  const firstLaunch = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')!
  assert.equal(firstLaunch[firstLaunch.indexOf('--agent') + 1], 'antigravity')

  cliCalls.length = 0
  await worker.request('muse.dispatch', { text: '非法名称回退', mode: 'chat', workspacePath: '/tmp/demo', agent: '-bad' })
  const badLaunch = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')!
  assert.equal(badLaunch[badLaunch.indexOf('--agent') + 1], 'antigravity')

  cliCalls.length = 0
  await worker.request('muse.dispatch', { text: '切换 Agent', mode: 'chat', workspacePath: '/tmp/demo', agent: 'codex' })
  const switchedLaunch = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')!
  assert.equal(switchedLaunch[switchedLaunch.indexOf('--agent') + 1], 'codex')
  const t2: any = await worker.request('muse.targets', {})
  assert.equal(t2.agent, 'codex')

  const sw: any = await worker.request('muse.setEngine', { enginePref: 'headless' })
  assert.equal(sw.ok, true)
  assert.equal(cacheCleared, 1, 'switching engine clears cached history immediately')
})
