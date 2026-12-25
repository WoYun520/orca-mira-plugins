// DOM helpers that run inside the muse.ai page. Each one takes the document
// (or a list of elements) as an argument and touches nothing else, so the same
// source is embedded into the page scripts with Function.prototype.toString()
// and unit-tested in Node against a fake DOM. Keep them self-contained: no
// imports, no closures over module scope, no backticks or ${} (they end up
// inside template strings).
//
// muse.ai follows the browser's UI language. Everything here matches the
// English and the Chinese wording, and falls back to structure (the one
// usable composer textarea of a signed-in page) where wording is not known.

// A textarea someone could type into: enabled, writable and rendered.
export function isUsableTextarea(t) {
  if (!t || t.disabled || t.readOnly) return false
  if (typeof t.getClientRects === 'function' && t.getClientRects().length === 0) return false
  const view = t.ownerDocument && t.ownerDocument.defaultView
  if (view && typeof view.getComputedStyle === 'function') {
    const cs = view.getComputedStyle(t)
    if (cs && (cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.display === 'none')) return false
  }
  return true
}

// The chat composer's own container: the nearest ancestor (up to four levels)
// that holds an attach / voice control, as muse.ai's composer does from the
// start (the send button appears there once text is typed). Null when that
// container would also hold another textarea or a <form>, or none is found:
// a feedback box with only a "send feedback" button is not a composer.
export function composerRoot(t) {
  let el = t.parentElement
  for (let i = 0; el && i < 4; i++, el = el.parentElement) {
    if (el.querySelectorAll('textarea').length > 1 || el.querySelectorAll('form').length > 0) return null
    const controls = Array.from(el.querySelectorAll('button')).some(function (b) {
      const label = String((b.getAttribute && b.getAttribute('aria-label')) || '')
      return /attach|dictate|voice|mic|附加|附件|语音|麦克风/i.test(label)
    })
    if (controls) return el
  }
  return null
}

export function looksLikeComposer(t) {
  return Boolean(composerRoot(t))
}

// The message box. Known English / Chinese labels first (usable ones only);
// otherwise, once the signed-in rail is on the page, the only usable textarea
// that sits in a composer. Anything less certain is null (NO_TEXTAREA).
export function findComposer(doc) {
  const known = Array.from(
    doc.querySelectorAll('textarea[placeholder="Message"], textarea[aria-label="Message"], textarea[placeholder="消息"], textarea[aria-label="消息"]')
  ).filter(isUsableTextarea)
  if (known.length) return known[0]
  if (!doc.querySelector('[data-testid="hatch-dock-rail"]')) return null
  const usable = Array.from(doc.querySelectorAll('textarea')).filter(isUsableTextarea)
  return usable.length === 1 && looksLikeComposer(usable[0]) ? usable[0] : null
}

// True once muse.ai shows its signed-in UI.
export function isLoggedInDom(doc) {
  return Boolean(doc.querySelector('[data-testid="hatch-dock-rail"], [data-testid="hatch-thread-row"]') || findComposer(doc))
}

// The "stop generating" button, in either language.
export function hasStopDom(doc) {
  return Boolean(
    doc.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-testid*="stop" i]')
  )
}

// Buttons next to the message box that must never be taken for "send".
export function isNonSendButton(b) {
  const label = String((b.getAttribute && b.getAttribute('aria-label')) || '')
  return /attach|dictate|voice|mic|upload|feedback|resend|附加|附件|语音|麦克风|上传|反馈|重新发送|重发/i.test(label)
}

// The send button among `buttons`, or null. Only an enabled button labelled
// send / 发送, or (with allowSubmit, i.e. inside the composer's own form) an
// enabled submit button that is not attach / voice. There is deliberately no
// "last button" guess: the caller presses Enter instead.
export function pickSendButton(buttons, allowSubmit) {
  const list = Array.from(buttons || []).filter(function (b) {
    return b && !b.disabled
  })
  const byLabel = list.find(function (b) {
    const label = String((b.getAttribute && b.getAttribute('aria-label')) || '')
    return /send|发送/i.test(label) && !isNonSendButton(b)
  })
  if (byLabel || allowSubmit === false) return byLabel || null
  const submit = list.find(function (b) {
    return b.getAttribute && b.getAttribute('type') === 'submit' && !isNonSendButton(b)
  })
  return submit || null
}

// The send button of the message box. Inside a <form>, only that form's
// buttons (a labelled send or its submit button). Without one, only a button
// labelled send / 发送 inside the composer's own container (composerRoot);
// anything else is null and the caller presses Enter.
export function findSendButton(ta) {
  const form = ta.closest ? ta.closest('form') : null
  if (form) return pickSendButton(form.querySelectorAll('button'), true)
  const root = composerRoot(ta)
  return root ? pickSendButton(root.querySelectorAll('button'), false) : null
}

// The sidebar row of the main chat, by its English or Chinese name.
export function isMainChatLabel(text) {
  return /^(main chat|主聊天)$/i.test(String(text || '').trim())
}

// Prefer stable semantics; a section disclosure labelled only “旁聊” is not
// a create action. Its neighbouring labelled plus button is.
export function findNewChatButton(doc) {
  const direct = doc.querySelector('[data-testid="hatch-chat-compose"], button[data-action="new-chat"], button[data-action="new-side-chat"]')
  if (direct && !direct.disabled) return direct
  const label = /^(?:new (?:side )?(?:chat|conversation)|side chat|旁聊\s*\+?|新旁聊|新建(?:侧边)?对话|新对话|新聊天)$/i
  return Array.from(doc.querySelectorAll('button')).find(function (b) {
    if (b.disabled || b.getAttribute('aria-expanded') !== null) return false
    return [b.getAttribute('aria-label'), b.getAttribute('title'), b.innerText].some(function (v) { return label.test(String(v || '').trim()) })
  }) || null
}

// Source of all helpers above, for embedding into an in-page script.
export const PAGE_DOM_SOURCE = [isUsableTextarea, composerRoot, looksLikeComposer, findComposer, isLoggedInDom, hasStopDom, isNonSendButton, pickSendButton, findSendButton, isMainChatLabel]
  .map(function (fn) {
    return fn.toString()
  })
  .join('\n')

// Host side (not embedded): is `url` on exactly the muse.ai origin? A prefix
// test would also accept https://muse.ai.example.com.
export function isOriginUrl(url, origin) {
  try {
    return new URL(String(url)).origin === new URL(String(origin)).origin
  } catch {
    return false
  }
}
