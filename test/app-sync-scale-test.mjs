// Die Größenprobe zur Schnittstelle der Android-App: 200.000 Mails in 400 Ordnern. Misst,
// wie lange jeder Schritt dauert und wie lange der Hauptprozess dabei auf nichts anderes
// antwortet. Die Grenzen sind weit, damit ein beschäftigter Rechner sie einhält; die
// gemessenen Werte stehen in der Ausgabe.
//
//   node test/app-sync-scale-test.mjs [Mails] [Ordner]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Phone } from './phone-model.mjs';

const MAILS = Number(process.argv[2]) || 200_000, FOLDERS = Number(process.argv[3]) || 400;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-scale-'));
Object.assign(process.env, { DATA_DIR: TMP, CACHE_DIR: TMP, HMELJ_SECRET: 'nur-fuer-den-test', LOG: 'warn' });
const cache = await import('../server/cache.js');
const { changeLog } = await import('../server/changeLog.js');
const appSync = await import('../server/appSync.js');
const accounts = await import('../server/accounts.js');
const { sendJson } = await import('../server/gzip.js');
const { createUser, requireAuth, createSession, userKey } = await import('../server/session.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const ms = (x) => `${x < 10 ? x.toFixed(1) : Math.round(x)} ms`;

/** Dauer von `fn` und die längste Zeit, in der sonst nichts dran kam. */
async function measure(fn) {
  await new Promise((r) => setTimeout(r, 20));
  let last = performance.now(), stall = 0;
  const beat = () => { const now = performance.now(); stall = Math.max(stall, now - last); last = now; };
  const timer = setInterval(beat, 1);
  const from = performance.now(), value = await fn(), took = performance.now() - from;
  await new Promise((r) => setTimeout(r, 5)); beat(); clearInterval(timer);
  return { value, took, stall };
}

const kevin = createUser('kevin', 'ein-passwort'), U = userKey('kevin');
const as = (account, fn) => new Promise((resolve, reject) => {
  requireAuth({ query: { account }, headers: { cookie: `hmelj_session=${token}` } }, {}, () => fn().then(resolve, reject));
});
const token = createSession(kevin);
const { id: A } = await as('', async () => accounts.saveAccount({ label: 'groß', email: 'a@test.invalid', type: 'imap',
  imap: { host: 'x.invalid', port: 993, secure: true, user: 'x', pass: 'x' }, smtp: { host: 'x.invalid', port: 465, secure: true, user: 'x', pass: 'x' } }));
const view = { folderView: () => (list) => list, shortenSubjects: (rows) => rows };
const ask = { changes: (q) => as(A, () => appSync.changes(q, view)).catch((e) => { throw Object.assign(e, e.answer); }), rows: (b) => as(A, () => appSync.rows(b, view)) };

try {
  /* Der Bestand: ein Ordner hält die Hälfte, die übrigen teilen sich den Rest. */
  const path_ = (i) => (i === 0 ? 'INBOX' : i === 1 ? 'Archiv' : `Archiv/Ordner ${i}`);
  cache.upsertFolders(U, A, Array.from({ length: FOLDERS }, (_, i) => ({ path: path_(i), name: path_(i), delimiter: '/', parent: '', specialUse: i === 0 ? '\\Inbox' : null, total: 1, unseen: 0 })));
  const { db } = cache;
  const from = performance.now();
  db.exec(`DROP TABLE change_log; DROP TABLE change_state; ${db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'change_%'").pluck().all().map((t) => `DROP TRIGGER ${t};`).join('')}`);
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < ? - 1)
    INSERT INTO mail_index (user_key, account_id, folder, uid, subject, from_name, from_addr, to_json, date, size, seen, flagged, answered, forwarded, deleted, draft, has_attachment, message_id, thread_id, attachment_names, preview, sort_sender, sort_to, sort_subject)
    SELECT ?, ?, CASE WHEN i % 2 = 0 THEN 'Archiv' WHEN i % 20 = 1 THEN 'INBOX' WHEN ${FOLDERS} > 2 THEN 'Archiv/Ordner ' || (2 + (i / 2) % ${Math.max(1, FOLDERS - 2)}) ELSE 'INBOX' END, CAST(i + 1 AS TEXT),
      'Betreff der Nachricht Nummer ' || i || ' mit etwas mehr Text', 'Absender ' || (i % 997), 'absender' || (i % 997) || '@firma.example', '[{"name":"Empfänger","address":"ich@test.example"}]',
      1400000000000 + (i * 7919 % 200003) * 1700000, 5000 + i % 9000, i % 10 <> 0, 0, 0, 0, 0, 0, i % 7 = 0, i || '.abcdef0123456789@mail.firma.example', (i / 3) || '.abcdef0123456789@mail.firma.example', '',
      'Die ersten Worte der Nachricht, wie sie in der Liste unter dem Betreff stehen, etwa so lang wie üblich.', 'absender', 'ich', 'betreff' FROM n`).run(MAILS, U, A);
  db.prepare('INSERT INTO mail_index_state (user_key, account_id, folder, complete) SELECT user_key, account_id, path, 1 FROM folders').run();
  db.pragma('wal_checkpoint(TRUNCATE)');
  console.log(`${MAILS} Mails in ${FOLDERS} Ordnern, ${Math.round(fs.statSync(path.join(TMP, 'cache.sqlite')).size / 1e6)} MB, erzeugt in ${ms(performance.now() - from)}`);

  console.log('\neine bestehende große Datenbank');
  let m = await measure(() => changeLog(db));
  ok(m.took < 500, `Protokoll beim Start anlegen: ${ms(m.took)}`);

  console.log('\nohne App (kein Protokoll), zum Vergleich');
  const uids = db.prepare("SELECT uid FROM mail_index WHERE folder='Archiv' ORDER BY CAST(uid AS INTEGER) LIMIT 10000").pluck().all().map(Number);
  const flag = (what) => { const t = performance.now(); cache.applyFlags(U, A, 'Archiv', uids, { [what]: ['\\Flagged'] }); return performance.now() - t; };
  const plainOn = flag('add'), plainOff = flag('remove');
  console.log(`  10.000 Mails markieren: ${ms(plainOn)} und ${ms(plainOff)}`);

  console.log('\nder erste Bezug');
  m = await measure(() => ask.changes({}));
  ok(m.took < 1000 && m.stall < 300, `Ordnerliste und Stand: ${ms(m.took)}, Hauptprozess höchstens ${ms(m.stall)} beschäftigt, ${Math.round(JSON.stringify(m.value).length / 1024)} KB`);
  const phone = new Phone(ask);
  const took = [], plain = ask.rows; let bytes = 0;
  ask.rows = async (b) => { const t = performance.now(), a = await plain(b); took.push(performance.now() - t); bytes += JSON.stringify(a).length; return a; };
  m = await measure(() => phone.full());
  took.sort((a, b) => a - b);
  ok(phone.mails.size === MAILS, `alle ${phone.mails.size} Zeilen in ${took.length} Seiten, zusammen ${(m.took / 1000).toFixed(1)} s und ${Math.round(bytes / 1e6)} MB`);
  ok(took.at(-1) < 2000 && m.stall < 500, `je Seite im Mittel ${ms(took[took.length >> 1])}, längste ${ms(took.at(-1))}, Hauptprozess höchstens ${ms(m.stall)} beschäftigt (samt nachgebautem Handy)`);

  console.log('\nkomprimiert');
  const page = await ask.rows({ folders: ['INBOX', 'Archiv'], limit: 1000 });
  const deliver = (header) => new Promise((resolve) => {
    const res = { headers: {}, vary() {}, type() {}, set(k, v) { this.headers[k] = v; }, send(b) { resolve({ b, encoding: this.headers['Content-Encoding'] }); } };
    sendJson({ headers: { 'accept-encoding': header } }, res, page);
  });
  const open = await measure(() => deliver('')), packed = await measure(() => deliver('gzip'));
  ok(packed.value.encoding === 'gzip' && packed.value.b.length * 4 < open.value.b.length && packed.stall < 300,
    `${page.rows.length} Zeilen: ${Math.round(open.value.b.length / 1024)} KB werden ${Math.round(packed.value.b.length / 1024)} KB in ${ms(packed.took)}, Hauptprozess höchstens ${ms(packed.stall)} beschäftigt (ohne: ${ms(open.stall)})`);

  console.log('\nÄnderungen');
  m = await measure(() => phone.pull());
  ok(m.took < 300, `nichts Neues: ${ms(m.took)}`);
  cache.applyFlags(U, A, 'INBOX', [2], { add: ['\\Flagged'] });
  m = await measure(() => phone.pull());
  ok(m.took < 300 && phone.mails.get('INBOX\x002').flagged, `eine Mail: ${ms(m.took)}`);
  const on = flag('add'), off = flag('remove');
  ok(on < plainOn * 10 + 500, `10.000 Mails markieren, mit Protokoll: ${ms(on)} und ${ms(off)}`);
  m = await measure(() => phone.pull({ limit: 1000 }));
  ok(m.stall < 500, `20.000 Einträge abholen: ${ms(m.took)}, Hauptprozess höchstens ${ms(m.stall)} beschäftigt`);
  const seenOf = db.prepare("SELECT seen FROM mail_index WHERE user_key=? AND account_id=? AND folder='Archiv' AND uid=?").pluck();
  const same = uids.map((uid) => ({ uid, seen: !!seenOf.get(U, A, String(uid)) }));
  const seq = cache.changes.state(U, A).seq;
  m = await measure(() => { for (let i = 0; i < same.length; i += 2000) cache.indexFlags(U, A, 'Archiv', same.slice(i, i + 2000)); });
  ok(cache.changes.state(U, A).seq === seq, `10.000 unveränderte Markierungen vom Mailserver: ${ms(m.took)}, nichts protokolliert`);

  const held = () => cache.changes.state(U, A).held;
  const total = cache.indexUids(U, A, 'Archiv').size, before = held();
  m = await measure(() => cache.indexForget(U, A, 'Archiv'));
  ok(held() - before === 2, `Ordner mit ${total} Mails neu nummeriert: ${ms(m.took)}, ${held() - before} Einträge`);
  m = await measure(() => phone.pull());
  ok(phone.pending.length === 1, `abholen: ${ms(m.took)}`);

  console.log('\nObergrenze');
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 100000) INSERT INTO change_log (log, seq, kind, folder, uid) SELECT s.id, s.seq + i, 'm', 'INBOX', '2' FROM n, change_state s`).run();
  db.prepare('UPDATE change_state SET seq=seq+100000, held=held+100000').run();
  let worst = 0, slices = 0;
  for (let more = true; more; slices++) { const t = performance.now(); more = cache.changes.tidy(); worst = Math.max(worst, performance.now() - t); }
  ok(held() <= 100_000 && worst < 200, `gekürzt auf ${held()} Einträge in ${slices} Stücken, das längste ${ms(worst)}`);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const size = db.prepare("SELECT SUM(pgsize) FROM dbstat WHERE name='change_log'").pluck().get();
  console.log(`  das volle Protokoll belegt ${(size / 1e6).toFixed(1)} MB`);

  console.log('\nSortierschlüssel nach dem Start (fillSortKeys)');
  db.prepare(`INSERT INTO messages (user_key, account_id, folder, uid, subject, from_name, from_addr, to_json, date, seen, deleted, sort_sender, sort_to, sort_subject, preview)
    SELECT 'w', 'w', folder, uid, subject, from_name, from_addr, to_json, date, seen, 0, 'a', 'b', 'c', preview FROM mail_index`).run();
  const rows = db.prepare('SELECT COUNT(*) FROM messages').pluck().get();
  m = await measure(() => cache.fillSortKeys());
  ok(m.value === 0 && m.stall < 200, `nichts zu tun bei ${rows} Zeilen: ${ms(m.took)}, Hauptprozess höchstens ${ms(m.stall)} beschäftigt`);
  db.prepare('UPDATE messages SET sort_subject=NULL WHERE rowid % 20 = 0').run();
  m = await measure(() => cache.fillSortKeys());
  ok(m.value > rows / 21 && m.stall < 500, `${m.value} nachgetragen: ${ms(m.took)}, Hauptprozess höchstens ${ms(m.stall)} beschäftigt`);

  console.log('\nwas im Hauptprozess gefragt wird');
  const asked = [], proto = Object.getPrototypeOf(db), prepare = proto.prepare;
  proto.prepare = function (sql) { asked.push(sql); return prepare.call(this, sql); };
  await phone.pull(); await ask.rows({ folders: ['INBOX'] });
  proto.prepare = prepare;
  ok(!asked.some((s) => /^\s*(SELECT|WITH)[^]*(mail_index\b|messages\b|change_log)/.test(s)), 'keine Zeile und kein Eintrag wird dort gelesen', asked.join('; '));
} catch (e) { fail++; console.error(e); }

cache.db.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
