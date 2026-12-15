/* The extension itself, installed in a real Chrome, end to end.
 *
 * Every other suite stubs one end or the other. The jsdom tests stub the
 * service worker; the worker tests stub the browser; both stub the provider.
 * That leaves one seam nothing covers: whether the three halves actually talk
 * to each other once Chrome is holding them — the content script in an
 * isolated world, the worker in its own process, the provider over the
 * network. A typo in a message name passes every other test in this
 * repository and breaks the product completely.
 *
 * So this one installs the unpacked extension, types into an ordinary page,
 * and watches a grammar correction come back and land under the right word.
 *
 * The provider is a stand-in for a local Ollama, served from this process.
 * Nothing here needs an API key, and nothing leaves the machine.
 *
 * Chrome 137 removed --load-extension; the replacement is the DevTools
 * command Extensions.loadUnpacked, which needs
 * --enable-unsafe-extension-debugging. On a browser too old for that, or
 * with no Chrome at all, this skips rather than fails.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser } from './chrome-runner.mjs';

const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const PORT = 8731;         // the page under test
const OLLAMA = 11435;      // the stand-in provider
const DEBUG = 9333;        // DevTools
const SENTENCE = 'She have gone to the shops already today and she buy two apple';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ the two servers --------------------------- */

const PAGE = `<!DOCTYPE html><meta charset="utf-8"><title>live check</title>
<body style="font:16px/1.5 system-ui;padding:40px">
<h1>Grammar end to end</h1>
<textarea id="t" rows="4" cols="70" style="font:16px/1.5 system-ui"></textarea>
</body>`;

const page = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

/* Every mistake in SENTENCE needs the sentence read, so none of them can come
   from the word list. Whatever gets underlined came through the model path. */
const FIXES = [[/\bShe have gone\b/, 'She has gone'], [/\bshe buy\b/, 'she buys'],
               [/\btwo apple\b/, 'two apples']];
const prompts = [];
const provider = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const sent = JSON.parse(body);
    const user = sent.messages.find((m) => m.role === 'user').content;
    prompts.push(user);
    const text = user.split('<<<TEXT\n')[1].split('\nTEXT>>>')[0];
    let out = text;
    for (const [re, to] of FIXES) out = out.replace(re, to);
    // Streamed a word at a time, as a real one would be.
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    for (const w of out.split(/(?<= )/)) {
      res.write(JSON.stringify({ message: { content: w } }) + '\n');
    }
    res.end(JSON.stringify({ done: true }) + '\n');
  });
});

/* --------------------------- the DevTools protocol ------------------------- */

let seq = 0;
function cdp(ws, method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out: ' + method)), 30000);
    const on = (ev) => {
      const d = JSON.parse(ev.data);
      if (d.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', on);
      d.error ? reject(new Error(method + ': ' + d.error.message)) : resolve(d.result);
    };
    ws.addEventListener('message', on);
  });
}

async function open(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('cannot attach')), { once: true });
  });
  return ws;
}

const valueOf = (r) => {
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || 'evaluate threw');
  }
  return r.result.value;
};
const ev = (ws, expression) =>
  cdp(ws, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    .then(valueOf);

const targets = () =>
  fetch(`http://127.0.0.1:${DEBUG}/json/list`).then((r) => r.json());

const skip = (why) => {
  console.log(`SKIP  ${why} — the installed extension is unverified here.`);
  page.close(); provider.close();
  process.exit(0);
};

/* ---------------------------------- the run -------------------------------- */

const browser = findBrowser();
if (!browser) skip('no Chrome or Edge found');

page.listen(PORT, '127.0.0.1');
provider.listen(OLLAMA, '127.0.0.1');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-ext-'));
const chrome = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1200,700', '--force-device-scale-factor=1', '--hide-scrollbars',
  '--user-data-dir=' + profile,
  '--remote-debugging-port=' + DEBUG,
  '--enable-unsafe-extension-debugging',
  `http://127.0.0.1:${PORT}/`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
chrome.stderr.resume();

try {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${DEBUG}/json/version`); break; }
    catch { await sleep(500); }
  }
  const version = await (await fetch(`http://127.0.0.1:${DEBUG}/json/version`)).json();
  const browserWs = await open(version.webSocketDebuggerUrl);
  const loaded = await cdp(browserWs, 'Extensions.loadUnpacked', { path: path.resolve(EXT) })
    .catch((e) => ({ error: e.message }));
  if (loaded.error) skip(`this Chrome will not install an unpacked extension (${loaded.error})`);

  console.log('== the extension installs and wakes up ==');
  let list = [];
  for (let i = 0; i < 40; i++) {
    list = await targets();
    if (list.some((t) => t.url.includes('background/service-worker.js'))) break;
    await sleep(500);
  }
  const workerTarget = list.find((t) => t.url.includes('background/service-worker.js'));
  const pageTarget = list.find((t) => t.type === 'page' && t.url.includes(`:${PORT}`));
  check('its service worker is running', !!workerTarget);
  check('the page under test is open', !!pageTarget);
  if (!workerTarget || !pageTarget) throw new Error('nothing to drive');

  const extensionId = new URL(workerTarget.url).host;

  /* The settings go in through the extension's own options page. A service
     worker attached to by the debugger can be sitting paused at its first
     line, with the chrome.* APIs not yet bound. */
  const made = await cdp(browserWs, 'Target.createTarget',
    { url: `chrome-extension://${extensionId}/options/options.html` });
  await sleep(1500);
  const optionsTarget = (await targets()).find((t) => t.id === made.targetId);
  const optionsWs = await open(optionsTarget.webSocketDebuggerUrl);
  const stored = await ev(optionsWs, `(async () => {
    await chrome.storage.local.set({ settings: {
      provider: 'ollama',
      ollama: { endpoint: 'http://127.0.0.1:${OLLAMA}', model: 'stand-in' },
      liveCheck: true, liveGrammar: true, dialect: 'us',
    }});
    const back = await chrome.storage.local.get('settings');
    return back.settings.provider + '/' + back.settings.liveGrammar;
  })()`);
  check('settings written through the real options page', stored === 'ollama/true', stored);

  // The install opened the welcome page, and we opened the options page. Both
  // carry content scripts of their own; close them, so anything that happens
  // next can only have come from the page under test.
  for (const t of await targets()) {
    if (t.type === 'page' && !t.url.includes(`:${PORT}`)) {
      await cdp(browserWs, 'Target.closeTarget', { targetId: t.id }).catch(() => {});
    }
  }
  await cdp(browserWs, 'Target.activateTarget', { targetId: pageTarget.id });

  const pageWs = await open(pageTarget.webSocketDebuggerUrl);
  /* The content script runs in an isolated world, invisible to an ordinary
     evaluate. Collect the execution contexts and ask the extension's own. */
  const worlds = [];
  pageWs.addEventListener('message', (e) => {
    const d = JSON.parse(e.data);
    if (d.method === 'Runtime.executionContextCreated') worlds.push(d.params.context);
  });
  await cdp(pageWs, 'Page.enable');
  await cdp(pageWs, 'Runtime.enable');
  await cdp(pageWs, 'Page.reload', { ignoreCache: true });
  await sleep(3000);
  const isolated = worlds.filter((w) => w.auxData?.type === 'isolated').at(-1);
  check('the content script is running in the page', !!isolated,
    worlds.map((w) => w.auxData?.type).join(','));
  if (!isolated) throw new Error('no content script');
  const inExtension = (expression) => cdp(pageWs, 'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true,
      uniqueContextId: isolated.uniqueId }).then(valueOf);

  /* Writing the settings woke the welcome page's own demo box, which asked
     the stand-in a question of its own. That is correct behaviour, and it is
     not what this suite is about: forget it, so what follows is only ours. */
  prompts.length = 0;

  console.log('\n== typing into an ordinary page ==');
  const box = JSON.parse(await ev(pageWs,
    'JSON.stringify(document.getElementById("t").getBoundingClientRect())'));
  const at = { x: Math.round(box.x + 30), y: Math.round(box.y + 12), button: 'left', clickCount: 1 };
  await cdp(pageWs, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
  await cdp(pageWs, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  await sleep(300);
  await cdp(pageWs, 'Input.insertText', { text: SENTENCE });
  await cdp(pageWs, 'Input.dispatchKeyEvent',
    { type: 'keyDown', text: ' ', key: ' ', windowsVirtualKeyCode: 32 });
  await cdp(pageWs, 'Input.dispatchKeyEvent',
    { type: 'keyUp', key: ' ', windowsVirtualKeyCode: 32 });

  for (let i = 0; i < 25; i++) {
    if (prompts.length) break;
    await sleep(500);
  }
  check('the provider was asked', prompts.length >= 1, String(prompts.length));
  check('with the proofreading prompt, not something improvised',
    /proofread|corrected/i.test(prompts[0] || '') && (prompts[0] || '').includes(SENTENCE),
    (prompts[0] || '').slice(0, 70));

  let issues = [];
  for (let i = 0; i < 25; i++) {
    issues = JSON.parse(await inExtension(
      'JSON.stringify((window.__rbLiveApi._issues()||[]).map(i=>[i.text,i.replacements[0],i.source||"local"]))'));
    if (issues.length) break;
    await sleep(500);
  }
  console.log('  what the field shows: ' + JSON.stringify(issues));
  check('its corrections came back as underlines', issues.length === 3,
    JSON.stringify(issues));
  check('every one of them is the model\'s, because the word list cannot see them',
    issues.length > 0 && issues.every((i) => i[2] === 'ai'), JSON.stringify(issues));
  check('under the words it corrected',
    JSON.stringify(issues.map((i) => i[0])) === JSON.stringify(['have', 'buy', 'apple']),
    JSON.stringify(issues.map((i) => i[0])));
  check('offering what it changed them to',
    JSON.stringify(issues.map((i) => i[1])) === JSON.stringify(['has', 'buys', 'apples']),
    JSON.stringify(issues.map((i) => i[1])));

  const state = JSON.parse(await inExtension('JSON.stringify(window.__rbLiveApi._state())'));
  check('and the field it is watching is the one we typed in',
    state.attachedTag === 'TEXTAREA' && state.issueCount === 3, JSON.stringify(state));

  const asked = prompts.length;
  await inExtension('window.__rbLiveApi.runCheck()');
  await sleep(2500);
  check('a redraw of text already answered asks nothing again',
    prompts.length === asked, `${asked} then ${prompts.length}`);

  console.log('\n== and the fix goes into the field ==');
  const after = await inExtension(`(() => {
    const api = window.__rbLiveApi;
    const first = api._issues().find((i) => i.source === 'ai');
    if (!first) return 'nothing to apply';
    api.applyFix(first, first.replacements[0]);
    return document.getElementById('t').value;
  })()`);
  check('applying the first correction edits the real textarea',
    after.startsWith('She has gone to the shops'), JSON.stringify(after));

  await sleep(2500);
  check('and the corrected text is a new question, asked once',
    prompts.length === asked + 1, `${asked} then ${prompts.length}`);
} catch (err) {
  fail++;
  console.log('  FAIL  the run itself  <- ' + err.message);
} finally {
  chrome.kill();
  page.close();
  provider.close();
}

console.log(`\n  RESULT ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
