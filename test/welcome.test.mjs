/* First-run page tests.
 *
 * Two things matter here and neither is cosmetic. One: this page reports on the
 * API key, so it is exactly the kind of place a key leaks into a screenshot.
 * It must never print one, not even four characters of one. Two: the demo box
 * is the whole argument for the page -- if it is driven by a mock rather than
 * the real engine, the page teaches the user something untrue.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const HTML = fs.readFileSync(new URL('../extension/welcome/welcome.html', import.meta.url), 'utf8');
const JS = fs.readFileSync(new URL('../extension/welcome/welcome.js', import.meta.url), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

/* share-check: contains-test-fixtures
   The key below is invented and has never been valid anywhere. It is shaped
   like a real one on purpose: proving no fragment of a key can reach the page
   needs a realistic key to try it with. prepare_to_share.py reads the line
   above and reports this file as declared rather than as a leak. */
const FAKE_KEY = 'AIzaSyB7qQ3xHnK2mVpL9rT4wYc8ZdF1jG6sN0aXe';

let bust = 0;
async function open({ settings = {}, shortcut = 'Ctrl+Shift+K',
                      commandsThrow = false, liveApi = {} } = {}) {
  const dom = new JSDOM(HTML, { url: 'chrome-extension://test/welcome/welcome.html' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  if (liveApi) dom.window.__rbLiveApi = liveApi;

  const opened = [];
  globalThis.chrome = {
    storage: { local: { get: async () => ({ settings }), set: async () => {} } },
    commands: {
      getAll: async () => {
        if (commandsThrow) throw new Error('unavailable');
        return [{ name: 'rewrite-selection', shortcut }];
      },
    },
    runtime: { openOptionsPage: () => opened.push('options') },
    tabs: { create: (o) => opened.push(o.url) },
  };

  await import(`../extension/welcome/welcome.js?v=${++bust}`);
  await new Promise((r) => setTimeout(r, 25));
  return { dom, $: (id) => dom.window.document.getElementById(id), opened };
}

console.log('\n== the key is never printed ==');
{
  const { dom } = await open({ settings: { provider: 'gemini', gemini: { apiKey: FAKE_KEY } } });
  const text = dom.window.document.body.textContent;
  const html = dom.window.document.body.innerHTML;
  check('the whole key is absent from the page text', !text.includes(FAKE_KEY));
  check('the whole key is absent from the markup', !html.includes(FAKE_KEY));
  // A "partial" key is still a leak: the prefix identifies the provider and the
  // suffix is what people paste when asked to confirm which key they are using.
  check('no 8-character run of the key appears anywhere',
    !(() => {
      for (let i = 0; i + 8 <= FAKE_KEY.length; i++) {
        if (html.includes(FAKE_KEY.slice(i, i + 8))) return true;
      }
      return false;
    })(), 'a fragment of the key reached the page');
  check('the source has no masking call to leak through',
    !/mask|slice\(-|substr/.test(JS), 'welcome.js manipulates the key as a string');
  check('the source never writes the key into the DOM',
    !/textContent\s*=\s*[^;]*apiKey/.test(JS));
}

console.log('\n== what the page says about the key ==');
{
  const { $ } = await open({ settings: { provider: 'gemini', gemini: { apiKey: FAKE_KEY } } });
  check('with a key set, it says the hotkey is ready',
    /already set/.test($('keystate').textContent), $('keystate').textContent);
  check('and is marked as a good state', $('keystate').className.includes('ok'));
  check('the button offers to change it', $('setup').textContent === 'Change the key');
}
{
  const { $ } = await open({ settings: { provider: 'gemini', gemini: { apiKey: '' } } });
  check('with no key, it says so plainly',
    /No key yet/.test($('keystate').textContent), $('keystate').textContent);
  check('and is marked as missing', $('keystate').className.includes('missing'));
  check('the wording says what will not work, not just "error"',
    /rewrite hotkey will not work/.test($('keystate').textContent));
}
{
  const { $ } = await open({ settings: { provider: 'gemini', gemini: { apiKey: '   ' } } });
  check('whitespace is not a key', /No key yet/.test($('keystate').textContent),
    $('keystate').textContent);
}
{
  const { $ } = await open({ settings: { provider: 'ollama' } });
  check('a local provider is reported as needing no key',
    /needs no key/.test($('keystate').textContent), $('keystate').textContent);
  check('and counts as a good state', $('keystate').className.includes('ok'));
}
{
  const { $ } = await open({ settings: {} });
  check('with nothing configured it defaults to the gemini story',
    /No key yet/.test($('keystate').textContent), $('keystate').textContent);
}

console.log('\n== the hotkey shown is the real one ==');
{
  const { $ } = await open({ shortcut: 'Alt+Shift+2' });
  check('it is read from chrome.commands', $('hotkey').textContent === 'Alt+Shift+2',
    $('hotkey').textContent);
}
{
  const { $ } = await open({ shortcut: '' });
  check('an unassigned hotkey is not faked as a real key',
    $('hotkey').hidden === true, $('hotkey').textContent);
}
{
  const { $ } = await open({ commandsThrow: true });
  check('if the API is unavailable the page still reads sensibly',
    $('hotkey').textContent.length > 0, $('hotkey').textContent);
}

console.log('\n== buttons ==');
{
  const { $, opened } = await open();
  $('setup').click();
  check('the key button opens the options page', opened.includes('options'));
}
{
  const { $, opened } = await open();
  $('options').click();
  check('the settings button opens the options page', opened.includes('options'));
}
{
  const { $, opened } = await open();
  $('shortcuts').click();
  check('the pin/hotkey button opens Chrome\'s shortcuts page',
    opened.includes('chrome://extensions/shortcuts'), JSON.stringify(opened));
}

/* The content scripts the engine is made of, straight from the manifest, minus
   the rewrite panel: that one belongs to the hotkey, not to this page. */
const ENGINE = JSON.parse(
  fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
  .content_scripts.flatMap((s) => s.js)
  .filter((f) => !f.endsWith('content.js'))
  .map((f) => f.split('/').pop());

console.log('\n== the demo is driven by the real engine, not a mock ==');
{
  const scripts = [...new JSDOM(HTML).window.document.querySelectorAll('script[src]')]
    .map((s) => s.getAttribute('src'));
  /* Driven by the manifest, not a list typed here. The page used to load six
     of the engine's nine modules, which left the demo quietly missing the
     phrase corrections and the tone read -- a demo that is not the product. */
  for (const mod of ENGINE) {
    check(`the page loads the real ${mod}`,
      scripts.some((s) => s.endsWith('/' + mod) && s.includes('content')),
      JSON.stringify(scripts));
  }
  check('and nothing the content script does not load',
    scripts.filter((s) => s.includes('/content/'))
      .every((s) => ENGINE.some((mod) => s.endsWith('/' + mod))),
    JSON.stringify(scripts));
  check('the content modules load before welcome.js',
    scripts.findIndex((s) => s.endsWith('/live.js')) < scripts.findIndex((s) => s.endsWith('welcome.js')),
    JSON.stringify(scripts));
  check('no mock or fixture script is loaded',
    !scripts.some((s) => /mock|fake|stub|demo-data/.test(s)), JSON.stringify(scripts));
}
{
  // The demo text has to contain mistakes the engine actually catches, or the
  // page shows an empty box and the first impression is "it does nothing".
  const dom = new JSDOM(HTML);
  const demo = dom.window.document.getElementById('demo');
  const text = demo.value || demo.textContent || '';
  check('the demo box starts with text in it', text.trim().length > 20, JSON.stringify(text));

  const rulesSrc = fs.readFileSync(new URL('../extension/content/rules.js', import.meta.url), 'utf8');
  globalThis.window = { __rbRules: undefined };
  new Function('window', rulesSrc)(globalThis.window);
  const checkerSrc = fs.readFileSync(new URL('../extension/content/checker.js', import.meta.url), 'utf8');
  new Function('window', checkerSrc)(globalThis.window);
  const found = globalThis.window.__rbChecker.check(text, { dialect: 'us' });
  check('the real engine finds something to show in it', found.length >= 3,
    `${found.length} issues: ${found.map((i) => i.rule || i.type).join(', ')}`);

  /* The legend below the demo names four colours. If the sample text only
     triggers one of them, the legend is describing colours the user cannot see,
     which is worse than having no legend. Group exactly as badge.js does. */
  const groupOf = (i) =>
    (i.type === 'spelling' || i.type === 'grammar') ? 'correctness' : i.type;
  const cats = new Set(found.map(groupOf));
  check('it spans at least three of the four categories the legend names',
    cats.size >= 3, [...cats].join(', '));

  const legend = dom.window.document.body.textContent.toLowerCase();
  for (const c of cats) {
    check(`the legend explains the ${c} colour the demo actually shows`,
      legend.includes(c), `"${c}" is underlined in the demo but absent from the legend`);
  }
}
{
  const { $ } = await open({ liveApi: {} });
  check('the demo box is focused so underlines appear without a click',
    $('demo') === globalThis.document.activeElement
      || globalThis.document.activeElement?.id === 'demo',
    globalThis.document.activeElement?.id);
}
{
  const { $ } = await open({ liveApi: null });
  check('without the engine the page does not throw, it just sits there',
    $('demo') !== null);
}

/* What the first screenshot of a real install showed: Chrome had assigned no
 * shortcut, and the page rendered "press [the rewrite hotkey (not set)]" --
 * a key cap containing an apology. Chrome leaves a suggested key unassigned
 * whenever something else already owns it, so this is a state real users hit
 * on day one, and the page has to make it actionable. */
console.log('\n== an unassigned shortcut is explained, not mumbled ==');
{
  const { $ } = await open({ shortcut: 'Ctrl+Shift+K' });
  check('an assigned shortcut is shown as a key', $('hotkey').textContent === 'Ctrl+Shift+K');
  check('no "set one" prompt when there is nothing to fix', $('nohotkey').hidden === true);
  check('the key cap is the thing shown, not the fallback phrase',
    $('hotkey').hidden === false && $('hotkeyalt').hidden === true);
}
{
  const { $, opened } = await open({ shortcut: '' });
  check('the key cap is taken out of the sentence entirely', $('hotkey').hidden === true);
  check('a readable phrase takes its place', $('hotkeyalt').hidden === false);
  /* textContent includes hidden nodes; a browser renders none of them. Read
     what a person would actually see. */
  const visible = [...$('hotkeyalt').parentElement.childNodes]
    .filter((n) => !(n.nodeType === 1 && n.hidden))
    .map((n) => n.textContent).join('').replace(/\s+/g, ' ');
  check('so the sentence still parses',
    /press a shortcut you choose to rewrite it/.test(visible), visible.slice(0, 90));
  check('and the key cap contributes nothing to it', !/Ctrl/.test(visible), visible.slice(0, 90));
  check('the page explains why there is no shortcut', $('nohotkey').hidden === false);
  check('the explanation names the likely cause',
    /another extension/i.test($('nohotkey').textContent), $('nohotkey').textContent.trim());
  $('pickhotkey').click();
  check('and the button opens Chrome\'s shortcut settings',
    opened.includes('chrome://extensions/shortcuts'), JSON.stringify(opened));
}
{
  const { $ } = await open({ commandsThrow: true });
  check('if the commands API is unavailable it still shows something',
    $('hotkey').textContent.trim().length > 0 && $('hotkey').hidden === false,
    $('hotkey').textContent);
}
/* A key with no shortcut to press is not "ready to use". Saying both on the
   same screen is the kind of contradiction a reader trusts less than silence. */
{
  const { $ } = await open({ shortcut: '', settings: { provider: 'gemini', gemini: { apiKey: FAKE_KEY } } });
  check('with a key but no shortcut, it does not claim the hotkey is ready',
    !/ready to use/.test($('keystate').textContent), $('keystate').textContent);
  check('it names what is actually missing',
    /shortcut/i.test($('keystate').textContent), $('keystate').textContent);
}
{
  const { $ } = await open({ shortcut: 'Ctrl+Shift+K', settings: { provider: 'gemini', gemini: { apiKey: FAKE_KEY } } });
  check('with both, it does say the hotkey is ready',
    /ready to use/.test($('keystate').textContent), $('keystate').textContent);
}

/* The bug this exists to prevent: every check above passed while the demo box
 * was, in fact, never checked. The page carried spellcheck="false" to keep
 * Chrome's native squiggles from clashing with ours -- and live.js honours
 * spellcheck="false" as "do not check this", correctly, so it refused to
 * attach. The engine found nine mistakes in the text and drew nothing.
 *
 * Asserting the text contains catchable mistakes is not enough. The thing to
 * assert is that live.js would accept the ELEMENT. */
console.log('\n== the demo box is one the engine will actually attach to ==');
{
  const dom = new JSDOM(HTML, { url: 'chrome-extension://abcdefghijklmnop/welcome/welcome.html' });
  const w = dom.window;
  w.chrome = {
    storage: { local: { get: async () => ({ settings: {} }) }, onChanged: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } },
  };
  /* jsdom's window.eval resolves bare `window` through the Node global, not
     through the jsdom realm, so these two lines are what makes the modules
     land on THIS page rather than on whichever window ran last. */
  globalThis.window = w;
  globalThis.document = w.document;
  let loadError = null;
  for (const f of ENGINE) {
    try {
      w.eval(fs.readFileSync(new URL(`../extension/content/${f}`, import.meta.url), 'utf8'));
    } catch (e) { loadError = `${f}: ${e.message}`; break; }
  }
  check('every content module evaluates without throwing', !loadError, loadError || '');
  const api = w.__rbLiveApi;
  const demo = w.document.getElementById('demo');
  check('live.js is running on the page', !!api);
  check('isCheckable accepts the demo box', api.isCheckable(demo) !== false,
    `spellcheck=${JSON.stringify(demo.getAttribute('spellcheck'))} ` +
    `data-rb-check=${JSON.stringify(demo.getAttribute('data-rb-check'))}`);
  const target = api.resolveTarget(demo);
  check('resolveTarget returns the box itself', target && target.el === demo, JSON.stringify(!!target));
  check('it is treated as a plain field, not a rich editor',
    target && target.kind === 'field', target && target.kind);
  check('and the engine has something to draw on it',
    w.__rbChecker.check(demo.value, { dialect: 'us' }).length >= 3);
}

console.log('\n== the page tells the truth about privacy ==');
{
  const text = new JSDOM(HTML).window.document.body.textContent.replace(/\s+/g, ' ');
  check('it says the underlines are local',
    /on your (own )?(device|computer)|never leaves|without sending/i.test(text), text.slice(0, 160));
  check('it says what the key is for',
    /rewrite/i.test(text));
  check('it does not claim the rewrite is local too',
    !/all.{0,24}(on your device|offline|local)/i.test(text)
      || /rewrite.{0,80}(sent|sends|server|api)/i.test(text));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
