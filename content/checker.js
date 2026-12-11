/* Local writing checker.
 *
 * Runs on every keystroke, so it must be instant, free and offline. That rules
 * out an LLM: a model call costs money and takes a second or more, which is
 * fine for "rewrite this paragraph" and useless for "underline my typos".
 *
 * The rules below are deliberately high-precision. A false underline is far
 * worse than a missed one: people stop trusting the tool and turn it off. Every
 * rule here only fires on patterns that are wrong regardless of context, which
 * is why ambiguous cases ("its/it's", "ill", "id") are left out entirely.
 *
 * Exposed as window.__rbChecker so the content script and the tests share it.
 */
(() => {
  const SPELLING = {
    teh: 'the', adn: 'and', nad: 'and', hte: 'the', taht: 'that', thsi: 'this',
    recieve: 'receive', recieved: 'received', recieving: 'receiving',
    seperate: 'separate', seperated: 'separated', seperately: 'separately',
    definately: 'definitely', defiantly: 'definitely',
    occured: 'occurred', occuring: 'occurring', occurance: 'occurrence',
    untill: 'until', becuase: 'because', becasue: 'because',
    thier: 'their', freind: 'friend', wierd: 'weird',
    goverment: 'government', enviroment: 'environment',
    neccessary: 'necessary', necesary: 'necessary',
    accomodate: 'accommodate', accomodation: 'accommodation',
    arguement: 'argument', calender: 'calendar', cemetary: 'cemetery',
    collegue: 'colleague', colleauge: 'colleague',
    comming: 'coming', concious: 'conscious', embarass: 'embarrass',
    embarassing: 'embarrassing', existance: 'existence', foriegn: 'foreign',
    gaurd: 'guard', happend: 'happened', independant: 'independent',
    occassion: 'occasion', publically: 'publicly',
    recomend: 'recommend', recomended: 'recommended', reccomend: 'recommend',
    refered: 'referred', relevent: 'relevant', succesful: 'successful',
    successfull: 'successful', suprise: 'surprise', suprised: 'surprised',
    tommorrow: 'tomorrow', tomorow: 'tomorrow', truely: 'truly',
    writting: 'writing', wriet: 'write', alot: 'a lot',
    beleive: 'believe', acheive: 'achieve', acheived: 'achieved',
    adress: 'address', agressive: 'aggressive', apparant: 'apparent',
    basicly: 'basically', begining: 'beginning', bizzare: 'bizarre',
    buisness: 'business', comittee: 'committee', completly: 'completely',
    desicion: 'decision', dissapoint: 'disappoint', dissapointed: 'disappointed',
    equiptment: 'equipment', excercise: 'exercise', experiance: 'experience',
    familar: 'familiar', finaly: 'finally', fourty: 'forty',
    grammer: 'grammar', harrass: 'harass', immediatly: 'immediately',
    knowlege: 'knowledge', liason: 'liaison', maintainance: 'maintenance',
    millenium: 'millennium', noticable: 'noticeable', occassionally: 'occasionally',
    persistant: 'persistent', posession: 'possession', prefered: 'preferred',
    priviledge: 'privilege', probaly: 'probably', proffesional: 'professional',
    pronounciation: 'pronunciation', questionaire: 'questionnaire',
    rythm: 'rhythm', secratary: 'secretary', similiar: 'similar',
    sincerly: 'sincerely', speach: 'speech', strenght: 'strength',
    threshhold: 'threshold', tounge: 'tongue', unfortunatly: 'unfortunately',
    vaccum: 'vacuum', volunteeer: 'volunteer', wether: 'whether',
    jumpd: 'jumped', dont: "don't", cant: "can't", wont: "won't",
    isnt: "isn't", didnt: "didn't", doesnt: "doesn't", couldnt: "couldn't",
    shouldnt: "shouldn't", wouldnt: "wouldn't", havent: "haven't",
    hasnt: "hasn't", hadnt: "hadn't", wasnt: "wasn't", werent: "weren't",
    arent: "aren't", aint: "isn't", lets: "let's", thats: "that's",
    whats: "what's", theyre: "they're", youre: "you're", weve: "we've",
    theyve: "they've", youve: "you've", ive: "I've", im: "I'm",
  };

  // Words that are legitimately repeated in English.
  const REPEAT_OK = new Set(['had', 'that', 'is', 'very', 'no', 'ha', 'bye', 'yes', 'so', 'long']);

  // "an" is about sound, not spelling: an hour, a user, an MP, a UI.
  const VOWEL_SOUND_EXCEPTIONS_AN = /^(hour|honest|honou?r|heir|heirloom)/i;
  const VOWEL_SOUND_EXCEPTIONS_A = /^(uni|use|user|usual|utili|euro|one|once|ubiqu)/i;

  // An acronym is read letter by letter, so the article follows the first
  // letter's NAME: F is "ef" (an FBI agent), U is "you" (a UI, a URL).
  const LETTER_NAME_VOWEL = new Set(['A', 'E', 'F', 'H', 'I', 'L', 'M', 'N', 'O', 'R', 'S', 'X']);
  const isAcronym = (word) => word.length >= 2 && /^[A-Z]+$/.test(word);

  // Acronyms people say as a WORD, not letter by letter. The letter-name rule
  // gets these backwards ("an SQL" for someone who says "sequel"), and the
  // correct article genuinely depends on the reader, so we never flag them.
  const SPOKEN_AS_WORD = new Set([
    'SQL', 'NASA', 'NATO', 'JSON', 'YAML', 'SCUBA', 'RADAR', 'LASER', 'GIF',
    'OPEC', 'UNESCO', 'ASCII', 'BIOS', 'CAPTCHA', 'JPEG', 'WYSIWYG', 'AIDS',
    'SaaS', 'PaaS', 'IaaS', 'REST', 'SOAP', 'CRUD', 'DOM', 'RAM', 'ROM',
  ]);

  const ABBREVIATIONS = new Set([
    'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'etc', 'vs', 'eg', 'ie',
    'approx', 'dept', 'est', 'fig', 'inc', 'ltd', 'no', 'vol', 'am', 'pm',
  ]);

  const TYPE = { SPELLING: 'spelling', GRAMMAR: 'grammar', STYLE: 'style' };

  function pushIssue(issues, issue) {
    // One issue per span: the first rule to claim a range wins, so a
    // misspelled word is never also reported as "wordy".
    //
    // Sentence-wide advisories ("this sentence is 38 words long") are the
    // exception: they necessarily contain the word-level issues inside them,
    // so they only compete with each other.
    const sentenceWide = issue.scope === 'sentence';
    for (const existing of issues) {
      if (sentenceWide !== (existing.scope === 'sentence')) continue;
      if (issue.start < existing.end && existing.start < issue.end) return;
    }
    issues.push(issue);
  }

  /** Character ranges that must never be flagged: URLs, emails, @handles,
   *  #tags, code spans and anything inside quotes-as-code. */
  function protectedRanges(text) {
    const ranges = [];
    const patterns = [
      /\bhttps?:\/\/\S+/gi,
      /\bwww\.\S+/gi,
      /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g,
      /[@#][\w-]+/g,
      /`[^`]*`/g,
      /\b[\w-]+\.(?:js|ts|py|html|css|json|md|txt|exe|com|org|net|io|dev)\b/gi,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(text)) !== null) ranges.push([m.index, m.index + m[0].length]);
    }
    return ranges;
  }

  function isProtected(ranges, start, end) {
    return ranges.some(([a, b]) => start < b && a < end);
  }

  /** Words the user told us to leave alone. Matched case-insensitively,
   *  because a personal dictionary that only works in lower case is a bug. */
  function dictionarySet(list) {
    const set = new Set();
    for (const word of list || []) {
      if (typeof word === 'string' && word.trim()) set.add(word.trim().toLowerCase());
    }
    return set;
  }

  function check(text, options = {}) {
    const issues = [];
    if (!text || typeof text !== 'string') return issues;
    const max = options.maxLength || 20000;
    if (text.length > max) return issues;

    const dictionary = dictionarySet(options.dictionary);
    const disabled = new Set(options.disabledRules || []);
    const guard = protectedRanges(text);

    const accept = (issue) => {
      if (isProtected(guard, issue.start, issue.end)) return;
      if (disabled.has(issue.rule)) return;
      const slice = text.slice(issue.start, issue.end);
      // The personal dictionary wins over every rule, including style ones.
      if (dictionary.has(slice.trim().toLowerCase())) return;
      pushIssue(issues, { ...issue, text: slice });
    };

    const add = (start, end, type, message, replacements, rule) => {
      accept({ start, end, type, message, replacements, rule: rule || type });
    };

    // --- misspellings and missing apostrophes ---------------------------
    const wordRe = /\b[A-Za-z][A-Za-z']*\b/g;
    let m;
    while ((m = wordRe.exec(text)) !== null) {
      const raw = m[0];
      const lower = raw.toLowerCase();
      const fix = SPELLING[lower];
      if (!fix) continue;
      // Preserve the writer's capitalisation.
      let replacement = fix;
      if (raw[0] === raw[0].toUpperCase() && raw.slice(1) === raw.slice(1).toLowerCase()) {
        replacement = fix[0].toUpperCase() + fix.slice(1);
      }
      const isApostrophe = fix.includes("'");
      add(m.index, m.index + raw.length,
          isApostrophe ? TYPE.GRAMMAR : TYPE.SPELLING,
          isApostrophe ? `Missing apostrophe: “${fix}”` : `Spelling: “${fix}”`,
          [replacement]);
    }

    // --- repeated words --------------------------------------------------
    const dupeRe = /\b([A-Za-z]+)(\s+)\1\b/gi;
    while ((m = dupeRe.exec(text)) !== null) {
      if (REPEAT_OK.has(m[1].toLowerCase())) continue;
      add(m.index, m.index + m[0].length, TYPE.GRAMMAR,
          `Repeated word: “${m[1]}”`, [m[1]]);
    }

    // --- standalone lowercase "i" ----------------------------------------
    const iRe = /\bi\b(?!['’])/g;
    while ((m = iRe.exec(text)) !== null) {
      add(m.index, m.index + 1, TYPE.GRAMMAR, 'The pronoun “I” is capitalised.', ['I']);
    }

    // --- a / an ----------------------------------------------------------
    const artRe = /\b(a|an)\s+([A-Za-z]+)/gi;
    while ((m = artRe.exec(text)) !== null) {
      const article = m[1].toLowerCase();
      const next = m[2];
      let needsAn;
      if (SPOKEN_AS_WORD.has(next) || SPOKEN_AS_WORD.has(next.toUpperCase())) {
        continue;                       // genuinely reader-dependent; stay quiet
      } else if (isAcronym(next)) {
        needsAn = LETTER_NAME_VOWEL.has(next[0]);
      } else {
        needsAn = /^[aeiou]/i.test(next);
        if (VOWEL_SOUND_EXCEPTIONS_AN.test(next)) needsAn = true;
        if (VOWEL_SOUND_EXCEPTIONS_A.test(next)) needsAn = false;
      }

      if (needsAn && article === 'a') {
        const fixed = m[1] === 'A' ? 'An' : 'an';
        add(m.index, m.index + m[1].length, TYPE.GRAMMAR,
            `Use “${fixed}” before a vowel sound.`, [fixed]);
      } else if (!needsAn && article === 'an') {
        const fixed = m[1] === 'An' ? 'A' : 'a';
        add(m.index, m.index + m[1].length, TYPE.GRAMMAR,
            `Use “${fixed}” before a consonant sound.`, [fixed]);
      }
    }

    // --- spacing around punctuation --------------------------------------
    const spaceBefore = /\s+([,;:!?.])/g;
    while ((m = spaceBefore.exec(text)) !== null) {
      if (text.slice(m.index, m.index + m[0].length).includes('\n')) continue;
      add(m.index, m.index + m[0].length, TYPE.STYLE,
          'Remove the space before punctuation.', [m[1]]);
    }

    const missingSpace = /([,;:])(?=[A-Za-z])/g;
    while ((m = missingSpace.exec(text)) !== null) {
      add(m.index, m.index + 1, TYPE.STYLE, 'Add a space after punctuation.', [m[1] + ' ']);
    }

    const doubleSpace = /(?<=\S) {2,}(?=\S)/g;
    while ((m = doubleSpace.exec(text)) !== null) {
      add(m.index, m.index + m[0].length, TYPE.STYLE, 'Use a single space.', [' ']);
    }

    // --- sentence capitalisation -----------------------------------------
    const sentenceRe = /(^|[.!?]\s+|\n\s*)([a-z])/g;
    while ((m = sentenceRe.exec(text)) !== null) {
      const letterAt = m.index + m[1].length;
      // Skip "etc. foo" and similar: the period belonged to an abbreviation.
      const before = text.slice(Math.max(0, m.index - 14), m.index + 1);
      const abbr = before.match(/([A-Za-z]+)\.\s*$/);
      if (abbr && ABBREVIATIONS.has(abbr[1].toLowerCase())) continue;
      // Dotted forms: p.m., a.m., e.g., i.e., U.S.A.
      if (/(?:\b[A-Za-z]\.){2,}\s*$/.test(before)) continue;
      // An ellipsis usually suspends a sentence rather than ending it:
      // "Hmm... okay" is not a missing capital.
      if (/\.\.+\s*$/.test(before)) continue;
      add(letterAt, letterAt + 1, TYPE.GRAMMAR,
          'Start the sentence with a capital letter.', [m[2].toUpperCase()]);
    }

    /* Phrase corrections run before the style layer and after spelling. The
     * order is the whole reason overlaps resolve sensibly: spelling claims a
     * misspelled word first, then "for all intensive purposes" claims its whole
     * span before `wordiness` can claim "purposes", and only then do the
     * judgement-call rules get what is left. `accept` drops anything landing on
     * a span already taken. */
    if (window.__rbPhrases) {
      window.__rbPhrases.run(text, {
        disabledRules: options.disabledRules || [],
      }, accept);
    }

    // Style and clarity rules run last so a correctness issue always wins the
    // same span: being told a misspelled word is also "wordy" is useless.
    if (options.style !== false && window.__rbRules) {
      window.__rbRules.run(text, {
        dialect: options.dialect || 'us',
        disabledRules: options.disabledRules || [],
        enabledRules: options.enabledRules || [],
        maxSentenceWords: options.maxSentenceWords,
      }, accept);
    }

    issues.sort((a, b) => a.start - b.start);
    return issues;
  }

  /** Apply one issue's replacement, returning the new text and where the
   *  caret should land. */
  function applyIssue(text, issue, replacement) {
    const value = replacement != null ? replacement : issue.replacements[0];
    return {
      text: text.slice(0, issue.start) + value + text.slice(issue.end),
      caret: issue.start + value.length,
      delta: value.length - (issue.end - issue.start),
    };
  }

  /** Shift stored issues after an edit so underlines stay on the right words
   *  without a full re-check. */
  function shiftIssues(issues, at, delta) {
    return issues
      .filter((i) => i.end <= at || i.start >= at)
      .map((i) => (i.start >= at
        ? { ...i, start: i.start + delta, end: i.end + delta }
        : i));
  }

  window.__rbChecker = { check, applyIssue, shiftIssues, dictionarySet, TYPE, SPELLING };
})();
