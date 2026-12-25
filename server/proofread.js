// Hmelj — spell checking for the composer: English, German and Slovenian.
//
// Deliberately SPELLING ONLY. There is no grammar checking here: no a/an, no
// missing article, no agreement, no word order. Adding those means a real
// grammar engine (LanguageTool and friends are a second service and ~1GB of
// RAM), which was explicitly traded away in favour of running in-process with
// no extra container. The API this module presents is written so that trade
// can be revisited without touching the browser at all — see the note on
// check() below.
//
// Hunspell dictionaries via nspell (pure JS, no native build): dictionary-en
// (MIT AND BSD) and dictionary-sl (GPL-3.0 OR LGPL-2.1, the Amebis/Lugos
// sl_SI dictionary that LibreOffice and Firefox also use). Both are consumed
// unmodified as data, never linked or derived from, so the copyleft on the
// Slovenian one doesn't reach Hmelj's own code. German needs the real Hunspell
// and runs in a worker thread — see hunspellWorker.js for both reasons.
import { Worker } from 'worker_threads';
import nspell from 'nspell';
import { log } from './log.js';

const plog = log.scope('proofread');

export const LANGUAGES = ['en', 'de', 'sl'];
const DICT_MODULE = { en: 'dictionary-en', sl: 'dictionary-sl' };

// Measured on this dictionary set: English costs ~140ms and ~18MB, Slovenian
// ~1.6s and ~130MB. Both numbers are why nothing here loads at boot — a user
// who never opens the composer must not pay 150MB for a feature they don't
// use. They're also why a loaded dictionary is then kept for the life of the
// process rather than idle-unloaded: nspell()'s indexing pass is synchronous,
// so every reload would freeze the whole server (IMAP polling included) for
// that second and a half. Pay it once, at the moment the composer opens
// (see warm() and /api/proofread's `warm` flag), not on the send path.
// German: ~1s in its worker and ~50MB, with the main thread free throughout.
//
// Every dictionary answers the same two questions, German asynchronously:
//   known(words) -> boolean[]      suggest(word) -> string[]
const loaded = new Map();       // lang -> dictionary
const loading = new Map();      // lang -> Promise, so two concurrent opens load once
const failed = new Set();       // lang -> don't retry a missing/corrupt dictionary every keystroke

async function nspellDictionary(lang) {
  // Dynamic import, not a top-level one: these packages read their .aff/.dic
  // off disk with top-level await, so a static import would pull several MB
  // into memory merely because this module was imported.
  const spell = nspell((await import(DICT_MODULE[lang])).default);
  return {
    known: (words) => words.map((w) => spell.correct(w)),
    suggest: (word) => spell.suggest(word),
  };
}

// A worker that dies is started again on the next check, but not forever.
const MAX_WORKER_CRASHES = 3;
let workerCrashes = 0;

/** The German dictionary, once its worker has reported ready. */
function workerDictionary(lang) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hunspellWorker.js', import.meta.url));
    const pending = new Map();     // id -> {resolve, reject}
    let nextId = 0;
    let ready = false;
    let dead = false;

    const call = (msg) => new Promise((res, rej) => {
      if (dead) return rej(new Error('the worker has stopped'));
      const id = ++nextId;
      pending.set(id, { resolve: res, reject: rej });
      worker.ref();                // unref'd while idle, so it never holds up an exit
      worker.postMessage({ ...msg, id });
    });
    const gone = (err) => {
      if (dead) return;            // 'error' is followed by 'exit'
      dead = true;
      if (!ready) return reject(err);
      loaded.delete(lang);
      if (++workerCrashes >= MAX_WORKER_CRASHES) failed.add(lang);
      plog.warn(`The ${lang} spell checker stopped:`, err.message);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
    const dictionary = {
      known: (words) => call({ op: 'known', words }),
      suggest: (word) => call({ op: 'suggest', word }),
    };

    worker.on('message', (msg) => {
      if (msg.ready) {
        ready = true;
        worker.unref();
        return resolve(dictionary);
      }
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (!pending.size) worker.unref();
      if (msg.error) p?.reject(new Error(msg.error)); else p?.resolve(msg.result);
    });
    worker.on('error', gone);
    worker.on('exit', (code) => gone(new Error(`exit code ${code}`)));
  });
}

async function instance(lang) {
  if (loaded.has(lang)) return loaded.get(lang);
  if (failed.has(lang)) return null;
  if (loading.has(lang)) return loading.get(lang);

  const p = (async () => {
    const t0 = Date.now();
    try {
      const spell = await (DICT_MODULE[lang] ? nspellDictionary(lang) : workerDictionary(lang));
      loaded.set(lang, spell);
      plog.info(`Loaded ${lang} dictionary in ${Date.now() - t0}ms`);
      return spell;
    } catch (e) {
      // A dictionary that won't load is a degraded feature, never a broken
      // server — the route turns this into a 503 the client disables itself on.
      failed.add(lang);
      plog.warn(`Could not load the ${lang} dictionary (spell checking disabled for it):`, e.message);
      return null;
    } finally {
      loading.delete(lang);
    }
  })();
  loading.set(lang, p);
  return p;
}

/** True once at least one dictionary is loaded or still loadable. */
export function available() {
  return LANGUAGES.some((l) => !failed.has(l));
}

/** Starts loading a language without waiting for it — called when the composer
 *  opens so the synchronous indexing pass happens while the user is still
 *  filling in recipients, rather than mid-sentence. */
export function warm(lang) {
  for (const l of lang && lang !== 'auto' ? [lang] : LANGUAGES) instance(l).catch(() => {});
}

// Words that are never worth flagging, checked before any dictionary is
// consulted. Kept here rather than in the browser so a future grammar backend
// behind the same route agrees with this one about what counts as a word.
const SKIP_RE = [
  /\d/,                       // 2026, h4x, ISO-8601 fragments
  /[@]/,                      // addresses
  /:\/\//,                    // URLs that survived tokenising
  /^\p{Lu}{1,5}$/u,           // short acronyms — PDF, CET, DDV
  /^.$/u,                     // single letters
  /\p{L}\.\p{L}/u,            // domain-ish a.b
];
const MAX_WORD = 64;

function skippable(word) {
  if (word.length > MAX_WORD) return true;
  return SKIP_RE.some((re) => re.test(word));
}

// The highest-frequency function words of each language: the most reliable
// signal in a short sample, which is where the dictionaries alone are weakest.
// A word in two of the lists counts for both and decides nothing.
const STOPWORDS = {
  sl: new Set(['je', 'in', 'na', 'se', 'da', 'za', 'ki', 'so', 'ne', 'bo', 'pa', 'ali', 'kot', 'sem', 'lahko']),
  en: new Set(['the', 'and', 'is', 'to', 'of', 'in', 'that', 'it', 'for', 'was', 'with', 'you', 'are', 'this', 'have']),
  de: new Set(['und', 'ich', 'der', 'die', 'das', 'ist', 'nicht', 'mit', 'für', 'auf', 'den', 'wir', 'sie', 'ein', 'eine',
    'zu', 'im', 'von', 'dem', 'es', 'auch', 'dass', 'habe', 'haben', 'wird', 'uns', 'mir', 'dir', 'ihnen', 'bitte', 'danke']),
};
const DETECT_SAMPLE = 80;
// Below this many usable words, an answer is a guess, not a detection — and
// saying so is the important part. The client keeps asking until detection is
// confident and only then stops re-detecting; without the flag it would relitigate
// the language on every two-word delta the user typed, which is how the first
// version of this ended up flip-flopping EN/SL forever.
const CONFIDENT_SAMPLE = 8;
// How far ahead the winner has to be. The three languages share an alphabet and
// little vocabulary, so a genuine match wins by a mile; anything close is a
// short or mixed-language sample that shouldn't be trusted to stick.
const CONFIDENT_MARGIN = 0.12;
// Until there are CONFIDENT_SAMPLE words, the language somebody reads the app in
// is the likelier one to be writing: "Hallo Lena" or "Hi John" says very little.
// Small enough that a short message plainly in another language still wins.
const UI_HEAD_START = 0.25;
// Below this share of words recognised by the BEST dictionary, the text is in a
// language this server has no dictionary for (French, Italian, Croatian…). The
// winner of a contest between wrong dictionaries is still wrong: checking
// French against English underlines nearly every word, which is worse than not
// checking at all. Measured on ordinary mails: French prose scores
// 0.22–0.33 against English (cognates like "client", "message", "contact" are
// most of what it knows) and less against the others; English stays at 0.75 even
// half full of names, and at 0.50 with a typo in every third word. The line sits
// in that gap.
const SUPPORTED_MIN_RATIO = 0.45;
// ...and how many words it takes for that verdict to be final. Eight words can be
// a greeting full of names, or a French hello above an English message, so until
// then `unsupported` is reported as not `confident` and the client keeps asking.
const UNSUPPORTED_SURE_SAMPLE = 25;

/**
 * Which language is this? Scored by how much of the sample each dictionary
 * recognises — they share an alphabet but little vocabulary, so the
 * unknown-word ratio separates them cleanly and costs nothing extra, since all
 * dictionaries are already loaded to check with. Function words ("je"/"in" vs
 * "the"/"and") are folded in at half weight.
 *
 * @param {string} uiLanguage favoured while there is too little text to tell
 * @returns {{lang: string|null, confident: boolean, unsupported?: boolean}}
 *   `confident` false means "this is the best guess available, but don't build
 *   anything on it" — see above. `unsupported` (with lang null) means a large
 *   enough sample that no dictionary here recognises: the caller should not
 *   check it at all (see SUPPORTED_MIN_RATIO), and may ask again with more text
 *   unless `confident`.
 */
export async function detect(words, uiLanguage = 'en') {
  const sample = [...new Set(words)].filter((w) => !skippable(w)).slice(0, DETECT_SAMPLE);
  if (sample.length < 3) return { lang: uiLanguage, confident: false };
  const short = sample.length < CONFIDENT_SAMPLE;

  const scores = (await Promise.all(LANGUAGES.map(async (lang) => {
    const dict = await instance(lang);
    if (!dict) return null;
    const known = (await dict.known(sample)).filter(Boolean).length / sample.length;
    const stop = sample.filter((w) => STOPWORDS[lang].has(w.toLowerCase())).length / sample.length;
    return { lang, known, score: known + stop * 0.5 + (short && lang === uiLanguage ? UI_HEAD_START : 0) };
  }))).filter(Boolean);
  if (!scores.length) return { lang: uiLanguage, confident: false };

  scores.sort((a, b) => b.score - a.score);
  // Only on a real sample: a few words of English can all be names.
  if (!short && scores[0].score < SUPPORTED_MIN_RATIO) {
    return { lang: null, confident: sample.length >= UNSUPPORTED_SURE_SAMPLE, unsupported: true };
  }
  const margin = scores.length > 1 ? scores[0].score - scores[1].score : 1;
  return { lang: scores[0].lang, confident: !short && margin >= CONFIDENT_MARGIN };
}

/**
 * Checks a list of words — not a document. The browser has to tokenise anyway
 * (it needs the offsets to place underlines), so handing whole text down here
 * would only mean parsing it twice and teaching this module about HTML. The
 * client sends the DISTINCT unknown words it has found and caches the verdicts,
 * so after the first pass a keystroke typically asks about one word.
 *
 * The response shape — {language, bad: {word: []}} — is the part worth keeping
 * stable: it says nothing about how the checking was done, so a grammar engine
 * could answer this same route later without the browser noticing. (It would
 * need a second, offset-carrying field for multi-word matches; the `bad` map
 * stays as-is.) The lists are empty on purpose: looking for suggestions costs
 * 30–500ms per word, so the client asks suggest() only for the word somebody
 * opened the menu on.
 *
 * @param {string[]} words
 * @param {string} language 'auto' or one of LANGUAGES
 * @param {Set<string>} custom lowercased words from the user's own dictionary
 * @param {string} uiLanguage the language this user reads the app in
 */
export async function check(words, language = 'auto', custom = new Set(), uiLanguage = 'en') {
  // Detection runs ONLY when the caller says 'auto'. Told a language, this
  // answers in that language and reports it back unchanged — which is what lets
  // the client stop the conversation about which language this is instead of
  // reopening it on every keystroke.
  const auto = !LANGUAGES.includes(language);
  // The first words of a message are too few to detect anything. Somebody who
  // reads the app in French is most likely writing French, which there is no
  // dictionary for: leave those to the browser rather than underline every
  // "Bonjour". Not final, so more text still decides.
  if (auto && words.filter((w) => !skippable(w)).length < CONFIDENT_SAMPLE
      && !(LANGUAGES.includes(uiLanguage) && await instance(uiLanguage))) {
    return { language: null, confident: false, unsupported: true, bad: {} };
  }
  const detection = auto ? await detect(words, uiLanguage) : { lang: language, confident: true };
  const lang = detection.lang;
  // A language with no dictionary here: say so instead of checking it against
  // the wrong one. The client hands the composer back to the browser's own
  // spellchecker, which usually does know the language.
  if (detection.unsupported) return { language: null, confident: detection.confident, unsupported: true, bad: {} };

  const dict = await instance(lang);
  if (!dict) {
    // One dictionary that will not load is no reason to switch the others off.
    return available()
      ? { language: null, confident: true, unsupported: true, bad: {} }
      : { language: lang, confident: false, bad: {}, unavailable: true };
  }

  const ask = words.filter((w) => !skippable(w) && !custom.has(w.toLowerCase()));
  const known = await dict.known(ask);
  const bad = {};
  ask.forEach((word, i) => { if (!known[i]) bad[word] = []; });
  return { language: lang, confident: detection.confident, bad };
}

const MAX_SUGGESTIONS = 5;
// The search grows with the length of the word: past this it takes several
// seconds and rarely finds anything.
const SUGGEST_MAX_WORD = 40;
const SUGGEST_CACHE_MAX = 2000;
const suggestions = new Map();  // "lang word" -> Promise<string[]>

/** Suggestions for one misspelled word. */
export async function suggest(word, language) {
  if (!LANGUAGES.includes(language) || skippable(word) || word.length > SUGGEST_MAX_WORD) return [];
  const dict = await instance(language);
  if (!dict) return [];
  const key = language + ' ' + word;
  if (!suggestions.has(key)) {
    if (suggestions.size >= SUGGEST_CACHE_MAX) suggestions.clear();
    const found = Promise.resolve(dict.suggest(word)).then((list) => list.slice(0, MAX_SUGGESTIONS));
    found.catch(() => suggestions.delete(key));
    suggestions.set(key, found);
  }
  return suggestions.get(key);
}
