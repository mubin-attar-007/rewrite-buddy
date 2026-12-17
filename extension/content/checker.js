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
  /* Running twice has to be harmless. These files are injected on demand into
     tabs that were already open when the extension was installed, and Chrome
     then runs its own declarative pass over the same frame as the page
     finishes loading. Without this, that second pass replaced __rbChecker with a
     fresh one -- and live.js, which does have a guard, kept its "already
     asked" flag and never requested the word list again, so spell checking
     quietly died for the rest of the page's life. */
  if (window.__rbChecker) return;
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

  /* Names people type in lower case every day.
   *
   * The word list is built from SCOWL, which is a list of English WORDS. It
   * has never heard of YouTube, and the rule above only skips a word with a
   * capital letter in it -- so "youtube", typed the way everybody types it,
   * reached the spell checker, failed, and came back suggesting "couture".
   * That one underline is enough to persuade somebody the tool is broken,
   * because they know perfectly well how youtube is spelt.
   *
   * Lower case only: anything with a capital is skipped before this.
   */
  const NAMES = new Set([
    // platforms and sites
    'youtube', 'google', 'gmail', 'facebook', 'instagram', 'whatsapp',
    'messenger', 'tiktok', 'snapchat', 'linkedin', 'twitter', 'reddit',
    'pinterest', 'telegram', 'discord', 'slack', 'zoom', 'skype', 'twitch',
    'vimeo', 'wikipedia', 'wordpress', 'shopify', 'quora', 'tumblr',
    'netflix', 'spotify', 'hulu', 'disney', 'amazon', 'ebay', 'etsy',
    'paypal', 'venmo', 'stripe', 'uber', 'lyft', 'airbnb', 'doordash',
    'yelp', 'tripadvisor', 'booking', 'expedia', 'alibaba', 'aliexpress',
    // software and services
    'github', 'gitlab', 'bitbucket', 'jira', 'confluence', 'trello',
    'asana', 'notion', 'figma', 'canva', 'dropbox', 'onedrive', 'icloud',
    'outlook', 'sharepoint', 'salesforce', 'hubspot', 'mailchimp',
    'quickbooks', 'photoshop', 'illustrator', 'autocad', 'matlab',
    'wordstar', 'evernote', 'onenote', 'grammarly', 'duolingo', 'coursera',
    'udemy', 'khanacademy',
    // devices, platforms, makers
    'iphone', 'ipad', 'ipod', 'imac', 'macbook', 'airpods', 'android',
    'samsung', 'xiaomi', 'huawei', 'oneplus', 'motorola', 'nokia', 'lenovo',
    'asus', 'acer', 'toshiba', 'logitech', 'bluetooth', 'wifi', 'usb',
    'playstation', 'xbox', 'nintendo', 'nvidia', 'intel', 'macos', 'ios',
    'linux', 'ubuntu', 'debian', 'fedora', 'android', 'chromebook',
    // browsers and apps
    'chrome', 'firefox', 'safari', 'opera', 'brave', 'chromium',
    // AI
    'chatgpt', 'openai', 'anthropic', 'gemini', 'copilot', 'midjourney',
    'huggingface', 'deepseek', 'perplexity',
    // developer words that are ordinary prose for a lot of people
    'javascript', 'typescript', 'nodejs', 'npm', 'json', 'html', 'css',
    'sql', 'nosql', 'mongodb', 'postgres', 'postgresql', 'mysql', 'sqlite',
    'redis', 'docker', 'kubernetes', 'jenkins', 'terraform', 'ansible',
    'django', 'flask', 'laravel', 'symfony', 'jquery', 'webpack', 'eslint',
    'graphql', 'oauth', 'api', 'apis', 'url', 'urls', 'cdn', 'saas',
    'backend', 'frontend', 'fullstack', 'devops', 'wifi', 'app', 'apps',
    'login', 'logout', 'signup', 'username', 'filename', 'hostname',
    'timestamp', 'changelog', 'readme', 'repo', 'repos', 'async',
    'config', 'configs', 'env', 'dev', 'prod', 'admin', 'auth',
    'blockchain', 'bitcoin', 'ethereum', 'crypto', 'nft', 'metaverse',
  ]);

  /* Words carrying an apostrophe where English never puts one.
   *
   * French and Italian elide onto the next word -- l'optimisme, d'accord,
   * dell'arte -- and the result is a single token of nothing but letters and
   * an apostrophe, which is exactly the shape of an English contraction. One
   * quoted French phrase in an English essay would otherwise collect an
   * underline per word.
   */
  function isElision(word) {
    /* An English contraction has a SHORT tail: 't, 's, 'd, 'm, 're, 've,
     * 'll. A Romance elision is followed by a whole word -- l'optimisme,
     * dell'arte -- so a tail of three letters or more is the giveaway.
     * It also catches o'clock and y'all, which costs nothing: the only
     * consequence of skipping a word here is that it is not underlined. */
    return /'[a-z]{3,}/.test(word);
  }

  const TYPE = { SPELLING: 'spelling', GRAMMAR: 'grammar', STYLE: 'style' };

  /* ----------------------------- the word list ---------------------------- */

  /* The dictionary is deliberately not in this file. It lives in the service
   * worker and is handed over on request, because content scripts run in every
   * frame of every page: a 330KB word list loaded thirty times for one page of
   * adverts is pure waste. live.js asks for it the first time somebody puts a
   * caret in a text box.
   *
   * Until it arrives, the SPELLING table above is the entire spell checker.
   * That is the right way round: a checker that is briefly less thorough is
   * fine, a checker that is briefly wrong is not.
   */
  const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';
  const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

  /** word -> frequency tier (0 commonest), or null before the list arrives. */
  let words = null;

  /** Unpack the generated list. tools/build_dictionary.py writes each entry as
   *  <shared-prefix-length><frequency-tier><rest-of-word>, both numbers one
   *  base-36 digit, sharing the previous word's prefix to halve the size.
   *
   *  `expected` is the word count the sender claims, and it is checked. A
   *  half-delivered list is the worst thing that could happen here: every word
   *  missing from it becomes a red underline under a word that is spelled
   *  perfectly well. Better to refuse it and carry on with the typo table,
   *  which is never wrong, only less thorough. Returns the number of words
   *  loaded, or 0 if nothing was.
   */
  function loadDictionary(encoded, expected) {
    if (typeof encoded !== 'string' || !encoded) return 0;
    const map = new Map();
    let previous = '';
    for (const token of encoded.split(' ')) {
      if (token.length < 3) continue;
      const shared = B36.indexOf(token[0]);
      const tier = B36.indexOf(token[1]);
      if (shared < 0 || tier < 0) continue;
      const word = previous.slice(0, shared) + token.slice(2);
      map.set(word, tier);
      previous = word;
    }
    if (typeof expected === 'number' && map.size !== expected) return 0;
    if (!map.size) return 0;
    words = map;
    return map.size;
  }

  /** True once a word list is loaded, so callers can avoid asking twice. */
  function hasDictionary() {
    return words !== null;
  }

  /* The apostrophe forms the word list itself does not carry. Possessives and
   * most contractions come out of a rule below; these are the ones no rule
   * reaches, because the stem is not a word on its own ("ca" in "can't"). */
  const CONTRACTED = new Set([
    "don't", "doesn't", "didn't", "won't", "wouldn't", "can't", "couldn't",
    "shouldn't", "mustn't", "isn't", "aren't", "wasn't", "weren't", "haven't",
    "hasn't", "hadn't", "needn't", "shan't", "mightn't", "oughtn't",
    "daren't", "ain't", "o'clock", "y'all", "ma'am", "'tis", "'twas",
    "e'er", "ne'er", "shouldn't've", "let's",
  ]);
  const CLITICS = ["'re", "'ve", "'ll", "'d", "'m", "'s"];

  /* Days and months, which the word list does not hold because it is a
   * dictionary and these are proper nouns. Without this, "see you on tuesday"
   * reports "tuesday is not in the dictionary" and offers nothing, when the
   * correction is obvious and worth making.
   *
   * Only the unambiguous ones are here. "March", "May", "August" and
   * "November" are ordinary English words as well, so the list already holds
   * them and they never reach this check -- which is exactly what should
   * happen, because "we march at dawn" is not a capitalisation error. */
  const ALWAYS_CAPITAL = new Set([
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
    'january', 'february', 'april', 'june', 'july', 'september', 'october',
    'december',
  ]);

  /** Is this an English word? */
  function isKnown(word) {
    if (!words) return true;            // nothing loaded: claim nothing
    if (words.has(word)) return true;
    if (!word.includes("'")) return false;
    if (CONTRACTED.has(word)) return true;
    // "the workflow's owner", "you're", "they'll", "I'd" -- a known stem plus
    // a clitic. Also "the owners' meeting", where the apostrophe is last.
    for (const clitic of CLITICS) {
      if (word.endsWith(clitic) && words.has(word.slice(0, -clitic.length))) return true;
    }
    if (word.endsWith("'") && words.has(word.slice(0, -1))) return true;
    return false;
  }

  /** How common a word is, 0 for the commonest. Falls back through the forms
   *  the list does not carry, so "what's" is rated by how common "what" is. */
  function tierOf(word) {
    if (!words) return 18;
    if (words.has(word)) return words.get(word);
    /* The stem is tried before the apostrophe is simply dropped, because the
     * list is built from web text and contains the careless spelling too:
     * "what's" must be rated by "what", not by the rare junk entry "whats". */
    for (const clitic of CLITICS) {
      if (word.endsWith(clitic)) {
        const stem = word.slice(0, -clitic.length);
        if (words.has(stem)) return words.get(stem);
      }
    }
    const bare = word.replace(/'/g, '');
    if (words.has(bare)) return words.get(bare);
    return 18;
  }

  /** Every word one edit away: a deletion, transposition, replacement or
   *  insertion. Norvig's algorithm -- generate, then keep only real words. */
  function edits1(word) {
    const out = new Set();
    for (let i = 0; i <= word.length; i++) {
      const head = word.slice(0, i);
      const tail = word.slice(i);
      if (tail) {
        out.add(head + tail.slice(1));
        if (tail.length > 1) out.add(head + tail[1] + tail[0] + tail.slice(2));
      }
      for (const letter of LETTERS) {
        if (tail) out.add(head + letter + tail.slice(1));
        out.add(head + letter + tail);
      }
    }
    out.delete(word);
    return out;
  }

  /** The likeliest corrections for a word, commonest English first.
   *
   *  `deep` allows the search two edits out, which costs the square of what
   *  one edit costs. The caller decides, because the budget belongs to the
   *  whole field: a paragraph with fifty unknown words cannot afford it.
   */
  function suggest(word, max = 3, deep = true) {
    if (!words || !word) return [];
    const found = new Map();
    const consider = (candidate) => {
      /* The typo table is consulted first, and wins. A candidate that is
       * itself a known typo points at the word the writer meant, and that
       * beats a word the frequency list happens to contain: the list is built
       * from web text, so "whats" is in it, and without this "wahts" would be
       * corrected to "wants" rather than to "what's".
       */
      const fix = SPELLING[candidate];
      if (fix) {
        /* Rated by how common the word it points at is, not by a flat bonus.
         * A flat bonus would rank "seperated" -> "separated" above a direct
         * hit on "separate", which is plainly not what the writer of
         * "seperate" meant. */
        if (!found.has(fix)) found.set(fix, tierOf(fix));
        return;
      }
      const tier = words.get(candidate);
      if (tier !== undefined && !found.has(candidate)) found.set(candidate, tier);
    };

    const near = edits1(word);
    for (const candidate of near) consider(candidate);
    /* Two edits out, but only for shortish words and only when one edit found
     * nothing: the candidate set grows with the square of the word's length. */
    if (deep && !found.size && word.length <= 9) {
      for (const first of near) {
        for (const second of edits1(first)) consider(second);
      }
    }
    return [...found.entries()]
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .slice(0, max)
      .map(([candidate]) => candidate);
  }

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

    // --- words that are not words ----------------------------------------
    /* Almost all of this is reasons NOT to underline something. The list is
     * English; a page is full of perfectly good text it has never heard of --
     * names, acronyms, code, other languages -- and every one of those wrongly
     * underlined is a reason somebody turns the extension off. So each guard
     * below removes a category we cannot judge, and what is left is the narrow
     * case we can: an ordinary lower-case word that is not English.
     */
    if (words && !disabled.has(TYPE.SPELLING)) {
      // Matches letters in any script, so that a non-English word is seen
      // whole and skipped rather than matched in ASCII pieces -- the "caf" of
      // "café" must never be underlined.
      const anyWord = /[\p{L}\p{M}][\p{L}\p{M}'\u2019]*/gu;
      const unknown = [];
      let considered = 0;
      while ((m = anyWord.exec(text)) !== null) {
        const raw = m[0];
        const start = m.index;
        const end = start + raw.length;
        const before = start > 0 ? text[start - 1] : '';
        const after = end < text.length ? text[end] : '';

        // Part of an identifier, a number or a path: "covid19", "snake_case",
        // "src/main", "config.yaml". Not prose, so not ours to judge.
        if (/[0-9_/\\]/.test(before) || /[0-9_/\\]/.test(after)) continue;
        if (before === '.' && /[A-Za-z0-9]/.test(text[start - 2] || '')) continue;

        const word = raw.replace(/\u2019/g, "'");
        // Outside a-z the list cannot speak: "café", "naïve", "Привет".
        if (!/^[A-Za-z']+$/.test(word)) continue;
        /* A capital letter anywhere is disqualifying. A word that starts with
         * one is far more often a name than a typo -- "Dana", "Acme", "Lisbon"
         * -- and one with a capital inside is an acronym or an identifier --
         * "NASA", "iPhone", "getUserName". Capitalised typos are still caught,
         * by the typo table above, which does not consult the word list.
         * Everything that reaches the dictionary is therefore lower case. */
        if (/[A-Z]/.test(word)) continue;
        if (word.replace(/'/g, '').length < 3) continue;
        // Stretched for effect: "sooo", "ahhh", "hmmm".
        if (/(.)\1\1/.test(word)) continue;
        if (ABBREVIATIONS.has(word)) continue;
        if (NAMES.has(word)) continue;
        if (isElision(word)) continue;

        considered += 1;
        if (isKnown(word)) continue;
        unknown.push({ raw, start, end, word });
      }

      /* Suggestions are the expensive part: each one walks every word a
       * single edit away. The number of unknown words, meanwhile, is
       * unbounded -- paste a page of German and there are two thousand of
       * them, and searching for all two thousand took a second and a half of
       * blocked main thread on every keystroke.
       *
       * So the search runs for a bounded number of them and the rest are
       * reported without a suggestion. Nobody is reading the four hundredth
       * underline's suggested fix, and a suggestion nobody reads is not worth
       * a frozen tab.
       */
      const SUGGEST_LIMIT = 80;
      /* Every Nth, not the first 80. The gate below reads this list's hit rate
       * as an estimate for the whole text, and the first 80 unknown words of a
       * document are a positional prefix rather than a sample of it: a message
       * that opens with a run of ordinary typos and then continues in French
       * would have cleared the gate on the strength of its opening. A stride
       * costs exactly the same and estimates the whole population.
       *
       * Nothing the user sees depends on which ones were searched: live.js
       * searches on demand for whichever word they actually click. */
      const stride = Math.max(1, Math.ceil(unknown.length / SUGGEST_LIMIT));
      const sampled = unknown.filter((_, i) => i % stride === 0);
      /* Searching two edits out costs the square of one, so it is only
       * affordable while the unknown words are few -- which is the case for
       * text that is English with typos in it, and not the case for text that
       * is not English at all. */
      const deep = unknown.length <= 8;
      for (const found of unknown) found.fixes = [];
      for (const found of sampled) found.fixes = suggest(found.word, 3, deep);

      /* A wall of red underlines across somebody's French is worse than no
       * help at all, so text that is not English is left alone. Three things
       * have to agree first, because the competing reading -- English, badly
       * typed -- is the one this whole file exists to help with.
       *
       * The telling signal is the third. A typo has a real word one edit away,
       * because that is what makes it a typo; a French word usually does not.
       * Measured over a paragraph each of French, Spanish, German, the same
       * paragraph in English, and that paragraph with a typo in every third
       * word:
       *
       *            unknown/words   stranded/unknown
       *   French       0.46             0.25
       *   Spanish      0.91             0.34
       *   German       0.91             0.32
       *   typed badly  0.34             0.00
       *   clean        0.00               --
       *
       * Hence the gates below. They are thresholds fitted to a handful of
       * samples, so they are set to fail towards checking the text: being
       * wrong that way shows somebody an underline they did not want, and
       * being wrong the other way silently stops doing the job.
       */
      const stranded = sampled.filter((u) => !u.fixes.length).length;
      const notEnglish = considered >= 25
        && unknown.length / considered > 0.40
        && stranded / sampled.length > 0.15;

      if (!notEnglish) {
        for (const { raw, start, end, word, fixes } of unknown) {
          if (ALWAYS_CAPITAL.has(word)) {
            const capital = word[0].toUpperCase() + word.slice(1);
            add(start, end, TYPE.GRAMMAR,
                `Needs a capital: \u201c${capital}\u201d`, [capital], TYPE.SPELLING);
            continue;
          }
          add(start, end, TYPE.SPELLING,
              fixes.length
                ? `Spelling: \u201c${fixes[0]}\u201d`
                : `\u201c${raw}\u201d is not in the dictionary.`,
              fixes, TYPE.SPELLING);
        }
      }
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
    /* Found by walking back from the punctuation, not forward from the space.
     * The obvious /\s+([,;:!?.])/ reads a run of whitespace greedily and then
     * backtracks through all of it looking for the punctuation, once per
     * starting position -- so a field holding a few thousand blank lines took
     * the best part of a second to check, every keystroke. Walking back
     * touches each space once. */
    const WS = /\s/;
    const LETTER = /[A-Za-z]/;
    // Only ever between two letters: "o'clock", "e-mail". A trailing one
    // belongs to the punctuation after the word, not to the word.
    const JOINER = /['\u2019-]/;
    const punctuation = /[,;:!?.]/g;
    while ((m = punctuation.exec(text)) !== null) {
      let from = m.index;
      while (from > 0 && WS.test(text[from - 1])) from -= 1;
      if (from === m.index) continue;
      /* A run that reaches back through a line break is that line's
       * indentation, not a gap before a comma, and "remove the space" would
       * silently unindent the line. Walking back over spaces and tabs alone
       * is NOT the same test: it stops AT the newline and so reports exactly
       * the indentation we must not touch. */
      if (text.slice(from, m.index).includes('\n')) continue;
      add(from, m.index + 1, TYPE.STYLE,
          'Remove the space before punctuation.', [m[0]]);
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
    /* One pass over the characters rather than /(^|[.!?]\s+|\n\s*)([a-z])/,
     * for the same reason as the rule above: both of that pattern's
     * whitespace runs backtrack across the whole of a long run of blank
     * lines. The semantics are unchanged -- a sentence starts at the
     * beginning of the text, at the beginning of a line, or after . ! or ?
     * followed by at least one space. */
    let boundary = 'start';   // 'start' | 'line' | 'stop' | null
    let spaced = false;       // whitespace seen since that boundary
    /* The last character that was not whitespace. The three guards below all
     * ask the same question -- did a word end in a period just before this gap
     * -- so they have to look at the end of the word, not at the start of the
     * gap. Measuring from the newline instead put "approx." out of the window
     * once the blank lines between the two were long enough, and correct prose
     * got a red underline. */
    let lastSolid = -1;
    /* Newlines in the gap we are currently crossing. One is a line break
     * inside a paragraph -- "we spoke with Dr." wrapping before "smith" -- and
     * the abbreviation still reaches over it. Two is a paragraph break, and
     * nothing reaches over that: without this, an "etc." ending one paragraph
     * excused a missing capital at the start of the next, however far away. */
    let gapLines = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\n') { boundary = 'line'; spaced = false; gapLines += 1; continue; }
      if (WS.test(ch)) { spaced = true; continue; }
      if (ch === '.' || ch === '!' || ch === '?') {
        boundary = 'stop'; spaced = false; lastSolid = i; gapLines = 0; continue;
      }
      const opensSentence = (boundary === 'start' && !spaced)
        || boundary === 'line'
        || (boundary === 'stop' && spaced);
      boundary = null;
      spaced = false;
      const endedAt = lastSolid;
      const crossed = gapLines;
      lastSolid = i;
      gapLines = 0;
      if (!opensSentence || ch < 'a' || ch > 'z') continue;

      // Skip "etc. foo" and similar: the period belonged to an abbreviation.
      const before = (endedAt < 0 || crossed > 1)
        ? '' : text.slice(Math.max(0, endedAt - 14), endedAt + 1);
      const abbr = before.match(/([A-Za-z]+)\.\s*$/);
      if (abbr && ABBREVIATIONS.has(abbr[1].toLowerCase())) continue;
      // Dotted forms: p.m., a.m., e.g., i.e., U.S.A.
      if (/(?:\b[A-Za-z]\.){2,}\s*$/.test(before)) continue;
      // An ellipsis usually suspends a sentence rather than ending it:
      // "Hmm... okay" is not a missing capital.
      if (/\.\.+\s*$/.test(before)) continue;
      /* The whole word, not just its first letter. The correction is the
       * same one either way, but a one-character underline under the "t" of
       * "the", on a card offering "T", reads like some stranger suggestion
       * that happens to be a letter. "the -> The" is what was meant, and it
       * is what every other proofreader shows. */
      let end = i + 1;
      while (end < text.length
             && (LETTER.test(text[end])
                 || (JOINER.test(text[end]) && LETTER.test(text[end + 1] || '')))) {
        end += 1;
      }
      add(i, end, TYPE.GRAMMAR, 'Start the sentence with a capital letter.',
          [ch.toUpperCase() + text.slice(i + 1, end)]);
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

  window.__rbChecker = {
    check, applyIssue, shiftIssues, dictionarySet, TYPE, SPELLING,
    loadDictionary, hasDictionary, isKnown, suggest, edits1,
    /* Declared here, the way rules.js and phrases.js declare theirs, so the
       options page can offer a switch for it. A word list is a judgement call
       like any other rule: somebody writing code in a comment box wants the
       underlines off without losing the style checks as well. */
    RULE_IDS: ['spelling'],
  };
})();
