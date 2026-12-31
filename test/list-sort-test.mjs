// Sorting a message list by its column headings, over the whole folder instead of the
// page on screen (public/js/listSort.js, server/cache.js#orderBy, unifiedMerge.js).
//
//   node test/list-sort-test.mjs
//
// Runs on the real cache in a temporary directory: the order itself, and that paging
// through it shows every message exactly once whatever is sorted, grouped or put first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-listsort-'));
process.env.DATA_DIR = dir;
const cache = await import('../server/cache.js');
const { mergeGroupResults } = await import('../server/unifiedMerge.js');
const L = globalThis.ListSort;

let pass = 0, fail = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? ' — ' + extra : '')); }
};
const same = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), msg, `${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);

console.log('Schlüssel');
same(['Zoe', 'Özer', 'otto', 'Ärzte', 'Anna', 'Łukasz', 'Straße', 'Strasse A'].sort((a, b) => (L.textKey(a) < L.textKey(b) ? -1 : 1)),
  ['Anna', 'Ärzte', 'Łukasz', 'otto', 'Özer', 'Straße', 'Strasse A', 'Zoe'], 'Umlaute stehen bei ihrem Grundbuchstaben, Groß-/Kleinschreibung zählt nicht');
for (const s of ['Re: Angebot', 'AW: Angebot', 'Fwd: Angebot', 'WG: AW: Angebot', 'Re[2]: angebot', 'AW (3): Angebot', '  RE :  Angebot']) {
  ok(L.subjectKey(s) === 'angebot', `„${s}“ sortiert wie „Angebot“`, L.subjectKey(s));
}
ok(L.subjectKey('Rechnung: 12') === 'rechnung: 12', 'ein anderes Wort vor dem Doppelpunkt bleibt');
ok(L.subjectKey('Awards: 1') === 'awards: 1' && L.subjectKey('Report: x') === 'report: x', 'ein Wort, das nur so anfängt, auch');
ok(L.subjectKey('(no subject)') === '' && L.subjectKey(null) === '', 'ohne Betreff');
same(L.parse('hacked; DROP', 'asc'), { by: 'date', dir: 'desc' }, 'unbekannte Sortierung → neueste zuerst');
same(L.parse('subject', 'x'), { by: 'subject', dir: 'asc' }, 'unbekannte Richtung → die übliche der Spalte');

/* ---------- a mailbox ---------- */
const U = 'u1';
const NAMES = ['Zoe', 'Özer', 'otto', 'Ärzte Verlag', 'anna', 'Bernd', 'émile', ''];
const SUBJECTS = ['Angebot', 'Re: Angebot', 'Übersicht', 'AW: übersicht', 'Zahlung', 'zahlung', '', 'WG: Ende', '10 Dinge', '😀 Party'];
const T0 = Date.UTC(2026, 11, 1);
const mails = (n, base = 0, thread = 'a') => Array.from({ length: n }, (_, i) => ({
  uid: base + i + 1,
  subject: SUBJECTS[(i * 7) % SUBJECTS.length],
  from: { name: NAMES[(i * 3) % NAMES.length], address: `p${i % 5}@extern.example` },
  to: [{ name: NAMES[(i * 5) % NAMES.length], address: 'x@y.example' }],
  date: new Date(T0 + Math.floor(i / 4) * 60000).toISOString(), // four at a time in the same second
  size: 100, seen: i % 3 !== 0, messageId: `<${thread}${i}>`, threadKey: `${thread}${i % 41}`,
}));
const folder = (p, use = null, total = 0) => ({ path: p, name: p, delimiter: '/', specialUse: use, total, unseen: 0 });
cache.upsertFolders(U, 'A', [folder('INBOX', '\\Inbox', 230), folder('Sent', '\\Sent', 40)]);
cache.upsertFolders(U, 'B', [folder('INBOX', '\\Inbox', 900)]);
cache.upsertMessages(U, 'A', 'INBOX', '\\Inbox', mails(230));
cache.upsertMessages(U, 'A', 'Sent', '\\Sent', mails(40, 0, 'a'));
cache.upsertMessages(U, 'B', 'INBOX', '\\Inbox', mails(120, 0, 'b'));
const accounts = [{ id: 'A', label: 'A', color: '#111', sentFolder: 'Sent' }, { id: 'B', label: 'B', color: '#222', sentFolder: 'Sent' }];

const keyOf = (m) => `${m.account?.id || 'A'}|${m.threadUids ? `t:${m.threadId}` : `${m.folder}|${m.uid}`}`;
function allPages(read, pageSize = 50) {
  const out = [];
  let total;
  for (let page = 1; page === 1 || out.length < total; page++) {
    const r = read(page, pageSize);
    total = r.total;
    if (!r.messages.length) break;
    out.push(...r.messages);
  }
  return { rows: out, total };
}
const unread = (m) => (m.threadUids ? m.threadUnseen > 0 : !m.seen);
function inOrder(rows, sort, { unreadFirst = false, outgoing = false } = {}) {
  const cmp = L.comparator(sort, { outgoing });
  for (let i = 1; i < rows.length; i++) {
    const u = unreadFirst ? unread(rows[i]) - unread(rows[i - 1]) : 0;
    if (u > 0 || (u === 0 && cmp(rows[i - 1], rows[i]) > 0)) return false;
  }
  return true;
}

const SORTS = [['date', 'desc'], ['date', 'asc'], ['sender', 'asc'], ['sender', 'desc'], ['subject', 'asc'], ['subject', 'desc']];
console.log('\nGanzer Ordner, über alle Seiten');
for (const [by, d] of SORTS) {
  const sort = L.parse(by, d);
  for (const [name, opts] of [['einfach', {}], ['ungelesen zuerst', { unreadFirst: true }], ['Konversationen', { threaded: true, threadFolders: ['Sent'], convoFolders: ['INBOX', 'Sent'] }],
    ['Konversationen, ungelesen zuerst', { threaded: true, threadFolders: ['Sent'], unreadFirst: true }], ['Suche', { q: 'angebot' }]]) {
    const { rows, total } = allPages((page, pageSize) => cache.queryFolder(U, 'A', 'INBOX', { page, pageSize, sort, ...opts }));
    ok(rows.length === total && new Set(rows.map(keyOf)).size === total && total > 30 && inOrder(rows, sort, opts),
      `${by} ${d}, ${name}: ${total} Zeilen, jede einmal, in Reihenfolge`);
  }
  const { rows, total } = allPages((page, pageSize) => cache.queryUnified(U, accounts, { box: 'inbox', page, pageSize, sort }));
  ok(total === 350 && new Set(rows.map(keyOf)).size === 350 && inOrder(rows, sort), `${by} ${d}, alle Eingänge: 350 Zeilen`);
}
const conv = allPages((page, pageSize) => cache.queryUnified(U, accounts, { box: 'inbox', page, pageSize, threaded: true, sort: L.parse('subject', 'asc') }), 20);
ok(conv.rows.length === 82 && new Set(conv.rows.map(keyOf)).size === 82 && inOrder(conv.rows, L.parse('subject', 'asc')), 'alle Eingänge als Konversationen', String(conv.rows.length));

console.log('\nGesendet: nach Empfänger');
const sent = cache.queryFolder(U, 'A', 'Sent', { pageSize: 100, sort: L.parse('sender', 'asc'), outgoing: true }).messages;
ok(inOrder(sent, L.parse('sender', 'asc'), { outgoing: true }) && !inOrder(sent, L.parse('sender', 'asc')), 'sortiert nach dem, was die Zeile zeigt');

console.log('\nBetreff-Regeln');
const strip = (s) => String(s).replace(/^Angebot|^Re: Angebot/, 'zzz Angebot');
const ruled = cache.queryFolder(U, 'A', 'INBOX', { pageSize: 300, sort: L.parse('subject', 'asc'), subjectOf: strip }).messages;
ok(inOrder(ruled.map((m) => ({ ...m, subject: strip(m.subject) })), L.parse('subject', 'asc')), 'sortiert nach dem angezeigten Betreff');

console.log('\nWie viel der Zwischenspeicher hält');
const asc = L.parse('sender', 'asc');
ok(!cache.queryFolder(U, 'A', 'INBOX', { sort: asc }).covered, 'ganzer Ordner da → kein Hinweis');
same(cache.queryFolder(U, 'B', 'INBOX', { sort: asc }).covered, { held: 120, total: 900 }, 'Ordner größer als der Zwischenspeicher');
same(cache.queryFolder(U, 'B', 'INBOX', { q: 'angebot' }).covered, { held: 120, total: 900 }, 'auch bei einer Suche');
ok(!cache.queryFolder(U, 'B', 'INBOX', {}).covered, 'nicht in der gewohnten Reihenfolge');
same(cache.queryUnified(U, accounts, { box: 'inbox', sort: asc }).covered, { held: 350, total: 1130 }, 'alle Eingänge: zusammengezählt');

console.log('\nMehrere Besitzer (geteilte Konten)');
const one = (ids) => cache.queryUnified(U, accounts.filter((a) => ids.includes(a.id)), { box: 'inbox', pageSize: 1000, sort: asc });
const merged = mergeGroupResults([one(['A']), one(['B'])], 2, 50, { compare: L.comparator(asc) });
const direct = cache.queryUnified(U, accounts, { box: 'inbox', page: 2, pageSize: 50, sort: asc });
same(merged.messages.map(keyOf), direct.messages.map(keyOf), 'zusammengeführt wie aus einem Guss');

console.log('\nNeue Mail, während nach Absender sortiert ist');
const before = cache.queryFolder(U, 'A', 'INBOX', { page: 1, pageSize: 50, sort: L.parse('subject', 'asc') }).messages.map(keyOf);
cache.upsertMessages(U, 'A', 'INBOX', '\\Inbox', [{ uid: 9001, subject: 'Zzz ganz hinten', from: { name: 'Neu' }, to: [], date: new Date().toISOString(), seen: false }]);
same(cache.queryFolder(U, 'A', 'INBOX', { page: 1, pageSize: 50, sort: L.parse('subject', 'asc') }).messages.map(keyOf), before, 'die erste Seite bleibt, wie sie war');

console.log('\nBestand von vor dieser Version');
cache.db.exec("UPDATE messages SET sort_sender=NULL, sort_to=NULL, sort_subject=NULL WHERE account_id='A'");
ok(await cache.fillSortKeys() === 271 && await cache.fillSortKeys() === 0, 'bekommt seine Schlüssel einmal nachgetragen');
ok(inOrder(cache.queryFolder(U, 'A', 'INBOX', { pageSize: 300, sort: asc }).messages, asc), 'und sortiert danach richtig');
cache.db.exec("UPDATE messages SET sort_sender=NULL, sort_to=NULL, sort_subject=NULL WHERE account_id='A'; DELETE FROM mail_index WHERE account_id='A'; DELETE FROM mail_index_state WHERE account_id='A'");
cache.indexBegin(U, 'A', 'INBOX'); // hat die leeren Schlüssel übernommen
await cache.fillSortKeys();
same(cache.db.prepare(`SELECT COUNT(*) AS n, SUM(i.sort_subject IS m.sort_subject AND i.sort_sender IS m.sort_sender AND i.sort_to IS m.sort_to AND i.sort_subject IS NOT NULL) AS filled
  FROM mail_index i JOIN messages m USING (user_key, account_id, folder, uid) WHERE account_id='A'`).get(), { n: 231, filled: 231 }, 'auch in einem Verzeichnis, das vor dem Nachtragen begonnen wurde');

if (process.argv.includes('--bench')) {
  cache.upsertMessages(U, 'C', 'INBOX', '\\Inbox', mails(20000, 0, 'c').map((m, i) => ({ ...m, subject: `${m.subject} ${(i * 7919) % 20011}`, threadKey: `c${i % 12000}` })));
  const C = [{ id: 'C', label: 'C' }];
  for (const [by, d] of SORTS) for (const threaded of [false, true]) for (const page of [1, 200]) {
    const t = performance.now();
    cache.queryFolder(U, 'C', 'INBOX', { page, sort: L.parse(by, d), threaded });
    const t2 = performance.now();
    cache.queryUnified(U, C, { box: 'inbox', page, sort: L.parse(by, d), threaded });
    console.log(`  ${by} ${d}${threaded ? ' konv' : ''} S.${page}: Ordner ${(t2 - t).toFixed(0)} ms, alle ${(performance.now() - t2).toFixed(0)} ms`);
  }
  const t = performance.now();
  cache.queryFolder(U, 'C', 'INBOX', { sort: L.parse('subject', 'asc'), subjectOf: strip });
  console.log(`  mit Betreff-Regel: ${(performance.now() - t).toFixed(0)} ms`);
  cache.db.exec("UPDATE messages SET sort_subject=NULL WHERE account_id='C'");
  const f = performance.now(); await cache.fillSortKeys(); console.log(`  Nachtragen: ${(performance.now() - f).toFixed(0)} ms`);
}

console.log(`\n${pass} passed, ${fail} failed`);
cache.db.close();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
