/* Metrics tests: counts, syllables, readability, durations and the score.
 *
 * The readability numbers are checked against hand-computed Flesch values, not
 * against whatever the code happens to return, so a refactor that silently
 * changes the formula fails here.
 */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const w = new JSDOM('<!DOCTYPE html>', { runScripts: 'outside-only' }).window;
for (const f of ['rules', 'checker', 'metrics']) {
  w.eval(fs.readFileSync(new URL(`../extension/content/${f}.js`, import.meta.url), 'utf8'));
}
const M = w.__rbMetrics;
const C = w.__rbChecker;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}
const near = (a, b, tol, name) =>
  check(`${name} (${a} vs ${b}, tol ${tol})`, a != null && Math.abs(a - b) <= tol);

console.log('\n== syllables ==');
for (const [word, expected] of [
  ['cat', 1], ['the', 1], ['a', 1], ['happy', 2], ['beautiful', 3],
  ['strength', 1], ['running', 2], ['table', 2], ['simple', 2],
  ['syllable', 3], ['readability', 5], ['queue', 1], ['extraordinary', 5],
  ['makes', 1], ['boxes', 2], ['wanted', 2], ['walked', 1], ['people', 2],
  ['little', 2], ['camera', 3], ['probably', 3], ['rhythm', 1],
]) {
  check(`${word} = ${expected}`, M.syllables(word) === expected, 'got ' + M.syllables(word));
}
check('a non-word has no syllables', M.syllables('123') === 0);
check('empty input is handled', M.syllables('') === 0 && M.syllables(null) === 0);

console.log('\n== counting ==');
{
  const c = M.count('The quick brown fox. It jumped over the lazy dog!');
  check('words counted', c.words === 10, 'got ' + c.words);
  check('sentences counted', c.sentences === 2, 'got ' + c.sentences);
  check('unique words counted', c.uniqueWords === 9, 'got ' + c.uniqueWords);
  check('characters counted', c.characters === 49, 'got ' + c.characters);
  check('characters without spaces counted',
    c.charactersNoSpaces === 40, 'got ' + c.charactersNoSpaces);
  check('longest sentence measured', c.longestSentence === 6, 'got ' + c.longestSentence);
}
{
  const c = M.count("Don't count punctuation — or em-dashes — as words.");
  check('contractions are one word', M.words("Don't stop").length === 2,
    JSON.stringify(M.words("Don't stop")));
  check('a bare dash is not a word', !M.words('a — b').includes('—'),
    JSON.stringify(M.words('a — b')));
  check('hyphenated words stay whole', M.words('well-known fact').length === 2,
    JSON.stringify(M.words('well-known fact')));
  void c;
}
{
  const c = M.count('');
  check('empty text counts zero', c.words === 0 && c.sentences === 0 && c.syllables === 0);
  check('paragraphs counted', M.count('One.\n\nTwo.\n\nThree.').paragraphs === 3,
    'got ' + M.count('One.\n\nTwo.\n\nThree.').paragraphs);
}

console.log('\n== readability matches the published formulas ==');
{
  // "The cat sat on the mat." -> 6 words, 1 sentence, 6 syllables.
  // ease  = 206.835 - 1.015*6 - 84.6*1      = 116.1  -> clamped to 100
  // grade = 0.39*6 + 11.8*1 - 15.59         = -11.25 -> floored at 0
  const r = M.readability('The cat sat on the mat. The dog ran. We had fun today.');
  check('an easy text scores high', r.ease >= 85, 'ease ' + r.ease);
  check('an easy text is a low grade', r.grade <= 4, 'grade ' + r.grade);
  check('a band label is given', typeof r.label === 'string' && r.label.length > 0);
  check('a grade label is given', typeof r.gradeLabel === 'string');

  const hard = 'The implementation of multifaceted organizational methodologies ' +
    'necessitates comprehensive evaluation of interdependent administrative infrastructures.';
  const rh = M.readability(hard);
  check('dense prose scores low', rh.ease <= 20, 'ease ' + rh.ease);
  check('dense prose is a high grade', rh.grade >= 16, 'grade ' + rh.grade);
  check('ease is clamped into 0..100', rh.ease >= 0 && rh.ease <= 100);
  check('grade is never negative', M.readability('Hi there. Go now. Be good.').grade >= 0);

  // Verify the arithmetic directly against a hand-computed case.
  const text = 'This is a simple test of the reading ease formula for everyone.';
  const c = M.count(text);
  const wps = c.words / c.sentences;
  const spw = c.syllables / c.words;
  const expectedEase = 206.835 - 1.015 * wps - 84.6 * spw;
  const expectedGrade = 0.39 * wps + 11.8 * spw - 15.59;
  near(M.readability(text).ease, Math.min(100, Math.max(0, expectedEase)), 0.11,
    'Flesch Reading Ease matches the formula');
  near(M.readability(text).grade, Math.max(0, expectedGrade), 0.11,
    'Flesch-Kincaid Grade matches the formula');
}
{
  const r = M.readability('Too short.');
  check('readability refuses to guess from too little text', r.ease === null,
    JSON.stringify(r.ease));
  check('and says so', r.label === 'Not enough text', r.label);
  check('ratios are still reported', typeof r.wordsPerSentence === 'number');
}

console.log('\n== durations ==');
{
  check('238 wpm is the reading speed', M.READING_WPM === 238);
  check('speaking is slower than reading', M.SPEAKING_WPM < M.READING_WPM);
  const d = M.duration(238, 238);
  check('238 words reads in 60 seconds', d.seconds === 60, 'got ' + d.seconds);
  check('a minute is formatted as minutes', d.text === '1 min', d.text);
  check('seconds are formatted', M.duration(40, 238).text.endsWith('sec'),
    M.duration(40, 238).text);
  check('zero words is zero time', M.duration(0, 238).text === '0 sec');
  check('hours are formatted', M.humanDuration(3700).startsWith('1 hr'),
    M.humanDuration(3700));
  check('mixed minutes and seconds', M.humanDuration(90) === '1 min 30 sec',
    M.humanDuration(90));
}

console.log('\n== score ==');
{
  const clean = 'The quick brown fox jumped over the lazy dog. It was a clear morning.';
  const s = M.score(clean, C.check(clean));
  check('clean text scores high', s.value >= 90, 'got ' + s.value);
  check('and is labelled', s.label === 'Excellent', s.label);

  const messy = 'teh quick brown fox jumpd over teh lazy dog adn it recieved a prize.';
  const sm = M.score(messy, C.check(messy));
  check('five typos score far lower', sm.value < 40, 'got ' + sm.value);
  check('a short sample is not extrapolated to an absurd zero',
    M.score('teh cat sat on teh mat.', C.check('teh cat sat on teh mat.')).value > 0,
    'got ' + M.score('teh cat sat on teh mat.', C.check('teh cat sat on teh mat.')).value);
  check('the smoothing floor is documented', M.MIN_SAMPLE_WORDS >= 10);
  check('but a short sample full of errors still scores badly',
    M.score('teh cat sat on teh mat.', C.check('teh cat sat on teh mat.')).value < 70);
  check('the breakdown names the categories', sm.breakdown.spelling >= 4,
    JSON.stringify(sm.breakdown));

  check('a spelling error costs more than a style note',
    M.WEIGHTS.spelling > M.WEIGHTS.engagement);
  check('the score is bounded below', sm.value >= 0);
  check('the score is bounded above', s.value <= 100);
}
{
  // A regression guard for a real bug: the splitter used to require a capital
  // after a full stop, so lower-case sentence starts collapsed the whole text
  // into one "sentence" and the long version scored 11 points worse.
  const unit_ = 'teh cat sat on the mat and it was fine there. ';
  check('lower-case sentence starts are still sentence breaks',
    M.count(unit_.repeat(20)).sentences === 20,
    'got ' + M.count(unit_.repeat(20)).sentences);
}
{
  // The same error rate must score the same whatever the document's length,
  // or a long document is rewarded for padding.
  const unit = 'teh cat sat on the mat and it was fine there. ';
  const short = unit.repeat(5);     // above MIN_SAMPLE_WORDS
  const long = unit.repeat(40);
  const a = M.score(short, C.check(short)).value;
  const b = M.score(long, C.check(long)).value;
  near(a, b, 3, 'score is per-hundred-words, so length does not change it');
}
{
  const dense = 'The implementation of multifaceted organizational methodologies ' +
    'necessitates comprehensive evaluation of interdependent infrastructures.';
  const s = M.score(dense, []);
  check('dense but error-free prose still cannot score 100',
    s.value < 100 && s.readabilityDrag > 0, `value ${s.value} drag ${s.readabilityDrag}`);
  check('the readability drag is capped', s.readabilityDrag <= 10, '' + s.readabilityDrag);
}
{
  check('empty text has no score', M.score('', []).value === null);
  check('whitespace has no score', M.score('   ', []).value === null);
  check('null is handled', M.score(null, []).value === null);
  check('missing issues list is handled', M.score('Some words here.', null).value !== null);
}

console.log('\n== summary ==');
{
  const text = 'teh quick brown fox. It jumped over the lazy dog and ran away fast.';
  const s = M.summary(text, C.check(text));
  check('summary carries counts', s.counts.words > 0);
  check('summary carries readability', 'ease' in s.readability);
  check('summary carries a score', typeof s.score.value === 'number');
  check('summary carries reading time', typeof s.readingTime.text === 'string');
  check('summary carries speaking time', s.speakingTime.seconds > s.readingTime.seconds);
  check('summary survives empty input', M.summary('', []).counts.words === 0);
}

console.log('\n== scale ==');
{
  const big = 'The quick brown fox jumped over the lazy dog today. '.repeat(400);
  const t0 = Date.now();
  const s = M.summary(big, C.check(big));
  const ms = Date.now() - t0;
  check(`a ${s.counts.words}-word document summarises in under 2s (${ms}ms)`, ms < 2000, ms + 'ms');
  check('word count is right at scale', s.counts.words === 4000, 'got ' + s.counts.words);
  check('sentence count is right at scale', s.counts.sentences === 400,
    'got ' + s.counts.sentences);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
