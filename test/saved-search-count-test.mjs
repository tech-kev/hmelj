// The badge on a saved-search row — cache.js's `countOnly`.
//
// A saved search's unread count rides along on /api/unread, a request the
// client makes on every reconcile, so it has to be a COUNT and nothing else:
// no page select, and in conversation mode none of pageThreads' three-statement
// grouping pass. `countOnly` is that path, and the only thing it may not do is
// disagree with the listing it stands for.
//
// So that is what is asserted here: for the same options, `countOnly` must
// produce exactly the `total` the real listing produces. If the two ever drift,
// the sidebar says one number and opening the row shows another — which is the
// specific bug this feature could introduce and nothing else would catch.
//
//   node test/saved-search-count-test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-sscount-'));
process.env.DATA_DIR = TMP;
process.env.CACHE_DIR = TMP;
process.env.HMELJ_SECRET = 'test-secret-not-a-real-one';
process.env.LOG = process.env.LOG || 'warn';

const cache = await import('../server/cache.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const UK = 'tester-abc';
const ACC = { id: 'acc-1', label: 'Work', color: '#0b57d0', sentFolder: 'Sent', hiddenFolders: [] };
const DAY = 86400000;

const msg = (uid, over = {}) => ({
  uid,
  subject: `Racun ${uid}`,
  from: { name: 'Ana', address: 'ana@firma.si' },
  to: [{ address: 'me@firma.si' }],
  date: new Date(Date.now() - uid * DAY),
  seen: false, flagged: false, hasAttachment: false,
  messageId: `<m${uid}@firma.si>`,
  ...over,
});

cache.upsertFolders(UK, ACC.id, [
  { path: 'INBOX', name: 'INBOX', delimiter: '/', parent: null, specialUse: '\\Inbox', subscribed: true, hidden: false, total: 6, unseen: 4 },
  { path: 'Sent', name: 'Sent', delimiter: '/', parent: null, specialUse: '\\Sent', subscribed: true, hidden: false, total: 0, unseen: 0 },
]);
cache.upsertMessages(UK, ACC.id, 'INBOX', '\\Inbox', [
  msg(1),
  msg(2, { seen: true }),
  msg(3, { flagged: true }),
  msg(4, { subject: 'Pogodba za najem' }),
  msg(5, { subject: 'Pogodba, podpisana', seen: true }),
  msg(6, { subject: 'Racun 6', flagged: true, seen: true }),
]);

/** The two answers to the same question: the real listing's `total`, and the
 *  count-only path's. They are asserted equal, never against a hardcoded
 *  number — the point is that they agree, whatever the fixture happens to
 *  contain. The number is printed so a change to the fixture is still visible. */
const agree = (label, fn) => {
  const listed = fn(false).total;
  const counted = fn(true).total;
  ok(listed === counted, `${label} — ${counted}`, `listing says ${listed}, count says ${counted}`);
  return counted;
};

console.log('one folder');
const folder = (countOnly, opts) => cache.queryFolder(UK, ACC.id, 'INBOX', { pageSize: 50, countOnly, ...opts });
agree('everything in it', (c) => folder(c, {}));
const unread = agree('unread only', (c) => folder(c, { unreadOnly: true }));
ok(unread === 3, 'and the fixture really has 3 unread', `got ${unread}`);
agree('unread and starred', (c) => folder(c, { unreadOnly: true, flaggedOnly: true }));
agree('a search', (c) => folder(c, { q: 'pogodba' }));
agree('an unread search', (c) => folder(c, { q: 'pogodba', unreadOnly: true }));
agree('a search that matches nothing', (c) => folder(c, { q: 'zzz-nothing' }));
// Conversation mode is where countOnly saves the most work — and where it
// deliberately answers a different question from the listing: the listing rows
// are conversations, the badge counts MESSAGES, the same way a folder's own
// unread count does. So this one is not compared against the listing.
ok(folder(true, { threaded: true, unreadOnly: true }).total === unread,
  'in conversation mode the badge still counts messages, not threads');

console.log('\nthe unified view');
const unified = (countOnly, opts) => cache.queryUnified(UK, [ACC], { box: 'inbox', pageSize: 50, countOnly, ...opts });
agree('every inbox', (c) => unified(c, {}));
agree('unread only', (c) => unified(c, { unreadOnly: true }));
agree('starred only', (c) => unified(c, { flaggedOnly: true }));
agree('a search', (c) => unified(c, { q: 'racun' }));
agree('an unread search', (c) => unified(c, { q: 'racun', unreadOnly: true }));

console.log('\nsnoozed mail stays out of it until it comes back');
{
  const acc = { ...ACC, snoozeFolder: 'Snoozed' };
  const q = (accounts, opts) => cache.queryUnified(UK, accounts, { box: 'inbox', pageSize: 50, ...opts });
  const before = q([acc], {}).total;
  cache.upsertMessages(UK, ACC.id, 'Snoozed', null, [{
    uid: 901, subject: 'zimska prtljaga', from: [{ name: 'Snooze', address: 's@x.example' }], to: [], cc: [],
    date: new Date('2026-01-02T10:00:00Z'), seen: false, flagged: true, answered: false, messageId: '<snoozed-901@x.example>',
  }]);
  ok(q([acc], {}).total === before, 'not in the list');
  ok(!q([acc], { unreadOnly: true }).messages.some((m) => m.folder === 'Snoozed'), 'nor among the unread');
  ok(!q([acc], { threaded: true }).messages.some((m) => m.folder === 'Snoozed'), 'nor as a conversation');
  ok(q([acc], { q: 'prtljaga' }).total === 1, 'but a search finds it');
  ok(q([acc], { flaggedOnly: true }).messages.some((m) => m.folder === 'Snoozed'), 'and so does the starred filter');
  ok(q([ACC], {}).total === before + 1, 'and without a snooze folder nothing is left out');
}

console.log('\narchived mail is out of it as well');
{
  // Once by the server's own mark, once only by the account's mapping.
  for (const [folder, use, acc] of [['Archiv', '\\Archive', { ...ACC }], ['Ablage', null, { ...ACC, archiveFolder: 'Ablage' }]]) {
    const q = (opts) => cache.queryUnified(UK, [acc], { box: 'inbox', pageSize: 50, ...opts });
    const before = q({}).total;
    cache.upsertMessages(UK, ACC.id, folder, use, [msg(950, { subject: `abgelegt ${folder}`, flagged: true, messageId: `<${folder}@x.example>` })]);
    cache.upsertMessages(UK, ACC.id, `${folder}/2026`, null, [msg(951, { subject: `abgelegt ${folder}/2026`, messageId: `<${folder}-2026@x.example>` })]);
    if (!acc.archiveFolder) acc.archiveFolder = folder;
    ok(q({}).total === before, `${folder}: not in the list`, `${before} → ${q({}).total}`);
    ok(!q({ unreadOnly: true }).messages.some((m) => m.folder === folder), `${folder}: nor among the unread`);
    ok(q({ q: 'abgelegt' }).messages.some((m) => m.folder === folder), `${folder}: but a search finds it`);
    ok(q({ flaggedOnly: true }).messages.some((m) => m.folder === folder), `${folder}: and so does the starred filter`);
  }
  const { isUnreadScope } = await import('../server/scope.js');
  ok(!isUnreadScope({ path: 'Ablage', specialUse: null }, { archiveFolder: 'Ablage' }) && isUnreadScope({ path: 'INBOX', specialUse: '\\Inbox' }, { archiveFolder: 'INBOX' }),
    'and the badge counts by the same rule');
  ok(!isUnreadScope({ path: 'Ablage/2026', delimiter: '/' }, { archiveFolder: 'Ablage' }) && isUnreadScope({ path: 'Ablagen', delimiter: '/' }, { archiveFolder: 'Ablage' })
    && isUnreadScope({ path: 'INBOX/Shop', delimiter: '/' }, { archiveFolder: 'INBOX' }), 'nor for a folder inside the archive');
}

console.log('\nnothing to count');
ok(cache.queryUnified(UK, [], { box: 'inbox', countOnly: true }).total === 0, 'no accounts is 0, not a crash');
ok(cache.queryFolder(UK, ACC.id, 'Nowhere', { countOnly: true }).total === 0, 'an unknown folder is 0');
ok(cache.queryFolder(UK, ACC.id, 'INBOX', { countOnly: true }).messages.length === 0,
  'and a count never carries messages back');

console.log('\nmessages flagged \\Deleted follow the setting, in all inboxes too');
{
  cache.upsertMessages(UK, ACC.id, 'INBOX', '\\Inbox', [msg(900, { deleted: true })]);
  const has = (r) => r.messages.some((m) => m.uid === 900);
  ok(!has(unified(false, {})), 'hidden by default');
  ok(has(unified(false, { showDeleted: true })), 'listed with the setting on');
  ok(has(cache.queryFolder(UK, ACC.id, 'INBOX', { pageSize: 50, showDeleted: true })), 'just like in the folder itself');
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
