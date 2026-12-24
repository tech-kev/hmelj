// Eine große Datei blockiert die Oberfläche nicht (public/js/bigBody.js): Der
// Rumpf der Anfrage entsteht in Häppchen und ist Byte für Byte dasselbe JSON.
//
//   node test/big-body-test.mjs
import fs from 'node:fs';
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const B = new Function(`${read('../public/js/bigBody.js')}\nreturn BigBody;`)();
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e).slice(0, 300) : '')); } };

const big = 'QUJD'.repeat(600_000), odd = ('"\\\n\u2028ü😀' + 'x').repeat(120_000);
const mail = { subject: 'Hallo "du" \\ hmelj-part-', html: '<b>ü</b>', leer: undefined, attachments: [
  { filename: 'klein.txt', contentBase64: 'QQ==' }, { filename: 'groß.bin', contentBase64: big }, { filename: 'krumm', contentBase64: odd }, { filename: 'nochmal.bin', contentBase64: big }] };
ok(!B.needs({ to: 'x' }) && !B.needs(null) && !B.needs({ attachments: [{ contentBase64: 'QQ==' }] }) && B.needs(mail), 'nur für große Anhänge');
let turns = 0; const tick = setInterval(() => turns++, 0);
const blob = await B.build(mail);
clearInterval(tick);
ok(JSON.stringify(JSON.parse(await blob.text())) === JSON.stringify(mail), 'was ankommt, ist genau die Mail');
ok(blob.type === 'application/json', 'und JSON');
ok(turns > 2, 'dazwischen kommt anderes dran', turns);
const late = B.build(mail); mail.attachments.pop(); mail.subject = 'geändert';
const sent = JSON.parse(await (await late).text());
ok(sent.attachments.length === 4 && sent.subject.startsWith('Hallo'), 'eine Änderung währenddessen ändert nicht, was gesendet wird');

const fp = B.fingerprint(mail);
ok(fp.length < 2000 && fp === B.fingerprint({ ...mail }), 'der Vergleich „geändert?“ bleibt klein');
ok(fp !== B.fingerprint({ ...mail, html: '<b>u</b>' }) && fp !== B.fingerprint({ ...mail, attachments: mail.attachments.slice(0, 2) })
  && fp !== B.fingerprint({ ...mail, attachments: mail.attachments.map((a) => (a.contentBase64 === big ? { ...a, contentBase64: 'QUJE' + big.slice(4) } : a)) }), 'und merkt jede Änderung');
const api = read('../public/js/api.js'), html = read('../public/index.html');
ok(api.includes('BigBody.build(body)') && html.indexOf('js/bigBody.js') < html.indexOf('js/api.js'), 'die API-Schicht benutzt ihn');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
