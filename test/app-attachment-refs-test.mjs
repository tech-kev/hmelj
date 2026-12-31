// Anhänge als Verweis auf eine andere Mail (server/attachmentRefs.js): beim Senden, beim
// Planen und in Entwürfen, aus eigenen und geteilten Konten, mit einer Quelle, die
// umgezogen, gelöscht, zu groß oder nicht erreichbar ist.
//
//   node --openssl-legacy-provider test/app-attachment-refs-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';
import { startHmelj, startImap, startSmtp, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockJmap } from './mock-jmap-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`.slice(0, 600));
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };
const sum = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);

const USER = 'me@test.local', PASS = 'geheim';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-refs-'));
const smtp = await startSmtp();
const storage = () => ({ INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent', messages: [] }, Drafts: { 'special-use': '\\Drafts', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] }, Projekte: { messages: [] } } } });
const imap = await startImap({ user: USER, pass: PASS, storage: storage() });
const second = await startImap({ user: USER, pass: PASS, storage: storage() });
const jm = startMockJmap(), jmapUrl = await jm.start();
const app = await startHmelj({ dataDir: dir, port: await freePort() });

const pdf = crypto.randomBytes(40000), png = crypto.randomBytes(3000), big = crypto.randomBytes(20 * 1024 * 1024);
const part = (type, name, bytes, more = '') => `--b1\r\nContent-Type: ${type}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${name}"\r\n${more}\r\n${bytes.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`;
const withFiles = (subject, parts) => `From: Absender <a@b.example>\r\nTo: ${USER}\r\nSubject: ${subject}\r\nDate: ${new Date(Date.now() - 3600e3).toUTCString()}\r\nMessage-ID: <${subject}@Test.local>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nHallo\r\n${parts.join('')}--b1--\r\n`;

try {
  const call = api(app.base), guest = api(app.base);
  await call('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
  await call('PATCH', '/api/admin/settings', { allowSignup: true });
  await guest('POST', '/api/signup', { username: 'gast', password: 'ein-passwort' });
  const input = (label, server) => ({ type: 'imap', label, senderName: 'Ich', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
    imap: { host: '127.0.0.1', port: server.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS } });
  const acc = await call('POST', '/api/accounts', input('eins', imap));
  const own = await guest('POST', '/api/accounts', input('gast', second));
  for (const c of [call, guest]) await c('PUT', '/api/settings', { ...(await c('GET', '/api/settings')), undoSendSeconds: 0 });
  const identityOf = async (c, id) => (await c('GET', '/api/identities')).find((i) => i.accountId === id).id;
  const kevin = { c: call, identityId: await identityOf(call, acc.id), acc: acc.id }, gast = { c: guest, identityId: await identityOf(guest, own.id), acc: own.id };

  const post = async (who, url, body) => {
    const r = await fetch(app.base + url, { method: 'POST', headers: { 'content-type': 'application/json', cookie: who.c.cookie() }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const send = (who, subject, attachments, more = {}) => post(who, '/api/send', { sendKey: crypto.randomUUID(), identityId: who.identityId, to: 'b@test.example', subject, html: '<p>Anbei <img src="cid:bild@x"></p>', text: 'Anbei', attachments, ...more });
  const filesIn = async (raw) => (await simpleParser(raw)).attachments.map((a) => [a.filename, a.contentType, sum(a.content), ...(a.cid ? [a.cid] : [])]);
  const arrived = async (subject) => { const m = await until(() => smtp.sent.find((x) => x.subject === subject)); return m && filesIn(m.raw); };

  const box = (s, f) => s.server.getMailbox(f).messages;
  const put = async (who, server, subject, parts, folder = 'INBOX') => {
    server.server.appendMessage(folder, [], new Date(), withFiles(subject, parts));
    await who.c('POST', `/api/sync-now?account=${who.acc}`);
    const uid = box(server, folder).at(-1).uid;
    return { account: who.acc, folder, uid, uidv: String(server.server.getMailbox(folder).uidvalidity), messageId: `${subject}@test.local` };
  };
  const src = await put(kevin, imap, 'Quelle', [part('application/pdf', 'Bericht.pdf', pdf), part('image/png', 'bild.png', png, 'Content-ID: <altes@x>\r\n')]);
  const file = Buffer.from('eigene Datei');

  console.log('weiterleiten');
  let r = await send(kevin, 'Weiter', [{ ref: { ...src, index: 1 }, cid: 'bild@x' }, { filename: 'eigene.txt', contentType: 'text/plain', contentBase64: file.toString('base64') }, { ref: { ...src, index: 0 } }]);
  same([r.status, r.queued], [200, true], 'angenommen');
  const got = await arrived('Weiter');
  same(got?.toSorted(), [['Bericht.pdf', 'application/pdf', sum(pdf)], ['bild.png', 'image/png', sum(png), 'bild@x'], ['eigene.txt', 'text/plain', sum(file)]], 'beide Dateien Byte für Byte, das Bild an seiner Stelle, die eigene dabei');
  await send(kevin, 'Umbenannt', [{ ref: { ...src, index: 0 }, filename: 'Neu.bin', contentType: 'application/octet-stream' }]);
  same(await arrived('Umbenannt'), [['Neu.bin', 'application/octet-stream', sum(pdf)]], 'mit eigenem Namen und Typ');

  console.log('\nals Entwurf');
  r = await post(kevin, `/api/drafts?account=${acc.id}`, { identityId: kevin.identityId, subject: 'Entwurf', text: 'x', attachments: [{ ref: { ...src, index: 0 } }] });
  const draft = () => box(imap, 'Drafts').filter((m) => !m.flags.includes('\\Deleted'));
  same([r.status, draft().length, await filesIn(draft()[0].raw)], [200, 1, [['Bericht.pdf', 'application/pdf', sum(pdf)]]], 'die Datei liegt im Entwurf');
  const inDraft = { account: acc.id, folder: 'Drafts', uid: r.uid, uidv: r.uidv, index: 0 };
  r = await post(kevin, `/api/drafts?account=${acc.id}`, { identityId: kevin.identityId, subject: 'Entwurf 2', text: 'y', previousUid: r.uid, attachments: [{ ref: inDraft }] });
  same([r.status, draft().length, await filesIn(draft()[0].raw)], [200, 1, [['Bericht.pdf', 'application/pdf', sum(pdf)]]], 'ein Verweis auf den Entwurf, den der neue ersetzt');
  const kept = await post(kevin, `/api/drafts?account=${acc.id}`, { identityId: kevin.identityId, subject: 'Entwurf 3', previousUid: r.uid, attachments: [{ ref: { ...inDraft, uid: 999 } }] });
  same([kept.status, kept.code, draft().length], [410, 'attachment-gone', 1], 'fehlt die Quelle, bleibt der vorige Entwurf stehen');
  await send(kevin, 'Aus dem Entwurf', [{ ref: { ...inDraft, uid: r.uid } }], { previousUid: r.uid });
  same([await arrived('Aus dem Entwurf'), (await until(() => !draft().length)) === true], [[['Bericht.pdf', 'application/pdf', sum(pdf)]], true], 'verschickt, und der Entwurf ist weg');

  console.log('\ndie Quelle ist umgezogen oder weg');
  const move = await put(kevin, imap, 'Umzug', [part('application/pdf', 'u.pdf', pdf)]);
  const inbox = box(imap, 'INBOX'), m = inbox.at(-1);
  imap.server.appendMessage('Projekte', [], new Date(), String(m.raw)); inbox.splice(inbox.indexOf(m), 1);
  for (let i = 0; i < 2; i++) await call('POST', `/api/sync-now?account=${acc.id}`);
  await call('GET', `/api/messages/Projekte?account=${acc.id}&live=1`);
  await send(kevin, 'Nach Umzug', [{ ref: { ...move, index: 0 } }]);
  same(await arrived('Nach Umzug'), [['u.pdf', 'application/pdf', sum(pdf)]], 'an der Message-ID gefunden');
  const later = { sendKey: crypto.randomUUID(), sendAt: Date.now() + 86400e3 };
  r = await send(kevin, 'Geplant', [{ ref: { ...move, index: 0 } }], later);
  same(r.scheduled?.attachmentCount, 1, 'geplant');
  box(imap, 'Projekte').splice(0);
  const key = crypto.randomUUID();
  r = await send(kevin, 'Ohne Quelle', [{ filename: 'a', contentBase64: 'YQ==' }, { ref: { ...move, index: 0 } }], { sendKey: key });
  same([r.status, r.code, r.attachment], [410, 'attachment-gone', 1], 'gelöscht: abgelehnt, und welche Datei es ist');
  same((await call('GET', `/api/sends?keys=${key}`)).sends[0].state, 'unknown', 'nichts ist im Ausgang');
  r = await send(kevin, 'Ohne Quelle', [{ filename: 'a', contentBase64: 'YQ==' }], { sendKey: key });
  same([r.status, r.already, (await arrived('Ohne Quelle')).length], [200, undefined, 1], 'ohne sie geht die Mail mit demselben Schlüssel raus');
  r = await send(kevin, 'Geplant', [{ ref: { ...move, index: 0 } }], later);
  same([r.already, r.send.state], [true, 'accepted'], 'eine Wiederholung braucht die Quelle nicht mehr');
  await call('PATCH', `/api/scheduled/${r.send.id}`, { sendAt: Date.now() });
  same(await arrived('Geplant'), [['u.pdf', 'application/pdf', sum(pdf)]], 'und die geplante Mail ist vollständig, obwohl die Quelle weg ist');
  r = await send(kevin, 'Nummer', [{ ref: { ...src, index: 7 } }]);
  same([r.status, r.code], [410, 'attachment-gone'], 'diese Datei hatte die Mail nie');

  console.log('\nwas der Server nicht annimmt');
  for (const [what, ref] of [['kein Konto', { ...src, account: undefined, index: 0 }], ['negative Stelle', { ...src, index: -1 }], ['Stelle als Text', { ...src, index: '0' }], ['keine uid', { ...src, uid: undefined, index: 0 }], ['ein Verweis, der keiner ist', 'x']]) {
    same((await send(kevin, 'Falsch', [{ ref }])).status, 400, what);
  }
  same((await send(kevin, 'Falsch', Array(101).fill({ ref: { ...src, index: 0 } }))).status, 400, 'mehr als hundert');
  same((await send(kevin, 'Falsch', [{ filename: 'x', path: '/etc/passwd' }])).status, 400, 'weder Datei noch Verweis');

  console.log('\nzu groß');
  const heavy = await put(kevin, imap, 'Schwer', [part('application/zip', 'g.zip', big)]);
  r = await send(kevin, 'Doppelt schwer', [{ ref: { ...heavy, index: 0 } }, { ref: { ...heavy, index: 0 } }]);
  same([r.status, r.code, r.limit], [413, 'attachments-too-big', 50 * 1024 * 1024], 'zusammen über 50 MB: abgelehnt, mit der Grenze');
  r = await send(kevin, 'Einmal schwer', [{ ref: { ...heavy, index: 0 } }]);
  same([r.status, await arrived('Einmal schwer')], [200, [['g.zip', 'application/zip', sum(big)]]], 'zwanzig MB gehen, ohne dass das Handy sie je geladen hat');

  console.log('\nfremde und geteilte Konten');
  const ref = [{ ref: { ...src, index: 0 } }];
  r = await send(gast, 'Fremd', ref);
  same([r.status, r.code], [404, 'account-gone'], 'aus einem fremden Konto nichts');
  same((await post(gast, `/api/drafts?account=${own.id}`, { identityId: gast.identityId, subject: 'Fremd', attachments: ref })).code, 'account-gone', 'auch nicht über einen Entwurf');
  await call('POST', `/api/accounts/${acc.id}/share`, { username: 'gast' });
  await send(gast, 'Geteilt', ref);
  same(await arrived('Geteilt'), [['Bericht.pdf', 'application/pdf', sum(pdf)]], 'aus einem geteilten Konto, verschickt vom eigenen');
  const gid = (await call('GET', '/api/admin/users')).find((y) => y.username === 'gast').id;
  await call('DELETE', `/api/accounts/${acc.id}/share/${gid}`);
  same((await send(gast, 'Entzogen', ref)).code, 'account-gone', 'nach dem Entzug nicht mehr');
  same(smtp.sent.filter((x) => ['Fremd', 'Entzogen'].includes(x.subject)).length, 0, 'verschickt wurde davon nichts');

  console.log('\nein anderer Mailserver');
  const ja = await call('POST', '/api/accounts', { type: 'jmap', label: 'jmap', senderName: 'Ich', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', jmap: { url: jmapUrl, user: 'me@example.com', pass: 'secret' } });
  jm.addEmail(Buffer.from(withFiles('Jot', [part('application/pdf', 'j.pdf', pdf)])), { 'mb-inbox': true }, {}, new Date().toISOString());
  await call('POST', `/api/sync-now?account=${ja.id}`);
  const row = (await call('GET', `/api/messages/INBOX?account=${ja.id}`)).messages.find((x) => x.subject === 'Jot');
  await send(kevin, 'Aus JMAP', [{ ref: { account: ja.id, folder: 'INBOX', uid: row.uid, index: 0 } }]);
  same(await arrived('Aus JMAP'), [['j.pdf', 'application/pdf', sum(pdf)]], 'aus einem JMAP-Konto, verschickt über SMTP');

  console.log('\nder Mailserver der Quelle ist nicht erreichbar');
  await jm.close();
  r = await send(kevin, 'Später', [{ ref: { account: ja.id, folder: 'INBOX', uid: row.uid + 'x', index: 0 } }]);
  same([r.status, r.code, r.attachment], [503, 'try-again', 0], 'später noch einmal');
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  await imap.close(); await second.close(); await smtp.close(); jm.close();
  await sleep(200);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
