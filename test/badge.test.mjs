/* Badge and document-panel tests.
 *
 * The badge is the only surface for metrics.js, so these check that what it
 * displays actually comes from the engine rather than from a hard-coded
 * string, and that it never leaves anything behind in the page.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const SRC = {};
for (const f of ['rules', 'checker', 'metrics', 'badge']) {
  SRC[f] = fs.readFileSync(new URL(`../extension/content/${f}.js`, import.meta.url), 'utf8');
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

function boot(body = '<textarea id="t"></textarea>') {
  const dom = new JSDOM(`<!DOCTYPE html><body>${body}</body>`, {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/',
  });
  const { window } = dom;
  let shadow = null;
  const realAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init) {
    shadow = realAttach.call(this, { ...init, mode: 'open' });
    return shadow;
  };
  for (const f of ['rules', 'checker', 'metrics', 'badge']) window.eval(SRC[f]);
  return { window, getShadow: () => shadow };
}

const q = (shadow, sel) => shadow.querySelector(sel);
/* jsdom normalises a hex colour to rgb(), so compare in one form. */
const asRgb = (hex) => {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};
const sameColor = (got, hex) => got === hex || got === asRgb(hex);
const qa = (shadow, sel) => [...shadow.querySelectorAll(sel)];

console.log('\n== the badge appears and counts ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  const C = window.__rbChecker;
  const ta = window.document.getElementById('t');
  const text = 'teh cat sat on teh mat and it was basically fine.';
  ta.value = text;
  const issues = C.check(text);

  B.show({ kind: 'field', el: ta }, issues, text);
  check('a host was attached', B._state().hasHost === true);
  check('it lives in a shadow root, not the page', getShadow() !== null);
  check('the page body is untouched apart from the badge host',
    window.document.body.querySelectorAll('*').length === 2,
    '' + window.document.body.querySelectorAll('*').length);

  const dot = q(getShadow(), '.dot');
  check('the dot shows the issue count', dot.textContent === String(issues.length),
    `${dot.textContent} vs ${issues.length}`);
  check('the count is not hard-coded', issues.length > 1);
  check('it is announced to assistive tech',
    /suggestion/.test(dot.getAttribute('aria-label')), dot.getAttribute('aria-label'));
  check('a correctness issue turns it red',
    sameColor(dot.style.background, B.COLORS.correctness), dot.style.background);
}

console.log('\n== clean text still gets a badge ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  const text = 'The quick brown fox jumped over the lazy dog today.';
  B.show({ kind: 'field', el: window.document.getElementById('t') }, [], text);
  const dot = q(getShadow(), '.dot');
  check('a tick is shown instead of a number', dot.textContent === '✓', dot.textContent);
  check('and it is green', sameColor(dot.style.background, B.COLORS.clean),
    dot.style.background);
  check('the tooltip explains it is still clickable',
    /statistics/.test(dot.title), dot.title);
}

console.log('\n== the panel reports what the engine computed ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  const C = window.__rbChecker;
  const M = window.__rbMetrics;
  const ta = window.document.getElementById('t');
  const text = 'teh cat sat on the mat. In order to utilize it, basically go now. ' +
               'The report was written by the team and it was very good.';
  ta.value = text;
  const issues = C.check(text);

  B.show({ kind: 'field', el: ta }, issues, text);
  check('the panel starts closed', B.isOpen() === false);
  q(getShadow(), '.dot').click();
  check('clicking the dot opens it', B.isOpen() === true);

  const shadow = getShadow();
  const expected = M.summary(text, issues);
  const panelText = q(shadow, '.panel').textContent;

  check('the score ring shows the engine\'s score',
    q(shadow, '.ring .val').textContent === String(expected.score.value),
    `${q(shadow, '.ring .val').textContent} vs ${expected.score.value}`);
  check('the verdict is the engine\'s label',
    q(shadow, '.verdict').textContent === expected.score.label,
    q(shadow, '.verdict').textContent);
  check('the suggestion total is shown',
    new RegExp(`${issues.length} suggestion`).test(panelText), panelText.slice(0, 80));

  const rows = qa(shadow, '.cat');
  check('all four categories are listed', rows.length === 4, '' + rows.length);
  const counts = {};
  for (const i of issues) {
    const key = i.type === 'spelling' || i.type === 'grammar' ? 'correctness' : i.type;
    counts[key] = (counts[key] || 0) + 1;
  }
  check('spelling and grammar are grouped under Correctness',
    rows[0].querySelector('.n').textContent === String(counts.correctness || 0),
    `${rows[0].querySelector('.n').textContent} vs ${counts.correctness}`);
  check('the clarity count matches the engine',
    rows[1].querySelector('.n').textContent === String(counts.clarity || 0),
    `${rows[1].querySelector('.n').textContent} vs ${counts.clarity}`);
  check('a category with no issues is not clickable',
    rows.every((r) => (r.querySelector('.n').textContent === '0') === r.disabled),
    rows.map((r) => r.querySelector('.n').textContent + ':' + r.disabled).join(' '));

  check('the word count matches the engine',
    panelText.includes(String(expected.counts.words)), '' + expected.counts.words);
  check('reading time is shown', panelText.includes(expected.readingTime.text),
    expected.readingTime.text);
  check('readability is shown', panelText.includes(expected.readability.label),
    expected.readability.label);
  check('the panel states that nothing was uploaded',
    /Nothing was uploaded/.test(panelText));

  q(shadow, '.dot').click();
  check('clicking the dot again closes it', B.isOpen() === false);
  check('and the panel is removed', q(shadow, '.panel') === null);
}

console.log('\n== picking a category jumps to that suggestion ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  const C = window.__rbChecker;
  const text = 'teh cat sat. In order to go, basically leave.';
  const issues = C.check(text);

  let picked = null;
  B.onPick((issue) => { picked = issue; });
  B.show({ kind: 'field', el: window.document.getElementById('t') }, issues, text);
  q(getShadow(), '.dot').click();

  const clarityRow = qa(getShadow(), '.cat')[1];
  clarityRow.click();
  check('a clarity issue was handed back', picked && picked.type === 'clarity',
    picked ? picked.type : 'null');
  check('and the panel closed on the way', B.isOpen() === false);

  B.show({ kind: 'field', el: window.document.getElementById('t') }, issues, text);
  q(getShadow(), '.dot').click();
  qa(getShadow(), '.cat')[0].click();
  check('the correctness row hands back a correctness issue',
    ['spelling', 'grammar', 'correctness'].includes(picked.type), picked.type);
}

console.log('\n== score colours ==');
{
  const { window } = boot();
  const B = window.__rbBadge;
  check('a top score is green', B.scoreColor(95) === '#30a46c');
  check('a low score is red', B.scoreColor(20) === '#e5484d');
  check('an unscoreable document is grey', B.scoreColor(null) === '#8b8b8b');
  check('the colour changes across bands',
    new Set([95, 80, 65, 20].map(B.scoreColor)).size === 4);
}

console.log('\n== placement ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  const ta = window.document.getElementById('t');
  // jsdom reports a zero-size rect; the badge must hide rather than sit at 0,0.
  B.show({ kind: 'field', el: ta }, [], 'Some words here.');
  B.place();
  check('a zero-size field hides the badge instead of stranding it',
    q(getShadow(), '.dot').style.display === 'none',
    q(getShadow(), '.dot').style.display);

  ta.getBoundingClientRect = () => ({
    left: 100, top: 100, right: 500, bottom: 300, width: 400, height: 200,
  });
  B.place();
  const dot = q(getShadow(), '.dot');
  check('it is placed inside the bottom-right of the field',
    parseFloat(dot.style.left) < 500 && parseFloat(dot.style.left) > 400 &&
    parseFloat(dot.style.top) < 300 && parseFloat(dot.style.top) > 200,
    `${dot.style.left},${dot.style.top}`);

  // Regression guard: a field scrolled entirely out of view used to leave the
  // badge clamped to the viewport edge, hovering over unrelated content.
  ta.getBoundingClientRect = () => ({
    left: -500, top: -500, right: -100, bottom: -300, width: 400, height: 200,
  });
  B.place();
  check('a field entirely off-screen gets no badge at all',
    dot.style.display === 'none', dot.style.display);

  // Half-scrolled is different: the visible part still deserves its badge.
  ta.getBoundingClientRect = () => ({
    left: 100, top: -80, right: 500, bottom: 120, width: 400, height: 200,
  });
  B.place();
  check('a half-visible field keeps its badge', dot.style.display === 'flex',
    dot.style.display);
  check('and the badge stays within the visible part',
    parseFloat(dot.style.top) >= 0 && parseFloat(dot.style.top) <= 120,
    dot.style.top);
}

console.log('\n== ownership and teardown ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  B.show({ kind: 'field', el: window.document.getElementById('t') }, [], 'Some words here.');

  const hostEl = window.document.querySelector('[data-rb-badge]');
  check('the badge recognises its own host', B.owns(hostEl) === true);
  check('and disowns the page', B.owns(window.document.getElementById('t')) === false);
  check('and handles a null node', B.owns(null) === false);

  check('the host is in the document', hostEl !== null);
  B.destroy();
  check('destroy removes the host',
    window.document.querySelector('[data-rb-badge]') === null);
  check('destroy clears the state', B._state().hasHost === false);
  B.destroy();
  B.close();
  B.hide();
  check('destroy, close and hide are all idempotent', true);

  B.show({ kind: 'field', el: window.document.getElementById('t') }, [], 'Text again.');
  check('showing again rebuilds the badge', B._state().hasHost === true);
}

console.log('\n== degraded environments ==');
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  delete window.__rbMetrics;          // badge.js must not require metrics.js
  B.show({ kind: 'field', el: window.document.getElementById('t') }, [], 'Some text.');
  q(getShadow(), '.dot').click();
  check('the panel still opens without the metrics module', B.isOpen() === true);
  check('and shows no statistics block rather than throwing',
    q(getShadow(), '.stats') === null);
  check('the categories still render', qa(getShadow(), '.cat').length === 4);
}
{
  const { window, getShadow } = boot();
  const B = window.__rbBadge;
  B.show(null, null, null);
  check('a missing target is survivable', B._state().hasHost === true);
  B.place();
  check('placing with no target does not throw', true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
