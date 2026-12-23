// Postfachanalyse › Abonnements: mehrere Absender auf einmal löschen
// (analytics.js#buildWhere, Filter `fromAny`).
//
// Wichtig ist vor allem der Fehlerfall: Eine leere oder kaputte Absenderliste
// darf nie einfach übersprungen werden. Dann bliebe ein Filter ohne jede
// Einschränkung übrig, und der würde jede indizierte Mail des Kontos treffen.
//
//   node test/analytics-from-any-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-an-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir;
const { db } = await import(new URL('../server/cache.js', import.meta.url).href);
const analytics = await import(new URL('../server/analytics.js', import.meta.url).href);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(a === b, m, `got ${JSON.stringify(a)}`);

const ins = db.prepare(`INSERT INTO analytics_messages
  (user_key, account_id, folder, uid, email_id, from_addr, from_name, subject, date, size, seen, bulk)
  VALUES (?, ?, ?, ?, NULL, ?, '', ?, 1, ?, 0, ?)`);
let uid = 1;
const add = (user, acc, from, bulk = 1) => ins.run(user, acc, 'INBOX', String(uid++), from, 'x', 100, bulk);
add('u1', 'a1', 'news@shop.example');
add('u1', 'a1', 'news@shop.example', 0);
add('u1', 'a1', 'promo@other.example');
add('u1', 'a1', 'friend@mail.example', 0);
add('u1', 'a2', 'news@shop.example');   // anderes Konto
add('u2', 'a1', 'news@shop.example');   // anderer Benutzer

console.log('fromAny trifft genau die gewählten Absender');
eq(analytics.query('u1', 'a1', { fromAny: ['news@shop.example'] }).messages, 2,
  'alle Mails des Absenders, nicht nur die Newsletter');
eq(analytics.query('u1', 'a1', { fromAny: ['news@shop.example', 'promo@other.example'] }).messages, 3,
  'mehrere Absender');
eq(analytics.query('u1', 'a1', { fromAny: ['NEWS@Shop.Example ', 'news@shop.example'] }).messages, 2,
  'Groß-/Kleinschreibung, Leerzeichen und Doppelte egal');
eq(analytics.query('u1', 'a1', { fromAny: ['nobody@x.example'] }).messages, 0,
  'unbekannter Absender trifft nichts');

console.log('\nleere oder kaputte Liste löscht nie alles');
for (const [bad, label] of [[[], 'leeres Array'], [['', '  '], 'nur leere Einträge'], ['news@shop.example', 'String statt Array'], [null, 'null']]) {
  let threw = false;
  try { await analytics.deleteMatching('u1', { id: 'a1', label: 't' }, { filter: { fromAny: bad }, dryRun: true }); }
  catch { threw = true; }
  ok(threw, `${label} wird abgelehnt`);
}

console.log('\nDry-Run bleibt beim eigenen Konto');
const plan = await analytics.deleteMatching('u1', { id: 'a1', label: 't' }, { filter: { fromAny: ['news@shop.example'] }, dryRun: true });
eq(plan.messages, 2, 'nur u1/a1');
eq(db.prepare('SELECT COUNT(*) AS n FROM analytics_messages').get().n, 6, 'Dry-Run löscht nichts');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
