// Hmelj — das Änderungsprotokoll: was sich in einem Konto seit einem bestimmten Stand
// geändert hat, damit eine App mit dem ganzen Mailbestand auf dem Gerät nur das abholt
// (appSync.js), statt hunderte Ordner zu vergleichen.
//
// Geschrieben wird es von Triggern auf mail_index, mail_labels, folders,
// mail_index_state und folder_validity. Damit ist jeder Weg erfasst, auf dem dort etwas
// hineinkommt, sich ändert oder verschwindet, gleich bei welchem Anbieter. Ein Eintrag
// nennt nur, WAS sich geändert hat; den heutigen Stand holt sich, wer das Protokoll liest:
//
//   m  eine Mail (folder, uid): Zeile oder Labels neu, geändert oder weg
//   x  alle Zeilen eines Ordners gelten nicht mehr (neu nummeriert, geleert, gelöscht).
//      Was danach noch dort liegt, folgt als eigene Einträge
//   n  ein Ordner heißt anders: folder ist der alte, uid der neue Pfad
//   f  ein Ordner: Name, Zähler, Nummerierung, ob Verzeichnis und Labels gelesen sind
//
// Ein Konto hat erst ein Protokoll, wenn eine App danach gefragt hat. Alle anderen kostet
// es nichts, und in einer bestehenden Datenbank ist nichts nachzutragen.
//
// Ein Stand ist „Kennung.Nummer“. Er gilt, solange es seinen Eintrag gibt oder genau bis
// zu ihm gekürzt wurde. Sonst muss die App einmal ganz vergleichen:
//   - andere Kennung: die Datenbank wurde neu angelegt
//   - Eintrag gekürzt: der Stand ist zu alt
//   - Eintrag nie dagewesen: nach einem Stromausfall fehlen die letzten Sekunden (siehe
//     synchronous in cache.js), oder die Datenbank kommt aus einer Sicherung. Deshalb
//     überspringt jeder Start ein Stück der Zählung, sonst bekäme ein neuer Eintrag die
//     Nummer eines verlorenen.
//
// Die Trigger bleiben in der Datei und kennen nur SQL: Auch eine ältere Version, die
// danach wieder darauf läuft, kann schreiben und protokolliert dabei weiter.
import crypto from 'node:crypto';
import { log } from './log.js';

const clog = log.scope('changes');

/** So viele Einträge je Konto. Ein Konto mit mehr Änderungen seit der letzten Frage
 *  vergleicht die App ohnehin schneller ganz. */
const MAX_ENTRIES = 100_000;
/** So lange wird für eine App mitgeschrieben, die nicht mehr fragt. */
const UNUSED_MS = 45 * 24 * 3600e3;
const ASKED_EVERY_MS = 12 * 3600e3;
/** Gekürzt wird in kleinen Stücken: Es läuft im Serverprozess. */
const TIDY_SLICE = 200;
const TIDY_EVERY_MS = 60e3;
const TIDY_PAUSE_MS = 250;

/** Was eine App von einer Zeile zu sehen bekommt. Ohne die Sortierschlüssel. */
const ROW_COLS = ['subject', 'from_name', 'from_addr', 'to_json', 'date', 'size', 'seen', 'flagged', 'answered', 'forwarded',
  'deleted', 'draft', 'has_attachment', 'message_id', 'thread_id', 'attachment_names', 'preview'];
const FOLDER_COLS = ['name', 'delimiter', 'parent', 'special_use', 'subscribed', 'hidden', 'total', 'unseen', 'sort_rank'];

const differ = (cols) => `(${cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')})`;
const mine = (row) => `user_key=${row}.user_key AND account_id=${row}.account_id`;
/** Wird für dieses Konto mitgeschrieben? Mit `folder`: und nicht gerade am Stück gelöscht? */
const active = (row, folder) => `EXISTS (SELECT 1 FROM change_state WHERE ${mine(row)}${folder ? ` AND quiet IS NOT ${row}.${folder}` : ''})`;
const write = (row, kind, folder, uid = 'NULL') => `
  UPDATE change_state SET seq=seq+1, held=held+1 WHERE ${mine(row)};
  INSERT INTO change_log (log, seq, kind, folder, uid, at) SELECT id, seq, '${kind}', ${row}.${folder}, ${uid}, unixepoch() FROM change_state WHERE ${mine(row)};`;

const mail = (row) => write(row, 'm', 'folder', `${row}.uid`);
const folder = (row, col = 'folder') => write(row, 'f', col);
const TRIGGERS = {
  change_mail_insert: `INSERT ON mail_index WHEN ${active('NEW', 'folder')} BEGIN ${mail('NEW')} END`,
  change_mail_update: `UPDATE ON mail_index WHEN ${active('NEW', 'folder')} AND ${differ(ROW_COLS)} BEGIN ${mail('NEW')} END`,
  change_mail_delete: `DELETE ON mail_index WHEN ${active('OLD', 'folder')} BEGIN ${mail('OLD')} END`,
  change_labels_insert: `INSERT ON mail_labels WHEN ${active('NEW', 'folder')} BEGIN ${mail('NEW')} END`,
  change_labels_update: `UPDATE ON mail_labels WHEN ${active('NEW', 'folder')} AND ${differ(['labels'])} BEGIN ${mail('NEW')} END`,
  // Mit der Mail zusammen gelöscht: Die hat ihren Eintrag schon.
  change_labels_delete: `DELETE ON mail_labels WHEN ${active('OLD', 'folder')}
    AND EXISTS (SELECT 1 FROM mail_index WHERE ${mine('OLD')} AND folder=OLD.folder AND uid=OLD.uid) BEGIN ${mail('OLD')} END`,
  change_folder_insert: `INSERT ON folders WHEN ${active('NEW')} BEGIN ${folder('NEW', 'path')} END`,
  change_folder_update: `UPDATE ON folders WHEN ${active('NEW')} AND ${differ(FOLDER_COLS)} BEGIN ${folder('NEW', 'path')} END`,
  change_folder_delete: `DELETE ON folders WHEN ${active('OLD')} BEGIN ${folder('OLD', 'path')} END`,
  change_state_insert: `INSERT ON mail_index_state WHEN ${active('NEW')} BEGIN ${folder('NEW')} END`,
  change_state_update: `UPDATE OF complete, labels_at ON mail_index_state
    WHEN ${active('NEW')} AND (${differ(['complete'])} OR (NEW.labels_at IS NULL) <> (OLD.labels_at IS NULL)) BEGIN ${folder('NEW')} END`,
  change_state_delete: `DELETE ON mail_index_state WHEN ${active('OLD')} BEGIN ${folder('OLD')} END`,
  change_validity_insert: `INSERT ON folder_validity WHEN ${active('NEW')} BEGIN ${folder('NEW')} END`,
  change_validity_update: `UPDATE OF value ON folder_validity WHEN ${active('NEW')} AND ${differ(['value'])} BEGIN ${folder('NEW')} END`,
};

/** `db` ist die Verbindung aus cache.js, deren Tabellen es schon geben muss. */
export function changeLog(db, { max = MAX_ENTRIES } = {}) {
  db.exec(`
  -- Je Konto (des Eigentümers) eine Zeile. seq: zuletzt vergebene Nummer, floor: bis dahin
  -- gekürzt, held: Zahl der Einträge, quiet: Ordner, der gerade am Stück gelöscht wird.
  -- Ohne account_id: aufgegeben, tidy() räumt die Einträge weg.
  CREATE TABLE IF NOT EXISTS change_state (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_key TEXT, account_id TEXT, epoch TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0, floor INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0,
    asked_at INTEGER NOT NULL, quiet TEXT,
    UNIQUE (user_key, account_id)
  );
  CREATE TABLE IF NOT EXISTS change_log (
    log INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, folder TEXT NOT NULL, uid TEXT,
    PRIMARY KEY (log, seq)
  ) WITHOUT ROWID;`);
  // Nachträglich dazugekommen: wann, in Sekunden. Danach fragt nur appActions.js, um einen Umzug von einer Kopie zu
  // unterscheiden. Ältere Einträge haben keine Zeit.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('change_log') WHERE name='at'").get()) db.exec('ALTER TABLE change_log ADD COLUMN at INTEGER');
  db.exec(`${Object.entries(TRIGGERS).map(([name, body]) => `DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} AFTER ${body};`).join('\n')}
  `);
  db.prepare('UPDATE change_state SET seq=seq+?').run(crypto.randomInt(1e6, 1e9));

  const find = db.prepare('SELECT * FROM change_state WHERE user_key=? AND account_id=?');
  const state = (userKey, accountId) => find.get(userKey, accountId) || null;

  /** Das Protokoll eines Kontos für jemanden, der es liest. Beginnt es, wenn es noch keines gibt. */
  function open(userKey, accountId) {
    const now = Date.now();
    const s = state(userKey, accountId);
    if (s && now - s.asked_at < ASKED_EVERY_MS) return s;
    db.prepare(`INSERT INTO change_state (user_key, account_id, epoch, asked_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_key, account_id) DO UPDATE SET asked_at=excluded.asked_at`).run(userKey, accountId, crypto.randomBytes(8).toString('hex'), now);
    return state(userKey, accountId);
  }

  const add = db.transaction((userKey, accountId, kind, path, uid = null) => {
    if (!db.prepare('UPDATE change_state SET seq=seq+1, held=held+1 WHERE user_key=? AND account_id=?').run(userKey, accountId).changes) return;
    db.prepare(`INSERT INTO change_log (log, seq, kind, folder, uid, at)
      SELECT id, seq, ?, ?, ?, unixepoch() FROM change_state WHERE user_key=? AND account_id=?`).run(kind, path, uid, userKey, accountId);
  });

  /** `fn` löscht alle Zeilen eines Ordners: ein Eintrag statt einem je Mail. */
  const wholeFolder = db.transaction((userKey, accountId, path, fn) => {
    add(userKey, accountId, 'x', path);
    const quiet = db.prepare('UPDATE change_state SET quiet=? WHERE user_key=? AND account_id=?');
    quiet.run(path, userKey, accountId);
    fn();
    quiet.run(null, userKey, accountId);
  });

  /** Ein Ordner heißt jetzt anders, siehe cache.js#renameFolders. */
  const renamed = (userKey, accountId, from, to) => add(userKey, accountId, 'n', from, to);

  /** Kein Protokoll mehr für dieses Konto, ohne `accountId` für alle dieses Nutzers. */
  function retire(userKey, accountId = null) {
    db.prepare('UPDATE change_state SET user_key=NULL, account_id=NULL WHERE user_key=? AND account_id=COALESCE(?, account_id)').run(userKey, accountId);
  }

  const rekey = (oldKey, newKey) => db.prepare('UPDATE change_state SET user_key=? WHERE user_key=?').run(newKey, oldKey);

  const listActive = db.prepare('SELECT id, user_key AS userKey, account_id AS accountId, epoch, seq FROM change_state WHERE account_id IS NOT NULL');
  const lastEntry = db.prepare('SELECT COALESCE((SELECT MAX(seq) FROM change_log WHERE log=s.id), s.floor) AS seq FROM change_state s WHERE id=?').pluck();

  /* ---------- aufräumen ---------- */

  const trimming = new Set(); // über der Obergrenze, bis wieder etwas Luft ist
  const oldest = db.prepare('SELECT seq FROM change_log WHERE log=? ORDER BY seq LIMIT ?').pluck();
  const roomy = Math.floor(max * 0.9);
  const trim = db.transaction((s) => {
    const cut = oldest.all(s.id, s.account_id === null ? TIDY_SLICE : Math.min(TIDY_SLICE, s.held - roomy)).at(-1);
    if (cut === undefined) { // leer: nur bei einem aufgegebenen Protokoll
      db.prepare('DELETE FROM change_state WHERE id=? AND account_id IS NULL').run(s.id);
      return false;
    }
    const n = db.prepare('DELETE FROM change_log WHERE log=? AND seq<=?').run(s.id, cut).changes;
    db.prepare('UPDATE change_state SET floor=?, held=held-? WHERE id=?').run(cut, n, s.id);
    return true;
  });

  /** Ein Stück Aufräumarbeit. True: es ist noch mehr zu tun. */
  function tidy() {
    let more = false;
    for (const s of db.prepare('SELECT * FROM change_state').all()) {
      if (s.account_id !== null && Date.now() - s.asked_at > UNUSED_MS) {
        clog.info('No app has asked for the changes of an account for a long time, they are no longer recorded');
        retire(s.user_key, s.account_id);
        more = true;
        continue;
      }
      if (s.held > max) trimming.add(s.id);
      else if (s.held <= roomy) trimming.delete(s.id);
      if (s.account_id === null || trimming.has(s.id)) more = trim(s) || more;
    }
    return more;
  }
  (function next(ms) {
    setTimeout(() => {
      let more = false;
      try { more = tidy(); } catch (e) { if (db.open) clog.warn('Trimming the change log failed:', e.message); }
      next(more ? TIDY_PAUSE_MS : TIDY_EVERY_MS);
    }, ms).unref();
  }(TIDY_EVERY_MS));

  return {
    state, open, wholeFolder, renamed, retire, rekey, tidy,
    active: () => listActive.all(),
    /** Die Nummer des neuesten Eintrags, also der heutige Stand. */
    last: (id) => lastEntry.get(id) ?? 0,
  };
}
