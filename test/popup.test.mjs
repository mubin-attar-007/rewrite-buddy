/* Toolbar popup tests.
 *
 * The per-site toggle is the control people use most, and it fails silently if
 * it writes the wrong thing: the popup still looks right, the page just never
 * stops checking. These tests assert what actually lands in storage, and that
 * pages where no content script can run say so instead of offering a dead switch.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const HTML = fs.readFileSync(new URL('../extension/popup/popup.html', import.meta.url), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

/* Each case needs a fresh module instance, and ES modules are cached by URL.
   A cache-busting query gives each scenario its own evaluation. */
let bust = 0;

const MANIFEST = JSON.parse(
  fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));

async function open({ url = 'https://example.com/page', settings = {},
                      status = { ok: true, enabled: true, attached: true, issues: 3 },
                      frames = null,
                      statusThrows = false, injectFails = false,
                      warmUpAsks = 0, shortcut = 'Ctrl+Shift+K',
                      onReady = null } = {}) {
  const dom = new JSDOM(HTML, { url: 'chrome-extension://test/popup/popup.html' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const store = { settings: { ...settings } };
  const opened = [];
  const injected = [];
  const asks = [];
  let closed = false;
  dom.window.close = () => { closed = true; };

  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => (key === 'settings' ? { settings: store.settings } : store),
        set: async (patch) => { Object.assign(store, patch); },
      },
    },
    tabs: {
      query: async () => ([{ id: 7, url }]),
      create: (opts) => opened.push(opts.url),
    },
    scripting: {
      /* Two different calls go through here. One carries `func`: that is the
         popup asking every frame what it is seeing, and Chrome answers with
         one entry per frame. The other carries `files`: that is the popup
         putting the engine into a tab that never got one. */
      executeScript: async (o) => {
        if (injectFails) throw new Error('cannot access contents of the page');
        if (!o.func) { injected.push(o); return []; }
        // A tab with no content script refuses the ask until the engine is in.
        if (statusThrows && !injected.length) throw new Error('cannot access');
        asks.push(1);
        // A freshly injected engine answers from state it has not filled in
        // yet, and says so, until its first check has run.
        if (asks.length <= warmUpAsks) {
          return [{ result: { ok: true, ready: false, enabled: true,
                              attached: false, issues: 0 } }];
        }
        /* Injecting the engine is what makes a silent tab answer, so a page
           whose frames all reported null answers properly afterwards. */
        const silent = frames && frames.every((a) => !a);
        const answers = (!frames || (silent && injected.length))
          ? [{ ready: true, ...status }]
          : frames;
        return answers.map((result) => ({ result }));
      },
    },
    commands: { getAll: async () => ([{ name: 'rewrite-selection', shortcut }]) },
    runtime: {
      openOptionsPage: () => opened.push('options'),
      getManifest: () => MANIFEST,
    },
  };

  await import(`../extension/popup/popup.js?v=${++bust}`);
  if (onReady) onReady((id) => dom.window.document.getElementById(id), dom);
  /* The live-count probe is deliberately not awaited by the module -- see
   * showLiveCount -- so importing no longer waits for it. Give it room: each
   * not-ready answer costs an 80ms sleep before the next ask. */
  await new Promise((r) => setTimeout(r, 40 + warmUpAsks * 90));
  const $ = (id) => dom.window.document.getElementById(id);
  return { dom, $, store, opened, injected, asks, isClosed: () => closed };
}

console.log('\n== an ordinary page ==');
{
  const { $, store } = await open({ url: 'https://mail.google.com/mail/u/0' });
  check('the hostname is shown, not the whole URL',
    $('host').textContent === 'mail.google.com', $('host').textContent);
  check('checking is on for a site not in the list', $('site').checked === true);
  check('the controls are usable', !$('site').disabled && !$('dialect').disabled);
  check('no unavailable notice is shown', $('unavailable').hidden === true);
  void store;
}

console.log('\n== the per-site toggle writes the hostname ==');
{
  const { $, store } = await open({ url: 'https://mail.google.com/mail' });
  $('site').checked = false;
  $('site').dispatchEvent(new globalThis.window.Event('change'));
  await new Promise((r) => setTimeout(r, 20));
  check('switching off adds the hostname',
    (store.settings.liveDisabledSites || []).includes('mail.google.com'),
    JSON.stringify(store.settings.liveDisabledSites));
  check('and only the hostname, no path',
    (store.settings.liveDisabledSites || []).every((h) => !h.includes('/')),
    JSON.stringify(store.settings.liveDisabledSites));

  $('site').checked = true;
  $('site').dispatchEvent(new globalThis.window.Event('change'));
  await new Promise((r) => setTimeout(r, 20));
  check('switching back on removes it',
    !(store.settings.liveDisabledSites || []).includes('mail.google.com'),
    JSON.stringify(store.settings.liveDisabledSites));
}
{
  const { $ } = await open({
    url: 'https://reddit.com/r/x',
    settings: { liveDisabledSites: ['reddit.com', 'other.test'] },
  });
  check('an already-disabled site shows as off', $('site').checked === false);
}
{
  const { $, store } = await open({
    url: 'https://a.test/',
    settings: { liveDisabledSites: ['b.test', 'c.test'] },
  });
  $('site').checked = false;
  $('site').dispatchEvent(new globalThis.window.Event('change'));
  await new Promise((r) => setTimeout(r, 20));
  check('other sites in the list are preserved',
    ['a.test', 'b.test', 'c.test'].every((h) => store.settings.liveDisabledSites.includes(h)),
    JSON.stringify(store.settings.liveDisabledSites));
}

console.log('\n== the global switch ==');
{
  const { $, store } = await open({ settings: { liveCheck: true } });
  check('it reflects the saved value', $('global').checked === true);
  $('global').checked = false;
  $('global').dispatchEvent(new globalThis.window.Event('change'));
  await new Promise((r) => setTimeout(r, 20));
  check('turning it off is saved', store.settings.liveCheck === false);
  check('the per-site switch becomes inapplicable', $('site').disabled === true);
  check('and so does the dialect', $('dialect').disabled === true);
}
{
  const { $ } = await open({ settings: { liveCheck: false } });
  check('starting with it off greys out the per-site switch', $('site').disabled === true);
}

console.log('\n== dialect ==');
{
  const { $, store } = await open({ settings: { dialect: 'gb' } });
  check('the saved dialect is selected', $('dialect').value === 'gb');
  $('dialect').value = 'au';
  $('dialect').dispatchEvent(new globalThis.window.Event('change'));
  await new Promise((r) => setTimeout(r, 20));
  check('changing it saves immediately', store.settings.dialect === 'au',
    store.settings.dialect);
  check('all four variants are offered', $('dialect').options.length === 4);
}

console.log('\n== pages where no extension may run ==');
for (const url of [
  'chrome://settings/',
  'chrome-extension://abc/page.html',
  'about:blank',
  'https://chromewebstore.google.com/detail/x',
  'view-source:https://example.com',
  'devtools://devtools/bundled/x.html',
]) {
  const { $ } = await open({ url, statusThrows: true });
  const label = url.slice(0, 34);
  check(`${label} explains itself instead of offering a dead switch`,
    $('unavailable').hidden === false && $('site').disabled === true,
    `notice=${!$('unavailable').hidden} siteDisabled=${$('site').disabled}`);
  check(`${label} still lets the global switch be used`,
    $('global').disabled === false);
}
{
  const { $ } = await open({ url: 'chrome://settings/', statusThrows: true });
  check('the notice says why, in plain words',
    /do not let extensions run on this page/.test($('unavailable').textContent),
    $('unavailable').textContent);
}

console.log('\n== the live count comes from the page ==');
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 3 } });
  check('a count is shown', $('count').hidden === false);
  check('it reads naturally', $('count').textContent === '3 suggestions',
    $('count').textContent);
  check('and is styled as needing attention', $('count').classList.contains('has'));
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 1 } });
  check('one suggestion is singular', $('count').textContent === '1 suggestion',
    $('count').textContent);
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 0 } });
  check('a clean field says so', $('count').textContent === 'no suggestions');
  check('and is styled as clean', $('count').classList.contains('clean'));
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: false, issues: 0 } });
  check('with no field focused it says so', $('count').textContent === 'no text field',
    $('count').textContent);
}
{
  const { $ } = await open({ status: { ok: true, enabled: false, attached: false, issues: 0 } });
  check('a disabled page reports being off', $('count').textContent === 'off here',
    $('count').textContent);
}
{
  /* The commonest confusing case: the extension was just installed or reloaded,
     so an already-open page has no content script. Telling the user to reload
     it was honest but needless -- opening the popup grants activeTab, so the
     engine can simply be put there. */
  const { $, injected } = await open({ statusThrows: true, url: 'https://example.com/' });
  check('a page with no content script gets the engine injected',
    injected.length === 1, JSON.stringify(injected));
  check('and the whole engine, not just the panel',
    JSON.stringify(injected[0]?.files) === JSON.stringify(MANIFEST.content_scripts.flatMap((s) => s.js)),
    JSON.stringify(injected[0]?.files));
  check('so the real count is shown instead of an instruction',
    $('count').textContent === '3 suggestions', $('count').textContent);
}
{
  /* The engine answers before it has looked at anything. Reporting that answer
     is worse than the message it replaced: a green "no suggestions" on a page
     full of mistakes, or "no text field" for the field the user is in. */
  const { $, asks } = await open({
    statusThrows: true, warmUpAsks: 3, url: 'https://example.com/',
    status: { ok: true, enabled: true, attached: true, issues: 4 },
  });
  check('the popup waits for the engine to say it is ready',
    asks.length >= 4, `asked ${asks.length} times`);
  check('and then shows the real count, not the empty one',
    $('count').textContent === '4 suggestions', $('count').textContent);
}
{
  /* Waiting for that answer must not cost the user the controls. The probe can
     spend the best part of a second asking, and it used to do so during module
     evaluation -- above every addEventListener in the file -- so the popup sat
     there looking live with no handlers attached. Unticking "on this site" in
     that window flipped the tick and saved nothing. */
  let live = null;
  const { $, store } = await open({
    warmUpAsks: 8, url: 'https://example.com/',
    status: { ok: true, enabled: true, attached: true, issues: 2 },
    onReady: ($$, dom) => {
      // Fired the moment the module has been imported, before the probe can
      // possibly have settled: 8 not-ready answers is 640ms of sleeping.
      $$('site').checked = false;
      $$('site').dispatchEvent(new dom.window.Event('change'));
      live = $$('count').textContent;
    },
  });
  check('the per-site switch works while the count is still being fetched',
    (store.settings?.liveDisabledSites || []).includes('example.com'),
    JSON.stringify(store.settings));
  check('and the switch was clicked before the count had arrived',
    live === '' || live === null, JSON.stringify(live));
  check('the count still arrives afterwards',
    $('count').textContent === '2 suggestions', $('count').textContent);
}
{
  // A page nothing may be injected into -- the browser's own, a PDF viewer -- is
  // where the instruction still belongs.
  const { $, injected } = await open({
    statusThrows: true, injectFails: true, url: 'https://example.com/',
  });
  check('a page that cannot be scripted still says to reload it',
    $('count').textContent === 'reload the page', $('count').textContent);
  check('and nothing was injected into it', injected.length === 0);
}

console.log('\n== the tone row ==');
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 2,
    tone: [{ label: 'Friendly', emoji: '\u{1F60A}' }, { label: 'Casual', emoji: '\u{1F44B}' }] } });
  check('the tone row appears when there is a reading', $('tone').hidden === false);
  check('each label gets a chip', $('tone').querySelectorAll('.chip').length === 2);
  check('the labels are shown', /Friendly/.test($('tone').textContent)
    && /Casual/.test($('tone').textContent), $('tone').textContent);
  check('it is introduced in plain words', /Reads as/.test($('tone').textContent));
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 0,
    tone: null } });
  check('no reading means no tone row', $('tone').hidden === true);
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 0,
    tone: null, goalSummary: 'Formal \u00B7 Business' } });
  check('goals alone are enough to show the row', $('tone').hidden === false);
  check('the goal summary is shown', /Formal/.test($('tone').textContent),
    $('tone').textContent);
  check('it is marked up as a goal, not a tone',
    $('tone').querySelectorAll('.goalchip').length === 1
    && $('tone').querySelectorAll('.chip').length === 0);
}
{
  const { $ } = await open({ status: { ok: true, enabled: true, attached: true, issues: 0,
    tone: null, goalSummary: 'No goals set' } });
  check('"No goals set" is not worth a chip', $('tone').hidden === true,
    $('tone').textContent);
}
{
  const { $ } = await open({ statusThrows: true });
  check('a page with no content script shows no tone row', $('tone').hidden === true);
}

console.log('\n== hotkey and navigation ==');
{
  const { $ } = await open({ shortcut: 'Alt+Shift+9' });
  check('the real hotkey is shown, not a hard-coded one',
    $('hotkey').textContent === 'Alt+Shift+9', $('hotkey').textContent);
}
{
  const { $ } = await open({ shortcut: '' });
  check('an unassigned hotkey is reported honestly',
    $('hotkey').textContent === 'not set', $('hotkey').textContent);
}
{
  const { $, opened, isClosed } = await open();
  $('options').click();
  check('All settings opens the options page', opened.includes('options'));
  check('and closes the popup', isClosed() === true);
}
{
  const { $, opened } = await open();
  $('shortcuts').click();
  check('the hotkey row opens Chrome\'s shortcuts page',
    opened.includes('chrome://extensions/shortcuts'), JSON.stringify(opened));
}

console.log('\n== what the popup does NOT do ==');
{
  const src = fs.readFileSync(new URL('../extension/popup/popup.js', import.meta.url), 'utf8');
  check('it never reads or displays the API key',
    !/apiKey/.test(src), 'apiKey appears in popup.js');
  check('it builds no HTML from strings',
    !/innerHTML|insertAdjacentHTML/.test(src));
  check('it needs no standing tabs permission beyond activeTab',
    !/chrome\.tabs\.(?!query|sendMessage|create)/.test(src));
  check('the injected list comes from the manifest, never typed out here',
    /getManifest\(\)\s*\.content_scripts/.test(src));
}

console.log('\n== a page whose editor lives in an iframe ==');
{
  /* Most rich editors on the web put the editable body in an iframe. The top
     frame then has nothing in it, answers the popup first, and the popup used
     to report "no text field" over a box full of suggestions. */
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: true, attached: false, issues: 0 },
    { ok: true, ready: true, enabled: true, attached: true, issues: 4 },
  ] });
  check('the frame the user is typing in is the one reported',
    $('count').textContent === '4 suggestions', $('count').textContent);
  check('and it is styled as needing attention',
    $('count').classList.contains('has'));
}
{
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: false, attached: false, issues: 0 },
    { ok: true, ready: true, enabled: true, attached: true, issues: 2 },
  ] });
  check('one iframe switched off does not turn the whole count off',
    $('count').textContent === '2 suggestions', $('count').textContent);
}
{
  /* A frame does not let go of the last field it saw, so after a click from
     the page into an iframe editor BOTH frames report one. Only one of them
     holds the caret, and that is the count worth showing. This is not
     hypothetical: the real browser does exactly this. */
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: true, attached: true, focused: false, issues: 9 },
    { ok: true, ready: true, enabled: true, attached: true, focused: true, issues: 2 },
  ] });
  check('between two frames with a field, the one with the caret is believed',
    $('count').textContent === '2 suggestions', $('count').textContent);
}
{
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: true, attached: true, focused: false, issues: 7 },
    { ok: true, ready: true, enabled: true, attached: false, focused: false, issues: 0 },
  ] });
  check('and with no caret anywhere, a field still beats an empty frame',
    $('count').textContent === '7 suggestions', $('count').textContent);
}
{
  // An advert frame that has finished looking must not outrank the editor.
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: true, attached: false, issues: 0 },
    { ok: true, ready: true, enabled: true, attached: false, issues: 0 },
    { ok: true, ready: true, enabled: true, attached: true, issues: 1 },
  ] });
  check('one field among many empty frames still wins',
    $('count').textContent === '1 suggestion', $('count').textContent);
}
{
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: false, attached: false, issues: 0 },
    { ok: true, ready: true, enabled: false, attached: false, issues: 0 },
  ] });
  check('when every frame is off, the popup says so',
    $('count').textContent === 'off here', $('count').textContent);
}
{
  const { $ } = await open({ frames: [
    { ok: true, ready: true, enabled: true, attached: false, issues: 0 },
  ] });
  check('and a page with no field anywhere still says that',
    $('count').textContent === 'no text field', $('count').textContent);
}
{
  /* Chrome hands back one entry per frame; frames that never ran the engine
     report null, and those are not answers. */
  const { $, injected } = await open({ frames: [null, null,
    { ok: true, ready: true, enabled: true, attached: true, issues: 5 }] });
  check('frames with no engine in them are ignored, not counted as empty',
    $('count').textContent === '5 suggestions', $('count').textContent);
  check('and nothing is injected when one frame already answers',
    injected.length === 0, JSON.stringify(injected));
}
{
  const { $, injected } = await open({ frames: [null, null] });
  check('a tab where no frame answers gets the engine injected',
    injected.length === 1 && injected[0].files?.length > 5,
    JSON.stringify(injected));
  check('and the count arrives once it is in',
    $('count').hidden === false, $('count').textContent);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
