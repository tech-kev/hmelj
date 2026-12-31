// Hmelj — the Android app's own way of being told about new mail, without
// Firebase: the app keeps one connection to this server open and every
// notification is written to it.
//
// ── The credential ──────────────────────────────────────────────────────────
// Not the session cookie. A background connection outlives sessions, and a
// credential that sits in a phone's storage for a year should be able to do as
// little as possible. So a device gets its own token when it is registered (from
// a signed-in page), and that token can do exactly four things: listen, fetch
// what was missed, say what was shown, and remove itself. It reads no mail,
// changes nothing and cannot sign in. It is revoked by removing the device under
// Settings → Notifications, which also cuts the open connection.
//
// Only its SHA-256 is stored. That is enough here, unlike for a password: the
// token is 256 random bits, there is nothing to guess.
//
// ── The connection ──────────────────────────────────────────────────────────
// `GET /api/device/stream?since=<cursor>` is a text/event-stream, for one
// reason beyond habit: reverse proxies and Cloudflare buffer other streaming
// responses. Events:
//   hello   {cursor, unreadTotal, pingSeconds}   once, first
//   notify  the notification payload; `id:` is its number (the new cursor)
//   cursor  {cursor}   everything up to here is dealt with
//   badge   {unreadTotal}
//   changed {account, cursor}   there is something to fetch for this account, whatever
//           is muted (server/appSync.js). Silent, not in the journal, without an `id:`.
//           What changed is only told to a session. Sent for every account on connecting,
//           so nothing is missed in between
// A comment line every PING_MS keeps the path open and is how the app notices a
// connection that died without a word. 45 s stays below the 60 s after which
// nginx gives up on a silent upstream, and is what ntfy uses for the same job.
//
// Nothing is lost when the connection is down: the journal
// (server/pushJournal.js) has it, and `since` asks for it on reconnect.
// `GET /api/device/pull?since=` is the same question without staying — for the
// app's 15-minute fallback job.
import crypto from 'node:crypto';
import { store } from './store.js';
import { listUsers, userKey as keyOf } from './session.js';
import * as journal from './pushJournal.js';
import { log } from './log.js';

const dlog = log.scope('push');

export const PING_MS = 45e3;

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

/** A new device record and its token. Storing it is push.js#addAppDevice's job. */
export function mint({ installId, name, ua } = {}) {
  const id = crypto.randomBytes(12).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  return {
    token: `hmd_${id}_${secret}`,
    record: {
      type: 'app', id, tokenHash: sha256(secret),
      // Which installation this is. Registering again (after a new login, say)
      // replaces its old record instead of adding a second one.
      installId: text(installId, 64) || id,
      name: text(name, 60) || 'Android', ua: text(ua, 200), createdAt: now, lastSeenAt: now,
    },
  };
}

/** The device a token belongs to, or null. Every user's list is looked at —
 *  they are small files, and a connection is made a few times a day. */
export function authenticate(token) {
  const m = /^hmd_([0-9a-f]{24})_([\w-]{40,50})$/.exec(String(token || ''));
  if (!m) return null;
  for (const uKey of store.listUserKeys()) {
    const device = store.getPushSubscriptionsFor(uKey).find((s) => s.type === 'app' && s.id === m[1]);
    if (!device) continue;
    if (!crypto.timingSafeEqual(Buffer.from(device.tokenHash), Buffer.from(sha256(m[2])))) return null;
    // Checked live, like a session: a login that is disabled or deleted stops
    // here at once.
    const user = listUsers().find((u) => keyOf(u.username) === uKey);
    return user && !user.disabled ? { userKey: uKey, device } : null;
  }
  return null;
}

/* ---------------- open connections ---------------- */

const streams = new Map(); // device id -> { uKey, res, close() }

export const isConnected = (deviceId) => streams.has(deviceId);

const frame = (event, data, id) => `event: ${event}\n${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`;

function write(deviceId, chunk) {
  const s = streams.get(deviceId);
  if (!s) return false;
  try { s.res.write(chunk); return true; } catch { s.close(); return false; }
}

/** Writes one journal entry to the device's connection; false when it has none. */
export function deliver(deviceId, entry) {
  return write(deviceId, frame('notify', { ...entry.payload, sentAt: entry.at }, entry.seq));
}

export function sendBadge(deviceId, unreadTotal) {
  return write(deviceId, frame('badge', { unreadTotal }));
}

export const anyConnected = () => streams.size > 0;

/** Tells every connected device of this user that an account has changed. */
export function sendChanged(uKey, data) {
  for (const [id, s] of [...streams]) if (s.uKey === uKey) write(id, frame('changed', data));
}

/** Ends a device's connection — it was removed, or its login was. */
export function disconnect(deviceId) { streams.get(deviceId)?.close(); }

/** "Last seen", at most once a minute: it is a file write. */
const seenWritten = new Map();
function touch(uKey, deviceId, force = false) {
  const now = Date.now();
  if (!force && now - (seenWritten.get(deviceId) || 0) < 60e3) return;
  seenWritten.set(deviceId, now);
  const list = store.getPushSubscriptionsFor(uKey);
  const d = list.find((s) => s.id === deviceId);
  if (!d) return;
  d.lastSeenAt = new Date(now).toISOString();
  store.savePushSubscriptionsFor(uKey, list);
}

let hooks = { onAck() {}, standing: () => [] };
export function setHooks(h) { hooks = { ...hooks, ...h }; }

/* ---------------- routes ---------------- */

/**
 * The device's side of it. Mounted BEFORE index.js's `app.use('/api',
 * requireAuth)`: these carry their own credential and never a session.
 */
export function mount(app, { remove }) {
  const auth = (req, res) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
    const who = authenticate(token);
    // `code` is what tells the app that THIS SERVER does not know it any more.
    // A bare 401 may as well come from a proxy in front, and on that the app
    // must not throw its credential away.
    if (!who) res.status(401).json({ error: 'Unknown device', code: 'device-revoked' });
    return who;
  };

  app.get('/api/device/stream', (req, res) => {
    const who = auth(req, res);
    if (!who) return;
    const { userKey: uKey, device } = who;
    // A phone that changed networks comes back while the old connection still
    // looks alive from here. The new one is the one that works.
    disconnect(device.id);
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* 'close' below cleans up */ } }, PING_MS);
    const entry = {
      uKey, res,
      close() {
        clearInterval(ping);
        if (streams.get(device.id) === entry) streams.delete(device.id);
        try { res.end(); } catch { /* already gone */ }
      },
    };
    streams.set(device.id, entry);
    res.on('error', () => entry.close());
    res.on('close', () => {
      const current = streams.get(device.id) === entry;
      entry.close();
      if (current) { touch(uKey, device.id, true); dlog.debug(`${uKey}: the app on ${device.name} disconnected`); }
    });
    touch(uKey, device.id, true);
    dlog.debug(`${uKey}: the app on ${device.name} connected`);
    // Synchronous from here to the end, so no notification can slip in between
    // what the journal answers and the connection being in the map above.
    const since = Number(req.query.since) || journal.currentCursor(uKey);
    const { events, cursor, unreadTotal } = journal.missed(uKey, since, { deviceId: device.id });
    res.write(frame('hello', { cursor: since, unreadTotal, pingSeconds: PING_MS / 1000 }));
    for (const e of events) res.write(frame('notify', e.payload, e.seq));
    res.write(frame('cursor', { cursor }, cursor));
    for (const c of hooks.standing(uKey)) res.write(frame('changed', c));
  });

  app.get('/api/device/pull', (req, res) => {
    const who = auth(req, res);
    if (!who) return;
    touch(who.userKey, who.device.id);
    const since = Number(req.query.since) || journal.currentCursor(who.userKey);
    res.set('Cache-Control', 'no-store');
    res.json(journal.missed(who.userKey, since, { deviceId: who.device.id }));
  });

  /** "This one is on the screen." Settings shows it as the last success, and the
   *  test button waits for it. */
  app.post('/api/device/ack', (req, res) => {
    const who = auth(req, res);
    if (!who) return;
    touch(who.userKey, who.device.id);
    hooks.onAck(who.userKey, who.device.id, text(req.body?.testId, 64));
    res.json({ ok: true });
  });

  /** The app says goodbye: another server was chosen, or notifications turned off. */
  app.delete('/api/device', (req, res) => {
    const who = auth(req, res);
    if (!who) return;
    remove(who.userKey, who.device.id);
    res.json({ ok: true });
  });
}
