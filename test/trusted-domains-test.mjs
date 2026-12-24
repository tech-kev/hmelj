// "Trusted domains" as people type them (server/trustedDomains.js).
//
//   node test/trusted-domains-test.mjs
import { trustedDomain, trustedDomains } from '../server/trustedDomains.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

for (const line of ['bilder.example', 'Bilder.Example', ' bilder.example ', 'https://Bilder.Example/pfad?x=1', '@bilder.example',
  'newsletter@bilder.example', '*.bilder.example', '.bilder.example', 'bilder.example.', 'http://bilder.example:8080/']) {
  ok(trustedDomain(line) === 'bilder.example', JSON.stringify(line), trustedDomain(line));
}
for (const line of ['', '   ', '*', '*.', '@', 'https://', null, undefined]) {
  ok(!trustedDomain(line) || trustedDomain(line) === '*', `${JSON.stringify(line)} trusts nothing`, trustedDomain(line));
}
ok(JSON.stringify(trustedDomains(['', 'A.example', '@'])) === '["a.example"]', 'empty lines never reach the comparison');
ok(trustedDomains(undefined).length === 0, 'no list at all');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
