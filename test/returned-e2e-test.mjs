// A snoozed message that has come back stands at the top of the list until it
// is dealt with (server/returned.js) — end to end: a real IMAP server, a real
// Hmelj, and a message three weeks old in a mailbox whose cache only reaches
// back over the newest fifty.
//
//   node test/returned-e2e-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, api, freePort, sleep } from './filter-e2e-harness.mjs';

const USER = 'me@test.local';
const PASS = 'secret';

let pass = 0, fail = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? ' — ' + extra : '')); }
};

const raw = ({ from = 'ana@x.test', subject, date = new Date(), id, refs = '' }) => Buffer.from([
  `From: ${from}`, `To: ${USER}`, `Subject: ${subject}`, `Date: ${date.toUTCString()}`,
  `Message-ID: <${id}@x.test>`, ...(refs ? [`References: <${refs}@x.test>`, `In-Reply-To: <${refs}@x.test>`] : []),
  'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', `Text of ${subject}`, '',
].join('\r\n'));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-returned-'));
let imap, smtp, app;
/** Straight at the mail server, the way another mail client would. */
async function other(folder, fn) {
  const c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  try {
    const lock = await c.getMailboxLock(folder);
    try { return await fn(c); } finally { lock.release(); }
  } finally { try { await c.logout(); } catch {} }
}
const uidIn = (folder, subject) => other(folder, async (c) => {
  for await (const m of c.fetch({ all: true }, { uid: true, envelope: true, flags: true })) {
    if (m.envelope.subject === subject && !m.flags.has('\\Deleted')) return m.uid;
  }
  return null;
});

try {
  imap = await startImap({ user: USER, pass: PASS });
  smtp = await startSmtp();
  const day = 864e5, now = Date.now();
  await other('INBOX', async (c) => {
    await c.append('INBOX', raw({ subject: 'Old contract', id: 'old', date: new Date(now - 21 * day) }), [], new Date(now - 21 * day));
    for (let i = 0; i < 60; i++) {
      const d = new Date(now - (60 - i) * 3600e3);
      await c.append('INBOX', raw({ from: `b${i}@x.test`, subject: `Mail ${i}`, id: `m${i}`, date: d }), ['\\Seen'], d);
    }
  });

  const port = await freePort();
  app = await startHmelj({ dataDir, port });
  let call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  await call('PUT', '/api/settings', { messagesPerPage: 10, syncBackfillLimit: 200, conversationView: false });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER,
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent', trashFolder: 'Trash',
  });
  const q = `account=${acc.id}`;
  const sync = () => call('POST', `/api/sync-now?${q}`);
  const folderList = (page = 1, more = '') => call('GET', `/api/messages/INBOX?${q}&page=${page}${more}`);
  const unified = (page = 1, more = '') => call('GET', `/api/unified/inbox?page=${page}${more}`);
  const top = (r) => r.messages.filter((m) => m.returned?.top);
  /** Every subject of a listing, all pages, in order. */
  const everything = async (list, more = '') => {
    const out = [];
    let page = 1, r;
    do { r = await list(page, more); out.push(...r.messages.map((m) => m.subject)); } while (page++ * r.pageSize < r.total);
    return out;
  };
  const snooze = async (subject, ms = 1200) => {
    const uid = await uidIn('INBOX', subject);
    return (await call('POST', `/api/messages/INBOX/snooze?${q}`, { uids: [uid], wakeAt: Date.now() + ms })).snoozed[0];
  };
  /** Waits until the runner has brought everything back. */
  const awake = async () => {
    for (let i = 0; i < 100; i++) { if (!(await call('GET', '/api/snoozed')).length) return; await sleep(100); }
    throw new Error('the snooze never came back');
  };

  await sync();
  ok((await folderList()).total === 61, 'all 61 messages are listed', String((await folderList()).total));
  // From here on the cache may only hold the newest fifty.
  await call('PUT', '/api/settings', { syncBackfillLimit: 50 });

  console.log('\ncoming back');
  const before = Date.now();
  await snooze('Old contract');
  await awake();
  for (const [name, list] of [['the folder', folderList], ['All inboxes', unified]]) {
    const p1 = await list();
    ok(p1.messages[0].subject === 'Old contract' && p1.messages[0].returned?.top, `it stands first in ${name}, three weeks old or not`, p1.messages[0]?.subject);
    ok(p1.messages[0].returned.since >= before && p1.messages[0].returned.since <= Date.now(), 'with the time it came back');
    ok(p1.returnedTotal === 1 && p1.total === 60 && p1.messages.length === 11, 'above a full page, and not counted among the rest', `${p1.returnedTotal}/${p1.total}/${p1.messages.length}`);
    ok(p1.realTotal == null || p1.realTotal === 60, 'the mailbox size leaves it out likewise', String(p1.realTotal));
    const names = await everything(list);
    ok(names.length === 61 && new Set(names).size === 61, 'no page lists it a second time', `${names.length}/${new Set(names).size}`);
    const p2 = await list(2);
    ok(!top(p2).length && p2.returnedTotal === 1, 'page two is only the list, and knows about it');
  }
  const id = (await folderList()).messages[0].returned.ids[0];

  console.log('\nit stays through everything that is not dealing with it');
  await sync(); await sync();
  const uid = (await folderList()).messages[0].uid;
  await call('GET', `/api/message/INBOX/${uid}?${q}`);
  await call('POST', `/api/messages/INBOX/flags?${q}`, { uids: [uid], add: ['\\Seen'] });
  ok(top(await folderList()).length === 1, 'reading it, and full scans by date');
  await call('PUT', '/api/settings', { unreadFirst: true });
  ok((await folderList()).messages[0].subject === 'Old contract', '"unread first", although it is read now');
  await call('PUT', '/api/settings', { unreadFirst: false, conversationView: true });
  for (const list of [folderList, unified]) {
    const r = await list();
    ok(r.messages[0].subject === 'Old contract' && r.messages[0].returned?.top && (await everything(list)).filter((s) => s === 'Old contract').length === 1, 'conversations');
  }
  await call('PUT', '/api/settings', { conversationView: false });
  ok(!(await folderList(1, '&unread=1')).messages.some((m) => m.subject === 'Old contract'), 'the unread filter applies to it like to any other row');
  const found = (await folderList(1, '&q=contract')).messages[0];
  ok(found?.returned && !found.returned.top, 'a search shows it in its place, marked');

  console.log('\nrestart, and the cache thrown away');
  app.close(); await sleep(300);
  for (const f of fs.readdirSync(dataDir)) if (f.startsWith('cache.sqlite')) fs.rmSync(path.join(dataDir, f));
  app = await startHmelj({ dataDir, port });
  call = api(app.base);
  await call('POST', '/api/login', { username: 'tester', password: 'pw123456' });
  await sync();
  for (let i = 0; i < 30 && !top(await folderList()).length; i++) await sleep(200);
  ok((await folderList()).messages[0].subject === 'Old contract', 'it is there again');
  ok((await folderList()).messages[0].from?.address === 'ana@x.test' && (await folderList()).messages[0].seen, 'with its sender and read as before');

  console.log('\nticking it off');
  await call('POST', '/api/returned/done', { ids: [id] });
  ok(!top(await folderList()).length && !(await folderList()).messages.some((m) => m.subject === 'Old contract'), 'it leaves the top');
  ok((await everything(folderList)).at(-1) === 'Old contract', 'and takes its place by date, at the very end');
  await call('POST', '/api/returned/restore', { ids: [id] });
  ok(top(await folderList()).length === 1, 'Undo puts it back');
  ok((await call('POST', '/api/returned/done', { ids: ['../../etc/passwd'] })).count === 0, 'an id that is none reaches no file');

  console.log('\na star, set in another mail client');
  await other('INBOX', (c) => c.messageFlagsAdd(String(uid), ['\\Flagged'], { uid: true }));
  await sync();
  ok(!top(await folderList()).length, 'ticks it off');
  await call('POST', '/api/returned/restore', { ids: [id] });
  ok(top(await folderList()).length === 1 && top(await folderList()).length === 1, 'Undo of that holds although the star is still there');
  await call('POST', `/api/messages/INBOX/flags?${q}`, { uids: [uid], remove: ['\\Flagged'] });
  await folderList();

  console.log('\nmoved away');
  await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uid] });
  ok(!top(await folderList()).length, 'deleting it takes it off the top');
  const inTrash = await uidIn('Trash', 'Old contract');
  await sleep(300);
  await call('POST', `/api/messages/Trash/move?${q}`, { uids: [inTrash], target: 'INBOX' });
  // The way back: an old message, so only a sync that takes in new uids sees it.
  for (let i = 0; i < 20 && !top(await folderList()).length; i++) await sleep(100);
  ok(top(await folderList()).length === 1, 'undone, it is where it was, under its new uid');
  const uid2 = top(await folderList())[0]?.uid;
  await other('INBOX', (c) => c.messageMove(String(uid2), 'Trash', { uid: true }));
  await sync();
  ok(!top(await folderList()).length, 'and moved by another mail client it is gone from the top as well');

  console.log('\nbrought back by hand');
  const s1 = await snooze('Mail 10', 3600e3);
  await call('POST', `/api/snoozed/${s1.id}/wake`, { undo: true });
  ok(!top(await folderList()).length, 'the Undo of a snooze is not a return');
  await snooze('Mail 10'); await awake();
  const first = top(await folderList())[0];
  ok(first?.subject === 'Mail 10', 'one that ran out is');
  const s2 = await snooze('Mail 10', 3600e3);
  ok(!top(await folderList()).length, 'snoozing it again takes it off the top');
  await call('POST', `/api/snoozed/${s2.id}/wake`, { undo: true });
  ok(top(await folderList())[0]?.returned.since === first.returned.since, 'the Undo of THAT puts it back as it was');
  const s3 = await snooze('Mail 10', 3600e3);
  await call('POST', `/api/snoozed/${s3.id}/wake`, {});
  ok(!top(await folderList()).length, '"bring it back now" does not');

  console.log('\nseveral, and a conversation');
  await snooze('Mail 20'); await awake(); await sleep(20);
  await snooze('Mail 5'); await awake();
  ok(top(await unified()).map((m) => m.subject).join() === 'Mail 5,Mail 20', 'the latest return first');
  await call('PUT', '/api/settings', { conversationView: true });
  await other('INBOX', (c) => c.append('INBOX', raw({ subject: 'Re: Mail 20', id: 're20', refs: 'm20' })));
  await sync();
  const convo = top(await folderList()).find((m) => m.threadCount === 2);
  ok(convo?.subject === 'Re: Mail 20' && convo.returned.ids.length === 1, 'a reply joins the conversation at the top');
  ok(!(await everything(folderList)).slice(2).some((s) => /Mail 20$/.test(s)), 'and neither message is in the list below');

  console.log('\na shared mailbox');
  await call('PATCH', '/api/admin/settings', { allowSignup: true });
  const guest = api(app.base);
  await guest('POST', '/api/signup', { username: 'guest', password: 'pw123456' });
  await call('POST', `/api/accounts/${acc.id}/share`, { username: 'guest' });
  ok(!top(await guest('GET', `/api/messages/INBOX?${q}`)).length, 'the one it is shared with has no such section');
  const guestUid = await uidIn('INBOX', 'Mail 30');
  await guest('POST', `/api/messages/INBOX/snooze?${q}`, { uids: [guestUid], wakeAt: Date.now() + 1200 });
  for (let i = 0; i < 100 && (await guest('GET', '/api/snoozed')).length; i++) await sleep(100);
  ok(top(await guest('GET', '/api/unified/inbox')).map((m) => m.subject).join() === 'Mail 30', 'what they snoozed comes back at the top for them');
  ok(!top(await unified()).some((m) => m.subject === 'Mail 30'), 'and for nobody else');

  console.log('\na mail server that renumbers the folder');
  await call('PUT', '/api/settings', { conversationView: false });
  const long = new Date(now - 30 * day);
  await other('INBOX', (c) => c.append('INBOX', raw({ subject: 'Older lease', id: 'lease', date: long }), [], long));
  await sync();
  await snooze('Older lease'); await awake();
  const wasTop = top(await folderList()).map((m) => m.subject).sort().join();
  ok(/Older lease/.test(wasTop), 'back and at the top', wasTop);
  // The same mail under other uids, so that every old one names another message.
  const box = imap.server.getMailbox('INBOX');
  const uids = box.messages.map((m) => m.uid);
  box.messages.forEach((m, i) => { m.uid = uids[uids.length - 1 - i]; });
  box.messages.sort((x, y) => x.uid - y.uid);
  box.uidvalidity = 7000;
  await sync().catch(() => {}); await sync();
  let nowTop = '';
  for (let i = 0; i < 60 && nowTop !== wasTop; i++) { nowTop = top(await folderList()).map((m) => m.subject).sort().join(); await sleep(100); }
  ok(nowTop === wasTop, 'the same messages stand there, not whatever has their old numbers', `${nowTop} / ${wasTop}`);

  console.log(`\n${pass} passed, ${fail} failed`);
} finally {
  app?.close?.();
  await imap?.close?.();
  await smtp?.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
