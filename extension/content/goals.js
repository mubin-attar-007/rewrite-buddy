/* Goal profiles.
 *
 * Who you are writing for, how formal it should be, what kind of document it
 * is, and what you want it to do. Grammarly calls this "Set goals".
 *
 * The thing that makes goals worth having rather than decorative is that they
 * must have teeth in the LOCAL engine, not just in a prompt string. A dropdown
 * that only changes the wording sent to a model does nothing when you have no
 * API key -- and the underlines are the half of this product that always works.
 * So a goal here does three measurable things:
 *
 *   1. switches local rules off   (a novelist should not be nagged about passive voice)
 *   2. switches local rules ON    (a formal letter SHOULD be told about "gonna")
 *   3. moves the long-sentence threshold and the readability target
 *
 * and only then, fourth, adds a sentence to the rewrite prompt.
 *
 * Exposed as window.__rbGoals.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbGoals) return;
  /* The four questions, with the option list each one offers. Driving the UI
   * from this table means the options page, the popup and the tests cannot
   * drift apart from the engine's idea of what a valid goal is. */
  const FIELDS = [
    {
      id: 'audience',
      label: 'Audience',
      hint: 'How much your reader already knows',
      options: [
        { id: 'general', label: 'General', hint: 'Anyone. Plain language.' },
        { id: 'knowledgeable', label: 'Knowledgeable', hint: 'Familiar with the subject' },
        { id: 'expert', label: 'Expert', hint: 'Peers in your field' },
      ],
    },
    {
      id: 'formality',
      label: 'Formality',
      hint: 'How relaxed the language may be',
      options: [
        { id: 'informal', label: 'Informal', hint: 'Contractions and slang are fine' },
        { id: 'neutral', label: 'Neutral', hint: 'Normal working English' },
        { id: 'formal', label: 'Formal', hint: 'No contractions, no slang' },
      ],
    },
    {
      id: 'domain',
      label: 'Document type',
      hint: 'What you are writing',
      options: [
        { id: 'general', label: 'General', hint: 'No special rules' },
        { id: 'email', label: 'Email or message', hint: 'Short sentences, a human on the end' },
        { id: 'business', label: 'Business', hint: 'Reports, proposals, documentation' },
        { id: 'academic', label: 'Academic', hint: 'Passive voice and long sentences allowed' },
        { id: 'casual', label: 'Casual', hint: 'Chat, social, notes to yourself' },
        { id: 'creative', label: 'Creative', hint: 'Fiction and poetry. Most style rules off.' },
      ],
    },
    {
      id: 'intent',
      label: 'Intent',
      hint: 'What the writing is for',
      options: [
        { id: 'inform', label: 'Inform', hint: 'Explain or report' },
        { id: 'describe', label: 'Describe', hint: 'Set a scene or a state' },
        { id: 'convince', label: 'Convince', hint: 'Argue a case' },
        { id: 'story', label: 'Tell a story', hint: 'Narrative' },
      ],
    },
  ];

  const DEFAULT = {
    audience: 'general',
    formality: 'neutral',
    domain: 'general',
    intent: 'inform',
  };

  /* Rules that are OFF unless a goal asks for them. They exist precisely
   * because they are wrong for most writing: nobody wants "don't" flagged by
   * default. Keeping them opt-in is what lets them be strict when asked. */
  const OPT_IN_RULES = ['contraction', 'casual-word', 'first-person'];

  /* ------------------------------ the effects ------------------------------ */
  /* Read this table as the whole feature. Each entry says what one option does
   * to the local engine. `off` silences rules, `on` enables opt-in ones,
   * `maxSentenceWords` moves the long-sentence threshold, `grade` sets the
   * readability target the panel measures you against. */
  const EFFECTS = {
    audience: {
      // Plain language for a general reader means shorter sentences.
      general: { maxSentenceWords: 20, grade: 9 },
      knowledgeable: { maxSentenceWords: 26, grade: 12 },
      // Experts read dense prose for a living; nagging them is noise.
      expert: { maxSentenceWords: 32, grade: 16 },
    },
    formality: {
      informal: { off: ['formal'] },
      neutral: {},
      // `formal` maps formal words to plainer ones, which is the wrong
      // direction when formality is the goal -- so it comes off, and the two
      // register checks come on.
      formal: { off: ['formal'], on: ['contraction', 'casual-word'] },
    },
    domain: {
      general: {},
      email: { maxSentenceWords: 20, off: ['long-sentence'] },
      business: { on: ['casual-word'], maxSentenceWords: 24 },
      // Passive voice is normative in academic writing, and "I" usually is not.
      academic: { off: ['passive', 'contraction'], on: ['first-person'], maxSentenceWords: 32 },
      casual: { off: ['formal', 'passive'] },
      // Fiction legitimately uses fragments, repetition, passive voice, vague
      // words and "very". Style rules here are actively wrong.
      creative: {
        off: ['passive', 'long-sentence', 'intensifier', 'vocabulary', 'filler', 'wordiness'],
      },
    },
    intent: {
      // Hedging undercuts an argument, so the hedge rule matters most here.
      convince: {},
      inform: {},
      describe: { off: ['intensifier', 'vocabulary'] },
      story: { off: ['passive', 'long-sentence', 'intensifier', 'filler'] },
    },
  };

  /* The prompt wording for each option lives in background/prompts.js, beside
   * the rest of the prompt, and deliberately not here. Two copies of the same
   * sentences would drift the first time one was reworded, and this file cannot
   * be imported by the service worker anyway: a content script is a classic
   * script and the worker is an ES module. This file owns what goals do to the
   * LOCAL engine; prompts.js owns what they say to a model. */

  /* --------------------------------- resolve -------------------------------- */

  /** Fill in anything missing or unrecognised. A goal profile arriving from
   *  storage written by an older version must not be able to produce an
   *  undefined rule id and silence the whole engine. */
  function normalise(goals) {
    const out = { ...DEFAULT };
    for (const field of FIELDS) {
      const value = goals?.[field.id];
      if (field.options.some((o) => o.id === value)) out[field.id] = value;
    }
    return out;
  }

  /**
   * Turn a goal profile into concrete engine settings.
   *
   * @param {object} goals
   * @param {{disabledRules?: string[]}} [user] the user's own rule switches,
   *   which always win: an explicit toggle beats an implied one.
   */
  function resolve(goals, user = {}) {
    const g = normalise(goals);

    const off = new Set(user.disabledRules || []);
    const on = new Set();
    let maxSentenceWords = null;
    let grade = null;

    for (const field of FIELDS) {
      const effect = EFFECTS[field.id]?.[g[field.id]] || {};
      for (const rule of effect.off || []) off.add(rule);
      for (const rule of effect.on || []) on.add(rule);
      /* Precedence, not Math.min. FIELDS runs audience -> formality -> domain
       * -> intent, from the most general statement to the most specific, and a
       * later field overrides an earlier one.
       *
       * This started as Math.min and that was wrong in a way worth recording:
       * `audience: general` asks for 20-word sentences and `domain: academic`
       * asks for 32, so the minimum handed an academic paper a 20-word limit
       * and nagged it on every other sentence -- silently cancelling the
       * setting the user had just chosen. Document type is the stronger signal
       * about sentence length, so it wins. An email to an expert is still an
       * email, and still wants short sentences, which falls out of the same
       * ordering. */
      if (effect.maxSentenceWords != null) maxSentenceWords = effect.maxSentenceWords;
      if (effect.grade != null) grade = effect.grade;
    }

    /* A rule a goal asked to silence and another asked to enable is a genuine
     * conflict -- academic turns `contraction` off while formal turns it on.
     * Off wins, because the quieter reading of two instructions is the one that
     * cannot produce a stream of suggestions the user did not ask for. */
    for (const rule of on) if (off.has(rule)) on.delete(rule);

    /* An opt-in rule the user explicitly switched off stays off. */
    const enabledRules = [...on].filter((r) => !(user.disabledRules || []).includes(r));

    return {
      goals: g,
      disabledRules: [...off],
      enabledRules,
      maxSentenceWords,
      targetGrade: grade,
    };
  }

  /** Short human summary for a badge or the popup: "Formal, business, persuade". */
  function describe(goals) {
    const g = normalise(goals);
    const label = (fieldId) => {
      const f = FIELDS.find((x) => x.id === fieldId);
      return f.options.find((o) => o.id === g[fieldId])?.label || '';
    };
    if (isDefault(g)) return 'No goals set';
    return [label('formality'), label('domain'), label('intent')]
      .filter((x) => x && x !== 'General' && x !== 'Neutral')
      .join(' · ') || label('audience');
  }

  function isDefault(goals) {
    const g = normalise(goals);
    return FIELDS.every((f) => g[f.id] === DEFAULT[f.id]);
  }

  /** Which rules a goal profile changed, for showing the user why a suggestion
   *  they expected is not appearing. Silently different behaviour is the main
   *  way a feature like this erodes trust. */
  function explain(goals, user = {}) {
    const r = resolve(goals, user);
    const userOff = new Set(user.disabledRules || []);
    return {
      silencedByGoals: r.disabledRules.filter((x) => !userOff.has(x)),
      addedByGoals: r.enabledRules,
      maxSentenceWords: r.maxSentenceWords,
      targetGrade: r.targetGrade,
    };
  }

  window.__rbGoals = {
    FIELDS, DEFAULT, EFFECTS, OPT_IN_RULES,
    resolve, normalise, describe, isDefault, explain,
  };
})();
