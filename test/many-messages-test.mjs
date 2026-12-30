// Sehr viele Mails auf einmal: „Alle als gelesen markieren“ und „Ordner leeren“, wenn der
// Mailserver zu lange Befehle ablehnt. Und seine Absage darf im Browser nicht wie
// „Hmelj ist offline“ aussehen: Ein Proxy ersetzt 502 und 504 durch eine eigene Seite.
//
//   node test/many-messages-test.mjs
import fs from 'node:fs';
import { startImap, startHmelj, freePort, rawMail } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

const user = 'ich@test.local', pw = 'pw', MANY = 2500, LIMIT = 6000;
const dataDir = fs.mkdtempSync('/tmp/hmelj-many-');
const imap = await startImap({ user, pass: pw });
const { server } = imap;
const trash = () => server.getMailbox('Trash').messages;
const raw = rawMail({ from: 'x@firma.example', to: user, subject: 'Werbung' });
for (let i = 0; i < MANY; i++) server.appendMessage('Trash', i % 5 ? [] : ['\\Seen'], new Date(), raw);
let refuse = false, longest = 0;
for (const name of ['UID STORE', 'UID EXPUNGE']) {
  const before = server.getCommandHandler(name); // manche lädt er erst bei Bedarf
  server.setCommandHandler(name, (connection, parsed, data, callback) => {
    const { length } = String(parsed.attributes?.[0]?.value || '');
    longest = Math.max(longest, length);
    if (!refuse && length <= LIMIT) return before(connection, parsed, data, callback);
    connection.send({ tag: parsed.tag, command: 'BAD', attributes: [{ type: 'TEXT', value: `Error in IMAP command ${name}: Too long argument` }] }, 'TOO LONG', parsed, data);
    callback();
  });
}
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
    type: 'imap', label: 'Ich', email: user, senderName: 'Ich', sentFolder: 'Sent', trashFolder: 'Trash',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user, pass: pw, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user, pass: pw },
  })).body;
  const q = `account=${id}`;
  const unread = () => trash().filter((m) => !m.flags.includes('\\Seen')).length;

  refuse = true;
  const no = await call('POST', `/api/folders/Trash/mark-read?${q}`);
  eq(no.status, 500, 'lehnt der Mailserver ab, ist das keine 502');
  ok(/refused.*Too long/.test(no.body.error || ''), 'und seine Begründung kommt an', no.body);
  refuse = false;

  const before = unread();
  const read = await call('POST', `/api/folders/Trash/mark-read?${q}`);
  eq([read.status, read.body.marked, unread()], [200, before, 0], `${before} Mails auf einmal als gelesen markiert`);
  ok(longest <= LIMIT, 'kein Befehl war zu lang', longest);
  const folder = (await call('GET', `/api/folders?${q}`)).body.find((f) => f.path === 'Trash');
  eq(folder?.unseen, 0, 'der Zähler steht auf null');

  const emptied = await call('POST', `/api/folders/Trash/empty?${q}`, {});
  eq([emptied.status, trash().length], [200, 0], `${MANY} Mails auf einmal geleert`);
} catch (e) { fail++; console.log('  ✗ abgebrochen: ' + (e.stack || e)); } finally {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
