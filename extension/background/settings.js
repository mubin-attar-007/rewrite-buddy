export const DEFAULTS = {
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
  // Style and clarity suggestions on top of plain correctness.
  styleSuggestions: true,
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
export async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  return mergeDeep(DEFAULTS, stored.settings || {});
}

export async function saveSettings(patch) {
  const next = mergeDeep(await loadSettings(), patch);
  await chrome.storage.local.set({ settings: next });
  return next;
}
