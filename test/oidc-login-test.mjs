// Sign in with OpenID Connect (server/oidc.js), end to end: a real Hmelj
// process, a mock identity provider (test/mock-oidc-server.js) and the
// browser's part played by hand, one redirect at a time.
//
// Pinned: a sign-in maps onto the existing user of that name (and skips
// Hmelj's own second factor); an unknown user is refused unless
// OIDC_AUTO_SIGNUP is on; a disabled user stays out; a callback that does not
// belong to this browser, or carries an ID token minted for someone else, gets
// no session; OIDC_ONLY shuts every password door; and a broken configuration
// never locks anybody out.
//
//   node test/oidc-login-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { startMockOidc } from './mock-oidc-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `got ${JSON.stringify(a)}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-oidc-'));
const OIDC_KEYS = ['OIDC_ENABLED', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPES', 'OIDC_USERNAME_CLAIM', 'OIDC_GROUPS_CLAIM',
  'OIDC_ADMIN_GROUP', 'OIDC_BUTTON_LABEL', 'OIDC_AUTO_SIGNUP', 'OIDC_ONLY', 'OIDC_IDP_LOGOUT', 'HMELJ_PUBLIC_URL'];

/* ---------- the parts that need no server ---------- */

// A configuration that must NOT turn sign-in on: plain http to a real host
// (the whole "TLS instead of a signature" argument needs https).
Object.assign(process.env, { DATA_DIR: tmp, CACHE_DIR: tmp, CACHE_ENABLED: 'false', LOG: 'error',
  OIDC_ISSUER: 'http://auth.example.com/application/o/hmelj/', OIDC_CLIENT_ID: 'hmelj', OIDC_ONLY: 'true' });
// It says why it stays off on stderr; expected here, so kept out of the output.
const realError = console.error;
const startupErrors = [];
console.error = (...a) => startupErrors.push(a.join(' '));
const oidc = await import(new URL('../server/oidc.js', import.meta.url).href);
console.error = realError;
// The spawned servers below inherit process.env — nothing of this may leak.
for (const k of OIDC_KEYS) delete process.env[k];

console.log('configuration');
ok(!oidc.enabled(), 'an http:// issuer on a real host keeps OIDC off');
ok(!oidc.passwordLoginDisabled(), 'and OIDC_ONLY is ignored then, so nobody is locked out');
ok(startupErrors.some((l) => /must be an https/.test(l)) && startupErrors.some((l) => /OIDC_ONLY is ignored/.test(l)), 'both are logged at startup');
const { secureUrl, checkIdToken, groupsOf } = oidc.__test;
ok(secureUrl('https://auth.example.com/') && secureUrl('http://127.0.0.1:9000/') && secureUrl('http://localhost/'), 'https, or http on loopback, is accepted');
ok(!secureUrl('http://auth.example.com/') && !secureUrl('http://10.0.0.5/') && !secureUrl('not a url'), 'anything else is not');
eq(groupsOf({ groups: ['a', 'hmelj-admins'] }), ['a', 'hmelj-admins'], 'groups as a list');
eq(groupsOf({ groups: 'a hmelj-admins' }), ['a', 'hmelj-admins'], 'groups as one string');

/** server/oidc.js loaded fresh in its own process with `env`: is it on, and
 *  what did it log? */
function probe(env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const o = await import(${JSON.stringify(new URL('../server/oidc.js', import.meta.url).href)}); console.log('ENABLED=' + o.enabled()); process.exit(0);`],
  { env: { ...process.env, DATA_DIR: tmp, CACHE_DIR: tmp, CACHE_ENABLED: 'false', LOG: 'info', ...env }, encoding: 'utf8' });
  return { on: /ENABLED=true/.test(r.stdout), log: r.stdout + r.stderr };
}
const full = { OIDC_ISSUER: 'https://auth.example.com/application/o/hmelj/', OIDC_CLIENT_ID: 'hmelj' };
ok(probe(full).on, 'OIDC_ENABLED unset: on, because issuer and client ID are set');
let p = probe({ ...full, OIDC_ENABLED: 'false' });
ok(!p.on && /OIDC_ENABLED=false/.test(p.log), 'OIDC_ENABLED=false: off despite them, and the log says why');
p = probe({ OIDC_ENABLED: 'true' });
ok(!p.on && /OIDC_ENABLED=true but OIDC_ISSUER is not set/.test(p.log), 'OIDC_ENABLED=true with nothing configured: a warning, and off');
p = probe({ OIDC_ENABLED: 'true', OIDC_ISSUER: full.OIDC_ISSUER });
ok(!p.on && /OIDC_CLIENT_ID is not/.test(p.log), 'OIDC_ENABLED=true without a client ID: likewise');

console.log('\nthe ID token checks');
const meta = { issuer: 'https://idp/' };
const good = () => ({ iss: 'https://idp/', aud: 'hmelj', sub: 's1', nonce: 'n1', exp: Math.floor(Date.now() / 1000) + 60 });
const rejects = (claims, why) => { try { checkIdToken(claims, meta, 'n1'); ok(false, why, 'accepted'); } catch { ok(true, why); } };
try { checkIdToken(good(), meta, 'n1'); ok(true, 'a token for this client and this sign-in passes'); } catch (e) { ok(false, 'a good token passes', e.message); }
try { checkIdToken({ ...good(), aud: ['other', 'hmelj'], azp: 'hmelj' }, meta, 'n1'); ok(true, 'several audiences are fine when azp is this client'); } catch (e) { ok(false, 'several audiences', e.message); }
rejects({ ...good(), iss: 'https://evil/' }, 'another issuer is refused');
rejects({ ...good(), aud: 'other-app' }, 'another audience is refused');
rejects({ ...good(), aud: ['other', 'hmelj'], azp: 'other' }, 'a token requested by another client is refused');
rejects({ ...good(), nonce: 'n2' }, 'a nonce from another sign-in is refused');
rejects({ ...good(), nonce: undefined }, 'a missing nonce is refused');
rejects({ ...good(), exp: Math.floor(Date.now() / 1000) - 3600 }, 'an expired token is refused');
rejects({ ...good(), sub: '' }, 'a token without a subject is refused');

/* ---------- the browser, by hand ---------- */

const cookiesOf = (r) => (r.headers.getSetCookie?.() || []);
const pick = (setCookies, name) => setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '=') && c !== name + '=');

/** One SSO round trip. `edit` may rewrite the callback URL, `cookie` replace
 *  the state cookie the browser would send back. */
async function sso(base, { remember = true, edit = null, cookie } = {}) {
  let r = await fetch(`${base}/auth/oidc/start?remember=${remember ? 1 : 0}`, { redirect: 'manual' });
  const startCookies = cookiesOf(r);
  const stateCookie = pick(startCookies, 'hmelj_oidc_state');
  const authUrl = r.headers.get('location');
  r = await fetch(authUrl, { redirect: 'manual' });
  if (r.status !== 302) return { status: r.status, idpError: await r.text(), authUrl };
  let callback = r.headers.get('location');
  if (edit) callback = edit(callback);
  const send = cookie === undefined ? stateCookie : cookie;
  r = await fetch(callback, { redirect: 'manual', headers: send ? { cookie: send } : {} });
  const setCookies = cookiesOf(r);
  const location = r.headers.get('location') || '';
  return {
    status: r.status, location, authUrl, callback, startCookies, setCookies, stateCookie,
    session: pick(setCookies, 'hmelj_session'),
    error: new URL(location, base).searchParams.get('oidc_error'),
  };
}

/** Settings' "Link with SSO", started by `cookie`'s user. `finishWith` is the
 *  session cookie the browser carries back to the callback (default: the
 *  same; null: none). */
async function linkFlow(base, cookie, { finishWith } = {}) {
  let r = await fetch(`${base}/api/oidc/link`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
  if (!r.ok) return { status: r.status, location: '' };
  const stateCookie = pick(cookiesOf(r), 'hmelj_oidc_state');
  const { url } = await r.json();
  r = await fetch(url, { redirect: 'manual' });
  const callback = r.headers.get('location');
  const session = finishWith === undefined ? cookie : finishWith;
  r = await fetch(callback, { redirect: 'manual', headers: { cookie: [stateCookie, session].filter(Boolean).join('; ') } });
  return { status: r.status, location: r.headers.get('location') || '' };
}

async function call(base, method, p, { body, cookie } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json, cookie: pick(cookiesOf(r), 'hmelj_session') };
}

const mock = await startMockOidc();
const logSince = (srv, mark) => srv.out.join('').slice(mark);
const logMark = (srv) => srv.out.join('').length;

/* ---------- server A: a public client next to password sign-in ---------- */

const portA = await freePort();
const baseA = `http://127.0.0.1:${portA}`;
mock.state.redirectUris = [`${baseA}/auth/oidc/callback`];
const A = await startHmelj({
  dataDir: path.join(tmp, 'a'), port: portA,
  extraEnv: { OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj' },
});

try {
  console.log('\nthe login page');
  let s = (await call(baseA, 'GET', '/api/session')).json;
  eq(s.oidc, { label: '' }, '/api/session offers the SSO button (default label)');
  ok(s.passwordLogin === true, 'and keeps the password form');

  console.log('\nthe first sign-in, on an empty instance');
  mock.state.user = { sub: 'u-root', preferred_username: 'root', email: 'root@example.com' };
  let r = await sso(baseA);
  const q = new URL(r.authUrl).searchParams;
  ok(q.get('code_challenge_method') === 'S256' && q.get('code_challenge') && q.get('nonce') && q.get('state'), 'the IdP is asked with PKCE (S256), a nonce and a state');
  ok(q.get('scope') === 'openid profile email', 'for openid profile email');
  ok(q.get('redirect_uri') === `${baseA}/auth/oidc/callback`, 'with /auth/oidc/callback as the redirect URI');
  const sc = r.startCookies.find((c) => c.startsWith('hmelj_oidc_state=')) || '';
  ok(/HttpOnly/.test(sc) && /Path=\/auth\/oidc/.test(sc) && /SameSite=Lax/.test(sc), 'the state also goes into an HttpOnly, path-scoped, SameSite=Lax cookie');
  ok(r.status === 302 && r.location === '/' && !!r.session, 'the callback signs in and goes to the app');
  ok(r.setCookies.some((c) => /^hmelj_oidc_state=;/.test(c) && /Max-Age=0/.test(c)), 'and clears the state cookie');
  ok(r.setCookies.some((c) => c.startsWith('hmelj_session=') && /Max-Age=\d+/.test(c)), '"Stay signed in" gives a persistent cookie');
  const rootCookie = r.session;
  s = (await call(baseA, 'GET', '/api/session', { cookie: rootCookie })).json;
  ok(s.loggedIn && s.username === 'root', 'the session belongs to root');
  ok(s.isAdmin, 'who is admin: the first user always is, even with OIDC_AUTO_SIGNUP off (the /api/signup rule)');
  ok(s.authMode === 'oidc', 'and has no password of Hmelj\'s own (authMode oidc)');
  ok(mock.state.secretsSeen === 0, 'a public client never sends a secret');

  console.log('\nwhat an SSO-made user cannot do');
  r = await call(baseA, 'POST', '/api/account/password', { cookie: rootCookie, body: { currentPassword: 'x', newPassword: 'whatever1' } });
  ok(r.status === 400, 'change a password it does not have');
  r = await call(baseA, 'POST', '/api/totp/start', { cookie: rootCookie });
  ok(r.status === 400, 'set up a second factor nobody would ever be asked for');
  r = await call(baseA, 'POST', '/api/login', { body: { username: 'root', password: 'anything' } });
  ok(r.status === 401, 'sign in with a password');
  s = (await call(baseA, 'GET', '/api/session', { cookie: rootCookie })).json;
  ok(s.oidc?.linked === true && s.oidc.canUnlink === false, 'or unlink SSO — it is their only way in');
  r = await call(baseA, 'DELETE', '/api/oidc/link', { cookie: rootCookie });
  ok(r.status === 400, '(and the server refuses it too)');

  console.log('\nexisting password users');
  const alice = await call(baseA, 'POST', '/api/signup', { body: { username: 'alice', password: 'alice-pw' } });
  const bob = await call(baseA, 'POST', '/api/signup', { body: { username: 'bob', password: 'bob-pw' } });
  const dan = await call(baseA, 'POST', '/api/signup', { body: { username: 'dan', password: 'dan-pw' } });
  ok(alice.status === 200 && bob.status === 200 && dan.status === 200, 'alice, bob and dan sign up with passwords (OIDC does not change that)');
  const users = (await call(baseA, 'GET', '/api/admin/users', { cookie: rootCookie })).json;
  const bobId = users.find((u) => u.username === 'bob').id;
  ok(users.find((u) => u.username === 'root').auth === 'oidc' && users.find((u) => u.username === 'root').oidcLinked, 'the admin list knows root as an SSO user');

  // alice turns on Hmelj's own second factor.
  const { codeAt } = await import(new URL('../server/totp.js', import.meta.url).href);
  const start = await call(baseA, 'POST', '/api/totp/start', { cookie: alice.cookie });
  const en = await call(baseA, 'POST', '/api/totp/enable', { cookie: alice.cookie, body: { code: codeAt(start.json.secret, Math.floor(Date.now() / 30000)) } });
  ok(en.status === 200, 'alice turns on two-step verification');
  r = await call(baseA, 'POST', '/api/login', { body: { username: 'alice', password: 'alice-pw' } });
  ok(r.json?.totpRequired && !r.cookie, 'so her password alone gets no session');

  console.log('\nthe same name is not the same person');
  mock.state.user = { sub: 'u-alice', preferred_username: 'alice', email: 'alice@example.com' };
  r = await sso(baseA);
  ok(!r.session && r.error === 'not_linked', 'an unlinked identity called "alice" does NOT get into alice\'s account');
  s = (await call(baseA, 'GET', '/api/session', { cookie: alice.cookie })).json;
  ok(s.oidc?.linked === false, 'and her account is still unlinked');

  console.log('\nlinking an account (Settings › Login)');
  r = await call(baseA, 'POST', '/api/oidc/link', {});
  ok(r.status === 401, 'needs a session');
  r = await linkFlow(baseA, alice.cookie);
  ok(r.location === '/?settings=security&oidc_link=ok', 'alice links her identity and lands back in Settings › Login');
  s = (await call(baseA, 'GET', '/api/session', { cookie: alice.cookie })).json;
  ok(s.oidc?.linked === true && s.oidc.canUnlink === true, 'linked, and she may unlink it (she has a password)');

  r = await sso(baseA, { remember: false });
  ok(r.location === '/' && !!r.session, 'now SSO signs her in — straight away, no Hmelj code: the IdP did the authenticating');
  s = (await call(baseA, 'GET', '/api/session', { cookie: r.session })).json;
  ok(s.username === 'alice' && s.authMode === 'local', 'as alice, still a local user with her password');
  ok(r.setCookies.some((c) => c.startsWith('hmelj_session=') && !/Max-Age/.test(c)), 'without "Stay signed in": a cookie that ends with the browser');

  mock.state.user = { sub: 'u-alice', preferred_username: 'root', email: 'root@example.com' };
  r = await sso(baseA);
  s = (await call(baseA, 'GET', '/api/session', { cookie: r.session })).json;
  ok(s.username === 'alice', 'renamed to "root" at the IdP, she is still alice — not root');

  mock.state.user = { sub: 'u-alice', preferred_username: 'alice' };
  r = await linkFlow(baseA, dan.cookie);
  ok(r.location === '/?settings=security&oidc_link=link_taken', 'dan cannot link the identity alice already has');
  mock.state.user = { sub: 'u-dan', preferred_username: 'dan' };
  r = await linkFlow(baseA, dan.cookie, { finishWith: alice.cookie });
  ok(/oidc_link=link_session/.test(r.location), 'a link finished in a browser signed in as somebody else links nothing');
  r = await linkFlow(baseA, dan.cookie, { finishWith: null });
  ok(/oidc_link=link_session/.test(r.location), 'nor one finished signed out');
  ok((await call(baseA, 'GET', '/api/session', { cookie: alice.cookie })).json.oidc.linked
    && !(await call(baseA, 'GET', '/api/session', { cookie: dan.cookie })).json.oidc.linked, 'alice keeps hers, dan has none');

  r = await call(baseA, 'DELETE', '/api/oidc/link', { cookie: alice.cookie });
  ok(r.status === 200, 'alice unlinks');
  mock.state.user = { sub: 'u-alice', preferred_username: 'alice' };
  r = await sso(baseA);
  ok(!r.session && r.error === 'not_linked', 'after which her identity gets nobody in');
  r = await linkFlow(baseA, alice.cookie);
  ok(/oidc_link=ok/.test(r.location), 'and she links it again');

  mock.state.claimsInIdToken = false;
  r = await sso(baseA);
  ok(!!r.session, 'a profile that is only at the userinfo endpoint works too');
  mock.state.userinfoSub = 'u-somebody-else';
  let mark = logMark(A);
  r = await sso(baseA);
  ok(!r.session && r.error === 'failed' && /different subject/.test(logSince(A, mark)), 'but not when userinfo describes another subject');
  mock.state.userinfoSub = null;
  mock.state.claimsInIdToken = true;

  console.log('\nwho does not get in');
  mock.state.user = { sub: 'u-mallory', preferred_username: 'mallory' };
  r = await sso(baseA);
  ok(!r.session && r.location.startsWith('/login.html') && r.error === 'not_linked', 'an identity nobody linked, with OIDC_AUTO_SIGNUP off');
  ok(!(await call(baseA, 'GET', '/api/admin/users', { cookie: rootCookie })).json.some((u) => u.username === 'mallory'), 'and no user was made for her');
  mock.state.user = { sub: 'u-bob', preferred_username: 'bob' };
  r = await linkFlow(baseA, bob.cookie);
  ok(/oidc_link=ok/.test(r.location), 'bob links his identity');
  ok((await call(baseA, 'PATCH', `/api/admin/users/${bobId}`, { cookie: rootCookie, body: { disabled: true } })).status === 200, 'and is then disabled by root');
  r = await sso(baseA);
  ok(!r.session && r.error === 'disabled', 'a disabled user stays out, whatever the IdP says');
  mock.state.user = { sub: 'u-alice', preferred_username: 'alice' };

  console.log('\na callback that does not belong to this browser');
  r = await sso(baseA, { cookie: null });
  ok(!r.session && r.error === 'state', 'without the state cookie (a link from somebody else\'s sign-in)');
  const other = await fetch(`${baseA}/auth/oidc/start`, { redirect: 'manual' });
  r = await sso(baseA, { cookie: pick(cookiesOf(other), 'hmelj_oidc_state') });
  ok(!r.session && r.error === 'state', 'with the cookie of a different sign-in');
  r = await sso(baseA, { edit: (u) => { const x = new URL(u); x.searchParams.set('state', 'forged'); return x.toString(); } });
  ok(!r.session && r.error === 'state', 'with a made-up state');
  r = await sso(baseA);
  ok(!!r.session, '(the same sign-in, untouched, works)');
  const replay = await fetch(r.callback, { redirect: 'manual', headers: { cookie: r.stateCookie } });
  ok(!pick(cookiesOf(replay), 'hmelj_session') && /oidc_error=state/.test(replay.headers.get('location')), 'and its callback cannot be used a second time');

  console.log('\nan ID token minted for something else');
  for (const [name, tamper, logged] of [
    ['a nonce from another sign-in', (c) => { c.nonce = 'stolen'; }, /nonce/],
    ['another audience', (c) => { c.aud = 'some-other-app'; }, /not this client/],
    ['another issuer', (c) => { c.iss = 'https://evil.example.com/'; }, /issued by/],
    ['already expired', (c) => { c.exp = Math.floor(Date.now() / 1000) - 3600; }, /expired/],
  ]) {
    mock.state.tamper = tamper;
    mark = logMark(A);
    r = await sso(baseA);
    ok(!r.session && r.error === 'failed' && logged.test(logSince(A, mark)), `${name}: refused`, logSince(A, mark).slice(-200));
  }
  mock.state.tamper = null;

  console.log('\nthe IdP says no');
  mock.state.authorizeError = 'access_denied';
  r = await sso(baseA);
  ok(!r.session && r.error === 'denied', 'access_denied (cancelled at the IdP)');
  mock.state.authorizeError = 'server_error';
  r = await sso(baseA);
  ok(!r.session && r.error === 'idp', 'any other error');
  mock.state.authorizeError = null;

  console.log('\nlogout');
  r = await call(baseA, 'POST', '/api/logout', { cookie: rootCookie });
  ok(r.status === 200 && !r.json.redirect, 'ends the Hmelj session, and with OIDC_IDP_LOGOUT off nothing else');
  ok(!(await call(baseA, 'GET', '/api/session', { cookie: rootCookie })).json.loggedIn, 'the session is gone');
} finally {
  A.close();
}

/* ---------- server B: OIDC only, auto-signup, a confidential client ---------- */

const portB = await freePort();
const baseB = `http://127.0.0.1:${portB}`;
mock.state.redirectUris = [`${baseB}/auth/oidc/callback`];
mock.state.requireSecret = 's3cret:with+odd chars';
mock.state.authMethods = ['client_secret_basic'];
mock.state.secretsSeen = 0;
const B = await startHmelj({
  dataDir: path.join(tmp, 'b'), port: portB,
  extraEnv: {
    OIDC_ISSUER: mock.issuer.replace(/\/$/, ''), // without the trailing slash Authentik's issuer has
    OIDC_CLIENT_ID: 'hmelj', OIDC_CLIENT_SECRET: 's3cret:with+odd chars',
    OIDC_ONLY: 'true', OIDC_AUTO_SIGNUP: 'true', OIDC_ADMIN_GROUP: 'hmelj-admins',
    OIDC_IDP_LOGOUT: 'true', OIDC_BUTTON_LABEL: 'Sign in with Authentik',
  },
});

try {
  console.log('\nOIDC_ONLY');
  const s = (await call(baseB, 'GET', '/api/session')).json;
  ok(s.passwordLogin === false && s.allowSignup === false, '/api/session hides the password form and sign-up');
  eq(s.oidc, { label: 'Sign in with Authentik' }, 'and carries the configured button label');
  ok((await call(baseB, 'POST', '/api/signup', { body: { username: 'first', password: 'first-pw' } })).status === 403, 'sign-up refuses, even on an empty instance');
  ok((await call(baseB, 'POST', '/api/login', { body: { username: 'first', password: 'first-pw' } })).status === 403, 'password sign-in refuses');
  ok((await call(baseB, 'POST', '/api/login/totp', { body: { ticket: 'x', code: '000000' } })).status === 403, 'and so does the second-factor step');

  console.log('\nauto-signup, admin group, client secret');
  mock.state.user = { sub: 'u-carol', preferred_username: 'Carol' };
  let r = await sso(baseB);
  ok(!!r.session, 'an issuer configured without its trailing slash still matches discovery');
  let me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.username === 'carol' && me.displayUsername === 'Carol' && me.authMode === 'oidc', 'carol is created on her first sign-in, with the case she has at the IdP for display');
  ok(mock.state.secretsSeen > 0, 'the client secret was sent (client_secret_basic, form-encoded)');

  mock.state.user = { sub: 'u-dave', preferred_username: 'dave', groups: ['staff', 'hmelj-admins'] };
  r = await sso(baseB);
  me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.username === 'dave' && me.isAdmin, 'a new member of OIDC_ADMIN_GROUP is created as admin');
  const daveCookie = r.session;

  mock.state.user = { sub: 'u-erin', preferred_username: 'erin', groups: ['staff'] };
  r = await sso(baseB);
  me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.username === 'erin' && !me.isAdmin, 'a user outside it is not');
  mock.state.user = { sub: 'u-erin', preferred_username: 'erin', groups: 'staff hmelj-admins' };
  r = await sso(baseB);
  me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.isAdmin, 'and is promoted at the next sign-in once she is in the group');
  const erinCookie = r.session;

  mock.state.user = { sub: 'u-x', preferred_username: 'x' };
  r = await sso(baseB);
  ok(!r.session && r.error === 'failed', 'a name Hmelj cannot use (one character) is refused rather than half-created');
  mock.state.user = { sub: 'u-nameless', email: 'x@example.com' };
  let mark = logMark(B);
  r = await sso(baseB);
  ok(!r.session && r.error === 'failed' && /OIDC_USERNAME_CLAIM/.test(logSince(B, mark)), 'no claim to name a new user by: refused, and the log says which setting to look at');

  console.log('\nthe username claim only names a NEW user');
  mock.state.user = { sub: 'u-impostor', preferred_username: 'carol' };
  r = await sso(baseB);
  ok(!r.session && r.error === 'name_taken', 'another identity called "carol" is refused, not linked to carol');
  const list = (await call(baseB, 'GET', '/api/admin/users', { cookie: daveCookie })).json;
  ok(list.filter((u) => u.username.startsWith('carol')).length === 1, 'and no "carol2" was made either');
  mock.state.user = { sub: 'u-carol', preferred_username: 'carol' };
  r = await sso(baseB);
  me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.username === 'carol', 'the real carol still gets in');
  ok(me.oidc?.linked && me.oidc.canUnlink === false, 'and with OIDC_ONLY nobody may unlink (it would be their last way in)');

  r = await call(baseB, 'POST', '/api/account/username', { cookie: r.session, body: { newUsername: 'Caroline' } });
  ok(r.status === 200, 'an SSO user can rename herself in Hmelj — the name is no longer the link');
  r = await sso(baseB);
  me = (await call(baseB, 'GET', '/api/session', { cookie: r.session })).json;
  ok(me.username === 'caroline', 'and her identity still finds her under the new name');

  mock.state.requireSecret = 'rotated-at-the-idp';
  mock.state.user = { sub: 'u-carol', preferred_username: 'carol' };
  mark = logMark(B);
  r = await sso(baseB);
  ok(!r.session && r.error === 'failed' && /OIDC_CLIENT_SECRET/.test(logSince(B, mark)), 'a wrong client secret fails, and the log names the setting');
  mock.state.requireSecret = 's3cret:with+odd chars';

  console.log('\nlogout with OIDC_IDP_LOGOUT');
  r = await call(baseB, 'POST', '/api/logout', { cookie: daveCookie });
  ok(r.json?.redirect === `${mock.origin}/application/o/hmelj/end-session/?client_id=hmelj`, 'an SSO session is sent on to the IdP\'s end_session_endpoint');
  ok(!(await call(baseB, 'GET', '/api/session', { cookie: daveCookie })).json.loggedIn, 'after Hmelj\'s own session has ended');
  ok((await call(baseB, 'GET', '/api/session', { cookie: erinCookie })).json.loggedIn, 'nobody else\'s');
} finally {
  B.close();
}

/* ---------- server C: OIDC_ENABLED=false over a complete configuration ---------- */

const portC = await freePort();
const baseC = `http://127.0.0.1:${portC}`;
const C = await startHmelj({
  dataDir: path.join(tmp, 'c'), port: portC,
  extraEnv: { OIDC_ENABLED: 'false', OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: 'hmelj', OIDC_ONLY: 'true' },
});
try {
  console.log('\nOIDC_ENABLED=false');
  const s = (await call(baseC, 'GET', '/api/session')).json;
  ok(s.oidc === null && s.passwordLogin === true, 'no SSO button, and the password form is back (OIDC_ONLY goes with it)');
  const r = await fetch(`${baseC}/auth/oidc/start`, { redirect: 'manual' });
  ok(r.headers.get('location') === '/login.html' && !pick(cookiesOf(r), 'hmelj_oidc_state'), '/auth/oidc/start goes nowhere');
  const first = await call(baseC, 'POST', '/api/signup', { body: { username: 'admin', password: 'admin-pw' } });
  ok((await call(baseC, 'POST', '/api/oidc/link', { cookie: first.cookie })).status === 404, 'and nothing can be linked');
  ok((await call(baseC, 'GET', '/api/session', { cookie: first.cookie })).json.oidc === null, 'Settings shows no SSO card');
} finally {
  C.close();
  await mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
// The in-process import above started session.js's timers; do not wait on them.
process.exit(fail ? 1 : 0);
