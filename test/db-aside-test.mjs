// Lange Datenbankarbeit hält den Server nicht an (server/dbAside.js).
//
// Die Summe über alle gespeicherten Mails las auf einer langsamen Platte anderthalb
// Minuten lang, im Serverprozess: Solange kam auf nichts eine Antwort.
//
//   node test/db-aside-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-da-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir;
const { dbAside } = await import('../server/dbAside.js');
const cache = await import('../server/cache.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const file = path.join(dir, 'cache.sqlite'), wal = () => fs.statSync(`${file}-wal`).size;
const aside = dbAside(file);

console.log('eine Abfrage, die dauert');
const LONG = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) SELECT COUNT(*) AS n FROM n';
let longest = 0, last = performance.now();
await aside.all(LONG, 10); // der Thread läuft
last = performance.now();
const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
const from = performance.now();
const [{ n }] = await aside.all(LONG, 8_000_000);
const took = performance.now() - from;
clearInterval(beat);
ok(n === 8_000_000, 'hat ihr Ergebnis');
ok(took > 300 && longest < took / 2, 'und hält den Hauptprozess nicht an', `${Math.round(took)} ms, längste Pause ${Math.round(longest)} ms`);

console.log('\nwas im Hauptprozess geschrieben wurde');
cache.saveMessageContent('u', 'a', 'INBOX', 1, { subject: 's', text: 'x'.repeat(3e6) }, 3e6);
ok((await aside.all('SELECT SUM(size) AS b FROM message_content WHERE user_key=?', 'u'))[0].b === 3e6, 'sieht der Thread sofort');
let error;
await aside.all('SELECT nichts FROM nirgends').catch((e) => { error = e; });
ok(/no such table/.test(error?.message), 'ein Fehler kommt als Fehler zurück', String(error));

console.log('\ndie Schreibvorgänge kommen in die Datei');
const before = fs.statSync(file).size;
ok(wal() > 3e6, 'erst stehen sie im WAL');
aside.checkpoint();
for (let i = 0; i < 100 && fs.statSync(file).size < before + 3e6; i++) await new Promise((r) => setTimeout(r, 50));
ok(fs.statSync(file).size >= before + 3e6, 'der Thread überträgt sie');

console.log('\ndie Obergrenze für gespeicherte Mails');
const asked = [], prepare = Object.getPrototypeOf(cache.db).prepare;
Object.getPrototypeOf(cache.db).prepare = function (sql) { asked.push(sql); return prepare.call(this, sql); };
ok(cache.contentOverBudget(1e6, 1e9) === false, 'eine kleine Datei liegt darunter');
cache.contentOverBudget(1e6, 2e6);
for (let i = 0; i < 100 && !cache.contentOverBudget(1e6, 2e6); i++) await new Promise((r) => setTimeout(r, 50));
ok(cache.contentOverBudget(1e6, 2e6) === true, 'zu viel wird erkannt');
ok(cache.contentOverBudget(1e6, 4.5e6) === false, 'gezählt wird der Inhalt, nicht die Datei');
ok(!asked.some((q) => /SUM\(/.test(q)), 'zusammengezählt wird nie im Hauptprozess', asked.join('; '));

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
