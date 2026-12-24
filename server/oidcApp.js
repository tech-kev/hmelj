// Hmelj — single sign-on for the Android app (the server half; the app's is
// Android/…/SsoLogin.kt, the sign-in itself is server/oidc.js).
//
// The app shows Hmelj in a WebView, but the identity provider has to be opened
// in a real browser (RFC 8252: providers refuse embedded views, and the
// person's existing sign-in lives in the browser). That browser has its own
// cookie jar, so a session set there never reaches the app. Instead:
//
//   app      GET  /auth/oidc/start?app=<id>&challenge=…&state=…   in a Custom Tab
//   browser       … the normal sign-in, same redirect URI as ever …
//   server   GET  /auth/oidc/callback → NO session; a small page that opens
//                 <id>://auth?code=…&state=…
//   app      POST /auth/oidc/app { code, verifier } → the session cookie
//
// What keeps that safe:
//   - The code is random, works once, for a minute, and only together with the
//     verifier whose SHA-256 the app sent along at the start (PKCE's S256, one
//     level further out). Another app that catches the link has a useless code.
//   - The link names the app's PACKAGE (an intent: URL), so a browser that
//     knows those — Chrome and its relatives, Firefox — hands it to no other app
//     even if one registered the same scheme.
//   - The scheme comes from the list below, never from the request.
//   - `state` is the app's own: it drops an answer to a sign-in it did not
//     start (login CSRF). It is echoed, not trusted, here.
//   - The session token is only ever in a Set-Cookie header, never in a URL.
//   - The POST must be JSON (index.js), which no foreign page can send without
//     a CORS preflight — a plain form post could sign somebody in as the
//     attacker.
//
// Everything is in memory, like oidc.js's flows: a restart ends a sign-in
// rather than resurrecting it.
import crypto from 'crypto';
import * as pushI18n from './pushI18n.js';

/** Application ids of the Android app (release and debug build). Each is also
 *  the scheme that build listens on. */
const APPS = ['com.hmelj.app', 'com.hmelj.app.debug'];

const CODE_TTL_MS = 60e3;
const TICKET_TTL_MS = 60e3;
const MAX_ENTRIES = 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const random = () => b64url(crypto.randomBytes(32));

/* ---------------- what the app sends ---------------- */

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;      // a SHA-256, base64url
const VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;   // RFC 7636's length
const APP_STATE = /^[A-Za-z0-9_-]{16,64}$/;

/** The app's part of /auth/oidc/start's query: `{ id, challenge, state }`,
 *  or null when any of it is missing or malformed. */
export function parseStart(query) {
  const { app: id, challenge, state } = query;
  if (!APPS.includes(id)) return null;
  if (typeof challenge !== 'string' || !CHALLENGE.test(challenge)) return null;
  if (typeof state !== 'string' || !APP_STATE.test(state)) return null;
  return { id, challenge, state };
}

/** The `state` for the identity provider carries the app's, so that a callback
 *  this server no longer knows (it restarted, ten minutes passed) can still
 *  send the person back to the app with an explanation. */
export const flowState = (app) => `${app.id}~${app.state}~${random()}`;

/** `{ id, state }` out of such a state, or null for a browser's sign-in. */
export function appFromState(raw) {
  const [id, state, rest] = String(raw || '').split('~');
  return rest && APPS.includes(id) && APP_STATE.test(state) ? { id, state } : null;
}

/* ---------------- one-time values ---------------- */

/** Short-lived values that work once. Kept by hash, so neither the lookup's
 *  timing nor a look into memory gives one away. */
function oneTimeStore(ttlMs) {
  const entries = new Map(); // sha256(value) -> { data, at }
  return {
    issue(data) {
      const cutoff = Date.now() - ttlMs;
      for (const [k, e] of entries) {
        if (e.at >= cutoff && entries.size < MAX_ENTRIES) break; // the rest is younger
        entries.delete(k);
      }
      const value = random();
      entries.set(b64url(sha256(value)), { data, at: Date.now() });
      return value;
    },
    /** Spent by being shown, right or wrong. */
    claim(value) {
      const key = b64url(sha256(value));
      const e = entries.get(key);
      entries.delete(key);
      return e && Date.now() - e.at <= ttlMs ? e.data : null;
    },
  };
}

const codes = oneTimeStore(CODE_TTL_MS);
const linkTickets = oneTimeStore(TICKET_TTL_MS);

/** A code for a finished sign-in. `grant` is what redeemCode gives back. */
export const issueCode = (app, grant) => codes.issue({ challenge: app.challenge, grant });

/** The grant behind a code, or null: unknown, used, expired, or not the app
 *  that started it. */
export function redeemCode(code, verifier) {
  const entry = codes.claim(code);
  if (!entry || typeof verifier !== 'string' || !VERIFIER.test(verifier)) return null;
  return crypto.timingSafeEqual(Buffer.from(b64url(sha256(verifier))), Buffer.from(entry.challenge)) ? entry.grant : null;
}

// "Link with SSO" in the app: the Custom Tab carries no Hmelj session, so the
// page (which has one) gets a ticket saying who is linking and the tab brings
// it to /auth/oidc/start. It decides nothing by itself — the identity is only
// attached when the app redeems the code WITH that user's session.
export const issueLinkTicket = (userId) => linkTickets.issue(userId);
export const claimLinkTicket = (ticket) => linkTickets.claim(ticket);

/* ---------------- the way back to the app ---------------- */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The two spellings of the link: `intent` for browsers that know intent:
 *  URLs (only this package may answer), `plain` for the others. */
export function appLinks(app, { code, error }) {
  const query = new URLSearchParams({ ...(code ? { code } : { error }), state: app.state });
  return {
    intent: `intent://auth?${query}#Intent;scheme=${app.id};package=${app.id};end`,
    plain: `${app.id}://auth?${query}`,
  };
}

/** The page the browser ends on. It opens the app by itself; a browser that
 *  wants a tap for that has the button, and one that does not know intent:
 *  URLs gets the plain link once the button has visibly done nothing. */
export function returnPage(req, app, { code = null, error = null }) {
  const lang = req.acceptsLanguages?.(['en', 'de', 'fr', 'sl']) || 'en';
  const t = (key) => esc(pushI18n.t(lang, key));
  const links = appLinks(app, { code, error });
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Hmelj — ${t('Back to the app')}</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/css/app.css">
<style>
  .back-wrap { min-height: 100vh; box-sizing: border-box; padding: 24px 16px; display: flex; align-items: center; justify-content: center; background: var(--bg); }
  .back-card { width: min(400px, 100%); box-sizing: border-box; padding: 36px 28px; text-align: center; background: var(--surface); color: var(--text);
    border: 1px solid var(--border); border-radius: 18px; box-shadow: var(--shadow-pop); }
  .back-card h1 { margin: 12px 0 8px; font-size: 22px; font-weight: 600; letter-spacing: -.01em; }
  .back-card p { margin: 0; font-size: 15px; line-height: 1.5; color: var(--text-dim); }
  .back-card .open { display: block; margin-top: 24px; padding: 14px; border-radius: 24px; font-size: 16px; font-weight: 500;
    text-decoration: none; background: var(--accent); color: var(--on-accent, #fff); }
  .back-card .plain { display: inline-block; margin-top: 18px; padding: 6px; font-size: 14px; color: var(--accent-ink); }
  .back-card .plain[hidden] { display: none; }
</style></head>
<body><main class="back-wrap"><div class="back-card">
  <img src="/icons/icon-mark.svg" alt="" width="64" height="64">
  <h1>${t(error ? 'Sign-in not finished' : 'Almost done')}</h1>
  <p>${t(error
    ? 'Go back to the Hmelj app — it tells you what happened, and you can try again there.'
    : 'The Hmelj app opens by itself. If it does not, tap the button within a minute.')}</p>
  <a class="open" id="open" href="${esc(links.intent)}">${t('Back to the app')}</a>
  <a class="plain" id="plain" href="${esc(links.plain)}" hidden>${t('Nothing happens? Try this link')}</a>
</div></main>
<script>
  document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const open = document.getElementById('open');
  open.addEventListener('click', () => setTimeout(() => {
    if (document.visibilityState === 'visible') document.getElementById('plain').hidden = false;
  }, 1500));
  // Not before the page is up: it has to stand if the browser wants a tap.
  addEventListener('load', () => location.replace(open.href));
</script></body></html>`;
}
