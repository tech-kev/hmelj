// Der Start bei langsamem Server, der Teil im Service Worker (public/sw.js): die Seite
// darf aus dem Speicher kommen, der Rückweg einer Anmeldung nie.
//
//   node test/app-start-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(REPO, 'public/sw.js'), 'utf8').replace(/NAVIGATE_PATIENCE_MS = \d+/, 'NAVIGATE_PATIENCE_MS = 40');
let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${ok || extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = 'https://mail.example';

const kept = new Map();
const full = (r) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;
const find = (r, { ignoreSearch } = {}) => {
  const cut = (u) => (ignoreSearch ? u.split('?')[0] : u);
  for (const [u, body] of kept) if (cut(u) === cut(full(r))) return new Response(body);
  return undefined;
};
const cache = { match: async (r, o) => find(r, o), put: async (r, res) => { kept.set(full(r), await res.text()); }, addAll: async () => {} };
const handlers = {};
let net;
const self = { addEventListener: (type, fn) => { handlers[type] = fn; }, skipWaiting() {}, clients: {}, registration: {}, navigator: {} };
vm.runInNewContext(SRC, {
  self, caches: { open: async () => cache, match: cache.match, keys: async () => [], delete: async () => true },
  fetch: (r) => net(new URL(r.url)), location: { origin: ORIGIN }, URL, Response, Promise, setTimeout, clearTimeout, console, AbortController,
});
/** Eine Anfrage der Seite; null: der Service Worker hält sich heraus. */
async function ask(url, mode = 'navigate') {
  let answer = null;
  const waits = [];
  handlers.fetch({ request: { url: ORIGIN + url, method: 'GET', mode }, respondWith: (p) => { answer = p; }, waitUntil: (p) => waits.push(p) });
  if (!answer) return null;
  const text = await (await answer).text();
  return { text, done: () => Promise.all(waits) };
}
const fast = (body) => async () => new Response(body);
const slow = (body, ms = 150) => async () => { await sleep(ms); return new Response(body); };

net = fast('seite 1');
await (await ask('/?view=calendar')).done();
await sleep(5);
check([...kept.keys()].join() === `${ORIGIN}/`, 'a page is kept under its path', [...kept.keys()]);
net = fast('seite 2');
check((await ask('/')).text === 'seite 2', 'a server that answers in time is what counts');
await sleep(5);
net = slow('seite 3');
const t = Date.now();
const late = await ask('/?msgUid=4');
check(late.text === 'seite 2' && Date.now() - t < 130, 'a slow one: the newest copy, whatever address it was opened with', late.text);
await late.done();
await sleep(5);
check(kept.get(`${ORIGIN}/`) === 'seite 3', 'and its answer is the copy of next time');
net = slow('login');
check((await ask('/login.html')).text === 'login', 'no copy yet: the server is waited for');

for (const url of ['/auth/oidc/start?remember=1', '/auth/oidc/callback?code=1&state=2', '/oauth/callback?code=1']) check(await ask(url) === null, `left to the browser: ${url.split('?')[0]}`);
net = fast('{"icons":[]}');
const before = kept.size;
await ask('/irgendwo?token=1');
await sleep(5);
check(kept.size === before, 'a page that is not one of the app is not kept');

net = slow('app v2');
kept.set(`${ORIGIN}/js/app.js`, 'app v1');
check((await ask('/js/app.js?v=2', 'no-cors')).text === 'app v2', 'a script is never taken from the copy just because the server is slow');
net = async () => { throw new TypeError('offline'); };
check((await ask('/js/app.js?v=3', 'no-cors')).text === 'app v1', 'without a connection it is');
check((await ask('/?view=calendar')).text === 'seite 3', 'and the page too');

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
