// Hmelj — was hier zuletzt getan wurde, über eine gespeicherte Liste gelegt.
//
// Eine Liste erscheint zuerst so, wie sie auf diesem Gerät liegt, und wird danach mit
// der Antwort des Servers abgeglichen (app.js#loadMessages). Gespeichert wurde sie aber
// vielleicht, bevor eine Mail daraus gelöscht wurde. Ohne diese Merkliste stünde die Mail
// wieder da, bis der Server antwortet, und bei einem langsamen Server ist das lange.
//
// Eine Aktion gilt für jede Kopie, die abgefragt wurde, bevor der Server die Aktion
// bestätigt hat. Was danach abgefragt wurde, weiß es selbst.
//
// Nicht zu verwechseln mit der Outbox: Dort warten Aktionen, die der Server noch gar
// nicht bekommen hat.
const OwnWrites = (() => {
  const KEY = 'hmelj-own-writes';
  const MAX = 400;                    // so viele einzelne Mails, die ältesten fallen heraus
  const MANY = 100;                   // ab so vielen auf einmal zählt nur noch der Ordner
  const KEEP_MS = 14 * 24 * 3600e3;

  const running = new Set();          // Aktionen, auf deren Antwort noch gewartet wird
  const id = (account, folder, uid) => [account, folder, uid].join('\u0000');
  const has = (flags, name) => (flags || []).some((f) => String(f).toLowerCase() === name);

  /** Was eine Aktion mit einer Mail macht: { gone, seen, flagged }, oder null. */
  function effectOf(type, p) {
    if (p.stays) return null; // aus Gmails „Alle Nachrichten“ archiviert: bleibt in der Liste
    if (['delete', 'move', 'refile', 'snooze'].includes(type)) return { gone: true };
    if (type !== 'flags') return null;
    const e = {};
    if (has(p.add, '\\seen')) e.seen = true;
    if (has(p.remove, '\\seen')) e.seen = false;
    if (has(p.add, '\\flagged')) e.flagged = true;
    if (has(p.remove, '\\flagged')) e.flagged = false;
    if (has(p.remove, '\\deleted')) e.gone = false; // Löschen rückgängig, wo es nur ein Merkmal ist
    return Object.keys(e).length ? e : null;
  }

  function changeOf(type, account, p = {}) {
    // Ohne Ordner: alle des Kontos. Ohne Konto: alle.
    if (type === 'job') return { folders: (p.folders || ['']).map((f) => id(account, f, '')) };
    if (type === 'returned') return { back: p.ids || [], done: !!p.done };
    const effect = effectOf(type, p);
    if (!effect || !p.uids?.length) return null;
    // Von den Mails zu wissen, die eine Kopie nicht mehr zeigen darf, lohnt nur bei wenigen.
    if (p.uids.length > MANY) return { folders: [id(account, p.folder, '')] };
    return { keys: p.uids.map((uid) => id(account, p.folder, uid)), effect };
  }

  /* Dauerhaft, damit es auch nach dem Neuladen der Seite gilt, und für alle Fenster. */
  function read() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      return { mails: s?.mails || {}, folders: s?.folders || {}, back: s?.back || {} };
    } catch { return { mails: {}, folders: {}, back: {} }; }
  }

  function merge(into, change, at) {
    for (const f of change.folders || []) into.folders[f] = at;
    for (const b of change.back || []) into.back[b] = { at, done: change.done };
    for (const k of change.keys || []) {
      const old = into.mails[k];
      delete into.mails[k]; // wieder ans Ende: die jüngsten bleiben
      into.mails[k] = { ...old, ...change.effect, at };
    }
  }

  function save(change) {
    const s = read();
    merge(s, change, Date.now());
    const old = Date.now() - KEEP_MS;
    for (const part of ['mails', 'folders', 'back']) {
      s[part] = Object.fromEntries(Object.entries(s[part]).filter(([, v]) => (v.at ?? v) > old).slice(-MAX));
    }
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* voll: dann eben nur bis zur Antwort des Servers falsch */ }
  }

  /** Eine Aktion geht hinaus. Was zurückkommt, wird mit ihrem Ausgang gerufen. */
  function begin(type, account, payload) {
    const change = changeOf(type, account, payload);
    if (!change) return () => {};
    running.add(change);
    return (ok) => {
      if (ok) save(change);
      running.delete(change);
    };
  }

  function rowWith(m, s, ctx, asked) {
    const back = m.returned?.ids;
    if (back?.length && back.every((b) => s.back[b]?.done && s.back[b].at > asked)) m = { ...m, returned: undefined };
    const thread = m.threadUids?.length ? m.threadUids : null;
    const account = m.account?.id || ctx.account;
    const folder = (thread && m.threadFolder) || m.folder || ctx.folder;
    const known = (thread || [m.uid]).map((uid) => s.mails[id(account, folder, uid)]).map((e) => (e?.at > asked ? e : {}));
    if (known.every((e) => e.gone)) return null;
    // Bei einer Unterhaltung nur, was für alle ihre Mails gilt.
    const all = (name, value) => known.every((e) => e[name] === value);
    for (const v of [true, false]) {
      if (all('flagged', v)) m = { ...m, flagged: v, ...(thread ? { threadFlagged: v } : {}) };
      if (all('seen', v)) m = { ...m, seen: v, ...(thread ? { threadUnseen: v ? 0 : thread.length } : {}) };
    }
    if (thread && known.some((e) => e.flagged)) m = { ...m, threadFlagged: true };
    return (ctx.unread && all('seen', true)) || (ctx.flagged && all('flagged', false)) ? null : m;
  }

  /**
   * Die gespeicherte Antwort `data`, zum Zeitpunkt `asked` erfragt, auf dem Stand von jetzt.
   * null, wenn sie sich nicht auf diesen Stand bringen lässt.
   */
  function apply(data, ctx, asked) {
    if (!data?.messages) return data;
    const s = read();
    for (const change of running) merge(s, change, Infinity);
    const touched = (account, folder) => [id(account, folder, ''), id(account, '', ''), id('', '', '')].some((k) => s.folders[k] > asked);
    if (touched(ctx.account, ctx.folder)) return null;
    if (data.messages.some((m) => touched(m.account?.id || ctx.account, m.folder || ctx.folder))) return null;
    const messages = data.messages.map((m) => rowWith(m, s, ctx, asked)).filter(Boolean);
    const gone = data.messages.length - messages.length;
    return { ...data, messages, ...(data.total === undefined ? {} : { total: Math.max(0, data.total - gone) }) };
  }

  function clear() {
    running.clear();
    try { localStorage.removeItem(KEY); } catch { /* nichts da */ }
  }

  return { begin, apply, clear };
})();
if (typeof window !== 'undefined') window.OwnWrites = OwnWrites;
