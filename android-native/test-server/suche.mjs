// Vergleichswerte für SearchSyntaxTest: Was versteht die Weboberfläche unter einer Suche, und
// welche Mails findet der Server damit? Beides kommt aus dem echten Code (public/js/searchSyntax.js
// und server/cache.js), nichts davon ist hier nachgebaut.
//
//   TZ=Europe/Berlin node --openssl-legacy-provider android-native/test-server/suche.mjs
//
// Neu erzeugen, sobald sich die Suchsprache ändert. Alle Adressen sind erfunden.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (new Date(2026, 6, 1).getTimezoneOffset() !== -120) throw new Error('Bitte mit TZ=Europe/Berlin starten');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-suche-'));
Object.assign(process.env, { DATA_DIR: tmp, CACHE_DIR: tmp, CACHE_ENABLED: 'true', HMELJ_SECRET: 'nur-fuer-den-vergleich' });
const cache = await import('../../server/cache.js');
await import('../../public/js/searchSyntax.js');
const S = globalThis.SearchSyntax;

// Zerlegung
const inputs = [
  'rechnung', '  zwei   wörter ', '"genau so"', '"nicht geschlossen  ', '-weg', '+da', '-', '+', '""', '-""', 'from:anna', 'FROM:Anna', 'from:"Anna Beispiel"', '-from:anna', 'from:', 'from: anna', 'from:"',
  'to:team@beispiel.example', 'subject:"Re: Angebot"', 'body:vertrag', 'filetype:pdf', 'filetype:.pdf', 'filename:plan', 'has:attachment', 'has:ATTACHMENT', 'has:geld', '-has:attachment',
  'is:unread', 'is:Read', 'is:flagged', 'is:starred', 'is:kaputt', 'larger:5M', 'larger:1,5mb', 'larger:1.5GB', 'smaller:500K', 'smaller:2048', 'larger:viel', 'larger:99999999999999G', 'smaller:10b',
  'before:2026-12-24', 'after:24.12.2026', 'after:2026/2/3', 'before:2026-02-30', 'after:1899-01-01', 'before:@1700000000000', 'after:@x', 'newer_than:7d', 'older_than:2W', 'newer_than:0d', 'newer_than:3m', 'older_than:1y', 'newer_than:7',
  'in:posteingang', 'in:"Archiv"', '-in:spam in:all', 'in:" "', 'in:ÜBERALL', 'um 10:30', 'https://beispiel.example/a?b=c', 'foo:bar', 'foo:"bar baz"', 'foo:"bar', 'a"b"c', 'x-y', 'c++', '10:30', 'Müller-Lüdenscheid', 'from:anna subject:x -is:read "a b" in:sent',
  'from:"Anna" has:attachment larger:1M after:2026-01-01 -body:"kein Bedarf" rest', 'geschütztes\u00a0Leerzeichen', 'u\u0308ber', '\u201eAnführung\u201c', "l'été", '-\u201ex\u201c', '--weg', '-+weg', 'from:-anna', 'in:2026 -in:2026',
];
const now = Date.parse('2026-12-31T22:45:00Z');
const plain = (terms) => terms.map(({ field, text }) => ({ field, text }));
const syntax = inputs.map((input) => {
  const { required, excluded } = S.parse(input);
  const { terms, rest } = S.splitFolderTerms(input);
  return { input, required: plain(required), excluded: plain(excluded), folders: terms, rest };
});
const sizes = ['5M', '5 M', '500k', '1,5MB', '1.5G', '2048', '0', '', 'M', '-1', '1e3', '12345678901234567890', ' 7kb ', '1.', '10B'].map((text) => ({ text, bytes: S.parseSize(text) }));
const days = ['2026-12-24', '2026-2-3', '2026/12/24', '2026-12/24', '24.12.2026', '4.2.2026', '2026-02-30', '29.02.2028', '29.02.2027', '24.12.26', '2026', '1900-01-01', '1899-12-31', ' 2026-12-24 ', '2026-13-01', '2026-00-10'].map((text) => {
  const day = S.parseDay(text);
  return { text, day: day && [day.y, day.m, day.d].join('-') };
});
const windows = [];
for (const at of [now, Date.parse('2026-03-31T10:00:00Z'), Date.parse('2026-03-29T00:30:00Z'), Date.parse('2028-02-29T12:00:00Z'), Date.parse('2026-10-25T01:30:00Z')]) {
  for (const [field, text] of [['after', '2026-12-24'], ['before', '24.12.2026'], ['after', '2026-03-29'], ['before', '2026-03-29'], ['before', '2026-10-25'], ['before', '2026-12-31'], ['after', '@5'], ['before', '@5'],
    ['newer_than', '1d'], ['older_than', '2w'], ['newer_than', '1m'], ['older_than', '13m'], ['newer_than', '1y'], ['older_than', '10y'], ['newer_than', '4m']]) {
    windows.push({ now: at, field, text, ...S.dateWindow({ field, text }, { now: at }) });
  }
}

// Ordner
const f = (p, specialUse = null, rest = {}) => ({ path: p, name: p.split(/[./]/).pop(), specialUse, delimiter: '/', parent: null, hidden: false, ...rest });
const dot = (p, specialUse = null, rest = {}) => f(p, specialUse, { delimiter: '.', parent: p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : null, ...rest });
const slash = (p, specialUse = null, rest = {}) => f(p, specialUse, { parent: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null, ...rest });
const accounts = [
  { name: 'punkt', account: { sentFolder: 'INBOX.Sent', draftsFolder: 'INBOX.Drafts', trashFolder: 'INBOX.Trash', junkFolder: 'INBOX.Junk', archiveFolder: 'INBOX.Ablage' }, folders: [
    dot('INBOX'), dot('INBOX.Sent', '\\Sent'), dot('INBOX.Drafts', '\\Drafts'), dot('INBOX.Trash', '\\Trash'), dot('INBOX.Junk', '\\Junk'), dot('INBOX.Ablage'), dot('INBOX.Ablage.2026'), dot('INBOX.Ablage.2025'),
    dot('INBOX.Rechnungen'), dot('INBOX.Rechnungen.2026'), dot('INBOX.Versteckt', null, { hidden: true }), dot('INBOX.Archiv')] },
  { name: 'gmail', account: { sentFolder: '[Gmail]/Gesendet', draftsFolder: '', trashFolder: '', junkFolder: '', archiveFolder: '' }, folders: [
    slash('INBOX', '\\Inbox'), slash('[Gmail]/Alle Nachrichten', '\\All'), slash('[Gmail]/Gesendet', '\\Sent'), slash('[Gmail]/Papierkorb', '\\Trash'), slash('[Gmail]/Spam', '\\Junk'),
    slash('[Gmail]/Markiert', '\\Flagged'), slash('[Gmail]/Wichtig', '\\Important'), slash('[Gmail]/Entwürfe', '\\Drafts'), slash('Reise'), slash('Reise/2026')] },
  { name: 'schlicht', account: { sentFolder: 'Ausgang', draftsFolder: '', trashFolder: 'Müll', junkFolder: '', archiveFolder: '' }, folders: [
    slash('Inbox'), slash('Ausgang'), slash('Müll'), slash('Sent Items', '\\Sent'), slash('Projekte'), slash('Projekte/Haus'), slash('Projekte/Haus/Spam')] },
];
const places = ['in:inbox', 'in:Posteingang', 'in:sent', 'in:gesendet', 'in:drafts', 'in:papierkorb', 'in:spam', 'in:"spam"', 'in:archiv', 'in:"Archiv"', 'in:all', 'in:anywhere', 'in:2026', 'in:rechnungen', 'in:Ablage/2026', 'in:"/INBOX/Ablage/2026/"', 'in:INBOX.Ablage',
  'in:reise', 'in:reise/2026', '-in:spam', '-in:2026', 'in:all -in:sent', 'in:inbox in:sent', 'in:haus', 'in:projekte -in:haus', 'in:gibtsnicht', 'in:gibtsnicht in:inbox', '-in:gibtsnicht', 'in:überall -in:papierkorb', 'in:"Sent Items"', 'in:Alle', 'in:"[Gmail]/Spam"'];
const folders = accounts.flatMap(({ name, account, folders: list }) => places.map((query) => {
  const r = S.resolveFolders(S.splitFolderTerms(query).terms, list, account);
  return { account: name, query, paths: r.paths, unknown: r.unknown };
}));

// Treffer. Der Zufall ist jedes Mal derselbe.
let seed = 20261231;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
const pick = (list) => list[rnd(list.length)];
const people = [['Anna Beispiel', 'anna@beispiel.example'], ['Bernd Müller', 'b.mueller@firma.example'], ['', 'noreply@laden.example'], ['Team Nord', 'team-nord@firma.example'], ['Özlem "Oz" Kaya', 'oezlem@beispiel.example']];
const words = ['Rechnung', 'Jahresabrechnung', 'Angebot', 'Müller', 'Lieferung', 'Termin', 'C++', 'Haus-Nr.', '100 %', 'Vertragsentwurf', 'Straße', 'straßenfest', 'foo_bar', 'Größe'];
const bodies = ['bitte', 'überweisen', 'kein Bedarf', 'Kündigung', 'Treffpunkt', 'am Bahnhof', 'Rechnung', 'E-Mail', 'foo_bar', 'Anlage', 'vielen Dank', 'Angebotsfrist', '3.14', "l'eau"];
const files = [' plan.pdf ', ' plan.pdf bild.JPG ', ' notiz-pdf.txt ', ' tabelle.docx ', ' tabelle.doc ', ' ohneendung '];
const mails = Array.from({ length: 160 }, (_, i) => {
  const [name, address] = pick(people);
  const hasAttachment = rnd(3) === 0;
  const named = rnd(5) > 0;
  const base = Date.parse('2026-12-31T12:00:00Z');
  return {
    uid: String(i + 1),
    subject: `${pick(words)} ${pick(words)}`,
    from: { name, address },
    to: Array.from({ length: rnd(3) }, () => { const [n, a] = pick(people); return { name: n, address: a }; }),
    date: rnd(20) === 0 ? null : new Date(base - rnd(500) * 86400e3 * 0.9).toISOString(),
    size: rnd(10) === 0 ? 0 : rnd(4) === 0 ? 1048576 * (1 + rnd(8)) : 1000 + rnd(600000),
    seen: rnd(2) === 0, flagged: rnd(5) === 0,
    hasAttachment, ...(hasAttachment ? (named ? { attachmentNames: pick(files) } : {}) : { attachmentNames: '' }),
    body: `${pick(bodies)} ${pick(bodies)}\n${pick(bodies)}.`,
  };
});
const U = 'u', A = 'a', BOX = 'INBOX';
cache.upsertMessages(U, A, BOX, null, mails.map(({ body, ...m }) => m));
for (const m of mails) cache.indexMessageContent(cache.saveMessageContent(U, A, BOX, m.uid, { subject: m.subject, text: m.body }, 1), { body: m.body, subject: m.subject, sender: m.from.address });

const atoms = [...words, ...bodies, 'rechnung', 'mueller', 'abrechnung', 'fest', 'haus-nr', 'foo_', 'nord', 'firma.example', '"kein bedarf"', '"100 %"', '"Anna Beispiel"', 'bahnh',
  ...['anna', 'müller', 'firma', '"team nord"', 'laden.example', 'zzz'].map((x) => `from:${x}`), ...['anna', 'nord', '"oz"', 'beispiel.example'].map((x) => `to:${x}`),
  ...['rechnung', '"c++"', 'straße', '"müller angebot"'].map((x) => `subject:${x}`), ...['rechnung', 'bedarf', '"am bahnhof"', 'angebot', 'foo_bar', 'kündig', '3.14'].map((x) => `body:${x}`),
  'filetype:pdf', 'filetype:doc', 'filetype:jpg', 'filetype:txt', 'filetype:.docx', 'filename:plan', 'filename:tabelle.doc', 'filename:pdf', 'has:attachment', 'is:unread', 'is:read', 'is:starred', 'is:flagged',
  'larger:1M', 'larger:300K', 'smaller:100K', 'smaller:3M', 'after:2026-06-01', 'before:2026-06-01', 'before:31.12.2025', 'after:@1780000000000', 'before:@1780000000000', 'foo:bar', 'is:kaputt'];
const quoteIt = (a) => (/\s/.test(a) && !a.includes('"') ? `"${a}"` : a);
const queries = new Set();
for (const a of atoms) { queries.add(quoteIt(a)); queries.add(`-${quoteIt(a)}`); }
for (let i = 0; i < 400; i++) queries.add(Array.from({ length: 2 + rnd(3) }, () => (rnd(3) === 0 ? '-' : '') + quoteIt(pick(atoms))).join(' '));

// Was nur der Text weiß, weiß allein der Server. Bei allem anderen müssen Server und Browser dasselbe sagen.
const hits = [...queries].map((query) => {
  const found = cache.queryFolder(U, A, BOX, { q: query, indexed: true, pageSize: 1000 }).messages.map((m) => Number(m.uid)).sort((a, b) => a - b);
  const parsed = S.parse(query);
  const inHead = [...parsed.required, ...parsed.excluded].every((t) => t.field && t.field !== 'body');
  if (inHead) {
    const browser = mails.filter((m) => S.matches(m, parsed)).map((m) => Number(m.uid));
    if (browser.join() !== found.join()) throw new Error(`Server und Browser uneins: ${query}\n  Server  ${found}\n  Browser ${browser}`);
  }
  return { query, uids: found };
});

const target = path.join(import.meta.dirname, '../app/src/test/resources/suche.json');
fs.writeFileSync(target, JSON.stringify({ syntax, sizes, days, windows, accounts, folders, mails, hits }, null, 0).replaceAll('},{', '},\n{') + '\n');
console.log(`${syntax.length} Eingaben, ${windows.length} Zeitfenster, ${folders.length} Ordnerfragen, ${mails.length} Mails, ${hits.length} Suchen, zusammen ${hits.reduce((n, h) => n + h.uids.length, 0)} Treffer`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);
