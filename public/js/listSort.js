// Hmelj — the order of a message list when a column heading of the Table layout
// was clicked: by sender (on an outgoing list: by recipient), subject or date.
//
// One implementation for both sides, like searchSyntax.js: the server stores
// textKey()'s result next to each cached message and sorts whole folders by it
// (server/cache.js#orderBy); the browser uses the same comparison to put the rows
// of a page — and the lists it builds itself while offline — in the same order.
//
// The keys are made to be compared by character code, which is all SQLite can do:
// accents and case are folded away beforehand, so "Özer" stands next to "Otto".
const ListSort = (() => {
  const FIELDS = ['date', 'sender', 'subject'];
  const DEFAULT = { by: 'date', dir: 'desc' };

  // Letters Unicode does not take apart into a base letter and an accent.
  const LETTERS = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ł': 'l', 'þ': 'th', 'ı': 'i' };
  const KEY_LENGTH = 200;

  function textKey(s) {
    return String(s ?? '').slice(0, 1000).normalize('NFKD').toLowerCase()
      .replace(/[\p{M}\p{Cf}]/gu, '')
      .replace(/[ßæœøđðłþı]/g, (c) => LETTERS[c])
      .replace(/\s+/g, ' ').trim().slice(0, KEY_LENGTH);
  }

  // Reply and forward marks: English, German, French, Slovenian, Italian and
  // Scandinavian, with a counter ("Re[2]:", "AW (3):") if there is one.
  const PREFIX_RE = /^(?:(?:re|aw|antw|antwort|fw|fwd|wg|tr|sv|vs|vb|odg)\s*(?:\[\d+\]|\(\d+\))?\s*:\s*)+/;

  /** A subject without its "Re:/AW:/Fwd:/WG:", so an answer stands beside what
   *  it answers. The server's "(no subject)" counts as none. */
  function subjectKey(subject) {
    if (!subject || subject === '(no subject)') return '';
    return textKey(subject).replace(PREFIX_RE, '');
  }

  function senderKey(from) { return textKey(from?.name || from?.address || ''); }

  /** An outgoing list shows who the mail went to, so that is what it sorts by. */
  function recipientKey(to) {
    return textKey((to || []).slice(0, 3).map((t) => t?.name || t?.address).filter(Boolean).join(', '));
  }

  /** What a request or a setting asks for, with anything unknown being the
   *  ordinary order: newest first. */
  function parse(by, dir) {
    if (!FIELDS.includes(by)) return { ...DEFAULT };
    return { by, dir: dir === 'asc' || dir === 'desc' ? dir : (by === 'date' ? 'desc' : 'asc') };
  }
  const isDefault = (sort) => !sort || (sort.by === DEFAULT.by && sort.dir === DEFAULT.dir);

  const time = (m) => new Date(m.date || 0).getTime() || 0;

  /** The comparison for Array.sort. Equal keys: newest first, whichever way the
   *  column runs. What is equal beyond that keeps the order it came in.
   *  `subjectOf` is for a list whose subjects are rewritten before display. */
  function comparator(sort, { outgoing = false, subjectOf = (m) => m.subject } = {}) {
    const { by, dir } = sort || DEFAULT;
    const sign = dir === 'asc' ? 1 : -1;
    if (by === 'date') return (a, b) => sign * (time(a) - time(b));
    const keys = new Map();
    const key = (m) => {
      if (!keys.has(m)) {
        keys.set(m, by === 'subject' ? subjectKey(subjectOf(m)) : (outgoing ? recipientKey(m.to) : senderKey(m.from)));
      }
      return keys.get(m);
    };
    return (a, b) => {
      const ka = key(a); const kb = key(b);
      if (ka !== kb) return ka < kb ? -sign : sign;
      return time(b) - time(a);
    };
  }

  return { FIELDS, DEFAULT, textKey, subjectKey, senderKey, recipientKey, parse, isDefault, comparator };
})();
// See the end of searchSyntax.js: one file as a classic script and as a module.
globalThis.ListSort = ListSort;
