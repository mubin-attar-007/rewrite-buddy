/* Tests for dictionary-backed spell checking.
 *
 * checker.test.mjs deliberately runs with no word list loaded, which proves
 * the fallback path. This suite loads the real generated list and holds it to
 * the same bar the rest of the checker is held to: PRECISION. A wrong
 * underline is worse than a missed one, so section 4 -- the things that must
 * never be flagged -- is the one that matters.
 */
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { WORDS, WORD_COUNT } from '../extension/background/dictionary.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const dom = new JSDOM('<!DOCTYPE html><body>', { runScripts: 'outside-only' });
dom.window.eval(read('../extension/content/rules.js'));
dom.window.eval(read('../extension/content/phrases.js'));
dom.window.eval(read('../extension/content/checker.js'));
const engine = dom.window.__rbChecker;
const { check, isKnown, suggest, edits1, SPELLING } = engine;

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
};
/** The words this text gets underlined as misspelled. */
const misspelled = (text) => check(text).filter((i) => i.type === 'spelling').map((i) => i.text);
const names = (list) => list.join(' ');

console.log('\n1. before the word list arrives');
ok('reports no dictionary', engine.hasDictionary() === false);
ok('the typo table still works', misspelled('teh cat').includes('teh'));
ok('an unknown word is left alone', misspelled('cloes call').length === 0,
   names(misspelled('cloes call')));
ok('isKnown claims nothing it cannot know', isKnown('qqzzqq') === true);
ok('suggest offers nothing', suggest('cloes').length === 0);

console.log('\n2. loading the word list');
const loadStart = Date.now();
const loaded = engine.loadDictionary(WORDS);
const loadMs = Date.now() - loadStart;
ok(`decodes all ${WORD_COUNT} words (${loadMs}ms)`, loaded === WORD_COUNT, String(loaded));
ok('now reports a dictionary', engine.hasDictionary() === true);
ok('built in under a second, once per frame', loadMs < 1000, `${loadMs}ms`);
ok('ignores rubbish instead of throwing', engine.loadDictionary('') === 0);
ok('a bad payload leaves the real list in place', engine.hasDictionary() === true);
engine.loadDictionary(WORDS);

console.log('\n3. the list knows English');
for (const [label, list] of [
  ['everyday', 'the quick brown fox jumps over lazy dog because although enough'],
  ['inflections', 'durations fallbacks positivity jitters running hoped cities activities'],
  ['British', 'colour favourite centre realise organisation defence jewellery cheque tyre kerb paediatric aeroplane manoeuvre'],
  ['modern', 'dataset checkbox onboarding webhook config dropdown frontend namespace timezone tooltip plugin url wifi emoji podcast workflow'],
]) {
  const words = list.split(' ');
  const missing = words.filter((w) => !isKnown(w));
  ok(`${label}: all ${words.length} known`, missing.length === 0, names(missing));
}

console.log('\n4. the list does NOT know typos');
{
  const typos = ('cloes wahts daeal brownei quik sucessful performence buisness '
    + 'acommodate mispell paralell neccesary enviroment helpfull writting '
    + 'recieved seperate definately occuring thier freind wierd').split(' ');
  const wrong = typos.filter((w) => isKnown(w));
  ok(`all ${typos.length} stay unknown`, wrong.length === 0, names(wrong));
}
{
  /* Every entry in the typo table must still be caught. Eight of its keys are
   * real English words the table corrects anyway on purpose ("defiantly" for
   * "definitely", "wont" for "won't"); those are flagged by the table itself,
   * not by the word list, so they are expected to be known here. */
  const keys = Object.keys(SPELLING).filter((k) => /^[a-z]+$/.test(k));
  const realWords = new Set(['defiantly', 'calender', 'publically', 'wether',
                             'cant', 'wont', 'lets', 'whats']);
  const leaked = keys.filter((k) => isKnown(k) && !realWords.has(k));
  ok(`${keys.length} typo-table keys, none wrongly in the word list`,
     leaked.length === 0, names(leaked));
  const stillCaught = [...realWords].filter((w) => !misspelled(`i ${w} go`).includes(w)
                                                && !check(`i ${w} go`).some((i) => i.text === w));
  ok('the real-word entries are still caught by the table',
     stillCaught.length === 0, names(stillCaught));
}

console.log('\n5. what it flags');
{
  const text = 'teh quick brownie isnt the cloes call wahts the daeal';
  const got = check(text).map((i) => i.text);
  for (const word of ['teh', 'isnt', 'cloes', 'wahts', 'daeal']) {
    ok(`flags "${word}"`, got.includes(word), names(got));
  }
  ok('does not flag the real word "brownie"', !got.includes('brownie'));
  ok('exactly five problems, not more', check(text).length === 5, String(check(text).length));
}
ok('an unknown word with no suggestion is still reported',
   misspelled('this zzxqw thing').includes('zzxqw'));
ok('says plainly when it has no suggestion',
   check('this zzxqw thing').some((i) => /not in the dictionary/.test(i.message)));

console.log('\n6. days and months, which a dictionary does not hold');
{
  const fixFor = (text, word) =>
    (check(text).find((i) => i.text === word)?.replacements || [])[0];
  for (const [word, want] of [
    ['tuesday', 'Tuesday'], ['monday', 'Monday'], ['sunday', 'Sunday'],
    ['january', 'January'], ['february', 'February'], ['december', 'December'],
  ]) {
    ok(`"${word}" is offered "${want}" rather than nothing`,
       fixFor(`see you on ${word} then`, word) === want,
       String(fixFor(`see you on ${word} then`, word)));
  }
  ok('and it says why, not "not in the dictionary"',
     check('see you on tuesday then').some((i) => /Needs a capital/.test(i.message)));
  /* The months that are also ordinary words are in the word list already, so
   * they never reach that check -- which is the point. */
  for (const text of ['we march at dawn', 'it may rain in august',
                      'i was born in november', 'a may wedding']) {
    const wrong = check(text).filter((i) => /Needs a capital/.test(i.message));
    ok(`"${text}" is left alone`, wrong.length === 0,
       names(wrong.map((i) => i.text)));
  }
}

console.log('\n7. what it must NOT flag (precision)');
const mustNotFlag = [
  ['a name', 'Dana will call Rajesh tomorrow.', ['Dana', 'Rajesh']],
  ['a company', 'We moved to Figma and Linear.', ['Figma', 'Linear']],
  ['a capitalised unknown word', 'Ask Zyxwv about it.', ['Zyxwv']],
  ['an acronym', 'The NASA and ESA teams met.', ['NASA', 'ESA']],
  ['an all-caps word', 'This is URGENT and IMPORTANT.', ['URGENT', 'IMPORTANT']],
  ['camelCase', 'Call getUserName on the object.', ['getUserName']],
  ['snake_case', 'Set max_retry_count to three.', ['max_retry_count', 'retry']],
  ['a word with a digit', 'Upgrade to h264 and covid19 rules.', ['h264', 'covid19']],
  ['a dotted identifier', 'Open config.yaml and read it.', ['yaml']],
  ['a path', 'It lives in src/zzqq/main and nowhere else.', ['zzqq']],
  ['a url', 'See https://example.com/zzqq/teh for more.', ['zzqq', 'teh']],
  ['an email', 'Write to zzqq@example.com about it.', ['zzqq']],
  ['a handle', 'Ask @zzqqperson or #zzqqtag about it.', ['zzqqperson', 'zzqqtag']],
  ['code in backticks', 'Run `zzqq --teh` to start it.', ['zzqq', 'teh']],
  ['an accented word', 'We met at the café with a naïve plan.', ['café', 'caf', 'naïve']],
  ['another script', 'The sign read Привет and 日本語 there.', ['Привет']],
  ['a stretched word', 'that was sooooo good and ahhhh nice', ['sooooo', 'ahhhh']],
  ['a two-letter word', 'go to ok ux qa now', ['ux', 'qa']],
  ['a hyphenated compound', 'It is a well-known best-practice thing.', ['well', 'known', 'practice']],
  ['a possessive', "That is the workflow's owner and Dana's plan.", ['workflow', 'Dana']],
  ['a contraction', "They can't and won't, so you're on your own.", ["can't", "won't", "you're"]],
  ['a plural possessive', "The owners' meeting ran long.", ['owners']],
];
for (const [label, text, words] of mustNotFlag) {
  const got = misspelled(text);
  const hit = words.filter((w) => got.includes(w));
  ok(`${label}: ${JSON.stringify(text.slice(0, 44))}`, hit.length === 0,
     `flagged ${names(hit)} (all: ${names(got)})`);
}
ok('the personal dictionary silences a word',
   !check('my zzxqw is fine', { dictionary: ['zzxqw'] }).some((i) => i.text === 'zzxqw'));
ok('turning spelling off silences the whole pass',
   check('cloes daeal zzxqw', { disabledRules: ['spelling'] })
     .every((i) => i.type !== 'spelling'));
// The point of the switch: the word list goes quiet, the rest keeps working.
ok('and leaves the other checks alone',
   check('cloes daeal zzxqw , really', { disabledRules: ['spelling'] })
     .some((i) => i.type === 'style'));

console.log('\n8. suggestions');
const first = (word) => suggest(word)[0];
for (const [typo, want] of [
  ['cloes', 'close'], ['daeal', 'deal'], ['quik', 'quick'], ['adress', 'address'],
  ['mispell', 'misspell'], ['enviroment', 'environment'], ['paralell', 'parallel'],
  ['neccesary', 'necessary'], ['sucessfull', 'successful'], ['acheive', 'achieve'],
  ['helpfull', 'helpful'], ['occassionaly', 'occasionally'], ['performence', 'performance'],
]) {
  ok(`"${typo}" -> "${want}"`, first(typo) === want, String(first(typo)));
}
ok('a known typo outranks a word the corpus happens to hold',
   first('wahts') === "what's", String(first('wahts')));
ok('a direct hit beats a typo-of-a-typo',
   first('seperate') === 'separate', String(first('seperate')));
ok('a rare word does not outrank a common one',
   suggest('daeal').indexOf('deal') === 0, names(suggest('daeal')));
ok('at most three suggestions', suggest('cloes').length <= 3);
ok('a capitalised typo is left to the typo table, which keeps its case',
   check('Teh door')[0]?.replacements?.[0] === 'The',
   String(check('Teh door')[0]?.replacements?.[0]));
ok('and a capitalised unknown word is not flagged at all',
   !misspelled('Cloes the door').includes('Cloes'));
ok('no suggestion is ever the word itself', !suggest('cloes').includes('cloes'));
ok('edits1 is symmetric for a transposition', edits1('ab').has('ba'));
ok('edits1 covers a deletion', edits1('abc').has('ab'));
ok('edits1 covers an insertion', edits1('ab').has('axb'));
ok('edits1 covers a replacement', edits1('ab').has('xb'));

console.log('\n9. text that is not English');
{
  const french = 'Je voudrais vous remercier pour votre message et pour tout '
    + 'le travail accompli pendant cette periode difficile mais nous devons '
    + 'maintenant avancer ensemble vers une nouvelle etape importante pour '
    + 'notre equipe et nos clients fideles partout dans le monde entier.';
  const got = misspelled(french);
  ok(`a French paragraph is left alone (${got.length} flagged)`, got.length === 0, names(got));
  const typoHeavy = 'teh quick brownie isnt the cloes call wahts the daeal';
  ok('but badly typed English is not', misspelled(typoHeavy).length >= 4);
  ok('a short line with several typos is still checked',
     misspelled('cloes daeal quik').length === 3,
     names(misspelled('cloes daeal quik')));

  /* The gate reads the hit rate of a bounded sample as an estimate for the
     whole text. Taking the FIRST 80 unknown words made that a positional
     prefix rather than a sample of it: a message that opened with a run of
     ordinary typos and then continued in French cleared the gate on the
     strength of its opening. Measured, on the text below: the prefix version
     underlined 320 French words, the stride version underlines none. A stride
     costs exactly the same and estimates the whole population. */
  const prefix = 'teh adn recieve seperate '.repeat(20);   // 80 unknown, all fixable
  const mixed = prefix + (french + ' ').repeat(20);
  const mixedFlags = misspelled(mixed);   // these are the words themselves
  const frenchFlags = mixedFlags.filter((w) => !/^(teh|adn|recieve|seperate)$/.test(w));
  ok(`typos first, French after: no French word is underlined (${mixedFlags.length} flagged)`,
     frenchFlags.length === 0, names(frenchFlags).slice(0, 120));
  ok('and the English typos in it are still corrected',
     mixedFlags.length === 80, String(mixedFlags.length));
}

console.log('\n10. it stays fast enough to run on a keystroke');
{
  const prose = 'The quick brown fox jumps over the lazy dog and then writes '
    + 'a long considered email about the quarterly roadmap. ';
  for (const [label, text, budget] of [
    ['2k of clean prose', prose.repeat(20), 150],
    ['2k of prose with typos', (prose + 'cloes daeal wahts quik. ').repeat(20), 400],
  ]) {
    const started = Date.now();
    check(text);
    const ms = Date.now() - started;
    ok(`${label} in ${ms}ms (budget ${budget}ms)`, ms < budget, `${ms}ms`);
  }
}

console.log('\n11. a field full of words it does not know');
{
  /* The number of unknown words is unbounded, and searching for every one's
   * correction took 1.7 seconds of blocked main thread -- on a 550ms typing
   * debounce, so the tab stopped responding while you typed. The search is
   * capped now and the rest are reported without a suggestion. */
  const rnd = (n) => Array.from({ length: n },
    () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
  for (const [label, text, budget] of [
    ['19k of random 5-letter words', Array.from({ length: 3300 }, () => rnd(5)).join(' ').slice(0, 19000), 300],
    ['19k of random 12-letter words', Array.from({ length: 1540 }, () => rnd(12)).join(' ').slice(0, 19000), 400],
    ['19k of real typos', 'teh cloes wahts daeal quik adress mispell '.repeat(480).slice(0, 19000), 300],
    ['19k of French', 'Je voudrais vous remercier pour votre message accompli pendant cette periode. '.repeat(250).slice(0, 19000), 300],
  ]) {
    const started = Date.now();
    check(text);
    const ms = Date.now() - started;
    ok(`${label} in ${ms}ms (budget ${budget}ms)`, ms < budget, `${ms}ms`);
  }
  /* Capping the search must not cap the checking. Built from typos the
     137-entry table has never heard of, so a suggestion here can only have
     come from the dictionary search -- the earlier version of this used table
     typos, whose fixes arrive whatever the search budget is, and so could not
     have failed for the regression it was named for. */
  const base = ['management', 'recommend', 'environment', 'development',
    'performance', 'requirement', 'implement', 'significant', 'particular',
    'experience', 'available', 'important', 'different', 'following',
    'something', 'together', 'business', 'national', 'remember', 'customer'];
  const made = [];
  for (const word of base) {
    for (let at = 1; at < word.length - 1 && made.length < 220; at += 1) {
      const typo = word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2);
      if (!isKnown(typo) && !SPELLING[typo] && !made.includes(typo)) made.push(typo);
    }
  }
  ok(`built ${made.length} typos the table does not know`, made.length > 120,
     String(made.length));
  const found = check(made.join(' ')).filter((i) => i.type === 'spelling');
  ok(`every one is still reported (${found.length} of ${made.length})`,
     found.length === made.length, `${found.length} of ${made.length}`);
  const withFix = found.filter((i) => i.replacements.length);
  ok(`about eighty carry a suggestion, not all of them (${withFix.length})`,
     withFix.length > 40 && withFix.length <= 80, String(withFix.length));
  /* The stride is the point: the ones that were searched are spread through
     the text rather than clustered at the front, so the gate above measures
     the whole document. */
  const half = Math.floor(found.length / 2);
  ok('and they are spread across the text, not just the start',
     withFix.some((i) => found.indexOf(i) >= half),
     `last searched at ${found.indexOf(withFix[withFix.length - 1])} of ${found.length}`);
}

console.log('\n12. surviving the trip from the worker to a frame');
{
  /* chrome.runtime.sendMessage serialises the reply, so the word list makes a
   * round trip through JSON on its way to each frame. This cannot be driven
   * for real here -- Chrome refuses to load an unpacked extension under
   * automation -- so what is checked is the part that would break if it were
   * going to: that a payload this size survives the encoding intact, and
   * quickly enough not to be felt. */
  const started = Date.now();
  const delivered = JSON.parse(JSON.stringify({ ok: true, words: WORDS })).words;
  const ms = Date.now() - started;
  ok(`a ${(WORDS.length / 1048576).toFixed(2)}MB payload survives JSON intact`,
     delivered === WORDS);
  ok(`serialised and parsed in ${ms}ms`, ms < 500, `${ms}ms`);
  const fresh = new JSDOM('<!DOCTYPE html><body>', { runScripts: 'outside-only' });
  fresh.window.eval(read('../extension/content/rules.js'));
  fresh.window.eval(read('../extension/content/phrases.js'));
  fresh.window.eval(read('../extension/content/checker.js'));
  ok('and the far end decodes every word of it',
     fresh.window.__rbChecker.loadDictionary(delivered) === WORD_COUNT);
  /* A half-delivered list is the dangerous case: every word missing from it
   * becomes an underline under a correctly spelled word. So the count travels
   * with the list and is checked. */
  ok('a truncated payload is refused rather than half-loaded',
     fresh.window.__rbChecker.loadDictionary(WORDS.slice(0, 50000), WORD_COUNT) === 0);
  /* isKnown answers true when there is no list at all, so asking about a real
   * word would pass either way. Asking about one that is NOT a word is what
   * proves a complete list is still installed. */
  ok('and refusing it leaves the list that was already there',
     fresh.window.__rbChecker.isKnown('zzqqx') === false
     && fresh.window.__rbChecker.hasDictionary() === true);
  ok('a complete payload with its count is accepted',
     fresh.window.__rbChecker.loadDictionary(WORDS, WORD_COUNT) === WORD_COUNT);
}

console.log('\n13. the generated file itself');
{
  const tokens = WORDS.split(' ');
  ok(`${tokens.length} tokens, one per word`, tokens.length === WORD_COUNT);
  ok('every token is well formed', tokens.every((t) => /^[0-9a-z][0-9a-z][a-z]+$/.test(t)));
  ok('the string needs no escaping in JS source', !/['\\\n]/.test(WORDS));
  const src = read('../extension/background/dictionary.js');
  ok('the file says it is generated', /GENERATED/.test(src));
  ok('the file points at its generator', /tools\/build_dictionary\.py/.test(src));
  ok('attribution is pointed at', /NOTICE/.test(src));
  const hasNotice = fs.existsSync(new URL('../NOTICE', import.meta.url));
  ok('a NOTICE file exists', hasNotice);
  const notice = hasNotice ? read('../NOTICE') : '';
  for (const who of ['SCOWL', 'Atkinson', 'Norvig', 'Massey', 'Sikelianos']) {
    ok(`NOTICE credits ${who}`, notice.includes(who));
  }
}

console.log('\nNames people type in lower case');
/* The word list is a list of English WORDS, built from SCOWL, and has never
 * heard of YouTube. Typed the way everybody types it -- no capital -- it
 * reached the spell checker, failed, and came back suggesting "couture". */
for (const word of ['youtube', 'gmail', 'github', 'whatsapp', 'iphone',
                    'tiktok', 'linkedin', 'netflix', 'paypal', 'android',
                    'chatgpt', 'instagram', 'dropbox', 'notion', 'figma']) {
  ok(`${word} is not a misspelling`,
     misspelled(`i use ${word} every day`).length === 0,
     names(misspelled(`i use ${word} every day`)));
}
ok('and none of them is offered a replacement',
   check('i open youtube and gmail on my iphone')
     .every((i) => i.type !== 'spelling'));
ok('a real typo beside a brand name is still caught',
   misspelled('i open youtube and recieve mail').includes('recieve'));

console.log('\nWords that carry an apostrophe where English never does');
/* French and Italian elide onto the next word, which produces a token of
 * letters and an apostrophe -- exactly the shape of an English contraction.
 * One quoted phrase would otherwise collect an underline per word. */
for (const word of ["l'optimisme", "d'accord", "dell'arte", "c'est"]) {
  ok(`${word} is left alone`, misspelled(`he wrote ${word} there`).length === 0,
     names(misspelled(`he wrote ${word} there`)));
}
ok("but o'clock and y'all are still ordinary English",
   isKnown("o'clock") || misspelled('at five o\'clock').length === 0);
ok('and a genuine contraction still works',
   misspelled("i don't know what they're doing").length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
