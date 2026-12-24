// A message out of the offline outbox is sent once, however often it arrives:
// the device repeats what it got no answer for (outbox.js), and the first one
// may well have made it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { startMockMail } from './mock-mail-server.js';

let failed = 0;
const check = (ok, name) => { console.log(`${ok ? '  ok ' : 'FAIL '} ${name}`); if (!ok) failed++; };

const email = 'a@test.example';
const mock = await startMockMail({ imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', users: { [email]: { password: 'x' } }, insecureSmtp: true, smtpLog: () => {} });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-sendonce-'));
const app = await startHmelj({ dataDir, port: await freePort() });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const server = { host: '127.0.0.1', secure: false, user: email, pass: 'x', tlsRejectUnauthorized: false };
  const acc = (await call('POST', '/api/accounts', { type: 'imap', label: 'T', email, imap: { ...server, port: mock.imap.server.address().port }, smtp: { ...server, sameServer: false, sameCredentials: false, port: 1 }, sentFolder: 'Sent', draftsFolder: 'Drafts' })).body;
  const mail = (to, sendKey) => call('POST', `/api/send?account=${acc.id}`, { to, subject: 'Once', text: 'x', html: '<p>x</p>', accountId: acc.id, sendKey, sendAt: Date.now() + 86400e3 }); // for tomorrow, so that they can be counted
  const held = async () => { const r = (await call('GET', '/api/scheduled')).body; return (Array.isArray(r) ? r : r.items || r.scheduled || []).length; };

  check((await mail('', 'k1')).status === 400, 'refused without a recipient');
  check(!!(await mail('b@test.example', 'k1')).body.scheduled, 'a refused one has not used its key up');
  check((await mail('b@test.example', 'k1')).body.already === true, 'the repetition is recognised');
  check(await held() === 1, 'one message is waiting, not two');
  await mail('b@test.example', 'k2');
  await mail('b@test.example');
  await mail('b@test.example');
  check(await held() === 4, 'other keys, and messages without one, go out as ever');
} finally {
  app.close();
  mock.imap.close?.(() => {}); mock.smtp?.close?.(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `\n${failed} FAILED` : '\nall ok');
process.exit(failed ? 1 : 0);
