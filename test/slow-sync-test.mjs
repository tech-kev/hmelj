// Ein Abgleich, der länger dauert, als ein Proxy wartet, ist kein „Offline“.
//
// /api/sync-now lief bei Hunderten Ordnern über 90 Sekunden, der Proxy brach mit 504 ab,
// die App hielt das für „Server weg“, verband sich neu und verlangte denselben Abgleich
// gleich wieder: alle anderthalb Minuten „Offline“, ohne Ende.
//
//   node test/slow-sync-test.mjs
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { startHmelj, api, freePort, rawMail, startImap } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\nin der App');
{
  let failures = 0;
  const window = { Connection: { isOnline: () => true, noteFailure() { failures++; }, noteSuccess() {} } };
  const page = () => new Response('<html>504 Gateway Time-out</html>', { status: 504, headers: { 'Content-Type': 'text/html' } });
  const ctx = vm.createContext({ window, console, setTimeout, clearTimeout, AbortController, location: { pathname: '/' }, fetch: async () => page() });
  vm.runInContext(fs.readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8'), ctx);
  const API = vm.runInContext('API', ctx);
  API._offlineText = () => 'offline';
  await API.syncAccountNow('a').catch(() => {});
  await API.syncFolderNow('INBOX', 'a').catch(() => {});
  eq(failures, 0, 'ein abgebrochener Abgleich meldet kein „Offline“');
  await API.post('/api/anderes').catch(() => {});
  eq(failures, 1, 'die Fehlerseite des Proxys auf alles andere schon');
}

const USER = 'me@test.local', PASS = 'geheim';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-slow-'));
const imap = await startImap({ user: USER, pass: PASS });
// Davor ein Durchreicher, der die Antworten des Mailservers verzögern kann.
let delay = 0, lists = 0;
const lines = new Set();
const proxy = net.createServer((a) => {
  const b = net.connect(imap.port, '127.0.0.1');
  for (const s of [a, b]) { lines.add(s); s.on('error', () => {}); }
  a.on('close', () => b.destroy()); b.on('close', () => a.destroy());
  a.on('data', (d) => { if (/ LIST /.test(d)) lists++; b.write(d); });
  let last = Promise.resolve();
  b.on('data', (d) => { const wait = delay; last = last.then(() => (wait ? sleep(wait) : null)).then(() => { a.write(d); }); });
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));

const app = await startHmelj({ dataDir, port: await freePort(), extraEnv: { SYNC_ANSWER_MS: '2500' } });
const call = api(app.base);
try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: 'Erste' }));
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER, senderName: 'Me',
    imap: { host: '127.0.0.1', port: proxy.address().port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent', trashFolder: 'Trash',
  });
  const q = `account=${acc.id}`;
  const settled = async () => { for (let i = 0; i < 60; i++) { if (!(await call('POST', `/api/sync-now?${q}`)).running) return true; } return false; };
  const listed = async () => (await call('GET', `/api/messages/INBOX?${q}`)).messages.map((m) => m.subject).sort();
  await settled();

  console.log('\nauf dem Server');
  eq(await call('POST', `/api/sync-now?${q}`), { ok: true }, 'ein schneller Abgleich antwortet, wenn er fertig ist');
  imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: 'Zweite' }));
  delay = 1000; lists = 0;
  const from = Date.now();
  const first = await call('POST', `/api/sync-now?${q}`);
  const took = Date.now() - from;
  eq(first, { ok: true, running: true }, 'ein langer antwortet vorher und sagt, dass er noch läuft');
  ok(took < 6000, 'und zwar rechtzeitig', `${took} ms`);
  const asked = lists;
  await call('POST', `/api/sync-now?${q}`);
  eq(lists, asked, 'noch einmal verlangt, ist es derselbe');
  delay = 0;
  ok(await settled(), 'er wird fertig');
  eq(await listed(), ['Erste', 'Zweite'], 'und hat die neue Mail gebracht');
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  for (const s of lines) s.destroy();
  proxy.close();
  await imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
