// Hmelj — the message list's preview line (messages.preview).
//
// What is pinned down here:
//   - caching a body writes its snippet onto the envelope row
//   - an envelope-only upsert (every resync is one) never wipes a snippet
//   - the background backfill fills rows whose body was cached before the
//     column existed, and copes with odd bodies instead of stalling on them
//   - /api/messages and /api/unified carry the field, end to end against a
//     real IMAP server and a real Hmelj process
//
//   node test/message-preview-test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-preview-'));
process.env.DATA_DIR = TMP;
process.env.CACHE_DIR = TMP;
process.env.CACHE_ENABLED = 'true';
process.env.HMELJ_SECRET = 'test-secret-not-a-real-one';
process.env.LOG = process.env.LOG || 'warn';

const cache = await import('../server/cache.js');
const { listPreview } = await import('../server/contentCache.js');
const { db } = cache;
// The backfill's timers are unref'd on purpose (they must never hold a server
// open), so on their own they would let this script exit mid-await.
const keepAlive = setInterval(() => {}, 1000);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (got, want, m) => ok(got === want, m, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const U = 'tester-preview';
const A = 'acc-1';
const env = (uid, over = {}) => ({
  uid, subject: `Subject ${uid}`, from: { name: 'Ana', address: 'ana@example.com' }, to: [{ address: 'me@example.com' }],
  date: new Date(1700000000000 + Number(uid) * 1000), size: 100, seen: false, ...over,
});
const rawPreview = (uid, folder = 'INBOX') =>
  db.prepare('SELECT preview FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid=?').get(U, A, folder, String(uid))?.preview;
const listed = (uid, folder = 'INBOX') =>
  cache.queryFolder(U, A, folder, { pageSize: 100 }).messages.find((m) => String(m.uid) === String(uid));

console.log('the snippet itself');
{
  const p = listPreview({ text: 'Hallo Kevin,\n\nanbei die Rechnung für Dezember. Viele Grüße, Ana' });
  eq(p, 'Hallo Kevin, anbei die Rechnung für Dezember. Viele Grüße, Ana', 'plain text is collapsed to one line');
  const long = listPreview({ text: 'wort '.repeat(200) });
  ok(long.length <= 201 && long.endsWith('…'), 'a long body is cut at about 200 characters', `length ${long.length}`);
  eq(listPreview({ html: '<html><head><title>Newsletter</title><style>p{color:red}</style></head><body><p>Neue Angebote &amp; mehr</p></body></html>' }),
    'Neue Angebote & mehr', 'HTML-only mail: title and stylesheet are not the preview');
  eq(listPreview({ html: '<p>Liebe Grüße,</p><p>bis morgen</p><div>Lena</div>' }), 'Liebe Grüße, bis morgen Lena',
    'paragraphs do not run into each other');
  eq(listPreview({ text: '', html: false }), '', 'nothing to say is an empty string, not "false"');
  eq(listPreview(null), '', 'and a missing message does not throw');
}

console.log('\ncaching a body fills the preview');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(1), env(2)]);
eq(rawPreview(1), null, 'an envelope alone has no preview (NULL = not worked out yet)');
eq(listed(1).preview, '', 'and the list says so with an empty string');
cache.saveMessageContent(U, A, 'INBOX', 1, { text: 'Treffen morgen um neun?' }, 50, listPreview({ text: 'Treffen morgen um neun?' }));
eq(rawPreview(1), 'Treffen morgen um neun?', 'saveMessageContent writes the snippet onto the envelope row');
eq(listed(1).preview, 'Treffen morgen um neun?', 'rowToMessage hands it out');
cache.saveMessageContent(U, A, 'INBOX', 2, { text: '', attachments: [] }, 50, '');
eq(rawPreview(2), '', 'a body with nothing to show is marked done with an empty string');
cache.saveMessageContent(U, A, 'INBOX', 3, { text: 'kein Umschlag' }, 50, 'kein Umschlag');
eq(rawPreview(3), undefined, 'content for a message with no envelope row creates no row');

console.log('\nan envelope-only upsert never wipes it');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(1, { seen: true })]);
eq(rawPreview(1), 'Treffen morgen um neun?', 'a header resync keeps the preview');
ok(listed(1).seen === true, 'while the flags it carried are still taken');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(1, { preview: '' })]);
eq(rawPreview(1), 'Treffen morgen um neun?', 'an explicit empty preview does not clear it either');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(1)], { preserveFlags: true });
eq(rawPreview(1), 'Treffen morgen um neun?', 'nor does the keep-flags variant of the upsert');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(1, { preview: 'Vom Server mitgeliefert' })]);
eq(rawPreview(1), 'Vom Server mitgeliefert', 'a client that does supply a preview may update it');
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [env(2)]);
eq(rawPreview(2), '', '"worked out, nothing to show" survives a resync too');

console.log('\nthe backfill fills rows cached before the column existed');
{
  // Old rows: body in message_content, envelope with preview NULL — exactly what
  // a database from before this column looks like after addColumn().
  const uids = [10, 11, 12, 13, 14, 15, 16];
  cache.upsertMessages(U, A, 'Archive', null, uids.map((u) => env(u)));
  cache.saveMessageContent(U, A, 'Archive', 10, { text: 'Alte Nachricht zehn' }, 50);
  cache.saveMessageContent(U, A, 'Archive', 11, { text: false, html: '<p>Nur <b>HTML</b> hier</p>' }, 50);
  cache.saveMessageContent(U, A, 'Archive', 12, { text: 'Zwölf' }, 50);
  cache.saveMessageContent(U, A, 'Archive', 13, null, 99e6); // over the size cap: no body to read
  cache.saveMessageContent(U, A, 'Archive', 14, { text: 'Vierzehn' }, 50);
  cache.saveMessageContent(U, A, 'Archive', 16, { text: 'Sechzehn hat schon eine' }, 50, 'Sechzehn hat schon eine');
  // A corrupt body must not stall the pass for everyone after it.
  db.prepare("UPDATE message_content SET content_json='{not json' WHERE user_key=? AND account_id=? AND folder='Archive' AND uid='14'").run(U, A);
  // And one whose snippet maker throws.
  cache.saveMessageContent(U, A, 'Archive', 15, { text: 'BOOM' }, 50);
  for (const u of [10, 11, 12, 13, 14, 15]) ok(rawPreview(u, 'Archive') === null, `uid ${u} starts without a preview`);

  let calls = 0;
  const make = (m) => { calls++; if (m.text === 'BOOM') throw new Error('boom'); return listPreview(m); };
  const filled = await new Promise((resolve) => {
    const h = cache.backfillPreviews(make, {
      startDelayMs: 0, pauseMs: 0, chunk: 2,
      onPassDone: (n) => { h.stop(); resolve(n); },
    });
  });
  eq(rawPreview(10, 'Archive'), 'Alte Nachricht zehn', 'a cached text body becomes the preview');
  eq(rawPreview(11, 'Archive'), 'Nur HTML hier', 'an HTML-only body is flattened (and text:false is not "0")');
  eq(rawPreview(12, 'Archive'), 'Zwölf', 'rows beyond the first slice are reached too');
  eq(rawPreview(13, 'Archive'), null, 'a row with no stored body is left alone — nothing is fetched for it');
  eq(rawPreview(14, 'Archive'), '', 'a corrupt body is marked done instead of retried forever');
  eq(rawPreview(15, 'Archive'), '', 'so is one the snippet maker chokes on');
  eq(rawPreview(16, 'Archive'), 'Sechzehn hat schon eine', 'a row that already has one is not touched');
  ok(filled >= 5, 'the pass reports what it filled', `filled ${filled}`);
  eq(rawPreview(1), 'Vom Server mitgeliefert', 'and an INBOX row with a preview was not revisited');

  const before = calls;
  await new Promise((resolve) => {
    const h = cache.backfillPreviews(make, { startDelayMs: 0, pauseMs: 0, onPassDone: () => { h.stop(); resolve(); } });
  });
  eq(calls, before, 'a second pass finds nothing left to do');

  // More bodies than one slice reads, and a pass with nothing to do must not go through
  // the cached bodies to find that out.
  const many = Array.from({ length: 60 }, (_, i) => 100 + i);
  cache.upsertMessages(U, A, 'Archive', null, many.map((uid) => env(uid)));
  for (const uid of many) cache.db.prepare('UPDATE messages SET preview=NULL WHERE uid=?').run(String(uid));
  for (const uid of many) cache.saveMessageContent(U, A, 'Archive', uid, { text: `Text ${uid}` }, 50);
  cache.db.prepare("UPDATE messages SET preview=NULL WHERE folder='Archive' AND CAST(uid AS INTEGER) >= 100").run();
  const asked = [], prepare = Object.getPrototypeOf(cache.db).prepare;
  Object.getPrototypeOf(cache.db).prepare = function (sql) { asked.push(sql); return prepare.call(this, sql); };
  const n = await new Promise((resolve) => {
    const h = cache.backfillPreviews(make, { startDelayMs: 0, pauseMs: 0, onPassDone: (f) => { h.stop(); resolve(f); } });
  });
  Object.getPrototypeOf(cache.db).prepare = prepare;
  eq(n, 60, 'a pass with more bodies than one slice fills all of them');
  eq(rawPreview(159, 'Archive'), 'Text 159', 'the last one included');
  const plan = asked.filter((q) => /^\s*SELECT/.test(q)).map((q) => cache.db.prepare('EXPLAIN QUERY PLAN ' + q)
    .all(...Array((q.match(/\?/g) || []).length).fill('x')).map((r) => r.detail).join(' | ')).join(' || ');
  ok(/idx_messages_no_preview/.test(plan) && !/SCAN/.test(plan), 'it only goes through the rows without a preview', plan);

  // stop() before the first tick really stops it.
  cache.upsertMessages(U, A, 'Archive', null, [env(20)]);
  cache.saveMessageContent(U, A, 'Archive', 20, { text: 'Zwanzig' }, 50);
  const h = cache.backfillPreviews(make, { startDelayMs: 30 });
  h.stop();
  await new Promise((r) => setTimeout(r, 80));
  eq(rawPreview(20, 'Archive'), null, 'stop() interrupts the loop');
}

console.log('\nthe unified list carries it');
{
  const r = cache.queryUnified(U, [{ id: A, sentFolder: 'Sent' }], { box: 'inbox', pageSize: 100 });
  const m = r.messages.find((x) => String(x.uid) === '1');
  eq(m?.preview, 'Vom Server mitgeliefert', 'queryUnified rows have it');
  const t = cache.queryUnified(U, [{ id: A, sentFolder: 'Sent' }], { box: 'inbox', pageSize: 100, threaded: true });
  ok(t.messages.some((x) => x.preview === 'Vom Server mitgeliefert'), 'so do conversation rows');
}

// ---------------------------------------------------------------------------
// End to end: a real Hmelj against a real IMAP server. Opening a message caches
// its body, and the very next list carries the snippet — through both routes.
console.log('\nend to end: /api/messages and /api/unified');
const { startImap, startSmtp, startHmelj, imapClient, api, freePort } = await import('./filter-e2e-harness.mjs');
const USER = 'me@test.local';
const PASS = 'secret';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-preview-e2e-'));
let imap, smtp, app, c;
try {
  imap = await startImap({ user: USER, pass: PASS });
  smtp = await startSmtp();
  c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  await c.append('INBOX', [
    'From: Ana <ana@x.test>', `To: ${USER}`, 'Subject: Angebot', `Date: ${new Date().toUTCString()}`,
    'Message-ID: <angebot-1@x.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '',
    'Guten Tag, anbei unser Angebot für das Frühjahr.', '',
  ].join('\r\n'));

  app = await startHmelj({ dataDir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  try { await call('POST', '/api/login', { username: 'tester', password: 'pw123456' }); } catch {}
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER,
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent',
  });
  const q = `account=${encodeURIComponent(acc.id)}`;
  await call('POST', `/api/sync-now?${q}`);
  await call('POST', `/api/sync-now?${q}`);

  const list1 = await call('GET', `/api/messages/INBOX?${q}`);
  const row = list1.messages.find((m) => m.subject === 'Angebot');
  ok(!!row, 'the message is listed');
  ok(row && 'preview' in row, 'the list row has a preview field', JSON.stringify(row));

  const full = await call('GET', `/api/message/INBOX/${row.uid}?${q}`);
  ok(/Angebot/.test(full.text || full.html || ''), 'opening it fetches the body');

  const list2 = await call('GET', `/api/messages/INBOX?${q}`);
  eq(list2.messages.find((m) => m.uid === row.uid)?.preview, 'Guten Tag, anbei unser Angebot für das Frühjahr.',
    '/api/messages carries the snippet once the body is cached');
  const uni = await call('GET', '/api/unified/inbox');
  eq(uni.messages.find((m) => m.subject === 'Angebot')?.preview, 'Guten Tag, anbei unser Angebot für das Frühjahr.',
    '/api/unified carries it too');

  await call('POST', `/api/sync-now?${q}`);
  const list3 = await call('GET', `/api/messages/INBOX?${q}`);
  eq(list3.messages.find((m) => m.uid === row.uid)?.preview, 'Guten Tag, anbei unser Angebot für das Frühjahr.',
    'and it survives the next sync');
} catch (e) {
  fail++;
  console.log('  ✗ end-to-end run failed — ' + (e.stack || e.message));
  if (app?.out) console.log(app.out.join('').slice(-3000));
} finally {
  try { await c?.logout(); } catch {}
  app?.close?.();
  await imap?.close?.();
  await smtp?.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

clearInterval(keepAlive);
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
