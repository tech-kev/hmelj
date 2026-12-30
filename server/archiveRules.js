// Hmelj — the filters that run when a message is archived ("when": "archive").
//
// Somebody done with a message presses Archive, and a filter says where in the
// Archive it belongs: bills into Archive/Bills. The filters are looked at BEFORE
// the message moves, so it moves once, straight to its place, and the undo is
// the ordinary one (server/refile.js).
//
// Every way of archiving goes through file() below: the button and its bulk
// tasks (index.js, bulkJobs.js), the mailbox analysis, "Archive before…" and the
// nightly sweep (archive.js). A message moved to some other folder by hand is
// not archived, and no filter here has a say in that.
//
// Whatever goes wrong while looking — headers that cannot be read, a folder that
// is gone — the message is archived all the same, into the ordinary Archive.
import * as imap from './mailClient.js';
import * as cache from './cache.js';
import * as userLog from './userLog.js';
import { wants, samePath } from './filters.js';
import { isInArchive } from './scope.js';
import { store } from './store.js';
import { config } from './config.js';
import { currentUser } from './session.js';
import { log } from './log.js';

const alog = log.scope('archive-rules');

const FLAG_ACTIONS = { markRead: ['\\Seen', true], markUnread: ['\\Seen', false], star: ['\\Flagged', true] };
const HAS_FLAG = { '\\Seen': 'seen', '\\Flagged': 'flagged' };

/** The filters that run on archiving in this account, in the order they run:
 *  "All accounts" first, then the account's own (filters.js#runFilters). */
export function archiveFilters(filters, accountId) {
  return (filters || []).filter((f) => f.enabled && f.when === 'archive' && (!f.accountId || f.accountId === accountId))
    .sort((a, b) => (a.accountId ? 1 : 0) - (b.accountId ? 1 : 0));
}

/**
 * Where each message goes: [{ target, uids, add, remove, filter }], in the order
 * the messages were given. The first matching filter that moves decides the
 * folder, `home` is the Archive for all the others; flags of the filters on the
 * way there are collected. Actions a filter may not have on archiving are passed
 * over (store.js#ARCHIVE_ACTIONS). `messages` may lack some of `uids`: nothing
 * is known about those, so they go home.
 */
export async function groupByTarget(uids, messages, filters, { folder, home, textOf = () => '', exists = () => true, onMissing = () => {} }) {
  const known = new Map(messages.map((m) => [String(m.uid), m]));
  const groups = new Map();
  for (const uid of uids) {
    const msg = known.get(String(uid));
    const flags = new Map();
    let target = home, by = null;
    for (const f of msg ? filters : []) {
      if (!await wants(msg, f, () => textOf(msg))) continue;
      const actions = f.actions || [];
      for (const a of actions) if (FLAG_ACTIONS[a.type]) flags.set(...FLAG_ACTIONS[a.type]);
      const to = actions.find((a) => a.type === 'move' && a.value && !samePath(a.value, folder))?.value;
      if (!to) continue;
      if (exists(to)) { target = to; by = f; } else onMissing(f, to);
      break;
    }
    const add = [...flags].filter(([, on]) => on).map(([k]) => k).sort();
    const remove = [...flags].filter(([, on]) => !on).map(([k]) => k).sort();
    const key = JSON.stringify([target, add, remove]);
    if (!groups.has(key)) groups.set(key, { target, uids: [], add, remove, filter: by });
    groups.get(key).uids.push(uid);
  }
  return [...groups.values()];
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** What the filters look at, from the cache where it has the message and from the
 *  mail server, many at a time, where it does not. */
async function readMessages(folder, uids) {
  const { userKey: uKey, accountId } = currentUser();
  const found = config.cacheEnabled ? chunks(uids, 500).flatMap((part) => cache.getMessagesByUids(uKey, accountId, folder, part)) : [];
  const have = new Set(found.map((m) => String(m.uid)));
  for (const part of chunks(uids.filter((u) => !have.has(String(u))), 250)) {
    // Once more after a failure: a connection that has gone stale says so on use.
    try { found.push(...await imap.getEnvelopes(folder, part).catch((e) => { if (e.renumbered) throw e; return imap.getEnvelopes(folder, part); })); }
    catch (e) {
      if (e.renumbered) throw e;
      alog.warn(`${folder}: could not read ${part.length} message(s) to run the filters on: ${e.message}`);
    }
  }
  return found;
}

/** A message's text, '' when it has none, null when it could not be read. */
async function textOf(folder, uid) {
  const { userKey: uKey, accountId } = currentUser();
  const full = (config.cacheEnabled && cache.getMessageContent(uKey, accountId, folder, uid))
    || await imap.getMessage(folder, uid).catch((e) => { if (e.renumbered) throw e; return null; });
  return full ? full.text || full.html || '' : null;
}

/** In Settings › Log, where somebody wondering why nothing is sorted looks. */
function report(filter, target, home, reason) {
  const { userKey: uKey, accountId } = currentUser();
  userLog.record(uKey, {
    level: 'warn', category: 'filter', accountId,
    message: `Filter "${filter?.name || ''}": could not archive into "${target}"`,
    detail: `${reason}\nArchived in "${home}" instead.`,
  });
}

async function plan(folder, uids, home, lost) {
  const everything = [{ target: home, uids, add: [], remove: [], filter: null }];
  try {
    const { userKey: uKey, accountId } = currentUser();
    const filters = archiveFilters(store.getFiltersFor(uKey), accountId);
    if (!filters.length) return everything;
    const folders = config.cacheEnabled ? cache.getFolders(uKey, accountId) : [];
    const missing = new Map();
    const messages = await readMessages(folder, uids);
    const seen = new Map(messages.map((m) => [String(m.uid), m]));
    const groups = await groupByTarget(uids, messages, filters, {
      folder, home,
      textOf: (m) => textOf(folder, m.uid),
      exists: (path) => !lost.has(path) && (!folders.length || folders.some((f) => samePath(f.path, path))),
      onMissing: (f, path) => { if (!lost.has(path)) missing.set(path, f); },
    });
    for (const [path, f] of missing) { lost.add(path); report(f, path, home, 'The folder does not exist any more.'); }
    return groups.map((g) => ({ ...g, messages: g.uids.map((u) => seen.get(String(u))).filter(Boolean) }));
  } catch (e) {
    if (e.renumbered) throw e; // these uids are other messages now: move nothing
    alog.warn(`${folder}: archiving without the filters:`, e.message);
    return everything;
  }
}

/** Sets a group's flags, while its uids still mean something. Returns what takes
 *  them back, by the uids of now: only what was not that way already. */
async function flag(folder, { uids, add, remove, messages }) {
  if (!add.length && !remove.length) return [];
  try { await imap.setFlags(folder, uids, { add, remove }); }
  catch (e) {
    if (e.renumbered) throw e;
    alog.warn(`${folder}: could not set the flags of a filter:`, e.message);
    return [];
  }
  const changed = (f, on) => messages.filter((m) => !!m[HAS_FLAG[f]] !== on).map((m) => m.uid);
  return [
    ...add.map((f) => ({ uids: changed(f, true), add: [], remove: [f] })),
    ...remove.map((f) => ({ uids: changed(f, false), add: [f], remove: [] })),
  ].filter((r) => r.uids.length);
}

/**
 * Gmail's All Mail also holds what is in the Archive already. Archiving that once more
 * only gave it a second label there. Asked of the server, since a label may have been
 * changed elsewhere a moment ago. Returns the uids that are not in the Archive.
 */
async function withoutArchived(folder, uids, home) {
  const { userKey: uKey, accountId } = currentUser();
  const row = config.cacheEnabled && cache.getFolders(uKey, accountId).find((f) => f.path === folder);
  if (row?.specialUse !== '\\All') return uids;
  let rows;
  try { rows = await imap.fetchLabels(folder, uids); }
  catch (e) {
    if (e.renumbered) throw e;
    alog.warn(`${folder}: could not read the labels:`, e.message);
  }
  if (!rows) return uids;
  if (cache.labelledFolder(accountId)?.path === folder) cache.setLabels(uKey, accountId, folder, rows);
  const inside = (path) => isInArchive({ path, delimiter: row.delimiter }, { archiveFolder: home });
  const there = new Set(rows.filter((r) => r.labels.some(inside)).map((r) => cache.uidKey(r.uid)));
  return uids.filter((u) => !there.has(cache.uidKey(u)));
}

/**
 * Archives messages of one folder, each to where the filters want it. In the
 * account's context.
 *
 * `move(uids, target)` does one move, with whatever bookkeeping the caller has,
 * and answers like mailClient.js#moveMessages. It should note where the messages
 * landed (filters.js#noteFiled) before that folder is read again, or the filters
 * for new mail take them for new. A filter's folder that refuses is replaced by
 * the Archive, and remembered in `lost` for the caller's next batch. `stopped`
 * says that the caller has given up, rather than the folder. `onAlready` is told which
 * were in the Archive before and stay as they are.
 *
 * Returns the moves: [{ target, uids, uidMap, validity, restore }], `restore`
 * being the flags an undo takes back.
 */
export async function file(folder, all, home, move, { lost = new Set(), stopped = () => false, onAlready = null } = {}) {
  const moves = [];
  const uids = await withoutArchived(folder, all, home);
  if (uids.length < all.length) { const left = new Set(uids); onAlready?.(all.filter((u) => !left.has(u))); }
  if (!uids.length) return moves;
  for (const g of await plan(folder, uids, home, lost)) {
    const restore = await flag(folder, g);
    let { target } = g, res;
    try { res = await move(g.uids, target); }
    catch (e) {
      if (target === home || e.renumbered || e.fatal || stopped()) throw e;
      lost.add(target);
      report(g.filter, target, home, e.message);
      target = home;
      res = await move(g.uids, target);
    }
    moves.push({ target, uids: g.uids, uidMap: res?.uidMap || null, validity: res?.validity, ...(restore.length ? { restore } : {}) });
  }
  return moves;
}

/** Is this folder the account's Archive or one inside it? What lies there is
 *  archived already. */
export function isArchived(account, path) {
  const { userKey: uKey } = currentUser();
  const folder = config.cacheEnabled && cache.getFolders(uKey, account.id).find((f) => f.path === path);
  return isInArchive(folder || { path }, account);
}
