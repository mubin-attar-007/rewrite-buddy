/* Style, clarity, punctuation and dialect rule tests.
 *
 * Weighted heavily toward FALSE POSITIVES. A missed suggestion costs nothing;
 * a wrong one trains the user to ignore the underlines, and then the whole
 * feature is dead weight. Most of these assert that we stay quiet.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const w = new JSDOM('<!DOCTYPE html>', { runScripts: 'outside-only' }).window;
for (const f of ['rules', 'checker', 'metrics']) {
  w.eval(fs.readFileSync(new URL(`../extension/content/${f}.js`, import.meta.url), 'utf8'));
}
const R = w.__rbRules;
const C = w.__rbChecker;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}
const run = (text, opts = {}) => C.check(text, opts);
const rules = (text, opts = {}) => run(text, opts).map((i) => i.rule);
const hit = (text, rule, opts = {}) => run(text, opts).find((i) => i.rule === rule);
function flags(name, text, rule, expected, opts = {}) {
  const h = hit(text, rule, opts);
  check(`${name}: ${JSON.stringify(text)}`,
    !!h && (expected === undefined || h.replacements[0] === expected),
    h ? `got ${JSON.stringify(h.replacements)}` : 'not flagged');
}
function quiet(name, text, rule, opts = {}) {
  const h = hit(text, rule, opts);
  check(`${name}: ${JSON.stringify(text)}`, !h, h ? `flagged ${JSON.stringify(h.text)}` : '');
}

console.log('\n== dialect: both directions ==');
flags('US->GB colour', 'The color is bright.', 'dialect', 'colour', { dialect: 'gb' });
flags('GB->US color', 'The colour is bright.', 'dialect', 'color', { dialect: 'us' });
flags('inflected form', 'A colorful design.', 'dialect', 'colourful', { dialect: 'gb' });
flags('-ize to -ise', 'We organize weekly.', 'dialect', 'organise', { dialect: 'gb' });
flags('-er to -re', 'The center holds.', 'dialect', 'centre', { dialect: 'gb' });
flags('-se to -ce', 'A strong defense.', 'dialect', 'defence', { dialect: 'gb' });
flags('doubled consonant', 'We traveled far.', 'dialect', 'travelled', { dialect: 'gb' });
quiet('matching dialect stays quiet', 'The colour of the centre.', 'dialect', { dialect: 'gb' });
quiet('matching US stays quiet', 'The color of the center.', 'dialect', { dialect: 'us' });

console.log('\n== dialect: Canadian keeps American -ize, British -our ==');
quiet('Canadian keeps organize', 'We organize weekly.', 'dialect', { dialect: 'ca' });
flags('Canadian wants centre', 'The center holds.', 'dialect', 'centre', { dialect: 'ca' });
flags('Canadian wants colour', 'The color is bright.', 'dialect', 'colour', { dialect: 'ca' });
flags('Australian wants organise', 'We organize weekly.', 'dialect', 'organise', { dialect: 'au' });

console.log('\n== dialect: case and context ==');
check('capital is preserved',
  hit('Color matters.', 'dialect', { dialect: 'gb' })?.replacements[0] === 'Colour');
check('ALL CAPS is preserved',
  hit('COLOR MATTERS', 'dialect', { dialect: 'gb' })?.replacements[0] === 'COLOUR');
quiet('a URL is never dialect-corrected',
  'See https://example.com/color/center for details.', 'dialect', { dialect: 'gb' });
quiet('an email is never dialect-corrected',
  'Mail color@center.com today.', 'dialect', { dialect: 'gb' });
quiet('dialect can be switched off',
  'The color is bright.', 'dialect', { dialect: 'gb', disabledRules: ['dialect'] });

console.log('\n== wordiness ==');
flags('in order to', 'We did it in order to win.', 'wordiness', 'to');
flags('due to the fact that', 'Late due to the fact that it rained.', 'wordiness', 'because');
flags('the majority of', 'The majority of people agree.', 'wordiness', 'Most');
flags('whether or not', 'Decide whether or not to go.', 'wordiness', 'whether');
check('leading capital is carried over',
  hit('In order to win, we trained.', 'wordiness')?.replacements[0] === 'To',
  hit('In order to win, we trained.', 'wordiness')?.replacements[0]);
check('a deletion-only phrase offers an empty replacement',
  hit('It is important to note that we won.', 'wordiness')?.replacements[0] === '');
quiet('plain wording stays quiet', 'We did it to win because it rained.', 'wordiness');

console.log('\n== plainer words ==');
flags('utilize', 'We utilize the tool.', 'formal', 'use');
flags('commence', 'We commence tomorrow.', 'formal', 'start');
quiet('already plain', 'We use the tool and start tomorrow.', 'formal');

console.log('\n== fillers and hedges ==');
flags('filler word', 'This is basically fine.', 'filler', '');
check('the filler takes its leading space with it',
  hit('This is basically fine.', 'filler')?.text === ' basically',
  JSON.stringify(hit('This is basically fine.', 'filler')?.text));
flags('hedge', 'I think we should go.', 'hedge', '');
flags('opinion hedge', 'In my opinion it works.', 'hedge', '');
quiet('direct statement stays quiet', 'We should go.', 'hedge');
quiet('fillers can be switched off',
  'This is basically fine.', 'filler', { disabledRules: ['filler'] });

console.log('\n== intensifiers and weak words ==');
flags('very + adjective', 'It was very good.', 'intensifier', 'excellent');
check('a sentence-initial intensifier is capitalised',
  hit('Very good work.', 'intensifier')?.replacements[0] === 'Excellent',
  hit('Very good work.', 'intensifier')?.replacements[0]);
check('an intensifier with no stronger word gives advice, not a replacement',
  (() => { const h = hit('It was very purple.', 'intensifier'); return h && h.replacements.length === 0; })());
flags('vague noun', 'Hand me that thing.', 'vocabulary');
quiet('precise wording stays quiet', 'Hand me that wrench.', 'vocabulary');

console.log('\n== passive voice: catches real ones, ignores the rest ==');
flags('passive with an actor', 'The report was written by the team.', 'passive');
flags('passive without an actor', 'Mistakes were made.', 'passive');
flags('irregular participle', 'The window was broken.', 'passive');
// These are the false positives that make passive-voice detectors unbearable.
quiet('"am interested" is not passive voice', 'I am interested in this.', 'passive');
quiet('"is based on" is not passive voice', 'The design is based on research.', 'passive');
quiet('"was tired" is a state, not an action', 'She was tired.', 'passive');
quiet('"is located" is a state', 'The office is located downtown.', 'passive');
quiet('"are required" is a state', 'Two forms are required.', 'passive');
quiet('"was married" is a state', 'He was married last year.', 'passive');
quiet('active voice stays quiet', 'The team wrote the report.', 'passive');
quiet('"was red" is an adjective, not a participle', 'The door was red.', 'passive');
quiet('passive can be switched off',
  'Mistakes were made.', 'passive', { disabledRules: ['passive'] });

console.log('\n== punctuation ==');
flags('four dots become an ellipsis', 'Wait.... what?', 'punctuation', '...');
flags('doubled exclamation', 'Stop!! Now.', 'punctuation', '!');
flags('doubled comma', 'One,, two.', 'punctuation', ',');
quiet('three dots are a legitimate ellipsis', 'Hmm... maybe.', 'punctuation');
quiet('two dots are left alone', 'Wait.. ok.', 'punctuation');
quiet('an interrobang is deliberate', 'Really?! Yes.', 'punctuation');
flags('connective takes a comma', 'However we went anyway.', 'punctuation', 'However, ');
flags('connective mid-text', 'It rained. Therefore we stayed.', 'punctuation', 'Therefore, ');
quiet('connective already punctuated', 'However, we went anyway.', 'punctuation');
quiet('a non-connective opener is left alone', 'Yesterday we went anyway.', 'punctuation');

console.log('\n== sentence length ==');
{
  const long = 'This ' + 'very long '.repeat(18) + 'sentence.';
  flags('an over-long sentence is flagged', long, 'long-sentence');
  check('the long-sentence note offers no mechanical fix',
    hit(long, 'long-sentence')?.replacements.length === 0);
  quiet('a normal sentence stays quiet', 'This sentence is a sensible length.', 'long-sentence');
  check('the limit is configurable',
    !hit(long, 'long-sentence', { maxSentenceWords: 200 }));
}

console.log('\n== precedence and suppression ==');
check('a correctness issue wins the span over a style one',
  (() => {
    const issues = run('We utilise teh tool.');
    const spell = issues.find((i) => i.text === 'teh');
    return !!spell && spell.rule === 'spelling';
  })());
check('style suggestions can be turned off wholesale',
  run('In order to utilize this, basically go.', { style: false }).length === 0,
  JSON.stringify(rules('In order to utilize this, basically go.', { style: false })));
check('the personal dictionary beats a style rule',
  !hit('We utilize it.', 'formal', { dictionary: ['utilize'] }));
check('the personal dictionary beats a dialect rule',
  !hit('Our color scheme.', 'dialect', { dialect: 'gb', dictionary: ['color'] }));
check('the dictionary is case-insensitive',
  !hit('Our Color scheme.', 'dialect', { dialect: 'gb', dictionary: ['color'] }));
check('every rule id is switchable',
  R.RULE_IDS.every((id) => {
    const text = 'In order to utilize this, basically I think the color was written by very good people.... However it is fine.';
    return !run(text, { dialect: 'gb', disabledRules: [id] }).some((i) => i.rule === id);
  }));
check('disabling every rule silences the style layer',
  run('In order to utilize this, basically go.', { disabledRules: R.RULE_IDS }).length === 0);

console.log('\n== sentence splitting ==');
{
  const s = R.sentences('Dr. Smith arrived at 3 p.m. He left later. Then rain.');
  // Whether "p.m." ends that sentence is genuinely ambiguous. What must never
  // happen is an abbreviation becoming a sentence of its own.
  check('no abbreviation becomes its own sentence',
    !s.some((x) => /^(?:Dr|m|p)\.$/.test(x.text)), JSON.stringify(s.map((x) => x.text)));
  check('the text is covered without loss',
    s.map((x) => x.text).join(' ').replace(/\s+/g, ' ') ===
      'Dr. Smith arrived at 3 p.m. He left later. Then rain.',
    JSON.stringify(s.map((x) => x.text)));
  check('initials do not split a sentence',
    R.sentences('J. R. Smith wrote it. Then he left.').length === 2,
    JSON.stringify(R.sentences('J. R. Smith wrote it. Then he left.').map((x) => x.text)));
  const offsets = R.sentences('One two. Three four.');
  check('offsets point at the real text',
    offsets.every((x) => 'One two. Three four.'.slice(x.start, x.end) === x.text),
    JSON.stringify(offsets));
}

console.log('\n== inflection helper ==');
check('plural after a sibilant', R.inflect('box', 's') === 'boxes');
check('plural otherwise', R.inflect('color', 's') === 'colors');
check('-ing drops a silent e', R.inflect('organize', 'ing') === 'organizing');
check('-ed is not added to an e-final stem', R.inflect('organize', 'ed') === null);
check('-d is added to an e-final stem', R.inflect('organize', 'd') === 'organized');
check('-ful appends', R.inflect('color', 'ful') === 'colorful');
check('vowel suffix drops the e', R.inflect('analyze', 'able') === 'analyzable');

console.log('\n== scale ==');
{
  const big = 'The color of the center was analyzed in order to utilize it. '.repeat(200);
  const t0 = Date.now();
  const issues = run(big, { dialect: 'gb' });
  const ms = Date.now() - t0;
  check(`a ${big.length}-character document checks in under 2s (${ms}ms)`, ms < 2000, ms + 'ms');
  check('and still finds issues at scale', issues.length > 100, 'got ' + issues.length);
  check('no two issues overlap',
    issues.every((a, i) => issues.slice(i + 1).every((b) => a.end <= b.start || b.end <= a.start)));
  check('issues come back in document order',
    issues.every((x, i) => i === 0 || issues[i - 1].start <= x.start));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
