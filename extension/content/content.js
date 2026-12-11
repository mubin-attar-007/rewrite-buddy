/* Rewrite Buddy content script.
 * Runs in every frame. Owns: selection capture, the panel UI, text replacement,
 * and the Chrome built-in AI provider (which cannot run in a service worker).
 */
(() => {
  if (window.__rewriteBuddy) return;
  window.__rewriteBuddy = true;

  const Z = 2147483647;
  const MAX_CHARS = 8000;

  const EDITABLE_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', '']);

  let cfg = null;      // bootstrap payload from the service worker
  let ui = null;       // { host, root, els }
  let target = null;   // capture result
  let port = null;     // active stream port
  let result = '';     // latest result text
  let busy = false;
  let currentAction = 'fix';

  /* ------------------------------ messaging ------------------------------- */

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError;
          resolve(r || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  /* --------------------------- selection capture -------------------------- */

  function editableHost(node) {
    let el = node && node.nodeType === 1 ? node : node?.parentElement;
    while (el) {
      if (el.isContentEditable) {
        let host = el;
        while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
        return host;
      }
      el = el.parentElement;
    }
    return null;
  }

  function isTextField(el) {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') return EDITABLE_INPUT_TYPES.has((el.type || '').toLowerCase());
    return false;
  }

  function capture() {
    const active = document.activeElement;

    if (isTextField(active)) {
      const { selectionStart: s, selectionEnd: e, value } = active;
      if (s != null && e != null && e > s) {
        return { kind: 'field', el: active, start: s, end: e, text: value.slice(s, e) };
      }
      if (value && value.trim()) {
        return { kind: 'field', el: active, start: 0, end: value.length, text: value };
      }
    }

    const sel = window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const text = sel.toString();
      if (text.trim()) {
        const range = sel.getRangeAt(0);
        const host = editableHost(range.commonAncestorContainer);
        return host
          ? { kind: 'rich', el: host, range: range.cloneRange(), text }
          : { kind: 'readonly', range: range.cloneRange(), text };
      }
    }

    const host = editableHost(active);
    if (host) {
      const text = host.innerText;
      if (text && text.trim()) {
        const range = document.createRange();
        range.selectNodeContents(host);
        return { kind: 'rich', el: host, range, text };
      }
    }

    return null;
  }

  /* ---------------------------- text replacement -------------------------- */
  /* execCommand('insertText') is deprecated but it is the only path that keeps
   * the native undo stack and fires the events React/Vue/Slate listen for.
   * Every modern writing extension still relies on it. Manual fallbacks below. */

  function replaceField(t, text) {
    const el = t.el;
    el.focus();
    try {
      el.setSelectionRange(t.start, t.end);
    } catch {
      /* some inputs refuse setSelectionRange */
    }

    const before = el.value;
    try {
      if (document.execCommand('insertText', false, text) && el.value !== before) return true;
    } catch {
      /* fall through */
    }

    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const next = before.slice(0, t.start) + text + before.slice(t.end);
    if (setter) setter.call(el, next);
    else el.value = next;

    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));

    const caret = t.start + text.length;
    try {
      el.setSelectionRange(caret, caret);
    } catch {
      /* ignore */
    }
    return el.value === next;
  }

  function replaceRich(t, text) {
    t.el.focus();
    const sel = window.getSelection();
    try {
      sel.removeAllRanges();
      sel.addRange(t.range);
    } catch {
      return false;
    }

    try {
      if (document.execCommand('insertText', false, text)) return true;
    } catch {
      /* fall through */
    }

    try {
      t.range.deleteContents();
      const lines = text.split('\n');
      const frag = document.createDocumentFragment();
      lines.forEach((line, i) => {
        if (i) frag.appendChild(document.createElement('br'));
        frag.appendChild(document.createTextNode(line));
      });
      t.range.insertNode(frag);
      t.el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      return true;
    } catch {
      return false;
    }
  }

  function applyReplacement(text) {
    if (!target) return false;
    if (target.kind === 'field') return replaceField(target, text);
    if (target.kind === 'rich') return replaceRich(target, text);
    return false;
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  /* -------------------------------- panel UI ------------------------------ */

  const CSS = `
*, *::before, *::after { box-sizing: border-box; }
.card {
  position: fixed;
  width: 392px;
  max-width: calc(100vw - 24px);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  color: #1a1a1a;
  background: #ffffff;
  border: 1px solid rgba(0,0,0,.12);
  border-radius: 12px;
  box-shadow: 0 1px 2px rgba(0,0,0,.08), 0 12px 32px -8px rgba(0,0,0,.28);
  overflow: hidden;
  animation: pop .12s ease-out;
}
@keyframes pop { from { opacity: 0; transform: translateY(-4px) } to { opacity: 1; transform: none } }

.head { display: flex; align-items: center; gap: 8px; padding: 9px 10px 9px 12px; border-bottom: 1px solid rgba(0,0,0,.07); }
.title { font-size: 12px; font-weight: 600; letter-spacing: .01em; }
.badge { font-size: 10px; font-weight: 500; padding: 2px 6px; border-radius: 999px; background: rgba(0,0,0,.06); color: #555; text-transform: lowercase; }
.spacer { flex: 1 }
.x { all: unset; cursor: pointer; width: 22px; height: 22px; display: grid; place-items: center; border-radius: 6px; color: #666; font-size: 15px; line-height: 1; }
.x:hover { background: rgba(0,0,0,.07); color: #000; }

.chips { display: flex; flex-wrap: wrap; gap: 5px; padding: 10px 12px 0; }
.chip {
  all: unset; cursor: pointer; font: inherit; font-size: 12px; font-weight: 500;
  padding: 4px 9px; border-radius: 7px; border: 1px solid rgba(0,0,0,.12);
  background: #fff; color: #333; transition: background .1s, border-color .1s;
}
.chip:hover { background: rgba(0,0,0,.04) }
.chip[aria-pressed="true"] { background: #1a1a1a; border-color: #1a1a1a; color: #fff; }
.chip:disabled { opacity: .45; cursor: default; }

.custom { padding: 8px 12px 0; }
.custom input {
  all: unset; font: inherit; font-size: 12px; width: 100%; padding: 6px 9px;
  border: 1px solid rgba(0,0,0,.16); border-radius: 7px; background: #fff; color: #1a1a1a;
}
.custom input:focus { border-color: #1a1a1a; }
.custom[hidden] { display: none }

.body { padding: 10px 12px 12px; }
.label { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: #8a8a8a; margin-bottom: 4px; }
.orig {
  max-height: 68px; overflow-y: auto; white-space: pre-wrap; word-break: break-word;
  font-size: 12px; color: #767676; padding: 7px 9px; border-radius: 7px; background: rgba(0,0,0,.035);
}
.out {
  margin-top: 10px; min-height: 58px; max-height: 240px; overflow-y: auto;
  white-space: pre-wrap; word-break: break-word; padding: 8px 9px;
  border: 1px solid rgba(0,0,0,.1); border-radius: 7px; background: #fff; user-select: text;
}
.out.err { color: #b4232a; border-color: rgba(180,35,42,.3); background: rgba(180,35,42,.05); }
.out .ph { color: #9a9a9a; }
.cursor { display: inline-block; width: 6px; height: 14px; vertical-align: -2px; background: #1a1a1a; animation: blink 1s steps(2) infinite; }
@keyframes blink { 50% { opacity: 0 } }

.foot { display: flex; align-items: center; gap: 6px; padding: 0 12px 12px; }
.btn {
  all: unset; cursor: pointer; font: inherit; font-size: 12px; font-weight: 600;
  padding: 6px 12px; border-radius: 7px; border: 1px solid rgba(0,0,0,.14); background: #fff; color: #222;
}
.btn:hover:not(:disabled) { background: rgba(0,0,0,.05) }
.btn.primary { background: #1a1a1a; border-color: #1a1a1a; color: #fff; }
.btn.primary:hover:not(:disabled) { background: #000 }
.btn:disabled { opacity: .4; cursor: default }
.hint { flex: 1; text-align: right; font-size: 10.5px; color: #9a9a9a; }
.hint kbd { font: inherit; font-size: 10px; padding: 1px 4px; border: 1px solid rgba(0,0,0,.18); border-bottom-width: 2px; border-radius: 4px; background: #fafafa; }
.link { all: unset; cursor: pointer; color: #2563c9; text-decoration: underline; font-size: 11.5px; }

@media (prefers-color-scheme: dark) {
  .card { color: #ededed; background: #1e1f22; border-color: rgba(255,255,255,.13); box-shadow: 0 1px 2px rgba(0,0,0,.4), 0 12px 32px -8px rgba(0,0,0,.65); }
  .head { border-color: rgba(255,255,255,.09) }
  .badge { background: rgba(255,255,255,.1); color: #b0b0b0 }
  .x { color: #a0a0a0 } .x:hover { background: rgba(255,255,255,.1); color: #fff }
  .chip { background: #292a2e; border-color: rgba(255,255,255,.14); color: #dcdcdc }
  .chip:hover { background: #32343a }
  .chip[aria-pressed="true"] { background: #ededed; border-color: #ededed; color: #16171a }
  .custom input { background: #292a2e; border-color: rgba(255,255,255,.16); color: #ededed }
  .custom input:focus { border-color: #ededed }
  .label { color: #868686 }
  .orig { background: rgba(255,255,255,.05); color: #a2a2a2 }
  .out { background: #26272b; border-color: rgba(255,255,255,.11) }
  .out.err { color: #ff8b8b; border-color: rgba(255,139,139,.3); background: rgba(255,139,139,.08) }
  .out .ph { color: #7c7c7c }
  .cursor { background: #ededed }
  .btn { background: #292a2e; border-color: rgba(255,255,255,.14); color: #e4e4e4 }
  .btn:hover:not(:disabled) { background: #32343a }
  .btn.primary { background: #ededed; border-color: #ededed; color: #16171a }
  .btn.primary:hover:not(:disabled) { background: #fff }
  .hint { color: #7c7c7c }
  .hint kbd { background: #26272b; border-color: rgba(255,255,255,.18) }
  .link { color: #7aa7f0 }
}`;

  function buildPanel() {
    const host = document.createElement('div');
    host.setAttribute('data-rewrite-buddy', '');
    host.style.cssText =
      'all:initial!important;position:fixed!important;top:0!important;left:0!important;' +
      'width:0!important;height:0!important;margin:0!important;padding:0!important;' +
      'border:0!important;z-index:' + Z + '!important;color-scheme:light dark;';

    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;

    // Built node by node rather than with innerHTML. Nothing here is
    // attacker-controlled, but a writing tool sees every page you visit, so
    // the component keeps no HTML-parsing path at all.
    const h = (tag, props = {}, children = []) => {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(props)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'el') node.dataset.el = v;
        else if (v === true) node.setAttribute(k, '');
        else if (v !== false && v != null) node.setAttribute(k, v);
      }
      for (const child of children) node.appendChild(child);
      return node;
    };

    const card = h('div', { class: 'card', role: 'dialog', 'aria-label': 'Rewrite Buddy' }, [
      h('div', { class: 'head' }, [
        h('span', { class: 'title', text: 'Rewrite Buddy' }),
        h('span', { class: 'badge', el: 'provider' }),
        h('span', { class: 'spacer' }),
        h('button', { class: 'x', el: 'close', title: 'Close (Esc)', 'aria-label': 'Close', text: '\u2715' })
      ]),
      h('div', { class: 'chips', el: 'chips' }),
      h('div', { class: 'custom', el: 'customWrap', hidden: true }, [
        h('input', { el: 'custom', type: 'text', placeholder: 'e.g. make this sound less apologetic' })
      ]),
      h('div', { class: 'body' }, [
        h('div', { class: 'label', text: 'Original' }),
        h('div', { class: 'orig', el: 'orig' }),
        h('div', { class: 'out', el: 'out' })
      ]),
      h('div', { class: 'foot' }, [
        h('button', { class: 'btn primary', el: 'replace', disabled: true, text: 'Replace' }),
        h('button', { class: 'btn', el: 'copy', disabled: true, text: 'Copy' }),
        h('button', { class: 'btn', el: 'retry', disabled: true, text: 'Retry' }),
        h('span', { class: 'hint' }, [
          h('kbd', { text: 'Esc' }), document.createTextNode(' close \u00b7 '),
          h('kbd', { text: 'Ctrl' }), document.createTextNode('+'),
          h('kbd', { text: '\u23ce' }), document.createTextNode(' replace')
        ])
      ])
    ]);

    root.append(style, card);
    (document.body || document.documentElement).appendChild(host);

    const els = {};
    card.querySelectorAll('[data-el]').forEach((n) => (els[n.dataset.el] = n));
    els.card = card;

    // Keep the page selection alive: clicking the panel must not blur the field.
    card.addEventListener('mousedown', (e) => {
      const tag = e.target.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !e.target.closest('.out')) e.preventDefault();
    });

    els.close.addEventListener('click', closePanel);
    els.replace.addEventListener('click', onReplace);
    els.copy.addEventListener('click', onCopy);
    els.retry.addEventListener('click', () => run(currentAction));
    els.custom.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        run('custom');
      }
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePanel();
      }
    });

    return { host, root, els };
  }

  /* ------------------------------ positioning ----------------------------- */

  function rectOf(obj) {
    try {
      const r = obj?.getBoundingClientRect?.();
      if (r && (r.width || r.height)) return r;
    } catch {
      /* detached range, or an engine without Range.getBoundingClientRect */
    }
    return null;
  }

  function anchorRect() {
    if (target?.kind === 'rich' || target?.kind === 'readonly') {
      const fromSaved = rectOf(target.range);
      if (fromSaved) return fromSaved;
      try {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const fromLive = rectOf(sel.getRangeAt(0));
          if (fromLive) return fromLive;
        }
      } catch {
        /* selection gone */
      }
    }
    const fromEl = rectOf(target?.el);
    if (fromEl) return fromEl;

    const w = window.innerWidth, h = window.innerHeight;
    return { left: w / 2, right: w / 2, top: h / 2, bottom: h / 2, width: 0, height: 0 };
  }

  function place() {
    if (!ui) return;
    const card = ui.els.card;
    const r = anchorRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const cw = card.offsetWidth || 392;
    const ch = card.offsetHeight || 220;
    const gap = 8;

    let top = r.bottom + gap;
    if (top + ch > vh - gap) {
      const above = r.top - gap - ch;
      top = above >= gap ? above : Math.max(gap, vh - ch - gap);
    }

    let left = r.left;
    if (left + cw > vw - gap) left = vw - cw - gap;
    if (left < gap) left = gap;

    card.style.top = Math.round(top) + 'px';
    card.style.left = Math.round(left) + 'px';
  }

  let placing = false;
  function schedulePlace() {
    if (placing || !ui) return;
    placing = true;
    requestAnimationFrame(() => {
      placing = false;
      place();
    });
  }

  /* -------------------------------- streaming ------------------------------ */

  function streamRemote(actionId, text, custom, onChunk) {
    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        port = chrome.runtime.connect({ name: 'rewrite-buddy:stream' });
      } catch {
        reject(new Error('Extension background is not reachable. Reload the page and try again.'));
        return;
      }

      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        try {
          port?.disconnect();
        } catch {
          /* ignore */
        }
        port = null;
        fn(arg);
      };

      port.onMessage.addListener((m) => {
        if (m?.type === 'chunk') onChunk(m.text);
        else if (m?.type === 'done') finish(resolve, m.text);
        else if (m?.type === 'error') finish(reject, new Error(m.message));
      });
      port.onDisconnect.addListener(() => {
        finish(reject, new Error('The background worker stopped. Try again.'));
      });

      port.postMessage({ type: 'start', actionId, text, customInstruction: custom });
    });
  }

  const BUILTIN_MISSING =
    "Chrome's built-in AI isn't available in this browser. It needs a recent desktop " +
    'Chrome with the on-device model downloaded. Switch to OpenRouter or Ollama in settings.';

  async function streamBuiltin(actionId, text, custom, onChunk) {
    const api = self.LanguageModel || self.ai?.languageModel || self.ai?.assistant;
    if (!api) throw new Error(BUILTIN_MISSING);

    const built = await send({ type: 'rewrite-buddy:build-prompt', actionId, text, customInstruction: custom });
    if (!built?.ok) throw new Error('Could not build the prompt.');

    let avail = 'available';
    try {
      if (typeof api.availability === 'function') avail = await api.availability();
      else if (typeof api.capabilities === 'function') avail = (await api.capabilities())?.available ?? 'available';
    } catch {
      /* treat as available and let create() fail with a real message */
    }
    if (avail === 'unavailable' || avail === 'no') {
      throw new Error(
        "Chrome's built-in model is unavailable on this device. It needs more than 4 GB of VRAM, " +
          'or 16 GB of RAM and 4+ CPU cores. Switch provider in settings.'
      );
    }
    if (avail === 'downloading' || avail === 'after-download') {
      throw new Error("Chrome is still downloading the on-device model. Try again in a few minutes.");
    }

    // The session API has changed shape more than once; try newest first.
    let session = null;
    let prompt = built.user;
    const shapes = [
      () => api.create({ initialPrompts: [{ role: 'system', content: built.system }] }),
      () => api.create({ systemPrompt: built.system }),
      () => api.create()
    ];
    for (let i = 0; i < shapes.length; i++) {
      try {
        session = await shapes[i]();
        if (i === shapes.length - 1) prompt = built.system + '\n\n' + built.user;
        break;
      } catch (e) {
        if (i === shapes.length - 1) throw new Error("Could not start Chrome's built-in model: " + e.message);
      }
    }

    let acc = '';
    try {
      if (typeof session.promptStreaming === 'function') {
        const stream = session.promptStreaming(prompt);
        const reader = stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const s = String(value ?? '');
          // Older builds emit the full text so far; newer ones emit deltas.
          let delta;
          if (s.length >= acc.length && s.startsWith(acc)) {
            delta = s.slice(acc.length);
            acc = s;
          } else {
            delta = s;
            acc += s;
          }
          if (delta) onChunk(delta);
        }
      } else {
        acc = String(await session.prompt(prompt));
        onChunk(acc);
      }
    } finally {
      try {
        session.destroy?.();
      } catch {
        /* ignore */
      }
    }

    if (!acc.trim()) throw new Error('The on-device model returned nothing. Try again or switch provider.');
    const cleaned = await send({ type: 'rewrite-buddy:clean', raw: acc, original: text });
    return cleaned?.ok ? cleaned.text : acc.trim();
  }

  /* --------------------------------- actions ------------------------------- */

  function renderChips() {
    const { chips } = ui.els;
    chips.textContent = '';
    for (const a of cfg.actions) {
      const b = document.createElement('button');
      b.className = 'chip';
      b.type = 'button';
      b.textContent = a.label;
      b.title = a.hint;
      b.setAttribute('aria-pressed', String(a.id === currentAction));
      b.dataset.action = a.id;
      b.disabled = busy || !target || target.kind === 'none';
      b.addEventListener('click', () => {
        currentAction = a.id;
        const isCustom = a.id === 'custom';
        ui.els.customWrap.hidden = !isCustom;
        for (const n of chips.children) n.setAttribute('aria-pressed', String(n.dataset.action === a.id));
        if (isCustom) {
          ui.els.custom.focus();
          schedulePlace();
          if (!ui.els.custom.value.trim()) return;
        }
        run(a.id);
      });
      chips.appendChild(b);
    }
  }

  function setPlaceholderText(message) {
    const out = ui.els.out;
    out.textContent = '';
    const span = document.createElement('span');
    span.className = 'ph';
    span.textContent = message;
    out.appendChild(span);
  }

  function setBusy(on) {
    busy = on;
    const e = ui.els;
    for (const n of e.chips.children) n.disabled = on || !target || target.kind === 'none';
    e.retry.disabled = on || !target || target.kind === 'none';
    e.replace.disabled = on || !result || target.kind === 'readonly' || target.kind === 'none';
    e.copy.disabled = on || !result;
  }

  function showError(message) {
    result = '';
    const out = ui.els.out;
    out.classList.add('err');
    out.textContent = message + ' ';
    if (/settings|provider|API key|credit/i.test(message)) {
      const link = document.createElement('button');
      link.className = 'link';
      link.type = 'button';
      link.textContent = 'Open settings';
      link.addEventListener('click', () => send({ type: 'rewrite-buddy:open-options' }));
      out.appendChild(link);
    }
    setBusy(false);
    schedulePlace();
  }

  async function run(actionId) {
    if (!ui || busy || !target || target.kind === 'none') return;

    const text = target.text;
    if (text.length > MAX_CHARS) {
      showError(`That's ${text.length.toLocaleString()} characters. Select at most ${MAX_CHARS.toLocaleString()} at a time.`);
      return;
    }

    currentAction = actionId;
    const custom = ui.els.custom.value.trim();
    if (actionId === 'custom' && !custom) {
      ui.els.custom.focus();
      return;
    }

    const out = ui.els.out;
    out.classList.remove('err');
    out.textContent = '';
    const cursor = document.createElement('span');
    cursor.className = 'cursor';
    out.appendChild(cursor);
    result = '';
    setBusy(true);

    let streamed = '';
    const onChunk = (t) => {
      streamed += t;
      cursor.remove();
      out.textContent = streamed;
      out.appendChild(cursor);
      out.scrollTop = out.scrollHeight;
    };

    try {
      const final = cfg.runsInContent
        ? await streamBuiltin(actionId, text, custom, onChunk)
        : await streamRemote(actionId, text, custom, onChunk);

      result = final;
      cursor.remove();
      out.textContent = final;
      setBusy(false);
      schedulePlace();

      if (cfg.autoReplace && target.kind !== 'readonly') onReplace();
    } catch (e) {
      cursor.remove();
      showError(String(e?.message || e));
    }
  }

  function onReplace() {
    if (!result || !target || target.kind === 'readonly' || target.kind === 'none') return;
    const ok = applyReplacement(result);
    if (ok) {
      closePanel();
    } else {
      copyToClipboard(result).then((copied) => {
        showError(
          copied
            ? "Couldn't write into this editor, so the text was copied to your clipboard instead."
            : "Couldn't write into this editor. Select the result above and copy it manually."
        );
      });
    }
  }

  async function onCopy() {
    if (!result) return;
    const ok = await copyToClipboard(result);
    const btn = ui.els.copy;
    const was = btn.textContent;
    btn.textContent = ok ? 'Copied' : 'Failed';
    setTimeout(() => {
      if (ui) btn.textContent = was;
    }, 1200);
  }

  /* ------------------------------ open / close ----------------------------- */

  function closePanel() {
    try {
      port?.disconnect();
    } catch {
      /* ignore */
    }
    port = null;
    busy = false;
    result = '';
    if (ui) {
      ui.host.remove();
      ui = null;
    }
    target = null;
    window.removeEventListener('scroll', schedulePlace, true);
    window.removeEventListener('resize', schedulePlace);
    document.removeEventListener('mousedown', onOutsideDown, true);
    document.removeEventListener('keydown', onGlobalKey, true);
  }

  function onOutsideDown(e) {
    if (!ui) return;
    // Clicks inside the panel are retargeted to the host element by the closed shadow root.
    if (e.target === ui.host || ui.host.contains(e.target)) return;
    closePanel();
  }

  function onGlobalKey(e) {
    if (!ui) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      closePanel();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && result) {
      e.preventDefault();
      e.stopPropagation();
      onReplace();
    }
  }

  async function openPanel() {
    if (ui) closePanel();

    cfg = await send({ type: 'rewrite-buddy:bootstrap' });
    if (!cfg?.ok) return;

    target = capture() || { kind: 'none', text: '' };
    currentAction = cfg.defaultAction || 'fix';

    ui = buildPanel();
    ui.els.provider.textContent = cfg.provider.replace('chrome-builtin', 'on-device');
    ui.els.custom.value = cfg.customInstruction || '';
    ui.els.customWrap.hidden = currentAction !== 'custom';
    renderChips();

    window.addEventListener('scroll', schedulePlace, true);
    window.addEventListener('resize', schedulePlace);
    document.addEventListener('mousedown', onOutsideDown, true);
    document.addEventListener('keydown', onGlobalKey, true);

    if (target.kind === 'none') {
      ui.els.orig.textContent = '—';
      place();
      showError('Select some text first, or put your cursor in a text box with something in it.');
      return;
    }

    ui.els.orig.textContent = target.text;
    if (target.kind === 'readonly') {
      setPlaceholderText('This text is not editable, so Replace is off. Use Copy.');
    } else {
      setPlaceholderText('Pick an action above.');
    }
    setBusy(false);
    place();

    if (currentAction !== 'custom') run(currentAction);
  }

  /* ------------------------------- entry point ----------------------------- */

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg?.type !== 'rewrite-buddy:open') return false;
    // The service worker has already elected exactly one frame, so just open.
    openPanel();
    respond({ ok: true });
    return false;
  });
})();
