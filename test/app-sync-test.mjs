// Das Änderungsprotokoll und die Schnittstelle der Android-App (server/changeLog.js,
// server/appSync.js), ohne Mailserver: Ein nachgebautes Handy (phone-model.mjs) muss nach
// jeder Folge von Änderungen genau das haben, was im Verzeichnis steht.
//
//   node test/app-sync-test.mjs [Startwert]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Phone } from './phone-model.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-appsync-'));
Object.assign(process.env, { DATA_DIR: TMP, CACHE_DIR: TMP, HMELJ_SECRET: 'nur-fuer-den-test', LOG: 'warn' });
const cache = await import('../server/cache.js');
const { changeLog } = await import('../server/changeLog.js');
const uidValidity = await import('../server/uidValidity.js');
const appSync = await import('../server/appSync.js');
const accounts = await import('../server/accounts.js');
const { createUser, runAsViewer, requireAuth, createSession, userKey } = await import('../server/session.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);

const kevin = createUser('kevin', 'ein-passwort'), gast = createUser('gast', 'ein-passwort');
const U = userKey('kevin');
const view = { folderView: () => (list) => list, shortenSubjects: (rows) => rows };
/** Eine Anfrage, wie requireAuth sie einordnet. */
const as = (user, account, fn) => new Promise((resolve, reject) => {
  requireAuth({ query: { account }, headers: { cookie: `hmelj_session=${createSession(user)}` } }, {}, () => fn().then(resolve, reject));
});
const unpack = (p) => p.catch((e) => { throw Object.assign(e, e.answer); });
const asker = (user, account) => ({
  changes: (q) => unpack(as(user, account, () => appSync.changes(q, view))),
  rows: (b) => unpack(as(user, account, () => appSync.rows(b, view))),
});
const refused = async (p) => { try { await p; return null; } catch (e) { return [e.status, e.code, e.reason].filter((x) => x !== undefined); } };
const newAccount = (label) => new Promise((resolve) => {
  requireAuth({ query: {}, headers: { cookie: `hmelj_session=${createSession(kevin)}` } }, {}, () => resolve(accounts.saveAccount({
    label, email: `${label}@test.invalid`, type: 'imap', trashFolder: 'Trash',
    imap: { host: 'x.invalid', port: 993, secure: true, user: 'x', pass: 'x' }, smtp: { host: 'x.invalid', port: 465, secure: true, user: 'x', pass: 'x' },
  })));
});

const folder = (p, extra = {}) => ({ path: p, name: p.split('/').pop(), delimiter: '/', parent: '', specialUse: null, total: 0, unseen: 0, ...extra });
const mail = (uid, extra = {}) => ({
  uid, subject: `Mail ${uid}`, from: { name: 'A', address: 'a@x.example' }, to: [{ name: '', address: 'b@x.example' }],
  date: new Date(1.7e12 + (Number(uid) || 0) * 6e4).toISOString(), size: 100, seen: false, messageId: `<${uid}@x.example>`, threadKey: `<${uid}@x.example>`, ...extra,
});
/** Ein Ordner, dessen Verzeichnis vollständig ist. */
const fill = (acc, p, mails, use = null) => {
  cache.indexBegin(U, acc, p);
  cache.indexAdd(U, acc, p, use, mails, Date.now());
  cache.indexSetState(U, acc, p, { complete: 1, checked_at: Date.now(), total: mails.length });
};
const entries = (acc) => { const s = cache.changes.state(U, acc); return s ? cache.db.prepare('SELECT * FROM change_log WHERE log=? ORDER BY seq').all(s.id) : []; };
/** Wie viele Einträge `fn` hinterlässt. */
const logged = (acc, fn) => { const n = entries(acc).length; fn(); return entries(acc).slice(n).map((e) => e.kind + ':' + e.folder + (e.uid ? `/${e.uid}` : '')); };
const inIndex = (acc) => cache.db.prepare(`SELECT i.folder, i.uid, i.seen, i.flagged, i.subject, i.preview, l.labels FROM mail_index i
  LEFT JOIN mail_labels l ON l.user_key=i.user_key AND l.account_id=i.account_id AND l.folder=i.folder AND l.uid=i.uid WHERE i.account_id=?`).all(acc)
  .map((r) => [r.folder, r.uid, !!r.seen, !!r.flagged, r.subject, r.preview || '', (r.labels || '').split('\n').filter(Boolean)].join('|')).sort();
const onPhone = (phone) => [...phone.mails.values()].map((m) => [m.folder, m.uid, m.seen, m.flagged, m.subject, m.preview, m.labels || []].join('|')).sort();
const matches = (phone, acc) => { const a = inIndex(acc), b = onPhone(phone); return a.length === b.length && a.every((x, i) => x === b[i]); };
const difference = (phone, acc) => { const a = new Set(inIndex(acc)), b = new Set(onPhone(phone)); return JSON.stringify({ fehlt: [...a].filter((x) => !b.has(x)).slice(0, 3), zuviel: [...b].filter((x) => !a.has(x)).slice(0, 3) }); };

try {
  const { id: A } = await newAccount('erstes');
  const FOLDERS = [folder('INBOX', { specialUse: '\\Inbox' }), folder('Archiv'), folder('Archiv/2026'), folder('Trash', { specialUse: '\\Trash' })];
  cache.upsertFolders(U, A, FOLDERS);
  fill(A, 'INBOX', [1, 2, 3, 4, 5].map((n) => mail(n)), '\\Inbox');
  fill(A, 'Archiv', Array.from({ length: 23 }, (_, i) => mail(100 + i)));
  fill(A, 'Trash', [mail(900)], '\\Trash');

  console.log('der erste Bezug');
  same(entries(A).length, 0, 'ohne App wird nichts mitgeschrieben');
  const start = await asker(kevin, A).changes({});
  ok(/^[0-9a-f]{16}\.0$/.test(start.cursor) && start.more === false && !start.rows.length, 'die erste Antwort nennt den Stand', JSON.stringify(start.cursor));
  same(start.folders.map((f) => [f.path, f.rows, f.order]), [['INBOX', 'complete', 0], ['Archiv', 'complete', 1], ['Archiv/2026', 'pending', 2], ['Trash', 'complete', 3]], 'und alle Ordner, auch einen, der noch nicht gelesen ist');
  same([start.ready, start.pending], [true, ['Archiv/2026']], 'der steht unter pending');
  const ask = asker(kevin, A);
  const p1 = await ask.rows({ folders: ['Trash', 'Archiv', 'INBOX'], limit: 10 });
  same([p1.rows.map((r) => r.uid), p1.done], [[900, 122, 121, 120, 119, 118, 117, 116, 115, 114], ['Trash']], 'Seiten gehen über Ordner hinweg, neueste zuerst, in der gewünschten Reihenfolge');
  const p2 = await ask.rows({ folders: ['Archiv', 'INBOX'], after: p1.after, limit: 10 });
  same(p2.rows.map((r) => r.uid), [113, 112, 111, 110, 109, 108, 107, 106, 105, 104], 'die nächste schließt nahtlos an');
  same((await ask.rows({ folders: ['Archiv', 'INBOX'], after: p1.after, limit: 10 })).rows, p2.rows, 'noch einmal gefragt: dieselbe Antwort');
  const p3 = await ask.rows({ folders: ['Archiv', 'INBOX'], after: p2.after, limit: 10 });
  same([p3.rows.length, p3.done, p3.after], [9, ['Archiv', 'INBOX'], null], 'am Ende sind alle fertig');
  ok(p3.rows[0].messageId === '<103@x.example>' && p3.rows[0].threadId && p3.rows[0].folder === 'Archiv', 'jede Zeile nennt Message-ID, Unterhaltung und Ordner');
  same(await refused(ask.rows({ folders: ['INBOX'], after: p1.after })), [400], 'eine Fortsetzung aus einem anderen Ordner wird abgelehnt');
  same(await refused(ask.rows({ folders: 'INBOX' })), [400], 'und etwas, das keine Liste ist');
  cache.db.prepare("UPDATE mail_index SET date=NULL WHERE account_id=? AND uid IN ('100','101','102')").run(A);
  const undated = new Phone(ask); await undated.full({ limit: 4 });
  same(undated.in('Archiv').length, 23, 'Mails ohne Datum fehlen nicht');

  console.log('\nÄnderungen');
  const phone = new Phone(ask); await phone.full({ limit: 7 });
  ok(matches(phone, A), 'das Handy hat alles', difference(phone, A));
  same((await ask.changes({ since: phone.cursor })), { cursor: phone.cursor, more: false, renamed: [], reset: [], removed: [], rows: [], folders: [], foldersGone: [], ready: true, pending: ['Archiv/2026'] }, 'nichts geschehen: derselbe Stand, leere Listen');
  cache.applyFlags(U, A, 'Archiv', [100, 101], { add: ['\\Seen'] });
  cache.removeMessages(U, A, 'INBOX', [5], { target: 'Archiv' });
  cache.indexAdd(U, A, 'Archiv', null, [mail(130, { messageId: '<5@x.example>' })], Date.now());
  const page = await ask.changes({ since: phone.cursor });
  same([page.rows.map((r) => [r.folder, r.uid, r.seen, r.messageId]), page.removed], [[['Archiv', 100, true, '<100@x.example>'], ['Archiv', 101, true, '<101@x.example>'], ['Archiv', 130, false, '<5@x.example>']], [{ folder: 'INBOX', uid: 5 }]], 'gelesen, verschoben: genau das, und an der Message-ID wiederzuerkennen');
  same(await ask.changes({ since: phone.cursor }), page, 'eine verlorene Seite kommt genauso noch einmal');
  await phone.pull();
  ok(matches(phone, A), 'das Handy ist auf Stand', difference(phone, A));

  console.log('\nmitgeschrieben wird nur, was sich wirklich ändert');
  const N = (fn) => logged(A, fn);
  same(N(() => cache.applyFlags(U, A, 'Archiv', [100], { add: ['\\Seen'] })), [], 'schon gelesen');
  same(N(() => cache.indexFlags(U, A, 'Archiv', [{ uid: 100, seen: true }, { uid: 101, seen: true }, { uid: 102, seen: true }])), ['m:Archiv/102'], 'Markierungen vom Server: nur die geänderte');
  same(cache.db.prepare('SELECT total_changes() AS n').get().n - (() => { const n = cache.db.prepare('SELECT total_changes() AS n').get().n; cache.indexFlags(U, A, 'Archiv', [{ uid: 100, seen: true }, { uid: 101, seen: true }]); return n; })(), 0, 'und unveränderte werden auch nicht geschrieben');
  same(N(() => cache.indexAdd(U, A, 'Archiv', null, [mail(110)], Date.now())), [], 'dieselbe Zeile noch einmal gelesen');
  same(N(() => cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [mail(1), mail(2), mail(6)])), ['m:INBOX/6'], 'der Abgleich bringt bekannte und eine neue Mail');
  same(N(() => cache.saveMessageContent(U, A, 'INBOX', 6, { text: 'Hallo' }, 5, 'Hallo')), ['m:INBOX/6'], 'eine Vorschauzeile');
  same(N(() => { cache.pruneMissing(U, A, 'INBOX', [6]); cache.pruneMissingExact(U, A, 'INBOX', ['1', '2']); }), [], 'aus dem Zwischenspeicher gefallen ist nicht gelöscht');
  same(N(() => cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [mail(6)])), [], 'und zurückgekommen nicht neu');
  ok(cache.queryFolder(U, A, 'INBOX', { fromIndex: true }).messages.find((m) => m.uid === 6).preview === 'Hallo', 'die Vorschau bleibt dabei');
  same(N(() => { cache.upsertFolders(U, A, FOLDERS); cache.indexSetState(U, A, 'INBOX', { complete: 1, checked_at: Date.now() }); }), [], 'dieselbe Ordnerliste, derselbe Zustand');
  same(N(() => cache.adjustFolderCounts(U, A, 'INBOX', { unseenDelta: 1 })), ['f:INBOX'], 'ein anderer Zähler');
  same(N(() => cache.applyFlagsSnapshot(U, A, 'INBOX', [{ uid: 6, seen: true }])), ['m:INBOX/6'], 'in einem anderen Programm gelesen');
  await phone.pull({ limit: 2 });
  ok(matches(phone, A) && phone.folders.get('INBOX').unseen === 1, 'das Handy ist auf Stand', difference(phone, A));

  console.log('\nLabels (Gmail)');
  same(N(() => cache.setLabels(U, A, 'Archiv', [{ uid: 100, labels: ['Projekte', '\\Inbox'] }, { uid: 101, labels: [] }])), ['m:Archiv/100', 'm:Archiv/101'], 'neu gelesen');
  same(N(() => cache.setLabels(U, A, 'Archiv', [{ uid: 100, labels: ['\\Inbox', 'Projekte'] }])), [], 'noch einmal dieselben');
  same(N(() => cache.indexRemove(U, A, 'Archiv', [101])), ['m:Archiv/101'], 'mit der Mail gelöscht: ein Eintrag');
  await phone.pull();
  same(phone.mails.get('Archiv\x00100').labels, ['Projekte', '\\Inbox'], 'kommen mit der Zeile');
  same(phone.mails.get('Archiv\x00102').labels, undefined, 'noch nicht gelesene fehlen');

  console.log('\nganze Ordner');
  uidValidity.observe(U, A, 'Archiv', '1');
  await phone.pull();
  same(phone.folders.get('Archiv').uidv, '1', 'die Nummerierung kommt mit dem Ordner');
  const before = entries(A).length;
  uidValidity.observe(U, A, 'Archiv', '2');
  ok(entries(A).length - before <= 3, 'neu nummeriert: ein Eintrag für alle Mails', String(entries(A).length - before));
  const last = await phone.pull();
  same([last.reset, last.pending, last.removed], [['Archiv'], ['Archiv', 'Archiv/2026'], []], 'alles darin ist ungültig, und der Ordner noch nicht neu gelesen');
  ok(phone.in('Archiv').length > 20 && phone.in('Archiv').every((m) => !m.sure) && phone.folders.get('Archiv').uidv === '2', 'das Handy zeigt es weiter, aber unbestätigt');
  fill(A, 'Archiv', [mail(1, { messageId: '<100@x.example>' }), mail(2, { messageId: '<5@x.example>' })]);
  await phone.pull({ limit: 1 });
  ok(matches(phone, A) && phone.in('Archiv').length === 2, 'neu gelesen: nur noch die neuen Nummern', difference(phone, A));

  same(N(() => cache.clearFolder(U, A, 'Trash')), ['x:Trash'], 'geleert: ein Eintrag');
  await phone.pull();
  ok(!phone.in('Trash').length && phone.folders.has('Trash'), 'die Mails sind weg, der Ordner nicht');

  cache.renameFolders(U, A, [{ from: 'Archiv', to: 'Ablage' }, { from: 'Archiv/2026', to: 'Ablage/2026' }]);
  const moved = await phone.pull(); // die Ordnerliste vom Mailserver ist noch nicht da
  same([moved.renamed[0], moved.foldersGone.sort(), moved.pending], [{ from: 'Archiv', to: 'Ablage' }, ['Archiv', 'Archiv/2026'], ['Ablage', 'Ablage/2026']], 'umbenannt: alter und neuer Name, und der neue wird noch gelesen');
  same(cache.getFolders(U, A).filter((f) => /^Ablage/.test(f.path)).map((f) => [f.path, f.name, f.parent]), [['Ablage', 'Ablage', ''], ['Ablage/2026', '2026', 'Ablage']], 'der neue steht sofort in der Ordnerliste');
  ok(phone.in('Ablage').length === 2 && !phone.in('Archiv').length, 'die Mails liegen gleich im neuen, bevor der Server ihn gelesen hat');
  const LIST = [FOLDERS[0], folder('Ablage'), folder('Ablage/2026', { parent: 'Ablage' }), FOLDERS[3]];
  cache.upsertFolders(U, A, LIST);
  await phone.pull();
  ok(phone.in('Ablage').length === 2, 'und bleiben es mit der Liste vom Mailserver');
  fill(A, 'Ablage', [mail(1, { messageId: '<100@x.example>' })]);
  await phone.pull();
  ok(matches(phone, A), 'danach bestätigt', difference(phone, A));

  console.log('\nein Ordner fehlt nur kurz in der Liste');
  const held = phone.mails.size;
  same(N(() => cache.upsertFolders(U, A, [])), [], 'eine leere Liste ist keine Antwort: nichts geschieht');
  same(cache.getFolders(U, A).length, 4, 'die Ordner bleiben');
  cache.upsertFolders(U, A, [LIST[0], LIST[2], LIST[3]]);
  let gap = await phone.pull();
  ok(!gap.foldersGone.length && phone.mails.size === held && matches(phone, A), 'solange sein Verzeichnis da ist, gilt er nicht als weg', difference(phone, A));
  const fresh = new Phone(ask); await fresh.full();
  ok(!fresh.folders.has('Ablage'), 'ein ganzer Vergleich in diesem Moment kennt ihn nicht');
  cache.upsertFolders(U, A, LIST);
  await Promise.all([phone.pull(), fresh.pull({ limit: 1 })]);
  ok(matches(phone, A) && matches(fresh, A) && fresh.in('Ablage').length === 1, 'wieder in der Liste: beide haben seine Mails', difference(fresh, A));
  cache.upsertFolders(U, A, [LIST[0], LIST[2], LIST[3]]); await phone.pull();
  cache.pruneMissingFolders(U, A, [LIST[0], LIST[2], LIST[3]].map((f) => f.path));
  gap = await phone.pull();
  ok(gap.foldersGone.includes('Ablage') && !phone.folders.has('Ablage') && !phone.in('Ablage').length, 'wirklich weg: der nächste Abgleich räumt ihn ab, und die App erfährt es', JSON.stringify(gap));
  cache.upsertFolders(U, A, LIST); fill(A, 'Ablage', [mail(1, { messageId: '<100@x.example>' })]);
  await phone.pull();
  ok(matches(phone, A), 'und wieder angelegt kommt er neu', difference(phone, A));
  // Das Ziel gab es schon einmal: in einem anderen Programm gelöscht, hier noch verzeichnet.
  cache.upsertFolders(U, A, [...LIST, folder('Neu')]); fill(A, 'Neu', [mail(7), mail(8)]);
  await phone.pull();
  cache.renameFolders(U, A, [{ from: 'Ablage', to: 'Neu' }]);
  gap = await phone.pull();
  ok(gap.pending.includes('Neu') && phone.in('Neu').length === 1 && phone.in('Neu')[0].messageId === '<100@x.example>', 'auf einen Namen umbenannt, dessen altes Verzeichnis noch da war: Es gelten die umgezogenen Mails', JSON.stringify([gap.pending, onPhone(phone)]));
  fill(A, 'Neu', [mail(1, { messageId: '<100@x.example>' })]);
  await phone.pull();
  ok(matches(phone, A), 'und werden bestätigt', difference(phone, A));
  cache.renameFolders(U, A, [{ from: 'Neu', to: 'Ablage' }]); fill(A, 'Ablage', [mail(1, { messageId: '<100@x.example>' })]); cache.upsertFolders(U, A, LIST);
  await phone.pull();
  // Ein Ordner, der bisher nur eine Ansicht war (Gmail), hat auf einmal eigene Zeilen.
  phone.folders.set('Ablage', { ...phone.folders.get('Ablage'), rows: 'none' }); phone.drop('Ablage');
  cache.adjustFolderCounts(U, A, 'Ablage', { totalDelta: 1 });
  await phone.pull();
  ok(phone.in('Ablage').length === 1 && matches(phone, A), 'bisher nur eine Ansicht, jetzt vollständig: Seine Zeilen werden nachgeholt', difference(phone, A));

  console.log('\nein Stand, der nicht mehr gilt');
  same(await refused(ask.changes({ since: 'quatsch' })), [400], 'unlesbar');
  same(await refused(ask.changes({ since: `${'0'.repeat(16)}.5` })), [409, 'resync', 'database'], 'aus einer anderen Datenbank');
  const [epoch, seq] = phone.cursor.split('.');
  same(await refused(ask.changes({ since: `${epoch}.${Number(seq) + 1}` })), [409, 'resync', 'database'], 'aus der Zukunft: nach einem Stromausfall fehlt der letzte Eintrag');
  {
    // Ein Neustart: dieselbe Datei, ein neues Modul. Der alte Stand gilt weiter, und keine Nummer wird zweimal vergeben.
    const held = entries(A).at(-1).seq;
    cache.db.prepare('DELETE FROM change_log WHERE log=? AND seq=?').run(cache.changes.state(U, A).id, held); // verloren
    cache.db.prepare('UPDATE change_state SET held=held-1').run();
    changeLog(cache.db);
    cache.applyFlags(U, A, 'INBOX', [2], { add: ['\\Flagged'] });
    ok(entries(A).at(-1).seq > held + 1e6 - 1, 'nach einem Start geht es mit anderen Nummern weiter');
    same(await refused(ask.changes({ since: `${epoch}.${held}` })), [409, 'resync', 'database'], 'der verlorene Stand wird erkannt, obwohl schon Neues da ist');
    const older = entries(A).at(-2).seq;
    same((await ask.changes({ since: `${epoch}.${older}` })).rows.map((r) => r.uid), [2], 'ein älterer gilt noch');
    await phone.pull();
    ok(phone.resyncs === 1 && matches(phone, A), 'das Handy vergleicht einmal ganz und stimmt wieder', difference(phone, A));
  }

  console.log('\nObergrenze');
  {
    const small = changeLog(cache.db, { max: 100 });
    const from = phone.cursor;
    for (let i = 0; i < 300; i++) cache.applyFlags(U, A, 'INBOX', [1], { [i % 2 ? 'remove' : 'add']: ['\\Flagged'] });
    while (small.tidy());
    const s = cache.changes.state(U, A);
    ok(s.held <= 100 && s.held === entries(A).length, 'zu viele Einträge werden gekürzt', `${s.held}/${entries(A).length}`);
    same(await refused(ask.changes({ since: from })), [409, 'resync', 'expired'], 'ein Stand von davor ist zu alt');
    ok((await ask.changes({ since: `${s.epoch}.${s.floor}` })).cursor.endsWith(`.${entries(A).at(-1).seq}`), 'genau an der Kante geht es noch');
    await phone.pull(); ok(matches(phone, A), 'das Handy ist danach wieder auf Stand');
    cache.db.prepare('UPDATE change_state SET asked_at=?').run(Date.now() - 46 * 864e5);
    while (small.tidy());
    ok(!cache.changes.state(U, A) && !cache.db.prepare('SELECT COUNT(*) AS n FROM change_log').get().n, 'fragt lange niemand, hört es auf');
    same(N(() => cache.applyFlags(U, A, 'INBOX', [1, 2, 3], { add: ['\\Seen'] })), [], 'und es wird nichts mehr geschrieben');
    same(await refused(ask.changes({ since: phone.cursor })), [409, 'resync', 'database'], 'wer dann doch wieder fragt, vergleicht ganz');
    await phone.pull(); ok(matches(phone, A), 'und stimmt', difference(phone, A));
  }

  console.log('\nDatenbank neu angelegt');
  {
    const { id } = await newAccount('neu');
    const three = [folder('INBOX', { specialUse: '\\Inbox' }), folder('Archiv'), folder('Weg')];
    cache.upsertFolders(U, id, three);
    for (const f of three) fill(id, f.path, [mail(1), mail(2)]);
    const p = new Phone(asker(kevin, id)); await p.full();
    cache.deleteAccountCache(U, id);
    await p.pull();
    same([p.ready, p.mails.size, p.folders.size, p.reason], [false, 6, 3, 'database'], 'kennt der Server noch keinen Ordner, behält das Handy alles');
    cache.upsertFolders(U, id, three.slice(0, 2));
    fill(id, 'INBOX', [mail(1)]);
    await p.pull();
    same([p.ready, p.pending, p.in('INBOX').length, p.in('Archiv').length, p.in('Weg').length], [true, ['Archiv'], 1, 2, 0], 'dann gilt, was er schon gelesen hat, der Rest bleibt vorerst stehen');
    fill(id, 'Archiv', [mail(1), mail(2)]);
    await p.pull(); ok(matches(p, id) && p.folders.size === 2, 'und am Ende stimmt es', difference(p, id));
    cache.deleteAccountCache(U, id);
  }

  console.log('\nRechte');
  const B = (await newAccount('zweites')).id;
  accounts.shareAccount(U, A, 'gast');
  const guest = new Phone(asker(gast, A)); await guest.full();
  ok(matches(guest, A), 'ein geteiltes Konto kommt vom Eigentümer');
  cache.applyFlags(U, A, 'INBOX', [3], { add: ['\\Flagged'] });
  await Promise.all([guest.pull(), phone.pull()]);
  ok(matches(guest, A) && guest.cursor === phone.cursor, 'ein Protokoll für beide');
  same(await refused(asker(gast, B).changes({})), [404, 'account-gone'], 'ein nicht geteiltes nicht');
  same(await refused(asker(gast, B).rows({ folders: ['INBOX'] })), [404, 'account-gone'], 'auch nicht seine Zeilen');
  same(await refused(asker(kevin, 'gibt-es-nicht').changes({})), [404, 'account-gone'], 'ein unbekanntes auch nicht');
  ok(!cache.changes.active().some((s) => s.accountId === 'gibt-es-nicht' || s.accountId === B), 'und dafür entsteht kein Protokoll');
  accounts.unshareAccount(U, A, gast.id);
  same(await refused(guest.ask.changes({ since: guest.cursor })), [404, 'account-gone'], 'nach dem Entzug ist Schluss');
  same(await refused(asker(kevin, '').changes({})), [400], 'ohne Konto');

  console.log('\nUmbenannter Benutzer, gelöschtes Konto');
  cache.renameUserKey(U, 'neu-1'); cache.applyFlags('neu-1', A, 'INBOX', [3], { remove: ['\\Flagged'] }); cache.renameUserKey('neu-1', U);
  same((await ask.changes({ since: phone.cursor })).rows.map((r) => r.uid), [3], 'das Protokoll zieht mit, ohne jede Mail neu zu melden');
  cache.deleteAccountCache(U, A);
  ok(!cache.changes.state(U, A), 'mit dem Konto endet sein Protokoll');
  while (cache.changes.tidy());
  same(cache.db.prepare('SELECT (SELECT COUNT(*) FROM change_log) + (SELECT COUNT(*) FROM change_state) AS n').get().n, 0, 'und wird weggeräumt');

  /* ---------- zufällige Folgen ---------- */
  const seed = Number(process.argv[2]) || Date.now() % 1e9;
  console.log(`\nzufällige Folgen (Startwert ${seed})`);
  let r = seed;
  const rnd = (n) => { r = (Math.imul(r, 1103515245) + 12345) >>> 0; return Math.floor((r / 2 ** 32) * n); };
  const pick = (list) => list[rnd(list.length)];
  // Einmal mit Nummern, einmal mit Kennungen wie bei Exchange, Microsoft und JMAP.
  for (const [what, idOf] of [['Nummern', (n) => n], ['Kennungen', (n) => `AAMk${n}/+=`]]) {
    const { id: C } = await newAccount(what);
    let paths = ['INBOX', 'A', 'B', 'B/C'], next = 1, validity = 1;
    const write = () => cache.upsertFolders(U, C, paths.map((p) => folder(p, { total: rnd(9) })));
    const uidsIn = (p) => [...cache.indexUids(U, C, p)].map(cache.uidOut);
    const some = (p) => uidsIn(p).filter(() => rnd(3) === 0);
    write(); for (const p of paths.slice(0, 3)) fill(C, p, Array.from({ length: rnd(30) }, () => mail(idOf(next++))));
    const ops = {
      neu: (p) => cache.upsertMessages(U, C, p, null, Array.from({ length: 1 + rnd(4) }, () => mail(idOf(next++), { seen: !rnd(2) }))),
      gelesen: (p) => cache.applyFlags(U, C, p, some(p), { [pick(['add', 'remove'])]: [pick(['\\Seen', '\\Flagged'])] }),
      vomServer: (p) => cache.indexFlags(U, C, p, uidsIn(p).map((uid) => ({ uid, seen: !!rnd(2) }))),
      verschoben: (p) => { const uids = some(p); cache.removeMessages(U, C, p, uids, { target: 'A' }); cache.indexAdd(U, C, 'A', null, uids.map(() => mail(idOf(next++))), Date.now()); },
      geleert: (p) => cache.clearFolder(U, C, p),
      neuNummeriert: (p) => { uidValidity.observe(U, C, p, String(validity++)); },
      gelesenGanz: (p) => fill(C, p, Array.from({ length: rnd(12) }, (_, i) => mail(idOf(1 + i), { subject: `neu ${next++}` }))),
      umbenannt: (p) => {
        if (p === 'INBOX') return;
        const to = pick(['A', 'B', 'D', 'E', 'B/C'].filter((x) => !paths.includes(x)).concat(`N${next++}`));
        cache.renameFolders(U, C, [{ from: p, to }]); paths = paths.map((x) => (x === p ? to : x)); if (rnd(2)) write();
      },
      kurzWeg: (p) => cache.upsertFolders(U, C, paths.filter((x) => x !== p).map((x) => folder(x))),
      gelöscht: (p) => { if (p === 'INBOX' || paths.length < 3) return; cache.removeFolder(U, C, p); paths = paths.filter((x) => x !== p); },
      ordner: write,
      labels: (p) => cache.setLabels(U, C, p, some(p).map((uid) => ({ uid, labels: rnd(2) ? ['X'] : ['X', 'Y'] }))),
      neustart: () => changeLog(cache.db),
    };
    const dev = new Phone(asker(kevin, C)); await dev.full();
    let bad = null, rounds = 0;
    for (; rounds < 100 && !bad; rounds++) {
      const did = [];
      for (let i = rnd(8); i >= 0; i--) { const op = pick(Object.keys(ops)), p = pick(paths); did.push(`${op} ${p}`); ops[op](p); }
      const opts = { limit: 1 + rnd(12), lose: () => rnd(4) === 0 };
      if (rnd(20) === 0) {
        // Während das Handy alles liest, ändert sich weiter etwas.
        const plain = dev.ask.rows;
        dev.ask.rows = async (b) => { const a = await plain(b); if (rnd(2)) ops[pick(Object.keys(ops))](pick(paths)); return a; };
        await dev.full(opts); dev.ask.rows = plain;
      }
      if (!rnd(3)) await dev.pull(opts); // auch mit einer unvollständigen Ordnerliste
      write();
      await dev.pull(opts);
      // Was der Server selbst gerade neu liest, darf das Handy noch von vorher zeigen.
      const settled = (list) => list.filter((x) => !dev.pending.includes(x.split('|')[0]));
      const a = settled(inIndex(C)), b = settled(onPhone(dev));
      if (JSON.stringify(a) !== JSON.stringify(b) || JSON.stringify([...dev.folders.keys()].sort()) !== JSON.stringify([...paths].sort())) bad = `Runde ${rounds}: ${did.join(', ')} ${difference(dev, C)}`;
    }
    ok(!bad && !dev.resyncs, `${what}: ${rounds} Runden, ${dev.pages} Seiten, davon verlorene und doppelte: immer derselbe Stand`, bad || `${dev.resyncs} ganze Vergleiche (${dev.reason})`);
  }
} catch (e) { fail++; console.error(e); }

cache.db.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
