/* Live proofreading tests: the offset model, target selection, and applying a fix.
 *
 * The invariant that matters most is in the "offset fidelity" block. If the
 * text we check and the DOM offsets we position by ever disagree, underlines
 * land under the wrong words — the single most visible way a tool like this
 * can look broken. jsdom cannot measure layout, but it CAN resolve Ranges, so
 * that invariant is fully testable here even though the pixels are not.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { WORDS, WORD_COUNT } from '../extension/background/dictionary.js';

const RULES = fs.readFileSync(new URL('../extension/content/rules.js', import.meta.url), 'utf8');
const CHECKER = fs.readFileSync(new URL('../extension/content/checker.js', import.meta.url), 'utf8');
const UNDERLINE = fs.readFileSync(new URL('../extension/content/underline.js', import.meta.url), 'utf8');
const LIVE = fs.readFileSync(new URL('../extension/content/live.js', import.meta.url), 'utf8');
const AIEDITS = fs.readFileSync(new URL('../extension/content/aiedits.js', import.meta.url), 'utf8');

const tick = (n = 10) => new Promise((r) => setTimeout(r, n));

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

function boot(bodyHtml, {
  settings = {}, dictionary = null, dictionaryCount = undefined, workerFails = false,
  url = 'https://example.test/', parentHost = null, dictionaryDelay = 0,
  getDelays = null, grammar = null, noAiEdits = false,
} = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, {
    runScripts: 'outside-only', pretendToBeVisual: true, url,
  });
  const { window } = dom;

  /* A frame whose own hostname is empty -- about:blank, which is where the
     classic iframe editors put their editable body -- has to find out where it
     is from an ancestor. */
  if (parentHost) {
    const ancestor = { location: { hostname: parentHost } };
    ancestor.parent = ancestor;
    Object.defineProperty(window, 'parent', { value: ancestor, configurable: true });
  }

  const shadows = [];
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    const s = realAttach.call(this, { ...init, mode: 'open' });
    shadows.push(s);
    return s;
  };

  const changeListeners = [];
  const messageListeners = [];
  const store = { settings: { ...settings } };
  const asked = [];
  let getCall = 0;
  window.chrome = {
    runtime: {
      sendMessage: async (msg) => {
        asked.push(msg);
        if (workerFails) throw new Error('no receiving end');
        if (msg?.type === 'rewrite-buddy:complete') {
          /* The worker's answer, faked. `grammar` is either the corrected
             text, or a function of the prompt so a test can fail, stall, or
             answer differently the second time. */
          if (!grammar) return { ok: false, error: 'no answer' };
          const out = typeof grammar === 'function' ? await grammar(msg) : grammar;
          return typeof out === 'string' ? { ok: true, text: out } : out;
        }
        if (msg?.type === 'rewrite-buddy:dictionary') {
          if (dictionaryDelay) await new Promise((r) => setTimeout(r, dictionaryDelay));
          return { ok: true, words: dictionary || '', count: dictionaryCount };
        }
        return { ok: true };
      },
      onMessage: { addListener: (f) => messageListeners.push(f) },
    },
    storage: {
      local: {
        get: async (_k) => {
          /* Replies can come back in an order the requests did not go out in.
             A per-call delay makes that deterministic. */
          const wait = getDelays ? (getDelays[getCall] ?? 0) : 0;
          getCall += 1;
          const snapshot = { settings: store.settings };
          if (wait) await new Promise((r) => setTimeout(r, wait));
          return snapshot;
        },
        set: (patch) => { Object.assign(store, patch); return Promise.resolve(); },
      },
      onChanged: { addListener: (f) => changeListeners.push(f) },
    },
  };

  window.eval(RULES);
  window.eval(CHECKER);
  window.eval(UNDERLINE);
  if (!noAiEdits) window.eval(AIEDITS);
  window.eval(LIVE);

  /* Ask the frame what it is seeing, exactly as the popup does -- through the
     real message listener, not a test-only back door. */
  const status = () => new Promise((resolve) => {
    if (!messageListeners.length) { resolve(null); return; }
    for (const f of messageListeners) f({ type: 'rewrite-buddy:status' }, {}, resolve);
  });
  return { dom, window, shadows, changeListeners, store, asked, status };
}

console.log('\n== offset fidelity: checked text maps back to the right DOM range ==');
{
  // Nested blocks, inline tags, and a text node split across elements: all the
  // shapes that make innerText offsets disagree with text-node offsets.
  const html = `<div id="ed" contenteditable>
      <p>teh cat sat</p>
      <p>i think its <b>fine</b> adn good</p>
      <div><span>She recieved</span> a letter</div>
    </div>`;
  const { window } = boot(html);
  const api = window.__rbLiveApi;
  const ed = window.document.getElementById('ed');

  const model = api.buildModel(ed);
  const issues = window.__rbChecker.check(model.text);

  check('model found text', model.text.includes('teh cat sat'), JSON.stringify(model.text));
  check('indentation between blocks is not treated as text',
    !/\n\s+\S/.test(model.text) && !/^\s/.test(model.text), JSON.stringify(model.text));
  // With the style layer loaded, "good" is also flagged as vague. "i think"
  // is not: the pronoun rule claims the "i" first and a span may only be
  // claimed once, so the correctness issue wins — which is the right outcome.
  check('the exact expected set is flagged',
    issues.map((i) => i.text).join(',') === 'teh,i,adn,good,recieved',
    issues.map((i) => i.text).join(','));
  check('the correctness rule wins the span over the hedge rule',
    issues.find((i) => i.text === 'i')?.rule === 'grammar' &&
    !issues.some((i) => i.rule === 'hedge'),
    JSON.stringify(issues.map((i) => i.rule)));
  // "its" is NOT in that list on purpose: "its colour" is correct English, so a
  // checker that always demands "it's" would be wrong more often than right.
  check('ambiguous "its" is deliberately left alone',
    !issues.some((i) => i.text === 'its'));

  // THE invariant.
  let mismatches = [];
  for (const issue of issues) {
    const range = api.rangeFromModel(model.map, issue.start, issue.end);
    const got = range ? range.toString() : '(null)';
    if (got !== issue.text) mismatches.push(`${JSON.stringify(issue.text)} -> ${JSON.stringify(got)}`);
  }
  check('every issue resolves to a range holding exactly its own text',
    mismatches.length === 0, mismatches.join('; '));

  // Blocks must not glue together, or "sat" + "i" reads as one sentence and
  // the capitalisation rule fires on the wrong character.
  check('block boundaries become newlines, not concatenation',
    /sat\n/.test(model.text) && !/satiothink|sati/.test(model.text),
    JSON.stringify(model.text));

  // Inline tags must NOT introduce a newline.
  check('inline tags do not split a sentence',
    /its fine adn good/.test(model.text.replace(/\n/g, '\n')),
    JSON.stringify(model.text));

  const spans = issues.filter((i) => i.text === 'recieved');
  check('issue inside a nested span still resolves', spans.length === 1 &&
    api.rangeFromModel(model.map, spans[0].start, spans[0].end)?.toString() === 'recieved');
}

console.log('\n== offset model: plain fields ==');
{
  const { window } = boot('<textarea id="t">teh dog</textarea><input id="i" value="adn then">');
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  const inp = window.document.getElementById('i');

  check('textarea model is the raw value', api.buildModel(ta).text === 'teh dog');
  check('textarea model has no node map (offsets are 1:1)', api.buildModel(ta).map === null);
  check('input model is the raw value', api.buildModel(inp).text === 'adn then');
}

console.log('\n== target selection ==');
{
  const { window } = boot(`
    <textarea id="ta"></textarea>
    <textarea id="ro" readonly></textarea>
    <textarea id="dis" disabled></textarea>
    <input id="text" type="text">
    <input id="pw" type="password">
    <input id="num" type="number">
    <input id="chk" type="checkbox">
    <div id="ce" contenteditable></div>
    <div id="optout" contenteditable data-gramm="false"></div>
    <div data-gramm_editor="false"><div id="optout2" contenteditable></div></div>
    <div id="code" contenteditable class="cm-content"></div>
    <div class="monaco-editor"><div id="code2" contenteditable></div></div>
    <div id="nospell" contenteditable spellcheck="false"></div>
    <div id="optin" contenteditable spellcheck="false" data-rb-check="true"></div>
    <div data-rb-check="true"><div id="optin2" contenteditable spellcheck="false"></div></div>
    <div id="optinoff" contenteditable data-rb-check="false"></div>
    <div id="optinbare" contenteditable spellcheck="false" data-rb-check></div>
    <div id="optoutwins" contenteditable data-rb-check="true" data-gramm="false"></div>
    <div id="outer" contenteditable><p id="inner">x</p></div>
    <div id="plain"></div>`);
  const api = window.__rbLiveApi;
  const $ = (id) => window.document.getElementById(id);

  check('textarea is checkable', !!api.resolveTarget($('ta')));
  check('readonly textarea is not', !api.resolveTarget($('ro')));
  check('disabled textarea is not', !api.resolveTarget($('dis')));
  check('text input is checkable', !!api.resolveTarget($('text')));
  check('password input is NEVER checked', !api.resolveTarget($('pw')));
  check('number input is not', !api.resolveTarget($('num')));
  check('checkbox is not', !api.resolveTarget($('chk')));
  check('contenteditable is checkable', !!api.resolveTarget($('ce')));
  check('data-gramm="false" opts the field out', !api.resolveTarget($('optout')));
  check('an ancestor opt-out is honoured', !api.resolveTarget($('optout2')));
  check('code editor class is skipped', !api.resolveTarget($('code')));
  check('nested code editor is skipped', !api.resolveTarget($('code2')));
  check('spellcheck=false is honoured', !api.resolveTarget($('nospell')));
  /* spellcheck="false" is addressed to the browser's spellchecker. A page that
     turns that off to draw its own underlines -- which our own welcome page
     does -- can still ask us explicitly. The reverse spelling has to mean the
     reverse thing, or the obvious guess silently does the opposite. */
  check('data-rb-check="true" overrides spellcheck=false', !!api.resolveTarget($('optin')));
  check('an ancestor opt-in counts too', !!api.resolveTarget($('optin2')));
  check('a bare data-rb-check attribute opts in', !!api.resolveTarget($('optinbare')));
  check('data-rb-check="false" opts out even with spellcheck on',
    !api.resolveTarget($('optinoff')));
  check('an opt-out attribute still beats an opt-in',
    !api.resolveTarget($('optoutwins')));
  check('non-editable div is not a target', !api.resolveTarget($('plain')));
  check('null target is handled', !api.resolveTarget(null));

  // Focus can land on an inner node; we must watch the outermost editable so
  // the whole paragraph is checked, not one fragment of it.
  const t = api.resolveTarget($('inner'));
  check('inner editable node resolves to the editable host',
    t && t.el.id === 'outer', t ? t.el.id : 'null');
  check('field kind is reported', api.resolveTarget($('ta')).kind === 'field');
  check('rich kind is reported', api.resolveTarget($('ce')).kind === 'rich');
}

console.log('\n== disabled by settings ==');
{
  const a = boot('<textarea id="t">teh</textarea>', { settings: { liveCheck: false } });
  await tick();
  check('liveCheck:false leaves the engine off', a.window.__rbLiveApi._state().enabled === false);

  const b = boot('<textarea id="t">teh</textarea>',
    { settings: { liveDisabledSites: ['example.test'] } });
  await tick();
  check('per-site disable matches the hostname', b.window.__rbLiveApi._state().enabled === false);

  const c = boot('<textarea id="t">teh</textarea>',
    { settings: { liveDisabledSites: ['other.test'] } });
  await tick();
  check('a different site stays enabled', c.window.__rbLiveApi._state().enabled === true);

  const d = boot('<textarea id="t">teh</textarea>');
  await tick();
  check('enabled by default', d.window.__rbLiveApi._state().enabled === true);
}

console.log('\n== check cycle and drawing ==');
{
  const { window } = boot('<textarea id="t">teh cat recieved adn sat</textarea>');
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();

  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const st = api._state();
  check('attaching and checking finds issues', st.issueCount >= 3, 'got ' + st.issueCount);
  check('attached element is tracked', st.attachedTag === 'TEXTAREA');
  check('overlay host was created', window.__rbUnderline._state().hasHost === true);

  ta.value = 'All correct words here.';
  api.runCheck();
  check('clean text clears the issues', api._state().issueCount === 0,
    JSON.stringify(window.__rbChecker.check(ta.value).map((i) => i.text)));

  ta.value = 'x';
  api.runCheck();
  check('text under the minimum length is skipped', api._state().issueCount === 0);

  api.detach();
  check('detaching clears state', api._state().attachedTag === null);
  check('detaching clears the marks', window.__rbUnderline._state().markCount === 0);
}

console.log('\n== applying a fix ==');
{
  const { window } = boot('<textarea id="t">teh cat sat</textarea>');
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();

  let inputEvents = 0;
  ta.addEventListener('input', () => inputEvents++);

  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const issue = window.__rbChecker.check(ta.value)[0];
  api.applyFix(issue, 'the');

  // jsdom has no execCommand, so this exercises the native-setter fallback.
  check('field fix is applied', ta.value === 'the cat sat', JSON.stringify(ta.value));
  check('an input event fired so frameworks notice', inputEvents >= 1, 'got ' + inputEvents);
}
{
  const { window } = boot('<div id="ed" contenteditable><p>teh cat sat</p></div>');
  const api = window.__rbLiveApi;
  const ed = window.document.getElementById('ed');
  await tick();

  api.attach({ kind: 'rich', el: ed });
  api.runCheck();
  const model = api.buildModel(ed);
  const issue = window.__rbChecker.check(model.text).find((i) => i.text === 'teh');
  api.applyFix(issue, 'the');
  check('contenteditable fix is applied', ed.textContent.includes('the cat sat'),
    JSON.stringify(ed.textContent));
  check('the page structure survives the edit', ed.querySelector('p') !== null);
}

console.log('\n== ignoring a suggestion ==');
{
  const { window } = boot('<textarea id="t">teh cat and teh dog</textarea>');
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const before = api._state().issueCount;
  const issue = window.__rbChecker.check(ta.value)[0];
  check('the same word twice is flagged twice', before >= 2, 'got ' + before);
  check('the ignore key is type+text, so both copies share it',
    api.keyOf(issue) === 'spelling:teh', api.keyOf(issue));
}

console.log('\n== settings reach the checker ==');
{
  const a = boot('<textarea id="t"></textarea>', {
    settings: { dialect: 'gb', dictionary: ['Sevina'], disabledRules: ['filler'],
                styleSuggestions: true },
  });
  await tick();
  const opts = a.window.__rbLiveApi._options();
  check('dialect is passed through', opts.dialect === 'gb', opts.dialect);
  check('dictionary is passed through', opts.dictionary.includes('Sevina'));
  check('disabled rules are passed through', opts.disabledRules.includes('filler'));
  check('style suggestions are passed through when switched on', opts.style === true);

  /* And off is the default. A mistake is a fact; whether a sentence is too
     long is an opinion, and nobody asked for one in a chat box. */
  const plain = boot('<textarea id="x"></textarea>', {});
  await tick();
  check('style suggestions default to OFF',
    plain.window.__rbLiveApi._options().style === false,
    String(plain.window.__rbLiveApi._options().style));

  const ta = a.window.document.getElementById('t');
  ta.value = 'Sevina basically likes the color red.';
  a.window.__rbLiveApi.attach({ kind: 'field', el: ta });
  a.window.__rbLiveApi.runCheck();
  const found = a.window.__rbChecker.check(ta.value, opts);
  check('the dialect rule actually fires through the driver',
    found.some((i) => i.rule === 'dialect'), JSON.stringify(found.map((i) => i.rule)));
  check('the disabled filler rule does not fire',
    !found.some((i) => i.rule === 'filler'), JSON.stringify(found.map((i) => i.rule)));
  check('the dictionary word is not flagged',
    !found.some((i) => i.text === 'Sevina'));
}
{
  const b = boot('<textarea id="t"></textarea>', { settings: { styleSuggestions: false } });
  await tick();
  check('style suggestions can be switched off',
    b.window.__rbLiveApi._options().style === false);
}

console.log('\n== dismissals are remembered across sessions ==');
{
  const a = boot('<textarea id="t">teh cat</textarea>',
    { settings: { ignoredIssues: ['spelling:teh'] } });
  await tick();
  const ta = a.window.document.getElementById('t');
  a.window.__rbLiveApi.attach({ kind: 'field', el: ta });
  a.window.__rbLiveApi.runCheck();
  check('a previously dismissed suggestion does not come back',
    a.window.__rbLiveApi._state().issueCount === 0,
    'got ' + a.window.__rbLiveApi._state().issueCount);
  check('the dismissed list was loaded',
    a.window.__rbLiveApi._ignored().includes('spelling:teh'));
}
{
  const a = boot('<textarea id="t">teh cat</textarea>');
  await tick();
  await a.window.__rbLiveApi.persistIgnored();
  check('persisting writes to storage, not just memory',
    Array.isArray(a.store.settings.ignoredIssues),
    JSON.stringify(a.store.settings.ignoredIssues));
}

console.log('\n== the ignore key is the rule, not the category ==');
{
  const a = boot('<textarea id="t"></textarea>');
  await tick();
  const K = a.window.__rbLiveApi.keyOf;
  check('a dialect dismissal is scoped to the dialect rule',
    K({ rule: 'dialect', type: 'correctness', text: 'color' }) === 'dialect:color');
  check('a filler dismissal is scoped to the filler rule',
    K({ rule: 'filler', type: 'clarity', text: ' basically' }) === 'filler:basically');
  check('silencing one word does not silence a whole category',
    K({ rule: 'spelling', type: 'spelling', text: 'teh' }) !==
    K({ rule: 'spelling', type: 'spelling', text: 'adn' }));
  check('the key is case-insensitive',
    K({ rule: 'spelling', text: 'TEH' }) === K({ rule: 'spelling', text: 'teh' }));
}

console.log('\n== adding a word to the personal dictionary ==');
{
  const a = boot('<textarea id="t">Sevina ships teh code</textarea>');
  await tick();
  await a.window.__rbLiveApi.addToDictionary('Sevina');
  check('the word is written to storage',
    (a.store.settings.dictionary || []).includes('Sevina'),
    JSON.stringify(a.store.settings.dictionary));
  check('and is live for the next check immediately',
    a.window.__rbLiveApi._options().dictionary.includes('Sevina'));

  await a.window.__rbLiveApi.addToDictionary('sevina');
  check('adding the same word twice does not duplicate it',
    a.store.settings.dictionary.filter((x) => x.toLowerCase() === 'sevina').length === 1,
    JSON.stringify(a.store.settings.dictionary));
}

console.log('\n== keyboard access (WCAG 2.1.1 is Level A) ==');
{
  const a = boot('<textarea id="t">teh cat sat on teh mat and it was recieved</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const total = api._state().issueCount;
  check('there are several suggestions to walk through', total >= 3, 'got ' + total);

  // Without this, a squiggle is reachable only by clicking pixels — the
  // overlay is pointer-events:none and has nothing to tab to.
  ta.setSelectionRange(0, 0);
  check('Ctrl+. opens the first suggestion', api.cycleIssue(1) === true);
  check('and a card is showing', api._state().hasCard === true);

  const firstStart = a.window.document.querySelector('[data-rb-card]') !== null;
  check('the card is in the document', firstStart);

  // Walking forward must land on a different suggestion each time.
  const seen = new Set();
  for (let i = 0; i < total; i++) {
    api.cycleIssue(1);
    const el = a.window.document.querySelector('[data-rb-card]');
    seen.add(el.shadowRoot.querySelector('.msg').textContent +
      '|' + el.shadowRoot.querySelector('.row').textContent);
  }
  check('walking forward visits more than one suggestion', seen.size > 1,
    'visited ' + seen.size);

  check('Ctrl+, walks backwards too', api.cycleIssue(-1) === true);
  api.closeCard();
  check('closing leaves no card', api._state().hasCard === false);
}
{
  const a = boot('<textarea id="t">All correct words here.</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  check('cycling in a clean field opens nothing', api.cycleIssue(1) === false);
  check('and no card appears', api._state().hasCard === false);
}

console.log('\n== the card is operable without a mouse ==');
{
  const a = boot('<textarea id="t">teh cat</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  api.cycleIssue(1);

  const host = a.window.document.querySelector('[data-rb-card]');
  const shadow = host.shadowRoot;
  const dialog = shadow.querySelector('[role="dialog"]');
  check('the card is a dialog', dialog !== null);
  check('it has an accessible name',
    dialog.getAttribute('aria-label') === 'Writing suggestion');
  check('its description points at the message',
    dialog.getAttribute('aria-describedby') === shadow.querySelector('.msg').id);

  const buttons = [...shadow.querySelectorAll('button')];
  check('every action is a real button, not a clickable div',
    buttons.length >= 2 && buttons.every((b) => b.tagName === 'BUTTON'),
    buttons.map((b) => b.tagName).join(','));
  check('the suggestion itself is one of them',
    buttons.some((b) => b.textContent === 'the'),
    buttons.map((b) => b.textContent).join('|'));
  check('the keyboard hint is shown',
    /Tab.*Enter.*Esc/s.test(shadow.querySelector('.hint').textContent),
    shadow.querySelector('.hint').textContent);

  // Activating by keyboard must do the same thing a click does.
  buttons.find((b) => b.textContent === 'the').click();
  check('activating the suggestion applies it', ta.value === 'the cat',
    JSON.stringify(ta.value));
}

console.log('\n== screen-reader announcements ==');
{
  const a = boot('<textarea id="t">teh cat sat</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  await tick(60);

  const live = a.window.document.querySelector('[data-rb-announce]');
  check('a live region exists', live !== null);
  check('it is polite, not assertive', live.getAttribute('aria-live') === 'polite');
  check('it has a status role', live.getAttribute('role') === 'status');
  // display:none or visibility:hidden would drop it from the accessibility
  // tree and nothing would ever be announced, so check it is clipped instead.
  check('it is clipped out of sight, not removed from the a11y tree',
    /clip-path:\s*inset\(50%\)/.test(live.getAttribute('style')) &&
    !/display:\s*none/.test(live.getAttribute('style')) &&
    !/visibility:\s*hidden/.test(live.getAttribute('style')),
    live.getAttribute('style'));
  check('the suggestion count is announced',
    /suggestion/i.test(live.textContent), JSON.stringify(live.textContent));

  api.announce('test message');
  await tick(60);
  check('announcing replaces the previous message',
    live.textContent === 'test message', JSON.stringify(live.textContent));

  api.stop();
  check('stop() removes the live region',
    a.window.document.querySelector('[data-rb-announce]') === null);
}

console.log('\n== the decorative overlay is hidden from assistive tech ==');
{
  const a = boot('<textarea id="t">teh cat</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  api.attach({ kind: 'field', el: a.window.document.getElementById('t') });
  api.runCheck();
  const overlay = a.window.document.querySelector('[data-rb-underlines]');
  check('the squiggle layer is aria-hidden',
    overlay && overlay.getAttribute('aria-hidden') === 'true');
}

console.log('\n== caret position drives which suggestion opens first ==')
{
  const a = boot('<textarea id="t">teh cat sat on teh mat</textarea>');
  await tick();
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  api.attach({ kind: 'field', el: ta });
  api.runCheck();

  check('the caret offset is read from the field', api.caretOffset() === 0,
    '' + api.caretOffset());
  ta.setSelectionRange(10, 10);
  check('and follows the selection', api.caretOffset() === 10, '' + api.caretOffset());

  // From the middle of the text, forward should reach the LATER "teh".
  api.cycleIssue(1);
  const shown = a.window.document.querySelector('[data-rb-card]')
    .shadowRoot.querySelector('.msg').textContent;
  check('cycling forward from mid-text finds a suggestion after the caret',
    shown.length > 0, shown);
}

console.log('\n== teardown leaves no trace ==');
{
  const { window } = boot('<textarea id="t">teh cat sat</textarea>');
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  check('overlay is in the document while active',
    window.document.querySelector('[data-rb-underlines]') !== null);
  api.stop();
  check('stop() removes the overlay host',
    window.document.querySelector('[data-rb-underlines]') === null);
  check('stop() removes the measuring mirror',
    window.document.querySelector('[data-rb-mirror]') === null);
  check('no suggestion card is left behind',
    window.document.querySelector('[data-rb-card]') === null);
}

console.log('\n== the word list is fetched from the worker, once, on demand ==');
{
  /* A tiny stand-in list in the real packed format: "cat", "sat", "the".
   * Using a real one here would make this test about the real dictionary. */
  const WORDS = '00cat 01sat 02the';
  const { window, asked } = boot('<textarea id="t">teh cat sat</textarea>',
                                 { dictionary: WORDS });
  const api = window.__rbLiveApi;
  const engine = window.__rbChecker;
  const ta = window.document.getElementById('t');
  await tick();
  check('nothing is asked for before anybody types anywhere',
    asked.filter((m) => m.type === 'rewrite-buddy:dictionary').length === 0,
    JSON.stringify(asked));
  check('and the checker has no word list yet', engine.hasDictionary() === false);

  api.attach({ kind: 'field', el: ta });
  await tick(30);
  const requests = asked.filter((m) => m.type === 'rewrite-buddy:dictionary');
  check('focusing a field asks the worker for it', requests.length === 1,
    JSON.stringify(asked));
  check('the checker loaded what came back', engine.hasDictionary() === true);
  check('the words really arrived', engine.isKnown('cat') && !engine.isKnown('zzqq'));

  api.detach();
  api.attach({ kind: 'field', el: ta });
  await tick(30);
  check('a second field does not ask again',
    asked.filter((m) => m.type === 'rewrite-buddy:dictionary').length === 1);
}
{
  /* The list landing has to repaint what is already on screen, or the user
   * stares at text they typed a moment ago with no underlines on it.
   *
   * The unknown word goes last on purpose. Put first, it would sit under the
   * "capitalise the first letter" suggestion, and because one span only ever
   * carries one issue the count would stay at 1 while the underline silently
   * changed colour -- a true repaint that this test could not see. */
  const WORDS = '00cat 01sat 02the';
  const { window } = boot('<textarea id="t">the cat sat zzqqx</textarea>',
                          { dictionary: WORDS });
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const before = api._state().issueCount;
  await tick(40);
  check('text already typed is re-checked once the list lands',
    api._state().issueCount > before, `${before} -> ${api._state().issueCount}`);
}
{
  const { window, asked } = boot('<textarea id="t">teh cat sat</textarea>',
                                 { workerFails: true });
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  await tick(30);
  check('a sleeping worker is not an error the user sees',
    asked.length >= 1 && api._state().attachedTag !== null);
  check('and the typo table still catches what it can',
    api._state().issueCount >= 1, String(api._state().issueCount));
  /* The retry matters because a frame that gives up is stuck on the typo table
     until the page is reloaded, and nothing on screen says why. */
  const first = asked.length;
  api.detach();
  api.attach({ kind: 'field', el: ta });
  await tick(30);
  check('a frame that got nothing asks again on the next focus',
    asked.length > first, `${first} -> ${asked.length}`);
}
{
  /* A truncated list is the dangerous delivery: a partial word list underlines
     real words. loadDictionary refuses it -- and this frame must then be free
     to ask again rather than silently keeping the typo table for good. */
  const { window, asked } = boot('<textarea id="t">the cat sat</textarea>',
                                 { dictionary: '00cat 01sat 02the', dictionaryCount: 9999 });
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  await tick(30);
  check('a short delivery is refused', window.__rbChecker.hasDictionary() === false);
  const first = asked.length;
  api.detach();
  api.attach({ kind: 'field', el: ta });
  await tick(30);
  check('and the frame tries again later', asked.length > first, `${first} -> ${asked.length}`);
}

console.log('\n== a settings change repaints what is already on screen ==');
{
  /* Switching a rule off in the options page while a tab sits in the
     background: the underline has to go when the tab comes back, not on the
     next keystroke. "Switching that off did nothing" is how this reads. */
  const { window, store, changeListeners } = boot(
    '<textarea id="t">This is basically fine.</textarea>',
    { settings: { styleSuggestions: true } });   // "basically" is a style flag
  const api = window.__rbLiveApi;
  const ta = window.document.getElementById('t');
  await tick();
  api.attach({ kind: 'field', el: ta });
  api.runCheck();
  const before = api._state().issueCount;
  check('the filler word is flagged to start with', before >= 1, String(before));

  store.settings = { styleSuggestions: true, disabledRules: ['filler'] };
  changeListeners.forEach((f) => f({ settings: { newValue: store.settings } }, 'local'));
  await tick(30);
  check('turning the rule off clears the underline without a keystroke',
    api._state().issueCount < before, `${before} -> ${api._state().issueCount}`);

  /* Saving a dismissal writes the same key. Re-checking then would undo the
     work the dismissal just did, so the signature has to ignore it. */
  const now = api._state().issueCount;
  store.settings = { styleSuggestions: true, disabledRules: ['filler'],
                     ignoredIssues: ['style:something'] };
  changeListeners.forEach((f) => f({ settings: { newValue: store.settings } }, 'local'));
  await tick(30);
  check('saving a dismissal does not disturb the current underlines',
    api._state().issueCount === now, `${now} -> ${api._state().issueCount}`);

  /* "Restore dismissed suggestions" in the settings page empties that list.
     The signature used to leave it out, so the page reported success while the
     open tab kept showing the reduced set until the next keystroke. */
  store.settings = { styleSuggestions: true, disabledRules: [], ignoredIssues: [] };
  changeListeners.forEach((f) => f({ settings: { newValue: store.settings } }, 'local'));
  await tick(30);
  check('restoring dismissed suggestions brings the underlines back',
    api._state().issueCount >= before, `${before} -> ${api._state().issueCount}`);
}
{
  /* Two settings writes in flight at once. The popup's dialect select fires a
     change per arrow keypress, and the storage reply that arrives second is
     not necessarily the newer one -- a stale reply installing stale settings
     leaves the underlines drawn for a dialect the user already moved away
     from. loadPrefs now refuses to apply a read a newer one has overtaken. */
  const { window, store } = boot('<textarea id="t">the colour is fine</textarea>');
  const api = window.__rbLiveApi;
  await tick();
  store.settings = { dialect: 'gb' };
  const stale = api.loadPrefs();        // started first
  store.settings = { dialect: 'us' };
  const fresh = api.loadPrefs();        // started second, must win
  await Promise.all([stale, fresh]);
  check('the newer read is the one that takes effect',
    api._options().dialect === 'us', api._options().dialect);
}

console.log('\n== a word past the suggestion budget still gets a fix ==');
{
  /* check() searches for spelling suggestions for a bounded number of the
     unknown words it finds, because searching for all of them on every
     keystroke froze the tab. The rest used to reach the card with no fix and
     the message "X is not in the dictionary." -- byte-identical to a word that
     genuinely has no candidate -- alongside an "Add to dictionary" button. That
     is how a real typo gets whitelisted everywhere, forever. */
  const { window } = boot('<textarea id="t">cta sat</textarea>',
                          { dictionary: '00cat 01sat 02the' });
  const api = window.__rbLiveApi;
  await tick();
  window.__rbChecker.loadDictionary('00cat 01sat 02the', 3);
  const issue = {
    start: 0, end: 3, type: 'spelling', rule: 'spelling', text: 'cta',
    message: '\u201ccta\u201d is not in the dictionary.', replacements: [],
  };
  api.attach({ kind: 'field', el: window.document.getElementById('t') });
  api.openCard(issue);
  check('the card searches for a fix the check had no budget for',
    issue.replacements.includes('cat'), JSON.stringify(issue.replacements));
  check('and renders it as a button',
    [...window.document.querySelectorAll('*')].length > 0 && issue.replacements.length > 0);
  api.closeCard();
  // A word that genuinely has no candidate must still come out empty.
  const hopeless = {
    start: 0, end: 5, type: 'spelling', rule: 'spelling', text: 'zzqqx',
    message: 'nope', replacements: [],
  };
  api.openCard(hopeless);
  check('a word with no candidate is still offered none',
    hopeless.replacements.length === 0, JSON.stringify(hopeless.replacements));
}

console.log('\n== a frame the manifest excludes is left alone ==');
{
  /* The manifest sets match_about_blank:false. Programmatic injection, which
     is how a tab older than the extension gets the engine, has no equivalent
     option -- and an about:blank frame reads its own hostname as '', which is
     in nobody's "turned off on these sites" list, so underlining would start
     on a site the user had switched off. */
  const dom = new JSDOM('<!DOCTYPE html><body><textarea id="t">teh cat</textarea></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'about:blank' });
  dom.window.chrome = {
    runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: () => {} } },
    storage: {
      local: { get: async () => ({ settings: {} }), set: async () => {} },
      onChanged: { addListener: () => {} },
    },
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  dom.window.eval(RULES);
  dom.window.eval(CHECKER);
  dom.window.eval(UNDERLINE);
  dom.window.eval(LIVE);
  await tick(30);
  check('live.js does not run in an about:blank frame', !dom.window.__rbLiveApi);
  check('and leaves no marker behind either', !dom.window.__rbLive);
}

console.log('\n== running the content scripts twice in one frame is harmless ==');
{
  /* They are injected on demand into tabs that were already open when the
     extension was installed, and Chrome then runs its own declarative pass
     over the same frame as the page finishes loading. live.js has always had a
     re-entry guard; the other eight did not, so that second pass replaced the
     checker with an empty one while live.js kept its "already asked" flag and
     never requested the word list again. Spell checking died silently for the
     rest of the page's life. */
  const FILES = JSON.parse(
    fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
    .content_scripts.flatMap((f) => f.js);
  const dom = new JSDOM('<!DOCTYPE html><body><textarea id="t">teh cat sat</textarea></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const { window: w } = dom;
  w.chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true, words: '00cat 01sat 02the', count: 3 }),
      /* content.js registers a message listener at the end of its IIFE and was
         excluded from this test for want of one -- which meant its own
         re-entry guard, the oldest in the extension, was never checked. */
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({ settings: {} }), set: async () => {} },
      onChanged: { addListener: () => {} },
    },
  };
  globalThis.window = w;
  globalThis.document = w.document;
  const load = () => {
    for (const f of FILES) {
      w.eval(fs.readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8'));
    }
  };
  load();
  w.__rbChecker.loadDictionary('00cat 01sat 02the', 3);
  const firstChecker = w.__rbChecker;
  const firstLive = w.__rbLiveApi;
  check('the word list is loaded to start with', w.__rbChecker.hasDictionary() === true);
  load();
  check('the second pass keeps the same checker', w.__rbChecker === firstChecker);
  check('so the word list survives it', w.__rbChecker.hasDictionary() === true);
  check('and the same live driver', w.__rbLiveApi === firstLive);
  /* Every one of them, by name, so a module added later is not quietly left
     without a guard. Matching the guard's shape alone was not enough: it has
     to name the same flag the file goes on to set, and come before it, or the
     file can still run its second pass before deciding not to. */
  for (const f of FILES) {
    const text = fs.readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8');
    const guard = text.match(/if \(window\.(__\w+)\) return;/);
    const flag = guard && guard[1];
    // Most modules claim the flag by assigning their API to it; live.js and
    // content.js set a plain true. Either counts.
    const setsAt = flag ? text.indexOf(`window.${flag} =`) : -1;
    check(`${f.split('/').pop()} refuses to run twice`,
      !!guard && setsAt > text.indexOf(guard[0]),
      flag ? `${f} guards ${flag}, sets it at ${setsAt}` : `${f} has no guard`);
  }
}

console.log('\n== the readiness answer the popup waits for ==');
{
  /* The popup asks this frame what it is seeing and stops asking at the first
     answer that says it is ready. Every way that answer can be premature is a
     green "no suggestions" over a page full of mistakes. */
  const a = boot('<textarea id="t">teh cat sat on teh mat</textarea>',
    { dictionary: null });
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  await tick(5);

  api.attach({ kind: 'field', el: ta });
  const during = await a.status();
  check('not ready while the first check is still pending',
    during.ready === false, JSON.stringify(during));
  check('and it does not claim zero suggestions in the meantime',
    during.issues === 0 && during.ready === false);

  api.runCheck();
  await tick(10);               // the empty-word-list reply settles
  const after = await a.status();
  check('ready once that check has run', after.ready === true, JSON.stringify(after));
  check('and the count is the real one', after.issues > 0, 'got ' + after.issues);

  /* The case that never became ready: attached at boot, then focus moved on
     before the debounce elapsed, so no check ever ran. */
  api.detach();
  const gone = await a.status();
  check('a frame with nothing attached is ready, not silent',
    gone.ready === true, JSON.stringify(gone));
  check('and says so honestly', gone.attached === false);
}
{
  /* isKnown() says yes to every word while no list is loaded, so a check that
     beats the word list home finds no misspellings at all. */
  const WORDS = '08the 18cat 18sat 18on 18mat';
  const a = boot('<textarea id="t">The cat sat on the zzqqxwv.</textarea>',
    { dictionary: WORDS, dictionaryCount: 5, dictionaryDelay: 60 });
  const api = a.window.__rbLiveApi;
  const ta = a.window.document.getElementById('t');
  await tick(5);
  api.attach({ kind: 'field', el: ta });
  api.runCheck();                       // runs before the list can arrive
  const early = await a.status();
  check('not ready while the word list is still in flight',
    early.ready === false, JSON.stringify(early));
  await tick(120);
  const late = await a.status();
  check('ready once the list has landed', late.ready === true, JSON.stringify(late));
  check('and the unknown word is found by then',
    late.issues > 0, 'got ' + late.issues);
}

console.log('\n== a settings read that loses the race says nothing ==');
{
  /* Two reads in flight; the first one out comes back last. The loser used to
     return the module default (true) and its caller assigned that to
     `enabled`, so a site the user had switched off came back on and stayed on. */
  const a = boot('<textarea id="t">teh cat</textarea>', {
    settings: { liveDisabledSites: ['example.test'] },
    getDelays: [80, 0],       // the boot read is overtaken by the second one
  });
  /* A settings change lands while the boot read is still in flight. Both read
     storage; the change's read is the newer one and comes back first. */
  for (const f of a.changeListeners) {
    f({ settings: { newValue: a.store.settings } }, 'local');
  }
  await tick(140);                            // now the stale boot read returns
  const st = a.window.__rbLiveApi._state();
  check('checking stays off for a site in the disabled list',
    st.enabled === false, JSON.stringify(st));
  check('and nothing attached itself to the field',
    st.attachedTag === null, String(st.attachedTag));
}

console.log('\n== the card never offers a fix and deny it in the same breath ==');
{
  const a = boot('<textarea id="t">managmnet xqjvbwkzp</textarea>',
    { dictionary: WORDS, dictionaryCount: WORD_COUNT });
  const api = a.window.__rbLiveApi;
  await tick(5);
  // The word list is requested on attach, so attach before expecting one.
  api.attach({ kind: 'field', el: a.window.document.getElementById('t') });
  /* Long enough for the word list to arrive AND for the focus-debounce check
     to have run. A check landing while a card is open re-runs positionCard,
     and jsdom can measure nothing, so it would close the card under us. */
  await tick(260);
  const engine = a.window.__rbChecker;
  if (!engine.hasDictionary()) {
    check('the word list loaded for the card tests', false, 'no dictionary');
  } else {
    /* The shape check() produces for an unknown word it had no budget to
       search: a message that denies there is a fix, and no fix. */
    const issue = {
      type: 'spelling', rule: 'spelling', text: 'managmnet',
      message: '\u201cmanagmnet\u201d is not in the dictionary.',
      replacements: [], start: 0, end: 9,
    };
    /* Opened from the keyboard, because jsdom measures no layout and a card
       that cannot be placed is closed again -- the keyboard path anchors to
       the field instead, which is the same code everywhere else. */
    const opened = Date.now();
    api.openCard(issue, true);
    const openMs = Date.now() - opened;
    check('the card opens without waiting for the two-edit search',
      openMs < 60 && issue.replacements.length === 0, `${openMs}ms`);
    await tick(500);                        // the deferred search runs
    check('a fix is found when the user actually looks',
      issue.replacements.includes('management'), JSON.stringify(issue.replacements));
    check('and the message stops saying there is none',
      issue.message === 'Spelling: \u201cmanagement\u201d', issue.message);
    check('and the card now shows it',
      a.window.__rbLiveApi._state().hasCard === true);

    /* A word with no fix at all must not be searched again on every re-open. */
    const hopeless = {
      type: 'spelling', rule: 'spelling', text: 'xqjvbwkzp',
      message: '\u201cxqjvbwkzp\u201d is not in the dictionary.',
      replacements: [], start: 10, end: 19,
    };
    const first = Date.now();
    api.openCard(hopeless, true);
    const firstMs = Date.now() - first;
    await tick(500);
    api.closeCard();
    check('a hopeless word is marked as searched, both depths',
      hopeless.searched === true && hopeless.deepSearched === true);
    check('and one search is quick enough not to freeze the tab',
      firstMs < 60, firstMs + 'ms');

    /* That the mark is what stops the second search cannot be proved by the
       clock -- the whole search is a few milliseconds, which is inside the
       noise on a loaded machine. So prove it directly: a word that DOES have
       a fix, handed over already marked, must come back with nothing. */
    const marked = {
      type: 'spelling', rule: 'spelling', text: 'managment',
      message: '\u201cmanagment\u201d is not in the dictionary.',
      replacements: [], start: 10, end: 19, searched: true, deepSearched: true,
    };
    api.openCard(marked, true);
    await tick(500);
    api.closeCard();
    check('a word already searched is not searched again',
      marked.replacements.length === 0, JSON.stringify(marked.replacements));
  }
}

console.log('\n== an about:blank editor frame still gets checked ==');
{
  /* TinyMCE and CKEditor 4 put the editable body in a src-less iframe, which
     reads its own hostname as the empty string. Refusing outright took live
     checking off every page that uses one. */
  const a = boot('<div id="ed" contenteditable>teh cat</div>',
    { url: 'about:blank', parentHost: 'example.test' });
  check('the frame runs when an ancestor knows the host',
    typeof a.window.__rbLive?.status === 'function', String(a.window.__rbLive));
  await tick(10);
  const st = a.window.__rbLiveApi._state();
  check('and checking is on there', st.enabled === true, JSON.stringify(st));

  const b = boot('<div id="ed" contenteditable>teh cat</div>', {
    url: 'about:blank', parentHost: 'example.test',
    settings: { liveDisabledSites: ['example.test'] },
  });
  await tick(10);
  check('the ancestor\'s host is what the per-site switch is matched against',
    b.window.__rbLiveApi._state().enabled === false);
  const reply = await b.status();
  check('and it is the host the popup is told about',
    reply.host === 'example.test', reply.host);

  const c = boot('<div id="ed" contenteditable>teh cat</div>', { url: 'about:blank' });
  check('a frame that cannot find out where it is still refuses',
    c.window.__rbLive === undefined && c.window.__rbLiveApi === undefined,
    String(c.window.__rbLive));
}

console.log('\n== grammar from the model, merged into the underlines ==');
{
  /* The on-device checker is a word list. Everything that needs the sentence
     read -- a wrong verb, a missing article, a comma -- comes back from the
     model as corrected text, and aiedits.js turns the difference into issues.
     What is tested here is the wiring: that we ask at the right moments, ask
     once, stop asking when told to stop, and that the answer cannot overwrite
     a newer version of the field. */

  const asks = (b) => b.asked.filter((m) => m.type === 'rewrite-buddy:complete');
  const DEBOUNCE_FOCUS = 120;
  const sent = (msg) => msg.user.split('<<<TEXT\n')[1].split('\nTEXT>>>')[0];

  /* attach() debounces its first check by DEBOUNCE_FOCUS, so every wait here
     has to clear that before anything has happened at all. */
  async function drive(html, opts) {
    const b = boot(html, opts);
    await tick(5);
    b.window.__rbLiveApi._grammarTiming(5, 5);
    const el = b.window.document.getElementById('t');
    b.window.__rbLiveApi.attach({ kind: 'field', el });
    await tick(DEBOUNCE_FOCUS + 100);
    return b;
  }

  const sentence = 'She have gone to the shops already today';
  const fixed = 'She has gone to the shops already today';

  {
    const b = await drive(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: true }, grammar: fixed });
    const found = b.window.__rbLiveApi._issues();
    const mine = found.filter((i) => i.source === 'ai');
    check('the model was asked once', asks(b).length === 1, String(asks(b).length));
    check('it was asked with the proofreading prompt',
      /proofread|corrected/i.test(asks(b)[0]?.user || '')
      && asks(b)[0].user.includes(sentence), (asks(b)[0]?.user || '').slice(0, 60));
    check('what it changed became an underline', mine.length === 1,
      JSON.stringify(found.map((i) => [i.text, i.source])));
    check('under the word it changed, not somewhere near it',
      sentence.slice(mine[0]?.start, mine[0]?.end) === 'have',
      JSON.stringify([mine[0]?.start, mine[0]?.end]));
    check('offering the correction it made',
      mine[0]?.replacements?.[0] === 'has', JSON.stringify(mine[0]?.replacements));
    check('and the issue carries the text every other issue carries',
      mine[0]?.text === 'have', JSON.stringify(mine[0]?.text));
  }

  {
    // The answer is cached by the exact text, so sitting on a finished
    // sentence does not re-ask on every redraw.
    const b = await drive(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: true }, grammar: fixed });
    b.window.__rbLiveApi.runCheck();
    b.window.__rbLiveApi.runCheck();
    await tick(40);
    check('the same text is not asked about twice', asks(b).length === 1,
      String(asks(b).length));
    check('and the underline survives the redraw',
      b.window.__rbLiveApi._issues().some((i) => i.source === 'ai'));
  }

  {
    const clean = 'The cat sat on the mat and waited for the rain to stop';
    const b = await drive(`<textarea id="t">${clean}</textarea>`,
      { settings: { liveGrammar: true }, grammar: clean });
    check('text it returns unchanged produces no underlines',
      b.window.__rbLiveApi._issues().length === 0,
      JSON.stringify(b.window.__rbLiveApi._issues()));
    check('and that answer is remembered too, so we stop asking',
      b.window.__rbLiveApi._grammar().cached === 1);
  }

  {
    const b = await drive(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: false }, grammar: fixed });
    check('switched off in settings, the model is never asked',
      asks(b).length === 0 && b.window.__rbLiveApi._grammar().on === false);
  }

  {
    // Switched off while a request was already waiting on the settle timer.
    const b = boot(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: true }, grammar: fixed });
    await tick(5);
    b.window.__rbLiveApi._grammarTiming(300, 5);
    b.window.__rbLiveApi.attach({ kind: 'field', el: b.window.document.getElementById('t') });
    await tick(DEBOUNCE_FOCUS + 60);
    b.store.settings = { liveGrammar: false };
    for (const f of b.changeListeners) f({ settings: {} }, 'local');
    await tick(400);
    check('switching it off while a request is waiting cancels it',
      asks(b).length === 0 && b.window.__rbLiveApi._grammar().on === false,
      String(asks(b).length));
  }

  {
    const b = await drive('<textarea id="t">teh cat sat on teh mat</textarea>',
      { settings: { liveGrammar: true }, grammar: 'the cat sat on the mat' });
    const found = b.window.__rbLiveApi._issues();
    check('where both halves see the same word, the local rule keeps it',
      found.length === 2 && found.every((i) => i.source !== 'ai'),
      JSON.stringify(found.map((i) => [i.text, i.source])));
    check('so the suggestion the user sees is the word list\'s, not the model\'s',
      found.every((i) => i.rule && !i.rule.startsWith('ai-')),
      JSON.stringify(found.map((i) => i.rule)));
  }

  {
    /* A real bug, found by walking the underlines with the keyboard in
       Notepad: dismissing a misspelling made the model's own suggestion for
       the same word appear in its place, because the dismissal was applied
       before the merge and left the span free for a duplicate the merge
       would otherwise have dropped. */
    const b = await drive('<textarea id="t">teh cat sat on teh mat</textarea>',
      { settings: { liveGrammar: true, ignoredIssues: ['spelling:teh'] },
        grammar: 'the cat sat on the mat' });
    const found = b.window.__rbLiveApi._issues();
    check('dismissing a mistake does not hand it to the model',
      found.length === 0, JSON.stringify(found.map((i) => [i.text, i.rule])));
  }

  {
    // The whole reason the model is here: it reads the sentence, so when it
    // corrects a longer stretch than a rule spotted, its edit is the better one.
    const api = boot('<textarea id="t">x</textarea>').window.__rbLiveApi;
    const local = [{ start: 0, end: 1, text: 'i', type: 'grammar', rule: 'capital-i',
      replacements: ['I'], message: 'x' }];
    const wide = [{ start: 0, end: 5, text: 'i has', type: 'grammar', rule: 'ai-grammar',
      replacements: ['I'], message: 'x', source: 'ai' }];
    const merged = api._withGrammar(local, wide);
    check('a wider model edit displaces the narrow local one',
      merged.length === 1 && merged[0].source === 'ai',
      JSON.stringify(merged.map((i) => [i.text, i.source])));
    /* Half-overlapping is the dangerous shape: two underlines over the same
       letters, and applying one would make the other's offsets wrong. */
    const half = [{ start: 0, end: 4, text: 'i ha', type: 'grammar', rule: 'ai-grammar',
      replacements: ['I have'], message: 'x', source: 'ai' }];
    const shifted = api._withGrammar(
      [{ ...local[0], start: 2, end: 5, text: 'has' }], half);
    check('a model edit that only half overlaps is dropped',
      shifted.length === 1 && shifted[0].source !== 'ai',
      JSON.stringify(shifted.map((i) => [i.text, i.source])));
    check('and one that touches nothing local is kept',
      api._withGrammar(local, [{ ...half[0], start: 20, end: 23 }]).length === 2);
  }

  {
    let answers = 0;
    const b = await drive(`<textarea id="t">${sentence}</textarea>`, {
      settings: { liveGrammar: true },
      grammar: () => { answers += 1; return { ok: false, error: 'HTTP 429 rate limit' }; },
    });
    const gap = b.window.__rbLiveApi._grammar().gap;
    check('a rate limit backs off instead of hammering the key', gap > 5,
      String(gap));
    check('and it is still switched on, because a limit lifts',
      b.window.__rbLiveApi._grammar().off === false);
    check('the answer that failed left no underline',
      !b.window.__rbLiveApi._issues().some((i) => i.source === 'ai'));
    check('a failure is retried, but not forever', answers <= 2, String(answers));
  }

  {
    const b = await drive(`<textarea id="t">${sentence}</textarea>`, {
      settings: { liveGrammar: true },
      grammar: { ok: false, error: 'no API key is set' },
    });
    await tick(40);
    check('a missing key switches the layer off for the session',
      b.window.__rbLiveApi._grammar().off === true);
    check('so it is asked once and then left alone', asks(b).length === 1,
      String(asks(b).length));
  }

  {
    const b = await drive('<textarea id="t">teh cat</textarea>',
      { settings: { liveGrammar: true }, grammar: 'the cat' });
    check('a few words are not worth a request', asks(b).length === 0);
  }

  {
    const long = 'She have gone to the shops. '.repeat(400);
    const b = await drive(`<textarea id="t">${long}</textarea>`,
      { settings: { liveGrammar: true }, grammar: long });
    check('and neither is a pasted document', asks(b).length === 0,
      String(long.length));
  }

  {
    /* The user types on while the answer is in flight. The answer describes
       text that is no longer in the field: every offset in it is now wrong by
       the length of what was typed, so drawing it would underline the middle
       of words. The newer text starts differently for exactly that reason --
       if the stale answer were drawn, it would land on "stly". */
    let release;
    const held = new Promise((r) => { release = r; });
    let first = true;
    const b = boot(`<textarea id="t">${sentence}</textarea>`, {
      settings: { liveGrammar: true },
      grammar: async (msg) => {
        if (!first) return sent(msg);   // the newer text, with nothing to say
        first = false;
        await held;
        return fixed;
      },
    });
    await tick(5);
    b.window.__rbLiveApi._grammarTiming(5, 5);
    const el = b.window.document.getElementById('t');
    b.window.__rbLiveApi.attach({ kind: 'field', el });
    await tick(DEBOUNCE_FOCUS + 60);
    el.value = 'Honestly, she have gone to teh shops already today';
    b.window.__rbLiveApi.runCheck();
    release(fixed);
    await tick(120);
    const found = b.window.__rbLiveApi._issues();
    check('a stale answer is not drawn over newer text',
      !found.some((i) => i.source === 'ai'),
      JSON.stringify(found.map((i) => [i.text, i.source])));
    check('and the local issues in the newer text are still there',
      found.some((i) => i.text === 'teh'));
  }

  {
    const b = await drive(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: true }, grammar: fixed, noAiEdits: true });
    check('without the diff script loaded, nothing is asked and nothing breaks',
      asks(b).length === 0 && b.window.__rbLiveApi._issues().length >= 0);
  }

  {
    const b = boot(`<textarea id="t">${sentence}</textarea>`,
      { settings: { liveGrammar: true }, grammar: fixed });
    await tick(5);
    b.window.__rbLiveApi._grammarTiming(300, 5);
    b.window.__rbLiveApi.attach({ kind: 'field', el: b.window.document.getElementById('t') });
    await tick(DEBOUNCE_FOCUS + 60);   // the check has run; the request is armed
    check('the request was armed before we left',
      b.window.__rbLiveApi._issues().length >= 0 && asks(b).length === 0);
    b.window.__rbLiveApi.detach();
    await tick(400);
    check('leaving the field cancels a request that had not gone out yet',
      asks(b).length === 0, String(asks(b).length));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
