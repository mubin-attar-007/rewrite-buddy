/* Tone detection.
 *
 * Reads the text and reports how it is likely to come across: friendly,
 * formal, tentative, urgent and so on. Grammarly does this on a server. This
 * does it here, in the page, from countable signals in the text itself — which
 * means it is instant, free, works offline and never uploads a word of what
 * you wrote. The cost of that choice is honesty about what it is: a lexical
 * read, not comprehension. It does not detect sarcasm and it cannot know your
 * relationship with the reader.
 *
 * The shape is deliberate. Five continuous dimensions are measured first, then
 * labels are derived from them. Measuring straight to labels would mean every
 * new label needed its own detector and the thresholds would drift apart; this
 * way the labels are a thin, testable projection of five numbers, and the
 * numbers are what the tests pin down.
 *
 * Exposed as window.__rbTone.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbTone) return;
  /* A tone read on a sentence fragment is noise. Grammarly waits for a few
   * lines too. Below this we say how many more words we need rather than
   * guessing, because a label that flips every keystroke teaches the user to
   * distrust the whole feature. */
  const MIN_WORDS = 20;

  /* Each dimension runs -1..+1. The names are the positive direction. */
  const DIMENSIONS = ['formality', 'confidence', 'warmth', 'directness', 'positivity'];

  /* ------------------------------- lexicons -------------------------------- */

  /* Casual register. Not errors — plenty of good writing is casual. */
  const CASUAL_WORDS = [
    'gonna', 'wanna', 'gotta', 'kinda', 'sorta', 'dunno', 'yeah', 'yep', 'nope',
    'ok', 'okay', 'cool', 'awesome', 'super', 'totally', 'stuff', 'things',
    'guys', 'folks', 'huge', 'tons', 'loads', 'bunch', 'nuts', 'crazy', 'weird',
    'anyway', 'anyways', 'basically', 'honestly', 'literally', 'whatever',
    'pretty', 'really', 'lol', 'btw', 'fyi', 'asap', 'hey', 'hi', 'yay',
  ];

  /* Formal register: connectives and verbs that mark careful, written English. */
  const FORMAL_WORDS = [
    'however', 'therefore', 'moreover', 'furthermore', 'nevertheless',
    'nonetheless', 'consequently', 'accordingly', 'hence', 'thus', 'whereas',
    'notwithstanding', 'albeit', 'hereby', 'herein', 'aforementioned',
    'pursuant', 'utilize', 'commence', 'ascertain', 'endeavour', 'endeavor',
    'facilitate', 'subsequently', 'prior', 'regarding',
    'concerning', 'additionally', 'respectfully', 'sincerely', 'regards',
    'kindly', 'request', 'inquiry', 'correspondence', 'shall',
  ];

  /* Softeners. Any one is fine; a pile of them reads as unsure. */
  const TENTATIVE_WORDS = [
    'maybe', 'perhaps', 'possibly', 'probably', 'might', 'could', 'may',
    'somewhat', 'fairly', 'rather', 'arguably', 'apparently', 'seemingly',
    'presumably', 'roughly', 'approximately', 'relatively', 'slightly',
    'guess', 'suppose', 'hopefully', 'unsure', 'unclear',
    'seems', 'seem', 'appears', 'appear', 'tend', 'tends', 'suggest', 'suggests',
  ];

  /* Multi-word hedges carry more weight than a single modal. */
  const TENTATIVE_PHRASES = [
    'i think', 'i believe', 'i feel', 'in my opinion', 'it seems', 'i would say',
    'i could be wrong', 'correct me if', 'not sure', "i'm not sure", 'if that makes sense',
    'just wondering', 'a bit of a', 'kind of', 'sort of', 'more or less',
    'if possible', 'if you want', 'i was wondering', 'does that work',
  ];

  const CONFIDENT_WORDS = [
    'will', 'must', 'clearly', 'certainly', 'definitely', 'undoubtedly',
    'absolutely', 'always', 'never', 'guarantee', 'guaranteed', 'proven',
    'confident', 'ensure', 'require', 'required', 'need', 'expect', 'decided',
    'committed', 'know', 'certain', 'precisely', 'exactly', 'indeed',
  ];

  const WARM_WORDS = [
    'please', 'thanks', 'thank', 'welcome', 'glad', 'happy', 'appreciate',
    'grateful', 'sorry', 'hope', 'love', 'enjoy', 'congratulations', 'congrats',
    'wonderful', 'lovely', 'kind', 'care', 'support', 'together', 'team',
    'help', 'helpful', 'friend', 'cheers', 'excited', 'delighted', 'pleasure',
  ];

  /* Openings only. `sincerely`, `regards` and `best` are sign-offs and belong
   * to the formal list; having them here made a formal letter read as casual. */
  const GREETINGS = [
    'hi', 'hey', 'hello', 'dear', 'morning', 'afternoon', 'evening',
    'greetings', 'cheers',
  ];

  /* Evaluative words only. `confirm`, `approved`, `ready` and `works` were in
   * here and they are process vocabulary, not sentiment -- they made every
   * ordinary status update read as Optimistic. */
  const POSITIVE_WORDS = [
    'good', 'great', 'excellent', 'perfect', 'better', 'best', 'improve',
    'improved', 'success', 'successful', 'win', 'won', 'strong', 'useful',
    'valuable', 'opportunity', 'progress', 'solved', 'nice', 'brilliant',
    'outstanding', 'achieved', 'benefit', 'pleased', 'impressive', 'smooth',
  ];

  /* `no`, `not` and `never` are negation, not negativity -- "this does not
   * apply" is neutral prose, and `not` is among the commonest words there is.
   * `never` also sits in CONFIDENT_WORDS, so counting it here fought itself. */
  const NEGATIVE_WORDS = [
    'bad', 'worse', 'worst', 'fail', 'failed', 'failure', 'problem', 'problems',
    'issue', 'issues', 'broken', 'wrong', 'error', 'errors', 'bug', 'bugs',
    'delay', 'delayed', 'blocked', 'blocker', 'risk', 'risky', 'concern',
    'concerned', 'worried', 'worry', 'unfortunately', 'cannot', 'unable',
    'difficult', 'confusing', 'confused', 'disappointed', 'frustrating',
    'frustrated', 'wasted', 'reject', 'rejected', 'denied',
    'complaint', 'angry', 'upset', 'sadly', 'regret',
  ];

  /* `now` and `today` were here and they are ordinary time words -- "now that
   * we know" is not a deadline. Urgency has to be stated, not inferred. */
  const URGENT_WORDS = [
    'urgent', 'urgently', 'asap', 'immediately', 'deadline',
    'critical', 'emergency', 'blocker', 'blocking', 'overdue', 'escalate',
    'escalated', 'priority', 'rush', 'hurry',
  ];

  /* Set lookups, built once. Membership is checked per word. */
  const SETS = {
    casual: new Set(CASUAL_WORDS),
    formal: new Set(FORMAL_WORDS),
    tentative: new Set(TENTATIVE_WORDS),
    confident: new Set(CONFIDENT_WORDS),
    warm: new Set(WARM_WORDS),
    greeting: new Set(GREETINGS),
    positive: new Set(POSITIVE_WORDS),
    negative: new Set(NEGATIVE_WORDS),
    urgent: new Set(URGENT_WORDS),
  };

  /* Contractions mark spoken register. Matching the apostrophe form directly is
   * more reliable than a word list, and covers the curly apostrophe too. */
  const CONTRACTION = /\b[A-Za-z]+['’](?:t|s|re|ve|ll|d|m)\b/g;

  /* Three or more capitals in a row that is not a known acronym shape reads as
   * shouting. Single capitals and two-letter forms are far too common. */
  const SHOUT = /\b[A-Z]{3,}\b/g;

  /* ------------------------------ measurement ------------------------------ */

  function wordList(text) {
    const m = String(text || '').match(/[A-Za-z'’]+/g);
    return m ? m.map((w) => w.toLowerCase()) : [];
  }

  function countPhrases(lower, phrases) {
    let n = 0;
    for (const p of phrases) {
      let from = 0;
      for (;;) {
        const at = lower.indexOf(p, from);
        if (at === -1) break;
        n += 1;
        from = at + p.length;
      }
    }
    return n;
  }

  /** Raw, un-normalised counts. Kept on the result so a reader can see exactly
   *  why a label appeared — a tone badge that cannot be interrogated is just a
   *  mood ring. */
  function signals(text) {
    const str = String(text || '');
    const lower = str.toLowerCase();
    const w = wordList(str);

    const hit = {};
    for (const key of Object.keys(SETS)) hit[key] = 0;
    for (const word of w) {
      for (const key of Object.keys(SETS)) {
        if (SETS[key].has(word)) hit[key] += 1;
      }
    }

    const sentenceList = window.__rbMetrics
      ? window.__rbMetrics.sentences(str)
      : str.split(/[.!?]+/).filter((s) => s.trim());
    const sentenceCount = Math.max(1, sentenceList.length);

    /* Passive voice and wordiness come from the rule engine's own patterns, so
     * the tone read and the blue underlines can never disagree about what
     * counts as indirect. */
    let passive = 0;
    let wordy = 0;
    if (window.__rbRules) {
      const re = new RegExp(window.__rbRules.PASSIVE.source, 'gi');
      let m;
      while ((m = re.exec(str))) passive += 1;
      wordy = countPhrases(lower, Object.keys(window.__rbRules.WORDY));
    }

    return {
      words: w.length,
      sentences: sentenceCount,
      wordsPerSentence: w.length / sentenceCount,
      contractions: (str.match(CONTRACTION) || []).length,
      exclamations: (str.match(/!/g) || []).length,
      questions: (str.match(/\?/g) || []).length,
      shouting: (str.match(SHOUT) || []).length,
      secondPerson: w.filter((x) => x === 'you' || x === 'your' || x === "you're" || x === 'yours').length,
      firstPersonPlural: w.filter((x) => x === 'we' || x === 'our' || x === 'us' || x === "we're").length,
      firstPersonSingular: w.filter((x) => x === 'i' || x === 'my' || x === 'me' || x === "i'm").length,
      tentativePhrases: countPhrases(lower, TENTATIVE_PHRASES),
      passive,
      wordy,
      ...hit,
    };
  }

  /* A signal's influence is its rate per 100 words, so a long email and a short
   * one are judged the same way. `per` saturates: the difference between two
   * hedges and three matters, between twelve and thirteen it does not. */
  function rate(n, words) {
    if (!words) return 0;
    return (n / words) * 100;
  }

  /** Squash a rate into 0..1 with diminishing returns. `half` is the rate that
   *  produces 0.5, which makes the constants below readable as "this many per
   *  hundred words is a moderate amount". */
  function saturate(value, half) {
    if (value <= 0) return 0;
    return value / (value + half);
  }

  function clamp(v) {
    return Math.max(-1, Math.min(1, v));
  }

  function dimensions(s) {
    const n = s.words;
    const r = (x) => rate(x, n);

    /* --- formality: careful written English vs. speech on paper --- */
    const formalPull = saturate(r(s.formal) * 1.0, 1.6);
    const casualPull = saturate(
      r(s.casual) * 1.0 + r(s.contractions) * 0.9 + r(s.exclamations) * 0.8
      + r(s.shouting) * 1.2 + r(s.greeting) * 0.4, 2.2);
    const formality = clamp(formalPull - casualPull);

    /* --- confidence: asserting vs. hedging --- */
    const sure = saturate(r(s.confident) * 1.0, 2.6);
    const unsure = saturate(
      r(s.tentative) * 0.8 + r(s.tentativePhrases) * 2.4, 2.0);
    const confidence = clamp(sure - unsure);

    /* --- warmth: addressed to a person vs. addressed to no one --- */
    const warmPull = saturate(
      r(s.warm) * 1.2 + r(s.greeting) * 0.8 + r(s.secondPerson) * 0.5
      + r(s.firstPersonPlural) * 0.4 + r(s.exclamations) * 0.5, 3.2);
    /* Nothing is "anti-warm" by itself. Distance is the absence of warmth plus
     * the hallmarks of writing with no reader in mind. */
    const coldPull = saturate(r(s.passive) * 1.1 + r(s.formal) * 0.35, 3.0);
    const warmth = clamp(warmPull - coldPull * 0.8);

    /* --- directness: says it vs. circles it --- */
    const longSentence = saturate(Math.max(0, s.wordsPerSentence - 18), 12);
    const indirect = saturate(r(s.passive) * 1.3 + r(s.wordy) * 1.6, 2.4) * 0.75
      + longSentence * 0.45;
    const direct = saturate(r(s.confident) * 0.7, 3.0) * 0.5
      + (s.wordsPerSentence <= 14 ? 0.3 : 0);
    const directness = clamp(direct - indirect);

    /* --- positivity --- */
    const pos = saturate(r(s.positive) * 1.0 + r(s.exclamations) * 0.4, 3.4);
    const neg = saturate(r(s.negative) * 1.0 + r(s.urgent) * 0.5, 3.4);
    const positivity = clamp(pos - neg);

    return { formality, confidence, warmth, directness, positivity };
  }

  /* --------------------------------- labels -------------------------------- */

  /* Ordered by how much a reader would notice it. Each test gets the dimension
   * vector and the raw signals. `weight` only ranks labels against each other. */
  const LABELS = [
    { id: 'urgent', label: 'Urgent', emoji: '\u{26A1}',
      test: (d, s) => rate(s.urgent, s.words) >= 1.6 && s.urgent >= 2,
      weight: (d, s) => 0.6 + saturate(rate(s.urgent, s.words), 3) },
    { id: 'shouty', label: 'Shouting', emoji: '\u{1F4E3}',
      test: (d, s) => s.shouting >= 2 && rate(s.shouting, s.words) >= 2,
      weight: (d, s) => 0.55 + saturate(rate(s.shouting, s.words), 4) },
    { id: 'formal', label: 'Formal', emoji: '\u{1F3A9}',
      test: (d) => d.formality >= 0.22, weight: (d) => d.formality },
    { id: 'casual', label: 'Casual', emoji: '\u{1F44B}',
      test: (d) => d.formality <= -0.22, weight: (d) => -d.formality },
    { id: 'friendly', label: 'Friendly', emoji: '\u{1F60A}',
      test: (d) => d.warmth >= 0.25, weight: (d) => d.warmth },
    { id: 'detached', label: 'Detached', emoji: '\u{1F9CA}',
      test: (d) => d.warmth <= -0.22, weight: (d) => -d.warmth },
    { id: 'confident', label: 'Confident', emoji: '\u{1F4AA}',
      test: (d) => d.confidence >= 0.25, weight: (d) => d.confidence },
    { id: 'tentative', label: 'Tentative', emoji: '\u{1F914}',
      test: (d) => d.confidence <= -0.25, weight: (d) => -d.confidence },
    /* 0.35, not 0.3: with the short-sentence bonus at 0.3, a threshold of
       0.3 labelled any text made of short sentences Direct on its own. */
    { id: 'direct', label: 'Direct', emoji: '\u{27A1}\u{FE0F}',
      test: (d) => d.directness >= 0.35, weight: (d) => d.directness * 0.9 },
    { id: 'roundabout', label: 'Roundabout', emoji: '\u{1F300}',
      test: (d) => d.directness <= -0.35, weight: (d) => -d.directness * 0.9 },
    { id: 'optimistic', label: 'Optimistic', emoji: '\u{1F642}',
      test: (d) => d.positivity >= 0.3, weight: (d) => d.positivity * 0.85 },
    { id: 'concerned', label: 'Concerned', emoji: '\u{1F61F}',
      test: (d) => d.positivity <= -0.3, weight: (d) => -d.positivity * 0.85 },
    { id: 'curious', label: 'Curious', emoji: '\u{2753}',
      test: (d, s) => s.questions >= 2 && rate(s.questions, s.words) >= 2.5,
      weight: (d, s) => 0.45 + saturate(rate(s.questions, s.words), 6) },
  ];

  const NEUTRAL = { id: 'neutral', label: 'Neutral', emoji: '\u{1F610}', strength: 0 };

  /* Three is the most a reader takes in at a glance, and it is what Grammarly
   * shows. Beyond that the badge becomes a word cloud. */
  const MAX_LABELS = 3;

  /* Pairs that cannot both be true of one piece of writing. Without this,
   * borderline text can report "Formal" and "Casual" together and the whole
   * read loses credibility. The stronger one survives. */
  const EXCLUSIVE = [
    ['formal', 'casual'],
    ['confident', 'tentative'],
    ['friendly', 'detached'],
    ['direct', 'roundabout'],
    ['optimistic', 'concerned'],
  ];

  function labelsFor(d, s) {
    let hits = LABELS
      .filter((l) => l.test(d, s))
      .map((l) => ({
        id: l.id, label: l.label, emoji: l.emoji,
        strength: Math.max(0, Math.min(1, l.weight(d, s))),
      }))
      .sort((a, b) => b.strength - a.strength);

    for (const [a, b] of EXCLUSIVE) {
      const ia = hits.findIndex((h) => h.id === a);
      const ib = hits.findIndex((h) => h.id === b);
      if (ia !== -1 && ib !== -1) {
        const drop = hits[ia].strength >= hits[ib].strength ? b : a;
        hits = hits.filter((h) => h.id !== drop);
      }
    }

    return hits.length ? hits.slice(0, MAX_LABELS) : [{ ...NEUTRAL }];
  }

  /* ------------------------------ goal matching ---------------------------- */

  /* What the chosen goal profile implies the tone should be. Only the
   * dimensions a goal actually speaks to are listed: claiming a goal of
   * "convince" implies warmth would be inventing a rule nobody agreed to. */
  const GOAL_TARGETS = {
    formality: { informal: { formality: -0.3 }, neutral: {}, formal: { formality: 0.3 } },
    domain: {
      academic: { formality: 0.3 },
      business: { formality: 0.15, confidence: 0.2 },
      email: { warmth: 0.2 },
      casual: { formality: -0.3, warmth: 0.2 },
      creative: {},
      general: {},
    },
    intent: {
      convince: { confidence: 0.3 },
      inform: { directness: 0.2 },
      describe: {},
      story: {},
    },
  };

  /** Does the measured tone match what the goals asked for? Returns the
   *  mismatches only — a list of {dimension, want, got, message} — so the UI can
   *  say something useful instead of a pass/fail tick. */
  function againstGoals(dims, goals) {
    if (!goals) return [];
    const want = {};
    for (const [field, table] of Object.entries(GOAL_TARGETS)) {
      const target = table[goals[field]];
      if (!target) continue;
      for (const [dim, v] of Object.entries(target)) {
        // Keep the most demanding target per dimension rather than summing,
        // so two goals pointing the same way do not create an impossible bar.
        if (want[dim] === undefined || Math.abs(v) > Math.abs(want[dim])) want[dim] = v;
      }
    }

    const out = [];
    for (const [dim, target] of Object.entries(want)) {
      const got = dims[dim];
      // Only complain when the text points the other way, not merely when it
      // falls short. "Not formal enough yet" on neutral prose is nagging.
      if (target > 0 && got < -0.1) {
        out.push({ dimension: dim, want: target, got, message: MISMATCH[dim]?.low });
      } else if (target < 0 && got > 0.1) {
        out.push({ dimension: dim, want: target, got, message: MISMATCH[dim]?.high });
      }
    }
    return out.filter((m) => m.message);
  }

  const MISMATCH = {
    formality: {
      low: 'Reads more casually than your goal.',
      high: 'Reads more formally than your goal.',
    },
    confidence: {
      low: 'Reads as hedged for something meant to persuade.',
      high: 'Reads more assertive than your goal.',
    },
    warmth: {
      low: 'Reads impersonally for an email.',
      high: 'Reads warmer than your goal.',
    },
    directness: {
      low: 'Takes a while to get to the point.',
      high: 'Reads more blunt than your goal.',
    },
  };

  /* --------------------------------- public -------------------------------- */

  /**
   * @param {string} text
   * @param {{goals?: object}} [options]
   * @returns {{ready: boolean, need: number, labels: Array, dimensions: object,
   *            signals: object, mismatches: Array}}
   */
  function detect(text, options = {}) {
    const s = signals(text);
    if (s.words < MIN_WORDS) {
      return {
        ready: false,
        need: MIN_WORDS - s.words,
        labels: [],
        dimensions: Object.fromEntries(DIMENSIONS.map((d) => [d, 0])),
        signals: s,
        mismatches: [],
      };
    }
    const dims = dimensions(s);
    return {
      ready: true,
      need: 0,
      labels: labelsFor(dims, s),
      dimensions: dims,
      signals: s,
      mismatches: againstGoals(dims, options.goals),
    };
  }

  /** One short line for a badge or a tooltip. */
  function describe(result) {
    if (!result || !result.ready) {
      const need = result?.need ?? MIN_WORDS;
      return `Write ${need} more word${need === 1 ? '' : 's'} for a tone read`;
    }
    return result.labels.map((l) => l.label).join(', ');
  }

  window.__rbTone = {
    detect, describe, signals, dimensions, labelsFor, againstGoals,
    MIN_WORDS, MAX_LABELS, DIMENSIONS, LABELS, NEUTRAL, EXCLUSIVE,
    GOAL_TARGETS, MISMATCH, saturate, rate,
    SETS, TENTATIVE_PHRASES, CONTRACTION, SHOUT,
  };
})();
