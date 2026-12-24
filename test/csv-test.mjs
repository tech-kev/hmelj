// The contacts importer reads files other programs wrote (public/js/csv.js).
//
// What is guarded here is mostly the ENCODING: "CSV" out of a European Excel is
// Windows-1252, its "Unicode text" is UTF-16, and reading either as UTF-8 saved
// "M�ller" into the address book without a word.
//
//   node test/csv-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/csv.js'), 'utf8'), { window, TextDecoder, Uint8Array });
const { Csv } = window;

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const bytes = (b) => Uint8Array.from(b).buffer;

console.log('encodings');
const text = 'Name;E-Mail\r\nJürgen Müßig;j@example.com\r\n';
ok(Csv.decode(bytes(Buffer.from(text, 'utf8'))) === text, 'UTF-8');
ok(Csv.decode(bytes(Buffer.from(text, 'latin1'))) === text, 'Windows-1252 / Latin-1');
ok(Csv.decode(bytes([0x80])) === '€', 'and its own characters, not Latin-1\'s');
ok(Csv.parse(Csv.decode(bytes(Buffer.from('\ufeff' + text, 'utf16le')))).rows[1][0] === 'Jürgen Müßig', 'UTF-16 with a BOM');
ok(Csv.parse(Csv.decode(bytes(Buffer.from('\ufeff' + text, 'utf8')))).rows[0][0] === 'Name', 'a UTF-8 BOM does not stick to the first header');

console.log('fields');
const p = Csv.parse('"Kralj, Simona";s@example.com;"zwei\nZeilen und ""Zitat"""\n');
ok(p.delimiter === ';' && p.rows.length === 1, 'separator counted outside quotes, line break inside them');
ok(p.rows[0][2] === 'zwei\nZeilen und "Zitat"', 'doubled quotes');
ok(Csv.parse('a\tb\n1\t2').delimiter === '\t', 'tab');
ok(!Csv.looksLikeHeader(['Ana', 'ana@example.com']) && Csv.looksLikeHeader(['Name', 'Mail']), 'header or data');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
