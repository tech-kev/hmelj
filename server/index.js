import express from 'express';
import path from 'path';
import fs from 'fs';
// Explicit, though `crypto.randomUUID()` below worked without it: that was the
// WebCrypto global, which has randomUUID but NOT randomBytes — and the login
// ticket needs randomBytes. node:crypto has both, so naming it here makes the
// existing calls mean the same thing and the new one work at all.
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';
import sanitizeHtml from 'sanitize-html';
import multer from 'multer';
import { config } from './config.js';
import { store, reconcileIdentities } from './store.js';
import * as imap from './mailClient.js';
import { sendMail, allRecipients, buildRaw, resolveIdentityAndAccount, invalidRecipients, sendRawMessage, assertComposePayload } from './smtpClient.js';
import { buildMdn, receiptAddressOf } from './readReceipt.js';
import { trustedDomains } from './trustedDomains.js';
import { collapseQuotedHtml, anchorsIn } from './quoteCollapse.js';
import { pickUnsubscribeAnchor } from './unsubscribe.js';
import { performUnsubscribe, rememberUnsubscribe } from './unsubscribeSend.js';
import { BOX_FOLDER, isBox, HOME_FALLBACK, noteOrigins, recallOrigin, dropOrigins, planReturn, originKey } from './refile.js';
import { isActionable } from './icalendar.js';
import { answerByMail, answerKey } from './itip.js';
import * as invitations from './invitations.js';
import { createByteLru, attachmentKey, etagFor, etagMatches } from './attachmentCache.js';
import { zipSync, safeEntryName } from './zip.js';
import { runFilters, noteFiled } from './filters.js';
import { followRename, forgetFolder, planFolderDelete } from './folderRename.js';
import * as archive from './archive.js';
import * as archiveRules from './archiveRules.js';
import * as autoArchive from './autoArchive.js';
import * as draftFates from './draftFates.js';
import * as followUps from './followUps.js';
import * as outOfOffice from './outOfOffice.js';
import { OwnAddresses, domainsOf as catchAllDomainsOf, effectiveFrom, effectiveName, assertFrom } from './catchAll.js';
import {
  requireAuth, createSession, destroySession, sessionFromRequest,
  setSessionCookie, clearSessionCookie, parseCookies, COOKIE_NAME,
  createUser, verifyUser, hasAnyUser, findUser, isMailboxUser, isSsoUser, unlinkOidc,
  loginAllowed, loginFailed, loginSucceeded,
  secondFactorAllowed, secondFactorFailed, secondFactorSucceeded,
  isAdminUser, listUsers, setUserDisabled, deleteUser, getAllowSignup, setAllowSignup,
  changePassword, renameUser,
  totpEnabled, getTotp, setPendingTotp, enableTotp, disableTotp, resetRecoveryCodes, verifySecondFactor,
} from './session.js';
import { generateSecret, verify as verifyTotpCode, otpauthUri, generateRecoveryCodes } from './totp.js';
import * as imapLogin from './imapLogin.js';
import * as oidc from './oidc.js';
import * as oidcApp from './oidcApp.js';
import { allowedHosts as allowedMailHosts } from './mailHosts.js';
import * as accounts from './accounts.js';
import { addContacts, learnRecipients } from './contacts.js';
import { expandPayloadGroups } from './contactGroups.js';
import * as contactSources from './contactSources.js';
import * as vcard from './vcard.js';
import * as contactsSync from './contactsSync/index.js';
import * as contactSyncRunner from './contactSyncRunner.js';
import * as calendarStore from './calendarStore.js';
import * as calendarBackends from './calendar/index.js';
import * as calendarEvents from './calendarEvents.js';
import * as calendarSync from './calendarSync.js';
import * as calendarReminders from './calendarReminders.js';
import * as calendarWrite from './calendarWrite.js';
import * as appPasswords from './appPasswords.js';
import * as davPublish from './davPublish.js';
import { davRouter, wellKnownRedirects } from './davServer.js';
import * as oauth from './oauth.js';
import * as idle from './idle.js';
// Imported directly, not through mailClient's protocol dispatch: contacts have
// no IMAP counterpart to dispatch to, so the routes using these check the
// account type themselves instead.
import * as ewsClient from './ewsClient.js';
import * as graphClient from './graphClient.js';
import * as jmapClient from './jmapClient.js';
// Direct (not via mailClient's type dispatch) — dropping pooled connections is
// IMAP-specific plumbing, not one of the protocol-agnostic mail operations.
import * as imapClient from './imapClient.js';
import * as scheduledSend from './scheduledSend.js';
import * as attachmentRefs from './attachmentRefs.js';
import * as snooze from './snooze.js';
import * as returned from './returned.js';
import { normalizeId, threadKeyFrom } from './threading.js';
import * as exportLib from './export.js';
import * as accountOverrides from './accountOverrides.js';
import { currentUser, runAsAccount, runAsViewer, runWithAccount, userKey } from './session.js';
import { listPresets, savePreset, deletePreset } from './presets.js';
import * as fonts from './fonts.js';
import * as cache from './cache.js';
import * as sync from './sync.js';
import * as push from './push.js';
import * as pushDevices from './pushDevices.js';
import * as pushJournal from './pushJournal.js';
import * as contentCache from './contentCache.js';
import * as events from './events.js';
import * as jobs from './jobs.js';
import * as bulkJobs from './bulkJobs.js';
import * as scope from './scope.js';
import * as unread from './unread.js';
import * as holidays from './holidays.js';
import * as schedule from './schedule.js';
import * as analytics from './analytics.js';
import * as mailIndex from './mailIndex.js';
import * as appSync from './appSync.js';
import * as appActions from './appActions.js';
import { sendJson } from './gzip.js';
import { sweepLoop } from './ledger.js';
import * as archiveSuggestions from './archiveSuggestions.js';
import * as proofread from './proofread.js';
import * as userLog from './userLog.js';
import {
  queryNeedsBodySearch, onlyAttachmentTerms, queryUsesFields, extractStarredTerm, splitFolderTerms, resolveFolders, withSubfolders, resolveDates,
} from './searchQuery.js';
import * as subjectRules from './subjectRules.js';
import { groupByKey, mergeGroupResults } from './unifiedMerge.js';
import { log } from './log.js';
import '../public/js/listSort.js';
import * as pushI18n from './pushI18n.js';
import * as draftLinks from './draftLinks.js';
import * as uidValidity from './uidValidity.js';

const reqLog = log.scope('http');
const htmlLog = log.scope('html');
const currentUserAccountId = () => currentUser().accountId || '';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// Who may tell us the client's address — see config.trustProxy. Not `true`:
// that trusts a header any client can write.
app.set('trust proxy', config.trustProxy);
if (config.trustProxy === true) {
  log.warn('TRUST_PROXY=true trusts X-Forwarded-For from anyone, so a client can choose its own address and get around the login lockout. Use TRUST_PROXY=1 (one reverse proxy) or the proxy\'s address instead.');
}
// Behind a proxy with TRUST_PROXY unset, every visitor shares the proxy's
// address: one lockout for everybody, and the logs name the proxy. Say so once.
let proxyHintShown = false;
app.use((req, res, next) => {
  if (!proxyHintShown && !config.trustProxy && req.headers['x-forwarded-for']) {
    proxyHintShown = true;
    log.warn(`Requests arrive with X-Forwarded-For but TRUST_PROXY is not set, so client addresses are taken from the connection (${req.socket?.remoteAddress || 'unknown'}). If Hmelj is behind a reverse proxy, set TRUST_PROXY=1 (or the proxy's address) so the login lockout and the logs see each visitor separately.`);
  }
  next();
});
/*
 * Browser hardening on every response.
 *
 * - frame-ancestors / X-Frame-Options: nothing outside Hmelj may put Hmelj in
 *   a frame — the clickjacking setup for "press Delete all" under a decoy.
 *   'self' because the app frames its own pages (message.html in index.html).
 * - nosniff: an attachment served as text/plain stays text, rather than
 *   being sniffed into HTML that runs on this origin.
 * - Referrer-Policy same-origin: a remote image a user DOES allow in a
 *   message is still not told which Hmelj server, or which page of it, it was
 *   opened from.
 * - object-src: plugins, with one exception — the attachment viewer shows a
 *   PDF in an <embed> of a blob: URL it made itself (attachmentViewer.js), and
 *   'none' left that preview a blank white page.
 * - base-uri: a <base href> that would re-point every relative URL.
 * - frame-src: nothing from elsewhere in a frame. A message can not send the frame
 *   it is shown in to another site either (<meta http-equiv="refresh">), should one
 *   ever get through sanitizeMessageHtml().
 *
 * Deliberately NOT a script-src. The pages carry inline scripts and on*=
 * handlers, and the message frame is srcdoc, which INHERITS this policy — a
 * script rule here would switch off its theme script too. That is its own,
 * larger change; see notes-archive/SECURITY-AUDIT-2026-12-19.md.
 */
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "frame-ancestors 'self'; object-src blob:; base-uri 'self'; frame-src 'self' blob:",
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  next();
});
app.use(express.json({ limit: '50mb' })); // attachments come base64 in JSON
/**
 * Serves the three HTML entry points with a version stamp on every local
 * script/stylesheet URL: `/js/app.js` → `/js/app.js?v=<newest asset mtime>`.
 *
 * Why this exists: this app has no build step and therefore no content-hashed
 * filenames, so every deploy relied on the browser revalidating each file. It
 * mostly does — but "mostly" produced the worst possible failure mode, a page
 * running a MIXTURE of old and new files, which looks exactly like a feature
 * being broken rather than stale. (Symptom that found it: a message-frame
 * change that provably worked against 377 real messages offline did nothing in
 * the browser, while an app.js change from the same deploy was live.) A changed
 * file changes the URL, and a URL that has never been requested cannot be
 * stale — in the browser cache, in a service worker, or in a proxy.
 *
 * The stamp is the newest mtime among public/js, css and i18n, cached for a
 * few seconds so this costs one stat sweep per burst of requests rather than
 * one per file.
 */
const HTML_ENTRY_POINTS = { '/': 'index.html', '/index.html': 'index.html', '/login.html': 'login.html', '/message.html': 'message.html' };
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
let assetStamp = { value: '0', at: 0 };
function currentAssetStamp() {
  if (Date.now() - assetStamp.at < 5000) return assetStamp.value;
  let newest = 0;
  for (const dir of ['js', 'css', 'i18n']) {
    let names = [];
    try { names = fs.readdirSync(path.join(PUBLIC_DIR, dir)); } catch { continue; }
    for (const n of names) {
      try { newest = Math.max(newest, fs.statSync(path.join(PUBLIC_DIR, dir, n)).mtimeMs); } catch { /* vanished mid-sweep */ }
    }
  }
  assetStamp = { value: Math.round(newest).toString(36), at: Date.now() };
  return assetStamp.value;
}
app.get(Object.keys(HTML_ENTRY_POINTS), (req, res, next) => {
  const file = path.join(PUBLIC_DIR, HTML_ENTRY_POINTS[req.path]);
  let html;
  try { html = fs.readFileSync(file, 'utf8'); } catch { return next(); }
  const v = currentAssetStamp();
  // Local /js and /css only — never a URL with a query of its own, and never
  // anything off-site.
  html = html.replace(/(<(?:script|link)[^>]*\s(?:src|href)=")(\/(?:js|css)\/[^"?]+)(")/g, `$1$2?v=${v}$3`);
  res.set('Cache-Control', 'no-cache'); // the shell itself must always be revalidated — it names the versions
  res.type('html').send(html);
});
// The CalDAV/CardDAV server, and RFC 6764's auto-discovery for it. Both are
// registered BEFORE the static handler: `/.well-known/*` would otherwise be a
// 404 from the file server before it ever reached the redirect, and every
// client's auto-discovery would fail on a path the user cannot see.
//
// Its own authentication, deliberately outside `app.use('/api', requireAuth)`
// below — a DAV client speaks HTTP Basic and has no cookie. See
// server/appPasswords.js for why the login password is not accepted there.
wellKnownRedirects(app, '/dav');
app.use('/dav', davRouter());

/**
 * The web app manifest, translated.
 *
 * Everything else visible in this app goes through public/js/i18n.js at
 * runtime. The manifest cannot: the OS reads it at INSTALL time and builds the
 * window title and the taskbar right-click jump list from it, long before any
 * of our JavaScript exists. A Slovenian user pinning Hmelj to the taskbar got
 * an English "Compose" in the jump list for exactly that reason — the same
 * class of bug as the push-notification buttons, and fixed the same way
 * (server/pushI18n.js reads the frontend's own catalogs).
 *
 * The language comes from the query string rather than the session, because a
 * manifest is fetched with credentials omitted by default — there is no cookie
 * on this request to read a user's settings from. public/js/i18n.js points the
 * <link> at ?lang=<current> once it knows, which is also what makes the OS
 * notice a language change: the URL changes, so the manifest is re-read.
 *
 * Registered BEFORE express.static, or the file on disk wins.
 */
app.get('/manifest.webmanifest', (req, res) => {
  const lang = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(String(req.query.lang || '')) ? String(req.query.lang) : 'en';
  const t = (k) => pushI18n.t(lang, k);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'manifest.webmanifest'), 'utf8'));
  } catch (e) {
    log.warn(`Could not read the manifest: ${e.message}`);
    return res.status(500).json({ error: 'No manifest' });
  }
  manifest.lang = lang;
  manifest.description = t(manifest.description);
  manifest.shortcuts = (manifest.shortcuts || []).map((sc) => ({ ...sc, name: t(sc.name) }));
  // `name` and `short_name` stay as they are on purpose: "Hmelj" is the
  // application's name, not a word, and translating it would rename the app in
  // the launcher.
  res.type('application/manifest+json');
  // Re-read when the language changes — which it does by changing the URL —
  // but not on every load: an installed PWA re-fetches this periodically.
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(manifest);
});

/**
 * A ?v=-stamped script or stylesheet can be cached forever.
 *
 * The HTML entry points above rewrite every local /js and /css reference to
 * carry `?v=<asset mtime>` — so the URL itself changes whenever the file does,
 * which is the entire precondition for `immutable`. Without this they were
 * served with express.static's default (revalidate on every load), which is
 * correct but leaves nothing durable in a browser's HTTP cache.
 *
 * Durability is the point: the Android shell has no service worker to fall
 * back on (a plain-http LAN address is not a secure context), so when there is
 * no network it loads the app out of the WebView's HTTP cache instead. That
 * cache can only hold what it was allowed to store. Nothing here is a
 * behaviour change online — a changed file gets a new URL either way.
 *
 * Set through express.static's own `setHeaders` rather than a middleware in
 * front of it, so it can only ever affect files this mount actually serves —
 * and because send() applies its own Cache-Control only when the header is not
 * already set, which makes this the last word without turning its default off
 * for everything else. ETag and Last-Modified are untouched either way, so an
 * unstamped request (a direct hit, an old bookmark) still revalidates exactly
 * as it always did.
 */
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, filePath) {
    if (res.req?.query?.v && /[/\\](?:js|css|i18n)[/\\]/.test(filePath)) {
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    // public/images — the app's own icon set (see app.js#iconHtml). These are
    // referenced from JS at runtime rather than from the HTML, so the ?v=
    // rewriter above never sees them and they would otherwise revalidate on
    // every single load. A day, not a year: without a stamp in the URL there is
    // nothing to invalidate, and an icon replaced in place should not be able
    // to stay wrong for a year on the one client that has no service worker to
    // fall back on — the Android shell, which reads its whole app out of the
    // WebView's HTTP cache when there is no network (see the note above).
    else if (/[/\\]images[/\\]/.test(filePath)) {
      res.set('Cache-Control', 'public, max-age=86400');
    }
    // Everything else falls through to send's own default (`public, max-age=0`,
    // i.e. revalidate every time), which it only applies when nothing has set
    // the header already — exactly today's behaviour for every unstamped file.
  },
}));
// Admin-uploaded custom fonts (see server/fonts.js) — unauthenticated, same
// as the public/ mount above: font files aren't sensitive, and gating this
// would only complicate the CSS @font-face/iframe fetch path for no real
// benefit (every filename actually reachable here is one the fonts.json
// manifest itself put there).
//
// `Access-Control-Allow-Origin: *`, and it is not optional: the message
// reading pane renders every body inside a SANDBOXED srcdoc iframe with no
// `allow-same-origin` (messageFrame.js#buildFrame), which gives that document
// an OPAQUE origin. A font is always fetched in CORS mode, and from an opaque
// origin every request is cross-origin — including one back to this very
// server. Without the header the browser fetches the file, gets its 200, and
// then refuses to use it:
//
//   downloadable font: download failed … cross-site access not allowed
//
// So a custom Message font silently fell back to the default in the reading
// pane, while the same family worked everywhere else in the app — app.js
// injects the identical @font-face into the MAIN document, which is
// same-origin and needs no header. Nothing is given away by this: the mount is
// already unauthenticated (see above), so the header only lets the browser use
// bytes it was always allowed to download.
app.use('/fonts/custom', express.static(path.join(config.dataDir, 'fonts'), {
  index: false,
  dotfiles: 'deny',
  setHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    // Belt and braces for a deployment that ever turns on COEP: without this a
    // cross-origin subresource is blocked before CORS is even consulted.
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));
const uploadFont = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
// multer's own middleware calls next(err) on failure (oversized file, bad
// field) rather than throwing — this app has no global 4-arg Express error
// handler anywhere (nothing else needed one before this, the first real
// multipart upload), so an unwrapped multer error would otherwise fall
// through to Express's default HTML error page instead of a clean JSON 400.
const uploadFontMw = (req, res, next) => {
  uploadFont.single('font')(req, res, (err) => {
    if (!err) return next();
    res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Font file is too large (5MB max)' : err.message });
  });
};

// One line per request at debug level: method, path, status, duration, and
// (for mail routes) which account — the fastest way to see what the
// frontend is actually asking for when something looks wrong.
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    reqLog.debug(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

// 502 and 504 are what a proxy says about a server it cannot reach. Cloudflare replaces
// such an answer with a page of its own, so a mail server's refusal arrived in the browser
// as "Hmelj is offline". What Hmelj itself has to report never goes out under them.
app.use((req, res, next) => {
  const status = res.status.bind(res);
  res.status = (code) => status(code === 502 || code === 504 ? 500 : code);
  next();
});

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.abandoned) return; // a search whose browser has hung up: no failure, and nobody to tell
  if ((!e.status || e.status >= 500) && !e.paused) { // the rejection itself is in there already
    log.error(`${req.method} ${req.originalUrl}:`, e.stack || e.message);
    // Also into the user's own log (Settings → Log). Only real failures, never
    // a 4xx: a validation complaint is already on screen as a toast and would
    // just be noise here. This one hook covers every mutation route at once —
    // marking read/unread, moving, deleting, folder operations — which is what
    // the user asked to be able to see without reading a terminal.
    try {
      userLog.record(currentUser().viewerKey, {
        level: 'error',
        category: userLogCategory(req.originalUrl || ''),
        message: e.message,
        detail: `${req.method} ${(req.originalUrl || '').split('?')[0]}`,
        accountId: currentUser().accountId || null,
      });
    } catch { /* no session context (an unauthenticated route) — nothing to attribute it to */ }
  }
  res.status(failStatus(e)).json({ error: e.message, ...(e.renumbered ? { code: 'renumbered' } : {}), ...e.answer });
});

/** The status a failed request answers with. Never 401: to the browser that means
 *  exactly one thing, "you are not signed in to Hmelj", and it goes to the login
 *  page (public/js/api.js). The errors carrying a 401 here come from SOMEBODY
 *  ELSE's server — a mistyped CardDAV password, a Microsoft sign-in that ran out —
 *  and threw the user out of Hmelj without ever showing the message. */
function failStatus(e, fallback = 500) { return e.status === 401 ? 424 : e.status || fallback; }

/** A rough bucket for the Log tab's grouping, from the route that failed. The
 *  client turns these into translated labels; anything unrecognised falls back
 *  to being shown as-is next to the method+path in the entry's detail. */
function userLogCategory(url) {
  const p = url.split('?')[0];
  if (p.includes('/flags')) return 'flags';
  if (p.includes('/move') || p.includes('/copy')) return 'move';
  if (p.includes('/delete') || p.includes('/empty')) return 'delete';
  if (p.includes('/send') || p.includes('/drafts')) return 'send';
  if (p.includes('/filters')) return 'filter';
  if (p.includes('/folders')) return 'folder';
  if (p.includes('/accounts')) return 'account';
  if (p.includes('/sync')) return 'sync';
  if (p.includes('/message')) return 'message';
  return 'general';
}

// ---------- status ----------
// Lightweight liveness probe for Docker/K8s — no IMAP round-trip.
app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------- auth (public routes) ----------
// Hmelj users are local accounts (see session.js); mail accounts are attached
// per user afterwards through the account wizard.
// OIDC_ONLY (server/oidc.js): every way in that takes a password says no.
const PASSWORD_LOGIN_OFF = 'Password sign-in is disabled — use single sign-on';

app.post('/api/signup', wrap(async (req, res) => {
  if (oidc.passwordLoginDisabled()) return res.status(403).json({ error: PASSWORD_LOGIN_OFF });
  // First user can always register (initial setup); afterwards allowSignup rules.
  if (!getAllowSignup() && hasAnyUser()) return res.status(403).json({ error: 'Sign-up is disabled on this Hmelj instance' });
  const { username, password, remember } = req.body || {};
  try {
    const user = createUser(username, password);
    const token = createSession(user, remember !== false);
    setSessionCookie(res, token, req, remember !== false);
    log.info(`Signed up: ${user.username}${user.isAdmin ? ' (admin)' : ''}`);
    res.json({ ok: true, username: user.username, displayUsername: user.displayUsername || user.username });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* ---------- the second factor's half-finished logins ----------
 *
 * A password that checks out on an account with 2FA does NOT get a session. It
 * gets a ticket: a random handle to "this user got their password right, a
 * moment ago", which /api/login/totp trades for a real session once the code
 * checks out too.
 *
 * In memory and not persisted, deliberately — unlike sessions, which survive a
 * restart on purpose (session.js). A ticket is worth seconds; losing them all
 * on a restart costs somebody one re-typed password and closes the window on
 * every one an attacker might be holding.
 *
 * Five minutes is long enough to find the phone and short enough that a ticket
 * left on a shared machine is worthless by the time anyone finds it. The
 * sweep is lazy — there are never many of these, and a timer for them would
 * outlive the process it belongs to.
 */
const pendingLogins = new Map(); // ticket -> { userId, at }
const TICKET_TTL_MS = 5 * 60e3;

function issueTicket(userId) {
  const now = Date.now();
  for (const [t, p] of pendingLogins) if (now - p.at > TICKET_TTL_MS) pendingLogins.delete(t);
  const ticket = crypto.randomBytes(24).toString('base64url');
  pendingLogins.set(ticket, { userId, at: now });
  return ticket;
}

function claimTicket(ticket) {
  const p = pendingLogins.get(String(ticket || ''));
  if (!p) return null;
  // Single use, whatever happens next: a ticket that has been offered to the
  // code check is spent, so a wrong code costs the password step again rather
  // than leaving the handle alive to be guessed against.
  pendingLogins.delete(ticket);
  if (Date.now() - p.at > TICKET_TTL_MS) return null;
  return p;
}

app.post('/api/login', wrap(async (req, res) => {
  if (oidc.passwordLoginDisabled()) return res.status(403).json({ error: PASSWORD_LOGIN_OFF });
  const ip = req.ip || 'unknown';
  if (!loginAllowed(ip)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const { username, password, remember } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  // A local user is checked by their Hmelj password, exactly as always. Only a
  // name that is not a local user — and only with mailbox sign-in configured —
  // is handed to the mail server (server/imapLogin.js), which also makes the
  // Hmelj user and mail account on the first successful login. Either way a
  // failure is the same 401 and the same per-IP budget, so the form never says
  // which of the two said no, or whether such a mailbox exists.
  const local = findUser(username);
  const user = local && !isMailboxUser(local)
    ? verifyUser(username, password)
    : (imapLogin.enabled() ? await imapLogin.signIn(username, password) : null);
  if (!user || user.disabled) {
    loginFailed(ip);
    log.warn(`Login failed for "${username}" from ${ip}${user?.disabled ? ' (account disabled)' : ''}`);
    // Only whoever typed the right password is told that the account is disabled;
    // "wrong password" would send them looking for a mistake they did not make.
    return user
      ? res.status(403).json({ error: 'This account is disabled' })
      : res.status(401).json({ error: 'Invalid username or password' });
  }
  // The password was right. On an account with a second factor that is half
  // the answer, and no session exists until the other half arrives.
  if (totpEnabled(user.id)) {
    loginSucceeded(ip); // the password attempt succeeded; the code has its own budget below
    log.info(`Password accepted for ${user.username}, waiting for a second factor`);
    return res.json({ totpRequired: true, ticket: issueTicket(user.id) });
  }
  loginSucceeded(ip);
  const token = createSession(user, remember !== false);
  setSessionCookie(res, token, req, remember !== false);
  log.info(`Logged in: ${user.username}`);
  res.json({ ok: true, username: user.username, displayUsername: user.displayUsername || user.username });
}));

/**
 * The second step: a ticket from /api/login plus either the authenticator's
 * six digits or one recovery code.
 *
 * Rate-limited on the same per-IP budget as the password, which is the point —
 * six digits is a million guesses, and without a limit that is an afternoon.
 * verifySecondFactor sees to it that neither kind of code works twice.
 */
app.post('/api/login/totp', wrap(async (req, res) => {
  if (oidc.passwordLoginDisabled()) return res.status(403).json({ error: PASSWORD_LOGIN_OFF });
  const ip = req.ip || 'unknown';
  if (!loginAllowed(ip)) return res.status(429).json({ error: 'Too many attempts — try again in a minute' });
  const { ticket, code, remember } = req.body || {};
  const pending = claimTicket(ticket);
  if (!pending) {
    loginFailed(ip);
    return res.status(401).json({ error: 'That sign-in expired — start again' });
  }
  // The user's own code budget, which a correct password does NOT reset — see
  // session.js#secondFactorFailed for why the per-IP one above is not enough.
  // The ticket is already spent either way (claimTicket), so a locked user
  // starts again from the password.
  if (!secondFactorAllowed(pending.userId)) {
    return res.status(429).json({ error: 'Too many attempts — try again later' });
  }
  const user = listUsers().find((u) => u.id === pending.userId);
  const second = user && !user.disabled ? verifySecondFactor(pending.userId, code) : false;
  if (second === 'used') {
    return res.status(401).json({ error: 'That code was already used — wait for the next one' });
  }
  if (!second) {
    loginFailed(ip);
    secondFactorFailed(pending.userId);
    log.warn(`Second factor failed for "${user?.username || pending.userId}" from ${ip}`);
    return res.status(401).json({ error: 'That code is not right' });
  }
  loginSucceeded(ip);
  secondFactorSucceeded(pending.userId);
  const token = createSession(user, remember !== false);
  setSessionCookie(res, token, req, remember !== false);
  log.info(`Logged in: ${user.username} (second factor)`);
  res.json({ ok: true, username: user.username, displayUsername: user.displayUsername || user.username });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const token = parseCookies(req)[COOKIE_NAME];
  // Read before it is destroyed: a session signed in through the identity
  // provider may end the provider's session too (OIDC_IDP_LOGOUT). The client
  // goes to `redirect` instead of the login page when there is one.
  const via = token ? sessionFromRequest(req)?.via : null;
  if (token) destroySession(token);
  clearSessionCookie(res);
  const redirect = via === 'oidc' ? await oidc.logoutUrl() : null;
  res.json({ ok: true, ...(redirect ? { redirect } : {}) });
}));

app.get('/api/session', (req, res) => {
  const s = sessionFromRequest(req);
  res.json(s
    ? {
        loggedIn: true, username: s.username, displayUsername: s.displayUsername || s.username,
        isAdmin: isAdminUser(s.username), version: config.version,
        // 'imap' for a user who signs in with their mailbox password — Settings
        // › Login then has no password or username of Hmelj's own to change.
        // 'oidc' for a user made by an OpenID Connect sign-in — no password,
        // username or second factor of Hmelj's own either (server/oidc.js).
        authMode: authModeOf(findUser(s.username)),
        // Settings › Login's single sign-on card: shown only when OIDC is on.
        oidc: oidc.enabled()
          ? { linked: !!findUser(s.username)?.oidc, canUnlink: oidc.canUnlink(findUser(s.username)) }
          : null,
        // '' only when no key pair could be stored (server/vapid.js) — the
        // client feature-detects on this, same as `'PushManager' in window`.
        vapidPublicKey: push.vapidPublicKey,
        // Whether the Android app should use Firebase or its own connection
        // (public/js/notifications.js).
        fcm: push.fcmConfigured,
      }
    : {
        loggedIn: false,
        allowSignup: !oidc.passwordLoginDisabled() && (getAllowSignup() || !hasAnyUser()),
        firstRun: !hasAnyUser(), imapLogin: imapLogin.enabled(),
        // The login page's SSO button ({ label }), and whether the password
        // form is shown at all (OIDC_ONLY).
        oidc: oidc.publicInfo(), passwordLogin: !oidc.passwordLoginDisabled(),
      });
});

function authModeOf(u) {
  if (isMailboxUser(u)) return 'imap';
  return isSsoUser(u) ? 'oidc' : 'local';
}

// ---------- OpenID Connect sign-in (see server/oidc.js) ----------
// Outside /api for the same reason /oauth/callback is: these are browser
// navigations, to and back from the identity provider, not fetch() calls —
// and nobody has a session yet. Failures go back to the login page as a code
// (?oidc_error=…) that it translates; the detail is in the server log.
app.get('/auth/oidc/start', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  // ?app=…: the Android app opened this in a browser tab (server/oidcApp.js).
  // Whatever goes wrong from here on is told to the app, not to this tab.
  const app = req.query.app ? oidcApp.parseStart(req.query) : null;
  const giveUp = (error) => (app
    ? res.type('html').send(oidcApp.returnPage(req, app, { error }))
    : res.redirect(302, `/login.html?oidc_error=${error}`));
  if (!oidc.enabled()) return app ? giveUp('failed') : res.redirect(302, '/login.html');
  // Never a sign-in without the challenge that binds it to the app.
  if (req.query.app && !app) return giveUp('failed');
  // The app may know this server by another address (the LAN one) than the
  // registered redirect URI has. The state cookie has to be set where the
  // callback will arrive, so go there first — once: behind a proxy that
  // rewrites Host the two never look equal.
  if (app && config.publicUrl && !req.query.moved && new URL(config.publicUrl).host !== req.headers.host) {
    return res.redirect(302, `${config.publicUrl}/auth/oidc/start?${new URLSearchParams({ ...req.query, moved: '1' })}`);
  }
  let linkUserId = null;
  if (app && req.query.link) {
    linkUserId = oidcApp.claimLinkTicket(req.query.link);
    if (!linkUserId) return giveUp('state');
  }
  try {
    const { url, state } = await oidc.startLogin({
      redirectUri: oidc.redirectUriFrom(req),
      remember: req.query.remember !== '0', // the login page's "Stay signed in"
      linkUserId, app,
    });
    res.setHeader('Set-Cookie', oidc.stateCookie(state, req));
    res.redirect(302, url);
  } catch (e) {
    log.scope('oidc').warn(`Cannot start a sign-in: ${e.message}`);
    giveUp('unavailable');
  }
}));

app.get('/auth/oidc/callback', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!oidc.enabled()) return res.redirect(302, '/login.html');
  const result = await oidc.completeLogin({
    query: req.query,
    cookieState: parseCookies(req)[oidc.STATE_COOKIE],
    sessionUserId: sessionFromRequest(req)?.userId || null,
  });
  // Started by the Android app: no session for this browser, only a one-time
  // code for the app to trade at /auth/oidc/app.
  if (result.app) {
    res.setHeader('Set-Cookie', oidc.clearStateCookie());
    const code = result.ok ? oidcApp.issueCode(result.app, result.link
      ? { linkUserId: result.linkUserId, identity: result.identity }
      : { userId: result.user.id, remember: result.remember }) : null;
    return res.type('html').send(oidcApp.returnPage(req, result.app, { code, error: result.error }));
  }
  // Settings' "Link with SSO" (POST /api/oidc/link below) ends back in
  // Settings › Login, which app.js opens and reports from ?oidc_link=.
  if (result.linked || result.link) {
    res.setHeader('Set-Cookie', oidc.clearStateCookie());
    return res.redirect(302, `/?settings=security&oidc_link=${encodeURIComponent(result.ok ? 'ok' : result.error)}`);
  }
  if (!result.ok) {
    res.setHeader('Set-Cookie', oidc.clearStateCookie());
    return res.redirect(302, `/login.html?oidc_error=${encodeURIComponent(result.error)}`);
  }
  // Straight to a session, even on an account with Hmelj's own second factor
  // turned on: the identity provider has just authenticated this person, and
  // MFA is its job in this setup (Authentik, Keycloak and friends all do it).
  // Asking for Hmelj's code on top would only work for users who set one up
  // before SSO existed, and they can switch it off in Settings.
  const token = createSession(result.user, result.remember, { via: 'oidc' });
  setSessionCookie(res, token, req, result.remember);
  res.append('Set-Cookie', oidc.clearStateCookie()); // after: setSessionCookie replaces the header
  res.redirect(302, '/');
}));

/**
 * The Android app trades its one-time code for the session cookie
 * (server/oidcApp.js). `to` is the page the app opens next, also on a failure.
 *
 * JSON only, and that is a security check: a foreign page can make a browser
 * send a form here, with the code and verifier of a sign-in of its own, and
 * the visitor would be working in somebody else's account. A JSON body takes a
 * CORS preflight, which nothing here answers.
 */
app.post('/auth/oidc/app', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.is('application/json')) return res.status(415).json({ error: 'JSON only' });
  const link = !!req.body?.link;
  const refuse = (error, forLink) => res.status(400).json({
    error, to: forLink ? `/?settings=security&oidc_link=${error}` : `/login.html?oidc_error=${error}`,
  });
  const grant = oidc.enabled() ? oidcApp.redeemCode(req.body?.code, req.body?.verifier) : null;
  if (!grant) {
    log.scope('oidc').warn('The app\'s sign-in failed (state): unknown, expired or already used code, or not the app that started it');
    return refuse('state', link);
  }
  // Only now is anything linked: this request, unlike the browser tab the
  // identity came from, carries the session of whoever pressed the button.
  if (grant.linkUserId) {
    const r = oidc.linkFor({ sub: grant.identity.sub }, grant.identity.iss, grant, sessionFromRequest(req)?.userId || null);
    return r.ok ? res.json({ ok: true, to: '/?settings=security&oidc_link=ok' }) : refuse(r.error, true);
  }
  // Looked up again: a minute is long enough to be disabled in.
  const user = listUsers().find((u) => u.id === grant.userId);
  if (!user || user.disabled) return refuse('disabled', false);
  setSessionCookie(res, createSession(user, grant.remember, { via: 'oidc' }), req, grant.remember);
  log.info(`Logged in: ${user.username} (single sign-on, app)`);
  res.json({ ok: true, to: '/' });
}));

// ---------- OAuth redirect landing (see server/oauth.js) ----------
// Deliberately NOT under /api, and deliberately unauthenticated. The browser
// that lands here is very often not the one holding the Hmelj session cookie:
// on Android the sign-in runs in a Chrome Custom Tab, a completely separate
// cookie jar from the app's WebView. What authenticates this request is the
// one-time `state` nonce minted by POST /api/oauth/start, which is bound
// server-side to the user who started the flow. No token ever reaches this
// page — it only reports success or failure; the waiting Hmelj tab picks the
// result up from GET /api/oauth/status.
app.get('/oauth/callback', wrap(async (req, res) => {
  const result = await oauth.handleCallback({
    code: req.query.code,
    state: req.query.state,
    error: req.query.error,
    errorDescription: req.query.error_description,
  });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // The state echoed into the <script> below is cut down to the base64url
  // alphabet a real one is minted in (oauth.js#startFlow) — the only form the
  // waiting tab will ever match. It is the raw query string otherwise, which
  // nobody vouches for, and JSON.stringify does not escape `</script>`: a link
  // to /oauth/callback?state=</script><script>… ran its own script on Hmelj's
  // origin, as whoever clicked it.
  const title = result.ok ? 'Signed in' : 'Sign-in failed';
  const body = result.ok
    ? `<p class="ok">✅ Signed in as <strong>${esc(result.email)}</strong></p>
       <p>You can close this window and go back to Hmelj — it has already picked this up.</p>`
    : `<p class="err">⚠️ ${esc(result.error)}</p>
       <p>Close this window and try again from Hmelj.</p>`;
  res
    .status(result.ok ? 200 : 400)
    .type('html')
    .send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hmelj — ${title}</title>
<style>
 :root{color-scheme:light dark}
 body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;
      min-height:100vh;display:grid;place-items:center;padding:24px;
      background:#f6f8fc;color:#202124}
 @media(prefers-color-scheme:dark){body{background:#16181c;color:#e8eaed}}
 .card{max-width:26rem;text-align:center}
 .ok{font-size:1.15rem}
 .err{font-size:1.05rem;color:#d93025}
 @media(prefers-color-scheme:dark){.err{color:#f28b82}}
</style></head><body><div class="card">${body}</div>
<script>
 // Instant hand-back when this is a desktop popup opened by the Hmelj tab.
 // Same-origin, so postMessage is safe and targeted. Purely an optimisation:
 // the opener is also polling /api/oauth/status, which is what makes the
 // Android Custom Tab and blocked-popup cases work at all.
 try { window.opener && window.opener.postMessage(
   { type: 'hmelj-oauth-done', state: ${JSON.stringify(String(req.query.state || '').replace(/[^A-Za-z0-9_-]/g, ''))} },
   window.location.origin); } catch (e) {}
 try { window.close(); } catch (e) {}
</script></body></html>`);
}));

/**
 * No HTTP-level caching of the API, by default, anywhere.
 *
 * Several routes already said this for themselves; this makes it the rule
 * instead of a habit, and the handful that mean something else still win —
 * they set their own header later, and a later res.set replaces this one (the
 * attachment route's `private, max-age=86400, immutable`, the manifest's hour).
 *
 * It matters more than it used to. The Android shell now loads the app out of
 * the WebView's own HTTP cache when there is no network (MainActivity's
 * LOAD_CACHE_ELSE_NETWORK fallback), and that mode serves ANY response the
 * cache holds, expired or not. A mail listing that a browser cache could hand
 * back hours later, behind the app's back and outside its own offline store, is
 * exactly the stale-content bug offline mode must not introduce. `no-store` is
 * the one directive that keeps it out of the cache in the first place.
 */
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// The Android app's background connection, with a credential of its own rather
// than a session — see server/pushDevices.js.
pushDevices.mount(app, { remove: push.removeSubscription });

// Everything below /api requires a valid session.
app.use('/api', requireAuth);
/* What the browser does to a list it was given. `uidv` is the folder's UIDVALIDITY
 * as that list reported it (withPendingJobs below); the mail layer refuses when
 * the folder has been renumbered since. A client that sends none is held to
 * what is stored now, as before. */
app.use('/api/messages/:folder', (req, res, next) => {
  const { accountId } = currentUser();
  if (req.method !== 'POST' || !accountId || typeof req.body?.uidv !== 'string') return next();
  let folder;
  try { folder = decodeURIComponent(req.params.folder); } catch { return next(); }
  uidValidity.holdTo(accountId, folder, req.body.uidv, next);
});
/* The same for reading one message and its files, with `?uidv=`. Here the answer may
 * come from a cache, where the mail layer has no say: so what is known to have been
 * renumbered is refused at once. With `uidv` or `app=1` it is the app that asks, and it
 * waits while the mail server rejects the login (server/loginPause.js). */
app.use('/api/message/:folder/:uid', (req, res, goOn) => {
  const { accountId } = currentUser();
  const app = typeof req.query.uidv === 'string' || req.query.app === '1';
  const next = accountId && app ? () => runWithAccount(accountId, goOn, { heedPause: true }) : goOn;
  if (!accountId || typeof req.query.uidv !== 'string') return next();
  let folder;
  try { folder = decodeURIComponent(req.params.folder); } catch { return next(); }
  if (renumberedSince(folder, req.query.uidv)) return wrap(async () => { throw uidValidity.renumberedError(); })(req, res);
  uidValidity.holdTo(accountId, folder, req.query.uidv, next);
});
function renumberedSince(folder, uidv) {
  const now = uidValidity.current(currentUser().userKey, currentUserAccountId(), folder);
  return !!now && now !== uidv;
}

// ---------- admin (Hmelj login-account management; distinct from mail accounts) ----------
function requireAdmin(req, res, next) {
  if (!isAdminUser(currentUser().username)) return res.status(403).json({ error: 'Admin only' });
  next();
}
app.get('/api/admin/users', requireAdmin, (req, res) => res.json(listUsers()));
app.patch('/api/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  try {
    res.json(setUserDisabled(req.params.id, !!req.body?.disabled, currentUser().userId));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));
app.delete('/api/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  try {
    const target = listUsers().find((u) => u.id === req.params.id);
    const uKey = target ? userKey(target.username) : null;
    // Read before deleteUser moves the folder they are listed in.
    const accountIds = uKey ? accounts.accountIdsOf(uKey) : [];
    deleteUser(req.params.id, currentUser().userId);
    // Only after deleteUser succeeded — it refuses the last admin and oneself,
    // and none of this must happen then. A user's leftovers keyed by their
    // NAME would otherwise pass to whoever takes that name next.
    jobs.forgetUser(target.id);
    const grants = accounts.forgetDeletedUser(uKey, target.id, accountIds);
    if (config.cacheEnabled) cache.deleteUserKey(uKey);
    sync.reschedule();
    log.info(`Deleted user "${target.username}" — ${accountIds.length} mail account(s), ${grants} share grant(s) removed`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));
app.get('/api/admin/settings', requireAdmin, (req, res) => res.json({ allowSignup: getAllowSignup() }));
app.patch('/api/admin/settings', requireAdmin, (req, res) => {
  if (typeof req.body?.allowSignup === 'boolean') setAllowSignup(req.body.allowSignup);
  res.json({ allowSignup: getAllowSignup() });
});

// ---------- current user's own login (username + password — distinct from mail accounts) ----------
app.post('/api/account/password', wrap(async (req, res) => {
  try {
    changePassword(currentUser().userId, req.body?.currentPassword || '', req.body?.newPassword || '', parseCookies(req)[COOKIE_NAME]);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));
/* ---------- two-factor enrolment (server/totp.js, Settings › Security) ----------
 *
 * Everything here is behind requireAuth, so the person changing the factor has
 * already got past whatever factor is currently in force.
 *
 * App passwords (server/appPasswords.js) are deliberately untouched by any of
 * this. They exist for CalDAV/CardDAV clients, which have nowhere to type a
 * six-digit code and no way to be prompted for one — a factor applied there
 * would not be security, it would be the calendar silently never syncing
 * again. Each is a per-device secret the user can revoke on its own, which is
 * the same trade every mail provider makes.
 */
app.get('/api/totp', wrap(async (req, res) => {
  const t = getTotp(currentUser().userId);
  res.json({ enabled: !!t?.enabled, enabledAt: t?.enabledAt || null, recoveryLeft: t?.recoveryLeft ?? 0 });
}));

/** Offer a secret. Held as PENDING — an enrolment abandoned at the QR leaves
 *  the account exactly as it was, rather than locked behind a code nobody
 *  has. */
app.post('/api/totp/start', wrap(async (req, res) => {
  const { userId, username } = currentUser();
  // A code nobody is ever asked for (an SSO sign-in skips it, see
  // /auth/oidc/callback), which could not be turned off again either: that
  // takes a password, and this user has none.
  if (isSsoUser(findUser(username))) return res.status(400).json({ error: 'Two-step verification is handled by your identity provider' });
  const secret = generateSecret();
  setPendingTotp(userId, secret);
  res.json({ secret, uri: otpauthUri(secret, { issuer: 'Hmelj', account: username }) });
}));

/** Confirm it by proving the phone has it. The recovery codes are returned
 *  here and nowhere else — only their hashes are kept. */
app.post('/api/totp/enable', wrap(async (req, res) => {
  const { userId } = currentUser();
  const t = getTotp(userId);
  if (!t?.pending) return res.status(400).json({ error: 'Start the setup again' });
  if (!verifyTotpCode(t.pending, req.body?.code)) return res.status(400).json({ error: 'That code is not right' });
  const codes = generateRecoveryCodes();
  enableTotp(userId, t.pending, codes);
  log.info(`Two-factor authentication enabled for ${currentUser().username}`);
  res.json({ ok: true, recoveryCodes: codes });
}));

/**
 * Turn it off — with the account PASSWORD, not a code.
 *
 * A code would be the obvious thing to ask for and is the wrong thing: the one
 * moment somebody needs to turn this off is the moment their authenticator is
 * gone. They can still get in with a recovery code, and then they must be able
 * to switch it off and set it up again on the new phone. The password is what
 * proves it is them; the session already proves they got past the factor.
 */
app.post('/api/totp/disable', wrap(async (req, res) => {
  const { userId, username } = currentUser();
  // For a mailbox user "the password" is the mailbox's (server/imapLogin.js).
  if (!await imapLogin.checkOwnPassword(findUser(username), req.body?.password || '', verifyUser)) {
    return res.status(400).json({ error: 'That password is not right' });
  }
  disableTotp(userId);
  log.info(`Two-factor authentication disabled for ${username}`);
  res.json({ ok: true });
}));

/** Fresh recovery codes, replacing whatever is left. The old ones stop working
 *  the moment this returns — which is the point of asking for new ones. */
app.post('/api/totp/recovery-codes', wrap(async (req, res) => {
  const { userId, username } = currentUser();
  if (!getTotp(userId)?.enabled) return res.status(400).json({ error: 'Two-factor authentication is not on' });
  // For a mailbox user "the password" is the mailbox's (server/imapLogin.js).
  if (!await imapLogin.checkOwnPassword(findUser(username), req.body?.password || '', verifyUser)) {
    return res.status(400).json({ error: 'That password is not right' });
  }
  const codes = generateRecoveryCodes();
  resetRecoveryCodes(userId, codes);
  res.json({ ok: true, recoveryCodes: codes });
}));

/* ---------- linking single sign-on (server/oidc.js) ----------
 *
 * Under /api like the TOTP routes above, and protected the same way: a valid
 * session is required (requireAuth), and the session cookie is SameSite, so a
 * JSON POST from another site never carries it. The answer is the IdP URL the
 * page then navigates to; the callback attaches the identity to THIS user —
 * and only if the browser arriving there is still signed in as them.
 */
app.post('/api/oidc/link', wrap(async (req, res) => {
  if (!oidc.enabled()) return res.status(404).json({ error: 'Single sign-on is not enabled' });
  // From the Android app: a URL on this server, which the app picks up and
  // opens in a browser tab together with its challenge (server/oidcApp.js).
  if (req.body?.app) return res.json({ url: `/auth/oidc/start?app=1&link=${oidcApp.issueLinkTicket(currentUser().userId)}` });
  try {
    const { url, state } = await oidc.startLogin({ redirectUri: oidc.redirectUriFrom(req), linkUserId: currentUser().userId });
    res.setHeader('Set-Cookie', oidc.stateCookie(state, req));
    res.json({ url });
  } catch (e) {
    log.scope('oidc').warn(`Cannot start linking: ${e.message}`);
    res.status(502).json({ error: 'The identity provider cannot be reached right now — try again later' });
  }
}));

app.delete('/api/oidc/link', wrap(async (req, res) => {
  const user = findUser(currentUser().username);
  // Never the last way in: an SSO-made user has no password, and with
  // OIDC_ONLY nobody can use theirs.
  if (!oidc.canUnlink(user)) return res.status(400).json({ error: 'This account has no other way to sign in, so single sign-on cannot be unlinked' });
  unlinkOidc(user.id);
  log.scope('oidc').info(`Unlinked single sign-on from ${user.username}`);
  res.json({ ok: true });
}));

app.post('/api/account/username', wrap(async (req, res) => {
  try {
    const { oldKey, newKey, unchanged } = renameUser(currentUser().userId, req.body?.newUsername || '');
    if (!unchanged) {
      // Rows a long-deleted user left under the new name — the same leftover
      // renameUser moves out of the way on disk. Merged in, they would show up
      // as the renamed user's own mail.
      if (config.cacheEnabled) cache.deleteUserKey(newKey);
      if (config.cacheEnabled) cache.renameUserKey(oldKey, newKey);
      // The rename just invalidated every session for this user (including
      // this request's) — send them back to the login screen instead of
      // leaving the client holding a cookie the server no longer recognizes.
      clearSessionCookie(res);
    }
    // `unchanged` (same normalized login name, e.g. only the display case
    // changed) — the client uses this to decide whether it actually needs to
    // redirect to login, since that path above didn't touch the session at all.
    res.json({ ok: true, unchanged });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// ---------- OAuth sign-in (see server/oauth.js) ----------
// Which providers this instance can actually sign in with — the wizard uses
// `configured` to decide between offering the button and telling the user an
// admin still has to set the client up.
app.get('/api/oauth/providers', (req, res) => res.json(oauth.listProviders()));

app.post('/api/oauth/start', wrap(async (req, res) => {
  const { provider, email, accountId, features } = req.body || {};
  try {
    res.json(oauth.startFlow({
      // The sign-in belongs to whoever is doing it. viewerKey, so a request that
      // happens to carry ?account=<a shared account> can't file its flow under the
      // owner's key (see session.js's ownership swap). Pairs with /status and
      // /attach below, and with accounts.js#oauthRecordFor, which all take it back
      // out under the same key. NOT the same thing as oauth.js#accessTokenFor's
      // `ownerKey`, which must stay the owner — that one is where a ROTATED
      // refresh token gets written back, into the owner's own account record.
      userKey: currentUser().viewerKey,
      provider,
      email,
      // Set when re-signing in to an existing account whose refresh token
      // died, rather than creating a new one.
      accountId: accountId || null,
      // Optional extra scopes this sign-in should also ask for — 'contacts',
      // 'calendar' (see oauth.js#FEATURE_SCOPES). Filtered against what the
      // provider actually offers rather than passed through, so a crafted
      // request cannot widen the scope string with anything not on that list.
      features: (Array.isArray(features) ? features : [])
        .filter((f) => oauth.featuresAvailable(provider).includes(f)),
      redirectUri: oauth.redirectUriFrom(req),
    }));
  } catch (e) {
    res.status(failStatus(e, 400)).json({ error: e.message });
  }
}));

// Polled by the page waiting on the popup/Custom Tab. This — not postMessage —
// is the load-bearing completion signal, because on Android the sign-in
// finishes in a different browser entirely and there is no opener to message.
app.get('/api/oauth/status', (req, res) => {
  res.json(oauth.flowStatus(String(req.query.state || ''), currentUser().viewerKey));
});

// Attach a fresh sign-in to an account that already exists, without going back
// through the whole wizard. Two jobs, same mechanics (see
// accounts.js#attachOAuthSignIn):
//   - re-auth, when a refresh token died (revoked consent, aged out, or a Google
//     consent screen left in "Testing")
//   - migration, when a password account moves onto OAuth — the account keeps
//     its id, so its cache, analytics index, identities, filters, folder
//     settings and share grants all survive, which "remove and add again" would
//     not.
app.post('/api/oauth/attach', requireOwnAccountBody, wrap(async (req, res) => {
  const { state, accountId } = req.body || {};
  try {
    const uKey = currentUser().viewerKey; // matches /api/oauth/start's key above
    const t = oauth.takeFlowTokens(state, uKey);
    const acc = accounts.listAccounts().find((a) => a.id === accountId);
    if (!acc) return res.status(404).json({ error: 'Mail account not found' });
    if (acc.email && t.email && acc.email.toLowerCase() !== t.email.toLowerCase()) {
      return res.status(400).json({ error: `You signed in as ${t.email}, but this account is ${acc.email}.` });
    }
    const { migrating } = accounts.attachOAuthSignIn(uKey, accountId, t);
    oauth.markFlowConsumed(state);
    // The cached access token and the live watcher are both still bound to the
    // previous credential; without dropping them the account keeps using (or
    // failing on) it until they happen to be rebuilt. Same reasoning for the
    // pooled IMAP connection, which is still logged in with the app password
    // this may have just replaced.
    oauth.forgetTokens(uKey, accountId);
    imapClient.dropAccountConnections(uKey, accountId);
    idle.stopWatching(accountId);
    sync.reschedule();
    res.json({ ok: true, email: t.email, migrated: migrating });
  } catch (e) {
    res.status(failStatus(e, 400)).json({ error: e.message });
  }
}));

// Admin: the OAuth client registered with the provider. There is no secret to
// manage — Hmelj signs in as a public client and PKCE is what proves the code
// exchange belongs to the flow that started it (see server/oauth.js).
app.get('/api/admin/oauth', requireAdmin, (req, res) =>
  res.json(oauth.adminListProviders(oauth.redirectUriFrom(req))));
app.put('/api/admin/oauth/:provider', requireAdmin, wrap(async (req, res) => {
  try {
    oauth.adminSaveProvider(req.params.provider, req.body || {});
    res.json(oauth.adminListProviders(oauth.redirectUriFrom(req)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// ---------- account presets (Gmail, T-2, GMX, …) ----------
// Readable by any signed-in user (the wizard needs them); only admins edit the list.
app.get('/api/presets', (req, res) => res.json(listPresets()));
app.post('/api/admin/presets', requireAdmin, (req, res) => res.json(savePreset(req.body)));
app.put('/api/admin/presets/:id', requireAdmin, (req, res) => res.json(savePreset(req.body, req.params.id)));
app.delete('/api/admin/presets/:id', requireAdmin, (req, res) => { deletePreset(req.params.id); res.json({ ok: true }); });

// ---------- custom fonts (App font / Message font, see server/fonts.js) ----------
// Readable by any signed-in user (both font pickers need the list); only admins upload/delete.
app.get('/api/fonts', (req, res) => res.json(fonts.listFonts()));
app.post('/api/admin/fonts', requireAdmin, uploadFontMw, wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No font file uploaded' });
  try {
    const entry = fonts.uploadFontStyle({
      familyId: req.body?.familyId || null,
      family: req.body?.family || '',
      style: req.body?.style || '',
    }, req.file);
    res.json(entry);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));
app.delete('/api/admin/fonts/:id', requireAdmin, (req, res) => { fonts.deleteFontFamily(req.params.id); res.json({ ok: true }); });
app.delete('/api/admin/fonts/:id/:style', requireAdmin, (req, res) => {
  try { fonts.deleteFontStyle(req.params.id, req.params.style); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- mail accounts ----------
// Owner-only guard for the account-mutating routes below — a non-owner
// (even one this account is shared with) gets a 403 now, not the "silently
// can't even address it" guarantee storage alone used to provide for free
// when every account was strictly one-owner-per-file — sharing is exactly
// what ends that free guarantee. viewerKey, not the
// possibly ownership-swapped userKey (see session.js's requireAuth), is
// always the actual requesting login regardless of which account's data
// they're currently operating against.
function requireOwnAccount(req, res, next) {
  if (!accounts.isOwnAccount(currentUser().viewerKey, req.params.id)) {
    return res.status(403).json({ error: "Only this account's owner can do that" });
  }
  next();
}

/** Same guard for routes that name the account in the body rather than the
 *  path (POST /api/oauth/attach). Re-signing in rewrites a stored credential,
 *  so it's owner-only — a grantee of a shared account must not be able to
 *  swap out the mailbox it points at. */
function requireOwnAccountBody(req, res, next) {
  if (!accounts.isOwnAccount(currentUser().viewerKey, req.body?.accountId)) {
    return res.status(403).json({ error: "Only this account's owner can do that" });
  }
  next();
}

/**
 * Does this account really have the Junk/Archive folder its settings name?
 *
 * Answered here rather than in the browser because the browser cannot answer it
 * everywhere: the unified "All inboxes" view holds no folder list at all, so it
 * had no way to tell an account that genuinely has an Archive folder from one
 * merely carrying the default NAME of one — and offered "Move to Archive" on
 * every account's mail. Reported: the option showed up in All inboxes for
 * accounts that have no such folder, while each account's own Inbox got it
 * right.
 *
 * Read from the cached folder list, which is the same list the sidebar draws.
 * An account with no cached folders yet (never synced, or the cache off) falls
 * back to trusting its setting — there is nothing to check against, and an
 * unsynced account has no messages in the list to act on anyway.
 */
function withRefileBoxes(a) {
  const ownerKey = a.shared && a.ownerUsername ? userKey(a.ownerUsername) : currentUser().viewerKey;
  // The separator goes along for the same reason: without a folder list, whether a
  // message lies in a folder inside the Archive cannot be told.
  const delimiter = config.cacheEnabled ? cache.getFolders(ownerKey, a.id).find((f) => f.delimiter)?.delimiter : undefined;
  return { ...a, hasJunk: !!refileFolderFor(a, 'junk', ownerKey), hasArchive: !!refileFolderFor(a, 'archive', ownerKey), delimiter };
}

/**
 * The folder an account's Junk/Archive box REALLY means, or '' for "it has none".
 *
 * Not simply `acc.junkFolder`, because that name can be wrong in a way nothing
 * ever corrected: accounts added before this existed had the name guessed
 * ('Junk', 'Archive') whether or not such a folder was there. On the live
 * instance that left one account pointing at "Junk" while the server's actual
 * junk folder is called "Spam", and six accounts naming an "Archive" that does
 * not exist.
 *
 * So the stored name is used when it names a real folder, and otherwise the
 * folder the SERVER flags as \Junk / \Archive stands in for it. Resolved at
 * read time rather than written back — a grantee's request must not rewrite the
 * owner's account file, and the folder list is where the truth already is.
 *
 * Both callers below must use this, not the raw setting: the route decides
 * where mail goes, and /api/accounts decides whether the menu entry appears.
 * If those two disagreed, the entry would be offered and then fail.
 */
function refileFolderFor(acc, box, ownerKey) {
  const named = acc?.[BOX_FOLDER[box]];
  if (!named) return ''; // (None) in Settings › Folders — the owner said so
  if (!config.cacheEnabled) return named;
  const folders = cache.getFolders(ownerKey, acc.id);
  if (!folders.length) return named; // never synced: nothing to check against
  if (folders.some((f) => f.path === named)) return named;
  return folders.find((f) => f.specialUse === (box === 'junk' ? '\\Junk' : '\\Archive'))?.path || '';
}

/** Logins an account of the current user is shared with. */
const granteesOf = (id) => accounts.accessorKeysFor(currentUser().viewerKey, id).filter((k) => k !== currentUser().viewerKey);
app.get('/api/accounts', (req, res) => res.json(accounts.listAccounts().map(withRefileBoxes)));
// ALLOWED_MAIL_HOSTS, for the account wizard to say so up front (null = any).
app.get('/api/accounts/allowed-hosts', (req, res) => res.json({ hosts: allowedMailHosts() }));
// Each of these changes what the scheduler should be running — a new account
// to start watching, changed monitoring settings, or one that's gone — so the
// timer/IDLE-watcher set is re-planned right away instead of waiting for the
// supervisor's next pass (see sync.js#reschedule).
app.post('/api/accounts', wrap(async (req, res) => {
  // Not refused outright: two logins that only look alike do exist, so the
  // wizard asks and sends `allowDuplicate` when the answer was yes.
  const { allowDuplicate, ...input } = req.body || {};
  const twin = allowDuplicate ? null : accounts.mailboxTwin(input);
  if (twin) {
    return res.status(409).json({ error: 'This mailbox is already connected', duplicate: { id: twin.id, label: twin.label, email: twin.email, disabled: !!twin.disabled } });
  }
  const a = accounts.saveAccount(input);
  sync.reschedule();
  res.json(a);
}));
app.put('/api/accounts/:id', requireOwnAccount, wrap(async (req, res) => {
  const id = req.params.id;
  const uKey = currentUser().userKey;
  const before = accounts.getAccount(id)?.type || 'imap';
  const a = accounts.saveAccount(req.body, id);
  // A JMAP session is cached per account and holds the credential it was
  // opened with, so any edit (a new password, a new server address) drops it.
  // A switch between IMAP and JMAP also leaves a pooled IMAP connection and a
  // live watcher of the OLD kind behind — both are dropped, and the
  // reschedule below starts a watcher of the right kind.
  jmapClient.forgetAccount(uKey, id);
  if ((a?.type || 'imap') !== before) {
    imapClient.dropAccountConnections(uKey, id);
    idle.stopWatching(id);
  }
  sync.reschedule();
  res.json(a);
}));
app.delete('/api/accounts/:id', requireOwnAccount, (req, res) => {
  const others = granteesOf(req.params.id);
  accounts.deleteAccount(req.params.id);
  snooze.forgetAccount(req.params.id);
  returned.forgetAccount(req.params.id);
  scheduledSend.forgetAccount(req.params.id).catch((e) => log.warn('Could not remove recalled messages:', e.message));
  sync.reschedule();
  others.forEach(events.broadcastAccounts);
  res.json({ ok: true });
});
// Owner writes go straight to the account record, same as always. A
// non-owner who's actually been granted access instead writes to their own
// personalization (server/accountOverrides.js):
// label/color/hiddenFolders only, and hiddenFolders there means "MY own
// additional hidden folders," unioned with the owner's at read time
// (accounts.js#listSharedInAccounts) — never a replacement for the owner's
// list. Deliberately NOT behind requireOwnAccount (that would 403 every
// grantee outright) — the branch below does its own permission check.
app.patch('/api/accounts/:id', (req, res) => {
  const id = req.params.id;
  const viewerKey = currentUser().viewerKey;
  if (accounts.isOwnAccount(viewerKey, id)) {
    const allowed = ['label', 'color', 'sentFolder', 'draftsFolder', 'trashFolder', 'junkFolder', 'archiveFolder', 'autoArchiveDays', 'hiddenFolders', 'disabled', 'monitorMode', 'pollIntervalMs', 'notificationSchedule', 'folderNotificationSchedules', 'searchIndex', 'snoozeFolder', 'authservId'];
    const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allowed.includes(k)));
    // Before it is written: see store.js#getHolidayRegionFor.
    if ('notificationSchedule' in patch || 'folderNotificationSchedules' in patch) store.pinHolidayRegion();
    const wasIndexed = !!accounts.getAccount(id)?.searchIndex;
    accounts.updateAccountFields(id, patch);
    // Turning full-text search OFF takes effect at once, and means it: the
    // index rows go now rather than lingering until something happens to prune
    // the content they shadow. Turning it ON only sets the flag — the indexing
    // itself is the sync loop's backfill pass (server/contentCache.js), which
    // fills it in over the next few ticks without blocking this request.
    if (config.cacheEnabled && 'searchIndex' in patch && wasIndexed && !patch.searchIndex) {
      const dropped = cache.dropSearchIndex(currentUser().userKey, id);
      log.info(`Search index for account ${id} turned off — dropped ${dropped} indexed message(s)`);
    }
    // How often (or how) this account is watched just changed — re-plan its
    // timer/watcher now instead of letting the change take effect only after
    // the current interval happens to elapse.
    if ('monitorMode' in patch || 'pollIntervalMs' in patch || 'disabled' in patch) sync.reschedule();
    if ('disabled' in patch) granteesOf(id).forEach(events.broadcastAccounts);
    // hiddenFolders otherwise only takes effect in the folder list on the
    // next background sync tick (see cache.js#setFoldersHidden) — apply it to
    // the cache immediately so "Show in sidebar" reflects instantly.
    if (config.cacheEnabled && patch.hiddenFolders) {
      cache.setFoldersHidden(currentUser().userKey, id, patch.hiddenFolders);
    }
    return res.json({ ok: true });
  }
  if (!accounts.resolveSharedOwnerKey(id, currentUser().userId)) {
    return res.status(403).json({ error: "Only this account's owner can do that" });
  }
  const allowed = ['label', 'color', 'hiddenFolders'];
  const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allowed.includes(k)));
  accounts.setSharedPresentation(viewerKey, id, patch);
  res.json({ ok: true });
});

/**
 * Figures that take minutes to add up on a slow disk, answered in good time: `pending`
 * until they are there, and the page asks again (public/js/api.js#_figures). A proxy in
 * front would give up on the request, and the browser take that for "offline".
 */
const FIGURES_ANSWER_MS = Number(process.env.FIGURES_ANSWER_MS) || 15e3;
const figures = new Map(); // what is added up -> its promise, until somebody has had it
async function answerFigures(res, key, work) {
  let running = figures.get(key);
  if (!running) {
    running = work();
    figures.set(key, running);
    // Whoever asked may be gone: the next one gets fresh figures, not these.
    running.catch(() => {}).finally(() => setTimeout(() => { if (figures.get(key) === running) figures.delete(key); }, 60e3).unref());
  }
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, FIGURES_ANSWER_MS); });
  let done;
  try { done = await Promise.race([running, late]); } catch (e) { figures.delete(key); throw e; } finally { clearTimeout(timer); }
  if (!done) return res.json({ pending: true });
  figures.delete(key);
  res.json(done);
}

/**
 * What the full-text index currently costs, for Settings > Accounts.
 *
 * `bytes` is the whole index — FTS5 keeps one set of shadow tables for every
 * indexed message regardless of which account it came from, and there is no
 * per-account attribution short of the dbstat virtual table, which is not
 * compiled in. Each account therefore gets a `share` estimated from its row
 * count, which the UI labels as approximate rather than dressing up as exact.
 *
 * Owned accounts only: the flag is the owner's to set (see accounts.js), and a
 * grantee has no business being told how big someone else's index is.
 */
app.get('/api/search-index', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!config.cacheEnabled) return res.json({ enabled: false, accounts: {} });
  const uKey = currentUser().userKey;
  const viewerKey = currentUser().viewerKey;
  const own = accounts.listAccounts().filter((a) => accounts.isOwnAccount(viewerKey, a.id));
  const { searchIndexMaxMb: maxMb } = store.getSettings();
  // Nothing is shown of an account that has none, so nothing is added up for it.
  await answerFigures(res, `index\n${viewerKey}`, async () => {
    const out = {};
    for (const a of own) out[a.id] = a.searchIndex ? { on: true, ...await cache.searchIndexStats(uKey, a.id) } : { on: false };
    return { enabled: true, maxMb, ...(own.some((a) => a.searchIndex) ? await cache.searchIndexStats(uKey) : { messages: 0, bytes: 0, share: 0 }), accounts: out };
  });
}));

/**
 * Temporary per-folder Mute (folder right-click → Mute in the sidebar) — silences
 * notifications for ONE folder until an absolute instant, then it lapses on its own.
 *
 * `until` is epoch ms, computed by the client (absolute, so no timezone question arises
 * — unlike the Scheduler's wall-clock grid, which is the server's local time). Null/0
 * lifts the mute. Capped at 30 days so a bad client can't silence a folder essentially
 * forever by accident — "quiet indefinitely" already exists and belongs in the
 * Scheduler ('Never notify'), where it's visible as a setting rather than hidden in a
 * timestamp.
 *
 * Owner-only, like the schedules it layers over: a shared account's notification gating
 * is evaluated once per folder for the owner AND every grantee (see
 * sync.js#notifyNewMail), so there is no per-viewer mute to write here.
 */
const MAX_MUTE_MS = 30 * 24 * 60 * 60e3;
app.post('/api/accounts/:id/folder-mute', requireOwnAccount, (req, res) => {
  const folder = req.body?.folder;
  if (!folder || typeof folder !== 'string') return res.status(400).json({ error: 'folder is required' });
  const raw = req.body?.until;
  const until = raw == null ? 0 : Number(raw);
  if (!Number.isFinite(until) || until < 0) return res.status(400).json({ error: 'until must be a timestamp in ms' });
  const capped = Math.min(until, Date.now() + MAX_MUTE_MS);
  const folderMutes = accounts.setFolderMute(req.params.id, folder, capped);
  log.debug(capped
    ? `Folder ${folder} muted until ${new Date(capped).toISOString()}`
    : `Folder ${folder} unmuted`);
  res.json({ folderMutes });
});

// ---------- account sharing ----------
app.post('/api/accounts/:id/share', requireOwnAccount, wrap(async (req, res) => {
  const sharedWith = accounts.shareAccount(currentUser().viewerKey, req.params.id, req.body.username);
  granteesOf(req.params.id).forEach(events.broadcastAccounts);
  res.json({ sharedWith });
}));
app.delete('/api/accounts/:id/share/:userId', requireOwnAccount, (req, res) => {
  const before = granteesOf(req.params.id);
  const sharedWith = accounts.unshareAccount(currentUser().viewerKey, req.params.id, req.params.userId);
  before.forEach(events.broadcastAccounts);
  res.json({ sharedWith });
});
// Grantee-initiated, not owner-only (deliberately no requireOwnAccount here
// — the whole point is a grantee removing THEMSELVES, which they could
// never pass that check for).
app.post('/api/accounts/:id/leave', (req, res) => {
  const ownerKey = accounts.resolveSharedOwnerKey(req.params.id, currentUser().userId);
  const left = accounts.leaveSharedAccount(req.params.id, currentUser().userId);
  if (!left) return res.status(404).json({ error: 'Not a shared account you have access to' });
  events.broadcastAccounts(ownerKey); // the owner's "Shared with" list just got shorter
  res.json({ ok: true });
});

app.post('/api/accounts/test', wrap(async (req, res) => {
  try {
    res.json(await accounts.testConnection(req.body));
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
}));

app.get('/api/status', wrap(async (req, res) => {
  const status = await imap.imapStatus();
  res.json({ configured: true, ...status });
}));

// ---------- unified views (all accounts merged) ----------
// Normally reads from the local SQLite cache (cache.js), kept warm by the
// background poller (sync.js) — instant, and paginates in O(page size)
// instead of re-fetching page*pageSize live from every account on every
// page. See /api/sync/status below for the "still syncing" signal the client
// uses to know when to quietly refresh after a background update lands.
//
// With CACHE_ENABLED=false (config.cacheEnabled), falls back to fetching
// live from every account and merging in memory — slower and its "total" is
// a best-effort sum of each account's own folder total, but has no cache to
// go stale or drift from what's actually on the mail server.
/* ---------- the order of a list (the Table layout's column headings) ----------
 *
 * `order` is {sort, subjectOf}: what was asked for (?sort=sender|subject|date&dir=),
 * and the viewer's subject rules if a subject sort has to go by what the rows show
 * (shortenSubjects). The cache sorts whole folders by itself (cache.js#orderBy).
 *
 * A mail server only ever hands out "the newest N", so a live answer in any other
 * order is made of the newest LIVE_SORT_MAX and sorted here. If there was more than
 * that, `covered` says how much of it the list holds, as it does for the cache.
 */
const NEWEST_FIRST = { sort: ListSort.DEFAULT, subjectOf: null };
const LIVE_SORT_MAX = 1000;

function readOrder(req) {
  const sort = ListSort.parse(req.query.sort, req.query.dir);
  const rules = sort.by === 'subject' ? store.getSubjectRules() : [];
  return { sort, subjectOf: rules.length ? (subject, accountId) => subjectRules.applyRules(subject, rules, accountId) : null };
}

const liveNeed = (order, page, pageSize) => (ListSort.isDefault(order.sort) ? page * pageSize : LIVE_SORT_MAX);

/** The page asked for, out of several live answers ([{total, messages}], each its
 *  source's newest liveNeed()). */
function livePage(sources, { page, pageSize, order, outgoing = false, accountId = null }) {
  const total = sources.reduce((n, r) => n + r.total, 0);
  const slice = (list) => list.slice((page - 1) * pageSize, page * pageSize);
  const newest = sources.flatMap((r) => r.messages).sort((x, y) => new Date(y.date || 0) - new Date(x.date || 0));
  if (ListSort.isDefault(order.sort)) return { total, messages: slice(newest) };
  const { subjectOf } = order;
  const sorted = newest.slice(0, LIVE_SORT_MAX).sort(ListSort.comparator(order.sort, {
    outgoing, ...(subjectOf ? { subjectOf: (m) => subjectOf(m.subject, m.account?.id || accountId) } : {}),
  }));
  return {
    total: sorted.length, messages: slice(sorted),
    ...(total > sorted.length ? { covered: { held: sorted.length, total } } : {}),
  };
}

/** One folder listed by the mail server. A search takes a connection of its own and
 *  ends when nobody waits for it any more (see imapClient.js#searchLane). */
const liveList = (accountId, folder, opts, signal = null) => (opts.query
  ? runWithAccount(accountId, () => imap.listMessages(folder, opts), { purpose: 'search', signal })
  : imap.listMessages(folder, opts));

async function unifiedLive(user, list, { box, page, pageSize, q, unreadOnly, flaggedOnly = false, mutedPairs = null, order = NEWEST_FIRST, signal = null }) {
  const need = liveNeed(order, page, pageSize);
  const perAccount = await Promise.all(list.map(async (a) => {
    const folder = box === 'sent' ? (a.sentFolder || 'Sent') : 'INBOX';
    // Notification scheduler (server/schedule.js) — skip this account's fetch
    // entirely rather than fetching then filtering: keeps `total` correct by
    // construction (nothing muted is ever counted in the first place, so there's
    // no risk of the pager reporting a stale total after the fact) and saves a
    // live IMAP round-trip for an account we're about to hide anyway.
    if (mutedPairs?.has(schedule.pairKey(a.id, folder))) return { total: 0, messages: [] };
    // A shared account (a.shared) must run under its OWNER's identity, not
    // the viewer's own — same reasoning as /api/unified/mark-read below:
    // imapClient.js's connection pool and every cache.js table key off
    // userKey, and the viewer's own accounts.json has no such account to
    // resolve credentials from at all.
    const runUser = a.shared ? { id: a.ownerId, username: a.ownerUsername } : user;
    try {
      const r = await runAsAccount(runUser, a.id, () => liveList(a.id, folder, { page: 1, pageSize: need, query: q, unreadOnly, flaggedOnly }, signal));
      return { total: r.total, incomplete: r.incomplete, messages: r.messages.map((m) => ({ ...m, folder, account: { id: a.id, label: a.label, color: a.color } })) };
    } catch (e) {
      log.scope('unified').warn(`Live fetch failed for ${a.label}/${folder}:`, e.message);
      return { total: 0, messages: [] };
    }
  }));
  return {
    ...livePage(perAccount, { page, pageSize, order, outgoing: box === 'sent' }),
    ...(perAccount.some((r) => r.incomplete) ? { incomplete: true } : {}),
  };
}

/**
 * Should this listing be grouped into conversations?
 *
 * Only ever from the cache: grouping needs every message of a thread in one
 * place, which a live per-folder IMAP listing cannot offer. And only for an
 * unfiltered list — with a search or an unread/starred filter active, a
 * thread's count would mean "matching messages in it", not "messages in it",
 * and the row would promise a stack the view then contradicts. Both cases fall
 * back to the flat list, the same honest degradation the ★ filter already
 * relies on.
 */
function conversationsOn({ q, unreadOnly, flaggedOnly } = {}) {
  return !!store.getSettings().conversationView && !q && !unreadOnly && !flaggedOnly;
}

/**
 * Should this listing put unread mail first (Settings › unreadFirst, the
 * list toolbar's toggle)? Not for a search: results are read in the order
 * they match, and splitting them by read state would only hide the newest.
 */
function unreadFirstOn({ q } = {}) {
  return !!store.getSettings().unreadFirst && !q;
}

// cache.queryUnified, correct when `groups` spans multiple real owner keys.
// cache.queryUnified assumes one uniform userKey for its whole `accounts`
// list — true only within one owner's cache namespace. This calls it once
// per group (each group's own owner key + account subset) and merges via
// unifiedMerge.js, mirroring unifiedLive's own merge-multiple-sources shape
// above. With one group (the common no-shared-accounts case) this issues
// exactly the one query the old code always issued — no behavior change.
function queryUnifiedGrouped(groups, { box, page, pageSize, q, unreadOnly, flaggedOnly, mutedPairs, order = NEWEST_FIRST, pins = null, pinsOnly = false, fromIndex = false }) {
  const need = page * pageSize;
  const threaded = conversationsOn({ q, unreadOnly, flaggedOnly });
  const unreadFirst = unreadFirstOn({ q });
  const groupResults = [];
  for (const [groupKey, groupAccounts] of groups) {
    groupResults.push(
      cache.queryUnified(groupKey, groupAccounts, { box, page: 1, pageSize: need, q, unreadOnly, flaggedOnly, mutedPairs, threaded, unreadFirst, showDeleted: store.getSettings().showDeleted, ...order, pins: pins?.filter((p) => p.ownerKey === groupKey), pinsOnly, fromIndex })
    );
  }
  const { sort, subjectOf } = order;
  return mergeGroupResults(groupResults, page, pageSize, {
    unreadFirst,
    compare: ListSort.comparator(sort, { outgoing: box === 'sent', ...(subjectOf ? { subjectOf: (m) => subjectOf(m.subject, m.account?.id) } : {}) }),
  });
}

/**
 * Puts the messages that came back from a snooze (server/returned.js) in front
 * of the first page of a listing, wherever their date would have them.
 *
 * `body` is the listing WITHOUT them: the cache query leaves them out itself,
 * a page read live from the mail server has them taken out here. `query` runs
 * the same listing for the pinned ones only, so the unread filter, hidden
 * folders and conversations apply to them as to every other row. `total` and
 * the pages count the rest; `returnedTotal` says how many stand above it.
 */
function withReturned(body, pins, { page, accountId = null, query, live = false }) {
  if (!pins.length) return body;
  const since = (m) => m.returned?.since || 0;
  const top = returned.mark(query(pins).messages, pins, { accountId, top: true }).sort((a, b) => since(b) - since(a));
  let { messages, total } = body;
  if (live) {
    const pinned = new Set(pins.map((p) => JSON.stringify([p.accountId, p.folder, String(p.uid)])));
    messages = messages.filter((m) => !pinned.has(JSON.stringify([m.account?.id || accountId, m.folder || pins[0].folder, String(m.uid)])));
    total = Math.max(messages.length, total - top.length);
  }
  return { ...body, total, messages: page === 1 ? [...top, ...messages] : messages, returnedTotal: top.length };
}

// schedule.mutedFolderPairsFor, correct across owner-key groups — same
// reasoning as queryUnifiedGrouped above, but no merge/slice needed since a
// Set union is trivially correct regardless of which group a pair came from.
function mutedPairsForGroups(groups) {
  const opts = { holidayOverrides: store.getHolidayOverrides(), customHolidays: store.getCustomHolidays(), holidayRegion: store.getHolidayRegion() };
  const pairs = new Set();
  for (const [groupKey, groupAccounts] of groups) {
    for (const p of schedule.mutedFolderPairsFor(groupKey, groupAccounts, opts)) pairs.add(p);
  }
  return pairs;
}


// ---------- is:starred — the live, whole-mailbox starred search ----------
//
// Trash and Junk only. Archive and Drafts are excluded from sync and badge scope
// (scope.js#EXCLUDED_SPECIAL_USE) for reasons that don't apply to a search — archiving
// a starred thread is the normal thing to do with one, so a "find my starred mail"
// search that skipped Archive would miss exactly the mail it exists to find. Something
// deliberately thrown away is a different matter.
const STARRED_SEARCH_EXCLUDED_USE = new Set(['\\Trash', '\\Junk']);

/** Which of one account's folders `is:starred` sweeps. `folders` is a
 *  cache.getFolders() (or imap.listFolders()) result. */
function starredFolderPaths(folders, account) {
  // Gmail and anything else reporting \Flagged exposes the starred set as its own
  // virtual folder — one SELECT then answers for the WHOLE account, including mail
  // that was archived out of every real folder years ago. It's kept out of sync and
  // badge scope for good reason (it double-counts against the folders it mirrors);
  // for this search it's not just an optimization but the only complete answer, since
  // isLabelOverlapProne accounts otherwise only ever sync their INBOX tree.
  const flaggedVirtual = folders.find((f) => f.specialUse === '\\Flagged');
  if (flaggedVirtual) return [flaggedVirtual.path];
  const hiddenPaths = new Set(account.hiddenFolders || []);
  return folders
    .filter((f) => !f.hidden && !hiddenPaths.has(f.path)
      && !STARRED_SEARCH_EXCLUDED_USE.has(f.specialUse)
      // specialUse isn't reported by every server (some Gmail locales, plenty of
      // self-hosted setups) — the account's own folder mapping is the reliable one.
      && f.path !== account.trashFolder && f.path !== account.junkFolder)
    .map((f) => f.path);
}

/**
 * The folders one conversation is allowed to span, for the list being shown.
 *
 * The folder being LISTED plus that account's Sent, so your own replies appear
 * between the incoming ones — and, when the list IS Sent, the inbox instead, so
 * a conversation read from Sent isn't a monologue either.
 *
 * The listed folder, emphatically not the folder the row's newest message
 * happens to live in. That distinction is the whole bug this function exists to
 * prevent: an Inbox conversation whose newest message is a reply YOU sent is
 * represented by a row whose `folder` is Sent, and scoping the thread to that
 * gave [Sent, Sent] — a stack containing only your own messages, in a
 * conversation that visibly had both sides. Reported twice before it was found.
 *
 * Used by both the listing (so the count is over this set) and /api/thread (so
 * the stack is), which is what keeps the number on a row and what opens from it
 * the same.
 */
/**
 * What a single-folder LISTING reads: this folder plus the account's Sent, so a
 * conversation's own replies are there to draw the row from.
 *
 * Deliberately NOT the whole conversation scope, even though the count is: an
 * Inbox listing that read every folder would put other folders' mail in the
 * Inbox. The count widens (see cache.js#pageThreads' convoWhere), the listing
 * does not.
 */
function listScopeFolders(acc, ownerKey, listedFolder) {
  const paths = [listedFolder];
  const sent = acc.sentFolder;
  if (sent && sent !== listedFolder) paths.push(sent);
  else if (sent === listedFolder) {
    // Listing Sent itself: pair it with the Inbox, or a conversation read from
    // there is a monologue.
    const folders = cache.getFolders(ownerKey, acc.id);
    const inbox = folders.find((f) => f.specialUse === '\\Inbox')?.path
      || folders.find((f) => f.path.toUpperCase() === 'INBOX')?.path;
    if (inbox) paths.push(inbox);
  }
  return [...new Set(paths.filter(Boolean))];
}

function threadScopeFolders(acc, ownerKey, listedFolder) {
  // One answer for every view: a conversation is a conversation. This used to
  // depend on which list you arrived from — [the folder, Sent] here, a wider set
  // for All inboxes — and the two disagreed about the same thread often enough
  // to be reported three times. cache.js#conversationFolders is the single
  // definition now, and says what is deliberately in and out of it.
  const paths = cache.conversationFolders(ownerKey, acc);
  // The listed folder always belongs, even when it would otherwise be left out
  // — reading a conversation from inside Trash, or from a folder hidden from
  // the sidebar, must still show the message being looked at.
  if (listedFolder && !paths.includes(listedFolder)) paths.push(listedFolder);
  return paths.filter(Boolean);
}

/**
 * Which of one account's folders a whole-account search sweeps.
 *
 * Gmail's "All Mail" (\\All) is the whole point of this existing: on an account
 * whose labels overlap, sync only ever covers the INBOX tree (scope.js#
 * isLabelOverlapProne), so everything archived — which on a ten-year-old
 * account is most of it — is in NO cached folder and in no folder this would
 * otherwise sweep. One SELECT of \\All answers for the entire mailbox, and
 * avoids the duplicates that sweeping every label would produce, since it
 * contains each message exactly once.
 *
 * Everything else sweeps its real folders, minus Trash and Junk: the same set
 * (and the same reasoning) as the starred sweep above.
 */
function searchFolderPaths(folders, account) {
  const all = folders.find((f) => f.specialUse === '\\All');
  if (all) {
    // Sent is not inside All Mail on every provider (it is on Gmail), and it is
    // cheap to be sure — one extra SELECT rather than silently missing your own
    // half of every conversation.
    const sent = folders.find((f) => f.path === account.sentFolder && f.path !== all.path);
    return sent ? [all.path, sent.path] : [all.path];
  }
  // Without the \Flagged view: starredFolderPaths would take it as the answer,
  // and "everywhere" would mean the starred messages only.
  return starredFolderPaths(folders.filter((f) => f.specialUse !== '\\Flagged'), account);
}

/**
 * "Starred anywhere", answered LIVE from every mailbox instead of from the cache —
 * what the search box's `is:starred` means (searchQuery.js#extractStarredTerm).
 *
 * The ★ toolbar filter reads the cache, which only ever holds each folder's newest
 * syncBackfillLimit messages (250 by default), so it cannot see a star put on a
 * two-year-old thread. This asks each folder directly — IMAP SEARCH FLAGGED, or the
 * Graph/EWS equivalent (each client's `flaggedOnly`) — which the server evaluates over
 * the whole mailbox, cache window or not.
 *
 * The cost is a SELECT + SEARCH per folder per account, which is exactly why this is a
 * term you type rather than what the ★ button does by default. Folders run
 * sequentially within an account (they share one connection) while accounts run in
 * parallel — the same shape unifiedLive uses.
 *
 * `targets` is [{ account, run, folders }], where `run` wraps each call in whatever
 * identity that account needs: runAsAccount for the unified view (whose request
 * context carries no account at all), a plain pass-through for a single-account route
 * where requireAuth already resolved the right one — including the owner-key swap for
 * a shared account, which re-wrapping in the VIEWER's identity would undo.
 */
/* ---------- what a search could not cover ----------
 *
 * Some accounts never say what a term asks about: Microsoft and Exchange report
 * that a message has attachments but not their names, and Microsoft reports no
 * sizes (a live search can still ask it; the cached rows can't). Their messages
 * are simply absent from such a result, which is invisible unless the answer
 * says so. These two lists are that saying-so; the browser puts them under the
 * results (app.js#searchScopeRow). Absent, not empty, when there is nothing to
 * say.
 */
const FILENAMES_FROM = new Set(['imap', 'jmap']);

function searchGaps(q, accountList, { live = false } = {}) {
  const names = (list) => list.map((a) => a.label || a.email);
  const filenames = q && queryUsesFields(q, ['filetype', 'filename'])
    ? names(accountList.filter((a) => !FILENAMES_FROM.has(a.type || 'imap'))) : [];
  const sizes = q && !live && queryUsesFields(q, ['larger', 'smaller'])
    ? names(accountList.filter((a) => a.type === 'graph')) : [];
  return { ...(filenames.length ? { notSearched: filenames } : {}), ...(sizes.length ? { notSearchedSize: sizes } : {}) };
}

/** What the search box sent, taken apart once for both list routes: `starred`
 *  and the in: terms are questions for the route itself, `q` is what is left for
 *  the cache and the mail servers — with its dates pinned to the asking
 *  person's own days. */
function readSearch(req) {
  const { terms: inTerms, rest } = splitFolderTerms(req.query.q || '');
  const { starred, rest: text } = extractStarredTerm(rest);
  return { inTerms, starred, q: resolveDates(text, { timezone: viewerTimezone(req) }) };
}

/**
 * A search that names its folders (`in:`), for one account or all of them.
 *
 * From the search index (server/mailIndex.js), which has every folder, message text
 * excepted. Where that is not complete yet, folder by folder and by the rule a single
 * folder already follows: from the cache where the folder is cached — but asking the
 * server when the cache holds only its newest part and found nothing there — and from
 * the server for the folders that are never cached (Archive, Drafts, Spam, Trash).
 * `everywhere` is the link under the results: all of them live, text included.
 *
 * `targets` is [{account, run, ownerKey}], see sweepLive. `paths` names the folders
 * outright, in place of `inTerms`.
 */
async function searchFolders(targets, { inTerms = [], paths = null, q, starred, page, pageSize, unreadOnly, flaggedOnly, everywhere, order, res, shape }) {
  const unknown = new Map();
  const full = await Promise.all(targets.map(async (t) => {
    const folders = await foldersFor(t.account, t.ownerKey, t.run);
    const r = paths ? { paths, unknown: [] } : resolveFolders(inTerms, folders, t.account);
    for (const name of r.unknown) unknown.set(name, (unknown.get(name) || 0) + 1);
    return { ...t, folders: r.paths, rows: new Map(folders.map((f) => [f.path, f])) };
  }));
  const wantFlagged = starred || flaggedOnly;
  let partial = false;
  const indexed = ({ account, ownerKey }, path) => config.cacheEnabled && !(q && queryNeedsBodySearch(q)) && cache.indexReady(ownerKey, account.id, path);
  const fromIndex = ({ account, ownerKey }, path, need) => cache.queryFolder(ownerKey, account.id, path, {
    page: 1, pageSize: need, q, unreadOnly, flaggedOnly: wantFlagged,
    showDeleted: store.getSettings().showDeleted, indexed: !!account.searchIndex, fromIndex: true,
  });
  const cached = ({ account, ownerKey, rows }, path, need) => {
    if (!config.cacheEnabled || !cache.hasSyncedBefore(ownerKey, account.id, path)) return null;
    if (q && !cache.bodySearchServable(q, [account])) return null;
    const r = cache.queryFolder(ownerKey, account.id, path, {
      page: 1, pageSize: need, q, unreadOnly, flaggedOnly: wantFlagged,
      showDeleted: store.getSettings().showDeleted, indexed: !!account.searchIndex,
    });
    const onServer = rows.get(path)?.total;
    if (onServer == null || cache.countRows(ownerKey, account.id, path) < onServer) {
      if (starred || !r.total) return null;
      partial = true;
    }
    return r;
  };
  const held = (t, need) => heldInIndex(t, t.folders.filter((path) => indexed(t, path)), need, { q, unreadOnly, flaggedOnly: wantFlagged });
  const swept = await sweepLive(full, {
    held: everywhere ? null : held,
    page, pageSize, q, unreadOnly, flaggedOnly: wantFlagged, order,
    fullText: everywhere, cached: everywhere ? null : cached, label: 'in:',
    preview: everywhere ? (t, path, need) => (indexed(t, path) ? fromIndex(t, path, need) : null) : null, res, shape,
  });
  // Only a name no account knows is worth mentioning: in:rechnungen over three
  // accounts is a fine question when one of them has that folder.
  const nowhere = [...unknown].filter(([, n]) => n === targets.length).map(([name]) => name);
  return {
    ...swept, page, pageSize,
    scope: everywhere ? 'folders-live' : (partial ? 'cache' : 'folders'),
    foldersSwept: full.reduce((n, t) => n + t.folders.length, 0),
    ...(nowhere.length ? { unknownFolders: nowhere } : {}),
    ...(everywhere ? {} : stillIndexing(targets)),
    ...searchGaps(q, targets.map((t) => t.account), { live: everywhere }),
  };
}

/**
 * What the search box means by default (scope=mailbox): every folder of the account
 * but Trash and Spam, not just the one on screen. A message that a filter filed or that
 * was archived is the ordinary case for a search, and "nothing found" from an inbox
 * reads as "you don't have it".
 *
 * From the search index, where it costs no more than one folder does. null when that
 * cannot answer: nothing in it yet, the text of the messages is asked about, or
 * `folder` is Trash or Spam, where a search means exactly that folder.
 *
 * Folders the index does not have yet (just made, say) are asked at the mail server,
 * up to WAITING_LIVE_MAX of them; of the others counts what is kept here. The answer
 * says so. They must never be a reason to look through the folder on screen only: that
 * reads as "you don't have it".
 */
const WAITING_LIVE_MAX = 20;
async function searchMailbox(targets, { folder = null, q, page, pageSize, unreadOnly, flaggedOnly, order, mutedPairs = null, res = null, shape }) {
  if (!q || queryNeedsBodySearch(q) || !config.cacheEnabled) return null;
  if (!targets.length || !targets.every(({ account, ownerKey }) => mailIndex.progress(ownerKey, account).done)) return null;
  const full = [];
  for (const t of targets) {
    const folders = await foldersFor(t.account, t.ownerKey, t.run);
    if (folder) {
      const bin = resolveFolders([{ text: 'trash' }, { text: 'spam' }], folders, t.account).paths;
      if (bin.includes(folder)) return null;
    }
    const paths = resolveFolders([{ text: 'all' }], folders, t.account).paths;
    const wanted = paths.filter((p) => !mutedPairs?.has(schedule.pairKey(t.account.id, p)));
    const ready = wanted.filter((p) => mailIndex.answers(t.ownerKey, t.account.id, p, q));
    // A folder that cannot be read at all is in neither, and no reason to wait.
    const waiting = mailIndex.waiting(t.ownerKey, t.account).filter((p) => wanted.includes(p));
    full.push({ ...t, folders: [...ready, ...waiting], ready, local: new Set(waiting.slice(WAITING_LIVE_MAX)) });
  }
  const opts = { q, unreadOnly, flaggedOnly };
  const swept = await sweepLive(full, {
    page, pageSize, ...opts, order, label: 'mailbox', res, shape,
    held: (t, need) => heldInIndex(t, t.ready, need, opts),
    cached: ({ account, ownerKey, local }, path, need) => (local.has(path) ? cache.queryFolder(ownerKey, account.id, path, {
      page: 1, pageSize: need, ...opts, showDeleted: store.getSettings().showDeleted, indexed: !!account.searchIndex,
      fromIndex: !!cache.indexState(ownerKey, account.id, path),
    }) : null),
  });
  return {
    ...swept, page, pageSize, scope: 'mailbox', ...searchGaps(q, targets.map((t) => t.account)),
    ...(full.some((t) => t.folders.length > t.ready.length) ? stillIndexing(targets) : {}),
  };
}

/**
 * A folder and all its subfolders as one list ("With subfolders" above it).
 *
 * In one query from the search index, which has every message of every folder, also of
 * those the cache leaves out (Archive). As long as it does not have all of them, or
 * for the text of messages, folder by folder like a search that names its folders.
 */
async function listSubfolders(target, paths, { q, page, pageSize, unreadOnly, flaggedOnly, order, outgoing, res, shape }) {
  const { account, ownerKey } = target;
  const gaps = searchGaps(q, [account]);
  const byText = !!q && queryNeedsBodySearch(q);
  // One that cannot be read at all is not worth waiting for.
  const waiting = config.cacheEnabled ? new Set(mailIndex.waiting(ownerKey, account)) : null;
  const ready = waiting ? paths.filter((p) => cache.indexReady(ownerKey, account.id, p)) : [];
  if (!byText && ready.length && !paths.some((p) => waiting.has(p))) {
    const r = cache.queryFolder(ownerKey, account.id, null, {
      folders: ready, page, pageSize, q, unreadOnly, flaggedOnly, ...order, outgoing,
      showDeleted: store.getSettings().showDeleted, indexed: !!account.searchIndex, fromIndex: true,
    });
    const tag = { id: account.id, label: account.label, color: account.color };
    return { ...r, messages: r.messages.map((m) => ({ ...m, account: tag })), scope: 'subfolders', ...gaps };
  }
  const r = await searchFolders([target], { paths, q, page, pageSize, unreadOnly, flaggedOnly, order, res, shape });
  return { ...r, scope: r.scope === 'folders' ? 'subfolders' : r.scope };
}

/** What the search index has in these folders of one account, for sweepLive's `held`. */
function heldInIndex({ account, ownerKey }, paths, need, { q, unreadOnly, flaggedOnly }) {
  if (!paths.length) return null;
  return { paths, result: cache.queryFolder(ownerKey, account.id, null, {
    folders: paths, page: 1, pageSize: need, q, unreadOnly, flaggedOnly,
    showDeleted: store.getSettings().showDeleted, indexed: !!account.searchIndex, fromIndex: true,
  }) };
}

/** What "Search everywhere" shows at once, before the server has looked at the text:
 *  the messages that match by subject, sender or recipient. */
const indexPreview = ({ q, unreadOnly }) => ({ account, ownerKey }, path, need) => (mailIndex.answers(ownerKey, account.id, path, q)
  ? cache.queryFolder(ownerKey, account.id, path, { page: 1, pageSize: need, q, unreadOnly, showDeleted: store.getSettings().showDeleted, fromIndex: true }) : null);

/** For an answer that would be better with the search index complete: how far it is. */
function stillIndexing(targets) {
  const sum = { done: 0, of: 0 };
  for (const { account, ownerKey } of targets) {
    const p = mailIndex.progress(ownerKey, account);
    sum.done += p.done;
    sum.of += p.of;
  }
  return config.cacheEnabled && sum.done < sum.of ? { indexing: sum } : {};
}

// How many folders of one account are asked at a time, where the search has
// connections of its own (imapClient.js#searchLane).
const SEARCH_LANES = 2;
const PARTIAL_EVERY_MS = 400;
const SLOW_SEARCH_MS = 3000;

/**
 * `cached(target, path, need)` answers a folder from here, or null to have the server
 * asked. `preview`, the same shape, is what to show for a folder until the server has.
 * `held(target, need)` answers many folders in one go: { paths, result } or null.
 * With `res` (see streamable) everything found so far goes out as it comes in, put
 * into the form of the final answer by `shape`.
 */
async function sweepLive(targets, { page, pageSize, q, unreadOnly, flaggedOnly = false, fullText = false, held = null, cached = null, preview = null, label = 'sweep', order = NEWEST_FIRST, outgoing = false, res = null, shape = (b) => b }) {
  const need = liveNeed(order, page, pageSize);
  const stlog = log.scope('search');
  const t0 = Date.now();
  const signal = res?.gone;
  const sweptFolders = targets.reduce((n, t) => n + t.folders.length, 0);
  let incomplete = false;
  let done = 0;
  const failed = [];
  const took = [];
  const found = targets.map(() => new Map()); // per account: folder -> { total, messages }

  // Each folder was asked for its own top `need` by date, so the true global page can
  // be sliced out of the merge — same k-way-merge argument as mergeGroupResults.
  const merged = () => livePage(found.flatMap((m) => [...m.values()]), { page, pageSize, order, outgoing });
  let lastPartial = 0;
  const report = () => {
    if (!res?.partial || signal.aborted || Date.now() - lastPartial < PARTIAL_EVERY_MS) return;
    lastPartial = Date.now();
    const r = merged();
    res.partial(shape({ ...r, page, pageSize, progress: { done, of: sweptFolders } }));
  };

  await Promise.all(targets.map(async (target, n) => {
    const { account, run, folders } = target;
    // Every row carries its own folder and account: the results genuinely span
    // both, and the client opens/stars/moves by exactly these (app.js#withMsgCtx,
    // batchOpInner). Without them a click would act on whatever folder the list
    // happened to be showing before the search.
    const keep = (path, r) => found[n].set(path, {
      total: r.total,
      messages: r.messages.map((m) => ({ ...m, folder: path ?? m.folder, account: { id: account.id, label: account.label, color: account.color } })),
    });
    const ask = [];
    const have = held?.(target, need);
    if (have) { keep(null, have.result); done += have.paths.length; }
    const answered = new Set(have?.paths);
    for (const path of folders) {
      if (answered.has(path)) continue;
      const r = cached?.(target, path, need);
      if (r) { keep(path, r); done++; continue; }
      const p = preview?.(target, path, need);
      if (p) keep(path, p);
      ask.push(path);
    }
    if (ask.length) report();
    const lane = async (no) => {
      for (let path = ask.shift(); path !== undefined && !signal?.aborted; path = ask.shift()) {
        const at = Date.now();
        try {
          const r = await run(() => runWithAccount(account.id,
            () => imap.listMessages(path, { page: 1, pageSize: need, query: q, unreadOnly, flaggedOnly, fullText }),
            { purpose: 'search', lane: no, signal }));
          if (r.incomplete) incomplete = true;
          keep(path, r);
        } catch (e) {
          if (signal?.aborted) return;
          // One unreadable folder (gone mid-search, permissions, a server that refuses
          // SEARCH on it) must not lose the other twenty — the same per-source tolerance
          // unifiedLive applies, one level further in. But the answer says so.
          failed.push(targets.length > 1 ? `${account.label}: ${path}` : path);
          stlog.warn(`${label} failed for ${account.label}/${path}:`, e.message);
        }
        took.push([Date.now() - at, path]);
        done++;
        report();
      }
    };
    await Promise.all(Array.from({ length: Math.min(SEARCH_LANES, ask.length) }, (_, i) => lane(i + 1)));
  }));
  const result = merged();
  // Worth a line in the log: this is the one search whose cost scales with how many
  // folders you have, so a "search felt slow" report can be checked against the real
  // number rather than guessed at.
  const ms = Date.now() - t0;
  const slowest = took.sort((a, b) => b[0] - a[0]).slice(0, 5).map(([t, path]) => `${path} ${t}ms`).join(', ');
  stlog[ms > SLOW_SEARCH_MS ? 'info' : 'debug'](`${label} ${signal?.aborted ? 'given up' : 'swept'} ${done}/${sweptFolders} folder(s) across ${targets.length} account(s) in ${ms}ms, ${took.length} of them live — ${result.covered?.total ?? result.total} hit(s)${slowest ? `; slowest: ${slowest}` : ''}`);
  return { ...result, ...(incomplete ? { incomplete } : {}), ...(failed.length ? { notAnswered: failed } : {}) };
}

/** The folder list to sweep for one account, preferring the cached folder tree and
 *  asking the server only when there isn't one (CACHE_ENABLED=false, or an account
 *  that has never finished a sync) — better one extra LIST round-trip than silently
 *  searching nothing. */
async function starredFoldersFor(account, ownerKey, run, pick = starredFolderPaths) {
  return pick(await foldersFor(account, ownerKey, run), account);
}

async function foldersFor(account, ownerKey, run) {
  const folders = cache.getFolders(ownerKey, account.id);
  return folders.length ? folders : run(() => imap.listFolders()).catch(() => []);
}

/**
 * The subject each row of a LIST shows, per Settings > Subject
 * (server/subjectRules.js). Response shaping and nothing else: the cache still
 * holds the real subject, so search goes on matching what the sender actually
 * wrote; /api/message and /api/thread are deliberately NOT run through this, so
 * opening a message shows the truth and a Reply's subject is the real one.
 *
 * A row whose subject actually changed carries `subjectOriginal` alongside it,
 * which is what lets the list still put the full thing in a row's tooltip.
 *
 * `fallbackAccountId` is for the single-account routes, whose rows carry no
 * account of their own; a unified row does (cache.js#queryUnified, sweepLive)
 * and uses its own, since one list can span accounts with different rules.
 */
function shortenSubjects(messages, fallbackAccountId = null) {
  // The overwhelmingly common case — nobody has written a rule — costs one
  // small JSON read and nothing per message.
  const rules = store.getSubjectRules();
  if (!rules.length || !Array.isArray(messages) || !messages.length) return messages;
  return messages.map((m) => {
    const shown = subjectRules.applyRules(m.subject, rules, m.account?.id || fallbackAccountId);
    return shown === m.subject ? m : { ...m, subject: shown, subjectOriginal: m.subject };
  });
}

/** Every answer a list route gives — each has several exits, live and cached —
 *  shows the mailbox as the running background jobs will leave it, so a mass
 *  delete's messages do not come back with the next refresh
 *  (bulkJobs.js#overlayList). */
/** Rows from Gmail's All Mail say which folders of the Archive they are in
 *  (`archivedIn`): nothing else about them does (cache.js, "Gmail's labels"). */
function withArchivePlaces(body, scope = {}) {
  if (!config.cacheEnabled || !body?.messages?.length) return body;
  const all = new Map(); // accountId -> its All Mail, or null
  const wanted = new Map(); // accountId -> [uid…]
  // A conversation: only the messages of it that lie in this folder.
  const at = (m) => ({ id: m.account?.id || scope.accountId, folder: m.threadFolder || m.folder || scope.folder, uids: m.threadUids?.length ? m.threadUids : [m.uid] });
  for (const m of body.messages) {
    const { id, folder, uids } = at(m);
    if (!id) continue;
    if (!all.has(id)) all.set(id, cache.labelledFolder(id));
    if (all.get(id)?.path !== folder) continue;
    if (!wanted.has(id)) wanted.set(id, []);
    wanted.get(id).push(...uids);
  }
  if (!wanted.size) return body;
  const places = new Map([...wanted].map(([id, uids]) => {
    const { userKey: ownerKey, path } = all.get(id);
    const archiveFolder = refileFolderFor(accounts.getAccount(id), 'archive', ownerKey);
    const delimiter = cache.getFolders(ownerKey, id).find((f) => f.path === path)?.delimiter || '/';
    return [id, cache.archivedIn(ownerKey, id, path, uids, archiveFolder, delimiter)];
  }));
  return { ...body, messages: body.messages.map((m) => {
    const { id, folder, uids } = at(m);
    if (!id || all.get(id)?.path !== folder) return m;
    const inside = uids.map((u) => places.get(id)?.get(cache.uidKey(u)));
    return inside.every(Boolean) ? { ...m, archivedIn: [...new Set(inside.flat())] } : m;
  }) };
}

function withPendingJobs(res, scope) {
  const shape = (answer) => {
    const body = withArchivePlaces(answer, scope);
    const uidv = uidValidity.forList(body, scope);
    return bulkJobs.overlayList(Object.keys(uidv).length ? { ...body, uidv } : body, scope);
  };
  const json = res.json.bind(res);
  res.json = (body) => json(shape(body));
  const { partial } = res;
  if (partial) res.partial = (body) => partial(shape(body));
}

/**
 * A search that shows what it has while it goes on looking (?stream=1).
 *
 * Asking every folder at the mail server can take minutes. In one piece that meant
 * nothing on screen until the end — and past five minutes the browser gave the
 * request up, which the app could only read as "no connection". So an answer that is
 * not there within a second or so turns into one JSON object per line: any number of
 * them with `partial: true` (res.partial), then the real one. Blank lines in between
 * keep proxies from cutting a quiet connection. A quick answer stays plain JSON.
 *
 * `res.gone` is aborted when the browser hangs up: a search that was cleared or
 * replaced must not go on occupying the mail server.
 */
const STREAM_AFTER_MS = 1000;
const STREAM_PULSE_MS = 10e3;
function streamable(req, res) {
  const gone = new AbortController();
  res.gone = gone.signal;
  let pulse = null;
  res.on('close', () => { clearInterval(pulse); clearTimeout(timer); if (!res.writableEnded) gone.abort(); });
  let timer = null;
  if (req.query.stream !== '1') return;
  let latest = null;
  const line = (body) => { if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(body)}\n`); };
  timer = setTimeout(() => {
    if (res.headersSent) return;
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    if (latest) line(latest);
    pulse = setInterval(() => res.write('\n'), STREAM_PULSE_MS);
  }, STREAM_AFTER_MS);
  const json = res.json.bind(res);
  res.json = (body) => {
    clearTimeout(timer);
    clearInterval(pulse);
    if (!res.headersSent) return json(body);
    line(res.statusCode >= 400 ? { ...body, status: res.statusCode } : body);
    return res.end();
  };
  res.partial = (body) => { latest = { ...body, partial: true }; if (res.headersSent) line(latest); };
}

app.get('/api/unified/:box', wrap(async (req, res) => {
  // Express's default weak-ETag/conditional-GET handling can otherwise let the browser
  // go on trusting a previous answer for the same URL+query without even asking the
  // server again — the exact bug already found and fixed for /api/search-suggest above
  // (see that route's own comment); this endpoint changes on every new/read/deleted
  // message just as often and had no such protection.
  res.set('Cache-Control', 'no-store');
  streamable(req, res);
  withPendingJobs(res);
  const box = req.params.box; // inbox | sent
  const page = +(req.query.page || 1);
  const list = accounts.listAccounts().filter((a) => !a.disabled);
  // ?pageSize= only from "select all in this list" (app.js#selectedKeys), capped.
  const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || store.getSettings().messagesPerPage);
  // `is:starred` is a flag predicate, not text, and in: names folders — both are split
  // off so everything below (the cache SQL builder, the IMAP/EWS criteria builders,
  // queryNeedsBodySearch) only ever sees what a message can be matched against.
  const { starred: starredSearch, inTerms, q } = readSearch(req);
  const order = readOrder(req);
  const unreadOnly = req.query.unread === '1';
  // Toolbar's ★ filter (public/js/app.js's #btn-starred-only). In the unified view
  // it needs no scope of its own: this route already spans every account and every
  // non-excluded folder, so starred here means starred anywhere.
  const flaggedOnly = req.query.flagged === '1';
  // groups: real-owner-key -> that owner's accounts among `list`. A shared-in
  // account's cache rows/schedule live under its OWNER's userKey, not this
  // viewer's own (see accounts.js's listSharedInAccounts / session.js's
  // requireAuth) -- same grouping /api/sync/status below already does.
  const groups = groupByKey(list, (a) => (a.shared ? userKey(a.ownerUsername) : currentUser().userKey));
  // Notification scheduler (server/schedule.js) — computed once here, shared by both
  // the cache and live-fallback branches below, so they stay consistent with each
  // other. Only actually evaluated when the client's "Hide muted" toggle asked for it
  // (opt-in, off by default — see public/js/app.js's state.hideMuted) to avoid the
  // per-folder schedule evaluation cost for the common case of nobody using this
  // feature at all. Grouped by owner key (mutedPairsForGroups) so a schedule
  // configured on a shared account is correctly seen too — see that function.
  const hideMuted = req.query.hideMuted === '1';
  const mutedPairs = hideMuted ? mutedPairsForGroups(groups) : null;
  const me = { id: currentUser().userId, username: currentUser().username };
  const asTarget = (a) => ({
    account: a,
    ownerKey: a.shared ? userKey(a.ownerUsername) : currentUser().userKey,
    run: (fn) => runAsAccount(a.shared ? { id: a.ownerId, username: a.ownerUsername } : me, a.id, fn),
  });

  // Folders named in the query replace this view's own, Sent box and muted folders
  // included: they were asked for by name.
  if (inTerms.length) {
    const r = await searchFolders(list.map(asTarget), {
      inTerms, q, starred: starredSearch, page, pageSize, unreadOnly, flaggedOnly, everywhere: req.query.scope === 'account', order,
      res, shape: (b) => ({ ...b, unified: true, messages: shortenSubjects(b.messages) }),
    });
    return res.json({ ...r, unified: true, messages: shortenSubjects(r.messages) });
  }

  // `is:starred` takes over the whole route: it is answered live, from every folder of
  // every account, which is the one thing neither the cache path nor unifiedLive (INBOX
  // only, per account) can do. The Sent box keeps its own scope — searching every
  // folder from there would answer a question nobody asked.
  if (starredSearch) {
    const targets = await Promise.all(list.map(async (a) => {
      const { ownerKey, run } = asTarget(a);
      const folders = box === 'sent'
        ? [a.sentFolder || 'Sent']
        : await starredFoldersFor(a, ownerKey, run);
      return { account: a, ownerKey, run, folders: folders.filter((p) => !mutedPairs?.has(schedule.pairKey(a.id, p))) };
    }));
    const starredResult = await sweepLive(targets, { page, pageSize, order, outgoing: box === 'sent', q, unreadOnly, flaggedOnly: true, label: 'is:starred', res, shape: (b) => ({ ...b, unified: true, messages: shortenSubjects(b.messages) }) });
    return res.json({ ...starredResult, page, pageSize, unified: true, messages: shortenSubjects(starredResult.messages), scope: 'starred', ...searchGaps(q, list, { live: true }) });
  }
  // "Search everywhere", the unified view's own version of the per-folder route's
  // scope=account branch: every account, every folder, live, header and body.
  // A query of nothing but attachment terms falls through to the cache below
  // instead: no mail server can be asked about them, so a sweep would have to read
  // every message of every folder (see searchQuery.js#onlyAttachmentTerms).
  if (q && req.query.scope === 'account' && !onlyAttachmentTerms(q)) {
    const targets = await Promise.all(list.map(async (a) => {
      const { ownerKey, run } = asTarget(a);
      // The Sent box keeps its own scope even here — widening it would answer a
      // question nobody asked, exactly as the is:starred branch above reasons.
      const folders = box === 'sent' ? [a.sentFolder || 'Sent'] : await starredFoldersFor(a, ownerKey, run, searchFolderPaths);
      return { account: a, ownerKey, run, folders: folders.filter((p) => !mutedPairs?.has(schedule.pairKey(a.id, p))) };
    }));
    const swept = await sweepLive(targets, { page, pageSize, order, outgoing: box === 'sent', q, unreadOnly, fullText: true, label: 'search-everywhere', preview: indexPreview({ q, unreadOnly }), res, shape: (b) => ({ ...b, unified: true, messages: shortenSubjects(b.messages) }) });
    return res.json({
      ...swept, page, pageSize, unified: true, messages: shortenSubjects(swept.messages),
      scope: 'account', foldersSwept: targets.reduce((n, t) => n + t.folders.length, 0),
      ...searchGaps(q, list, { live: true }),
    });
  }

  // The Sent box keeps its own scope, as above.
  if (req.query.scope === 'mailbox' && box !== 'sent') {
    const shape = (b) => ({ ...b, unified: true, messages: shortenSubjects(b.messages) });
    const r = await searchMailbox(list.map(asTarget), { q, page, pageSize, unreadOnly, flaggedOnly, order, mutedPairs, res, shape });
    if (r) return res.json(shape(r));
  }

  // Cached search covers subject/from/to (see cache.js's buildCacheSearchClause) — the
  // same scope an unscoped live-search term uses (server/searchQuery.js). Only an
  // explicit body:/-body: term needs live IMAP/EWS, since message bodies are never
  // cached at all — same as the "folder never synced yet" fallback already does below.
  //
  // A shared-in account's cache rows live under its OWNER's userKey, not this
  // viewer's — queryUnifiedGrouped (above) handles that by querying once per
  // owner-key group and merging, rather than disabling the cache path outright
  // whenever any shared account is present (as this route used to).
  //
  // …unless the accounts in scope have a full-text index, in which case the
  // body IS cached and the cache answers the whole query. bodySearchServable
  // insists on ALL of them being indexed: answering a body: term from the
  // indexed half of a unified view would look like a complete result and be a
  // partial one, so a mixed set still goes live. (An UNSCOPED term needs no
  // such care — see cache.js#buildCacheSearchClause.)
  const needsLive = q ? !cache.bodySearchServable(q, list) : false;
  const cacheEligible = config.cacheEnabled && !needsLive;
  // True only when the index actually contributed — a body: term answered from
  // it. Reported separately from 'cache' so the line under the results can say
  // the whole message was searched rather than repeating the subject/sender
  // caveat, which would now be wrong.
  const indexAnswered = cacheEligible && !!q && queryNeedsBodySearch(q);
  // Which of the two actually answered, reported to the client so the line under
  // the results can say so (public/js/app.js#searchScopeRow). It used to claim
  // "only recently cached mail was searched" for EVERY unescalated search, which
  // is a flat lie for a body: term — that one is already live and covers the
  // folder's whole history — and it sent a real "why didn't it find yesterday's
  // mail?" hunt looking at the cache when the actual limit was folder scope.
  // Every message of every folder this view spans, not just the cached ones.
  const fromIndex = mailIndex.answersAll(groups, q);
  // And a plain list goes back to the oldest message, not just as far as the cache.
  // Conversations are put together from the cache alone.
  const whole = !q && !flaggedOnly && cacheEligible && !conversationsOn({ q, unreadOnly, flaggedOnly }) && mailIndex.listsAll(groups);
  let scopeUsed = fromIndex ? 'headers' : indexAnswered ? 'index' : (cacheEligible ? 'cache' : 'inboxes');
  // What came back from a snooze stands above the list. A search and the starred
  // list are asked for something else, and there it keeps its place by date.
  const pins = returned.pinsFor(currentUser().viewerKey, list.map((a) => ({ id: a.id, ownerKey: asTarget(a).ownerKey })));
  const onTop = !q && !flaggedOnly;
  let result = cacheEligible
    ? queryUnifiedGrouped(groups, { box, page, pageSize, q, unreadOnly, flaggedOnly, mutedPairs, order, pins: onTop ? pins : null, fromIndex: fromIndex || whole })
    : await unifiedLive(me, list, { box, page, pageSize, q, unreadOnly, flaggedOnly, mutedPairs, order, signal: res.gone });
  // The cache only ever holds each folder's newest syncBackfillLimit messages (see
  // store.js — 250 by default), not full history. A real search that comes up
  // completely empty there might just be older mail the cache never kept, not a
  // genuine "no such message" — fall back to a live fetch rather than silently
  // reporting nothing found for something that actually exists further back in the
  // mailbox. Only for an actual empty result (not just "fewer than a page"), so a
  // normal small-but-real result set doesn't pay this cost on top of the cache read.
  if (q && result.total === 0 && cacheEligible && !fromIndex) {
    result = await unifiedLive(me, list, { box, page, pageSize, q, unreadOnly, flaggedOnly, mutedPairs, order, signal: res.gone });
    scopeUsed = 'inboxes';
  }
  result = onTop ? withReturned(result, pins, {
    page, query: (only) => queryUnifiedGrouped(groups, { box, page: 1, pageSize: only.length, q, unreadOnly, flaggedOnly, mutedPairs, pins: only, pinsOnly: true }),
  }) : { ...result, messages: returned.mark(result.messages, pins) };
  res.json({
    total: result.total, page, pageSize, unified: true, messages: shortenSubjects(result.messages), scope: scopeUsed,
    ...(result.returnedTotal ? { returnedTotal: result.returnedTotal } : {}),
    ...(result.incomplete ? { incomplete: true } : {}),
    ...(result.covered ? { covered: result.covered } : {}),
    ...searchGaps(q, list, { live: scopeUsed === 'inboxes' }),
    ...(q && !fromIndex ? stillIndexing(list.map(asTarget)) : {}),
  });
}));

// ---------- background sync status ----------
app.get('/api/sync/status', (req, res) => {
  const list = accounts.listAccounts().filter((a) => !a.disabled);
  // A shared account's sync_state rows live under its OWNER's userKey (the
  // background poller always runs it there — see sync.js#reschedule), not
  // this viewer's own — group ids by whichever key actually holds them
  // instead of one getSyncSummary call assuming a single uniform key (same
  // fix as cache.queryUnified needed for /api/unified/:box above).
  const idsByKey = new Map();
  for (const a of list) {
    const key = a.shared ? userKey(a.ownerUsername) : currentUser().userKey;
    if (!idsByKey.has(key)) idsByKey.set(key, []);
    idsByKey.get(key).push(a.id);
  }
  const byId = {};
  for (const [key, ids] of idsByKey) {
    for (const s of cache.getSyncSummary(key, ids)) byId[s.account_id] = s;
  }
  // Whether the account is SET to live, and whether it actually IS right now.
  // Two different facts, and the gap between them is the whole question when
  // somebody asks "is live monitoring working?": the setting says what was
  // asked for, the watcher list says whether a connection is currently up. A
  // watcher that has dropped retries with backoff and says so in the log, but
  // nothing on screen could tell you it was down — the account went on showing
  // "Connected · synced 3m ago" off the fallback poll, which is true and not
  // the thing being asked.
  const liveNow = new Set(idle.watchedAccountIds());
  res.json(list.map((a) => ({
    accountId: a.id,
    lastSyncedAt: byId[a.id]?.last_synced_at || null,
    lastError: byId[a.id]?.last_error || null,
    syncing: sync.isSyncing(a.id),
    monitorMode: a.monitorMode === 'idle' ? 'idle' : 'poll',
    live: liveNow.has(a.id),
    needsReauth: !!(a.graph || a.oauth)?.needsReauth,
  })));
});

// ---------- live event stream (SSE) ----------
// "Something changed, go check" — makes cross-device sync (mark read/delete/
// move on one device, see it on another almost instantly) not depend on the
// existing 15s poll's own cadence. See server/events.js for the broadcast
// side (called from every mutating route below, and from sync.js when the
// background poller finds new mail). SSE rather than a WebSocket because this
// channel is one-directional only — there is no reason for a heavier,
// bidirectional protocol. Deliberately not wrapped in wrap() — that helper
// assumes a single res.json()/error response, not a stream that outlives
// the request.
app.get('/api/events', (req, res) => {
  // Captured once, synchronously, up front — session.js's ALS context isn't
  // guaranteed to still resolve correctly inside a req.on('close', ...)
  // callback fired much later (same reasoning /api/send's own backgrounded
  // continuation already follows for its userKey).
  const uKey = currentUser().userKey;
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    // nginx-specific: disables response buffering for just this route
    // without needing to touch any reverse-proxy config — this repo ships
    // none (see README), so self-hosters behind nginx would otherwise see
    // events arrive in delayed bursts instead of immediately.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders(); // so the client's EventSource.onopen fires right away, not after the first event
  events.addClient(uKey, res);
  // Keeps the connection alive through any intermediate proxy's idle
  // timeout — a ": "-prefixed line is a comment per the SSE spec, silently
  // ignored by EventSource, never surfaced as a message event.
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* connection already gone — req.on('close') below handles cleanup */ }
  }, 20000);
  req.on('close', () => {
    clearInterval(heartbeat);
    events.removeClient(uKey, res);
  });
});

// ---------- settings ----------
app.get('/api/settings', (req, res) => res.json(store.getSettings()));
app.put('/api/settings', (req, res) => {
  const next = store.saveSettings(req.body || {});
  // The "same everywhere" settings that other open devices should pick up
  // without waiting for a reload: the sidebar's account order, whether All
  // inboxes is offered, and the muted toggle (which changes what every badge
  // counts, not just this tab's list).
  // Every other setting here is either device-local anyway or fine to pick up
  // on next boot.
  const body = req.body || {};
  if ('accountOrder' in body || 'showMuted' in body || 'unifiedInbox' in body) events.broadcastSettings(currentUser().viewerKey);
  res.json(next);
});

// ---------- spell checking (see server/proofread.js) ----------
//
// Word-level and stateless by design: the browser tokenises the composer (it
// needs the offsets to draw underlines anyway) and sends only the DISTINCT
// words it hasn't already got a verdict for, so after the first pass a
// keystroke usually asks about one word. Nothing about the message body, its
// markup, or the draft ever reaches this route.
//
// Spelling only — no grammar. See the header of server/proofread.js.

// One dictionary lookup is microseconds, but suggesting corrections is a search
// per word, so a client stuck in a loop could pin a core. That is also why
// suggestions are a request of their own ({suggest: word, language}), made for
// the one word somebody opened the menu on.
// Same in-memory-Map shape as session.js's login lockout — the only rate
// limiting precedent in this codebase — keyed per user rather than per IP so
// one busy tab can't lock out a housemate on the same connection.
const PROOFREAD_WINDOW_MS = 10e3;
const PROOFREAD_MAX_WORDS = 2000;      // per request
const PROOFREAD_BUDGET = 20000;        // words per window, per user
const PROOFREAD_SUGGEST_COST = 1000;   // what one suggestion request takes out of that
const proofreadUse = new Map();        // userKey -> {until, used}

function proofreadAllowed(uKey, words) {
  const now = Date.now();
  const rec = proofreadUse.get(uKey);
  if (!rec || rec.until < now) {
    proofreadUse.set(uKey, { until: now + PROOFREAD_WINDOW_MS, used: words });
    return true;
  }
  rec.used += words;
  return rec.used <= PROOFREAD_BUDGET;
}

app.post('/api/proofread', wrap(async (req, res) => {
  const { words, language = 'auto', warm, suggest } = req.body || {};
  // The composer pings this with {warm:true} the moment it opens, so the
  // synchronous dictionary indexing pass (~1.6s for Slovenian) happens while
  // the user is still filling in recipients instead of mid-sentence.
  if (warm) { proofread.warm(language); return res.json({ ok: true }); }

  const asksSuggestions = typeof suggest === 'string' && suggest;
  if (!asksSuggestions && !Array.isArray(words)) { const e = new Error('words must be an array'); e.status = 400; throw e; }
  if (!proofread.available()) {
    // Degraded, not broken: the client disables itself and falls back to the
    // browser's own spellchecker rather than showing an error nobody can act on.
    return res.status(503).json({ error: 'No dictionaries available', unavailable: true });
  }
  const uKey = currentUser().viewerKey;
  if (!proofreadAllowed(uKey, asksSuggestions ? PROOFREAD_SUGGEST_COST : words.length)) {
    const e = new Error('Too many words checked — slow down'); e.status = 429; throw e;
  }
  if (asksSuggestions) return res.json({ suggestions: await proofread.suggest(suggest, language) });
  // express.json's limit is 50mb, which is nowhere near a sane bound for this.
  const list = words.slice(0, PROOFREAD_MAX_WORDS).filter((w) => typeof w === 'string' && w);
  const custom = new Set((store.getSettings().customDictionary || []).map((w) => String(w).toLowerCase()));
  res.json(await proofread.check(list, language, custom, store.getSettings().language));
}));

// ---------- the user's own log (see server/userLog.js) ----------
// Not account-scoped: it spans every account this login can see, which is the
// whole point — "is anything wrong with my mail?" is one question, not one per
// account.
app.get('/api/log', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(userLog.list(currentUser().viewerKey, {
    limit: req.query.limit,
    offset: req.query.offset,
    level: req.query.level || null,
  }));
});
app.delete('/api/log', (req, res) => res.json(userLog.clear(currentUser().viewerKey)));

// ---------- push notification subscriptions (see server/push.js) ----------
app.get('/api/push/subscriptions', (req, res) => res.json(push.listSubscriptions(currentUser().viewerKey)));
app.post('/api/push/subscribe', (req, res) => {
  const { subscription, ua, replaces } = req.body || {};
  // Two valid shapes (see push.js#addSubscription): the standard Web Push
  // `{endpoint, keys}`, or `{type: 'fcm', token}` from the native Android
  // app shell's CodexaPush bridge (public/js/notifications.js).
  const valid = subscription?.type === 'fcm' ? !!subscription.token : !!(subscription?.endpoint && subscription?.keys);
  if (!valid) return res.status(400).json({ error: 'Missing subscription' });
  // `replaces`: the endpoint this browser had before, which would otherwise
  // stay in the list as a dead device until a push to it fails.
  push.addSubscription(currentUser().viewerKey, subscription, ua, { origin: req.headers.origin, replaces });
  res.json({ ok: true });
});
// The Android app without Firebase: hands out the credential its background
// connection signs in with. Only here is it readable (server/pushDevices.js).
app.post('/api/push/devices', (req, res) => {
  const { installId, name, ua } = req.body || {};
  res.json(push.addAppDevice(currentUser().viewerKey, { installId, name, ua }));
});
// :endpoint (not a body — DELETE requests don't carry one anywhere else in
// this app either, see deleteFolder/deleteAccount) is the device's id: the
// subscription's full push-service URL for a webpush entry, its FCM token, or
// an app device's own id. Express has already decoded it.
app.delete('/api/push/subscribe/:endpoint', (req, res) => {
  push.removeSubscription(currentUser().viewerKey, req.params.endpoint);
  res.json({ ok: true });
});
// What a browser's service worker missed since `since` and should still show
// (public/sw.js). `current` is the push that made it ask; `news` says whether
// that one still is — read elsewhere in the meantime, it is shown silently.
app.get('/api/push/missed', (req, res) => {
  const uKey = currentUser().viewerKey;
  const current = Number(req.query.current) || 0;
  const r = pushJournal.missed(uKey, req.query.since || pushJournal.currentCursor(uKey));
  const entry = current ? pushJournal.entryOf(uKey, current) : null;
  res.set('Cache-Control', 'no-store');
  res.json({ ...r, events: r.events.filter((e) => e.seq !== current), news: !entry || !!pushJournal.refresh(uKey, entry) });
});
// On-demand test push to every device registered for the current user —
// bypasses mail sync entirely (no need to wait for/send real email), so it
// isolates "does a push actually leave this server and get accepted by the
// push service" from "did sync.js correctly detect new mail." The devices
// report back when it arrives (push.js#sendTest), and the page asks for that
// under /api/push/test/:id.
app.post('/api/push/test', wrap(async (req, res) => {
  const r = await push.sendTest(currentUser().viewerKey);
  res.json({ ok: true, deviceCount: r.results.length, ...r });
}));
app.get('/api/push/test/:id', (req, res) => {
  const r = push.testStatus(currentUser().viewerKey, req.params.id);
  if (!r) return res.status(404).json({ error: 'No such test' });
  res.json(r);
});
app.post('/api/push/ack', (req, res) => {
  const { testId, endpoint } = req.body || {};
  res.json({ ok: push.testSeen(currentUser().viewerKey, String(testId || ''), String(endpoint || '')) });
});

// ---------- identities ----------
app.get('/api/identities', (req, res) => {
  // Normally every account gets its identity via accounts.js#saveAccount;
  // this reconciles accounts that predate that guarantee, or somehow lost
  // theirs, and drops the blank placeholder a user without accounts was given
  // (store.js#reconcileIdentities).
  const { ids, changed } = reconcileIdentities(store.getIdentities(), accounts.listAccounts());
  res.json(changed ? store.saveIdentities(ids) : ids);
});
app.put('/api/identities', (req, res) => {
  const list = Array.isArray(req.body) ? req.body : [];
  // An identity without a usable address cannot send, and every mail written as
  // it would fail. What is already stored passes, so an old entry does not
  // block saving the others.
  const stored = new Map(store.getIdentities().map((i) => [i.id, i]));
  for (const i of list) {
    const before = stored.get(i?.id);
    const email = String(i?.email || '').trim();
    if (!email && i?.accountId && before?.email !== i.email) return res.status(400).json({ error: 'Every identity needs an email address' });
    const reply = String(i?.replyTo || '').trim();
    const wrong = email !== before?.email && email && !/^[^\s@"<>(),;]+@[^\s@"<>(),;]+$/.test(email) ? email
      : reply !== before?.replyTo && invalidRecipients(reply).length ? reply : '';
    if (wrong) return res.status(400).json({ error: `Not a valid email address: ${wrong}` });
  }
  res.json(store.saveIdentities(list));
});

// ---------- contacts ----------
/**
 * The address book: what the user typed, plus everything synced in.
 *
 * One flat list, because every consumer (the compose recipient picker, the
 * Settings editor) wants "people I can write to" and does not care where a row
 * came from. Synced rows carry `synced: true` and a composite id — see
 * contactSources.js#allRows — which is what lets the editor mark them and the
 * routes below tell the two kinds apart.
 */
app.get('/api/contacts', (req, res) => res.json([...store.getContacts(), ...contactSources.allRows()]));

/**
 * Replaces the LOCAL address book.
 *
 * Synced rows are stripped rather than trusted, even though no Hmelj client
 * sends them back. This route takes a whole list and overwrites contacts.json
 * with it, and contacts.json is the only copy of the hand-typed address book
 * that exists anywhere — so "the client would not do that" is not a good enough
 * guarantee. A synced contact is edited through
 * PUT /api/contact-sources/rows/:id, which writes to the server it came from.
 */
app.put('/api/contacts', (req, res) => {
  const incoming = Array.isArray(req.body) ? req.body : [];
  const local = incoming.filter((c) => !c?.synced);
  res.json([...store.saveContacts(local), ...contactSources.allRows()]);
});
/** Removes one contact by id, answering with the list that's left so the caller
 * can adopt it wholesale. A dedicated route rather than a PUT of the whole list:
 * this is reachable straight from compose's recipient autocomplete, where the
 * client holds a filtered VIEW of the contacts and PUTting that back would
 * delete everything not currently matching what was typed. */
app.delete('/api/contacts/:id', wrap(async (req, res) => {
  // A synced row's id is composite (contactSources.js#allRows). Deleting one
  // means deleting the CARD on the server it came from — removing only the
  // local mirror would put it straight back on the next poll, which reads as
  // "delete does nothing".
  const target = contactSources.resolveRow(req.params.id);
  if (target) {
    await contactsSync.deleteCardFor(myKey(), target.source, target.book,
      { href: target.card.href, url: target.card.url, etag: target.card.etag });
    return res.json({ contacts: [...store.getContacts(), ...contactSources.allRows()] });
  }
  const contacts = store.getContacts();
  const next = contacts.filter((c) => c.id !== req.params.id);
  if (next.length === contacts.length) return res.status(404).json({ error: 'No such contact' });
  res.json({ contacts: [...store.saveContacts(next), ...contactSources.allRows()] });
}));

/**
 * People this user actually corresponds with, harvested from the local message
 * cache (server/cache.js#correspondents) and offered as contacts to add — the
 * address book most users never got around to typing in.
 *
 * Excluded: addresses already saved as contacts, and the user's own (every
 * account address plus every identity, or "you" would top your own list).
 * Ranked by messages SENT to that address first — writing to someone is a far
 * stronger signal of "this is a contact" than merely receiving from them, which
 * is equally true of every newsletter you've never replied to.
 *
 * A shared-in account's rows live in its OWNER's cache namespace, so the scan
 * is grouped by owner key exactly like the unread total is (see
 * mutedPairsForGroups above and server/unread.js's own note on this).
 */
app.get('/api/contacts/suggestions', (req, res) => {
  if (!config.cacheEnabled) return res.json({ suggestions: [], cacheDisabled: true });
  const list = accounts.listAccounts().filter((a) => !a.disabled);
  const groups = groupByKey(list, (a) => (a.shared ? userKey(a.ownerUsername) : currentUser().userKey));
  const merged = new Map();
  for (const [groupKey, groupAccounts] of groups) {
    for (const c of cache.correspondents(groupKey, groupAccounts.map((a) => ({ id: a.id, sentFolder: a.sentFolder })))) {
      const prev = merged.get(c.email);
      if (!prev) { merged.set(c.email, { ...c }); continue; }
      prev.received += c.received;
      prev.sent += c.sent;
      prev.last = Math.max(prev.last, c.last);
      if (c.name.length > prev.name.length) prev.name = c.name;
    }
  }
  const mine = new OwnAddresses([
    ...list.map((a) => a.email),
    ...store.getIdentities().map((i) => i.email),
  ], catchAllDomainsOf(store.getIdentities()));
  // Synced contacts count as known too: offering to "add" somebody who is
  // already in the address book would create a second, local copy of them that
  // then never goes away.
  const known = new Set([...store.getContacts(), ...contactSources.allRows()]
    .map((c) => String(c.email || '').toLowerCase()));
  const suggestions = [...merged.values()]
    .filter((c) => !known.has(c.email) && !mine.has(c.email))
    .sort((a, b) => (b.sent - a.sent) || (b.received - a.received) || (b.last - a.last))
    .slice(0, 200); // a mailbox can hold thousands of one-off addresses; this is a picker, not an export
  res.json({ suggestions });
});

/**
 * Imports the Contacts folder of one Exchange account (`?account=<id>`) into
 * the local contact list. Read-only on the Exchange side — see
 * ewsClient.js#listContacts, which reads the personal Contacts folder only,
 * never the company-wide GAL.
 */
app.post('/api/contacts/import/ews', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  if (acc.type !== 'ews') return res.status(400).json({ error: 'Not an Exchange account' });
  const rows = await ewsClient.listContacts();
  res.json({ ...addContacts(rows), found: rows.length });
}));

/**
 * The same for a Microsoft Graph account (`?account=<id>`). Separate route
 * rather than a branch inside the EWS one: the two read different APIs and
 * only the account type decides which, so making the path say so keeps the
 * client's own "which button do I show" logic honest. Personal contacts only —
 * see graphClient.js#listContacts.
 */
app.post('/api/contacts/import/graph', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  if (acc.type !== 'graph') return res.status(400).json({ error: 'Not a Microsoft account' });
  const rows = await graphClient.listContacts();
  res.json({ ...addContacts(rows), found: rows.length });
}));

app.post('/api/contacts/import', (req, res) => {
  // Accepts Google Contacts CSV export or vCard text in body.text. Parsing is
  // all this does now — the de-dupe/save half is addContacts() in
  // server/contacts.js, shared with the Exchange/Graph imports, the
  // mail-history suggestions and the automatic add on send.
  //
  // body.rows ([{name, email}]) skips the parsing entirely: that's what the
  // mail-history picker sends, having already been handed structured rows by
  // GET /api/contacts/suggestions.
  const { text } = req.body || {};
  if (Array.isArray(req.body?.rows)) return res.json(addContacts(req.body.rows));
  const rows = [];
  if (/^BEGIN:VCARD/i.test(String(text || '').trimStart())) {
    // The same reader CardDAV sync uses: quoted-printable, folded lines, a card
    // with only N, and one row per address when a card has several.
    for (const card of vcard.parseCards(text).cards) rows.push(...vcard.cardToRows(card));
  } else if (text) {
    const lines = text.split(/\r?\n/).filter(Boolean);
    const header = lines.shift()?.split(',') || [];
    const nameIdx = header.findIndex((h) => /^name$|first name/i.test(h));
    const emailIdx = header.findIndex((h) => /e-?mail/i.test(h));
    for (const line of lines) {
      const cols = line.split(',');
      rows.push({ name: cols[nameIdx]?.trim() || '', email: cols[emailIdx]?.trim() || '' });
    }
  }
  res.json({ ...addContacts(rows), found: rows.length });
});

// ---------- contact sources (live CardDAV / Google / Microsoft / Exchange sync) ----------
//
// Everything here is viewerKey-scoped through contactSources.js, like the rest
// of a person's own configuration — see store.js's userDir() comment for why
// that must never follow the shared-mail-account ownership swap.

const myKey = () => currentUser().viewerKey;

app.get('/api/contact-sources', (req, res) => res.json({
  sources: contactSources.listSources(),
  kinds: contactSources.SOURCE_KINDS,
}));

/**
 * Ask a server what it has, WITHOUT saving anything.
 *
 * Its own route because the alternative — save first, then discover — leaves a
 * broken source behind every time a password is mistyped, which is the common
 * case when adding one. The credentials are used for this one request and
 * dropped unless the caller goes on to save.
 */
app.post('/api/contact-sources/discover', wrap(async (req, res) => {
  const draft = { ...(req.body || {}) };
  // A saved source re-discovering itself sends no password (the UI never has
  // it); fall back to the stored one rather than making the user retype it.
  if (draft.id && !draft.password) {
    const stored = contactSources.rawSource(draft.id);
    if (stored) { draft.password = contactSources.passwordOf(stored); draft.kind ||= stored.kind; }
  }
  const probe = {
    id: draft.id || 'probe', kind: draft.kind || 'carddav', label: draft.label || '',
    url: draft.url || '', username: draft.username || '',
    // buildContext decrypts what it finds here, so a plaintext probe password
    // has to arrive already encrypted — the same shape a stored one has.
    password: draft.password ? accounts.encrypt(String(draft.password)) : '',
    accountId: draft.accountId || '', direction: 'pull', books: [],
  };
  res.json(await contactsSync.discoverFor(myKey(), probe));
}));

app.post('/api/contact-sources', wrap(async (req, res) => {
  const saved = contactSources.saveSource(req.body || {});
  contactSyncRunner.clearBackoff(saved.id);
  res.json(saved);
}));

app.put('/api/contact-sources/:id', wrap(async (req, res) => {
  const saved = contactSources.saveSource(req.body || {}, req.params.id);
  // A source that was just fixed should try again now, not sit out the backoff
  // its broken credentials earned it.
  contactSyncRunner.clearBackoff(saved.id);
  res.json(saved);
}));

app.delete('/api/contact-sources/:id', (req, res) => {
  contactSources.deleteSource(req.params.id);
  contactSyncRunner.clearBackoff(req.params.id);
  res.json({ ok: true });
});

/**
 * Edits one synced contact — writing to the server it came from.
 *
 * The vCard is rebuilt from the STORED one (see server/vcard.js's header):
 * Hmelj replaces the name and the addresses and puts every other property back
 * exactly as it arrived, so an edit here cannot delete somebody's birthday,
 * photo or postal address.
 *
 * A 412 from the server means it changed under us and is passed through as a
 * 412 rather than retried unconditionally — the unconditional retry is how the
 * other person's edit gets destroyed.
 */
app.put('/api/contact-sources/rows/:id', wrap(async (req, res) => {
  const target = contactSources.resolveRow(req.params.id);
  if (!target) return res.status(404).json({ error: 'No such contact' });
  const { name, email } = req.body || {};

  const card = vcard.parseCard(target.card.vcard);
  if (!card) return res.status(409).json({ error: 'That contact could not be read back — sync it again first.' });
  const patch = {};
  if (name !== undefined) patch.name = String(name);
  if (email !== undefined) {
    // Only the address this ROW stands for changes. A card with a work and a
    // private address shows as two rows, and editing one of them must not
    // collapse the card down to a single address.
    const emails = vcard.cardEmails(card).map((e) => ({ email: e.email, types: e.types }));
    if (emails[target.emailIndex]) emails[target.emailIndex] = { ...emails[target.emailIndex], email: String(email) };
    else emails.push({ email: String(email) });
    patch.emails = emails;
  }
  const updated = vcard.serializeCard(vcard.applyContact(card, patch));

  await contactsSync.updateCardFor(myKey(), target.source, target.book,
    { href: target.card.href, url: target.card.url, etag: target.card.etag }, updated);
  res.json({ contacts: [...store.getContacts(), ...contactSources.allRows()] });
}));

/** Creates a contact in one synced book. */
app.post('/api/contact-sources/:id/books/:bookId/cards', wrap(async (req, res) => {
  const source = contactSources.rawSource(req.params.id);
  const book = source?.books?.find((b) => b.id === contactSources.assertId(req.params.bookId));
  if (!source || !book) return res.status(404).json({ error: 'No such address book' });
  const { name = '', email = '' } = req.body || {};
  if (!String(email).includes('@')) return res.status(400).json({ error: 'A contact needs an e-mail address' });
  const uid = crypto.randomUUID();
  const card = vcard.newCard({ name: String(name), emails: [{ email: String(email) }], uid });
  await contactsSync.createCardFor(myKey(), source, book, { uid, vcard: vcard.serializeCard(card) });
  res.json({ contacts: [...store.getContacts(), ...contactSources.allRows()] });
}));

/** Sync one source now. Goes through the runner, not the engine directly, so
 *  the in-flight guard is shared with the background poll — a double-click and
 *  a timer tick must not both write the same book file. */
app.post('/api/contact-sources/:id/sync', wrap(async (req, res) => {
  contactSources.assertId(req.params.id);
  contactSyncRunner.clearBackoff(req.params.id);
  const result = await contactSyncRunner.syncSourceNow(myKey(), req.params.id, {
    force: !!req.body?.force, interactive: true,
  });
  res.json({ ...result, sources: contactSources.listSources() });
}));

// ---------- calendars ----------
//
// viewerKey-scoped throughout (calendarStore.js), like the rest of a person's
// own configuration — see store.js's userDir() comment for why that must never
// follow the shared-mail-account ownership swap.

/** The viewer's zone, which decides two things and no others: which day a timed
 *  event belongs to, and how a floating event is read. Falls back to the
 *  server's own zone when the setting is empty, which is what a client that has
 *  not sent one yet gets. */
function viewerTimezone(req) {
  // Without a request when a snooze writes or removes its calendar reminder.
  const asked = String(req?.query?.tz || '').trim();
  // Validated by trying it, not by pattern: the set of valid zone names is
  // whatever this Node's ICU knows, and a query parameter is user input.
  if (asked) {
    try { new Intl.DateTimeFormat('en', { timeZone: asked }); return asked; } catch { /* fall through */ }
  }
  return store.getSettings().timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

app.get('/api/calendars', (req, res) => res.json({
  sources: calendarStore.listSources(),
  calendars: calendarStore.listCalendars(),
  kinds: calendarStore.SOURCE_KINDS,
  // Microsoft and Exchange calendars are only known over a rolling window, and
  // the UI has to be able to say so — "my appointment in 2031 is missing"
  // deserves a better answer than silence.
  window: calendarSync.currentWindow(),
  timezone: viewerTimezone(req),
}));

/** Probe a server and list its calendars WITHOUT saving anything — same
 *  reasoning as the contact-source probe: save-then-discover leaves a broken
 *  source behind every time a password is mistyped. */
app.post('/api/calendars/discover', wrap(async (req, res) => {
  const draft = { ...(req.body || {}) };
  if (draft.id && !draft.password) {
    const stored = calendarStore.rawSource(draft.id);
    if (stored) { draft.password = calendarStore.passwordOf(stored); draft.kind ||= stored.kind; }
  }
  const probe = {
    id: draft.id || 'probe', kind: draft.kind || 'caldav', label: draft.label || '',
    url: draft.url || '', username: draft.username || '',
    // buildContext decrypts what it finds here, so a plaintext probe password
    // has to arrive already encrypted — the same shape a stored one has.
    password: draft.password ? accounts.encrypt(String(draft.password)) : '',
    accountId: draft.accountId || '', calendars: [],
  };
  res.json(await calendarBackends.discoverFor(currentUser().viewerKey, probe));
}));

app.post('/api/calendars/sources', wrap(async (req, res) => {
  const saved = calendarStore.saveSource(req.body || {});
  calendarSync.clearBackoff(saved.id);
  res.json(saved);
}));

app.put('/api/calendars/sources/:id', wrap(async (req, res) => {
  const saved = calendarStore.saveSource(req.body || {}, req.params.id);
  // A source that was just fixed should try again now rather than sit out the
  // backoff its broken credentials earned it.
  calendarSync.clearBackoff(saved.id);
  res.json(saved);
}));

app.delete('/api/calendars/sources/:id', (req, res) => {
  calendarStore.deleteSource(req.params.id);
  calendarSync.clearBackoff(req.params.id);
  res.json({ ok: true });
});

/** Sync one source now. Through the runner, not the backend directly, so the
 *  in-flight guard is shared with the background poll. */
app.post('/api/calendars/sources/:id/sync', wrap(async (req, res) => {
  calendarStore.assertId(req.params.id);
  calendarSync.clearBackoff(req.params.id);
  const result = await calendarSync.syncSourceNow(currentUser().viewerKey, req.params.id, {
    force: !!req.body?.force, interactive: true,
  });
  // What happened to each, on the calendar it happened to: the list alone said
  // "already up to date" about a calendar the server had just refused.
  const outcome = new Map((result?.calendars || []).map(({ calendarId, error, added }) => [calendarId, { error, added }]));
  res.json({ ...result, sources: calendarStore.listSources(), calendars: calendarStore.listCalendars().map((c) => ({ ...c, ...outcome.get(c.id) })) });
}));

/**
 * A NEW calendar in this source, created on whatever server it talks to.
 *
 * Two steps that must stay in this order: create it remotely, and only then
 * store it. A local record written first would survive a refusal and leave a
 * calendar in the list that does not exist anywhere — the same reasoning the
 * discover-then-save flow already follows.
 */
app.post('/api/calendars/sources/:id/calendars', wrap(async (req, res) => {
  const uKey = currentUser().viewerKey;
  const source = calendarStore.rawSourceFor(uKey, calendarStore.assertId(req.params.id));
  if (!source) return res.status(404).json({ error: 'No such calendar source' });
  const collection = await calendarBackends.createCalendarFor(uKey, source, {
    displayName: req.body?.displayName,
    color: calendarWrite.normalizeEventColor(req.body?.color) || '',
  });
  const stored = calendarStore.addCalendarFor(uKey, source.id, collection);
  // Straight into a sync, so the new calendar is not sitting there looking
  // broken (no events, never synced) until the poller next comes round.
  try { await calendarSync.syncSourceNow(uKey, source.id, { interactive: true }); }
  catch (e) { log.scope('calendar').warn(`Created ${stored.displayName} but could not sync it yet: ${e.message}`); }
  res.json({ calendar: stored, sources: calendarStore.listSources(), calendars: calendarStore.listCalendars() });
}));

/** Show or hide one calendar, or give it a colour of your own. Its own route
 *  rather than a source PUT: these are one-click changes in the sidebar and in
 *  Settings, and round-tripping the whole source record through the browser for
 *  them would be both slower and one more chance to send back stale sync
 *  state. */
app.patch('/api/calendars/:id', (req, res) => {
  const found = calendarStore.resolveCalendar(calendarStore.assertId(req.params.id));
  if (!found) return res.status(404).json({ error: 'No such calendar' });
  const uKey = currentUser().viewerKey;
  if (req.body?.visible !== undefined) {
    calendarStore.updateSyncStateFor(uKey, found.source.id, found.calendar.id, { visible: !!req.body.visible });
  }
  if (req.body?.color !== undefined) {
    // Validated, because this value is interpolated into a style attribute in
    // the browser — same reasoning and same function as an event's own colour.
    const asked = String(req.body.color ?? '');
    const color = calendarWrite.normalizeEventColor(asked);
    // A value that was MEANT as a colour and is not one is refused, not quietly
    // treated as "clear" — which is what the first cut did, so a bad request
    // wiped the colour of the calendar it was aimed at. Only a genuinely empty
    // string means clear.
    if (asked.trim() && !color) return res.status(400).json({ error: 'That is not a colour' });
    // A colour the USER chose has to survive the next discovery, which reports
    // the server's own again — calendarStore.js#mergeCalendars checks the lock
    // this sets. Clearing hands it back to the automatic colour rather than to
    // no colour at all; see setCalendarColorFor.
    calendarStore.setCalendarColorFor(uKey, found.source.id, found.calendar.id, color);
  }
  res.json({ calendars: calendarStore.listCalendars() });
});

/**
 * The occurrences in a window — everything the calendar views draw.
 *
 * `from` and `to` are epoch milliseconds. The window is capped rather than
 * trusted: an unbounded one would expand every recurring event since 1970, and
 * the request is reachable by anyone with a session.
 */
const MAX_CALENDAR_SPAN_MS = 400 * 86400000;
app.get('/api/calendar/events', (req, res) => {
  const from = Number(req.query.from);
  const to = Number(req.query.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return res.status(400).json({ error: 'from and to must be epoch milliseconds, with to after from' });
  }
  const uKey = currentUser().viewerKey;
  const timezone = viewerTimezone(req);
  const ids = req.query.calendars
    ? String(req.query.calendars).split(',').filter(Boolean)
    : calendarStore.visibleCalendarIdsFor(uKey);
  res.json({
    events: calendarEvents.occurrencesIn(uKey, ids, from, Math.min(to, from + MAX_CALENDAR_SPAN_MS), { timezone }),
    timezone,
  });
});

/** One event. `start` names which occurrence of a series is meant; without it
 *  the series itself is described. */
app.get('/api/calendar/event/:calendarId/:uid', wrap(async (req, res) => {
  const uKey = currentUser().viewerKey;
  const calendarId = calendarStore.assertId(req.params.calendarId);
  const detail = calendarEvents.eventDetail(uKey, calendarId, req.params.uid, {
    occurrenceStart: req.query.start ? Number(req.query.start) : null,
    timezone: viewerTimezone(req),
  });
  if (!detail) return res.status(404).json({ error: 'No such event' });

  // Microsoft and Exchange list events without their bodies — Graph truncates
  // at 255 characters and EWS's FindItem returns none at all — so the notes,
  // the attendee list and the "join the call" link are fetched here, for the
  // one event being opened. A failure is not an error: the event still opens
  // with everything the last sync knew.
  if (detail.partialDescription) {
    const found = calendarStore.resolveCalendarFor(uKey, calendarId);
    const backend = found && calendarBackends.backendFor(found.source.kind);
    if (backend?.fetchDetail) {
      try {
        const extra = await calendarBackends.withSource(uKey, found.source,
          (ctx) => backend.fetchDetail(ctx, { ...detail, providerId: detail.providerId, itemId: detail.itemId }));
        if (extra) Object.assign(detail, extra, { partialDescription: false });
      } catch (e) {
        log.scope('calendar').debug(`Could not read the full event: ${e.message}`);
      }
    }
  }

  // The raw iCalendar stays on the server: nothing in the UI reads it, and it
  // routinely carries every attendee's address. The provider's own opaque ids
  // go with it — they are how a write would be addressed, and the browser has
  // no use for them.
  const { ical, providerId, itemId, seriesId, ...safe } = detail;
  res.json(safe);
}));

/**
 * Who Hmelj is writing as, on an event it creates or changes.
 *
 * The default identity, which is the address this person sends everything else
 * from and therefore the one an attendee's reply has to come back to. Falls
 * back to the first mail account, and to nothing at all — a calendar-only user
 * has no address, and an event with no ORGANIZER is perfectly valid.
 */
function calendarOrganizer() {
  const identities = store.getIdentities();
  const identity = identities.find((i) => i.default) || identities[0];
  if (identity?.email) return { name: identity.name || '', address: identity.email };
  const acc = accounts.listAccounts().find((a) => !a.disabled);
  return acc?.email ? { name: acc.label || '', address: acc.email } : null;
}

/** The arguments every write shares. `withSource` and `backendFor` come from
 *  the dispatcher rather than being rebuilt here, so the write path resolves
 *  credentials exactly the way the sync path does. */
const writeDeps = (req) => ({
  backendFor: calendarBackends.backendFor,
  withSource: calendarBackends.withSource,
  organizer: calendarOrganizer(),
  // Every address that is this person, to tell their meetings from others'.
  own: [...store.getIdentities(), ...accounts.listAccounts()].map((x) => String(x.email || '').toLowerCase()).filter(Boolean),
  timezone: viewerTimezone(req),
});

/** Re-reads the one calendar a write touched, so the new state is visible
 *  immediately rather than at the next poll — up to five minutes of a screen
 *  that looks like nothing happened. */
async function afterCalendarWrite(uKey, calendarId) {
  const found = calendarStore.resolveCalendarFor(uKey, calendarId);
  if (!found) return;
  try {
    await calendarBackends.refreshCalendarFor(uKey, found.source.id, found.calendar.id, { window: calendarSync.currentWindow() });
  } catch (e) {
    // The write itself succeeded; a failed re-read is a stale screen, not a
    // lost event, and the next poll fixes it.
    log.scope('calendar').debug(`Post-write refresh failed: ${e.message}`);
  }
  events.broadcastSettings(uKey);
}

/**
 * An event's colour, stored by Hmelj rather than written into the event.
 *
 * Applied AFTER the write, and only if the write succeeded: a colour recorded
 * for an event that failed to save would point at nothing, and would then
 * quietly colour whatever later took that uid.
 *
 * See calendarStore.js's per-event colours section for why this is not the
 * iCalendar COLOR property any more — Google's CalDAV drops it, and Microsoft
 * and Exchange never stored iCalendar in the first place.
 */
function applyEventColor(uKey, calendarId, uid, input, edit = {}) {
  if (!uid) return;
  let color = input?.color === undefined ? undefined : calendarWrite.normalizeEventColor(input.color) || '';
  // The form sends the colour it was opened with. Unchanged is not a choice:
  // a new title for all events must not paint them like the one that was open.
  if (color !== undefined && edit.was && color === (edit.was.color || '')) color = undefined;
  calendarStore.recolorEventFor(uKey, calendarId, { uid, ...edit, color });
}

app.post('/api/calendar/events', wrap(async (req, res) => {
  const uKey = currentUser().viewerKey;
  const { calendarId, ...input } = req.body || {};
  const result = await calendarWrite.createEventFor(uKey, calendarId, input, writeDeps(req));
  applyEventColor(uKey, calendarId, result?.uid, input);
  await afterCalendarWrite(uKey, calendarId);
  res.json(result);
}));

/**
 * Changes one event.
 *
 * `scope` is the whole reason this route is not a plain PUT: on a repeating
 * event, "one", "future" and "all" write three genuinely different documents
 * (see server/calendarWrite.js). It is required from the client rather than
 * defaulted, so a UI that forgot to ask cannot silently pick the most
 * destructive one.
 */
app.put('/api/calendar/event/:calendarId/:uid', wrap(async (req, res) => {
  const uKey = currentUser().viewerKey;
  const calendarId = calendarStore.assertId(req.params.calendarId);
  const { scope = 'all', occurrenceStart = null, ...input } = req.body || {};
  if (!calendarWrite.SCOPES.includes(scope)) {
    return res.status(400).json({ error: `scope must be one of ${calendarWrite.SCOPES.join(', ')}` });
  }
  const was = calendarEvents.eventDetail(uKey, calendarId, req.params.uid, { occurrenceStart, timezone: viewerTimezone(req) });
  const result = await calendarWrite.updateEventFor(uKey, calendarId, req.params.uid, input, {
    scope, occurrenceStart, ...writeDeps(req),
  });
  // `result.uid` rather than the one in the URL: a "this and following" split
  // writes a NEW series under a new uid, and the colour belongs to the half the
  // edit produced.
  applyEventColor(uKey, calendarId, req.params.uid, input, {
    was, scope, newUid: result?.uid || req.params.uid, seriesId: was?.seriesId, recurring: !!was?.recurring,
    occurrence: Number(occurrenceStart) || was?.start,
    shift: was && Number.isFinite(Number(input.start ?? NaN)) ? Number(input.start) - was.start : 0,
  });
  await afterCalendarWrite(uKey, calendarId);
  res.json(result);
}));

app.delete('/api/calendar/event/:calendarId/:uid', wrap(async (req, res) => {
  const uKey = currentUser().viewerKey;
  const calendarId = calendarStore.assertId(req.params.calendarId);
  const scope = String(req.query.scope || 'all');
  if (!calendarWrite.SCOPES.includes(scope)) {
    return res.status(400).json({ error: `scope must be one of ${calendarWrite.SCOPES.join(', ')}` });
  }
  const { seriesId } = calendarEvents.eventDetail(uKey, calendarId, req.params.uid) || {};
  const result = await calendarWrite.deleteEventFor(uKey, calendarId, req.params.uid, {
    scope,
    occurrenceStart: req.query.start ? Number(req.query.start) : null,
    ...writeDeps(req),
  });
  // Only when the whole event went. Deleting ONE occurrence, or capping a
  // series, leaves the rest of it on the calendar still wanting its colour.
  if (scope === 'all') for (const uid of [req.params.uid, seriesId]) if (uid) calendarStore.forgetEventColorFor(uKey, calendarId, uid);
  await afterCalendarWrite(uKey, calendarId);
  res.json(result);
}));

/**
 * Snoozes one reminder, from the notification's own Snooze button.
 *
 * Reached from the service worker with no page open, which is why it takes the
 * occurrence by value rather than by any id the page would have had to look up.
 * Deliberately not subject to the staleness guards the runner applies: the user
 * asked for this one, at this time, explicitly.
 */
app.post('/api/calendar/snooze', wrap(async (req, res) => {
  const { calendarId, uid, start, minutes } = req.body || {};
  if (!calendarId || !uid || !Number.isFinite(Number(start))) {
    return res.status(400).json({ error: 'calendarId, uid and start are required' });
  }
  const found = calendarStore.resolveCalendar(calendarStore.assertId(String(calendarId)));
  if (!found) return res.status(404).json({ error: 'No such calendar' });
  res.json(calendarReminders.snooze(currentUser().viewerKey, {
    calendarId: found.calendar.id, uid: String(uid), start: Number(start),
    minutes: Number(minutes) || 5,
  }));
}));

// ---------- app passwords and published collections (the DAV server) ----------

app.get('/api/app-passwords', (req, res) => res.json({
  passwords: appPasswords.list(),
  scopes: appPasswords.SCOPES,
  // What a password can be limited TO, so the UI can offer the choice and name
  // the collections a existing one already covers.
  publications: davPublish.listFor(currentUser().viewerKey)
    .map((p) => ({ id: p.id, label: p.label, kind: p.kind })),
}));

/**
 * Creates one and returns the secret.
 *
 * The ONLY time it exists in readable form — it is scrypt-hashed on the way in
 * and there is deliberately no route that can produce it again. The UI has to
 * show it once and say so.
 */
app.post('/api/app-passwords', wrap(async (req, res) => {
  const { label, scopes, pubIds } = req.body || {};
  res.json(appPasswords.create({ label, scopes, pubIds }));
}));

app.delete('/api/app-passwords/:id', (req, res) => {
  appPasswords.remove(String(req.params.id));
  res.json({ passwords: appPasswords.list() });
});

app.get('/api/dav/published', (req, res) => {
  const uKey = currentUser().viewerKey;
  res.json({
    published: davPublish.listFor(uKey).map((p) => ({ ...p, writable: davPublish.isWritable(uKey, p) })),
    publishable: davPublish.publishable(),
    // The URL a subscriber types in. Built from the request rather than stored,
    // so it is right behind a reverse proxy and right on a LAN, and correct
    // again the day the instance moves.
    baseUrl: `${oauth.publicBaseFrom(req)}/dav/`,
    userKey: uKey,
    hasPassword: appPasswords.hasAnyFor(uKey),
  });
});

app.post('/api/dav/published', wrap(async (req, res) => {
  res.json(davPublish.upsert(req.body || {}));
}));

app.put('/api/dav/published/:id', wrap(async (req, res) => {
  res.json(davPublish.upsert(req.body || {}, req.params.id));
}));

app.delete('/api/dav/published/:id', (req, res) => {
  davPublish.remove(req.params.id);
  res.json({ ok: true });
});

// ---------- subject rules (Settings > Subject) ----------
//
// Rewrites the subject SHOWN in a list and in a push notification, per person
// and per account. server/subjectRules.js owns the engine, why this is
// display-only, and the regex-safety reasoning behind the save-time refusal
// below; shortenSubjects() (above, with the list routes) is where the read
// path uses it.
app.get('/api/subject-rules', (req, res) => res.json(store.getSubjectRules()));
app.put('/api/subject-rules', (req, res) => {
  const list = req.body || [];
  // All-or-nothing on purpose: the rules CHAIN, so half a chain isn't a
  // smaller version of the same thing, it's a different rewrite. Better to
  // refuse the save and name the rule than to store something that reads
  // wrong.
  const check = subjectRules.validateAll(list);
  if (!check.ok) return res.status(400).json({ error: check.error, index: check.index });
  res.json(store.saveSubjectRules(list));
});
// The Test panel in Settings. Takes the rules from the REQUEST rather than from
// disk, which is the whole point of it: you test the regex you are in the
// middle of writing, not the one you last saved.
app.post('/api/subject-rules/test', (req, res) => {
  const { subject = '', accountId = null, rules = null } = req.body || {};
  const list = Array.isArray(rules) ? rules : store.getSubjectRules();
  res.json(subjectRules.explain(subject, list, accountId));
});

/* ---------- export (server/export.js) ----------
 *
 * Two different shapes, because the two kinds of data are nothing alike: the
 * settings are a handful of small JSON files and fit in one zip; the mail is
 * unbounded and is streamed as mbox, one folder at a time.
 */

/** The address book as one vCard file. Rows sharing a name become one card
 *  with several addresses, which is what a vCard is for and what every other
 *  address book expects to import. */
function vcardFor(contacts) {
  const byName = new Map();
  for (const c of contacts) {
    const key = String(c.name || c.email || '').trim().toLowerCase();
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, { name: c.name || '', emails: [] });
    if (c.email) byName.get(key).emails.push({ email: c.email });
  }
  return [...byName.values()].map((p) => vcard.serializeCard(vcard.newCard(p))).join('');
}

/** Everything except the mail: settings, identities, filters, subject rules,
 *  saved searches, templates, contacts (JSON and vCard), contact groups,
 *  local calendars.
 *  Mail ACCOUNTS are deliberately excluded — see export.js#settingsArchive. */
app.get('/api/export/settings', wrap(async (req, res) => {
  const viewerKey = currentUser().viewerKey;
  const contacts = store.getContacts();
  const calendars = {};
  for (const cal of calendarStore.listCalendarsFor(viewerKey)) {
    if (cal.sourceKind !== 'local') continue; // the rest live on somebody else's server and are re-syncable
    try {
      const events = calendarStore.listLocalEvents(viewerKey, cal.id);
      // One .ics per event, under a directory per calendar. Concatenating them
      // into a single VCALENDAR would need the components unwrapped and
      // re-wrapped, and every one of these files is already a complete,
      // importable calendar on its own — which is also how they are stored.
      for (const e of events) calendars[`${cal.id}/${e.file}`] = e.ical;
    } catch (e) { log.debug(`Export: could not read calendar ${cal.id}: ${e.message}`); }
  }
  const files = exportLib.settingsArchive({
    settings: store.getSettings(),
    identities: store.getIdentities(),
    filters: store.getFilters(),
    subjectRules: store.getSubjectRules(),
    savedSearches: store.getSavedSearches(),
    templates: store.getTemplates(),
    contacts,
    contactGroups: store.getContactGroups(),
    // A contact ROW is one name + one address (server/contacts.js); a vCard
    // holds all of a person's addresses, so the rows are regrouped by name on
    // the way out rather than emitting one card per address.
    contactsVcf: contacts.length ? vcardFor(contacts) : '',
    calendars,
  });
  const buf = zipSync(files);
  const name = exportLib.exportFilename(['hmelj', 'settings', new Date().toISOString().slice(0, 10)], 'zip');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', contentDisposition('attachment', name));
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(buf);
}));

/**
 * One folder as mbox, streamed.
 *
 * Streamed rather than assembled: a folder can be gigabytes, and buffering it
 * would mean the export succeeds on small mailboxes and takes the server down
 * on the ones that actually needed exporting. Written straight to the response
 * a message at a time, so memory use is one message regardless of folder size.
 *
 * No Content-Length for the same reason — the size is not known until the last
 * message has been fetched, and finding out would mean doing the whole job
 * twice. The browser shows an indeterminate download; that is the honest state.
 *
 * A message that cannot be fetched is SKIPPED and counted, never fatal: one
 * unreadable message must not cost somebody the other twenty thousand. The
 * count then goes in a line at the end of the file, where a person can see it.
 */
app.get('/api/export/mail', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.query.folder || 'INBOX');
  const acc = accounts.currentAccount();
  const since = req.query.since ? Date.parse(req.query.since) : null;
  const name = exportLib.exportFilename([acc.label, folder], 'mbox');
  res.setHeader('Content-Type', 'application/mbox');
  res.setHeader('Content-Disposition', contentDisposition('attachment', name));
  res.setHeader('Cache-Control', 'no-store');

  const PAGE = 100;
  let page = 1, written = 0, skipped = 0;
  for (;;) {
    const batch = await imap.listMessages(folder, { page, pageSize: PAGE });
    const list = batch?.messages || [];
    if (!list.length) break;
    for (const m of list) {
      // Cancelled in the browser: `drain` never comes then, and the rest of the
      // mailbox would be read for nobody.
      if (res.destroyed) return;
      if (since && m.date && new Date(m.date).getTime() < since) continue;
      try {
        const { source } = await imap.getMessageSource(folder, m.uid);
        // Backpressure: without awaiting drain, a fast mailbox and a slow
        // connection buffer the whole folder in memory anyway, which is the one
        // thing streaming was for.
        if (!res.write(exportLib.mboxEntry(source, { from: m.from?.address, date: m.date }))) {
          await new Promise((r) => {
            const go = () => { res.off('drain', go); res.off('close', go); r(); };
            res.on('drain', go); res.on('close', go);
          });
        }
        written++;
      } catch (e) {
        skipped++;
        log.warn(`Export: skipping ${folder}/${m.uid}: ${e.message}`);
      }
    }
    if (list.length < PAGE) break;
    page++;
  }
  // Only when something is missing: mbox knows no comments, a reader counts these
  // lines to the last message — and a complete export must not alter one.
  res.end(skipped ? `\n# Hmelj export: ${written} message(s) from ${folder}, ${skipped} skipped (unreadable)\n` : '');
  log.info(`Exported ${written} message(s) from ${acc.label}/${folder}${skipped ? ` (${skipped} skipped)` : ''}`);
}));

// ---------- templates ----------
// Whole-list read and write, like identities and saved searches: a handful of
// them, edited together in one pane, and a PUT of the array is the only write
// that cannot leave two of them disagreeing about their order.
app.get('/api/templates', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(store.getTemplates());
});
app.put('/api/templates', (req, res) => res.json(store.saveTemplates(req.body)));

// ---------- saved searches ----------
//
// Stored and returned as a whole list, like identities and filters: there are a
// handful of them, the settings pane edits them together, and a PUT of the
// whole array is the only write that cannot leave two of them disagreeing about
// their order.
app.get('/api/saved-searches', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(store.getSavedSearches());
});
// The list is normalised by the store rather than here — see store.js's
// normalizeSavedSearches for what it repairs and what it drops.
app.put('/api/saved-searches', (req, res) => res.json(store.saveSavedSearches(req.body)));

// ---------- contact groups ----------
//
// Whole-list read and write, like saved searches above: a handful of them,
// edited together on one pane, and a PUT of the array is the only write that
// cannot leave two of them disagreeing about their order. The list is shaped by
// server/contactGroups.js#normalizeContactGroups on the way in — including the
// duplicate-name disambiguation the send path depends on — so the client must
// adopt the response rather than the list it sent.
app.get('/api/contact-groups', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(store.getContactGroups());
});
app.put('/api/contact-groups', (req, res) => res.json(store.saveContactGroups(req.body)));

/* ---------- senders the display-name check leaves alone ----------
 *
 * See store.getTrustedSenders for what this is and why it keys on the address
 * alone. Three tiny routes rather than a PUT of the whole list: every caller
 * adds or removes exactly one address (from the warning banner, from the
 * address chip's menu, or from the ✕ in Settings), and a whole-list write from
 * two open tabs would have one silently undo the other.
 */
app.get('/api/trusted-senders', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ senders: store.getTrustedSenders() });
});

app.post('/api/trusted-senders', (req, res) => {
  const address = String(req.body?.address || '').trim().toLowerCase();
  if (!address.includes('@')) return res.status(400).json({ error: 'That is not an e-mail address' });
  res.json({ senders: store.saveTrustedSenders([...store.getTrustedSenders(), address]) });
});

app.delete('/api/trusted-senders/:address', (req, res) => {
  const address = decodeURIComponent(req.params.address).trim().toLowerCase();
  res.json({ senders: store.saveTrustedSenders(store.getTrustedSenders().filter((a) => a !== address)) });
});

// ---------- filters ----------
app.get('/api/filters', (req, res) => res.json(store.getFilters()));
app.put('/api/filters', wrap(async (req, res) => res.json(store.saveFilters(req.body || []))));
app.post('/api/filters/run', wrap(async (req, res) => {
  const { folder = 'INBOX', filterIds, all = false } = req.body || {};
  // Anything but a list must not turn into "all of them": somebody who unticked
  // filters would have them run after all.
  if (filterIds != null && !(Array.isArray(filterIds) && filterIds.every((id) => typeof id === 'string'))) {
    return res.status(400).json({ error: 'filterIds must be a list' });
  }
  // Not the newest 200 but every message there: a task of its own.
  if (all) return res.status(202).json(bulkJobs.startFilters({ folder: String(folder), filterIds: filterIds ?? null }));
  const result = await runFilters(folder, { only: filterIds ?? null });
  // Same cache maintenance the interactive move route does, for the same
  // reason: filters.js moves messages on the mail server but owns no cache, so
  // without this the source folder keeps a row for a message that has left it
  // — and the unified list shows that message twice until the next full sync.
  if (config.cacheEnabled && (result.departed?.length || result.targets?.length)) {
    const uKey = currentUser().userKey;
    const acctId = currentUser().accountId;
    if (result.departed?.length) {
      sync.noteLocalWrite(uKey, acctId, folder);
      cache.adjustFolderCounts(uKey, acctId, folder, cache.removeMessages(uKey, acctId, folder, result.departed));
      cache.labelsStale(acctId); // which message went where is not said
    }
    // Destinations don't self-heal until their own next poll, which is what
    // made a moved message look like it had simply disappeared for a couple of
    // minutes after running filters by hand.
    for (const target of result.targets || []) {
      sync.noteLocalWrite(uKey, acctId, target);
      try { await sync.syncFolderNow(uKey, accounts.currentAccount(), target); }
      catch (e) { log.warn(`Could not sync destination folder "${target}" after a filter run:`, e.message); }
    }
  }
  res.json(result);
}));

// ---------- folders for the Archive, suggested from who writes here ----------
app.get('/api/archive-suggestions', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  res.set('Cache-Control', 'no-store');
  if (!config.cacheEnabled) return res.json({ archive: null, groups: [], people: 0 });
  res.json(archiveSuggestions.suggestions(currentUser().userKey, acc, {
    filters: store.getFilters(), ownAddresses: [acc.email, ...store.getIdentities().map((i) => i.email)],
  }));
}));

/** Makes the chosen folders (where they are missing) and a filter for each. With
 *  `sort` the new filters then go through what lies in the Archive already. */
app.post('/api/archive-suggestions', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const archive = acc.archiveFolder;
  if (!archive || archive.toUpperCase() === 'INBOX') return res.status(400).json({ error: 'This account has no Archive folder' });
  const folders = config.cacheEnabled ? cache.getFolders(currentUser().userKey, acc.id) : await imap.listFolders();
  const delimiter = folders.find((f) => f.delimiter)?.delimiter || '/';
  const choices = archiveSuggestions.readChoices(req.body?.items, { archive, delimiter, folders });
  const there = new Set(folders.map((f) => f.path));
  const made = [];
  const failed = [];
  const fresh = [];
  for (const c of choices) {
    try {
      if (!there.has(c.folder)) {
        await assertNewFolderPath(c.folder);
        await imap.createFolder(c.folder);
        there.add(c.folder);
        made.push(c.folder);
      }
      fresh.push(archiveSuggestions.filterOf(c, { id: crypto.randomUUID(), accountId: acc.id }));
    } catch (e) {
      // One folder the server will not have must not cost the others.
      log.warn(`Could not create the suggested folder "${c.folder}":`, e.message);
      failed.push({ name: c.name, error: e.message });
    }
  }
  if (made.length) await refreshFolderCache();
  // Read now, not before the folders were made: that can take a while, and a filter
  // saved meanwhile must not be lost.
  const filters = fresh.length ? store.saveFilters([...store.getFilters(), ...fresh]) : store.getFilters();
  let job = null;
  if (req.body?.sort && fresh.length) {
    try { job = bulkJobs.startFilters({ folder: archive, filterIds: fresh.map((f) => f.id) }); } catch (e) { failed.push({ name: '', error: e.message }); }
  }
  if (made.length) events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json({ filters, made, added: fresh.length, failed, job });
}));

// ---------- notification scheduler: holiday calendar ----------
// Built-in calendar of the chosen region (server/holidays.js) merged with this login's own per-date
// work-free overrides for those AND their own custom holidays (recurring every year,
// month/day only — see holidays.js#resolveHolidaysForYear and store.js's
// getCustomHolidays/getHolidayOverrides). See server/schedule.js for how a schedule's
// skipHolidays option consumes the result.
app.get('/api/holidays', (req, res) => {
  const year = +(req.query.year) || new Date().getFullYear();
  const overrides = store.getHolidayOverrides();
  const list = holidays.resolveHolidaysForYear(year, store.getCustomHolidays(), store.getHolidayRegion()).map((h) => ({
    ...h,
    // A custom entry's own workFree field is authoritative — no separate override layer
    // for those (see holidays.js's doc comment on resolveHolidaysForYear).
    workFree: h.custom ? h.workFreeDefault : (overrides[h.date] ?? h.workFreeDefault),
  }));
  res.json(list);
});
// The map is complete for ONE year, the one Settings has on screen, and for the
// calendar in use; what was chosen for other years, or for a day only another
// country's calendar has, stays.
app.patch('/api/holidays', (req, res) => {
  const year = String(+req.query.year || '');
  const region = store.pinHolidayRegion();
  const shown = new Set(year ? holidays.getHolidaysForYear(+year, region).map((h) => h.date) : []);
  const others = year ? Object.entries(store.getHolidayOverrides()).filter(([date]) => !shown.has(date)) : [];
  res.json(store.saveHolidayOverrides({ ...Object.fromEntries(others), ...(req.body || {}) }));
});

// Whose holidays: {country: 'DE'|'SI'|'none', state}. `states` is what there is to
// choose from in Germany, in the order of the names.
app.get('/api/holidays/region', (_req, res) => res.json({
  ...store.getHolidayRegion(),
  states: Object.entries(holidays.GERMAN_STATES).map(([code, name]) => ({ code, name })),
}));
app.put('/api/holidays/region', (req, res) => {
  const region = holidays.normalizeRegion(req.body);
  if (!region) return res.status(400).json({ error: 'Unknown country or state' });
  res.json(store.saveHolidayRegion(region));
});

// Custom (user-added, not tied to a country) holidays — {month, day, name, workFree},
// no year: recurs every year automatically, same as the built-in entries.
app.post('/api/holidays/custom', (req, res) => {
  const { month, day, name, workFree } = req.body || {};
  const m = +month, d = +day;
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= new Date(2024, m, 0).getDate()) || !String(name || '').trim()) {
    return res.status(400).json({ error: 'A valid month, day and name are required' });
  }
  const list = store.getCustomHolidays();
  list.push({ id: crypto.randomUUID(), month: m, day: d, name: String(name).trim(), workFree: workFree !== false });
  res.json(store.saveCustomHolidays(list));
});
// Only workFree is ever patched today (the Scheduler UI's per-holiday checkbox — a
// custom entry's own field, not the separate holiday-overrides map the built-in
// entries use, see holidays.js#resolveHolidaysForYear), but takes a generic
// patch object for the same reason server/accounts.js's updateAccountFields does.
app.patch('/api/holidays/custom/:id', (req, res) => {
  const list = store.getCustomHolidays();
  const h = list.find((x) => x.id === req.params.id);
  if (!h) return res.status(404).json({ error: 'Not found' });
  const allowed = ['month', 'day', 'name', 'workFree'];
  for (const k of allowed) if (k in (req.body || {})) h[k] = req.body[k];
  res.json(store.saveCustomHolidays(list));
});
app.delete('/api/holidays/custom/:id', (req, res) => {
  const list = store.getCustomHolidays().filter((h) => h.id !== req.params.id);
  res.json(store.saveCustomHolidays(list));
});

// ---------- folders ----------
// Cached the same way as messages: the background poller already fetches
// the full folder list (with total/unseen counts) every cycle to decide
// what's in sync scope, so reuse that instead of every folder-list open
// (sidebar render, unread-count refresh timers, account switches — all
// fairly frequent) paying for its own live IMAP LIST+STATUS call. That
// repeated live cost, especially competing with the sync poller for the
// same shared connection, was what made a heavily-loaded account feel slow
// to even open, separately from the message-list slowness fixed earlier.
app.get('/api/folders', wrap(async (req, res) => {
  // See /api/unified/:box's own comment on why this is needed — same class of
  // browser-side staleness risk, this endpoint's counts change just as often.
  res.set('Cache-Control', 'no-store');
  // `?live=1` bypasses the cache and asks the IMAP server directly — used by
  // the Settings › Folders picker's refresh button so a folder just exposed
  // over IMAP (e.g. Gmail's "Show in IMAP" for Sent/Drafts/Trash) shows up
  // immediately instead of waiting for the next background sync tick.
  const live = req.query.live === '1';
  const acc = accounts.currentAccount();
  const decorate = folderView(acc);
  if (config.cacheEnabled && !live) {
    const uKey = currentUser().userKey;
    if (cache.hasSyncedBefore(uKey, acc.id, 'INBOX')) {
      return res.json(decorate(cache.getFolders(uKey, acc.id)));
    }
  }
  const folders = await imap.listFolders();
  if (config.cacheEnabled) cache.upsertFolders(currentUser().userKey, acc.id, folders);
  res.json(decorate(folders));
}));

/** The folders of an account as whoever is asking gets to see them. */
function folderView(acc) {
  // A grantee's own additional hidden folders (server/accountOverrides.js)
  // never touch the owner's cached `hidden` flag (that stays whatever the
  // owner's own hiddenFolders says — see cache.js#setFoldersHidden) — they're
  // unioned in here, per response, for whoever's actually asking. `userKey`
  // !== `viewerKey` means requireAuth swapped us into the owner's namespace
  // for this request, i.e. we're not the owner.
  const isOwner = currentUser().userKey === currentUser().viewerKey;
  const myHiddenSet = new Set(isOwner ? [] : (accountOverrides.getOverride(currentUser().viewerKey, acc.id)?.hiddenFolders || []));
  // Folders the scheduler has quiet right now don't feed the badge either,
  // unless this viewer's "Show muted" toggle is on — GET /api/unread applies
  // exactly the same rule (server/unread.js#muteContextFor), and countsUnread
  // exists precisely so the client's optimistic ±1 never disagrees with it.
  const viewerKey = currentUser().viewerKey;
  const muteCtx = (!store.getSettingsFor(viewerKey).showMuted && schedule.hasAnySchedule(acc))
    ? {
      now: new Date(),
      workFreeDateSet: schedule.workFreeDateSetFor(
        new Date().getFullYear(),
        store.getHolidayOverridesFor(viewerKey),
        store.getCustomHolidaysFor(viewerKey),
        store.getHolidayRegionFor(viewerKey),
      ),
    }
    : null;
  // Hmelj's own machinery rather than a mailbox the reader keeps: the Snoozed
  // folder exists so a snoozed message really leaves the Inbox everywhere —
  // on the phone, in Outlook, in the provider's own webmail — but inside Hmelj
  // the 🕰️ Snoozed view is the better face of the same thing, because it also
  // says WHEN each message comes back. Showing both is two entries for one
  // idea, and the worse one is the folder.
  //
  // Deliberately NOT the `hidden` flag: that is the reader's own choice, saved
  // in the account, and a folder they never chose to hide should not start
  // appearing in their hidden list. This is a property of what the folder IS.
  const systemFolders = new Set([acc.snoozeFolder].filter(Boolean));
  // Gmail's All Mail, once it is known which of its messages are in the Archive.
  // Not where All Mail itself is the Archive: then everything is in it.
  const known = config.cacheEnabled ? cache.labelledFolder(acc.id)?.path : null;
  const labelled = known && refileFolderFor(acc, 'archive', currentUser().userKey) !== known ? known : null;
  return (list, copied = scope.deviceCopyScope(list, acc)) => list.map((f) => {
    const hidden = f.hidden || myHiddenSet.has(f.path);
    const system = systemFolders.has(f.path);
    return {
      ...f,
      hiddenByOwner: f.hidden,
      hiddenByMe: myHiddenSet.has(f.path),
      hidden,
      system,
      ...(f.path === labelled ? { archiveKnown: true } : {}),
      // Whether a device that keeps the whole account keeps this folder, and as
      // what (server/scope.js#deviceCopyScope).
      deviceCopy: copied.get(f.path) || null,
      // Does this folder's unread feed the account/All-inboxes badge? Decided
      // here, by the same predicate GET /api/unread sums over, so the client
      // can do optimistic ±1 badge math without keeping its own copy of the
      // rule — which is exactly how the badge and the unified list ended up
      // disagreeing about Drafts and Gmail labels (see server/scope.js).
      countsUnread: scope.isUnreadScope({ ...f, hidden }, acc)
        && !(muteCtx && schedule.isFolderMutedNow(acc, f.path, muteCtx)),
    };
  });
}
// The one authoritative unread number — per account and summed across all of
// them ("All inboxes"). Everything that displays a count now reads this
// instead of re-deriving its own: the sidebar, the tab title, the PWA app
// badge (navigator.setAppBadge) and the Android launcher badge. See
// server/unread.js for the four separate bugs the old client-side sum had,
// and server/scope.js for which folders count.
//
// Deliberately not account-scoped (no ?account=) — it always answers for
// every account this login can see, which is the whole point: the old code
// could only ever refresh the account you happened to be looking at.
app.get('/api/unread', wrap(async (req, res) => {
  // See /api/unified/:box's own comment on why this is needed — polled every couple
  // seconds by the client specifically because it changes constantly.
  res.set('Cache-Control', 'no-store');
  const viewerKey = currentUser().viewerKey || currentUser().userKey;
  res.json({
    ...unread.unreadForCurrentUser(),
    // The sidebar's 🔎 rows, counted from the same cache read the folder badges
    // come from — see unread.js#savedSearchUnreadFor for why a badge may never
    // reach past it. Additive: an older client ignores the key. Deliberately
    // NOT on the SSE payload or the push badge, which carry one number for a
    // launcher icon and have no sidebar to paint.
    savedSearches: unread.savedSearchUnreadFor(viewerKey, accounts.listAccounts()),
    at: new Date().toISOString(),
  });
}));
/**
 * Re-reads the folder tree from the server and writes it over the cached one.
 *
 * GET /api/folders answers from `cache.getFolders()` for any account that has
 * synced before, so a folder that only exists on the server is invisible until
 * the next background poll refreshes that table — which is how a freshly
 * created folder (including the Snoozed one, made on first use) could be real,
 * hold mail, and still not appear in the sidebar.
 *
 * A full re-list rather than inserting one row: `listFolders()` is what decides
 * a folder's parent, delimiter, special-use role and server counts, and
 * `upsertFolders()` also PRUNES paths the server no longer reports — which is
 * what makes this correct for a rename, where the old path has to disappear and
 * every path beneath it changes. Same two calls GET /api/folders?live=1 makes.
 *
 * Only ever called from a deliberate, rare folder mutation, so the extra
 * round-trip costs nothing that matters.
 */
async function refreshFolderCache({ renamed = [] } = {}) {
  if (!config.cacheEnabled) return;
  const uKey = currentUser().userKey;
  const acctId = currentUserAccountId();
  try {
    const before = new Set(cache.getFolders(uKey, acctId).map((f) => f.path).filter((p) => !renamed.includes(p)));
    const folders = await imap.listFolders();
    cache.upsertFolders(uKey, acctId, folders);
    // Into the search index right away, not only after the next sync.
    if (before.size) mailIndex.soon(acctId, folders.map((f) => f.path).filter((p) => !before.has(p)));
  } catch (e) {
    // The mutation itself already succeeded; a stale sidebar until the next
    // poll is worth far less than turning a completed create into an error.
    log.debug(`Could not refresh the folder cache for account ${acctId}: ${e.message}`);
  }
}

/** Refuses a folder path nothing sensible can be made of, or one that is taken,
 *  before the mail server gets to: its own answer to either is a bare "Command
 *  failed", or a success with no folder to show for it. */
async function assertNewFolderPath(path) {
  const folders = config.cacheEnabled ? cache.getFolders(currentUser().userKey, currentUserAccountId()) : await imap.listFolders();
  const d = folders.find((f) => f.delimiter)?.delimiter || '/';
  if (typeof path !== 'string' || path.split(d).some((part) => !part.trim())) {
    throw Object.assign(new Error('That is not a valid folder name'), { status: 400 });
  }
  // To an IMAP server these two stand for "any folder" when it lists them, so the
  // folder is made and then missing from every list. The other protocols go by id.
  if ((accounts.currentAccount()?.type || 'imap') === 'imap' && /[*%]/.test(path)) {
    throw Object.assign(new Error('A folder name cannot contain * or %'), { status: 400 });
  }
  if (folders.some((f) => f.path === path)) {
    throw Object.assign(new Error('There already is a folder with that name there'), { status: 409 });
  }
  return { folders, delimiter: d };
}

app.post('/api/folders', wrap(async (req, res) => {
  await assertNewFolderPath(req.body.path);
  const result = await imap.createFolder(req.body.path);
  await refreshFolderCache(); // or it stays invisible in the sidebar until the next poll
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json(result);
}));
// ?subfolders=1 takes the folders below it along (public/js/folderDialogs.js asks).
app.delete('/api/folders/:path', wrap(async (req, res) => {
  const path = decodeURIComponent(req.params.path);
  const uKey = currentUser().userKey, acctId = currentUserAccountId();
  const folders = config.cacheEnabled ? cache.getFolders(uKey, acctId) : await imap.listFolders();
  const { requests, gone } = planFolderDelete(accounts.currentAccount(), folders, path, { subfolders: req.query.subfolders === '1' });
  let result = {}, account = {};
  // Otherwise a deleted folder lingers in the sidebar/settings as a ghost entry
  // (and its cached messages with it) until the next background sync.
  const forget = (p) => {
    if (config.cacheEnabled) cache.removeFolder(uKey, acctId, p);
    Object.assign(account, forgetFolder(acctId, p));
  };
  try {
    for (const p of requests) {
      try { result = await imap.deleteFolder(p); }
      // A level that only existed for its subfolders can vanish with the last of them.
      catch (e) { if (requests.length < 2 || e.serverResponseCode !== 'NONEXISTENT') throw e; }
      // One at a time: if the next is refused, the list still shows what is left.
      if (requests.length > 1) forget(p);
    }
    gone.forEach(forget);
  } finally {
    if (config.cacheEnabled) mailIndex.labelsChanged(acctId);
    events.broadcastForAccount(uKey, acctId);
  }
  res.json({ ...result, account });
}));
// Deletes the folders inside this one, not the folder itself nor what lies directly in
// it. Unless told `keepMail: false`, their messages are moved into it first.
app.post('/api/folders/:path/delete-subfolders', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  if (!accounts.isOwnAccount(currentUser().viewerKey, acc.id)) return res.status(403).json({ error: 'Only the owner of this account can delete its folders' });
  const folders = config.cacheEnabled ? cache.getFolders(currentUser().userKey, acc.id) : await imap.listFolders();
  res.status(202).json(bulkJobs.startSubfolderDelete({
    folder: decodeURIComponent(req.params.path), folders, wanted: req.body?.folders, keepMail: req.body?.keepMail !== false,
  }));
}));
app.get('/api/folders/:path/status', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await imap.folderStatus(decodeURIComponent(req.params.path)));
}));
app.post('/api/folders/:path/rename', wrap(async (req, res) => {
  const path = decodeURIComponent(req.params.path);
  const { folders, delimiter } = await assertNewFolderPath(req.body.newPath);
  const result = await imap.renameFolder(path, req.body.newPath);
  // Mutes, hidden folders, filter targets and snoozes name folders by path.
  const account = followRename(currentUserAccountId(), path, req.body.newPath, delimiter);
  // The messages cached under the OLD path are keyed by it, so the rename
  // orphans them: refreshFolderCache() prunes the folder row, which would
  // otherwise leave rows nothing can ever reach or clean up. Dropping them
  // first means the renamed folder simply re-syncs, which it has to do anyway.
  // The same goes for every folder below it.
  const moves = [path, ...folders.map((f) => f.path).filter((p) => p.startsWith(path + delimiter))]
    .map((from) => ({ from, to: req.body.newPath + from.slice(path.length) }));
  if (config.cacheEnabled) cache.renameFolders(currentUser().userKey, currentUserAccountId(), moves);
  await refreshFolderCache({ renamed: moves.map((m) => m.to) });
  if (config.cacheEnabled) mailIndex.labelsChanged(currentUserAccountId());
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json({ ...result, account });
}));
app.post('/api/folders/:path/empty', wrap(async (req, res) => {
  const path = decodeURIComponent(req.params.path);
  // The web app always asks for this: a full Trash takes minutes to expunge.
  if (req.body?.background) {
    return res.status(202).json(bulkJobs.startMail({ op: 'expunge' }, {
      resolve: { kind: 'all', folder: path }, params: { folder: path, whole: true },
    }));
  }
  const result = await imap.emptyFolder(path);
  // Otherwise the emptied messages and stale total/unseen counts linger in
  // the message list and folder badges until the next background sync tick.
  if (config.cacheEnabled) {
    const uKey = currentUser().userKey;
    const acctId = currentUserAccountId();
    sync.noteLocalWrite(uKey, acctId, path);
    cache.clearFolder(uKey, acctId, path); // zeroes this folder's counts itself — nothing left to count
  }
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json(result);
}));
/**
 * "Archive before…" — move everything in this folder older than a date into
 * the account's Archive folder. See server/archive.js for the sweep itself.
 *
 * `dryRun` answers only "how many", so the confirmation can name a number
 * before anything moves. It is a separate round trip rather than part of the
 * move on purpose: the count is the whole basis on which somebody says yes.
 */
app.post('/api/folders/:path/archive-before', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.path);
  const { before, dryRun = false, background = false } = req.body || {};
  if (!before) return res.status(400).json({ error: 'Pick a date' });

  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const target = refileFolderFor(acc, 'archive', uKey);
  if (!target) return res.status(400).json({ error: 'No Archive folder is set for this account' });
  // The backstop for the client's own guard: sweeping Sent or Trash into the
  // Archive is never what was meant, and this route must not be talked into it
  // just because a folder name was typed into the URL.
  if (!archive.isArchivableFolder(acc, folder, target) || archiveRules.isArchived(acc, folder)) {
    return res.status(400).json({ error: 'That folder cannot be archived from' });
  }

  let cutoff;
  try { cutoff = archive.startOfDay(before); } catch (e) { return res.status(400).json({ error: e.message }); }

  if (dryRun) return res.json({ count: await archive.countOlderThan(folder, cutoff), target });

  if (background) {
    return res.status(202).json(bulkJobs.startMail({ op: 'move', target }, {
      archive: true,
      resolve: { kind: 'older', folder, before: cutoff.toISOString() }, params: { folder, archive: true },
    }));
  }

  const acctId = currentUserAccountId();
  const { moved, targets } = await archive.sweepFolder({ uKey, acctId, folder, target, before: cutoff });
  // Once, at the end — not per batch. The destination has to be re-read for
  // the moved mail to appear there (moveAndMirror's own comment explains
  // why), but doing that fifty times during one sweep would cost more than
  // the sweep.
  for (const path of config.cacheEnabled ? targets : []) {
    try { await sync.syncFolderNow(uKey, acc, path); }
    catch (e) { log.warn(`Could not sync "${path}" after archiving:`, e.message); }
  }
  events.broadcastForAccount(uKey, acctId);
  res.json({ moved, target });
}));

app.post('/api/folders/:path/mark-read', wrap(async (req, res) => {
  const path = decodeURIComponent(req.params.path);
  // The web app always asks for this. `subfolders`: everything below it as well,
  // the same folders the list shows "with subfolders".
  if (req.body?.background) {
    const acc = accounts.currentAccount();
    const folders = await foldersFor(acc, currentUser().userKey, (fn) => fn());
    return res.status(202).json(bulkJobs.startRead({
      folder: path, folders, below: req.body.subfolders ? withSubfolders(path, folders, acc) : null,
    }));
  }
  const result = await imap.markAllRead(path);
  // Same reasoning as /empty above — without this the folder-list/account
  // unread badges and any already-cached rows for these uids stay stale
  // until the next background sync tick.
  if (config.cacheEnabled && result.uids?.length) {
    const uKey = currentUser().userKey;
    const acctId = currentUserAccountId();
    // Especially important here: this route zeroes the counter outright, so a
    // STATUS read a moment earlier landing on top of it would put the whole
    // "984 unread" back (see sync.js#noteLocalWrite).
    sync.noteLocalWrite(uKey, acctId, path);
    cache.applyFlags(uKey, acctId, path, result.uids, { add: ['\\Seen'] });
    // Zeroed outright rather than nudged by applyFlags' delta: markAllRead just
    // marked EVERY unseen message in the folder server-side, so the correct
    // count is 0. The delta only sees uids inside the cached window, which on a
    // big folder is a tiny slice — that mismatch is what left the badge stuck
    // at "984 unread" right after successfully marking 984 messages read.
    cache.clearFolderUnseen(uKey, acctId, path);
  }
  if (result.marked) events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json(result);
}));

// "Mark all as read" for a folder is per-folder above; these two cover the
// account-name and "All inboxes" right-click entries — every folder that
// would actually count toward that account's (or, for the second one, every
// active account's) unread badge. That's exactly scope.js#isUnreadScope, the
// same predicate GET /api/unread sums over, so "mark all as read" can never
// clear a different set of folders than the badge was counting (it used to
// re-derive its own version of that rule here).
//
// Folders run in parallel (Promise.allSettled), not one-at-a-time — imapflow's
// own per-connection mailbox lock (see withMailbox in imapClient.js) already
// safely queues concurrent commands against the one shared connection, so
// this is safe, and meaningfully faster (overlaps round-trip latency instead
// of paying it serially per folder). Independent per folder too: one folder
// erroring out (a slow/broken subfolder) no longer aborts every other folder
// in the same account the way a single unguarded `await` in a loop used to —
// failedFolders/accountFailed below is what lets the client know exactly
// what to revert to unread rather than silently under-counting `marked`.
async function markAccountRead(uKey, account) {
  let folders;
  try {
    folders = await imap.listFolders();
  } catch (e) {
    log.warn(`mark-read: could not list folders for ${account.label}:`, e.message);
    return { marked: 0, failedFolders: [], accountFailed: true };
  }
  const hidden = new Set(account.hiddenFolders || []);
  const inScope = folders.filter((f) => !hidden.has(f.path) && scope.isUnreadScope(f, account));
  const results = await Promise.allSettled(inScope.map((f) => imap.markAllRead(f.path)));
  let marked = 0;
  const failedFolders = [];
  results.forEach((r, i) => {
    const path = inScope[i].path;
    if (r.status === 'rejected') {
      failedFolders.push(path);
      log.warn(`mark-read failed for ${account.label}/${path}:`, r.reason?.message || r.reason);
      return;
    }
    marked += r.value.marked;
    if (config.cacheEnabled && r.value.uids?.length) {
      sync.noteLocalWrite(uKey, account.id, path);
      cache.applyFlags(uKey, account.id, path, r.value.uids, { add: ['\\Seen'] });
      cache.clearFolderUnseen(uKey, account.id, path); // same reasoning as the per-folder route above
    }
  });
  // Covers both callers below (account-level and "All inboxes" mark-read)
  // with one line — uses the uKey already threaded through as an explicit
  // param (always the account's OWNER key — see both callers below), rather
  // than reaching for ambient currentUser(). Reaches every grantee too, not
  // just the owner's own open tabs.
  if (marked) events.broadcastForAccount(uKey, account.id);
  return { marked, failedFolders, accountFailed: false };
}
app.post('/api/account/mark-read', wrap(async (req, res) => {
  const account = accounts.currentAccount();
  const { marked, failedFolders, accountFailed } = await markAccountRead(currentUser().userKey, account);
  res.json({
    marked,
    failedFolders: failedFolders.map((folder) => ({ accountId: account.id, folder })),
    failedAccounts: accountFailed ? [account.id] : [],
  });
}));
app.post('/api/unified/mark-read', wrap(async (req, res) => {
  const activeAccounts = accounts.listAccounts().filter((a) => !a.disabled);
  // Parallel across accounts too — each uses its own connection-pool entry
  // (keyed by userKey:accountId, see imapClient.js), so unlike the per-folder
  // case above this isn't even sharing a connection to queue behind.
  const results = await Promise.allSettled(activeAccounts.map((account) => {
    // A shared account must run under its OWNER's identity, not the
    // viewer's own — imapClient.js's connection pool and every cache.js
    // table key off userKey, and the viewer's own accounts.json has no such
    // account to even resolve credentials from (see accounts.js#getAccount).
    // Without this, "All inboxes" mark-read silently skipped every shared
    // account (caught by the try/catch below as a swallowed "not found").
    const runUser = account.shared ? { id: account.ownerId, username: account.ownerUsername } : { id: currentUser().userId, username: currentUser().username };
    const uKey = userKey(runUser.username);
    return runAsAccount(runUser, account.id, () => markAccountRead(uKey, account));
  }));
  let marked = 0;
  const failedFolders = [];
  const failedAccounts = [];
  results.forEach((r, i) => {
    const account = activeAccounts[i];
    if (r.status === 'rejected') {
      log.warn(`mark-read failed for account ${account.label}:`, r.reason?.message || r.reason);
      failedAccounts.push(account.id);
      return;
    }
    marked += r.value.marked;
    for (const folder of r.value.failedFolders) failedFolders.push({ accountId: account.id, folder });
    if (r.value.accountFailed) failedAccounts.push(account.id);
  });
  res.json({ marked, failedFolders, failedAccounts });
}));

// ---------- analytics (see server/analytics.js) ----------
// All of these are per-account and read the analytics index, which is built
// only by an explicit scan the user starts — never implicitly, since a first
// scan of a large mailbox is minutes of mail-server traffic.

/** Everything the page's overview needs: index totals, per-folder rows, space
 * by year, the bulk-mail subtotal — plus live folder counts straight from the
 * server (STATUS via listFolders, no scan required), so per-folder message
 * counts are correct and current even before anything has been indexed. */
app.get('/api/analytics/summary', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  let folders = [];
  try {
    folders = (await imap.listFolders()).map((f) => ({ path: f.path, name: f.name, specialUse: f.specialUse, total: f.total, unseen: f.unseen }));
  } catch (e) {
    log.warn(`analytics: could not list folders for ${acc.label}:`, e.message);
  }
  res.json({
    accountId: acc.id,
    label: acc.label,
    // Graph has no per-message size at all (see graphClient.js#scanMessages) —
    // the UI hides every size-derived panel for such an account rather than
    // charting zeros.
    sizesAvailable: acc.type !== 'graph',
    // Which folders a scan would walk, so the page can say "All Mail" out loud
    // on Gmail instead of leaving the scope a mystery.
    scanScope: analytics.scanScope(acc, folders).map((f) => f.path),
    liveFolders: folders,
    scan: analytics.scanProgress(acc.id),
    ...analytics.summary(uKey, acc.id),
  });
}));

app.post('/api/analytics/scan', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const full = !!req.body?.full;
  if (analytics.scanProgress(acc.id).running) return res.status(409).json({ error: 'A scan is already running for this account' });
  // Answers immediately and keeps scanning in the background — a first scan of
  // a 100k-message mailbox is minutes long, far past any browser or proxy
  // timeout. Progress comes from /api/analytics/scan-status.
  res.json({ started: true });
  // Bound synchronously, before any await, so it captures this request's user
  // (including requireAuth's shared-account ownership swap) while that context
  // is still current — the scan itself then runs long after the response.
  runWithAccount(acc.id, () => analytics.scanAccount(uKey, acc, { full }), { purpose: 'sync' })
    // Announced over SSE rather than in this response, because the scan
    // outlives the request by minutes — and outlives the page that started it,
    // which is exactly the case this has to work for.
    .then((r) => events.broadcastAnalytics(uKey, acc.id, { done: true, scanned: r?.scanned || 0, cancelled: !!r?.cancelled }))
    .catch((e) => {
      log.warn(`analytics scan failed for ${acc.label}:`, e.message);
      events.broadcastAnalytics(uKey, acc.id, { done: true, error: e.message });
    });
}));

app.get('/api/analytics/scan-status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(analytics.scanProgress(accounts.currentAccount().id));
});

app.post('/api/analytics/scan-cancel', (req, res) => {
  res.json({ cancelling: analytics.cancelScan(accounts.currentAccount().id) });
});

// `sort`/`dir` are validated against a per-table whitelist inside
// analytics.js (see SENDER_SORTS/MESSAGE_SORTS) — nothing from the query
// string reaches the ORDER BY.
app.get('/api/analytics/senders', (req, res) => {
  const acc = accounts.currentAccount();
  res.json(analytics.topSenders(currentUser().userKey, acc.id, {
    sort: req.query.sort, dir: req.query.dir,
    limit: Math.min(500, Number(req.query.limit) || 100),
    offset: Math.max(0, Number(req.query.offset) || 0),
  }));
});

app.get('/api/analytics/largest', (req, res) => {
  const acc = accounts.currentAccount();
  res.json(analytics.largest(currentUser().userKey, acc.id, {
    sort: req.query.sort, dir: req.query.dir,
    limit: Math.min(1000, Number(req.query.limit) || 200),
    offset: Math.max(0, Number(req.query.offset) || 0),
  }));
});

/** The "+must include / -must not include" search. POST because the filter is
 * a structured object, not because it changes anything. */
app.post('/api/analytics/query', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const { filter = {}, limit, offset, sort, dir } = req.body || {};
  res.json(analytics.query(currentUser().userKey, acc.id, { ...filter, timezone: viewerTimezone(req) }, {
    limit: Math.min(2000, Number(limit) || 500), offset: Number(offset) || 0, sort, dir,
  }));
}));

/**
 * Mass delete. Two-step by contract: call it with dryRun first, show the user
 * the count and size that came back, and only then call it for real. The
 * filter path re-resolves the match set server-side (see
 * analytics.js#deleteMatching) so what gets deleted is what the reviewed query
 * matches, not a list a stale page happened to be holding.
 */
app.post('/api/analytics/delete', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const { selection, dryRun, background } = req.body || {};
  // The same zone as the query above: one day off would delete other messages
  // than the ones reviewed.
  const filter = req.body?.filter && { ...req.body.filter, timezone: viewerTimezone(req) };
  // What was confirmed is resolved here, in the request; the deleting itself
  // goes on by itself (server/bulkJobs.js).
  if (background && !dryRun) return res.status(202).json(startAnalyticsJob('delete', acc, { filter, selection }));
  const result = await analytics.deleteMatching(uKey, acc, { filter, selection, dryRun: !!dryRun });
  if (!dryRun) events.broadcastForAccount(uKey, acc.id);
  res.json(result);
}));

/** A background job over whatever this filter or selection comes to. `senders`
 *  is what lets the Subscriptions page say whose mail is on its way out. */
function startAnalyticsJob(op, acc, req, extra = {}) {
  const plan = analytics.planDelete(currentUser().userKey, acc.id, { ...req, skipFolders: extra.skipFolders });
  const senders = (Array.isArray(req.filter?.fromAny) ? req.filter.fromAny : []).map((a) => String(a).toLowerCase());
  return bulkJobs.startMail({ op, target: extra.target, groups: plan.groups }, {
    archive: !!extra.target,
    senders, params: { ...(senders.length ? { senders: senders.length } : {}), ...(senders.length === 1 ? { name: senders[0] } : {}), ...(extra.target ? { archive: true } : {}) },
  });
}

/** Where "archive all their mail" takes it, and the folders it leaves alone. */
function archivePlaces(acc, uKey) {
  const target = refileFolderFor(acc, 'archive', uKey);
  if (!target) throw Object.assign(new Error('No Archive folder is set for this account'), { status: 400 });
  const folders = cache.getFolders(uKey, acc.id);
  const specials = folders
    .filter((f) => ['\\Trash', '\\Junk', '\\Sent', '\\Drafts', '\\All'].includes(f.specialUse) || scope.isInArchive(f, acc)).map((f) => f.path);
  // The Archive's subfolders too: what has been sorted there stays sorted.
  const skipFolders = [...new Set([target, ...scope.doneFolders(folders, acc, target).archive, acc.trashFolder, acc.junkFolder, acc.sentFolder, acc.draftsFolder, acc.snoozeFolder, ...specials].filter(Boolean))];
  return { target, skipFolders };
}

/** "Archive all their mail" for a set of senders: into the account's Archive
 *  folder, leaving alone what is not incoming mail or already thrown away. */
app.post('/api/analytics/archive', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const { selection, dryRun } = req.body || {};
  const filter = req.body?.filter && { ...req.body.filter, timezone: viewerTimezone(req) };
  const { target, skipFolders } = archivePlaces(acc, uKey);
  if (dryRun) {
    const { groups, ...plan } = analytics.planDelete(uKey, acc.id, { filter, selection, skipFolders });
    return res.json({ dryRun: true, target, ...plan });
  }
  res.status(202).json(startAnalyticsJob('move', acc, { filter, selection }, { target, skipFolders }));
}));

/**
 * Leave many newsletters at once. `dryRun` answers what that would come to —
 * how many Hmelj can leave by itself, how many need their website — for the one
 * confirmation; without it the job starts. See bulkJobs.js for what the
 * deleteMode values promise; with `archive` the mail is archived instead of deleted.
 */
app.post('/api/analytics/unsubscribe', wrap(async (req, res) => {
  const { addresses, deleteMode, dryRun } = req.body || {};
  const archive = req.body?.archive ? archivePlaces(accounts.currentAccount(), currentUser().userKey) : null;
  if (dryRun) {
    const { senders, kinds, messages } = await bulkJobs.planUnsubscribe(addresses, { archive });
    return res.json({ dryRun: true, senders: senders.length, kinds, messages });
  }
  res.status(202).json(await bulkJobs.startUnsubscribe({ addresses, deleteMode, archive }));
}));

/** How each bulk sender can be left, for the rows that do not know yet. Asked
 *  once the list is on screen, since it may have to read headers. */
app.post('/api/analytics/subscriptions/methods', wrap(async (req, res) => {
  const infos = await analytics.resolveUnsubscribe(currentUser().userKey, accounts.currentAccount().id);
  res.json({ methods: Object.fromEntries([...infos].map(([a, i]) => [a, i?.method || 'none'])) });
}));

// wrap()ped, unlike its older neighbours: a missing ?account= throws, and an
// unwrapped handler hands that to Express's default error page — HTML, with a
// stack trace and server file paths — instead of a JSON error the page can show.
app.get('/api/analytics/subscriptions', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const done = scope.doneFolders(cache.getFolders(uKey, acc.id), acc, refileFolderFor(acc, 'archive', uKey));
  res.json({
    ...analytics.subscriptions(uKey, acc.id, { unsubscribed: store.getUnsubscribes(), done }),
    // Whether archived mail can be told from mail in the Inbox (not on Gmail).
    archiveKnown: done.archive.length > 0,
    // Whether this account's scans can see List-Unsubscribe at all — Exchange
    // and Graph cannot, and an empty table would otherwise read as "you have
    // no subscriptions", which is not what is true.
    detectable: !['ews', 'graph'].includes(acc.type),
    archiveFolder: acc.archiveFolder || '',
    // Senders a running job of this person is still busy with.
    pending: bulkJobs.pendingSenders(currentUser().userId, acc.id),
  });
}));

// ---------- background jobs (server/jobs.js) ----------
// Everything here is the signed-in person's own list, whatever ?account= says:
// jobs are keyed by user id, and somebody else's id answers 404 like one that
// never existed. Progress arrives over /api/events ('job').

app.get('/api/jobs', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ jobs: jobs.list(currentUser().userId) });
});

/** One mass operation from the message list, on one account (?account=):
 *  { op: 'delete' | 'move' | 'flags', groups: [{ folder, uids }], target, add, remove }.
 *  A move with box: 'archive' archives, the target being the account's own as in
 *  the refile route below. `already`: how many of the selection were in there
 *  before, kept only to be shown with the result. */
app.post('/api/jobs', wrap(async (req, res) => {
  const { op, box } = req.body || {};
  if (!['delete', 'move', 'flags'].includes(op)) return res.status(400).json({ error: 'Unknown operation' });
  if (op === 'move' && box === 'archive') {
    const target = refileFolderFor(accounts.currentAccount(), 'archive', currentUser().userKey);
    if (!target) return res.status(400).json({ error: 'No Archive folder is set for this account' });
    return res.status(202).json(bulkJobs.startMail({ ...req.body, target }, {
      archive: true, params: { archive: true, ...(Number.isSafeInteger(req.body.already) && req.body.already > 0 ? { already: req.body.already } : {}) },
    }));
  }
  res.status(202).json(bulkJobs.startMail(req.body));
}));

/** The details: for an unsubscribe job, what became of each sender. */
app.get('/api/jobs/:id', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const job = jobs.find(currentUser().userId, req.params.id);
  res.json({
    ...jobs.publicView(job),
    ...(job.type === 'unsubscribe' ? { senders: jobs.items(job.id, 'sender').map(({ key, ...i }) => ({ address: key, ...i })) } : {}),
  });
}));
app.post('/api/jobs/:id/cancel', wrap(async (req, res) => res.json(jobs.cancel(currentUser().userId, req.params.id))));
app.post('/api/jobs/:id/retry', wrap(async (req, res) => res.json(jobs.retry(currentUser().userId, req.params.id))));

/** Puts back what a finished job moved — as a job of its own, since it is
 *  just as many messages. */
app.post('/api/jobs/:id/undo', wrap(async (req, res) => {
  const me = currentUser().userId;
  const job = jobs.find(me, req.params.id);
  if (['queued', 'running'].includes(job.status)) return res.status(409).json({ error: 'This task is still running' });
  const access = jobs.accessFor(me, job.accountId);
  const groups = job.state.undone ? [] : bulkJobs.undoGroups(job.id);
  if (!access || !groups.length) return res.status(400).json({ error: 'Nothing left to undo' });
  const started = runAsViewer(access.user, access.ownerKey, job.accountId, () => bulkJobs.startMail({ op: 'move', groups }, { params: { undo: true } }));
  jobs.patchState(job.id, { undone: true });
  res.status(202).json(started);
}));

/** The website of a sender that can only be left by hand was opened: written
 *  down like the reading pane's own link is, by address from OUR record. */
app.post('/api/jobs/:id/opened', wrap(async (req, res) => {
  const job = jobs.find(currentUser().userId, req.params.id);
  const item = jobs.items(job.id, 'sender').find((i) => i.key === req.body?.address);
  if (!item?.url) return res.status(404).json({ error: 'No such task' });
  const { key, ...rest } = item;
  jobs.putItem(job.id, 'sender', key, { ...rest, opened: Date.now() });
  res.json({ ok: true, ...rememberUnsubscribe(key, { method: 'open', target: item.url, url: item.url, source: 'header' }) });
}));

app.delete('/api/jobs', (req, res) => res.json({ removed: jobs.dismissFinished(currentUser().userId) }));
app.delete('/api/jobs/:id', wrap(async (req, res) => { jobs.dismiss(currentUser().userId, req.params.id); res.json({ ok: true }); }));

app.post('/api/analytics/clear', (req, res) => {
  analytics.clear(currentUser().userKey, accounts.currentAccount().id);
  res.json({ ok: true });
});

/* ---------- follow-up reminders (server/followUps.js) ----------
 * The viewer's own list: the person who pressed Send, not a shared mailbox's
 * owner — a reminder is personal. */
/* ---------- the Attachments page (cache.js#listAttachments) ----------
 * ?account=<id> reads that account (shared ones included, in the owner's
 * cache, the way every account-scoped route does); ?all=1 reads every enabled
 * account the user owns. Mail Hmelj has downloaded only — the page says so. */
app.get('/api/attachments', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const opts = { type: String(req.query.type || ''), q: String(req.query.q || ''), sort: String(req.query.sort || 'date'),
    page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 50 };
  if (req.query.all === '1') {
    const uKey = currentUser().viewerKey;
    const ids = accounts.listAccounts().filter((a) => !a.disabled && !a.shared).map((a) => a.id);
    return res.json(cache.listAttachments(uKey, ids, opts));
  }
  const acc = accounts.currentAccount();
  res.json(cache.listAttachments(currentUser().userKey, [acc.id], opts));
}));

/* ---------- out of office (server/outOfOffice.js) ----------
 * Per account, by ?account=. An Exchange account's setting lives on Exchange
 * (read back each time, since Outlook can change it); everyone else's in the
 * JSON file the sync loop reads. Only the owner of a mailbox may change it —
 * a shared mailbox's absence is its owner's to announce. */
app.get('/api/out-of-office', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const saved = outOfOffice.load(uKey, acc.id);
  // A JMAP server (Stalwart) answers from its own vacation response, subject
  // included; Exchange keeps no subject, so the saved one stands in for it.
  const live = acc.ews ? await ewsClient.getOof().catch(() => null)
    : acc.jmap ? await jmapClient.getOof().catch(() => null) : null;
  const rec = live ? { ...saved, ...live, subject: acc.jmap ? live.subject : saved.subject } : saved;
  res.json({ ...rec, repliedTo: undefined, skipped: undefined, replied: (saved.repliedTo || []).length,
    via: oooVia(acc), active: outOfOffice.isActive(rec),
    canEdit: currentUser().viewerKey === uKey });
}));
app.put('/api/out-of-office', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  if (currentUser().viewerKey !== uKey) return res.status(403).json({ error: 'Only the owner of this mailbox can change its out-of-office reply' });
  const rec = outOfOffice.clean(req.body);
  if (acc.ews) await ewsClient.setOof(rec);
  if (acc.jmap) await jmapClient.setOof(rec);
  const saved = outOfOffice.save(uKey, acc.id, rec);
  res.json({ ...saved, repliedTo: undefined, skipped: undefined, via: oooVia(acc), active: outOfOffice.isActive(saved) });
}));
/** Who sends this account's replies: Exchange, the JMAP mail server, or Hmelj. */
function oooVia(acc) {
  return acc.ews ? 'exchange' : acc.jmap ? 'server' : 'hmelj';
}

app.get('/api/follow-ups', (req, res) => res.json(followUps.listFor(currentUser().viewerKey)));
app.post('/api/follow-ups/:id/snooze', (req, res) => {
  try { res.json(followUps.snooze(currentUser().viewerKey, followUps.assertId(req.params.id), req.body?.days)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.delete('/api/follow-ups/:id', (req, res) => {
  try { followUps.dismiss(currentUser().viewerKey, req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ---------- Settings › Storage (cache.js#storageReport) ----------
 *
 * Your own accounts for everyone; the whole-file breakdown only for an admin,
 * because cache.sqlite holds every user's rows and its totals describe them all.
 * Owned accounts only (listOwnedAccounts): a shared-in account's rows live under
 * its owner's key and are the owner's to see and to clear.
 */
app.get('/api/storage', wrap(async (req, res) => {
  if (!config.cacheEnabled) return res.json({ disabled: true, accounts: [], whole: null });
  const owned = accounts.listOwnedAccounts();
  const { userKey: uKey, viewerKey, username } = currentUser();
  // Bodies are only ever kept for messages the folder list itself keeps.
  const { contentCacheLimit, syncBackfillLimit } = store.getSettings();
  await answerFigures(res, `storage\n${viewerKey}`, async () => {
    const report = await cache.storageReport(uKey, owned.map((a) => a.id), { includeWholeFile: isAdminUser(username) });
    // Labels and limits travel with the numbers so the page needs no second
    // request to say what each row is and why it will grow back.
    const byId = Object.fromEntries(owned.map((a) => [a.id, a]));
    report.accounts = report.accounts.map((r) => ({
      ...r, label: byId[r.accountId]?.label || r.accountId, color: byId[r.accountId]?.color || null,
    }));
    report.contentCacheLimit = Math.min(contentCacheLimit, syncBackfillLimit);
    return report;
  });
}));

/** Clear one of your accounts' cached bodies or analytics. Neither touches a
 *  single message on the mail server — both are this server's own copies, and
 *  both come back: bodies as mail is read and backfilled, analytics on the next
 *  scan. */
app.post('/api/storage/:accountId/clear', (req, res) => {
  const accountId = String(req.params.accountId || '');
  const uKey = currentUser().userKey;
  if (!accounts.listOwnedAccounts().some((a) => a.id === accountId)) {
    return res.status(404).json({ error: 'No such account' });
  }
  const what = req.body?.what;
  figures.delete(`storage\n${currentUser().viewerKey}`); // from before it
  if (what === 'bodies') return res.json({ ok: true, removed: cache.clearMessageContentFor(uKey, accountId) });
  if (what === 'analytics') { analytics.clear(uKey, accountId); cache.invalidateStorageReport(); return res.json({ ok: true }); }
  return res.status(400).json({ error: 'Nothing to clear' });
});

/**
 * A sync somebody asked for, answered in good time. An account with hundreds of folders
 * takes minutes, and a reverse proxy gives up on a request long before that (nginx after
 * 60 or 90 seconds). The browser read its error page as "the server is gone", reconnected,
 * asked for the same sync again, and so went offline every minute and a half. So the
 * answer is `running` after a while; what the sync finds reaches the open pages by event.
 *
 * Asked again meanwhile, it is the same one: a second would only slow down the first.
 */
const SYNC_ANSWER_MS = Number(process.env.SYNC_ANSWER_MS) || 20e3;
const askedSyncs = new Map(); // what is synced -> its promise
async function answerSync(res, key, start) {
  let running = askedSyncs.get(key);
  if (!running) {
    running = start().finally(() => askedSyncs.delete(key));
    askedSyncs.set(key, running);
  }
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, SYNC_ANSWER_MS, 'late'); });
  try {
    if (await Promise.race([running, late]) !== 'late') return res.json({ ok: true });
  } finally { clearTimeout(timer); }
  running.catch((e) => log.warn(`Sync finished after its request, with an error: ${e.message}`));
  res.json({ ok: true, running: true });
}

// On-demand full reconciliation of one folder — the list pane's refresh
// button uses this. The regular background poller only checks "anything
// newer?" most ticks (see sync.js#pollFolder), so flag changes made on
// another mail client sit invisible in the cache until the next scheduled
// full pass (up to ~20 minutes by default); this forces that pass right now.
app.post('/api/folders/:path/sync-now', wrap(async (req, res) => {
  if (!config.cacheEnabled) return res.json({ ok: true }); // nothing to reconcile — every read already goes live to IMAP
  const path = decodeURIComponent(req.params.path);
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  await answerSync(res, `${uKey}\n${acc.id}\n${path}`, async () => { await runWithAccount(acc.id, () => sync.syncFolderNow(uKey, acc, path), { purpose: 'sync' }); });
}));
// Same, but every in-scope folder for the account (INBOX, its subfolders,
// and Sent) — the unified "All inbox" view's refresh uses this so a
// server-side rule filing new mail straight into a custom subfolder gets
// picked up immediately too, not just literal INBOX.
app.post('/api/sync-now', wrap(async (req, res) => {
  if (!config.cacheEnabled) return res.json({ ok: true });
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  await answerSync(res, `${uKey}\n${acc.id}`, async () => { await runWithAccount(acc.id, () => sync.syncAccountNow(uKey, acc), { purpose: 'sync' }); });
}));

// Inline search-box autocomplete (see cache.js#suggestWord) — a local
// SQLite prefix lookup against words seen across all synced mail, not a
// live IMAP search, so it's safe to call on every keystroke (client-side
// debounced regardless — see app.js). No local index without the cache, so
// this degrades to "no suggestions" rather than erroring when it's off.
app.get('/api/search-suggest', (req, res) => {
  // The index changes over time (new mail, the one-time backfill on
  // deploy) — Express's default weak-ETag/conditional-GET handling would
  // otherwise let the browser go on trusting a "no match" answer for the
  // same prefix long after the index actually gained one.
  res.set('Cache-Control', 'no-store');
  const q = (req.query.q || '').trim().toLowerCase();
  if (!config.cacheEnabled || q.length < 2) return res.json({ completion: null });
  res.json({ completion: cache.suggestWord(currentUser().viewerKey, q) });
});

// ---------- messages ----------
// For INBOX/Sent (the folders the background poller keeps warm — see
// sync.js#isInScope), reads from the SQLite cache instead of live IMAP once
// that folder has synced at least once: an instant SQL read instead of
// repeating the multi-second candidate/date-sort pass on every open. Any
// other folder (Drafts, Trash, custom labels, or before the first sync
// completes) still goes straight to IMAP, exactly as before caching existed.
app.get('/api/messages/:folder', wrap(async (req, res) => {
  // See /api/unified/:box's own comment on why this is needed — same class of
  // browser-side staleness risk, this endpoint's contents change just as often.
  res.set('Cache-Control', 'no-store');
  const folder = decodeURIComponent(req.params.folder);
  streamable(req, res);
  const pendingScope = { accountId: currentUser().accountId, folder };
  withPendingJobs(res, pendingScope);
  const settings = store.getSettings();
  const page = parseInt(req.query.page || '1', 10);
  const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || settings.messagesPerPage);
  // See /api/unified/:box above — the flag predicate and the folder terms are split
  // off before anything else looks at the query text.
  const { starred: starredSearch, inTerms, q } = readSearch(req);
  const order = readOrder(req);
  const unreadOnly = req.query.unread === '1';
  // Toolbar's ★ filter (public/js/app.js's #btn-starred-only). Unlike every other
  // filter on this route it also WIDENS the scope: "starred in Work" means the whole
  // Work tree, not just its top level, so INBOX answers for its subfolders too. Only
  // the cache can do that — a live listing is one mailbox at a time — which is why
  // the cache branch below never falls through to IMAP while it's on.
  const flaggedOnly = req.query.flagged === '1';

  // "Not archived": what in Gmail's All Mail has no label of the Archive. Only the index
  // knows, and the client offers it once that does (`archiveKnown`, GET /api/folders).
  if (req.query.unarchived === '1') {
    const acc = accounts.currentAccount();
    const uKey = currentUser().userKey;
    const home = refileFolderFor(acc, 'archive', uKey);
    if (!config.cacheEnabled || !home || home === folder || cache.labelledFolder(acc.id)?.path !== folder) return res.status(409).json({ error: 'What is in the Archive is not known here yet' });
    pendingScope.unarchived = true;
    const delimiter = cache.getFolders(uKey, acc.id).find((f) => f.path === folder)?.delimiter || '/';
    const r = cache.queryFolder(uKey, acc.id, folder, {
      page, pageSize, unreadOnly, flaggedOnly, showDeleted: settings.showDeleted, unreadFirst: unreadFirstOn({ q: '' }), ...order,
      fromIndex: true, unarchived: { archive: home, delimiter },
    });
    return res.json({ ...r, messages: shortenSubjects(r.messages, acc.id), scope: 'cache' });
  }

  // Folders named in the query replace the one being shown.
  if (inTerms.length) {
    const acc = accounts.currentAccount();
    const r = await searchFolders([{ account: acc, ownerKey: currentUser().userKey, run: (fn) => fn() }], {
      inTerms, q, starred: starredSearch, page, pageSize, unreadOnly, flaggedOnly, everywhere: req.query.scope === 'account', order,
      res, shape: (b) => ({ ...b, messages: shortenSubjects(b.messages, acc.id) }),
    });
    return res.json({ ...r, messages: shortenSubjects(r.messages, acc.id) });
  }

  // "With subfolders": this folder and what lies below it, as one list.
  if (req.query.sub === '1') {
    const acc = accounts.currentAccount();
    const target = { account: acc, ownerKey: currentUser().userKey, run: (fn) => fn() };
    const paths = withSubfolders(folder, await foldersFor(acc, target.ownerKey, target.run), acc);
    pendingScope.folders = paths;
    const shape = (b) => ({ ...b, messages: shortenSubjects(b.messages, acc.id) });
    const r = await listSubfolders(target, paths, {
      q, page, pageSize, unreadOnly, flaggedOnly: flaggedOnly || starredSearch, order,
      outgoing: [acc.sentFolder, acc.draftsFolder].includes(folder), res, shape,
    });
    return res.json(shape(r));
  }

  // `is:starred` from a single account's folder view keeps that view's scope — this
  // folder and everything under it, the same subtree the ★ button covers — but sweeps
  // it live, so it finds stars on mail older than the cache window. No runAsAccount
  // wrapper: requireAuth already put this request in the right identity, including the
  // owner-key swap for a shared account, which re-wrapping would undo.
  if (starredSearch) {
    const acc = accounts.currentAccount();
    const all = cache.getFolders(currentUser().userKey, acc.id);
    const delimiter = all.find((f) => f.path === folder)?.delimiter || '/';
    // At the account's INBOX you are at the top of that account, so `is:starred` covers
    // the WHOLE account rather than just the INBOX tree. On plenty of servers the
    // folders holding old starred mail are SIBLINGS of INBOX rather than children of
    // it (and on Gmail the only complete answer is the \Flagged virtual folder, which
    // is nowhere near INBOX), so sweeping the tree alone would miss precisely the mail
    // this search exists to find. Inside a specific subfolder it stays scoped to that
    // subtree, matching the ★ button.
    const atAccountRoot = folder.toUpperCase() === 'INBOX';
    const subtree = atAccountRoot ? all : all.filter((f) => f.path === folder || f.path.startsWith(folder + delimiter));
    // No cached folder tree to expand (never synced) — search the one folder asked for
    // rather than nothing at all.
    const folders = subtree.length ? starredFolderPaths(subtree, acc) : [folder];
    const starredResult = await sweepLive([{ account: acc, ownerKey: currentUser().userKey, run: (fn) => fn(), folders }], { page, pageSize, order, q, unreadOnly, flaggedOnly: true, label: 'is:starred', res, shape: (b) => ({ ...b, messages: shortenSubjects(b.messages, acc.id) }) });
    return res.json({ ...starredResult, page, pageSize, messages: shortenSubjects(starredResult.messages, acc.id), scope: 'starred', ...searchGaps(q, [acc], { live: true }) });
  }

  // "Search everywhere" (the list's own footer link — see app.js#searchScopeRow).
  // The ordinary search reads the cache, which is this folder's newest
  // syncBackfillLimit messages and their subject/from/to only. This is the
  // explicit escalation: every folder of the account (All Mail where the
  // provider has one), asked live, matching header AND body. Costs a SELECT +
  // SEARCH per folder, which is why it is a link you click and not the default.
  // Falls through to the cache when only attachments are asked about — see the
  // unified route.
  if (q && req.query.scope === 'account' && !onlyAttachmentTerms(q)) {
    const acc = accounts.currentAccount();
    const folders = await starredFoldersFor(acc, currentUser().userKey, (fn) => fn(), searchFolderPaths);
    const swept = await sweepLive([{ account: acc, ownerKey: currentUser().userKey, run: (fn) => fn(), folders }],
      { page, pageSize, order, q, unreadOnly, fullText: true, label: 'search-everywhere', preview: indexPreview({ q, unreadOnly }), res, shape: (b) => ({ ...b, messages: shortenSubjects(b.messages, acc.id) }) });
    return res.json({ ...swept, page, pageSize, messages: shortenSubjects(swept.messages, acc.id), scope: 'account', foldersSwept: folders.length, ...searchGaps(q, [acc], { live: true }) });
  }

  if (req.query.scope === 'mailbox') {
    const acc = accounts.currentAccount();
    const shape = (b) => ({ ...b, messages: shortenSubjects(b.messages, acc.id) });
    const r = await searchMailbox([{ account: acc, ownerKey: currentUser().userKey, run: (fn) => fn() }], { folder, q, page, pageSize, unreadOnly, flaggedOnly, order, res, shape });
    if (r) return res.json(shape(r));
  }

  // See /api/unified/:box above: only an explicit body:/-body: term needs a live
  // fetch — everything else (subject/from/to, including the new +/-/"phrase"/field:
  // syntax) is servable from the cache once this folder has synced at least once.
  // On an account with a full-text index the body is servable from here too, so
  // that term stops being the thing that forces a live search.
  const searchAcc = accounts.currentAccount();
  // As the list draws it (app.js#listIsOutgoing): Sent and Drafts name the recipients.
  const outgoing = !!searchAcc && [searchAcc.sentFolder, searchAcc.draftsFolder].includes(folder);
  // "Search the whole folder", offered under results that came from the cached part of
  // it: the same search, asked of the mail server.
  const wholeFolder = !!q && req.query.scope === 'folder-live';
  const needsLive = q ? !cache.bodySearchServable(q, [searchAcc]) : false;
  const indexAnswered = !needsLive && !!q && queryNeedsBodySearch(q);
  // Back from a snooze: above the list, as in the unified view.
  const pins = returned.pinsFor(currentUser().viewerKey, [{ id: searchAcc.id, ownerKey: currentUser().userKey }], { folder });
  const onTop = !q && !flaggedOnly;
  // The one listing both answers below are cut from.
  const listed = (opts) => cache.queryFolder(currentUser().userKey, searchAcc.id, folder, {
    unreadOnly, flaggedOnly, showDeleted: settings.showDeleted,
    // Two different sets, on purpose. The LISTING reads this folder plus
    // Sent, so a row can be drawn from the reply you sent; only threads
    // with a message in THIS folder are listed (cache.js#pageThreads).
    // The COUNT is over the whole conversation, so the number on a row is
    // the number of messages that open from it — wherever they are filed.
    threaded: conversationsOn({ q, unreadOnly, flaggedOnly }),
    unreadFirst: unreadFirstOn({ q }),
    ...order, outgoing,
    threadFolders: listScopeFolders(searchAcc, currentUser().userKey, folder),
    convoFolders: threadScopeFolders(searchAcc, currentUser().userKey, folder),
    ...opts,
  });
  const place = (body, live = false) => (onTop
    ? withReturned(body, pins, { page, accountId: searchAcc.id, live, query: (only) => listed({ page: 1, pageSize: only.length, pins: only, pinsOnly: true }) })
    : { ...body, messages: returned.mark(body.messages, pins, { accountId: searchAcc.id }) });
  // The whole folder from the search index. Not under the ★ filter: that one also
  // takes in the subfolders, which are the cache's business.
  if (!flaggedOnly && mailIndex.answers(currentUser().userKey, searchAcc.id, folder, q)) {
    const r = place(listed({ page, pageSize, q, indexed: !!searchAcc.searchIndex, fromIndex: true }));
    return res.json({ ...r, messages: shortenSubjects(r.messages, searchAcc.id), scope: 'folder-headers', ...searchGaps(q, [searchAcc]) });
  }
  if (config.cacheEnabled && !needsLive && !wholeFolder) {
    const acc = searchAcc;
    const uKey = currentUser().userKey;
    if (cache.hasSyncedBefore(uKey, acc.id, folder)) {
      // One lookup, two uses: the account's real hierarchy separator (for the
      // starred view's subtree read) and this folder's server STATUS unread count
      // (for the completeness check further down).
      const folderRow = cache.getFolders(uKey, acc.id).find((f) => f.path === folder);
      // A plain list goes back to the oldest message where the index has them all, not
      // just as far as the cache. Conversations are put together from the cache alone.
      const whole = !q && !flaggedOnly && !conversationsOn({ q, unreadOnly, flaggedOnly }) && cache.indexReady(uKey, acc.id, folder);
      const cached = place(listed({
        page, pageSize, q, fromIndex: whole, subtreeDelimiter: flaggedOnly ? (folderRow?.delimiter || '/') : null,
        indexed: !!acc.searchIndex, pins: onTop ? pins : null,
      }));
      // The cache only ever holds this folder's newest syncBackfillLimit messages (see
      // store.js — 250 by default), not full history. A real search that comes up
      // completely empty here might just be older mail the cache never kept, not a
      // genuine "no such message" — fall through to a live fetch instead of silently
      // reporting nothing found for something that actually exists further back.
      const searchCameUpEmpty = q && cached.total === 0;
      // The same reasoning, for "unread only" — and here it bites even when the
      // cache DOES return rows. The unread badge is the folder's server STATUS
      // count, covering the whole mailbox; the cache holds a window of it. So a
      // folder with unread mail older than that window shows a badge the list
      // cannot account for, and filtering to unread inside the cache reports
      // fewer (or none), which reads as the badge being broken. Observed: 1000
      // unread by STATUS, 16 of them cached, "unread only" answering with 0
      // after those 16 were read. Go live whenever the server says there is
      // more unread here than the cache can see.
      const statusUnseen = folderRow?.unseen;
      const unreadIncomplete = unreadOnly && statusUnseen != null && statusUnseen > cached.total + (cached.returnedTotal || 0);
      // Neither fallback applies to the starred view: going live would silently drop
      // the subfolders it just searched, answering a narrower question than the one
      // asked. Better to report only what the cache holds (this folder tree's newest
      // syncBackfillLimit messages per folder) than to change the scope underfoot.
      if (flaggedOnly || (!searchCameUpEmpty && !unreadIncomplete)) {
        return res.json({
          ...cached, messages: shortenSubjects(cached.messages, acc.id),
          scope: indexAnswered ? 'index' : 'cache',
          ...searchGaps(q, [acc]),
          ...(q ? stillIndexing([{ account: acc, ownerKey: uKey }]) : {}),
        });
      }
    }
  }

  let result;
  if (ListSort.isDefault(order.sort)) {
    result = await liveList(searchAcc.id, folder, { page, pageSize, query: q, unreadOnly, flaggedOnly }, res.gone);
  } else {
    const newest = await liveList(searchAcc.id, folder, { page: 1, pageSize: LIVE_SORT_MAX, query: q, unreadOnly, flaggedOnly }, res.gone);
    result = { ...newest, page, pageSize, ...livePage([newest], { page, pageSize, order, outgoing, accountId: searchAcc.id }) };
  }
  result = place(result, true);
  res.json({ ...result, messages: shortenSubjects(result.messages, searchAcc.id), scope: 'folder', ...searchGaps(q, [searchAcc], { live: true }), ...(q && !needsLive ? stillIndexing([{ account: searchAcc, ownerKey: currentUser().userKey }]) : {}) });
}));

/** `text` without the characters at both ends that `drop` names. A loop, because /[ ]+$/
 *  starts over at every one of a long run of spaces that is not at the end: a mail with a
 *  hundred thousand of them in an address stopped the server for eleven seconds. */
function trimChars(text, drop) {
  let from = 0, to = text.length;
  while (from < to && drop(text[from])) from++;
  while (to > from && drop(text[to - 1])) to--;
  return text.slice(from, to);
}

/**
 * The one answer to "would a browser fetch this from the internet, and is that
 * host one the user trusts?" — for every <img src>, srcset entry, legacy
 * background="" and CSS url()/string in a message.
 *
 * Every check used to be /^https?:/ on the raw value, which is not how a
 * browser reads a URL. It strips leading/trailing whitespace and control
 * characters and drops tabs/newlines inside, treats `\` as `/`, and resolves a
 * scheme-relative `//tracker.example/p.gif` against the page — so ` https://…`,
 * `//host/…` and `\\host/…` all loaded with the external-image setting off and
 * the "N images blocked" banner saying 0.
 *
 * Returns { url, host } for a remote URL (url as the browser would request it;
 * host '' when it cannot be parsed — never trusted), or null for anything
 * that is not remote: cid:, data:, a relative path, an empty value.
 */
function remoteTarget(raw) {
  const v = trimChars(String(raw ?? ''), (c) => c <= ' ').replace(/[\t\n\r]/g, '').replace(/\\/g, '/');
  let url;
  if (/^https?:/i.test(v)) url = v;
  else if (v.startsWith('//')) url = 'https:' + v;
  else return null;
  let host = '';
  try { host = new URL(url).hostname; } catch { /* unparsable → untrusted */ }
  return { url, host };
}

/** Whether the user's image settings let this host load. */
function hostAllowed(host, allowRemote) {
  if (allowRemote === true) return true;
  return !!host && Array.isArray(allowRemote) && allowRemote.some((d) => host === d || host.endsWith('.' + d));
}

/* The neutral version of a message, for an app that keeps it on the device and decides
 * itself, each time it is shown, which images may be loaded (`neutral` of /bodies). Every
 * address on the internet stays where it was, with REMOTE_MARK in front: no browser can
 * load that, the app can tell what was held back, and taking the mark away is all it
 * takes to allow it. Whatever is marked was found and written by remoteTarget() and
 * neutralUrl(). A mark that came with the mail itself is taken out before anything is
 * checked (dropMarks), and leaves a space, so that the text around it does not grow
 * together, neither here nor when the app takes the marks away. */
const REMOTE_MARK = 'hmelj-remote:';
const NEUTRAL = 'neutral'; // as `allowRemote`: neither load nor drop
const dropMarks = (text) => String(text).replace(/hmelj-remote:/gi, ' ');
/** A remote address (remoteTarget's) as the browser would request it, so that the app finds
 *  the same host in it as this server does. Written like that it has no quote, space or
 *  backslash that could end a CSS string. '' for one nobody can parse. */
function neutralUrl(url) {
  try {
    const u = new URL(url);
    u.username = ''; u.password = '';
    return REMOTE_MARK + u.href;
  } catch { return ''; }
}

/** A character as a CSS escape: always six digits and a space, so that nothing that comes
 *  to stand after it can ever become part of it. */
const cssEscape = (c) => `\\${c.codePointAt(0).toString(16).padStart(6, '0')} `;
/**
 * A stylesheet with its escapes brought into one form, before anything is looked for in it.
 * Letters and `-` are decoded — `\75 rl(` is `url(` to a browser — and every other escape
 * is written out in full (cssEscape). After this no quote, bracket or line break hides
 * behind a backslash, and each means what it looks like.
 */
function plainCss(css) {
  return css.replace(/\r\n?|\f/g, '\n').replace(/\0/g, '\ufffd')
    .replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|\n|([\s\S])|$)/giu, (m, hex, ch) => {
      if (hex === undefined && ch === undefined) return ''; // a string going on in the next line
      const n = hex === undefined ? ch.codePointAt(0) : parseInt(hex, 16);
      const c = String.fromCodePoint(!n || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? 0xfffd : n);
      return /^[a-z-]$/i.test(c) ? c : cssEscape(c);
    });
}
/** What a string or address out of plainCss() says. */
const cssValue = (raw) => raw.replace(/\\([0-9a-f]{6}) ?/g, (m, hex) => String.fromCodePoint(parseInt(hex, 16)));
/** The other way round, for an address: nothing in it can end a string, a rule or anything else. */
const cssText = (value) => value.replace(/[^\w\-.~:/?#&+,=%[\]$!|]/gu, cssEscape);

/**
 * CSS gets the same external-resource policy as <img> tags: remote url(...)
 * loads are allowed only per the user's image settings, @import and legacy
 * scriptable constructs are stripped. This closes the "tracking pixel as a
 * CSS background" bypass while keeping newsletter styling intact.
 *
 * Whether something stands inside a string is deliberately never asked: every answer to
 * that can be brought out of step with the browser's, and then an address counts as text.
 * EVERY url( is looked at, and what follows EVERY quote, opening or not. A string that is
 * a remote URL loads something in image-set("…"), src("…") and whatever else CSS grows
 * that takes a bare string.
 *
 * What is taken out leaves a space behind. Without one, the text around it grew together
 * after it had been checked: `</sty/∗∗/le>` became the end of the <style> element, and
 * whatever followed was in the message unsanitized. So that nothing else can ever end it
 * either, `</` is written as an escape, which means the same to CSS.
 *
 * The frames a message is shown and printed in have a Content-Security-Policy that says
 * the same once more (public/js/messageFrame.js#policy), should this ever miss something.
 */
function sanitizeCssText(css, allowRemote, onBlocked) {
  const neutral = allowRemote === NEUTRAL;
  /** The address as it may stay: '' when it may not, null when it is not on the internet. */
  const remote = (value) => {
    const r = remoteTarget(value);
    if (!r) return null;
    if (hostAllowed(r.host, allowRemote)) return cssText(r.url);
    onBlocked();
    return neutral ? cssText(neutralUrl(r.url)) : '';
  };
  let out = plainCss(String(css));
  if (neutral) out = dropMarks(out);
  out = out.replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ')
    .replace(/@import[^;]*(;|$)/gi, ' ')
    .replace(/expression\s*\(/gi, 'blocked(')
    .replace(/-moz-binding\s*:[^;]*(;|$)/gi, ' ')
    .replace(/behavior\s*:[^;]*(;|$)/gi, ' ')
    .replace(/url\((?:[ \t\n]*(?:"([^"\n]*)"|'([^'\n]*)')[ \t\n]*\)|([^)]*)(?:\)|$))/gi, (m, dq, sq, bare) => {
      const raw = trimChars(dq ?? sq ?? bare, (c) => c === ' ' || c === '\t' || c === '\n');
      // Without quotes, none of these can be in an address: a browser loads nothing either.
      if (bare !== undefined && /["'(\s\x00-\x1f\x7f]/.test(raw.replace(/\\[0-9a-f]{6} ?/g, ''))) return 'none';
      const value = cssValue(raw);
      const kept = remote(value);
      if (kept) return `url("${kept}")`;
      // Embedded images are fine, cid: is inert in CSS. javascript:, relative, anything odd → drop
      return kept === null && /^(?:data:image\/|cid:)/i.test(value) ? `url("${cssText(value)}")` : 'none';
    });
  let safe = '', at = 0;
  for (const quote = /["']/g; ;) {
    quote.lastIndex = at;
    const q = quote.exec(out);
    if (!q) break;
    const text = q[0] === '"' ? /[^"\n]*/y : /[^'\n]*/y;
    text.lastIndex = q.index + 1;
    const [raw] = text.exec(out);
    const kept = remote(cssValue(raw));
    safe += out.slice(at, q.index + 1) + (kept ?? '');
    at = q.index + 1 + (kept === null ? 0 : raw.length);
  }
  return (safe + out.slice(at)).replace(/<(?=\/)/g, cssEscape);
}

/**
 * Applies the same host-trust check as a plain <img src> to each URL in a
 * srcset (responsive images — "url descriptor, url descriptor, …"): common
 * in marketing/newsletter templates (AliExpress's among them), and easy to
 * miss because a blocked srcset doesn't show the "N external images
 * blocked" banner-triggering path the same way an outright-dropped <img>
 * does — the browser just silently has nothing loadable to pick from.
 * Untrusted entries are dropped individually rather than nuking the whole
 * attribute, so a mixed trusted/untrusted srcset still renders whatever it
 * can.
 */
function sanitizeSrcset(srcset, allowRemote, onBlocked) {
  const kept = [];
  for (const entry of String(srcset).split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [url, descriptor] = trimmed.split(/\s+/, 2);
    const r = remoteTarget(url);
    if (!r?.host) { if (r) onBlocked(); continue; } // relative or unparsable → drop this entry
    if (hostAllowed(r.host, allowRemote)) {
      kept.push(descriptor ? `${url} ${descriptor}` : url);
    } else {
      onBlocked();
      if (allowRemote === NEUTRAL) kept.push([neutralUrl(r.url), descriptor].filter(Boolean).join(' '));
    }
  }
  return kept.join(', ');
}

// Pulls out ONLY the sizing declarations (width/height/max-width/max-height)
// from an <img>'s original inline style, for carrying onto a blocked-image
// placeholder — see its call site's own comment for why the size needs to
// survive. Deliberately NOT the whole style string: an inline style always
// beats a non-!important stylesheet rule, so keeping the original's other
// declarations too (border:0 is extremely common on <img> specifically, to
// strip the browser's default image border) silently cancelled the
// placeholder's own dashed-border/padding/color styling — the earlier
// attempt at this fix produced blank, borderless gray boxes instead of a
// visible placeholder.
const SIZE_STYLE_PROPS = new Set(['width', 'height', 'max-width', 'max-height']);
function extractSizeStyle(style) {
  if (!style) return '';
  const kept = [];
  for (const decl of String(style).split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (SIZE_STYLE_PROPS.has(prop) && value) kept.push(`${prop}:${value}`);
  }
  return kept.join(';');
}

function sanitizeMessageHtml(html, { allowRemote, folder, uid }) {
  const neutral = allowRemote === NEUTRAL;
  let blockedRemote = 0;
  const onBlocked = () => { blockedRemote++; };
  /** Before the transforms below look at them. A background on these two is never drawn. */
  const unmarked = ({ background, ...attribs }) => Object.fromEntries(Object.entries(attribs).map(([k, v]) => [k, dropMarks(v)]));
  let clean = sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'style', 'center', 'font', 'u']),
    // We deliberately keep <style> for HTML e-mail fidelity and account for the
    // risk ourselves: sanitizeCssText() below strips imports/expressions and
    // applies the external-image policy to every url(...) in stylesheets and
    // inline style attributes.
    allowVulnerableTags: true,
    allowedAttributes: {
      '*': ['style', 'class', 'align', 'valign', 'width', 'height', 'bgcolor', 'color', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'dir', 'background'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'style', 'srcset'],
      font: ['face', 'size', 'color'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', 'data'],
    // Nothing but a link may still name an address on the internet as it is.
    ...(neutral ? {
      allowedSchemes: ['cid', 'data', REMOTE_MARK.slice(0, -1)],
      allowedSchemesByTag: { a: ['http', 'https', 'mailto', 'tel', 'cid', 'data'] },
    } : {}),
    // A disallowed tag normally has its TEXT kept and only the tag itself
    // dropped — right for <div>/<span>, wrong for <title>. Nearly every HTML
    // mail carries <head><title>Your order is on the way</title></head>, and
    // without this that line was re-emitted as a bare text node at the very
    // top of the body: a stray sentence floating above the design, in the
    // page's default font, looking like part of the message. Same for the
    // <xml><o:OfficeDocumentSettings> block Outlook-generated mail sometimes
    // carries outside its conditional comment.
    // NOTE: supplying this REPLACES sanitize-html's default list, so the
    // defaults are repeated here. <style> among them is inert while it stays
    // in allowedTags above (this branch only ever runs for disallowed tags) —
    // kept so removing it from allowedTags can't silently dump a stylesheet
    // into the body as text.
    nonTextTags: ['script', 'style', 'textarea', 'option', 'xmp', 'title', 'xml'],
    transformTags: {
      // The legacy HTML `background="..."` attribute (still used by some
      // table-based email templates for a cell/table background image —
      // AliExpress's promotional emails, confirmed from a real sample: a
      // whole product-grid cell's image delivered this way, not as an
      // <img> at all) — a completely separate mechanism from both <img src>
      // (its own transform below) and the CSS background-image property
      // (already policed by sanitizeCssText() on every style="..." and
      // <style> block, below). Without this, sanitize-html had nothing
      // telling it to keep `background` at all — it was silently dropped
      // with no fallback, leaving just the cell's own bgcolor (a neutral
      // rgba(0,0,0,.2) in the sample) showing, easy to mistake for "no
      // image loaded" rather than "the image was never even considered."
      // `'*'` here only ever runs for tags with no MORE specific transform
      // of their own (a and img keep their existing ones below, untouched).
      '*': (tag, given) => {
        const attribs = neutral && given.background ? { ...given, background: dropMarks(given.background) } : given;
        const bg = attribs.background;
        const r = bg ? remoteTarget(bg) : null;
        if (!r) return { tagName: tag, attribs };
        if (hostAllowed(r.host, allowRemote)) return { tagName: tag, attribs };
        blockedRemote++;
        if (neutral) return { tagName: tag, attribs: { ...attribs, background: neutralUrl(r.url) } };
        const { background, ...rest } = attribs; // the element's own bgcolor/style (if any) stays as a reasonable placeholder look — same spirit as the <img> blocked-image placeholder
        return { tagName: tag, attribs: { ...rest, 'data-blocked-src': bg } };
      },
      a: (tag, attribs) => ({ tagName: 'a', attribs: { ...(neutral ? unmarked(attribs) : attribs), target: '_blank', rel: 'noopener noreferrer' } }),
      img: (tag, given) => {
        const attribs = neutral ? unmarked(given) : given;
        const src = attribs.src || '';
        if (src.startsWith('cid:')) {
          const cid = src.slice(4).replace(/[<>]/g, '');
          if (neutral) { // by its own name: the message may be somewhere else by then
            const { srcset, ...rest } = attribs;
            return { tagName: 'img', attribs: { ...rest, src: `cid:${cid}` } };
          }
          const acct = encodeURIComponent(currentUserAccountId());
          const out = { ...attribs, src: `/api/message/${encodeURIComponent(folder)}/${encodeURIComponent(uid)}/cid/${encodeURIComponent(cid)}?account=${acct}` };
          delete out.srcset; // its entries are original remote/cid refs we haven't rewritten — drop rather than serve a broken one
          return { tagName: 'img', attribs: out };
        }
        const remote = remoteTarget(src);
        if (remote) {
          if (hostAllowed(remote.host, allowRemote)) {
            const out = { ...attribs };
            if (out.srcset) out.srcset = sanitizeSrcset(out.srcset, allowRemote, onBlocked);
            return { tagName: 'img', attribs: out };
          }
          blockedRemote++;
          if (neutral) {
            const { srcset, ...rest } = attribs;
            return { tagName: 'img', attribs: { ...rest, src: neutralUrl(remote.url), ...(srcset ? { srcset: sanitizeSrcset(srcset, allowRemote, onBlocked) } : {}) } };
          }
          // Carry the original width/height/style over onto the placeholder
          // — some templates (AliExpress's promotional emails, confirmed
          // from real samples) use images as actual structural layout
          // anchors, not just decoration: a whole row of product-grid table
          // cells sized only by their <img width="192" height="108">, or a
          // nav icon whose width is deliberately "auto" (style="height:
          // 50px;width:auto") relying on the image's own aspect ratio.
          // Dropping every sizing hint (as this used to) left the
          // surrounding table with nothing to size those cells by at all —
          // collapsing/reflowing the whole layout unpredictably instead of
          // just showing an appropriately-sized placeholder box, same as
          // real email clients (Gmail included) do for a blocked image.
          const preserved = {};
          if (attribs.width) preserved.width = attribs.width;
          if (attribs.height) preserved.height = attribs.height;
          const sizeStyle = extractSizeStyle(attribs.style);
          if (sizeStyle) preserved.style = sizeStyle;
          return { tagName: 'img', attribs: { ...preserved, alt: attribs.alt || pushI18n.t(store.getSettings().language, '[blocked image]'), 'data-blocked-src': src, class: 'blocked-image' } };
        }
        const out = { ...attribs };
        delete out.srcset; // src has no http(s) scheme to anchor trust on — don't trust an unrelated srcset either
        return { tagName: 'img', attribs: out };
      },
    },
  });

  // <style> blocks, and the style="..." attribute of every tag. As the last step, on what
  // sanitize-html has written: every attribute in double quotes, every < and > in a text or
  // a value escaped, so a < is a tag. In one go, block by block and tag by tag, attribute by
  // attribute: `style="` also stands in texts, in other attributes and in stylesheets, and
  // whoever takes it for an attribute there pairs up the wrong quotes from then on.
  // An attribute is decoded first and re-encoded after: a quote arrives as &quot;, and
  // sanitizeCssText has to see the real ones to find `image-set("https://…")`.
  const inlineStyle = (attribute, name, inline) => {
    if (name.toLowerCase() !== 'style') return attribute;
    const decoded = inline.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const safe = sanitizeCssText(decoded, allowRemote, onBlocked);
    return 'style="' + safe.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '"';
  };
  const cleanTag = (tag) => tag.replace(/([^\s="]+)="([^"]*)"/g, inlineStyle);
  clean = clean.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)|<[a-z][^<>]*>/gi, (tag, open, css, close) => (
    open ? cleanTag(open) + sanitizeCssText(css, allowRemote, onBlocked) + close : cleanTag(tag)));

  return { clean, blockedRemote };
}

/** What an attachment is called for the person looking. The calendar part of an
 *  invitation rarely has a name, and messageParse.js only numbers it. */
const attachmentName = (a) => (/^attachment-\d+$/.test(a.filename || '') && /^text\/calendar/i.test(a.contentType || '')
  ? pushI18n.t(store.getSettings().language, 'invitation.ics') : a.filename);

/** An invitation as the reading pane gets it: with the answer given and what
 *  became of it in the calendar, without the raw document. */
function invitationView(msg) {
  const { ical, ...invitation } = msg.invitation;
  let answered = store.getInvitationAnswers()[answerKey(msg.invitation)] || null;
  let calendar = null;
  try { calendar = invitations.statusFor(currentUser().viewerKey, accounts.currentAccount(), msg, answered); }
  catch (e) { log.warn(`Could not tell what became of an invitation: ${e.message}`); } // the message still opens
  // Moved after it was answered, without a new number: that is a new question.
  if (calendar?.timeChanged && answered?.at < calendar.at) answered = null;
  return { ...invitation, answered, calendar };
}

/**
 * One message, rendered the way a client wants it: sanitized HTML, the quoted
 * half marked, the unsubscribe-link guess, and whether this sender has already
 * been unsubscribed from.
 *
 * Lifted out of the GET route below so the batch route beside it — which the
 * offline prefetcher uses to fill a device's cache (see public/js/offline.js) —
 * cannot drift from it. A message cached for offline reading that rendered
 * differently from the same message read online would be a bug nobody could
 * even see until they had no connection.
 *
 * Answers `{ gone: true }` instead of throwing when the message is not on the
 * server any more, having already dropped its own stale cache row: that is an
 * ordinary outcome here (moved, deleted, or an invitation consumed by answering
 * it), not an exceptional one.
 */
async function readMessage(folder, uid, { allowImages = false, keep = true, neutral = false } = {}) {
  const settings = store.getSettings();
  let msg;
  try {
    msg = await contentCache.getMessage(currentUser().userKey, currentUserAccountId(), folder, uid, { keep });
  } catch (e) {
    // The message is not there any more: moved, deleted, or consumed by
    // answering it (a meeting invitation). Ordinary, not exceptional — the
    // cached row is simply stale, so drop it and say so in a sentence a person
    // can act on. Without this the reader got the protocol's own words:
    // "Exchange GetItem failed: ErrorItemNotFound — The specified object was
    // not found in the store."
    if (!e?.notFound) throw Object.assign(e, { later: appActions.passing(e) });
    if (config.cacheEnabled) {
      const uKey = currentUser().userKey, acctId = currentUserAccountId();
      cache.removeMessageContent(uKey, acctId, folder, uid);
      cache.adjustFolderCounts(uKey, acctId, folder, cache.removeMessages(uKey, acctId, folder, [uid]));
    }
    events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
    return { gone: true, error: 'This message is no longer on the server — it was moved, deleted, or already answered.' };
  }

  let allowRemote;
  const senderDomain = (msg.from?.[0]?.address?.split('@')[1] || '').toLowerCase();
  if (neutral) allowRemote = NEUTRAL;
  else if (allowImages || settings.externalImages === 'always') allowRemote = true;
  else if (['never', 'ask'].includes(settings.externalImages)) allowRemote = false;
  else {
    // 'trusted' mode: a trusted entry can be a SENDER domain
    // ("Always trust garmin.com" → all images in mail from garmin.com load,
    // wherever they're hosted — newsletters use CDNs) or an image-host domain
    // (matched per image below).
    const trusted = trustedDomains(settings.trustedDomains);
    const senderTrusted = senderDomain &&
      trusted.some((d) => senderDomain === d || senderDomain.endsWith('.' + d));
    allowRemote = senderTrusted ? true : trusted;
  }

  let html = null, blockedRemote = 0;
  if (msg.html) {
    const r = sanitizeMessageHtml(msg.html, { allowRemote, folder, uid });
    html = r.clean; blockedRemote = r.blockedRemote;
    // Mark the quoted half of a reply, so the reading pane can show what was
    // written this time and keep the rest behind its ⋯ button. Done here rather
    // than in the message frame — see the header of server/quoteCollapse.js for
    // why that moved. Never fatal: a message that can't be analysed is served
    // exactly as it was.
    try {
      const q = collapseQuotedHtml(html);
      if (q.collapsed) html = q.html;
    } catch (e) {
      htmlLog.warn(`${folder}/${uid}: quote collapse failed:`, e.message);
    }
    // No List-Unsubscribe header? Look for the link in the footer instead —
    // plenty of real newsletters publish no header at all and put the only way
    // out at the bottom of the message (see server/unsubscribe.js). A guess, so
    // it is only ever OPENED, never posted to or mailed, and the banner says
    // where it came from.
    if (!msg.headers?.listUnsubscribe && settings.unsubscribeButton !== false) {
      try {
        const guess = pickUnsubscribeAnchor(anchorsIn(html));
        // Mutating the message read out of the content cache is safe: every
        // read parses its own object out of SQLite, so this is a copy.
        if (guess) msg.headers = { ...msg.headers, listUnsubscribe: guess };
      } catch (e) {
        htmlLog.debug(`${folder}/${uid}: unsubscribe-link scan failed: ${e.message}`);
      }
    }
    // Diagnostic, not a policy: an <img> that isn't our own "blocked by
    // external-image policy" placeholder (that case is already covered by
    // blockedRemote above) but still has no usable src after sanitizing
    // didn't lose it to Hmelj's trust check — it never had a plain src to
    // begin with. The most common real cause is a marketing-template <img>
    // that relies on JS-driven lazy-loading (a data-src/data-original
    // attribute swapped in on scroll), which a sandboxed, static message
    // view can't run. Nothing to act on automatically here; logged so a
    // "images still don't show even with the policy set to always load"
    // report can be confirmed instead of guessed at.
    const emptyImgs = (html.match(/<img\b[^<>]*>/gi) || []).filter((img) => !/\bclass="blocked-image"|\ssrc=/i.test(img)).length;
    if (emptyImgs) htmlLog.warn(`${folder}/${uid}: ${emptyImgs} <img> tag(s) with no usable src survived sanitizing (not policy-blocked — likely JS/data-src lazy-loading)`);
  }
  // Already unsubscribed from this sender? The reading pane says so instead of
  // offering the button as though nothing had happened — which is exactly what
  // it did: press Unsubscribe, open another message, come back, and the same
  // button was sitting there with no record of anything.
  const unsubscribed = store.getUnsubscribes()[senderKeyOf(msg)] || null;
  // The same for an invitation that was answered from here.
  if (msg.invitation) msg.invitation = invitationView(msg);
  if (msg.attachments) msg.attachments = msg.attachments.map((a) => ({ ...a, filename: attachmentName(a) }));
  // Which draft this is, however often it has been saved since — two windows on
  // the same one must not both send it (server/draftFates.js).
  if (folder === accounts.getAccount(currentUserAccountId())?.draftsFolder) {
    msg.draftId = draftFates.idOf(msg);
    draftFates.noteOpened(currentUser().userKey, msg.draftId, currentUserAccountId(), uid);
  } else delete msg.draftId;
  // Which hosts the frame may load images from: true for any, otherwise these domains.
  const imageHosts = allowRemote === true || (Array.isArray(allowRemote) ? allowRemote : []);
  return { payload: { ...msg, html, blockedRemote, senderDomain, unsubscribed, ...(neutral ? {} : { imageHosts }) } };
}


app.get('/api/message/:folder/:uid', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid); // opaque per-account-type id — an IMAP integer UID or (e.g.) an Exchange ItemId, not necessarily numeric
  // The externalImages setting is readMessage's own business; this flag is only
  // the reader's explicit "load them for this one message" (app.js's banner).
  const r = await readMessage(folder, uid, { allowImages: req.query.allowImages === '1' });
  if (r.gone) return res.status(410).json({ error: r.error, gone: true });
  res.json(r.payload);
}));

/**
 * Bodies for several messages at once.
 *
 * Exists for one caller: the offline prefetcher, which fills a device's cache
 * with the newest few hundred messages so they can be READ with no connection.
 * One request per message would be a few hundred round trips over whatever link
 * a phone happens to be on — the difference between a background task and a
 * visible one.
 *
 * A POST rather than a GET with a uid list because the list can be long enough
 * to trouble a URL, and because nothing about this is cacheable. Capped: this is
 * a convenience over the single-message route, not a way to ask for a mailbox in
 * one call. Messages that have gone missing since the listing are simply left
 * out — the prefetcher has nothing to say about them, and the next real read of
 * that folder corrects the client's list anyway.
 */
const BODIES_MAX = 25;
// How long this route will keep working before answering with what it has.
//
// A uid that isn't in the content cache is fetched from IMAP, and there is no
// upper bound on how long a mail server takes about that. Holding the request
// open until every message has been read means holding one of the browser's
// handful of connections — and one of this server's own mail connections —
// while the requests the user is actually waiting on queue up behind it. That
// is not theoretical: it is what made a first run of the offline prefetcher
// look like the connection had dropped.
//
// A short answer is not a failure here. The prefetcher asks for whatever is
// still missing on its next pass, so stopping early costs nothing but time.
const BODIES_BUDGET_MS = 15000;
app.post('/api/messages/:folder/bodies', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const folder = decodeURIComponent(req.params.folder);
  const uids = Array.isArray(req.body?.uids) ? req.body.uids.slice(0, BODIES_MAX) : [];
  const deadline = Date.now() + BODIES_BUDGET_MS;
  // A device copying a whole account (public/js/offlineAll.js): the mail server is
  // asked behind whoever is waiting at a screen, and nothing of it is cached here.
  const whole = req.body?.whole === true;
  // Without the reader's image settings, see REMOTE_MARK.
  const neutral = req.body?.neutral === true;
  if (neutral && typeof req.body.uidv === 'string' && renumberedSince(folder, req.body.uidv)) throw uidValidity.renumberedError();
  // One rejected login is enough for a whole request, whoever asks. What is in the cache
  // comes all the same.
  let rejected = null;
  const read = (uid) => runWithAccount(currentUserAccountId(), () => readMessage(folder, uid, { keep: !whole, neutral }),
    { heedPause: neutral || !!rejected, ...(whole ? { purpose: 'sync' } : {}) });
  const messages = [];
  // Tried and not readable, unlike a uid the deadline cut off. `reasons` says for each of
  // them whether it was the message ('unreadable') or the mail server ('later', or
  // 'login-rejected': it will not do before the password is changed).
  const failed = [], reasons = {};
  // Uids this server is SURE are gone, told apart from the ones it simply did
  // not get to (the deadline below, or a transient read error). The client
  // drops those from its own message list rather than asking for them again on
  // every pass for ever — see fetchMissingBodies in public/js/offline.js.
  const gone = [];
  for (const uid of uids) {
    // Per message, not per request. This route is opportunistic — the client is
    // filling a cache in the background — so one uid that cannot be read must
    // cost only itself. Without this the whole batch 500s and the four
    // perfectly good messages beside it are lost, which is precisely what a
    // stale uid did: one message deleted from another client took every batch
    // containing it down, forever, since the prefetcher kept asking for the
    // same window.
    try {
      const r = await read(String(uid));
      if (r.gone) gone.push(uid);
      else messages.push(r.payload);
    } catch (e) {
      reqLog.debug(`bodies ${folder}/${uid}: skipped — ${e?.message || e}`);
      if (e?.renumbered) throw e;
      failed.push(uid);
      if (e?.loginRejected) rejected = e;
      reasons[uid] = e?.loginRejected ? 'login-rejected' : e?.later ? 'later' : 'unreadable';
    }
    // Checked after the first one, never before: a request that answers with
    // nothing at all teaches the client nothing and it would simply ask again.
    if (Date.now() > deadline) break;
  }
  // Nothing at all, and only because of the mail server. Only for the app, which asks for
  // the neutral form: the web page tells this from `failed` (public/js/offlineAll.js).
  if (neutral && failed.length && !messages.length && !gone.length && failed.every((uid) => reasons[uid] !== 'unreadable')) {
    if (rejected) return res.status(503).json({ error: rejected.message, code: 'login-rejected', retryAfter: rejected.retryAfter });
    return res.status(503).json({ error: 'The mail server cannot be reached at the moment', code: 'try-again' });
  }
  await sendJson(req, res, { messages, gone, failed, reasons, ...(rejected ? { retryAfter: rejected.retryAfter } : {}) });
}));

/**
 * What a folder holds, for a device that keeps a whole account
 * (public/js/offlineAll.js): every id of it, and the list rows of those the
 * device does not have yet. The list route cannot answer that. It knows the
 * newest syncBackfillLimit messages, and further back it sorts the folder anew
 * for each page.
 */
app.get('/api/messages/:folder/ids', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const accountId = currentUserAccountId();
  const uids = await runWithAccount(accountId, () => imap.listAllIds(folder), { purpose: 'sync' });
  res.json({ uids, uidv: uidValidity.current(currentUser().userKey, accountId, folder) });
}));

const ROWS_MAX = 200;
const ROW_IDS_MAX = 1000;
app.post('/api/messages/:folder/rows', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const accountId = currentUserAccountId();
  const idsOnly = req.body?.idsOnly === true;
  const uids = Array.isArray(req.body?.uids) ? req.body.uids.slice(0, idsOnly ? ROW_IDS_MAX : ROWS_MAX) : [];
  const messages = await runWithAccount(accountId, () => imap.getEnvelopes(folder, uids, { whole: true, idsOnly }), { purpose: 'sync' });
  res.json({ messages: idsOnly ? messages : shortenSubjects(messages, accountId) });
}));

/** What an app that keeps every message of an account on the device asks for: the
 *  folders, all rows once, and from then on only what has changed. See server/appSync.js. */
app.get('/api/changes', wrap(async (req, res) => {
  await sendJson(req, res, await appSync.changes({ since: req.query.since, limit: req.query.limit }, { folderView, shortenSubjects }));
}));
app.post('/api/changes/rows', wrap(async (req, res) => {
  await sendJson(req, res, await appSync.rows(req.body || {}, { shortenSubjects }));
}));

/** What the app did while it was offline, each thing exactly once (server/appActions.js).
 *  "Later" is not an error of this server: no entry in anybody's log. */
app.post('/api/actions', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await appActions.perform(req.body)); }
  catch (e) {
    if (!e.later) throw e;
    log.info(`Action ${String(req.body?.id).slice(0, 8)} has to be tried again: ${e.message}`);
    res.status(503).json({ error: e.message, ...e.answer });
  }
}));
appActions.setHooks({
  flags: flagsAndMirror, mirrorFlags, move: moveAndMirror, mirrorMove, remove: deleteAndMirror, mirrorDelete,
  boxFolder: refileFolderFor, snoozeFolder: ensureSnoozeFolder,
  addReminder: addSnoozeReminderEvent, dropReminder: dropSnoozeCalendarEvent,
  wakeMove: (rec) => {
    const owner = listUsers().find((u) => u.username === rec.ownerUsername);
    if (!owner) throw Object.assign(new Error('The owner of that mailbox no longer exists'), { status: 410 });
    const { viewerKey } = currentUser();
    return runAsAccount({ id: owner.id, username: owner.username }, rec.accountId,
      () => snoozeWakeMove(viewerKey, rec, { markUnread: false }), { purpose: 'snooze' });
  },
});

/** The address that identifies "this newsletter" — see store.getUnsubscribes. */
function senderKeyOf(msg) {
  const from = msg?.from?.[0];
  const address = typeof from === 'string' ? from : from?.address;
  return String(address || '').trim().toLowerCase();
}

/**
 * Every message of one conversation, oldest first — the stacked reading pane
 * (app.js#openThread). Envelopes only, straight from the cache: each message's
 * body is fetched on expand through the ordinary message route, which is
 * already content-cached, so a long thread costs one request here and one per
 * message the user actually opens.
 *
 * `:threadId` is exactly the opaque key the listing handed out (a root
 * Message-ID, a provider conversation id, or the synthetic per-message key a
 * lone message gets) — never parsed here, only matched.
 */
app.get('/api/thread/:threadId', wrap(async (req, res) => {
  const threadId = decodeURIComponent(req.params.threadId);
  const folder = decodeURIComponent(req.query.folder || '');
  if (!folder) return res.status(400).json({ error: 'folder is required' });
  if (!config.cacheEnabled) return res.json({ messages: [] });
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const messages = cache.getThread(uKey, acc.id, threadId, threadScopeFolders(acc, uKey, folder));
  res.json({ messages, uidv: uidValidity.forList({ messages }, { accountId: acc.id, folder }) });
}));

/**
 * Unsubscribe from the newsletter a message came from (RFC 2369 / RFC 8058).
 *
 * Three shapes, and which one applies is decided HERE, from the message's own
 * headers — never from the request body. A client that could name the
 * destination could make this server POST anywhere, or send mail to anyone:
 *
 *   post — the sender published `List-Unsubscribe-Post: List-Unsubscribe=One-Click`,
 *          so an https POST is the whole transaction. Done here because a
 *          browser cannot POST cross-origin without the sender's permission.
 *   mail — a `mailto:` target: an unsubscribe mail sent from this account.
 *   open — an ordinary link, which the BROWSER opens (see app.js); this route
 *          never fetches it, since it is a page for a person to finish.
 *
 * Never automatic: only ever reached by pressing the button (see the banner in
 * app.js#buildMessageCard, and server/unsubscribe.js on why that matters).
 */
app.post('/api/message/:folder/:uid/unsubscribe', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const acc = accounts.currentAccount();
  const msg = await contentCache.getMessage(currentUser().userKey, acc.id, folder, uid);
  // Same fallback the reading pane was given, recomputed rather than trusted
  // from the request — a body link is method 'open', which the browser handles
  // itself, so this is only reached if something asks anyway.
  const info = msg.headers?.listUnsubscribe
    || (msg.html ? pickUnsubscribeAnchor(anchorsIn(msg.html)) : null);
  if (!info) return res.status(400).json({ error: 'This message offers no way to unsubscribe' });

  const sender = senderKeyOf(msg);
  // Written down under the SENDER, so every message from this newsletter says
  // so afterwards — not just the one the button was on. The outcome carries what
  // actually happened (the HTTP status, the address the mail went from), which
  // is what "it said it sent something, no idea what" was missing.
  const outcome = await performUnsubscribe(info, acc);
  userLog.record(currentUser().viewerKey, {
    level: 'info', category: 'send', message: `Unsubscribed from ${outcome.target}`,
    detail: msg.subject || null, accountId: acc.id, accountLabel: acc.label,
  });
  // 'open' — the client opens the link itself, synchronously in the click, so
  // no pop-up blocker eats it. Recorded all the same: it is the only kind whose
  // outcome nobody here can know, and saying "you opened this on the 27th" is
  // still better than offering the button as though nothing had happened.
  res.json({ ok: true, ...rememberUnsubscribe(sender, outcome) });
}));

/**
 * Answer a meeting invitation — accept, tentatively accept, or decline, with an
 * optional message to the organizer.
 *
 * The verb is the whole request; WHICH meeting is read off the message itself,
 * never taken from the caller, exactly like the unsubscribe and receipt routes
 * above. Exchange and Graph each perform the entire operation server-side (the
 * calendar entry and the reply to the organizer, together), which is what makes
 * this possible with no calendar of our own — full calendaring is a separate,
 * later thing.
 *
 * An IMAP or JMAP account has no such server-side operation: there the answer is
 * an iTIP METHOD:REPLY mail to the organizer (itip.js#answerByMail), and the
 * calendar entry is ours to make (invitations.js#fileAnswer). The invitation
 * itself stays in the mailbox.
 */
app.post('/api/message/:folder/:uid/invitation', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const { action, comment = '', sendResponse = true } = req.body || {};
  if (!['accept', 'tentative', 'decline'].includes(action)) {
    return res.status(400).json({ error: 'Unknown response' });
  }
  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const msg = await contentCache.getMessage(uKey, acc.id, folder, uid);
  // Re-read from the message rather than trusted from the request: the same
  // reasoning as the unsubscribe route, and it is also what stops an accept
  // being sent for something that is not an invitation at all.
  if (!isActionable(msg.invitation)) {
    return res.status(400).json({ error: 'This message is not a meeting invitation that can be answered' });
  }
  const answer = { action, comment: String(comment || '').slice(0, 4000), sendResponse: sendResponse !== false };
  const result = imap.canRespondToMeeting()
    ? await imap.respondToMeeting(folder, uid, answer)
    : await answerByMail({ acc, uKey: currentUser().viewerKey, msg, ...answer });

  // After the mail, so a failed send leaves nothing half done. A calendar that
  // cannot be reached does not undo the answer; the card says so.
  let filed = null;
  if (!imap.canRespondToMeeting() && msg.invitation.ical && msg.invitation.uid) {
    try { filed = await invitations.fileAnswer(currentUser().viewerKey, acc, msg, action); }
    catch (e) {
      log.scope('invitations').warn(`Could not file the answer in the calendar: ${e.message}`);
      filed = { did: 'failed', error: e.message };
    }
  }

  store.noteInvitationAnswer(answerKey(msg.invitation), action);
  userLog.record(currentUser().viewerKey, {
    level: 'info', category: 'send',
    message: `Meeting ${action}: ${msg.invitation.summary || msg.subject || ''}`.trim(),
    detail: msg.invitation.organizer?.address || null, accountId: acc.id, accountLabel: acc.label,
  });
  // Answering an invitation usually CONSUMES it — both Exchange and Graph move
  // the handled request to Deleted Items by default, the way Outlook does. The
  // backend reports which actually happened (`consumed`), because assuming it
  // is what got reported: the row stayed in the list, and opening it produced a
  // raw "ErrorItemNotFound — The specified object was not found in the store".
  //
  // A plain re-sync is not enough on its own either: the incremental pass adds
  // what is new, it does not notice what has gone. So the row is removed here,
  // exactly as a delete removes one.
  if (config.cacheEnabled) {
    const acctId = currentUserAccountId();
    cache.removeMessageContent(uKey, acctId, folder, uid);
    sync.noteLocalWrite(uKey, acctId, folder);
    if (result.consumed) {
      cache.adjustFolderCounts(uKey, acctId, folder, cache.removeMessages(uKey, acctId, folder, [uid]));
    }
    try { await sync.syncFolderNow(uKey, acc, folder); }
    catch (e) { log.warn(`Could not re-sync "${folder}" after answering an invitation:`, e.message); }
  }
  events.broadcastForAccount(uKey, currentUserAccountId());
  res.json({ ok: true, ...result, filed, invitation: result.consumed ? null : invitationView(msg) });
}));

/** The card's button for a change that did not happen by itself. */
app.post('/api/message/:folder/:uid/invitation/apply', wrap(async (req, res) => {
  const acc = accounts.currentAccount();
  const msg = await contentCache.getMessage(currentUser().userKey, acc.id, decodeURIComponent(req.params.folder), decodeURIComponent(req.params.uid));
  if (!msg.invitation?.ical || !msg.invitation.uid) return res.status(400).json({ error: 'This message is not a meeting invitation that can be answered' });
  const filed = await invitations.applyMail(currentUser().viewerKey, acc, msg);
  res.json({ ok: true, filed, invitation: invitationView(msg) });
}));

/**
 * Send a read receipt for one message (RFC 3798).
 *
 * Never automatic and never silent — the reading pane says who asked for it and
 * this only runs when the reader presses the button. That is a deliberate
 * position, not an omission: an automatic receipt tells a stranger who mailed
 * you that your address is live and being read, which is exactly what a sender
 * fishing for that would want.
 *
 * The receipt goes out from the account the message arrived in, addressed to
 * whatever the message's own Disposition-Notification-To header names — read
 * back off the message here rather than taken from the request, so a client
 * can't be talked into mailing an arbitrary third party.
 */
app.post('/api/message/:folder/:uid/receipt', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const acc = accounts.currentAccount();
  const msg = await contentCache.getMessage(currentUser().userKey, acc.id, folder, uid);
  const to = receiptAddressOf(msg.headers?.dispositionNotificationTo);
  if (!to) return res.status(400).json({ error: 'This message did not ask for a read receipt' });

  // The identity that owns this account, so the receipt comes from the address
  // the sender actually wrote to rather than whichever identity happens to be
  // the default.
  const identity = store.getIdentities().find((i) => i.accountId === acc.id) || null;
  const lang = store.getSettings().language || 'en';
  const raw = buildMdn({
    to,
    from: identity?.email || acc.email,
    fromName: identity?.name || '',
    originalSubject: msg.subject,
    originalMessageId: msg.messageId,
    originalDate: msg.date || null,
    originalTo: identity?.email || acc.email,
    lang,
    t: (key) => pushI18n.t(lang, key),
    messageId: `<mdn-${Date.now()}-${Math.random().toString(36).slice(2)}@hmelj>`,
  });
  await sendRawMessage({ accountId: acc.id, raw, to });

  // RFC 3503's marker, so every other client that opens this mailbox knows a
  // receipt has already gone out and doesn't offer to send a second one. Purely
  // best-effort: plenty of servers refuse custom keywords, and failing to
  // record it must not make a sent receipt look like a failure.
  try {
    await imap.setFlags(folder, [uid], { add: ['$MDNSent'] });
  } catch (e) {
    log.scope('receipt').debug(`Could not set $MDNSent on ${folder}/${uid}: ${e.message}`);
  }
  // The cached copy was parsed before the receipt went out and nothing ever
  // refreshes its flags, so the next open would ask for a second one.
  contentCache.addCachedFlag(currentUser().userKey, acc.id, folder, uid, '$MDNSent');
  userLog.record(currentUser().viewerKey, {
    level: 'info', category: 'send', message: `Read receipt sent to ${to}`,
    detail: msg.subject || null, accountId: acc.id, accountLabel: acc.label,
  });
  res.json({ ok: true, to });
}));

app.get('/api/message/:folder/:uid/headers', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  res.json(await imap.getMessageHeaders(folder, uid));
}));

/** "Save as EML" (the View-headers dialog) — the message's own raw source,
 * byte for byte as the server delivered it, so the saved file opens in any
 * mail client and stays a valid forensic copy of what arrived.
 *
 * `?name=` is the subject the client is already showing, used only for the
 * download's filename (contentDisposition() sanitizes it); no header parsing
 * happens here, and a missing/blank name just falls back to the uid. */
app.get('/api/message/:folder/:uid/eml', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const { source } = await imap.getMessageSource(folder, uid);
  const base = String(req.query.name || '').trim().replace(/[\r\n\/\\]+/g, ' ').trim().slice(0, 120) || `message-${uid}`;
  res.setHeader('Content-Type', 'message/rfc822');
  res.setHeader('Content-Disposition', contentDisposition('attachment', base + '.eml'));
  res.send(Buffer.isBuffer(source) ? source : Buffer.from(source));
}));

/** RFC 6266/5987 Content-Disposition value. The plain `filename=` parameter can
 * only carry ASCII, so a name with e.g. Slovenian diacritics needs the
 * `filename*=UTF-8''…` form alongside an ASCII-safe fallback for anything that
 * doesn't understand it. (This used to percent-encode into the plain parameter,
 * which every client took literally — "račun.pdf" saved as "ra%C4%8Dun.pdf".) */
function contentDisposition(kind, filename) {
  const name = filename || 'attachment';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/* ---------- attachment bytes ----------
 *
 * Both routes below hand back the bytes of one MIME part, and both used to pay
 * the full price for every single request: `imap.getAttachment` pulls the
 * message's ENTIRE raw source (base64, so ~1.33x everything attached) and runs
 * mailparser over all of it to pick out one part. Three attachments on one
 * message meant three of those; an HTML body with six inline images meant
 * twelve, because the cid route parses once to find the part and once to
 * extract it — and it re-did all of that every time the reading pane rebuilt
 * its frame, which a theme change alone is enough to cause.
 *
 * Two layers now stand in front of that work, both resting on the same fact:
 * for a given (account, folder, uid, part) these bytes are immutable.
 *
 *  1. The browser's own cache, via a strong ETag and a long private max-age —
 *     the only version of this that costs the server nothing at all.
 *  2. A bounded in-memory LRU (server/attachmentCache.js) behind it, for the
 *     second device, the emptied browser cache, and the Download button.
 *
 * `immutable` is not decoration here: without it a plain reload revalidates,
 * and answering "still fresh?" honestly needs the bytes in hand, which is the
 * expensive thing we are trying not to do. The length baked into the ETag
 * covers the one case where a uid could ever point at different bytes (a
 * server reusing uids after an expunge, which UIDVALIDITY exists to prevent).
 */
const attachBytes = createByteLru({ maxBytes: config.attachmentCacheBytes, maxEntries: 64 });
// Keyed by uid, like the two ledgers: which folder a message was filed from, and
// which draft answers what. A wrong entry there would move or open another
// message; without one both fall back to what they do for mail they never saw.
uidValidity.onRenumbered((uKey, accountId, folder) => {
  attachBytes.clear();
  const origins = store.getRefileOrigins();
  const gone = Object.keys(origins).filter((k) => k.startsWith(originKey(accountId, folder, '')));
  if (gone.length) store.saveRefileOrigins(dropOrigins(origins, gone));
  forgetDraftLink((table) => {
    for (const [k, v] of Object.entries(table)) {
      if ((v?.draftAccountId === accountId && v.draftFolder === folder)
        || (v?.original?.accountId === accountId && v.original.folder === folder)) delete table[k];
    }
  });
});

/** What the mail server did not hand over for reasons of its own is a 503 that says
 *  so: the app asks again then, and gives up on anything else. */
const orLater = (reading) => reading.catch((e) => { throw appActions.passing(e) ? appActions.later(e) : e; });

/** `produce()` only runs on a miss. Nothing is cached when the LRU is switched
 *  off (ATTACHMENT_CACHE_MB=0) or when a part somehow has no Buffer. */
const cachedAttachment = (key, produce) => orLater(readAttachment(key, produce));
async function readAttachment(key, produce) {
  if (!config.attachmentCacheBytes) return produce();
  const hit = attachBytes.get(key);
  if (hit) return hit;
  const a = await produce();
  if (Buffer.isBuffer(a?.content)) attachBytes.set(key, a, a.content.length);
  return a;
}

/** Sends one part, with the validator and freshness headers that let the next
 *  request never arrive. `inline: null` means "don't say" — the cid route
 *  serves into an <img> and has no filename worth offering. */
function sendAttachment(req, res, key, a, inline) {
  const content = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content || '');
  const etag = etagFor(key, content.length);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.setHeader('Content-Type', a.contentType || 'application/octet-stream');
  if (inline !== null) res.setHeader('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', attachmentName(a)));
  if (etagMatches(req.headers['if-none-match'], etag)) return res.status(304).end();
  // Explicit, so the viewer's progress bar has a total to count towards —
  // res.send would set it anyway, but this is load-bearing now, not incidental.
  res.setHeader('Content-Length', String(content.length));
  res.send(content);
}

app.get('/api/message/:folder/:uid/attachment/:index', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const index = parseInt(req.params.index, 10);
  const { userKey: uKey, accountId } = currentUser();
  const key = attachmentKey(uKey, accountId, folder, uid, index);
  const a = await cachedAttachment(key, () => imap.getAttachment(folder, uid, index));
  const type = a.contentType || 'application/octet-stream';
  // "inline" for anything the attachment viewer can actually preview
  // (image/video/audio/pdf) — Chrome's <embed type="application/pdf">
  // (and <img>/<video> in general) will otherwise be forced to download by
  // the browser regardless of what the element asks for.
  //
  // `?download=1` is the opposite intent, asked for explicitly: the viewer's
  // Download button and the mobile "hand it to the OS" path (see
  // attachmentViewer.js), where an inline PDF is exactly what we DON'T want —
  // a mobile browser would try to render it itself, and Android's WebView
  // renders it as a blank page.
  const previewable = /^(image|video|audio)\//.test(type) || type === 'application/pdf';
  sendAttachment(req, res, key, a, previewable && req.query.download !== '1');
}));

/**
 * The text of a legacy .doc, for the attachment viewer's preview.
 *
 * A Word 97-2003 file is an OLE compound document, not a zip of XML, so
 * nothing in the browser can render one the way docx-preview renders a .docx.
 * The honest choices are a text extraction or LibreOffice — half a gigabyte in
 * the image and a process per conversion — and for looking at what an
 * attachment says, the text is the useful nine tenths of it. The viewer labels
 * it as text-only rather than letting it pass for the document (see
 * loadDocText in public/js/attachmentViewer.js).
 *
 * Same key and same cache as the bytes route above, so previewing a .doc that
 * was already opened, downloaded or zipped costs nothing on the mail server.
 */
let WordExtractor = null;              // imported on the first .doc, never at boot
const DOC_TEXT_MAX = 2 * 1024 * 1024;  // ~a novel; past this nobody is reading it in a preview

app.get('/api/message/:folder/:uid/attachment/:index/text', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const index = parseInt(req.params.index, 10);
  const { userKey: uKey, accountId } = currentUser();
  const key = attachmentKey(uKey, accountId, folder, uid, index);
  const a = await cachedAttachment(key, () => imap.getAttachment(folder, uid, index));

  // Only this one format. Everything else the viewer previews it does itself,
  // in the browser, and this route is not a general-purpose text extractor.
  const type = String(a.contentType || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/msword' && !/\.doc$/i.test(a.filename || '')) {
    return res.status(400).json({ error: 'That attachment is not a Word 97-2003 document' });
  }

  if (!WordExtractor) {
    try {
      ({ default: WordExtractor } = await import('word-extractor'));
    } catch {
      // A server updated by pulling the code without running npm install. The
      // viewer shows this sentence over its Download button, which is a far
      // better answer than a 500 nobody can act on.
      return res.status(503).json({ error: 'This server cannot read .doc files yet — it needs npm install' });
    }
  }

  const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content || '');
  let doc;
  try {
    doc = await new WordExtractor().extract(buf);
  } catch (e) {
    // A truncated or not-really-Word file. 422, not 500: nothing is broken
    // here, the document is.
    log.warn(`.doc text extraction failed for ${a.filename || index}: ${e.message}`);
    return res.status(422).json({ error: 'This .doc file could not be read' });
  }

  // \r-only line breaks are what Word actually writes; left alone they render
  // as one endless paragraph. The NUL and the field markers are Word's own
  // in-band control characters, not text anybody put there.
  let text = String(doc.getBody() || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trimEnd();
  const truncated = text.length > DOC_TEXT_MAX;
  if (truncated) text = text.slice(0, DOC_TEXT_MAX);

  // Same reasoning as the bytes route: for a given part this cannot change.
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.json({ text, truncated });
}));

/**
 * Every attachment on one message, as a single .zip.
 *
 * Zipped on the server rather than in the browser because the parts are only
 * on the server: each one is a separate IMAP/Graph/EWS fetch, and doing that
 * from the client would mean N requests, N copies in the tab's memory, and a
 * zip built in JavaScript on a phone. Here they are fetched through the same
 * cache a single download uses, so a second "download all" after opening a few
 * of them costs nothing extra.
 *
 * Embedded images are excluded. A newsletter is routinely twenty of them — the
 * logo, the spacer gifs, the social icons — and nobody asking for "the
 * attachments" means those; they are part of the message body, and the chips
 * this button sits beside do not list them either.
 */
app.get('/api/message/:folder/:uid/attachments.zip', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const { userKey: uKey, accountId } = currentUser();
  const msg = await orLater(contentCache.getMessage(uKey, accountId, folder, uid));
  // EXACTLY the set the reading pane shows as chips, which is `inlineUsed` and
  // not `inline` — see messageParse.js for why those differ: some senders
  // (Gmail's own Sent copies among them) fail to mark an embedded image
  // inline, so `inline` alone both misses real embeds and can exclude a
  // genuine attachment. Using the other one here would put files in the
  // archive that the message does not list, or leave out ones it does.
  const wanted = (msg?.attachments || []).filter((a) => !a.inlineUsed);
  if (!wanted.length) return res.status(404).json({ error: 'That message has no attachments' });

  const files = [];
  for (const a of wanted) {
    const key = attachmentKey(uKey, accountId, folder, uid, a.index);
    // Sequential, sharing the account's one connection — the same reason
    // sweepLive walks folders one at a time rather than in parallel.
    const got = await cachedAttachment(key, () => imap.getAttachment(folder, uid, a.index));
    files.push({
      name: attachmentName(a) || `attachment-${a.index}`,
      data: Buffer.isBuffer(got.content) ? got.content : Buffer.from(got.content || ''),
      date: msg.date ? new Date(msg.date) : new Date(),
    });
  }

  const archive = zipSync(files);
  // Named after the message, so a folder full of these is still navigable —
  // "attachments.zip" five times over is not. safeEntryName is doing filename
  // duty here rather than entry duty, which is the same job.
  const stem = safeEntryName(msg?.subject || 'attachments', 'attachments').slice(0, 80).trim() || 'attachments';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', contentDisposition('attachment', `${stem}.zip`));
  res.setHeader('Content-Length', String(archive.length));
  // Deliberately not cached: it is built from parts that are, and an archive
  // is a one-off download rather than something a page re-requests.
  res.setHeader('Cache-Control', 'no-store');
  res.send(archive);
}));

app.get('/api/message/:folder/:uid/cid/:cid', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const uid = decodeURIComponent(req.params.uid);
  const cid = decodeURIComponent(req.params.cid);
  const { userKey: uKey, accountId } = currentUser();
  const key = attachmentKey(uKey, accountId, folder, uid, cid, 'cid');
  let missing = false;
  const a = await cachedAttachment(key, async () => {
    const msg = await imap.getMessage(folder, uid);
    const target = msg.attachments.find((x) => x.cid === cid);
    if (!target) { missing = true; return { content: null }; }
    return imap.getAttachment(folder, uid, target.index);
  });
  if (missing) return res.status(404).end();
  sendAttachment(req, res, key, a, null);
}));

/**
 * Where the message a notification is about is by now: { folder, uid }, or null.
 *
 * The notification names a folder and a uid, and both may be out of date by the
 * time its button is pressed: filed on the phone, moved by a filter, a folder
 * renumbered. Another message can have that uid then, so nothing is done to it
 * before its Message-ID has been compared. On IMAP the server is asked, folder by
 * folder with the likely ones first; the other backends answer from the cache.
 */
async function whereIsNow(folder, uid, messageId) {
  const { userKey: uKey } = currentUser();
  const acc = accounts.currentAccount();
  const id = normalizeId(messageId);
  const cached = () => cache.locateNotified(uKey, acc.id, folder, uid, id);
  if (!imap.canFindByMessageId()) {
    const known = cached();
    if (known) return known;
    await sync.syncAccountNow(uKey, acc).catch((e) => log.debug(`Sync before a notification action: ${e.message}`));
    return cached();
  }
  const here = await imap.describeMessages(folder, [uid]).catch(() => null);
  if (here?.get(Number(uid))?.messageId === id) return { folder, uid: Number(uid) };
  let folders = cache.getFolders(uKey, acc.id);
  if (!folders.length) folders = await imap.listFolders();
  // Sent and Drafts hold one's own copy, never the message that came in.
  const last = (f) => (f.path === acc.trashFolder || ['\\Trash', '\\Junk'].includes(f.specialUse) ? 2 : f.specialUse === '\\All' ? 1 : 0);
  const rest = folders.filter((f) => ![acc.sentFolder, acc.draftsFolder].includes(f.path) && !['\\Sent', '\\Drafts'].includes(f.specialUse))
    .sort((a, b) => last(a) - last(b)).map((f) => f.path);
  for (const path of new Set([cached()?.folder, folder, 'INBOX', ...rest].filter(Boolean))) {
    const found = await imap.uidOfMessageId(path, id).catch((e) => { log.debug(`${path}: ${e.message}`); return null; });
    if (found != null) return { folder: path, uid: found };
  }
  return null;
}

// flags / actions on messages
//
// Each handler mirrors its change into the cache right after the IMAP call
// succeeds (guarded by cacheEnabled) — otherwise the very next read of this
// folder comes straight back from the cache, which the background poller
// only refreshes every ~2min (incrementally) or ~20min (full reconcile),
// making writes look reverted/ignored in the UI even though they landed on
// the server. The poller remains authoritative for drift from OTHER clients
// (Roundcube, phone apps, etc.) — this is only for writes made through here.
async function flagsAndMirror(folder, uids, { add = [], remove = [] }) {
  const result = await imap.setFlags(folder, uids, { add, remove });
  mirrorFlags(folder, uids, { add, remove });
  return result;
}
/** What setFlags has done, in the cache. */
function mirrorFlags(folder, uids, { add = [], remove = [] }) {
  if (config.cacheEnabled) {
    const uKey = currentUser().userKey, acctId = currentUser().accountId;
    // Before anything else: this folder now has a change of OURS in it, which
    // is what stops a background sync reading around us from writing a stale
    // flag set or unread count back over it (see sync.js#noteLocalWrite).
    sync.noteLocalWrite(uKey, acctId, folder);
    // \Seen changes shift the folder's unread badge — apply that shift now
    // instead of leaving the sidebar/folder-list count stale until the next
    // full poll (up to ~20min). applyFlags reports how many messages actually
    // changed read state (see there); a no-op re-mark returns a zero delta.
    cache.adjustFolderCounts(uKey, acctId, folder, cache.applyFlags(uKey, acctId, folder, uids, { add, remove }));
    // The badge counter and the rows it's meant to describe live in different
    // tables, so where the cache provably covers the whole folder, make them
    // agree rather than trusting the running delta. Almost always a no-op —
    // and a no-op by design where the folder is bigger than the cache window.
    const fixed = cache.reconcileFolderCounts(uKey, acctId, folder);
    if (fixed) log.debug(`Unread counter for ${folder} disagreed with the cached rows (${fixed.from} → ${fixed.to}) — corrected`);
  }
}

app.post('/api/messages/:folder/flags', wrap(async (req, res) => {
  let folder = decodeURIComponent(req.params.folder);
  const { add = [], remove = [] } = req.body;
  let { uids } = req.body;
  if (req.body.messageId) {
    const at = await whereIsNow(folder, uids?.[0], req.body.messageId);
    if (!at) return res.json({ ok: true, gone: true });
    folder = at.folder; uids = [at.uid];
  }
  const result = await flagsAndMirror(folder, uids, { add, remove });
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId()); // tells this user's (and every shared-account grantee's) other open tabs/devices to reconcile now, instead of waiting on their own next poll
  res.json(result);
}));
/**
 * One folder move, mirrored into the cache. Shared by the plain /move route and
 * the Junk/Archive filing below, which is several moves in a row and must not
 * re-implement any of this.
 */
/**
 * Brings a folder's cached counts up to date after messages LEFT it.
 *
 * `removed` is removeMessages' answer, which is measured from the rows the
 * cache holds — and for a folder that is never synced (Junk, Trash, Drafts:
 * scope.js#EXCLUDED_SPECIAL_USE) it holds none, so the delta comes back 0 and
 * the badge stays where it was. "Not spam" in Junk left Junk's unread count
 * standing until the next background STATUS, and every reconcile in between
 * painted the stale number back over the client's own optimistic -1.
 *
 * When the cache accounted for every message, its delta is exact and free.
 * When it didn't, the server is asked (one STATUS); only if that fails is the
 * partial delta used, as the best number available.
 */
async function settleSourceCounts(uKey, acctId, folder, uids, removed) {
  if (Math.abs(removed.totalDelta || 0) >= (uids?.length || 0)) {
    cache.adjustFolderCounts(uKey, acctId, folder, removed);
    return;
  }
  const status = await imap.folderStatus(folder).catch(() => null);
  if (status) cache.setFolderCounts(uKey, acctId, folder, status);
  else cache.adjustFolderCounts(uKey, acctId, folder, removed);
}

/** Thrown away by hand: a window that still has it open is told, and asked
 *  before it sends it (server/draftFates.js). */
function noteDraftsDiscarded(folder, uids) {
  const { userKey: uKey, accountId } = currentUser();
  if (folder !== accounts.getAccount(accountId)?.draftsFolder) return;
  for (const draftId of draftFates.noteDiscarded(uKey, accountId, uids)) events.draftFate(uKey, accountId, { draftId, state: 'discarded', at: Date.now() });
}

async function moveAndMirror(folder, uids, target, { filed = false } = {}) {
  const result = await imap.moveMessages(folder, uids, target);
  await mirrorMove(folder, uids, target, result, { filed });
  return result;
}
/** What a move has done, in everything Hmelj keeps about the two folders. */
async function mirrorMove(folder, uids, target, result, { filed = false } = {}) {
  if (filed) noteFiled(target, result?.uidMap);
  if (target === accounts.getAccount(currentUserAccountId())?.trashFolder) noteDraftsDiscarded(folder, uids);
  if (config.cacheEnabled) {
    const uKey = currentUser().userKey, acctId = currentUser().accountId;
    sync.noteLocalWrite(uKey, acctId, folder);
    sync.noteLocalWrite(uKey, acctId, target);
    analytics.noteMoved(uKey, acctId, folder, uids, target, result?.uidMap);
    mailIndex.soon(acctId, target);
    await settleSourceCounts(uKey, acctId, folder, uids, cache.removeMessages(uKey, acctId, folder, uids, { target }));
    // The destination doesn't self-heal until the next background sync tick
    // otherwise — a moved message gets a new UID there, which the poller's
    // incremental "anything newer?" pass would eventually pick up, but
    // "eventually" (up to config.syncIntervalMs later) is exactly the bug
    // this fixes: opening the destination folder right after moving showed
    // it as still not there. Force that folder's sync now instead of
    // waiting on the next tick.
    try {
      await sync.syncFolderNow(uKey, accounts.currentAccount(), target);
    } catch (e) { log.warn(`Could not sync destination folder "${target}" after move:`, e.message); }
  }
}

app.post('/api/messages/:folder/move', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  // `undo`: back to where they just were, which is not new mail (filters.js#noteFiled).
  const result = await moveAndMirror(folder, req.body.uids, req.body.target, { filed: req.body.undo === true });
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json(result);
}));

/**
 * Mark as spam / not spam, archive / unarchive — one route, because they are
 * the same operation with a different destination.
 *
 * `box` is 'junk' or 'archive' and names a PER-ACCOUNT folder setting; the
 * destination is never taken from the request, so this cannot be talked into
 * moving mail somewhere of the caller's choosing that /move wouldn't already
 * allow. An account with no such folder configured is a 400 — the client hides
 * the menu entries in that case, and this is the backstop.
 *
 * Going out, where each message came from is written down (server/refile.js);
 * coming back, that is what decides the destination, one move per remembered
 * folder, with the Inbox for anything unrecorded. So "not spam" on a message
 * the server's own filter put in Junk — never in the ledger, and the common
 * case — still does the obvious thing.
 *
 * Into the Archive, a filter may send a message to a folder of its own
 * (server/archiveRules.js), hence possibly several moves in the answer; what is
 * in a folder inside the Archive counts as archived.
 */
app.post('/api/messages/:folder/refile', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const { uids = [], box, revert = false } = req.body || {};
  if (!isBox(box)) return res.status(400).json({ error: 'Unknown destination' });
  if (!Array.isArray(uids) || !uids.length) return res.status(400).json({ error: 'No messages given' });

  const acc = accounts.currentAccount();
  // currentUser().userKey is already the owner's, for a shared account — the
  // same key the cached folder list is stored under.
  const home = refileFolderFor(acc, box, currentUser().userKey);
  if (!home) {
    return res.status(400).json({ error: box === 'junk' ? 'No Junk folder is set for this account' : 'No Archive folder is set for this account' });
  }
  const acctId = currentUserAccountId();

  let plan = null;
  if (revert) {
    const ledger = store.getRefileOrigins();
    plan = planReturn(uids, (uid) => recallOrigin(ledger, acctId, folder, uid), HOME_FALLBACK)
      // Whatever a stale entry claims, a message cannot be moved to the folder
      // it is already in — that is an IMAP error, not a no-op.
      .filter((g) => g.target !== folder);
    if (!plan.length) return res.status(400).json({ error: 'These messages are already there' });
  } else {
    if (folder === home || (box === 'archive' && archiveRules.isArchived(acc, folder))) return res.status(400).json({ error: 'These messages are already there' });
    if (box === 'junk') plan = [{ target: home, uids }];
  }

  let already = 0; // of Gmail's All Mail: in the Archive before
  const moves = plan ? [] : await archiveRules.file(folder, uids, home, (some, target) => moveAndMirror(folder, some, target, { filed: true }), { onAlready: (list) => { already = list.length; } });
  for (const g of plan || []) {
    const r = await moveAndMirror(folder, g.uids, g.target, { filed: req.body.undo === true });
    moves.push({ target: g.target, uids: g.uids, uidMap: r.uidMap || null, validity: r.validity });
  }

  // The ledger, after the fact: only messages that really moved are recorded,
  // and a message that has come back is forgotten outright so a uid the server
  // reuses later can never resolve to a stale answer.
  if (revert) {
    store.saveRefileOrigins(dropOrigins(store.getRefileOrigins(), uids.map((u) => originKey(acctId, folder, u))));
  } else {
    const entries = [];
    for (const m of moves) {
      for (const u of m.uids) {
        // No uidMap means nothing can be written down for that message, and it
        // comes back to the Inbox instead. All three backends do return one
        // (IMAP's COPYUID, EWS's new ItemIds, Graph's moved message) — an IMAP
        // server without UIDPLUS is the case that doesn't.
        const landed = m.uidMap?.[u];
        if (landed !== undefined) entries.push({ accountId: acctId, folder: m.target, uid: landed, from: folder });
      }
    }
    if (entries.length) store.saveRefileOrigins(noteOrigins(store.getRefileOrigins(), entries));
  }

  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json({ ok: true, box, revert: !!revert, moves, ...(already ? { already } : {}) });
}));
/* ---------- snooze (server/snooze.js) ----------
 *
 * "Take this out of my Inbox and bring it back at 08:00 on Monday." The message
 * really moves, into a per-account folder created on first use — see snooze.js's
 * header for why hiding it locally was not good enough.
 */

/**
 * The account's snooze folder, created if it is not there yet.
 *
 * The name is written back onto the account the first time one is made, so a
 * server that reports the folder under a different path than we asked for
 * (namespace prefixes like `INBOX.Snoozed` are normal on Courier and older
 * Dovecot setups) is recorded as IT sees it, not as we guessed. Everything
 * afterwards — the move, the wake, the sidebar — uses the stored name.
 */
async function ensureSnoozeFolder(acc, uKey) {
  if (acc.snoozeFolder) return acc.snoozeFolder;
  const existing = (config.cacheEnabled ? cache.getFolders(uKey, acc.id) : [])
    // Someone may already have a folder by that name from another client. Match
    // case-insensitively and on the LAST path segment, so `INBOX.Snoozed` and
    // `Snoozed` both count as one rather than producing a second.
    .find((f) => (f.path || '').split(/[./\\]/).pop().toLowerCase() === snooze.DEFAULT_SNOOZE_FOLDER.toLowerCase());
  let name = existing?.path;
  if (!name) {
    const created = await imap.createFolder(snooze.DEFAULT_SNOOZE_FOLDER);
    // ImapFlow reports the path the server actually used; EWS/Graph echo the
    // name back. Fall back to what we asked for if a backend says nothing.
    name = created?.path || created?.name || snooze.DEFAULT_SNOOZE_FOLDER;
    // Same reason as POST /api/folders: without this the folder is real and
    // holds the snoozed mail, but the sidebar cannot see it until the next
    // background poll.
    await refreshFolderCache();
    log.info(`Created snooze folder "${name}" for account ${acc.id}`);
  }
  accounts.updateAccountFields(acc.id, { snoozeFolder: name });
  return name;
}

/**
 * Snoozes one or more messages: move them out, then write down the promise.
 *
 * The move happens here rather than in snooze.js because this is where the
 * account is resolved and where moveAndMirror already keeps the cache honest —
 * doing it there would mean a second copy of all of that.
 */
app.post('/api/messages/:folder/snooze', wrap(async (req, res) => {
  const folder = decodeURIComponent(req.params.folder);
  const { uids = [], wakeAt, addCalendar = false, calendarId = null, envelope = null } = req.body || {};
  if (!Array.isArray(uids) || !uids.length) return res.status(400).json({ error: 'No messages given' });
  // Validated with snooze.js's own check, and BEFORE anything moves. Two
  // separate mistakes were possible here and this closes both: `Number(null)`
  // is 0, which is finite, so a null time passed a bare Number.isFinite test —
  // and because the move happened first, a request that snooze.remember() then
  // refused had ALREADY taken the message out of the Inbox, leaving it parked
  // in the snooze folder with nothing recorded to bring it back.
  let when;
  try { when = snooze.validTime(wakeAt); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

  const acc = accounts.currentAccount();
  const uKey = currentUser().userKey;
  const viewerKey = currentUser().viewerKey;
  const target = await ensureSnoozeFolder(acc, uKey);
  if (folder === target) return res.status(400).json({ error: 'These messages are already snoozed' });

  // Read the envelopes BEFORE the move: afterwards these uids name nothing, and
  // the record needs a subject to show in the list and a Message-ID to find the
  // message by if its uid turns out to have changed under us.
  const before = new Map();
  if (config.cacheEnabled) {
    for (const m of cache.getMessagesByUids(uKey, acc.id, folder, uids)) {
      before.set(String(m.uid), { ...m, messageId: cache.rawRow(uKey, acc.id, folder, m.uid)?.message_id });
    }
  }

  const moved = await moveAndMirror(folder, uids, target);
  // Snoozed once more: dealt with for now, until the new time.
  const standing = returned.takeFor(viewerKey, acc.id, folder, uids);
  const out = [];
  // Reported once even when several messages were snoozed at once: the reason
  // is the same for all of them, and three identical toasts is noise.
  let calendarError = null;
  for (const uid of uids) {
    // The cache first, then whatever the browser was looking at when it asked.
    // The cache is the better source (a real envelope, per uid) but it is not
    // always there: a message that has just been woken carries a brand-new uid
    // that no sync has seen yet, and one outside the cached window was never
    // stored at all. Falling back to the row the user right-clicked is exactly
    // as accurate for the one message they meant, and is the difference between
    // a snooze that remembers what it is about and one recorded as "(no
    // subject)" from "—".
    const cached = before.get(String(uid));
    const env = cached || {
      subject: envelope?.subject || '',
      from: { name: envelope?.fromName || '', address: envelope?.fromAddr || '' },
    };
    // No uidMap means the server has no UIDPLUS: the record still gets written,
    // with a null uid, and the wake finds the message by Message-ID instead.
    const landed = moved.uidMap?.[uid];
    let calendar = { calendarId: null, calendarUid: null };
    if (addCalendar) {
      try {
        calendar = await addSnoozeReminderEvent(viewerKey, env, when, {
          accountId: acc.id, calendarId, accountLabel: acc.label, sleepingIn: target, returnsTo: folder,
        });
      }
      catch (e) {
        // The snooze itself has already happened and must stand — moving the
        // mail is the part that was asked for, and undoing it because a
        // calendar refused an event would be the worse failure.
        //
        // But it must not be SILENT, which it was: a log.warn goes to the
        // server's terminal, and the person who ticked "remind me" was told
        // nothing at all and found out on the day the reminder did not arrive.
        // It goes to their own log (Settings › Log) and back in the response,
        // which the browser shows as a toast.
        log.warn('Could not add the calendar reminder for a snoozed message:', e.message);
        calendarError = e.message || 'The calendar reminder could not be created';
        try {
          userLog.record(viewerKey, {
            level: 'warn',
            category: 'calendar',
            message: `Snoozed the message, but the calendar reminder could not be created: ${calendarError}`,
            detail: env.subject || '',
            accountId: acc.id,
          });
        } catch { /* logging a failure must never become a second failure */ }
      }
    }
    out.push(snooze.remember(viewerKey, {
      accountId: acc.id,
      // For a shared account the mailbox is someone else's, and the wake has to
      // run as its owner — see the field's comment in snooze.js. Asked by key:
      // the account record is the owner's own here and says nothing of sharing.
      ownerUsername: listUsers().find((u) => userKey(u.username) === uKey)?.username || currentUser().username,
      fromFolder: folder,
      snoozeFolder: target,
      uid: landed !== undefined ? landed : null,
      uidv: moved.validity || null,
      messageId: env.messageId || null,
      subject: env.subject || '',
      fromAddr: env.from?.address || '',
      fromName: env.from?.name || '',
      wakeAt: when,
      returnedSince: standing.get(String(uid)) || null,
      ...calendar,
    }));
  }
  events.broadcastForAccount(uKey, acc.id);
  res.json({ ok: true, folder: target, snoozed: out, ...(calendarError ? { calendarError } : {}) });
}));

/**
 * The optional calendar entry: an event at the wake time, with an alarm at zero
 * minutes so the existing reminder ticker (server/calendarReminders.js) delivers
 * the notification without this needing a second timer of its own.
 *
 * Targets the first writable calendar. Deliberately does NOT auto-create a local
 * calendar source: that would be a surprising side effect of ticking a checkbox
 * on a mail message, and a person with no calendar configured is better told
 * than quietly given one.
 */
function writableCalendarsFor(viewerKey) {
  return calendarStore.listCalendarsFor(viewerKey)
    .filter((c) => c.writable && !c.readOnly && c.enabled && c.sourceEnabled);
}

async function addSnoozeReminderEvent(viewerKey, env, when, {
  accountId = null, calendarId = null, accountLabel = '', sleepingIn = '', returnsTo = '',
} = {}) {
  const writable = writableCalendarsFor(viewerKey);
  // In order: the calendar the browser asked for (it offered the user a choice,
  // so that choice wins), then one belonging to the same MAIL ACCOUNT as the
  // message, then nothing.
  //
  // That middle step is the point. It used to take the first writable calendar
  // in the list, which is an arbitrary answer — a follow-up on a work message
  // landed in whichever calendar happened to sort first, quite possibly a
  // personal one. A calendar source records the account it signs in through
  // (calendarStore#listCalendarsFor), so the two can simply be matched.
  const cal = (calendarId && writable.find((c) => c.id === calendarId))
    || (accountId && writable.find((c) => c.accountId === accountId))
    || null;
  if (!cal) {
    throw Object.assign(new Error(writable.length
      ? 'No calendar is attached to that mail account — pick one to put the reminder in'
      : 'No writable calendar is configured'), { status: 400 });
  }
  // The subject IS the title. A calendar entry that says only "Follow up on a
  // message" is a reminder you cannot act on without going to look for what it
  // meant — which is most of the value gone. Trimmed, because a mail subject can
  // run to a paragraph and a calendar grid shows one line.
  const subject = String(env.subject || '').trim();
  // In the reader's language: it is read in their calendar, often on a phone
  // that has never seen Hmelj.
  const lang = store.getSettingsFor(viewerKey).language || 'en';
  const tr = (key) => pushI18n.t(lang, key);
  const place = (path) => (String(path).toUpperCase() === 'INBOX' ? tr('Inbox') : path);
  const summary = subject
    ? `${tr('Follow up')}: ${subject.length > 120 ? `${subject.slice(0, 117)}…` : subject}`
    : tr('Follow up on a message');
  const who = env.from?.name || env.from?.address || '';
  const result = await calendarWrite.createEventFor(viewerKey, cal.id, {
    summary,
    start: when,
    end: when + 30 * 60000,
    // Everything needed to recognise it a week later: who it was from, what it
    // was called, and where the message actually is.
    //
    // Both folders, present AND future tense, because this is read at two very
    // different moments. Opening the event today, the message is NOT in the
    // inbox — it is asleep in the snooze folder, which is exactly what the
    // first version of this line got wrong by promising it was already back.
    description: [
      subject ? `${tr('Subject')}: ${subject}` : null,
      who ? `${tr('From')}: ${who}` : null,
      sleepingIn && returnsTo
        ? tr('Snoozed in Hmelj: waiting in {folder} until then, when it moves back to {target}.')
          .replace('{folder}', () => `"${sleepingIn}"${accountLabel ? ` (${accountLabel})` : ''}`)
          .replace('{target}', () => `"${place(returnsTo)}"`)
        : tr('Snoozed in Hmelj.'),
    ].filter(Boolean).join('\n'),
    reminders: [0],
  }, writeDeps());
  await afterCalendarWrite(viewerKey, cal.id);
  return { calendarId: cal.id, calendarUid: result?.uid || null };
}

app.get('/api/snoozed', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(snooze.list(currentUser().viewerKey));
});

/** Bring one back NOW, ahead of its time. */
app.post('/api/snoozed/:id/wake', wrap(async (req, res) => {
  const viewerKey = currentUser().viewerKey;
  const rec = snooze.get(viewerKey, req.params.id);
  const owner = listUsers().find((u) => u.username === rec.ownerUsername);
  if (!owner) return res.status(410).json({ error: 'The owner of that mailbox no longer exists' });
  const moved = await runAsAccount({ id: owner.id, username: owner.username }, rec.accountId,
    () => snoozeWakeMove(viewerKey, rec, { markUnread: false }), { purpose: 'snooze' });
  snooze.forget(viewerKey, rec.id);
  // Fetched back by hand is not "came back": it takes its place by date. Only
  // the Undo of a snooze that took it off the top of the list puts it there
  // again, as it was.
  if (req.body?.undo && rec.returnedSince && !moved.gone) {
    returned.remember(viewerKey, {
      accountId: rec.accountId, ownerUsername: rec.ownerUsername, folder: rec.fromFolder, uid: moved.uid,
      messageId: moved.messageId || rec.messageId, starred: moved.starred, since: rec.returnedSince,
    });
  }
  await dropSnoozeCalendarEvent(viewerKey, rec);
  res.json({ ok: true, ...moved });
}));

/** Ticked off at the top of the list (server/returned.js), and its Undo. The
 *  records are the caller's own, whoever the mailbox belongs to. */
app.post('/api/returned/done', (req, res) => {
  res.json({ ok: true, count: returned.settle(currentUser().viewerKey, req.body?.ids) });
});
app.post('/api/returned/restore', (req, res) => {
  res.json({ ok: true, count: returned.restore(currentUser().viewerKey, req.body?.ids) });
});

/**
 * Is a message held at the top of the list still in its folder, although the
 * cache does not have it? Then its row is put back. Runs in the account's
 * context (server/returned.js#recheck).
 */
async function returnedIsStillThere(rec) {
  const read = async (uid) => {
    const [flags] = uid == null ? [] : await imap.refreshFlags(rec.folder, [uid]);
    if (!flags || flags.gone || flags.deleted) return null;
    const msg = await imap.getMessage(rec.folder, uid);
    const messageId = normalizeId(msg.messageId);
    // After a rebuilt mailbox the same number can be another message.
    return rec.messageId && messageId && messageId !== rec.messageId ? null : { uid, flags, msg, messageId };
  };
  const found = await read(rec.uid)
    || (rec.messageId && imap.canFindByMessageId() ? await read(await imap.uidOfMessageId(rec.folder, rec.messageId)) : null);
  if (!found) return false;
  const { uid, flags, msg, messageId } = found;
  const ownerKey = userKey(rec.ownerUsername);
  const specialUse = cache.getFolders(ownerKey, rec.accountId).find((f) => f.path === rec.folder)?.specialUse || null;
  cache.upsertMessages(ownerKey, rec.accountId, rec.folder, specialUse, [{
    ...flags, uid, subject: msg.subject, from: msg.from?.[0] || null, to: msg.to || [], date: msg.date,
    hasAttachment: !!msg.attachments?.some((a) => !a.inline), messageId,
    threadKey: threadKeyFrom({ messageId: msg.messageId, inReplyTo: msg.inReplyTo, references: msg.references }),
  }]);
  return true;
}

/** Move one to a different time, leaving the message where it is. */
app.patch('/api/snoozed/:id', wrap(async (req, res) => {
  res.json(snooze.resnooze(currentUser().viewerKey, req.params.id, req.body?.wakeAt));
}));

/**
 * The move back. Runs under the account OWNER's context, both from the tick and
 * from the route above — everything it touches (the mailbox, the cache) is the
 * owner's, not the snoozer's.
 *
 * Returns `{gone:true}` when the message is not in the snooze folder any more:
 * somebody filed it by hand or deleted it, which is a decision rather than a
 * failure, and putting a copy back in the Inbox would undo it.
 */
async function snoozeWakeMove(uKey, rec, { markUnread = true } = {}) {
  const ownerKey = currentUser().userKey;
  let { uid } = rec;
  // Renumbered since: the uid is worthless, and only the Message-ID can say which
  // message was meant.
  const stale = () => !!rec.uidv && ![null, rec.uidv].includes(uidValidity.current(ownerKey, rec.accountId, rec.snoozeFolder));
  // Confirm the uid is still what the record thinks. A snooze can sit for
  // months, and in that time another client may have moved things around the
  // folder; the Message-ID is what survives that, so it is the fallback.
  const stillThere = uid != null && config.cacheEnabled && !stale()
    && cache.getMessagesByUids(ownerKey, rec.accountId, rec.snoozeFolder, [uid]).some((m) => !rec.messageId || !m.messageId || m.messageId === rec.messageId);
  if (!stillThere && rec.messageId && config.cacheEnabled) {
    // Re-sync first: the cache may simply never have seen the folder, which is
    // not the same as the message being gone.
    try { await sync.syncFolderNow(ownerKey, accounts.getAccount(rec.accountId), rec.snoozeFolder); }
    catch (e) { log.debug(`Could not re-sync ${rec.snoozeFolder} before waking: ${e.message}`); }
    const found = cache.findByMessageId(ownerKey, rec.accountId, rec.snoozeFolder, rec.messageId);
    // Not among what the cache holds of it: ask the server, or trust the uid where
    // that cannot be asked (and does not number its messages either).
    uid = found?.uid ?? (imap.canFindByMessageId() ? await imap.uidOfMessageId(rec.snoozeFolder, normalizeId(rec.messageId)) : uid);
  } else if (uid != null && stale()) {
    throw uidValidity.renumberedError(); // nothing to recognise it by: say where it is rather than move another one
  }
  if (uid == null) return { gone: true };

  // Its row, before the move takes it out of the cache: see placeRow below.
  const row = config.cacheEnabled ? cache.rawRow(ownerKey, rec.accountId, rec.snoozeFolder, uid) : null;
  // Held to the value it was noted under, unless it has just been looked up.
  const moved = await uidValidity.holdTo(rec.accountId, rec.snoozeFolder, uid === rec.uid && !stale() ? rec.uidv : null,
    () => moveAndMirror(rec.snoozeFolder, [uid], rec.fromFolder));
  const landed = moved.uidMap?.[uid];
  // Back as UNREAD — but only when the clock brought it back. That is the whole
  // point of a snooze: it asks for attention at the chosen time, and a message
  // that reappears already-read is one nothing will draw the eye to.
  //
  // Pressing "Bring it back now" is the opposite case. You are looking at the
  // message, you have decided to deal with it, and marking it unread on the way
  // in is the app arguing with you — reported exactly that way. There the read
  // state is left however it was.
  if (markUnread && landed !== undefined) {
    try { await imap.setFlags(rec.fromFolder, [landed], { remove: ['\\Seen'] }); }
    catch (e) { log.debug(`Could not mark a woken message unread: ${e.message}`); }
    if (config.cacheEnabled) cache.applyFlags(ownerKey, rec.accountId, rec.fromFolder, [landed], { remove: ['\\Seen'] });
  }
  // Re-read the folder it landed in, the same way a send re-reads Sent
  // (smtpClient.js). Without it the cache is left in two minds: the unread
  // COUNT has moved — the message came back unread, which is the point — while
  // the row it counts may not be in the cache at all yet, because the move gave
  // it a new uid the last sync never saw. The badge then says 1 and the unread
  // filter shows nothing, which is exactly what it looked like.
  //
  // Best-effort: the message HAS come back, and a stale cache is a smaller
  // failure than an error on a wake nobody was watching.
  if (config.cacheEnabled) {
    try { await sync.syncFolderNow(ownerKey, accounts.getAccount(rec.accountId), rec.fromFolder); }
    catch (e) { log.debug(`Could not re-sync ${rec.fromFolder} after waking: ${e.message}`); }
    // That sync reads the newest messages by DATE, and one that slept for three
    // weeks may well not be among them.
    if (row && landed !== undefined) {
      const specialUse = cache.getFolders(ownerKey, rec.accountId).find((f) => f.path === rec.fromFolder)?.specialUse || null;
      cache.placeRow(row, { folder: rec.fromFolder, uid: landed, specialUse, seen: markUnread ? false : null });
    }
  }
  events.broadcastForAccount(ownerKey, rec.accountId);
  return { uid: landed ?? null, folder: rec.fromFolder, messageId: row?.message_id || rec.messageId || null, starred: row ? !!row.flagged : null };
}

/** Takes the calendar entry away again when a snooze ends early — the reminder
 *  was for something already dealt with. Never fatal. */
async function dropSnoozeCalendarEvent(viewerKey, rec) {
  if (!rec.calendarId || !rec.calendarUid) return;
  try {
    await calendarWrite.deleteEventFor(viewerKey, rec.calendarId, rec.calendarUid, writeDeps());
    await afterCalendarWrite(viewerKey, rec.calendarId);
  } catch (e) {
    log.debug(`Could not remove the calendar reminder for an un-snoozed message: ${e.message}`);
  }
}

app.post('/api/messages/:folder/copy', wrap(async (req, res) => {
  const result = await imap.copyMessages(decodeURIComponent(req.params.folder), req.body.uids, req.body.target);
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId()); // no cache mirror for copy today, but the destination folder still needs other tabs to know to refetch it
  res.json(result);
}));
app.post('/api/messages/:folder/delete', wrap(async (req, res) => {
  let folder = decodeURIComponent(req.params.folder);
  if (req.body.messageId) {
    const at = await whereIsNow(folder, req.body.uids?.[0], req.body.messageId);
    // Thrown away already. Deleting it in Trash would be for good, and that is
    // not what a button on a new-mail notification asks for.
    if (!at || at.folder === accounts.currentAccount().trashFolder) return res.json({ ok: true, gone: true });
    folder = at.folder; req.body.uids = [at.uid];
  }
  // Which of them were unread, for the undo: deleting may mark them read.
  const unread = config.cacheEnabled ? cache.unseenAmong(currentUser().userKey, currentUserAccountId(), folder, req.body.uids || []) : [];
  const result = { ...await deleteAndMirror(folder, req.body.uids), ...(config.cacheEnabled ? { unread } : {}) };
  events.broadcastForAccount(currentUser().userKey, currentUserAccountId());
  res.json(result);
}));

async function deleteAndMirror(folder, uids) {
  const result = await imap.deleteMessages(folder, uids);
  await mirrorDelete(folder, uids, result);
  return result;
}
/** What a delete has done (`action`, see deleteMessages), in everything Hmelj keeps. */
async function mirrorDelete(folder, uids, result) {
  // Discarding a draft — the composer's own "delete this draft" goes through
  // here — must also retire its "unfinished answer to X" marker, or the message
  // list keeps offering to open something that is gone. Cheap and unconditional
  // rather than guarded on the folder being Drafts: unlinkDraft only matches a
  // uid the table actually holds.
  forgetDraftLink((table) => {
    for (const uid of uids || []) draftLinks.unlinkDraft(table, currentUserAccountId(), uid);
  });
  noteDraftsDiscarded(folder, uids);
  if (config.cacheEnabled) {
    const uKey = currentUser().userKey, acctId = currentUser().accountId;
    sync.noteLocalWrite(uKey, acctId, folder);
    // A \Deleted-flagged message is still IN the folder (and still unread if
    // it was) — only the "gone from this folder" branch shifts the counts.
    if (result.action === 'flagged') cache.applyFlags(uKey, acctId, folder, uids, { add: ['\\Deleted'] });
    else {
      // moved to trash or expunged — either way, gone from this folder
      mailIndex.soon(acctId, result.destination || accounts.getAccount(acctId)?.trashFolder);
      const removed = cache.removeMessages(uKey, acctId, folder, uids);
      // removeMessages measures the delta from the rows it actually holds, and
      // for the Drafts folder it holds none: that folder is never synced
      // (scope.js#EXCLUDED_SPECIAL_USE), so its cached total is maintained by
      // Hmelj's own writes alone (see saveDraft). Without this a discarded
      // draft left the count where it was — "Open drafts (1)" pointing at an
      // empty folder.
      const acc = accounts.getAccount(acctId);
      if (!removed.totalDelta && folder === acc?.draftsFolder) removed.totalDelta = -(uids?.length || 0);
      await settleSourceCounts(uKey, acctId, folder, uids, removed);
    }
  }
}

// ---------- send & drafts ----------

/** Builds+appends a draft from a compose payload, replacing `previousUid`'s
 * autosave in place if given — used by both /api/drafts (autosave/manual
 * save, unchanged behavior) and /api/send's background failure path below
 * (so a failed send is recoverable exactly the same way an autosave already
 * is, not a second parallel mechanism). Caller is responsible for already
 * being in `acc`'s ALS context (ambient for /api/drafts; explicit
 * runWithAccount for the backgrounded failure path, since that runs after
 * the request's own ambient context may no longer reliably line up — see
 * sendMail()'s own identity-resolved account, which isn't necessarily the
 * same account `?account=` on the URL pointed at). */
/**
 * The draft copy this message replaces: `{uid, acc, ownerUser}`, or null.
 *
 * `previousAccountId` says which account it was saved in, because that need not
 * be the one the message is written from by now — picking another sender in the
 * From row moves it to another mailbox. A uid only names a message inside its
 * own mailbox: looked up in the new one, it is somebody else's draft, and that
 * is what used to be deleted. An account the caller may not use, or a request
 * without the field for a draft elsewhere, deletes nothing.
 */
function previousDraft(payload, acc, previousUid = payload.previousUid) {
  if (previousUid == null || previousUid === '') return null;
  try {
    const found = accounts.resolveAccountForSending(payload.previousAccountId || acc.id);
    return { uid: previousUid, uidv: payload.previousUidv, ...found };
  } catch { return null; }
}

/** Deletes it. `count: false` when a new copy just took its place. */
async function dropPreviousDraft(previous, { count = true } = {}) {
  if (!previous) return;
  const { uid, uidv, acc, ownerUser } = previous;
  await runAsAccount(ownerUser, acc.id, () => uidValidity.holdTo(acc.id, acc.draftsFolder, uidv, () => imap.hardDelete(acc.draftsFolder, [uid]))).catch(() => {});
  if (!count) return;
  await runAsAccount(ownerUser, acc.id, () => mailIndex.soon(acc.id, acc.draftsFolder));
  noteDraftRemoved(userKey(ownerUser.username), acc);
  events.broadcastForAccount(userKey(ownerUser.username), acc.id);
}

/** Not sent after all (server/draftFates.js): the next try is an ordinary one,
 *  and a window that said "already sent" stops saying it. */
function releaseDraft(claim) {
  if (draftFates.release(claim)) events.draftFate(claim.ownerKey, claim.accountId, { draftId: claim.draftId, state: 'open' });
}

async function saveDraft(payload, acc, previousUid) {
  const previous = previousDraft(payload, acc, previousUid);
  assertComposePayload(payload); // a 400 with a reason, not a TypeError 500 from Buffer.from
  const identities = store.getIdentities();
  const identity = identities.find((i) => i.id === payload.identityId) || identities[0] || { email: acc.email };
  // The alias a catch-all identity is writing as (server/catchAll.js), so the
  // draft's own From line is what reopening it restores. Never an error here:
  // a draft save is automatic, and an address that is not allowed simply falls
  // back to the identity's own rather than losing what somebody wrote.
  const fromEmail = effectiveFrom(identity, acc, payload.fromAddress);
  const fromName = effectiveName(identity, acc, payload.fromName);
  const raw = await buildRaw({
    from: fromName ? { name: fromName, address: fromEmail } : fromEmail,
    to: payload.to || undefined,
    cc: payload.cc || undefined,
    bcc: payload.bcc || undefined,
    // Everything the composer needs to go on with it later, from any device:
    // what it answers, its priority and the receipt it asks for.
    inReplyTo: payload.inReplyTo || undefined,
    references: payload.references || undefined,
    priority: ['high', 'low'].includes(payload.priority) ? payload.priority : undefined,
    headers: {
      ...(payload.readReceipt ? { 'Disposition-Notification-To': fromEmail } : {}),
      ...(draftFates.cleanId(payload.draftId) ? { [draftFates.HEADER]: payload.draftId } : {}),
    },
    subject: payload.subject || '',
    html: payload.html || undefined,
    text: payload.text || undefined,
    // `cid` is what makes an inline image an inline image, and dropping it here
    // is why a draft with a pasted screenshot reopened showing the alt text
    // where the picture was: the part was APPENDed with no Content-ID, so the
    // body's <img src="cid:…"> resolved to nothing. The same message SENT was
    // fine, because smtpClient.js has always passed cid through. Nodemailer
    // derives Content-Disposition: inline and the multipart/related wrapper
    // from cid on its own — nothing else needs setting here.
    attachments: (payload.attachments || []).map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.contentBase64, 'base64'),
      contentType: a.contentType,
      cid: a.cid || undefined,
    })),
  }, { keepBcc: true });
  let uid;
  try {
    ({ uid } = await imap.appendMessage(acc.draftsFolder, raw, ['\\Draft', '\\Seen']));
  } catch (e) {
    // Most common cause: acc.draftsFolder was auto-detected wrong (or the
    // server doesn't advertise IMAP SPECIAL-USE at all) and points at a
    // folder path that doesn't actually exist — fixable in Settings ›
    // Folders › Special folders without touching code.
    e.message = `Could not save to the Drafts folder ("${acc.draftsFolder}"). Check Settings → Folders → Special folders for this account. (${e.message})`;
    throw e;
  }
  // appendMessage() resolves the new uid itself (server UIDPLUS response, or
  // an exact SEARCH-by-sequence when the server lacks that extension) — only
  // fall back to "assume it's whatever sorts newest" on the rare server
  // where neither of those worked.
  if (!uid) {
    const { messages } = await imap.listMessages(acc.draftsFolder, { page: 1, pageSize: 1 });
    uid = messages[0]?.uid || null;
  }
  draftFates.noteSaved(currentUser().userKey, payload.draftId, acc.id, uid);
  // Covers both callers below (manual/autosave via /api/drafts, and a
  // failed send's recovery copy via /api/send) with one line — currentUser()
  // resolves correctly either way: the /api/drafts route's ambient context
  // is already correct (?account= drives requireAuth's ownership swap), and
  // the /api/send failure path below now explicitly runs this under the
  // account's owner (runAsAccount), not just accountId-overridden
  // (runWithAccount used to leave userKey wrong for a shared account).
  // The Drafts folder is never synced (scope.js#EXCLUDED_SPECIAL_USE), so the
  // cached `total` the sidebar and "Open drafts" both read has no other way of
  // learning that a draft was added. Only for a genuinely new one: an autosave
  // replaces its predecessor (hardDelete + append above), which is net zero.
  // The old copy goes only now that the new one is stored: a refused APPEND
  // (mailbox full) must not leave neither.
  await dropPreviousDraft(previous, { count: previous?.acc.id !== acc.id });
  // The search index lists Drafts too, and would otherwise show the old copy
  // beside the new one until its next round.
  mailIndex.soon(acc.id, acc.draftsFolder);
  if (config.cacheEnabled && previous?.acc.id !== acc.id) {
    cache.adjustFolderCounts(currentUser().userKey, acc.id, acc.draftsFolder, { totalDelta: 1 });
  }
  events.broadcastForAccount(currentUser().userKey, acc.id);
  return uid;
}

// ---------- scheduled send (see server/scheduledSend.js) ----------
// Per-person, keyed on viewerKey: a queued message belongs to whoever wrote it,
// not to whichever mailbox it will go out through.
app.get('/api/scheduled', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(scheduledSend.list(currentUser().viewerKey));
});

// Body + attachment names for ONE queued message, so a row can be read in the
// reading pane before it goes out. Not the bytes — see scheduledSend#preview.
app.get('/api/scheduled/:id', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(scheduledSend.preview(currentUser().viewerKey, req.params.id));
}));

// Answers with the full payload so the composer can reopen it — "cancel" means
// "give it back to me", and a cancel that dropped the message would be a
// data-loss button wearing a friendly label.
// Move it, without going back through the composer — the payload is left
// untouched on purpose (see scheduledSend#reschedule).
app.patch('/api/scheduled/:id', wrap(async (req, res) => {
  res.json(scheduledSend.reschedule(currentUser().viewerKey, req.params.id, req.body?.sendAt));
}));

// With `?key=` the app can repeat it when the answer got lost, and gets the same
// one (scheduledSend#recallWithKey), until it confirms with the route below.
app.delete('/api/scheduled/:id', wrap(async (req, res) => {
  const { viewerKey } = currentUser();
  const { payload, unclear } = req.query.key === undefined
    ? { payload: await scheduledSend.recall(viewerKey, req.params.id) }
    : await scheduledSend.recallWithKey(viewerKey, req.params.id, req.query.key);
  // Taken back: whoever has the draft open somewhere may send it again.
  releaseDraft(payload.draftClaim);
  delete payload.draftClaim;
  res.json({ ok: true, payload, unclear });
}));
app.delete('/api/scheduled/:id/recalled', wrap(async (req, res) => {
  await scheduledSend.confirmRecall(currentUser().viewerKey, req.params.id, req.query.key);
  res.json({ ok: true });
}));

// scheduledSend.js can't import this file (cycle), so the two things it needs
// from here are handed over at boot — the same arrangement sync.js uses for
// idle.js's activity callback. Both run inside runAsUser(sender).
scheduledSend.setHooks({
  saveFailedDraft: async (payload) => {
    const { acc, ownerUser } = resolveIdentityAndAccount(payload, { anyIdentity: true });
    const uid = await runAsAccount(ownerUser, acc.id, () => saveDraft(payload, acc, null));
    return { account: acc.id, folder: acc.draftsFolder, uid };
  },
  releaseDraft,
  markOriginal: async (original) => {
    const target = resolveOriginalTarget(original);
    if (target) await markOriginal(target);
  },
});

/* ---------- "you left a reply unfinished" (see server/draftLinks.js) ----------
 *
 * The message list draws a ✎ against a message that has an unsent draft
 * answering it, and offers to continue or discard it from the row's own menu —
 * instead of the trip to the Drafts folder to find it by subject.
 */

/**
 * Is that entry still worth keeping?
 *
 * NOT "is the draft still in the cache" — that question cannot be asked here.
 * `\\Drafts` is in scope.js's EXCLUDED_SPECIAL_USE, so the background poller
 * never syncs the Drafts folder and the cache never holds a single row from it.
 * Checking against the cache therefore answered "gone" for every draft ever
 * written, and the sweep below deleted each link the first time it was read —
 * which is exactly the "I saved a reply and no ✎ appeared" report.
 *
 * So the authoritative events are the ones Hmelj performs itself: a send and a
 * discard both unlink explicitly, and a draft that fails to open unlinks from
 * the browser (see continueDraft in app.js). What is left for this is the case
 * nothing tells us about — a draft deleted in another client — and the only
 * honest answer there is time. A stale entry costs one click, which then
 * cleans it up.
 */
const DRAFT_LINK_MAX_AGE_MS = 90 * 24 * 60 * 60e3;

function draftLinkWorthKeeping(entry) {
  return Date.now() - (entry.savedAt || 0) < DRAFT_LINK_MAX_AGE_MS;
}

/**
 * A draft has just left the Drafts folder by a route that does not go through
 * the delete endpoint — the hardDelete every send path runs on the draft it was
 * composed from.
 *
 * It needs saying out loud because that folder is never synced
 * (scope.js#EXCLUDED_SPECIAL_USE), so nothing else will ever notice: without
 * this, sending a reply left "Open drafts (1)" pointing at an empty folder,
 * exactly as discarding one did.
 */
function noteDraftRemoved(uKey, acc) {
  if (config.cacheEnabled) cache.adjustFolderCounts(uKey, acc.id, acc.draftsFolder, { totalDelta: -1 });
}

/** Reads the table, drops what has gone, and writes it back only if something
 *  actually went. */
function liveDraftLinks() {
  const table = store.getDraftLinks();
  const { entries, changed } = draftLinks.live(table, draftLinkWorthKeeping);
  if (changed) store.saveDraftLinks(table);
  return entries;
}

function forgetDraftLink(mutate) {
  const table = store.getDraftLinks();
  const before = JSON.stringify(table);
  mutate(table);
  if (JSON.stringify(table) !== before) store.saveDraftLinks(table);
}

/**
 * Every message the user has an unfinished answer to.
 *
 * One flat list rather than per-account: the unified view mixes accounts in one
 * list of rows, so the browser wants the whole (small — one entry per open
 * draft) table in a single request and matches rows against it itself.
 */
/**
 * Both halves of "what unfinished mail is there", in one request: which
 * messages have an unsent answer, and how full each account's Drafts folder is.
 *
 * One route rather than two because the browser wants them at the same moments
 * — a list load, and a composer closing — and because they must not disagree:
 * discarding a draft has to clear its ✎ and drop the account's count in the
 * same repaint.
 *
 * Counts come from the CACHED folder row, the same `total` the sidebar draws,
 * so this costs one indexed SELECT per account and never touches the mail
 * server. That number is only right because the two places that change it —
 * saveDraft below and the delete route — now adjust it themselves; the
 * background poller cannot, since it never looks at Drafts at all
 * (scope.js#EXCLUDED_SPECIAL_USE).
 */
app.get('/api/draft-state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const counts = {};
  if (config.cacheEnabled) {
    const uKey = currentUser().userKey;
    for (const acc of accounts.listAccounts()) {
      if (acc.disabled || !acc.draftsFolder) continue;
      // A shared-in account's folders are cached under its OWNER's key — the
      // same resolution the folder tree itself uses. Reading them under the
      // viewer's key would find nothing and quietly hide the entry.
      const key = acc.shared ? userKey(acc.ownerUsername) : uKey;
      const folder = cache.getFolders(key, acc.id).find((f) => f.path === acc.draftsFolder);
      if (folder?.total > 0) counts[acc.id] = { folder: acc.draftsFolder, total: folder.total };
    }
  }
  res.json({ links: Object.values(liveDraftLinks()), counts });
});

app.post('/api/drafts', wrap(async (req, res) => {
  const acc = accounts.currentAccount(); // route is called with ?account=<identity's account>
  // Groups are resolved here too, so a draft written to the mail server holds
  // real addresses rather than `To: 👥 Team` — which is not an address, and
  // which every other client reading that Drafts folder would choke on.
  // Non-strict, unlike the send path: a draft save is automatic (it happens
  // whenever a composer closes), so an unresolvable group must never be a
  // reason to lose what somebody wrote. See contactGroups.js#expandPayloadGroups.
  expandPayloadGroups(req.body, store.getContactGroups(), { strict: false });
  // Before anything is stored or replaced: a file may be in the very draft this one replaces.
  await attachmentRefs.embed(req.body);
  const uid = await saveDraft(req.body, acc, req.body.previousUid);
  const uidv = uidValidity.current(currentUser().userKey, acc.id, acc.draftsFolder);
  // What this draft is an answer to, if anything. `original` rides in on the
  // compose payload (it is the same field /api/send uses to mark the original
  // \\Answered), so a reply, a reply-all and a forward all carry it and a new
  // message carries nothing — normalizeOriginal returns null and link() is a
  // no-op. previousUid matters as much as the new one: every autosave appends
  // a new draft, and without clearing the old entry the table would grow one
  // dead row per keystroke-batch.
  forgetDraftLink((table) => draftLinks.link(table, {
    original: req.body.original,
    draftUid: uid,
    draftFolder: acc.draftsFolder,
    draftAccountId: acc.id,
    previousUid: (req.body.previousAccountId || acc.id) === acc.id ? req.body.previousUid : null,
    subject: req.body.subject,
    inReplyTo: req.body.inReplyTo,
    references: req.body.references,
  }));
  res.json({ ok: true, uid, ...(uidv && { uidv }) });
}));

// Deliberately NOT a plain `await sendMail(...)` — a send is 2-3 sequential
// network round trips (see smtpClient.js), which used to block the compose
// window for the entire time. Instead: cheap synchronous validation only,
// respond immediately, and keep running in the background — same "quick
// action, reconcile or recover after the fact" shape as quickToggleRead/
// quickDelete in app.js. Legal in Express (a handler may keep awaiting
// after res.json()); the continuation below handles its own errors — by the
// time it could fail, the response is already gone, so wrap()'s catch can't
// touch `res` anymore.
/**
 * "This one was replied to / forwarded", written back onto the ORIGINAL message
 * so every client — Hmelj, Thunderbird, Outlook, the phone — draws the same
 * ↩ / ↪ next to it. `\Answered` is the IMAP system flag for it; `$Forwarded`
 * the RFC 5788 keyword; ewsClient.js maps both onto Exchange's
 * PidTagLastVerbExecuted.
 *
 * Resolved through resolveAccountForSending() rather than trusting the payload,
 * because the original needn't live in the account being sent FROM (replying to
 * mail in one account while sending from another identity is ordinary), and that
 * function is the one place that re-checks the caller may actually touch a given
 * account. A `null` return means "not flaggable" — never a reason to refuse a
 * send.
 */
function resolveOriginalTarget(original) {
  if (!original?.accountId || !original.folder || original.uid == null) return null;
  const kind = original.kind === 'forward' ? 'forward' : 'reply';
  try {
    const { acc, ownerUser } = accounts.resolveAccountForSending(original.accountId);
    return { acc, ownerUser, folder: String(original.folder), uid: original.uid, uidv: original.uidv, kind };
  } catch {
    return null; // not ours, or gone — silently skip the marker
  }
}

async function markOriginal(target) {
  const flag = target.kind === 'forward' ? '$Forwarded' : '\\Answered';
  const ownerKey = userKey(target.ownerUser.username);
  await runAsAccount(target.ownerUser, target.acc.id, () => uidValidity.holdTo(target.acc.id, target.folder, target.uidv, () =>
    imap.setFlags(target.folder, [target.uid], { add: [flag] })));
  if (config.cacheEnabled) cache.applyFlags(ownerKey, target.acc.id, target.folder, [target.uid], { add: [flag] });
  events.broadcastForAccount(ownerKey, target.acc.id);
}

app.post('/api/send', wrap(async (req, res) => {
  // From the outbox of a device that was offline: it sends again whatever it got
  // no answer for, including a message that did arrive. Once is enough. A message
  // refused in handleSend has not used its key up.
  const sendKey = req.body.sendKey ? String(req.body.sendKey).slice(0, 100) : '';
  delete req.body.sendKey;
  if (!sendKey) return handleSend(req, res, '');
  const { viewerKey } = currentUser();
  return scheduledSend.oneAtATime(viewerKey, sendKey, async () => {
    const send = await scheduledSend.statusOf(viewerKey, sendKey);
    if (send || cache.wasFilterSendClaimed(viewerKey, '', sendKey, 'outbox')) return res.json({ queued: true, already: true, ...(send && { send }) });
    return handleSend(req, res, sendKey);
  });
}));

// What became of messages sent with a sendKey: for an app whose connection was
// gone when it happened. Only ever the caller's own (server/scheduledSend.js).
app.get('/api/sends', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const keys = [...new Set(String(req.query.keys || '').split(',').filter(Boolean))];
  if (!keys.length || keys.length > 50 || keys.some((k) => k.length > 100)) {
    return res.status(400).json({ error: 'keys needs between 1 and 50 keys' });
  }
  const sends = [];
  for (const key of keys) sends.push(await scheduledSend.askedFor(currentUser().viewerKey, key));
  res.json({ sends });
}));

/** With a `sendKey` the answer is given only once the message is on disk, and
 *  sending it is the queue's business from then on, undo time or not. */
async function handleSend(req, res, sendKey) {
  const payload = req.body;
  // Groups first, before anything else looks at the recipients. From here down
  // — the "add a recipient" check, the undo/scheduled queue, sendMail, the EWS
  // and Graph send paths, learnRecipients — nothing knows groups exist; they
  // all see ordinary addresses. See server/contactGroups.js.
  //
  // One consequence worth knowing: a message held back by undo-send or queued
  // for later keeps the membership the group had WHEN SEND WAS PRESSED. Editing
  // the group afterwards does not change who the queued message goes to, which
  // is the same promise the composer's own recipient list makes.
  try {
    expandPayloadGroups(payload, store.getContactGroups());
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!allRecipients(payload)) return res.status(400).json({ error: 'Add at least one recipient' });
  await attachmentRefs.embed(payload);
  // Refused NOW rather than when a queued send runs — see smtpClient.js#lockDown
  // for what a non-string body could make nodemailer do.
  try {
    assertComposePayload(payload);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const wrong = invalidRecipients(payload.to, payload.cc, payload.bcc);
  if (wrong.length) return res.status(400).json({ error: `Not a valid email address: ${wrong.join(', ')}` });
  let acc, ownerUser, identity;
  try {
    ({ acc, ownerUser, identity } = resolveIdentityAndAccount(payload));
    // A sender address this identity may not use is refused here, while there
    // is still somebody to tell — sendMail itself would quietly fall back to
    // the identity's own address (server/catchAll.js).
    assertFrom(identity, acc, payload.fromAddress);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  // Resolved with the caller's own access, like originalTarget below.
  const previous = previousDraft(payload, acc);
  // Held back for a moment ("undo send"), see below.
  const undoSeconds = payload.sendAt ? 0 : Math.max(0, Math.min(120, Number(store.getSettings().undoSendSeconds) || 0));
  // The same draft may be open in a second window or on another device, and may
  // have been sent there (server/draftFates.js). The claim is made in one go, so
  // of two windows only one gets through.
  const { resend } = payload;
  delete payload.resend;
  delete payload.draftClaim; // ours to say, never the browser's
  payload.draftId = draftFates.cleanId(payload.draftId) || undefined;
  const sendId = sendKey ? scheduledSend.idFor(sendKey) : crypto.randomUUID(); // in the queue, if it goes there
  if (payload.draftId) {
    const home = previous || { acc, ownerUser };
    const state = payload.sendAt ? 'scheduled' : undoSeconds || sendKey ? 'queued' : 'sending';
    const got = draftFates.claim(userKey(home.ownerUser.username), payload.draftId, {
      state,
      sendId: state === 'sending' ? null : sendId,
      at: payload.sendAt ? Number(payload.sendAt) || Date.now() : Date.now(),
      to: allRecipients(payload),
      resend,
    });
    if (got.fate) return res.status(409).json({ error: draftFates.reason(got.fate), draftFate: got.fate });
    payload.draftClaim = { ...got.claim, accountId: home.acc.id };
    const fate = { draftId: payload.draftId, state: payload.sendAt ? 'scheduled' : 'sent', at: payload.sendAt ? Number(payload.sendAt) : Date.now() };
    events.draftFate(payload.draftClaim.ownerKey, home.acc.id, fate);
  }
  // The Message-ID, minted now — before the message is held back, queued or
  // sent — so that whichever of the three exits below it takes, the id rides
  // along in the payload and is the one that goes out. Always minted here,
  // never taken from the request: a message recalled by undo-send and sent
  // again is a NEW message and must not reuse the old one's id. What it is for
  // is server/followUps.js, which finds the reply to it.
  {
    const from = String(effectiveFrom(identity, acc, payload.fromAddress) || '');
    const domain = from.includes('@') ? from.split('@').pop().replace(/[^A-Za-z0-9.-]/g, '') : '';
    payload.messageId = `<${crypto.randomUUID()}@${domain || 'hmelj.local'}>`;
  }
  // Only the values the composer offers; anything else means no reminder.
  if (!followUps.ALLOWED_DAYS.includes(Number(payload.followUpDays))) delete payload.followUpDays;
  // Resolved here, while the request's own ALS context is still the caller's —
  // resolveAccountForSending checks access against currentUser().
  const originalTarget = resolveOriginalTarget(payload.original);

  // The reply is on its way, so it is no longer unfinished. Done here rather
  // than after sendMail() resolves, and for all three exits below (undo-hold,
  // scheduled, immediate) at once: from the user's point of view pressing Send
  // is the moment the draft stops being a draft, and a send that later fails
  // writes a NEW recovery draft further down, which links itself again.
  forgetDraftLink((table) => {
    draftLinks.unlinkOriginal(table, payload.original);
    if (previous) draftLinks.unlinkDraft(table, previous.acc.id, previous.uid);
  });

  // Send later. Everything above still runs first on purpose: a message with no
  // usable identity, or aimed at an account the caller can't send from, should
  // be refused NOW, while there is a compose window open to show the error in —
  // not silently at 07:00 tomorrow with nobody watching.
  // "Undo send" is a scheduled send with a very short delay — the same queue,
  // the same cancel route, the same boot catch-up. Applied here rather than in
  // the browser so the window is honoured even when the tab is closed a second
  // after Send: the message is already on the server's queue, and closing the
  // tab simply means nobody takes the offer.
  const queue = async (what, at) => {
    const { viewerKey } = currentUser();
    try {
      const rec = sendKey ? await scheduledSend.accept(viewerKey, what, at, sendKey) : scheduledSend.schedule(viewerKey, what, at, sendId);
      return { rec, send: sendKey ? await scheduledSend.statusOf(viewerKey, sendKey) : undefined };
    } catch (e) { // not a date, too far ahead, disk full: nothing is on its way
      releaseDraft(payload.draftClaim);
      throw e;
    }
  };
  if (undoSeconds > 0) {
    const { rec, send } = await queue({ ...payload, undo: true }, Date.now() + undoSeconds * 1000);
    await dropPreviousDraft(previous);
    // `undo` rather than `scheduled` so the composer knows to show a countdown
    // toast instead of the "queued for later" one — same record either way.
    return res.json({ undo: rec, undoSeconds, send });
  }

  if (payload.sendAt) {
    const { rec, send } = await queue(payload, payload.sendAt);
    // The draft this was composed from is finished with, exactly as it would be
    // after an immediate send.
    await dropPreviousDraft(previous);
    return res.json({ scheduled: rec, send });
  }

  // Due at once. Like an undo-send in everything else: it was never "scheduled"
  // to the person who sent it, and goes back to Drafts if it cannot go out.
  if (sendKey) {
    const { send } = await queue({ ...payload, undo: true }, Date.now());
    await dropPreviousDraft(previous);
    return res.json({ queued: true, send });
  }

  res.json({ queued: true });

  // The account's OWNER (not necessarily whoever's sending — see
  // smtpClient.js#resolveIdentityAndAccount and accounts.js#
  // resolveAccountForSending) is who every IMAP-touching call below must run
  // under, and whose (+ every grantee's, via broadcastForAccount) open tabs
  // get told the Sent folder changed. The failure-push at the bottom is
  // different: that's a personal "your send failed" nudge, always to the
  // actual sender, never the owner.
  const senderKey = currentUser().userKey;
  const ownerKey = userKey(ownerUser.username);
  try {
    const sent = await sendMail(payload);
    draftFates.settle(payload.draftClaim, 'sent');
    // The reminder starts now that the message has really gone — and only
    // then: a send that failed leaves nothing to follow up on. Never allowed to
    // fail the send itself.
    try { followUps.register(currentUser().viewerKey, sent?.ownerKey, payload, sent?.accountId || acc.id); }
    catch (e) { log.warn('Could not keep the follow-up reminder:', e.message); }
    scheduledSend.noteRejected(senderKey, sent, payload);
    // Everyone it went to becomes a contact (opt-out: settings.autoAddContacts).
    // After the send, not before — a message that bounced at the handshake is no
    // evidence the address was typed right. See server/contacts.js.
    learnRecipients(payload);
    // After the send, and never allowed to break it: a server that refuses the
    // $Forwarded keyword (they exist — keywords need PERMANENTFLAGS \*) must
    // cost the user a missing arrow, not a message that looks like it failed.
    if (originalTarget) {
      await markOriginal(originalTarget).catch((e) =>
        log.debug(`Could not mark ${originalTarget.folder}/${originalTarget.uid} as ${originalTarget.kind}:`, e.message));
    }
    await dropPreviousDraft(previous);
    events.broadcastForAccount(ownerKey, acc.id); // Sent folder (and the now-gone draft, if any) changed — let other open tabs (owner's and every grantee's) know
  } catch (e) {
    log.warn(`Background send failed for ${acc.label}:`, e.message);
    // This one is invisible by construction: /api/send answers {queued:true}
    // immediately and the real work happens after the response, so there is no
    // request left to fail. The push notification below only reaches devices
    // that set push up at all — the log is the reliable record.
    userLog.record(senderKey, {
      level: 'error',
      category: 'send',
      message: `Could not send "${payload.subject || '(no subject)'}"`,
      detail: `${e.message}\nTo: ${allRecipients(payload)}\nSaved back to Drafts.`,
      accountId: acc.id,
      accountLabel: acc.label,
    });
    releaseDraft(payload.draftClaim);
    // Preserved exactly like a failed autosave would be — replacing the
    // compose window's own draft copy in place if it had one, never both a
    // stale draft AND a lost message.
    let draftUid = null;
    try {
      draftUid = await runAsAccount(ownerUser, acc.id, () => saveDraft(payload, acc, payload.previousUid));
    } catch (e2) {
      log.error('Also failed to save the failed send as a draft:', e2.message);
    }
    events.sendFailed(senderKey, { subject: payload.subject || '', error: e.message });
    // Reaches you even if the compose window (and the whole tab/device) is
    // long gone by the time this resolves — reuses the Web Push
    // infrastructure rather than a second, foreground-only notification
    // mechanism. If push isn't set up anywhere, the draft is still sitting
    // in Drafts either way — never silent data loss, just less immediate.
    // Always to the person who actually clicked send, not the account owner.
    const senderLang = store.getSettingsFor(senderKey).language || 'en';
    await push.sendPushToUser(senderKey, {
      notice: 'send-failed',
      title: pushI18n.t(senderLang, 'Message failed to send'),
      body: `${payload.subject || pushI18n.t(senderLang, '(no subject)')} — ${e.message}`,
      icon: '/icons/icon-192.png',
      tag: `hmelj-send-fail-${Date.now()}`,
      data: draftUid ? { accountId: acc.id, folder: acc.draftsFolder, uid: draftUid } : {},
    }).catch(() => {});
  }
}

// Before anything can be delivered: make sure no device is registered for push
// under two different logins (see push.js#reconcileSubscriptionOwners). Such a
// device receives BOTH users' new-mail notifications — sender, subject and a
// body preview — which is why this runs at startup rather than waiting for
// whichever page happens to re-register next.
push.reconcileSubscriptionOwners();
push.resumePending().catch((e) => log.warn('Resuming notifications failed:', e.message));

app.listen(config.port, config.host, () => {
  console.log(`\n  🌿  Hmelj webmail running at http://${config.host}:${config.port}`);
  console.log('  🔐 Multi-account mode: sign in with your Hmelj account, then attach any IMAP/SMTP mailboxes\n');
});

sync.start();
appSync.start();
// Carries on with whatever a restart interrupted (server/jobs.js).
jobs.start();
// Deliberately not inside sync.start(), which returns early when the cache is
// disabled — a scheduled message must still go out on a cache-less instance.
draftFates.markInterrupted();
scheduledSend.start();
// Snoozed mail comes back on its own timer, for the same reason scheduled
// sending has one: it must work whether or not the cache is enabled, so it does
// not hang off the sync supervisor. The hook is what lets snooze.js move a
// message without importing this file (a cycle) — see setHooks there.
snooze.setHooks({ wakeMove: snoozeWakeMove });
returned.setHooks({ isStillThere: returnedIsStillThere });
snooze.start();
// What the app had asked for when the server stopped is finished without it
// having to ask again (server/appActions.js).
appActions.start().catch((e) => log.warn('Resuming actions of the app failed:', e.message));
sweepLoop([appActions.results, scheduledSend.results, scheduledSend.recalledMail]);
// Same reasoning again: contact sync writes to DATA_DIR, not to the message
// cache, so it has nothing to do with whether the cache is on.
contactSyncRunner.start();
// "Keep the last N days in the Inbox" (server/autoArchive.js). Its own slow
// loop rather than a step inside the sync cycle: it moves mail in bulk, and
// nothing that does that belongs inside the pass a reader is waiting on. An
// account with autoArchiveDays 0 — every account, until somebody sets one —
// costs it a comparison a day.
autoArchive.start();
// Follow-up reminders: reads the cache, so it does nothing useful without one,
// but it costs nothing either — with no records there is nothing to check.
followUps.start();
// Fills the Attachments page's index from bodies cached before it existed —
// once, a slice at a time, starting a little after boot.
cache.backfillAttachmentIndex();
// Same idea for the message list's preview line: rows whose body was cached
// before the column existed get their snippet from that body, a slice at a time.
// Never fetches anything from a mail server — see cache.js#backfillPreviews.
if (config.cacheEnabled) cache.backfillPreviews(contentCache.listPreview);
// Calendars DO live in cache.sqlite, so this one genuinely needs it.
if (config.cacheEnabled) {
  calendarSync.start();
  // Reminders read from the same cache the sync writes to, so they go together.
  calendarReminders.start();
} else {
  log.scope('calendar').info('CACHE_ENABLED=false — calendar sync and reminders are off, since calendars are stored in the message cache');
}
