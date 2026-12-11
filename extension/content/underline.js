/* Underline overlay.
 *
 * Draws squiggles under flagged text WITHOUT touching the page's DOM. Wrapping
 * text in <span>s — the obvious approach, and Grammarly's original one — breaks
 * React, Vue and ProseMirror editors, which re-render and fight the mutation.
 *
 * Instead a transparent layer sits above the page in a closed shadow root and
 * marks are positioned from measured geometry:
 *   contenteditable -> a Range over the text nodes, Range.getClientRects()
 *   textarea/input  -> a hidden mirror div with the field's exact typography,
 *                      measured the same way (a Range cannot enter a textarea)
 *
 * The host's own styles are inline and !important, because real sites ship CSS
 * that hides unknown elements and would otherwise erase the overlay.
 *
 * Exposed as window.__rbUnderline.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbUnderline) return;
  const Z = 2147483646;   // one below the rewrite panel

  // Properties that change where a glyph lands. Miss one and the mirror
  // measures a different line layout than the field actually renders.
  const MIRROR_PROPS = [
    'width',
    // Border WIDTHS are inert unless a border STYLE comes with them: the
    // default style is `none`, which forces the used width to zero. Copying
    // width alone left the mirror borderless and shifted every rect inward.
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontFamily',
    'lineHeight', 'textAlign', 'textIndent', 'textTransform', 'letterSpacing',
    'wordSpacing', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize', 'direction',
  ];

  const COLORS = {
    spelling: '#e5484d',      // red    - it is wrong
    grammar: '#e5484d',
    correctness: '#e5484d',
    clarity: '#3b82f6',       // blue   - it is hard to read
    engagement: '#30a46c',    // green  - it is bland
    delivery: '#8e4ec6',      // purple - the register is off
    style: '#3b82f6',         // legacy alias
  };

  let host = null;
  let root = null;
  let layer = null;
  let mirror = null;
  let marks = [];          // [{ issue, rects: DOMRect[] }]

  /* ------------------------------- overlay ------------------------------- */

  function ensureOverlay() {
    if (host && host.isConnected) return;

    host = document.createElement('div');
    host.setAttribute('data-rb-underlines', '');
    // Purely decorative: the suggestions themselves are announced by the card.
    host.setAttribute('aria-hidden', 'true');
    // Inline + !important: some sites hide unknown elements wholesale.
    host.style.cssText = [
      'all:initial', 'position:fixed', 'top:0', 'left:0', 'width:0', 'height:0',
      'margin:0', 'padding:0', 'border:0', 'pointer-events:none',
      'z-index:' + Z,
    ].map((d) => d + ' !important').join(';');

    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .layer { position: fixed; inset: 0; pointer-events: none; }
      .mark {
        position: fixed;
        pointer-events: none;
        background-repeat: repeat-x;
        background-position: left bottom;
        background-size: 4px 3px;
      }`;
    layer = document.createElement('div');
    layer.className = 'layer';
    root.append(style, layer);
    (document.body || document.documentElement).appendChild(host);
  }

  /** A wavy underline as an inline SVG data URI — one tiny image tiled
   *  horizontally. Cheaper than an element per wave and crisp at any zoom. */
  function squiggle(color) {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3">` +
      `<path d="M0 2.5 L1 1 L2 2.5 L3 1 L4 2.5" fill="none" stroke="${color}" ` +
      `stroke-width="1" stroke-linecap="round"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  }

  /* ---------------------------- geometry: rich ---------------------------- */

  /** Map character offsets within an element's text to a DOM Range. */
  function offsetToRange(element, start, end) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null);
    const range = document.createRange();
    let seen = 0;
    let startSet = false;
    let node;

    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length;
      if (!startSet && seen + len >= start) {
        range.setStart(node, Math.max(0, start - seen));
        startSet = true;
      }
      if (startSet && seen + len >= end) {
        range.setEnd(node, Math.max(0, end - seen));
        return range;
      }
      seen += len;
    }
    if (startSet) {
      range.setEnd(element, element.childNodes.length);
      return range;
    }
    return null;
  }

  function rectsForRange(range) {
    try {
      if (!range) return [];
      return Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
    } catch {
      return [];
    }
  }

  function rectsForEditable(element, start, end) {
    try {
      return rectsForRange(offsetToRange(element, start, end));
    } catch {
      return [];
    }
  }

  /* --------------------------- geometry: fields --------------------------- */

  function ensureMirror() {
    if (mirror && mirror.isConnected) return mirror;
    mirror = document.createElement('div');
    mirror.setAttribute('data-rb-mirror', '');
    mirror.style.cssText = [
      'position:absolute', 'top:0', 'left:-99999px', 'visibility:hidden',
      'pointer-events:none', 'z-index:-1', 'overflow:hidden',
    ].map((d) => d + ' !important').join(';');
    (document.body || document.documentElement).appendChild(mirror);
    return mirror;
  }

  /** A textarea renders text the browser will not let a Range enter, so we
   *  rebuild the same paragraph outside the field and measure that.
   *
   *  The mirror holds the value in ONE text node and every issue is measured
   *  with a Range over it. Rebuilding the mirror's DOM per issue (the obvious
   *  way) forces a fresh layout each time, so a paragraph with twenty issues
   *  paid for twenty layouts; this pays for one. */
  function prepareMirror(field) {
    const node = ensureMirror();
    const computed = window.getComputedStyle(field);
    for (const prop of MIRROR_PROPS) node.style[prop] = computed[prop];
    node.style.position = 'absolute';
    node.style.left = '-99999px';
    node.style.top = '0';
    node.style.visibility = 'hidden';
    node.style.whiteSpace = field.tagName === 'INPUT' ? 'pre' : (computed.whiteSpace || 'pre-wrap');
    node.style.overflowWrap = computed.overflowWrap || 'break-word';
    node.style.height = 'auto';
    // getComputedStyle().width is the CONTENT width regardless of the field's
    // box-sizing. Re-applying it under border-box would deduct the padding and
    // border a second time and the mirror would wrap earlier than the field.
    node.style.boxSizing = 'content-box';
    node.style.width = computed.width;

    const value = field.value || '';
    const text = document.createTextNode(value);
    node.textContent = '';
    node.appendChild(text);

    const fieldRect = field.getBoundingClientRect();
    const mirrorRect = node.getBoundingClientRect();
    return {
      text,
      length: value.length,
      dx: fieldRect.left - mirrorRect.left - field.scrollLeft,
      dy: fieldRect.top - mirrorRect.top - field.scrollTop,
      clipTop: fieldRect.top,
      clipBottom: fieldRect.bottom,
      clipLeft: fieldRect.left,
      clipRight: fieldRect.right,
    };
  }

  function measureInMirror(ctx, start, end) {
    if (!ctx || start >= ctx.length) return [];
    // Range offsets can go stale between a check and a redraw, and not every
    // engine implements Range.getClientRects. One unmeasurable issue must cost
    // its own underline, never the whole render pass.
    try {
      return measureRange(ctx, start, end);
    } catch {
      return [];
    }
  }

  function measureRange(ctx, start, end) {
    const range = document.createRange();
    range.setStart(ctx.text, Math.max(0, Math.min(ctx.length, start)));
    range.setEnd(ctx.text, Math.max(0, Math.min(ctx.length, end)));

    return Array.from(range.getClientRects())
      .map((r) => ({
        left: r.left + ctx.dx,
        top: r.top + ctx.dy,
        width: r.width,
        height: r.height,
        bottom: r.top + ctx.dy + r.height,
        right: r.left + ctx.dx + r.width,
      }))
      // Text scrolled out of the field must not be underlined over the page.
      .filter((r) => r.width > 0 &&
        r.bottom > ctx.clipTop + 1 && r.top < ctx.clipBottom - 1 &&
        r.right > ctx.clipLeft - 1 && r.left < ctx.clipRight + 1);
  }

  /** Single-issue convenience wrapper. render() prepares the mirror once. */
  function rectsForField(field, start, end) {
    try {
      return measureInMirror(prepareMirror(field), start, end);
    } catch {
      return [];
    }
  }

  function rectsFor(target, issue) {
    if (!target || !target.el) return [];
    if (target.kind === 'field') return rectsForField(target.el, issue.start, issue.end);
    // The live driver owns the offset->DOM map (innerText offsets lie), so when
    // it supplies a resolver, trust it over our own naive node walk.
    if (typeof target.resolve === 'function') {
      try { return rectsForRange(target.resolve(issue.start, issue.end)); } catch { return []; }
    }
    return rectsForEditable(target.el, issue.start, issue.end);
  }

  /* -------------------------------- render -------------------------------- */

  function render(target, issues) {
    if (!issues || !issues.length) {
      clear();
      return 0;
    }
    ensureOverlay();
    layer.textContent = '';
    marks = [];

    const visible = target.el ? target.el.getBoundingClientRect() : null;
    // One mirror setup for the whole pass; see prepareMirror().
    let ctx = null;
    if (target.kind === 'field') {
      try { ctx = prepareMirror(target.el); } catch { ctx = null; }
    }

    for (const issue of issues) {
      const rects = ctx
        ? measureInMirror(ctx, issue.start, issue.end)
        : rectsFor(target, issue);
      if (!rects.length) continue;
      marks.push({ issue, rects });

      for (const r of rects) {
        if (visible && (r.bottom < visible.top - 2 || r.top > visible.bottom + 2)) continue;
        const mark = document.createElement('div');
        mark.className = 'mark';
        mark.style.left = r.left + 'px';
        // getClientRects() measures the glyph box, so top+height is the bottom
        // of the text, not of the line. Straddle that edge: tight to the word
        // (a squiggle floating in the leading looks detached) while clearing
        // most descenders.
        mark.style.top = (r.top + r.height - 1) + 'px';
        mark.style.width = r.width + 'px';
        mark.style.height = '3px';
        mark.style.backgroundImage = squiggle(COLORS[issue.type] || COLORS.grammar);
        layer.appendChild(mark);
      }
    }
    return marks.length;
  }

  /** The overlay is pointer-events:none so the page keeps working, which means
   *  clicks never reach it. Hit-test against the geometry we measured instead. */
  function hitTest(x, y) {
    // Prefer the narrowest issue under the cursor. A sentence-wide advisory
    // covers every word inside it, and the user clicking a squiggled word
    // means that word, not the paragraph-level note.
    let best = null;
    let bestSpan = Infinity;
    for (const mark of marks) {
      for (const r of mark.rects) {
        const top = r.top ?? r.y;
        const left = r.left ?? r.x;
        if (x >= left - 1 && x <= left + r.width + 1 &&
            y >= top - 2 && y <= top + r.height + 3) {
          const span = mark.issue.end - mark.issue.start;
          if (span < bestSpan) { best = mark.issue; bestSpan = span; }
          break;
        }
      }
    }
    return best;
  }

  function clear() {
    marks = [];
    if (layer) layer.textContent = '';
  }

  function destroy() {
    clear();
    try { if (host) host.remove(); } catch { /* ignore */ }
    try { if (mirror) mirror.remove(); } catch { /* ignore */ }
    host = root = layer = mirror = null;
  }

  window.__rbUnderline = {
    render, clear, destroy, hitTest,
    offsetToRange, rectsForField, rectsForEditable, rectsForRange,
    prepareMirror, measureInMirror,
    MIRROR_PROPS, COLORS,
    _state: () => ({ hasHost: !!(host && host.isConnected), markCount: marks.length }),
  };
})();
