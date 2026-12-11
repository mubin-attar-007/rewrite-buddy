/* Style, clarity, punctuation and dialect rules.
 *
 * Kept separate from checker.js because these are judgement calls, not errors.
 * checker.js answers "is this wrong?"; this file answers "could this be
 * better?" — and a tool that confuses the two is exhausting to use. Everything
 * here is individually switchable, and every rule carries an id so a user can
 * silence one without silencing the category.
 *
 * Exposed as window.__rbRules.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbRules) return;
  /* ------------------------------ categories ------------------------------ */
  /* Mirrors the colour language people already know from this class of tool:
   * red = wrong, blue = unclear, green = bland, purple = wrong register. */
  const CAT = {
    CORRECTNESS: 'correctness',
    CLARITY: 'clarity',
    ENGAGEMENT: 'engagement',
    DELIVERY: 'delivery',
  };

  /* ---------------------------- wordiness ---------------------------------- */
  /* Phrase -> shorter phrase. An empty string means "delete this". */
  const WORDY = {
    'in order to': 'to',
    'in order for': 'for',
    'due to the fact that': 'because',
    'owing to the fact that': 'because',
    'despite the fact that': 'although',
    'in spite of the fact that': 'although',
    'regardless of the fact that': 'although',
    'at this point in time': 'now',
    'at the present time': 'now',
    'at this time': 'now',
    'in the event that': 'if',
    'in the near future': 'soon',
    'has the ability to': 'can',
    'have the ability to': 'can',
    'is able to': 'can',
    'are able to': 'can',
    'a large number of': 'many',
    'a small number of': 'a few',
    'the majority of': 'most',
    'a sufficient number of': 'enough',
    'with regard to': 'about',
    'with reference to': 'about',
    'in reference to': 'about',
    'in relation to': 'about',
    'for the purpose of': 'to',
    'for the reason that': 'because',
    'in the amount of': 'for',
    'in conjunction with': 'with',
    'in the process of': '',
    'it is important to note that': '',
    'it should be noted that': '',
    'needless to say': '',
    'as a matter of fact': 'in fact',
    'each and every': 'every',
    'any and all': 'all',
    'first and foremost': 'first',
    'end result': 'result',
    'past history': 'history',
    'future plans': 'plans',
    'free gift': 'gift',
    'added bonus': 'bonus',
    'basic fundamentals': 'fundamentals',
    'completely eliminate': 'eliminate',
    'join together': 'join',
    'merge together': 'merge',
    'combine together': 'combine',
    'close proximity': 'near',
    'few in number': 'few',
    'advance planning': 'planning',
    'absolutely essential': 'essential',
    'ask the question': 'ask',
    'make a decision': 'decide',
    'take into consideration': 'consider',
    'give consideration to': 'consider',
    'come to the conclusion': 'conclude',
    'whether or not': 'whether',
    'on a daily basis': 'daily',
    'on a weekly basis': 'weekly',
    'on a regular basis': 'regularly',
    'in a timely manner': 'promptly',
    'prior to': 'before',
    'subsequent to': 'after',
    'in the absence of': 'without',
    'a number of': 'several',
    'at all times': 'always',
    'until such time as': 'until',
    'during the course of': 'during',
    'in the course of': 'during',
    'by means of': 'by',
    'in excess of': 'more than',
    'the question as to whether': 'whether',
    'there is no doubt but that': 'no doubt',
  };

  /* Single formal words with plainer equivalents. */
  const FORMAL = {
    utilize: 'use', utilizes: 'uses', utilized: 'used', utilizing: 'using',
    utilise: 'use', utilises: 'uses', utilised: 'used', utilising: 'using',
    commence: 'start', commences: 'starts', commenced: 'started', commencing: 'starting',
    terminate: 'end', terminates: 'ends', terminated: 'ended', terminating: 'ending',
    facilitate: 'help', facilitates: 'helps', facilitated: 'helped',
    ascertain: 'find out', ascertained: 'found out',
    endeavor: 'try', endeavour: 'try', endeavors: 'tries', endeavours: 'tries',
    aforementioned: 'this',
    additionally: 'also',
    approximately: 'about',
    demonstrate: 'show', demonstrates: 'shows', demonstrated: 'showed',
    necessitate: 'require', necessitates: 'requires',
    numerous: 'many',
    obtain: 'get', obtains: 'gets', obtained: 'got',
    purchase: 'buy', purchases: 'buys', purchased: 'bought',
    remainder: 'rest',
    sufficient: 'enough',
    initiate: 'start', initiates: 'starts', initiated: 'started',
    subsequently: 'later',
    nevertheless: 'even so',
    notwithstanding: 'despite',
  };

  /* --------------------------- fillers and hedges -------------------------- */
  /* Deleting these almost always tightens a sentence. They are suggestions,
   * never errors, and they are the first thing a heavy user turns off. */
  const FILLERS = new Set([
    'basically', 'actually', 'literally', 'honestly', 'frankly',
    'simply', 'obviously', 'clearly', 'essentially', 'arguably',
    'totally', 'absolutely', 'definitely', 'certainly', 'really',
  ]);

  /* ----------------------- opt-in register checks ------------------------- */
  /* Only ever run when a goal profile asks. See goals.js. */
  const OPT_IN = new Set(['contraction', 'casual-word', 'first-person']);

  /* Contraction -> expansion. `it's` and `he's` are deliberately absent: they
   * are ambiguous ("it is" vs "it has") and a wrong expansion is worse than no
   * suggestion. The ambiguous ones are flagged with no replacement offered. */
  const CONTRACTIONS = {
    "don't": 'do not', "doesn't": 'does not', "didn't": 'did not',
    "won't": 'will not', "wouldn't": 'would not', "can't": 'cannot',
    "couldn't": 'could not', "shouldn't": 'should not', "mustn't": 'must not',
    "isn't": 'is not', "aren't": 'are not', "wasn't": 'was not',
    "weren't": 'were not', "haven't": 'have not', "hasn't": 'has not',
    "hadn't": 'had not', "i'm": 'I am', "i've": 'I have', "i'll": 'I will',
    "i'd": 'I would', "you're": 'you are', "you've": 'you have',
    "you'll": 'you will', "we're": 'we are', "we've": 'we have',
    "we'll": 'we will', "they're": 'they are', "they've": 'they have',
    "they'll": 'they will', "that's": 'that is', "there's": 'there is',
    "let's": 'let us', "aren't": 'are not', "ain't": null,
    "it's": null, "he's": null, "she's": null, "who's": null, "what's": null,
  };

  /* Words that are fine in a message and wrong in a contract. */
  /* Single words only -- the scanner below is word-based -- and only swaps that
   * are right in nearly every context. `ok`, `things` and `big` were drafted
   * here and removed: "is that ok?" does not want "is that acceptable?", and
   * replacing `big` with `significant` is a worse sentence about half the time. */
  const CASUAL_SWAPS = {
    gonna: 'going to', wanna: 'want to', gotta: 'have to',
    kinda: 'kind of', sorta: 'sort of', dunno: 'do not know',
    yeah: 'yes', yep: 'yes', nope: 'no',
    stuff: 'material', guys: 'everyone', folks: 'everyone',
    tons: 'a great deal', loads: 'a great deal', bunch: 'group',
    awesome: 'excellent', anyways: 'anyway',
    btw: 'incidentally', asap: 'as soon as possible', kids: 'children',
  };

  const HEDGES = [
    'i think', 'i believe', 'i feel like', 'i would say',
    'in my opinion', 'it seems that', 'it appears that',
    'sort of', 'kind of', 'more or less', 'pretty much', 'to some extent',
  ];

  /* "very good" is weaker than "excellent". Flag the intensifier only when it
   * is actually propping up an adjective, not every bare "very". */
  const INTENSIFIERS = new Set(['very', 'really', 'extremely', 'highly', 'super', 'super-']);

  /* --------------------------- weak vocabulary ---------------------------- */
  const WEAK = {
    good: ['excellent', 'strong', 'solid'],
    bad: ['poor', 'harmful', 'inadequate'],
    nice: ['pleasant', 'thoughtful', 'elegant'],
    great: ['outstanding', 'remarkable', 'major'],
    big: ['large', 'significant', 'substantial'],
    small: ['minor', 'slight', 'compact'],
    thing: ['item', 'factor', 'detail'],
    things: ['items', 'factors', 'details'],
    stuff: ['material', 'items', 'content'],
    got: ['received', 'obtained', 'became'],
    get: ['receive', 'obtain', 'become'],
    interesting: ['compelling', 'notable', 'surprising'],
    important: ['essential', 'critical', 'significant'],
    difficult: ['challenging', 'demanding', 'tricky'],
    easy: ['simple', 'straightforward', 'effortless'],
    a_lot: ['much', 'many', 'considerably'],
  };

  /* ------------------------------ passive voice --------------------------- */
  const BE_FORMS = '(?:am|is|are|was|were|be|been|being)';
  /* Irregular participles, plus a generic -ed arm. "was red" must not match,
   * so the generic arm requires at least four letters before -ed. */
  const PARTICIPLES =
    'known|given|taken|seen|done|made|shown|written|found|held|told|built|sent|' +
    'kept|left|brought|bought|caught|taught|thought|sought|become|begun|chosen|' +
    'driven|eaten|fallen|forgotten|frozen|hidden|broken|spoken|stolen|worn|won|' +
    'drawn|grown|thrown|flown|blown|torn|born|sworn|paid|said|laid|lost|meant|' +
    'met|set|put|read|cut|hit|let|shut|spread|cost';
  const PASSIVE = new RegExp(
    `\\b${BE_FORMS}\\s+(?:(?:${PARTICIPLES})|[a-z]{4,}ed)\\b(?=\\s+by\\b|\\s|[.,;:!?]|$)`, 'gi');

  /* The pattern above fires on plenty of harmless sentences, so a second
   * filter keeps only the ones a reader would actually call passive. */
  const PASSIVE_SAFE_ADJ = new Set([
    'interested', 'excited', 'tired', 'bored', 'worried', 'pleased', 'satisfied',
    'surprised', 'confused', 'concerned', 'involved', 'located', 'based',
    'related', 'required', 'allowed', 'supposed', 'used', 'known', 'limited',
    'dedicated', 'committed', 'qualified', 'experienced', 'detailed', 'advanced',
    'closed', 'opened', 'finished', 'married', 'retired', 'armed', 'aged',
  ]);

  /* --------------------------- punctuation rules --------------------------- */
  const CONNECTIVES = new Set([
    'however', 'therefore', 'moreover', 'furthermore', 'nevertheless',
    'nonetheless', 'consequently', 'meanwhile', 'additionally', 'alternatively',
    'similarly', 'conversely', 'accordingly', 'subsequently', 'hence',
  ]);

  /* ------------------------------- dialects ------------------------------- */
  /* A curated list, not a dictionary: a real product ships Hunspell data.
   * Each entry is [american, british, suffixes]. Canadian follows British
   * spelling but American -ize; Australian follows British throughout. */
  const SUFFIX_SETS = {
    noun: ['', 's', 'ly'],
    verb: ['', 's', 'd', 'ed', 'ing'],
    full: ['', 's', 'd', 'ed', 'ing', 'r', 'rs', 'ment', 'ments',
           'ful', 'fully', 'less', 'lessly', 'ly', 'able', 'ation', 'ations'],
  };

  const DIALECT_PAIRS = [
    // -or / -our
    ['color', 'colour', 'full'], ['honor', 'honour', 'full'],
    ['labor', 'labour', 'full'], ['neighbor', 'neighbour', 'noun'],
    ['favor', 'favour', 'full'], ['flavor', 'flavour', 'full'],
    ['humor', 'humour', 'noun'], ['rumor', 'rumour', 'noun'],
    ['vapor', 'vapour', 'noun'], ['harbor', 'harbour', 'noun'],
    ['armor', 'armour', 'noun'], ['behavior', 'behaviour', 'noun'],
    ['splendor', 'splendour', 'noun'], ['valor', 'valour', 'noun'],
    ['odor', 'odour', 'noun'], ['savor', 'savour', 'verb'],
    ['vigor', 'vigour', 'noun'], ['endeavor', 'endeavour', 'full'],
    ['candor', 'candour', 'noun'], ['ardor', 'ardour', 'noun'],
    ['clamor', 'clamour', 'full'], ['demeanor', 'demeanour', 'noun'],
    ['tumor', 'tumour', 'noun'], ['parlor', 'parlour', 'noun'],
    ['fervor', 'fervour', 'noun'], ['rancor', 'rancour', 'noun'],
    // Deliberately absent: tire/tyre, curb/kerb, draft/draught, check/cheque,
    // story/storey. The American form of each is also an ordinary English word
    // in its own right, so suggesting the British one would mangle "I tire of
    // this" and "curb your enthusiasm". The spell checker's word list knows
    // both spellings; only this suggestion table leaves them out.
    // -ize / -ise  (Canadian keeps -ize)
    ['organize', 'organise', 'verb', 'ize'], ['realize', 'realise', 'verb', 'ize'],
    ['recognize', 'recognise', 'verb', 'ize'], ['apologize', 'apologise', 'verb', 'ize'],
    ['criticize', 'criticise', 'verb', 'ize'], ['memorize', 'memorise', 'verb', 'ize'],
    ['emphasize', 'emphasise', 'verb', 'ize'], ['summarize', 'summarise', 'verb', 'ize'],
    ['prioritize', 'prioritise', 'verb', 'ize'], ['categorize', 'categorise', 'verb', 'ize'],
    ['apologize', 'apologise', 'verb', 'ize'], ['minimize', 'minimise', 'verb', 'ize'],
    ['maximize', 'maximise', 'verb', 'ize'], ['customize', 'customise', 'verb', 'ize'],
    ['optimize', 'optimise', 'verb', 'ize'], ['specialize', 'specialise', 'verb', 'ize'],
    ['analyze', 'analyse', 'verb', 'ize'], ['paralyze', 'paralyse', 'verb', 'ize'],
    ['organization', 'organisation', 'noun', 'ize'],
    // -er / -re
    ['center', 'centre', 'full'], ['theater', 'theatre', 'noun'],
    ['meter', 'metre', 'noun'], ['liter', 'litre', 'noun'],
    ['fiber', 'fibre', 'noun'], ['caliber', 'calibre', 'noun'],
    // -se / -ce
    ['defense', 'defence', 'noun'], ['offense', 'offence', 'noun'],
    ['pretense', 'pretence', 'noun'],
    // doubled consonant
    ['traveled', 'travelled', 'noun'], ['traveling', 'travelling', 'noun'],
    ['traveler', 'traveller', 'noun'], ['canceled', 'cancelled', 'noun'],
    ['canceling', 'cancelling', 'noun'], ['labeled', 'labelled', 'noun'],
    ['labeling', 'labelling', 'noun'], ['modeled', 'modelled', 'noun'],
    ['modeling', 'modelling', 'noun'], ['fueled', 'fuelled', 'noun'],
    ['totaled', 'totalled', 'noun'], ['marvelous', 'marvellous', 'noun'],
    // -log / -logue
    ['catalog', 'catalogue', 'verb'], ['dialog', 'dialogue', 'noun'],
    ['monolog', 'monologue', 'noun'],
    // miscellaneous
    ['gray', 'grey', 'noun'], ['aluminum', 'aluminium', 'noun'],
    ['plow', 'plough', 'verb'], ['fulfill', 'fulfil', 'verb'],
    ['skillful', 'skilful', 'noun'], ['enrollment', 'enrolment', 'noun'],
    ['aging', 'ageing', 'noun'], ['maneuver', 'manoeuvre', 'verb'],
    ['mustache', 'moustache', 'noun'], ['pajamas', 'pyjamas', 'noun'],
    ['esthetic', 'aesthetic', 'noun'], ['archeology', 'archaeology', 'noun'],
    ['mold', 'mould', 'verb'], ['smolder', 'smoulder', 'verb'],
    ['cozy', 'cosy', 'noun'], ['donut', 'doughnut', 'noun'],
    ['jewelry', 'jewellery', 'noun'], ['woolen', 'woollen', 'noun'],
  ];

  /** Expand the base pairs into a lookup of every inflected form.
   *  Built once, lazily, and cached per dialect. */
  const dialectCache = new Map();

  function dialectMap(dialect) {
    if (dialectCache.has(dialect)) return dialectCache.get(dialect);
    const map = new Map();

    for (const [us, gb, kind, family] of DIALECT_PAIRS) {
      // Canadian spelling is British except that it keeps American -ize.
      const wantBritish = dialect === 'gb' || dialect === 'au' ||
        (dialect === 'ca' && family !== 'ize');
      const from = wantBritish ? us : gb;
      const to = wantBritish ? gb : us;
      if (from === to) continue;

      for (const suffix of SUFFIX_SETS[kind] || SUFFIX_SETS.noun) {
        const a = inflect(from, suffix);
        const b = inflect(to, suffix);
        if (a && b && a !== b && !map.has(a)) map.set(a, b);
      }
    }
    dialectCache.set(dialect, map);
    return map;
  }

  /** Crude but adequate English inflection for the forms in this list. */
  function inflect(word, suffix) {
    if (!suffix) return word;
    const endsE = word.endsWith('e');
    switch (suffix) {
      case 's': return word + (/(?:s|x|z|ch|sh)$/.test(word) ? 'es' : 's');
      case 'd': return endsE ? word + 'd' : null;
      case 'ed': return endsE ? null : word + 'ed';
      case 'ing': return endsE ? word.slice(0, -1) + 'ing' : word + 'ing';
      case 'r': return endsE ? word + 'r' : null;
      case 'rs': return endsE ? word + 'rs' : null;
      case 'ment': return word + 'ment';
      case 'ments': return word + 'ments';
      // Pure appends: "colorful", "colorless", "neighborly".
      case 'ful': case 'fully': case 'less': case 'lessly': case 'ly':
        return endsE ? null : word + suffix;
      // Vowel-initial suffixes drop a silent e: "analyze" -> "analyzable".
      case 'able': case 'ation': case 'ations':
        return (endsE ? word.slice(0, -1) : word) + suffix;
      default: return null;
    }
  }

  /* --------------------------------- engine -------------------------------- */

  const DIALECT_NAMES = { us: 'American', gb: 'British', ca: 'Canadian', au: 'Australian' };

  const caseLike = (sample, word) => {
    if (sample === sample.toUpperCase() && sample.length > 1) return word.toUpperCase();
    if (sample[0] === sample[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
    return word;
  };

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** Run every style rule. `emit` decides what to do with a candidate; the
   *  checker uses it to drop anything inside a protected range or already
   *  claimed by a correctness rule. */
  function run(text, options, emit) {
    /* Two kinds of rule. Most are on unless switched off. A few are off unless
     * a goal profile asks for them, because they are wrong for ordinary
     * writing -- nobody wants "don't" underlined by default. Mixing the two
     * into one list would mean either flagging contractions for everyone or
     * never flagging them at all. */
    const disabled = new Set(options.disabledRules || []);
    const enabled = new Set(options.enabledRules || []);
    const on = (rule) => (OPT_IN.has(rule)
      ? enabled.has(rule) && !disabled.has(rule)
      : !disabled.has(rule));
    const dialect = options.dialect || 'us';

    /* ----- dialect ----- */
    if (on('dialect') && DIALECT_NAMES[dialect]) {
      const map = dialectMap(dialect);
      if (map.size) {
        const re = /\b[A-Za-z]+\b/g;
        let m;
        while ((m = re.exec(text))) {
          const hit = map.get(m[0].toLowerCase());
          if (!hit) continue;
          emit({
            start: m.index, end: m.index + m[0].length,
            type: CAT.CORRECTNESS, rule: 'dialect',
            message: `${DIALECT_NAMES[dialect]} English prefers “${hit}”.`,
            replacements: [caseLike(m[0], hit)],
          });
        }
      }
    }

    /* ----- wordiness ----- */
    if (on('wordiness')) {
      for (const [phrase, shorter] of Object.entries(WORDY)) {
        const re = new RegExp('\\b' + escape(phrase).replace(/ /g, '\\s+') + '\\b', 'gi');
        let m;
        while ((m = re.exec(text))) {
          emit({
            start: m.index, end: m.index + m[0].length,
            type: CAT.CLARITY, rule: 'wordiness',
            message: shorter ? `Wordy. “${shorter}” says the same thing.`
                             : 'This phrase can be deleted without losing meaning.',
            replacements: shorter ? [caseLike(m[0], shorter)] : [''],
          });
        }
      }
    }

    /* ----- plainer words ----- */
    if (on('formal')) {
      const re = /\b[A-Za-z]+\b/g;
      let m;
      while ((m = re.exec(text))) {
        const plain = FORMAL[m[0].toLowerCase()];
        if (!plain) continue;
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.CLARITY, rule: 'formal',
          message: `“${plain}” is plainer and means the same.`,
          replacements: [caseLike(m[0], plain)],
        });
      }
    }

    /* ----- fillers ----- */
    if (on('filler')) {
      const re = /\b[A-Za-z]+\b/g;
      let m;
      while ((m = re.exec(text))) {
        if (!FILLERS.has(m[0].toLowerCase())) continue;
        // Keep the leading space so deleting does not weld two words together.
        const spaceBefore = m.index > 0 && text[m.index - 1] === ' ';
        emit({
          start: spaceBefore ? m.index - 1 : m.index,
          end: m.index + m[0].length,
          type: CAT.CLARITY, rule: 'filler',
          message: 'Filler word. The sentence is stronger without it.',
          replacements: [''],
        });
      }
    }

    if (on('hedge')) {
      for (const phrase of HEDGES) {
        const re = new RegExp('\\b' + escape(phrase).replace(/ /g, '\\s+') + '\\b', 'gi');
        let m;
        while ((m = re.exec(text))) {
          emit({
            start: m.index, end: m.index + m[0].length,
            type: CAT.DELIVERY, rule: 'hedge',
            message: 'Hedging weakens the point. Say it directly.',
            replacements: [''],
          });
        }
      }
    }

    /* ----- intensifier propping up an adjective ----- */
    if (on('intensifier')) {
      const re = /\b(very|really|extremely|highly|super)\s+([a-z]{3,})\b/gi;
      let m;
      while ((m = re.exec(text))) {
        if (!INTENSIFIERS.has(m[1].toLowerCase())) continue;
        const stronger = WEAK[m[2].toLowerCase()];
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.ENGAGEMENT, rule: 'intensifier',
          message: stronger
            ? `A single stronger word lands harder than “${m[1]} ${m[2]}”.`
            : 'An intensifier is usually weaker than a more precise word.',
          replacements: stronger ? stronger.map((w) => caseLike(m[0], w)) : [],
        });
      }
    }

    /* ----- weak vocabulary ----- */
    if (on('vocabulary')) {
      const re = /\b[A-Za-z]+\b/g;
      let m;
      while ((m = re.exec(text))) {
        const options_ = WEAK[m[0].toLowerCase()];
        if (!options_) continue;
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.ENGAGEMENT, rule: 'vocabulary',
          message: 'This word is vague. A more specific one carries more weight.',
          replacements: options_.map((w) => caseLike(m[0], w)),
        });
      }
    }

    /* ----- passive voice ----- */
    if (on('passive')) {
      let m;
      PASSIVE.lastIndex = 0;
      while ((m = PASSIVE.exec(text))) {
        const participle = m[0].split(/\s+/).pop().toLowerCase();
        // "I am interested", "it is based on" — grammatically passive, but
        // nobody reads them as passive voice. Flagging them is just noise.
        if (PASSIVE_SAFE_ADJ.has(participle)) continue;
        const followedByBy = /^\s+by\b/.test(text.slice(m.index + m[0].length));
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.CLARITY, rule: 'passive',
          message: followedByBy
            ? 'Passive voice. Naming the actor first reads more directly.'
            : 'Passive voice. Consider saying who did it.',
          replacements: [],
        });
      }
    }

    /* ----- punctuation ----- */
    /* ---------- opt-in: formality goal ---------- */
    if (on('contraction')) {
      const re = /\b[A-Za-z]+['\u2019][A-Za-z]+\b/g;
      let m;
      while ((m = re.exec(text))) {
        const key = m[0].toLowerCase().replace(/\u2019/g, "'");
        if (!(key in CONTRACTIONS)) continue;
        const expansion = CONTRACTIONS[key];
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.DELIVERY, rule: 'contraction',
          message: expansion
            ? 'Formal writing usually avoids contractions.'
            // `it's` is "it is" or "it has" and we cannot tell which. Flagging
            // without a fix is still useful; guessing wrong is not.
            : 'Formal writing usually avoids contractions. Expand it by hand \u2014 this one is ambiguous.',
          replacements: expansion ? [caseLike(m[0], expansion)] : [],
        });
      }
    }

    if (on('casual-word')) {
      const re = /\b[A-Za-z]+\b/g;
      let m;
      while ((m = re.exec(text))) {
        const swap = CASUAL_SWAPS[m[0].toLowerCase()];
        if (!swap) continue;
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.DELIVERY, rule: 'casual-word',
          message: 'Casual for the register you chose.',
          replacements: [caseLike(m[0], swap)],
        });
      }
    }

    /* ---------- opt-in: academic domain ---------- */
    if (on('first-person')) {
      /* `I` only, not `we`. Most style guides that discourage the first person
       * still accept the authorial "we", and flagging it would fire on every
       * co-authored paper in existence. */
      const re = /\b(?:I|me|my|mine|myself)\b/g;
      let m;
      while ((m = re.exec(text))) {
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.DELIVERY, rule: 'first-person',
          message: 'Academic writing often avoids the first person. Consider an impersonal construction.',
          replacements: [],
        });
      }
    }

    if (on('punctuation')) {
      // Repeated punctuation, but "..." and "?!" are deliberate.
      const dup = /([.,;:!?])\1{1,}/g;
      let m;
      while ((m = dup.exec(text))) {
        // Two or three dots is an ellipsis, not a mistake. Four or more is,
        // and the fix is an ellipsis rather than a single full stop.
        const isDots = m[1] === '.';
        if (isDots && m[0].length <= 3) continue;
        emit({
          start: m.index, end: m.index + m[0].length,
          type: CAT.CORRECTNESS, rule: 'punctuation',
          message: isDots ? 'An ellipsis is three dots.' : 'Repeated punctuation.',
          replacements: [isDots ? '...' : m[1]],
        });
      }

      // A connective opening a sentence takes a comma: "However, ..."
      const conn = /(^|[.!?]\s+|\n)([A-Z][a-z]+)(\s+)/g;
      while ((m = conn.exec(text))) {
        if (!CONNECTIVES.has(m[2].toLowerCase())) continue;
        const at = m.index + m[1].length;
        emit({
          start: at, end: at + m[2].length + m[3].length,
          type: CAT.CORRECTNESS, rule: 'punctuation',
          message: `“${m[2]}” at the start of a sentence takes a comma.`,
          replacements: [m[2] + ', '],
        });
      }
    }

    /* ----- sentence length ----- */
    if (on('long-sentence')) {
      const limit = options.maxSentenceWords || 30;
      for (const s of sentences(text)) {
        const words = s.text.split(/\s+/).filter(Boolean).length;
        if (words <= limit) continue;
        emit({
          start: s.start, end: s.end,
          type: CAT.CLARITY, rule: 'long-sentence', scope: 'sentence',
          message: `This sentence runs to ${words} words. Splitting it helps the reader.`,
          replacements: [],
        });
      }
    }
  }

  /* Abbreviations that end in a full stop without ending a sentence. */
  const SENTENCE_ABBR = new Set([
    'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'etc',
    'eg', 'ie', 'al', 'inc', 'ltd', 'co', 'corp', 'dept', 'est', 'fig',
    'no', 'vol', 'approx', 'min', 'max', 'pm', 'am', 'jan', 'feb', 'mar',
    'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  ]);

  /** Split into sentences, keeping offsets.
   *
   *  A full stop only ends a sentence when a capital or the end of the text
   *  follows it AND the word before it is not an abbreviation. "Dr. Smith"
   *  and "3 p.m. He" both look exactly like sentence ends to a naive regex. */
  function sentences(text) {
    const out = [];
    if (!text) return out;
    const push = (from, to) => {
      const raw = text.slice(from, to);
      const lead = raw.length - raw.trimStart().length;
      const body = raw.trim();
      if (body) out.push({ text: body, start: from + lead, end: from + lead + body.length });
    };

    let from = 0;
    const re = /[.!?]+|\n+/g;
    let m;
    while ((m = re.exec(text))) {
      const to = m.index + m[0].length;
      if (m[0][0] === '\n') {               // a line break always ends a sentence
        push(from, m.index);
        from = to;
        continue;
      }
      const after = text.slice(to);
      // A sentence ends at a full stop followed by whitespace or the end of the
      // text. Requiring a CAPITAL next was too strict: informal writing starts
      // sentences in lower case constantly, and a whole message then collapsed
      // into one enormous "sentence", which produced a bogus long-sentence
      // warning and made the readability figures meaningless.
      // Decimals ("3.5") are excluded for free: they have no whitespace after.
      if (!/^(?:\s|$)/.test(after)) continue;

      // An ellipsis normally suspends a sentence rather than ending it, so it
      // only counts as a break when a capital does follow.
      const isEllipsis = m[0][0] === '.' && m[0].length > 1;
      if (isEllipsis && !/^(?:\s+["'(\[\u2018\u201c]?[A-Z]|\s*$)/.test(after)) continue;

      const before = text.slice(from, m.index);
      const lastWord = (before.match(/([A-Za-z]+)$/) || [])[1];
      if (lastWord && SENTENCE_ABBR.has(lastWord.toLowerCase())) continue;
      // Dotted forms: p.m., e.g., U.S.A.
      if (/(?:\b[A-Za-z]\.)+[A-Za-z]$/.test(before)) continue;
      // A single capital letter is an initial: "J. R. Smith".
      if (/\b[A-Z]$/.test(before)) continue;

      push(from, to);
      from = to;
    }
    push(from, text.length);
    return out;
  }

  window.__rbRules = {
    run, sentences, SENTENCE_ABBR, dialectMap, inflect, caseLike,
    CAT, WORDY, FORMAL, FILLERS, HEDGES, WEAK, DIALECT_PAIRS, DIALECT_NAMES,
    PASSIVE, PASSIVE_SAFE_ADJ, CONNECTIVES,
    CONTRACTIONS, CASUAL_SWAPS, OPT_IN,
    RULE_IDS: ['dialect', 'wordiness', 'formal', 'filler', 'hedge', 'intensifier',
      'vocabulary', 'passive', 'punctuation', 'long-sentence'],
    /* Listed separately because the options page shows them in their own group:
       presenting an off-by-default rule beside the others implies the user
       switched it off, which they did not. */
    OPT_IN_IDS: ['contraction', 'casual-word', 'first-person'],
  };
})();
