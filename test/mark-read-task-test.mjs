// „Alle als gelesen markieren“ als Hintergrundaufgabe: ein Ordner allein oder mit allem
// darunter. Ein Archiv hat oft selbst nichts Ungelesenes, zeigt zugeklappt aber die Zahl
// seiner Unterordner. Und: Die Zähler stehen ab dem Klick auf null und kommen zurück,
// wenn es nicht geklappt hat.
//
//   node test/mark-read-task-test.mjs
import fs from 'node:fs';
import { startImap, startHmelj, freePort, rawMail } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

const user = 'ich@test.local', pw = 'pw';
const dataDir = fs.mkdtempSync('/tmp/hmelj-markread-');
const box = () => ({ messages: [] });
const imap = await startImap({
  user, pass: pw, storage: {
    INBOX: { messages: [] },
    '': { separator: '.', folders: {
      Sent: { 'special-use': '\\Sent', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] },
      Archiv: { messages: [], folders: { Bank: box(), Shop: { messages: [], folders: { Alt: box() } }, Leer: box() } }, Projekte: box(),
    } },
  },
});
const { server } = imap;
const raw = rawMail({ from: 'x@firma.example', to: user, subject: 'Hallo' });
const put = (path, unread, read = 1) => { for (let i = 0; i < unread + read; i++) server.appendMessage(path, i < unread ? [] : ['\\Seen'], new Date(), raw); };
put('Archiv', 0, 3); put('Archiv.Bank', 4); put('Archiv.Shop', 0); put('Archiv.Shop.Alt', 7); put('Projekte', 5);
const unread = (path) => server.getMailbox(path).messages.filter((m) => !m.flags.includes('\\Seen')).length;

// Schreibbefehle: zählen, verzögern oder ablehnen.
let refuse = false, wait = 0;
const store = server.getCommandHandler('UID STORE');
server.setCommandHandler('UID STORE', (connection, parsed, data, callback) => {
  if (!refuse) return void setTimeout(() => store(connection, parsed, data, callback), wait);
  connection.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Mailbox is read-only' }] }, 'RO', parsed, data);
  callback();
});

const app = await startHmelj({ dataDir, port: await freePort() });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const { id } = (await call('POST', '/api/accounts', {
    type: 'imap', label: 'Ich', email: user, senderName: 'Ich', sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archiv',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user, pass: pw, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user, pass: pw },
  })).body;
  const q = `account=${id}`;
  await call('POST', `/api/sync-now?${q}`);
  const counts = async () => Object.fromEntries((await call('GET', `/api/folders?${q}`)).body.map((f) => [f.path, f.unseen]));
  const start = async (path, body = {}) => (await call('POST', `/api/folders/${encodeURIComponent(path)}/mark-read?${q}`, { background: true, ...body }));
  const through = async (job) => {
    for (let i = 0; i < 200; i++) {
      const j = (await call('GET', '/api/jobs')).body.jobs.find((x) => x.id === job.id);
      if (!['queued', 'running'].includes(j.status)) return j;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Die Aufgabe wird nicht fertig');
  };
  const at = (c) => [c.Archiv, c['Archiv.Bank'], c['Archiv.Shop.Alt'], c.Projekte];
  eq(at(await counts()), [0, 4, 7, 5], 'vorher: das Archiv selbst hat nichts Ungelesenes, seine Unterordner schon');

  const alone = await start('Archiv');
  eq(alone.status, 202, 'der Server nimmt es als Aufgabe an');
  const nothing = await through(alone.body);
  eq([nothing.status, nothing.done, nothing.total], ['done', 0, 0], 'nur der Ordner: nichts zu tun');
  eq([unread('Archiv.Bank'), unread('Archiv.Shop.Alt')], [4, 7], 'und die Unterordner bleiben, wie sie sind');

  refuse = true;
  const no = await through((await start('Archiv', { subfolders: true })).body);
  eq([no.status, no.done, no.failed], ['failed', 0, 11], 'lehnt der Mailserver ab, scheitert die Aufgabe');
  eq(at(await counts()), [0, 4, 7, 5], 'und die Zähler stehen wieder da');
  refuse = false;

  wait = 700;
  const job = (await start('Archiv', { subfolders: true })).body;
  eq([job.type, job.total, job.params?.below], ['read', 11, true], 'mit Unterordnern: 11 Mails');
  eq(at(await counts()), [0, 0, 0, 5], 'die Zähler stehen sofort auf null');
  ok(unread('Archiv.Shop.Alt') > 0, 'obwohl der Mailserver noch nicht so weit ist');
  const done = await through(job);
  eq([done.status, done.done, done.total, done.failed], ['done', 11, 11, 0], 'dann ist alles markiert');
  eq([unread('Archiv.Bank'), unread('Archiv.Shop.Alt'), unread('Projekte')], [0, 0, 5], 'auf dem Mailserver, und nur dort, wo es sollte');
  eq(at(await counts()), [0, 0, 0, 5], 'die Zähler bleiben auf null');

  // Abgebrochen: Was nicht mehr drankam, ist wieder ungelesen.
  put('Archiv.Bank', 2, 0); put('Archiv.Shop.Alt', 3, 0);
  await call('POST', `/api/sync-now?${q}`);
  eq(at(await counts()), [0, 2, 3, 5], 'neue Mails in den Unterordnern');
  const stop = (await start('Archiv', { subfolders: true })).body;
  await new Promise((r) => setTimeout(r, 250));
  await call('POST', `/api/jobs/${stop.id}/cancel`);
  const stopped = await through(stop);
  const now = await counts();
  eq(stopped.status, 'cancelled', 'angehalten');
  eq([now['Archiv.Bank'], now['Archiv.Shop.Alt']], [unread('Archiv.Bank'), unread('Archiv.Shop.Alt')], 'die Zähler stimmen mit dem Mailserver überein');
  ok(unread('Archiv.Shop.Alt') === 3, 'der zweite Ordner kam nicht mehr dran', unread('Archiv.Shop.Alt'));

  const again = await through((await call('POST', `/api/jobs/${stop.id}/retry`)).body);
  eq([again.status, unread('Archiv.Bank'), unread('Archiv.Shop.Alt')], ['done', 0, 0], 'erneut gestartet holt sie den Rest nach');

  // Ohne `background`, wie bisher (ältere, noch offene Seiten).
  const old = await call('POST', `/api/folders/Projekte/mark-read?${q}`);
  eq([old.status, old.body.marked, unread('Projekte')], [200, 5, 0], 'der alte Aufruf geht weiter');
} catch (e) { fail++; console.log('  ✗ abgebrochen: ' + (e.stack || e)); } finally {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
