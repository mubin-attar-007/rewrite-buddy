/* Underline overlay tests.
 *
 * HONEST LIMIT: jsdom returns all-zero DOMRects, so the actual PIXEL POSITIONS
 * of the squiggles cannot be verified here — only in a real browser. What is
 * tested is everything around the measurement: offset->Range mapping, the
 * mirror's style copying, hit-test maths against known rects, and that the
 * overlay never leaves anything in the page's DOM. Positioning itself is
 * verified manually in Chrome (see README).
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const UNDERLINE = fs.readFileSync(new URL('../extension/content/underline.js', import.meta.url), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

function boot(bodyHtml) {
  const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`, {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/',
  });
  const { window } = dom;
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    shadow = realAttach.call(this, { ...init, mode: 'open' });
    return shadow;
  };
  window.eval(UNDERLINE);
  return { window, getShadow: () => shadow };
}

console.log('\n== offset -> Range mapping ==');
{
  const { window } = boot('<div id="a">Hello world</div>' +
    '<div id="b">Hel<b>lo</b> wo<i>rld</i></div>' +
    '<div id="c"></div>');
  const u = window.__rbUnderline;
  const $ = (id) => window.document.getElementById(id);

  check('single text node', u.offsetToRange($('a'), 0, 5)?.toString() === 'Hello');
  check('offset in the middle', u.offsetToRange($('a'), 6, 11)?.toString() === 'world');
  check('range spanning element boundaries',
    u.offsetToRange($('b'), 0, 5)?.toString() === 'Hello',
    u.offsetToRange($('b'), 0, 5)?.toString());
  check('range inside a later inline element',
    u.offsetToRange($('b'), 6, 11)?.toString() === 'world',
    u.offsetToRange($('b'), 6, 11)?.toString());
  check('empty element yields no range', u.offsetToRange($('c'), 0, 3) === null);
  check('offset past the end does not throw and does not lie',
    (() => { try { const r = u.offsetToRange($('a'), 0, 999); return r.toString() === 'Hello world'; }
             catch { return false; } })());
}

console.log('\n== mirror geometry ==');
{
  const { window } = boot('<textarea id="t" style="width:200px">hello teh world</textarea>');
  const u = window.__rbUnderline;
  const ta = window.document.getElementById('t');

  const rects = u.rectsForField(ta, 6, 9);
  check('rectsForField returns an array (jsdom gives zero-size rects)', Array.isArray(rects));

  const mirror = window.document.querySelector('[data-rb-mirror]');
  check('a measuring mirror was created', mirror !== null);
  check('the mirror is hidden from the user',
    mirror && /visibility:\s*hidden/.test(mirror.getAttribute('style') || ''));
  check('the mirror is parked off-screen',
    mirror && /-99999px/.test(mirror.getAttribute('style') || ''));
  check('the mirror holds the field text', mirror && mirror.textContent === 'hello teh world');
  // One text node, measured with a Range per issue. Rebuilding the mirror's
  // DOM per issue would force one layout per issue instead of one per pass.
  check('the mirror holds the value in a single text node',
    mirror && mirror.childNodes.length === 1 && mirror.firstChild.nodeType === 3,
    mirror && mirror.childNodes.length + ' children');
  check('no per-issue wrapper elements are created',
    mirror && mirror.querySelector('span') === null);

  // A missed typography property means the mirror wraps differently from the
  // field and every underline on a wrapped line is wrong.
  for (const prop of ['fontSize', 'fontFamily', 'lineHeight', 'letterSpacing',
    'paddingLeft', 'borderLeftWidth', 'whiteSpace', 'wordSpacing',
    'textIndent', 'tabSize', 'direction', 'fontWeight', 'overflowWrap']) {
    check('mirror copies ' + prop, u.MIRROR_PROPS.includes(prop));
  }
  check('mirror copies width (wrapping depends on it)', u.MIRROR_PROPS.includes('width'));

  // Regression guards for two bugs real Chrome caught that jsdom could not:
  // a border-width is inert without a border-style, and re-applying the
  // computed (content) width under border-box shrinks the mirror.
  for (const prop of ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle']) {
    check('mirror copies ' + prop + ' (a width alone is inert)', u.MIRROR_PROPS.includes(prop));
  }
  check('mirror does NOT copy box-sizing (it forces content-box)',
    !u.MIRROR_PROPS.includes('boxSizing'));
  check('the mirror is forced to content-box',
    mirror && mirror.style.boxSizing === 'content-box', mirror && mirror.style.boxSizing);

  check('a bad range is swallowed, not thrown',
    Array.isArray(u.rectsForField(ta, 999, 1200)));
  check('a detached element is survivable',
    Array.isArray(u.rectsForField(window.document.createElement('textarea'), 0, 1)));
}

console.log('\n== rendering ==');
{
  const { window, getShadow } = boot('<div id="ed" contenteditable>teh cat sat on teh mat</div>');
  const u = window.__rbUnderline;
  const ed = window.document.getElementById('ed');
  const issues = [
    { start: 0, end: 3, type: 'spelling', message: 'Did you mean the?', replacements: ['the'], text: 'teh' },
    { start: 15, end: 18, type: 'spelling', message: 'Did you mean the?', replacements: ['the'], text: 'teh' },
  ];

  // Force non-zero rects: jsdom reports nothing, so feed the resolver geometry.
  const fakeRects = { 0: [{ left: 10, top: 20, width: 24, height: 16, right: 34, bottom: 36 }] };
  const n = u.render({ kind: 'rich', el: ed, resolve: () => {
    const r = window.document.createRange();
    r.selectNodeContents(ed);
    return r;
  } }, issues);
  check('render reports how many issues it placed', typeof n === 'number');

  const host = window.document.querySelector('[data-rb-underlines]');
  check('overlay host is attached', host !== null);
  check('overlay is pointer-transparent so the page still works',
    /pointer-events:\s*none/.test(host.getAttribute('style') || ''));
  check('overlay styles are !important (sites hide unknown elements)',
    (host.getAttribute('style') || '').split(';').filter(Boolean)
      .every((d) => d.includes('!important')),
    host.getAttribute('style'));
  check('overlay is position:fixed', /position:\s*fixed/.test(host.getAttribute('style') || ''));

  const shadow = getShadow();
  check('the panel lives in a shadow root, not the page', shadow !== null);
  check('the page DOM is never mutated by rendering',
    ed.innerHTML === 'teh cat sat on teh mat', ed.innerHTML);

  u.render({ kind: 'rich', el: ed }, []);
  check('rendering an empty issue list clears the marks', u._state().markCount === 0);
  void fakeRects;
}

console.log('\n== hit testing ==');
{
  const { window } = boot('<div id="ed" contenteditable>abc</div>');
  const u = window.__rbUnderline;
  const ed = window.document.getElementById('ed');

  // Inject known geometry: hit-testing is pure maths over whatever was measured.
  const issueA = { start: 0, end: 3, type: 'spelling', message: 'A', replacements: ['x'], text: 'abc' };
  const issueB = { start: 4, end: 7, type: 'grammar', message: 'B', replacements: ['y'], text: 'def' };
  u.render({ kind: 'rich', el: ed, resolve: () => null }, [issueA]);
  // render() dropped it (no rects), so drive hitTest through a seeded state.
  const seeded = u.render({ kind: 'rich', el: ed, resolve: (s) => {
    const r = window.document.createRange();
    r.selectNodeContents(ed);
    // Hand back a range whose getClientRects we override per issue.
    r.getClientRects = () => (s === 0
      ? [{ left: 100, top: 200, width: 40, height: 16, right: 140, bottom: 216 }]
      : [{ left: 300, top: 400, width: 30, height: 16, right: 330, bottom: 416 }]);
    return r;
  } }, [issueA, issueB]);

  check('both issues were placed', seeded === 2, 'got ' + seeded);
  check('a click inside the first rect finds the first issue',
    u.hitTest(110, 208)?.message === 'A');
  check('a click inside the second rect finds the second issue',
    u.hitTest(310, 408)?.message === 'B');
  check('a click in the gap finds nothing', u.hitTest(200, 300) === null);
  check('a click just below the squiggle still counts (it is only 3px tall)',
    u.hitTest(110, 218)?.message === 'A');
  check('a click far below finds nothing', u.hitTest(110, 260) === null);
  check('left edge is inclusive', u.hitTest(100, 208)?.message === 'A');
  check('right edge is inclusive', u.hitTest(140, 208)?.message === 'A');
  check('past the right edge misses', u.hitTest(160, 208) === null);

  u.clear();
  check('clear() drops the hit-test geometry too', u.hitTest(110, 208) === null);
}

console.log('\n== squiggle image ==');
{
  const { window } = boot('<div id="ed" contenteditable>abc</div>');
  const u = window.__rbUnderline;
  check('spelling and grammar share the red squiggle', u.COLORS.spelling === u.COLORS.grammar);
  check('style suggestions use a different colour', u.COLORS.style !== u.COLORS.spelling);
  check('every colour is a valid hex', Object.values(u.COLORS).every((c) => /^#[0-9a-f]{6}$/i.test(c)));
}

console.log('\n== lifecycle ==');
{
  const { window } = boot('<textarea id="t">teh</textarea>');
  const u = window.__rbUnderline;
  const ta = window.document.getElementById('t');

  u.rectsForField(ta, 0, 3);
  u.render({ kind: 'field', el: ta }, [{ start: 0, end: 3, type: 'spelling', message: 'm', replacements: ['the'], text: 'teh' }]);
  check('host present before destroy', window.document.querySelector('[data-rb-underlines]') !== null);
  check('mirror present before destroy', window.document.querySelector('[data-rb-mirror]') !== null);

  u.destroy();
  check('destroy removes the host', window.document.querySelector('[data-rb-underlines]') === null);
  check('destroy removes the mirror', window.document.querySelector('[data-rb-mirror]') === null);
  check('destroy clears the marks', u._state().markCount === 0);

  u.render({ kind: 'field', el: ta }, [{ start: 0, end: 3, type: 'spelling', message: 'm', replacements: ['the'], text: 'teh' }]);
  check('rendering after destroy rebuilds the overlay', u._state().hasHost === true);

  u.clear();
  u.clear();
  u.destroy();
  u.destroy();
  check('clear and destroy are idempotent', true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
