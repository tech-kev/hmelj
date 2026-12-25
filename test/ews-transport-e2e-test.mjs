// The Exchange transport (server/ewsClient.js) against a mock that speaks NTLM.
//
// Every wrong address in the account wizard ends up here first, and one that
// offered NTLM without a challenge used to take the whole server down: the
// library threw inside its own callback chain, where nothing could catch it.
// The other half is the certificate switch, which was stored but never used.
//
//   node test/ews-transport-e2e-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { startMockEws } from './mock-ews-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-ews-'));
const port = await freePort();
const ews = await startMockEws();
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dataDir}/k`, '-out', `${dataDir}/c`, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
const secure = await startMockEws({ tls: { key: fs.readFileSync(`${dataDir}/k`), cert: fs.readFileSync(`${dataDir}/c`) } });
const app = await startHmelj({ dataDir, port });
let cookie = '';
const call = async (method, url, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
  const set = r.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, body: await r.json() };
};
const input = (o = {}) => ({ type: 'ews', label: 'Exchange', email: 'chef@firma.example', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim', tlsRejectUnauthorized: true, ...o } });
const test = (o) => call('POST', '/api/accounts/test', input(o)).catch((e) => ({ status: 0, body: { error: e.message } }));
try {
  await call('POST', '/api/signup', { username: 'ana', password: 'ana-geheim-1' });
  ok((await test()).body.ok, 'the handshake succeeds');
  for (const how of ['bare', 'none', 'short']) {
    ews.state.challenge = how;
    const r = await test();
    ok(r.status === 400 && /does not offer Exchange sign-in/.test(r.body.error), `no usable challenge (${how}) is an error message`, JSON.stringify(r));
  }
  ews.state.challenge = 'ntlm';
  ok((await call('GET', '/api/accounts')).status === 200, 'and the server is still running');
  ews.state.rejectLogin = true;
  ok(/rejected these credentials/.test((await test()).body.error), 'a refused password says so');
  ews.state.rejectLogin = false;
  ews.state.failNext = 503;
  ok(/Exchange HTTP 503/.test((await test()).body.error), 'an error from Exchange arrives with its status');
  ok(/self-signed/.test((await test({ url: secure.base })).body.error), 'a self-signed certificate is refused by default');
  ok((await test({ url: secure.base, tlsRejectUnauthorized: false })).body.ok, 'and accepted when the account allows it');

  const { body: acc } = await call('POST', '/api/accounts', { ...input(), sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk' });
  const list = await call('GET', `/api/messages/INBOX?account=${acc.id}`);
  ok(list.body.messages?.length === 6, 'the inbox lists', JSON.stringify(list.body).slice(0, 200));
  const one = await call('GET', `/api/message/INBOX/${encodeURIComponent(list.body.messages[0].uid)}?account=${acc.id}`);
  ok(/Text|Ananas/.test(one.body.text || one.body.html || ''), 'and a message opens', JSON.stringify(one.body).slice(0, 200));
  // What a device that keeps the whole account asks for (offlineAll.js).
  const all = await call('GET', `/api/messages/INBOX/ids?account=${acc.id}`);
  const rows = await call('POST', `/api/messages/INBOX/rows?account=${acc.id}`, { uids: [...all.body.uids, 'not-there'] });
  ok(all.body.uids.length === 6 && rows.body.messages?.length === 6 && rows.body.messages.every((m) => list.body.messages.find((x) => x.uid === m.uid)?.subject === m.subject), 'every id of a folder, and the rows of given ids', JSON.stringify(rows.body).slice(0, 200));

  const sync = () => call('POST', `/api/sync-now?account=${acc.id}`);
  await sync(); await sync();
  const [gone] = [...ews.items.values()].filter((i) => /Exchange-Mail 3/.test(i.raw));
  ews.items.delete(gone.id);
  await sync();
  const left = (await call('GET', `/api/messages/INBOX?account=${acc.id}`)).body;
  ok(left.scope === 'cache' && left.messages.length === 5 && !left.messages.some((m) => m.subject === 'Exchange-Mail 3'), 'a message deleted in Outlook leaves the list with the next sync', `${left.scope} ${left.messages.map((m) => m.subject)}`);
} finally {
  app.close(); await ews.close(); await secure.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
