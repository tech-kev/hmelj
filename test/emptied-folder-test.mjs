// A folder emptied on another device: its messages have to leave the list with the
// next sync, not with the next full scan up to twenty minutes later (sync.js#goneUids).
//
//   node test/emptied-folder-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, api, rawMail, freePort } from './filter-e2e-harness.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-emptied-'));
const USER = 'me@test.local', PASS = 'secret';
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };

let imap, smtp, app, c;
try {
  imap = await startImap({ user: USER, pass: PASS });
  smtp = await startSmtp();
  c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  await c.mailboxCreate('Shop');
  for (const subject of ['Eins', 'Zwei', 'Drei']) await c.append('Shop', rawMail({ from: 'ana@x.test', to: USER, subject }));
  app = await startHmelj({ dataDir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  try { await call('POST', '/api/login', { username: 'tester', password: 'pw123456' }); } catch { /* signed in already */ }
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER,
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent',
  });
  const q = `?account=${acc.id}`;
  const sync = () => call('POST', '/api/sync-now' + q);
  const listed = async () => (await call('GET', `/api/messages/Shop${q}`)).messages.map((m) => m.subject);
  await sync(); await sync();
  ok((await listed()).length === 3, 'three messages are in the list');
  await c.mailboxOpen('Shop');
  await c.messageDelete('1:*');
  await sync();
  ok((await listed()).length === 0, 'after the folder was emptied elsewhere, one sync clears it', await listed());
  const row = (await call('GET', '/api/folders' + q)).find((f) => f.path === 'Shop');
  ok(row.total === 0 && row.unseen === 0, 'and its count', row);
} finally {
  try { await c?.logout(); } catch { /* gone */ }
  app?.close?.(); await imap?.close?.(); await smtp?.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
