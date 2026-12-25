// What a background task had just done when it was cut off can still be undone:
// killed while the server was moving a hundred messages, or the line dead before
// its answer came. And on a server without UIDPLUS, deleting takes only what was
// meant, not what somebody else had marked as deleted.
//
//   node test/undo-after-crash-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hoodiecrow from 'hoodiecrow-imap';
import { startHmelj, api, freePort, sleep, rawMail } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const USER = 'me@test.local', PASS = 'geheim';
const N = 130; // two steps of a task
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-crash-'));
async function server(plugins) {
  const port = await freePort();
  const s = hoodiecrow({
    plugins: ['ID', 'SASL-IR', 'ENABLE', 'NAMESPACE', 'SPECIAL-USE', 'LITERALPLUS', ...plugins], id: { name: 'test', version: '1' },
    storage: { INBOX: { messages: [] }, '': { separator: '.', folders: { Trash: { 'special-use': '\\Trash', messages: [] }, Ablage: { messages: [] } } } },
  });
  s.users = { [USER]: { password: PASS } };
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  return { port, s, box: (f) => s.getMailbox(f).messages };
}
const full = await server(['UIDPLUS', 'MOVE']);
const bare = await server([]);

/** Called as the nth move from now on arrives, before the server does it. */
let onMove = null;
const realMove = full.s.getCommandHandler('UID MOVE');
full.s.setCommandHandler('UID MOVE', async (conn, parsed, data, cb) => {
  if (onMove && --onMove.nth === 0) { const { fn } = onMove; onMove = null; await fn(conn); }
  return realMove(conn, parsed, data, cb);
});

const port = await freePort();
let app = await startHmelj({ dataDir, port });
const call = api(app.base);
const finish = async (id) => {
  for (let i = 0; i < 900; i++) {
    const j = await call('GET', `/api/jobs/${id}`);
    if (!['queued', 'running'].includes(j.status)) return j;
    await sleep(50);
  }
  throw new Error('job did not finish');
};
const unread = (box) => box.filter((m) => !m.flags.includes('\\Seen')).length;

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const attach = async (label, { port: p }) => `account=${(await call('POST', '/api/accounts', {
    type: 'imap', label, email: `${label}@test.local`, senderName: 'Me',
    imap: { host: '127.0.0.1', port: p, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
    trashFolder: 'Trash',
  })).id}`;
  // Every third one unread, and fifty of them without a Message-ID.
  for (let i = 0; i < N; i++) {
    const raw = rawMail({ from: 'a@b.example', to: USER, subject: `Mail ${i}` });
    full.s.appendMessage('INBOX', i % 3 ? ['\\Seen'] : [], new Date(), i % 5 ? raw : raw.replace(/Message-ID: .*\r\n/, ''));
  }
  const q = await attach('voll', full);
  const inbox = () => full.box('INBOX'), trash = () => full.box('Trash');
  const sync = async (...a) => { for (const x of [q, q, ...a]) await call('POST', `/api/sync-now?${x}`); };
  await sync();
  const wasUnread = unread(inbox());

  for (const [what, op, dest, cut] of [
    ['killed while the server was moving', 'delete', 'Trash', async () => { app.close(); await sleep(400); }],
    ['the line dead before the answer', 'delete', 'Trash', async (conn) => { conn.socket.destroy(); }],
    ['killed while filing somewhere else', 'move', 'Ablage', async () => { app.close(); await sleep(400); }],
  ]) {
    console.log(`\n${what}`);
    const uids = inbox().map((m) => m.uid);
    onMove = { nth: 2, fn: cut };
    const { id } = await call('POST', `/api/jobs?${q}`, { op, target: op === 'move' ? dest : undefined, groups: [{ folder: 'INBOX', uids }] });
    while (onMove) await sleep(20);
    if (/killed/.test(what)) { await sleep(600); app = await startHmelj({ dataDir, port }); }
    const job = await finish(id);
    eq([job.status, inbox().length, full.box(dest).length], ['done', 0, N], 'the task carries on and gets all of it done');
    eq(job.undoable, N, 'and offers to undo all of it, the interrupted hundred included');
    const back = await finish((await call('POST', `/api/jobs/${id}/undo`)).id);
    eq([back.done, inbox().length, full.box(dest).length], [N, N, 0], 'which it can');
    eq(unread(inbox()), wasUnread, 'and what was unread is unread again');
    await sync();
    eq((await call('GET', `/api/messages/INBOX?${q}`)).total, N, 'the list agrees');
  }

  console.log('\nthe undo itself is killed');
  {
    const { id } = await call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: inbox().map((m) => m.uid) }] });
    await finish(id);
    onMove = { nth: 2, fn: async () => { app.close(); await sleep(400); } };
    const undo = await call('POST', `/api/jobs/${id}/undo`);
    while (onMove) await sleep(20);
    await sleep(600); app = await startHmelj({ dataDir, port });
    await finish(undo.id);
    eq([inbox().length, trash().length, unread(inbox())], [N, 0, wasUnread], 'it carries on, unread marks included');
  }

  console.log('\na server without UIDPLUS and MOVE');
  for (let i = 0; i < 5; i++) bare.s.appendMessage('INBOX', i === 4 ? ['\\Deleted'] : [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: `Mail ${i}` }));
  for (let i = 0; i < 3; i++) bare.s.appendMessage('Trash', i === 2 ? ['\\Deleted'] : [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: `Weg ${i}` }));
  const b = await attach('schlicht', bare);
  await sync(b, b);
  const left = (f) => bare.box(f).map((m) => `${/^Subject: (.*)$/m.exec(String(m.raw))[1].trim()}${m.flags.includes('\\Deleted') ? '*' : ''}`);
  await call('POST', `/api/messages/INBOX/delete?${b}`, { uids: [bare.box('INBOX')[0].uid] });
  eq(left('INBOX'), ['Mail 1', 'Mail 2', 'Mail 3', 'Mail 4*'], 'deleting one leaves what another program had marked, mark included');
  await call('POST', `/api/messages/INBOX/move?${b}`, { uids: [bare.box('INBOX')[0].uid], target: 'Ablage' });
  eq(left('INBOX'), ['Mail 2', 'Mail 3', 'Mail 4*'], 'so does moving one');
  await call('POST', `/api/messages/Trash/delete?${b}`, { uids: [bare.box('Trash')[0].uid] });
  eq(left('Trash'), ['Weg 1', 'Weg 2*', 'Mail 0'], 'and deleting one for good');
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  for (const { s } of [full, bare]) await new Promise((r) => s.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
