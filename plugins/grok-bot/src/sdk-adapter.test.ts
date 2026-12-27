import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { SecretsApi } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { SDK_CREDENTIALS_SECRET_KEY, SdkSessionManager, type SdkClientLike } from './sdk-adapter'
import { BRIDGE_HANDLE_NAME, readBridgeHandle } from './sdk-bridge.mjs'
import { defaultSdkLoader } from './mcp-server.mjs'
import { deactivate, registerWorkerHandlers, type CliRunner, type SdkManagerLike } from './worker'

function tempDir(): string {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'grok-secrets-'))
}

// Orca's real secrets surface, as the test kit mocks it (`secrets:own` from the manifest).
async function secretsFromMockHost(initial: Record<string, string> = {}) {
  const host = mockHost({ secrets: initial, results: { 'statusBar.update': { ok: true } } })
  let captured: SecretsApi | null = null
  const worker = await mountWorker({ default(orca: OrcaWorkerApi) { captured = orca.secrets } }, { host })
  return { host, worker, secrets: captured! }
}

const fakeClientFactory = (seen: string[]) => (creds: { accessToken: string }): SdkClientLike => {
  seen.push(creds.accessToken)
  return {
    async getMe() { return {} },
    async listBots() { return { bots: [] } },
    async listAgentStatuses() { return { statuses: [] } },
    async listTranscript() { return { generation: 0, entries: [] } },
    async sendMessage() { return { botId: '', messageId: '', delivery: '', dispatched: false } },
    async *watchBot() {},
  }
}

test('browser login stores the OAuth tokens in Orca secrets only; nothing is written to disk', async () => {
  const dir = tempDir()
  const { host, worker, secrets } = await secretsFromMockHost()
  const seen: string[] = []
  const logs: string[] = []
  const manager = new SdkSessionManager({
    secrets,
    legacyCredentialsPath: join(dir, 'credentials.json'),
    log: (m) => logs.push(m),
    login: {
      createLogin: () => ({ uuid: 'u', verifier: 'v', loginUrl: 'https://cursor.com/loginDeepControl?x=1' }),
      pollLogin: async () => ({ accessToken: 'tok-live', refreshToken: 'ref-live', selectedTeamId: 7 }),
    },
    createClient: fakeClientFactory(seen),
  })
  assert.equal(await manager.getClient(), null, 'nothing stored yet')
  const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
    manager.startBrowserLogin((ok, error) => resolve({ ok, error }))
  })
  assert.deepEqual(await done, { ok: true, error: undefined })
  const stored = host.data().secrets
  assert.deepEqual(JSON.parse(String(stored[SDK_CREDENTIALS_SECRET_KEY])), { accessToken: 'tok-live', refreshToken: 'ref-live', selectedTeamId: 7 })
  assert.deepEqual(readdirSync(dir), [], 'no file in the config folder')
  const client = await manager.getClient()
  assert.ok(client)
  assert.deepEqual(seen, ['tok-live', 'tok-live'])
  assert.equal(await manager.getClient(), client, 'client is reused while the secret is unchanged')
  await manager.clearCredentials()
  assert.equal(await manager.getClient(), null)
  assert.equal(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY], undefined)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

test('a plaintext credentials file from 0.6.0 is imported into secrets once and then deleted', async () => {
  const dir = tempDir()
  const legacy = join(dir, 'credentials.json')
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old', refreshToken: 'ref-old', selectedTeamId: 3, junk: 1 }))
  const { host, worker, secrets } = await secretsFromMockHost()
  const seen: string[] = []
  const logs: string[] = []
  const manager = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory(seen) })
  const client = await manager.getClient()
  assert.ok(client, 'the old session keeps working')
  assert.deepEqual(seen, ['tok-old'])
  assert.deepEqual(JSON.parse(String(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY])), { accessToken: 'tok-old', refreshToken: 'ref-old', selectedTeamId: 3 })
  assert.equal(existsSync(legacy), false, 'the plaintext file is gone')
  assert.ok(logs.some((l) => /migrated/.test(l)))
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

test('when the secret store refuses, the plaintext file is left untouched and never used; login reports SECRETS_UNAVAILABLE', async () => {
  const dir = tempDir()
  const legacy = join(dir, 'credentials.json')
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old' }))
  const refusing = {
    async get() { return null },
    async set() { throw Object.assign(new Error('no OS keyring'), { code: 'action_failed' }) },
    async delete() {},
  }
  const seen: string[] = []
  const logs: string[] = []
  const manager = new SdkSessionManager({
    secrets: refusing,
    legacyCredentialsPath: legacy,
    log: (m) => logs.push(m),
    createClient: fakeClientFactory(seen),
    login: {
      createLogin: () => ({ uuid: 'u', verifier: 'v', loginUrl: 'https://cursor.com/loginDeepControl?x=1' }),
      pollLogin: async () => ({ accessToken: 'tok-live', refreshToken: 'ref-live' }),
    },
  })
  assert.equal(await manager.getClient(), null)
  assert.equal(existsSync(legacy), true, 'file kept as-is')
  assert.deepEqual(seen, [], 'plaintext credentials are not used either')
  assert.ok(logs.some((l) => /not migrated/.test(l)))
  const done = new Promise<{ ok: boolean; error?: string }>((resolve) => manager.startBrowserLogin((ok, error) => resolve({ ok, error })))
  const res = await done
  assert.equal(res.ok, false)
  assert.equal(res.error, 'SECRETS_UNAVAILABLE')
  assert.equal(existsSync(legacy), true)
  rmSync(dir, { recursive: true, force: true })
})

test('malformed secrets and a missing capability are handled without throwing', async () => {
  const { worker, secrets } = await secretsFromMockHost({ [SDK_CREDENTIALS_SECRET_KEY]: '{"accessToken":""}' })
  const logs: string[] = []
  const manager = new SdkSessionManager({ secrets, legacyCredentialsPath: null, log: (m) => logs.push(m), createClient: fakeClientFactory([]) })
  assert.equal(await manager.getClient(), null)
  assert.ok(logs.some((l) => /malformed/.test(l)))
  await worker.deactivate()

  const denied = mockHost({ capabilities: ['storage:own'] })
  let captured: SecretsApi | null = null
  const w2 = await mountWorker({ default(orca: OrcaWorkerApi) { captured = orca.secrets } }, { host: denied })
  const logs2: string[] = []
  const m2 = new SdkSessionManager({ secrets: captured!, legacyCredentialsPath: null, log: (m) => logs2.push(m) })
  assert.equal(await m2.getClient(), null)
  assert.equal(await m2.getClient(), null)
  assert.equal(logs2.filter((l) => /secrets unavailable/.test(l)).length, 1, 'logged once')
  assert.ok(denied.refusals.some((r) => r.code === 'capability_denied'))
  await w2.deactivate()
})

test('the worker starts the local SDK bridge, the MCP loader reaches the worker session, and deactivate removes the handle', async () => {
  const dir = tempDir()
  const seenCalls: string[] = []
  const client: SdkClientLike = {
    async getMe() { return {} },
    async listBots() { seenCalls.push('listBots'); return { bots: [{ id: 'bot-w', name: 'Worker Bot', description: '', sessionId: '' } as any] } },
    async listAgentStatuses() { return { statuses: [] } },
    async listTranscript() { return { generation: 0, entries: [] } },
    async sendMessage() { return { botId: 'bot-w', messageId: 'm', delivery: 'accepted', dispatched: true } },
    async *watchBot() {},
  }
  const sdk: SdkManagerLike = { async getClient() { return client }, invalidate() {}, startBrowserLogin() { return { loginUrl: 'https://cursor.com/loginDeepControl?x=1' } } }
  const runner: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, runner, async () => {}, { waitTimeoutMs: 100, followupWatchMs: 10, fastPollMs: 5, mediumPollMs: 5, slowPollMs: 5 }, async () => ({ ok: false, code: 'X' }), sdk, async () => {}, {
        configDir: dir,
        bridgeHandleDir: dir,
        writeMcpPointer: false,
      })
    },
    deactivate,
  }
  const worker = await mountWorker(mod, { host })
  let handle = null
  for (let i = 0; i < 100 && !handle; i++) {
    handle = await readBridgeHandle(dir)
    if (!handle) await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(handle, 'bridge handle appears shortly after activation')
  assert.ok(worker.logs.some((l) => /sdk bridge: listening on 127\.0\.0\.1/.test(String(l))))
  const remote = await defaultSdkLoader({ handleDir: dir, recheckMs: 0 })
  assert.ok(remote, 'MCP-side loader sees a logged-in session')
  const bots = await remote!.listBots()
  assert.equal(bots.bots[0].id, 'bot-w')
  assert.deepEqual(seenCalls, ['listBots'], 'the call ran on the worker side client')
  assert.deepEqual(readdirSync(dir), [BRIDGE_HANDLE_NAME], 'the only file is the handle; no credentials or pointer')
  await worker.deactivate()
  assert.equal(existsSync(join(dir, BRIDGE_HANDLE_NAME)), false)
  assert.equal(await defaultSdkLoader({ handleDir: dir, recheckMs: 0 }), null)
  rmSync(dir, { recursive: true, force: true })
})

test('a failing secret read never triggers a legacy import; a leftover file for the stored account is removed; a different account is kept', async () => {
  const dir = tempDir()
  const legacy = join(dir, 'credentials.json')
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old' }))
  // 1. secrets.get throws: nothing is imported, nothing is deleted, nothing is used.
  let setCalls = 0
  const throwing = {
    async get() { throw Object.assign(new Error('keyring locked'), { code: 'action_failed' }) },
    async set() { setCalls++ },
    async delete() {},
  }
  const seen: string[] = []
  const m1 = new SdkSessionManager({ secrets: throwing, legacyCredentialsPath: legacy, createClient: fakeClientFactory(seen) })
  assert.equal(await m1.getClient(), null)
  assert.equal(setCalls, 0, 'a read failure is not "no credentials"')
  assert.equal(existsSync(legacy), true)
  assert.equal(seen.length, 0)

  // 2. The secret already holds the same token (an import that crashed before unlink): the file is just removed.
  const { host, worker, secrets } = await secretsFromMockHost({ [SDK_CREDENTIALS_SECRET_KEY]: JSON.stringify({ accessToken: 'tok-old' }) })
  const logs: string[] = []
  const m2 = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory(seen) })
  assert.ok(await m2.getClient())
  assert.equal(existsSync(legacy), false, 'leftover plaintext removed')
  assert.ok(logs.some((l) => /same credentials/.test(l)))
  assert.deepEqual(JSON.parse(String(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY])), { accessToken: 'tok-old' })

  // 3. The secret holds a different account: the file is left alone and never overrides it.
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-other' }))
  const m3 = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory(seen) })
  assert.ok(await m3.getClient())
  assert.equal(existsSync(legacy), true)
  assert.deepEqual(JSON.parse(String(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY])), { accessToken: 'tok-old' }, 'stored account untouched')
  assert.ok(logs.some((l) => /differs from what Orca secrets hold/.test(l)))
  assert.equal(seen.includes('tok-other'), false)

  // 4. A write whose read-back does not match keeps the file.
  let stored: string | null = null
  const lying = {
    async get() { return stored },
    async set(_k: string, v: string) { stored = v.replace('tok-old', 'tok-mangled') },
    async delete() { stored = null },
  }
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old' }))
  const logs4: string[] = []
  const m4 = new SdkSessionManager({ secrets: lying, legacyCredentialsPath: legacy, log: (m) => logs4.push(m), createClient: fakeClientFactory([]) })
  await m4.getClient()
  assert.equal(existsSync(legacy), true, 'file kept when the read-back differs')
  assert.ok(logs4.some((l) => /read-back did not match/.test(l)))

  // 5. Concurrent first calls share one migration and both see the client.
  const { host: h5, worker: w5, secrets: s5 } = await secretsFromMockHost()
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-conc' }))
  let sets = 0
  const counting = { get: (k: string) => s5.get(k), set: async (k: string, v: string) => { sets++; await s5.set(k, v) }, delete: (k: string) => s5.delete(k) }
  const m5 = new SdkSessionManager({ secrets: counting, legacyCredentialsPath: legacy, createClient: fakeClientFactory([]) })
  const [a, b, c] = await Promise.all([m5.getClient(), m5.getClient(), m5.getClient()])
  assert.ok(a && b && c)
  assert.equal(sets, 1, 'one migration for three concurrent callers')
  assert.equal(existsSync(legacy), false)
  assert.ok(h5.data().secrets[SDK_CREDENTIALS_SECRET_KEY])
  await worker.deactivate()
  await w5.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

test('a login that completes while the legacy file is being imported wins; the file is kept and never overwrites it', async () => {
  const dir = tempDir()
  const legacy = join(dir, 'credentials.json')
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old', refreshToken: 'r-old' }))
  const { host, worker, secrets } = await secretsFromMockHost()
  const logs: string[] = []
  const manager = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory([]) })
  // getClient reads an empty key and goes on to read the file; before its
  // queued write runs, a fresh login stores a different account.
  const pending = manager.getClient()
  await manager.saveCredentials({ accessToken: 'tok-new', refreshToken: 'r-new' })
  const client = await pending
  assert.ok(client)
  assert.deepEqual(JSON.parse(String(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY])), { accessToken: 'tok-new', refreshToken: 'r-new' }, 'the login was not overwritten')
  assert.equal(existsSync(legacy), true, 'the differing file is left alone')
  assert.ok(logs.some((l) => /login completed while/.test(l) || /differs from/.test(l)))
  // A file equal to the stored secret in every field is a leftover and goes; one that differs only in refreshToken stays.
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-new', refreshToken: 'r-other' }))
  const m2 = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory([]) })
  await m2.getClient()
  assert.equal(existsSync(legacy), true)
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-new', refreshToken: 'r-new' }))
  const m3 = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory([]) })
  await m3.getClient()
  assert.equal(existsSync(legacy), false)
  // An empty string stored under the key is malformed, not absent: no import happens.
  await secrets.set(SDK_CREDENTIALS_SECRET_KEY, '')
  writeFileSync(legacy, JSON.stringify({ accessToken: 'tok-old' }))
  const m4 = new SdkSessionManager({ secrets, legacyCredentialsPath: legacy, log: (m) => logs.push(m), createClient: fakeClientFactory([]) })
  assert.equal(await m4.getClient(), null)
  assert.equal(host.data().secrets[SDK_CREDENTIALS_SECRET_KEY], '')
  assert.equal(existsSync(legacy), true)
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

 test('Issue 11: timed out login preserves credentials and rebuilds and revalidates client', async () => {
 const { worker, secrets } = await secretsFromMockHost({[SDK_CREDENTIALS_SECRET_KEY]: JSON.stringify({accessToken:'old-valid'})})
 const seen: string[] = []; let checks = 0
 const manager = new SdkSessionManager({ secrets, legacyCredentialsPath:null,
 createClient: (creds) => ({...fakeClientFactory(seen)(creds), async getMe(){ checks++; return {} }}),
 login:{ createLogin:()=>({uuid:'u',verifier:'v',loginUrl:'https://cursor.com'}), pollLogin:async()=>{throw Object.assign(new Error('timeout'),{code:'LOGIN_TIMED_OUT'})} } })
 const old = await manager.getClient()
 const outcome = await new Promise(resolve=>manager.startBrowserLogin((ok,error)=>resolve({ok,error})))
 assert.deepEqual(outcome,{ok:false,error:'LOGIN_TIMED_OUT'})
 assert.ok(await manager.getClient() !== old)
 assert.deepEqual(seen,['old-valid','old-valid']); assert.equal(checks,1)
 assert.equal(JSON.parse((await secrets.get(SDK_CREDENTIALS_SECRET_KEY))!).accessToken,'old-valid')

 })
