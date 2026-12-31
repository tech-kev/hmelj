// Ordnerlisten und Abgleich lesen nur den gefragten Ordner (server/cache.js, idx_messages_list).
//
// SQLite läuft im Serverprozess. Nimmt es für einen Ordner den Index über alle Mails,
// liest es für einen fast leeren Posteingang jede Mail des Nutzers. Auf einer langsamen
// Platte waren das 16 Sekunden, in denen der ganze Server steht und die App „Offline“ zeigt.
//
//   node test/list-index-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-li-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir;

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `got ${JSON.stringify(a)}`);

const ME = 'me-11111111', ACC = 'acc-1';
const mail = (uid, days, extra = {}) => ({
  uid, subject: `Mail ${uid}`, from: { name: '', address: 'a@b.test' }, to: [], date: new Date(Date.UTC(2026, 0, 1) + days * 864e5).toISOString(),
  size: 10, seen: false, flagged: false, deleted: false, draft: false, hasAttachment: false, messageId: `${uid}@x`, threadKey: `${uid}@x`, ...extra,
});

let cache = await import(new URL('../server/cache.js', import.meta.url).href);
cache.upsertMessages(ME, ACC, 'INBOX', '\\Inbox', [mail(1, 1), mail(3, 3, { seen: true }), mail(2, 2)]);
cache.upsertMessages(ME, ACC, 'Archive', '\\Archive', Array.from({ length: 300 }, (_, i) => mail(1000 + i, 10 + i)));

// Eine Datenbank von vor der Änderung: alter Index da, neuer nicht.
const names = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages' AND name LIKE 'idx_%'").all().map((r) => r.name);
cache.db.exec('DROP INDEX IF EXISTS idx_messages_list; CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages (user_key, account_id, folder)');
cache.db.close();
cache = await import(new URL('../server/cache.js?again', import.meta.url).href);

console.log('eine bestehende Datenbank');
ok(names(cache.db).includes('idx_messages_list'), 'bekommt den neuen Index');
ok(!names(cache.db).includes('idx_messages_scope'), 'und verliert den, den er ersetzt');

// Mitlesen, welche Abfragen wirklich laufen, und SQLite nach dem Weg fragen.
const plans = (fn) => {
  const seen = [], orig = Database.prototype.prepare;
  Database.prototype.prepare = function (sql) { if (/^\s*(SELECT|WITH)/i.test(sql) && /\bmessages\b/.test(sql)) seen.push(sql); return orig.call(this, sql); };
  let result;
  try { result = fn(); } finally { Database.prototype.prepare = orig; }
  const plan = seen.map((sql) => cache.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array((sql.match(/\?/g) || []).length).fill('x')).map((r) => r.detail).join(' | '));
  return { result, plan };
};
const wide = (plan) => plan.filter((p) => /idx_messages_date|SCAN messages/.test(p));
const check = (name, fn) => {
  const { result, plan } = plans(fn);
  ok(plan.length > 0 && !wide(plan).length, `${name}: liest nur den Ordner`, wide(plan)[0] || 'keine Abfrage gesehen');
  return result;
};

console.log('\nwas ein Ordner fragt');
const uids = (r) => r.messages.map((m) => Number(m.uid));
eq(uids(check('Liste', () => cache.queryFolder(ME, ACC, 'INBOX'))), [3, 2, 1], 'neueste zuerst');
eq(uids(check('Ungelesene', () => cache.queryFolder(ME, ACC, 'INBOX', { unreadOnly: true }))), [2, 1], 'nur ungelesene');
eq(uids(check('leerer Ordner', () => cache.queryFolder(ME, ACC, 'Leer'))), [], 'nichts');
eq(uids(check('Unterhaltungen', () => cache.queryFolder(ME, ACC, 'INBOX', { threaded: true, threadFolders: ['Sent'] }))), [3, 2, 1], 'neueste zuerst');
eq(check('Abgleich', () => cache.getRecentUids(ME, ACC, 'INBOX', 2)).map(Number), [3, 2], 'die neuesten zwei');

console.log('\neine langsame Abfrage steht im Protokoll');
const said = [], plain = { log: console.log, warn: console.warn, error: console.error };
for (const k of Object.keys(plain)) console[k] = (...a) => said.push(a.join(' '));
cache.db.function('warte', (ms) => { const bis = Date.now() + ms; while (Date.now() < bis); return ms; });
cache.db.prepare('SELECT warte(?) AS w').get(10);
cache.db.prepare('SELECT warte(?) AS w, ? AS wert').get(1100, 'geheim');
Object.assign(console, plain);
const slow = said.filter((l) => l.includes('Slow query'));
eq(slow.length, 1, 'nur die langsame');
ok(/WARN.*1\.\d s: SELECT warte/.test(slow[0] || ''), 'mit Dauer und Abfrage', slow[0]);
ok(!said.join().includes('geheim'), 'ohne die Werte');

cache.db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
