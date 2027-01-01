// Hmelj — what each user has been notified about lately, so a device that was
// not reachable can ask for what it missed.
//
// A push service forgets. It holds a notification for a while (the TTL), keeps
// only the newest one per topic, and says nothing about what it dropped. The
// Android app without Firebase has no such service at all, only a connection
// that is sometimes down. Both therefore carry a cursor — the number of the last
// notification they saw — and `missed()` answers with what came after it.
//
// Coming back must not mean a flood, so what is answered is not a replay:
//   - mail that has been read, deleted or moved to Trash since is left out;
//   - mail of an account the user can no longer see is left out (a share that
//     was taken back must not go on leaking subjects);
//   - a reminder for a meeting that has already begun is left out;
//   - past MAX_REPLAY messages the rest is one line, "N more new messages".
//
// One JSON file per user in DATA_DIR, mode 600, a hundred entries or two days.
// Read from disk every time instead of being kept in memory: it is small, it is
// needed at most once per notification, and a user directory can be renamed or
// retired under a running server — a stale copy would hand one person's
// subjects to whoever gets the name next.
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { config } from './config.js';
import * as cache from './cache.js';
import { accessorKeysFor } from './accounts.js';
import { store } from './store.js';
import * as unread from './unread.js';
import * as pushI18n from './pushI18n.js';
import { log } from './log.js';

const jlog = log.scope('push');

const MAX_ENTRIES = 100;
const MAX_AGE_MS = 48 * 3600e3;
/** Messages replayed one by one; anything beyond is counted in one summary. */
export const MAX_REPLAY = 5;
const TEST_AGE_MS = 2 * 60e3;
const CALENDAR_GRACE_MS = 10 * 60e3;
/** Mail remembered as dealt with (mailKey below), newest last. */
const MAX_TOLD = 1000;

const fileFor = (uKey) => path.join(config.dataDir, 'users', uKey, 'push-journal.json');

function load(uKey) {
  try {
    const d = JSON.parse(fs.readFileSync(fileFor(uKey), 'utf8'));
    return { last: Number(d.last) || 0, entries: Array.isArray(d.entries) ? d.entries : [], told: Array.isArray(d.told) ? d.told : [] };
  } catch { return { last: 0, entries: [], told: [] }; }
}

function save(uKey, data) {
  const file = fileFor(uKey);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (e) {
    // The live delivery does not depend on this; only catching up does.
    jlog.warn(`Could not write the notification journal of ${uKey}: ${e.message}`);
  }
}

/**
 * Records one notification and gives it its number.
 *
 * The number is a clock reading that never goes backwards, not a plain
 * counter: if the file is ever lost, a counter would restart at 1 and every
 * device's cursor would sit far above it, waiting for numbers that never come.
 *
 * `owner` is whose cache the message lives in (a shared account's owner, not
 * the person being told), `messageId` finds it again after a move, `target`
 * limits the entry to one device. `told` are the mailKey()s this notification
 * covers.
 */
export function append(uKey, payload, { owner = uKey, messageId = null, target = null, told = [] } = {}, now = Date.now()) {
  const data = load(uKey);
  const prev = [...data.entries].reverse().find((e) => !e.target)?.seq || 0;
  const entry = { seq: Math.max(data.last + 1, now), at: now, owner, messageId, target, payload };
  data.last = entry.seq;
  data.entries = [...newest(data.entries.filter((e) => now - e.at < MAX_AGE_MS), MAX_ENTRIES - 1), entry];
  if (told.length) data.told = [...data.told, ...told].slice(-MAX_TOLD);
  save(uKey, data);
  return { ...entry, prev };
}

/* ---------- one mail, one notification ----------
 * To the poller a message is new when its uid is, and a uid changes with every
 * move: an unread mail filed from the phone turned up as new mail in the other
 * folder and rang again, and so did the half of a burst that had gone out
 * before a restart. What has been dealt with is therefore remembered by what a
 * move leaves alone. The arrival time is part of it because some senders
 * (printers, cron jobs) use one Message-ID for everything they ever send.
 */
export function mailKey(accountId, m) {
  if (!m.messageId) return null;
  const at = Math.floor(new Date(m.internalDate || m.date || 0).getTime() / 1000) || 0;
  return crypto.createHash('sha256').update(`${accountId}\0${m.messageId}\0${at}`).digest('base64url').slice(0, 16);
}

export const toldSet = (uKey) => new Set(load(uKey).told);

/** Dealt with without a notification: it arrived while things were to stay quiet. */
export function markTold(uKey, keys) {
  const data = load(uKey);
  const add = keys.filter((k) => k && !data.told.includes(k));
  if (!add.length) return;
  data.told = [...data.told, ...add].slice(-MAX_TOLD);
  save(uKey, data);
}

/** Where a device that starts now begins: nothing before this is news to it. */
export function currentCursor(uKey, now = Date.now()) {
  return Math.max(load(uKey).last, now);
}

/* ---------- what a notification is about ----------
 * `notice` names it, in every payload, for a receiver that treats them
 * differently. `kind` and `data.kind` stay what they were: the Android shell and
 * public/sw.js go by them.
 *   mail              a new message
 *   more              "N more new messages", no message in particular
 *   returned          a snoozed message is back
 *   return-failed     a snoozed message could not come back
 *   send-failed       not sent; the message is in Drafts
 *   scheduled-failed  not sent; the message is in Scheduled mail
 *   calendar, followup, test
 * Entries written before there was a `notice` are told apart as they used to be.
 */
const isMail = (p) => (p.notice ? p.notice === 'mail'
  : p.kind !== 'calendar' && p.kind !== 'followup' && !!p.data?.accountId && p.data?.uid !== undefined);

/** The newest `max`, where mail gives way first: that there was more of it is
 *  easily said, but nothing stands in for an appointment or a failed message. */
function newest(entries, max) {
  let over = entries.length - max;
  const kept = over > 0 ? entries.filter((e) => !(over > 0 && isMail(e.payload) && over--)) : entries;
  return kept.slice(-max);
}

/**
 * An entry brought up to date, or null when it is not news any more.
 * Only what the cache can answer: with an entry that is not about one message
 * there is nothing to look up and it stands as it is.
 */
export function refresh(uKey, entry, now = Date.now()) {
  const p = entry.payload;
  if (p.kind === 'calendar') {
    const start = Number(p.data?.start) || 0;
    return now - entry.at < CALENDAR_GRACE_MS || start + CALENDAR_GRACE_MS > now ? entry : null;
  }
  if (p.test) return now - entry.at < TEST_AGE_MS ? entry : null;
  const accountId = p.data?.accountId;
  if (accountId && !accessorKeysFor(entry.owner, accountId).includes(uKey)) return null;
  if (!isMail(p) || !entry.messageId) return entry;
  const at = cache.locateNotified(entry.owner, accountId, p.data.folder, p.data.uid, entry.messageId);
  if (!at || at.seen || at.discarded) return null;
  if (at.folder === p.data.folder && String(at.uid) === String(p.data.uid)) return entry;
  return { ...entry, payload: { ...p, data: { ...p.data, folder: at.folder, uid: at.uid } } };
}

/**
 * What a device whose cursor is `since` has not seen and should still be told,
 * oldest first. `cursor` is where it stands afterwards — past everything that
 * was left out as well, or those would be looked at again on every reconnect.
 */
export function missed(uKey, since, { deviceId = null } = {}, now = Date.now()) {
  const data = load(uKey);
  const from = Number(since) || 0;
  const cursor = Math.max(from, data.last);
  const byTag = new Map(); // a later notification with the same tag replaces the earlier one
  for (const e of data.entries) {
    if (e.seq <= from || now - e.at >= MAX_AGE_MS) continue;
    if (e.target && e.target !== deviceId) continue;
    const fresh = refresh(uKey, e, now);
    const key = e.payload.tag || String(e.seq);
    byTag.delete(key);
    if (fresh) byTag.set(key, fresh);
  }
  let events = [...byTag.values()];
  const mail = events.filter((e) => isMail(e.payload));
  const extra = mail.length - MAX_REPLAY;
  if (extra > 0) {
    const drop = new Set(mail.slice(0, extra).map((e) => e.seq));
    const lang = store.getSettingsFor(uKey).language || 'en';
    const lastDropped = mail[extra - 1];
    events = events.filter((e) => !drop.has(e.seq));
    events.push({
      seq: lastDropped.seq,
      at: lastDropped.at,
      payload: {
        notice: 'more',
        title: 'Hmelj',
        body: moreText(lang, extra),
        icon: '/icons/icon-192.png',
        tag: 'hmelj-catchup',
        data: {},
      },
    });
  }
  // By number, the summary too: a device skips what is below the last one it saw.
  events.sort((a, b) => a.seq - b.seq);
  const unreadTotal = totalFor(uKey);
  // "N more new messages" from the time itself names nobody; once nothing is
  // unread any more it is about nothing either.
  if (unreadTotal === 0) events = events.filter((e) => !e.payload.data?.folder || e.payload.data?.uid !== undefined);
  return {
    cursor,
    unreadTotal,
    events: events.map((e) => ({ seq: e.seq, payload: { ...e.payload, sentAt: e.at, unreadTotal, catchUp: true } })),
  };
}

/** "3 more new messages", optionally naming the folder. */
export function moreText(lang, n, folder = '') {
  const key = folder
    ? (n === 1 ? '1 more new message in {folder}' : '{n} more new messages in {folder}')
    : (n === 1 ? '1 more new message' : '{n} more new messages');
  return pushI18n.t(lang, key).replace('{n}', n).replace('{folder}', folder === 'INBOX' ? pushI18n.t(lang, 'Inbox') : folder);
}

function totalFor(uKey) {
  try { const n = unread.unreadTotalForKey(uKey); return typeof n === 'number' ? n : undefined; } catch { return undefined; }
}

/** The one entry with this number, for a retry that has to ask whether it is
 *  still worth sending. */
export function entryOf(uKey, seq) {
  return load(uKey).entries.find((e) => e.seq === seq) || null;
}
