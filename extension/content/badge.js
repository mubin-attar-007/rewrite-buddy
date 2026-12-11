/* The floating badge and its document panel.
 *
 * A score nobody can see is not a feature, so this is the surface for
 * metrics.js: a small circle anchored to the corner of whatever field has
 * focus, showing how many suggestions are waiting, which opens into the score,
 * the category breakdown and the document statistics.
 *
 * Same rules as the underline layer: closed shadow root, inline !important
 * styles, never a mutation of the page's own DOM.
 *
 * Exposed as window.__rbBadge.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbBadge) return;
  const Z = 2147483645;          // below the underlines and the rewrite panel
  const SIZE = 30;
  const MARGIN = 6;

  const COLORS = {
    clean: '#30a46c',
    correctness: '#e5484d',
    clarity: '#3b82f6',
    engagement: '#30a46c',
    delivery: '#8e4ec6',
  };

  const CATEGORY_LABELS = [
    ['correctness', 'Correctness', '#e5484d'],
    ['clarity', 'Clarity', '#3b82f6'],
    ['engagement', 'Engagement', '#30a46c'],
    ['delivery', 'Delivery', '#8e4ec6'],
  ];

  let host = null;
  let root = null;
  let dot = null;
  let panel = null;
  let open = false;
  let current = { target: null, issues: [], text: '', tone: null, goals: null, goalSummary: '' };
  let onPick = null;             // callback when a category row is clicked

  /* --------------------------------- build -------------------------------- */

  function build() {
    if (host && host.isConnected) return;

    host = document.createElement('div');
    host.setAttribute('data-rb-badge', '');
    host.style.cssText = [
      'all:initial', 'position:fixed', 'top:0', 'left:0', 'width:0', 'height:0',
      'margin:0', 'padding:0', 'border:0', 'z-index:' + Z,
    ].map((d) => d + ' !important').join(';');

    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .dot {
        position: fixed;
        width: ${SIZE}px; height: ${SIZE}px;
        border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        font: 600 12px/1 -apple-system, "Segoe UI", system-ui, sans-serif;
        color: #fff;
        background: #30a46c;
        border: 2px solid rgba(255,255,255,.9);
        box-shadow: 0 2px 10px rgba(0,0,0,.28);
        cursor: pointer;
        user-select: none;
        transition: transform .12s ease, opacity .12s ease;
        opacity: .92;
      }
      .dot:hover { transform: scale(1.08); opacity: 1; }
      .dot.busy { background: #8b8b8b; }

      .panel {
        position: fixed;
        width: 272px;
        background: #fff; color: #1a1a1a;
        border: 1px solid rgba(0,0,0,.12);
        border-radius: 12px;
        box-shadow: 0 12px 36px rgba(0,0,0,.2);
        font: 13px/1.45 -apple-system, "Segoe UI", system-ui, sans-serif;
        overflow: hidden;
      }
      .head { display: flex; align-items: center; gap: 12px; padding: 14px 14px 10px; }
      .ring { position: relative; width: 56px; height: 56px; flex: none; }
      .ring svg { transform: rotate(-90deg); display: block; }
      .ring .val {
        position: absolute; inset: 0;
        display: flex; align-items: center; justify-content: center;
        font: 700 17px/1 -apple-system, "Segoe UI", system-ui, sans-serif;
      }
      .headtext { min-width: 0; }
      .verdict { font-weight: 600; }
      .sub { opacity: .6; font-size: 12px; }

      .cats { padding: 2px 14px 10px; }
      .cat {
        display: flex; align-items: center; gap: 8px;
        padding: 5px 0; font-size: 12.5px;
        border: 0; background: none; width: 100%; text-align: left;
        color: inherit; font-family: inherit; cursor: pointer;
      }
      .cat:disabled { cursor: default; opacity: .45; }
      .cat .swatch { width: 8px; height: 8px; border-radius: 50%; flex: none; }
      .cat .name { flex: 1; }
      .cat .n { font-variant-numeric: tabular-nums; font-weight: 600; }

      .tone {
        border-top: 1px solid rgba(0,0,0,.08);
        padding: 10px 14px;
      }
      .tone .label { font-size: 11px; text-transform: uppercase;
        letter-spacing: .06em; opacity: .5; margin-bottom: 6px; }
      .chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .chip {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 3px 9px 3px 7px; border-radius: 999px;
        background: rgba(0,0,0,.055); font-size: 12px; line-height: 1.5;
      }
      .chip .em { font-size: 13px; }
      /* The strength bar is the honest part: a tone read is a measurement with
         a confidence, and a bare word hides that. */
      .chip .bar { width: 22px; height: 3px; border-radius: 2px;
        background: rgba(0,0,0,.14); overflow: hidden; flex: none; }
      .chip .bar i { display: block; height: 100%; background: currentColor; opacity: .55; }
      .tonewait { font-size: 12px; opacity: .55; }
      .mismatch {
        margin-top: 8px; font-size: 12px; line-height: 1.45;
        padding-left: 9px; border-left: 2px solid #e2a33c;
      }
      .goalline {
        margin-top: 8px; font-size: 11.5px; opacity: .6;
      }

      .stats {
        border-top: 1px solid rgba(0,0,0,.08);
        padding: 10px 14px 12px;
        display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px;
        font-size: 12px;
      }
      .stat { display: flex; justify-content: space-between; gap: 8px; }
      .stat .k { opacity: .6; }
      .stat .v { font-variant-numeric: tabular-nums; }

      .foot {
        border-top: 1px solid rgba(0,0,0,.08);
        padding: 8px 14px 10px;
        font-size: 11.5px; opacity: .55;
      }

      @media (prefers-color-scheme: dark) {
        .panel { background: #232323; color: #ececec; border-color: rgba(255,255,255,.14); }
        .stats, .foot, .cat, .tone { border-color: rgba(255,255,255,.1); }
        .tone { border-top-color: rgba(255,255,255,.1); }
        .chip { background: rgba(255,255,255,.09); }
        .chip .bar { background: rgba(255,255,255,.18); }
        .stats { border-top-color: rgba(255,255,255,.1); }
        .foot { border-top-color: rgba(255,255,255,.1); }
      }`;

    dot = document.createElement('div');
    dot.className = 'dot';
    dot.setAttribute('role', 'button');
    dot.setAttribute('tabindex', '0');
    dot.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggle();
    });
    dot.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });

    root.append(style, dot);
    (document.body || document.documentElement).appendChild(host);
  }

  /* --------------------------------- render ------------------------------- */

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function ring(value) {
    const wrap = h('div', 'ring');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '56');
    svg.setAttribute('height', '56');
    const r = 24, c = 2 * Math.PI * r;
    const track = document.createElementNS(NS, 'circle');
    const arc = document.createElementNS(NS, 'circle');
    for (const node of [track, arc]) {
      node.setAttribute('cx', '28');
      node.setAttribute('cy', '28');
      node.setAttribute('r', String(r));
      node.setAttribute('fill', 'none');
      node.setAttribute('stroke-width', '5');
      node.setAttribute('stroke-linecap', 'round');
    }
    track.setAttribute('stroke', 'rgba(128,128,128,.25)');
    const pct = value == null ? 0 : value / 100;
    arc.setAttribute('stroke', scoreColor(value));
    arc.setAttribute('stroke-dasharray', `${c * pct} ${c}`);
    svg.append(track, arc);
    wrap.append(svg, h('div', 'val', value == null ? '–' : String(value)));
    return wrap;
  }

  function scoreColor(value) {
    if (value == null) return '#8b8b8b';
    if (value >= 90) return '#30a46c';
    if (value >= 75) return '#9bbf3f';
    if (value >= 60) return '#e2a33c';
    return '#e5484d';
  }

  function buildPanel() {
    const metrics = window.__rbMetrics;
    const summary = metrics
      ? metrics.summary(current.text, current.issues)
      : null;

    const box = h('div', 'panel');

    /* --- score --- */
    const head = h('div', 'head');
    const score = summary ? summary.score : { value: null, label: '' };
    head.appendChild(ring(score.value));
    const headtext = h('div', 'headtext');
    headtext.appendChild(h('div', 'verdict', score.value == null ? 'Nothing to score' : score.label));
    headtext.appendChild(h('div', 'sub',
      current.issues.length
        ? `${current.issues.length} suggestion${current.issues.length === 1 ? '' : 's'}`
        : 'No suggestions'));
    head.appendChild(headtext);
    box.appendChild(head);

    /* --- categories --- */
    const counts = {};
    for (const issue of current.issues) {
      const key = issue.type === 'spelling' || issue.type === 'grammar'
        ? 'correctness' : issue.type;
      counts[key] = (counts[key] || 0) + 1;
    }
    const cats = h('div', 'cats');
    for (const [key, label, color] of CATEGORY_LABELS) {
      const n = counts[key] || 0;
      const row = document.createElement('button');
      row.className = 'cat';
      row.type = 'button';
      row.disabled = n === 0;
      const swatch = h('span', 'swatch');
      swatch.style.background = color;
      row.append(swatch, h('span', 'name', label), h('span', 'n', String(n)));
      if (n > 0) {
        row.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const first = current.issues.find((i) => (
            i.type === 'spelling' || i.type === 'grammar' ? 'correctness' : i.type) === key);
          if (first && onPick) { close(); onPick(first); }
        });
      }
      cats.appendChild(row);
    }
    box.appendChild(cats);

    /* --- tone --- */
    if (current.tone) {
      const t = current.tone;
      const wrap = h('div', 'tone');
      wrap.appendChild(h('div', 'label', 'How this reads'));

      if (!t.ready) {
        /* Saying how many more words are needed beats an empty box, and beats
         * guessing from four words and then changing its mind twice. */
        wrap.appendChild(h('div', 'tonewait',
          `A few more words needed — ${t.need} to go.`));
      } else {
        const chips = h('div', 'chips');
        for (const label of t.labels) {
          const chip = h('span', 'chip');
          chip.appendChild(h('span', 'em', label.emoji));
          chip.appendChild(h('span', 'name', label.label));
          const bar = h('span', 'bar');
          const fill = document.createElement('i');
          fill.style.width = `${Math.round(Math.max(0.12, label.strength) * 100)}%`;
          bar.appendChild(fill);
          chip.appendChild(bar);
          chip.title = `${label.label}: ${Math.round(label.strength * 100)}% of the way to the strongest reading`;
          chips.appendChild(chip);
        }
        wrap.appendChild(chips);

        /* A goal is only worth setting if the tool tells you when you miss it. */
        for (const m of t.mismatches) {
          wrap.appendChild(h('div', 'mismatch', m.message));
        }
      }

      if (current.goalSummary && current.goalSummary !== 'No goals set') {
        wrap.appendChild(h('div', 'goalline', `Goals: ${current.goalSummary}`));
      }
      box.appendChild(wrap);
    }

    /* --- statistics --- */
    if (summary) {
      const c = summary.counts;
      const r = summary.readability;
      const stats = h('div', 'stats');
      const rows = [
        ['Words', c.words],
        ['Sentences', c.sentences],
        ['Characters', c.characters],
        ['Reading', summary.readingTime.text],
        ['Speaking', summary.speakingTime.text],
        ['Readability', r.ease == null ? '–' : r.label],
        ['Grade level', r.grade == null ? '–' : r.gradeLabel],
        ['Words/sentence', r.wordsPerSentence],
      ];
      for (const [k, v] of rows) {
        const stat = h('div', 'stat');
        stat.append(h('span', 'k', k), h('span', 'v', String(v)));
        stats.appendChild(stat);
      }
      box.appendChild(stats);
    }

    box.appendChild(h('div', 'foot', 'Checked on your device. Nothing was uploaded.'));
    return box;
  }

  /* -------------------------------- placement ----------------------------- */

  function place() {
    if (!current.target || !host) return;
    const el = current.target.el;
    if (!el || !el.isConnected) { hide(); return; }
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) { dot.style.display = 'none'; return; }

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // A field scrolled out of view gets no badge. Clamping it to the viewport
    // edge instead left a counter floating over unrelated content, pointing at
    // a field the user could not see.
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) {
      dot.style.display = 'none';
      close();
      return;
    }
    dot.style.display = 'flex';

    // Bottom-right of the part of the field that is actually visible, so a
    // half-scrolled field still gets its badge in a sensible place.
    const visLeft = Math.max(r.left, 0);
    const visTop = Math.max(r.top, 0);
    const visRight = Math.min(r.right, vw);
    const visBottom = Math.min(r.bottom, vh);
    const x = clamp(visRight - SIZE - MARGIN, Math.min(visLeft, vw - SIZE - 2), vw - SIZE - 2);
    const y = clamp(visBottom - SIZE - MARGIN, Math.min(visTop, vh - SIZE - 2), vh - SIZE - 2);
    dot.style.left = x + 'px';
    dot.style.top = y + 'px';

    if (panel) {
      const pw = panel.offsetWidth || 272;
      const ph = panel.offsetHeight || 240;
      let px = clamp(x + SIZE - pw, 8, window.innerWidth - pw - 8);
      let py = y - ph - 8;
      if (py < 8) py = Math.min(window.innerHeight - ph - 8, y + SIZE + 8);
      panel.style.left = px + 'px';
      panel.style.top = py + 'px';
    }
  }

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  /* --------------------------------- public ------------------------------- */

  function show(target, issues, text, extra) {
    current = {
      target, issues: issues || [], text: text || '',
      tone: extra?.tone || null,
      goals: extra?.goals || null,
      goalSummary: extra?.goalSummary || '',
    };
    build();

    const count = current.issues.length;
    const hasCorrectness = current.issues.some(
      (i) => i.type === 'spelling' || i.type === 'grammar' || i.type === 'correctness');
    dot.textContent = count ? String(count) : '✓';
    dot.style.background = count
      ? (hasCorrectness ? COLORS.correctness : COLORS.clarity)
      : COLORS.clean;
    dot.setAttribute('aria-label', count
      ? `${count} writing suggestion${count === 1 ? '' : 's'}`
      : 'No writing suggestions');
    dot.title = count ? `${count} suggestion${count === 1 ? '' : 's'} — click for details`
                      : 'Looks clean — click for document statistics';

    if (open) refresh();
    place();
  }

  function refresh() {
    if (!panel) return;
    const next = buildPanel();
    panel.replaceWith(next);
    panel = next;
    place();
  }

  function toggle() { open ? close() : openPanel(); }

  function openPanel() {
    if (!host) return;
    close();
    panel = buildPanel();
    root.appendChild(panel);
    open = true;
    place();
  }

  function close() {
    if (panel) { panel.remove(); panel = null; }
    open = false;
  }

  function hide() {
    close();
    if (dot) dot.style.display = 'none';
  }

  function destroy() {
    close();
    try { if (host) host.remove(); } catch { /* ignore */ }
    host = root = dot = null;
    current = { target: null, issues: [], text: '', tone: null, goals: null, goalSummary: '' };
  }

  /** True when the event happened inside the badge, so the caller does not
   *  treat it as a click on the page. */
  function owns(node) {
    return !!host && (node === host || host.contains(node));
  }

  window.__rbBadge = {
    show, hide, place, destroy, close, owns,
    onPick: (fn) => { onPick = fn; },
    isOpen: () => open,
    COLORS, CATEGORY_LABELS, scoreColor,
    _state: () => ({
      hasHost: !!(host && host.isConnected),
      open,
      label: dot ? dot.textContent : null,
      issues: current.issues.length,
    }),
  };
})();
