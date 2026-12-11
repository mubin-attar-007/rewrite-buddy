/* DOM integration tests for the content script.
 *
 *   npm install && npm test
 *
 * jsdom has no document.execCommand, so these runs exercise the MANUAL
 * replacement fallbacks. Real Chrome takes the execCommand path first, which
 * additionally preserves the native undo stack. Both paths matter; only the
 * fallback is covered here.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const SRC = fs.readFileSync(new URL('../extension/content/content.js', import.meta.url), 'utf8');
const tick = (n = 6) => new Promise((r) => setTimeout(r, n));

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

async function boot(bodyHtml, { reply = 'REWRITTEN TEXT', provider = 'openrouter' } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/'
  });
  const { window } = dom;

  // Test-only: force shadow roots open so the harness can inspect the panel.
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    shadow = realAttach.call(this, { ...init, mode: 'open' });
    return shadow;
  };

  const sent = [];
  let streamStarted = null;
  const msgListeners = [];

  window.chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (f) => msgListeners.push(f) },
      sendMessage: (msg, cb) => {
        sent.push(msg);
        if (msg.type === 'rewrite-buddy:bootstrap') {
          cb({ ok: true, provider,
            actions: [
              { id: 'fix', label: 'Fix', hint: 'Grammar only' },
              { id: 'clarity', label: 'Clarity', hint: 'Clearer' },
              { id: 'custom', label: 'Custom', hint: 'Your own' }
            ],
            defaultAction: 'fix', customInstruction: '', autoReplace: false,
            runsInContent: provider === 'chrome-builtin' });
        } else if (msg.type === 'rewrite-buddy:build-prompt') cb({ ok: true, system: 'S', user: 'U' });
        else if (msg.type === 'rewrite-buddy:clean') cb({ ok: true, text: msg.raw.trim() });
        else cb({ ok: true });
      },
      connect: () => {
        const ml = [], dl = [];
        return {
          onMessage: { addListener: (f) => ml.push(f) },
          onDisconnect: { addListener: (f) => dl.push(f) },
          postMessage: (m) => {
            if (m.type !== 'start') return;
            streamStarted = m;
            setTimeout(() => {
              ml.forEach((f) => f({ type: 'chunk', text: reply }));
              ml.forEach((f) => f({ type: 'done', text: reply }));
            }, 1);
          },
          disconnect: () => {}
        };
      }
    }
  };

  window.eval(SRC);
  msgListeners[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(20);

  const q = (sel) => shadow && shadow.querySelector(sel);
  return { window, doc: window.document, shadow, q, sent, start: () => streamStarted,
           panel: () => q('.card'), out: () => q('.out'), orig: () => q('.orig') };
}

console.log('\n1. panel mounts in a shadow root without polluting the page');
{
  const t = await boot('<p>hello</p>');
  check('exactly one host element added', t.doc.querySelectorAll('[data-rewrite-buddy]').length === 1);
  check('panel lives in a shadow root', !!t.shadow && !!t.q('.card'));
  check('no panel markup in the page DOM', t.doc.body.querySelector('.card') === null);
  check('page content untouched', t.doc.querySelector('p').textContent === 'hello');
}

console.log('\n2. closing removes everything it added');
{
  const t = await boot('<p>hello</p>');
  t.q('[data-el="close"]').dispatchEvent(new t.window.MouseEvent('click', { bubbles: true }));
  await tick(5);
  check('host removed on close', t.doc.querySelector('[data-rewrite-buddy]') === null);
}

console.log('\n3. full pipeline: select -> stream -> Replace');
{
  const d = new JSDOM('<!DOCTYPE html><body><textarea id="t">hello teh world</textarea></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = d;
  const ta = window.document.getElementById('t');
  ta.focus(); ta.setSelectionRange(6, 9);

  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) { shadow = realAttach.call(this, { ...init, mode: 'open' }); return shadow; };

  const listeners = [];
  let started = null;
  window.chrome = { runtime: {
    lastError: undefined,
    onMessage: { addListener: (f) => listeners.push(f) },
    sendMessage: (m, cb) => cb(m.type === 'rewrite-buddy:bootstrap'
      ? { ok: true, provider: 'openrouter', actions: [{ id: 'fix', label: 'Fix', hint: 'g' }], defaultAction: 'fix', customInstruction: '', autoReplace: false, runsInContent: false }
      : { ok: true, system: 'S', user: 'U', text: m.raw }),
    connect: () => { const ml = []; return {
      onMessage: { addListener: (f) => ml.push(f) }, onDisconnect: { addListener: () => {} },
      postMessage: (m) => { if (m.type === 'start') { started = m; setTimeout(() => { ml.forEach(f => f({ type: 'chunk', text: 'the' })); ml.forEach(f => f({ type: 'done', text: 'the' })); }, 1); } },
      disconnect: () => {} }; }
  } };

  window.eval(SRC);
  listeners[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(25);

  check('model received only the selected word', started && started.text === 'teh', JSON.stringify(started && started.text));
  check('original pane shows the selection', shadow.querySelector('.orig').textContent === 'teh');
  check('result streamed into panel', shadow.querySelector('.out').textContent === 'the', JSON.stringify(shadow.querySelector('.out').textContent));

  const replaceBtn = shadow.querySelector('[data-el="replace"]');
  check('Replace enabled after result', !replaceBtn.disabled);
  replaceBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await tick(10);
  check('textarea updated correctly', ta.value === 'hello the world', JSON.stringify(ta.value));
  check('panel closed after replace', !window.document.querySelector('[data-rewrite-buddy]'));
}

console.log('\n4. textarea with no selection -> whole value is used');
{
  const d = new JSDOM('<!DOCTYPE html><body><textarea id="t">i think maybe we should ship</textarea></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = d;
  const ta = window.document.getElementById('t');
  ta.focus(); ta.setSelectionRange(4, 4);
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (i) { return realAttach.call(this, { ...i, mode: 'open' }); };
  const L = []; let started = null;
  window.chrome = { runtime: { lastError: undefined,
    onMessage: { addListener: (f) => L.push(f) },
    sendMessage: (m, cb) => cb({ ok: true, provider: 'openrouter', actions: [{ id: 'fix', label: 'Fix', hint: 'g' }], defaultAction: 'fix', customInstruction: '', autoReplace: false, runsInContent: false, system: 'S', user: 'U', text: m.raw }),
    connect: () => ({ onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} }, postMessage: (m) => { if (m.type === 'start') started = m; }, disconnect: () => {} }) } };
  window.eval(SRC);
  L[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(20);
  check('whole textarea captured', started && started.text === 'i think maybe we should ship', JSON.stringify(started && started.text));
}

console.log('\n5. nothing selected on a plain page -> guidance, no request');
{
  const d = new JSDOM('<!DOCTYPE html><body><p>just reading</p></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = d;
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (i) { shadow = realAttach.call(this, { ...i, mode: 'open' }); return shadow; };
  const L = []; let connected = false;
  window.chrome = { runtime: { lastError: undefined,
    onMessage: { addListener: (f) => L.push(f) },
    sendMessage: (m, cb) => cb({ ok: true, provider: 'openrouter', actions: [{ id: 'fix', label: 'Fix', hint: 'g' }], defaultAction: 'fix', customInstruction: '', autoReplace: false, runsInContent: false }),
    connect: () => { connected = true; return { onMessage: { addListener: () => {} }, onDisconnect: { addListener: () => {} }, postMessage: () => {}, disconnect: () => {} }; } } };
  window.eval(SRC);
  L[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(20);
  check('no model call made', connected === false);
  check('shows guidance', /Select some text first/.test(shadow.querySelector('.out').textContent));
  check('chips disabled', shadow.querySelector('.chip').disabled === true);
}

console.log('\n6. read-only page selection -> Copy only, Replace off');
{
  const d = new JSDOM('<!DOCTYPE html><body><p id="p">teh quick brown fox</p></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = d;
  const p = window.document.getElementById('p');
  const range = window.document.createRange();
  range.selectNodeContents(p);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (i) { shadow = realAttach.call(this, { ...i, mode: 'open' }); return shadow; };
  const L = [];
  window.chrome = { runtime: { lastError: undefined,
    onMessage: { addListener: (f) => L.push(f) },
    sendMessage: (m, cb) => cb({ ok: true, provider: 'openrouter', actions: [{ id: 'fix', label: 'Fix', hint: 'g' }], defaultAction: 'fix', customInstruction: '', autoReplace: false, runsInContent: false, text: m.raw }),
    connect: () => { const ml = []; return { onMessage: { addListener: (f) => ml.push(f) }, onDisconnect: { addListener: () => {} },
      postMessage: (m) => { if (m.type === 'start') setTimeout(() => { ml.forEach(f => f({ type: 'done', text: 'The quick brown fox' })); }, 1); }, disconnect: () => {} }; } } };
  window.eval(SRC);
  L[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(25);
  check('captured page text', shadow.querySelector('.orig').textContent === 'teh quick brown fox');
  check('Replace stays disabled', shadow.querySelector('[data-el="replace"]').disabled === true);
  check('Copy is enabled', shadow.querySelector('[data-el="copy"]').disabled === false);
}

console.log('\n7. contenteditable selection -> replaced in place');
{
  const d = new JSDOM('<!DOCTYPE html><body><div id="e" contenteditable="true">i was wondering if maybe you could help</div></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = d;
  const e = window.document.getElementById('e');
  Object.defineProperty(e, 'isContentEditable', { value: true });
  e.focus();                                  // focus BEFORE selecting (jsdom collapses otherwise)
  const range = window.document.createRange();
  range.selectNodeContents(e);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (i) { shadow = realAttach.call(this, { ...i, mode: 'open' }); return shadow; };
  const L = []; let started = null;
  window.chrome = { runtime: { lastError: undefined,
    onMessage: { addListener: (f) => L.push(f) },
    sendMessage: (m, cb) => cb({ ok: true, provider: 'openrouter', actions: [{ id: 'fix', label: 'Fix', hint: 'g' }], defaultAction: 'fix', customInstruction: '', autoReplace: false, runsInContent: false, text: m.raw }),
    connect: () => { const ml = []; return { onMessage: { addListener: (f) => ml.push(f) }, onDisconnect: { addListener: () => {} },
      postMessage: (m) => { if (m.type === 'start') { started = m; setTimeout(() => ml.forEach(f => f({ type: 'done', text: 'Could you help?' })), 1); } }, disconnect: () => {} }; } } };
  window.eval(SRC);
  L[0]({ type: 'rewrite-buddy:open' }, {}, () => {});
  await tick(25);
  check('contenteditable text captured', started && started.text.includes('wondering'), JSON.stringify(started && started.text));
  const rb = shadow.querySelector('[data-el="replace"]');
  check('Replace enabled for contenteditable', !rb.disabled);
  rb.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await tick(10);
  check('contenteditable updated', e.textContent === 'Could you help?', JSON.stringify(e.textContent));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
