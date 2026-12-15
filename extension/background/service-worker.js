import { buildPrompt, cleanOutput, ACTIONS } from './prompts.js';
import { getProvider, CONTENT_SIDE_PROVIDERS } from './providers.js';
import { loadSettings } from './settings.js';
import { WORDS, WORD_COUNT } from './dictionary.js';

const MENU_ID = 'rewrite-buddy-open';

/* Read from the manifest rather than listed again here, so a file added to the
 * content scripts cannot be forgotten on this side.
 *
 * Chrome injects content scripts only as pages load, so every tab that was
 * already open when the extension was installed, reloaded or updated has none
 * of them. This list is what gets injected on demand. Injecting only the panel
 * -- which is what this used to do -- made the hotkey work on such a tab while
 * the live underlining stayed dead until the user reloaded the page. */
const CONTENT_FILES = chrome.runtime.getManifest()
  .content_scripts.flatMap((s) => s.js);

/* ------------------------------- lifecycle -------------------------------- */

function installMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Rewrite with Rewrite Buddy',
      contexts: ['selection', 'editable']
    });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  installMenu();
  if (details.reason === 'install') {
    // A settings form is the wrong first thing to show someone: it asks for an
    // API key before explaining that the underlines need no key at all.
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  }
});
chrome.runtime.onStartup.addListener(installMenu);

// No action.onClicked handler: the manifest declares a default_popup, which
// takes precedence and means onClicked would never fire.

/* ------------------------------ panel opening ------------------------------ */

// Runs in the page to report whether this frame holds the thing the user means.
// Must be fully self-contained: it is serialised and injected.
function probeFrame() {
  const sel = window.getSelection();
  const hasSelection = !!(sel && sel.rangeCount && !sel.isCollapsed && sel.toString().trim());
  const ae = document.activeElement;
  const isEditable = !!(
    ae &&
    (ae.tagName === 'TEXTAREA' ||
      (ae.tagName === 'INPUT' && !ae.disabled && !ae.readOnly) ||
      ae.isContentEditable)
  );
  const hasContent = isEditable && (ae.value || ae.innerText || '').trim().length > 0;
  return {
    focused: document.hasFocus(),
    hasSelection,
    isEditable,
    hasContent,
    isTop: window === window.top
  };
}

function scoreFrame(r) {
  if (!r) return -1;
  let n = 0;
  if (r.hasSelection) n += 60;
  if (r.isEditable && r.hasContent) n += 30;
  else if (r.isEditable) n += 10;
  if (r.focused) n += 20;
  if (r.isTop) n += 1; // tie-break towards the top document
  return n;
}

// Pick exactly one frame, so an iframe-based editor never opens two panels.
// Tabs loaded before the extension was installed have no content script, so
// inject before messaging.
async function openPanel(tabId, frameId) {
  const msg = { type: 'rewrite-buddy:open' };

  // The context menu already tells us which frame was clicked.
  if (typeof frameId === 'number') {
    await deliver(tabId, frameId, msg);
    return;
  }

  let probes = [];
  try {
    probes = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: probeFrame
    });
  } catch (e) {
    // chrome://, the Web Store and the PDF viewer cannot be scripted at all.
    console.warn('Rewrite Buddy: cannot run on this page.', e);
    return;
  }

  let best = null;
  for (const p of probes) {
    if (p?.result == null) continue;
    const n = scoreFrame(p.result);
    if (!best || n > best.score) best = { score: n, frameId: p.frameId };
  }
  if (!best) return;

  await deliver(tabId, best.frameId, msg);
}

async function deliver(tabId, frameId, msg) {
  try {
    await chrome.tabs.sendMessage(tabId, msg, { frameId });
    return;
  } catch {
    /* content script not there yet */
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: CONTENT_FILES
    });
    await chrome.tabs.sendMessage(tabId, msg, { frameId });
  } catch (e) {
    console.warn('Rewrite Buddy: cannot run in this frame.', e);
  }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'rewrite-selection') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) openPanel(tab.id);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || tab?.id == null) return;
  openPanel(tab.id, info.frameId);
});

/* ------------------------- one-shot message handlers ----------------------- */

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.type === 'rewrite-buddy:bootstrap') {
    (async () => {
      const settings = await loadSettings();
      respond({
        ok: true,
        actions: ACTIONS.map(({ id, label, hint }) => ({ id, label, hint })),
        provider: settings.provider,
        defaultAction: settings.defaultAction,
        customInstruction: settings.customInstruction,
        autoReplace: settings.autoReplace,
        runsInContent: CONTENT_SIDE_PROVIDERS.has(settings.provider)
      });
    })();
    return true;
  }

  if (msg?.type === 'rewrite-buddy:build-prompt') {
    /* Async now, because the goal profile lives in settings. Returning true
     * keeps the message channel open until respond() is called -- dropping it
     * would leave the built-in-AI path waiting forever. */
    (async () => {
      const { goals } = await loadSettings();
      const { system, user } = buildPrompt(msg.actionId, msg.text, msg.customInstruction, goals);
      respond({ ok: true, system, user });
    })();
    return true;
  }

  if (msg?.type === 'rewrite-buddy:dictionary') {
    /* The spell checker's word list, served from here because here is the one
     * place per browser that exists once. Content scripts run in every frame
     * of every page, so a frame asks for this the first time somebody actually
     * puts a caret in a text box -- see live.js. */
    // The count travels with the list so the far end can tell a complete
    // delivery from a truncated one. See loadDictionary in checker.js.
    respond({ ok: true, words: WORDS, count: WORD_COUNT });
    return false;
  }

  if (msg?.type === 'rewrite-buddy:clean') {
    respond({ ok: true, text: cleanOutput(msg.raw, msg.original) });
    return false;
  }

  if (msg?.type === 'rewrite-buddy:complete') {
    /* One prompt in, the whole answer out. The rewrite panel streams, because
     * somebody is watching it arrive; grammar checking is not shown until it
     * is complete, so there is nothing to stream to.
     *
     * The prompt is built in the content script, by the same aiedits.js the
     * desktop app runs, so both halves ask the model exactly the same thing.
     * This end only knows how to reach the provider.
     */
    (async () => {
      const controller = new AbortController();
      // A grammar check nobody is waiting for any more must not hold a
      // connection open: the person has typed on, and the answer is stale.
      const timer = setTimeout(() => controller.abort(), 25000);
      try {
        const settings = await loadSettings();
        const provider = getProvider(settings.provider);
        if (!provider) throw new Error(`Provider "${settings.provider}" cannot run here.`);
        const problem = provider.validate(settings);
        if (problem) throw new Error(problem);
        let out = '';
        for await (const piece of provider.stream({
          system: msg.system, user: msg.user, settings, signal: controller.signal,
        })) {
          out += piece;
          if (out.length > 12000) break;
        }
        respond({ ok: true, text: out });
      } catch (err) {
        respond({ ok: false, error: String(err?.message || err) });
      } finally {
        clearTimeout(timer);
      }
    })();
    return true;
  }

  if (msg?.type === 'rewrite-buddy:open-options') {
    chrome.runtime.openOptionsPage();
    respond({ ok: true });
    return false;
  }

  return false;
});

/* --------------------------- streaming over a port ------------------------- */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rewrite-buddy:stream') return;

  const controller = new AbortController();
  let closed = false;

  port.onDisconnect.addListener(() => {
    closed = true;
    controller.abort();
  });

  const send = (m) => {
    if (closed) return;
    try {
      port.postMessage(m);
    } catch {
      closed = true;
    }
  };

  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'start') return;

    try {
      const settings = await loadSettings();
      const provider = getProvider(settings.provider);
      if (!provider) {
        throw new Error(
          `Provider "${settings.provider}" cannot run here. Pick another one in settings.`
        );
      }

      const problem = provider.validate(settings);
      if (problem) throw new Error(problem);

      const { system, user } = buildPrompt(
        msg.actionId, msg.text, msg.customInstruction, settings.goals);

      let raw = '';
      for await (const chunk of provider.stream({ system, user, settings, signal: controller.signal })) {
        if (closed) return;
        raw += chunk;
        send({ type: 'chunk', text: chunk });
      }

      if (!raw.trim()) throw new Error('The model returned nothing. Try again or switch model.');
      send({ type: 'done', text: cleanOutput(raw, msg.text) });
    } catch (e) {
      if (e?.name === 'AbortError' || closed) return;
      send({ type: 'error', message: String(e?.message || e) });
    }
  });
});
