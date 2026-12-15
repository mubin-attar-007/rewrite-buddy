import { DEFAULTS, loadSettings, saveSettings } from '../background/settings.js';
import { ACTIONS } from '../background/prompts.js';

const $ = (id) => document.getElementById(id);

const el = {
  provider: $('provider'),
  gmKey: $('gm-key'),
  gmReveal: $('gm-reveal'),
  gmModel: $('gm-model'),
  orKey: $('or-key'),
  orReveal: $('or-reveal'),
  orModel: $('or-model'),
  olEndpoint: $('ol-endpoint'),
  olModel: $('ol-model'),
  defaultAction: $('default-action'),
  customInstruction: $('custom-instruction'),
  autoReplace: $('auto-replace'),
  test: $('test'),
  testOut: $('test-out'),
  save: $('save'),
  saveOut: $('save-out'),
  shortcuts: $('shortcuts'),
  hk: $('hk'),
  liveCheck: $('live-check'),
  liveGrammar: $('live-grammar'),
  dialect: $('dialect'),
  styleSuggestions: $('style-suggestions'),
  ruleSwitches: $('rule-switches'),
  dictionary: $('dictionary'),
  disabledSites: $('disabled-sites'),
  clearIgnored: $('clear-ignored'),
  ignoredOut: $('ignored-out'),
  toneDetection: $('tone-detection'),
  goalFields: $('goal-fields'),
  goalEffect: $('goal-effect')
};

/* Every switchable check, with a one-line reason so the list is readable
 * without knowing the rule ids. Order is roughly most to least used. */
const RULES = [
  ['spelling', 'Misspellings', 'checks every word against a 275,000-word list'],
  ['dialect', 'Regional spelling', 'colour vs color, organise vs organize'],
  ['punctuation', 'Punctuation', 'repeated marks, missing comma after “However”'],
  ['wordiness', 'Wordy phrases', '“in order to” becomes “to”'],
  ['formal', 'Plainer alternatives', '“utilize” becomes “use”'],
  ['passive', 'Passive voice', '“was written by the team”'],
  ['long-sentence', 'Over-long sentences', 'flags sentences past 30 words'],
  ['filler', 'Filler words', '“basically”, “actually”, “literally”'],
  ['hedge', 'Hedging', '“I think”, “in my opinion”'],
  ['intensifier', 'Weak intensifiers', '“very good” becomes “excellent”'],
  ['vocabulary', 'Vague words', '“thing”, “good”, “stuff”'],
  ['eggcorn', 'Misheard phrases', '“for all intensive purposes”, “mute point”'],
  ['modal-of', '“would of”', 'should be “would have”'],
  ['compound', 'Split compounds', '“straight forward” is one word'],
  ['hyphenation', 'Hyphens and run-ons', '“web site” becomes “website”'],
  ['collocation', 'Wrong preposition', '“comprised of”, “based off of”'],
  ['redundancy', 'Saying it twice', '“ATM machine”, “end result”'],
  ['ordinal', 'Number endings', '“22th” becomes “22nd”'],
  ['decade', 'Decades', '“1990’s” becomes “1990s”']
];

/* goals.js is loaded as a classic script by options.html, so it arrives on
 * `window` rather than through an import. Declared up here with the other
 * constants because `buildGoalFields()` runs during load, and a `const` further
 * down the file is in its temporal dead zone at that point -- which is exactly
 * the error this replaced. */
const GOALS = window.__rbGoals || null;

const OPT_IN_LABEL = (id) => ({
  contraction: 'contractions',
  'casual-word': 'casual words',
  'first-person': 'first person ("I", "my")'
}[id] || id);

/* A list of what is OFF is the right thing to persist: a rule added in a later
 * version is then on by default instead of silently disabled. */
function buildRuleSwitches() {
  for (const [id, label, why] of RULES) {
    const row = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.rule = id;
    const text = document.createElement('span');
    text.textContent = label;
    const note = document.createElement('span');
    note.className = 'why';
    note.textContent = why;
    text.appendChild(note);
    row.append(box, text);
    el.ruleSwitches.appendChild(row);
  }
}

const ruleBoxes = () => [...el.ruleSwitches.querySelectorAll('input[data-rule]')];

const linesToList = (value) => value.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

function status(node, text, kind) {
  node.textContent = text;
  node.className = 'result' + (kind ? ' ' + kind : '');
}

function showPanels() {
  const p = el.provider.value;
  document.querySelectorAll('.panel').forEach((n) => n.classList.toggle('on', n.dataset.for === p));
  el.test.textContent = p === 'chrome-builtin' ? 'Check availability' : 'Test connection';
  status(el.testOut, '');
}

/* --------------------------------- load ---------------------------------- */

for (const a of ACTIONS) {
  const o = document.createElement('option');
  o.value = a.id;
  o.textContent = a.label + ' \u2014 ' + a.hint;
  el.defaultAction.appendChild(o);
}

const settings = await loadSettings();
el.provider.value = settings.provider;
el.gmKey.value = settings.gemini.apiKey;
el.gmModel.value = settings.gemini.model;
el.gmModel.placeholder = DEFAULTS.gemini.model;
el.orKey.value = settings.openrouter.apiKey;
el.orModel.value = settings.openrouter.model;
el.orModel.placeholder = DEFAULTS.openrouter.model;
el.olEndpoint.value = settings.ollama.endpoint;
el.olEndpoint.placeholder = DEFAULTS.ollama.endpoint;
el.olModel.value = settings.ollama.model;
el.olModel.placeholder = DEFAULTS.ollama.model;
el.defaultAction.value = settings.defaultAction;
el.customInstruction.value = settings.customInstruction;
el.autoReplace.checked = settings.autoReplace;

buildRuleSwitches();
buildGoalFields();
el.liveCheck.checked = settings.liveCheck !== false;
el.liveGrammar.checked = settings.liveGrammar !== false;
el.toneDetection.checked = settings.toneDetection !== false;
el.dialect.value = settings.dialect || 'us';
el.styleSuggestions.checked = settings.styleSuggestions !== false;
const offRules = new Set(settings.disabledRules || []);
for (const box of ruleBoxes()) box.checked = !offRules.has(box.dataset.rule);
el.dictionary.value = (settings.dictionary || []).join('\n');
el.disabledSites.value = (settings.liveDisabledSites || []).join('\n');

// Style suggestions being off makes the style rows meaningless, so show that.
function syncStyleRows() {
  /* `redundancy` is the only phrase rule behind this switch: "ATM machine" is a
   * style note, while "would of" and "22th" are plain errors and belong with
   * spelling, which this switch has never governed. */
  const styleRules = new Set(['wordiness', 'formal', 'passive', 'long-sentence',
    'filler', 'hedge', 'intensifier', 'vocabulary', 'redundancy']);
  const on = el.styleSuggestions.checked && el.liveCheck.checked;
  for (const box of ruleBoxes()) {
    const isStyle = styleRules.has(box.dataset.rule);
    box.disabled = isStyle ? !on : !el.liveCheck.checked;
    box.parentElement.style.opacity = box.disabled ? '.45' : '';
  }
  el.dialect.disabled = !el.liveCheck.checked;
  // Grammar is a kind of underline: with the underlines off it has nothing to do.
  el.liveGrammar.disabled = !el.liveCheck.checked;
  el.styleSuggestions.disabled = !el.liveCheck.checked;
}
el.styleSuggestions.addEventListener('change', syncStyleRows);
el.liveCheck.addEventListener('change', syncStyleRows);
syncStyleRows();

/* ---------------------------------- goals --------------------------------- */

function buildGoalFields() {
  if (!GOALS) {
    el.goalFields.textContent = 'Goals are unavailable.';
    return;
  }
  const saved = GOALS.normalise(settings.goals);
  for (const field of GOALS.FIELDS) {
    const row = document.createElement('label');
    row.className = 'row';
    const lab = document.createElement('span');
    lab.className = 'lab';
    lab.textContent = field.label;
    const sel = document.createElement('select');
    sel.dataset.goal = field.id;
    for (const option of field.options) {
      const o = document.createElement('option');
      o.value = option.id;
      o.textContent = option.label + ' \u2014 ' + option.hint;
      sel.appendChild(o);
    }
    sel.value = saved[field.id];
    sel.addEventListener('change', syncGoalEffect);
    row.append(lab, sel);
    el.goalFields.appendChild(row);
  }
  syncGoalEffect();
}

function goalBoxes() {
  return [...el.goalFields.querySelectorAll('select[data-goal]')];
}

function currentGoals() {
  const out = {};
  for (const sel of goalBoxes()) out[sel.dataset.goal] = sel.value;
  return out;
}

/* The point of this line is that a goal must never change behaviour silently.
 * If "Creative" quietly stops eight checks from running, a user who later
 * wonders why passive voice is not flagged has no way to find out. */
function syncGoalEffect() {
  if (!GOALS) return;
  const userOff = [...ruleBoxes()].filter((b) => !b.checked).map((b) => b.dataset.rule);
  const info = GOALS.explain(currentGoals(), { disabledRules: userOff });
  const label = (id) => (RULES.find((r) => r[0] === id)?.[1] || id).toLowerCase();
  const parts = [];
  if (info.silencedByGoals.length) {
    parts.push('Turns off: ' + info.silencedByGoals.map(label).join(', ') + '.');
  }
  if (info.addedByGoals.length) {
    parts.push('Turns on: ' + info.addedByGoals.map(OPT_IN_LABEL).join(', ') + '.');
  }
  if (info.maxSentenceWords != null) {
    parts.push(`Flags sentences past ${info.maxSentenceWords} words.`);
  }
  el.goalEffect.textContent = parts.length
    ? parts.join(' ')
    : 'These goals change nothing on their own.';
}

el.styleSuggestions.addEventListener('change', syncGoalEffect);

el.clearIgnored.addEventListener('click', async () => {
  const count = (await loadSettings()).ignoredIssues?.length || 0;
  await saveSettings({ ignoredIssues: [] });
  status(el.ignoredOut,
    count ? `Restored ${count} dismissed suggestion${count === 1 ? '' : 's'}.`
          : 'Nothing was dismissed.', 'ok');
});
showPanels();

chrome.commands.getAll().then((cmds) => {
  const c = cmds.find((x) => x.name === 'rewrite-selection');
  if (c) el.hk.textContent = c.shortcut || 'not set';
});

/* --------------------------------- save ---------------------------------- */

el.provider.addEventListener('change', showPanels);

function wireReveal(input, button) {
  button.addEventListener('click', () => {
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    button.textContent = hidden ? 'Hide' : 'Show';
  });
}
wireReveal(el.gmKey, el.gmReveal);

el.orReveal.addEventListener('click', () => {
  const hidden = el.orKey.type === 'password';
  el.orKey.type = hidden ? 'text' : 'password';
  el.orReveal.textContent = hidden ? 'Hide' : 'Show';
});

el.shortcuts.addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

function collect() {
  return {
    provider: el.provider.value,
    gemini: {
      apiKey: el.gmKey.value.trim(),
      model: el.gmModel.value.trim() || DEFAULTS.gemini.model
    },
    openrouter: {
      apiKey: el.orKey.value.trim(),
      model: el.orModel.value.trim() || DEFAULTS.openrouter.model
    },
    ollama: {
      endpoint: el.olEndpoint.value.trim() || DEFAULTS.ollama.endpoint,
      model: el.olModel.value.trim() || DEFAULTS.ollama.model
    },
    defaultAction: el.defaultAction.value,
    customInstruction: el.customInstruction.value.trim(),
    autoReplace: el.autoReplace.checked,
    liveCheck: el.liveCheck.checked,
    liveGrammar: el.liveGrammar.checked,
    dialect: el.dialect.value,
    styleSuggestions: el.styleSuggestions.checked,
    disabledRules: ruleBoxes().filter((b) => !b.checked).map((b) => b.dataset.rule),
    dictionary: linesToList(el.dictionary.value),
    liveDisabledSites: linesToList(el.disabledSites.value)
      .map((h) => h.replace(/^https?:\/\//, '').replace(/\/.*$/, '')),
    toneDetection: el.toneDetection.checked,
    goals: currentGoals()
  };
}

el.save.addEventListener('click', async () => {
  const next = collect();
  if (next.provider === 'gemini' && !next.gemini.apiKey) {
    status(el.saveOut, 'Saved, but Gemini needs an API key to work.', 'bad');
  } else if (next.provider === 'openrouter' && !next.openrouter.apiKey) {
    status(el.saveOut, 'Saved, but OpenRouter needs an API key to work.', 'bad');
  } else {
    status(el.saveOut, 'Saved.', 'ok');
  }
  await saveSettings(next);
  el.gmModel.value = next.gemini.model;
  el.orModel.value = next.openrouter.model;
  el.olEndpoint.value = next.ollama.endpoint;
  el.olModel.value = next.ollama.model;
  setTimeout(() => status(el.saveOut, ''), 2600);
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    el.save.click();
  }
});

/* --------------------------------- test ---------------------------------- */

async function testGemini() {
  const key = el.gmKey.value.trim();
  if (!key) throw new Error('Paste an API key first.');

  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
    headers: { 'x-goog-api-key': key }
  });
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new Error('That key was rejected. Check you copied all of it from aistudio.google.com/apikey.');
  }
  if (!res.ok) throw new Error('Gemini returned ' + res.status + '.');

  const body = await res.json();
  const usable = (body.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name).replace(/^models\//, ''))
    .filter((n) => !/embedding|aqa|imagen|veo|tts/i.test(n));

  if (!usable.length) throw new Error('Key works, but no text models are available to it.');

  const want = el.gmModel.value.trim().replace(/^models\//, '');
  if (want && !usable.includes(want)) {
    const near = usable.filter((n) => /flash|pro/.test(n)).slice(0, 5);
    return 'Key works, but "' + want + '" is not available. Try one of: ' + (near.length ? near : usable.slice(0, 5)).join(', ');
  }
  return 'Key works \u2014 "' + want + '" is available (' + usable.length + ' text models in total).';
}

async function testOpenRouter() {
  const key = el.orKey.value.trim();
  if (!key) throw new Error('Paste an API key first.');
  const res = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: 'Bearer ' + key }
  });
  if (res.status === 401 || res.status === 403) throw new Error('That key was rejected.');
  if (!res.ok) throw new Error('OpenRouter returned ' + res.status + '.');
  const body = await res.json();
  const data = body && body.data;
  const limit = data && data.limit;
  const used = (data && data.usage) || 0;
  const left =
    limit == null
      ? 'no spend limit set'
      : '$' + Math.max(0, limit - used).toFixed(2) + ' of $' + Number(limit).toFixed(2) + ' left';
  return 'Key works \u2014 ' + left + '.';
}

async function testOllama() {
  const base = (el.olEndpoint.value.trim() || DEFAULTS.ollama.endpoint).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(base + '/api/tags');
  } catch {
    throw new Error('Cannot reach ' + base + '. Is Ollama running? Try OLLAMA_ORIGINS="*".');
  }
  if (!res.ok) throw new Error('Ollama returned ' + res.status + '.');
  const body = await res.json();
  const names = (body.models || []).map((m) => m.name);
  if (!names.length) throw new Error('Ollama is running but has no models. Try: ollama pull llama3.1:8b');
  const want = el.olModel.value.trim();
  if (want && !names.includes(want)) {
    return 'Connected, but "' + want + '" is not installed. Available: ' + names.slice(0, 6).join(', ');
  }
  return 'Connected \u2014 ' + names.length + ' model' + (names.length === 1 ? '' : 's') + ' available.';
}

async function testBuiltin() {
  const api = self.LanguageModel || (self.ai && (self.ai.languageModel || self.ai.assistant));
  if (!api) throw new Error('Not available in this Chrome build. Use OpenRouter or Ollama.');
  let avail = 'available';
  if (typeof api.availability === 'function') avail = await api.availability();
  else if (typeof api.capabilities === 'function') {
    const caps = await api.capabilities();
    avail = caps && caps.available;
  }
  if (avail === 'unavailable' || avail === 'no') throw new Error('This device cannot run the on-device model.');
  if (avail === 'downloading') throw new Error('Chrome is still downloading the model. Try again shortly.');
  if (avail === 'downloadable' || avail === 'after-download') {
    return 'Supported, but the model is not downloaded yet. First use will fetch it.';
  }
  return 'On-device model is ready.';
}

el.test.addEventListener('click', async () => {
  el.test.disabled = true;
  status(el.testOut, 'Checking\u2026', 'wait');
  try {
    const p = el.provider.value;
    let msg;
    if (p === 'gemini') msg = await testGemini();
    else if (p === 'openrouter') msg = await testOpenRouter();
    else if (p === 'ollama') msg = await testOllama();
    else msg = await testBuiltin();
    const soft = /not installed|not downloaded|no spend limit|is not available/.test(msg);
    status(el.testOut, msg, soft ? 'wait' : 'ok');
  } catch (e) {
    status(el.testOut, String(e.message || e), 'bad');
  } finally {
    el.test.disabled = false;
  }
});
