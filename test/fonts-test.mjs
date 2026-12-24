// Uploaded fonts (server/fonts.js): what is accepted, and under which name.
//
//   node test/fonts-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-fonts-'));
Object.assign(process.env, { DATA_DIR: dir, CACHE_DIR: dir, CACHE_ENABLED: 'false', LOG: 'error' });
const { uploadFontStyle, listFonts } = await import(new URL('../server/fonts.js', import.meta.url).href);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const file = (originalname, bytes) => ({ originalname, mimetype: 'application/octet-stream', buffer: Buffer.from(bytes, 'latin1') });
const refused = (meta, f) => { try { uploadFontStyle(meta, f); return ''; } catch (e) { return e.message; } };

const f = uploadFontStyle({ family: 'Möwe Straße', style: 'regular' }, file('a.ttf', '\x00\x01\x00\x00rest'));
ok(f.family === 'Möwe Straße', 'umlauts stay in the family name', f.family);
uploadFontStyle({ familyId: f.id, family: 'Möwe Straße', style: 'bold' }, file('b.woff2', 'wOF2rest'));
ok(listFonts().length === 1 && listFonts()[0].styles.bold.endsWith('bold.woff2'), 'a second style joins the family');
ok(uploadFontStyle({ family: 'a"b;}c', style: 'regular' }, file('a.otf', 'OTTO')).family === 'abc', 'nothing that could end a CSS string does');
ok(/not a font/.test(refused({ family: 'Text', style: 'regular' }, file('t.ttf', 'just text'))), 'a file that only calls itself a font is refused');
ok(/not a font/.test(refused({ family: 'Text', style: 'regular' }, file('t.ttf', ''))), 'an empty one, too');
ok(/Unsupported/.test(refused({ family: 'Text', style: 'regular' }, file('t.txt', 'OTTO'))), 'and another extension');
ok(!listFonts().some((x) => x.family === 'Text'), 'and leaves no empty family behind');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
