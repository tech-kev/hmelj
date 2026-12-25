// A mail server that hands out new uids for a folder (UIDVALIDITY). Every uid
// Hmelj has written down then names some other message, so nothing may be done
// with one, the folder is read again, and nothing of that is "new mail".
//
//   node test/uid-validity-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startHmelj, api, freePort, sleep, rawMail, startImap } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const USER = 'me@test.local', PASS = 'geheim';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-validity-'));
const imap = await startImap({ user: USER, pass: PASS });
const { server } = imap;
const box = (f) => server.getMailbox(f);
const subjects = (f) => box(f).messages.map((m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim()).sort();
const sockets = new Set();
server.server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

/** What a restore from a backup does: same mail, other uids, everybody out. The
 *  order is turned round, so that an old uid names a different message. */
let nextValidity = 7000;
function renumber(folder, { dropConnections = true } = {}) {
  const b = box(folder);
  const uids = b.messages.map((m) => m.uid);
  b.messages.forEach((m, i) => { m.uid = uids[uids.length - 1 - i]; });
  b.messages.sort((x, y) => x.uid - y.uid);
  b.uidvalidity = nextValidity++;
  if (dropConnections) for (const s of sockets) s.destroy();
}
/** Runs once a move has been answered: the middle of a job. */
let afterMove = null;
const realMove = server.getCommandHandler('UID MOVE');
server.setCommandHandler('UID MOVE', (conn, parsed, data, cb) => realMove(conn, parsed, data, () => {
  cb();
  const fn = afterMove; afterMove = null;
  if (fn) setTimeout(fn, 5);
}));

const port = await freePort();
const boot = () => startHmelj({ dataDir, port });
let app = await boot();
const call = api(app.base);
const refused = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
const finish = async (id) => {
  for (let i = 0; i < 600; i++) {
    const j = await call('GET', `/api/jobs/${id}`);
    if (!['queued', 'running'].includes(j.status)) return j;
    await sleep(50);
  }
  throw new Error('job did not finish');
};
const RENUMBERED = /renumbered this folder/;

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const old = new Date(Date.now() - 40 * 86400e3);
  for (let i = 0; i < 6; i++) server.appendMessage('INBOX', i % 2 ? ['\\Seen'] : [], old, rawMail({ from: 'a@b.example', to: USER, subject: `Mail ${i}`, date: old }));
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER, senderName: 'Me',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent', trashFolder: 'Trash',
  });
  const q = `account=${acc.id}`;
  const sync = async () => { await call('POST', `/api/sync-now?${q}`); await call('POST', `/api/sync-now?${q}`); };
  const list = (f = 'INBOX') => call('GET', `/api/messages/${f}?${q}`);
  const uidOf = async (subject, f = 'INBOX') => (await list(f)).messages.find((m) => m.subject === subject)?.uid;
  await sync();

  console.log('an installation from before this was kept');
  app.close(); await sleep(300);
  {
    const db = new Database(path.join(dataDir, 'cache.sqlite'));
    db.exec('DROP TABLE folder_validity');
    db.close();
  }
  app = await boot();
  {
    const l = await list();
    eq([l.messages.length, l.uidv], [6, undefined], 'the list is there at once, from the cache');
    await sync();
    const after = await list();
    eq(after.messages.map((m) => m.uid), l.messages.map((m) => m.uid), 'the value is taken as it is found, nothing changes');
    ok(after.uidv[acc.id]?.INBOX, 'from now on the list says which numbering it is from', JSON.stringify(after.uidv));
    const log = (await call('GET', '/api/log')).entries;
    ok(!log.some((e) => /renumbered/.test(e.message)), 'and nobody is told anything');
  }

  console.log('\nrenumbered while Hmelj looks on');
  await call('PUT', '/api/filters', [{ id: 'f', name: 'Markieren', enabled: true, match: 'always', accountId: acc.id, rules: [], actions: [{ type: 'star' }] }]);
  const before = await list();
  const uidv = before.uidv[acc.id].INBOX;
  const was = await uidOf('Mail 0');
  renumber('INBOX');
  ok(await uidOf('Mail 0') === was, '(the list on screen still has the old uids)');
  const stale = await refused(call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [was], uidv }));
  ok(RENUMBERED.test(stale), 'deleting from the old list is refused, and says why', stale);
  eq([box('INBOX').messages.length, box('Trash').messages.length], [6, 0], 'nothing was deleted');
  ok(RENUMBERED.test(await refused(call('POST', `/api/messages/INBOX/move?${q}`, { uids: [was], target: 'Sent', uidv }))), 'nor moved, even when the folder has been noticed by then');
  ok(RENUMBERED.test(await refused(call('POST', `/api/messages/INBOX/flags?${q}`, { uids: [was], add: ['\\Flagged'], uidv }))), 'nor flagged');
  ok(RENUMBERED.test(await refused(call('POST', `/api/messages/INBOX/snooze?${q}`, { uids: [was], wakeAt: Date.now() + 86400e3, uidv }))), 'nor snoozed');
  ok(RENUMBERED.test(await refused(call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: [was], uidv }] }))), 'nor handed to a background task');
  // Somebody has to be looking; the scheduled round does the same.
  let again;
  for (let i = 0; i < 50 && (again = await list()).messages.length < 6; i++) { await sync(); await sleep(100); }
  eq(again.messages.map((m) => m.subject).sort(), [0, 1, 2, 3, 4, 5].map((i) => `Mail ${i}`), 'the folder is read again by itself');
  ok(again.uidv[acc.id].INBOX !== uidv && again.messages.find((m) => m.subject === 'Mail 0').uid !== was, 'under its new uids');
  eq(box('INBOX').messages.filter((m) => m.flags.includes('\\Flagged')).length, 0, 'filters do not run over the old mail again');
  const log = (await call('GET', '/api/log')).entries;
  eq(log.filter((e) => /has renumbered "INBOX"/.test(e.message)).length, 1, 'the log mentions it once');
  {
    const db = new Database(path.join(dataDir, 'cache.sqlite'), { readonly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'notif%'").all().map((t) => t.name);
    eq(tables.map((t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n), tables.map(() => 0), 'and none of it is announced as new');
    db.close();
  }
  server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: 'Neu' }));
  await sync();
  eq(box('INBOX').messages.filter((m) => m.flags.includes('\\Flagged')).map((m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim()), ['Neu'], 'mail that really is new goes through the filters as ever');
  await call('PUT', '/api/filters', []);
  const fresh = await list();
  await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [await uidOf('Mail 0')], uidv: fresh.uidv[acc.id].INBOX });
  eq(subjects('Trash'), ['Mail 0'], 'and the new list can be worked with');

  console.log('\nundo');
  {
    const l = await list();
    const uid = await uidOf('Mail 1');
    const del = await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uid], uidv: l.uidv[acc.id].INBOX });
    ok(del.validity && del.uidMap[uid], 'a delete says under which numbering the messages lie in the Trash', JSON.stringify(del));
    renumber('Trash');
    ok(RENUMBERED.test(await refused(call('POST', `/api/messages/Trash/move?${q}`, { uids: [del.uidMap[uid]], target: 'INBOX', uidv: del.validity }))), 'a Trash renumbered since then: the undo is refused');
    eq(subjects('Trash'), ['Mail 0', 'Mail 1'], 'instead of bringing back some other mail');
  }

  console.log('\na background task');
  await sync();
  for (let i = 0; i < 250; i++) server.appendMessage('INBOX', ['\\Seen'], old, rawMail({ from: 'viel@b.example', to: USER, subject: `Viel ${String(i).padStart(3, '0')}`, date: old }));
  await call('POST', `/api/sync-now?${q}`); await sync();
  {
    const inbox = box('INBOX').messages.filter((m) => /viel@/.test(String(m.raw)));
    eq(inbox.length, 250, '(250 more messages)');
    afterMove = () => renumber('INBOX');
    const job = await finish((await call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: inbox.map((m) => m.uid) }] })).id);
    eq([job.done, job.failed], [100, 150], 'renumbered in the middle: the rest is left alone');
    ok(RENUMBERED.test(job.errors?.[0]?.message || ''), 'and the task says why', JSON.stringify(job.errors));
    ok(['Neu', 'Mail 2', 'Mail 3', 'Mail 4', 'Mail 5'].every((s) => subjects('INBOX').includes(s)), 'no other mail was hit', subjects('INBOX').filter((s) => !/Viel/.test(s)).join());
    const retry = await finish((await call('POST', `/api/jobs/${job.id}/retry`)).id);
    eq([retry.done, box('INBOX').messages.length], [100, 155], 'trying again does not make the old uids any better');
    const trash = box('Trash').messages.length;
    const back = await finish((await call('POST', `/api/jobs/${job.id}/undo`)).id);
    eq([back.done, box('Trash').messages.length, box('INBOX').messages.length], [100, trash - 100, 255], 'what was deleted can still be taken back');
  }
  {
    await sync();
    const inbox = box('INBOX').messages.filter((m) => /viel@/.test(String(m.raw)));
    const job = await finish((await call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: inbox.slice(0, 120).map((m) => m.uid) }] })).id);
    const trash = subjects('Trash');
    renumber('Trash');
    const back = await finish((await call('POST', `/api/jobs/${job.id}/undo`)).id);
    ok(back.failed === 120 && RENUMBERED.test(back.error || ''), 'a task\'s undo is held to its numbering as well', JSON.stringify([back.done, back.failed, back.error]));
    eq(subjects('Trash'), trash, 'and touches nothing');
  }
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  await imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
