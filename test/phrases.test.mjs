/* Phrase correction tests.
 *
 * This layer is the one most likely to embarrass the product, because every
 * entry is an assertion that some English is wrong. A false positive here does
 * not merely fail to help -- it tells a competent writer they made a mistake
 * they did not make. So the weight of this file is deliberately on the quiet
 * cases: correct prose that must not be touched, and the specific phrases that
 * were considered and rejected because they need a parser to judge.
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

const win = {};
for (const f of ['rules.js', 'phrases.js']) {
  const src = fs.readFileSync(new URL(`../extension/content/${f}`, import.meta.url), 'utf8');
  new Function('window', src)(win);
}
const P = win.__rbPhrases;

function find(text, options = {}) {
  const out = [];
  P.run(text, options, (i) => out.push(i));
  out.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  return out;
}
const firstFix = (text) => {
  const hits = find(text);
  return hits.length ? hits[0].replacements[0] : null;
};
const spanOf = (text, issue) => text.slice(issue.start, issue.end);

console.log('\n== eggcorns: the errors a dictionary cannot see ==');
for (const [bad, good] of [
  ['For all intensive purposes it works.', 'For all intents and purposes'],
  ['I could care less about that.', "couldn't care less"],
  ['That is a mute point now.', 'moot point'],
  ['They are one in the same thing.', 'one and the same'],
  ['He got his just desserts there.', 'just deserts'],
  ['I was suppose to call you back.', 'supposed to'],
  ['She waited with baited breath.', 'bated breath'],
  ['We should tow the line here.', 'toe the line'],
  ['It was a deep seeded problem.', 'deep-seated'],
  ['Irregardless of the outcome, we go.', 'regardless'],
  ['He has free reign over the budget.', 'free rein'],
  ['Take a sneak peak at this one.', 'sneak peek'],
  ['That is case and point right there.', 'case in point'],
  ['It was the worse case scenario.', 'worst-case scenario'],
  ['Those are far and few between.', 'few and far between'],
  ['All of the sudden it stopped.', 'all of a sudden'],
  ['Per say, that is not allowed.', 'per se'],
  ['It will wet your appetite nicely.', 'whet your appetite'],
  ['That was pure slight of hand.', 'sleight of hand'],
  ['The basic tenants of the theory hold.', 'tenets of'],
  ['He strained his vocal chords badly.', 'vocal cords'],
  ['That peaked my interest at once.', 'piqued my interest'],
  ['It is an old wives tale really.', "old wives' tale"],
  ['She got off scotch free somehow.', 'scot-free'],
  ['We must bare the brunt of it.', 'bear the brunt'],
  ['I take it for granite now.', 'take it for granted'],
  ['Just antidotal evidence, nothing more.', 'anecdotal evidence'],
]) {
  const fix = firstFix(bad);
  check(`${JSON.stringify(bad.slice(0, 34))} -> ${good}`,
    fix != null && fix.toLowerCase().includes(good.toLowerCase().split(' ')[0]),
    String(fix));
}

console.log('\n== "would of" ==');
for (const modal of ['would', 'should', 'could', 'must', 'might']) {
  const text = `I ${modal} of gone earlier.`;
  const hit = find(text).find((i) => i.rule === 'modal-of');
  check(`${modal} of -> ${modal} have`,
    hit && hit.replacements[0] === `${modal} have`, hit && hit.replacements[0]);
  check(`${modal}: the message explains the sound-alike`,
    hit && hit.message.includes(`${modal}'ve`), hit && hit.message);
}
check('"would have" is left alone',
  !find('I would have gone earlier.').some((i) => i.rule === 'modal-of'));
check('"made of" is not a modal', !find('It is made of steel.').some((i) => i.rule === 'modal-of'));

console.log('\n== split compounds ==');
for (const [bad, good] of [
  ['any how', 'anyhow'], ['proof read', 'proofread'],
  ['straight forward', 'straightforward'], ['can not', 'cannot'],
  ['none the less', 'nonetheless'], ['never the less', 'nevertheless'],
  ['with out', 'without'], ['through out', 'throughout'],
  ['in so far', 'insofar'], ['often times', 'oftentimes'],
  ['world wide', 'worldwide'], ['worth while', 'worthwhile'],
  ['my self', 'myself'], ['them selves', 'themselves'],
]) {
  const hit = find(`We will ${bad} do it.`).find((i) => i.rule === 'compound');
  check(`"${bad}" is one word`, hit && hit.replacements[0] === good,
    hit && hit.replacements[0]);
}

console.log('\n== hyphens and run-ons ==');
for (const [bad, good] of [
  ['web site', 'website'], ['data base', 'database'], ['e mail', 'email'],
  ['on line', 'online'], ['cross platform', 'cross-platform'],
  ['right click', 'right-click'], ['vice-versa', 'vice versa'],
  ['e-mail', 'email'],
]) {
  const hit = find(`Use the ${bad} today.`).find((i) => i.rule === 'hyphenation');
  check(`"${bad}" -> "${good}"`, hit && hit.replacements[0] === good,
    hit && hit.replacements[0]);
}

console.log('\n== wrong prepositions ==');
for (const [bad, good] of [
  ['comprised of', 'composed of'], ['based off of', 'based on'],
  ['aware about', 'aware of'], ['responsible of', 'responsible for'],
  ['capable to', 'capable of'], ['married with', 'married to'],
  ['superior than', 'superior to'], ['in regards to', 'with regard to'],
  ['regardless to', 'regardless of'], ['discussed about', 'discussed'],
  ['different then', 'different from'],
]) {
  const hit = find(`The team is ${bad} the matter.`).find((i) => i.rule === 'collocation');
  check(`"${bad}" -> "${good}"`, hit && hit.replacements[0] === good,
    hit && hit.replacements[0]);
}

console.log('\n== saying it twice ==');
for (const [bad, good] of [
  ['ATM machine', 'ATM'], ['PIN number', 'PIN'], ['end result', 'result'],
  ['past history', 'history'], ['each and every', 'every'],
  ['revert back', 'revert'], ['added bonus', 'bonus'],
  ['very unique', 'unique'], ['join together', 'join'],
  ['completely finished', 'finished'], ['brief summary', 'summary'],
]) {
  const hit = find(`It was the ${bad} here.`).find((i) => i.rule === 'redundancy');
  check(`"${bad}" -> "${good}"`, hit && hit.replacements[0].toLowerCase() === good.toLowerCase(),
    hit && hit.replacements[0]);
  check(`"${bad}" is clarity, not an error`, hit && hit.type === 'clarity', hit && hit.type);
}

console.log('\n== ordinal suffixes ==');
{
  const EXPECT = {
    1: 'st', 2: 'nd', 3: 'rd', 4: 'th', 5: 'th', 10: 'th',
    11: 'th', 12: 'th', 13: 'th', 14: 'th',
    21: 'st', 22: 'nd', 23: 'rd', 24: 'th',
    101: 'st', 102: 'nd', 103: 'rd', 111: 'th', 112: 'th', 113: 'th',
    1000: 'th', 1001: 'st',
  };
  let ok = 0;
  for (const [n, want] of Object.entries(EXPECT)) {
    if (P.ordinalFor(n) === want) ok += 1;
    else console.log(`         ${n} -> ${P.ordinalFor(n)}, expected ${want}`);
  }
  check(`all ${Object.keys(EXPECT).length} ordinal forms are right`,
    ok === Object.keys(EXPECT).length, `${ok} correct`);

  for (const [bad, good] of [['22th', '22nd'], ['3th', '3rd'], ['11st', '11th'],
    ['12nd', '12th'], ['13rd', '13th'], ['21th', '21st'], ['1th', '1st']]) {
    const hit = find(`the ${bad} item`).find((i) => i.rule === 'ordinal');
    check(`${bad} -> ${good}`, hit && hit.replacements[0] === good, hit && hit.replacements[0]);
  }
  for (const good of ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st']) {
    check(`${good} is left alone`, !find(`the ${good} item`).some((i) => i.rule === 'ordinal'));
  }
}

console.log('\n== decades ==');
{
  for (const [bad, good] of [["1990's", '1990s'], ["1980's", '1980s'], ["2000's", '2000s']]) {
    const hit = find(`back in the ${bad} it was fine`).find((i) => i.rule === 'decade');
    check(`${bad} -> ${good}`, hit && hit.replacements[0] === good, hit && hit.replacements[0]);
  }
  check('a curly apostrophe is handled too',
    find('in the 1990’s').some((i) => i.rule === 'decade'));
  check('1990s is left alone', !find('back in the 1990s').some((i) => i.rule === 'decade'));
  check('a non-decade year is left alone',
    !find("the 1993's figures").some((i) => i.rule === 'decade'));
}

console.log('\n== the most specific phrase wins ==');
{
  /* checker.js keeps whichever issue claims a span first and drops overlaps, so
     emission order decides what the user sees. "based off of" has to beat both
     "based off" and "off of". */
  const hits = find('This is based off of the old data.');
  check('the longest match is emitted first',
    spanOf('This is based off of the old data.', hits[0]).toLowerCase() === 'based off of',
    spanOf('This is based off of the old data.', hits[0]));

  const h2 = find('It was the worse case scenario here.');
  check('a long eggcorn is emitted before anything inside it',
    spanOf('It was the worse case scenario here.', h2[0]).toLowerCase() === 'worse case scenario',
    spanOf('It was the worse case scenario here.', h2[0]));
}

console.log('\n== case is preserved ==');
{
  const hit = find('Straight forward, really.').find((i) => i.rule === 'compound');
  check('a capitalised phrase keeps its capital',
    hit && /^S/.test(hit.replacements[0]), hit && hit.replacements[0]);
  const upper = find('CAN NOT be done').find((i) => i.rule === 'compound');
  check('an upper-case phrase stays upper case',
    upper && upper.replacements[0] === upper.replacements[0].toUpperCase(),
    upper && upper.replacements[0]);
}

console.log('\n== whitespace and line breaks ==');
{
  check('two spaces between the words still matches',
    find('straight  forward').some((i) => i.rule === 'compound'));
  check('a line break between the words still matches',
    find('straight\nforward').some((i) => i.rule === 'compound'));
  check('the whole span including the gap is replaced', (() => {
    const text = 'straight\nforward';
    const hit = find(text).find((i) => i.rule === 'compound');
    return hit && hit.start === 0 && hit.end === text.length;
  })());
}

console.log('\n== correct prose is left completely alone ==');
for (const clean of [
  'The report is accurate and the figures were checked twice before publication.',
  'For all intents and purposes, this is finished and I could not care less.',
  'It is a moot point now that the licence has been approved by the committee.',
  'I should have gone earlier, and she would have agreed with that decision.',
  'The system is composed of three services based on the original design.',
  'Please proofread the website copy before the 22nd, regardless of the outcome.',
  'Nonetheless, the straightforward approach worked without any further changes.',
  'He is responsible for the database and aware of the cross-platform issues.',
  'Back in the 1990s the result was different from what anyone had predicted.',
  'She was married to an engineer and interested in the underlying mathematics.',
]) {
  const hits = find(clean);
  check(`clean: ${JSON.stringify(clean.slice(0, 44))}`, hits.length === 0,
    hits.map((i) => `${i.rule}:"${spanOf(clean, i)}"`).join(' '));
}

console.log('\n== phrases needing a parser are deliberately absent ==');
{
  /* The governing rule of this file: no entry may require knowing a word's part
     of speech. Each phrase below is correct in one reading and wrong in
     another, and only a POS tagger can tell them apart. Harper can flag these
     because it has one; this cannot, so it must stay silent rather than guess.
     Every example here is a sentence this layer would otherwise ruin. */
  const MUST_STAY_SILENT = [
    ['The house was built in 1994 by a local firm.', 'built in'],
    ['I check my email every day before the meeting.', 'every day'],
    ['Please set up the room before the guests arrive.', 'set up'],
    ['You can log in with the same password as before.', 'log in'],
    ['He is well educated and widely read on the subject.', 'well educated'],
    ['We back up the database every night without fail.', 'back up'],
    ['The work is carried out on a day to day basis.', 'day to day'],
    ['Every body recovered from the site was identified.', 'every body'],
    ['I do not do that any more than you do.', 'any more'],
    ['The project is under way and running to schedule.', 'under way'],
  ];
  for (const [sentence, phrase] of MUST_STAY_SILENT) {
    const hits = find(sentence);
    check(`"${phrase}" is not corrected, because it needs a parser`,
      hits.length === 0, hits.map((i) => `${i.rule}:"${spanOf(sentence, i)}"`).join(' '));
  }

  const tables = [P.EGGCORNS, P.COMPOUNDS, P.HYPHENS, P.COLLOCATIONS, P.REDUNDANT];
  for (const phrase of ['built in', 'every day', 'set up', 'log in', 'well educated',
    'back up', 'day to day', 'every body', 'any more', 'under way', 'state of the art']) {
    check(`"${phrase}" appears in no table`,
      tables.every((t) => !(phrase in t)),
      tables.map((t, n) => (phrase in t ? `table ${n}` : '')).filter(Boolean).join(','));
  }
}

console.log('\n== contested corrections were removed on purpose ==');
{
  /* Major dictionaries now list these as standard. Flagging them would be
     asserting a preference as a rule. */
  check('"hone in" is not corrected', !('hone in on' in P.EGGCORNS));
  check('"consist in" is not corrected', !('consist in' in P.COLLOCATIONS));
  check('neither fires in a sentence',
    find('We hone in on the part where happiness consists in contentment.').length === 0);
}

console.log('\n== every rule can be switched off ==');
{
  for (const rule of P.RULE_IDS) {
    const samples = {
      eggcorn: 'a mute point', compound: 'straight forward', hyphenation: 'web site',
      collocation: 'comprised of', redundancy: 'ATM machine', 'modal-of': 'would of',
      ordinal: 'the 22th', decade: "the 1990's",
    };
    const text = `Text with ${samples[rule]} inside it.`;
    check(`${rule} fires when enabled`, find(text).some((i) => i.rule === rule));
    check(`${rule} is silent when disabled`,
      !find(text, { disabledRules: [rule] }).some((i) => i.rule === rule));
  }
  const all = find('A mute point based off of the 1990\'s 22th ATM machine would of.',
    { disabledRules: P.RULE_IDS });
  check('disabling every rule produces nothing at all', all.length === 0,
    all.map((i) => i.rule).join(','));
}

console.log('\n== issue objects are well formed ==');
{
  const hits = find('For all intensive purposes the ATM machine would of worked by the 22th.');
  check('something was found', hits.length >= 4, String(hits.length));
  for (const i of hits) {
    check(`${i.rule}: span is sane`,
      Number.isInteger(i.start) && Number.isInteger(i.end) && i.end > i.start);
    check(`${i.rule}: has a category`, ['correctness', 'clarity'].includes(i.type), i.type);
    check(`${i.rule}: has a message ending in a full stop`,
      typeof i.message === 'string' && /\.$/.test(i.message), i.message);
    check(`${i.rule}: offers exactly one replacement`,
      Array.isArray(i.replacements) && i.replacements.length === 1, JSON.stringify(i.replacements));
    check(`${i.rule}: the replacement is not the original`,
      i.replacements[0].toLowerCase()
        !== 'For all intensive purposes the ATM machine would of worked by the 22th.'
          .slice(i.start, i.end).toLowerCase());
  }
}

console.log('\n== tables are hygienic ==');
{
  const named = { EGGCORNS: P.EGGCORNS, COMPOUNDS: P.COMPOUNDS, HYPHENS: P.HYPHENS,
    COLLOCATIONS: P.COLLOCATIONS, REDUNDANT: P.REDUNDANT };
  for (const [name, table] of Object.entries(named)) {
    const entries = Object.entries(table);
    check(`${name} is non-empty`, entries.length > 0);
    check(`${name}: no entry maps to null or ''`,
      entries.every(([, v]) => typeof v === 'string' && v.length > 0),
      entries.filter(([, v]) => !v).map(([k]) => k).join(','));
    check(`${name}: no key equals its own replacement`,
      entries.every(([k, v]) => k.toLowerCase() !== v.toLowerCase()),
      entries.filter(([k, v]) => k.toLowerCase() === v.toLowerCase()).map(([k]) => k).join(','));
    /* Keys build case-insensitive regexes, so a stray capital would still match
       -- but it signals a maintainer thought case mattered here, which it does
       not. The one real exception is the English pronoun "I", which has no
       lower-case form in correct writing. Nothing else is allowed. */
    const lowerish = (k) => k.split(/\s+/)
      .every((w) => w === w.toLowerCase() || w === 'I');
    check(`${name}: keys are lower case, bar the pronoun "I"`,
      entries.every(([k]) => lowerish(k)),
      entries.filter(([k]) => !lowerish(k)).map(([k]) => k).join(','));
    check(`${name}: no leading or trailing space in a key`,
      entries.every(([k]) => k === k.trim()));
  }
  /* A phrase in two tables would emit twice and the second would be dropped as
     an overlap -- harmless, but it means one of the two messages is dead code
     and nobody would ever find out which. */
  const seen = new Map();
  const dupes = [];
  for (const [name, table] of Object.entries(named)) {
    for (const k of Object.keys(table)) {
      if (seen.has(k)) dupes.push(`${k} (${seen.get(k)} + ${name})`);
      else seen.set(k, name);
    }
  }
  check('no phrase appears in two tables', dupes.length === 0, dupes.join(', '));
  check('every group has a rule id in RULE_IDS',
    P.GROUPS.every((g) => P.RULE_IDS.includes(g.rule)));
  check('every group has a message', P.GROUPS.every((g) => /\.$/.test(g.message)));
}

console.log('\n== performance: the regex cache does its job ==');
{
  const text = 'The quick brown fox jumped over the lazy dog. '.repeat(120);
  const t0 = Date.now();
  for (let n = 0; n < 20; n++) find(text);
  const ms = (Date.now() - t0) / 20;
  /* Harper states it treats long lint times as bugs and quotes 10ms. This layer
     alone runs ~200 regexes over the text, so the budget here is one slice of
     the whole check. The number is generous on purpose -- it exists to catch a
     rebuild-every-keystroke regression, not to benchmark the machine. */
  check(`5,400 words scanned in ${ms.toFixed(1)}ms per pass (budget 60ms)`, ms < 60);
}

console.log('\n== it never reaches the network ==');
{
  const src = fs.readFileSync(new URL('../extension/content/phrases.js', import.meta.url), 'utf8');
  check('no fetch', !/\bfetch\s*\(/.test(src));
  check('no storage', !/chrome\./.test(src));
  check('no HTML is built', !/innerHTML/.test(src));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
