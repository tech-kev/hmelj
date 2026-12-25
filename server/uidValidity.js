// Hmelj — noticing that a mail server has renumbered a folder.
//
// An IMAP uid names a message only together with its folder's UIDVALIDITY. When
// a server hands out a new one (a mailbox restored from a backup, a migration, a
// folder deleted and made again under the same name), every uid written down
// before means nothing any more — or worse, a different message. Everything
// Hmelj holds is written down by uid: the cache, the analysis index, the undo
// of a delete, a background task with three thousand uids still to go.
//
// So the value is kept per folder and compared each time a mailbox is opened
// (imapClient.js#withMailbox), which costs nothing: SELECT reports it anyway.
// When it differs,
//   - everything stored by uid for that folder is dropped, here and by whoever
//     registered with onRenumbered(), before anybody can act on it;
//   - the operation that ran into it fails, if it was given uids from outside;
//   - the folder is read again. `known` remembers which messages were cached, so
//     that sync.js does not take the whole folder for new mail.
//
// A folder without a stored value (every cache from before this file) simply
// takes the first one it sees: nothing is dropped, nothing is read again.
//
// Backends without the concept (Exchange, Graph, JMAP) never record a value, and
// a folder without one passes every check.
import { AsyncLocalStorage } from 'node:async_hooks';
import { db } from './cache.js';
import * as cache from './cache.js';
import { log } from './log.js';

const vlog = log.scope('uidvalidity');

const getStmt = db.prepare('SELECT value, known FROM folder_validity WHERE user_key=? AND account_id=? AND folder=?');
const putStmt = db.prepare(`INSERT INTO folder_validity (user_key, account_id, folder, value, known) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (user_key, account_id, folder) DO UPDATE SET value=excluded.value, known=excluded.known`);

/** The value this folder's stored uids belong to, or null when none is known. */
export function current(uKey, accountId, folder) {
  return getStmt.get(uKey, accountId, folder)?.value ?? null;
}

export const RENUMBERED = 'The mail server has renumbered this folder, so nothing was changed. It is being read again. Please try again in a moment.';

/** 409: the request was fine, the list it was made from is not any more. */
export function renumberedError() {
  return Object.assign(new Error(RENUMBERED), { status: 409, renumbered: true });
}

/* ---------- holding an operation to the uids it was given ----------
 * By default an operation is held to what is stored when it starts. That is not
 * enough for uids that are older than that: a list on somebody's screen, a task
 * that has run for minutes, a snooze from last month. Whoever kept the value next
 * to such uids runs the work inside holdTo(). */
const held = new AsyncLocalStorage(); // { [accountId\0folder]: value }

export function holdTo(accountId, folder, value, fn) {
  if (value == null) return fn();
  return held.run({ ...held.getStore(), [`${accountId}\0${folder}`]: String(value) }, fn);
}

/** What the mailbox has to report for an operation on given uids to go ahead,
 *  or null when nothing is known to compare with. */
export function expected(uKey, accountId, folder) {
  return held.getStore()?.[`${accountId}\0${folder}`] ?? current(uKey, accountId, folder);
}

/** What a message is recognised by when its uid no longer can be. */
export function messageMark(m) {
  if (m.messageId) return `m:${m.messageId}`;
  return `d:${m.date ? new Date(m.date).getTime() : 0}|${m.from?.address || ''}|${m.subject || ''}`;
}

const listeners = [];
/** `fn(userKey, accountId, folder)`, called at once and synchronously. */
export function onRenumbered(fn) { listeners.push(fn); }

/** A mailbox was opened and reports `live`. True when that means renumbered. */
export function observe(uKey, accountId, folder, live) {
  const row = getStmt.get(uKey, accountId, folder);
  if (row?.value === live) return false;
  if (!row) { putStmt.run(uKey, accountId, folder, live, null); return false; }
  const cached = db.prepare('SELECT message_id, date, from_addr, subject FROM messages WHERE user_key=? AND account_id=? AND folder=?')
    .all(uKey, accountId, folder)
    .map((r) => messageMark({ messageId: r.message_id, date: r.date, from: { address: r.from_addr }, subject: r.subject }));
  // Renumbered again before it was read: what was known then still is.
  const known = [...new Set([...JSON.parse(row.known || '[]'), ...cached])];
  db.transaction(() => {
    cache.forgetFolderRows(uKey, accountId, folder);
    putStmt.run(uKey, accountId, folder, live, JSON.stringify(known));
  })();
  vlog.warn(`${folder} of ${accountId}: UIDVALIDITY ${row.value} → ${live}, dropped ${cached.length} cached message(s)`);
  for (const fn of listeners) {
    try { fn(uKey, accountId, folder); } catch (e) { vlog.warn(`${folder}: clean-up failed:`, e.message); }
  }
  return true;
}

/** The marks of what was cached before, while the folder has not been read
 *  since; null in the ordinary case. */
export function knownBefore(uKey, accountId, folder) {
  const known = getStmt.get(uKey, accountId, folder)?.known;
  return known ? new Set(JSON.parse(known)) : null;
}
/** The folder has been read again. */
export function settled(uKey, accountId, folder) {
  db.prepare('UPDATE folder_validity SET known=NULL WHERE user_key=? AND account_id=? AND folder=?').run(uKey, accountId, folder);
}

/** For a list answer: { accountId: { folder: value } } of the mailboxes its rows
 *  are in, which the browser sends back with whatever it does to them. */
export function forList(body, scope = {}) {
  const out = {};
  const add = (accountId, folder) => {
    if (!accountId || !folder || out[accountId]?.[folder]) return;
    const value = db.prepare('SELECT value FROM folder_validity WHERE account_id=? AND folder=?').get(accountId, folder)?.value;
    if (value) (out[accountId] ||= {})[folder] = value;
  };
  add(scope.accountId, scope.folder);
  for (const m of body?.messages || []) add(m.account?.id || scope.accountId, m.folder || scope.folder);
  return out;
}
