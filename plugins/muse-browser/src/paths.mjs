// Where the plugin keeps its state. Nothing here defaults to the system temp
// folder any more; everything lives under one data dir that can be moved to
// an external disk with one env var or a one-line config file.
//
// Resolution order (first hit wins):
//   dataDir:     $MUSE_BROWSER_DATA_DIR  >  ~/.config/orca-muse-browser/config.json {"dataDir"}
//                >  ~/.config/orca-muse-browser
//   downloadDir: $MUSE_DOWNLOAD_DIR  >  config.json {"downloadDir"}  >  ~/Downloads
//   orcaNotify:  $MUSE_ORCA_NOTIFY_CHAT  >  config.json {"orcaNotify":{"chatId"}};
//                $MUSE_ORCA_NOTIFY_ENABLED  >  config.json {"orcaNotify":{"enabled"}}
//   mediaCacheDir: <dataDir>/media-cache        (was: os.tmpdir()/orca-muse-browser-media)
//   chromeCacheDir: <dataDir>/chrome-cache      (Chrome's disk cache, size-capped)
//   tmpDir: <dataDir>/tmp                       (TMPDIR for the browser process)
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const CONFIG_DIR = join(homedir(), '.config', 'orca-muse-browser')
// MUSE_BROWSER_CONFIG_FILE points the reader at another config file (tests use
// an empty temp path so a developer's own config is never consulted).
function configFile() {
  return process.env.MUSE_BROWSER_CONFIG_FILE || join(CONFIG_DIR, 'config.json')
}

// Cached per config path: MUSE_BROWSER_CONFIG_FILE lets tests (and callers)
// point the reader at another file, and a rewritten file must be re-read.
let configCache = null
let configCachePath = null
function readConfig() {
  const path = configFile()
  if (configCache && path === configCachePath) return configCache
  configCachePath = path
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    configCache = raw && typeof raw === 'object' ? raw : {}
  } catch {
    configCache = {}
  }
  return configCache
}

function expandHome(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return join(homedir(), s.slice(2))
  return isAbsolute(s) ? s : ''
}

export function resolveDataDir() {
  const env = expandHome(process.env.MUSE_BROWSER_DATA_DIR)
  if (env) return env
  const cfg = expandHome(readConfig().dataDir)
  if (cfg) return cfg
  return CONFIG_DIR
}

export function resolveDownloadDir() {
  const env = expandHome(process.env.MUSE_DOWNLOAD_DIR)
  if (env) return env
  const cfg = expandHome(readConfig().downloadDir)
  if (cfg) return cfg
  return join(homedir(), 'Downloads')
}

// Proxy for the browser engines (login window and silent engine), e.g.
// "http://127.0.0.1:7897" or "socks5://127.0.0.1:1080". Needed where muse.ai /
// auth.meta.com are only reachable through a local proxy that the system
// proxy settings do not cover (a TUN-mode client that routes some hosts direct).
export function resolveProxyServer() {
  const env = String(process.env.MUSE_PROXY_SERVER || '').trim()
  if (env) return env
  return String(readConfig().proxyServer || '').trim()
}

// Orca chat that receives the reply notifications (one question-style message
// per finished Assistant reply, sent by spawning the local orca CLI). Active
// only when BOTH halves are set: an enabled flag and a non-empty chat id.
// The environment overrides the file for either half; nothing configured
// means the feature stays off and no spawn is ever made.
export function resolveOrcaNotify() {
  const raw = readConfig().orcaNotify
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const envChat = String(process.env.MUSE_ORCA_NOTIFY_CHAT || '').trim()
  const envEnabled = String(process.env.MUSE_ORCA_NOTIFY_ENABLED || '').trim()
  const chatId = envChat || String(cfg.chatId || '').trim()
  // Any spelling counts as on except an explicit off-word; the file form must
  // say true exactly.
  const enabled = envEnabled ? !/^(0|false|off|no)$/i.test(envEnabled) : cfg.enabled === true
  return { enabled, chatId }
}

export function resolvePaths() {
  const dataDir = resolveDataDir()
  return {
    dataDir,
    proxyServer: resolveProxyServer(),
    orcaNotify: resolveOrcaNotify(),
    configDir: CONFIG_DIR,
    downloadDir: resolveDownloadDir(),
    mediaCacheDir: join(dataDir, 'media-cache'),
    chromeProfileDir: join(dataDir, 'chrome-profile'),
    chromeCacheDir: join(dataDir, 'chrome-cache'),
    tmpDir: join(dataDir, 'tmp'),
    historyCacheFile: join(dataDir, 'history-cache.json'),
    engineStateFile: join(dataDir, 'engine.json'),
    readyFile: join(dataDir, 'headless-ready.json'),
    engineChoiceFile: join(dataDir, 'engine-choice.json'),
  }
}

export function configFileExists() {
  return existsSync(configFile())
}
