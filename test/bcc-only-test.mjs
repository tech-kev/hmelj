// Nur an Bcc senden: Die Mail geht raus, An heißt „undisclosed-recipients:;“,
// und keine Blindkopie-Adresse steht in dem, was verschickt wird. Dazu, womit
// sich Hmelj beim Mailserver meldet (EHLO: Domain des Absenders).
//
//   node test/bcc-only-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMail } from './mock-mail-server.js';
import { startSmtp, startHmelj, api, freePort, sleep } from './filter-e2e-harness.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-bcc-'));
process.env.DATA_DIR = path.join(dir, 'unit'); process.env.CACHE_DIR = process.env.DATA_DIR; process.env.LOG = 'error';
const { ehloName } = await import('../server/smtpConnection.js');
const { buildRaw, allRecipients } = await import('../server/smtpClient.js');
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };

console.log('EHLO');
ok(ehloName('kevin@Firma.example') === 'firma.example' && ehloName('Max <m@a-b.co.uk>') === 'a-b.co.uk', 'die Domain des Absenders');
ok(ehloName('m@müller.example') === 'xn--mller-kva.example', 'eine Umlaut-Domain in ihrer technischen Form', ehloName('m@müller.example'));
ok(['', undefined, 'kein', 'm@localhost', 'm@[127.0.0.1]', 'm@10.0.0.1', 'm@a..b', 'm@-a.de', 'm@a_b.de', 'm@x.de\r\nRSET'].every((x) => !ehloName(x)), 'nichts, was kein Hostname ist',
  ['', undefined, 'kein', 'm@localhost', 'm@[127.0.0.1]', 'm@10.0.0.1', 'm@a..b', 'm@-a.de', 'm@a_b.de', 'm@x.de\r\nRSET'].map(ehloName));

const PASS = 'secret', email = 'eins@a.example';
const smtp = await startSmtp();
const mock = await startMockMail({ imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', mailbox: 'privat', users: { [email]: { password: PASS } }, insecureSmtp: true, smtpLog: () => {} });
const app = await startHmelj({ dataDir: path.join(dir, 'app'), port: await freePort() });
try {
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'A', email,
    imap: { host: '127.0.0.1', port: mock.imap.server.address().port, secure: false, user: email, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: email, pass: PASS },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash',
  });
  await call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), undoSendSeconds: 0 });
  const send = (subject, more) => call('POST', `/api/send?account=${acc.id}`, { identityId: acc.id, subject, text: 'hi', ...more });
  const got = async (subject) => { for (let i = 0; i < 100; i++) { const m = smtp.sent.find((x) => x.subject === subject); if (m) return m; await sleep(100); } return {}; };

  console.log('\nnur Bcc');
  await send('Rundmail', { to: '', bcc: 'g1@y.example, Zwei <g2@z.example>' });
  const m = await got('Rundmail');
  ok(m.to?.sort().join() === 'g1@y.example,g2@z.example', 'alle bekommen sie', m.to);
  ok(/^To: "?undisclosed-recipients"?:;\s*$/mi.test(m.raw), 'An: undisclosed-recipients:; (nodemailer setzt den Namen in Anführungszeichen)', m.raw?.slice(0, 500));
  ok(!/g1@|g2@|^bcc/im.test(m.raw), 'keine Blindkopie-Adresse in der Mail');
  ok(m.helo === 'a.example', 'meldet sich mit der Domain des Absenders', m.helo);
  let sent;
  for (let i = 0; i < 100 && !sent; i++) { sent = (await call('GET', `/api/messages/Sent?account=${acc.id}`)).messages.find((x) => x.subject === 'Rundmail'); if (!sent) await sleep(100); }
  ok(!!sent, 'liegt in Gesendet');

  console.log('\nnur Cc, und die übrigen Fälle');
  await send('Nur Cc', { to: '', cc: 'c@y.example' });
  const c = await got('Nur Cc');
  ok(c.to?.join() === 'c@y.example' && !/undisclosed/.test(c.raw), 'nur Cc geht, ohne erfundene An-Zeile');
  await send('An und Bcc', { to: 'x@y.example', bcc: 'g3@y.example' });
  const b = await got('An und Bcc');
  ok(b.to?.length === 2 && !/g3@/.test(b.raw) && /^To: x@y\.example/m.test(b.raw), 'An und Bcc wie immer');
  ok(/ 400 /.test(await send('Niemand', { to: ' ', bcc: '' }).catch((e) => e.message)), 'niemand: abgelehnt');
  const raw = String(await buildRaw({ from: email, to: 'undisclosed-recipients:;', bcc: 'geheim@y.example', text: 'x' }));
  ok(!/geheim@/.test(raw) && /undisclosed-recipients"?:;/.test(raw), 'auch das MIME für Exchange, Graph und JMAP enthält sie nicht');
  ok(allRecipients({ cc: 'a@b.de', bcc: ' c@d.de ' }) === 'a@b.de, c@d.de', 'Protokoll und Rückfragen nennen, an wen es ging');
} finally {
  app.close(); mock.imap.close?.(() => {}); mock.smtp?.close?.(() => {});
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
