// Eine einzelne Mail hält den Server nicht an. Was er in ihr sucht, darf mit ihrer Größe
// wachsen, nicht mit deren Quadrat: Node arbeitet in einem Strang, in der Zeit bekommt
// niemand eine Antwort.
//
//   node test/mail-stall-test.mjs
import { readAuthResults, parseAuthResultsHeader } from '../server/authResults.js';
import { parseListUnsubscribe } from '../server/unsubscribe.js';
import { collapseQuotedHtml, QUOTE_CLASS } from '../server/quoteCollapse.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
/** Großzügig für einen vollen Rechner. Vor der Änderung dauerte jeder Fall über 10 s. */
const LIMIT = 3000;
const quick = (name, run) => {
  const started = Date.now();
  const result = run();
  ok(Date.now() - started < LIMIT, name, `${Date.now() - started} ms`);
  return result;
};

console.log('Kopfzeilen');
const word = 'a'.repeat(100e3);
quick('ein langes Wort in Received-SPF', () => readAuthResults([{ key: 'received-spf', line: `Received-SPF: pass ${word}` }]));
quick('und in Authentication-Results', () => parseAuthResultsHeader(`mx.example; spf=pass ${word}`));
const props = parseAuthResultsHeader('mx.example; dkim=pass header.d=a.example header.s="x y";spf=fail smtp.mailfrom=b@c.example').methods;
ok(props.dkim['header.d'] === 'a.example' && props.dkim['header.s'] === 'x y' && props.spf['smtp.mailfrom'] === 'b@c.example', 'gelesen wird dasselbe wie immer', JSON.stringify(props));
quick('viele < in List-Unsubscribe', () => parseListUnsubscribe('<'.repeat(100e3)));
ok(parseListUnsubscribe('<<https://a.example/ab>, <mailto:ab@a.example>')?.http === 'https://a.example/ab', 'eine Adresse dahinter wird gefunden');

console.log('Zitate');
const nested = quick('ein Megabyte in dreihundert Kästen', () => collapseQuotedHtml(
  `${'<div>'.repeat(300)}${'<p>Ein Absatz mit etwas Text darin.</p>'.repeat(26e3)}${'</div>'.repeat(300)}`));
ok(!nested.collapsed, 'darin ist kein Zitat');
quick('viele leere Kästen in Kästen', () => collapseQuotedHtml(`${'<div>'.repeat(300)}${'<div><b></b></div>'.repeat(30e3)}${'</div>'.repeat(300)}`));
const quote = `<div><b>Von:</b> Anna<br><b>Gesendet:</b> heute<br></div><p>${'Alter Text. '.repeat(30)}</p>`;
const deep = quick('ein Zitat ganz innen', () => collapseQuotedHtml(
  `<p>${'Neuer Text. '.repeat(10)}</p>${'<div> '.repeat(300)}${quote}${'<p>Noch mehr alter Text.</p>'.repeat(20e3)}${'</div>'.repeat(300)}`));
ok(deep.collapsed && deep.html.indexOf(QUOTE_CLASS) < deep.html.indexOf('Von:') && deep.html.indexOf('Neuer Text') < deep.html.indexOf(QUOTE_CLASS), 'wird mitsamt den Kästen darum eingeklappt');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
