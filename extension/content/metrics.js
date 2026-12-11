/* Document metrics: counts, reading time, readability and a writing score.
 *
 * Every number here is computed from a published formula or a cited reading
 * speed, and the score's arithmetic is deliberately simple enough to explain in
 * one sentence. A score nobody can account for is a number people argue with.
 *
 * Exposed as window.__rbMetrics.
 */
(() => {
  // Injected on demand as well as declared in the manifest, so running
  // twice in one frame has to be harmless. See checker.js for the bug
  // this prevents.
  if (window.__rbMetrics) return;
  /* Silent reading of English prose: 238 wpm, from Brysbaert's 2019
   * meta-analysis of 190 studies. Speaking aloud is far slower. */
  const READING_WPM = 238;
  const SPEAKING_WPM = 140;

  /* ------------------------------- counting ------------------------------- */

  function words(text) {
    const m = (text || '').match(/[A-Za-z0-9'’À-ɏ-]+/g);
    return m ? m.filter((w) => /[A-Za-z0-9]/.test(w)) : [];
  }

  function sentences(text) {
    if (window.__rbRules) return window.__rbRules.sentences(text || '');
    const m = (text || '').split(/[.!?\n]+/).map((s) => s.trim()).filter(Boolean);
    return m.map((s) => ({ text: s, start: 0, end: s.length }));
  }

  function paragraphs(text) {
    return (text || '').split(/\n\s*\n|\n/).map((p) => p.trim()).filter(Boolean);
  }

  /** Syllable estimate: vowel groups, then corrections for the endings the
   *  group method reliably gets wrong. No heuristic is exact — "business" and
   *  "created" defeat all of them — but Flesch was calibrated against this
   *  class of estimate, so the residual error is the expected one.
   *
   *  The earlier version added a bonus for "-le" endings on top of a vowel
   *  group it had already counted, so "table" and "simple" came out at three. */
  function syllables(word) {
    const w = (word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return 0;
    if (w.length <= 3) return 1;

    // A run of vowels is one syllable: "queue" is one group, not three.
    let n = (w.match(/[aeiouy]+/g) || []).length;

    // Silent final e ("make"), except "-le" after a consonant, which IS a
    // syllable of its own: ta-ble, sim-ple, syl-la-ble.
    if (/[^aeiouy]e$/.test(w) && !/[^aeiouy]le$/.test(w)) n -= 1;

    // "-es"/"-ed" usually merge into the preceding syllable ("walked"), but not
    // after a sibilant or a t/d ("boxes", "wanted"), where they are spoken.
    if (/[^aeiouy](?:es|ed)$/.test(w) && !/(?:[sxzc]es|[td]ed)$/.test(w)) n -= 1;

    return Math.max(1, n);
  }

  function count(text) {
    const w = words(text);
    const s = sentences(text);
    const syl = w.reduce((sum, word) => sum + syllables(word), 0);
    const complex = w.filter((word) => syllables(word) >= 3).length;
    return {
      characters: (text || '').length,
      charactersNoSpaces: (text || '').replace(/\s/g, '').length,
      words: w.length,
      sentences: s.length,
      paragraphs: paragraphs(text).length,
      syllables: syl,
      complexWords: complex,
      uniqueWords: new Set(w.map((x) => x.toLowerCase())).size,
      longestSentence: s.reduce((max, x) => Math.max(max, words(x.text).length), 0),
    };
  }

  /* ------------------------------- durations ------------------------------ */

  function duration(wordCount, wpm) {
    const seconds = Math.round((wordCount / wpm) * 60);
    return { seconds, text: humanDuration(seconds) };
  }

  function humanDuration(seconds) {
    if (seconds < 1) return '0 sec';
    if (seconds < 60) return `${seconds} sec`;
    const mins = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (mins < 60) return rest ? `${mins} min ${rest} sec` : `${mins} min`;
    const hours = Math.floor(mins / 60);
    return `${hours} hr ${mins % 60} min`;
  }

  /* ------------------------------ readability ----------------------------- */

  const EASE_BANDS = [
    [90, 'Very easy', '5th grade'],
    [80, 'Easy', '6th grade'],
    [70, 'Fairly easy', '7th grade'],
    [60, 'Plain English', '8th-9th grade'],
    [50, 'Fairly difficult', '10th-12th grade'],
    [30, 'Difficult', 'College'],
    [-Infinity, 'Very difficult', 'College graduate'],
  ];

  function readability(text) {
    const c = count(text);
    // Below roughly two sentences the formulas are noise, not information.
    if (c.words < 10 || c.sentences < 1) {
      return { ease: null, grade: null, label: 'Not enough text', gradeLabel: '—', ...ratios(c) };
    }
    const wordsPerSentence = c.words / c.sentences;
    const syllablesPerWord = c.syllables / c.words;

    // Flesch Reading Ease and Flesch-Kincaid Grade Level.
    const ease = 206.835 - 1.015 * wordsPerSentence - 84.6 * syllablesPerWord;
    const grade = 0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59;
    const band = EASE_BANDS.find(([min]) => ease >= min);

    return {
      ease: round(clamp(ease, 0, 100), 1),
      grade: round(Math.max(0, grade), 1),
      label: band[1],
      gradeLabel: band[2],
      ...ratios(c),
    };
  }

  function ratios(c) {
    return {
      wordsPerSentence: c.sentences ? round(c.words / c.sentences, 1) : 0,
      syllablesPerWord: c.words ? round(c.syllables / c.words, 2) : 0,
      complexWordRatio: c.words ? round(c.complexWords / c.words, 3) : 0,
      vocabularyRichness: c.words ? round(c.uniqueWords / c.words, 3) : 0,
    };
  }

  /* -------------------------------- scoring ------------------------------- */

  /* The score is issues per hundred words, weighted by how much each category
   * actually costs a reader, subtracted from 100. Correctness errors cost most
   * because they are unambiguous; engagement notes cost least because they are
   * opinions. Published here so the number is arguable on its merits. */
  /* Smallest word count the score is willing to extrapolate from. */
  const MIN_SAMPLE_WORDS = 25;

  const WEIGHTS = {
    spelling: 5,
    grammar: 5,
    correctness: 5,
    clarity: 2,
    delivery: 1.5,
    engagement: 1,
    style: 2,
  };

  function score(text, issues) {
    const c = count(text);
    if (!c.words) return { value: null, label: 'Nothing to score', breakdown: {} };

    const breakdown = {};
    let penalty = 0;
    for (const issue of issues || []) {
      const weight = WEIGHTS[issue.type] ?? 2;
      penalty += weight;
      breakdown[issue.type] = (breakdown[issue.type] || 0) + 1;
    }
    // Per hundred words, so a long clean document is not rewarded for length
    // and a short one is not punished as if it were a page.
    //
    // The denominator has a floor: extrapolating a twelve-word sample to a
    // hundred words turned three typos into a score of zero, which tells the
    // user nothing. Below the floor the score is deliberately gentler, because
    // a short sample genuinely does not support a confident judgement.
    const sample = Math.max(c.words, MIN_SAMPLE_WORDS);
    const perHundred = (penalty / sample) * 100;

    // A readability drag, capped, so dense prose cannot score a flawless 100.
    const r = readability(text);
    const drag = r.ease == null ? 0 : clamp((60 - r.ease) / 6, 0, 10);

    const value = Math.round(clamp(100 - perHundred - drag, 0, 100));
    return {
      value,
      label: scoreLabel(value),
      perHundredWords: round(perHundred, 1),
      readabilityDrag: round(drag, 1),
      breakdown,
    };
  }

  function scoreLabel(v) {
    if (v >= 90) return 'Excellent';
    if (v >= 75) return 'Good';
    if (v >= 60) return 'Needs work';
    if (v >= 40) return 'Weak';
    return 'Poor';
  }

  /* -------------------------------- helpers ------------------------------- */

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const round = (n, places) => {
    const f = 10 ** places;
    return Math.round(n * f) / f;
  };

  /** One call for a UI panel: everything it needs, already formatted. */
  function summary(text, issues) {
    const c = count(text);
    const r = readability(text);
    const s = score(text, issues);
    return {
      counts: c,
      readability: r,
      score: s,
      readingTime: duration(c.words, READING_WPM),
      speakingTime: duration(c.words, SPEAKING_WPM),
    };
  }

  window.__rbMetrics = {
    summary, count, score, readability, duration, humanDuration,
    words, sentences, paragraphs, syllables,
    READING_WPM, SPEAKING_WPM, WEIGHTS, EASE_BANDS, MIN_SAMPLE_WORDS,
  };
})();
