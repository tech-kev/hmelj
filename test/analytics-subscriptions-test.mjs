// Postfachanalyse › Abonnements: Die Zeile eines Absenders muss dieselben Mails
// beschreiben, auf die ihre Aktionen wirken (analytics.js#subscriptions,
// Suchoperator `from:` in analytics.js#parseTerms).
//
// Hintergrund (Fehlerbericht): noreply@dhl.de stand mit 1.020 Nachrichten,
// „Neueste 16.1.2024“ und 0 pro Monat in der Liste. Gezählt wurden nur Mails
// mit List-Unsubscribe-Header. Die Versandbenachrichtigungen desselben
// Absenders haben keinen, „Alle Mails löschen“ und „Aufräumen“ trafen aber
// alle 1.630 Mails bis 2026.
//
//   node test/analytics-subscriptions-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-an-subs-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir;
const { db } = await import(new URL('../server/cache.js', import.meta.url).href);
const analytics = await import(new URL('../server/analytics.js', import.meta.url).href);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(a === b, m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);

const DAY = 86400e3;
const now = Date.now();
const ins = db.prepare(`INSERT INTO analytics_messages
  (user_key, account_id, folder, uid, email_id, from_addr, from_name, subject, date, size, seen, bulk)
  VALUES ('u1', 'a1', ?, ?, NULL, ?, ?, ?, ?, 100, ?, ?)`);
let uid = 1;
const add = ({ folder = 'INBOX', from, name = '', subject = 'x', date, seen = 0, bulk = 0 }) =>
  ins.run(folder, String(uid++), from, name, subject, date, seen, bulk);

const DHL = 'noreply@dhl.de';
// Alte Newsletter mit List-Unsubscribe, gelesen; der neueste am Tag -700.
for (let i = 0; i < 4; i++) add({ from: DHL, name: 'DHL Paket', date: now - (1000 - i * 100) * DAY, seen: 1, bulk: 1 });
const newestBulkUid = String(uid - 1);
// Neuere Versandbenachrichtigungen ohne List-Unsubscribe, ungelesen, teils im Papierkorb.
add({ from: DHL, name: 'DHL Paket', subject: 'Ihre Sendung ist unterwegs', date: now - 400 * DAY });
add({ folder: 'Trash', from: DHL, name: 'DHL Paket', subject: 'Ihre Sendung ist unterwegs', date: now - 30 * DAY });
add({ folder: 'Trash', from: DHL, name: 'DHL Paket', subject: 'Ihre Sendung ist unterwegs', date: now - 2 * DAY });
// Fremde Absender, die die Adresse nur als Teilstring enthalten.
add({ from: 'paket-noreply@dhl.de', date: now - 5 * DAY });
add({ from: 'friend@mail.example', subject: `Fwd: Mail von ${DHL}`, date: now - 3 * DAY });
// Absender ganz ohne Massenmail gehört nicht in die Liste.
add({ from: 'person@mail.example', date: now - DAY });

const { rows } = analytics.subscriptions('u1', 'a1');
const dhl = rows.find((r) => r.address === DHL);

console.log('Zeile zählt alle Mails des Absenders, nicht nur die Newsletter');
ok(!!dhl, 'DHL steht in der Liste');
eq(dhl?.messages, 7, 'Nachrichten = alle 7 Mails');
eq(dhl?.bulkMessages, 4, 'davon 4 mit List-Unsubscribe');
eq(dhl?.lastDate, now - 2 * DAY, '„Neueste“ ist die wirklich neueste Mail');
eq(dhl?.perMonth, 0.7, '„Pro Monat“ zählt die 2 Mails der letzten 90 Tage');
eq(dhl?.readShare, 57, '„Gelesen“ bezieht sich auf alle 7 Mails (4/7)');
eq(dhl?.bytes, 700, 'Größe aller Mails');

console.log('\nAbmelden zielt weiter auf den neuesten Newsletter');
eq(dhl?.folder, 'INBOX', 'Ordner des neuesten Newsletters');
eq(String(dhl?.uid), newestBulkUid, 'UID des neuesten Newsletters, nicht der neuesten Mail');

console.log('\nWer nie Massenmail geschickt hat, fehlt');
ok(!rows.some((r) => r.address === 'person@mail.example'), 'person@mail.example nicht gelistet');
ok(!rows.some((r) => r.address === 'paket-noreply@dhl.de'), 'paket-noreply@dhl.de nicht gelistet');

console.log('\nZeile, Absender-Tab, Löschen und Aufräumen sind sich einig');
const sender = analytics.topSenders('u1', 'a1', { sort: 'messages' }).rows.find((r) => r.from_addr === DHL);
eq(sender?.messages, dhl?.messages, 'Absender-Tab zeigt dieselbe Zahl');
eq(sender?.lastDate, dhl?.lastDate, 'Absender-Tab zeigt dieselbe neueste Mail');
const plan = await analytics.deleteMatching('u1', { id: 'a1', label: 't' }, { filter: { fromAny: [DHL] }, dryRun: true });
eq(plan.messages, dhl?.messages, '„Alle Mails löschen“ trifft genau die gezählten Mails');
eq(analytics.query('u1', 'a1', { q: `from:${DHL}` }).messages, dhl?.messages, '„Aufräumen“ (from:) findet genau die gezählten Mails');
const planQ = await analytics.deleteMatching('u1', { id: 'a1', label: 't' }, { filter: { q: `from:${DHL}` }, dryRun: true });
eq(planQ.messages, dhl?.messages, '„Alle auswählen“ in der Suche löscht genau diese Mails');

console.log('\nSuchoperator from:');
eq(analytics.query('u1', 'a1', { q: DHL }).messages, 9, 'nackte Adresse bleibt Teilstring-Suche (inkl. Betreff und ähnlicher Adresse)');
eq(analytics.query('u1', 'a1', { q: `FROM:${DHL.toUpperCase()}` }).messages, 7, 'Groß-/Kleinschreibung egal');
eq(analytics.query('u1', 'a1', { q: `from:${DHL} from:paket-noreply@dhl.de` }).messages, 8, 'mehrere from: = einer davon');
eq(analytics.query('u1', 'a1', { q: `from:${DHL} sendung` }).messages, 3, 'from: kombiniert mit Suchwort');
eq(analytics.query('u1', 'a1', { q: `dhl.de -from:${DHL}` }).messages, 2, '-from: schließt genau den Absender aus');
eq(analytics.query('u1', 'a1', { q: '"from:x"' }).messages, 0, 'in Anführungszeichen ist from: ein normales Wort');
const t = analytics.parseTerms(`from:${DHL} -from:a@b.example +sendung -spam`);
eq(JSON.stringify(t), JSON.stringify({ include: ['sendung'], exclude: ['spam'], from: [DHL], notFrom: ['a@b.example'] }), 'parseTerms trennt from:-Begriffe ab');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
