/* Phrase-level corrections: the errors a spell checker cannot see.
 *
 * Every word in "for all intensive purposes" is spelled correctly. So is every
 * word in "would of", "mute point" and "ATM machine". A dictionary check and a
 * single-word rule engine both sail straight past them, which is why this file
 * exists as its own layer.
 *
 * The categories here were chosen after reading how Harper (writewithharper.com,
 * Apache-2.0) organises its rule set -- eggcorns, closed compounds, hyphenation,
 * preposition collocations, redundancy and number suffixes are all classes it
 * ships and this project had no answer to. The data below is written from
 * scratch; what was borrowed is the taxonomy, which is the genuinely useful part.
 *
 * ONE RULE GOVERNS EVERY ENTRY: no suggestion may need to know a word's part of
 * speech. Harper has a POS tagger and can safely flag "built in" because it can
 * see whether `built` is a participle. This cannot, so "built in" is absent --
 * "built in 1994" must never be corrected to "built-in 1994". Anything needing
 * that judgement is left out and listed in the README's known limits instead.
 * Being quiet about a real error is a far smaller failure than being confidently
 * wrong about correct prose.
 *
 * Exposed as window.__rbPhrases.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbPhrases) return;
  const CAT = {
    CORRECTNESS: 'correctness',
    CLARITY: 'clarity',
  };

  /* ------------------------------- eggcorns -------------------------------- */
  /* Misheard idioms. Each one is a real phrase people write, and the correction
   * is not a matter of taste. */
  const EGGCORNS = {
    'wreck havoc': 'wreak havoc',
    'wrecking havoc': 'wreaking havoc',
    'mute point': 'moot point',
    'one in the same': 'one and the same',
    'just desserts': 'just deserts',
    'for all intensive purposes': 'for all intents and purposes',
    'for all intents and purpose': 'for all intents and purposes',
    'could care less': "couldn't care less",
    'suppose to': 'supposed to',
    'use to be': 'used to be',
    'tow the line': 'toe the line',
    'baited breath': 'bated breath',
    'nip it in the butt': 'nip it in the bud',
    'deep seeded': 'deep-seated',
    'another words': 'in other words',
    'on accident': 'by accident',
    'supposably': 'supposedly',
    'irregardless': 'regardless',
    'statue of limitations': 'statute of limitations',
    'free reign': 'free rein',
    'sneak peak': 'sneak peek',
    'case and point': 'case in point',
    'first come first serve': 'first come, first served',
    'beckon call': 'beck and call',
    'hunger pains': 'hunger pangs',
    'worse case scenario': 'worst-case scenario',
    'far and few between': 'few and far between',
    'all of the sudden': 'all of a sudden',
    'by in large': 'by and large',
    'per say': 'per se',
    'wet your appetite': 'whet your appetite',
    'slight of hand': 'sleight of hand',
    'straight laced': 'strait-laced',
    'tenants of': 'tenets of',
    'vocal chords': 'vocal cords',
    'shoe in': 'shoo-in',
    'tongue and cheek': 'tongue-in-cheek',
    'make due': 'make do',
    'peaked my interest': 'piqued my interest',
    'peeked my interest': 'piqued my interest',
    'the dye is cast': 'the die is cast',
    'antidotal evidence': 'anecdotal evidence',
    'old wives tale': "old wives' tale",
    'scotch free': 'scot-free',
    'bare the brunt': 'bear the brunt',
    'tow the party line': 'toe the party line',
    'take it for granite': 'take it for granted',
    'curve your appetite': 'curb your appetite',
    'flush out the details': 'flesh out the details',
    'should of went': 'should have gone',
    'would have went': 'would have gone',
    'had went': 'had gone',
    'between you and I': 'between you and me',
    'amount of people': 'number of people',
    'less people': 'fewer people',
    'reason why is because': 'reason is that',
    'the reason is because': 'the reason is that',
  };

  /* "would of" for "would have". Its own rule because the message differs:
   * this is a sound-alike for a contraction ("would've"), not a mangled idiom. */
  const MODAL_OF = ['would', 'should', 'could', 'must', 'might', 'may'];

  /* ---------------------------- closed compounds --------------------------- */
  /* Words that are one word, written as two. Every entry had to survive the
   * question "is the two-word form ever correct?" -- which is why `every body`,
   * `any more`, `set up`, `log in` and `every day` are all absent: each is a
   * real phrase with a different meaning, separable only by part of speech. */
  const COMPOUNDS = {
    'any how': 'anyhow',
    'proof read': 'proofread',
    'straight forward': 'straightforward',
    'not withstanding': 'notwithstanding',
    'when ever': 'whenever',
    'what ever': 'whatever',
    'where ever': 'wherever',
    'how ever': 'however',
    'world wide': 'worldwide',
    'life time': 'lifetime',
    'worth while': 'worthwhile',
    'sky rocket': 'skyrocket',
    'short coming': 'shortcoming',
    'in so far': 'insofar',
    'often times': 'oftentimes',
    'none the less': 'nonetheless',
    'never the less': 'nevertheless',
    'can not': 'cannot',
    'some times': 'sometimes',
    'on going': 'ongoing',
    'with out': 'without',
    'through out': 'throughout',
    'never mind': 'nevermind',
    'mean while': 'meanwhile',
    'further more': 'furthermore',
    'where as': 'whereas',
    'in deed': 'indeed',
    'him self': 'himself',
    'her self': 'herself',
    'them selves': 'themselves',
    'my self': 'myself',
    'your self': 'yourself',
    'it self': 'itself',
    'out side': 'outside',
    'in side': 'inside',
    'be cause': 'because',
    'under stand': 'understand',
    'mis understood': 'misunderstood',
    'key strokes': 'keystrokes',
    'multi media': 'multimedia',
    'none of your business': null,
  };
  delete COMPOUNDS['none of your business'];   // placeholder guard, never emitted

  /* "nevermind" is contested as one word in formal writing; the two-word form
   * is standard for the imperative. Removed rather than argued about. */
  delete COMPOUNDS['never mind'];

  /* ------------------------------ hyphenation ------------------------------ */
  /* Only forms that are hyphenated (or not) regardless of position in the
   * sentence. `well educated`, `state of the art` and `day to day` are all
   * absent: they take a hyphen before a noun and not after a verb, and telling
   * those apart needs a parser. */
  const HYPHENS = {
    'e mail': 'email',
    'web site': 'website',
    'data base': 'database',
    'on line': 'online',
    'cross platform': 'cross-platform',
    'right click': 'right-click',
    'double click': 'double-click',
    'vice-versa': 'vice versa',
    'co-ordinate': 'coordinate',
    'e-mail': 'email',
  };

  /* ------------------------- preposition collocations ---------------------- */
  /* Verbs and adjectives that take one preposition and are given another. */
  const COLLOCATIONS = {
    'comprised of': 'composed of',
    'comprises of': 'comprises',
    'interested of': 'interested in',
    'aware about': 'aware of',
    'responsible of': 'responsible for',
    'capable to': 'capable of',
    'depend of': 'depend on',
    'depends of': 'depends on',
    'discuss about': 'discuss',
    'discussed about': 'discussed',
    'married with': 'married to',
    'superior than': 'superior to',
    'inferior than': 'inferior to',
    'prefer than': 'prefer to',
    'in regards to': 'with regard to',
    'based off of': 'based on',
    'based off': 'based on',
    'centered around': 'centred on',
    'regardless to': 'regardless of',
    'emphasis in': 'emphasis on',
    'arrive to': 'arrive at',
    'different then': 'different from',
    'equally as': 'equally',
    'off of': 'off',
  };

  /* -------------------------------- redundancy ----------------------------- */
  /* Says the same thing twice. Clarity, not correctness -- none of these is an
   * error, they are just longer than they need to be. */
  const REDUNDANT = {
    'atm machine': 'ATM',
    'pin number': 'PIN',
    'hiv virus': 'HIV',
    'ram memory': 'RAM',
    'gps system': 'GPS',
    'lcd display': 'LCD',
    'advance planning': 'planning',
    'end result': 'result',
    'free gift': 'gift',
    'past history': 'history',
    'future plans': 'plans',
    'basic fundamentals': 'fundamentals',
    'completely finished': 'finished',
    'absolutely essential': 'essential',
    'each and every': 'every',
    'revert back': 'revert',
    'return back': 'return',
    'repeat again': 'repeat',
    'added bonus': 'bonus',
    'close proximity': 'close',
    'join together': 'join',
    'merge together': 'merge',
    'collaborate together': 'collaborate',
    'combine together': 'combine',
    'very unique': 'unique',
    'most unique': 'unique',
    '12 noon': 'noon',
    '12 midnight': 'midnight',
    'am in the morning': 'am',
    'pm in the evening': 'pm',
    'unexpected surprise': 'surprise',
    'personal opinion': 'opinion',
    'final outcome': 'outcome',
    'brief summary': 'summary',
    'new innovation': 'innovation',
    'exact replica': 'replica',
    'honest truth': 'truth',
    'future prospects': 'prospects',
  };

  /* ------------------------------ number suffixes -------------------------- */
  /* 1st, 2nd, 3rd, 4th -- and the awkward teens, where 11th/12th/13th break the
   * pattern the final digit would predict. Deterministic, so it is a function
   * rather than a table. */
  function ordinalFor(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return null;
    const mod100 = num % 100;
    if (mod100 >= 11 && mod100 <= 13) return 'th';
    switch (num % 10) {
      case 1: return 'st';
      case 2: return 'nd';
      case 3: return 'rd';
      default: return 'th';
    }
  }

  /* ---------------------------------- engine ------------------------------- */

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /* A phrase may be written with any run of whitespace between its words, and
   * may be split across a line break, so the gap is matched rather than assumed
   * to be one space. Built once and cached: rebuilding ~200 regexes on every
   * keystroke is exactly the kind of cost that makes a checker feel slow. */
  const cache = new Map();

  function patternFor(phrase) {
    let re = cache.get(phrase);
    if (!re) {
      const body = phrase.split(/\s+/).map(escape).join('\\s+');
      /* \b fails next to a hyphen, so lead with a lookbehind-free guard: a
       * phrase starting or ending in a hyphen gets a bare pattern. */
      const left = /^[A-Za-z0-9]/.test(phrase) ? '\\b' : '';
      const right = /[A-Za-z0-9]$/.test(phrase) ? '\\b' : '';
      re = new RegExp(left + body + right, 'gi');
      cache.set(phrase, re);
    }
    re.lastIndex = 0;
    return re;
  }

  const caseLike = (sample, replacement) => (
    window.__rbRules ? window.__rbRules.caseLike(sample, replacement) : replacement
  );

  /* Longest first. checker.js keeps the first issue to claim a span and drops
   * anything overlapping it, so emission order decides which suggestion the
   * user sees: "based off of" has to be offered before "off of", and
   * "worse case scenario" before any shorter phrase inside it. Sorting by
   * length makes that a property of the engine rather than an accident of how
   * the tables above happen to be typed out. */
  function bySpecificity(table) {
    return Object.entries(table).sort((a, b) => b[0].length - a[0].length);
  }

  const GROUPS = [
    { rule: 'eggcorn', table: EGGCORNS, type: CAT.CORRECTNESS,
      message: 'This is a misheard version of the phrase.' },
    { rule: 'compound', table: COMPOUNDS, type: CAT.CORRECTNESS,
      message: 'This is one word.' },
    { rule: 'hyphenation', table: HYPHENS, type: CAT.CORRECTNESS,
      message: 'Standard form of this term.' },
    { rule: 'collocation', table: COLLOCATIONS, type: CAT.CORRECTNESS,
      message: 'This phrase takes a different preposition.' },
    { rule: 'redundancy', table: REDUNDANT, type: CAT.CLARITY,
      message: 'Says the same thing twice.' },
  ];

  /**
   * @param {string} text
   * @param {{disabledRules?: string[]}} options
   * @param {(issue: object) => void} emit
   */
  function run(text, options, emit) {
    const disabled = new Set(options.disabledRules || []);
    const str = String(text || '');

    for (const group of GROUPS) {
      if (disabled.has(group.rule)) continue;
      for (const [bad, good] of bySpecificity(group.table)) {
        const re = patternFor(bad);
        let m;
        while ((m = re.exec(str))) {
          emit({
            start: m.index,
            end: m.index + m[0].length,
            type: group.type,
            rule: group.rule,
            message: group.message,
            replacements: [caseLike(m[0], good)],
          });
          if (re.lastIndex === m.index) re.lastIndex += 1;   // zero-width guard
        }
      }
    }

    /* ----- modal + "of" ----- */
    if (!disabled.has('modal-of')) {
      const re = new RegExp('\\b(' + MODAL_OF.join('|') + ')\\s+of\\b', 'gi');
      let m;
      while ((m = re.exec(str))) {
        emit({
          start: m.index,
          end: m.index + m[0].length,
          type: CAT.CORRECTNESS,
          rule: 'modal-of',
          message: 'Sounds like "' + m[1].toLowerCase() + "'ve\", but it is \""
            + m[1].toLowerCase() + ' have".',
          replacements: [caseLike(m[0], m[1] + ' have')],
        });
      }
    }

    /* ----- ordinal suffixes ----- */
    if (!disabled.has('ordinal')) {
      const re = /\b(\d+)(st|nd|rd|th)\b/gi;
      let m;
      while ((m = re.exec(str))) {
        const want = ordinalFor(m[1]);
        if (!want || want === m[2].toLowerCase()) continue;
        emit({
          start: m.index,
          end: m.index + m[0].length,
          type: CAT.CORRECTNESS,
          rule: 'ordinal',
          message: m[1] + ' takes "' + want + '".',
          replacements: [m[1] + want],
        });
      }
    }

    /* ----- decade plurals ----- */
    if (!disabled.has('decade')) {
      const re = /\b(1[89]\d0|20[0-9]0)['’]s\b/g;
      let m;
      while ((m = re.exec(str))) {
        emit({
          start: m.index,
          end: m.index + m[0].length,
          type: CAT.CORRECTNESS,
          rule: 'decade',
          message: 'A decade is plural, not possessive.',
          replacements: [m[1] + 's'],
        });
      }
    }
  }

  const RULE_IDS = ['eggcorn', 'compound', 'hyphenation', 'collocation',
    'redundancy', 'modal-of', 'ordinal', 'decade'];

  window.__rbPhrases = {
    run, ordinalFor, patternFor, RULE_IDS, GROUPS,
    EGGCORNS, COMPOUNDS, HYPHENS, COLLOCATIONS, REDUNDANT, MODAL_OF, CAT,
  };
})();
