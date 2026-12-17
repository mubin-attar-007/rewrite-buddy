/* Tests for the local writing checker.
 *
 * The bar here is PRECISION. A wrong underline is worse than a missed one:
 * people stop trusting the tool and switch it off. So the "must not flag"
 * section matters more than the "must flag" one.
 */
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../extension/content/checker.js', import.meta.url), 'utf8');
const dom = new JSDOM('<!DOCTYPE html><body>', { runScripts: 'outside-only' });
dom.window.eval(SRC);
const { check, applyIssue, shiftIssues } = dom.window.__rbChecker;

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
};

const typesIn = (text) => check(text).map((i) => i.type);
const firstFix = (text) => (check(text)[0]?.replacements || [])[0];
const flagged = (text) => check(text).map((i) => i.text);

console.log('\n1. catches real mistakes');
ok('misspelling', firstFix('teh cat') === 'the', firstFix('teh cat'));
ok('keeps capitalisation of the original', firstFix('Teh cat') === 'The', firstFix('Teh cat'));
ok('missing apostrophe', firstFix('i dont know') !== undefined);
ok('repeated word', check('the the cat').some((i) => /Repeated/.test(i.message)));
ok('lowercase i', check('what do i think').some((i) => i.replacements[0] === 'I'));
ok('a before vowel', check('a apple').some((i) => i.replacements[0] === 'an'));
ok('an before consonant', check('an dog').some((i) => i.replacements[0] === 'a'));
ok('space before punctuation', check('hello , world').some((i) => i.type === 'style'));
ok('missing space after comma', check('one,two').some((i) => /Add a space/.test(i.message)));
ok('double space', check('one  two').some((i) => /single space/.test(i.message)));
ok('sentence capitalisation', check('hello. world is here').some((i) => i.replacements[0] === 'World'));
ok('first letter of text', check('hello there').some((i) => i.replacements[0] === 'Hello'));
/* The whole word is marked, not the one letter that changes: a card offering
   "W" under a single underlined character is a different-looking suggestion
   from "world -> World", and reads like a bug. */
{
  const cap = check('hello. world is here').filter((i) => /capital letter/.test(i.message))[1];
  ok('the underline covers the whole word', cap.text === 'world', JSON.stringify(cap));
  ok('and the correction is the whole word', cap.replacements[0] === 'World',
    JSON.stringify(cap.replacements));
}
ok("a word with an apostrophe in it is marked whole",
  check("o'clock is odd").some((i) => i.text === "o'clock" && i.replacements[0] === "O'clock"));
ok('a hyphenated word too',
  check('e-mail me.').some((i) => i.text === 'e-mail' && i.replacements[0] === 'E-mail'));
ok('the lone pronoun is still one letter',
  check('i went.').some((i) => i.text === 'i' && i.replacements[0] === 'I'));

console.log('\n2. must NOT flag (precision)');
const clean = [
  'The quick brown fox jumps over the lazy dog.',
  'She had had enough of that that day.',
  'Email me at user@example.com for details.',
  'Visit https://example.com/teh/path now.',
  'Mention @someone or #hashtag here.',
  'Run `teh` as a literal in code.',
  'It took an hour to finish.',
  'He is a university student.',
  'That is a European tradition.',
  'Dr. Smith arrived at 3 p.m. sharp.',
  'The file is called index.js and it works.',
  'I use a UI library every day.',
];
for (const sentence of clean) {
  const found = check(sentence);
  ok(`clean: ${sentence.slice(0, 42)}`, found.length === 0,
     found.map((f) => `${f.text}:${f.message}`).join(' | '));
}

console.log('\n3. offsets are exact');
{
  const text = 'I think teh cat sat.';
  const issue = check(text).find((i) => i.text === 'teh');
  ok('start/end bracket the word exactly',
     issue && text.slice(issue.start, issue.end) === 'teh',
     issue ? `${issue.start}-${issue.end}` : 'not found');

  const applied = applyIssue(text, issue);
  ok('applying the fix produces the corrected sentence',
     applied.text === 'I think the cat sat.', applied.text);
  ok('caret lands after the replacement', applied.caret === issue.start + 3);
  ok('delta reported', applied.delta === 0);
}
{
  const text = 'alot of people';
  const issue = check(text)[0];
  const applied = applyIssue(text, issue);
  ok('a longer replacement reports a positive delta',
     applied.text === 'a lot of people' && applied.delta === 1,
     `${applied.text} d=${applied.delta}`);
}

console.log('\n4. no overlapping underlines');
{
  const text = 'teh teh teh';
  const issues = check(text);
  let overlap = false;
  for (let i = 1; i < issues.length; i++) {
    if (issues[i].start < issues[i - 1].end) overlap = true;
  }
  ok('issues never overlap', !overlap, JSON.stringify(issues.map((i) => [i.start, i.end])));
  ok('issues are sorted by position',
     issues.every((v, i, a) => i === 0 || a[i - 1].start <= v.start));
}

console.log('\n5. incremental shifting');
{
  const issues = [
    { start: 0, end: 3, text: 'teh' },
    { start: 10, end: 13, text: 'teh' },
  ];
  const shifted = shiftIssues(issues, 5, +2);
  ok('issues before the edit are untouched', shifted[0].start === 0);
  ok('issues after the edit move by the delta',
     shifted[1].start === 12 && shifted[1].end === 15,
     JSON.stringify(shifted[1]));
  const dropped = shiftIssues(issues, 1, -1);
  ok('an issue spanning the edit is dropped (it must be re-checked)',
     !dropped.some((i) => i.start === 0), JSON.stringify(dropped));
}

console.log('\n6. robustness');
ok('empty string', check('').length === 0);
ok('null is safe', check(null).length === 0);
ok('number is safe', check(12345).length === 0);
ok('very long text is skipped rather than hanging',
   check('teh '.repeat(20000)).length === 0);
{
  const started = Date.now();
  check('teh quick brown fox jumpd over teh lazy dog. '.repeat(200));
  const ms = Date.now() - started;
  ok(`9k characters checked in ${ms}ms (must stay under one keystroke)`, ms < 150, `${ms}ms`);
}
/* Whitespace used to be quadratic. /\s+([,;:!?.])/ and /\n\s*([a-z])/ each
 * read a run of whitespace greedily and then backtracked through all of it,
 * once per starting position, so a field holding a few thousand blank lines
 * took the best part of a second -- on a 550ms typing debounce, which means
 * the tab stops responding while you type. Both are single-pass scans now. */
for (const [label, text, budget] of [
  ['19k newlines', '\n'.repeat(19000), 60],
  ['19k spaces', ' '.repeat(19000), 60],
  ['19k tabs', '\t'.repeat(19000), 60],
  ['prose separated by 80 blank lines', ('Hello there friend.' + '\n'.repeat(80)).repeat(200).slice(0, 19000), 80],
  ['a long indented block', ('   '.repeat(40) + 'hello , world\n').repeat(140).slice(0, 19000), 120],
]) {
  const started = Date.now();
  check(text);
  const ms = Date.now() - started;
  ok(`${label} in ${ms}ms (budget ${budget}ms)`, ms < budget, `${ms}ms`);
}
ok('indentation before punctuation is left alone, not unindented',
   !check('text\n    , continued').some((i) => /space before punctuation/.test(i.message)),
   JSON.stringify(check('text\n    , continued').map((i) => i.message)));
ok('but a gap inside a line is still caught',
   check('hello , world').some((i) => /space before punctuation/.test(i.message)));

/* The other rule rewritten for speed, and the bug it shipped with. The three
   guards that let "etc. foo" past all read a fixed window of text ending at
   the boundary -- so measuring that window from the newline instead of from
   the end of the word put the abbreviation outside it as soon as the blank
   lines between them were long enough, and prose that only needed a line
   break got a red underline.

   How far that window reaches back is deliberately bounded, and this is the
   one place the rule parts company with the regex it replaced. The gap has to
   be nothing but whitespace, so the reach was never "anywhere earlier in the
   document" -- but it was "across any amount of blank space", which meant an
   "etc." at the end of one paragraph excused a lowercase start two paragraphs
   later. One newline is a wrapped line and the abbreviation still carries
   over it; two is a paragraph break and nothing carries over that. Rich
   editors put a single newline between paragraphs, so the quiet case is the
   common one.

   Measured against the old regex over 9,360 generated inputs: 430 disagree,
   402 of them a gap of two or more newlines -- this change -- and the other
   28 cases where a repeated-word or spelling issue covers the same offset and
   add() has always dropped the capital flag, which the comparison harness
   does not model. */
const caps = (text) =>
  check(text).filter((i) => /capital letter/.test(i.message)).map((i) => i.text);
for (const [text, label] of [
  ['Cost is approx. then we revise', 'an abbreviation and one space'],
  ['Cost is approx.\n   then we revise', 'an abbreviation and a wrapped line'],
  ['Ask Dr.\n     hello there', '"Dr." across a wrapped line'],
  ['Hmm...\n      okay', 'an ellipsis across a wrapped line'],
  ['Meet at 5 p.m.\n    bring notes', 'a dotted form across a wrapped line'],
  ['U.S.A.\n          then', 'a dotted form across a long indent'],
  ['Cost is approx.          then we revise', 'an abbreviation and ten spaces'],
]) {
  ok(`no false capital: ${label}`, caps(text).length === 0, JSON.stringify(caps(text)));
}
/* A blank line is a new paragraph, and a new paragraph needs its capital
   whatever ended the one before it. This is the behaviour that changed. */
for (const [text, label] of [
  ['Cost is approx.\n   \n   \nthen we revise', 'an abbreviation, then blank lines'],
  ['Ask Dr.\n\nhello there', '"Dr.", then a blank line'],
  ['Hmm...\n\nokay', 'an ellipsis, then a blank line'],
  ['Bring tools, e.g.\n\nhammers and nails', 'a dotted form, then a blank line'],
  ['U.S.A.' + '\n'.repeat(30) + 'then', 'thirty newlines'],
]) {
  ok(`a new paragraph still needs its capital: ${label}`,
     caps(text).length === 1, JSON.stringify(caps(text)));
}
ok('a new line that really does start lowercase is still flagged',
   caps('hello\nworld is here').includes('world'));
ok('and a real missing capital after a full stop',
   caps('this is a sentence. and another one').includes('and'));

ok('unicode text does not crash', check('café naïve 日本語 🎉 teh').length >= 1);
ok('newlines handled', check('line one\nline two').length >= 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
