// Die Suchsprache selbst (public/js/searchSyntax.js) und das Formular darüber
// (public/js/advancedSearch.js).
//
// Dieselbe Datei läuft im Browser und auf dem Server. Festgehalten wird, dass
// die alte Syntax bleibt, was sie war, was Größen, Tage und Ordner bedeuten,
// und dass Panel → Anfrage → Panel nichts verliert.
//
//   node test/search-syntax-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import '../public/js/searchSyntax.js';

const S = globalThis.SearchSyntax;
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `bekommen ${JSON.stringify(a)}, erwartet ${JSON.stringify(b)}`);
const req = (q) => S.parse(q).required.map((t) => [t.field, t.text]);

console.log('alte Syntax');
eq(S.parse('hallo +welt -spam "zwei wörter"'), {
  required: [{ field: null, text: 'hallo' }, { field: null, text: 'welt' }, { field: null, text: 'zwei wörter' }],
  excluded: [{ field: null, text: 'spam' }],
}, 'Wörter, +, - und Phrasen');
eq(req('from:ana subject:"weekly report" body:x filetype:pdf has:attachment'),
  [['from', 'ana'], ['subject', 'weekly report'], ['body', 'x'], ['filetype', 'pdf'], ['has', 'attachment']], 'die alten Felder');
eq(req('10:30 http://example.com foo:bar'), [[null, '10:30'], [null, 'http://example.com'], [null, 'foo:bar']], 'unbekannte Vorsilben bleiben Text');
eq(req('larger:groß before:gestern is:kaputt has:geld newer_than:5'),
  [[null, 'larger:groß'], [null, 'before:gestern'], [null, 'is:kaputt'], [null, 'has:geld'], [null, 'newer_than:5']], 'Operatoren mit unsinnigem Wert auch');
eq(req('"larger:5M"'), [[null, 'larger:5M']], 'in Anführungszeichen ist ein Operator Text');

eq([req('"rechnung'), req('from:"max mus'), req('a "b c '), req('12" monitor'), req('"')],
  [[[null, 'rechnung']], [['from', 'max mus']], [[null, 'a'], [null, 'b c']], [[null, '12"'], [null, 'monitor']], []], 'ein nie geschlossenes Anführungszeichen gilt bis zum Ende');

console.log('Größen');
eq(['5M', '500K', '500kb', '1.5MB', '1,5mb', '1G', '2048', '10b', 'x', '-1', ''].map(S.parseSize),
  [5242880, 512000, 512000, 1572864, 1572864, 1073741824, 2048, 10, null, null, null], '1K = 1024, Komma oder Punkt');

console.log('Tage');
eq([S.parseDay('2026-12-24'), S.parseDay('24.12.2026'), S.parseDay('2026/12/24')].map((d) => `${d.y}-${d.m}-${d.d}`), Array(3).fill('2026-12-24'), 'drei Schreibweisen');
ok(S.parseDay('2026-02-30') === null, 'den 30. Februar gibt es nicht');
const win = (q, timezone) => S.dateWindow(S.parse(q).required[0], { timezone });
eq(win('after:2026-12-01', 'Europe/Berlin'), { from: Date.UTC(2026, 10, 30, 23) }, 'after: beginnt mit dem Tag selbst');
eq(win('before:2026-12-24', 'Europe/Berlin'), { to: Date.UTC(2026, 11, 24, 23) }, 'before: endet mit dem Ende des Tages');
eq(win('after:2026-12-01', 'America/New_York'), { from: Date.UTC(2026, 11, 1, 5) }, 'in der Zone des Fragenden');
eq([win('after:2026-10-25', 'Europe/Berlin').from, win('before:2026-10-25', 'Europe/Berlin').to],
  [Date.UTC(2026, 9, 24, 22), Date.UTC(2026, 9, 25, 23)], 'der Tag der Zeitumstellung hat 25 Stunden');
const now = new Date(2026, 2, 31, 12).getTime(); // 31. März
eq(S.dateWindow({ field: 'newer_than', text: '7d' }, { now }), { from: now - 7 * 864e5 }, 'newer_than:7d');
eq(new Date(S.dateWindow({ field: 'older_than', text: '1m' }, { now }).to).toDateString(), new Date(2026, 1, 28).toDateString(), 'einen Monat vor dem 31. März ist der 28. Februar');
eq(S.resolveDates('a before:2026-12-24 -after:2026-12-24', { timezone: 'UTC' }),
  `a before:@${Date.UTC(2026, 11, 25)} -after:@${Date.UTC(2026, 11, 24)}`, 'resolveDates heftet Tage an Zeitpunkte');

console.log('Ordner');
const F = [
  { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', delimiter: '/' }, { path: 'INBOX/Rechnungen', name: 'Rechnungen', delimiter: '/' },
  { path: 'INBOX/Rechnungen/2026', name: '2026', delimiter: '/' }, { path: 'Archiv', name: 'Archiv', delimiter: '/' }, { path: 'Archiv/2026', name: '2026', delimiter: '/' },
  { path: 'Gesendet', name: 'Gesendet', specialUse: '\\Sent', delimiter: '/' }, { path: 'Müll', name: 'Müll', specialUse: '\\Trash', delimiter: '/' },
  { path: 'Junk', name: 'Junk', delimiter: '/' }, { path: 'Ablage', name: 'Ablage', specialUse: '\\Archive', delimiter: '/' },
];
const acc = { junkFolder: 'Junk' };
const where = (q, folders = F) => S.resolveFolders(S.splitFolderTerms(q).terms, folders, acc);
eq(where('in:sent').paths, ['Gesendet'], 'in:sent folgt special-use');
eq(where('in:gesendet').paths, ['Gesendet'], 'auch auf Deutsch');
eq(where('in:spam').paths, ['Junk'], 'in:spam folgt der Zuordnung des Kontos');
eq(where('in:archive').paths, ['Ablage'], 'das Stichwort meint den Archivordner');
eq(where('in:"Archiv"').paths, ['Archiv'], 'in Anführungszeichen ist es der Ordner mit diesem Namen');
eq(where('in:2026').paths, ['INBOX/Rechnungen/2026', 'Archiv/2026'], 'ein Name trifft jeden Ordner, der so heißt');
eq(where('in:RECHNUNGEN').paths, ['INBOX/Rechnungen'], 'Groß/klein egal, Unterordner nicht dabei');
ok(!where('in:all').paths.some((p) => p === 'Müll' || p === 'Junk') && where('in:all').paths.length === 7, 'in:all ohne Papierkorb und Spam');
eq(where('in:anywhere').paths.length, 9, 'in:anywhere mit beiden');
ok(!where('-in:sent').paths.includes('Gesendet') && where('-in:sent').paths.length === 6, '-in: allein geht von in:all aus');
eq(where('in:inbox in:sent').paths, ['INBOX', 'Gesendet'], 'mehrere in: sind Alternativen');
eq(where('in:gibtsnicht').unknown, ['gibtsnicht'], 'ein unbekannter Name wird gemeldet');
eq(where('in:rechnungen', [{ path: 'INBOX.Rechnungen', name: 'Rechnungen', delimiter: '.' }]).paths, ['INBOX.Rechnungen'], 'Trennzeichen Punkt');
eq(S.splitFolderTerms('a in:sent "b c"').rest, 'a "b c"', 'der Rest bleibt, wie er getippt wurde');

console.log('eine Nachricht prüfen');
const M = { subject: 'Rechnung für Müller', from: { name: 'Jörg Weiß', address: 'j@x.de' }, to: [{ address: 'me@x.de' }], date: '2026-12-24T10:00:00Z', size: 6000000, seen: false, flagged: true, hasAttachment: true, attachmentNames: 'Rechnung.PDF' };
const hit = (q, m = M) => S.matches(m, S.parse(q), { timezone: 'UTC' });
for (const q of ['MÜLL', 'from:weiß', 'mu\u0308ller', 'larger:5M smaller:6M', 'after:2026-12-24 before:2026-12-24', 'is:unread is:starred has:attachment', 'filetype:pdf filename:rechn', '-from:müller -is:read']) ok(hit(q), 'trifft: ' + q);
for (const q of ['-müller', 'larger:6M', 'before:2026-12-23', 'after:2026-12-25', 'is:read', '-has:attachment', 'filetype:df', '-is:starred']) ok(!hit(q), 'trifft nicht: ' + q);
ok(!hit('larger:1K', { ...M, size: 0 }) && !hit('-larger:1K', { ...M, size: 0 }), 'unbekannte Größe erfüllt weder larger: noch -larger:');
ok(!hit('filetype:pdf', { ...M, attachmentNames: null }) && !hit('-filetype:pdf', { ...M, attachmentNames: null }), 'unbekannte Anhangsnamen ebenso');

console.log('Panel ⇄ Anfrage');
const ctx = { SearchSyntax: S, I18n: { t: (x) => x, lang: () => 'de' }, console, document: {}, matchMedia: () => ({ matches: false }) };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../public/js/advancedSearch.js', import.meta.url), 'utf8') + '\nglobalThis.A = AdvancedSearch;', ctx);
const { parseToForm: toForm, formToQuery: toQuery, formToRules } = ctx.A;
const pick = (f, ...keys) => Object.fromEntries(keys.map((k) => [k, f[k]]));

eq(toQuery({ from: 'Hans "von Berg"', to: 'me@x.de', subject: 'Rechnung', words: 'strom', not: 'mahnung from:shop', size: '1,5', sizeUnit: 'M', period: '1w', attachment: true, unread: true, starred: true, where: 'in:all' }),
  'strom from:Hans from:"von Berg" to:me@x.de subject:Rechnung -mahnung -from:shop larger:1.5M newer_than:1w has:attachment is:unread is:starred in:all', 'jedes Feld wird zu seinem Operator');
eq(toQuery({ from: 'Hans Berg <h@x.de>, ' }), 'from:Hans from:Berg from:h@x.de', 'eine eingefügte Adresse');
eq(toQuery({ words: '"offen', from: 'a b' }), '"offen" from:a from:b', 'eine offene Anführung verschluckt nichts');
eq(toQuery({ period: '1w', date: '2026-12-24' }), 'after:2026-12-17 before:2026-12-31', 'Zeitraum um ein Datum');
eq(toQuery({ period: '1m', date: '2026-03-31' }), 'after:2026-02-28 before:2026-04-30', 'Monate enden am Monatsletzten');
eq(toQuery({ period: 'custom', after: '2026-12-01' }), 'after:2026-12-01', 'von – bis mit nur einer Seite');
eq([toQuery({ size: '' }), toQuery({ size: 'abc' }), toQuery({ size: '700', sizeUnit: 'B', sizeOp: 'smaller' }), toQuery({})], ['', '', 'smaller:700', ''], 'Größe leer, ungültig, in Byte; leeres Formular');
for (const period of ['1d', '3d', '1w', '2w', '1m', '2m', '6m', '1y']) {
  const misses = [];
  for (let d = 0; d < 366; d++) {
    const date = new Date(Date.UTC(2027, 0, 1 + d)).toISOString().slice(0, 10);
    const q = toQuery({ period, date });
    const f = toForm(q);
    if (f.period !== period || toQuery(f) !== q) misses.push(date);
  }
  ok(!misses.length, `${period} um jeden Tag eines Jahres wird wiedererkannt`, misses.slice(0, 5).join());
}
eq(pick(toForm('larger:5M'), 'sizeOp', 'size', 'sizeUnit'), { sizeOp: 'larger', size: '5', sizeUnit: 'M' }, 'larger:5M');
eq(pick(toForm('smaller:1536'), 'sizeOp', 'size', 'sizeUnit'), { sizeOp: 'smaller', size: '1.5', sizeUnit: 'K' }, 'smaller:1536 sind 1,5 KB');
eq(pick(toForm('larger:1000'), 'size', 'sizeUnit'), { size: '1000', sizeUnit: 'B' }, 'krumme Werte bleiben Byte');
eq(toForm('newer_than:7d').period, '1w', 'newer_than:7d ist eine Woche');
eq(pick(toForm('newer_than:5d'), 'period', 'words'), { period: '', words: 'newer_than:5d' }, 'was es im Panel nicht gibt, bleibt bei den Wörtern');
eq(pick(toForm('after:2026-12-01 before:2026-12-24'), 'period', 'after', 'before'), { period: 'custom', after: '2026-12-01', before: '2026-12-24' }, 'freie Spanne');
eq(pick(toForm('a -b -"c d" -from:e -has:attachment'), 'words', 'not'), { words: 'a', not: 'b "c d" from:e has:attachment' }, 'alles Ausgeschlossene steht unter „Enthält nicht“');
eq(toForm('in:"INBOX/Rechnungen" x').where, 'in:"INBOX/Rechnungen"', 'der Ordner');
const ident = (q) => S.tokens(q).map((t) => [t.sign === '-', t.field, t.text.toLowerCase()].join()).sort().join('|');
for (const q of ['hallo welt', '+pflicht -raus', 'from:a from:b to:"c d" subject:e', 'body:text filename:x filetype:pdf older_than:1y is:read', 'larger:1K smaller:5M larger:2K',
  'after:2026-12-01 newer_than:1w', 'is:unread is:starred has:attachment in:sent in:inbox', '-is:unread -in:spam -larger:5M', '10:30 http://x.de/?a=b', 'from:"-minus" subject:"x']) {
  const once = toQuery(toForm(q));
  ok(toQuery(toForm(once)) === once, 'stabil: ' + q, once);
  if (!/pflicht|subject:"x|newer_than/.test(q)) ok(ident(once) === ident(q), 'verliert nichts: ' + q, once);
}

console.log('Ein Ordner mit seinen Unterordnern');
{
  const f = (path, specialUse, more) => ({ path, specialUse, delimiter: '.', ...more });
  const tree = [f('INBOX'), f('INBOX.Rechnungen'), f('INBOX.Rechnungen.2026'), f('INBOX.Archiv'), f('INBOX.Archiv.Kunden'), f('INBOX.Archiv.Kunden.Meyer'),
    f('INBOX.Papierkorb', '\\Trash'), f('INBOX.Papierkorb.alt'), f('INBOX.Gesendet'), f('INBOX.Weg', null, { hidden: true }), f('INBOX.Rechnungen-alt')];
  const own = { archiveFolder: 'INBOX.Archiv', sentFolder: 'INBOX.Gesendet' };
  eq(S.withSubfolders('INBOX.Archiv', tree, own), ['INBOX.Archiv', 'INBOX.Archiv.Kunden', 'INBOX.Archiv.Kunden.Meyer'], 'das Archiv');
  eq(S.withSubfolders('INBOX.Rechnungen', tree, own), ['INBOX.Rechnungen', 'INBOX.Rechnungen.2026'], 'ein ähnlicher Name gehört nicht dazu');
  eq(S.withSubfolders('INBOX', tree, own), ['INBOX', 'INBOX.Rechnungen', 'INBOX.Rechnungen.2026', 'INBOX.Rechnungen-alt'], 'der Posteingang ohne Archiv, Papierkorb, Gesendet und Ausgeblendetes');
  eq(S.withSubfolders('INBOX.Papierkorb', tree, own), ['INBOX.Papierkorb', 'INBOX.Papierkorb.alt'], 'der Papierkorb selbst');
  eq(S.withSubfolders('Unbekannt', [], undefined), ['Unbekannt'], 'ohne Ordnerliste nur er selbst');
}

console.log('Panel → Filter');
eq(formToRules({ from: 'a', words: 'b filetype:pdf', not: 'c subject:d', size: '2', sizeUnit: 'M', attachment: true, period: '1w', where: 'in:sent' }), {
  rules: [{ field: 'from', op: 'contains', value: 'a' }, { field: 'content', op: 'contains', value: 'b' }, { field: 'content', op: 'notContains', value: 'c' },
    { field: 'subject', op: 'notContains', value: 'd' }, { field: 'size', op: 'greater', value: '2048' }],
  dropped: ['filetype:pdf', 'With attachment', 'Period', 'Search in'],
}, 'Regeln, und was ein Filter nicht kann, wird benannt');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
