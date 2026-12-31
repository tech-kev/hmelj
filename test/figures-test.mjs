// Zahlen, die lange zusammengezählt werden (Einstellungen: Speicher, Volltextsuche), halten
// keine Anfrage auf: Der Server sagt rechtzeitig „noch nicht“, die Seite fragt weiter.
//
//   node test/figures-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { startHmelj, api, freePort } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const read = (f) => fs.readFileSync(new URL(`../public/js/${f}`, import.meta.url), 'utf8');

console.log('in der App');
{
  const answers = [{ pending: true }, { pending: true }, { accounts: [] }];
  let requests = 0, online = true;
  const window = { Connection: { isOnline: () => true, noteFailure() {}, noteSuccess() {} } };
  const fetch = async () => {
    if (!online) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(answers[Math.min(requests++, answers.length - 1)]), { headers: { 'Content-Type': 'application/json' } });
  };
  const ctx = vm.createContext({ window, console, setTimeout, clearTimeout, AbortController, location: { pathname: '/' }, fetch });
  vm.runInContext(read('api.js'), ctx);
  const API = vm.runInContext('API', ctx);
  API._offlineText = () => 'offline';
  ok(Array.isArray((await API.storage()).accounts) && requests === 3, 'fragt, bis die Zahlen da sind', `${requests} Anfragen`);
  online = false;
  ok(await API.storage().then(() => false, (e) => e.offline), 'ohne Verbindung hört das Fragen auf');
  // Ein gemerktes „noch nicht“ käme ohne Verbindung immer wieder, ohne Ende und ohne Pause.
  const allow = /const KV_ALLOW = \[([\s\S]*?)\];/.exec(read('offline.js'))[1].match(/'\/api[^']*'/g).map((s) => s.slice(1, -1));
  ok(allow.length > 10 && !allow.some((a) => '/api/storage'.startsWith(a) || '/api/search-index'.startsWith(a)), '„noch nicht“ wird nie für später gemerkt');
}

console.log('\nauf dem Server');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-figures-'));
const app = await startHmelj({ dataDir, port: await freePort(), extraEnv: { FIGURES_ANSWER_MS: '1' } });
const call = api(app.base);
try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const first = await call('GET', '/api/storage');
  ok(first.pending === true, 'dauert es, kommt „noch nicht“', JSON.stringify(first).slice(0, 200));
  let r = first;
  for (let i = 0; i < 200 && r.pending; i++) { await new Promise((s) => setTimeout(s, 25)); r = await call('GET', '/api/storage'); }
  ok(r.whole?.fileBytes > 0 && Array.isArray(r.accounts), 'danach kommen die Zahlen', JSON.stringify(r).slice(0, 200));
  const index = await call('GET', '/api/search-index');
  ok(index.pending || index.enabled, 'die Volltextsuche antwortet auch', JSON.stringify(index).slice(0, 200));
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
