/* Service worker tests.
 *
 * Until now this file had no tests at all, which is a poor place to have a
 * gap: the worker is what the hotkey, the context menu and every streamed
 * rewrite actually go through. Nothing else in the extension can be reached
 * without it, and none of it runs in a page, so no page-level test touches it.
 *
 * The worker registers its listeners at import time, so the chrome shim has to
 * exist before the import. Everything below drives the real listeners.
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
};

/* ----------------------------- the chrome shim ---------------------------- */
const L = { installed: [], startup: [], command: [], menuClick: [], message: [], connect: [] };
const calls = { menusCreated: [], menusRemoved: 0, tabsCreated: [], sent: [], executed: [], optionsOpened: 0 };
let STORE = { settings: {} };
let scriptResult = [];
let sendShouldThrow = false;
// The real manifest, so the worker and the manifest cannot drift apart.
const MANIFEST = JSON.parse(
  fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));

globalThis.chrome = {
  runtime: {
    onInstalled: { addListener: (f) => L.installed.push(f) },
    onStartup: { addListener: (f) => L.startup.push(f) },
    onMessage: { addListener: (f) => L.message.push(f) },
    onConnect: { addListener: (f) => L.connect.push(f) },
    getURL: (p) => `chrome-extension://testid/${p}`,
    getManifest: () => MANIFEST,
    openOptionsPage: () => { calls.optionsOpened++; },
  },
  contextMenus: {
    removeAll: (cb) => { calls.menusRemoved++; cb && cb(); },
    create: (o) => calls.menusCreated.push(o),
    onClicked: { addListener: (f) => L.menuClick.push(f) },
  },
  commands: { onCommand: { addListener: (f) => L.command.push(f) } },
  tabs: {
    create: (o) => calls.tabsCreated.push(o),
    query: async () => [{ id: 7 }],
    sendMessage: async (tabId, msg, opts) => {
      calls.sent.push({ tabId, msg, opts });
      if (sendShouldThrow) throw new Error('no receiving end');
    },
  },
  scripting: { executeScript: async (o) => { calls.executed.push(o); return scriptResult; } },
  storage: {
    local: {
      get: async (k) => (k === 'settings' ? { settings: STORE.settings } : STORE),
      set: async (p) => Object.assign(STORE, p),
    },
    onChanged: { addListener: () => {} },
  },
};

await import('../extension/background/service-worker.js');

console.log('== it registers the listeners Chrome will call ==');
check('onInstalled', L.installed.length === 1);
check('onStartup', L.startup.length === 1);
check('onCommand', L.command.length === 1);
check('contextMenus.onClicked', L.menuClick.length === 1);
check('onMessage', L.message.length === 1);
check('onConnect', L.connect.length === 1);
{
  const src = fs.readFileSync(new URL('../extension/background/service-worker.js', import.meta.url), 'utf8');
  check('it registers no action.onClicked, which a default_popup would shadow',
    !/chrome\.action\.onClicked/.test(src));
}

console.log('\n== first install ==');
L.installed[0]({ reason: 'install' });
check('the context menu is rebuilt, not stacked', calls.menusRemoved === 1);
check('exactly one menu item is created', calls.menusCreated.length === 1);
check('it appears on selections and editable fields',
  JSON.stringify(calls.menusCreated[0]?.contexts) === JSON.stringify(['selection', 'editable']));
check('the welcome page opens, not the settings form',
  calls.tabsCreated.length === 1 && /welcome/.test(calls.tabsCreated[0].url),
  JSON.stringify(calls.tabsCreated));

calls.tabsCreated.length = 0;
L.installed[0]({ reason: 'update' });
check('an update does NOT reopen the welcome page', calls.tabsCreated.length === 0);
L.startup[0]();
check('the menu is rebuilt on browser startup too', calls.menusCreated.length === 3);

console.log('\n== the hotkey picks exactly one frame ==');
calls.sent.length = 0; calls.executed.length = 0;
scriptResult = [
  { frameId: 0, result: { focused: true, hasSelection: false, isEditable: false, hasContent: false, isTop: true } },
  { frameId: 9, result: { focused: false, hasSelection: true, isEditable: true, hasContent: true, isTop: false } },
  { frameId: 4, result: null },
];
await L.command[0]('rewrite-selection');
check('one message is delivered, not one per frame', calls.sent.length === 1, String(calls.sent.length));
check('the frame holding the selection wins', calls.sent[0]?.opts?.frameId === 9,
  JSON.stringify(calls.sent[0]?.opts));
check('it asks the page to open the panel',
  calls.sent[0]?.msg?.type === 'rewrite-buddy:open');

calls.sent.length = 0;
await L.command[0]('some-other-command');
check('an unrelated command is ignored', calls.sent.length === 0);

console.log('\n== the context menu already knows the frame ==');
calls.sent.length = 0; calls.executed.length = 0;
L.menuClick[0]({ menuItemId: 'rewrite-buddy-open', frameId: 3 }, { id: 7 });
await new Promise((r) => setTimeout(r, 0));
check('it does not probe every frame again', calls.executed.length === 0);
check('it delivers straight to the clicked frame', calls.sent[0]?.opts?.frameId === 3);
calls.sent.length = 0;
L.menuClick[0]({ menuItemId: 'something-else', frameId: 3 }, { id: 7 });
await new Promise((r) => setTimeout(r, 0));
check('another extension\'s menu item is ignored', calls.sent.length === 0);

console.log('\n== a tab older than the extension still works ==');
calls.sent.length = 0; calls.executed.length = 0;
sendShouldThrow = true;
L.menuClick[0]({ menuItemId: 'rewrite-buddy-open', frameId: 2 }, { id: 7 });
await new Promise((r) => setTimeout(r, 0));
check('it injects the content script when the message bounces',
  calls.executed.some((e) => (e.files || []).includes('content/content.js')),
  JSON.stringify(calls.executed));
/* The panel alone is not enough: a tab older than the extension would get the
   hotkey working and no underlines until the user reloaded it. */
check('it injects every content script the manifest declares, in order',
  JSON.stringify(calls.executed.find((e) => e.files)?.files)
    === JSON.stringify(MANIFEST.content_scripts.flatMap((s) => s.js)),
  JSON.stringify(calls.executed.find((e) => e.files)?.files));
check('which includes the live checker',
  (calls.executed.find((e) => e.files)?.files || []).includes('content/live.js'));
check('and then tries again', calls.sent.length === 2, String(calls.sent.length));
sendShouldThrow = false;

console.log('\n== one-shot messages ==');
const ask = (msg) => new Promise((resolve) => {
  const kept = L.message[0](msg, {}, resolve);
  if (kept !== true) setTimeout(() => resolve('__no_response__'), 0);
});

STORE.settings = { provider: 'gemini', defaultAction: 'improve', autoReplace: false,
                   goals: { audience: 'expert', formality: 'formal', domain: 'academic', intent: 'inform' } };
{
  const r = await ask({ type: 'rewrite-buddy:bootstrap' });
  check('bootstrap answers', r?.ok === true);
  check('it lists the actions', Array.isArray(r?.actions) && r.actions.length > 0);
  check('it never returns the API key',
    !JSON.stringify(r).toLowerCase().includes('apikey'), JSON.stringify(r).slice(0, 120));
}
{
  const r = await ask({ type: 'rewrite-buddy:build-prompt', actionId: 'improve', text: 'hello there' });
  check('build-prompt answers at all (the channel is held open)', r !== '__no_response__');
  check('it returns a system and a user prompt', !!r?.system && !!r?.user);
  check('the goal profile reached the prompt',
    /academic|expert|formal/i.test(r?.system + r?.user), (r?.system || '').slice(0, 160));
  check('the text to rewrite is in it', /hello there/.test(r?.user));
}
{
  const r = await ask({ type: 'rewrite-buddy:clean', raw: '"Fixed."', original: 'fixed' });
  check('clean answers', r?.ok === true && typeof r.text === 'string', JSON.stringify(r));
}
{
  /* The word list is served from here precisely so that content scripts, which
   * exist once per frame, do not each carry a copy. */
  const r = await ask({ type: 'rewrite-buddy:dictionary' });
  check('dictionary answers', r?.ok === true);
  check('it returns a non-trivial word list',
    typeof r?.words === 'string' && r.words.length > 100000, String(r?.words?.length));
  check('the word count travels with it, so a short delivery is detectable',
    typeof r?.count === 'number' && r.count > 100000
      && r.count === r.words.split(' ').length, String(r?.count));
  check('the list is the packed format the checker decodes',
    /^[0-9a-z][0-9a-z][a-z]+ [0-9a-z][0-9a-z][a-z]+ /.test(r?.words || ''),
    (r?.words || '').slice(0, 40));
  check('it answers synchronously, holding no channel open',
    L.message[0]({ type: 'rewrite-buddy:dictionary' }, {}, () => {}) === false);
  check('it never returns the API key',
    !JSON.stringify({ ok: r?.ok }).toLowerCase().includes('apikey'));
}
{
  const r = await ask({ type: 'rewrite-buddy:open-options' });
  check('open-options opens the options page', r?.ok === true && calls.optionsOpened === 1);
}
{
  const r = await ask({ type: 'rewrite-buddy:unknown' });
  check('an unknown message is not answered', r === '__no_response__');
}

console.log('\n== streaming over a port ==');
function makePort(name = 'rewrite-buddy:stream') {
  const port = { name, posted: [], onMessage: { addListener: (f) => (port._msg = f) },
                 onDisconnect: { addListener: (f) => (port._dis = f) },
                 postMessage: (m) => port.posted.push(m) };
  return port;
}
function sseFetch(chunks, { status = 200 } = {}) {
  globalThis.fetch = async () => ({
    ok: status === 200, status,
    headers: { get: () => 'text/event-stream' },
    text: async () => 'error body',
    body: new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        for (const l of chunks) c.enqueue(enc.encode(l));
        c.close();
      },
    }),
  });
}

STORE.settings = { provider: 'gemini', gemini: { apiKey: 'AIzaTESTKEYTESTKEYTESTKEY', model: 'gemini-2.5-flash' } };
{
  const port = makePort();
  L.connect[0](port);
  sseFetch([
    'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"world."}]}}]}\n\n',
  ]);
  await port._msg({ type: 'start', actionId: 'improve', text: 'helo wrld' });
  const kinds = port.posted.map((m) => m.type);
  check('chunks are streamed as they arrive', kinds.filter((k) => k === 'chunk').length === 2,
    JSON.stringify(kinds));
  check('a done message ends it', kinds[kinds.length - 1] === 'done', JSON.stringify(kinds));
  check('the final text is cleaned', /Hello world\./.test(port.posted.at(-1).text),
    JSON.stringify(port.posted.at(-1)));
}
{
  const port = makePort();
  L.connect[0](port);
  sseFetch([]);
  await port._msg({ type: 'start', actionId: 'improve', text: 'hi' });
  check('an empty response becomes a readable error',
    port.posted.at(-1)?.type === 'error' && /nothing/i.test(port.posted.at(-1).message),
    JSON.stringify(port.posted));
}
{
  STORE.settings = { provider: 'gemini', gemini: { apiKey: '', model: 'gemini-2.5-flash' } };
  const port = makePort();
  L.connect[0](port);
  await port._msg({ type: 'start', actionId: 'improve', text: 'hi' });
  check('a missing key is reported, not thrown away',
    port.posted.at(-1)?.type === 'error', JSON.stringify(port.posted));
  check('the message says what to do',
    /key/i.test(port.posted.at(-1)?.message || ''), port.posted.at(-1)?.message);
}
{
  const port = makePort('some-other-port');
  const before = port.posted.length;
  L.connect[0](port);
  check('a port we do not own is left alone', port._msg === undefined && port.posted.length === before);
}
{
  STORE.settings = { provider: 'gemini', gemini: { apiKey: 'AIzaTESTKEYTESTKEYTESTKEY' } };
  const port = makePort();
  L.connect[0](port);
  sseFetch(['data: {"candidates":[{"content":{"parts":[{"text":"x"}]}}]}\n\n']);
  port._dis();                     // user closed the panel before it finished
  await port._msg({ type: 'start', actionId: 'improve', text: 'hi' });
  check('nothing is posted to a disconnected port', port.posted.length === 0,
    JSON.stringify(port.posted));
}

console.log('\n== the whole answer at once, for grammar checking ==');
{
  /* The rewrite panel streams because somebody is watching it arrive. A
     grammar check is not shown until it is complete, so the content script
     asks for the lot in one message. Everything about what to ask lives in
     aiedits.js; everything about how to reach the provider lives here. */
  const seen = [];
  const recordingFetch = (chunks, { status = 200 } = {}) => {
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: init?.body ? String(init.body) : '' });
      return {
        ok: status === 200, status,
        headers: { get: () => 'text/event-stream' },
        text: async () => 'error body',
        body: new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            for (const l of chunks) c.enqueue(enc.encode(l));
            c.close();
          },
        }),
      };
    };
  };
  const part = (t) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`;

  STORE.settings = { provider: 'gemini', gemini: { apiKey: 'AIzaTESTKEYTESTKEYTESTKEY', model: 'gemini-2.5-flash' } };
  {
    recordingFetch([part('She has gone '), part('to the shops.')]);
    const held = L.message[0](
      { type: 'rewrite-buddy:complete', system: 'You are a proofreader.', user: 'fix <<<TEXT\nShe have gone to the shops.\nTEXT>>>' },
      {}, () => {});
    check('it holds the channel open, because the answer takes a moment',
      held === true);

    const r = await ask({ type: 'rewrite-buddy:complete',
      system: 'You are a proofreader.',
      user: 'fix <<<TEXT\nShe have gone to the shops.\nTEXT>>>' });
    check('it answers with the whole corrected text, joined',
      r?.ok === true && r.text === 'She has gone to the shops.', JSON.stringify(r));
    check('the prompt the content script built is what reached the provider',
      seen.at(-1)?.body.includes('She have gone to the shops.'),
      (seen.at(-1)?.body || '').slice(0, 120));
    check('and so did the system line',
      seen.at(-1)?.body.includes('proofreader'));
    check('the answer carries no key back into the page',
      !JSON.stringify(r).includes('AIza'), JSON.stringify(r).slice(0, 80));
  }
  {
    // A model that will not stop talking must not fill the tab's memory.
    recordingFetch(Array.from({ length: 40 }, () => part('x'.repeat(500))));
    const r = await ask({ type: 'rewrite-buddy:complete', system: 's', user: 'u' });
    check('a runaway answer is cut off rather than kept',
      r?.ok === true && r.text.length <= 12500, String(r?.text?.length));
  }
  {
    STORE.settings = { provider: 'gemini', gemini: { apiKey: '' } };
    const r = await ask({ type: 'rewrite-buddy:complete', system: 's', user: 'u' });
    check('a missing key is reported as a failure, not an empty correction',
      r?.ok === false && /key/i.test(r.error || ''), JSON.stringify(r));
  }
  {
    STORE.settings = { provider: 'nonesuch' };
    const r = await ask({ type: 'rewrite-buddy:complete', system: 's', user: 'u' });
    check('so is a provider that cannot run here',
      r?.ok === false && /nonesuch/.test(r.error || ''), JSON.stringify(r));
  }
  {
    STORE.settings = { provider: 'gemini', gemini: { apiKey: 'AIzaTESTKEYTESTKEYTESTKEY' } };
    recordingFetch([], { status: 429 });
    const r = await ask({ type: 'rewrite-buddy:complete', system: 's', user: 'u' });
    check('a rate limit comes back as a failure the page can recognise',
      r?.ok === false && /429/.test(r.error || ''), JSON.stringify(r));
  }
  {
    globalThis.fetch = async () => { throw new Error('network down'); };
    const r = await ask({ type: 'rewrite-buddy:complete', system: 's', user: 'u' });
    check('and a dead network does not leave the page waiting forever',
      r?.ok === false && /network down/.test(r.error || ''), JSON.stringify(r));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
