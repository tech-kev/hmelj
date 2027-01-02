// "Undo" brings back everything, and it stays back.
//
// What was reported: the filters run over all inboxes, one task per account, then
// "Undo" — and part of the mail stayed in the Archive. Two reasons, both here:
//   1. every task had a toast of its own, and the last one covered the Undo of
//      the others (public/js/tasks.js#offerUndo);
//   2. a message put back got a new uid, so the next sync took it for new mail
//      and a filter filed it away again (server/filters.js#noteFiled).
//
//   node test/undo-complete-test.mjs [other/server]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { startImap, startSmtp, startHmelj, imapClient, api, rawMail, freePort, sleep, REPO } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

/* ---------- one Undo for tasks that belong together ---------- */

function screen() {
  const undone = [], timers = new Map();
  let shown = null, seq = 0;
  const ctx = vm.createContext({
    console, I18n: { t: (s) => s, lang: () => 'en' }, localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; }, clearTimeout: (id) => timers.delete(id), setInterval: () => 0, clearInterval() {},
    folderCache: new Map(), folderPathLabel: (f) => f.path, inArchiveText: (n) => `${n} already`, state: { accounts: [] }, iconHtml: () => '',
    document: { createElement: () => ({ set textContent(v) { this.innerHTML = v; } }), getElementById: () => null, hidden: false },
    Analytics: {}, toast: (text, ms, onTap, label) => { shown = { text, onTap, label }; },
    API: { jobUndo: async (id) => { if (id === 'broken') throw new Error('no'); undone.push(id); return { id: `undo-${id}`, type: 'mail', status: 'queued', params: { op: 'move', undo: true } }; } },
  });
  vm.runInContext(fs.readFileSync(path.join(REPO, 'public/js/tasks.js'), 'utf8') + '\nthis.T = Tasks;', ctx);
  const end = (id, over = {}) => {
    const job = { id, type: 'filters', accountId: id, params: { folder: 'INBOX' }, total: 5, done: 5, failed: 0, moved: 0, matched: 0, undoable: 0, ...over };
    ctx.T.onEvent({ ...job, status: 'running', undoable: 0 });
    ctx.T.onEvent({ ...job, status: 'done' });
  };
  return { end, undone, shown: () => shown, tap: async () => { const s = shown; shown = null; await s.onTap(); }, later: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } } };
}
const moved = (n) => ({ moved: n, matched: n, undoable: n });

console.log('one Undo for all the accounts');
{
  const s = screen();
  s.end('g2'); s.end('own', moved(4)); s.end('gmail', moved(3));
  eq(s.shown().text, '2 tasks done · 7 messages', 'the toast speaks for both tasks that moved something');
  await s.tap();
  eq(s.undone, ['own', 'gmail'], 'and its Undo takes back both');
}
{
  const s = screen();
  s.end('own', moved(4)); s.end('g2');
  eq(s.shown().label, 'Undo', 'a task that found nothing does not take the Undo off the screen');
  await s.tap();
  eq(s.undone, ['own'], 'which takes back the one that did');
}
{
  const s = screen();
  s.end('broken', moved(1)); s.end('own', moved(4));
  await s.tap();
  eq(s.undone, ['own'], 'one that cannot be put back does not keep the others');
}
{
  const s = screen();
  s.end('a', moved(1)); await s.tap();
  s.end('b', moved(2));
  s.end('undo-a', { type: 'mail', params: { op: 'move', undo: true }, undoable: 1 });
  await s.tap();
  eq(s.undone, ['a', 'b'], 'what has just been put back is not moved out again by the next Undo');
}
{
  const s = screen();
  s.end('a', moved(1)); s.later(); s.end('b', moved(2));
  ok(/^Run filters/.test(s.shown().text), 'much later it is a task of its own again', s.shown().text);
  await s.tap();
  eq(s.undone, ['b'], 'with an Undo of its own');
}

/* ---------- and the filters leave it there ---------- */

const USER = 'me@test.local', PASS = 'secret';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-undo-'));
let imap, smtp, app, c;
try {
  imap = await startImap({ user: USER, pass: PASS });
  smtp = await startSmtp();
  c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  for (const f of ['Archiv', 'Shop']) await c.mailboxCreate(f);
  app = await startHmelj({ dataDir, port: await freePort(), serverDir: process.argv[2] || null });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archiv',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
  });
  const q = `account=${acc.id}`;
  const sync = () => call('POST', `/api/sync-now?${q}`);
  const box = (f) => imap.server.getMailbox(f).messages;
  const names = (f) => box(f).map((m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim()).sort();
  const uidOf = (f, subject) => box(f).find((m) => String(m.raw).includes(`Subject: ${subject}`)).uid;
  const arrive = async (subject) => { await c.append('INBOX', rawMail({ from: 'a@x.test', to: USER, subject })); await sync(); await sync(); };
  const finish = async ({ id }) => { for (let i = 0; i < 600; i++) { const j = await call('GET', `/api/jobs/${id}`); if (!['queued', 'running'].includes(j.status)) return j; await sleep(50); } throw new Error('job did not finish'); };
  const settle = async () => { await sync(); await sleep(300); await sync(); };
  /** A filter made only after the mail had arrived: it has never seen it. */
  let n = 0;
  const filter = (value) => call('PUT', '/api/filters', [{ id: `f${++n}`, name: 'f', enabled: true, match: 'all', accountId: acc.id, rules: [{ field: 'subject', op: 'contains', value }], actions: [{ type: 'move', value: 'Shop' }] }]);

  await arrive('Anfang');
  console.log('\nback from a run of the filters');
  await arrive('Code eins');
  await filter('Code');
  const run = await finish(await call('POST', `/api/filters/run?${q}`, { folder: 'INBOX', all: true }));
  eq([run.moved, names('Shop')], [1, ['Code eins']], 'the filter files the message');
  const undo = await finish(await call('POST', `/api/jobs/${run.id}/undo`));
  await settle();
  eq([undo.status, names('INBOX'), names('Shop')], ['done', ['Anfang', 'Code eins'], []], 'after the Undo it stays in the inbox');

  console.log('\nback from a delete, a move and the Archive');
  await call('PUT', '/api/filters', []);
  await arrive('Code zwei');
  await filter('Code');
  const del = await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uidOf('INBOX', 'Code zwei')] });
  await call('POST', `/api/messages/${encodeURIComponent(del.destination)}/move?${q}`, { uids: Object.values(del.uidMap), target: 'INBOX', undo: true });
  await settle();
  eq([names('INBOX'), names('Shop')], [['Anfang', 'Code eins', 'Code zwei'], []], 'a deleted message');
  await call('PUT', '/api/filters', []);
  await arrive('Code drei');
  const filed = await call('POST', `/api/messages/INBOX/refile?${q}`, { uids: [uidOf('INBOX', 'Code drei')], box: 'archive' });
  await filter('Code');
  await call('POST', `/api/messages/${filed.moves[0].target}/refile?${q}`, { uids: Object.values(filed.moves[0].uidMap), box: 'archive', revert: true, undo: true });
  await settle();
  eq([names('INBOX'), names('Shop')], [['Anfang', 'Code drei', 'Code eins', 'Code zwei'], []], 'an archived one');

  console.log('\nnew mail is filtered as before');
  await arrive('Code neu');
  eq(names('Shop'), ['Code neu'], 'the filter takes what really arrives');
} catch (e) { fail++; console.log('  ✗ ' + e.stack); } finally {
  try { await c?.logout(); } catch { /* already gone */ }
  app?.close(); await imap?.close(); await smtp?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
