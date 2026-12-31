// Hmelj — messages that came back from a snooze, held at the top of the list.
//
// A snoozed message returns to the folder it was taken out of, and there it is
// as old as it always was: three weeks of newer mail lie on top of it. So the
// ones the CLOCK brought back stand in a section of their own above the list
// (public/js/returned.js draws it) until the reader ticks them off. Reading one
// is not ticking it off; starring it is, and so is anything that takes it out
// of the folder — archive, delete, move, another snooze, here or in any other
// mail client. Bringing one back by hand never gets here at all.
//
// ── Why files in DATA_DIR ─────────────────────────────────────────────────
// The same rule as the snooze queue next door (snooze.js): that somebody has
// not dealt with a message yet is written nowhere else, and cache.sqlite may be
// thrown away at any time.
//
// ── Whose record ──────────────────────────────────────────────────────────
// It belongs to whoever snoozed the message (`uKey`, their own key), also in a
// mailbox shared with them: nobody else asked for a reminder.
//
// ── Finding the message again ─────────────────────────────────────────────
// By uid, and by Message-ID when that uid is gone: archived and undone, the
// message has a new one. A record whose message is not in the folder is not
// dropped at once — it is out of sight immediately, and forgotten after
// GONE_GRACE_MS, so an Undo finds it where it was.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from './config.js';
import { log } from './log.js';
import { listUsers, runAsAccount, userKey } from './session.js';
import * as cache from './cache.js';
import * as events from './events.js';

const rlog = log.scope('returned');

/** How long a ticked-off record stays around for its Undo. */
const DONE_GRACE_MS = 24 * 3600e3;
/** How long a record outlives its message leaving the folder. */
const GONE_GRACE_MS = 10 * 60e3;
/** A mail server that could not be asked is asked again, but not at every list. */
const RECHECK_EVERY_MS = 60e3;

/* ---------- storage: one file per record, as in snooze.js ---------- */

const dirFor = (uKey) => path.join(config.dataDir, 'users', uKey, 'returned');
const fileFor = (uKey, id) => path.join(dirFor(uKey), `${id}.json`);
const validId = (id) => /^[0-9a-f-]{36}$/i.test(String(id));

function write(uKey, rec) {
  fs.mkdirSync(dirFor(uKey), { recursive: true });
  const tmp = `${fileFor(uKey, rec.id)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, fileFor(uKey, rec.id));
  return rec;
}

function remove(uKey, id) {
  try { fs.unlinkSync(fileFor(uKey, id)); } catch { /* already gone */ }
}

/** Every record of one user, the latest return first. */
function all(uKey) {
  let names;
  try { names = fs.readdirSync(dirFor(uKey)); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(dirFor(uKey), n), 'utf8'))); }
    catch (e) { rlog.warn(`Unreadable record ${n}:`, e.message); }
  }
  return out.sort((a, b) => b.since - a.since);
}

const byIds = (uKey, ids) => {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter(validId).map(String));
  return all(uKey).filter((r) => wanted.has(r.id));
};
const isActive = (rec) => !rec.doneAt;
const everyQueue = () => listUsers().map((u) => userKey(u.username));

/* ---------- the record's life ---------- */

/** A snooze has just run out and its message is back in `folder`. */
export function remember(uKey, { accountId, ownerUsername, folder, uid = null, messageId = null, starred = null, since = Date.now() }) {
  // Without either there is no telling which message this is about.
  if (uid == null && !messageId) return null;
  for (const rec of all(uKey)) {
    if (rec.accountId === accountId && messageId && rec.messageId === messageId) remove(uKey, rec.id);
  }
  const rec = write(uKey, { id: crypto.randomUUID(), accountId, ownerUsername, folder, uid, messageId, starred, since, doneAt: null, goneAt: null });
  events.broadcast(uKey, accountId);
  return rec;
}

/** Ticked off. Kept for a while, so that it can be taken back. */
export function settle(uKey, ids) {
  const recs = byIds(uKey, ids).filter(isActive);
  for (const rec of recs) write(uKey, { ...rec, doneAt: Date.now() });
  for (const id of new Set(recs.map((r) => r.accountId))) events.broadcast(uKey, id);
  return recs.length;
}

/** "Undo" of settle — also of the star that did it, which stays: it is the
 *  NEXT star that ticks the message off again (see `starred` in pinsFor). */
export function restore(uKey, ids) {
  const recs = byIds(uKey, ids);
  for (const rec of recs) write(uKey, { ...rec, doneAt: null, goneAt: null, starred: null });
  for (const id of new Set(recs.map((r) => r.accountId))) events.broadcast(uKey, id);
  return recs.length;
}

/** Which of these records there are: Map id -> { accountId, done }. */
export function states(uKey, ids) {
  return new Map(byIds(uKey, ids).map((r) => [r.id, { accountId: r.accountId, done: !isActive(r) }]));
}

/** These messages are being snoozed again. Returns when each of them had come
 *  back, by uid, for the Undo of that snooze (index.js, the snooze route).
 *  `peek` only looks. */
export function takeFor(uKey, accountId, folder, uids, { peek = false } = {}) {
  const wanted = new Set(uids.map(String));
  const since = new Map();
  for (const rec of all(uKey)) {
    if (rec.accountId !== accountId || rec.folder !== folder || !wanted.has(String(rec.uid))) continue;
    if (isActive(rec)) since.set(String(rec.uid), rec.since);
    if (!peek) remove(uKey, rec.id);
  }
  return since;
}

export function forgetAccount(accountId) {
  for (const uKey of everyQueue()) for (const rec of all(uKey)) if (rec.accountId === accountId) remove(uKey, rec.id);
}

export function folderMoved(accountId, move) {
  for (const uKey of everyQueue()) {
    for (const rec of all(uKey)) {
      const folder = rec.accountId === accountId ? move(rec.folder) : rec.folder;
      if (folder !== rec.folder) write(uKey, { ...rec, folder });
    }
  }
}

/* ---------- what a listing asks ---------- */

/**
 * The messages to hold at the top for this person, latest first:
 * [{ id, since, accountId, ownerKey, folder, uid, tid }].
 *
 * `accounts` is [{ id, ownerKey }] — the mailboxes the listing covers, so an
 * account no longer shared with them drops out by itself. Everything a record
 * has to notice is noticed here, where it is about to be shown: the star set
 * in another mail client, the message moved away, the Undo that brought it back.
 */
export function pinsFor(uKey, accounts, { folder = null } = {}) {
  if (!config.cacheEnabled) return [];
  const owners = new Map(accounts.map((a) => [a.id, a.ownerKey]));
  const now = Date.now();
  const pins = [];
  for (const rec of all(uKey)) {
    if (rec.doneAt) {
      if (now - rec.doneAt > DONE_GRACE_MS) remove(uKey, rec.id);
      continue;
    }
    const ownerKey = owners.get(rec.accountId);
    if (!ownerKey || (folder != null && rec.folder !== folder)) continue;
    const at = cache.locateReturned(ownerKey, rec.accountId, rec.folder, rec.uid, rec.messageId);
    if (!at) {
      if (rec.goneAt && now - rec.goneAt > GONE_GRACE_MS) remove(uKey, rec.id);
      else if (!rec.goneAt && cache.hasSyncedBefore(ownerKey, rec.accountId, rec.folder)) recheck(uKey, rec);
      continue;
    }
    const next = { ...rec, uid: at.uid, messageId: rec.messageId || at.messageId, goneAt: null };
    // A star the message already had when it came back says nothing. One set
    // since ticks it off, wherever it was set.
    if (rec.starred == null || (rec.starred && !at.flagged)) next.starred = at.flagged;
    else if (at.flagged && !rec.starred) next.doneAt = now;
    if (JSON.stringify(next) !== JSON.stringify(rec)) write(uKey, next);
    if (!next.doneAt) pins.push({ id: rec.id, since: rec.since, accountId: rec.accountId, ownerKey, folder: rec.folder, uid: at.uid, tid: at.tid });
  }
  return pins;
}

/** Marks the rows of a listing that are pinned messages. `top` says that they
 *  are the section above the list; in a search or the starred list they only
 *  carry the mark. A conversation row answers for every one in it. */
export function mark(rows, pins, { accountId = null, top = false } = {}) {
  if (!pins.length) return rows;
  return rows.map((m) => {
    const acc = m.account?.id || accountId;
    const mine = pins.filter((p) => p.accountId === acc
      && (m.threadUids ? p.tid === m.threadId : p.folder === (m.folder || p.folder) && String(p.uid) === String(m.uid)));
    return mine.length ? { ...m, returned: { ids: mine.map((p) => p.id), since: Math.max(...mine.map((p) => p.since)), top } } : m;
  });
}

/* ---------- keeping the message in the cache ----------
 * A folder's cache is its newest messages by date, and a full scan throws out
 * what is not among them. The very messages this file is about are the old
 * ones, so sync.js asks here what else has to stay. */

function activeIn(accountId, folder) {
  return everyQueue().flatMap((uKey) => all(uKey)
    .filter((r) => isActive(r) && !r.goneAt && r.uid != null && r.accountId === accountId && r.folder === folder)
    .map((rec) => ({ uKey, rec })));
}

/** The uids a full scan did not report and must not throw out. On IMAP only
 *  from its lowest uid up: below that nothing is thrown out anyway, and a lower
 *  one in the set would move that floor (cache.js#pruneMissing). */
export function keepUids(accountId, folder, fetched) {
  const here = new Set(fetched.map(String));
  const floor = Math.min(...fetched.map(Number));
  return activeIn(accountId, folder).map(({ rec }) => rec.uid)
    .filter((u) => !here.has(String(u)) && !(Number(u) < floor));
}

/** After the flags pass, which asked the server for every cached message: one
 *  it does not know any more is gone. IMAP rows are removed there; the other
 *  protocols also leave a message out when reading it merely failed, so there
 *  it takes two passes in a row. */
export function noteAsked(accountId, folder, asked, answered) {
  const wanted = new Set(asked.map(String)), here = new Set(answered.map(String));
  for (const { uKey, rec } of activeIn(accountId, folder)) {
    if (!wanted.has(String(rec.uid)) || /^\d+$/.test(String(rec.uid))) continue;
    const absent = here.has(String(rec.uid)) ? 0 : (rec.absent || 0) + 1;
    if (absent === (rec.absent || 0)) continue;
    write(uKey, { ...rec, absent, goneAt: absent >= 2 ? Date.now() : null });
    if (absent >= 2) cache.removeMessages(userKey(rec.ownerUsername), accountId, folder, [rec.uid]);
  }
}

let hooks = { isStillThere: null };
/** Set by index.js at boot, the way snooze.js is handed its move. */
export function setHooks(h) { hooks = { ...hooks, ...h }; }

const asked = new Map(); // record id -> when the mail server was last asked

/** Not in the cache: moved away, or did the cache lose it (deleted and filled
 *  again with the newest messages only)? The mail server knows; the hook puts
 *  the row back when it is still there. */
function recheck(uKey, rec) {
  if (!hooks.isStillThere || Date.now() - (asked.get(rec.id) || 0) < RECHECK_EVERY_MS) return;
  asked.set(rec.id, Date.now());
  const owner = listUsers().find((u) => u.username === rec.ownerUsername);
  if (!owner) { remove(uKey, rec.id); return; }
  runAsAccount({ id: owner.id, username: owner.username }, rec.accountId, () => hooks.isStillThere(rec), { purpose: 'snooze' })
    .then((there) => {
      const now = all(uKey).find((r) => r.id === rec.id);
      if (!now || now.goneAt || now.doneAt) return;
      if (there) events.broadcast(uKey, rec.accountId);
      else if (!cache.locateReturned(userKey(rec.ownerUsername), rec.accountId, rec.folder, now.uid, now.messageId)) write(uKey, { ...now, goneAt: Date.now() });
    })
    .catch((e) => rlog.debug(`Could not look for a returned message in ${rec.folder}: ${e.message}`));
}
