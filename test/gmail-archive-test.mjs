// Gmails „Alle Nachrichten“: Jede Mail dort sagt, wo sie im Archiv liegt, ein Filter
// zeigt die übrigen, und was schon im Archiv liegt, wird nicht noch einmal archiviert.
// Gegen ein echtes Hmelj und eine Gmail-Nachbildung (mock-gmail.mjs).
//
//   node test/gmail-archive-test.mjs
import fs from 'node:fs';
import { startHmelj, freePort, rawMail, imapClient, sleep } from './filter-e2e-harness.mjs';
import { startGmail, ALL } from './mock-gmail.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

const user = 'ich@test.local', pw = 'pw';
const BOOKS = 'Archiv/Bücher', BOOKS_RAW = 'Archiv/B&APw-cher';
const dataDir = fs.mkdtempSync('/tmp/hmelj-gmailarch-');
const gmail = await startGmail({ user, pass: pw });
const plain = await startGmail({ user, pass: pw, labels: false });
const client = await imapClient({ port: gmail.port, user, pass: pw });
await client.mailboxCreate(BOOKS);
await client.logout();
gmail.label(BOOKS_RAW);
const mail = (subject) => rawMail({ from: 'x@firma.example', to: user, subject });
gmail.put(mail('Direkt'), ['Archiv']);
gmail.put(mail('Rechnung'), ['Archiv', 'Archiv/Rechnungen']);
gmail.put(mail('Buch'), [BOOKS_RAW]);
gmail.put(mail('Offen 1'));
gmail.put(mail('Offen 2'), ['INBOX']);
gmail.put(mail('Projekt'), ['Projekte']);
for (let i = 1; i <= 3; i++) gmail.put(mail(`Rest ${i}`));
plain.put(mail('Ohne Labels'), ['Archiv']);

let app = await startHmelj({ dataDir, port: await freePort() });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await fn(); if (v) return v; } return null; };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const add = async (label, port) => (await call('POST', '/api/accounts', {
    type: 'imap', label, email: user, senderName: 'Ich', sentFolder: '[Gmail]/Gesendet', trashFolder: '[Gmail]/Papierkorb', archiveFolder: 'Archiv',
    imap: { host: '127.0.0.1', port, secure: false, user, pass: pw, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user, pass: pw },
  })).body.id;
  const id = await add('Gmail', gmail.port), other = await add('Ohne', plain.port);
  const q = `account=${id}`;
  const enc = encodeURIComponent;
  const allFolder = async (acc = id) => (await call('GET', `/api/folders?account=${acc}`)).body.find?.((f) => f.path === ALL);
  const list = async (extra = '', folder = ALL, acc = id) => (await call('GET', `/api/messages/${enc(folder)}?account=${acc}&pageSize=50${extra}`)).body;
  const names = (body) => (body.messages || []).map((m) => m.subject).sort();
  const placesOf = async (subject) => (await list()).messages.find((m) => m.subject === subject)?.archivedIn || null;
  const uidOf = (path, subject) => gmail.box(path).messages.find((m) => String(m.raw).includes(`Subject: ${subject}\r\n`))?.uid;
  const inBox = (path) => gmail.box(path).messages.map((m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim()).sort();
  const refile = (folder, uids, revert = false) => call('POST', `/api/messages/${enc(folder)}/refile?${q}`, { uids, box: 'archive', revert });
  for (const acc of [id, other]) await call('POST', `/api/sync-now?account=${acc}`);

  console.log('Kennzeichnung');
  ok(await until(async () => (await allFolder())?.archiveKnown), 'der Ordner meldet, dass die Labels bekannt sind');
  eq(await placesOf('Direkt'), ['Archiv'], 'direkt im Archiv');
  eq((await placesOf('Rechnung'))?.sort(), ['Archiv', 'Archiv/Rechnungen'], 'im Archiv und zusätzlich in einem Unterordner');
  eq(await placesOf('Buch'), [BOOKS], 'ein Ordner mit Umlaut');
  eq([await placesOf('Offen 1'), await placesOf('Projekt')], [null, null], 'nicht archiviert, auch nicht mit einem anderen Label');
  ok((await list('', 'Archiv')).messages.every((m) => !m.archivedIn), 'in anderen Ordnern steht nichts davon');

  console.log('\nFilter „Nicht im Archiv“');
  const OPEN = ['Offen 1', 'Offen 2', 'Projekt', 'Rest 1', 'Rest 2', 'Rest 3'];
  const open = await list('&unarchived=1');
  eq([names(open), open.total], [OPEN, OPEN.length], 'zeigt genau die übrigen, mit der richtigen Zahl');
  eq((await call('GET', `/api/messages/Archiv?${q}&unarchived=1`)).status, 409, 'in einem anderen Ordner gibt es ihn nicht');

  console.log('\nArchivieren aus „Alle Nachrichten“');
  const before = inBox('Archiv').length;
  const twice = await refile(ALL, [uidOf(ALL, 'Rechnung'), uidOf(ALL, 'Buch'), uidOf(ALL, 'Offen 1')]);
  eq([twice.status, twice.body.already, twice.body.moves?.map((m) => m.uids.length)], [200, 2, [1]], 'schon Archiviertes wird übersprungen und gezählt');
  eq([inBox('Archiv').length, inBox(BOOKS_RAW), inBox('Archiv').includes('Buch')], [before + 1, ['Buch'], false], 'und bekommt kein zweites Label');
  ok(inBox(ALL).includes('Offen 1'), 'die Mail bleibt in „Alle Nachrichten“');
  eq(await placesOf('Offen 1'), ['Archiv'], 'die Liste zeigt sofort, dass sie im Archiv liegt');
  ok(!names(await list('&unarchived=1')).includes('Offen 1'), 'und der Filter zeigt sie nicht mehr');
  const none = await refile(ALL, [uidOf(ALL, 'Direkt')]);
  eq([none.status, none.body.already, none.body.moves], [200, 1, []], 'alles schon archiviert: nichts zu tun, kein Fehler');

  console.log('\nund zurück');
  const mv = twice.body.moves[0];
  const back = await refile(mv.target, Object.values(mv.uidMap), true);
  eq([back.status, inBox('Archiv').includes('Offen 1'), inBox(ALL).filter((s) => s === 'Offen 1').length], [200, false, 1], 'Rückgängig nimmt das Label wieder weg');
  eq(await placesOf('Offen 1'), null, 'die Kennzeichnung auch');

  console.log('\naus einem anderen Ordner');
  await refile('INBOX', [uidOf('INBOX', 'Offen 2')]);
  eq([inBox('INBOX'), await placesOf('Offen 2')], [[], ['Archiv']], 'aus dem Posteingang archiviert: „Alle Nachrichten“ weiß es');
  await call('POST', `/api/messages/Archiv/move?${q}`, { uids: [uidOf('Archiv', 'Offen 2')], target: 'Projekte' });
  eq(await placesOf('Offen 2'), null, 'aus dem Archiv geholt: ebenso');

  console.log('\nals Aufgabe');
  const uids = gmail.box(ALL).messages.map((m) => m.uid);
  const archived = inBox('Archiv').length;
  const started = await call('POST', `/api/jobs?${q}`, { op: 'move', box: 'archive', groups: [{ folder: ALL, uids }] });
  eq(started.status, 202, 'alle Mails des Ordners archivieren');
  eq((await list()).total, uids.length, 'währenddessen bleibt die Liste vollständig');
  const done = await until(async () => { const l = (await call('GET', '/api/jobs')).body; const j = (l.jobs || l).find((x) => x.id === started.body.id); return j && !['queued', 'running'].includes(j.status) && j; });
  eq([done?.status, done?.already, done?.errors], ['done', 3, []], 'fertig, die drei schon archivierten gezählt');
  eq([inBox('Archiv').length, inBox(BOOKS_RAW), new Set(inBox('Archiv')).size], [archived + 6, ['Buch'], archived + 6], 'nur die übrigen kamen dazu, keine doppelt');
  eq([(await list('&unarchived=1')).total, inBox(ALL).length], [0, uids.length], 'nichts mehr offen, und es fehlt keine Mail');

  console.log('\nvon außen geändert');
  gmail.put(mail('Neu'), ['Archiv']);
  // Mehrmals: Ein Abgleich, der auf den Nachlauf der Aufgabe eben trifft, lässt
  // „Alle Nachrichten“ bis zum nächsten aus.
  ok(await until(async () => { await call('POST', `/api/sync-now?${q}`); await sleep(500); return (await placesOf('Neu'))?.[0] === 'Archiv'; }), 'eine neue Mail kommt gleich mit ihren Labels');

  console.log('\nneu, und „Aktualisieren“ ist schneller als das Verzeichnis');
  gmail.put(mail('Frisch'), ['Archiv']);
  await call('POST', `/api/folders/${enc(ALL)}/sync-now?${q}`);
  ok(names(await list()).includes('Frisch'), 'die Mail steht schon da');
  ok(await until(async () => { await call('POST', `/api/sync-now?${q}`); await sleep(500); return (await placesOf('Frisch'))?.[0] === 'Archiv'; }), 'auch dann kommen die Labels nach');

  console.log('\nOrdner umbenannt und gelöscht');
  const rename = await call('POST', `/api/folders/${enc('Archiv/Rechnungen')}/rename?${q}`, { newPath: 'Archiv/Belege' });
  gmail.rename('Archiv/Rechnungen', 'Archiv/Belege');
  eq(rename.status, 200, 'einen Ordner im Archiv umbenannt');
  ok(await until(async () => (await placesOf('Rechnung'))?.includes('Archiv/Belege')), 'die Mails zeigen den neuen Namen', await placesOf('Rechnung'));
  gmail.forget('Archiv/Belege');
  await call('DELETE', `/api/folders/${enc('Archiv/Belege')}?${q}`);
  ok(await until(async () => JSON.stringify(await placesOf('Rechnung')) === '["Archiv"]'), 'gelöscht: nicht mehr als dort archiviert gezeigt', await placesOf('Rechnung'));

  console.log('\nmitten in einer Aufgabe neu gestartet');
  for (let i = 1; i <= 4; i++) gmail.put(mail(`Absturz ${i}`));
  const crash = gmail.box(ALL).messages.filter((m) => /Subject: Absturz/.test(String(m.raw))).map((m) => m.uid);
  const direct = uidOf(ALL, 'Direkt');
  gmail.goSilent(true);
  const cut = await call('POST', `/api/jobs?${q}`, { op: 'move', box: 'archive', groups: [{ folder: ALL, uids: [...crash, direct] }] });
  ok(await until(() => inBox('Archiv').filter((s) => /^Absturz/.test(s)).length === 4), 'der Server hat verschoben, die Antwort kam nie an');
  await app.close({ signal: 'SIGKILL' });
  gmail.goSilent(false);
  app = await startHmelj({ dataDir, port: await freePort() });
  const again = await until(async () => { const l = (await call('GET', '/api/jobs')).body; const j = (l.jobs || l).find((x) => x.id === cut.body.id); return j && !['queued', 'running'].includes(j.status) && j; }, 30000);
  eq([again?.status, again?.undoable, again?.already], ['done', 4, 1], 'nach dem Neustart fertig, alle vier lassen sich zurücknehmen');
  eq(inBox('Archiv').filter((s) => /^Absturz/.test(s)).length, 4, 'und keine liegt doppelt im Archiv');

  console.log('\nohne Labels');
  ok(await until(async () => names(await list('', ALL, other)).length === 1), 'ein Ordner „Alle Nachrichten“ auf einem anderen Server');
  await sleep(1500);
  const f = await allFolder(other);
  ok(f && !f.archiveKnown, 'bietet den Filter nicht an', f);
  eq((await call('GET', `/api/messages/${enc(ALL)}?account=${other}&unarchived=1`)).status, 409, 'und beantwortet ihn nicht falsch');
} catch (e) { fail++; console.log('  ✗ abgebrochen: ' + (e.stack || e)); } finally {
  await app.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
