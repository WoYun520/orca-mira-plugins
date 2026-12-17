import { mkdir, writeFile } from 'node:fs/promises'
import { writeFileAtomically } from './safe-path.mjs'
import { basename, dirname } from 'node:path'
import { createChromeOpenCliBrowser } from './chrome-opencli-browser.mjs'
import { createHeadlessBrowser } from './headless-browser.mjs'
import { PAGE_DOM_SOURCE } from './page-dom.mjs'
import { pushReplyNotify } from './orca-notify.mjs'

const MUSE_ORIGIN = process.env.MUSE_ORIGIN || 'https://muse.ai'
const MUSE_ORIGIN_EXACT = (() => {
  try {
    return new URL(MUSE_ORIGIN).origin
  } catch {
    return MUSE_ORIGIN
  }
})()

export function cleanMuseText(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, '\n[Muse 交互卡片]\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function extractMessageMedia(m, msgId, domMediaEntry) {
  const items = []
  const seenKeys = new Set()
  const domVideos = Array.isArray(domMediaEntry?.videos) ? domMediaEntry.videos : []
  const domImgs = Array.isArray(domMediaEntry?.imgs) ? domMediaEntry.imgs : []
  let vidIdx = 0
  let imgIdx = 0

  function pushItem(item) {
    const dedup = `${item.kind}::${item.path || item.label}`
    if (seenKeys.has(dedup)) return
    seenKeys.add(dedup)
    const entry = {
      mediaKey: `${msgId}::${items.length}`,
      kind: item.kind,
      label: String(item.label || (item.kind === 'video' ? '视频' : '图片')),
      mimeType: String(item.mimeType || (item.kind === 'video' ? 'video/mp4' : 'image/png')),
      msgId,
    }
    if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size > 0) entry.size = item.size
    if (item.path) entry.path = String(item.path)
    if (item.kind === 'video') {
      const b = domVideos[vidIdx] || domVideos[0]
      const p = domImgs[vidIdx] || domImgs[0]
      vidIdx += 1
      if (b) entry.blobUrl = b
      if (p) entry.posterBlobUrl = p
    } else {
      const b = domImgs[imgIdx] || domImgs[0]
      imgIdx += 1
      if (b) entry.blobUrl = b
    }
    items.push(entry)
  }

  if (Array.isArray(m.presentations)) {
    for (const pres of m.presentations) {
      if (!pres || typeof pres !== 'object') continue
      const vids = pres.data?.videos
      if (Array.isArray(vids)) {
        for (const v of vids) {
          if (!v || v.missing) continue
          pushItem({
            kind: 'video',
            label: v.label || pres.displayText || (v.path ? basename(v.path) : '视频'),
            mimeType: v.mime || 'video/mp4',
            size: v.byteLen,
            path: v.path,
          })
        }
      }
      const imgs = pres.data?.images
      if (Array.isArray(imgs)) {
        for (const im of imgs) {
          if (!im || im.missing) continue
          pushItem({
            kind: 'image',
            label: im.label || pres.displayText || (im.path ? basename(im.path) : '图片'),
            mimeType: im.mime || 'image/png',
            size: im.byteLen,
            path: im.path,
          })
        }
      }
    }
  }

  if (Array.isArray(m.files)) {
    for (const f of m.files) {
      if (!f || typeof f !== 'object') continue
      const mime = String(f.mimeType || f.media?.mime_type || '')
      const cat = String(f.category || f.media?.kind || '').toLowerCase()
      const fname = String(f.filename || f.name || (f.path ? basename(f.path) : '文件'))
      if (cat === 'video' || mime.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(fname)) {
        pushItem({ kind: 'video', label: fname, mimeType: mime || 'video/mp4', path: f.path })
      } else if (cat === 'image' || mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(fname)) {
        pushItem({ kind: 'image', label: fname, mimeType: mime || 'image/png', path: f.path })
      }
    }
  }

  if (Array.isArray(m.images)) {
    for (const im of m.images) {
      if (!im) continue
      const name = typeof im === 'string' ? basename(im) : String(im.label || im.filename || im.name || '图片')
      pushItem({
        kind: 'image',
        label: name,
        mimeType: (typeof im === 'object' && (im.mimeType || im.mime)) || 'image/png',
        size: typeof im === 'object' ? im.byteLen || im.size : undefined,
        path: typeof im === 'object' ? im.path : undefined,
      })
    }
  }

  return items
}

function normalizeMessage(m, domMediaMap) {
  if (!m || typeof m !== 'object') return null
  const msgId = String(m.id || m.messageId || `msg-${Math.random().toString(36).slice(2, 10)}`)
  const role = m.role === 'user' ? 'user' : 'assistant'
  const content = cleanMuseText(m.content || m.text || '')
  const media = extractMessageMedia(m, msgId, domMediaMap?.[msgId])

  const files = Array.isArray(m.files)
    ? m.files.map((f) => {
        const entry = { name: String(f?.name || f?.filename || f?.path || '文件') }
        if (f?.path) entry.path = String(f.path)
        return entry
      })
    : []
  const imagesCount = Array.isArray(m.images) ? m.images.length : 0

  if (!content && !media.length && !files.length && !imagesCount && !m.isTextStreaming) return null

  const out = {
    id: msgId,
    role,
    content,
    createdAt: m.createdAt ? String(m.createdAt) : null,
    isStreaming: Boolean(m.isTextStreaming || m.generationStatus === 'streaming' || m.generationStatus === 'running'),
  }
  if (media.length) out.media = media
  if (files.length) out.files = files
  if (imagesCount > 0) out.imagesCount = imagesCount
  return out
}

function formatSessions(rawSessions) {
  const list = (Array.isArray(rawSessions) ? rawSessions : [])
    .filter((s) => s && s.session_id && !s.archived)
    .map((s) => ({
      sessionId: String(s.session_id),
      title: s.is_primary ? 'Main chat' : String(s.title || '未命名对话'),
      isPrimary: Boolean(s.is_primary),
      pinned: Boolean(s.pinned),
      archived: Boolean(s.archived),
      status: String(s.status || 'completed'),
      snippet: cleanMuseText(s.snippet || '').slice(0, 140),
      unreadCount: Number(s.unread_count || 0),
      createdAt: Number(s.created_at || 0),
      updatedAt: Number(s.updated_at || 0),
      canSendMessages: s.can_send_messages !== false,
    }))

  list.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return list
}

// In-page helper library. Everything that only needs the page's own data
// (IndexedDB cache, DOM) runs here in one evaluate; the wire carries only the
// slice the caller asked for. Strings only: no backticks or ${} inside.
// The DOM lookups (composer, send / stop buttons) come from page-dom.mjs and
// know both the English and the Chinese muse.ai UI.
const PAGE_LIB = `
${PAGE_DOM_SOURCE}
const H = {
  openDb: () => new Promise((resolve, reject) => {
    const req = indexedDB.open("hatch-chat-cache");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }),
  getAll: (db, name) => new Promise((resolve) => {
    if (!db.objectStoreNames.contains(name)) return resolve([]);
    const tx = db.transaction(name, "readonly");
    const q = tx.objectStore(name).getAll();
    q.onsuccess = () => resolve(q.result || []);
    q.onerror = () => resolve([]);
  }),
  composer: () => findComposer(document),
  isLoggedIn: () => isLoggedInDom(document),
  hasStop: () => hasStopDom(document),
  async load(targetId, wantPrimary, needSessions, needTranscript) {
    let sessions = null, transcript = null, listCachedAt = 0;
    try {
      const db = await H.openDb();
      if (needSessions || targetId || wantPrimary) {
        const lists = await H.getAll(db, "side-chat-lists");
        if (lists.length) {
          lists.sort((a, b) => (b.cachedAtMs || 0) - (a.cachedAtMs || 0));
          listCachedAt = Number(lists[0].cachedAtMs || 0);
          sessions = lists[0].sessions || [];
        }
      }
      if (needTranscript) {
        if (wantPrimary) {
          const mains = await H.getAll(db, "main-transcripts");
          mains.sort((a, b) => (b.cachedAtMs || 0) - (a.cachedAtMs || 0));
          transcript = mains[0] || null;
        } else if (targetId) {
          const sides = await H.getAll(db, "side-transcripts");
          transcript = sides.find((r) => r.sessionId === targetId) || null;
        }
      }
      db.close();
    } catch (e) {}
    return { sessions, transcript, listCachedAt };
  },
  // Keep only what the plugin renders: text, role, timing, media descriptors.
  strip(m) {
    if (!m || typeof m !== 'object') return null;
    const o = { id: m.id || m.messageId || '', role: m.role, content: m.content || m.text || '', createdAt: m.createdAt || null };
    if (m.isTextStreaming) o.isTextStreaming = true;
    if (m.generationStatus) o.generationStatus = m.generationStatus;
    if (Array.isArray(m.presentations) && m.presentations.length) {
      o.presentations = m.presentations.map((p) => ({
        displayText: p && p.displayText,
        data: p && p.data ? {
          videos: Array.isArray(p.data.videos) ? p.data.videos.map((v) => v && ({ label: v.label, mime: v.mime, byteLen: v.byteLen, path: v.path, missing: v.missing })) : undefined,
          images: Array.isArray(p.data.images) ? p.data.images.map((v) => v && ({ label: v.label, mime: v.mime, byteLen: v.byteLen, path: v.path, missing: v.missing })) : undefined,
        } : undefined,
      }));
    }
    if (Array.isArray(m.files) && m.files.length) {
      o.files = m.files.map((f) => f && typeof f === 'object' ? ({ mimeType: f.mimeType, media: f.media ? { mime_type: f.media.mime_type, kind: f.media.kind } : undefined, category: f.category, filename: f.filename, name: f.name, path: f.path }) : f);
    }
    if (Array.isArray(m.images) && m.images.length) {
      o.images = m.images.map((im) => typeof im === 'string' ? im : im && ({ label: im.label, filename: im.filename, name: im.name, mimeType: im.mimeType, mime: im.mime, byteLen: im.byteLen, size: im.size, path: im.path }));
    }
    return o;
  },
  hasMedia(m) {
    return Boolean(m && ((Array.isArray(m.presentations) && m.presentations.length) || (Array.isArray(m.files) && m.files.length) || (Array.isArray(m.images) && m.images.length)));
  },
  domMedia(ids) {
    const want = new Set(ids);
    const out = {};
    for (const el of document.querySelectorAll('[data-message-id]')) {
      const mid = el.getAttribute('data-message-id');
      if (!mid || !want.has(mid)) continue;
      const vids = [...el.querySelectorAll('video')].map((v) => v.currentSrc || v.getAttribute('src') || '').filter((u) => u.startsWith('blob:'));
      const imgs = [...el.querySelectorAll('img')].map((i) => i.getAttribute('src') || '').filter((u) => u.startsWith('blob:'));
      if (vids.length || imgs.length) out[mid] = { videos: vids, imgs };
    }
    return out;
  },
  domMsgs(n) {
    return [...document.querySelectorAll('[data-message-id]')].slice(-n).map((el) => ({ id: el.getAttribute('data-message-id') || '', text: (el.innerText || '').trim() }));
  },
  token(listCachedAt, transcript, hasStop) {
    const ids = transcript && Array.isArray(transcript.messageIds) ? transcript.messageIds : [];
    const last = ids.length && transcript.messagesById ? transcript.messagesById[ids[ids.length - 1]] : null;
    const lastLen = last ? String(last.content || last.text || '').length : 0;
    const lastFlag = last ? (last.isTextStreaming ? 's' : (last.generationStatus || '')) : '';
    return [location.pathname, listCachedAt, transcript ? (transcript.cachedAtMs || 0) : -1, ids.length, last ? (last.id || last.messageId || '') : '', lastLen, lastFlag, hasStop ? 1 : 0].join('|');
  },
};
`

// What to tell the person when the send script found no message box. Only a
// page that is really signed out gets the "log in" hint; a signed-in page
// without a recognisable box says so, with its language and path.
export function describeNoComposer(data = {}) {
  if (data && data.isLoggedIn === false) return '当前引擎里的 muse.ai 没有登录，请先登录（面板「弹窗登录」，或切到已登录的日常 Chrome）'
  const lang = String(data?.lang || '未知')
  const path = String(data?.path || data?.url || '未知')
  return `页面已登录，但没找到 Muse 输入框（界面语言 ${lang} / 路径 ${path}），可能是 muse.ai 改版或页面尚未加载完，请稍后重试`
}

export function createMuseBridge(options = {}) {
  const chromeBrowser = options.chromeBrowser || createChromeOpenCliBrowser()
  const headlessBrowser = options.headlessBrowser || createHeadlessBrowser({ log: options.log })
  let enginePref = options.enginePref === 'chrome' || options.enginePref === 'headless' ? options.enginePref : 'auto'
  let activeEngine = 'none'
  const waitPollMs = Number(options.waitPollMs) || 300
  const waitSegmentMs = Number(options.waitSegmentMs) || 15000
  const stableTicksNeeded = Number(options.stableTicks) || 3
  const replyTimeoutMs = Number(options.replyTimeoutMs) || 180000
  const stats = { evaluates: 0 }

  const highQueue = []
  const normalQueue = []
  let queueBusy = false
  function enqueue(fn, priority = false) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject }
      if (priority) highQueue.push(job)
      else normalQueue.push(job)
      if (!queueBusy) void drainQueue()
    })
  }
  async function drainQueue() {
    queueBusy = true
    try {
      while (highQueue.length || normalQueue.length) {
        const job = highQueue.length ? highQueue.shift() : normalQueue.shift()
        try {
          job.resolve(await job.fn())
        } catch (err) {
          job.reject(err)
        }
      }
    } finally {
      queueBusy = false
    }
  }

  // One evaluate returns exactly the slice requested. `token` short-circuits
  // to {unchanged:true} when nothing relevant changed since the caller last looked.
  function snapshotScript(targetSessionId, isPrimary, opts = {}) {
    const o = {
      sessions: Boolean(opts.sessions),
      tail: Number.isFinite(opts.tail) ? Math.max(0, Math.min(200, opts.tail)) : 0,
      afterId: opts.afterId ? String(opts.afterId) : '',
      dom: Boolean(opts.dom),
      token: opts.token ? String(opts.token) : '',
    }
    return `(async () => {
      ${PAGE_LIB}
      const targetId = ${JSON.stringify(targetSessionId || '')};
      const wantPrimary = ${JSON.stringify(Boolean(isPrimary))};
      const o = ${JSON.stringify(o)};
      const isLoggedIn = H.isLoggedIn();
      const hasStop = H.hasStop();
      const needTranscript = o.tail > 0 || Boolean(o.token);
      const { sessions, transcript, listCachedAt } = await H.load(targetId, wantPrimary, true, needTranscript);
      const token = H.token(listCachedAt, transcript, hasStop);
      const base = { isLoggedIn, url: location.href, activePath: location.pathname, hasStopButton: hasStop, token };
      if (o.token && o.token === token) return { ...base, unchanged: true };
      const match = (sessions || []).find((s) => s && (targetId ? s.session_id === targetId : (wantPrimary && s.is_primary)));
      base.sessionUpdatedAt = Number((match && match.updated_at) || 0);
      base.hasTranscript = Boolean(transcript);
      base.transcriptCachedAtMs = Number((transcript && transcript.cachedAtMs) || 0);
      if (o.sessions) base.sessions = sessions || [];
      if (o.tail > 0 && transcript && Array.isArray(transcript.messageIds) && transcript.messagesById) {
        let ids = transcript.messageIds;
        if (o.afterId) { const i = ids.lastIndexOf(o.afterId); if (i >= 0) ids = ids.slice(i + 1); }
        ids = ids.slice(-o.tail);
        const raw = ids.map((id) => transcript.messagesById[id]).filter(Boolean);
        base.rawMessages = raw.map(H.strip).filter(Boolean);
        const mediaIds = raw.filter(H.hasMedia).map((m) => String(m.id || m.messageId || ''));
        base.domMedia = mediaIds.length ? H.domMedia(mediaIds) : {};
        base.hasMediaInCache = mediaIds.length > 0;
      } else if (o.tail > 0) {
        base.rawMessages = [];
        base.domMedia = {};
      }
      if (o.dom) base.domMsgs = H.domMsgs(12);
      return base;
    })()`
  }

  async function evalWith(runner, js, timeoutMs = 18000) {
    stats.evaluates++
    try {
      const { value, page } = await runner.evaluate(js, timeoutMs)
      return { ok: true, data: value, page, error: null }
    } catch (err) {
      return { ok: false, data: null, page: null, error: String(err?.message || err || 'EVAL_FAILED') }
    }
  }

  async function resolveRunner(probeOpts = { sessions: true }) {
    if (enginePref === 'chrome') {
      activeEngine = 'chrome'
      return { runner: chromeBrowser, kind: 'chrome' }
    }
    if (enginePref === 'headless') {
      activeEngine = 'headless'
      return { runner: headlessBrowser, kind: 'headless' }
    }
    // Auto mode: prefer headless ONLY if it has already logged in; otherwise use daily Chrome immediately (zero wasted RAM!)
    const headlessReady = headlessBrowser.isHeadlessReady ? await headlessBrowser.isHeadlessReady() : false
    if (headlessReady) {
      const probe = await evalWith(headlessBrowser, snapshotScript('', true, probeOpts), 12000)
      if (probe.ok && probe.data?.isLoggedIn) {
        activeEngine = 'headless'
        return { runner: headlessBrowser, kind: 'headless', initialSnap: probe }
      }
    }
    // Try daily Chrome (OpenCLI)
    const chromeProbe = await evalWith(chromeBrowser, snapshotScript('', true, probeOpts), 12000)
    if (chromeProbe.ok && chromeProbe.data?.isLoggedIn) {
      activeEngine = 'chrome'
      return { runner: chromeBrowser, kind: 'chrome', initialSnap: chromeProbe }
    }
    // Neither is currently logged in / connected
    activeEngine = 'none'
    return {
      runner: headlessReady ? headlessBrowser : chromeBrowser,
      kind: headlessReady ? 'headless' : 'chrome',
      initialSnap: chromeProbe,
      autoFallbackFailed: true,
    }
  }

  async function getActiveRunner() {
    if (enginePref === 'chrome') return chromeBrowser
    if (enginePref === 'headless') return headlessBrowser
    if (activeEngine === 'headless') return headlessBrowser
    if (activeEngine === 'chrome') return chromeBrowser
    const resolved = await resolveRunner()
    return resolved.runner
  }

  function notConnected(kind, snap, extra = {}) {
    if (!snap.ok) {
      return {
        connected: false,
        needsLogin: enginePref !== 'chrome',
        enginePref,
        activeEngine: 'none',
        error:
          enginePref === 'chrome'
            ? snap.error
            : '日常 Chrome 未连上且后台静默版尚未登录：可以打开日常 Chrome，或点「弹窗登录静默版」登一次',
        ...extra,
      }
    }
    return {
      connected: false,
      needsLogin: true,
      enginePref,
      activeEngine: 'none',
      error:
        kind === 'headless'
          ? '后台静默浏览器尚未登录 muse.ai，请点「弹窗登录 Muse」登一次，或切到「日常 Chrome」免登复用'
          : '日常 Chrome 中的 muse.ai 尚未登录，请先在 Chrome 登录一次',
      ...extra,
    }
  }

  async function navigateToSession(runner, { sessionId, isPrimary, newChat }) {
    if (newChat) {
      // The chats that exist before "new chat" is pressed: the send script
      // refuses any of them, so a page that stayed on (or moved to) an
      // existing thread never takes the new chat's first message.
      const res = await evalWith(runner, `(async () => {
        ${PAGE_LIB}
        const fromPath = location.pathname;
        const { sessions } = await H.load('', false, true, false);
        const knownIds = (sessions || []).map((s) => s && s.session_id).filter(Boolean).map(String);
        const btn = document.querySelector('[data-testid="hatch-chat-compose"]');
        if (btn) btn.click();
        return { clicked: Boolean(btn), fromPath, knownIds };
      })()`)
      await sleep(500)
      const knownIds = Array.isArray(res.data?.knownIds) ? res.data.knownIds.map(String) : []
      const fromPath = String(res.data?.fromPath || '')
      const m = fromPath.match(/^\/thread\/([^/]+)/)
      if (m && !knownIds.includes(m[1])) knownIds.push(m[1])
      return { clicked: Boolean(res.data?.clicked), fromPath, knownIds }
    }
    const desiredPath = isPrimary ? '/' : `/thread/${sessionId}`
    const navRes = await evalWith(runner, `(() => {
      ${PAGE_DOM_SOURCE}
      const target = ${JSON.stringify(desiredPath)};
      if (location.pathname === target) return { already: true };
      if (target === '/') {
        const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')];
        const mainRow = rows.find((r) => isMainChatLabel(r.innerText));
        if (mainRow) { mainRow.click(); return { clicked: true }; }
      }
      location.assign(${JSON.stringify(MUSE_ORIGIN)} + target);
      return { assigned: true };
    })()`)
    if (!navRes.data?.already) {
      // The follow-up script polls for readiness itself; this only bridges the reload.
      await sleep(navRes.data?.clicked ? 300 : 900)
    }
  }

  function normalizeSandboxPath(raw) {
    const s = String(raw || '').trim()
    if (!s) return ''
    return s.replace(/^sandbox:\/\//i, '').replace(/^\/+/, '')
  }

  async function readSandboxWithRunner(runner, sandboxPath, destPath, maxBytes = 40 * 1024 * 1024, { baseDir, wantText } = {}) {
    const cleanPath = normalizeSandboxPath(sandboxPath)
    if (!cleanPath) return { ok: false, size: 0, error: '无效的文件路径' }

    const findGatewayHelper = `
      function findSendRequest() {
        const start = document.querySelector('[data-testid="hatch-dock-rail"]') || document.body.firstElementChild;
        const fk = start && Object.keys(start).find((k) => k.startsWith('__reactFiber$'));
        let top = fk ? start[fk] : null;
        while (top && top.return) top = top.return;
        const q = top ? [top] : [];
        const seen = new Set();
        let visited = 0;
        while (q.length && visited < 2400) {
          const f = q.shift();
          if (!f || seen.has(f)) continue;
          seen.add(f);
          visited++;
          const v = f.memoizedProps?.value;
          if (v && typeof v === 'object' && typeof v.sendRequest === 'function') return v.sendRequest;
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
        return null;
      }
    `

    const statRes = await evalWith(runner, `(async () => {
      ${findGatewayHelper}
      const sendReq = findSendRequest();
      if (!sendReq) return { ok: false, error: 'NO_GATEWAY' };
      try {
        const st = await sendReq('fs.stat', { path: ${JSON.stringify(cleanPath)} });
        return { ok: true, size: Number(st?.size || 0), path: st?.path || ${JSON.stringify(cleanPath)} };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    })()`, 15000)

    if (!statRes.ok || !statRes.data?.ok) {
      return { ok: false, size: 0, error: statRes.data?.error || statRes.error || '无法访问 Muse 云端文件' }
    }
    const totalSize = Number(statRes.data.size || 0)
    if (totalSize > maxBytes) {
      return { ok: false, size: totalSize, error: '文件超过 40 MB，建议点右上角 ↗ 在浏览器查看或下载' }
    }

    const chunkLen = 512 * 1024
    const parts = []
    let offset = 0
    let eof = false
    let guard = 0
    while (!eof && guard < 100) {
      guard += 1
      const readRes = await evalWith(runner, `(async () => {
        ${findGatewayHelper}
        const sendReq = findSendRequest();
        if (!sendReq) return { ok: false, error: 'NO_GATEWAY' };
        try {
          const r = await sendReq('fs.read', { path: ${JSON.stringify(cleanPath)}, offset: ${offset}, len: ${chunkLen} });
          return { ok: true, b64: String(r?.data_base64 || ''), len: Number(r?.len || 0), eof: Boolean(r?.eof) };
        } catch (e) {
          return { ok: false, error: String(e?.message || e) };
        }
      })()`, 25000)

      if (!readRes.ok || !readRes.data?.ok) {
        return { ok: false, size: 0, error: readRes.data?.error || readRes.error || '读取 Muse 文件分片失败' }
      }
      if (readRes.data.b64) {
        const buf = Buffer.from(readRes.data.b64, 'base64')
        parts.push(buf)
        offset += buf.length
      }
      eof = Boolean(readRes.data.eof) || readRes.data.len === 0 || (totalSize > 0 && offset >= totalSize)
    }

    const merged = Buffer.concat(parts)
    // Atomic, never through a symlink or onto a non-regular file; with baseDir
    // (muse_read_file) the folder is verified again right before the write.
    try {
      await writeFileAtomically(destPath, merged, { baseDir })
    } catch (err) {
      const code = err?.code
      const why = code === 'SYMLINK' ? '保存位置是符号链接' : code === 'NOT_A_FILE' ? '保存位置不是普通文件' : code === 'OUTSIDE_SAVE_DIR' ? '保存位置已不在允许目录内' : null
      return { ok: false, size: 0, error: why ? `${why}，已拒绝写入` : `写入失败：${err?.message || err}` }
    }
    const out = { ok: true, size: merged.length, resolvedPath: String(statRes.data.path || cleanPath) }
    // The preview comes from the bytes just downloaded, never from re-reading the path.
    if (wantText && merged.length <= 64 * 1024) out.text = merged.toString('utf8')
    return out
  }

  // Readiness wait + "before" snapshot + the send itself, in one evaluate.
  // knownIds: for a new chat, the chats that existed before "new chat" was
  // pressed; the send is refused on any of their thread pages.
  function sendScript(text, targetId, wantPrimary, knownIds = null) {
    return `(async () => {
      ${PAGE_LIB}
      const targetId = ${JSON.stringify(targetId || '')};
      const wantPrimary = ${JSON.stringify(Boolean(wantPrimary))};
      // Never type into a page that is not muse.ai, nor into another chat
      // than the one asked for (the main chat is any non-thread path).
      if (location.origin !== ${JSON.stringify(MUSE_ORIGIN_EXACT)}) return { ok: false, error: 'WRONG_ORIGIN', url: location.href };
      const knownIds = new Set(${JSON.stringify(knownIds || [])});
      const threadOf = () => { const m = location.pathname.match(/^\\/thread\\/([^/]+)/); return m ? m[1] : ''; };
      const pathOk = () => wantPrimary
        ? !threadOf()
        : targetId
          ? location.pathname === '/thread/' + targetId
          : !knownIds.has(threadOf());
      let ta = null;
      for (let i = 0; i < 24 && !(ta && pathOk()); i++) {
        ta = pathOk() ? H.composer() : null;
        if (!ta) await new Promise((r) => setTimeout(r, 250));
      }
      if (!pathOk()) return { ok: false, error: 'WRONG_PATH', url: location.href, path: location.pathname };
      if (!ta) return { ok: false, error: 'NO_TEXTAREA', url: location.href, path: location.pathname, lang: String(document.documentElement.lang || navigator.language || ''), isLoggedIn: H.isLoggedIn() };
      const { transcript } = await H.load(targetId, wantPrimary, false, true);
      const ids = transcript && Array.isArray(transcript.messageIds) ? transcript.messageIds : [];
      const beforeAssistantIds = [];
      for (const id of ids.slice(-80)) { const m = transcript.messagesById && transcript.messagesById[id]; if (m && m.role !== 'user') beforeAssistantIds.push(String(m.id || m.messageId || id)); }
      const dom = H.domMsgs(12).filter((m) => m.id.startsWith('assistant-msg-'));
      const beforeLastDomId = dom.length ? dom[dom.length - 1].id : '';
      // The page may have moved on while the cache was read: check again
      // right before typing, and again right before submitting.
      if (!pathOk() || H.composer() !== ta) return { ok: false, error: 'PAGE_CHANGED', url: location.href, path: location.pathname };
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      const originalValue = ta.value;
      if (setter) setter.call(ta, ${JSON.stringify(text)});
      else ta.value = ${JSON.stringify(text)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      // Only a button labelled send / 发送 (or a submit button that is not
      // attach / voice) is clicked; otherwise Enter, never a guessed button.
      if (!pathOk() || H.composer() !== ta) {
        // Undo our own text only while the page is still on the chat we
        // typed into (the box was merely re-rendered); once the chat has
        // changed, the box may belong to another chat and is left alone.
        if (pathOk() && ta.value === ${JSON.stringify(text)}) {
          if (setter) setter.call(ta, originalValue || ''); else ta.value = originalValue || '';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return { ok: false, error: 'PAGE_CHANGED', url: location.href, path: location.pathname };
      }
      const sendBtn = findSendButton(ta);
      let method = 'enter';
      if (sendBtn) { sendBtn.click(); method = 'button'; }
      else ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return { ok: true, method, url: location.href, beforeAssistantIds, beforeLastDomId };
    })()`
  }

  // Waits inside the page for the new assistant message to finish. Returns
  // after `segmentMs` at the latest so the caller can report progress and
  // keep CDP timeouts short; the caller loops until done.
  function waitReplyScript({ beforeAssistantIds, beforeLastDomId, targetId, wantPrimary, lastText, stableTicks, segmentMs, pollMs, stableNeeded }) {
    return `(async () => {
      ${PAGE_LIB}
      const before = new Set(${JSON.stringify(beforeAssistantIds || [])});
      const beforeLastDomId = ${JSON.stringify(beforeLastDomId || '')};
      const deadline = Date.now() + ${Number(segmentMs)};
      const pollMs = ${Number(pollMs)};
      let last = ${JSON.stringify(lastText || '')};
      let stable = ${Number(stableTicks || 0)};
      for (;;) {
        const m = location.pathname.match(/^\\/thread\\/([a-zA-Z0-9-]+)/);
        const targetId = m ? m[1] : ${JSON.stringify(targetId || '')};
        const wantPrimary = m ? false : ${JSON.stringify(Boolean(wantPrimary))};
        const { transcript } = await H.load(targetId, wantPrimary, false, true);
        const ids = transcript && Array.isArray(transcript.messageIds) ? transcript.messageIds.slice(-30) : [];
        const raw = ids.map((id) => transcript.messagesById[id]).filter(Boolean);
        const newA = [...raw].reverse().find((x) => x && x.role !== 'user' && !before.has(String(x.id || x.messageId || '')));
        let text = newA ? String(newA.content || newA.text || '') : '';
        if (!text) {
          const domA = [...document.querySelectorAll('[data-message-id]')].reverse().find((el) => { const id = el.getAttribute('data-message-id') || ''; return id.startsWith('assistant-msg-') && id !== beforeLastDomId && (el.innerText || '').trim().length > 0; });
          if (domA) text = (domA.innerText || '').trim();
        }
        const streaming = Boolean(newA && (newA.isTextStreaming || newA.generationStatus === 'streaming' || newA.generationStatus === 'running')) || H.hasStop();
        if (text && text !== last) { last = text; stable = 0; }
        else if (text && !streaming) {
          stable += 1;
          if (stable >= ${Number(stableNeeded)}) {
            return { done: true, text: last, sessionId: targetId, isPrimary: wantPrimary, message: newA ? H.strip(newA) : null };
          }
        }
        if (Date.now() >= deadline) return { done: false, text: last, stable, sessionId: targetId, isPrimary: wantPrimary };
        await new Promise((r) => setTimeout(r, pollMs));
      }
    })()`
  }

  return {
    getEnginePref() {
      return enginePref
    },

    setEnginePref(pref) {
      enginePref = pref === 'chrome' || pref === 'headless' ? pref : 'auto'
      if (enginePref !== 'auto') activeEngine = enginePref
    },

    stats() {
      return { ...stats, headless: headlessBrowser.stats ? headlessBrowser.stats() : null }
    },

    scheduleReaperOnExit() {
      headlessBrowser.scheduleReaperOnExit?.()
    },

    async checkStatus() {
      return enqueue(async () => {
        const resolved = await resolveRunner({ sessions: false })
        const snap = resolved.initialSnap || (await evalWith(resolved.runner, snapshotScript('', true, { sessions: false }), 15000))
        if (!snap.ok || !snap.data?.isLoggedIn) {
          return notConnected(resolved.kind, snap, { tabId: snap.page?.targetId || null, url: snap.data?.url || null })
        }
        activeEngine = resolved.kind
        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          tabId: snap.page?.targetId || null,
          url: snap.data?.url || null,
        }
      })
    },

    async listSessions() {
      return enqueue(async () => {
        const resolved = await resolveRunner({ sessions: true })
        let snap = resolved.initialSnap || (await evalWith(resolved.runner, snapshotScript('', true, { sessions: true }), 15000))
        if (!snap.ok || !snap.data?.isLoggedIn) return notConnected(resolved.kind, snap, { sessions: [] })
        activeEngine = resolved.kind
        if (!(snap.data.sessions?.length > 0)) {
          for (let i = 0; i < 4; i++) {
            await sleep(700)
            snap = await evalWith(resolved.runner, snapshotScript('', true, { sessions: true }), 15000)
            if (snap.ok && (snap.data?.sessions?.length || 0) > 0) break
          }
        }
        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          sessions: formatSessions(snap.data?.sessions),
        }
      })
    },

    async readHistory({ sessionId, isPrimary, forceLive, limit, afterId }) {
      const tail = Math.max(1, Math.min(200, Number(limit) || 60))
      return enqueue(async () => {
        const runner = await getActiveRunner()
        const opts = { tail, afterId: afterId || '' }
        let snap = await evalWith(runner, snapshotScript(sessionId, isPrimary, opts), 15000)
        if (!snap.ok) throw new Error(snap.error || 'Muse 引擎不可用')

        const desiredPath = isPrimary ? '/' : `/thread/${sessionId}`
        const currentPath = String(snap.data?.activePath || '')
        const hasMediaInCache = Boolean(snap.data?.hasMediaInCache)
        const sessionUpdatedAt = Number(snap.data?.sessionUpdatedAt || 0)
        const transcriptCachedAtMs = Number(snap.data?.transcriptCachedAtMs || 0)
        const isStale = Boolean(sessionUpdatedAt > 0 && sessionUpdatedAt > transcriptCachedAtMs + 1500)

        let source = 'cache'
        // Navigate if transcript isn't cached yet, OR cache is older than session updatedAt, OR it has media while tab is on a different thread
        if (forceLive || !snap.data?.hasTranscript || isStale || (hasMediaInCache && currentPath !== desiredPath)) {
          await navigateToSession(runner, { sessionId, isPrimary, newChat: false })
          source = 'live'
          for (let i = 0; i < 6; i++) {
            snap = await evalWith(runner, snapshotScript(sessionId, isPrimary, opts), 15000)
            const domCount = Object.keys(snap.data?.domMedia || {}).length
            const freshCached = Number(snap.data?.transcriptCachedAtMs || 0) >= sessionUpdatedAt - 500
            if (snap.ok && snap.data?.hasTranscript && (snap.data.rawMessages?.length || 0) > 0 && (!isStale || freshCached) && (!hasMediaInCache || domCount > 0)) break
            await sleep(650)
          }
        }

        const domMedia = snap.data?.domMedia || {}
        const messages = (snap.data?.rawMessages || []).map((m) => normalizeMessage(m, domMedia)).filter(Boolean)
        return { sessionId, isPrimary: Boolean(isPrimary), messages, source, token: snap.data?.token || null }
      }, true)
    },

    async syncSnapshot(opts = {}) {
      const targetId = opts?.sessionId || ''
      const wantPrimary = Boolean(opts?.isPrimary)
      const token = opts?.token ? String(opts.token) : ''
      const tail = Math.max(1, Math.min(200, Number(opts?.limit) || 60))
      const snapOpts = { sessions: true, tail, token }
      // Normal priority: never delays user-triggered clicks, sends, or video playback
      return enqueue(async () => {
        let runner
        let kind
        let snap
        if (activeEngine === 'none') {
          const resolved = await resolveRunner({ sessions: true, tail: 0 })
          runner = resolved.runner
          kind = resolved.kind
          snap = resolved.initialSnap || (await evalWith(runner, snapshotScript(targetId, wantPrimary, snapOpts), 12000))
          if (snap.ok && snap.data?.isLoggedIn && !snap.data.rawMessages && (targetId || wantPrimary)) {
            snap = await evalWith(runner, snapshotScript(targetId, wantPrimary, snapOpts), 12000)
          }
        } else {
          runner = await getActiveRunner()
          kind = enginePref === 'auto' ? activeEngine : enginePref
          snap = await evalWith(runner, snapshotScript(targetId, wantPrimary, snapOpts), 12000)
          if (!snap.ok && enginePref === 'auto') {
            activeEngine = 'none'
            const resolved = await resolveRunner({ sessions: true, tail: 0 })
            runner = resolved.runner
            kind = resolved.kind
            snap = resolved.initialSnap || (await evalWith(runner, snapshotScript(targetId, wantPrimary, snapOpts), 12000))
          }
        }

        if (!snap.ok || !snap.data?.isLoggedIn) {
          activeEngine = 'none'
          return notConnected(kind, snap, {
            sessions: [],
            sessionId: targetId || null,
            isPrimary: wantPrimary,
            messages: [],
            isGenerating: false,
            transcriptStale: false,
          })
        }

        activeEngine = kind
        if (snap.data.unchanged) {
          return { connected: true, needsLogin: false, enginePref, activeEngine, error: null, unchanged: true, token: snap.data.token, isGenerating: Boolean(snap.data.hasStopButton) }
        }
        const sessions = formatSessions(snap.data?.sessions)
        const domMedia = snap.data?.domMedia || {}
        const messages = (snap.data?.rawMessages || []).map((m) => normalizeMessage(m, domMedia)).filter(Boolean)
        const matchingSession = sessions.find((s) => (targetId ? s.sessionId === targetId : wantPrimary && s.isPrimary))
        const desiredPath = wantPrimary ? '/' : (targetId ? `/thread/${targetId}` : '')
        const activePath = String(snap.data?.activePath || '')
        const transcriptCachedAtMs = Number(snap.data?.transcriptCachedAtMs || 0)
        const transcriptStale = Boolean(
          matchingSession &&
          (
            (!snap.data?.hasTranscript && Boolean(targetId || wantPrimary)) ||
            (matchingSession.updatedAt > 0 && matchingSession.updatedAt > transcriptCachedAtMs + 1500)
          ) &&
          desiredPath &&
          activePath !== desiredPath
        )
        const isGenerating = Boolean(snap.data?.hasStopButton || messages.some((m) => m.isStreaming))

        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          sessions,
          sessionId: targetId || matchingSession?.sessionId || null,
          isPrimary: wantPrimary,
          messages,
          isGenerating,
          transcriptStale,
          token: snap.data?.token || null,
        }
      }, false)
    },

    async extractBlobToFile({ sessionId, isPrimary, msgId, kind, preferredBlobUrl, sandboxPath, destPath, fastOnly }) {
      // User-triggered Play/Save runs at HIGH priority so background poster loads NEVER block video playback!
      return enqueue(async () => {
        const runner = await getActiveRunner()
        async function probeBlob() {
          const res = await evalWith(runner, `(async () => {
            const pref = ${JSON.stringify(preferredBlobUrl || '')};
            const mid = ${JSON.stringify(msgId || '')};
            const wantKind = ${JSON.stringify(kind)};
            let url = '';
            if (pref && pref.startsWith('blob:')) {
              try {
                const test = await fetch(pref);
                if (test.ok) url = pref;
              } catch {}
            }
            if (!url && mid) {
              const host = document.querySelector('[data-message-id="' + CSS.escape(mid) + '"]');
              if (host) {
                host.scrollIntoView({ block: 'center' });
                if (wantKind === 'video') {
                  const v = host.querySelector('video');
                  if (v && (v.currentSrc || v.getAttribute('src') || '').startsWith('blob:')) {
                    url = v.currentSrc || v.getAttribute('src');
                  }
                } else {
                  const im = [...host.querySelectorAll('img')].find((x) => (x.getAttribute('src') || '').startsWith('blob:'));
                  if (im) url = im.getAttribute('src');
                }
              }
            }
            if (!url) return { found: false };
            const blob = await fetch(url).then((r) => r.blob());
            return { found: true, url, size: blob.size, mimeType: blob.type || (wantKind === 'video' ? 'video/mp4' : 'image/jpeg') };
          })()`, 15000)
          return res.ok ? res.data : null
        }

        let probe = await probeBlob()
        if (!probe?.found && !fastOnly && sandboxPath) {
          const fsRes = await readSandboxWithRunner(runner, sandboxPath, destPath)
          if (fsRes.ok) {
            return {
              ok: true,
              size: fsRes.size,
              mimeType: kind === 'video' ? 'video/mp4' : 'image/png',
            }
          }
        }
        if (!probe?.found && !fastOnly) {
          await navigateToSession(runner, { sessionId, isPrimary, newChat: false })
          for (let i = 0; i < 6; i++) {
            probe = await probeBlob()
            if (probe?.found) break
            await sleep(700)
          }
        }
        if (!probe?.found || !probe.url || !probe.size) {
          return { ok: false, size: 0, mimeType: '', error: '未能从 Muse 页面读取该媒体，请稍后重试或点右上角 ↗ 在浏览器查看' }
        }
        if (probe.size > 40 * 1024 * 1024) {
          return { ok: false, size: probe.size, mimeType: probe.mimeType, error: '视频超过 40 MB，建议点右上角 ↗ 在浏览器查看或下载' }
        }

        const sliceSize = 2 * 1024 * 1024
        const chunks = []
        for (let offset = 0; offset < probe.size; offset += sliceSize) {
          const end = Math.min(offset + sliceSize, probe.size)
          const r = await evalWith(runner, `(async () => {
            const blob = await fetch(${JSON.stringify(probe.url)}).then((res) => res.blob());
            const part = blob.slice(${offset}, ${end});
            const b64 = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => {
                const s = String(fr.result || '');
                const i = s.indexOf(',');
                resolve(i >= 0 ? s.slice(i + 1) : '');
              };
              fr.onerror = () => reject(fr.error);
              fr.readAsDataURL(part);
            });
            return { b64 };
          })()`, 25000)
          if (!r.ok || !r.data?.b64) {
            return { ok: false, size: 0, mimeType: '', error: r.error || '读取媒体分片失败' }
          }
          chunks.push(Buffer.from(r.data.b64, 'base64'))
        }

        const merged = Buffer.concat(chunks)
        await mkdir(dirname(destPath), { recursive: true })
        await writeFile(destPath, merged)
        return { ok: true, size: merged.length, mimeType: probe.mimeType || 'video/mp4' }
      }, !fastOnly)
    },

    async readSandboxFile({ sandboxPath, destPath, maxBytes, baseDir, wantText }) {
      return enqueue(async () => {
        const runner = await getActiveRunner()
        return readSandboxWithRunner(runner, sandboxPath, destPath, maxBytes, { baseDir, wantText })
      }, true)
    },

    async sendMessage({ sessionId, isPrimary, newChat, text, onProgress, includeMessages }) {
      const cleanInput = String(text || '').trim()
      if (!cleanInput) return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: '消息不能为空' }

      return enqueue(async () => {
        const runner = await getActiveRunner()
        const nav = await navigateToSession(runner, { sessionId, isPrimary, newChat })
        if (newChat && !nav?.clicked) {
          return { ok: false, sessionId: null, reply: null, messages: [], error: '没找到 Muse 的「新建对话」按钮，没有发送' }
        }

        const targetId = newChat ? '' : (sessionId || '')
        const wantPrimary = Boolean(isPrimary && !newChat)
        const sendRes = await evalWith(runner, sendScript(cleanInput, targetId, wantPrimary, newChat ? nav.knownIds : null), 12000)
        if (!sendRes.ok || !sendRes.data?.ok) {
          const code = sendRes.data?.error
          const err =
            code === 'NO_TEXTAREA'
              ? describeNoComposer(sendRes.data)
              : code === 'WRONG_ORIGIN'
                ? `引擎当前页面不是 muse.ai（${sendRes.data?.url || '未知地址'}），没有发送`
                : code === 'WRONG_PATH' || code === 'PAGE_CHANGED'
                  ? `${code === 'PAGE_CHANGED' ? '发送前页面切走了' : '没能切到目标对话'}（当前路径 ${sendRes.data?.path || '未知'}），没有发送，请重试`
                  : sendRes.error || code || '发送失败'
          return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: err }
        }

        const started = Date.now()
        let activeSessionId = newChat ? null : (sessionId || null)
        let activePrimary = wantPrimary
        let latestText = ''
        let stableTicks = 0
        let done = false
        let finalMessage = null

        while (!done && Date.now() - started < replyTimeoutMs) {
          const remaining = replyTimeoutMs - (Date.now() - started)
          const segment = Math.max(1000, Math.min(waitSegmentMs, remaining))
          const w = await evalWith(
            runner,
            waitReplyScript({
              beforeAssistantIds: sendRes.data.beforeAssistantIds,
              beforeLastDomId: sendRes.data.beforeLastDomId,
              targetId: activeSessionId || '',
              wantPrimary: activePrimary,
              lastText: latestText,
              stableTicks,
              segmentMs: segment,
              pollMs: waitPollMs,
              stableNeeded: stableTicksNeeded,
            }),
            segment + 8000
          )
          if (!w.ok || !w.data) {
            await sleep(500)
            continue
          }
          if (w.data.sessionId && !w.data.isPrimary) {
            activeSessionId = w.data.sessionId
            activePrimary = false
          }
          const text = cleanMuseText(w.data.text || '')
          if (text && (text !== latestText || w.data.done)) {
            latestText = text
            if (typeof onProgress === 'function') onProgress({ sessionId: activeSessionId, text: latestText, isStreaming: !w.data.done })
          }
          stableTicks = Number(w.data.stable || 0)
          if (w.data.done) {
            done = true
            finalMessage = w.data.message || null
            latestText = text
          }
        }

        let messages = []
        if (includeMessages !== false) {
          const finalSnap = await evalWith(runner, snapshotScript(activeSessionId || '', activePrimary, { tail: 60 }), 15000)
          const finalDomMedia = finalSnap.data?.domMedia || {}
          messages = (finalSnap.data?.rawMessages || []).map((m) => normalizeMessage(m, finalDomMedia)).filter(Boolean)
        } else if (finalMessage) {
          const n = normalizeMessage(finalMessage, {})
          if (n) messages = [n]
        }
        const out = {
          ok: Boolean(latestText),
          sessionId: activeSessionId,
          reply: latestText || null,
          messages,
        }
        if (!latestText) out.error = '等待 Muse 回复超时（已发送，请稍后刷新查看）'
        if (done && latestText) {
          // Reply notify on the existing completion detection: one
          // non-blocking orca-CLI spawn per finished Assistant reply. With
          // no chat configured nothing happens at all; a failed send is
          // logged only and never touches the result above.
          void pushReplyNotify(
            { sessionId: activeSessionId, messageId: finalMessage?.id || null, text: latestText },
            { log: options.log },
          )
        }
        return out
      })
    },

    async startLogin(opts) {
      return enqueue(async () => {
        try {
          await headlessBrowser.startLogin({
            onLoggedIn() {
              activeEngine = 'headless'
              opts?.onLoggedIn?.()
            },
            onLoginFailed(reason) {
              if (activeEngine === 'headless') activeEngine = 'none'
              opts?.onLoginFailed?.(reason)
            },
          })
          return { ok: true }
        } catch (err) {
          return { ok: false, error: String(err?.message || err || '无法打开登录窗口') }
        }
      })
    },

    async stopEngine() {
      return enqueue(async () => {
        const res = await headlessBrowser.stopRunningEngine()
        const stopped = !res || res.stopped !== false
        if (stopped && activeEngine === 'headless') activeEngine = 'none'
        return stopped ? { ok: true } : { ok: false, error: '无法确认后台引擎的进程身份（读不到进程信息），本次没有关闭' }
      })
    },

    // Silent-engine binary choice (standard browser vs chrome-headless-shell)
    // and whether a shell fallback is in force. Never throws.
    async engineInfo() {
      try {
        return headlessBrowser.engineInfo ? await headlessBrowser.engineInfo() : null
      } catch {
        return null
      }
    },
  }
}
