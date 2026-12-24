// Hmelj — sign in with OpenID Connect (OIDC_ISSUER and friends).
//
// For an instance that already has a single sign-on: Authentik, Keycloak,
// Authelia, Zitadel, Pocket ID, … The login page gets a "Sign in with SSO"
// button; the identity provider (IdP) checks the person, and Hmelj finds the
// Hmelj user that identity was linked to. Off unless OIDC_ISSUER is set and
// OIDC_ENABLED is not false (server/config.js#readOidc).
//
// ── The flow ────────────────────────────────────────────────────────────────
// Plain authorization code flow with PKCE, state and nonce, endpoints found
// through discovery (${OIDC_ISSUER}/.well-known/openid-configuration):
//
//   GET /auth/oidc/start     → 302 to the IdP, `state` also set as a cookie
//   GET /auth/oidc/callback  → code redeemed server-side → Hmelj session → /
//
// Linking an existing user (Settings › Login) is the same flow, started by
// POST /api/oidc/link instead — under /api, so it needs a session and gets the
// same CSRF protection as every other state-changing route there (a SameSite
// session cookie on a JSON POST). The flow remembers WHICH user started it,
// and the callback only links when the browser arriving there is still signed
// in as that user.
//
// The state cookie is what ties the callback to the browser that started the
// sign-in. Without it, someone could start a sign-in, finish it as THEMSELVES
// at the IdP and send the callback link to somebody else — who would then be
// working in the attacker's Hmelj account (login CSRF). PKCE alone does not
// stop that: the verifier lives on this server, not in the victim's browser.
//
// The Android app starts the same flow from its WebView but runs it in a real
// browser; only its two ends differ — see server/oidcApp.js.
//
// ── Why there is no JWT library ─────────────────────────────────────────────
// The ID token's signature is not checked, and that is allowed rather than
// overlooked: OpenID Connect Core 3.1.3.7 (6) lets a client validate the
// issuer through the TLS connection instead when the token comes straight from
// the token endpoint — which is the only way it ever arrives here, on a
// connection this server opened to an https URL taken from discovery. Nothing
// a browser hands us is ever read as an ID token. That is why the issuer and
// the endpoints must be https (a loopback address is the one exception, for
// testing), and why iss/aud/azp/exp/nonce are still checked: they say the
// token was minted for THIS client and THIS sign-in, which TLS cannot.
//
// Not having a JOSE implementation keeps Hmelj's dependency list where it is
// (Node 22 has fetch and node:crypto covers PKCE), the same choice oauth.js
// made for the mail-account sign-ins.
//
// ── Users ───────────────────────────────────────────────────────────────────
// A sign-in finds its Hmelj user by the identity linked to it — the issuer
// plus the ID token's `sub` (session.js#findUserByOidc) — and by nothing else.
// Not by name or e-mail: those can be changed at the IdP, and matching on them
// let anyone who renamed themselves there to an existing Hmelj name become
// that user, admins included.
//
// An identity gets linked in one of two ways:
//   - an existing user links it in Settings › Login (after signing in the
//     usual way), or
//   - OIDC_AUTO_SIGNUP makes a new user for an identity nobody has linked —
//     also always on an instance with no user at all yet, the "first user can
//     always register" rule /api/signup has, or a fresh OIDC_ONLY instance
//     could never be entered. OIDC_USERNAME_CLAIM only NAMES that new user. A
//     name already taken is refused rather than linked or varied: linking would
//     be the takeover above all over again, and a made-up "alice2" would drop
//     the real alice into an empty account while hers sits unused. The message
//     tells them to sign in with their password and link it instead.
//
// A disabled Hmelj user stays locked out; the IdP has no say over that.
import crypto from 'crypto';
import { config } from './config.js';
import { log } from './log.js';
import { hasAnyUser, createSsoUser, promoteToAdmin, findUserByOidc, linkOidc, isSsoUser } from './session.js';
import { publicBaseFrom } from './oauth.js';
import { flowState, appFromState } from './oidcApp.js';

const olog = log.scope('oidc');

const HTTP_TIMEOUT_MS = 15e3;
// The IdP's clock and ours are allowed to disagree by this much on `exp`.
const CLOCK_SKEW_MS = 2 * 60e3;

/* ---------------- configuration ---------------- */

/** https, or a loopback address — see "Why there is no JWT library" above. */
function secureUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(u.hostname);
}

function configProblem(c) {
  if (!c) return null;
  if (!c.clientId) return 'OIDC_ISSUER is set but OIDC_CLIENT_ID is not';
  if (!secureUrl(c.issuer)) return `OIDC_ISSUER must be an https:// URL (got "${c.issuer}")`;
  return null;
}

const problem = configProblem(config.oidc);
if (config.oidcSwitch === false && process.env.OIDC_ISSUER) {
  olog.info('OIDC_ENABLED=false — sign-in with OpenID Connect is off.');
} else if (config.oidcSwitch === true && !config.oidc) {
  olog.warn('OIDC_ENABLED=true but OIDC_ISSUER is not set — sign-in with OpenID Connect stays off.');
}
if (problem) {
  olog.error(`${problem} — sign-in with OpenID Connect stays off.`);
  // OIDC_ONLY without a working OIDC would lock everybody out, the admin
  // included. Password sign-in stays on until the configuration is fixed.
  if (config.oidc?.only) olog.error('OIDC_ONLY is ignored until then, so password sign-in still works.');
} else if (config.oidc) {
  olog.info(`Sign-in with OpenID Connect on (issuer ${config.oidc.issuer}${config.oidc.only ? ', password sign-in off' : ''})`);
  if (!config.publicUrl) olog.info('Redirect URI is derived from each request (<this instance>/auth/oidc/callback); set HMELJ_PUBLIC_URL if the IdP reports a mismatch.');
}

export const enabled = () => !!config.oidc && !problem;

/** OIDC_ONLY: /api/login, /api/login/totp and /api/signup refuse. */
export const passwordLoginDisabled = () => enabled() && !!config.oidc.only;

/** May this user drop their link? Not if it is their only way in: an SSO-made
 *  user has no password, and with OIDC_ONLY nobody's password works. */
export function canUnlink(user) {
  return !!user?.oidc && !passwordLoginDisabled() && !isSsoUser(user);
}

/** What the logged-out login page needs to know (via /api/session). */
export function publicInfo() {
  return enabled() ? { label: config.oidc.buttonLabel } : null;
}

/** Same rules as oauth.js#redirectUriFrom: HMELJ_PUBLIC_URL, else the
 *  request's (proxy) headers. Has to match the IdP's registration exactly. */
export function redirectUriFrom(req) {
  return publicBaseFrom(req) + '/auth/oidc/callback';
}

/* ---------------- discovery ---------------- */

// Re-read once an hour, so an IdP that changes an endpoint is picked up
// without a restart. A failed refresh keeps using the last good copy.
const DISCOVERY_TTL_MS = 60 * 60e3;
let discovered = null; // { meta, at }

/** fetch() reports a refused connection or a bad certificate as just "fetch
 *  failed"; the reason is on `cause`. */
const describe = (e) => (e?.cause?.message ? `${e.message}: ${e.cause.message}` : e?.message || String(e));

async function discover() {
  const base = config.oidc.issuer.replace(/\/+$/, '');
  const url = `${base}/.well-known/openid-configuration`;
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not reach ${url} — ${describe(e)}`);
  }
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status} — check OIDC_ISSUER`);
  const meta = await res.json().catch(() => null);
  if (!meta) throw new Error(`${url} did not return JSON — check OIDC_ISSUER`);
  // OpenID Connect Discovery 4.3 wants an exact match. A missing or extra
  // trailing slash is forgiven (Authentik's issuers end in one, and it is the
  // easiest thing to get wrong in an env file); the ID token is then checked
  // against the IdP's own spelling.
  if (String(meta.issuer || '').replace(/\/+$/, '') !== base) {
    throw new Error(`The discovery document names the issuer "${meta.issuer}", not "${config.oidc.issuer}" — check OIDC_ISSUER`);
  }
  for (const k of ['authorization_endpoint', 'token_endpoint']) {
    if (!meta[k]) throw new Error(`The discovery document has no ${k}`);
  }
  // The token endpoint is where the ID token comes from, so it carries the
  // whole weight of not checking its signature.
  for (const k of ['token_endpoint', 'userinfo_endpoint']) {
    if (meta[k] && !secureUrl(meta[k])) throw new Error(`${k} is not an https:// URL (${meta[k]})`);
  }
  return meta;
}

async function metadata() {
  if (discovered && Date.now() - discovered.at < DISCOVERY_TTL_MS) return discovered.meta;
  try {
    const meta = await discover();
    discovered = { meta, at: Date.now() };
    return meta;
  } catch (e) {
    if (discovered) {
      olog.warn(`${e.message} — using the configuration read earlier`);
      return discovered.meta;
    }
    throw e;
  }
}

/* ---------------- pending sign-ins ---------------- */

// state -> { nonce, codeVerifier, redirectUri, remember, linkUserId, app, createdAt }
// In memory, like oauth.js's flows: a restart in the middle of a sign-in
// should end it, not resurrect it. Ten minutes covers a password manager and
// an MFA prompt at the IdP.
const flows = new Map();
const FLOW_TTL_MS = 10 * 60e3;
// /auth/oidc/start needs no session, so anybody can fill this map. Old
// entries go first (a Map iterates in insertion order, which here is age).
const MAX_FLOWS = 1000;

function sweepFlows() {
  const cutoff = Date.now() - FLOW_TTL_MS;
  for (const [state, f] of flows) {
    if (f.createdAt >= cutoff && flows.size < MAX_FLOWS) break;
    flows.delete(state);
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = () => b64url(crypto.randomBytes(32));

function sameString(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** The IdP URL to send the browser to. `state` also goes into a cookie (see
 *  stateCookie) — the caller sets both. `linkUserId`: this is Settings'
 *  "Link with SSO" for that (signed-in) user, not a sign-in. `app`: started by
 *  the Android app (oidcApp.js#parseStart). */
export async function startLogin({ redirectUri, remember = true, linkUserId = null, app = null }) {
  const meta = await metadata();
  sweepFlows();
  const state = app ? flowState(app) : random();
  const nonce = random();
  const codeVerifier = random();
  flows.set(state, { nonce, codeVerifier, redirectUri, remember: !!remember, linkUserId, app, createdAt: Date.now() });

  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.oidc.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', config.oidc.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', b64url(crypto.createHash('sha256').update(codeVerifier).digest()));
  url.searchParams.set('code_challenge_method', 'S256');
  return { url: url.toString(), state };
}

/* ---------------- the state cookie ---------------- */

export const STATE_COOKIE = 'hmelj_oidc_state';

// SameSite=Lax, not Strict: the callback is a cross-site top-level navigation
// from the IdP, and Lax is exactly the setting that still sends it there.
// Path-scoped so it never rides along on anything else.
export function stateCookie(state, req) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  return `${STATE_COOKIE}=${state}; HttpOnly; Path=/auth/oidc; SameSite=Lax; Max-Age=${FLOW_TTL_MS / 1000}${secure ? '; Secure' : ''}`;
}
export const clearStateCookie = () => `${STATE_COOKIE}=; HttpOnly; Path=/auth/oidc; SameSite=Lax; Max-Age=0`;

/* ---------------- the callback ---------------- */

// Error codes, not messages: the login page turns each into a translated
// sentence (public/login.html). Putting text from the query string on the page
// would let any link make Hmelj's login page say whatever it likes. The detail
// goes to the server log instead.
function fail(error, detail) {
  olog.warn(`Sign-in failed (${error}): ${detail}`);
  return { ok: false, error };
}

/** RFC 6749 2.3.1: client_secret_basic form-encodes both halves first. */
const formEncode = (s) => encodeURIComponent(s).replace(/%20/g, '+');

async function redeemCode(meta, code, f) {
  const c = config.oidc;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: f.redirectUri,
    code_verifier: f.codeVerifier,
  });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (c.clientSecret) {
    // client_secret_basic is the default the spec gives a provider that does
    // not say; _post only when the provider says it is the one it takes.
    const methods = meta.token_endpoint_auth_methods_supported || ['client_secret_basic'];
    if (!methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
      body.set('client_id', c.clientId);
      body.set('client_secret', c.clientSecret);
    } else {
      headers.Authorization = 'Basic ' + Buffer.from(`${formEncode(c.clientId)}:${formEncode(c.clientSecret)}`).toString('base64');
    }
  } else {
    // A public client: PKCE is what proves the code came back to us.
    body.set('client_id', c.clientId);
  }
  let res;
  try {
    res = await fetch(meta.token_endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Could not reach the token endpoint — ${describe(e)}`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) {
    // The IdP's own error code is the useful diagnostic, and it is not secret.
    throw new Error(`The token endpoint answered ${json?.error_description || json?.error || `HTTP ${res.status}`}`
      + (json?.error === 'invalid_client' ? ' — check OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (a public client has no secret)' : ''));
  }
  if (!json.id_token) throw new Error('The token endpoint returned no id_token — is the "openid" scope allowed for this client?');
  return json;
}

function jwtPayload(jwt) {
  const part = String(jwt).split('.')[1];
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { throw new Error('The id_token is not a readable JWT'); }
}

/** OpenID Connect Core 3.1.3.7, minus the signature (see the top of the file). */
function checkIdToken(id, meta, nonce) {
  const clientId = config.oidc.clientId;
  if (id.iss !== meta.issuer) throw new Error(`The ID token was issued by "${id.iss}", not "${meta.issuer}"`);
  const aud = Array.isArray(id.aud) ? id.aud : [id.aud];
  if (!aud.includes(clientId)) throw new Error(`The ID token is for ${JSON.stringify(id.aud)}, not this client (${clientId})`);
  if (id.azp !== undefined && id.azp !== clientId) throw new Error(`The ID token was requested by "${id.azp}", not this client`);
  if (typeof id.exp !== 'number' || id.exp * 1000 < Date.now() - CLOCK_SKEW_MS) throw new Error('The ID token has expired — is this server\'s clock right?');
  // The nonce ties the token to THIS sign-in: a token minted for another one
  // (replayed, or injected along with a stolen code) does not carry it.
  if (typeof id.nonce !== 'string' || !sameString(id.nonce, nonce)) throw new Error('The ID token\'s nonce does not match this sign-in');
  if (typeof id.sub !== 'string' || !id.sub) throw new Error('The ID token has no subject');
}

/** The ID token's claims, topped up from the userinfo endpoint — some IdPs
 *  put only `sub` in the ID token and everything else behind userinfo. */
async function claimsFrom(meta, tokens, f) {
  const id = jwtPayload(tokens.id_token);
  checkIdToken(id, meta, f.nonce);
  if (!meta.userinfo_endpoint || !tokens.access_token) return id;
  let info = null;
  try {
    const res = await fetch(meta.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.ok) info = await res.json().catch(() => null);
    if (!info) olog.warn(`userinfo answered HTTP ${res.status}${res.ok ? ' without JSON' : ''} — using the ID token's claims only`);
  } catch (e) {
    olog.warn(`userinfo could not be reached — ${describe(e)}; using the ID token's claims only`);
  }
  if (!info) return id;
  // Core 5.3.4: anything else could be somebody else's profile.
  if (info.sub !== id.sub) throw new Error('userinfo describes a different subject than the ID token');
  return { ...id, ...info, sub: id.sub };
}

function groupsOf(claims) {
  const g = claims[config.oidc.groupsClaim];
  if (Array.isArray(g)) return g.map(String);
  return typeof g === 'string' ? g.split(/[\s,]+/).filter(Boolean) : [];
}

/** Promote only, never demote — the same rule as IMAP_LOGIN_ADMINS: leaving a
 *  group at the IdP is not a reason to take away an admin Hmelj gave out. */
function applyAdminGroup(user, claims) {
  const c = config.oidc;
  if (!c.adminGroup || user.isAdmin || !groupsOf(claims).includes(c.adminGroup)) return user;
  promoteToAdmin(user.id);
  olog.info(`${user.username} is an admin now (member of ${c.adminGroup})`);
  return findUserByOidc(user.oidc.iss, user.oidc.sub);
}

/** The Hmelj user linked to this identity, or a new one if allowed. */
function userFor(claims, iss) {
  const c = config.oidc;
  const linked = findUserByOidc(iss, claims.sub);
  if (linked) {
    if (linked.disabled) return fail('disabled', `"${linked.username}" is disabled in Hmelj`);
    return { ok: true, user: applyAdminGroup(linked, claims) };
  }
  if (!c.autoSignup && hasAnyUser()) {
    return fail('not_linked', `No Hmelj user is linked to sub ${claims.sub} and OIDC_AUTO_SIGNUP is off — the user can link it in Settings › Login`);
  }
  // A new user. The claim only names them; it never finds anybody.
  const raw = claims[c.usernameClaim];
  if (typeof raw !== 'string' || !raw.trim()) {
    return fail('failed', `The IdP sent no "${c.usernameClaim}" claim to name a new user by (it sent: ${Object.keys(claims).join(', ')}). Set OIDC_USERNAME_CLAIM, or add the scope that carries it to OIDC_SCOPES`);
  }
  // Not a security boundary any more (the name finds nobody), but an
  // unverified address is still a poor name to hand out.
  if (c.usernameClaim === 'email' && claims.email_verified === false) {
    return fail('failed', `The e-mail address ${raw} is not verified at the IdP`);
  }
  const username = raw.trim();
  const inAdminGroup = !!c.adminGroup && groupsOf(claims).includes(c.adminGroup);
  let user;
  try {
    user = createSsoUser(username, { admin: inAdminGroup, oidc: { iss, sub: claims.sub } });
  } catch (e) {
    if (e.code === 'name_taken') return fail('name_taken', `A Hmelj user "${username.toLowerCase()}" already exists and is not linked to sub ${claims.sub} — refused rather than taken over`);
    return fail('failed', `Could not create the user "${username}": ${e.message}`);
  }
  olog.info(`New user ${user.username} from OpenID Connect${user.isAdmin ? ' (admin)' : ''}`);
  return { ok: true, user };
}

/** Settings' "Link with SSO": attach the identity to the user who started it.
 *  `f` is the flow or, from the app, the redeemed code's grant. */
export function linkFor(claims, iss, f, sessionUserId) {
  // The state cookie already ties the callback to this browser; this also
  // ties it to the ACCOUNT — a browser that was signed out, or signed in as
  // somebody else, in the meantime links nothing.
  if (sessionUserId !== f.linkUserId) return fail('link_session', 'The browser finishing the link is not signed in as the user who started it');
  try {
    linkOidc(f.linkUserId, { iss, sub: claims.sub });
  } catch (e) {
    return fail(e.code === 'link_taken' ? 'link_taken' : 'failed', `Cannot link sub ${claims.sub}: ${e.message}`);
  }
  olog.info(`Linked sub ${claims.sub} to user ${f.linkUserId}`);
  return { ok: true, linked: true };
}

/**
 * The whole callback. A sign-in: `{ ok: true, user, remember }`. A link
 * (Settings): `{ ok: true, linked: true }`. Otherwise `{ ok: false, error,
 * link }` with one of the codes public/login.html and app.js know — state,
 * denied, idp, unavailable, failed, not_linked, name_taken, disabled,
 * link_taken, link_session. `link` says which page the answer belongs on.
 *
 * `app` is set when the Android app started it: the answer then goes back there
 * (oidcApp.js#returnPage). A link is not made yet in that case — this browser
 * has no session to check — but handed on as `{ ok: true, link: true, identity,
 * linkUserId }` for the app to finish.
 * Never throws.
 */
export async function completeLogin({ query, cookieState, sessionUserId = null }) {
  const state = String(query.state || '');
  const f = state ? flows.get(state) : null;
  // Single use, whatever happens next: a replayed callback finds nothing.
  if (f) flows.delete(state);
  // Without a flow there is no telling sign-in from link; a browser that is
  // signed in was most likely linking, and the login page would only bounce
  // it on to the app and lose the message.
  if (!f || Date.now() - f.createdAt > FLOW_TTL_MS) return { ...fail('state', 'Unknown, expired or already used state'), link: !!sessionUserId, app: appFromState(state) };
  const r = await finish(f, state, query, cookieState, sessionUserId);
  return { ...r, app: f.app, ...(r.ok ? {} : { link: !!f.linkUserId }) };
}

async function finish(f, state, query, cookieState, sessionUserId) {
  if (!cookieState || !sameString(cookieState, state)) return fail('state', 'The state does not belong to this browser (no or another state cookie)');

  if (query.error) {
    const detail = `The IdP answered ${query.error}${query.error_description ? `: ${query.error_description}` : ''}`;
    return fail(query.error === 'access_denied' ? 'denied' : 'idp', detail);
  }
  if (!query.code) return fail('idp', 'The IdP returned no authorization code');

  let meta;
  try { meta = await metadata(); } catch (e) { return fail('unavailable', e.message); }
  let claims;
  try {
    const tokens = await redeemCode(meta, String(query.code), f);
    claims = await claimsFrom(meta, tokens, f);
  } catch (e) {
    return fail('failed', e.message);
  }
  if (f.linkUserId && f.app) return { ok: true, link: true, linkUserId: f.linkUserId, identity: { iss: meta.issuer, sub: claims.sub } };
  if (f.linkUserId) return linkFor(claims, meta.issuer, f, sessionUserId);
  const r = userFor(claims, meta.issuer);
  if (r.ok) olog.info(`Signed in: ${r.user.username} (sub ${claims.sub})${f.app ? ', going back to the app' : ''}`);
  return r.ok ? { ...r, remember: f.remember } : r;
}

/* ---------------- logout ---------------- */

/**
 * OIDC_IDP_LOGOUT: where to send the browser after Hmelj's own logout so the
 * IdP's session ends too (RP-Initiated Logout 1.0), or null. Off by default —
 * it signs the person out of every other app on that IdP as well.
 *
 * Only client_id goes along, no post_logout_redirect_uri: most IdPs reject
 * one that was not registered separately, and a hard error page is a worse
 * end to a logout than the IdP's own "you are signed out".
 */
export async function logoutUrl() {
  if (!enabled() || !config.oidc.idpLogout) return null;
  try {
    const meta = await metadata();
    if (!meta.end_session_endpoint) return null;
    const url = new URL(meta.end_session_endpoint);
    url.searchParams.set('client_id', config.oidc.clientId);
    return url.toString();
  } catch (e) {
    olog.warn(`No IdP logout: ${e.message}`);
    return null;
  }
}

export const __test = { secureUrl, checkIdToken, groupsOf };
