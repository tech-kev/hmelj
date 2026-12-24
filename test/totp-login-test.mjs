// The second factor at login (server/session.js#verifySecondFactor): each code,
// from the authenticator or the recovery list, works once.
//
//   node test/totp-login-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-totp-'));
Object.assign(process.env, { DATA_DIR: dir, CACHE_DIR: dir, CACHE_ENABLED: 'false', LOG: 'error' });
const s = await import(new URL('../server/session.js', import.meta.url).href);
const { generateSecret, codeAt } = await import(new URL('../server/totp.js', import.meta.url).href);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const user = s.createUser('eva', 'geheim123');
const secret = generateSecret();
s.enableTotp(user.id, secret, ['BCDFG-HJKMN']);
const now = Math.floor(Date.now() / 30000);

ok(s.verifySecondFactor(user.id, codeAt(secret, now + 5)) === false, 'a wrong code is refused');
ok(s.verifySecondFactor(user.id, codeAt(secret, now)) === true, 'the current code signs in');
ok(s.verifySecondFactor(user.id, codeAt(secret, now)) === 'used', 'the same code again does not');
ok(s.verifySecondFactor(user.id, codeAt(secret, now - 1)) === 'used', 'nor does an older one, still inside the clock window');
ok(s.verifySecondFactor(user.id, codeAt(secret, now + 1)) === true, 'the next one does');
ok(s.verifySecondFactor(user.id, 'bcdfghjkmn') === true, 'a recovery code signs in');
ok(s.verifySecondFactor(user.id, 'BCDFG-HJKMN') === false, 'once');
s.enableTotp(user.id, secret, []);
ok(s.verifySecondFactor(user.id, codeAt(secret, now + 1)) === true, 'setting it up again starts afresh');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
