// Microsoft account whose access token dies before its stated expiry (password
// changed, consent withdrawn): the retry has to carry the REFRESHED token, and
// a refused refresh has to surface as "sign in again", not as a bare 401.
//
//   node test/graph-token-retry-test.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startMockOAuth } from './mock-oauth-server.js';
import { freePort } from './filter-e2e-harness.mjs';

const dead = new Set();
const seen = [];
const graph = http.createServer((req, res) => {
  const token = String(req.headers.authorization || '').replace('Bearer ', '');
  seen.push(token);
  res.setHeader('Content-Type', 'application/json');
  if (dead.has(token)) { res.statusCode = 401; return res.end('{"error":{"code":"InvalidAuthenticationToken","message":"Access token has expired."}}'); }
  if (req.url === '/$batch') {
    return void req.on('data', (d) => { req.body = (req.body || '') + d; }).on('end', () => res.end(JSON.stringify({ responses: JSON.parse(req.body).requests.map(({ id, url }) => (/gone/.test(url) ? { id, status: 404, body: {} }
      : { id, status: 200, body: { id: /messages\/([^?]*)/.exec(url)[1], subject: 'Bill', from: { emailAddress: { name: 'Shop', address: 'shop@example.com' } }, isRead: true } })) })));
  }
  res.end('{"value":[]}');
});
await new Promise((r) => graph.listen(0, '127.0.0.1', r));
const mock = await startMockOAuth(await freePort());
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-graph-token-'));
fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'c', authorizeUrl: mock.authorizeUrl, tokenUrl: mock.tokenUrl } }));
Object.assign(process.env, { DATA_DIR: dir, CACHE_DIR: dir, CACHE_ENABLED: 'false', LOG: 'error', HMELJ_GRAPH_BASE: `http://127.0.0.1:${graph.address().port}` });
const load = (f) => import(new URL(`../server/${f}`, import.meta.url).href);
const [session, accounts, oauth, graphClient] = [await load('session.js'), await load('accounts.js'), await load('oauth.js'), await load('graphClient.js')];

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const user = { id: 'u1', username: 'tester' };
const uKey = session.userKey('tester');

const flow = oauth.startFlow({ userKey: uKey, provider: 'microsoft', email: 'me@outlook.test', redirectUri: 'http://127.0.0.1/oauth/callback' });
const back = new URL((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
await oauth.handleCallback({ code: back.searchParams.get('code'), state: flow.state });
const { id } = session.runAsUser(user, () => accounts.saveAccount({ type: 'graph', label: 'Outlook', email: 'me@outlook.test', graph: { state: flow.state } }));
const list = () => session.runAsAccount(user, id, () => graphClient.listContacts()).then(() => null, (e) => e);

ok(!await list(), 'the fresh token works');
const heads = await session.runAsAccount(user, id, () => graphClient.getEnvelopes('INBOX', ['m1', 'gone', 'm2']));
ok(heads.map((m) => `${m.uid} ${m.subject} ${m.from.address} ${m.seen}`).join() === 'm1 Bill shop@example.com true,m2 Bill shop@example.com true', 'the list fields of given messages; one that is gone is left out', JSON.stringify(heads));
const first = seen.at(-1);
dead.add(first); seen.length = 0;
const err = await list();
ok(!err, 'a token that died early is replaced and the request succeeds', err?.message);
ok(seen[0] === first && seen[1] && seen[1] !== first, 'the retry carries the new token, not the dead one again');

mock.state.rejectRefresh = true;
dead.add(seen.at(-1));
const gone = await list();
ok(gone?.needsReauth && /sign in again/.test(gone.message), 'a refused refresh says "sign in again"', gone?.message);
ok(session.runAsUser(user, () => accounts.listAccounts()).find((a) => a.id === id).graph.needsReauth, 'and the account is marked for it');

graph.close(); mock.close?.();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
