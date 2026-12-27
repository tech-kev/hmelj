// Mass operations as background jobs, end to end: a real Hmelj, a mock mailbox
// with sixty newsletters and a slow unsubscribe server.
//
//   node test/bulk-jobs-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMail } from './mock-mail-server.js';
import { startHmelj, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { seedNewsletters, startUnsubscribeMock, unsubscribeMockEnv } from './mock-newsletters.mjs';

const T0 = Date.now(); if (process.env.TIMING) { const l = console.log; console.log = (...a) => l(((Date.now() - T0) / 1000).toFixed(1), ...a); }
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const EMAIL = 'alex@privat.example', PASS = 'mock-only';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-bulk-'));
const web = await startUnsubscribeMock({ delayMs: 60 });
const mailedTo = [];
const mail = await startMockMail({
  imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', mailbox: 'verein',
  users: { [EMAIL]: { password: PASS } }, insecureSmtp: true, smtpLog: (msg, to) => mailedTo.push(to),
});
const senders = seedNewsletters(mail.imap, { count: 60, per: 4 });
const bySender = (n) => senders[n - 1];
const inbox = () => mail.imap.getMailbox('INBOX').messages;
const unread = () => inbox().filter((m) => !m.flags.includes('\\Seen'));
const trash = () => mail.imap.getMailbox('Trash').messages;
// One newsletter had already been thrown away by hand.
{ const i = inbox().findIndex((m) => String(m.raw).includes(`<${bySender(10).address}>`)); mail.imap.appendMessage('Trash', ['\\Seen'], new Date(), inbox()[i].raw); inbox().splice(i, 1); }
const from = (list, s) => list.filter((m) => String(m.raw).includes(`<${s.address}>`)).length;

const port = await freePort();
const boot = () => startHmelj({ dataDir, port, extraEnv: { ...unsubscribeMockEnv(web.port), UNSUBSCRIBE_MAIL_GAP_MS: '20' } });
let app = await boot();
const call = api(app.base), other = api(app.base);
const finish = async (id, who = call, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const j = await who('GET', `/api/jobs/${id}`);
    if (!['queued', 'running'].includes(j.status)) return j;
    await sleep(60);
  }
  throw new Error(`job ${id} did not finish`);
};
const refused = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Privat', email: EMAIL, senderName: 'Alex',
    imap: { host: '127.0.0.1', port: mail.imap.server.address().port, secure: false, user: EMAIL, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: mail.smtp.server.address().port, secure: false, user: EMAIL, pass: PASS },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive',
  });
  const q = `account=${acc.id}`;
  await call('POST', `/api/sync-now?${q}`);
  await call('POST', `/api/sync-now?${q}`);
  await call('POST', `/api/analytics/scan?${q}`, { full: true });
  while ((await call('GET', `/api/analytics/scan-status?${q}`)).running) await sleep(100);
  const subs = () => call('GET', `/api/analytics/subscriptions?${q}`);

  console.log('what the confirmation is told');
  eq((await subs()).rows.filter((r) => r.address.startsWith('post@news-')).length, 60, 'all sixty newsletters are listed');
  const methods = (await call('POST', `/api/analytics/subscriptions/methods?${q}`)).methods;
  eq([methods[bySender(1).address], methods[bySender(4).address], methods[bySender(5).address]], ['post', 'mail', 'open'], 'how each can be left comes from its headers');
  const all = senders.map((s) => s.address);
  const plan = await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: all, dryRun: true });
  eq([plan.senders, plan.kinds.post, plan.kinds.mail, plan.kinds.open], [60, 36, 12, 12], 'counts per way of leaving');
  eq(plan.messages.left + plan.messages.other, 240, 'and how much mail that is');
  eq(web.hits.length, 0, 'asking sends nothing');

  console.log('\nleaving sixty newsletters and deleting their mail');
  const t0 = Date.now();
  const job = await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: all, deleteMode: 'success' });
  ok(Date.now() - t0 < 2000, 'the request answers at once', `${Date.now() - t0}ms`);
  await sleep(250);
  const mid = await call('GET', `/api/jobs/${job.id}`);
  eq(mid.status, 'running', 'the work goes on by itself');
  ok(Object.keys((await subs()).pending).length > 0, 'the page can say which senders are still being worked on');
  const res = await finish(job.id);
  eq(res.counts, { ok: 46, website: 12, failed: 2 }, 'result per sender: left, website needed, failed');
  const of = (n) => res.senders.find((s) => s.address === bySender(n).address);
  eq([of(1).status, of(1).method], ['ok', 'post'], 'one-click POST');
  eq([of(4).status, of(4).method], ['ok', 'mail'], 'unsubscribe mail');
  eq([of(5).status, of(5).url], ['website', bySender(5).url], 'website only: the address to open is handed over');
  ok(of(8).status === 'failed' && /500/.test(of(8).error) && of(8).url === bySender(8).url, 'a server error is a failure, with the reason', JSON.stringify(of(8)));
  ok(of(13).status === 'failed' && /does not open/.test(of(13).error), 'a redirect into the own network is refused', JSON.stringify(of(13)));
  eq(of(16).status, 'ok', 'an ordinary redirect is followed');
  const posted = web.hits.filter((h) => h.host === bySender(1).host);
  eq([posted.length, posted[0].method, posted[0].body], [1, 'POST', 'List-Unsubscribe=One-Click'], 'exactly one POST, with the body RFC 8058 asks for');
  ok(!web.hits.some((h) => h.host === bySender(5).host), 'a website-only address is never fetched');
  ok(web.stats.parallel > 1 && web.stats.parallel <= 6, 'several at once, but not all', String(web.stats.parallel));
  eq(mailedTo.filter((t) => /^leave@news-/.test(t)).length, 12, 'one mail per mailto sender');
  eq([from(inbox(), bySender(1)), from(inbox(), bySender(4))], [0, 0], 'mail of senders that were left is gone from the Inbox');
  eq([from(trash(), bySender(1)), from(trash(), bySender(4))], [4, 4], 'it is in the Trash');
  eq([from(inbox(), bySender(5)), from(inbox(), bySender(8))], [4, 4], 'mail of the others stayed: nobody ticked "delete anyway"');
  eq(res.deleted, 46 * 4, 'and the job counts it');
  const after = await subs();
  ok(!after.rows.some((r) => r.address === bySender(1).address), 'deleted senders leave the list');
  eq(after.rows.find((r) => r.address === bySender(5).address)?.unsubscribedAt, null, 'website senders do not claim to be left');

  console.log('\nopening the website, and trying the failed ones again');
  await call('POST', `/api/jobs/${job.id}/opened`, { address: bySender(5).address });
  const opened = (await subs()).rows.find((r) => r.address === bySender(5).address);
  ok(opened.unsubscribedAt && opened.unsubscribedBy === 'open', 'the row remembers that the page was opened');
  const before8 = web.hits.filter((h) => h.host === bySender(8).host).length;
  await call('POST', `/api/jobs/${job.id}/retry`);
  const second = await finish(job.id);
  eq(web.hits.filter((h) => h.host === bySender(8).host).length - before8, 1, 'a retry asks the failed sender again');
  eq(web.hits.filter((h) => h.host === bySender(1).host).length, 1, 'but nobody who was already left');
  eq(second.counts, res.counts, 'and keeps the other results');

  console.log('\nputting the mail back');
  const undo = await finish((await call('POST', `/api/jobs/${job.id}/undo`)).id);
  eq(undo.status, 'done', 'undo is a job of its own');
  eq(from(inbox(), bySender(1)), 4, 'the mail is back where it was');
  eq(from(unread(), bySender(1)), 1, 'and the one that was unread is unread again');
  eq((await subs()).rows.find((r) => r.address === bySender(1).address)?.messages, 4, 'its sender is on the Subscriptions page again, without a scan');
  ok(/Nothing left/.test(await refused(call('POST', `/api/jobs/${job.id}/undo`))), 'it cannot be undone twice');
  await call('POST', `/api/analytics/scan?${q}`, {});
  while ((await call('GET', `/api/analytics/scan-status?${q}`)).running) await sleep(100);
  const again = await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: [bySender(1).address, bySender(2).address], dryRun: true });
  eq(again.kinds.already, 2, 'a sender that was left counts as left');
  const kept = (await subs()).rows.find((r) => r.address === bySender(1).address);
  ok(kept.unsubscribedAt && kept.unsubscribedBy === 'post', 'and the list says since when');

  console.log('\n"delete anyway" does what it says');
  const anyway = await finish((await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: [bySender(10).address, bySender(8).address, bySender(2).address], deleteMode: 'always' })).id);
  eq(anyway.counts, { already: 1, failed: 1, website: 1 }, 'one of each');
  eq([10, 8, 2].map((n) => from(inbox(), bySender(n))), [0, 0, 0], 'all of their mail is gone');
  eq(from(trash(), bySender(10)), 4, 'what was in the Trash already is still there, not deleted for good');
  eq(anyway.senders.find((s) => s.address === bySender(10).address).url, bySender(10).url, 'the website is still offered, although the mail that named it is deleted');

  console.log('\nleaving and archiving');
  const archived = () => mail.imap.getMailbox('Archive').messages;
  const three = [3, 5].map((n) => bySender(n).address), trashBefore = trash().length;
  const filing = await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: three, archive: true, dryRun: true });
  eq([filing.messages.left, filing.messages.other], [4, 4], 'the question names the mail of both');
  const filed = await finish((await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: three, deleteMode: 'success', archive: true })).id);
  eq([filed.archived, filed.deleted, filed.undoable], [4, 0, 4], 'the mail of the one that was left is archived');
  eq([3, 5].map((n) => [from(inbox(), bySender(n)), from(archived(), bySender(n))]), [[0, 4], [4, 0]], 'the other one keeps its mail in the Inbox');
  eq(trash().length, trashBefore, 'and nothing went to the Trash');
  eq((await call('POST', `/api/analytics/unsubscribe?${q}`, { addresses: three, archive: true, dryRun: true })).messages.left, 0, 'what is archived is not counted again');
  await finish((await call('POST', `/api/jobs/${filed.id}/undo`)).id);
  eq([from(inbox(), bySender(3)), from(archived(), bySender(3))], [4, 0], 'and it can be undone');

  console.log('\na mass delete from the message list');
  const page = await call('GET', `/api/messages/INBOX?${q}&pageSize=500`);
  const uids = page.messages.flatMap((m) => m.threadUids || [m.uid]);
  ok(uids.length > 150, 'enough mail for several steps', String(uids.length));
  const keep = uids.slice(0, 5), gone = uids.slice(5);
  const unreadBefore = unread().length;
  const del = await call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: gone }] });
  const now = await call('GET', `/api/messages/INBOX?${q}&pageSize=500`);
  ok(now.messages.every((m) => keep.includes(m.uid)), 'the list is without them from the first moment', String(now.messages.length));
  const done = await finish(del.id);
  eq([done.status, done.done, done.undoable], ['done', gone.length, gone.length], 'all deleted, all of it can be undone');
  eq(inbox().length, keep.length, 'on the server too');

  console.log('\nread and unread');
  const flags = await finish((await call('POST', `/api/jobs?${q}`, { op: 'flags', add: ['\\Seen'], groups: [{ folder: 'INBOX', uids: keep }] })).id);
  eq([flags.status, inbox().every((m) => m.flags.includes('\\Seen'))], ['done', true], 'marked read');

  console.log('\nthe server is killed in the middle');
  const back = await call('POST', `/api/jobs/${del.id}/undo`);
  for (let i = 0; i < 400 && !(await call('GET', `/api/jobs/${back.id}`)).done; i++) await sleep(5);
  app.close();
  app = await boot();
  const resumed = await finish(back.id);
  eq([resumed.status, resumed.done], ['done', gone.length], 'the job goes on after the restart');
  ok(unread().length >= unreadBefore - keep.length && unreadBefore > keep.length, 'and unread mail came back unread', `${unread().length} of ${unreadBefore}`);
  eq(inbox().length, uids.length, 'and nothing is missing or there twice');

  console.log('\nemptying the Trash');
  const n = trash().length;
  const empty = await call('POST', `/api/folders/Trash/empty?${q}`, { background: true });
  eq((await call('GET', `/api/messages/Trash?${q}`)).messages.length, 0, 'it looks empty at once');
  const emptied = await finish(empty.id);
  eq([emptied.done, trash().length], [n, 0], 'and is, a little later');

  console.log('\narchiving by sender');
  const arch = await call('POST', `/api/analytics/scan?${q}`, { full: true }).then(async () => {
    while ((await call('GET', `/api/analytics/scan-status?${q}`)).running) await sleep(100);
    return call('POST', `/api/analytics/archive?${q}`, { filter: { fromAny: [bySender(20).address] } });
  });
  await finish(arch.id);
  eq([from(inbox(), bySender(20)), from(mail.imap.getMailbox('Archive').messages, bySender(20))], [0, 4], 'moved into the Archive');
  const standing = async (n) => { const r = (await subs()).rows.find((x) => x.address === bySender(n).address); return r && [r.messages, r.open, r.archived]; };
  const rescan = async (full) => { await call('POST', `/api/analytics/scan?${q}`, { full }); while ((await call('GET', `/api/analytics/scan-status?${q}`)).running) await sleep(100); };
  eq(await standing(20), [4, 0, 4], 'its sender has nothing open any more, but still counts four messages');
  eq(await standing(21), [4, 4, 0], 'the next one is untouched');
  await rescan(false);
  eq(await standing(20), [4, 0, 4], 'a scan of what is new does not bring it back');
  await rescan(true);
  eq(await standing(20), [4, 0, 4], 'nor does a full one');
  const many = [21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40].map((i) => bySender(i).address);
  const big = await call('POST', `/api/analytics/archive?${q}`, { filter: { fromAny: many } });
  const small = await call('POST', `/api/analytics/delete?${q}`, { filter: { fromAny: [bySender(41).address] }, background: true });
  const busy = (await subs()).pending;
  eq([busy[bySender(21).address], busy[bySender(41).address]], ['archive', 'delete'], 'meanwhile the page is told who is being archived and who deleted');
  await finish(big.id); await finish(small.id);
  eq((await subs()).pending, {}, 'and afterwards that nobody is');

  console.log('\nwhat a request may not do');
  for (const [body, why] of [
    [{ op: 'expunge', groups: [{ folder: 'INBOX', uids: [1] }] }, 'permanent deletion of single messages'],
    [{ op: 'delete', groups: [] }, 'nothing at all'],
    [{ op: 'flags', add: ['\\Deleted'], groups: [{ folder: 'INBOX', uids: [1] }] }, 'other flags'],
    [{ op: 'move', target: 'INBOX', groups: [{ folder: 'INBOX', uids: [1] }] }, 'a move onto itself'],
  ]) ok(/-> 400/.test(await refused(call('POST', `/api/jobs?${q}`, body))), `refused: ${why}`);

  console.log('\nsomebody else');
  await other('POST', '/api/signup', { username: 'fremd', password: 'fremd-passwort' });
  eq((await other('GET', '/api/jobs')).jobs, [], 'sees no jobs');
  eq((await other('GET', `/api/jobs?${q}`)).jobs, [], 'not even by naming the account');
  for (const [m, p] of [['GET', ''], ['POST', '/cancel'], ['POST', '/retry'], ['POST', '/undo'], ['DELETE', '']]) {
    ok(/-> 404/.test(await refused(other(m, `/api/jobs/${job.id}${p}`))), `${m} …${p || '/'} on a stranger's job is a 404`);
  }
  ok(/-> 4\d\d|not found/i.test(await refused(other('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids: [1] }] }))), 'cannot start one on a stranger\'s mailbox');
  await call('POST', `/api/accounts/${acc.id}/share`, { username: 'fremd' });
  await sleep(50);
  eq((await other('GET', `/api/jobs?${q}`)).jobs, [], 'with the mailbox shared, its owner\'s jobs stay the owner\'s');
  const uid = (await other('GET', `/api/messages/INBOX?${q}`)).messages[0].uid;
  const theirs = await other('POST', `/api/jobs?${q}`, { op: 'flags', remove: ['\\Seen'], groups: [{ folder: 'INBOX', uids: [uid] }] });
  eq((await finish(theirs.id, other)).status, 'done', 'but they can run their own on it');
  ok(!(await call('GET', '/api/jobs')).jobs.some((j) => j.id === theirs.id), 'which the owner does not see');
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  await web.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
