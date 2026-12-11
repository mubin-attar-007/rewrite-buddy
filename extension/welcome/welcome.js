/* Welcome page behaviour.
 *
 * The demo box above is driven by the real content modules, which this page
 * loads directly — there is no mock. All this file does is report whether a
 * key is set and wire the three buttons.
 */
import { loadSettings } from '../background/settings.js';

const $ = (id) => document.getElementById(id);

const settings = await loadSettings();

/* --- the real hotkey, not a guess --------------------------------------- */
/* Read first, because the key message below must not promise that the hotkey
 * is "ready to use" when Chrome has assigned no shortcut to press. */
let shortcut = '';
try {
  const commands = await chrome.commands.getAll();
  shortcut = commands.find((c) => c.name === 'rewrite-selection')?.shortcut || '';
} catch {
  shortcut = 'Ctrl+Shift+K';   // the suggested key, when the API is unavailable
}
const hasShortcut = !!shortcut;

if (hasShortcut) {
  $('hotkey').textContent = shortcut;
} else {
  /* Chrome silently leaves a suggested key unassigned when something else
   * already owns it. "press [not set] to rewrite it" reads as a broken key
   * cap, so swap the key for a phrase and put the fix underneath. */
  $('hotkey').hidden = true;
  $('hotkeyalt').hidden = false;
  $('nohotkey').hidden = false;
}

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
  state.textContent = hasShortcut
    ? 'A key is already set. The rewrite hotkey is ready to use.'
    : 'A key is already set — all that is missing is a shortcut to press.';
  state.className = 'keystate ok';
  $('setup').textContent = 'Change the key';
} else {
  state.textContent = hasShortcut
    ? 'No key yet, so the rewrite hotkey will not work.'
    : 'No key yet, so the rewrite will not work.';
  state.className = 'keystate missing';
}

/* --- buttons ------------------------------------------------------------ */
$('setup').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('pickhotkey').addEventListener('click', () =>
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
$('shortcuts').addEventListener('click', () =>
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

/* The demo only teaches anything if the engine is actually running on it. */
const demo = $('demo');
if (demo && window.__rbLiveApi) {
  demo.focus();
  demo.setSelectionRange(0, 0);
}
