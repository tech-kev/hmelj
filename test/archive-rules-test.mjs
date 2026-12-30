// Filters that run on archiving (server/archiveRules.js): which folder each
// message goes to, and that every way of archiving asks them — the button, a
// bulk task, "Archive before…", the mailbox analysis — with an undo that leads
// back. Against a real Hmelj and a mock IMAP server.
//
//   node test/archive-rules-test.mjs
import fs from 'node:fs';
import { startMockEws } from './mock-ews-server.js';
import { startImap, startHmelj, freePort, rawMail, imapClient, sleep } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

const dataDir = fs.mkdtempSync('/tmp/hmelj-archrules-');
process.env.DATA_DIR = process.env.CACHE_DIR = `${dataDir}/unit`;
fs.mkdirSync(process.env.DATA_DIR);
const { groupByTarget, archiveFilters } = await import('../server/archiveRules.js');

const rule = (field, value, op = 'contains') => ({ field, op, value });
const F = (id, rules, actions, over = {}) => ({ id, name: id, enabled: true, when: 'archive', match: 'all', accountId: 'A', rules, actions, ...over });
const to = (value) => ({ type: 'move', value });

console.log('which filters, in which order');
{
  const list = [F('own', [], []), F('late', [], [], { accountId: null }), F('off', [], [], { enabled: false }), F('other', [], [], { accountId: 'B' }),
    F('arrival', [], [], { when: 'arrival' }), F('old', [], [], { when: undefined })];
  eq(archiveFilters(list, 'A').map((f) => f.id), ['late', 'own'], '"All accounts" first, then the account\'s own; nothing for new mail, switched off or of another account');
}

console.log('\nwhere each message goes');
{
  const msg = (uid, subject, address = 'x@firma.example') => ({ uid, subject, from: { name: '', address }, to: [], size: 1000, date: new Date().toISOString() });
  const mails = [msg(1, 'Rechnung 1'), msg(2, 'Hallo'), msg(3, 'Rechnung 2'), msg(4, 'Verein', 'info@verein.example')];
  let read = 0;
  const go = async (filters, over = {}) => (await groupByTarget([1, 2, 3, 4], mails, filters, { folder: 'INBOX', home: 'Archive', textOf: () => { read++; return 'Kundennummer 7'; }, ...over }))
    .map((g) => `${g.target}:${g.uids}${g.add.length ? `+${g.add}` : ''}${g.remove.length ? `-${g.remove}` : ''}`);
  const bills = F('bills', [rule('subject', 'Rechnung')], [to('Archive/Bills')]);
  eq(await go([]), ['Archive:1,2,3,4'], 'no filter: the Archive');
  eq(await go([bills, F('club', [rule('from', 'verein.example')], [to('Archive/Club')])]), ['Archive/Bills:1,3', 'Archive:2', 'Archive/Club:4'], 'one group per folder');
  eq(await go([F('first', [rule('subject', '1')], [to('Archive/One')]), bills]), ['Archive/One:1', 'Archive:2,4', 'Archive/Bills:3'], 'the first filter that moves decides');
  eq(await go([F('read', [rule('subject', 'Rechnung')], [{ type: 'markRead' }, { type: 'star' }]), bills]), ['Archive/Bills:1,3+\\Flagged,\\Seen', 'Archive:2,4'], 'one that only marks lets the next one choose the folder');
  eq(await go([F('bad', [rule('subject', 'Rechnung')], [{ type: 'delete' }, { type: 'redirect', value: 'x@y.example' }, { type: 'copy', value: 'Z' }, { type: 'reply', value: 'hi' }])]), ['Archive:1,2,3,4'], 'deleting, forwarding, copying and answering are passed over');
  eq(await go([F('self', [rule('subject', 'Rechnung')], [to('INBOX')])]), ['Archive:1,2,3,4'], 'a filter into the folder the message is in does not keep it there');
  const gone = [];
  eq(await go([bills], { exists: () => false, onMissing: (f, p) => gone.push(p) }), ['Archive:1,2,3,4'], 'a folder that is gone: the Archive');
  eq(new Set(gone).size, 1, 'and somebody is told');
  eq((await groupByTarget([1, 99], mails, [F('all', [], [to('Archive/All')], { match: 'always' })], { folder: 'INBOX', home: 'Archive' })).map((g) => `${g.target}:${g.uids}`), ['Archive/All:1', 'Archive:99'], 'a message nothing is known about goes to the Archive');
  eq(read, 0, 'none of that needed the text of a message');
  eq(await go([F('text', [rule('subject', 'Rechnung'), rule('content', 'kundennummer')], [to('Archive/Bills')])]), ['Archive/Bills:1,3', 'Archive:2,4'], 'a rule about the text');
  eq(read, 2, 'reads only the messages the other rules leave open');
  eq(await go([F('text', [rule('subject', 'Rechnung'), rule('content', 'kundennummer')], [to('Archive/Bills')], { match: 'any' })], { textOf: () => null }), ['Archive/Bills:1,3', 'Archive:2,4'], 'a text that cannot be read matches nothing');
}

console.log('\nwhat they look at, on Exchange');
{
  const [session, accounts, ews] = [await import('../server/session.js'), await import('../server/accounts.js'), await import('../server/ewsClient.js')];
  const mock = await startMockEws();
  const who = { id: 'u1', username: 'unit' };
  const { id } = session.runAsUser(who, () => accounts.saveAccount({ type: 'ews', label: 'Exchange', email: 'chef@firma.example', ews: { url: mock.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } }));
  const [listed, asked] = await session.runAsAccount(who, id, async () => {
    const { messages } = await ews.listMessages('INBOX', { pageSize: 3 });
    return [messages, await ews.getEnvelopes('INBOX', messages.map((m) => m.uid))];
  });
  const said = (l) => l.map((m) => [m.uid, m.subject, m.from.address, m.size > 0, m.seen]).sort();
  eq(said(asked), said(listed), 'given messages read the same as in the list');
  await mock.close();
}

const user = 'me@test.local', pw = 'pw';
const imap = await startImap({ user, pass: pw });
const app = await startHmelj({ dataDir, port: await freePort() });
const client = await imapClient({ port: imap.port, user, pass: pw });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  for (const f of ['Archive', 'Archive.Bills', 'Archive.Club', 'Archive.Doomed', 'Work']) await client.mailboxCreate(f);
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const added = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Me', email: user, senderName: 'Me', sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archive',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user, pass: pw, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user, pass: pw },
  });
  const id = added.body.id;
  const q = `account=${id}`;
  const put = (subject, { from = 'x@firma.example', body, date = new Date(), flags = [] } = {}) => imap.server.appendMessage('INBOX', flags, date, rawMail({ from, to: user, subject, body, date }));
  const sync = () => call('POST', `/api/sync-now?${q}`);
  const box = (name) => imap.server.getMailbox(name).messages;
  const subjects = (name) => box(name).map((m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim()).sort();
  const uidOf = (name, subject) => box(name).find((m) => String(m.raw).includes(`Subject: ${subject}\r\n`))?.uid;
  const refile = (folder, uids, revert = false) => call('POST', `/api/messages/${encodeURIComponent(folder)}/refile?${q}`, { uids, box: 'archive', revert });
  const mine = (fid, rules, actions, over = {}) => F(fid, rules, actions, { accountId: id, ...over });
  const save = (list) => call('PUT', '/api/filters', list);
  const log = async () => (await call('GET', '/api/log')).body.entries || [];
  await sync();

  console.log('\nsaving');
  const bills = mine('bills', [rule('subject', 'Rechnung')], [to('Archive.Bills'), { type: 'markRead' }, { type: 'star' }]);
  const club = mine('club', [rule('from', 'verein.example')], [to('Archive.Club')]);
  for (const type of ['delete', 'redirect', 'reply', 'copy']) eq((await save([mine('x', [rule('subject', 'a')], [{ type, value: 'x@y.example' }])])).status, 400, `on archiving, "${type}" is refused`);
  eq((await save([mine('x', [], [], { when: 'sometime' })])).status, 400, 'and so is an unknown moment');
  eq((await save([bills, club, mine('new', [rule('subject', 'Werbung')], [to('Work')], { when: 'arrival' })])).status, 200, 'an ordinary one is kept');
  eq((await call('GET', '/api/filters')).body[0].when, 'archive', 'with its moment');

  console.log('\nonly at its moment');
  for (const s of ['Rechnung A', 'Hallo', 'Werbung A']) put(s);
  put('Fest', { from: 'info@verein.example' });
  await sync();
  eq([subjects('INBOX'), subjects('Work')], [['Fest', 'Hallo', 'Rechnung A'], ['Werbung A']], 'new mail: the filter for arrival runs, the ones for archiving do not');
  eq((await call('POST', `/api/filters/run?${q}`, { folder: 'INBOX' })).body.matched, 0, 'nor on "run all of them", which opening the Inbox can do');
  put('Werbung B'); // the filter for arrival has not seen this one

  console.log('\narchiving by hand');
  const uids = ['Rechnung A', 'Hallo', 'Fest', 'Werbung B'].map((s) => uidOf('INBOX', s));
  const done = await refile('INBOX', uids);
  eq(done.body.moves.map((m) => `${m.target}:${m.uids.length}`), ['Archive.Bills:1', 'Archive:2', 'Archive.Club:1'], 'one move per folder, and the answer names them');
  eq([subjects('INBOX'), subjects('Archive.Bills'), subjects('Archive.Club'), subjects('Archive')], [[], ['Rechnung A'], ['Fest'], ['Hallo', 'Werbung B']], 'each message is in its place, and the filter for arrival left the last one alone');
  ok(['\\Seen', '\\Flagged'].every((f) => box('Archive.Bills')[0].flags.includes(f)), 'read and starred, as the filter says', box('Archive.Bills')[0].flags);
  const landed = done.body.moves[0];
  eq(landed.restore, [{ uids: [uids[0]], add: [], remove: ['\\Flagged'] }, { uids: [uids[0]], add: [], remove: ['\\Seen'] }], 'what an undo takes back is said');
  eq((await call('GET', `/api/messages/Archive.Bills?${q}`)).body.messages.map((m) => m.subject), ['Rechnung A'], 'the list of that folder shows it at once');
  eq((await refile('Archive.Bills', [landed.uidMap[uids[0]]])).status, 400, 'what is in a folder of the Archive is archived already');

  console.log('\nand back');
  await refile('Archive.Bills', [landed.uidMap[uids[0]]], true);
  eq([subjects('INBOX'), subjects('Archive.Bills')], [['Rechnung A'], []], 'out of the folder inside the Archive to where it was');
  await call('POST', `/api/messages/INBOX/move?${q}`, { uids: [uidOf('INBOX', 'Rechnung A')], target: 'Work' });
  const again = await refile('Work', [uidOf('Work', 'Rechnung A')]);
  await refile('Archive.Bills', Object.values(again.body.moves[0].uidMap), true);
  ok(subjects('Work').includes('Rechnung A'), 'from another folder: back to that one', subjects('Work'));

  console.log('\nmoved by hand');
  await call('POST', `/api/messages/Work/move?${q}`, { uids: [uidOf('Work', 'Rechnung A')], target: 'INBOX' });
  await call('POST', `/api/messages/INBOX/move?${q}`, { uids: [uidOf('INBOX', 'Rechnung A')], target: 'Archive' });
  ok(subjects('Archive').includes('Rechnung A'), 'an ordinary move goes where it was told', subjects('Archive'));

  console.log('\nwhen something is wrong');
  await save([mine('doomed', [rule('subject', 'Weg')], [to('Archive.Doomed')]), mine('never', [rule('subject', 'Nie')], [to('Archive.Never')])]);
  put('Weg 1'); put('Nie 1'); await sync();
  await client.mailboxDelete('Archive.Doomed'); // behind Hmelj's back
  const fell = await refile('INBOX', [uidOf('INBOX', 'Weg 1'), uidOf('INBOX', 'Nie 1')]);
  eq([fell.status, subjects('INBOX')], [200, []], 'a folder that is gone does not keep the message in the Inbox');
  ok(['Weg 1', 'Nie 1'].every((s) => subjects('Archive').includes(s)), 'it is in the Archive', subjects('Archive'));
  eq((await log()).filter((e) => /could not archive into/.test(e.message)).map((e) => /"([^"]*)"$/.exec(e.message)[1]).sort(), ['Archive.Doomed', 'Archive.Never'], 'and the log says which folder it was');
  await refile('Archive', Object.values(fell.body.moves[0].uidMap), true);

  console.log('\nmany at once');
  await save([bills, club]);
  const before = subjects('Archive').length;
  for (let i = 0; i < 110; i++) put(i % 2 ? `Rechnung ${i}` : `Notiz ${i}`);
  await sync();
  const all = box('INBOX').filter((m) => /Subject: (Rechnung|Notiz) \d/.test(String(m.raw))).map((m) => m.uid);
  const finish = async (job) => { for (let i = 0; i < 400; i++) { const j = (await call('GET', `/api/jobs/${job.id}`)).body; if (!['queued', 'running'].includes(j.status)) return j; await sleep(50); } throw new Error('job did not finish'); };
  const started = await call('POST', `/api/jobs?${q}`, { op: 'move', box: 'archive', target: 'Work', already: 7, groups: [{ folder: 'INBOX', uids: all }] });
  const job = await finish(started.body);
  eq([job.status, job.done, job.undoable, job.params.archive, job.params.already], ['done', 110, 110, true, 7], 'a task for all of them, that knows how many were archived before');
  eq([subjects('Archive.Bills').length, subjects('Archive').length - before, subjects('Work').filter((s) => /Notiz/.test(s)).length], [55, 55, 0], 'sorted the same way, whatever target the request names');
  await finish((await call('POST', `/api/jobs/${job.id}/undo`)).body);
  eq([box('INBOX').filter((m) => all.length && /Subject: (Rechnung|Notiz) \d/.test(String(m.raw))).length, subjects('Archive.Bills').length], [110, 0], 'its undo brings them back from both folders');
  ok(box('INBOX').filter((m) => /Subject: Rechnung \d/.test(String(m.raw))).every((m) => !m.flags.includes('\\Seen')), 'unread as they were');
  const plain = await finish((await call('POST', `/api/jobs?${q}`, { op: 'move', target: 'Work', groups: [{ folder: 'INBOX', uids: box('INBOX').filter((m) => /Subject: Notiz \d/.test(String(m.raw))).map((m) => m.uid) }] })).body);
  eq([plain.done, subjects('Archive.Bills').length], [55, 0], 'an ordinary move asks no filter');

  console.log('\nthe other ways');
  const old = new Date(Date.now() - 400 * 86400e3);
  put('Rechnung alt', { date: old }); put('Brief alt', { date: old });
  const day = new Date(Date.now() - 300 * 86400e3).toISOString().slice(0, 10);
  const swept = await call('POST', `/api/folders/INBOX/archive-before?${q}`, { before: day });
  eq([swept.body.moved, subjects('Archive.Bills'), subjects('Archive').includes('Brief alt')], [2, ['Rechnung alt'], true], '"Archive before…", for mail the cache has never seen');
  eq((await call('POST', `/api/folders/Archive.Bills/archive-before?${q}`, { before: day, dryRun: true })).status, 400, 'which is not offered inside the Archive');
  put('Rechnung alt 2', { date: old });
  await finish((await call('POST', `/api/folders/INBOX/archive-before?${q}`, { before: day, background: true })).body);
  eq(subjects('Archive.Bills'), ['Rechnung alt', 'Rechnung alt 2'], 'the same as a background task');
  put('Fest 2', { from: 'info@verein.example' }); await sync();
  await call('POST', `/api/analytics/scan?${q}`, { full: true });
  while ((await call('GET', `/api/analytics/scan-status?${q}`)).body.running) await sleep(50);
  const club2 = subjects('Archive.Club').length;
  const plan = (await call('POST', `/api/analytics/archive?${q}`, { filter: { fromAny: ['info@verein.example'] }, dryRun: true })).body;
  eq(plan.messages, 1, 'the mailbox analysis leaves alone what is in a folder of the Archive');
  await finish((await call('POST', `/api/analytics/archive?${q}`, { filter: { fromAny: ['info@verein.example'] } })).body);
  eq(subjects('Archive.Club').length, club2 + 1, 'and files the rest there');

  console.log('\nby hand, over what is in the Archive already');
  await save([mine('late', [rule('subject', 'Brief')], [to('Archive.Club')])]);
  const run = await call('POST', `/api/filters/run?${q}`, { folder: 'Archive', filterIds: ['late'] });
  eq([run.body.matched, subjects('Archive.Club').includes('Brief alt')], [1, true], 'named in "Run filters", one for archiving runs there');

  console.log('\na rule about the text');
  await save([mine('text', [rule('content', 'Kundennummer')], [to('Archive.Bills')])]);
  put('Ohne Betreff', { body: 'Ihre Kundennummer: 7' }); put('Nur so', { body: 'nichts' }); await sync();
  await refile('INBOX', [uidOf('INBOX', 'Ohne Betreff'), uidOf('INBOX', 'Nur so')]);
  eq([subjects('Archive.Bills').includes('Ohne Betreff'), subjects('Archive').includes('Nur so')], [true, true], 'is looked up');
} catch (e) {
  fail++; console.log('  ✗ ' + e.stack); console.log(app.out?.join('').slice(-1500));
} finally {
  await client.logout().catch(() => {});
  app.close(); await imap.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
