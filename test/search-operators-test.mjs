// Die Suchoperatoren im lokalen Cache, in den Anfragen an die Mailserver und in
// der Postfachanalyse.
//
// Eine falsche Übersetzung wirft keinen Fehler, sie findet nur die falschen
// Mails. Deshalb steht hier für jeden Weg beides: was der Server gefragt wird,
// und was danach an den Zeilen noch zu prüfen bleibt (`searchResidual`).
//
//   node test/search-operators-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-ops-'));
process.env.DATA_DIR = dir; process.env.CACHE_DIR = dir;
const load = (f) => import(new URL('../server/' + f, import.meta.url).href);
const cache = await load('cache.js');
const analytics = await load('analytics.js');
const { resolveDates, splitBySupport } = await load('searchQuery.js');
const imap = await load('imapClient.js');
const graph = await load('graphClient.js');
const ews = await load('ewsClient.js');
const jmap = await load('jmapClient.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `bekommen ${JSON.stringify(a)}, erwartet ${JSON.stringify(b)}`);

/* ---------- Cache ---------- */
const U = 'u-1', A = 'a-1';
const at = (d, h = 12) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
const mail = (uid, o) => ({ uid, to: [{ address: 'me@x.de' }], seen: true, flagged: false, deleted: false, draft: false, hasAttachment: false, messageId: `m${uid}@x`, threadKey: `m${uid}@x`, size: 1000, ...o });
cache.upsertMessages(U, A, 'INBOX', '\\Inbox', [
  mail(1, { subject: 'Übergabe Schlüssel', from: { name: 'Jörg Weiß', address: 'j@x.de' }, date: at(1), seen: false }),
  mail(2, { subject: 'Rechnung 100 %', from: { name: 'Shop', address: 'shop@y.de' }, date: at(10), size: 6000000, hasAttachment: true, attachmentNames: ' Beleg_Müller.pdf ' }),
  mail(3, { subject: 'Rechnung', from: { name: 'Shop', address: 'shop@y.de' }, date: at(24, 22), flagged: true, size: 0 }),
  mail(4, { subject: 'Notiz', from: { name: 'Ana', address: 'ana@x.de' }, date: at(24, 23), size: 2048 }),
]);
const find = (q) => {
  const pinned = resolveDates(q, { timezone: 'Europe/Berlin', now: Date.UTC(2026, 11, 25) });
  const uids = cache.queryFolder(U, A, 'INBOX', { q: pinned }).messages.map((m) => Number(m.uid)).sort();
  const n = cache.queryFolder(U, A, 'INBOX', { q: pinned, countOnly: true }).total;
  return n === uids.length ? uids : `Liste ${uids}, Zähler ${n}`;
};
console.log('Cache');
for (const [q, want] of [
  ['übergabe', [1]], ['SCHLÜSSEL', [1]], ['schlüss', [1]], ['u\u0308bergabe', [1]], ['from:WEIß', [1]], ['-übergabe', [2, 3, 4]],
  ['"100 %"', [2]], ['rechnung -100', [3]],
  ['larger:5M', [2]], ['smaller:1K', [1]], ['larger:1000', [2, 4]], ['-larger:1000', [1]],
  ['is:unread', [1]], ['is:read', [2, 3, 4]], ['-is:read', [1]], ['-is:starred', [1, 2, 4]],
  ['has:attachment', [2]], ['-has:attachment', [1, 3, 4]], ['filetype:pdf', [2]], ['filename:MÜLLER', [2]], ['filetype:df', []],
  // uid 3 liegt am 24. um 23 Uhr Berliner Zeit, uid 4 schon am 25.
  ['before:2026-12-24', [1, 2, 3]], ['after:2026-12-24', [3, 4]], ['after:2026-12-24 before:2026-12-24', [3]], ['after:25.12.2026', [4]], ['-after:2026-12-24', [1, 2]],
  ['newer_than:3d', [3, 4]], ['older_than:2w', [1, 2]],
  ['rechnung larger:1M has:attachment before:2026-12-10', [2]],
  ['larger:viel', []],
]) eq(find(q), want, q);

/* ---------- Mailserver ---------- */
console.log('IMAP');
const T = Date.UTC(2026, 11, 1, 23); // 2. Dezember, 0 Uhr in Berlin
const none = { required: [], excluded: [] };
const crit = imap.buildImapSearchCriteria;
eq(crit('larger:5M'), { larger: 5242880 }, 'larger:');
eq(crit('smaller:500K'), { smaller: 512000 }, 'smaller:');
eq(crit('is:unread'), { seen: false }, 'is:unread');
eq(crit('-larger:5M'), { not: { larger: 5242880 } }, 'ausgeschlossen');
const wide = JSON.parse(JSON.stringify(crit(`after:@${T}`)));
ok(wide.or.length === 2 && wide.or.every((c) => new Date(Object.values(c)[0]).getTime() <= T - 864e5),
  'after: fragt einen Tag weiter und nach Sende- oder Eingangsdatum', JSON.stringify(wide));
eq(imap.searchResidual(`after:@${T}`).required, [{ field: 'after', text: `@${T}` }], 'und prüft den Zeitpunkt danach genau');
eq(crit(`-after:@${T}`), null, 'ein ausgeschlossenes Datum wird nicht ungenau gefragt');
eq(imap.searchResidual(`-after:@${T}`).excluded, [{ field: 'after', text: `@${T}` }], 'sondern nur geprüft');
eq(crit('has:attachment filetype:pdf'), null, 'Anhänge kennt IMAP nicht');
eq(imap.searchResidual('has:attachment filetype:pdf').required.length, 2, 'sie werden nachgeprüft');
eq(imap.searchResidual('from:ä larger:5M is:read -"b c"'), none, 'alles andere beantwortet der Server allein');

console.log('Microsoft Graph');
const kql = graph.buildKqlSearch;
eq([kql('larger:5M'), kql('has:attachment'), kql('-larger:5M')], ['size>5242880', 'hasAttachments:true', 'NOT size>5242880'], 'KQL');
ok(/^received>=2026-1[12]-/.test(kql(`after:@${T}`)) && graph.searchResidual(`after:@${T}`).required.length === 1, 'Daten gröber gefragt, dann geprüft');
eq([kql('is:unread'), kql('filetype:pdf')], ['', ''], 'was KQL nicht kann, wird nicht als Text gesucht');
eq(graph.searchResidual('is:unread filetype:pdf').required.length, 2, 'sondern geprüft');

console.log('Exchange');
const xml = ews.buildEwsSearchRestriction;
ok(/IsGreaterThan>.*item:Size.*5242880/.test(xml('larger:5M')), 'Größe');
ok(xml(`before:@${T}`).includes('IsLessThan') && xml(`before:@${T}`).includes(new Date(T).toISOString()), 'Datum genau');
ok(/message:IsRead.*false/.test(xml('is:unread')) && /item:HasAttachments.*true/.test(xml('has:attachment')), 'gelesen, Anhang');
eq(ews.searchResidual(`larger:5M is:unread has:attachment after:@${T}`), none, 'nichts bleibt zu prüfen');
eq(ews.searchResidual('filename:x').required.length, 1, 'außer Dateinamen');

console.log('JMAP');
const jf = jmap.buildJmapFilter;
eq([jf('larger:5M'), jf('smaller:500K')], [{ minSize: 5242881 }, { maxSize: 512000 }], 'größer als heißt größer, nicht gleich');
eq([jf('is:unread'), jf('has:attachment')], [{ notKeyword: '$seen' }, { hasAttachment: true }], 'gelesen, Anhang');
eq(jmap.searchResidual(`after:@${T}`).required.length, 1, 'Daten geprüft');

console.log('Aufteilung');
const support = (t) => (t.field === 'has' ? 'coarse' : t.field === 'filename' ? null : 'exact');
eq(splitBySupport('a has:attachment filename:x -has:attachment', support), {
  native: { required: [{ field: null, text: 'a' }, { field: 'has', text: 'attachment' }], excluded: [] },
  residual: { required: [{ field: 'has', text: 'attachment' }, { field: 'filename', text: 'x' }], excluded: [{ field: 'has', text: 'attachment' }] },
}, 'ungenau darf nur eingrenzen, nie ausschließen');

/* ---------- Postfachanalyse ---------- */
console.log('Postfachanalyse');
const ins = cache.db.prepare(`INSERT INTO analytics_messages (user_key, account_id, folder, uid, email_id, from_addr, from_name, subject, date, size, seen, bulk)
  VALUES ('${U}', '${A}', 'INBOX', ?, NULL, ?, '', ?, ?, ?, ?, 0)`);
ins.run('1', 'a@x.de', 'Übersicht', Date.parse(at(1)), 100, 0);
ins.run('2', 'b@x.de', 'Rechnung', Date.parse(at(10)), 9000000, 1);
ins.run('3', 'b@x.de', 'Rechnung', Date.parse(at(24, 22)), 0, 1);
const count = (q) => analytics.query(U, A, { q, timezone: 'Europe/Berlin' }).messages;
eq([count('subject:übers'), count('larger:5M'), count('-larger:5M'), count('is:unread'), count('before:2026-12-10'), count('after:2026-12-24'), count('from:b@x.de -after:2026-12-24')],
  [1, 1, 1, 1, 2, 1, 1], 'kennt Betreff, Größe, Lesestatus und Datum');
for (const q of ['has:attachment', '-has:attachment', 'to:me', 'is:starred', 'in:sent', 'body:x', 'filename:x']) {
  let status = null;
  try { await analytics.deleteMatching(U, { id: A, label: 't' }, { filter: { q: 'rechnung ' + q }, dryRun: true }); } catch (e) { status = e.status; }
  eq(status, 400, `${q} wird abgelehnt statt ignoriert (hier wird gelöscht)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
