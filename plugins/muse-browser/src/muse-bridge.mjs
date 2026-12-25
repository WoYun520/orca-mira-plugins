import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { writeFileAtomically } from './safe-path.mjs'
import { basename, dirname } from 'node:path'
import { createChromeOpenCliBrowser } from './chrome-opencli-browser.mjs'
import { createHeadlessBrowser } from './headless-browser.mjs'
import { PAGE_DOM_SOURCE, findNewChatButton } from './page-dom.mjs'

const MUSE_ORIGIN = process.env.MUSE_ORIGIN || 'https://muse.ai'
const MUSE_ORIGIN_EXACT = (() => {
  try {
    return new URL(MUSE_ORIGIN).origin
  } catch {
    return MUSE_ORIGIN
  }
})()

// widgetTexts: widgetId -> the text that stands in for that card (options as
// a list, a file card as its name). Unknown widgets keep a short marker.
export function cleanMuseText(raw, widgetTexts = null) {
  if (!raw) return ''
  return String(raw)
    .replace(/\[\[hatch_widget:([^\]]+)\]\]/g, (_, id) => {
      const t = widgetTexts && widgetTexts[id]
      return t ? '\n' + t + '\n' : '\n[Muse 交互卡片]\n'
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const MIME_BY_EXT = { md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', json: 'application/json', csv: 'text/csv', html: 'text/html', pdf: 'application/pdf' }

// Muse's interactive cards: `widgets` (option pickers and the like) and file
// presentations (a .md report, a .pdf...). Returns the text each card stands
// for, the choices to offer as buttons, and the file attachments.
export function extractWidgets(m) {
  const texts = {}
  const choices = []
  const attachments = []
  const seen = new Set()
  for (const w of Array.isArray(m?.widgets) ? m.widgets : []) {
    if (!w || typeof w !== 'object') continue
    const id = String(w.widgetId || '')
    const options = Array.isArray(w.data?.options) ? w.data.options.map((o) => String(typeof o === 'string' ? o : o?.label || o?.text || '')).filter(Boolean) : []
    if (options.length) {
      choices.push({ widgetId: id, kind: String(w.kind || 'option'), options })
      if (id) texts[id] = '**可选回复：**\n' + options.map((o) => '- ' + o).join('\n')
    } else if (id && w.displayText) {
      texts[id] = `[Muse 交互卡片：${String(w.displayText).slice(0, 200)}]`
    }
  }
  for (const p of Array.isArray(m?.presentations) ? m.presentations : []) {
    const f = p?.data?.file
    if (!f || typeof f !== 'object' || f.missing || !f.path) continue
    const path = String(f.path)
    if (seen.has(path)) continue
    seen.add(path)
    const name = basename(path.replace(/^sandbox:\/\//i, ''))
    const ext = (name.split('.').pop() || '').toLowerCase()
    const mimeType = String(f.mime || MIME_BY_EXT[ext] || 'application/octet-stream')
    if (/^(image|video)\//.test(mimeType)) continue // shown as media instead
    const a = { kind: 'file', label: String(f.label || p.displayText || name), name, path, mimeType }
    if (typeof f.byteLen === 'number' && f.byteLen > 0) a.size = f.byteLen
    attachments.push(a)
    const id = String(p.presentationId || '')
    if (id) texts[id] = `📎 ${a.label}（${name}）`
  }
  return { texts, choices, attachments }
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
      const one = pres.data?.file
      if (one && !one.missing && one.path && /^(image|video)\//.test(String(one.mime || ''))) {
        const isVideo = String(one.mime).startsWith('video/')
        pushItem({
          kind: isVideo ? 'video' : 'image',
          label: one.label || pres.displayText || basename(one.path),
          mimeType: one.mime,
          size: one.byteLen,
          path: one.path,
        })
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
  const cards = extractWidgets(m)
  const content = cleanMuseText(m.content || m.text || '', cards.texts)
  const media = extractMessageMedia(m, msgId, domMediaMap?.[msgId])

  const files = Array.isArray(m.files)
    ? m.files.map((f) => {
        const entry = { name: String(f?.name || f?.filename || f?.path || '文件') }
        if (f?.path) entry.path = String(f.path)
        return entry
      })
    : []
  const imagesCount = Array.isArray(m.images) ? m.images.length : 0

  if (!content && !media.length && !files.length && !imagesCount && !cards.attachments.length && !cards.choices.length && !m.isTextStreaming) return null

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
  if (cards.attachments.length) out.attachments = cards.attachments
  if (cards.choices.length) out.choices = cards.choices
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

// Finds muse.ai's own request function (its gateway client) in the React tree.
const PAGE_GATEWAY_SOURCE = `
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
        presentationId: p && p.presentationId,
        kind: p && p.kind,
        displayText: p && p.displayText,
        data: p && p.data ? {
          file: p.data.file && typeof p.data.file === 'object' ? { path: p.data.file.path, label: p.data.file.label, mime: p.data.file.mime, byteLen: p.data.file.byteLen, missing: p.data.file.missing } : undefined,
          videos: Array.isArray(p.data.videos) ? p.data.videos.map((v) => v && ({ label: v.label, mime: v.mime, byteLen: v.byteLen, path: v.path, missing: v.missing })) : undefined,
          images: Array.isArray(p.data.images) ? p.data.images.map((v) => v && ({ label: v.label, mime: v.mime, byteLen: v.byteLen, path: v.path, missing: v.missing })) : undefined,
        } : undefined,
      }));
    }
    if (Array.isArray(m.widgets) && m.widgets.length) {
      o.widgets = m.widgets.map((w) => w && ({ widgetId: w.widgetId, kind: w.kind, displayText: w.displayText, data: w.data && Array.isArray(w.data.options) ? { options: w.data.options.slice(0, 12) } : undefined }));
    }
    if (Array.isArray(m.files) && m.files.length) {
      o.files = m.files.map((f) => f && typeof f === 'object' ? ({ mimeType: f.mimeType, media: f.media ? { mime_type: f.media.mime_type, kind: f.media.kind } : undefined, category: f.category, filename: f.filename, name: f.name, path: f.path }) : f);
    }
    if (Array.isArray(m.images) && m.images.length) {
      o.images = m.images.map((im) => typeof im === 'string' ? im : im && ({ label: im.label, filename: im.filename, name: im.name, mimeType: im.mimeType, mime: im.mime, byteLen: im.byteLen, size: im.size, path: im.path }));
    }
    return o;
  },
  // chat.history events -> the message shape of the page's own cache.
  fromEvents(events) {
    const by = new Map();
    const file = (f) => f && typeof f === 'object' ? { path: f.path, label: f.label, mime: f.mime, byteLen: f.byte_len, missing: f.missing } : undefined;
    for (const e of Array.isArray(events) ? events : []) {
      if (!e || !e.message_id) continue;
      if (e.visibility && e.visibility !== 'public') continue;
      const p = e.payload && typeof e.payload === 'object' ? e.payload : {};
      const id = String(e.message_id);
      let m = by.get(id);
      if (!m) {
        m = { id, role: e.role || p.role || (e.event_name === 'message.user' ? 'user' : 'assistant'), content: '', createdAt: e.occurred_at_ms ? new Date(e.occurred_at_ms).toISOString() : null };
        by.set(id, m);
      }
      if (e.event_name === 'delta.presentation') {
        const d = p.data || {};
        (m.presentations = m.presentations || []).push({
          presentationId: p.id, kind: p.kind, displayText: p.display_text,
          data: { file: file(d.file), videos: Array.isArray(d.videos) ? d.videos.map(file) : undefined, images: Array.isArray(d.images) ? d.images.map(file) : undefined },
        });
        continue;
      }
      m.content = String(p.content || p.display_text || e.display_text || '');
      if (p.status === 'streaming' || p.status === 'running' || p.status === 'in_progress') m.isTextStreaming = true;
      if (Array.isArray(p.widgets) && p.widgets.length) m.widgets = p.widgets.map((w) => w && ({ widgetId: w.widget_id, kind: w.kind, displayText: w.display_text, data: w.data }));
      const att = p.metadata && Array.isArray(p.metadata.attachments) ? p.metadata.attachments : [];
      const files = att.map((a) => ({ filename: a.filename, mimeType: a.mime_type, path: a.path }));
      const cited = new Set();
      for (const r of Array.isArray(e.resources) ? e.resources : []) {
        if (!r || r.kind !== 'citation' || !r.label || cited.has(r.label)) continue;
        cited.add(r.label);
        files.push({ filename: r.label, mimeType: 'application/octet-stream', category: 'document' });
      }
      if (files.length) m.files = files;
    }
    return [...by.values()];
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
    return [location.pathname, listCachedAt, transcript ? (transcript.cachedAtMs || 0) : -1, ids.length, last ? (last.id || last.messageId || '') : '', lastLen, lastFlag, hasStop ? 1 : 0, document.querySelectorAll('[data-message-id] img[src^="blob:"], [data-message-id] video').length].join('|');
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

  // ---- Chat cache -------------------------------------------------------
  // Raw (stripped) messages per chat plus the last chat list, so opening a
  // chat never has to wait for the page. Optionally mirrored to a file
  // (options.cacheFile) to have something to show while the engine starts.
  const MAX_HIST_CACHE = 40
  const cacheFile = options.cacheFile ? String(options.cacheFile) : ''
  const histCache = new Map() // sessionId -> { raw, updatedAt, fetchedAt }
  let knownSessions = []
  let cacheLoaded = null
  let cacheEpoch = 0
  let saveTimer = null
  let saveChain = Promise.resolve()

  function trimHistCache() {
    if (histCache.size <= MAX_HIST_CACHE) return
    const entries = [...histCache.entries()].sort((a, b) => (b[1].updatedAt || b[1].fetchedAt || 0) - (a[1].updatedAt || a[1].fetchedAt || 0))
    histCache.clear()
    for (const [k, v] of entries.slice(0, MAX_HIST_CACHE)) histCache.set(k, v)
  }

  function loadCache() {
    if (!cacheLoaded) {
      cacheLoaded = (async () => {
        if (!cacheFile) return
        const epoch = cacheEpoch
        try {
          const j = JSON.parse(await readFile(cacheFile, 'utf8'))
          if (j?.v !== 1 || epoch !== cacheEpoch) return
          if (!knownSessions.length && Array.isArray(j.sessions)) knownSessions = j.sessions
          for (const [id, c] of Array.isArray(j.chats) ? j.chats : []) {
            if (!histCache.has(id) && Array.isArray(c?.raw)) histCache.set(id, c)
          }
          trimHistCache()
        } catch {}
      })()
    }
    return cacheLoaded
  }

  function flushCache() {
    if (!cacheFile) return Promise.resolve()
    const body = JSON.stringify({ v: 1, sessions: knownSessions, chats: [...histCache] })
    saveChain = saveChain
      .then(() => mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 }))
      .then(() => writeFileAtomically(cacheFile, body))
      .catch(() => {})
    return saveChain
  }

  function saveCacheSoon() {
    if (!cacheFile || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flushCache()
    }, 1500)
    saveTimer.unref?.()
  }

  function clearCache() {
    cacheEpoch += 1
    cacheLoaded = Promise.resolve()
    histCache.clear()
    knownSessions = []
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    return flushCache()
  }

  // A new chat list: forget chats that are gone (deleted, or another account).
  function noteSessions(list) {
    if (!Array.isArray(list) || !list.length) return
    knownSessions = list
    const ids = new Set(list.map((s) => s.sessionId))
    for (const id of [...histCache.keys()]) if (!ids.has(id)) histCache.delete(id)
    trimHistCache()
    saveCacheSoon()
  }

  function putCache(id, raw, updatedAt, fetchedAt = Date.now()) {
    if (!id || !Array.isArray(raw) || !raw.length) return
    const prev = histCache.get(id)
    if (prev && prev.fetchedAt > fetchedAt) return
    histCache.set(id, { raw, updatedAt: Number(updatedAt) || 0, fetchedAt })
    trimHistCache()
    saveCacheSoon()
  }

  const sessionOf = (sessionId, isPrimary) => knownSessions.find((s) => (sessionId ? s.sessionId === sessionId : isPrimary && s.isPrimary)) || null

  // Fresh: fetched for the chat's latest update, and late enough after it
  // that a reply still being written then is not mistaken for the final one.
  function isFresh(c, sess) {
    return Boolean(c && sess && c.updatedAt >= sess.updatedAt && c.fetchedAt >= sess.updatedAt + 8000)
  }

  function viewOf(raw, { tail, afterId, domMedia } = {}) {
    let list = raw || []
    if (afterId) {
      const i = list.findIndex((m) => String(m?.id || '') === afterId)
      if (i >= 0) list = list.slice(i + 1)
    }
    if (tail) list = list.slice(-tail)
    return list.map((m) => normalizeMessage(m, domMedia || {})).filter(Boolean)
  }

  // Several chats in one evaluate through muse.ai's read-only chat.history
  // request: no navigation, and nothing gets marked as read.
  function historyFetchScript(targets, limit) {
    return `(async () => {
      ${PAGE_LIB}
      ${PAGE_GATEWAY_SOURCE}
      if (location.origin !== ${JSON.stringify(MUSE_ORIGIN_EXACT)}) return { ok: false, error: 'WRONG_ORIGIN' };
      let send = findSendRequest();
      for (let i = 0; i < 30 && !send; i++) { await new Promise((r) => setTimeout(r, 100)); send = findSendRequest(); }
      if (!send) return { ok: false, error: 'NO_GATEWAY' };
      const queue = ${JSON.stringify(targets)};
      const results = [];
      const one = async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          try {
            const params = { limit: ${Number(limit) || 40}, transcript_mode: 'messages' };
            if (!t.isPrimary) params.session_id = t.sessionId;
            const r = await Promise.race([send('chat.history', params), new Promise((_, j) => setTimeout(() => j(new Error('TIMEOUT')), 10000))]);
            if (!r || !Array.isArray(r.chat_events)) throw new Error('BAD_RESPONSE');
            const raw = H.fromEvents(r.chat_events).map(H.strip).filter(Boolean);
            results.push({ sessionId: t.sessionId, ok: true, raw, domMedia: H.domMedia(raw.filter(H.hasMedia).map((m) => String(m.id))) });
          } catch (e) {
            results.push({ sessionId: t.sessionId, ok: false, error: String((e && e.message) || e) });
          }
        }
      };
      await Promise.all([one(), one()]);
      return { ok: true, results };
    })()`
  }

  async function fetchHistories(runner, targets, limit = 40) {
    const epoch = cacheEpoch
    const startedAt = Date.now()
    const res = await evalWith(runner, historyFetchScript(targets, limit), 10000 * Math.ceil(targets.length / 2) + 8000)
    if (!res.ok || !res.data?.ok || !Array.isArray(res.data.results)) return new Map()
    const out = new Map()
    for (const r of res.data.results) {
      if (!r.ok) continue
      out.set(r.sessionId, r)
      const t = targets.find((x) => x.sessionId === r.sessionId)
      if (epoch === cacheEpoch) putCache(r.sessionId, r.raw, t?.updatedAt, startedAt)
    }
    return out
  }

  // Keeps every recent chat ready to open. Only chats that changed since they
  // were last fetched are asked for.
  let prefetching = null
  function prefetch(max = 20) {
    if (prefetching) return prefetching
    prefetching = (async () => {
      await loadCache()
      if (activeEngine === 'none') return 0
      const now = Date.now()
      const todo = knownSessions
        .slice(0, max)
        .filter((s) => {
          const c = histCache.get(s.sessionId)
          return !isFresh(c, s) && !(c && now - c.fetchedAt < 20000)
        })
        .map((s) => ({ sessionId: s.sessionId, isPrimary: s.isPrimary, updatedAt: s.updatedAt }))
      const runner = activeEngine === 'headless' ? headlessBrowser : chromeBrowser
      let n = 0
      for (let i = 0; i < todo.length; i += 4) n += (await fetchHistories(runner, todo.slice(i, i + 4))).size
      return n
    })()
      .catch(() => 0)
      .finally(() => {
        prefetching = null
      })
    return prefetching
  }

  const highQueue = []
  const normalQueue = []
  let queueBusy = false
  let focusTarget = null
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
    clearCache() // signed out: never show the previous account's chats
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
        // muse.ai keeps "New side chat" inside the side-chats panel, which
        // only mounts once the chat switcher is opened.
        ${findNewChatButton.toString()}
        const findCompose = () => findNewChatButton(document);
        let btn = findCompose();
        let openedPanel = false;
        if (!btn) {
          const trig = document.querySelector('[data-testid="hatch-chat-switcher-trigger"]');
          if (trig) { trig.click(); openedPanel = true; }
          for (let i = 0; i < 16 && !btn; i++) { await new Promise((r) => setTimeout(r, 200)); btn = findCompose(); }
        }
        if (btn) btn.click();
        return { clicked: Boolean(btn), openedPanel, fromPath, knownIds };
      })()`)
      await sleep(500)
      const knownIds = Array.isArray(res.data?.knownIds) ? res.data.knownIds.map(String) : []
      const fromPath = String(res.data?.fromPath || '')
      const m = fromPath.match(/^\/thread\/([^/]+)/)
      if (m && !knownIds.includes(m[1])) knownIds.push(m[1])
      return { clicked: Boolean(res.data?.clicked), fromPath, knownIds }
    }
    const desiredPath = isPrimary ? '/' : `/thread/${sessionId}`
    const navRes = await evalWith(runner, `(async () => {
      ${PAGE_DOM_SOURCE}
      const target = ${JSON.stringify(desiredPath)};
      if (location.pathname === target) return { already: true };
      const link = [...document.querySelectorAll('a[href]')].find((el) => el.getAttribute('href') === target);
      if (link) { link.click(); return { clicked: true }; }
      // Side-chat rows carry their session in React props, rather than href.
      const row = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].find((el) => {
        const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
        let f = key ? el[key] : null;
        for (let i = 0; f && i < 8; i++, f = f.return) {
          const p = f.memoizedProps || {};
          const candidates = [p, p.session, p.thread, p.chat];
          if (candidates.some((v) => v && String(v.session_id || v.sessionId || v.id || '') === ${JSON.stringify(sessionId || '')})) return true;
        }
        return false;
      });
      if (row && target !== '/') { row.click(); return { clicked: true }; }
      // muse.ai's own router switches chats without reloading the page.
      const router = location.origin === ${JSON.stringify(MUSE_ORIGIN_EXACT)} && window.next && window.next.router;
      if (router && typeof router.push === 'function') {
        try {
          router.push(target);
          for (let i = 0; i < 60 && location.pathname !== target; i++) await new Promise((r) => setTimeout(r, 50));
          if (location.pathname === target) { await new Promise((r) => setTimeout(r, 150)); return { already: true, pushed: true }; }
        } catch (e) {}
      }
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

    const statRes = await evalWith(runner, `(async () => {
      ${PAGE_GATEWAY_SOURCE}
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
        ${PAGE_GATEWAY_SOURCE}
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
          : Boolean(threadOf()) && !knownIds.has(threadOf());
      let ta = null;
      for (let i = 0; i < 24 && !(ta && pathOk()); i++) {
        ta = pathOk() ? H.composer() : null;
        if (!ta) await new Promise((r) => setTimeout(r, 250));
      }
      if (!pathOk()) return { ok: false, error: 'WRONG_PATH', url: location.href, path: location.pathname };
      if (!ta) return { ok: false, error: 'NO_TEXTAREA', url: location.href, path: location.pathname, lang: String(document.documentElement.lang || navigator.language || ''), isLoggedIn: H.isLoggedIn() };
      const { transcript } = await H.load(targetId || threadOf(), wantPrimary, false, true);
      const ids = transcript && Array.isArray(transcript.messageIds) ? transcript.messageIds : [];
      if (${JSON.stringify(knownIds !== null)} && (!threadOf() || knownIds.has(threadOf()))) return { ok: false, error: 'NEW_CHAT_NOT_READY' };
      if (${JSON.stringify(knownIds !== null)} && ids.length) return { ok: false, error: 'NEW_CHAT_NOT_EMPTY' };
      const beforeIds = ids.map(String);
      const beforeUserIds = ids.filter((id) => transcript.messagesById[id]?.role === 'user').map(String);
      const beforeAssistantIds = [];
      for (const id of ids) { const m = transcript.messagesById && transcript.messagesById[id]; if (m && m.role !== 'user') beforeAssistantIds.push(String(m.id || m.messageId || id)); }
      const fingerprint = (id) => { const m = transcript?.messagesById?.[id]; return m ? String(m.content || m.text || '') : ''; };
      const baseline = { userCount: beforeUserIds.length, assistantCount: beforeAssistantIds.length, lastUserId: beforeUserIds.at(-1) || '', lastAssistantId: beforeAssistantIds.at(-1) || '', lastUserFingerprint: fingerprint(beforeUserIds.at(-1)), lastAssistantFingerprint: fingerprint(ids.at(-1)) };
      const beforeDomIds = [...document.querySelectorAll('[data-message-id]')].map((el) => el.getAttribute('data-message-id'));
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
      return { ok: true, method, url: location.href, beforeAssistantIds, beforeLastDomId, beforeIds, beforeUserIds, beforeDomIds, baseline };
    })()`
  }

  // Waits inside the page for the new assistant message to finish. Returns
  // after `segmentMs` at the latest so the caller can report progress and
  // keep CDP timeouts short; the caller loops until done.
  function waitReplyScript({ beforeIds, beforeUserIds, beforeDomIds, sentText, beforeAssistantIds, beforeLastDomId, targetId, wantPrimary, lastText, stableTicks, segmentMs, pollMs, stableNeeded }) {
    return `(async () => {
      ${PAGE_LIB}
      const before = new Set(${JSON.stringify(beforeAssistantIds || [])});
      const beforeLastDomId = ${JSON.stringify(beforeLastDomId || '')};
      const deadline = Date.now() + ${Number(segmentMs)};
      const pollMs = ${Number(pollMs)};
      let last = ${JSON.stringify(lastText || '')};
      let stable = ${Number(stableTicks || 0)};
      for (;;) {
        const m = location.pathname.match(/^\\/thread\\/([^/]+)/);
        const requestedId = ${JSON.stringify(targetId || '')};
        const targetId = requestedId || (m ? m[1] : '');
        const wantPrimary = ${JSON.stringify(Boolean(wantPrimary))};
        if ((requestedId && (!m || m[1] !== requestedId) && !wantPrimary) || (wantPrimary && m)) return { error: 'PAGE_CHANGED' };
        const { transcript } = await H.load(targetId, wantPrimary, false, true);
        const ids = transcript && Array.isArray(transcript.messageIds) ? transcript.messageIds : [];
        const raw = ids.map((id) => transcript.messagesById[id]).filter(Boolean);
        const oldIds = new Set(${JSON.stringify(beforeIds || [])});
        const oldUsers = new Set(${JSON.stringify(beforeUserIds || [])});
        const sentText = ${JSON.stringify(sentText || '')};
        const userIndex = raw.findIndex((x, i) => x.role === 'user' && !oldIds.has(String(ids[i])) && !oldUsers.has(String(ids[i])) && String(x.content || x.text || '').trim() === sentText);
        const newA = userIndex < 0 ? null : raw.slice(userIndex + 1).find((x) => x.role === 'assistant' && !before.has(String(x.id || x.messageId || '')));
        let text = newA ? String(newA.content || newA.text || '') : '';
        // DOM fallback must be after this exact new user turn, never any old
        // assistant other than the last one. Some caches lag behind the UI.
        if (!text && !newA) {
          const oldDom = new Set(${JSON.stringify(beforeDomIds || [])});
          const els = [...document.querySelectorAll('[data-message-id]')];
          const ui = els.findIndex((el) => { const id = el.getAttribute('data-message-id') || ''; return id.startsWith('user-msg-') && !oldDom.has(id) && String(el.innerText || '').trim() === sentText; });
          const domA = ui < 0 ? null : els.slice(ui + 1).find((el) => { const id = el.getAttribute('data-message-id') || ''; return id.startsWith('assistant-msg-') && !oldDom.has(id); });
          if (domA) text = String(domA.innerText || '').trim();
        }
        const hasCard = Boolean(newA && ((Array.isArray(newA.presentations) && newA.presentations.length) || (Array.isArray(newA.widgets) && newA.widgets.length)));
        const streaming = Boolean(newA && (newA.isTextStreaming || newA.generationStatus === 'streaming' || newA.generationStatus === 'running')) || H.hasStop();
        if (streaming) stable = 0;
        if (text && text !== last) { last = text; stable = 0; }
        else if ((text || hasCard) && !streaming) {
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
        const sessions = formatSessions(snap.data?.sessions)
        noteSessions(sessions)
        return { connected: true, needsLogin: false, enginePref, activeEngine, error: null, sessions }
      })
    },

    // What can be shown right now, without touching the browser.
    async peek({ sessionId } = {}) {
      await loadCache()
      const sess = knownSessions.find((s) => s.sessionId === sessionId) || knownSessions.find((s) => s.isPrimary) || knownSessions[0] || null
      const c = sess && histCache.get(sess.sessionId)
      return { sessions: knownSessions, sessionId: sess?.sessionId || null, messages: c ? viewOf(c.raw, { tail: 60 }) : [] }
    },

    prefetch,
    clearCache,

    // Brings the page to a chat in the background, so it receives live
    // updates and its images load. Only the latest request counts.
    focusSession({ sessionId, isPrimary }) {
      const mine = (focusTarget = { sessionId, isPrimary: Boolean(isPrimary) })
      return enqueue(async () => {
        if (focusTarget !== mine || activeEngine === 'none') return
        await navigateToSession(await getActiveRunner(), { ...mine, newChat: false })
      }).catch(() => {})
    },

    // Order: memory (no browser at all) -> the page's own cache -> muse.ai's
    // chat.history request -> opening the chat in the page (old, slow way).
    // allowStale: an outdated copy is returned at once, flagged `stale`.
    async readHistory({ sessionId, isPrimary, forceLive, limit, afterId, allowStale }) {
      const tail = Math.max(1, Math.min(200, Number(limit) || 60))
      const view = { tail, afterId: afterId ? String(afterId) : '' }
      await loadCache()
      const done = (messages, source, extra = {}) => ({ sessionId, isPrimary: Boolean(isPrimary), messages, source, token: null, ...extra })
      const known = sessionOf(sessionId, isPrimary)
      const id = sessionId || known?.sessionId || ''
      const cached = id ? histCache.get(id) : null
      if (cached && !forceLive && allowStale) {
        return done(viewOf(cached.raw, view), 'memory', { stale: !isFresh(cached, known) })
      }

      const readPage = async () => {
        const runner = await getActiveRunner()
        const snap = await evalWith(runner, snapshotScript(sessionId, isPrimary, view), 15000)
        if (!snap.ok) throw new Error(snap.error || 'Muse 引擎不可用')
        const updatedAt = Number(snap.data?.sessionUpdatedAt || 0)
        const stale = updatedAt > 0 && updatedAt > Number(snap.data?.transcriptCachedAtMs || 0) + 1500
        if (!forceLive && snap.data?.hasTranscript && !stale) {
          return done(viewOf(snap.data.rawMessages, { domMedia: snap.data.domMedia }), 'cache', { token: snap.data.token || null })
        }
        const target = { sessionId: id, isPrimary: Boolean(isPrimary), updatedAt }
        const got = (await fetchHistories(runner, [target], Math.max(40, Math.min(60, tail)))).get(id)
        return got ? done(viewOf(got.raw, { ...view, domMedia: got.domMedia }), 'live') : null
      }
      // Reads do not move the page, so they need not wait for a reply in
      // progress. Only choosing an engine has to go through the queue.
      const res = await (activeEngine === 'none' && enginePref === 'auto' ? enqueue(readPage, true) : readPage())
      if (res) return res

      return enqueue(async () => {
        const runner = await getActiveRunner()
        await navigateToSession(runner, { sessionId, isPrimary, newChat: false })
        let snap
        for (let i = 0; i < 25; i++) {
          snap = await evalWith(runner, snapshotScript(sessionId, isPrimary, view), 15000)
          const upToDate = Number(snap.data?.transcriptCachedAtMs || 0) >= Number(snap.data?.sessionUpdatedAt || 0) - 500
          if (snap.ok && snap.data?.hasTranscript && snap.data.rawMessages?.length && upToDate) break
          await sleep(150)
        }
        return done(viewOf(snap?.data?.rawMessages, { domMedia: snap?.data?.domMedia }), 'live', { token: snap?.data?.token || null })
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
        noteSessions(sessions)
        const matchingSession = sessions.find((s) => (targetId ? s.sessionId === targetId : wantPrimary && s.isPrimary))
        const desiredPath = wantPrimary ? '/' : (targetId ? `/thread/${targetId}` : '')
        const activePath = String(snap.data?.activePath || '')
        const transcriptCachedAtMs = Number(snap.data?.transcriptCachedAtMs || 0)
        // The page's cache only follows the chat it has open; ours may be newer.
        const own = matchingSession ? histCache.get(matchingSession.sessionId) : null
        const useOwn = Boolean(own && own.fetchedAt > transcriptCachedAtMs)
        const raw = useOwn ? own.raw : snap.data?.rawMessages || []
        if (!useOwn && matchingSession && raw.length && tail >= 40) {
          putCache(matchingSession.sessionId, raw, Math.min(matchingSession.updatedAt, transcriptCachedAtMs), transcriptCachedAtMs)
        }
        const messages = viewOf(raw, { tail, domMedia: snap.data?.domMedia })
        const transcriptStale = Boolean(
          matchingSession && !(useOwn && isFresh(own, matchingSession)) &&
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
              beforeIds: sendRes.data.beforeIds,
              beforeUserIds: sendRes.data.beforeUserIds,
              beforeDomIds: sendRes.data.beforeDomIds,
              sentText: cleanInput,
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
          if (w.data.error) return { ok: false, sessionId: activeSessionId, reply: null, messages: [], error: w.data.error };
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

        // The final message knows its cards: show options / file names
        // instead of the bare "[Muse 交互卡片]" marker.
        let finalNorm = null
        if (finalMessage) {
          finalNorm = normalizeMessage(finalMessage, {})
          if (finalNorm?.content) latestText = finalNorm.content
        }
        let messages = []
        if (includeMessages !== false) {
          const finalSnap = await evalWith(runner, snapshotScript(activeSessionId || '', activePrimary, { tail: 60 }), 15000)
          const finalDomMedia = finalSnap.data?.domMedia || {}
          messages = (finalSnap.data?.rawMessages || []).map((m) => normalizeMessage(m, finalDomMedia)).filter(Boolean)
        } else if (finalNorm) {
          messages = [finalNorm]
        }
        // What we hold for this chat is outdated now.
        const held = activeSessionId && histCache.get(activeSessionId)
        if (held) held.updatedAt = 0
        const out = {
          ok: Boolean(done && (latestText || finalNorm?.attachments?.length)),
          sessionId: activeSessionId,
          reply: done ? latestText || null : null,
          messages,
        }
        if (!out.ok) out.error = '等待 Muse 回复超时：未验证到本次新用户消息及完整新回复，请检查目标会话后重试'
        return out
      })
    },

    async startLogin(opts) {
      return enqueue(async () => {
        try {
          await headlessBrowser.startLogin({
            onLoggedIn() {
              clearCache() // possibly another account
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
