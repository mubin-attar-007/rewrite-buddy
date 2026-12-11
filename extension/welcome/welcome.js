/* Welcome page behaviour.
 *
 * The demo box above is driven by the real content modules, which this page
 * loads directly — there is no mock. All this file does is report whether a
 * key is set and wire the three buttons.
 */
import { loadSettings } from '../background/settings.js';

const $ = (id) => document.getElementById(id);

const settings = await loadSettings();

/* --- is the rewrite half usable yet? ------------------------------------ */
const provider = settings.provider || 'gemini';
const needsKey = provider === 'gemini' || provider === 'openrouter';
const hasKey = !!(settings[provider]?.apiKey || '').trim();
const state = $('keystate');

if (!needsKey) {
  state.textContent = `Set up to use ${provider}, which needs no key.`;
  state.className = 'keystate ok';
  $('setup').textContent = 'Change provider';
} else if (hasKey) {
  // Never print the key, not even partially, on a page like this.
  state.textContent = 'A key is already set. The rewrite hotkey is ready to use.';
  state.className = 'keystate ok';
  $('setup').textContent = 'Change the key';
} else {
  state.textContent = 'No key yet, so the rewrite hotkey will not work.';
  state.className = 'keystate missing';
}

/* --- the real hotkey, not a guess --------------------------------------- */
try {
  const commands = await chrome.commands.getAll();
  const rewrite = commands.find((c) => c.name === 'rewrite-selection');
  $('hotkey').textContent = rewrite?.shortcut || 'the rewrite hotkey (not set)';
} catch {
  $('hotkey').textContent = 'Ctrl+Shift+K';
}

/* --- buttons ------------------------------------------------------------ */
$('setup').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('shortcuts').addEventListener('click', () =>
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

/* The demo only teaches anything if the engine is actually running on it. */
const demo = $('demo');
if (demo && window.__rbLiveApi) {
  demo.focus();
  demo.setSelectionRange(0, 0);
}
