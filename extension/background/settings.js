/* Which set of defaults the stored settings have already seen. A saved
 * settings object holds every switch, not only the ones the user touched, so
 * changing a default below reaches nobody who has ever opened Options -- the
 * old value is in storage and mergeDeep keeps it. Bumping this number applies
 * the change once. See migrate(). */
export const SETTINGS_VERSION = 2;

export const DEFAULTS = {
  settingsVersion: SETTINGS_VERSION,
  provider: 'gemini',
  gemini: {
    apiKey: '',
    model: 'gemini-2.5-flash'
  },
  openrouter: {
    apiKey: '',
    model: 'google/gemini-2.5-flash'
  },
  ollama: {
    endpoint: 'http://localhost:11434',
    model: 'llama3.1:8b'
  },
  builtin: {
    // Chrome's on-device model ignores most knobs; kept for parity.
    enabled: true
  },
  defaultAction: 'fix',
  customInstruction: '',
  autoReplace: false,

  // Live underlines. Spelling runs on-device: no network, no key, no cost.
  liveCheck: true,
  /* Grammar does not, and cannot. Measured on the BEA-2019 benchmark, the
   * on-device checker finds 88% of misspellings and about 1% of the mistakes
   * in punctuation, verbs, articles and prepositions -- more than half of
   * everything a proofreader marks. So when the typing stops, the paragraph
   * goes to the configured model. Switch this off and live checking is
   * entirely local again, with the accuracy that implies. */
  liveGrammar: true,
  // American, British, Canadian or Australian spelling conventions.
  dialect: 'us',
  // Rule ids the user switched off, e.g. ['filler', 'passive'].
  disabledRules: [],
  // Personal dictionary: brand names, jargon, surnames.
  dictionary: [],
  // Suggestions dismissed with "Ignore", kept across sessions.
  ignoredIssues: [],
  /* Style and clarity suggestions on top of plain correctness: wordy phrases,
   * passive voice, long sentences, vague words, hedging.
   *
   * Off by default, and that is a deliberate reversal. A mistake is a fact --
   * "recieve" is misspelled whoever wrote it. Style is an opinion, and an
   * opinion offered unasked in a chat box, a commit message or a search field
   * is nagging. The colours are still here and one switch away for anyone
   * writing prose that wants them. */
  styleSuggestions: false,
  // Hostnames the user switched live checking off for. Per-site control is
  // the setting people actually reach for on a page that misbehaves.
  liveDisabledSites: [],

  // What you are writing and who for. Changes which local rules fire, moves
  // the long-sentence threshold, and steers the rewrite prompt. See goals.js.
  goals: {
    audience: 'general',
    formality: 'neutral',
    domain: 'general',
    intent: 'inform'
  },
  // Tone is read on-device from the text itself, so this costs nothing to
  // leave on. Still a switch: some people find it distracting.
  toneDetection: true
};

function mergeDeep(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object') {
      out[k] = mergeDeep(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

// storage.local, never storage.sync: an API key should not be pushed to
// Google's servers and down onto every machine signed into this profile.
/* Nothing is written back here: a read should not write, and it does not need
 * to. The stored object does not change until the next save, so this reaches
 * the same answer every time until then -- and the next save records the
 * current version, which is what stops a migration the user has since undone
 * from being applied again. */
function migrate(stored, settings) {
  const was = Number.isInteger(stored.settingsVersion) ? stored.settingsVersion : 1;
  if (was < 2 && settings.styleSuggestions === true) {
    /* 2: clarity and style advice went from on to off. Being told a sentence
     * is long, in a chat box, by an extension asked to catch mistakes, is
     * nagging -- and it was on for everyone who installed before this. */
    settings.styleSuggestions = false;
  }
  settings.settingsVersion = SETTINGS_VERSION;
  return settings;
}

export async function loadSettings() {
  const stored = (await chrome.storage.local.get('settings')).settings || {};
  return migrate(stored, mergeDeep(DEFAULTS, stored));
}

export async function saveSettings(patch) {
  const next = mergeDeep(await loadSettings(), patch);
  await chrome.storage.local.set({ settings: next });
  return next;
}
