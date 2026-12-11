/* Tone detection tests.
 *
 * A tone label is an opinion presented as a measurement, so the things worth
 * testing are not "does it say Friendly about friendly text" alone. They are:
 * does it refuse to guess from too little text, does it ever contradict itself,
 * is it stable when the same text gets longer, and does it stay quiet about
 * prose that has no particular tone. A detector that labels everything is as
 * useless as one that labels nothing.
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

const win = {};
for (const f of ['rules.js', 'metrics.js', 'tone.js']) {
  const src = fs.readFileSync(new URL(`../extension/content/${f}`, import.meta.url), 'utf8');
  new Function('window', src)(win);
}
const T = win.__rbTone;
const ids = (r) => r.labels.map((l) => l.id);

const SAMPLES = {
  formal:
    'Pursuant to our correspondence of 14 March, I should like to confirm that the '
    + 'committee has reviewed the proposal. The documentation shall be circulated in due '
    + 'course. Furthermore, the findings were considered at length and the recommendations '
    + 'were subsequently approved by the board.',
  casual:
    "Hey! Thanks so much for sending that over, really appreciate it. I had a quick look "
    + "and honestly it's awesome - super clear and the examples are great. Let me know if "
    + 'you want me to take another pass, happy to help anytime!',
  tentative:
    "I think maybe we could possibly look at this again? I'm not sure but it seems like the "
    + 'numbers might be slightly off, perhaps. I could be wrong but I was wondering if that '
    + 'makes sense to you at all, more or less.',
  confident:
    'We will ship on Friday. The migration is complete and the tests pass. I need two '
    + 'reviewers by Thursday. Clearly the remaining work is documentation, so I have '
    + 'assigned it to the team and we must finish it this week.',
  urgent:
    'This is urgent. The deployment failed again and the database is blocked, which is '
    + 'critical. We have an overdue deadline and the errors are still unfixed. Please '
    + 'escalate immediately because this is a blocker for the whole release.',
  neutral:
    'The report covers the third quarter. It lists the regional figures and the headcount '
    + 'for each office. A second section describes the changes to the reporting structure '
    + 'that took effect in October of that year.',
  roundabout:
    'In order to facilitate the process, it was determined by the committee that the '
    + 'documents in question, which had previously been submitted for review by the '
    + 'relevant parties at an earlier point in time, would be reconsidered due to the fact '
    + 'that the original assessment was performed in a manner that has since been '
    + 'superseded by subsequent guidance issued for that purpose.',
};

console.log('\n== it refuses to guess from too little text ==');
{
  const r = T.detect('Too short to judge properly.');
  check('a short line is not given a tone', r.ready === false);
  check('no labels are invented', r.labels.length === 0);
  check('it says how many more words it needs', r.need > 0 && r.need < T.MIN_WORDS,
    String(r.need));
  check('describe() tells the user what to do',
    /more word/.test(T.describe(r)), T.describe(r));
  check('the countdown is exact',
    T.detect('one two three').need === T.MIN_WORDS - 3,
    String(T.detect('one two three').need));
  check('empty text does not throw', T.detect('').ready === false);
  check('null does not throw', T.detect(null).ready === false);
}
{
  const words = Array.from({ length: T.MIN_WORDS }, (_, i) => `word${i}`).join(' ');
  check('exactly MIN_WORDS is enough', T.detect(words).ready === true);
}

console.log('\n== representative text gets the right read ==');
check('a formal memo reads Formal', ids(T.detect(SAMPLES.formal)).includes('formal'),
  ids(T.detect(SAMPLES.formal)).join(','));
check('a chatty note reads Casual', ids(T.detect(SAMPLES.casual)).includes('casual'),
  ids(T.detect(SAMPLES.casual)).join(','));
check('a chatty note also reads Friendly', ids(T.detect(SAMPLES.casual)).includes('friendly'));
check('hedged text reads Tentative', ids(T.detect(SAMPLES.tentative)).includes('tentative'),
  ids(T.detect(SAMPLES.tentative)).join(','));
check('assertive text reads Confident', ids(T.detect(SAMPLES.confident)).includes('confident'),
  ids(T.detect(SAMPLES.confident)).join(','));
check('a deadline email reads Urgent', ids(T.detect(SAMPLES.urgent)).includes('urgent'),
  ids(T.detect(SAMPLES.urgent)).join(','));
check('bad news reads Concerned', ids(T.detect(SAMPLES.urgent)).includes('concerned'));
check('circuitous prose reads Roundabout',
  ids(T.detect(SAMPLES.roundabout)).includes('roundabout'),
  ids(T.detect(SAMPLES.roundabout)).join(','));

console.log('\n== it stays quiet about prose with no particular tone ==');
{
  const r = T.detect(SAMPLES.neutral);
  check('plain reporting gets the Neutral label', ids(r).join(',') === 'neutral',
    ids(r).join(','));
  check('Neutral is a single label, never one of several', r.labels.length === 1);
  check('and every dimension sits near zero',
    Object.values(r.dimensions).every((v) => Math.abs(v) < 0.35),
    JSON.stringify(r.dimensions));
}

console.log('\n== it never contradicts itself ==');
for (const [name, text] of Object.entries(SAMPLES)) {
  const got = new Set(ids(T.detect(text)));
  for (const [a, b] of T.EXCLUSIVE) {
    check(`${name}: not both ${a} and ${b}`, !(got.has(a) && got.has(b)));
  }
}
{
  /* Text built to pull both ways at once is where a naive detector reports
     "Formal" and "Casual" together and loses all credibility. */
  const conflicted = 'Furthermore, pursuant to the aforementioned, I reckon this is kinda '
    + "gonna be awesome, therefore we shall totally proceed. Nevertheless yeah it's "
    + 'consequently super cool and notwithstanding that, moreover.';
  const got = new Set(ids(T.detect(conflicted)));
  check('deliberately mixed register picks one side',
    !(got.has('formal') && got.has('casual')), [...got].join(','));
}

console.log('\n== at most three labels ==');
for (const [name, text] of Object.entries(SAMPLES)) {
  const n = T.detect(text).labels.length;
  check(`${name}: ${n} label(s), within the cap of ${T.MAX_LABELS}`, n <= T.MAX_LABELS);
}

console.log('\n== length does not change the verdict ==');
{
  /* Rates are per hundred words, so the same prose repeated must read the same.
     If it does not, some signal is being counted absolutely and will make long
     documents drift toward whichever label accumulates fastest. */
  for (const [name, text] of Object.entries(SAMPLES)) {
    const once = ids(T.detect(text)).join(',');
    const thrice = ids(T.detect(`${text} ${text} ${text}`)).join(',');
    check(`${name}: tripling the text keeps the same labels`, once === thrice,
      `${once}  vs  ${thrice}`);
  }
}

console.log('\n== labels are presentable ==');
{
  for (const l of [...T.LABELS, T.NEUTRAL]) {
    check(`${l.id} has a human label`, typeof l.label === 'string' && /^[A-Z]/.test(l.label));
    check(`${l.id} has an emoji`, typeof l.emoji === 'string' && l.emoji.length > 0
      && [...l.emoji].some((c) => c.codePointAt(0) > 0x2000));
  }
  const all = T.LABELS.map((l) => l.id);
  check('label ids are unique', new Set(all).size === all.length);
  check('every exclusive pair names real labels',
    T.EXCLUSIVE.flat().every((id) => all.includes(id)),
    T.EXCLUSIVE.flat().filter((id) => !all.includes(id)).join(','));
  check('strength is always a usable 0..1',
    Object.values(SAMPLES).every((t) => T.detect(t).labels
      .every((l) => l.strength >= 0 && l.strength <= 1)));
}

console.log('\n== lexicon hygiene ==');
{
  const S = T.SETS;
  const overlap = (a, b) => [...S[a]].filter((w) => S[b].has(w));
  /* A word in two opposing lists cancels itself out in a way nobody reading the
     table would predict. These three pairs are the ones that actually conflict. */
  check('no word is both positive and negative',
    overlap('positive', 'negative').length === 0, overlap('positive', 'negative').join(','));
  check('no word is both confident and tentative',
    overlap('confident', 'tentative').length === 0, overlap('confident', 'tentative').join(','));
  check('no word is both formal and casual',
    overlap('formal', 'casual').length === 0, overlap('formal', 'casual').join(','));

  /* Regression guards for real false positives found while building this. */
  check('"not" is not treated as negative sentiment', !S.negative.has('not'));
  check('"no" is not treated as negative sentiment', !S.negative.has('no'));
  check('"never" is not in both confident and negative',
    !(S.confident.has('never') && S.negative.has('never')));
  check('"confirm" is not treated as positive sentiment', !S.positive.has('confirm'));
  check('"approved" is not treated as positive sentiment', !S.positive.has('approved'));
  check('"now" is not treated as urgent', !S.urgent.has('now'));
  check('"today" is not treated as urgent', !S.urgent.has('today'));
  check('"sincerely" is not treated as a greeting', !S.greeting.has('sincerely'));

  for (const key of Object.keys(S)) {
    check(`${key} list is all lower case`,
      [...S[key]].every((w) => w === w.toLowerCase()),
      [...S[key]].filter((w) => w !== w.toLowerCase()).join(','));
  }
}

console.log('\n== a status update is not "Optimistic" ==');
{
  /* The exact false positive the lexicon fix was for: ordinary process
     vocabulary reading as praise. */
  const status = 'The migration is confirmed and the deployment is ready. The tests pass '
    + 'and the change was approved yesterday. Documentation works as expected. The next '
    + 'step is the staging rollout on Tuesday morning as planned.';
  check('process vocabulary does not read as praise',
    !ids(T.detect(status)).includes('optimistic'), ids(T.detect(status)).join(','));
}

console.log('\n== goal mismatches ==');
{
  const casual = T.detect(SAMPLES.casual, { goals: { formality: 'formal' } });
  check('casual text against a formal goal is flagged',
    casual.mismatches.some((m) => m.dimension === 'formality'),
    JSON.stringify(casual.mismatches));
  check('the message says which way it is wrong',
    /more casually/.test(casual.mismatches.find((m) => m.dimension === 'formality').message));

  const stillFormal = T.detect(SAMPLES.formal, { goals: { formality: 'formal' } });
  check('formal text against a formal goal is not flagged',
    !stillFormal.mismatches.some((m) => m.dimension === 'formality'),
    JSON.stringify(stillFormal.mismatches));

  const noGoals = T.detect(SAMPLES.casual);
  check('with no goals there is nothing to mismatch', noGoals.mismatches.length === 0);

  const neutralGoal = T.detect(SAMPLES.casual, { goals: { formality: 'neutral' } });
  check('a neutral goal makes no demands', neutralGoal.mismatches.length === 0,
    JSON.stringify(neutralGoal.mismatches));

  /* Falling short is not the same as pointing the other way. Neutral prose
     under a formal goal should not be nagged -- only casual prose should. */
  const plainUnderFormal = T.detect(SAMPLES.neutral, { goals: { formality: 'formal' } });
  check('neutral prose under a formal goal is left alone',
    plainUnderFormal.mismatches.length === 0,
    JSON.stringify(plainUnderFormal.mismatches));

  check('every mismatch carries a message',
    [SAMPLES.casual, SAMPLES.tentative, SAMPLES.formal, SAMPLES.roundabout]
      .flatMap((t) => T.detect(t, {
        goals: { formality: 'formal', domain: 'email', intent: 'convince' },
      }).mismatches)
      .every((m) => typeof m.message === 'string' && m.message.length > 10));

  const tentativeConvince = T.detect(SAMPLES.tentative, { goals: { intent: 'convince' } });
  check('hedged text against a persuasive goal is flagged',
    tentativeConvince.mismatches.some((m) => m.dimension === 'confidence'),
    JSON.stringify(tentativeConvince.mismatches));
}
{
  /* Every target a goal can set must have a message for both directions, or a
     real mismatch is detected and then silently dropped. */
  const dims = new Set();
  for (const table of Object.values(T.GOAL_TARGETS)) {
    for (const target of Object.values(table)) {
      for (const d of Object.keys(target)) dims.add(d);
    }
  }
  for (const d of dims) {
    check(`a goal targeting ${d} has wording for both directions`,
      !!T.MISMATCH[d]?.low && !!T.MISMATCH[d]?.high, JSON.stringify(T.MISMATCH[d]));
  }
  check('every targeted dimension is one the detector measures',
    [...dims].every((d) => T.DIMENSIONS.includes(d)),
    [...dims].filter((d) => !T.DIMENSIONS.includes(d)).join(','));
}

console.log('\n== signals are inspectable ==');
{
  const s = T.signals("Hey! I don't think we're gonna make it. URGENT: please help?");
  // Two: `don't` and `we're`. `gonna` is casual but carries no apostrophe, so
  // the casual-word list catches it and the contraction counter does not.
  check('contractions are counted', s.contractions === 2, String(s.contractions));
  check('an apostrophe-less casual word is not a contraction',
    T.signals('gonna wanna gotta').contractions === 0);
  check('exclamations are counted', s.exclamations === 1, String(s.exclamations));
  check('questions are counted', s.questions === 1, String(s.questions));
  check('shouting is counted', s.shouting === 1, String(s.shouting));
  check('second person is counted', s.secondPerson === 0, String(s.secondPerson));
  check('first person plural is counted', s.firstPersonPlural === 1, String(s.firstPersonPlural));
  check('a two-letter capital is not shouting', T.signals('The UK and US agreed').shouting === 0);
  check('a three-letter capital is', T.signals('The NHS agreed').shouting === 1);
  check('curly apostrophes count as contractions',
    T.signals('I don’t know, it’s fine').contractions === 2,
    String(T.signals('I don’t know, it’s fine').contractions));
  check('tentative phrases are counted',
    T.signals('I think, in my opinion, sort of').tentativePhrases >= 3,
    String(T.signals('I think, in my opinion, sort of').tentativePhrases));
}

console.log('\n== dimensions stay in range ==');
{
  const brutal = ['!'.repeat(200), 'URGENT '.repeat(50), 'maybe '.repeat(80),
    'please thanks lovely '.repeat(40), SAMPLES.formal + SAMPLES.casual].join(' ');
  const d = T.detect(brutal).dimensions;
  check('no dimension escapes -1..1',
    Object.values(d).every((v) => v >= -1 && v <= 1), JSON.stringify(d));
  check('saturate() never exceeds 1',
    [0, 1, 10, 1e6].every((v) => T.saturate(v, 3) >= 0 && T.saturate(v, 3) < 1));
  check('saturate(0) is 0', T.saturate(0, 3) === 0);
  check('saturate() is monotonic', T.saturate(1, 3) < T.saturate(2, 3));
  check('rate() handles an empty document', T.rate(5, 0) === 0);
}

console.log('\n== it never reaches the network ==');
{
  const src = fs.readFileSync(new URL('../extension/content/tone.js', import.meta.url), 'utf8');
  check('no fetch', !/\bfetch\s*\(/.test(src));
  check('no XMLHttpRequest', !/XMLHttpRequest/.test(src));
  check('no sendMessage', !/sendMessage/.test(src));
  check('no storage access', !/chrome\.storage/.test(src));
  check('no HTML is built', !/innerHTML|insertAdjacentHTML/.test(src));
  check('the API key is never mentioned', !/apiKey/.test(src));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
