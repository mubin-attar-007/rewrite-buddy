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
  check('an unassigned hotkey is not faked',
    /not set/.test($('hotkey').textContent), $('hotkey').textContent);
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

console.log('\n== the demo is driven by the real engine, not a mock ==');
{
  const scripts = [...new JSDOM(HTML).window.document.querySelectorAll('script[src]')]
    .map((s) => s.getAttribute('src'));
  for (const mod of ['rules.js', 'checker.js', 'metrics.js', 'underline.js', 'badge.js', 'live.js']) {
    check(`the page loads the real ${mod}`,
      scripts.some((s) => s.endsWith('/' + mod) && s.includes('content')),
      JSON.stringify(scripts));
  }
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
