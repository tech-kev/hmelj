// Hmelj — der Abgleich mit der Android-App, die den ganzen Mailbestand eines Kontos auf
// dem Gerät hält. Die App fragt erst alles ab und danach nur noch, was sich seit ihrem
// Stand geändert hat:
//
//   GET  /api/changes?account=              die Ordner und der heutige Stand
//   POST /api/changes/rows?account=         alle Zeilen der genannten Ordner, in Seiten
//   GET  /api/changes?account=&since=…      was seitdem geschah, in Seiten
//   Ereignis `changed` auf /api/device/stream: für dieses Konto gibt es etwas abzuholen
//
// Alles kommt aus dem Verzeichnis (mailIndex.js) und dem Änderungsprotokoll
// (changeLog.js), nie vom Mailserver. Gelesen wird neben dem Hauptprozess: Hunderte
// Zeilen über die Datei verstreut können auf einer vollen Platte Sekunden dauern.
//
// Welchem Konto die Anfrage gilt und ob der Fragende das darf, entscheidet requireAuth
// (session.js). Bei einem geteilten Konto ist `userKey` damit der des Eigentümers, dem
// auch Verzeichnis und Protokoll gehören.
import * as cache from './cache.js';
import * as accounts from './accounts.js';
import * as mailIndex from './mailIndex.js';
import * as pushDevices from './pushDevices.js';
import { config } from './config.js';
import { currentUser } from './session.js';

const PAGE = 500, PAGE_MAX = 1000;
const FOLDERS_PER_PAGE = 100; // sonst liest eine Seite aus lauter leeren Ordnern hunderte Male
const WATCH_MS = 1000;
/** So oft höchstens je Konto, solange sich laufend etwas ändert. */
const TELL_EVERY_MS = 3000;

const fail = (status, message, answer) => Object.assign(new Error(message), { status, answer });
const resync = (reason) => fail(409, 'These changes are no longer available. Please compare everything once.', { code: 'resync', reason });

function pageSize(raw) {
  const n = Math.floor(Number(raw));
  return n >= 1 ? Math.min(n, PAGE_MAX) : PAGE;
}

/** Das Konto der Anfrage. Gibt es das für den Fragenden nicht (mehr), sagt `code` das der
 *  App eindeutig: Ein bloßes 404 könnte auch ein Proxy schicken, und sie löscht daraufhin. */
function requested() {
  if (!config.cacheEnabled) throw fail(501, 'This server runs without its message cache', { code: 'no-cache' });
  let account;
  try { account = accounts.currentAccount(); } catch (e) {
    throw e.status === 404 ? Object.assign(e, { answer: { code: 'account-gone' } }) : e;
  }
  return { account, userKey: currentUser().userKey };
}

const ROW_SQL = `i.folder, i.uid, i.subject, i.from_name, i.from_addr, i.to_json, i.date, i.size, i.seen, i.flagged, i.answered, i.forwarded,
  i.deleted, i.draft, i.has_attachment, i.attachment_names, i.preview, i.message_id, i.thread_id, l.labels`;
const LABELS_SQL = 'LEFT JOIN mail_labels l ON l.user_key=i.user_key AND l.account_id=i.account_id AND l.folder=i.folder AND l.uid=i.uid';

/** Eine Zeile wie in den Listen, dazu woran die App eine Mail wiedererkennt. */
function toMessage(r) {
  return {
    ...cache.rowToMessage(r),
    messageId: r.message_id || null,
    threadId: r.thread_id || null,
    ...(r.labels == null ? {} : { labels: r.labels.split('\n').filter(Boolean) }),
  };
}

/* ---------- Änderungen ---------- */

const cursorOf = (log, seq) => `${log.epoch}.${seq}`;
function parseCursor(raw) {
  const m = /^([0-9a-f]{16})\.(\d{1,16})$/.exec(String(raw));
  if (!m) throw fail(400, 'since is not valid');
  return { epoch: m[1], seq: Number(m[2]) };
}

const CHANGES_SQL = `SELECT c.seq, c.kind, c.folder AS c_folder, c.uid AS c_uid, ${ROW_SQL}
  FROM (SELECT * FROM change_log WHERE log=? AND seq>? ORDER BY seq LIMIT ?) c
  LEFT JOIN mail_index i ON c.kind='m' AND i.user_key=? AND i.account_id=? AND i.folder=c.folder AND i.uid=c.uid
  ${LABELS_SQL} ORDER BY c.seq`;

/**
 * `folderView` und `shortenSubjects` sind die der übrigen Listen (index.js). Ohne `since`
 * nur die Ordner und der Stand, ab dem danach zu fragen ist.
 */
export async function changes({ since, limit }, { folderView, shortenSubjects }) {
  const { account, userKey } = requested();
  const at = since == null || since === '' ? null : parseCursor(since);
  const log = cache.changes.open(userKey, account.id);
  if (at && at.epoch !== log.epoch) throw resync('database');
  const size = pageSize(limit);
  const own = [userKey, account.id];
  // Alles auf demselben Stand: „vollständig“ heißt hier auch, dass jede Zeile des Ordners
  // schon auf einer der Seiten bis zu dieser steht.
  const [[state], top, known, entries, folderRows, indexed, validity] = await cache.pages.snapshot([
    ['SELECT floor FROM change_state WHERE id=? AND account_id IS NOT NULL', [log.id]],
    ['SELECT MAX(seq) AS seq FROM change_log WHERE log=?', [log.id]],
    ['SELECT 1 FROM change_log WHERE log=? AND seq=?', [log.id, at?.seq ?? -1]],
    [CHANGES_SQL, [log.id, at?.seq ?? 0, at ? size + 1 : 0, ...own]],
    [cache.FOLDERS_SQL, own],
    ['SELECT folder, complete FROM mail_index_state WHERE user_key=? AND account_id=?', own],
    ['SELECT folder, value FROM folder_validity WHERE user_key=? AND account_id=?', own],
  ]);
  if (!state) throw resync('database'); // Konto währenddessen gelöscht
  if (at && at.seq !== state.floor && !known.length) throw resync(at.seq < state.floor ? 'expired' : 'database');

  const more = entries.length > size;
  if (more) entries.length = size;

  const list = folderRows.map(cache.rowToFolder);
  const scope = new Set(mailIndex.indexScope(account, list).map((f) => f.path));
  const complete = new Set(indexed.filter((r) => r.complete === 1).map((r) => r.folder));
  const uidv = new Map(validity.map((r) => [r.folder, r.value]));
  const viewed = (wanted) => folderView(account)(list)
    .map((f, order) => ({ ...f, order, uidv: uidv.get(f.path) ?? null, rows: !scope.has(f.path) ? 'none' : complete.has(f.path) ? 'complete' : 'pending' }))
    .filter((f) => !wanted || wanted.has(f.path));

  const mails = new Map(); // Ordner\0uid -> Zeile oder { folder, uid }, wenn es sie nicht mehr gibt
  const renamed = [], reset = new Set(), folders = new Set();
  for (const e of entries) {
    if (e.kind === 'm') mails.set(`${e.c_folder}\0${e.c_uid}`, e);
    else if (e.kind === 'f') folders.add(e.c_folder);
    else if (e.kind === 'n') renamed.push({ from: e.c_folder, to: e.c_uid });
    else if (e.kind === 'x') {
      reset.add(e.c_folder);
      // Was bis hierher weg ist, sagt der Eintrag für den ganzen Ordner mit.
      for (const [key, m] of mails) if (m.c_folder === e.c_folder && m.uid == null) mails.delete(key);
    }
  }
  const rows = [], removed = [];
  for (const m of mails.values()) {
    if (m.uid == null) removed.push({ folder: m.c_folder, uid: cache.uidOut(m.c_uid) });
    else rows.push(toMessage(m));
  }
  // Steht er nur gerade nicht in der Liste, ist sein Verzeichnis noch da: Die Liste war
  // unvollständig, oder der nächste Abgleich räumt es ab und meldet ihn dann noch einmal.
  const here = new Set([...list, ...indexed.map((r) => ({ path: r.folder }))].map((f) => f.path));
  return {
    cursor: cursorOf(log, at ? (entries.at(-1)?.seq ?? at.seq) : (top[0].seq ?? state.floor)),
    more,
    renamed,
    reset: [...reset],
    removed,
    rows: shortenSubjects(rows, account.id),
    folders: !at ? viewed() : folders.size ? viewed(folders) : [],
    foldersGone: [...folders].filter((p) => !here.has(p)),
    // Erst auf der letzten Seite: Nur dann ist alles davor auch angekommen.
    ...(more ? {} : { ready: list.length > 0, pending: list.map((f) => f.path).filter((p) => scope.has(p) && !complete.has(p)) }),
  };
}

/* ---------- der ganze Bestand ---------- */

const encodeAfter = (r) => Buffer.from(JSON.stringify([r.folder, r.date, r.uid])).toString('base64url');
function decodeAfter(raw, folder) {
  if (raw == null || raw === '') return null;
  try {
    const [path, date, uid] = JSON.parse(Buffer.from(String(raw), 'base64url').toString());
    if (path === folder && typeof uid === 'string' && (date === null || Number.isFinite(date))) return { date, uid };
  } catch { /* unten */ }
  throw fail(400, 'after does not belong to the first folder');
}

/** Die nächsten Zeilen eines Ordners, neueste zuerst. Zeilen ohne Datum (NULL) stehen im
 *  Index am Ende und fallen aus jedem Vergleich, deshalb kommen sie für sich. */
async function readFolder(userKey, accountId, folder, after, limit) {
  const read = (where, params, n) => cache.pages.all(`SELECT ${ROW_SQL} FROM mail_index i ${LABELS_SQL}
    WHERE i.user_key=? AND i.account_id=? AND i.folder=? AND ${where} ORDER BY i.date DESC, i.uid DESC LIMIT ?`, userKey, accountId, folder, ...params, n);
  const rows = after?.date === null ? []
    : after ? await read('(i.date, i.uid) < (?, ?)', [after.date, after.uid], limit) : await read('i.date IS NOT NULL', [], limit);
  if (rows.length < limit) {
    rows.push(...await (after?.date === null ? read('i.date IS NULL AND i.uid < ?', [after.uid], limit) : read('i.date IS NULL', [], limit - rows.length)));
  }
  return rows;
}

/**
 * Alle Zeilen der Ordner in `folders`, in dieser Reihenfolge. Die Antwort nennt in `done`,
 * welche davon fertig sind, und in `after`, wo es im ersten der übrigen weitergeht. Der
 * Server merkt sich nichts: Eine verlorene Seite wird einfach noch einmal gefragt.
 */
export async function rows({ folders, after, limit }, { shortenSubjects }) {
  const { account, userKey } = requested();
  if (!Array.isArray(folders) || !folders.every((f) => typeof f === 'string')) throw fail(400, 'folders must be a list of paths');
  const size = pageSize(limit);
  let from = decodeAfter(after, folders[0]);
  const out = [], done = [];
  let next = null;
  for (const folder of folders.slice(0, FOLDERS_PER_PAGE)) {
    const want = size - out.length;
    const found = await readFolder(userKey, account.id, folder, from, want + 1);
    from = null;
    out.push(...found.slice(0, want));
    if (found.length > want) { next = encodeAfter(found[want - 1]); break; }
    done.push(folder);
    if (out.length === size) break;
  }
  return { rows: shortenSubjects(out.map(toMessage), account.id), done, after: next };
}

/* ---------- „es gibt etwas abzuholen“ ---------- */

const about = (s) => ({ account: s.accountId, cursor: cursorOf(s, cache.changes.last(s.id)) });

/** Der Stand jedes Kontos, das dieser Nutzer sehen darf und dessen Änderungen eine App abholt. */
const standing = (userKey) => cache.changes.active()
  .filter((s) => accounts.accessorKeysFor(s.userKey, s.accountId).includes(userKey)).map(about);

const told = new Map(); // Protokoll -> { seq, at }

/** Vergleicht den Zählerstand der Protokolle, statt sich an jede Stelle zu hängen, die
 *  etwas ändert: So fehlt keine, auch nicht bei stummen Ordnern und in Ruhezeiten. */
function tell() {
  if (!pushDevices.anyConnected()) return;
  const now = Date.now();
  for (const s of cache.changes.active()) {
    const last = told.get(s.id);
    if (last?.seq === s.seq || now - (last?.at || 0) < TELL_EVERY_MS) continue;
    told.set(s.id, { seq: s.seq, at: now });
    const data = about(s);
    for (const key of accounts.accessorKeysFor(s.userKey, s.accountId)) pushDevices.sendChanged(key, data);
  }
}

export function start() {
  if (!config.cacheEnabled) return;
  pushDevices.setHooks({ standing });
  setInterval(tell, WATCH_MS).unref();
}
