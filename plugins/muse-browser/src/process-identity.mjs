// Before any SIGTERM: is the pid recorded in engine.json still *our* browser?
// A pid is recycled after the process dies, so the state file alone is not
// proof. The browser we spawned always carries `--user-data-dir=<profile>`
// with one of the plugin's own profile folders on its command line; only a
// process that shows exactly that argument may be signalled.
//
// Three answers are kept apart, because they call for different actions:
//   ours     the command line carries our profile flag  -> may be signalled
//   foreign  another process (pid reused)                -> never signalled
//   gone     no such process                             -> nothing to signal
//   unknown  the command line could not be read          -> leave things alone
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** The plugin's own profile folders for a data dir: the standard engine's and the headless shell's. */
export function engineProfileDirs(dataDir) {
  const profile = join(resolve(dataDir), 'chrome-profile')
  return [profile, profile + '-shell']
}

/**
 * Read-only lookup of a process's command line.
 * Returns { status: 'ok', commandLine } | { status: 'gone' } | { status: 'unknown' }.
 */
export async function processCommandLine(pid, { timeoutMs = 3000 } = {}) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return { status: 'gone' }
  try {
    process.kill(n, 0)
  } catch (err) {
    if (err?.code === 'ESRCH') return { status: 'gone' }
    // EPERM: it exists but belongs to someone else; the lookup below says more.
  }
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${n}').CommandLine`],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }
      )
      const line = stdout.trim()
      return line ? { status: 'ok', commandLine: line } : { status: 'gone' }
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(n), '-o', 'command='], { timeout: timeoutMs, maxBuffer: 1024 * 1024 })
    const line = stdout.trim()
    return line ? { status: 'ok', commandLine: line } : { status: 'gone' }
  } catch (err) {
    // `ps` exits 1 with no output when the pid does not exist; anything else
    // (no ps on PATH, timeout, PowerShell missing) means we simply do not know.
    if (process.platform !== 'win32' && err?.code === 1 && !String(err?.stdout || '').trim()) return { status: 'gone' }
    return { status: 'unknown' }
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True when `commandLine` carries `--user-data-dir=<profileDir>` as a whole
 * argument: bare, with the value quoted, or (Windows) with the whole argument
 * quoted. A different profile, a prefix match (`chrome-profile-shell` vs
 * `chrome-profile`) or no such flag is false.
 */
export function commandLineMatchesProfile(commandLine, profileDir) {
  if (typeof commandLine !== 'string' || !commandLine || !profileDir) return false
  const raw = String(profileDir).replace(/[\\/]+$/, '')
  const dir = resolve(String(profileDir)).replace(/[\\/]+$/, '')
  // The resolved spelling and the one the command line actually carries: on
  // Windows resolve() rewrites a POSIX-style absolute path onto the current
  // drive, so the raw spelling is a candidate too.
  const candidates = new Set([dir, dir + '/', raw, raw + '/'])
  if (process.platform === 'win32') candidates.add(dir.replace(/\//g, '\\'))
  for (const c of candidates) {
    if (!c) continue
    const q = escapeRegExp(c)
    const forms = [`--user-data-dir=${q}`, `--user-data-dir="${q}"`, `--user-data-dir='${q}'`, `"--user-data-dir=${q}"`]
    const re = new RegExp(`(?:^|\\s)(?:${forms.join('|')})(?=\\s|$)`)
    if (re.test(commandLine)) return true
  }
  return false
}

/**
 * Who owns `pid`: 'ours' | 'foreign' | 'gone' | 'unknown' (see above).
 * `readCommandLine` is injectable for tests. Never throws.
 */
export async function identifyPid(pid, profileDirs, { readCommandLine = processCommandLine } = {}) {
  const dirs = (Array.isArray(profileDirs) ? profileDirs : [profileDirs]).filter(Boolean)
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return 'gone'
  if (!dirs.length) return 'foreign'
  let res
  try {
    res = await readCommandLine(n)
  } catch {
    return 'unknown'
  }
  if (!res || res.status === 'unknown') return 'unknown'
  if (res.status === 'gone') return 'gone'
  return dirs.some((d) => commandLineMatchesProfile(res.commandLine, d)) ? 'ours' : 'foreign'
}

/** Convenience: true only for 'ours'. */
export async function pidBelongsToEngine(pid, profileDirs, options) {
  return (await identifyPid(pid, profileDirs, options)) === 'ours'
}

/** The per-instance id in a DevTools browser endpoint (`ws://.../devtools/browser/<uuid>`), or ''. */
export function browserInstanceId(webSocketDebuggerUrl) {
  const m = /\/devtools\/browser\/([A-Za-z0-9-]+)\s*$/.exec(String(webSocketDebuggerUrl || ''))
  return m ? m[1] : ''
}
