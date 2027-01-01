// Hmelj — Web Push (VAPID). Sends a real system notification to a user's
// registered devices for new mail, delivered through the OS/browser's own
// push infrastructure (FCM, APNs-via-Safari) so it arrives even with Hmelj
// fully closed — not just while a tab/installed PWA happens to be running
// (that's the older, foreground-only notifier in public/js/app.js).
//
// Subscriptions are stored per Hmelj login user (store.js, plain JSON —
// see the comment there for why this isn't SQLite), keyed by the
// PushSubscription's own `endpoint` URL, which is unique per
// browser+device+origin registration.
//
// Three ways out of here, one list of devices per user:
//   webpush  a browser or installed PWA, through its push service
//   fcm      the Android app in a build with Firebase configured
//   app      the Android app without Firebase: it holds a connection to this
//            server itself (server/pushDevices.js), like K-9 or ntfy do
// Everything sent is also written to the user's journal (server/pushJournal.js),
// which is what a device that was out of reach catches up from.
import fs from 'fs';
import crypto from 'crypto';
import webpush from 'web-push';
import { initializeApp, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { config } from './config.js';
import { store } from './store.js';
import { listUsers, userKey as keyOf } from './session.js';
import { vapid, vapidConfigured, subjectFor } from './vapid.js';
import * as pushDevices from './pushDevices.js';
import * as journal from './pushJournal.js';
import * as pushI18n from './pushI18n.js';
import { log } from './log.js';

const slog = log.scope('push');

export { vapidConfigured };
export const vapidPublicKey = vapid.publicKey;

// FCM (CodexaPush — the native Android app shell wrapping Hmelj in a
// WebView, no Service Worker Push API there at all — see
// public/js/notifications.js). Absent-file is the ordinary "not using this"
// case, logged the same low-key way VAPID's own "not set" is — this is a
// fully optional, additive second delivery path. A file that exists but
// won't parse/init is a real misconfiguration worth a louder warning,
// distinct from "not set up yet."
let fcmMessaging = null;
// Both candidates, always logged as ABSOLUTE paths — a relative
// FCM_SERVICE_ACCOUNT_PATH resolves against the process's working directory,
// so "not found" here is far more often a launcher difference than a genuinely
// missing file, and the old message ("No FCM service account file found") gave
// no way to tell those apart. See config.js.
const fcmCandidates = [config.fcmServiceAccountPath, config.fcmServiceAccountFallback].filter(Boolean);
const fcmPath = fcmCandidates.find((p) => fs.existsSync(p));
if (fcmPath) {
  try {
    const serviceAccount = JSON.parse(fs.readFileSync(fcmPath, 'utf8'));
    const app = initializeApp({ credential: cert(serviceAccount) }, 'hmelj-fcm');
    fcmMessaging = getMessaging(app);
    slog.info(`FCM configured from ${fcmPath} (service account: ${serviceAccount.client_email || 'unknown'}) — CodexaPush app notifications enabled`);
  } catch (e) {
    slog.warn(`FCM service account at ${fcmPath} could not be loaded — CodexaPush app notifications disabled:`, e.message);
  }
} else {
  slog.info(`No FCM service account file found (looked in: ${fcmCandidates.join(', ')}; cwd is ${process.cwd()}) — CodexaPush app notifications disabled, everything else unaffected`);
}
export const fcmConfigured = !!fcmMessaging;

/**
 * Add or refresh one device's subscription for the given user. Two shapes
 * share this same store: the original `{endpoint, keys}` browser Web Push
 * subscription (implicit `type: 'webpush'` — every entry predating this
 * still has no `type` field at all, so it's treated as the default rather
 * than requiring a one-time migration), and `{type: 'fcm', token}` for the
 * native Android app shell's CodexaPush bridge (no Service Worker Push API
 * in a WebView — see public/js/notifications.js). A user can
 * have both simultaneously — a browser tab AND the installed app are two
 * independent devices, same as any two browser devices already are.
 * Re-subscribing with the same endpoint/token (e.g. re-enabling
 * notifications on a device that already had them) replaces the old entry
 * rather than duplicating it.
 */
export function addSubscription(userKey, sub, ua, { origin = '', replaces = '' } = {}) {
  const isFcm = sub.type === 'fcm';
  const id = isFcm ? sub.token : sub.endpoint;
  const installId = isFcm ? String(sub.installId || '') : '';
  let list = store.getPushSubscriptionsFor(userKey);
  // The app registers its Firebase token on its own, whether or not this server
  // can use it. If the same installation already holds its own connection and
  // Firebase is not set up here, that connection is the one that works.
  if (isFcm && installId && !fcmConfigured && list.some((s) => s.type === 'app' && s.installId === installId)) return;
  // BEFORE storing it: this device now belongs to this login and to no other.
  claimSubscription(userKey, id, installId);
  const prev = list.find((s) => subId(s) === id);
  list = store.getPushSubscriptionsFor(userKey)
    .filter((s) => subId(s) !== id && !(replaces && subId(s) === replaces));
  // One installation of the app, one way in — never both, or every mail buzzes twice.
  if (installId) list = dropInstall(list, installId);
  const now = new Date().toISOString();
  list.push(isFcm
    ? { type: 'fcm', token: sub.token, ...(installId ? { installId } : {}), ua: ua || '', createdAt: now }
    : {
        type: 'webpush', endpoint: sub.endpoint, keys: sub.keys, ua: ua || '', createdAt: now,
        // Where it subscribed (the contact address of last resort, see
        // vapid.js#subjectFor) and under which key: a push signed with another
        // one is refused, and then only the browser can put it right.
        ...(origin ? { origin } : {}), vapidKey: vapid.publicKey,
        ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
      });
  store.savePushSubscriptionsFor(userKey, list);
  resetBadgeDedupe(userKey); // a new device hasn't been told any count yet
  slog.info(`${userKey}: registered a ${isFcm ? 'CodexaPush (FCM)' : 'Web Push'} subscription (${ua || 'unknown device'}) — ${list.length} total for this user`);
}

/** What identifies a stored device: its push-service URL, its FCM token, or the
 *  id an app connection was given. */
export const subId = (s) => s.endpoint || s.token || s.id;

function dropInstall(list, installId) {
  for (const s of list) if (s.type === 'app' && s.installId === installId) pushDevices.disconnect(s.id);
  return list.filter((s) => s.installId !== installId);
}

/**
 * The Android app's own connection as a device (type 'app'). Returns the
 * credential it connects with — the only time it exists in readable form.
 */
export function addAppDevice(userKey, { installId, name, ua } = {}) {
  const { record, token } = pushDevices.mint({ installId, name, ua });
  claimSubscription(userKey, record.id, record.installId);
  const list = dropInstall(store.getPushSubscriptionsFor(userKey), record.installId);
  list.push(record);
  store.savePushSubscriptionsFor(userKey, list);
  resetBadgeDedupe(userKey);
  slog.info(`${userKey}: registered the app on ${record.name} — ${list.length} device(s) for this user`);
  return { deviceId: record.id, token, cursor: journal.currentCursor(userKey) };
}

/**
 * One device, one owner.
 *
 * A Web Push endpoint (and an FCM token) identifies a BROWSER PROFILE at an
 * origin, not a person — the browser hands back the same subscription
 * regardless of who is logged into Hmelj at the time. So when a second Hmelj
 * user signs in on a device that already had push registered, the page's
 * boot-time repair (notifications.js#ensure) sees the endpoint missing
 * from *their* device list, re-subscribes, gets that same endpoint back, and
 * posts it under their login. Nothing removed it from the first user's list,
 * because addSubscription only ever de-duplicated WITHIN one user.
 *
 * The result was a genuine privacy leak, not just clutter: server/sync.js
 * sends each user's new-mail notifications to every endpoint registered to
 * them, so that one shared browser received notifications — sender, subject
 * and a body preview — for both people's private mailboxes. Observed in the
 * wild: one Firefox profile registered under two household logins, nine days
 * apart.
 *
 * Registering is therefore a CLAIM: the endpoint is taken away from every
 * other user first. The most recent sign-in on a device wins, which is the
 * only answer that can be right — it is the person actually using it.
 */
function claimSubscription(userKey, id, installId = '') {
  if (!id) return;
  for (const other of store.listUserKeys()) {
    if (other === userKey) continue;
    const list = store.getPushSubscriptionsFor(other);
    const kept = (installId ? dropInstall(list, installId) : list).filter((s) => subId(s) !== id);
    if (kept.length === list.length) continue;
    store.savePushSubscriptionsFor(other, kept);
    resetBadgeDedupe(other);
    slog.warn(`Device re-registered under ${userKey} — removed it from ${other}, which would otherwise have kept receiving that user's mail notifications on it`);
  }
}

/**
 * Boot-time repair for devices that are already registered under more than one
 * user, from before registering became a claim (see claimSubscription).
 *
 * Those users' notifications are ALL being delivered to that one device right
 * now, and nothing self-corrects: the page only re-registers when it finds its
 * own endpoint missing, which is exactly what a duplicate stops it noticing.
 * Newest registration wins — the last person to sign in there. Runs once at
 * startup, costs one small JSON read per user, and normally finds nothing.
 */
export function reconcileSubscriptionOwners() {
  const owners = new Map(); // endpoint/token -> [{ key, createdAt }]
  for (const key of store.listUserKeys()) {
    for (const s of store.getPushSubscriptionsFor(key)) {
      const id = subId(s);
      if (!id) continue;
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push({ key, createdAt: s.createdAt || '' });
    }
  }
  let fixed = 0;
  for (const [id, claims] of owners) {
    if (claims.length < 2) continue;
    // Undated entries lose to dated ones; among undated, the first seen wins.
    const winner = claims.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
    for (const c of claims) {
      if (c.key === winner.key) continue;
      store.savePushSubscriptionsFor(c.key, store.getPushSubscriptionsFor(c.key).filter((s) => subId(s) !== id));
      resetBadgeDedupe(c.key);
      fixed++;
      slog.warn(`One device was registered for push under both ${c.key} and ${winner.key} — it was receiving BOTH users' mail notifications. Kept the newer registration (${winner.key}); removed ${c.key}'s.`);
    }
  }
  if (fixed) slog.warn(`Push device ownership repaired: ${fixed} stale registration(s) removed. Affected users may need to re-enable notifications on that device.`);
  return fixed;
}

// `id` is a webpush endpoint URL, an FCM token or an app device's id —
// public/js/api.js's pushUnsubscribe() (and the DELETE
// /api/push/subscribe/:endpoint route) share one call shape for all of them.
export function removeSubscription(userKey, id) {
  const all = store.getPushSubscriptionsFor(userKey);
  const list = all.filter((s) => subId(s) !== id);
  if (list.length === all.length) return false;
  store.savePushSubscriptionsFor(userKey, list);
  pushDevices.disconnect(id);
  slog.info(`${userKey}: removed a push subscription — ${list.length} remaining for this user`);
  return true;
}

/** Devices registered for `userKey`, as Settings lists them: how each one has
 *  been doing, and none of the keys, tokens' hashes or app credentials. */
export function listSubscriptions(userKey) {
  return store.getPushSubscriptionsFor(userKey).map((s) => ({
    id: subId(s), type: s.type || 'webpush', endpoint: s.endpoint, token: s.token, name: s.name, ua: s.ua,
    createdAt: s.createdAt, lastOkAt: s.lastOkAt, lastErrorAt: s.lastErrorAt, lastError: s.lastError,
    ...(s.type === 'app' ? { connected: pushDevices.isConnected(s.id), lastSeenAt: s.lastSeenAt } : {}),
    // The browser has to subscribe again (notifications.js does when it sees this).
    ...(needsRenewal(s) ? { renew: true } : {}),
  }));
}

const isWebPush = (s) => !s.type || s.type === 'webpush';
const needsRenewal = (s) => isWebPush(s) && (!!s.renew || (!!s.vapidKey && s.vapidKey !== vapid.publicKey));
const deliverable = (s) => (isWebPush(s) ? vapidConfigured : s.type === 'fcm' ? fcmConfigured : s.type === 'app');

/** Cheap early-out for sync.js: skip building a notification payload entirely
 * (including the per-message getMessage() fetch for the preview) for
 * a user who has never enabled push, or whose devices nothing here can reach. */
export function hasSubscriptions(userKey) {
  return store.getPushSubscriptionsFor(userKey).some(deliverable);
}

/** Notes on one device how the last attempt went — what Settings shows next to it. */
function noteResult(userKey, id, error, extra = {}) {
  const list = store.getPushSubscriptionsFor(userKey);
  const s = list.find((x) => subId(x) === id);
  if (!s) return;
  const at = new Date().toISOString();
  if (error) Object.assign(s, { lastErrorAt: at, lastError: String(error).slice(0, 200) }, extra);
  else { s.lastOkAt = at; delete s.lastErrorAt; delete s.lastError; delete s.renew; }
  store.savePushSubscriptionsFor(userKey, list);
}

/** Which notifications a browser has still to be sent, by journal number, kept
 *  with the device: a retry waiting in memory alone is gone with the next
 *  restart (resumePending below). */
function notePending(userKey, ids, seq, on) {
  const list = store.getPushSubscriptionsFor(userKey);
  let changed = false;
  for (const s of list) {
    if (!ids.includes(subId(s)) || (s.pending || []).includes(seq) === on) continue;
    changed = true;
    s.pending = on ? [...(s.pending || []), seq].slice(-MAX_PENDING) : s.pending.filter((x) => x !== seq);
    if (!s.pending.length) delete s.pending;
  }
  if (changed) store.savePushSubscriptionsFor(userKey, list);
}
const MAX_PENDING = 50;

// Short "Chrome/Android (…8f3a2c1d)" label for log lines — the raw endpoint/
// token is long and mostly noise, but its last few characters are enough to
// tell two devices with an identical UA string apart across log lines.
function deviceLabel(s) {
  const ua = s.ua || '';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'device';
  if (s.type === 'app') return `app on ${s.name} (…${s.id.slice(-8)})`;
  const browser = s.type === 'fcm' ? 'CodexaPush app'
    : /Firefox/.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser';
  const id = s.type === 'fcm' ? s.token : s.endpoint;
  return `${browser}/${os} (…${(id || '').slice(-8)})`;
}

/**
 * Push `payload` (plain object, JSON-serialized here) to every device
 * registered for `userKey`. Must be called from inside that user's ALS
 * context (store.js reads currentUser().userKey) — true both for a live
 * request and for sync.js's background poll context (runAsAccount sets one
 * up either way).
 *
 * Logged at info level deliberately (not debug) — this is the one place
 * that can tell you whether a notification actually left the server at
 * all, and for which device. IMPORTANT: a successful send here only means
 * the push SERVICE (Google FCM for Chrome, Mozilla's autopush for Firefox,
 * Apple's relay for Safari) accepted the message for delivery — whether it
 * then actually reaches and wakes that specific device is entirely between
 * that service and the OS/browser, invisible to this server. If this logs
 * success for a device but nothing shows up there, the problem is on the
 * device/OS side (background restrictions, battery optimization, network
 * reachability of the push service from that device, etc.), not here.
 *
 * A dead endpoint (device uninstalled the PWA, revoked permission, or the
 * push service itself expired the registration) comes back as a 404/410 —
 * the standard signal to stop trying it; pruned here so a stale device
 * doesn't cost a failed request on every future notification forever.
 */
/** One retry pass with backoff for the errors that are worth retrying.
 *
 * Everything that wasn't a dead-subscription signal used to be logged once
 * and dropped, so a single transient (FCM `server-unavailable`/`internal`, a
 * push service 429/500, a momentary DNS blip) silently cost that message its
 * notification entirely — indistinguishable, from the user's side, from push
 * being broken. */
async function withRetries(label, attempt, isPermanent, tries = 3) {
  let delay = 400;
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      if (isPermanent(e) || i >= tries) throw e;
      slog.debug(`  -> ${label}: attempt ${i} failed (${e.code || e.statusCode || ''}), retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
      delay *= 3;
    }
  }
}

// Read-modify-write of one user's subscriptions file, serialized per user.
// Accounts are polled concurrently (sync.js), so two pushes for the same user
// could each read the list, each drop their own dead entry, and the second
// write would resurrect what the first removed.
const pruneQueues = new Map();
function queuePrune(userKey, dead) {
  const prev = pruneQueues.get(userKey) || Promise.resolve();
  const next = prev.then(() => {
    const kept = store.getPushSubscriptionsFor(userKey).filter((s) => !dead.includes(subId(s)));
    store.savePushSubscriptionsFor(userKey, kept);
  }).catch((e) => slog.warn(`${userKey}: pruning dead subscriptions failed:`, e.message));
  pruneQueues.set(userKey, next);
  return next;
}

/**
 * The Web Push `Topic` header — the direct counterpart of the FCM
 * collapseKey below, and half the answer to "my laptop was off all evening
 * and Firefox opened with a wall of notifications".
 *
 * A browser only holds a connection to its push service while it is
 * RUNNING, so everything sent while it was closed sits in that service's
 * queue and arrives in one burst at startup. A Topic makes each new push
 * REPLACE the queued one it shares a topic with (RFC 8030 §5.4), so that
 * burst collapses to the newest notification per account — one "you have
 * mail", not forty. Nothing changes for a device that's actually online:
 * there's never anything queued to replace.
 *
 * The header is limited to 32 url-safe-base64 characters, which an account
 * id is not, hence the hash.
 */
function pushTopic(payload) {
  // Web Push's `topic` collapses whatever the push service is still holding for
  // an unreachable device down to the newest one per topic. For mail that is the
  // point — a laptop switched on after hours should not replay every message.
  // For a calendar reminder it would be a bug: two different meetings are not
  // two versions of the same news, and collapsing them means waking up to
  // exactly one of the three appointments you were reminded about.
  const key = payload.badgeOnly
    ? `badge-${payload.accountId || 'all'}`
    : payload.kind === 'calendar'
      ? `cal-${payload.tag || 'all'}`
      : `mail-${payload.data?.accountId || 'all'}`;
  return crypto.createHash('sha256').update(key).digest('base64url').slice(0, 24);
}

// No push service takes a payload much over 4 KB once encrypted; the answer to a
// bigger one is 413 and no notification at all. A subject line can be any
// length, and nobody reads the rest of it in a notification.
const clip = (v, n) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** What a notification's buttons name the message by besides its uid, which may
 *  be out of date when they are pressed (index.js#whereIsNow). An absurdly long
 *  one is left out: it would eat into the 4 KB, and the uid still works. */
export const idForButtons = (messageId) => (messageId && messageId.length <= 250 ? { messageId } : {});

/** How long a push service may hold this for this device (config.js explains the
 *  two numbers). A calendar reminder is worth less the later it lands. */
function ttlFor(s, payload) {
  const ttl = /Android|iPhone|iPad|Mobile/.test(s.ua || '') ? config.pushTtlMobileSeconds : config.pushTtlSeconds;
  return payload.kind === 'calendar' ? Math.min(ttl, 600) : ttl;
}

/** Without this a push service that accepts the connection and then says
 *  nothing would hold up the mail sync that is waiting for the send. */
const SEND_TIMEOUT_MS = 10e3;

function sendWebPush(s, body, payload) {
  return webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, {
    // urgency:'high' matters specifically for Android: FCM defers
    // normal-priority messages to the device's next Doze/App-Standby
    // maintenance window. 'high' is allowed to wake the device immediately,
    // the priority class a messaging app's incoming message uses. TTL bounds
    // how long the service keeps holding this if the device can't be reached,
    // and `topic` collapses what it holds down to the newest per account.
    urgency: 'high', TTL: ttlFor(s, payload), topic: pushTopic(payload), timeout: SEND_TIMEOUT_MS,
    vapidDetails: { subject: subjectFor(s.origin), publicKey: vapid.publicKey, privateKey: vapid.privateKey },
  });
}

/**
 * What a failed Web Push means:
 *   gone   404/410 — the subscription does not exist any more; forget it
 *   renew  401/403, or 400 naming the VAPID key — the push service does not
 *          accept this server for this subscription. Trying again changes
 *          nothing; the browser has to subscribe anew
 *   fatal  any other 4xx — this message will never be accepted
 *   retry  429, 5xx, no answer
 */
export function classifyWebPushError(e) {
  const c = e?.statusCode;
  if (c === 404 || c === 410) return 'gone';
  if (c === 401 || c === 403 || (c === 400 && /vapid/i.test(e.body || ''))) return 'renew';
  if (c === 429 || c === 408 || !c || c >= 500) return 'retry';
  return 'fatal';
}

/* ---------- trying again ----------
 *
 * The first attempt is made while the caller waits. A push service that is
 * busy or unreachable for the moment must not hold up the mail sync for
 * minutes, though, nor cost the notification — so the rest happens here, in
 * the background, until the message would have expired in the push service's own
 * queue anyway. Before each attempt the journal is asked whether it is still
 * news: mail read in the meantime is not announced any more.
 */
let retryDelays = [5e3, 30e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 30 * 60e3];
export function setRetryDelays(list) { retryDelays = list; } // tests
const RETRY_WINDOW_MIN_MS = 10 * 60e3;
const MAX_RETRIES_WAITING = 200;
let retriesWaiting = 0;

function retryAfterMs(e) {
  const v = e?.headers?.['retry-after'];
  if (!v) return 0;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : new Date(v).getTime() - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function queueRetry(userKey, id, seq, body, payload, error, attempt = 0, startedAt = Date.now()) {
  const delay = Math.max(retryDelays[Math.min(attempt, retryDelays.length - 1)], retryAfterMs(error));
  const s0 = store.getPushSubscriptionsFor(userKey).find((x) => subId(x) === id);
  if (!s0) return false;
  const windowMs = Math.max(ttlFor(s0, payload) * 1000, RETRY_WINDOW_MIN_MS);
  if (Date.now() + delay - startedAt > windowMs || retriesWaiting >= MAX_RETRIES_WAITING) {
    slog.warn(`  -> ${deviceLabel(s0)}: giving up on this notification — ${describeError(error)}`);
    notePending(userKey, [id], seq, false);
    return false;
  }
  retriesWaiting++;
  setTimeout(() => {
    retriesWaiting--;
    sendAgain(userKey, id, seq, body, payload, attempt + 1, startedAt).catch((e) => slog.warn(`Push retry failed: ${e.message}`));
  }, delay).unref?.();
  return true;
}

async function sendAgain(userKey, id, seq, body, payload, attempt, startedAt) {
  // Everything is looked up again: the device may be gone, the mail read.
  const s = store.getPushSubscriptionsFor(userKey).find((x) => subId(x) === id);
  const entry = journal.entryOf(userKey, seq);
  if (!s) return;
  if (entry && !journal.refresh(userKey, entry)) { notePending(userKey, [id], seq, false); return; }
  try {
    await sendWebPush(s, body, payload);
    noteResult(userKey, id, null);
    notePending(userKey, [id], seq, false);
    unanswered.delete(id);
    slog.info(`  -> ${deviceLabel(s)}: accepted by push service (retry ${attempt})`);
  } catch (e) {
    await handleWebPushFailure(userKey, s, seq, body, payload, e, attempt, startedAt);
  }
}

/**
 * Once at the start: what the previous process still had to send. One that had
 * gone out in its last moment comes a second time under the same number, which
 * the browser notices (public/sw.js).
 */
export async function resumePending() {
  if (!vapidConfigured) return;
  for (const userKey of store.listUserKeys()) {
    if (isDisabled(userKey)) continue;
    for (const s of store.getPushSubscriptionsFor(userKey)) {
      for (const seq of isWebPush(s) && !needsRenewal(s) ? s.pending || [] : []) {
        const entry = journal.entryOf(userKey, seq);
        if (!entry) { notePending(userKey, [subId(s)], seq, false); continue; }
        const body = bodyFor(userKey, s, entry.payload, entry, entry.at);
        await sendAgain(userKey, subId(s), seq, body, entry.payload, 0, entry.at)
          .catch((e) => slog.warn(`Push retry failed: ${e.message}`));
      }
    }
  }
}

const describeError = (e) => [e?.statusCode, String(e?.body || e?.code || e?.message || e).trim().slice(0, 160)].filter(Boolean).join(' ');

/** Returns the status for the caller's result list. */
async function handleWebPushFailure(userKey, s, seq, body, payload, e, attempt, startedAt) {
  const label = deviceLabel(s);
  const kind = classifyWebPushError(e);
  if (kind === 'gone') {
    slog.info(`  -> ${label}: subscription gone (${e.statusCode}) — pruning it`);
    await queuePrune(userKey, [subId(s)]);
    return 'gone';
  }
  noteResult(userKey, subId(s), describeError(e), kind === 'renew' ? { renew: true } : {});
  if (kind !== 'retry') notePending(userKey, [subId(s)], seq, false);
  if (kind === 'retry' && !payload.test && queueRetry(userKey, subId(s), seq, body, payload, e, attempt, startedAt)) {
    slog.info(`  -> ${label}: ${describeError(e)} — trying again later`);
    return 'queued';
  }
  slog.warn(`  -> ${label}: push failed — ${describeError(e)}`);
  return 'failed';
}

/** A login that has been switched off gets nothing, whatever is still
 *  registered for it — its own mail is not polled any more, but an account
 *  shared with it is. */
function isDisabled(userKey) {
  return listUsers().some((u) => u.disabled && keyOf(u.username) === userKey);
}

/* `sentAt` lets the receiving end tell a live notification from one that
 * was queued by the push service while the device was off and handed over
 * late (sw.js collapses those into a single "while you were away" entry
 * instead of replaying a stale tray). `staleBody` is the text for it,
 * resolved here because that's the last place that knows which language
 * this particular recipient reads Hmelj in — same reasoning as the action
 * titles in sync.js#notificationActions. `seq`/`prev` are the journal's
 * numbers: a device that has not seen `prev` missed something and asks. */
function bodyFor(userKey, s, payload, entry, sentAt = Date.now()) {
  if (payload.badgeOnly) return JSON.stringify({ ...payload, sentAt });
  return JSON.stringify({
    ...payload,
    sentAt,
    seq: entry.seq,
    prev: entry.prev,
    // The receiving end can't know this server's TTL, and hard-coding a
    // matching number there would silently stop matching the moment
    // PUSH_TTL_SECONDS is changed. The slack covers the clock difference
    // between this machine and the device, which is the only reason both
    // ends need to agree at all.
    staleAfterMs: (ttlFor(s, payload) + 300) * 1000,
    // Mail only. A calendar reminder is never collapsed into a "while you were
    // away" line (see public/sw.js): there is never a burst of them, and one
    // folded into a sentence about mail would be actively wrong. Sending the
    // string anyway would be harmless but misleading to read in a payload dump.
    ...(payload.kind === 'calendar' ? {} : { staleBody: pushI18n.t(store.getSettingsFor(userKey).language || 'en', 'New mail arrived while you were away') }),
  });
}

/* One push service that does not answer must not make the other devices wait:
 * the caller sends one message after the other and comes back for the next only
 * when this one is through. So it waits this long at most, and not at all for a
 * device that has just kept it waiting; the attempt itself goes on, and what
 * becomes of it is dealt with where it ends. */
const CALLER_WAIT_MS = 2000;
const unanswered = new Set(); // ids of such devices, until one of their sends goes through

function withoutHolding(id, attempt) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => { unanswered.add(id); resolve({ id, status: 'queued' }); }, unanswered.has(id) ? 0 : CALLER_WAIT_MS);
  });
  attempt.catch((e) => slog.warn(`Push to one device failed: ${e.message}`));
  return Promise.race([attempt, late]).finally(() => clearTimeout(timer));
}

/**
 * Sends to every device of one user and says per device how it went:
 * `[{ id, status, error }]`, status being
 *   accepted  the push service (or FCM) took it
 *   sent      written to the app's open connection
 *   waiting   the app is not connected; it fetches this when it is
 *   queued    failed for now, being retried
 *   gone      the device no longer exists and was removed
 *   failed    not delivered, `error` says why
 *
 * `opts.fcmOnly` skips Web Push entirely. Used for badge-only updates (see
 * sync.js): the native Android shell can act on a data message without
 * showing anything, but a browser Service Worker can't — Chrome's
 * userVisibleOnly contract requires a visible notification for every push it
 * delivers, and silently violating it burns budget and eventually gets the
 * subscription revoked.
 *
 * `opts.owner` / `opts.messageId` go to the journal (see append there).
 */
export async function sendPushToUser(userKey, payload, opts = {}) {
  let subs = store.getPushSubscriptionsFor(userKey);
  if (!payload.test) subs = subs.filter(deliverable);
  if (opts.fcmOnly) subs = subs.filter((s) => !isWebPush(s));
  if (!subs.length) { slog.debug(`Not sending to ${userKey} — no registered devices`); return []; }
  if (isDisabled(userKey)) { slog.debug(`Not sending to ${userKey} — the login is disabled`); return []; }
  payload = payload.badgeOnly ? payload : { ...payload, title: clip(payload.title, 200), body: clip(payload.body, 600) };
  slog.info(`${userKey}: sending "${payload.title || (payload.badgeOnly ? `badge ${payload.unreadTotal}` : 'push')}" to ${subs.length} device(s)`);
  const entry = payload.badgeOnly ? null : journal.append(userKey, payload, opts);
  if (entry && !payload.test) notePending(userKey, subs.filter((s) => isWebPush(s) && !needsRenewal(s)).map(subId), entry.seq, true);
  const attempts = subs.map(async (s) => {
    const label = deviceLabel(s);
    const id = subId(s);
    if (s.type === 'app') {
      if (payload.badgeOnly) { pushDevices.sendBadge(s.id, payload.unreadTotal); return { id, status: 'sent' }; }
      // The journal already has it: what is not written to an open connection
      // now is fetched by the app when it is back.
      const live = pushDevices.deliver(s.id, entry);
      slog.info(`  -> ${label}: ${live ? 'sent' : 'not connected — it fetches this when it is'}`);
      return { id, status: live ? 'sent' : 'waiting' };
    }
    if (s.type === 'fcm') {
      if (!fcmMessaging) return { id, status: 'failed', error: 'fcm-not-configured' };
      return sendFcm(userKey, s, bodyFor(userKey, s, payload, entry), payload, label);
    }
    if (!vapidConfigured) return { id, status: 'failed', error: 'vapid-not-configured' };
    if (needsRenewal(s)) {
      if (!s.renew) noteResult(userKey, id, 'The server key has changed', { renew: true });
      slog.info(`  -> ${label}: subscribed under another server key — waiting for that browser to subscribe again`);
      return { id, status: 'failed', error: 'renew' };
    }
    const body = bodyFor(userKey, s, payload, entry);
    try {
      await sendWebPush(s, body, payload);
      noteResult(userKey, id, null);
      notePending(userKey, [id], entry.seq, false);
      unanswered.delete(id);
      slog.info(`  -> ${label}: accepted by push service`);
      return { id, status: 'accepted' };
    } catch (e) {
      const status = await handleWebPushFailure(userKey, s, entry.seq, body, payload, e, 0, Date.now());
      return { id, status, error: describeError(e) };
    }
  });
  // The test button is there to find out, so it waits for the real answer.
  return Promise.all(payload.test ? attempts : attempts.map((a, i) => withoutHolding(subId(subs[i]), a)));
}

async function sendFcm(userKey, s, body, payload, label) {
  const id = s.token;
  try {
    // Data-only message (no top-level `notification` key) — same
    // reasoning as sw.js's own push handler building its own
    // showNotification() call from the raw payload rather than letting
    // the push service auto-display something: the native app shell
    // gets to fully control rendering (its own channel, icon, Mark as
    // read/Delete actions) instead of Google's generic auto-display,
    // which doesn't support action buttons at all. `payload` here is
    // JSON.stringify'd whole (FCM data values must all be strings) —
    // the SAME shape sw.js already parses on the Web Push side, so the
    // native app's own handler can parse it identically.
    // android.priority:'high' is FCM's equivalent of web-push's
    // urgency:'high' above — same Doze-deferral reasoning.
    await withRetries(label, () => fcmMessaging.send({
      token: s.token,
      data: { payload: body },
      android: {
        priority: 'high',
        // Without an explicit TTL, FCM keeps an undelivered message for
        // its 4-WEEK default — a push deferred while the phone was off
        // could surface days later announcing "new mail" that's long
        // since been read. An hour is well past any normal Doze window
        // and short enough that a late one is never nonsense.
        ttl: 3600 * 1000,
        // Collapse per account+kind, so a device that was offline through
        // a burst wakes to the latest state rather than a queue of
        // superseded messages. Badge updates especially: only the newest
        // number means anything.
        // Per KIND, and for a calendar reminder per occurrence: collapsing
        // every reminder into one key would mean a phone that was off for
        // an hour woke to exactly one of the meetings it missed, which is
        // the opposite of what a reminder is for.
        collapseKey: payload.badgeOnly
          ? `hmelj-badge-${payload.accountId || 'all'}`
          : payload.kind === 'calendar'
            ? (payload.tag || 'hmelj-cal')
            : `hmelj-mail-${payload.data?.accountId || 'all'}`,
      },
    }), (e) => e.code === 'messaging/registration-token-not-registered'
          || e.code === 'messaging/invalid-registration-token'
          || e.code === 'messaging/invalid-argument');
    if (!payload.badgeOnly) noteResult(userKey, id, null);
    unanswered.delete(id);
    slog.info(`  -> ${label}: accepted by FCM`);
    return { id, status: 'accepted' };
  } catch (e) {
    if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-registration-token') {
      slog.info(`  -> ${label}: token gone (${e.code}) — pruning it`);
      await queuePrune(userKey, [id]);
      return { id, status: 'gone' };
    }
    slog.warn(`  -> ${label}: FCM send failed after retries — ${e.code || ''} ${e.message || e}`);
    noteResult(userKey, id, e.code || e.message);
    return { id, status: 'failed', error: e.code || e.message };
  }
}

/* ---------- the test button ----------
 * "Accepted by the push service" is as far as this server can see on its own,
 * and it is not what somebody pressing the button wants to know. So the device
 * says so itself: the service worker and the app report a test they received
 * (`testId`), and Settings asks here which ones have.
 */
const tests = new Map(); // testId -> { userKey, at, seen: Set(device id) }
const TEST_TTL_MS = 5 * 60e3;

export async function sendTest(userKey) {
  const now = Date.now();
  for (const [k, t] of tests) if (now - t.at > TEST_TTL_MS) tests.delete(k);
  const testId = crypto.randomUUID();
  tests.set(testId, { userKey, at: now, seen: new Set() });
  const lang = store.getSettingsFor(userKey).language || 'en';
  const results = await sendPushToUser(userKey, {
    notice: 'test',
    title: pushI18n.t(lang, 'Hmelj test notification'),
    body: pushI18n.t(lang, 'Notifications work on this device.'),
    icon: '/icons/icon-192.png',
    tag: 'hmelj-test',
    test: true, // top-level, NOT inside `data` — see sw.js's push handler; `data` there is reserved for notificationclick's accountId/folder/uid
    testId,
    data: {},
  });
  return { testId, results };
}

export function testSeen(userKey, testId, id) {
  const t = tests.get(testId);
  if (!t || t.userKey !== userKey) return false;
  t.seen.add(id);
  if (id) noteResult(userKey, id, null);
  return true;
}

export function testStatus(userKey, testId) {
  const t = tests.get(testId);
  return t && t.userKey === userKey ? { seen: [...t.seen] } : null;
}

/** The app says what it has shown — see pushDevices.js. */
pushDevices.setHooks({
  onAck(userKey, deviceId, testId) {
    if (testId) testSeen(userKey, testId, deviceId);
    else noteResult(userKey, deviceId, null);
  },
});

/**
 * A push whose only job is to correct a device's unread badge — no title, no
 * body, nothing shown. Sent when the total goes DOWN (mail read on another
 * device), which nothing else could communicate to a closed app: the badge
 * could previously only ever be nudged upward by an arriving notification,
 * so once it was wrong it stayed wrong until the app was next opened.
 *
 * The native app only (FCM or its own connection), deliberately — see
 * sendPushToUser's `fcmOnly`.
 */
const lastBadgeSent = new Map(); // userKey -> the last total we pushed

export async function sendBadgeUpdate(userKey, unreadTotal, accountId) {
  if (typeof unreadTotal !== 'number') return;
  if (!store.getPushSubscriptionsFor(userKey).some((s) => !isWebPush(s) && deliverable(s))) return;
  // One push per actual change in the number, not per folder that noticed it.
  // Drift is detected per folder, so a bulk "mark all read" across five
  // in-scope folders would otherwise fire five identical silent pushes at a
  // phone in the same cycle — same battery and data cost as five real
  // notifications, for one badge value.
  if (lastBadgeSent.get(userKey) === unreadTotal) return;
  lastBadgeSent.set(userKey, unreadTotal);
  await sendPushToUser(userKey, { badgeOnly: true, unreadTotal, accountId }, { fcmOnly: true });
}

/** Forget the deduplication state for a user — called when their device list
 * changes, so a newly-registered device gets the current count rather than
 * being skipped because the number happens to match what the LAST device was
 * already told. */
function resetBadgeDedupe(userKey) { lastBadgeSent.delete(userKey); }
