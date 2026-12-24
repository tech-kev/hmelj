// Single sign-on from the Android app (server/oidcApp.js), end to end: a real
// Hmelj, the mock identity provider, and both of the app's halves by hand —
// the browser tab, which has no Hmelj session, and the WebView, which has.
//
// Pinned: the browser never gets a session, only the app does, and only with
// the verifier it kept; a code works once and for a minute; a start without a
// challenge goes nowhere; the way back leads to the app's own scheme and
// nothing else; linking needs the session of the user who asked for it; a
// foreign page cannot post a code; and the browser's own sign-in is unchanged.
//
//   node test/oidc-app-login-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { startMockOidc } from './mock-oidc-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `got ${JSON.stringify(a)}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-oidc-app-'));
Object.assign(process.env, { DATA_DIR: tmp, CACHE_DIR: tmp, CACHE_ENABLED: 'false', LOG: 'error' });
const lib = await import(new URL('../server/oidcApp.js', import.meta.url).href);

const APP = 'com.hmelj.app';
const b64url = (b) => Buffer.from(b).toString('base64url');
const sha = (s) => b64url(crypto.createHash('sha256').update(s).digest());

/* ---------- the parts that need no server ---------- */

console.log('what the app has to send');
const good = { app: APP, challenge: sha('v'), state: 'a'.repeat(22) };
eq(lib.parseStart(good), { id: APP, challenge: good.challenge, state: good.state }, 'package, challenge and state');
eq(lib.parseStart({ ...good, app: `${APP}.debug` })?.id, `${APP}.debug`, 'the debug build is known too');
for (const [why, q] of [
  ['another package', { ...good, app: 'com.evil.app' }], ['no challenge', { ...good, challenge: undefined }],
  ['a challenge of the wrong length', { ...good, challenge: 'abc' }], ['no state', { ...good, state: '' }],
  ['a state with markup', { ...good, state: '"><script>alert(1)</script>' }], ['a list for a challenge', { ...good, challenge: [good.challenge] }],
]) ok(lib.parseStart(q) === null, `${why} is refused`);

console.log('\nthe one-time code');
const verifier = b64url(crypto.randomBytes(32));
const app = { id: APP, challenge: sha(verifier), state: good.state };
let code = lib.issueCode(app, { userId: 'u1' });
eq(lib.redeemCode(code, verifier), { userId: 'u1' }, 'code and verifier give the grant');
ok(lib.redeemCode(code, verifier) === null, 'once');
code = lib.issueCode(app, { userId: 'u1' });
ok(lib.redeemCode(code, b64url(crypto.randomBytes(32))) === null, 'another verifier gets nothing');
ok(lib.redeemCode(code, verifier) === null, 'and has spent the code');
for (const bad of [undefined, '', app.challenge.slice(0, 20), [verifier]]) {
  ok(lib.redeemCode(lib.issueCode(app, {}), bad) === null, `verifier ${JSON.stringify(bad)} is refused`);
}
const realNow = Date.now;
code = lib.issueCode(app, { userId: 'u1' });
Date.now = () => realNow() + 59e3;
const at59 = lib.redeemCode(code, verifier);
Date.now = realNow;
code = lib.issueCode(app, { userId: 'u1' });
Date.now = () => realNow() + 61e3;
const at61 = lib.redeemCode(code, verifier);
Date.now = realNow;
ok(at59 && !at61, 'it is good for a minute, not longer');

console.log('\nthe way back');
const links = lib.appLinks(app, { code: 'C0DE' });
eq(links.plain, `${APP}://auth?code=C0DE&state=${good.state}`, 'the app\'s own scheme');
eq(links.intent, `intent://auth?code=C0DE&state=${good.state}#Intent;scheme=${APP};package=${APP};end`, 'and an intent: URL that only this package may answer');
eq(lib.appFromState(lib.flowState(app)), { id: APP, state: good.state }, 'the state sent to the IdP remembers the app');
ok(lib.appFromState('com.evil.app~aaaaaaaaaaaaaaaaaaaaaa~x') === null && lib.appFromState(b64url(crypto.randomBytes(32))) === null, 'but only a known one');

/* ---------- the two halves of the app ---------- */

const cookiesOf = (r) => (r.headers.getSetCookie?.() || []);
const pick = (setCookies, name) => setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '=') && c !== name + '=');
const unescape = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The link on the return page, as the app receives it. */
function readReturnPage(html) {
  const hrefs = [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => unescape(m[1]));
  const plain = hrefs.find((h) => !h.startsWith('intent:')) || '';
  const q = new URLSearchParams(plain.split('?')[1] || '');
  return { hrefs, plain, code: q.get('code'), error: q.get('error'), state: q.get('state') };
}

/** What the app does when the page starts a sign-in: keep a verifier, open the
 *  browser tab, and wait for the link. The tab has its own cookies. */
async function browserTab(base, { params = {}, cookie, stopAtCallback = false, lang = 'de' } = {}) {
  const v = b64url(crypto.randomBytes(32));
  const state = b64url(crypto.randomBytes(16));
  const q = new URLSearchParams({ app: APP, challenge: sha(v), state, remember: '1', ...params });
  let r = await fetch(`${base}/auth/oidc/start?${q}`, { redirect: 'manual' });
  const startLocation = r.headers.get('location');
  if (r.status !== 302) return { v, state, status: r.status, setCookies: cookiesOf(r), ...readReturnPage(await r.text()) };
  const stateCookie = pick(cookiesOf(r), 'hmelj_oidc_state');
  if (!stateCookie) return { v, state, startLocation, setCookies: cookiesOf(r) };
  r = await fetch(startLocation, { redirect: 'manual' });
  const callback = r.headers.get('location');
  if (stopAtCallback) return { v, state, callback, stateCookie };
  const send = cookie === undefined ? stateCookie : cookie;
  r = await fetch(callback, { redirect: 'manual', headers: { 'accept-language': lang, ...(send ? { cookie: send } : {}) } });
  const html = await r.text();
  return { v, state, callback, stateCookie, status: r.status, location: r.headers.get('location'), setCookies: cookiesOf(r), html, headers: r.headers, ...readReturnPage(html) };
}

async function call(base, method, p, { body, cookie, headers = {} } = {}) {
  const r = await fetch(base + p, {
    method, redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json, setCookies: cookiesOf(r), cookie: pick(cookiesOf(r), 'hmelj_session') };
}
const redeem = (base, tab, extra = {}) => call(base, 'POST', '/auth/oidc/app', { body: { code: tab.code, verifier: tab.v, link: false }, ...extra });
const session = async (base, cookie) => (await call(base, 'GET', '/api/session', { cookie })).json;

const mock = await startMockOidc();
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
mock.state.redirectUris = [`${base}/auth/oidc/callback`];
const A = await startHmelj({
  dataDir: path.join(tmp, 'a'), port,
  extraEnv: { OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj', OIDC_IDP_LOGOUT: 'true', LOG: 'debug' },
});

try {
  console.log('\na sign-in from the app');
  mock.state.user = { sub: 'u-root', preferred_username: 'root' };
  let tab = await browserTab(base);
  ok(mock.state.lastAuthorize.redirect_uri === `${base}/auth/oidc/callback`, 'the redirect URI is the one the provider already knows');
  ok(tab.status === 200 && !!tab.code && tab.state === new URLSearchParams(tab.plain.split('?')[1]).get('state'), 'the browser ends on a page that leads back with a code and the app\'s state');
  ok(!pick(tab.setCookies, 'hmelj_session'), 'and gets no session itself');
  ok(tab.setCookies.some((c) => /^hmelj_oidc_state=;/.test(c)), 'the state cookie is cleared');
  ok(tab.hrefs.length === 2 && tab.hrefs.every((h) => h.startsWith(`${APP}://auth?`) || h.startsWith('intent://auth?')), 'the page links to the app and nowhere else');
  ok(/Zurück zur App/.test(tab.html) && /lang="de"/.test(tab.html), 'in the browser\'s language');
  ok(tab.headers.get('cache-control') === 'no-store', 'and is not cached');
  let r = await redeem(base, tab);
  ok(r.status === 200 && !!r.cookie && r.json.to === '/', 'the app trades the code for a session');
  ok(r.setCookies.some((c) => /^hmelj_session=/.test(c) && /HttpOnly/.test(c) && /Max-Age=\d+/.test(c)), 'a persistent HttpOnly cookie ("Stay signed in")');
  ok(!JSON.stringify(r.json).includes(r.cookie.split('=')[1]), 'whose token is not in the body');
  const root = r.cookie;
  ok((await session(base, root)).username === 'root', 'it is root\'s');
  const log = A.out.join('');
  ok(!log.includes(root.split('=')[1]) && !log.includes(tab.code) && !log.includes(tab.v), 'neither token, code nor verifier is in the log, even at LOG=debug');

  tab = await browserTab(base, { params: { remember: '0' } });
  r = await redeem(base, tab);
  ok(r.setCookies.some((c) => /^hmelj_session=/.test(c) && !/Max-Age/.test(c)), 'without "Stay signed in": a session cookie');

  console.log('\na code in the wrong hands');
  r = await redeem(base, tab);
  ok(r.status === 400 && !r.cookie && r.json.to === '/login.html?oidc_error=state', 'a used one is refused, with the page that says so');
  tab = await browserTab(base);
  r = await redeem(base, { ...tab, v: b64url(crypto.randomBytes(32)) });
  ok(r.status === 400 && !r.cookie, 'an app that caught the link has no verifier');
  tab = await browserTab(base);
  r = await call(base, 'POST', '/auth/oidc/app', { body: { code: tab.code } });
  ok(r.status === 400 && !r.cookie, 'nor may it leave it out');
  tab = await browserTab(base);
  r = await call(base, 'POST', '/auth/oidc/app', {
    body: new URLSearchParams({ code: tab.code, verifier: tab.v }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  ok(r.status === 415 && !r.cookie, 'a form post from a foreign page is refused');
  r = await call(base, 'POST', '/auth/oidc/app', { body: JSON.stringify({ code: tab.code, verifier: tab.v }), headers: { 'content-type': 'text/plain' } });
  ok(r.status === 415 && !r.cookie, 'also with JSON dressed as text');
  ok(!(await fetch(`${base}/auth/oidc/app`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })).headers.get('access-control-allow-origin'), 'and no preflight is answered');
  r = await call(base, 'POST', '/auth/oidc/app', { body: '{"code":{"a":1},"verifier":[1]}' });
  ok(r.status === 400, 'nonsense is a plain refusal');

  console.log('\na start that is not the app\'s');
  for (const [why, params] of [['without a challenge', { challenge: '' }], ['with an unknown package', { app: 'https://evil.example' }], ['with just app=1', { app: '1', challenge: '', state: '' }]]) {
    tab = await browserTab(base, { params });
    ok(tab.startLocation === '/login.html?oidc_error=failed' && !tab.stateCookie, `${why}: the login page, and no sign-in`);
  }

  console.log('\nwhat goes wrong is told to the app');
  mock.state.authorizeError = 'access_denied';
  tab = await browserTab(base);
  ok(tab.error === 'denied' && !tab.code && new URLSearchParams(tab.plain.split('?')[1]).get('state') === tab.state, 'cancelled at the provider');
  mock.state.authorizeError = null;
  mock.state.user = { sub: 'u-nobody', preferred_username: 'nobody' };
  tab = await browserTab(base);
  ok(tab.error === 'not_linked' && !tab.code, 'an identity nobody linked');
  mock.state.user = { sub: 'u-root', preferred_username: 'root' };
  tab = await browserTab(base, { cookie: null });
  ok(tab.error === 'state' && !tab.code, 'a callback in a browser that did not start the sign-in');
  tab = await browserTab(base);
  let replay = await fetch(tab.callback, { redirect: 'manual', headers: { cookie: tab.stateCookie } });
  let page = readReturnPage(await replay.text());
  ok(replay.status === 200 && page.error === 'state' && page.state === tab.state && !page.code, 'a callback this server no longer knows still finds the way back');

  console.log('\ndisabled between browser and app');
  const alice = await call(base, 'POST', '/api/signup', { body: { username: 'alice', password: 'alice-pw' } });
  const bob = await call(base, 'POST', '/api/signup', { body: { username: 'bob', password: 'bob-pw' } });
  ok(alice.status === 200 && bob.status === 200, '(alice and bob sign up with passwords)');

  /* Settings › Login inside the app: the page asks for a ticket, the tab
     brings it to /start, the app redeems with the page's session. */
  const linkUrl = async (cookie) => new URL((await call(base, 'POST', '/api/oidc/link', { cookie, body: { app: true } })).json.url, base);
  const linkTab = async (cookie) => browserTab(base, { params: { link: (await linkUrl(cookie)).searchParams.get('link') } });
  const redeemLink = (t, cookie) => call(base, 'POST', '/auth/oidc/app', { cookie, body: { code: t.code, verifier: t.v, link: true } });

  mock.state.user = { sub: 'u-alice', preferred_username: 'alice' };
  tab = await linkTab(alice.cookie);
  r = await redeemLink(tab, alice.cookie);
  ok(r.json?.to === '/?settings=security&oidc_link=ok' && !r.cookie, 'alice links her identity from the app, and keeps the session she has');
  tab = await browserTab(base);
  const aliceId = (await call(base, 'GET', '/api/admin/users', { cookie: root })).json.find((u) => u.username === 'alice').id;
  await call(base, 'PATCH', `/api/admin/users/${aliceId}`, { cookie: root, body: { disabled: true } });
  r = await redeem(base, tab);
  ok(!r.cookie && r.json.to === '/login.html?oidc_error=disabled', 'disabled while the browser was open: her code is worth nothing');
  await call(base, 'PATCH', `/api/admin/users/${aliceId}`, { cookie: root, body: { disabled: false } });

  console.log('\nlinking from the app');
  const relogin = (await call(base, 'POST', '/api/login', { body: { username: 'alice', password: 'alice-pw' } })).cookie;
  ok((await session(base, relogin)).oidc.linked, 'alice is linked');
  ok((await call(base, 'POST', '/api/oidc/link', { body: { app: true } })).status === 401, 'asking for it needs a session');
  const u = await linkUrl(bob.cookie);
  ok(u.origin === base && u.pathname === '/auth/oidc/start' && u.searchParams.get('app') === '1', 'the page gets a URL of this server for the app to pick up');
  tab = await linkTab(bob.cookie);
  r = await redeemLink(tab, bob.cookie);
  ok(r.json?.to === '/?settings=security&oidc_link=link_taken', 'bob cannot link the identity alice has');
  mock.state.user = { sub: 'u-bob', preferred_username: 'bob' };
  tab = await linkTab(bob.cookie);
  r = await redeemLink(tab, null);
  ok(/oidc_link=link_session/.test(r.json?.to), 'nor finish without his session');
  tab = await linkTab(bob.cookie);
  r = await redeemLink(tab, relogin);
  ok(/oidc_link=link_session/.test(r.json?.to), 'nor with somebody else\'s');
  ok(!(await session(base, bob.cookie)).oidc.linked, 'he is still not linked');
  const ticket = (await linkUrl(bob.cookie)).searchParams.get('link');
  await browserTab(base, { params: { link: ticket } });
  tab = await browserTab(base, { params: { link: ticket } });
  ok(tab.error === 'state' && !tab.code, 'a ticket works once');
  mock.state.authorizeError = 'access_denied';
  tab = await linkTab(bob.cookie);
  ok(tab.error === 'denied', 'cancelling is told to the app');
  mock.state.authorizeError = null;
  r = await redeemLink(await linkTab(bob.cookie), bob.cookie);
  ok(r.json?.to === '/?settings=security&oidc_link=ok' && (await session(base, bob.cookie)).oidc.linked, 'and in the end bob is linked');

  console.log('\nlogout');
  r = await redeem(base, await browserTab(base));
  const out = await call(base, 'POST', '/api/logout', { cookie: r.cookie });
  ok(/end-session/.test(out.json?.redirect || ''), 'a session from the app also names the provider\'s logout page (OIDC_IDP_LOGOUT)');

  console.log('\nthe browser\'s own sign-in, and an older app');
  let b = await fetch(`${base}/auth/oidc/start?remember=1`, { redirect: 'manual' });
  const sc = pick(cookiesOf(b), 'hmelj_oidc_state');
  b = await fetch(b.headers.get('location'), { redirect: 'manual' });
  b = await fetch(b.headers.get('location'), { redirect: 'manual', headers: { cookie: sc } });
  ok(b.status === 302 && b.headers.get('location') === '/' && !!pick(cookiesOf(b), 'hmelj_session'), 'still end in a session and a redirect to /');
  r = await call(base, 'POST', '/api/oidc/link', { cookie: relogin, body: {} });
  ok(r.json?.url.startsWith(mock.origin), 'and linking still hands out the provider\'s URL');
} finally {
  A.close();
}

/* ---------- an app that knows the server by its LAN address ---------- */

const portB = await freePort();
const publicUrl = `http://localhost:${portB}`;
mock.state.redirectUris = [`${publicUrl}/auth/oidc/callback`];
const B = await startHmelj({
  dataDir: path.join(tmp, 'b'), port: portB,
  extraEnv: { OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj', OIDC_ONLY: 'true', HMELJ_PUBLIC_URL: publicUrl },
});
try {
  console.log('\nHMELJ_PUBLIC_URL is not the address the app uses');
  const v = b64url(crypto.randomBytes(32));
  const q = new URLSearchParams({ app: APP, challenge: sha(v), state: good.state, remember: '1' });
  let r = await fetch(`http://127.0.0.1:${portB}/auth/oidc/start?${q}`, { redirect: 'manual' });
  const moved = r.headers.get('location');
  ok(moved.startsWith(`${publicUrl}/auth/oidc/start?`) && !pick(cookiesOf(r), 'hmelj_oidc_state'), 'the tab moves to the public address first');
  const fetchB = (u, o) => fetch(u.replace('localhost', '127.0.0.1'), o); // the harness listens on IPv4
  r = await fetchB(moved, { redirect: 'manual' });
  ok(r.headers.get('location').startsWith(mock.origin) && !!pick(cookiesOf(r), 'hmelj_oidc_state'), 'once, whatever Host a proxy makes of it, and the state cookie is set there');
  const stateCookie = pick(cookiesOf(r), 'hmelj_oidc_state');
  mock.state.user = { sub: 'u-root', preferred_username: 'root' };
  r = await fetch(r.headers.get('location'), { redirect: 'manual' });
  r = await fetchB(r.headers.get('location'), { redirect: 'manual', headers: { cookie: stateCookie } });
  const page = readReturnPage(await r.text());
  const done = await redeem(`http://127.0.0.1:${portB}`, { code: page.code, v });
  ok(!!done.cookie, 'and the app redeems the code at the address it knows (OIDC_ONLY on)');
  r = await fetch(`http://127.0.0.1:${portB}/auth/oidc/start?remember=1`, { redirect: 'manual' });
  ok(r.headers.get('location').startsWith(mock.origin), 'a browser\'s sign-in is not moved');
} finally {
  B.close();
}

/* ---------- the provider is down; single sign-on is off ---------- */

await mock.close();
for (const [title, env, error] of [
  ['the provider cannot be reached', { OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj' }, 'unavailable'],
  ['single sign-on was switched off', { OIDC_ENABLED: 'false', OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj' }, 'failed'],
]) {
  const p = await freePort();
  const S = await startHmelj({ dataDir: path.join(tmp, error), port: p, extraEnv: env });
  try {
    const tab = await browserTab(`http://127.0.0.1:${p}`);
    ok(tab.error === error && !tab.code, `${title}: the app is told (${error})`);
  } finally { S.close(); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
