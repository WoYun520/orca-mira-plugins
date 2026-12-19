// Review fixes 6, 7 and 8: save-path confinement for muse_read_file, the
// open-with-system whitelist, and pid identity checks before any SIGTERM.
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { createHeadlessBrowser } from './headless-browser.mjs'

// Unit tests must never start a real browser: every headless engine under
// test gets this spawn, which fails the call instead of launching Chrome.
function noSpawn(bin) {
  throw new Error(`test tried to start a real browser: ${bin}`)
}
import { createMcpHandler } from './mcp-server.mjs'
import { decideOpenAction, SAFE_OPEN_EXTENSIONS } from './open-policy.mjs'
import { browserInstanceId, commandLineMatchesProfile, engineProfileDirs, identifyPid, pidBelongsToEngine, processCommandLine } from './process-identity.mjs'
import { reapEngine } from './reaper.mjs'
import { resolveSafeSavePath, sanitizeFileName, writeFileAtomically } from './safe-path.mjs'

function tempDir(prefix) {
  // Canonical path: on macOS /var is a symlink to /private/var and the resolver returns real locations;
  // on Windows the .native form also expands 8.3 short names, which is what the async realpath in
  // safe-path.mjs returns, so both spellings of the same folder compare equal.
  return realpathSync.native(mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix)))
}

async function refusedWith(fn, code) {
  try {
    await fn()
  } catch (err) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`)
    return
  }
  assert.fail(`expected refusal ${code}`)
}

// Windows without Developer Mode refuses to create symlinks (EPERM). The
// rules under test are platform-independent, so the symlink assertions skip
// there instead of failing the whole folder.
function trySymlink(target, path) {
  try {
    symlinkSync(target, path)
    return true
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'UNKNOWN') return false
    throw err
  }
}

// ---------------------------------------------------------------------------
// 6. muse_read_file may only write under <downloads>/Muse
// ---------------------------------------------------------------------------
test('resolveSafeSavePath keeps every write inside the Muse folder', async () => {
  const root = tempDir('muse-save-')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const base = join(root, 'Downloads', 'Muse')
  const r = (requested, defaultName = 'file.md') => resolveSafeSavePath({ baseDir: base, requested, defaultName })

  assert.equal(await r(undefined), join(base, 'file.md'))
  assert.equal(await r(''), join(base, 'file.md'))
  assert.equal(await r('report.md'), join(base, 'report.md'))
  assert.equal(await r('sub/dir/a.png'), join(base, 'sub', 'dir', 'a.png'))
  assert.equal(await r(join(base, 'abs.txt')), join(base, 'abs.txt'), 'an absolute path inside the folder is fine')
  assert.equal(await r(undefined, '../../evil.sh'), join(base, 'evil.sh'), 'a default name is reduced to its basename')
  assert.equal(await r(undefined, ''), join(base, 'muse-file'))

  await refusedWith(() => r('../escape.txt'), 'PATH_TRAVERSAL')
  await refusedWith(() => r('sub/../../escape.txt'), 'PATH_TRAVERSAL')
  await refusedWith(() => r('..\\escape.txt'), 'PATH_TRAVERSAL')
  await refusedWith(() => r(base + '/../escape.txt'), 'PATH_TRAVERSAL')
  await refusedWith(() => r(join(outside, 'x.txt')), 'OUTSIDE_SAVE_DIR')
  await refusedWith(() => r('/etc/passwd'), 'OUTSIDE_SAVE_DIR')
  await refusedWith(() => r(base), 'OUTSIDE_SAVE_DIR', 'the folder itself is not a file target')
  await refusedWith(() => r(base + '-sibling/x.txt'), 'OUTSIDE_SAVE_DIR', 'a prefix sibling does not count as inside')
  await refusedWith(() => r('a\0b.txt'), 'NUL_BYTE')
  await refusedWith(() => r('x'.repeat(600)), 'TOO_LONG')

  // Symlinks planted inside the folder must not redirect the write.
  mkdirSync(base, { recursive: true })
  const hasLinkdir = trySymlink(outside, join(base, 'linkdir'))
  if (hasLinkdir) await refusedWith(() => r('linkdir/x.txt'), 'SYMLINK')
  writeFileSync(join(outside, 'target.txt'), 'victim')
  const hasLinkfile = trySymlink(join(outside, 'target.txt'), join(base, 'linkfile.txt'))
  if (hasLinkfile) await refusedWith(() => r('linkfile.txt'), 'SYMLINK')
  mkdirSync(join(base, 'realdir'))
  await refusedWith(() => r('realdir'), 'IS_DIRECTORY')
  writeFileSync(join(base, 'plain.txt'), 'x')
  await refusedWith(() => r('plain.txt/below.txt'), 'NOT_A_DIRECTORY')
  // The Muse folder itself must be a real directory; its parent (the configured
  // download folder) may be a symlink, e.g. to an external disk.
  if (trySymlink(base, join(root, 'base-link'))) {
    await refusedWith(() => resolveSafeSavePath({ baseDir: join(root, 'base-link'), requested: 'ok.txt', defaultName: 'x' }), 'SYMLINK')
  }
  if (trySymlink(join(root, 'Downloads'), join(root, 'dl-link'))) {
    const viaParentLink = await resolveSafeSavePath({ baseDir: join(root, 'dl-link', 'Muse'), requested: 'ok.txt', defaultName: 'x' })
    assert.equal(viaParentLink, join(base, 'ok.txt'))
    // The write that follows re-verifies against the base as configured (the symlinked spelling) and must succeed.
    await writeFileAtomically(viaParentLink, Buffer.from('via link'), { baseDir: join(root, 'dl-link', 'Muse') })
    assert.equal(readFileSync(join(base, 'ok.txt'), 'utf8'), 'via link')
  }

  // Names that are devices, streams or ambiguous on Windows are refused everywhere.
  for (const name of ['con', 'CON.txt', 'lpt1.md', 'COM\u00b9', 'lpt\u00b2.txt', 'name.', 'sub /x.txt', 'x\u0007y', 'q?.txt', 'sub/aux/x.txt']) {
    await refusedWith(() => r(name), 'BAD_NAME')
  }
  // A colon is the drive separator on Windows, so "a:b.txt" resolves as a
  // drive-relative path outside the folder and is refused as OUTSIDE_SAVE_DIR;
  // elsewhere the colon itself is the bad character.
  await refusedWith(() => r('a:b.txt'), process.platform === 'win32' ? 'OUTSIDE_SAVE_DIR' : 'BAD_NAME')
  assert.equal(await r(undefined, 'con.txt'), join(base, 'muse-file'), 'a reserved default name falls back')

  // writeFileAtomically: never opens the target path itself. A symlink at the
  // target is refused; a hard link to an outside file is replaced, not truncated.
  await writeFileAtomically(join(base, 'new.txt'), Buffer.from('hello'), { baseDir: base })
  assert.equal(readFileSync(join(base, 'new.txt'), 'utf8'), 'hello')
  if (hasLinkfile) {
    await refusedWith(() => writeFileAtomically(join(base, 'linkfile.txt'), Buffer.from('pwned'), { baseDir: base }), 'SYMLINK')
    assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'victim', 'the symlink target was not touched')
  }
  writeFileSync(join(outside, 'shared.txt'), 'original')
  linkSync(join(outside, 'shared.txt'), join(base, 'hard.txt'))
  await writeFileAtomically(join(base, 'hard.txt'), Buffer.from('replaced'), { baseDir: base })
  assert.equal(readFileSync(join(outside, 'shared.txt'), 'utf8'), 'original', 'the outside inode was not truncated')
  assert.equal(readFileSync(join(base, 'hard.txt'), 'utf8'), 'replaced')
  await refusedWith(() => writeFileAtomically(join(base, 'realdir'), Buffer.from('x'), { baseDir: base }), 'IS_DIRECTORY')
  await refusedWith(() => writeFileAtomically(join(outside, 'x.txt'), Buffer.from('x'), { baseDir: base }), 'OUTSIDE_SAVE_DIR')
  if (hasLinkdir) {
    await refusedWith(() => writeFileAtomically(join(base, 'linkdir', 'x.txt'), Buffer.from('x'), { baseDir: base }), 'SYMLINK')
  }
  assert.equal(readdirNoParts(base), true, 'no temp .part files left behind')

  assert.equal(sanitizeFileName('../../x.md'), 'x.md')
  assert.equal(sanitizeFileName('..'), 'muse-file')
  assert.equal(sanitizeFileName('a\0b'), 'ab')
  assert.equal(sanitizeFileName('report.txt.'), 'report.txt')
  assert.equal(sanitizeFileName('a<b>c|d.txt'), 'abcd.txt', 'every disallowed character goes, not just the first')
  assert.equal(sanitizeFileName('COM\u00b9.txt'), 'muse-file')
  rmSync(root, { recursive: true, force: true })
})

function readdirNoParts(dir) {
  return !readdirSync(dir).some((n) => n.endsWith('.part'))
}

test('muse_read_file refuses traversal, outside paths and symlinks before touching the bridge, and saves inside the folder otherwise', async () => {
  const root = tempDir('muse-mcp-save-')
  const saveDir = join(root, 'Muse')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const writes = []
  const bridge = {
    async readSandboxFile({ sandboxPath, destPath, baseDir, wantText }) {
      writes.push(destPath)
      assert.equal(baseDir, saveDir, 'the bridge is told which folder to verify against')
      mkdirSync(dirname(destPath), { recursive: true })
      const body = `content of ${sandboxPath}`
      writeFileSync(destPath, body)
      return { ok: true, size: body.length, resolvedPath: sandboxPath, text: wantText ? body : undefined }
    },
  }
  const handle = createMcpHandler(bridge, { saveDir })
  const call = (args) => handle('muse_read_file', args)

  const ok = await call({ sandboxPath: 'sandbox://workspace/your_files/notes.md' })
  assert.equal(ok.isError, false)
  const parsed = JSON.parse(ok.content[0].text)
  assert.equal(parsed.savedPath, join(saveDir, 'notes.md'))
  assert.ok(parsed.text.includes('content of'))

  const sub = await call({ sandboxPath: 'workspace/a.bin', savePath: 'sub/a.bin' })
  assert.equal(JSON.parse(sub.content[0].text).savedPath, join(saveDir, 'sub', 'a.bin'))

  for (const savePath of ['../escape.txt', join(outside, 'x.txt'), '/tmp/x.txt', 'a\0b', 'sub/../../x']) {
    const r = await call({ sandboxPath: 'workspace/a.txt', savePath })
    assert.equal(r.isError, true, savePath)
    assert.ok(/savePath 不可用/.test(r.content[0].text), savePath)
  }
  mkdirSync(saveDir, { recursive: true })
  if (trySymlink(outside, join(saveDir, 'link'))) {
    const viaLink = await call({ sandboxPath: 'workspace/a.txt', savePath: 'link/x.txt' })
    assert.equal(viaLink.isError, true)
    assert.equal(existsSync(join(outside, 'x.txt')), false)
  }
  assert.equal(writes.length, 2, 'the bridge never saw a refused path')

  // Even a traversal hidden in the sandbox file name lands inside the folder.
  const tricky = await call({ sandboxPath: 'sandbox://workspace/../../../etc/passwd' })
  assert.equal(JSON.parse(tricky.content[0].text).savedPath, join(saveDir, 'passwd'))
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 7. open with the system only for plain media / documents
// ---------------------------------------------------------------------------
test('decideOpenAction opens only whitelisted regular files and reveals or refuses the rest', () => {
  const file = { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }
  const dir = { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }
  const link = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true }
  for (const ext of SAFE_OPEN_EXTENSIONS) {
    assert.deepEqual(decideOpenAction(`/cache/x${ext}`, file), { action: 'open' }, ext)
    assert.deepEqual(decideOpenAction(`/cache/x${ext.toUpperCase()}`, file), { action: 'open' }, `${ext} upper case`)
  }
  for (const ext of ['.command', '.sh', '.terminal', '.webloc', '.app', '.scpt', '.dmg', '.pkg', '.html', '.svg', '.js', '.py', '.zip', '.url', '.inetloc', '.jar', '']) {
    const d = decideOpenAction(`/cache/x${ext}`, file)
    assert.equal(d.action, 'reveal', ext || '(none)')
    assert.ok(d.reason.includes('Finder'), ext)
  }
  assert.equal(decideOpenAction('/cache/x.png.command', file).action, 'reveal', 'the last extension decides')
  assert.equal(decideOpenAction('/cache/.png', file).action, 'reveal', 'a dot-file has no extension')
  assert.equal(decideOpenAction('/cache/Evil.app', dir).action, 'refuse', 'an .app bundle is a folder')
  assert.equal(decideOpenAction('/cache/x.png', dir).action, 'refuse')
  assert.equal(decideOpenAction('/cache/x.png', link).action, 'refuse', 'symlinks are never followed')
  assert.equal(decideOpenAction('/cache/x.png', null).action, 'refuse')
})

// ---------------------------------------------------------------------------
// 8. no SIGTERM to a pid that is not our browser
// ---------------------------------------------------------------------------
test('commandLineMatchesProfile needs the exact --user-data-dir argument', () => {
  const p = '/data/orca-muse-browser/chrome-profile'
  assert.equal(commandLineMatchesProfile(`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${p} --disk-cache-dir=/x --remote-debugging-port=1`, p), true)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir="${p}" --headless=new`, p), true)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir='${p}'`, p), true)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir=${p}/ --x`, p), true)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir=${p}-shell --x`, p), false, 'the shell profile is a different engine')
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir=${p}`, `${p}-shell`), false)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir=/other/profile`, p), false)
  assert.equal(commandLineMatchesProfile(`node something ${p}`, p), false, 'the path alone is not the flag')
  assert.equal(commandLineMatchesProfile(`chrome --xuser-data-dir=${p}`, p), false)
  assert.equal(commandLineMatchesProfile('', p), false)
  assert.equal(commandLineMatchesProfile(null, p), false)
  assert.equal(commandLineMatchesProfile(`chrome --user-data-dir=${p}`, ''), false)
})

const ok = (commandLine) => async () => ({ status: 'ok', commandLine })

test('identifyPid tells ours / foreign / gone / unknown apart and never throws', async () => {
  const p = '/data/muse/chrome-profile'
  assert.equal(await identifyPid(4242, [p], { readCommandLine: ok(`chrome --user-data-dir=${p}`) }), 'ours')
  assert.equal(await identifyPid(4242, [p, p + '-shell'], { readCommandLine: ok(`chrome --user-data-dir=${p}-shell`) }), 'ours')
  assert.equal(await identifyPid(4242, [p], { readCommandLine: ok('python3 unrelated.py') }), 'foreign')
  assert.equal(await identifyPid(4242, [p], { readCommandLine: async () => ({ status: 'gone' }) }), 'gone')
  assert.equal(await identifyPid(4242, [p], { readCommandLine: async () => ({ status: 'unknown' }) }), 'unknown', 'ps unavailable')
  assert.equal(await identifyPid(4242, [p], { readCommandLine: async () => { throw new Error('boom') } }), 'unknown')
  assert.equal(await identifyPid(4242, [], { readCommandLine: ok(`chrome --user-data-dir=${p}`) }), 'foreign')
  assert.equal(await identifyPid(0, [p], { readCommandLine: ok('x') }), 'gone')
  assert.equal(await pidBelongsToEngine(4242, [p], { readCommandLine: ok(`chrome --user-data-dir=${p}`) }), true)
  // The real reader on this process: our own command line is node, not a browser.
  const me = await processCommandLine(process.pid)
  assert.equal(me.status, 'ok')
  assert.equal(await identifyPid(process.pid, [p]), 'foreign')
  assert.equal((await processCommandLine(2147483647)).status, 'gone')
  assert.equal(await identifyPid(2147483647, [p]), 'gone')
  const derived = engineProfileDirs('/data/x')
  assert.equal(derived.length, 2)
  assert.ok(derived[0].endsWith('chrome-profile'), 'the standard engine profile')
  assert.equal(derived[1], derived[0] + '-shell', 'the shell profile sits next to it')
  assert.equal(browserInstanceId('ws://127.0.0.1:9222/devtools/browser/0a1b2c3d-4e5f-6789-abcd-ef0123456789'), '0a1b2c3d-4e5f-6789-abcd-ef0123456789')
  assert.equal(browserInstanceId('ws://127.0.0.1:9222/devtools/page/T1'), '')
  assert.equal(browserInstanceId(undefined), '')
  assert.equal(commandLineMatchesProfile(`"C:\\Program Files\\Google\\Chrome\\chrome.exe" "--user-data-dir=${p}" --headless=new`, p), true, 'whole-argument quoting')
})

const BROWSER_ID = '0a1b2c3d-4e5f-4789-abcd-ef0123456789'
function fakeFetch(versionAlive, browserId = BROWSER_ID) {
  return async (url) => {
    const u = String(url)
    if (u.endsWith('/json/version')) return versionAlive() ? { ok: true, json: async () => ({ webSocketDebuggerUrl: `ws://fake/devtools/browser/${browserId}` }) } : { ok: false }
    if (u.endsWith('/json/list')) return { ok: true, json: async () => [{ type: 'page', id: 'T1', url: 'https://muse.ai/', webSocketDebuggerUrl: 'ws://fake/page/T1' }] }
    return { ok: false }
  }
}

class FakeWebSocket {
  static closes = 0
  constructor(url) {
    this.url = url
    this.readyState = 0
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 1)
  }
  send(raw) {
    const msg = JSON.parse(raw)
    if (msg.method === 'Browser.close') {
      FakeWebSocket.closes++
      FakeWebSocket.onBrowserClose?.()
    }
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) }), 0)
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

test('stopRunningEngine: CDP unreachable + pid reused by another process → state cleared, no signal', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  const profile = join(dir, 'chrome-profile')
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  const killed = []
  const logs = []
  const origFetch = globalThis.fetch
  globalThis.fetch = fakeFetch(() => false)
  try {
    const hb = createHeadlessBrowser({
      spawn: noSpawn,
      dataDir: dir,
      idleReapMs: 0,
      log: (m) => logs.push(m),
      kill: (pid, sig) => killed.push([pid, sig]),
      processCommandLine: ok('/usr/bin/python3 /opt/backup/nightly.py'),
    })
    await hb.stopRunningEngine()
  } finally {
    globalThis.fetch = origFetch
  }
  assert.deepEqual(killed, [], 'a recycled pid is never signalled')
  assert.equal(existsSync(stateFile), false, 'the stale state file is removed')
  assert.ok(logs.some((l) => /已被其他进程复用/.test(l)))
  rmSync(dir, { recursive: true, force: true })
})

test('stopRunningEngine: another browser on the recorded port never receives Browser.close; unknown identity keeps the record', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  const profile = join(dir, 'chrome-profile')
  const killed = []
  const logs = []
  const origFetch = globalThis.fetch
  const origWs = globalThis.WebSocket
  FakeWebSocket.closes = 0
  globalThis.WebSocket = FakeWebSocket
  try {
    // Port reused by a different browser (other DevTools instance id), pid reused by another process.
    writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
    globalThis.fetch = fakeFetch(() => true, 'ffffffff-0000-4000-8000-000000000000')
    const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: (m) => logs.push(m), kill: (p, s) => killed.push([p, s]), processCommandLine: ok('/usr/bin/python3 other.py') })
    await hb.stopRunningEngine()
    assert.equal(FakeWebSocket.closes, 0, 'no Browser.close to a browser we did not start')
    assert.deepEqual(killed, [])
    assert.equal(existsSync(stateFile), false)
    assert.ok(logs.some((l) => /跳过 Browser\.close/.test(l)))

    // Identity unknown (ps unavailable): nothing happens and the record stays.
    writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
    globalThis.fetch = fakeFetch(() => true)
    const hb2 = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: (m) => logs.push(m), kill: (p, s) => killed.push([p, s]), processCommandLine: async () => ({ status: 'unknown' }) })
    await hb2.stopRunningEngine()
    assert.equal(FakeWebSocket.closes, 0)
    assert.deepEqual(killed, [])
    assert.equal(existsSync(stateFile), true, 'record kept for a later attempt')
    assert.ok(logs.some((l) => /保留 engine\.json/.test(l)))

    // The record's profileDir is not trusted: a foreign folder written into it does not make the pid ours.
    writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: '/elsewhere/profile', browserId: BROWSER_ID }))
    globalThis.fetch = fakeFetch(() => false)
    const hb3 = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: () => {}, kill: (p, s) => killed.push([p, s]), processCommandLine: ok('chrome --user-data-dir=/elsewhere/profile') })
    await hb3.stopRunningEngine()
    assert.deepEqual(killed, [], 'only the data dir decides which profiles are ours')
    assert.equal(existsSync(stateFile), false)
  } finally {
    globalThis.fetch = origFetch
    globalThis.WebSocket = origWs
  }
  rmSync(dir, { recursive: true, force: true })
})

test('stopRunningEngine: CDP alive and command line matches → Browser.close then SIGTERM to that pid', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  const profile = join(dir, 'chrome-profile')
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  const killed = []
  let alive = true
  FakeWebSocket.closes = 0
  FakeWebSocket.onBrowserClose = () => {
    alive = false
  }
  const origFetch = globalThis.fetch
  const origWs = globalThis.WebSocket
  globalThis.fetch = fakeFetch(() => alive)
  globalThis.WebSocket = FakeWebSocket
  try {
    const hb = createHeadlessBrowser({
      spawn: noSpawn,
      dataDir: dir,
      idleReapMs: 0,
      log: () => {},
      kill: (pid, sig) => killed.push([pid, sig]),
      processCommandLine: async (pid) => (pid === 4242 ? { status: 'ok', commandLine: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${profile} --headless=new` } : { status: 'gone' }),
    })
    await hb.stopRunningEngine()
  } finally {
    globalThis.fetch = origFetch
    globalThis.WebSocket = origWs
  }
  assert.equal(FakeWebSocket.closes, 1, 'graceful Browser.close first')
  assert.deepEqual(killed, [[4242, 'SIGTERM']])
  assert.equal(existsSync(stateFile), false)
  rmSync(dir, { recursive: true, force: true })
})

test('stopRunningEngine: the pid is identified again after Browser.close; one that changed hands meanwhile is not signalled', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  const profile = join(dir, 'chrome-profile')
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  const killed = []
  let alive = true
  let lookups = 0
  FakeWebSocket.closes = 0
  FakeWebSocket.onBrowserClose = () => { alive = false }
  const origFetch = globalThis.fetch
  const origWs = globalThis.WebSocket
  globalThis.fetch = fakeFetch(() => alive)
  globalThis.WebSocket = FakeWebSocket
  try {
    const hb = createHeadlessBrowser({
      spawn: noSpawn,
      dataDir: dir,
      idleReapMs: 0,
      log: () => {},
      kill: (pid, sig) => killed.push([pid, sig]),
      // Ours before the close; after the browser exits the pid belongs to someone else.
      processCommandLine: async () => (++lookups === 1 ? { status: 'ok', commandLine: `chrome --user-data-dir=${profile}` } : { status: 'ok', commandLine: 'python3 newcomer.py' }),
    })
    const r = await hb.stopRunningEngine()
    assert.equal(r.stopped, true)
    assert.equal(FakeWebSocket.closes, 1)
    assert.equal(lookups, 2, 'identity is checked again right before the signal')
    assert.deepEqual(killed, [], 'the reused pid is not signalled')
    assert.equal(existsSync(stateFile), false)
  } finally {
    globalThis.fetch = origFetch
    globalThis.WebSocket = origWs
  }
  rmSync(dir, { recursive: true, force: true })
})

test('startLogin refuses to open a second browser while the recorded engine cannot be identified', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: join(dir, 'chrome-profile'), browserId: BROWSER_ID }))
  const origFetch = globalThis.fetch
  globalThis.fetch = fakeFetch(() => true)
  try {
    const hb = createHeadlessBrowser({ spawn: noSpawn, dataDir: dir, idleReapMs: 0, log: () => {}, kill: () => {}, processCommandLine: async () => ({ status: 'unknown' }) })
    await assert.rejects(() => hb.startLogin(), /无法确认/)
    assert.equal(existsSync(stateFile), true)
  } finally {
    globalThis.fetch = origFetch
  }
  rmSync(dir, { recursive: true, force: true })
})

test('stopRunningEngine: a legacy state file without profileDir is checked against both plugin profiles', async () => {
  const dir = tempDir('muse-stop-')
  const stateFile = join(dir, 'engine.json')
  writeFileSync(stateFile, JSON.stringify({ pid: 777, port: 1, mode: 'headless' }))
  const killed = []
  const origFetch = globalThis.fetch
  globalThis.fetch = fakeFetch(() => false)
  try {
    const hb = createHeadlessBrowser({
      spawn: noSpawn,
      dataDir: dir,
      idleReapMs: 0,
      log: () => {},
      kill: (pid, sig) => killed.push([pid, sig]),
      processCommandLine: ok(`chrome --user-data-dir=${join(dir, 'chrome-profile-shell')} --headless=new`),
    })
    await hb.stopRunningEngine()
    assert.deepEqual(killed, [[777, 'SIGTERM']], 'the shell profile is ours too')
    writeFileSync(stateFile, JSON.stringify({ pid: 778, port: 1, mode: 'headless' }))
    const hb2 = createHeadlessBrowser({
      spawn: noSpawn,
      dataDir: dir,
      idleReapMs: 0,
      log: () => {},
      kill: (pid, sig) => killed.push([pid, sig]),
      processCommandLine: ok(`chrome --user-data-dir=${join(dir, 'chrome-profile-other')}`),
    })
    await hb2.stopRunningEngine()
    assert.equal(killed.length, 1, 'a foreign profile is not ours')
    assert.equal(existsSync(stateFile), false)
  } finally {
    globalThis.fetch = origFetch
  }
  rmSync(dir, { recursive: true, force: true })
})

test('reaper: CDP unreachable + pid command line mismatch → never kill, state removed; match → SIGTERM', async () => {
  const dir = tempDir('muse-reaper-')
  const stateFile = join(dir, 'engine.json')
  const profile = join(dir, 'chrome-profile')
  const old = new Date(Date.now() - 60000)
  const noFetch = async () => ({ ok: false })

  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  utimesSync(stateFile, old, old)
  const killed = []
  const r1 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: ok('node /somewhere/else.js') })
  assert.deepEqual(r1, { skipped: false, closedViaCdp: false, signalled: false, cleared: true, identity: 'foreign' })
  assert.deepEqual(killed, [])
  assert.equal(existsSync(stateFile), false)

  // A 0.7.0 record (no profileDir, no browserId): the profiles are derived from the data dir, so the pid is still checked.
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless' }))
  utimesSync(stateFile, old, old)
  const r2 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: ok(`chrome --user-data-dir=${profile}`) })
  assert.equal(r2.signalled, true)
  assert.deepEqual(killed, [[4242, 'SIGTERM']])
  killed.length = 0

  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  utimesSync(stateFile, old, old)
  const r3 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: ok(`chrome --user-data-dir=${profile} --headless=new`) })
  assert.equal(r3.signalled, true)
  assert.deepEqual(killed, [[4242, 'SIGTERM']])
  assert.equal(existsSync(stateFile), false)

  // Identity unknown (ps unavailable): skipped, record kept.
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  utimesSync(stateFile, old, old)
  const r5 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: async () => ({ status: 'unknown' }) })
  assert.equal(r5.skipped, true)
  assert.equal(existsSync(stateFile), true)
  assert.equal(killed.length, 1)

  // Another browser on the port (different instance id): no Browser.close, no signal, stale record cleared.
  let closes = 0
  class WS extends FakeWebSocket {}
  FakeWebSocket.onBrowserClose = () => { closes++ }
  const fetchOther = fakeFetch(() => true, 'ffffffff-0000-4000-8000-000000000000')
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  utimesSync(stateFile, old, old)
  const r6 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: fetchOther, WebSocketImpl: WS, kill: (p, s) => killed.push([p, s]), readCommandLine: ok('python3 other.py') })
  assert.equal(r6.closedViaCdp, false)
  assert.equal(closes, 0)
  assert.equal(r6.signalled, false)
  assert.equal(existsSync(stateFile), false)

  // A recently used engine is left alone entirely.
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  const r4 = await reapEngine({ stateFile, idleMs: 60000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: ok(`chrome --user-data-dir=${profile}`) })
  assert.equal(r4.skipped, true)
  assert.equal(existsSync(stateFile), true)
  assert.equal(killed.length, 1)

  // A record touched while the pass ran (the engine came back into use) is not removed.
  utimesSync(stateFile, old, old)
  const touching = async () => {
    const t = new Date()
    utimesSync(stateFile, t, t)
    return { status: 'gone' }
  }
  const r7 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: noFetch, WebSocketImpl: null, kill: (p, s) => killed.push([p, s]), readCommandLine: touching })
  assert.equal(r7.cleared, false)
  assert.equal(existsSync(stateFile), true)

  // Ours before the close, reused after it: identified again, not signalled.
  let n = 0
  class WS2 extends FakeWebSocket {}
  const flipping = async () => (++n === 1 ? { status: 'ok', commandLine: `chrome --user-data-dir=${profile}` } : { status: 'ok', commandLine: 'python3 newcomer.py' })
  let live = true
  FakeWebSocket.onBrowserClose = () => { live = false }
  writeFileSync(stateFile, JSON.stringify({ pid: 4242, port: 1, mode: 'headless', profileDir: profile, browserId: BROWSER_ID }))
  utimesSync(stateFile, old, old)
  const r8 = await reapEngine({ stateFile, idleMs: 1000, fetchImpl: fakeFetch(() => live), WebSocketImpl: WS2, kill: (p, s) => killed.push([p, s]), readCommandLine: flipping })
  assert.equal(r8.closedViaCdp, true)
  assert.equal(r8.signalled, false)
  assert.equal(r8.identity, 'foreign')
  assert.equal(killed.length, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('a freshly spawned engine records its profile folder in engine.json for later identity checks', () => {
  // The state the spawn path writes must carry profileDir (checked structurally; no browser is launched here).
  const src = readFileSync(new URL('./headless-browser.mjs', import.meta.url), 'utf8')
  assert.ok(/profileDir: useProfile/.test(src))
  assert.ok(/const browserId = browserInstanceId\(ver\?\.webSocketDebuggerUrl\)/.test(src), 'the DevTools instance id is recorded at spawn')
  assert.ok(!/process\.kill\(st\.pid/.test(src), 'no unconditional kill of a pid read from the state file')
  const reaper = readFileSync(new URL('./reaper.mjs', import.meta.url), 'utf8')
  assert.ok(!/process\.kill\(state\.pid/.test(reaper))
  assert.equal(lstatSync(fileURLToPath(new URL('./process-identity.mjs', import.meta.url))).isFile(), true)
})
