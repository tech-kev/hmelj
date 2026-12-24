// Somebody else's 401 is not ours.
//
// A CardDAV server refusing a password, a Microsoft sign-in that ran out: the
// error carries 401, and /api used to answer the browser with it. There a 401
// means "you are not signed in to Hmelj" (public/js/api.js), so mistyping the
// password of an address book threw the user out to the login page without a word.
//
//   node test/foreign-401-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { startMockDav } from './mock-dav-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-401-'));
const port = await freePort();
const dav = await startMockDav(await freePort());
const app = await startHmelj({ dataDir, port });
let cookie = '';
const call = async (method, url, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
  const set = r.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, body: await r.json() };
};
try {
  await call('POST', '/api/signup', { username: 'ana', password: 'ana-geheim-1' });
  for (const [what, url] of [['address book', '/api/contact-sources/discover'], ['calendar', '/api/calendars/discover']]) {
    const kind = what === 'calendar' ? 'caldav' : 'carddav';
    const r = await call('POST', url, { kind, url: dav.url, username: dav.username, password: 'falsch' });
    ok(r.status === 424, `${what}: a refused password is not answered with 401`, String(r.status));
    ok(/rejected the credentials/.test(r.body.error), 'and the reason arrives', JSON.stringify(r.body));
  }
  ok((await call('GET', '/api/contacts')).status === 200, 'the session is untouched');
  cookie = '';
  ok((await call('GET', '/api/contacts')).status === 401, 'without a session it still is 401');
} finally {
  app.close(); await dav.stop();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
