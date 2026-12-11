/* Settings page: the controls, not just the round trip.
 *
 * options.test.mjs covers the writing-checks half and proves settings survive
 * a save. It never touches the other half -- the provider picker, the key
 * fields, Show/Hide, and Test connection -- which is the half a new user meets
 * first and the half that fails loudest when it is wrong. An audit of the page
 * found 14 of its 22 controls were referenced by no test at all.
 *
 * Every scenario gets its own DOM: options.js reads the page at import time,
 * so a cache-busting query gives each one a fresh evaluation.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const HTML = fs.readFileSync(new URL('../extension/options/options.html', import.meta.url), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

let bust = 0;
async function open({ settings = {}, fetchImpl = null } = {}) {
  const dom = new JSDOM(HTML, { url: 'chrome-extension://test/options/options.html' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  let stored = { settings: { ...settings } };
  const opened = [];
  globalThis.chrome = {
    storage: {
      local: {
        get: async (k) => (k === 'settings' ? { settings: stored.settings } : stored),
        set: async (p) => { stored = { ...stored, ...p }; },
      },
    },
    commands: { getAll: async () => ([{ name: 'rewrite-selection', shortcut: 'Ctrl+Shift+K' }]) },
    tabs: { create: (o) => opened.push(o.url) },
  };
  const fetched = [];
  globalThis.fetch = async (url, init) => {
    fetched.push({ url: String(url), init });
    if (!fetchImpl) throw new Error('no network in tests');
    return fetchImpl(String(url), init);
  };

  await import(`../extension/options/options.js?v=${++bust}`);
  await new Promise((r) => setTimeout(r, 25));
  const $ = (id) => dom.window.document.getElementById(id);
  return { dom, $, opened, fetched, saved: () => stored.settings };
}

const json = (body, status = 200) => async () => ({
  ok: status >= 200 && status < 300, status,
  json: async () => body, text: async () => JSON.stringify(body),
});

console.log('== the provider picker shows one panel at a time ==');
{
  const { $ } = await open({ settings: { provider: 'gemini' } });
  const on = () => [...document.querySelectorAll('.panel')].filter((p) => p.classList.contains('on'));
  check('exactly one provider panel is visible', on().length === 1, String(on().length));
  check('it is the one for the saved provider', on()[0]?.dataset.for === 'gemini', on()[0]?.dataset.for);

  $('provider').value = 'ollama';
  $('provider').dispatchEvent(new window.Event('change'));
  check('switching provider switches the panel', on()[0]?.dataset.for === 'ollama', on()[0]?.dataset.for);
  check('still only one panel', on().length === 1, String(on().length));
  check('the button is labelled for a network test', $('test').textContent === 'Test connection',
    $('test').textContent);

  $('provider').value = 'chrome-builtin';
  $('provider').dispatchEvent(new window.Event('change'));
  check('the on-device provider asks about availability instead',
    $('test').textContent === 'Check availability', $('test').textContent);
}

console.log('\n== keys are hidden until you ask ==');
{
  const { $ } = await open({ settings: { gemini: { apiKey: 'AIzaSECRETSECRETSECRET' } } });
  check('the Gemini key starts masked', $('gm-key').type === 'password', $('gm-key').type);
  check('the OpenRouter key starts masked', $('or-key').type === 'password', $('or-key').type);
  $('gm-reveal').click();
  check('Show reveals it', $('gm-key').type === 'text', $('gm-key').type);
  check('and the button now says Hide', $('gm-reveal').textContent === 'Hide', $('gm-reveal').textContent);
  $('gm-reveal').click();
  check('Hide masks it again', $('gm-key').type === 'password', $('gm-key').type);
  check('the button goes back to Show', $('gm-reveal').textContent === 'Show', $('gm-reveal').textContent);
  $('or-reveal').click();
  check('the OpenRouter field toggles independently',
    $('or-key').type === 'text' && $('gm-key').type === 'password',
    `${$('or-key').type}/${$('gm-key').type}`);
}

console.log('\n== Test connection says something useful in every case ==');
{
  const { $, fetched } = await open({ settings: { provider: 'gemini', gemini: { apiKey: '' } } });
  $('test').click();
  await new Promise((r) => setTimeout(r, 20));
  check('with no key it does not call the network', fetched.length === 0, JSON.stringify(fetched));
  check('and it says to paste one', /paste an api key/i.test($('test-out').textContent),
    $('test-out').textContent);
  check('the message is marked as a failure', $('test-out').className.includes('bad'),
    $('test-out').className);
  check('the button is usable again', $('test').disabled === false);
}
{
  const models = { models: [
    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ] };
  const { $, fetched } = await open({
    settings: { provider: 'gemini', gemini: { apiKey: 'AIzaGOODKEY', model: 'gemini-2.5-flash' } },
    fetchImpl: json(models),
  });
  $('test').click();
  await new Promise((r) => setTimeout(r, 30));
  check('it asks Google for the model list',
    /generativelanguage\.googleapis\.com/.test(fetched[0]?.url || ''), fetched[0]?.url);
  check('it sends the key in the header, never the URL',
    !!fetched[0]?.init?.headers?.['x-goog-api-key'] && !/AIza/.test(fetched[0]?.url || ''),
    fetched[0]?.url);
  check('a working key is reported as working', /key works/i.test($('test-out').textContent),
    $('test-out').textContent);
  check('it names the model that was checked', /gemini-2\.5-flash/.test($('test-out').textContent),
    $('test-out').textContent);
  check('embedding-only models are not offered as text models',
    !/embedding/.test($('test-out').textContent), $('test-out').textContent);
  check('the result is marked ok', $('test-out').className.includes('ok'), $('test-out').className);
}
{
  const models = { models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }] };
  const { $ } = await open({
    settings: { provider: 'gemini', gemini: { apiKey: 'AIzaGOODKEY', model: 'gemini-9-imaginary' } },
    fetchImpl: json(models),
  });
  $('test').click();
  await new Promise((r) => setTimeout(r, 30));
  check('a key that works with the wrong model says so',
    /not available/i.test($('test-out').textContent), $('test-out').textContent);
  check('and suggests one that would work', /gemini-2\.5-pro/.test($('test-out').textContent),
    $('test-out').textContent);
}
{
  const { $ } = await open({
    settings: { provider: 'gemini', gemini: { apiKey: 'AIzaBADKEY' } },
    fetchImpl: json({ error: 'nope' }, 403),
  });
  $('test').click();
  await new Promise((r) => setTimeout(r, 30));
  check('a rejected key is explained, not shown as a status code',
    /rejected/i.test($('test-out').textContent) && !/403/.test($('test-out').textContent),
    $('test-out').textContent);
  check('it says where to get a good one', /aistudio/i.test($('test-out').textContent),
    $('test-out').textContent);
}
{
  const { $ } = await open({
    settings: { provider: 'gemini', gemini: { apiKey: 'AIzaGOODKEY' } },
    fetchImpl: async () => { throw new Error('Failed to fetch'); },
  });
  $('test').click();
  await new Promise((r) => setTimeout(r, 30));
  check('a network failure is surfaced rather than swallowed',
    $('test-out').textContent.trim().length > 0, $('test-out').textContent);
  check('the button is re-enabled even after a throw', $('test').disabled === false);
}

console.log('\n== the rewrite settings round-trip ==');
{
  const { $, saved } = await open({ settings: {} });
  $('provider').value = 'openrouter';
  $('provider').dispatchEvent(new window.Event('change'));
  // Shaped like a real key so the round-trip is realistic. prepare_to_share.py
  // scans line by line, so the word that marks it must sit on the same line.
  $('or-key').value = 'sk-or-v1-TESTTESTTESTTESTTESTTESTTESTTEST';  // a fake key
  $('or-model').value = 'anthropic/claude-3.5-haiku';
  $('gm-key').value = 'AIzaKEEPME';
  $('gm-model').value = 'gemini-2.5-pro';
  $('ol-endpoint').value = 'http://127.0.0.1:11434';
  $('ol-model').value = 'llama3.1';
  $('default-action').value = $('default-action').options[1].value;
  $('custom-instruction').value = 'Keep it under 20 words.';
  $('auto-replace').checked = true;
  $('tone-detection').checked = false;
  $('save').click();
  await new Promise((r) => setTimeout(r, 30));
  const s = saved();
  check('the provider saved', s.provider === 'openrouter', s.provider);
  check('the OpenRouter key saved', s.openrouter?.apiKey?.startsWith('sk-or-v1-'), JSON.stringify(s.openrouter));
  check('the OpenRouter model saved', s.openrouter?.model === 'anthropic/claude-3.5-haiku');
  check('the Gemini key is kept even though another provider is active',
    s.gemini?.apiKey === 'AIzaKEEPME', JSON.stringify(s.gemini));
  check('the Gemini model is kept too', s.gemini?.model === 'gemini-2.5-pro');
  check('the Ollama endpoint saved', s.ollama?.endpoint === 'http://127.0.0.1:11434', JSON.stringify(s.ollama));
  check('the Ollama model saved', s.ollama?.model === 'llama3.1');
  check('the default action saved', s.defaultAction === $('default-action').options[1].value, s.defaultAction);
  check('the custom instruction saved', s.customInstruction === 'Keep it under 20 words.', s.customInstruction);
  check('auto-replace saved as true', s.autoReplace === true, String(s.autoReplace));
  check('tone detection saved as false', s.toneDetection === false, String(s.toneDetection));
  check('the save was confirmed on screen', $('save-out').textContent.trim().length > 0,
    $('save-out').textContent);
}

console.log('\n== saving without a key warns instead of pretending ==');
{
  const { $ } = await open({ settings: { provider: 'gemini', gemini: { apiKey: '' } } });
  $('save').click();
  await new Promise((r) => setTimeout(r, 30));
  check('it warns that the rewrite half will not work',
    /key/i.test($('save-out').textContent), $('save-out').textContent);
}

console.log('\n== the shortcut row ==');
{
  const { $, opened } = await open({});
  check('the real shortcut is shown, not a guess', $('hk').textContent === 'Ctrl+Shift+K',
    $('hk').textContent);
  $('shortcuts').click();
  check('the button opens Chrome\'s shortcut page',
    opened.includes('chrome://extensions/shortcuts'), JSON.stringify(opened));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
