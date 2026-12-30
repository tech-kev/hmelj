// Hmelj — the search language itself: tokens, values, and "does this message match?".
//
// The ONE implementation, used on both sides. In the browser it is an ordinary
// script (the search panel, offline search); the server imports the same file
// for its side effect and re-exports it from server/searchQuery.js, whose
// header documents the syntax. It used to be two parsers kept in step by hand,
// which is how is:unread came to work offline and mean nothing online.
//
// Pure on purpose: no DOM, no imports, no I/O.
const SearchSyntax = (() => {
  // [+-]?          optional leading sign
  // (?:name:)?     optional field prefix — letters only (plus newer_than /
  //                older_than), so "10:30" or a URL never looks like one
  // "…" | \S+      a quoted phrase (no escaping; to the end if it is never closed)
  //                or a run of non-whitespace
  const TOKEN_RE = /([+-]?)(?:([a-zA-Z]+(?:_than)?):)?(?:"([^"]*)(?:"|$)|(\S+))/g;

  const TEXT_FIELDS = new Set(['from', 'to', 'subject', 'body', 'filetype', 'filename']);
  const DAY = 86400e3;

  /** Case- and composition-insensitive form: "ä" typed as one character finds
   *  the "a + ¨" some mail clients write, and "Ü" finds "ü". */
  const fold = (s) => String(s ?? '').normalize('NFC').toLowerCase();

  /* ---------- values ---------- */

  /** "5M", "500K", "1.5MB", "1G", "2048" (bytes) → bytes, or null. 1K = 1024. */
  function parseSize(text) {
    const m = /^(\d+(?:[.,]\d+)?)(b|kb?|mb?|gb?)?$/i.exec(String(text || '').trim());
    if (!m) return null;
    const unit = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[(m[2] || '')[0]?.toLowerCase()] || 1;
    const n = Math.round(parseFloat(m[1].replace(',', '.')) * unit);
    return Number.isSafeInteger(n) ? n : null;
  }

  /** "2026-12-24", "2026/12/24" or "24.12.2026" → {y, m, d}, or null for
   *  anything that is not a real day (2026-02-30 included). */
  function parseDay(text) {
    const s = String(text || '').trim();
    let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
    let day = m && { y: +m[1], m: +m[2], d: +m[3] };
    if (!day && (m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s))) day = { y: +m[3], m: +m[2], d: +m[1] };
    if (!day) return null;
    const probe = new Date(Date.UTC(day.y, day.m - 1, day.d));
    return day.y >= 1900 && probe.getUTCMonth() === day.m - 1 && probe.getUTCDate() === day.d ? day : null;
  }

  /** The instant a calendar day begins, in `timezone` (an IANA name) or, without
   *  one, in this runtime's own zone. */
  function dayStart({ y, m, d }, timezone) {
    if (!timezone) return new Date(y, m - 1, d).getTime();
    const wall = Date.UTC(y, m - 1, d);
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    const offsetAt = (t) => {
      const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, +x.value]));
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
    };
    // Twice: the first guess can sit on the other side of a clock change.
    const guess = wall - offsetAt(wall);
    return wall - offsetAt(guess);
  }

  /** "7d", "2w", "3m", "1y" → {n, unit}, or null. */
  function parseSpan(text) {
    const m = /^(\d{1,4})([dwmy])$/i.exec(String(text || '').trim());
    return m && +m[1] > 0 ? { n: +m[1], unit: m[2].toLowerCase() } : null;
  }

  function spanAgo({ n, unit }, now) {
    if (unit === 'd' || unit === 'w') return now - n * (unit === 'w' ? 7 : 1) * DAY;
    // A month ago is the same day of that month, or its last day if there is none.
    const d = new Date(now);
    const months = n * (unit === 'y' ? 12 : 1);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() - months);
    d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    return d.getTime();
  }

  const DATE_FIELDS = new Set(['before', 'after', 'newer_than', 'older_than']);
  const SIZE_FIELDS = new Set(['larger', 'smaller']);

  /**
   * What a date term means, as a half-open window: {from} (ms, included) or
   * {to} (ms, NOT included). Both named days count: after:X starts when X
   * begins and before:Y ends when Y does, so `after:2026-12-01 before:2026-12-24`
   * is the 1st through the whole of the 24th.
   *
   * "@<ms>" is an already-resolved instant — see resolveDates().
   */
  function dateWindow({ field, text }, { timezone = null, now = Date.now() } = {}) {
    const at = /^@(\d+)$/.exec(text);
    if (field === 'after') return { from: at ? +at[1] : dayStart(parseDay(text), timezone) };
    if (field === 'before') {
      if (at) return { to: +at[1] };
      const { y, m, d } = parseDay(text);
      const next = new Date(Date.UTC(y, m - 1, d + 1));
      return { to: dayStart({ y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: next.getUTCDate() }, timezone) };
    }
    const cut = spanAgo(parseSpan(text), now);
    return field === 'newer_than' ? { from: cut } : { to: cut };
  }

  /* ---------- tokens ---------- */

  /** The field a prefix names and the value it carries, or null when the two
   *  don't make sense together — `larger:foo`, `is:broken`, `has:money` — in
   *  which case the whole token stays literal text, as an unknown prefix does. */
  function fieldOf(name, value) {
    const field = name.toLowerCase();
    const v = value.toLowerCase();
    if (TEXT_FIELDS.has(field)) return { field, text: value };
    if (field === 'has') return v === 'attachment' ? { field, text: value } : null;
    if (field === 'is') {
      const text = v === 'flagged' ? 'starred' : v;
      return ['unread', 'read', 'starred'].includes(text) ? { field, text } : null;
    }
    if (field === 'in') return value.trim() ? { field, text: value } : null;
    if (SIZE_FIELDS.has(field)) return parseSize(value) === null ? null : { field, text: value };
    if (field === 'before' || field === 'after') return parseDay(value) || /^@\d+$/.test(value) ? { field, text: value } : null;
    if (field === 'newer_than' || field === 'older_than') return parseSpan(value) ? { field, text: value } : null;
    return null;
  }

  /** Every term in the order typed: {sign, field, text, quoted, start, end}. */
  function tokens(raw) {
    const out = [];
    const s = String(raw || '');
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(s))) {
      const [whole, sign, prefix, quoted, bare] = m;
      // An opened quote nobody closed runs to the end, as if it had been closed there.
      const open = quoted !== undefined && !(whole.length > 1 && whole.endsWith('"'));
      const value = quoted !== undefined ? (open ? quoted.trimEnd() : quoted) : bare;
      if (!value) continue; // a lone "+"/"-", or an empty ""
      const known = prefix ? fieldOf(prefix, value) : null;
      out.push({
        sign,
        field: known ? known.field : null,
        // An unknown prefix goes back together with its colon.
        text: known ? known.text : (prefix ? `${prefix}:${value}` : value),
        quoted: quoted !== undefined,
        start: m.index, end: m.index + whole.length,
      });
    }
    return out;
  }

  /** @returns {{required: {field: string|null, text: string}[], excluded: {field: string|null, text: string}[]}} */
  function parse(raw) {
    const required = [];
    const excluded = [];
    for (const t of tokens(raw)) (t.sign === '-' ? excluded : required).push({ field: t.field, text: t.text });
    return { required, excluded };
  }

  /** The query with each token run through `fn(token)`: a string replaces it,
   *  '' removes it, undefined leaves it exactly as typed. */
  function rewrite(raw, fn) {
    const s = String(raw || '');
    let out = '';
    let at = 0;
    let changed = false;
    for (const t of tokens(s)) {
      const r = fn(t);
      if (r === undefined) continue;
      out += s.slice(at, t.start) + r;
      at = t.end;
      changed = true;
    }
    return changed ? (out + s.slice(at)).replace(/\s+/g, ' ').trim() : s;
  }

  /** Splits the in: terms off. They pick folders rather than match messages, so
   *  whoever runs the search resolves them (resolveFolders) and passes only
   *  `rest` on. `terms` is empty when there are none. */
  function splitFolderTerms(raw) {
    const terms = [];
    const rest = rewrite(raw, (t) => {
      if (t.field !== 'in') return undefined;
      terms.push({ text: t.text, quoted: t.quoted, excluded: t.sign === '-' });
      return '';
    });
    return { terms, rest };
  }

  /** Pins every date term to an instant ("@<ms>"), in the zone and at the
   *  moment of the person asking. Done once, at the door: everything behind it
   *  then needs neither a time zone nor a clock. */
  function resolveDates(raw, opts = {}) {
    return rewrite(raw, (t) => {
      if (!DATE_FIELDS.has(t.field)) return undefined;
      const w = dateWindow(t, opts);
      return `${t.sign}${'from' in w ? 'after' : 'before'}:@${'from' in w ? w.from : w.to}`;
    });
  }

  /* ---------- folders ---------- */

  const KEYWORDS = {
    inbox: ['inbox', 'posteingang', 'prejeto'],
    sent: ['sent', 'gesendet', 'poslano'],
    drafts: ['drafts', 'draft', 'entwürfe', 'entwuerfe', 'brouillons', 'osnutki'],
    trash: ['trash', 'bin', 'papierkorb', 'corbeille', 'koš'],
    spam: ['spam', 'junk'],
    archive: ['archive', 'archiv', 'arhiv'],
    all: ['all', 'alle'],
    anywhere: ['anywhere', 'überall', 'ueberall'],
  };
  const SPECIAL = {
    sent: ['sentFolder', '\\Sent'], drafts: ['draftsFolder', '\\Drafts'], trash: ['trashFolder', '\\Trash'],
    spam: ['junkFolder', '\\Junk'], archive: ['archiveFolder', '\\Archive'],
  };
  /** The canonical keyword for an unquoted in: value ("gesendet" → "sent"), or null. */
  const folderKeyword = (text) => Object.keys(KEYWORDS).find((k) => KEYWORDS[k].includes(fold(text))) || null;

  /** Virtual views over other folders: reading them as well would list the same
   *  message twice. */
  const VIRTUAL = new Set(['\\All', '\\Flagged', '\\Important']);

  function keywordFolders(key, folders, account) {
    if (key === 'inbox') return folders.filter((f) => f.specialUse === '\\Inbox' || String(f.path).toUpperCase() === 'INBOX').slice(0, 1);
    if (key === 'all' || key === 'anywhere') {
      const bin = (f) => f.specialUse === '\\Trash' || f.specialUse === '\\Junk'
        || f.path === account?.trashFolder || f.path === account?.junkFolder;
      const hidden = new Set(account?.hiddenFolders || []);
      const allMail = folders.find((f) => f.specialUse === '\\All');
      // Gmail's All Mail holds every message once, archived ones included, so it
      // stands in for the whole tree (Sent added to be sure).
      const base = allMail ? folders.filter((f) => f === allMail || f.path === account?.sentFolder)
        : folders.filter((f) => !f.hidden && !hidden.has(f.path) && !VIRTUAL.has(f.specialUse) && !bin(f));
      return key === 'all' ? base : [...base, ...folders.filter(bin)];
    }
    const [mapped, use] = SPECIAL[key];
    // The account's own mapping first: not every server reports special-use.
    const own = folders.filter((f) => account?.[mapped] && f.path === account[mapped]);
    return own.length ? own : folders.filter((f) => f.specialUse === use);
  }

  function namedFolders(text, folders) {
    const norm = (f) => fold(f.delimiter && f.delimiter !== '/' ? String(f.path).split(f.delimiter).join('/') : f.path);
    const want = fold(text).replace(/^\/+|\/+$/g, '');
    const exact = folders.filter((f) => fold(f.path) === want || norm(f) === want);
    // Not a full path: the end of one, so in:rechnungen finds INBOX/Rechnungen
    // and in:2026 finds every folder of that name.
    return exact.length ? exact : folders.filter((f) => norm(f).endsWith('/' + want) || (f.name && fold(f.name) === want));
  }

  /**
   * in: terms → the folders of ONE account they mean, plus the names that
   * matched nothing there.
   *
   * Unquoted, a value is first read as one of the keywords above; in quotes it
   * is always a folder's own name or path, which is how a folder that happens
   * to be called "Archiv" stays reachable. Several in: terms are alternatives
   * (a message is in one folder), and with only -in: terms the starting point
   * is in:all. Subfolders are not included: each is a folder of its own.
   */
  function resolveFolders(terms, folders, account) {
    const unknown = [];
    const lookup = (t) => {
      const key = t.quoted ? null : folderKeyword(t.text);
      let hit = key ? keywordFolders(key, folders, account) : [];
      if (!hit.length) hit = namedFolders(t.text, folders);
      if (!hit.length) unknown.push(t.text);
      return hit.map((f) => f.path);
    };
    const wanted = terms.filter((t) => !t.excluded);
    const paths = new Set(wanted.length ? wanted.flatMap(lookup) : keywordFolders('all', folders, account).map((f) => f.path));
    for (const t of terms.filter((x) => x.excluded)) for (const p of lookup(t)) paths.delete(p);
    return { paths: [...paths], unknown };
  }

  /**
   * A folder with everything below it, for the list that shows them together: the
   * path itself, then its subfolders.
   *
   * On many servers every folder is below the Inbox (INBOX.Trash). So what has a job
   * of its own is left out, with its subfolders: Archive, Trash, Spam, Sent, Drafts and
   * Snoozed. Not when the folder asked about is that one or lies in it.
   */
  function withSubfolders(root, folders, account) {
    const delimiter = folders.find((f) => f.path === root)?.delimiter || account?.delimiter || '/';
    const inside = (path, top) => path === top || path.startsWith(top + delimiter);
    const own = new Set(['trashFolder', 'junkFolder', 'draftsFolder', 'sentFolder', 'archiveFolder', 'snoozeFolder'].map((k) => account?.[k]));
    for (const f of folders) if (['\\Trash', '\\Junk', '\\Drafts', '\\Sent', '\\Archive'].includes(f.specialUse)) own.add(f.path);
    const apart = [...own].filter((p) => p && p.toUpperCase() !== 'INBOX' && !inside(root, p));
    const hidden = new Set(account?.hiddenFolders || []);
    return [root, ...folders.filter((f) => f.path !== root && inside(f.path, root) && !f.hidden && !hidden.has(f.path)
      && !VIRTUAL.has(f.specialUse) && !apart.some((p) => inside(f.path, p))).map((f) => f.path)];
  }

  /* ---------- matching one message ---------- */

  const people = (list) => (list || []).map((p) => `${p?.name || ''} ${p?.address || ''}`).join(' ');

  /**
   * Does `msg` (the list-row shape every backend produces) satisfy one term?
   * true, false — or null when the row does not say: Microsoft Graph reports no
   * sizes, Graph and Exchange no attachment names. null satisfies neither the
   * term nor its opposite, so an unknown is never passed off as an answer.
   *
   * `text` overrides what an unscoped (and body:) term is looked up in.
   */
  function matchTerm(msg, t, { text = null, ...dates } = {}) {
    const has = (hay) => fold(hay).includes(fold(t.text));
    switch (t.field) {
      case 'from': return has(people(msg.from ? [msg.from] : []));
      case 'to': return has(people(msg.to));
      case 'subject': return has(`${msg.subject || ''} ${msg.subjectOriginal || ''}`);
      case 'body': return text === null ? null : has(text);
      case 'has': return !!msg.hasAttachment;
      case 'filename':
      case 'filetype': {
        if (!msg.hasAttachment) return false;
        if (msg.attachmentNames == null) return null;
        return t.field === 'filename' ? has(msg.attachmentNames)
          : `${fold(msg.attachmentNames)} `.includes(`.${fold(t.text).replace(/^\./, '')} `);
      }
      case 'larger': return msg.size > 0 ? msg.size > parseSize(t.text) : null;
      case 'smaller': return msg.size > 0 ? msg.size < parseSize(t.text) : null;
      case 'is': return t.text === 'starred' ? !!msg.flagged : (t.text === 'read') === !!msg.seen;
      case 'before': case 'after': case 'newer_than': case 'older_than': {
        const at = msg.date ? new Date(msg.date).getTime() : 0;
        if (!at) return null;
        const w = dateWindow(t, dates);
        return 'from' in w ? at >= w.from : at < w.to;
      }
      case 'in': return null;
      default: return has(text === null ? `${msg.subject || ''} ${msg.subjectOriginal || ''} ${people(msg.from ? [msg.from] : [])} ${people(msg.to)}` : text);
    }
  }

  const matches = (msg, { required = [], excluded = [] }, opts) => required.every((t) => matchTerm(msg, t, opts) === true)
    && excluded.every((t) => matchTerm(msg, t, opts) === false);

  return {
    tokens, parse, rewrite, splitFolderTerms, resolveDates, resolveFolders, withSubfolders, folderKeyword,
    parseSize, parseDay, parseSpan, dateWindow, fold, matchTerm, matches,
    DATE_FIELDS, SIZE_FIELDS,
  };
})();
// A `const` in a classic script is no property of window, and in a module it is
// private; this line is what makes the same file work as both.
globalThis.SearchSyntax = SearchSyntax;
