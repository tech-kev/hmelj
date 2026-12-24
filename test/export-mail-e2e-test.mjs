// Exporting a folder as mbox, through a real server and a real mailbox.
//
// test/export-test.mjs covers the format. What it cannot see is what the route
// feeds it: getMessageSource() answers { source, flags }, the route handed that
// object straight on, and every exported message was the text "[object Object]" —
// with the right file name and the right number of messages.
//
//   node test/export-mail-e2e-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { startHmelj, startImap, freePort, rawMail } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const user = 'ana@test.local', pass_ = 'geheim';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-export-'));
const imap = await startImap({ user, pass: pass_ });
const c = new ImapFlow({ host: '127.0.0.1', port: imap.port, secure: false, auth: { user, pass: pass_ }, logger: false });
await c.connect();
await c.append('INBOX', rawMail({ from: 'Eva <eva@test.local>', to: user, subject: 'Eins', body: 'Grüße\r\nFrom hier an\r\nEnde' }), []);
await c.append('INBOX', rawMail({ from: 'Max <max@test.local>', to: user, subject: 'Zwei', body: 'zweite' }), []);
await c.logout();
const port = await freePort();
const app = await startHmelj({ dataDir, port });
let cookie = '';
const call = async (method, url, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
  const set = r.headers.getSetCookie();
  if (set.length) cookie = set.map((x) => x.split(';')[0]).join('; ');
  return r;
};
try {
  await call('POST', '/api/signup', { username: 'ana', password: 'ana-geheim-1' });
  const acc = await (await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: user,
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user, pass: pass_ },
    smtp: { sameServer: true, sameCredentials: true, port: 1, secure: false },
  })).json();
  const r = await call('GET', `/api/export/mail?folder=INBOX&account=${acc.id}`);
  const mbox = Buffer.from(await r.arrayBuffer()).toString('utf8');
  ok(r.status === 200 && /Test-INBOX\.mbox/.test(r.headers.get('content-disposition')), 'the file is named after account and folder', r.headers.get('content-disposition'));
  ok((mbox.match(/^From \S+@test\.local /gm) || []).length === 2, 'one separator per message');
  ok(/^Subject: Eins\r?$/m.test(mbox) && /^Subject: Zwei\r?$/m.test(mbox), 'the messages themselves are in it', mbox.slice(0, 200));
  ok(mbox.includes('Grüße') && /^>From hier an/m.test(mbox), 'text intact, a body line starting with "From " escaped');
  ok(!mbox.includes('[object') && !mbox.includes('# Hmelj export'), 'and nothing else is');
} finally {
  app.close(); await imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
