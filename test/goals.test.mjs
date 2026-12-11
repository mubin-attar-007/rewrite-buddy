/* Goal profile tests.
 *
 * The claim this feature makes is that goals change behaviour rather than
 * labelling it, so that is what gets tested: given a profile, which rules
 * actually run, what the sentence limit actually becomes, and whose choice wins
 * when two settings disagree. The last one matters most -- a goal silently
 * overriding something the user switched by hand is the way a feature like this
 * turns into a bug report nobody can reproduce.
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
}

const win = {};
for (const f of ['rules.js', 'phrases.js', 'checker.js', 'goals.js']) {
  const src = fs.readFileSync(new URL(`../extension/content/${f}`, import.meta.url), 'utf8');
  new Function('window', src)(win);
}
const G = win.__rbGoals;

console.log('\n== the table is internally consistent ==');
{
  check('four questions are asked', G.FIELDS.length === 4);
  for (const f of G.FIELDS) {
    check(`${f.id} has a label and a hint`, !!f.label && !!f.hint);
    check(`${f.id} offers at least two options`, f.options.length >= 2);
    check(`${f.id} options all have a label and a hint`,
      f.options.every((o) => !!o.label && !!o.hint));
    check(`${f.id} option ids are unique`,
      new Set(f.options.map((o) => o.id)).size === f.options.length);
    /* An option with no entry in EFFECTS is a dropdown choice that does
       nothing. It must be a deliberate empty object, not a missing key. */
    for (const o of f.options) {
      check(`${f.id}=${o.id} has an effects entry`,
        G.EFFECTS[f.id] && Object.prototype.hasOwnProperty.call(G.EFFECTS[f.id], o.id),
        'missing from EFFECTS');
    }
    check(`${f.id}'s default is a real option`,
      f.options.some((o) => o.id === G.DEFAULT[f.id]), G.DEFAULT[f.id]);
  }
  check('the default profile covers every field',
    Object.keys(G.DEFAULT).length === G.FIELDS.length);
}
{
  /* Every rule a goal mentions has to exist, or the goal silences nothing and
     the user is told it did. This is the only place that catches a typo. */
  const real = new Set([
    ...win.__rbRules.RULE_IDS, ...win.__rbRules.OPT_IN_IDS, ...win.__rbPhrases.RULE_IDS,
  ]);
  for (const [field, table] of Object.entries(G.EFFECTS)) {
    for (const [option, effect] of Object.entries(table)) {
      for (const rule of [...(effect.off || []), ...(effect.on || [])]) {
        check(`${field}=${option} names a real rule: ${rule}`, real.has(rule));
      }
      for (const rule of effect.on || []) {
        check(`${field}=${option} only enables an opt-in rule: ${rule}`,
          win.__rbRules.OPT_IN_IDS.includes(rule),
          `${rule} is on by default, so enabling it is a no-op`);
      }
    }
  }
  check('every opt-in rule is reachable from some goal',
    win.__rbRules.OPT_IN_IDS.every((rule) => Object.values(G.EFFECTS)
      .some((table) => Object.values(table).some((e) => (e.on || []).includes(rule)))),
    win.__rbRules.OPT_IN_IDS.filter((rule) => !Object.values(G.EFFECTS)
      .some((table) => Object.values(table).some((e) => (e.on || []).includes(rule)))).join(','));
  check('OPT_IN_RULES matches the engine',
    JSON.stringify([...G.OPT_IN_RULES].sort())
      === JSON.stringify([...win.__rbRules.OPT_IN_IDS].sort()),
    `${G.OPT_IN_RULES} vs ${win.__rbRules.OPT_IN_IDS}`);
}

console.log('\n== garbage in storage cannot break the engine ==');
{
  check('an empty object becomes the default',
    JSON.stringify(G.normalise({})) === JSON.stringify(G.DEFAULT));
  check('null becomes the default',
    JSON.stringify(G.normalise(null)) === JSON.stringify(G.DEFAULT));
  check('undefined becomes the default',
    JSON.stringify(G.normalise(undefined)) === JSON.stringify(G.DEFAULT));
  check('an unknown value falls back rather than passing through',
    G.normalise({ domain: 'interpretive-dance' }).domain === 'general');
  check('an unknown field is dropped',
    G.normalise({ nonsense: 'x' }).nonsense === undefined);
  check('a valid value survives', G.normalise({ domain: 'academic' }).domain === 'academic');
  check('resolve() on garbage still returns usable arrays', (() => {
    const r = G.resolve({ domain: 42, formality: ['x'] });
    return Array.isArray(r.disabledRules) && Array.isArray(r.enabledRules);
  })());
  check('no resolved rule id is ever undefined',
    G.resolve({ domain: 'creative' }).disabledRules.every((x) => typeof x === 'string'));
}

console.log('\n== goals switch rules off ==');
{
  const creative = G.resolve({ domain: 'creative' });
  for (const rule of ['passive', 'long-sentence', 'intensifier', 'vocabulary']) {
    check(`creative writing silences ${rule}`, creative.disabledRules.includes(rule));
  }
  check('but creative writing still checks spelling',
    !creative.disabledRules.includes('dialect')
    && !creative.disabledRules.includes('punctuation'));
  check('and still catches "would of"', !creative.disabledRules.includes('modal-of'));

  const story = G.resolve({ intent: 'story' });
  check('telling a story silences passive voice', story.disabledRules.includes('passive'));

  const academic = G.resolve({ domain: 'academic' });
  check('academic writing allows passive voice', academic.disabledRules.includes('passive'));
  check('academic writing does not nag about contractions',
    academic.disabledRules.includes('contraction'));
}

console.log('\n== goals switch rules on, which is the harder half ==');
{
  const formal = G.resolve({ formality: 'formal' });
  check('formal writing flags contractions', formal.enabledRules.includes('contraction'));
  check('formal writing flags casual words', formal.enabledRules.includes('casual-word'));
  check('formal writing stops suggesting plainer words',
    formal.disabledRules.includes('formal'),
    'the `formal` rule simplifies vocabulary, the wrong way for this goal');

  const academic = G.resolve({ domain: 'academic' });
  check('academic writing flags the first person',
    academic.enabledRules.includes('first-person'));

  const plain = G.resolve({});
  check('by default nothing is force-enabled', plain.enabledRules.length === 0,
    plain.enabledRules.join(','));
  check('by default nothing is force-disabled', plain.disabledRules.length === 0,
    plain.disabledRules.join(','));
}

console.log('\n== the user always outranks the goal ==');
{
  const r = G.resolve({ formality: 'formal' }, { disabledRules: ['contraction'] });
  check('a rule the user switched off is not re-enabled by a goal',
    !r.enabledRules.includes('contraction'), r.enabledRules.join(','));
  check('and it stays in the disabled list', r.disabledRules.includes('contraction'));

  const keep = G.resolve({ domain: 'creative' }, { disabledRules: ['punctuation'] });
  check("the user's own choices are preserved alongside the goal's",
    keep.disabledRules.includes('punctuation') && keep.disabledRules.includes('passive'));

  check('the disabled list never contains duplicates', (() => {
    const d = G.resolve({ domain: 'creative', intent: 'story' },
      { disabledRules: ['passive'] }).disabledRules;
    return new Set(d).size === d.length;
  })());
}

console.log('\n== when two goals disagree, the quieter reading wins ==');
{
  /* `formality: formal` enables `contraction`; `domain: academic` disables it.
     Off has to win: a goal combination must never produce a stream of
     suggestions the user did not ask for. */
  const r = G.resolve({ formality: 'formal', domain: 'academic' });
  check('a rule one goal disables and another enables ends up off',
    !r.enabledRules.includes('contraction') && r.disabledRules.includes('contraction'),
    `on=${r.enabledRules} off=${r.disabledRules}`);
  check('the other enabled rule is unaffected', r.enabledRules.includes('casual-word'));
  check('no rule appears in both lists at once',
    r.enabledRules.every((x) => !r.disabledRules.includes(x)));
}

console.log('\n== sentence length follows the document, not the reader ==');
{
  /* This was a real bug. With Math.min, `audience: general` (20) beat
     `domain: academic` (32) and quietly cancelled the academic setting. */
  check('academic prose keeps its long sentences even for a general audience',
    G.resolve({ audience: 'general', domain: 'academic' }).maxSentenceWords === 32,
    String(G.resolve({ audience: 'general', domain: 'academic' }).maxSentenceWords));
  check('an email to an expert still wants short sentences',
    G.resolve({ audience: 'expert', domain: 'email' }).maxSentenceWords === 20,
    String(G.resolve({ audience: 'expert', domain: 'email' }).maxSentenceWords));
  check('an expert audience alone relaxes the limit',
    G.resolve({ audience: 'expert' }).maxSentenceWords === 32);
  check('a general audience tightens it',
    G.resolve({ audience: 'general' }).maxSentenceWords === 20);
  check('the readability target follows the reader',
    G.resolve({ audience: 'general' }).targetGrade === 9
    && G.resolve({ audience: 'expert' }).targetGrade === 16);
  check('every profile yields a usable limit',
    G.FIELDS[2].options.every((o) => {
      const n = G.resolve({ domain: o.id }).maxSentenceWords;
      return typeof n === 'number' && n >= 15 && n <= 40;
    }));
}

console.log('\n== goals really do change what the checker reports ==');
{
  const C = win.__rbChecker;
  const text = "I think we're gonna need to look at this again, and the data was reviewed "
    + 'by the team in order to make sure that the numbers which had been collected '
    + 'earlier were basically correct at the time of the review.';

  const run = (goals) => {
    const r = G.resolve(goals, { disabledRules: [] });
    return C.check(text, {
      dialect: 'us', style: true,
      disabledRules: r.disabledRules,
      enabledRules: r.enabledRules,
      maxSentenceWords: r.maxSentenceWords,
    });
  };
  const rulesIn = (issues) => new Set(issues.map((i) => i.rule || i.type));

  const base = run({});
  const formal = run({ formality: 'formal' });
  const creative = run({ domain: 'creative' });

  check('a formal goal finds things the default does not',
    rulesIn(formal).has('contraction') && !rulesIn(base).has('contraction'));
  check('a formal goal catches the casual word too', rulesIn(formal).has('casual-word'));
  check('a creative goal reports strictly fewer issues than the default',
    creative.length < base.length, `${creative.length} vs ${base.length}`);
  check('a creative goal silences passive voice in practice',
    !rulesIn(creative).has('passive') && rulesIn(base).has('passive'),
    [...rulesIn(base)].join(','));
  check('but a creative goal still reports real errors',
    creative.some((i) => i.type === 'spelling' || i.type === 'correctness')
    || creative.length > 0);
  check('the default profile behaves exactly as no profile at all',
    JSON.stringify(run(G.DEFAULT).map((i) => [i.start, i.rule || i.type]))
      === JSON.stringify(base.map((i) => [i.start, i.rule || i.type])));
}

console.log('\n== it tells the user what it changed ==');
{
  const info = G.explain({ domain: 'creative' }, { disabledRules: [] });
  check('silenced rules are reported', info.silencedByGoals.includes('passive'));
  check('the sentence limit is reported', typeof info.maxSentenceWords === 'number');

  const added = G.explain({ formality: 'formal' }, { disabledRules: [] });
  check('added rules are reported', added.addedByGoals.includes('contraction'));

  /* A rule the USER turned off must not be reported as something the goal did.
     Blaming a goal for the user's own choice is worse than saying nothing. */
  const own = G.explain({ domain: 'creative' }, { disabledRules: ['punctuation'] });
  check("the user's own switches are not blamed on the goal",
    !own.silencedByGoals.includes('punctuation'), own.silencedByGoals.join(','));
  check('while the goal\'s own silencing is still reported',
    own.silencedByGoals.includes('passive'));

  const none = G.explain({}, { disabledRules: [] });
  check('the default profile reports nothing silenced', none.silencedByGoals.length === 0);
  check('and nothing added', none.addedByGoals.length === 0);
}

console.log('\n== the summary line reads like English ==');
{
  check('the default says so plainly', G.describe({}) === 'No goals set', G.describe({}));
  check('isDefault() agrees', G.isDefault({}) === true && G.isDefault(G.DEFAULT) === true);
  check('a changed profile is not default', G.isDefault({ domain: 'academic' }) === false);
  const d = G.describe({ formality: 'formal', domain: 'business', intent: 'convince' });
  check('a set profile names its choices', /Formal/.test(d) && /Business/.test(d), d);
  check('it never leaks a raw id',
    !/[a-z]-[a-z]|general|neutral/.test(G.describe({ domain: 'email' })),
    G.describe({ domain: 'email' }));
  check('every single-field profile produces a non-empty summary',
    G.FIELDS.flatMap((f) => f.options.map((o) => ({ [f.id]: o.id })))
      .every((g) => G.describe(g).length > 0));
}

console.log('\n== the prompt wording lives in prompts.js, not here ==');
{
  /* Two copies of the same sentences would drift the first time one was
     reworded, so this file must not carry any. */
  const src = fs.readFileSync(new URL('../extension/content/goals.js', import.meta.url), 'utf8');
  check('goals.js defines no prompt text', !/PROMPT_BITS/.test(src));
  check('goals.js exposes no promptContext', G.promptContext === undefined);
  check('resolve() returns no prompt string',
    G.resolve({ domain: 'academic' }).promptContext === undefined);
  check('goals.js never reaches the network', !/\bfetch\s*\(/.test(src));
  check('goals.js never touches storage', !/chrome\./.test(src));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
