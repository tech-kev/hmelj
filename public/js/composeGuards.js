// Hmelj — the two things worth asking before a message goes out.
//
//   "you said the file was attached, and it is not"
//   "you replied to one person, and there were nine"
//
// Both are pure functions over what is already on screen, deliberately: they
// run on every Send, they must never block on anything, and the part worth
// being sure about is the language handling (see test/compose-guards-test.mjs).
//
// ── Why the word lists are shaped this way ────────────────────────────────
// One list per language, for the four languages the app itself is shown in.
//
// The composer detects which language is being typed (Proofread.language()), but
// that is only half trusted here. It needs several words to be confident, and the
// message this guard exists for is "Pozdravljeni, v prilogi." or "Anbei die
// Rechnung." — a handful of words, which is exactly when detection is still
// guessing. So:
//
//   language not known   -> EVERY list is scanned
//   language known       -> its list AND the one of the app's own language, because
//                           a short German mail full of English terms does get
//                           taken for English
//
// A false positive costs one dismissed dialog; a false negative is the mail going
// out without the invoice, which is the whole point.
const ComposeGuards = (() => {
  // A string is a stem: it matches with up to three more letters. A regular
  // expression has to match the whole word or phrase.
  const ATTACH_WORDS = {
    en: [
      'attached', 'attaching', 'attachment', 'attachments', 'enclosed', 'enclosing',
      'see attached', 'find attached', 'i attach',
      /pfa/, // whole word only: "Pfad" is an ordinary German one
    ],
    // Slovene inflects, so these are stems matched as whole words with any
    // ending — "priloga", "prilogi", "prilogo", "prilogah" are all the same
    // word to a reader and none of them can be left out.
    sl: [
      'priloga', 'prilogi', 'prilogo', 'priloge', 'prilogah', 'prilog',
      'priložen', 'priložena', 'priloženo', 'priloženi', 'prilozeno', 'prilozen',
      'prilagam', 'prilagamo', 'pripenjam', 'pripenjamo', 'pripeto',
      'priponka', 'priponki', 'priponko',
      'v prilogi', 'v priponki',
    ],
    // German. Umlauts also written out ("angehaengt"). Regular expressions where a
    // stem with any ending would catch too much: "Anhänger" (trailer) starts like
    // "Anhänge", "anbeißen" like "anbei".
    de: [
      'angehängt', 'angehaengt', 'angehangen', 'anhängend', 'anhaengend',
      'beigefügt', 'beigefuegt', 'angefügt', 'angefuegt', 'beiliegend',
      /anbei/, /(?:datei|mail)?anhang(?:e?s)?/, /(?:datei|mail)?anh(?:ä|ae)ngen?/, /attachments?/,
      /anzuh(?:ä|ae)ngen/, /(?:beizu|anzu|bei)f(?:ü|ue)gen/,
      // "Anlage" is just as often an investment, a heating system or a park, so on
      // its own it says nothing. Only the ways a letter refers to an enclosure.
      /(?:in der|in den|als|siehe|s\.|laut|gem(?:ä|ae)(?:ß|ss)) anlagen?/, /anlagen?:/,
      // Verbs whose second half goes to the end of the clause: "hänge ich die
      // Liste an". The end matters ("ich hänge an dem Haus"), and so does the
      // comma: "das hängt davon ab, ich rufe dich an".
      /h(?:ä|ae)ngen? (?:(?:ich|wir) )?(?:dir|euch|ihnen)/,
      ...[['h(?:ä|ae)ng(?:e|en|t)', 'an'], ['f(?:ü|ue)gen?', '(?:an|bei)'], ['legen?', 'bei'], ['lieg(?:t|en)', 'bei']]
        .map(([verb, rest]) => new RegExp(`${verb}(?: [^.,;:!?\\n]{1,80})? ${rest}(?=[^\\S\\n]*(?:[.,;:!?)\\n–-]|$|(?:und|oder|sowie) ))`)),
    ],
    // French, with and without accents (many people type "piece jointe").
    // Phrases rather than "joint" alone, which is also an ordinary word.
    fr: [
      'ci-joint', 'ci joint', 'pièce jointe', 'pièces jointes', 'piece jointe', 'pieces jointes',
      'en pj', 'en p.j', 'je joins', 'je vous joins', 'je te joins', 'vous trouverez joint',
      'en annexe', 'annexé', 'annexe', 'joint à ce', 'joint a ce',
    ],
  };

  /** One list entry as a pattern. Unicode-aware: \b would treat "č" as a boundary
   *  and match inside words. */
  function pattern(entry) {
    const body = entry instanceof RegExp
      ? entry.source
      : entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\p{L}{0,3}';
    return new RegExp(`(^|[^\\p{L}])(?:${body.replace(/ /g, '\\s+')})([^\\p{L}]|$)`, 'iu');
  }

  /**
   * Words that mean "attached" ANYWHERE in this text.
   *
   * `lang` is Proofread's answer: a language code, or anything falsy/'auto' for
   * "not known yet". `uiLang` is the language the app is shown in. Which lists
   * that means is explained at the top.
   */
  function mentionsAttachment(text, lang, uiLang) {
    // Line breaks stay: they end a clause as surely as a full stop.
    const hay = String(text || '').normalize('NFC');
    if (!hay.trim()) return false;
    const langs = ATTACH_WORDS[lang] ? new Set([lang, uiLang]) : Object.keys(ATTACH_WORDS);
    return [...langs].some((l) => (ATTACH_WORDS[l] || []).some((entry) => pattern(entry).test(hay)));
  }

  /**
   * Should the "you forgot the attachment" question be asked?
   *
   * `quotedText` is excluded by the caller, not here — a reply to somebody who
   * wrote "the invoice is attached" must not ask, because the sentence is not
   * this person's and the attachment was on the other message.
   */
  function missingAttachment({ text, attachmentCount, lang, uiLang }) {
    if (attachmentCount > 0) return false;
    return mentionsAttachment(text, lang, uiLang);
  }

  /**
   * Everyone who would be added by replying to all instead of to one.
   *
   * `mine` is the set of the user's own addresses — they are never "someone
   * else on the thread", and counting them is how this ends up asking about a
   * message with exactly one other person on it.
   *
   * Returns the addresses, so the caller can say how many and to whom rather
   * than only that there were some.
   */
  function replyAllWouldAdd({ to = [], cc = [], replyingTo = [], mine = [] }) {
    const norm = (a) => String(a?.address || a || '').trim().toLowerCase();
    const skip = new Set([...mine.map(norm), ...replyingTo.map(norm)].filter(Boolean));
    const out = [];
    for (const a of [...to, ...cc]) {
      const addr = norm(a);
      if (!addr || skip.has(addr)) continue;
      skip.add(addr); // a person on both To and Cc is still one person
      out.push(addr);
    }
    return out;
  }

  return { mentionsAttachment, missingAttachment, replyAllWouldAdd, ATTACH_WORDS };
})();
window.ComposeGuards = ComposeGuards;
