// Vorschläge für Archivordner nach Absender-Domain: die Regeln für Namen und
// Domains (public/js/senderFolders.js) und der ganze Weg durch den Server.
//
//   node test/archive-suggestions-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import '../public/js/senderFolders.js';
import { startImap, startSmtp, startHmelj, api, freePort, rawMail, sleep } from './filter-e2e-harness.mjs';

const S = globalThis.SenderFolders;
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekam ${JSON.stringify(a)}`);

console.log('Domain und Name');
eq(S.owner('ticketnews@service.eventim.de')?.domain, 'eventim.de', 'Unterdomain');
eq(S.owner('Info <info@mail.shop.co.uk>')?.domain, 'shop.co.uk', 'zweiteilige Endung');
eq([S.owner('root@localhost'), S.owner('x@10.0.0.1'), S.owner('')], [null, null, null], 'keine Domain');
eq(['a@gmail.com', 'a@gmx.net', 'a@t-online.de', 'a@me.com', 'a@web.de', 'a@live.co.uk'].map((a) => S.isFreemail(S.owner(a))), Array(6).fill(true), 'Postfach-Anbieter');
eq(['a@eventim.de', 'a@web.dev', 'a@mail.eventim.de', 'a@orange.example'].map((a) => S.isFreemail(S.owner(a))), Array(4).fill(false), 'keine Postfach-Anbieter');
eq([S.folderName('paypal', ['service@paypal.de', 'PayPal']), S.folderName('dhl', ['DHL Paket']), S.folderName('eventim', ['EVENTIM Ticketnews']), S.folderName('ikea', ['IKEA Family'])], ['PayPal', 'DHL', 'Eventim', 'IKEA'], 'Schreibweise aus dem Absendernamen');
eq([S.folderName('stadtwerke-musterstadt', []), S.folderName('stadtwerke-musterstadt', ['Stadtwerke Musterstadt']), S.folderName('ing', []), S.folderName('koehler', ['Köhler GmbH'])], ['Stadtwerke-Musterstadt', 'Stadtwerke Musterstadt', 'ING', 'Köhler'], 'ohne passenden Namen, mit Umlaut');
const tree = [{ path: 'Archiv', delimiter: '/' }, { path: 'Archiv/Käufe/Eventim', delimiter: '/' }, { path: 'Eventim', delimiter: '/' }];
eq(S.suggest('ticketnews@service.eventim.de', { folders: tree, archive: 'Archiv' }), { path: 'Archiv/Käufe/Eventim', name: 'Archiv/Käufe/Eventim', exists: true }, 'vorhandener Ordner, auch tiefer im Archiv');
eq(S.suggest('x@booking.com', { folders: tree.map((f) => ({ ...f, delimiter: '.' })), archive: 'Archiv', name: 'Booking.com' })?.path, 'Archiv.Booking', 'Trennzeichen kommt nicht in den Namen');
eq([S.suggest('oma@web.de', { folders: tree, archive: 'Archiv' }), S.suggest('Rechnung', { folders: tree, archive: 'Archiv' }), S.suggest('a@b.de', { folders: tree, archive: '' })], [null, null, null], 'kein Vorschlag');

eq([S.safeName('E.ON'), S.safeName('E.ON', '.'), S.safeName('Dr. Müller & Co.'), S.safeName('~#Test'), S.safeName('AC/DC'), S.safeName('...')], ['EON', 'EON', 'Dr Müller & Co', 'Test', 'AC DC', ''], 'was der Mailserver ablehnt, fällt weg');
eq(S.suggest('info@eon.de', { folders: tree, archive: 'Archiv', name: 'E.ON Energie' }), { path: 'Archiv/EON', name: 'EON', exists: false }, 'E.ON wird zu EON');
eq(S.suggest('info@eon.de', { folders: [...tree, { path: 'Archiv/E.ON', delimiter: '/' }], archive: 'Archiv', name: 'E.ON' })?.path, 'Archiv/E.ON', 'ein vorhandener Ordner mit Punkt wird weiter benutzt');

console.log('Durch den Server');
const USER = 'me@mein-name.example', PASS = 'geheim';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-ordner-'));
const imap = await startImap({ user: USER, pass: PASS });
const smtp = await startSmtp();
for (const f of ['Archiv', 'Archiv/Telekom']) imap.server.createMailbox?.(f.replace('/', '.'));
let app;
try {
  const add = (folder, from, n, subject = 'x') => { for (let i = 0; i < n; i++) imap.server.appendMessage(folder, [], new Date(Date.now() - i * 864e5), rawMail({ from, to: USER, subject: `${subject} ${i}` })); };
  add('INBOX', 'EVENTIM <ticketnews@service.eventim.de>', 4); add('Archiv', 'Eventim <info@eventim.de>', 3); add('Archiv', 'Eventim AT <info@eventim.at>', 1);
  add('Archiv', 'Telekom <rechnung@telekom.de>', 5); add('Archiv', 'PayPal <service@paypal.de>', 6); add('INBOX', 'Oma <oma@web.de>', 5);
  add('INBOX', 'Selten <x@selten.de>', 2); add('INBOX', 'Ich <server@mein-name.example>', 9); add('INBOX', `Ich <${USER}>`, 4); add('Archiv', 'Cron Daemon <omv@mein-name.example>', 3); add('Trash', 'Müll <a@werbung.de>', 9); add('Archiv', 'Fremd <a@meineventim.de>', 1);
  app = await startHmelj({ dataDir: dir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Me', email: USER, senderName: 'Me', sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archiv',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
  });
  const A = `account=${encodeURIComponent(acc.id)}`;
  await call('POST', `/api/sync-now?${A}`);
  const get = () => call('GET', `/api/archive-suggestions?${A}`);
  let r; for (let i = 0; i < (process.env.DBG ? 20 : 150); i++) { r = await get(); if (!r.indexing && r.groups.length) break; await sleep(100); }
  if (!r.groups.length) console.log(JSON.stringify(r).slice(0, 600), app.out.join('').slice(-1500), (await call('GET', `/api/folders?${A}`)).map((f) => f.path));
  const by = (key) => r.groups.find((g) => g.key === key);
  eq(r.groups.map((g) => [g.name, g.count, g.loose]), [['Server', 9, 0], ['Eventim', 8, 4], ['PayPal', 6, 6], ['Telekom', 5, 5], ['OMV', 3, 3]], 'nach Anzahl; ohne eigene Adresse, seltene, gelöschte und Postfach-Anbieter');
  eq([by('eventim').domains, by('eventim').folder, by('eventim').exists, by('eventim').filter], [['eventim.de', 'eventim.at'], 'Archiv.Eventim', false, null], 'mehrere Domains, eine Firma');
  eq([by('telekom').exists, by('telekom').folder, r.people], [true, 'Archiv.Telekom', 5], 'vorhandener Ordner erkannt, private gezählt');

  eq([by('omv@mein-name.example').domains, by('omv@mein-name.example').folder], [['omv@mein-name.example'], 'Archiv.OMV'], 'ein Gerät in der eigenen Domain: nur seine Adresse');

  await call('PUT', '/api/filters', [{ id: 'alt', name: 'Alt', enabled: true, match: 'all', accountId: acc.id, when: 'archive', rules: [{ field: 'from', op: 'contains', value: 'service@paypal.de' }], actions: [{ type: 'move', value: 'Archiv.Telekom' }] },
    { id: 'betreff', name: 'Teil', enabled: true, match: 'all', accountId: null, rules: [{ field: 'from', op: 'contains', value: 'eventim' }, { field: 'subject', op: 'contains', value: 'Rechnung' }], actions: [{ type: 'move', value: 'Archiv.Telekom' }] }]);
  r = await get();
  eq([by('paypal').filter, by('eventim').filter], [{ id: 'alt', name: 'Alt', target: 'Archiv.Telekom', all: true }, null], 'vorhandener Filter erkannt, einer mit weiterer Bedingung zählt nicht');

  const refused = await call('POST', `/api/archive-suggestions?${A}`, { items: [] }).then(() => '', (e) => e.message);
  ok(/400/.test(refused), 'nichts gewählt wird abgelehnt', refused);
  const done = await call('POST', `/api/archive-suggestions?${A}`, { sort: true, items: [{ name: 'Tickets', domains: by('eventim').domains }, { name: 'Telekom', domains: ['telekom.de'] }, { name: 'OMV', domains: by('omv@mein-name.example').domains }] });
  eq([done.made, done.added, done.failed, done.filters.length], [['Archiv.Tickets', 'Archiv.OMV'], 3, [], 5], 'zwei Ordner neu, drei Filter dazu, die alten bleiben');
  eq(done.filters.at(-1).rules, [{ field: 'from', op: 'is', value: 'omv@mein-name.example' }], 'der Filter trifft genau diese Adresse');
  ok(done.job?.type === 'filters', 'das Archiv wird als Hintergrundaufgabe sortiert');
  const f = done.filters.at(-3);
  eq([f.name, f.match, f.when, f.accountId === acc.id, f.actions], ['Tickets', 'any', 'archive', true, [{ type: 'move', value: 'Archiv.Tickets' }]], 'der Filter läuft beim Archivieren');
  const box = (x) => imap.server.getMailbox(x)?.messages.length;
  for (let i = 0; i < 200 && box('Archiv') > 7; i++) await sleep(100);
  eq([box('Archiv.Tickets'), box('Archiv.Telekom'), box('Archiv.OMV'), box('Archiv'), box('INBOX')], [4, 5, 3, 7, 24], 'was schon im Archiv lag, ist einsortiert; der Posteingang bleibt');
  ok(imap.server.getMailbox('Archiv').messages.some((m) => String(m.raw).includes('meineventim')), 'meineventim.de ist nicht eventim.de');
  // Verschobenes steht gut eine Sekunde später im Verzeichnis des neuen Ordners.
  for (let i = 0; i < 100; i++) { r = await get(); if (by('omv@mein-name.example')?.count === 3) break; await sleep(100); }
  eq(by('omv@mein-name.example')?.filter?.all, true, 'auch die einzelne Adresse gilt als eingerichtet');
  eq([by('eventim').filter?.target, by('eventim').filter?.all, by('eventim').folder], ['Archiv.Tickets', true, 'Archiv.Eventim'], 'danach als erledigt erkannt');
} catch (e) { fail++; console.log('  ✗ abgebrochen — ' + (e.stack || e.message)); console.log(app?.out.join('').slice(-1500)); } finally {
  app?.close(); await imap.close(); await smtp.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
