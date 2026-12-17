/* Toolbar popup.
 *
 * Reads the active tab's hostname under `activeTab`, which the browser grants
 * when the user opens this popup — so the extension needs no standing `tabs`
 * permission to know which site the toggle applies to.
 */
import { loadSettings, saveSettings } from '../background/settings.js';

const $ = (id) => document.getElementById(id);

const el = {
  count: $('count'),
  unavailable: $('unavailable'),
  controls: $('controls'),
  site: $('site'),
  host: $('host'),
  global: $('global'),
  dialect: $('dialect'),
  options: $('options'),
  shortcuts: $('shortcuts'),
  hotkey: $('hotkey'),
  tone: $('tone'),
};

/* Pages where no extension may inject a content script. Saying so is better
 * than showing a toggle that silently does nothing. */
const BLOCKED = /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;

function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function setControlsEnabled(on) {
  for (const node of [el.site, el.global, el.dialect]) node.disabled = !on;
}

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const url = tab?.url || '';
const host = hostnameOf(url);
const settings = await loadSettings();

/* --- global state ------------------------------------------------------- */
el.global.checked = settings.liveCheck !== false;
el.dialect.value = settings.dialect || 'us';

/* --- per-site state ----------------------------------------------------- */
const disabledSites = new Set(settings.liveDisabledSites || []);
el.host.textContent = host || url || 'this page';
el.site.checked = !!host && !disabledSites.has(host);

if (BLOCKED.test(url) || !host) {
  el.unavailable.hidden = false;
  el.unavailable.textContent =
    'Browsers do not let extensions run on this page, so nothing is checked here. ' +
    'Open an ordinary web page to use Rewrite Buddy.';
  setControlsEnabled(false);
  el.global.disabled = false;      // the global switch is still meaningful
} else if (!el.global.checked) {
  el.site.disabled = true;
  el.dialect.disabled = true;
}

/* --- live count from the page ------------------------------------------- */
/* The content script owns the current issue list, so ask it. It will not
 * answer on a page where it never loaded, which is not an error. */
/* Deliberately a function, called at the bottom of this file and never
 * awaited. Every `await` up here is module evaluation, and the change
 * handlers further down are not attached until it finishes -- so a wait of
 * nearly a second, which is what askUntilReady costs on a freshly injected
 * tab, left the popup looking live while its controls did nothing: untick
 * "on this site" in that window and the tick flipped with nothing saved.
 * The count fills itself in whenever the answer arrives. */
async function showLiveCount() {
  /* Chrome injects content scripts only as pages load, so a tab that was
   * already open when the extension was installed or reloaded has none. Rather
   * than send the user off to reload it, put the engine there: opening this
   * popup is itself what grants activeTab, and this is the same list the
   * service worker injects when the hotkey lands on such a tab. */
  /* Ask every frame, not just whichever answers first.
   *
   * tabs.sendMessage without a frameId reaches all of them but resolves with
   * the FIRST reply, and the first reply is usually the top frame -- which on
   * a page whose editor lives in an iframe is the one frame with nothing in
   * it. The popup then said "no text field" over a box full of suggestions.
   * Most rich editors on the web are built that way, so this was not an edge
   * case.
   *
   * executeScript returns one result per frame, so collect them all and pick.
   * The injected function only calls what live.js already exposes. */
  async function askEveryFrame() {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => (window.__rbLive ? window.__rbLive.status() : null),
    });
    return results.map((r) => r && r.result).filter(Boolean);
  }

  /* The frame the user is actually typing in wins.
   *
   * "Has a field" is not enough on its own: a frame goes on watching the last
   * field it saw, so after a click from the page into an iframe editor both
   * frames report one and the stale count could be the one shown. The frame
   * holding the caret says so, and that is the one to believe. Failing that,
   * any frame with a field; failing that, a frame that has finished looking.
   * A frame reporting "off here" only decides it when nothing else has
   * anything to say -- one disabled iframe must not turn the whole count off. */
  function pick(answers) {
    if (!answers.length) return null;
    return answers.find((a) => a.ready && a.attached && a.focused)
      || answers.find((a) => a.attached && a.focused)
      || answers.find((a) => a.ready && a.attached)
      || answers.find((a) => a.attached)
      || answers.find((a) => a.ready && a.enabled)
      || answers.find((a) => a.enabled)
      || answers[0];
  }

  /* A freshly injected engine answers before it has looked at anything: it
   * reports no text field and no suggestions until its first check has run,
   * which would be a green "no suggestions" on a page full of mistakes. It
   * says when it is ready, so wait for that -- briefly, and taking whatever
   * the last answer was rather than showing nothing. */
  async function askUntilReady(tries = 10) {
    let reply = pick(await askEveryFrame());
    for (let i = 0; i < tries && reply && reply.ready === false; i += 1) {
      await new Promise((done) => setTimeout(done, 80));
      reply = pick(await askEveryFrame());
    }
    return reply;
  }

  async function askAgainAfterInjecting() {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: chrome.runtime.getManifest().content_scripts.flatMap((s) => s.js),
    });
    return askUntilReady();
  }

  try {
    /* Chrome injects content scripts only as pages load, so a tab that was
       already open when the extension was installed has none, and every frame
       answers null. That is the one case worth paying an injection for. */
    let status = null;
    try {
      status = await askUntilReady();
      if (!status) status = await askAgainAfterInjecting();
    } catch {
      status = await askAgainAfterInjecting();
    }
    if (status?.ok) {
      el.count.hidden = false;
      if (!status.enabled) {
        el.count.textContent = 'off here';
      } else if (!status.attached) {
        el.count.textContent = 'no text field';
      } else if (status.issues === 0) {
        el.count.textContent = 'no suggestions';
        el.count.classList.add('clean');
      } else {
        el.count.textContent = `${status.issues} suggestion${status.issues === 1 ? '' : 's'}`;
        el.count.classList.add('has');
      }

      /* Built node by node, never from a string: the tone labels come back
         over a message channel and this is an extension page. */
      if (status.tone?.length) {
        el.tone.hidden = false;
        const lead = document.createElement('span');
        lead.className = 'tonelead';
        lead.textContent = 'Reads as';
        el.tone.appendChild(lead);
        for (const t of status.tone) {
          const chip = document.createElement('span');
          chip.className = 'chip';
          const em = document.createElement('span');
          em.textContent = t.emoji;
          const name = document.createElement('span');
          name.textContent = t.label;
          chip.append(em, name);
          el.tone.appendChild(chip);
        }
      }
      if (status.goalSummary && status.goalSummary !== 'No goals set') {
        el.tone.hidden = false;
        const g = document.createElement('span');
        g.className = 'goalchip';
        g.textContent = status.goalSummary;
        g.title = 'Writing goals, set on the settings page';
        el.tone.appendChild(g);
      }
    }
  } catch {
    /* Not scriptable after all -- a PDF, a page the browser reserves, or an
     * extension whose injection the site blocked. Nothing else to offer. */
    el.count.hidden = false;
    el.count.textContent = 'reload the page';
  }
}

/* --- hotkey ------------------------------------------------------------- */

async function showHotkey() {
  try {
    const commands = await chrome.commands.getAll();
    const rewrite = commands.find((c) => c.name === 'rewrite-selection');
    if (rewrite?.shortcut) el.hotkey.textContent = rewrite.shortcut;
    else el.hotkey.textContent = 'not set';
  } catch { /* leave the default label */ }
}

/* --- handlers ----------------------------------------------------------- */

el.site.addEventListener('change', async () => {
  if (!host) return;
  if (el.site.checked) disabledSites.delete(host);
  else disabledSites.add(host);
  await saveSettings({ liveDisabledSites: [...disabledSites] });
});

el.global.addEventListener('change', async () => {
  await saveSettings({ liveCheck: el.global.checked });
  // With live checking off, the per-site and dialect controls do nothing.
  const usable = el.global.checked && !!host && !BLOCKED.test(url);
  el.site.disabled = !usable;
  el.dialect.disabled = !el.global.checked;
});

el.dialect.addEventListener('change', async () => {
  await saveSettings({ dialect: el.dialect.value });
});

el.options.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

el.shortcuts.addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

/* --- the slow questions ------------------------------------------------- */
/* Last, and not awaited: everything above is in place and working before the
 * popup starts waiting on the page or on the browser. */
if (host && !BLOCKED.test(url) && tab?.id != null) void showLiveCount();
void showHotkey();
