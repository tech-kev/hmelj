// Der Nur-Text-Teil einer Mail (public/js/plainText.js): Tabellenzellen kleben
// nicht zusammen, und der Text hängt nicht davon ab, ob das Fenster zu sehen ist.
//
//   node test/plain-text-test.mjs
import fs from 'node:fs';
import { parseDocument } from 'htmlparser2';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const { of, rowLine } = new Function(`${read('../public/js/plainText.js')}\nreturn PlainText;`)();
let pass = 0, fail = 0;
const eq = (html, want, m) => { const got = of(parseDocument(html)); if (got === want) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log(`  ✗ ${m} — ${JSON.stringify(got)} statt ${JSON.stringify(want)}`); } };
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + ' — ' + JSON.stringify(e)); } };

console.log('Tabellen');
eq('<p>Hallo</p><table><tr><th>Artikel</th><th>Preis</th></tr><tr><td>Apfel</td><td>1,20</td></tr></table><p>Ende</p>', 'Hallo\n\nArtikel\tPreis\nApfel\t1,20\n\nEnde', 'Zellen durch Tabulator getrennt, je Zeile eine Zeile');
eq('<table><tbody><tr><td><div>Birne</div></td><td><p>2,30</p></td></tr></tbody></table>', 'Birne\t2,30', 'auch wenn in den Zellen Blöcke stehen');
eq('<table><tr><td>a</td><td></td><td>c</td></tr></table>', 'a\t\tc', 'eine leere Zelle verschiebt die Spalten nicht');
eq('<table><tr><td><p>links</p><p>mehr</p></td><td>rechts</td></tr></table>', 'links\n\nmehr\nrechts', 'mehrzeilige Zellen (Layout) stehen untereinander');
eq('<table><tr><td><table><tr><td>1</td><td>2</td></tr></table></td></tr></table>', '1\t2', 'Tabelle in der Tabelle');

console.log('\nalles andere');
eq('<div>a</div><div><br></div><div>b</div>', 'a\n\nb', 'eine leere Zeile ist eine leere Zeile');
eq('<div>a<br></div><div>b</div>', 'a\nb', 'der Umbruch am Blockende zählt nicht doppelt');
eq('x<br>y<br><br>z', 'x\ny\n\nz', 'Umbrüche');
eq('<p>eins</p>\n  <p>zwei</p><div>drei</div>', 'eins\n\nzwei\n\ndrei', 'Absätze');
eq('<div>a <b>b</b>  c&nbsp;d</div>', 'a b c\u00a0d', 'Leerraum');
eq('<pre>a\n  b</pre>c', 'a\n  b\nc', 'vorformatiert bleibt, wie es ist');
eq('<ul><li>a</li><li>b</li></ul>', 'a\nb', 'Listen');
eq('<style>p{}</style><div style="display:none">Vorschau</div>da', 'da', 'was man nicht sieht, steht nicht im Text');
eq('', '', 'nichts bleibt nichts');
ok(rowLine(['A', ' B\n']) === 'A\tB' && rowLine(['a\nb', 'c']) === 'a\nb\nc', 'dieselbe Regel beim Umschalten auf Nur-Text');
ok(read('../public/js/compose.js').includes('text: PlainText.of(ed)') && !/text: ed\.innerText/.test(read('../public/js/compose.js')), 'und das Verfassen-Fenster fragt nicht mehr den Bildschirm');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
