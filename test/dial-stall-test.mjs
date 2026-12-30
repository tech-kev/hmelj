// Eine Mail wird archiviert, während Hmelj selbst kurz steht (ausgelastete Platte unter
// der Datenbank): Die Verbindung zum Mailserver galt dann nach 250 ms als gescheitert,
// und die Mail stand wieder im Posteingang (server/dial.js).
//
//   node test/dial-stall-test.mjs
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startHmelj, api, freePort, rawMail, startImap } from './filter-e2e-harness.mjs';
import { dial, ATTEMPT_MS } from '../server/dial.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

console.log('\ndialling');
{
  const unreachable = () => Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' });
  const run = async (errors) => {
    let calls = 0;
    try { return { r: await dial(async () => { const e = errors[calls++]; if (e) throw e; return 'up'; }, { delays: [1, 1] }), calls }; } catch (e) { return { e, calls }; }
  };
  eq(net.getDefaultAutoSelectFamilyAttemptTimeout(), ATTEMPT_MS, 'one address gets more than a quarter of a second');
  eq(await run([unreachable(), unreachable()]), { r: 'up', calls: 3 }, 'tried again until it is up');
  const dead = await run([unreachable(), unreachable(), unreachable()]);
  eq([dead.calls, dead.e.message, dead.e.status, dead.e.code], [3, 'The mail server could not be reached', 502, 'ETIMEDOUT'], 'three tries, then an error that says something');
  const wrong = Object.assign(new Error('Command failed'), { authenticationFailed: true });
  const refused = await run([wrong]);
  ok(refused.calls === 1 && refused.e === wrong, 'a wrong password is not tried again');
}

const USER = 'me@test.local', PASS = 'geheim', HOST = 'mail.test';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-dial-'));
const imap = await startImap({ user: USER, pass: PASS });

// Davor ein Durchreicher, dessen Verbindungen sich kappen lassen.
const lines = new Set();
let dialled = 0;
const proxy = net.createServer((a) => {
  dialled++;
  const b = net.connect(imap.port, '127.0.0.1');
  lines.add(a);
  for (const [x, y] of [[a, b], [b, a]]) { x.on('error', () => {}); x.on('close', () => { y.destroy(); lines.delete(a); }); x.pipe(y); }
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const cutAll = async () => { for (const s of lines) s.destroy(); await new Promise((r) => setTimeout(r, 200)); };

// Im Server: HOST hat zwei Adressen, von denen nur die erste geht, und solange die Datei
// `stall` da ist, steht der ganze Prozess gleich nach jedem Verbindungsversuch still.
const stall = path.join(dataDir, 'stall');
const preload = path.join(dataDir, 'preload.mjs');
fs.writeFileSync(preload, `
import dns from 'node:dns'; import net from 'node:net'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const lookup = dns.lookup;
dns.lookup = (host, o, cb) => {
  if (host !== ${JSON.stringify(HOST)}) return lookup(host, o, cb);
  if (typeof o === 'function') { cb = o; o = {}; }
  const all = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  process.nextTick(() => {
    if (o?.all) cb(null, all); else cb(null, all[0].address, 4);
    if (fs.existsSync(${JSON.stringify(stall)})) { const t = Date.now(); while (Date.now() - t < Number(fs.readFileSync(${JSON.stringify(stall)}, 'utf8'))); }
  });
};
syncBuiltinESMExports();
`);

const app = await startHmelj({ dataDir, port: await freePort(), extraEnv: { NODE_OPTIONS: `--import ${preload}` } });
const call = api(app.base);
const box = (f) => imap.server.getMailbox(f).messages;

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  for (let i = 0; i < 3; i++) imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: `Mail ${i}` }));
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER, senderName: 'Me',
    imap: { host: HOST, port: proxy.address().port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent', trashFolder: 'Trash',
  });
  const q = `account=${acc.id}`;
  await call('POST', `/api/folders?${q}`, { path: 'Archive' });
  await call('PATCH', `/api/accounts/${acc.id}`, { archiveFolder: 'Archive' });
  await call('POST', `/api/sync-now?${q}`);
  const uids = box('INBOX').map((m) => m.uid);
  const archive = (uid) => call('POST', `/api/messages/INBOX/refile?${q}`, { uids: [uid], box: 'archive' }).then(() => '', (e) => e.message || 'failed');
  const listed = async () => (await call('GET', `/api/messages/INBOX?${q}`)).messages.length;

  console.log('\nHmelj held up while it connects');
  const before = dialled;
  fs.writeFileSync(stall, '700'); // vor dem Kappen: der Server verbindet sich auch von sich aus neu
  await cutAll();
  eq(await archive(uids[0]), '', 'archiving works all the same');
  fs.rmSync(stall);
  ok(dialled > before, 'over a new connection');
  eq([box('INBOX').length, box('Archive').length, await listed()], [2, 1, 2], 'the message is in the Archive, once, and gone from the list');

  console.log('\nthe connection dies before the move has begun');
  await cutAll();
  const select = imap.server.getCommandHandler('SELECT');
  let drops = 1;
  imap.server.setCommandHandler('SELECT', (conn, parsed, data, cb) => {
    if (drops-- > 0) { conn.socket.destroy(); return cb(); }
    return select(conn, parsed, data, cb);
  });
  eq(await archive(uids[1]), '', 'it is made on a fresh one');
  ok(drops < 0, 'and the first one did die');
  eq([box('INBOX').length, box('Archive').length, await listed()], [1, 2, 1], 'moved once');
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
