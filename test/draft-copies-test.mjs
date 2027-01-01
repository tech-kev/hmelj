// The copy a compose window keeps in Drafts, against a real server and two real
// mailboxes (POST /api/drafts, POST /api/send in server/index.js).
//
// What used to go wrong:
//   - a uid names a message inside ONE mailbox. Picking another sender moved the
//     message to another account, and the next save deleted the draft with the
//     same uid over there — one the user had never touched;
//   - Bcc, priority, the receipt and the threading headers were not on the
//     draft, so all of them were gone when it was opened again;
//   - something in To that is no address was dropped without a word.
//
//   node test/draft-copies-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMail } from './mock-mail-server.js';
import { startSmtp, startHmelj, imapClient, api, freePort, sleep } from './filter-e2e-harness.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-drafts-'));
process.env.DATA_DIR = path.join(dir, 'unit'); process.env.CACHE_DIR = process.env.DATA_DIR; process.env.LOG = 'error';
const { invalidRecipients } = await import('../server/smtpClient.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };

console.log('what counts as an address');
ok(!invalidRecipients('a@b.de, "Müller, Max" <max@x.example>; c@intranet', '', undefined).length, 'ordinary lists, names with a comma, a host without a dot');
ok(invalidRecipients('a@b.de, kaputt').join() === 'kaputt', 'the entry that is none is named', invalidRecipients('a@b.de, kaputt'));
ok(['kaputt', 'a@', '@b.de', 'x@y z@w', 'erika mustermann'].every((x) => invalidRecipients(x).length === 1), 'none of these is one');

const PASS = 'secret';
const smtp = await startSmtp();
const boxes = [];
for (const [email, mailbox] of [['eins@a.example', 'privat'], ['zwei@b.example', 'arbeit']]) {
  const m = await startMockMail({ imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', mailbox, users: { [email]: { password: PASS } }, insecureSmtp: true, smtpLog: () => {} });
  boxes.push({ email, mock: m, port: m.imap.server.address().port });
}
const drafts = async (b, folder = 'Drafts') => {
  const c = await imapClient({ port: b.port, user: b.email, pass: PASS });
  try {
    const box = await c.mailboxOpen(folder, { readOnly: true }); const out = [];
    if (box.exists) for await (const m of c.fetch('1:*', { uid: true, source: true })) out.push({ uid: m.uid, raw: m.source.toString(), subject: /^Subject: (.*)$/m.exec(m.source.toString())?.[1].trim() });
    return out;
  } finally { await c.logout().catch(() => {}); }
};
const app = await startHmelj({ dataDir: path.join(dir, 'app'), port: await freePort() });
try {
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  for (const b of boxes) {
    b.id = (await call('POST', '/api/accounts', {
      type: 'imap', label: b.email, email: b.email,
      imap: { host: '127.0.0.1', port: b.port, secure: false, user: b.email, pass: PASS, tlsRejectUnauthorized: false },
      smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: b.email, pass: PASS },
      sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash',
    })).id;
  }
  await call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), undoSendSeconds: 0 });
  const [one, two] = boxes;
  const ids = await call('GET', '/api/identities');
  const idOf = (b) => (ids.identities || ids).find((i) => i.accountId === b.id).id;
  const msg = (b, subject, more = {}) => ({ identityId: idOf(b), to: 'x@y.example', subject, text: 'hi', ...more });
  const save = (b, subject, more) => call('POST', `/api/drafts?account=${b.id}`, msg(b, subject, more));

  console.log('\nanother sender is another mailbox');
  const written = await save(one, 'Unterwegs');
  // Drafts of the other account until one of them carries that very uid.
  const others = [];
  while (!(await drafts(two)).some((d) => d.uid >= written.uid)) others.push(await save(two, `Fremd ${others.length}`));
  const before = (await drafts(two)).map((d) => d.subject);
  await save(two, 'Unterwegs', { previousUid: written.uid, previousAccountId: one.id });
  const after = (await drafts(two)).map((d) => d.subject);
  ok(before.every((s) => after.includes(s)), 'the other mailbox keeps every draft it had', { before, after });
  ok(after.filter((s) => s === 'Unterwegs').length === 1, 'the message is saved there');
  ok(!(await drafts(one)).some((d) => d.subject === 'Unterwegs'), 'and its old copy is gone');

  console.log('\nthe same mailbox: replaced, not multiplied');
  const a = await save(one, 'Fassung 1');
  const b = await save(one, 'Fassung 2', { previousUid: a.uid, previousAccountId: one.id });
  ok((await drafts(one)).filter((d) => d.subject.startsWith('Fassung')).map((d) => d.subject).join() === 'Fassung 2', 'one copy, the newest');

  // The lists and the app read the search index, which has the Drafts folder too.
  const listed = async (box) => (await call('POST', `/api/changes/rows?account=${box.id}`, { folders: ['Drafts'] })).rows.map((m) => m.subject).filter((s) => s.startsWith('Fassung')).join();
  const settles = async (box, want) => { for (let i = 0; i < 100; i++) { if (await listed(box) === want) return true; await sleep(100); } return false; };
  await call('POST', `/api/sync-now?account=${one.id}`);
  ok(await settles(one, 'Fassung 2'), 'and one in the list', await listed(one));
  const c = await save(one, 'Fassung 2b', { previousUid: b.uid, previousAccountId: one.id });
  ok(await settles(one, 'Fassung 2b'), 'the next save replaces it there as well', await listed(one));

  console.log('\nsending from another account than the draft is in');
  await call('POST', `/api/send?account=${two.id}`, msg(two, 'Fassung 3', { previousUid: c.uid, previousAccountId: one.id }));
  for (let i = 0; i < 100 && !smtp.sent.some((m) => m.subject === 'Fassung 3'); i++) await sleep(100);
  for (let i = 0; i < 100 && (await drafts(one)).some((d) => d.subject.startsWith('Fassung')); i++) await sleep(100);
  ok(smtp.sent.some((m) => m.subject === 'Fassung 3'), 'it goes out');
  ok(!(await drafts(one)).some((d) => d.subject.startsWith('Fassung')), 'the draft is gone');
  ok(await settles(one, ''), 'from the list as well', await listed(one));
  ok(before.every((s) => after.includes(s)) && (await drafts(two)).length === after.length, 'and nothing else is');

  console.log('\nwhat a draft remembers');
  const full = await save(one, 'Alles', { bcc: 'Geheim <g@y.example>', priority: 'high', readReceipt: true, inReplyTo: '<o@x>', references: '<r@x> <o@x>' });
  const back = await call('GET', `/api/message/Drafts/${full.uid}?account=${one.id}`);
  ok(back.bcc?.[0]?.address === 'g@y.example' && back.bcc[0].name === 'Geheim', 'Bcc', back.bcc);
  ok(back.priority === 'high', 'priority', (await drafts(one)).find((d) => d.subject === 'Alles').raw.slice(0, 700));
  ok(back.headers?.dispositionNotificationTo === one.email, 'the read receipt', back.headers?.dispositionNotificationTo);
  ok(back.inReplyTo === '<o@x>' && [back.references].flat().includes('<r@x>'), 'what it answers', [back.inReplyTo, back.references]);
  await call('POST', `/api/send?account=${one.id}`, msg(one, 'Mit Blindkopie', { bcc: 'g@y.example', priority: 'low' }));
  for (let i = 0; i < 100 && !(await drafts(one, 'Sent')).some((d) => d.subject === 'Mit Blindkopie'); i++) await sleep(100);
  ok(smtp.sent.find((m) => m.subject === 'Mit Blindkopie')?.to.includes('g@y.example'), 'Bcc is delivered');

  const copy = (await drafts(one, 'Sent')).find((d) => d.subject === 'Mit Blindkopie').raw;
  ok(/^X-Priority: 5/m.test(copy) && !/g@y\.example/.test(copy), 'the Sent copy says the priority and, as sent, no Bcc');

  console.log('\na recipient that is none');
  const err = await call('POST', `/api/send?account=${one.id}`, msg(one, 'Halb', { to: 'x@y.example, kaputt' })).catch((e) => e.message);
  ok(/ 400 .*kaputt/.test(err), 'refused, and it says which one', err);
  ok(!smtp.sent.some((m) => m.subject === 'Halb'), 'nobody got it');
} finally {
  app.close();
  for (const b of boxes) { b.mock.imap.close?.(() => {}); b.mock.smtp?.close?.(() => {}); }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
