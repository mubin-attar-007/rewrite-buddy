/* Options page tests.
 *
 * The settings page is where a wrong default or a dropped field does the most
 * quiet damage: the user changes something, it appears to save, and the change
 * never reaches the checker. These tests load the real options.html and the
 * real options.js against a stubbed chrome.storage and assert the round trip.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { DEFAULTS, SETTINGS_VERSION, loadSettings, saveSettings }
  from '../extension/background/settings.js';

const HTML = fs.readFileSync(new URL('../extension/options/options.html', import.meta.url), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

/* --- stub the extension environment before options.js is imported --------- */
let stored = { settings: {} };
const dom = new JSDOM(HTML, { url: 'chrome-extension://test/options/options.html' });

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;

const tabsOpened = [];
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => (key === 'settings' ? { settings: stored.settings } : stored),
      set: async (patch) => { stored = { ...stored, ...patch }; },
    },
  },
  commands: { getAll: async () => ([{ name: 'open-rewrite', shortcut: 'Ctrl+Shift+K' }]) },
  tabs: { create: (opts) => tabsOpened.push(opts.url) },
};

// options.js reads the DOM and settings at import time.
await import('../extension/options/options.js');
await new Promise((r) => setTimeout(r, 20));

const $ = (id) => document.getElementById(id);
const ruleBoxes = () => [...$('rule-switches').querySelectorAll('input[data-rule]')];

console.log('\n== the writing-checks section renders ==');
check('the section exists', /Writing checks/.test(document.body.textContent));
/* 18 = 10 judgement-call rules from rules.js + 8 phrase corrections from
   phrases.js. Asserted as a number on purpose: adding a rule to an engine and
   forgetting to offer a switch for it is silent, and this is the only place
   that notices. */
check('a rule switch is rendered for every rule', ruleBoxes().length === 19,
  'got ' + ruleBoxes().length);
check('every switch carries a rule id', ruleBoxes().every((b) => !!b.dataset.rule));
check('the dialect selector offers four variants',
  $('dialect').options.length === 4, 'got ' + $('dialect').options.length);
check('each rule row explains itself',
  [...$('rule-switches').querySelectorAll('.why')].length === ruleBoxes().length,
  `${[...$('rule-switches').querySelectorAll('.why')].length} hints for ${ruleBoxes().length} rules`);

console.log('\n== rule ids match the engine ==');
{
  // A typo in either list silently disables nothing, or disables the wrong
  // thing, with no error anywhere.
  const idsFrom = (file) => {
    const src = fs.readFileSync(new URL(`../extension/content/${file}`, import.meta.url), 'utf8');
    // Matches both `RULE_IDS: [...]` (inside the exports object in rules.js)
    // and `RULE_IDS = [...]` (a plain const in phrases.js).
    const m = src.match(/\bRULE_IDS\s*[:=]\s*(\[[\s\S]*?\])/);
    return m
      ? JSON.parse(m[1].replace(/'/g, '"').replace(/,(\s*\])/, '$1'))
      : [];
  };
  // Three engines now: judgement calls in rules.js, phrase corrections in
  // phrases.js, the word list in checker.js. The page has to cover all three
  // or a rule becomes unswitchable.
  const declared = [...idsFrom('rules.js'), ...idsFrom('phrases.js'),
    ...idsFrom('checker.js')];
  const inUi = ruleBoxes().map((b) => b.dataset.rule).sort();
  check('the options page lists exactly the engine\'s rules',
    JSON.stringify(inUi) === JSON.stringify([...declared].sort()),
    `ui=${JSON.stringify(inUi)} engine=${JSON.stringify([...declared].sort())}`);
}

console.log('\n== defaults are reflected ==');
check('live checking is on by default', $('live-check').checked === true);
/* Off, deliberately: a misspelling is a fact, a long sentence is an opinion,
   and an opinion nobody asked for in a chat box is nagging. */
check('style suggestions are OFF by default', $('style-suggestions').checked === false);
check('DEFAULTS agrees', DEFAULTS.styleSuggestions === false);
check('dialect defaults to American', $('dialect').value === 'us');
check('every rule is on by default', ruleBoxes().every((b) => b.checked));
check('the dictionary starts empty', $('dictionary').value === '');
check('the per-site list starts empty', $('disabled-sites').value === '');
check('DEFAULTS agrees that live checking is on', DEFAULTS.liveCheck === true);
check('grammar by the model is on by default', $('live-grammar').checked === true);
check('DEFAULTS agrees about that too', DEFAULTS.liveGrammar === true);
check('DEFAULTS ships no disabled rules', DEFAULTS.disabledRules.length === 0);

console.log('\n== saving round-trips every field ==');
{
  $('live-check').checked = true;
  $('live-grammar').checked = false;     // the one field saved as false
  $('dialect').value = 'gb';
  $('style-suggestions').checked = true;
  for (const b of ruleBoxes()) b.checked = b.dataset.rule !== 'filler' && b.dataset.rule !== 'passive';
  $('dictionary').value = 'Grammerly\nSevina\n  spaced  \n\n';
  $('disabled-sites').value = 'mail.google.com\nhttps://docs.google.com/some/path\n';
  $('save').click();
  await new Promise((r) => setTimeout(r, 30));

  const s = stored.settings;
  check('dialect saved', s.dialect === 'gb', s.dialect);
  check('only the unchecked rules are recorded as disabled',
    JSON.stringify([...s.disabledRules].sort()) === JSON.stringify(['filler', 'passive']),
    JSON.stringify(s.disabledRules));
  check('the dictionary is split on lines', s.dictionary.length === 3,
    JSON.stringify(s.dictionary));
  check('dictionary entries are trimmed', s.dictionary.includes('spaced'),
    JSON.stringify(s.dictionary));
  check('blank dictionary lines are dropped', !s.dictionary.includes(''));
  check('a pasted URL is reduced to its hostname',
    s.liveDisabledSites.includes('docs.google.com'),
    JSON.stringify(s.liveDisabledSites));
  check('a plain hostname is kept', s.liveDisabledSites.includes('mail.google.com'));
  check('live checking saved', s.liveCheck === true);
  check('and turning the model off is saved, not dropped', s.liveGrammar === false);
  check('style suggestions saved', s.styleSuggestions === true);
}

console.log('\n== saving does not destroy what it does not own ==');
{
  stored.settings = { ...stored.settings, ignoredIssues: ['spelling:foo', 'filler:basically'] };
  $('save').click();
  await new Promise((r) => setTimeout(r, 30));
  check('dismissed suggestions survive a save',
    (stored.settings.ignoredIssues || []).length === 2,
    JSON.stringify(stored.settings.ignoredIssues));
  check('the API key survives a save',
    typeof stored.settings.gemini?.apiKey === 'string');
}

console.log('\n== restoring dismissed suggestions ==');
{
  stored.settings = { ...stored.settings, ignoredIssues: ['spelling:foo', 'filler:basically'] };
  $('clear-ignored').click();
  await new Promise((r) => setTimeout(r, 30));
  check('the dismissed list is emptied',
    (stored.settings.ignoredIssues || []).length === 0,
    JSON.stringify(stored.settings.ignoredIssues));
  check('and the user is told how many came back',
    /Restored 2 dismissed suggestions\./.test($('ignored-out').textContent),
    $('ignored-out').textContent);
}

console.log('\n== switches that cannot apply are shown as inapplicable ==');
{
  $('style-suggestions').checked = false;
  $('style-suggestions').dispatchEvent(new dom.window.Event('change'));
  const styleRow = ruleBoxes().find((b) => b.dataset.rule === 'filler');
  const correctnessRow = ruleBoxes().find((b) => b.dataset.rule === 'dialect');
  check('style rules grey out when style suggestions are off', styleRow.disabled === true);
  check('correctness rules stay available', correctnessRow.disabled === false);

  $('live-check').checked = false;
  $('live-check').dispatchEvent(new dom.window.Event('change'));
  check('everything greys out when live checking is off',
    ruleBoxes().every((b) => b.disabled) && $('dialect').disabled === true);

  $('live-check').checked = true;
  $('style-suggestions').checked = true;
  $('live-check').dispatchEvent(new dom.window.Event('change'));
  check('and comes back when it is switched on',
    ruleBoxes().every((b) => !b.disabled) && $('dialect').disabled === false);
}

console.log('\n== the saved shape is what the checker expects ==');
{
  const w = new JSDOM('<!DOCTYPE html>', { runScripts: 'outside-only' }).window;
  for (const f of ['rules', 'checker']) {
    w.eval(fs.readFileSync(new URL(`../extension/content/${f}.js`, import.meta.url), 'utf8'));
  }
  $('dialect').value = 'gb';
  for (const b of ruleBoxes()) b.checked = b.dataset.rule !== 'filler';
  $('dictionary').value = 'Sevina';
  $('save').click();
  await new Promise((r) => setTimeout(r, 30));
  const s = stored.settings;

  const opts = {
    dialect: s.dialect,
    dictionary: s.dictionary,
    disabledRules: s.disabledRules,
    style: s.styleSuggestions === true,
  };
  const issues = w.__rbChecker.check('Sevina basically uses the color red.', opts);
  check('the dialect setting reaches the engine',
    issues.some((i) => i.rule === 'dialect' && i.replacements[0] === 'colour'),
    JSON.stringify(issues.map((i) => i.rule)));
  check('the disabled rule reaches the engine',
    !issues.some((i) => i.rule === 'filler'),
    JSON.stringify(issues.map((i) => i.rule)));
  check('the dictionary reaches the engine',
    !issues.some((i) => i.text === 'Sevina'));
}

console.log('\n== hotkey wiring ==');
check('the hotkey is read from the browser, not hard-coded',
  $('hk').textContent === 'Ctrl+Shift+K', $('hk').textContent);
$('shortcuts').click();
check('the change-hotkey button opens Chrome\'s own shortcuts page',
  tabsOpened.includes('chrome://extensions/shortcuts'), JSON.stringify(tabsOpened));

console.log('\n== a changed default reaches someone who already saved ==');
{
  /* The bug this guards: flipping a default in settings.js changes nothing for
     anyone who has ever clicked Save, because their stored object holds the
     old value for every switch and mergeDeep rightly keeps it. */
  const keep = stored;

  stored = { settings: { styleSuggestions: true, dialect: 'gb' } };
  let s = await loadSettings();
  check('style advice saved by an older version is switched off',
    s.styleSuggestions === false, JSON.stringify(s.styleSuggestions));
  check('nothing else the user chose is touched', s.dialect === 'gb', s.dialect);
  check('the settings now record which defaults they have seen',
    s.settingsVersion === SETTINGS_VERSION, String(s.settingsVersion));

  stored = { settings: { settingsVersion: SETTINGS_VERSION, styleSuggestions: true } };
  s = await loadSettings();
  check('style advice switched on since then is left alone',
    s.styleSuggestions === true, JSON.stringify(s.styleSuggestions));

  stored = { settings: {} };
  check('a fresh install starts with style advice off',
    (await loadSettings()).styleSuggestions === false);
  check('and DEFAULTS agrees', DEFAULTS.styleSuggestions === false);

  stored = { settings: { styleSuggestions: true } };
  await saveSettings({ styleSuggestions: true });
  check('turning it back on in Options survives the next load',
    (await loadSettings()).styleSuggestions === true,
    JSON.stringify(stored.settings));

  stored = { settings: { settingsVersion: 'two', styleSuggestions: true } };
  check('a nonsense version counts as the oldest one',
    (await loadSettings()).styleSuggestions === false);

  stored = keep;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
