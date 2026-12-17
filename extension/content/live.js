/* Live proofreading driver.
 *
 * Watches whatever the user is typing in, runs the local checker, and asks the
 * underline layer to draw. No network, no API key, no cost — this half of the
 * product works offline. The LLM half stays behind the hotkey.
 *
 * The subtle part is offsets. element.innerText is not the string the DOM
 * actually holds: it collapses whitespace and invents newlines at block
 * boundaries. Checking innerText and then positioning by text-node offsets
 * puts underlines under the wrong words. So buildModel() produces the text and
 * the offset->node map together, from one walk.
 */
(() => {
  if (window.__rbLive) return;

  /* Which site are we on? Normally this frame's own hostname -- but an
   * about:blank or srcdoc frame reads that as the empty string, which is in
   * nobody's "turned off on these sites" list, so underlining there would
   * ignore a site the user had switched off.
   *
   * The manifest sets match_about_blank:false, so Chrome never injects us into
   * such a frame declaratively. Programmatic injection -- how a tab that was
   * already open when the extension was installed gets the engine -- has no
   * equivalent option, so the rule belongs here. Refusing outright was too
   * blunt: the classic iframe-based editors (TinyMCE, CKEditor 4) put the
   * editable body in precisely this kind of frame, and bailing out would take
   * live checking off every page that uses one. Such a frame inherits its
   * parent's origin, so ask the ancestors, and give up only when none of them
   * will say. */
  const host = (() => {
    if (window.location.hostname) return window.location.hostname;
    let frame = window;
    for (let hops = 0; hops < 20 && frame !== frame.parent; hops += 1) {
      frame = frame.parent;
      try {
        if (frame.location.hostname) return frame.location.hostname;
      } catch {
        return '';        // cross-origin ancestor: we cannot know where we are
      }
    }
    return '';
  })();
  if (!host && window.location.protocol === 'about:') return;

  /* The marker a second injection stands down on, and the one call the popup
   * makes in every frame at once. An object rather than `true` because an
   * injected function cannot otherwise reach into this closure. */
  window.__rbLive = { status: () => statusAnswer() };

  const DEBOUNCE_TYPING = 550;
  const DEBOUNCE_FOCUS = 120;
  const MIN_CHARS = 3;
  const MAX_CHARS = 20000;

  const CHECKABLE_INPUT_TYPES = new Set(['text', 'search', '']);
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H1|H2|H3|H4|H5|H6|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TD|TH|TR|UL)$/;

  /* Editors where spell-checking is noise, not help. */
  const CODE_EDITORS = '.cm-content, .cm-editor, .monaco-editor, .ace_editor, .CodeMirror, [data-mode-id]';
  /* The de-facto opt-out attributes sites already use to turn Grammarly off.
   * Honouring them is free and it is what a well-behaved writing tool does. */
  const OPT_OUT = '[data-gramm="false"], [data-gramm_editor="false"], [data-enable-grammarly="false"], [data-rb-ignore]';
  /* An explicit instruction to us, which outranks the generic one a page gives
   * the browser. An editor that sets spellcheck="false" so it can draw its own
   * underlines would otherwise get nothing from us either. data-rb-check="false"
   * means the opposite, so nobody writing the obvious thing gets the opposite
   * of what they asked for. */
  const OPT_IN = '[data-rb-check]';

  let enabled = true;
  let attached = null;      // the element we are watching
  let model = null;         // { text, map } for the attached element
  let issues = [];
  let ignored = new Set();  // "rule:text" the user dismissed, persisted
  let checkOptions = {};    // dialect, dictionary, rule switches

  /* ------------------------- grammar, by the model ------------------------- */
  /* The on-device checker is a word list and a handful of rules. Measured on
   * the BEA-2019 benchmark it finds 88% of misspellings and a few per cent of
   * the mistakes in punctuation, verbs, articles and prepositions -- together
   * more than half of what a proofreader marks. Those need the sentence read,
   * so when the typing stops the paragraph goes to the configured model and
   * what it changes becomes more underlines. aiedits.js does the diff, and it
   * is the same file the desktop app runs, so both ask the same question and
   * read the answer the same way. */
  const GRAMMAR_SETTLE = 1100;     // the typing has actually stopped
  const GRAMMAR_MIN_GAP = 2500;    // a free key is small; do not spend it fast
  const GRAMMAR_MAX_GAP = 45000;   // where backing off stops
  const GRAMMAR_CACHE = 40;
  const GRAMMAR_MIN_CHARS = 12;
  const GRAMMAR_SYSTEM =
    'You are a careful proofreader. You reply with corrected text and nothing else.';
  /* The settle and the gap are copied into variables because the test suite
     drives this with real timers: 1.1 seconds of waiting in front of every
     assertion would make that suite minutes long. Nothing in the extension
     itself changes them. */
  let grammarSettle = GRAMMAR_SETTLE;
  let grammarMinGap = GRAMMAR_MIN_GAP;
  let grammarOn = true;
  let grammarOff = false;          // a rejected key will not fix itself
  let grammarTimer = 0;
  let grammarPending = '';
  let grammarGap = GRAMMAR_MIN_GAP;
  let grammarAt = 0;
  const grammarCache = new Map();
  const grammarFailed = new Set();  // texts a request already failed on once
  let goals = null;
  let toneOn = true;
  let toneResult = null;
  let card = null;          // suggestion popover
  let checkTimer = 0;
  let drawPending = false;
  /* The popup asks this frame what it is seeing, and it may ask the instant
   * after injecting us into a tab that was already open. Answering then would
   * report "no text field" for a page that has one, or a green "no
   * suggestions" for a page full of mistakes, and the popup stops asking as
   * soon as it gets an answer -- so the answer has to say when it is worth
   * having.
   *
   * It is worth having once all four of these hold. Tracking "a check has run"
   * instead was wrong in both directions: a frame that attached and then lost
   * focus inside DEBOUNCE_FOCUS never ran one and so never became ready, while
   * a frame that had already checked an earlier field reported ready in the
   * 120ms after switching to a new one -- with `issues` emptied, which is the
   * green-on-typos answer this is here to prevent. */
  let prefsLoaded = false;      // we know whether checking is even on here
  let dictionaryWait = false;   // a word-list request is outstanding
  const statusReady = () =>
    prefsLoaded && !!checker() && !checkTimer && !dictionaryWait;

  /** What this frame is seeing, for the popup.
   *
   *  Pulled out of the message handler because the popup asks twice over: a
   *  message, which every frame of the page answers and only the first answer
   *  survives, and an injection, which collects one answer per frame. On a
   *  page where the editor is inside an iframe -- which is most rich editors
   *  on the web -- the frame that answers the message first is usually the
   *  empty top one, and the popup would report "no text field" over a box the
   *  user is typing in.
   */
  /** Whether the caret is in THIS frame's field.
   *
   *  "Attached" is not enough to tell the popup which frame to believe. A
   *  frame keeps watching the last field it saw, so after the user clicks from
   *  the page into an iframe editor, both frames report a field and the popup
   *  could show the stale count from the one nobody is typing in.
   *
   *  document.hasFocus() is no help: opening the popup is itself what takes
   *  the focus off the page, so by the time anyone asks, every frame says no.
   *  The active element survives that. In the parent frame it is the <iframe>
   *  element, not the field we are watching, and that is the whole difference.
   */
  function fieldHasFocus() {
    if (!attached) return false;
    let here = document.activeElement;
    // An editor inside an open shadow root puts its host here instead.
    while (here && here.shadowRoot && here.shadowRoot.activeElement) {
      here = here.shadowRoot.activeElement;
    }
    return here === attached.el || (!!here && attached.el.contains(here));
  }

  function statusAnswer() {
    return {
      ok: true,
      /* Whether the three fields below mean anything yet. See statusReady. */
      ready: statusReady(),
      enabled,
      attached: !!attached,
      focused: fieldHasFocus(),
      issues: issues.length,
      host,
      /* Labels only, never the dimension vector or the raw signals. The popup
       * has nothing to do with those, and a smaller reply is a smaller thing
       * to get wrong. */
      tone: toneResult?.ready
        ? toneResult.labels.map((l) => ({ label: l.label, emoji: l.emoji }))
        : null,
      goalSummary: goalsApi() ? goalsApi().describe(goals) : '',
    };
  }

  const checker = () => window.__rbChecker;
  const overlay = () => window.__rbUnderline;
  const badge = () => window.__rbBadge;
  const tone = () => window.__rbTone;
  const goalsApi = () => window.__rbGoals;

  /* ------------------------------- settings ------------------------------- */

  /* Bumped on every call. Two settings changes in quick succession -- the
   * popup's dialect select fires one per arrow key -- mean two reads in
   * flight, and the storage reply that arrives second is not necessarily the
   * newer one. A stale reply installing stale settings is how the underlines
   * end up drawn for a dialect the user has already moved away from. */
  let prefsToken = 0;

  async function loadPrefs() {
    const token = (prefsToken += 1);
    let s = {};
    try {
      ({ settings: s = {} } = await chrome.storage.local.get('settings'));
    } catch {
      s = {};
    }
    if (token !== prefsToken) return null;
    /* Deliberately null, not `enabled`. This function does not own that
     * variable -- its callers assign it from the return value, a microtask
     * later -- so returning it here handed back the stale value the newer read
     * had not written yet, and whichever call finished LAST won. A site the
     * user had switched off could come back on and stay on. */
    /* The goal profile is resolved here, once per settings change, rather than
     * on every keystroke: it is pure table lookup but it runs for every field
     * on the page and the result cannot change between checks. */
    goals = s.goals || null;
    const g = goalsApi() ? goalsApi().resolve(goals, { disabledRules: s.disabledRules || [] }) : null;
    toneOn = s.toneDetection !== false;
    grammarOn = s.liveGrammar !== false;

    checkOptions = {
      dialect: s.dialect || 'us',
      dictionary: s.dictionary || [],
      disabledRules: g ? g.disabledRules : (s.disabledRules || []),
      enabledRules: g ? g.enabledRules : [],
      maxSentenceWords: g ? g.maxSentenceWords : undefined,
      style: s.styleSuggestions === true,
    };
    ignored = new Set(s.ignoredIssues || []);

    if (s.liveCheck === false) return false;
    return !(s.liveDisabledSites || []).includes(host);
  }

  /** Dismissals must outlive the tab, or the same brand name is queried on
   *  every page load until the user gives up and turns the tool off. */
  async function persistIgnored() {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      const next = { ...(settings || {}), ignoredIssues: [...ignored].slice(-500) };
      await chrome.storage.local.set({ settings: next });
    } catch { /* a failed write costs this session's dismissals, nothing more */ }
  }

  async function addToDictionary(word) {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      const base = settings || {};
      const list = base.dictionary || [];
      if (!list.some((w) => w.toLowerCase() === word.toLowerCase())) list.push(word);
      await chrome.storage.local.set({ settings: { ...base, dictionary: list } });
      checkOptions.dictionary = list;
    } catch { /* ignore */ }
  }

  /* ---------------------------- target selection -------------------------- */

  /** Every real browser implements isContentEditable; jsdom does not, and the
   *  attribute is the spec's own source of truth, so fall back to it. */
  function isEditable(el) {
    if (typeof el.isContentEditable === 'boolean') return el.isContentEditable;
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.hasAttribute('contenteditable')) {
        const v = (node.getAttribute('contenteditable') || '').toLowerCase();
        return v !== 'false';          // "", "true" and "plaintext-only" are all editable
      }
      node = node.parentElement;
    }
    return false;
  }

  function isCheckable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest(OPT_OUT) || el.closest(CODE_EDITORS)) return false;
    // spellcheck="false" is the standard way a page says "do not check this".
    // The IDL property is the browser's inherited answer; the attribute lookup
    // covers engines that do not implement it.
    const asked = el.closest(OPT_IN);
    const optedIn = !!asked && asked.getAttribute('data-rb-check') !== 'false';
    if (asked && !optedIn) return false;
    if (!optedIn && (el.spellcheck === false || el.closest('[spellcheck="false"]'))) return false;

    if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (el.tagName === 'INPUT') {
      const type = (el.type || '').toLowerCase();
      return CHECKABLE_INPUT_TYPES.has(type) && !el.disabled && !el.readOnly;
    }
    if (isEditable(el)) {
      // Focus often lands on an inner node; check the whole field, not a fragment.
      let host = el;
      while (host.parentElement && isEditable(host.parentElement)) host = host.parentElement;
      return !host.closest(OPT_OUT) && !host.closest(CODE_EDITORS) ? host : false;
    }
    return false;
  }

  function resolveTarget(el) {
    const ok = isCheckable(el);
    if (!ok) return null;
    if (ok === true) {
      return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'
        ? { kind: 'field', el }
        : { kind: 'rich', el };
    }
    return { kind: 'rich', el: ok };   // isCheckable returned the editable host
  }

  /* --------------------------- text + offset model ------------------------ */

  /** One walk produces both the string we check and the map back to the DOM.
   *  Synthetic newlines at block boundaries get no node, so a Range can never
   *  be asked to point at a character that does not exist in the document. */
  function buildModel(el) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return { text: el.value || '', map: null };
    }

    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let text = '';
    const map = [];
    let lastBlock = null;
    let node;

    while ((node = walker.nextNode())) {
      const block = nearestBlock(node, el);

      // Pretty-printed markup puts whitespace-only nodes BETWEEN blocks. The
      // browser renders nothing for those, so neither do we — otherwise the
      // indentation becomes text and the spacing rules flag their own padding.
      // Whitespace INSIDE a block is kept: it is the space in "Hello <b>you</b>".
      if (!node.nodeValue.trim() && block !== lastBlock) continue;

      if (lastBlock !== null && block !== lastBlock && text && !text.endsWith('\n')) {
        text += '\n';                       // synthetic: intentionally unmapped
      }
      lastBlock = block;
      map.push({ start: text.length, end: text.length + node.nodeValue.length, node });
      text += node.nodeValue;
    }
    return { text, map };
  }

  function nearestBlock(node, root) {
    let el = node.parentElement;
    while (el && el !== root.parentElement) {
      if (BLOCK.test(el.tagName)) return el;
      el = el.parentElement;
    }
    return root;
  }

  /** Offsets in model.text -> a live DOM Range. */
  function rangeFromModel(map, start, end) {
    if (!map || !map.length) return null;
    const range = document.createRange();
    let startSet = false;

    for (const run of map) {
      if (!startSet && start < run.end) {
        range.setStart(run.node, Math.max(0, start - run.start));
        startSet = true;
      }
      if (startSet && end <= run.end) {
        range.setEnd(run.node, Math.max(0, Math.min(run.node.nodeValue.length, end - run.start)));
        return range;
      }
    }
    if (startSet) {
      const last = map[map.length - 1];
      range.setEnd(last.node, last.node.nodeValue.length);
      return range;
    }
    return null;
  }

  /* -------------------------------- checking ------------------------------ */

  function keyOf(issue) {
    return `${issue.rule || issue.type}:${(issue.text || '').trim().toLowerCase()}`;
  }

  function runCheck() {
    /* setTimeout does not clear its own id, and statusReady() reads this to
     * mean "a check is pending". A stale id left here would keep the frame
     * reporting not-ready for as long as the page stayed open. */
    checkTimer = 0;
    if (!enabled || !attached) return;
    const engine = checker();
    if (!engine) return;

    model = buildModel(attached.el);
    if (!model.text || model.text.length < MIN_CHARS || model.text.length > MAX_CHARS) {
      issues = [];
      overlay()?.clear();
      closeCard();
      // An empty field gets no badge; a long or clean one still does, because
      // the badge is also how the user reaches the document statistics.
      if (model.text) badge()?.show(attached, [], model.text); else badge()?.hide();
      return;
    }

    const before = issues.length;
    /* Dismissals are applied after the two sets of suggestions have been
     * merged, and that order matters. Taking them out first left the span of
     * a dismissed word free, so the model's own suggestion for the very same
     * word -- which withGrammar would otherwise have dropped as a duplicate
     * -- moved in and underlined it again. "Ignore" has to dismiss the
     * mistake, not one engine's opinion of it. */
    issues = withGrammar(engine.check(model.text, checkOptions),
      grammarCache.get(model.text)).filter((i) => !ignored.has(keyOf(i)));
    askGrammar(model.text);
    /* Tone reads the same text the checker just read, on the same tick, so the
     * badge can never show a tone for one version of the field and a count for
     * another. It is pure arithmetic over word lists -- no network, no model. */
    toneResult = (toneOn && tone())
      ? tone().detect(model.text, { goals })
      : null;
    draw();
    // Announce only on a change, or every keystroke would interrupt the user.
    if (issues.length !== before) {
      announce(issues.length
        ? `${issues.length} writing suggestion${issues.length === 1 ? '' : 's'}. ` +
          'Press Control period to review.'
        : 'No writing suggestions.');
    }
  }

  function aiEdits() {
    return window.__rbAiEdits || null;
  }

  /** The model's issues, behind the local ones.
   *
   *  Local first: it is instant, needs no network, and offers three spellings
   *  where the model offers one. The model fills the gaps it cannot reach.
   *  Where both land on the same words the local rule keeps them -- unless the
   *  model is correcting a longer stretch than the rule spotted, which is the
   *  whole reason the model is here.
   */
  function withGrammar(local, extra) {
    if (!extra || !extra.length) return local;
    const out = local.slice();
    for (const m of extra) {
      const clash = out.filter((o) => m.start < o.end && o.start < m.end);
      if (!clash.length) { out.push(m); continue; }
      const wider = clash.every((o) => m.start <= o.start && o.end <= m.end)
        && (m.end - m.start) > Math.max(...clash.map((o) => o.end - o.start));
      if (!wider) continue;
      for (const o of clash) out.splice(out.indexOf(o), 1);
      out.push(m);
    }
    return out.sort((a, b) => a.start - b.start);
  }

  function askGrammar(text) {
    const api = aiEdits();
    if (!grammarOn || grammarOff || !api) return;
    if (!text || text.length < GRAMMAR_MIN_CHARS || text.length > api.MAX_TEXT) return;
    if (grammarCache.has(text) || grammarPending === text) return;
    clearTimeout(grammarTimer);
    grammarTimer = setTimeout(() => runGrammar(text), grammarSettle);
  }

  async function runGrammar(text) {
    grammarTimer = 0;
    const api = aiEdits();
    // grammarOn can have been switched off in settings while this waited.
    if (!api || !grammarOn || grammarOff || grammarCache.has(text)) return;
    // Nothing is watching any more; the answer would have nowhere to go.
    if (!attached) return;
    // One request at a time, and never two closer together than the gap.
    const wait = grammarGap - (Date.now() - grammarAt);
    if (grammarPending || wait > 0) {
      grammarTimer = setTimeout(() => runGrammar(text), Math.max(wait, 20));
      return;
    }
    grammarPending = text;
    grammarAt = Date.now();
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'rewrite-buddy:complete',
        system: GRAMMAR_SYSTEM,
        user: api.prompt(text, { dialect: checkOptions.dialect }),
      });
      if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'no answer');
      const corrected = api.cleanReply(reply.text, text);
      rememberGrammar(text, corrected && corrected !== text
        ? api.editsFrom(text, corrected) : []);
      grammarGap = Math.max(grammarMinGap, grammarGap * 0.7);
      // The field may have moved on while we waited; only redraw if it has not.
      if (attached && model && model.text === text) runCheck();
    } catch (err) {
      const why = String((err && err.message) || err);
      if (/429|rate|quota|exhaust/i.test(why)) {
        grammarGap = Math.min(grammarGap * 2, GRAMMAR_MAX_GAP);
      } else if (/key|provider|model|cannot run/i.test(why)) {
        // Nothing here fixes itself by being retried on every keystroke.
        grammarOff = true;
      } else if (grammarFailed.has(text)) {
        /* Twice is enough. Caching nothing for this text stops the retry,
           and the next keystroke makes a new text that gets its own try, so
           a blip costs one paragraph rather than the rest of the session. */
        rememberGrammar(text, []);
      } else {
        grammarFailed.add(text);
        if (grammarFailed.size > GRAMMAR_CACHE) {
          grammarFailed.delete(grammarFailed.values().next().value);
        }
      }
    } finally {
      grammarPending = '';
    }
  }

  function rememberGrammar(text, found) {
    grammarCache.set(text, found);
    while (grammarCache.size > GRAMMAR_CACHE) {
      grammarCache.delete(grammarCache.keys().next().value);
    }
  }

  function scheduleCheck(delay) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, delay);
  }

  /* -------------------------------- drawing ------------------------------- */

  function draw() {
    if (!attached || !overlay()) return;
    const t = attached.kind === 'field'
      ? { kind: 'field', el: attached.el }
      : { kind: 'rich', el: attached.el, resolve: (s, e) => rangeFromModel(model?.map, s, e) };
    overlay().render(t, issues);
    badge()?.show(attached, issues, model?.text || '', {
      tone: toneResult,
      goals,
      goalSummary: goalsApi() ? goalsApi().describe(goals) : '',
    });
    if (card) positionCard();
  }

  /** Scroll and resize change geometry, not text. Re-measure, never re-check. */
  function scheduleDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => {
      drawPending = false;
      if (!attached) return;
      if (issues.length) draw(); else badge()?.place();
    });
  }

  /* ------------------------------ suggestion card ------------------------- */

  function buildCard() {
    const host = document.createElement('div');
    host.setAttribute('data-rb-card', '');
    host.style.cssText = [
      'all:initial', 'position:fixed', 'top:0', 'left:0', 'z-index:2147483647',
    ].map((d) => d + ' !important').join(';');

    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .card {
        position: fixed;
        min-width: 210px; max-width: 320px;
        background: #fff; color: #1a1a1a;
        border: 1px solid rgba(0,0,0,.12);
        border-radius: 10px;
        box-shadow: 0 8px 28px rgba(0,0,0,.18);
        font: 13px/1.45 -apple-system, "Segoe UI", system-ui, sans-serif;
        padding: 10px 12px 8px;
      }
      .msg { color: #5b5b5b; margin-bottom: 8px; }
      .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      button {
        font: inherit; cursor: pointer; border-radius: 6px;
        padding: 4px 10px; border: 1px solid transparent;
      }
      .fix { background: #18794e; color: #fff; font-weight: 600; }
      .fix:hover { background: #146c45; }
      .ghost { background: transparent; color: #6b6b6b; border-color: rgba(0,0,0,.14); }
      .ghost:hover { background: rgba(0,0,0,.04); }
      /* A visible focus ring is the whole point of keyboard access: the user
         has to be able to see which button Enter will press. */
      button:focus-visible, button:focus {
        outline: 2px solid #3b82f6;
        outline-offset: 2px;
      }
      .hint {
        margin-top: 8px; padding-top: 6px;
        border-top: 1px solid rgba(0,0,0,.08);
        font-size: 11.5px; color: #8b8b8b;
      }
      kbd {
        font: 11px/1 ui-monospace, Consolas, monospace;
        background: rgba(0,0,0,.06); border-radius: 3px;
        padding: 2px 4px; margin: 0 1px;
      }
      @media (prefers-color-scheme: dark) {
        .card { background: #232323; color: #ececec; border-color: rgba(255,255,255,.14); }
        .msg { color: #a9a9a9; }
        .ghost { color: #b4b4b4; border-color: rgba(255,255,255,.18); }
        .ghost:hover { background: rgba(255,255,255,.07); }
        .hint { color: #8b8b8b; border-top-color: rgba(255,255,255,.1); }
        kbd { background: rgba(255,255,255,.1); }
      }`;

    const box = document.createElement('div');
    box.className = 'card';
    // A dialog is a permitted popup type for this pattern, and it is what makes
    // a screen reader announce the card as a unit rather than as loose buttons.
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'false');
    box.setAttribute('aria-label', 'Writing suggestion');
    const msg = document.createElement('div');
    msg.className = 'msg';
    msg.id = 'rb-msg';
    box.setAttribute('aria-describedby', 'rb-msg');
    const row = document.createElement('div');
    row.className = 'row';
    const hint = document.createElement('div');
    hint.className = 'hint';
    box.append(msg, row, hint);
    root.append(style, box);
    (document.body || document.documentElement).appendChild(host);
    return { host, box, msg, row, hint };
  }

  /* An off-screen live region. Without it the number of suggestions is never
   * announced, which leaves a screen-reader user with no idea the tool found
   * anything at all. */
  let announcer = null;

  function announce(message) {
    if (!announcer || !announcer.isConnected) {
      announcer = document.createElement('div');
      announcer.setAttribute('data-rb-announce', '');
      announcer.setAttribute('role', 'status');
      announcer.setAttribute('aria-live', 'polite');
      // The standard visually-hidden recipe: off-screen but still read out.
      // display:none or visibility:hidden would remove it from the
      // accessibility tree entirely and nothing would ever be announced.
      // clip is deprecated but still honoured; clip-path is its replacement,
      // so both are set.
      announcer.style.cssText = [
        'position:fixed', 'width:1px', 'height:1px', 'margin:-1px',
        'padding:0', 'overflow:hidden', 'clip:rect(0,0,0,0)',
        'clip-path:inset(50%)', 'white-space:nowrap', 'border:0',
      ].map((d) => d + ' !important').join(';');
      (document.body || document.documentElement).appendChild(announcer);
    }
    // Re-setting identical text does not re-announce, so clear first.
    announcer.textContent = '';
    setTimeout(() => { if (announcer) announcer.textContent = message; }, 30);
  }

  function openCard(issue, fromKeyboard = false) {
    closeCard();
    /* check() searches for spelling suggestions for a bounded number of the
     * unknown words it finds, because searching for all of them on every
     * keystroke froze the tab. The rest arrive here with none -- and the card
     * then said "X is not in the dictionary" with no fix and an invitation to
     * add it, which is how a genuine typo gets whitelisted forever. So search
     * for the one word the user actually clicked.
     *
     * One edit out here, because this runs before the card is shown and one
     * edit is 0.2-0.6ms against the real word list. Two edits out is 110-220ms
     * and happens below, once the card is up. `searched` because an empty
     * result looks identical to never having looked: without it a hopeless
     * word was searched again on every re-open. */
    if (issue.type === 'spelling' && !(issue.replacements || []).length && !issue.searched) {
      const engine = checker();
      if (engine?.suggest && engine.hasDictionary()) {
        issue.searched = true;
        issue.replacements = engine.suggest(issue.text, 3, false);
        if (issue.replacements.length) {
          /* The message was built as the no-fix half of a pair in checker.js
           * and still read "X is not in the dictionary" -- directly above a
           * working fix button, and read out as both by the screen reader. */
          issue.message = `Spelling: \u201c${issue.replacements[0]}\u201d`;
        }
      }
    }

    card = { ...buildCard(), issue, returnFocusTo: document.activeElement };
    card.msg.textContent = issue.message;

    for (const replacement of (issue.replacements || []).slice(0, 3)) {
      card.row.appendChild(fixButton(issue, replacement));
    }

    const skip = document.createElement('button');
    skip.className = 'ghost';
    skip.textContent = 'Ignore';
    skip.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ignored.add(keyOf(issue));
      issues = issues.filter((i) => !ignored.has(keyOf(i)));
      closeCard();
      draw();
      persistIgnored();
    });
    card.row.appendChild(skip);

    // Only offered for whole words: "add to dictionary" makes no sense for a
    // punctuation or sentence-length suggestion.
    if (/^[A-Za-z][A-Za-z'’-]*$/.test((issue.text || '').trim())) {
      const learn = document.createElement('button');
      learn.className = 'ghost';
      learn.textContent = 'Add to dictionary';
      learn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const word = issue.text.trim();
        closeCard();
        addToDictionary(word).then(() => {
          issues = issues.filter((i) => (i.text || '').trim().toLowerCase() !== word.toLowerCase());
          draw();
        });
      });
      card.row.appendChild(learn);
    }

    card.hint.append(
      kbd('Tab'), txt(' to move, '), kbd('Enter'), txt(' to apply, '),
      kbd('Esc'), txt(' to close'));

    positionCard(fromKeyboard);
    // positionCard closes the card when it cannot place it, so re-check.
    if (!card) return false;

    // Opened from the keyboard, the keyboard has to be able to reach it: move
    // focus into the card so Tab and Enter work without touching the mouse.
    if (fromKeyboard) {
      const first = card.row.querySelector('button');
      if (first) first.focus();
    }
    announce(`${issue.message} ${issue.replacements?.length
      ? 'Suggested: ' + issue.replacements.join(', ') : ''}`.trim());

    /* Still nothing to offer: go two edits out, but not while the user waits.
     * Searching two edits out is the square of one edit and it only ever runs
     * when the cheap pass found nothing -- which is this branch -- so doing it
     * above, before the card is built, cost 110-220ms of frozen tab on every
     * click that landed on a foreign word or a name. check() can afford the
     * deep search on a short field, so without this a long field would give
     * worse suggestions than a short one for the same typo. */
    if (issue.type === 'spelling' && !(issue.replacements || []).length
        && !issue.deepSearched) {
      issue.deepSearched = true;
      setTimeout(() => deepen(issue), 0);
    }
    return true;
  }

  function fixButton(issue, replacement) {
    const b = document.createElement('button');
    b.className = 'fix';
    b.textContent = replacement;
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyFix(issue, replacement);
    });
    return b;
  }

  /** Fold a two-edit suggestion into the card the user is already reading.
   *
   * Patched in place rather than rebuilt. Rebuilding would re-run
   * positionCard, which closes the card outright when it cannot measure the
   * word -- so a card the user was reading could simply vanish a fifth of a
   * second after it opened. */
  function deepen(issue) {
    if (!card || card.issue !== issue) return;      // closed, or moved on
    const engine = checker();
    if (!engine?.suggest || !engine.hasDictionary()) return;
    const found = engine.suggest(issue.text, 3, true);
    if (!found.length) return;
    if (!card || card.issue !== issue) return;      // closed while we searched
    issue.replacements = found;
    issue.message = `Spelling: \u201c${found[0]}\u201d`;
    card.msg.textContent = issue.message;
    // Fix buttons come first in the row; Ignore and Add to dictionary keep
    // their places after them.
    const anchor = card.row.firstChild;
    for (const replacement of found.slice(0, 3)) {
      card.row.insertBefore(fixButton(issue, replacement), anchor);
    }
    announce(`${issue.message} Suggested: ${found.join(', ')}`);
  }

  const txt = (t) => document.createTextNode(t);
  function kbd(label) {
    const node = document.createElement('kbd');
    node.textContent = label;
    return node;
  }

  /** Open the suggestion nearest the caret, moving forward or back through
   *  them. This is the only way a keyboard user can reach a squiggle at all:
   *  the overlay is pointer-events:none and has nothing to tab to. */
  function cycleIssue(direction) {
    if (!attached || !issues.length) {
      if (attached) announce('No writing suggestions in this field.');
      return false;
    }
    const caret = caretOffset();
    const ordered = [...issues].sort((a, b) => a.start - b.start);

    let next;
    if (card) {
      // Already on one: step to the neighbour so repeated presses walk the list.
      const at = ordered.findIndex((i) => i.start === card.issue.start &&
        i.end === card.issue.end && i.rule === card.issue.rule);
      next = ordered[(at + direction + ordered.length) % ordered.length];
    } else if (direction > 0) {
      next = ordered.find((i) => i.start >= caret) || ordered[0];
    } else {
      next = [...ordered].reverse().find((i) => i.end <= caret) || ordered[ordered.length - 1];
    }
    if (!next) return false;

    // Select the span: it scrolls the issue into view and shows the user which
    // words the suggestion is about, the same way clicking a squiggle does.
    revealIssue(next);

    const index = ordered.indexOf(next) + 1;
    if (!openCard(next, true)) return false;
    announce(`Suggestion ${index} of ${ordered.length}. ${next.message}`);
    return true;
  }

  function revealIssue(issue) {
    if (!attached) return;
    try {
      if (attached.kind === 'field') {
        attached.el.focus({ preventScroll: false });
        attached.el.setSelectionRange(issue.start, issue.end);
      } else {
        const range = rangeFromModel(model?.map, issue.start, issue.end);
        if (!range) return;
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        range.startContainer.parentElement?.scrollIntoView(
          { block: 'nearest', inline: 'nearest' });
      }
    } catch { /* selection is a nicety; never let it stop the card */ }
  }

  function caretOffset() {
    if (!attached) return 0;
    if (attached.kind === 'field') return attached.el.selectionStart || 0;
    // In a rich editor, map the live selection back through the offset model.
    try {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !model?.map) return 0;
      const node = sel.getRangeAt(0).startContainer;
      const at = sel.getRangeAt(0).startOffset;
      for (const run of model.map) {
        if (run.node === node) return run.start + at;
      }
    } catch { /* fall through */ }
    return 0;
  }

  function positionCard(anchorToFieldIfNeeded = false) {
    if (!card || !attached) return;
    const rects = attached.kind === 'field'
      ? overlay().rectsForField(attached.el, card.issue.start, card.issue.end)
      : rectsViaResolve(card.issue);
    let r = rects && rects[0];

    // An issue that cannot be measured — scrolled out of the field, or a
    // transient layout — must not make the suggestion unreachable from the
    // keyboard. Anchor to the field, and failing that to the viewport: a card
    // in a slightly odd place beats a keyboard user getting nothing at all,
    // with no way to tell whether the shortcut even worked.
    if (!r && anchorToFieldIfNeeded) {
      const f = attached.el?.getBoundingClientRect();
      r = (f && (f.width || f.height))
        ? { left: f.left, top: f.top, width: f.width, height: f.height }
        : { left: 12, top: 12, width: 0, height: 0 };
    }
    if (!r) { closeCard(); return; }

    const box = card.box;
    box.style.visibility = 'hidden';
    box.style.left = '0px';
    box.style.top = '0px';
    const w = box.offsetWidth || 240;
    const h = box.offsetHeight || 80;

    const top = (r.top ?? r.y);
    let x = Math.max(8, Math.min((r.left ?? r.x), window.innerWidth - w - 8));
    let y = top + (r.height || 0) + 8;
    if (y + h > window.innerHeight - 8) y = Math.max(8, top - h - 8);

    box.style.left = x + 'px';
    box.style.top = y + 'px';
    box.style.visibility = 'visible';
  }

  function rectsViaResolve(issue) {
    const range = rangeFromModel(model?.map, issue.start, issue.end);
    if (!range) return [];
    try {
      return Array.from(range.getClientRects());
    } catch {
      return [];
    }
  }

  function closeCard() {
    if (!card) return;
    const returnTo = card.returnFocusTo;
    const hadFocusInside = card.host.contains(document.activeElement) ||
      document.activeElement === card.host;
    try { card.host.remove(); } catch { /* ignore */ }
    card = null;
    // Removing a focused element drops focus to <body>, which strands a
    // keyboard user outside the field they were editing.
    if (hadFocusInside) {
      const target = (returnTo && returnTo.isConnected ? returnTo : attached?.el);
      try { target?.focus(); } catch { /* ignore */ }
    }
  }

  /* -------------------------------- applying ------------------------------ */

  /** execCommand is the only path that keeps the page's native undo stack, so
   *  it is tried first — but it is deprecated, absent in some embedders, and
   *  can throw in sandboxed documents. Never let it take the fix down with it. */
  function tryExecInsert(value) {
    try {
      return typeof document.execCommand === 'function' &&
        document.execCommand('insertText', false, value);
    } catch {
      return false;
    }
  }

  function applyFix(issue, replacement) {
    if (!attached) return;
    const value = replacement != null ? replacement : issue.replacements[0];
    const el = attached.el;
    closeCard();

    if (attached.kind === 'field') {
      el.focus();
      const caretWas = el.selectionStart;
      try { el.setSelectionRange(issue.start, issue.end); } catch { /* ignore */ }
      if (!tryExecInsert(value)) {
        const next = el.value.slice(0, issue.start) + value + el.value.slice(issue.end);
        setFieldValue(el, next);
      }
      const delta = value.length - (issue.end - issue.start);
      if (caretWas != null && caretWas > issue.end) {
        try { el.setSelectionRange(caretWas + delta, caretWas + delta); } catch { /* ignore */ }
      }
    } else {
      const range = rangeFromModel(model?.map, issue.start, issue.end);
      if (!range) return;
      const sel = window.getSelection();
      el.focus();
      sel.removeAllRanges();
      sel.addRange(range);
      if (!tryExecInsert(value)) {
        range.deleteContents();
        range.insertNode(document.createTextNode(value));
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }

    announce(`Replaced with ${value || 'nothing'}.`);
    // Positions after the edit moved; a fresh check is cheap and always right.
    scheduleCheck(DEBOUNCE_FOCUS);
  }

  /** React tracks its own value; the native setter is what makes it notice. */
  function setFieldValue(el, next) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, next); else el.value = next;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /* -------------------------------- lifecycle ----------------------------- */

  /* ----------------------------- the word list ---------------------------- */

  /* Asked for once per frame, the first time somebody puts a caret in a text
   * box here. Until it arrives the checker runs on its built-in typo table,
   * so the field works immediately and simply gets better a moment later.
   * Frames nobody types in never pay for it at all, which is the point of
   * keeping it in the service worker rather than in a content script.
   */
  let dictionaryAsked = false;

  function requestDictionary() {
    const engine = checker();
    if (dictionaryAsked || !engine || engine.hasDictionary()) return;
    dictionaryAsked = true;
    /* Until this settles, a check finds no misspellings at all: isKnown() says
     * yes to every word while no list is loaded. The request is a service
     * worker round trip and the first check is 120ms away, so the check
     * normally wins -- and the popup, which stops asking at the first ready
     * answer, used to be told "no suggestions" about a field full of typos. */
    dictionaryWait = true;
    (async () => {
      let words = '';
      let count;
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'rewrite-buddy:dictionary' });
        words = reply?.words || '';
        count = reply?.count;
      } catch {
        /* The worker was asleep or the extension was reloaded under us. The
         * typo table still works, so there is nothing to tell the user. */
        dictionaryAsked = false;
        dictionaryWait = false;
        return;
      }
      if (!words || !engine.loadDictionary(words, count)) {
        /* A reply arrived but carried no usable list: a worker that died
         * mid-send answers with nothing, and loadDictionary refuses a delivery
         * whose word count does not match. Clearing the flag lets the next
         * focus try again, instead of leaving this frame on the typo table for
         * as long as the page stays open. */
        dictionaryAsked = false;
        dictionaryWait = false;
        return;
      }
      dictionaryWait = false;
      // Re-check what is already on screen, so underlines appear for the text
      // the user had typed before the list landed.
      if (attached) runCheck();
    })();
  }

  function attach(t) {
    if (attached && attached.el === t.el) return;
    detach();
    attached = t;
    t.el.addEventListener('input', onInput, true);
    t.el.addEventListener('scroll', scheduleDraw, true);
    requestDictionary();
    scheduleCheck(DEBOUNCE_FOCUS);
  }

  function detach() {
    if (attached) {
      attached.el.removeEventListener('input', onInput, true);
      attached.el.removeEventListener('scroll', scheduleDraw, true);
    }
    attached = null;
    model = null;
    issues = [];
    clearTimeout(checkTimer);
    checkTimer = 0;
    clearTimeout(grammarTimer);
    grammarTimer = 0;
    closeCard();
    overlay()?.clear();
    badge()?.hide();
  }

  function onInput() {
    closeCard();
    scheduleCheck(DEBOUNCE_TYPING);
  }

  function onFocusIn(e) {
    if (!enabled) return;
    if (badge()?.owns(e.target)) return;
    if (card && (e.target === card.host || card.host.contains(e.target))) return;
    const t = resolveTarget(e.target);
    if (t) attach(t); else detach();
  }

  function onPointerDown(e) {
    if (!enabled) return;
    if (badge()?.owns(e.target)) return;
    if (card) {
      if (e.target === card.host || card.host.contains(e.target)) return;
      closeCard();
    }
    badge()?.close();
    if (!attached || !issues.length) return;
    const hit = overlay()?.hitTest(e.clientX, e.clientY);
    if (hit) openCard(hit);
  }

  function onKeyDown(e) {
    if (!enabled) return;

    if (e.key === 'Escape') {
      if (card) {
        e.stopPropagation();
        closeCard();
      } else if (badge()?.isOpen()) {
        e.stopPropagation();
        badge().close();
      }
      return;
    }

    // Ctrl+. and Ctrl+, walk the suggestions. Period/comma are what this class
    // of tool has settled on, and they do not collide with the page's own
    // editing shortcuts the way the arrow keys would.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === '.' || e.key === ',')) {
      if (!attached) return;
      if (cycleIssue(e.key === '.' ? 1 : -1)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    // Tab out of the last control closes the card instead of dumping focus
    // into the page behind it.
    if (e.key === 'Tab' && card && card.host.contains(document.activeElement)) {
      const buttons = [...card.row.querySelectorAll('button')];
      const at = buttons.indexOf(document.activeElement);
      if (at === -1) return;
      const leaving = e.shiftKey ? at === 0 : at === buttons.length - 1;
      if (leaving) {
        e.preventDefault();
        closeCard();
      }
    }
  }

  /* --------------------------------- start -------------------------------- */

  function start() {
    // Picking a category in the badge opens the first suggestion of that kind.
    badge()?.onPick((issue) => openCard(issue));
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', scheduleDraw, true);
    window.addEventListener('resize', scheduleDraw);

    const t = resolveTarget(document.activeElement);
    if (t) attach(t);
  }

  function stop() {
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', scheduleDraw, true);
    window.removeEventListener('resize', scheduleDraw);
    detach();
    overlay()?.destroy();
    badge()?.destroy();
    try { announcer?.remove(); } catch { /* ignore */ }
    announcer = null;
  }

  /* The popup asks the page what it is seeing: there is no other way for it to
   * know, because the issue list only ever exists in the content script. */
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
      if (msg?.type !== 'rewrite-buddy:status') return false;
      respond(statusAnswer());
      return false;
    });
  } catch { /* no runtime in tests */ }

  loadPrefs().then((on) => {
    if (on === null) return;      // overtaken; the newer read owns `enabled`
    enabled = on;
    prefsLoaded = true;
    if (enabled) start();
  });

  /* Everything a check reads. Compared across a settings change to tell "the
   * user changed something" from "we just wrote to storage ourselves".
   *
   * The dismissed list belongs in here. Leaving it out on the theory that a
   * dismissal would cause a pointless re-check was wrong twice over: the
   * dismissal path adds to `ignored` before it writes, so the signature has
   * already moved by the time the storage event arrives and nothing extra
   * runs -- and leaving it out meant "Restore dismissed suggestions" in the
   * settings page reported success while the open tab kept showing the
   * reduced set. */
  const checkSignature = () =>
    JSON.stringify([checkOptions, toneOn, goals, [...ignored].sort()]);

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings) return;
      const before = checkSignature();
      loadPrefs().then((on) => {
        if (on === null) return;    // overtaken; the newer read owns `enabled`
        prefsLoaded = true;
        if (on !== enabled) {
          enabled = on;
          if (enabled) start(); else stop();
          return;
        }
        /* The master switch did not move, but a rule, the dialect, the goal
         * profile or the personal dictionary may have. loadPrefs has already
         * refreshed checkOptions -- but the underlines on screen were drawn
         * with the old settings and would stay wrong until the next keystroke,
         * which reads as "switching that off did nothing". Dismissals and
         * dictionary adds are applied where they happen, and a dismissal does
         * not change this signature, so it costs no extra pass. */
        if (enabled && attached && checkSignature() !== before) runCheck();
      });
    });
  } catch { /* no storage events in tests */ }

  window.__rbLiveApi = {
    buildModel, rangeFromModel, resolveTarget, isCheckable, runCheck, applyFix,
    scheduleCheck, attach, detach, start, stop, keyOf, loadPrefs,
    cycleIssue, caretOffset, openCard, closeCard, announce, revealIssue,
    persistIgnored, addToDictionary,
    _options: () => checkOptions,
    _issues: () => issues.map((i) => ({ ...i })),
    _grammar: () => ({
      on: grammarOn, off: grammarOff, cached: grammarCache.size,
      pending: grammarPending, gap: grammarGap,
    }),
    _withGrammar: withGrammar,
    _grammarTiming: (settle, gap) => {
      grammarSettle = settle; grammarMinGap = gap; grammarGap = gap;
    },
    _ignored: () => [...ignored],
    _state: () => ({
      enabled,
      attachedTag: attached?.el?.tagName || null,
      issueCount: issues.length,
      hasCard: !!card,
      ignoredCount: ignored.size,
    }),
    _setEnabled: (v) => { enabled = v; },
  };
})();
