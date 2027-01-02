// Hmelj — what the background jobs of server/jobs.js actually do. Five kinds:
//
//   mail         one operation (delete, move, flags, expunge) over many
//                messages of one account, in chunks;
//   unsubscribe  leaves many newsletters at once and, if asked, then deletes
//                their mail;
//   filters      the person's filters over everything in one folder;
//   folders      deletes the folders inside one folder, and puts their mail
//                there first if asked;
//   read         marks everything in one folder read, or in it and below it.
//
// ── What the list shows meanwhile ────────────────────────────────────────────
// The moment a job is started, its messages count as gone (or read, or unread),
// although the mail server hears about the last of them minutes later. The list
// routes therefore pass every answer through overlayList() below, which applies
// what is still pending. Without it each background refresh would paint the
// not-yet-deleted messages straight back. Held here rather than in the browser
// so it survives a reload and holds on every device. A message whose chunk
// failed, or whose job was stopped, is released at once and simply reappears.
import * as imap from './mailClient.js';
import * as cache from './cache.js';
import * as sync from './sync.js';
import * as events from './events.js';
import * as analytics from './analytics.js';
import * as mailIndex from './mailIndex.js';
import * as contentCache from './contentCache.js';
import * as accounts from './accounts.js';
import * as jobs from './jobs.js';
import * as userLog from './userLog.js';
import * as draftLinks from './draftLinks.js';
import * as draftFates from './draftFates.js';
import * as uidValidity from './uidValidity.js';
import { forgetFolder, isSpecialFolder, planSubfolderDelete } from './folderRename.js';
import * as filterState from './filterState.js';
import * as archiveRules from './archiveRules.js';
import { activeFilters, sendsMail, readsText, planMessage, noteFiled, samePath } from './filters.js';
import { anchorsIn } from './quoteCollapse.js';
import { store } from './store.js';
import { config } from './config.js';
import { currentUser } from './session.js';
import { pickUnsubscribeAnchor } from './unsubscribe.js';
import { performUnsubscribe, sendUnsubscribeMail, rememberUnsubscribe } from './unsubscribeSend.js';
import { log } from './log.js';

const blog = log.scope('bulk');

// Per round trip. Smaller than archive.js's 200: between two chunks the
// connection is free for whatever the person at the screen just clicked.
const CHUNK = 100;
const RETRY_DELAYS_MS = [1500, 5000];
// This many chunks failing in a row is not a bad message but a dead server.
const GIVE_UP_AFTER = 3;
const BROADCAST_EVERY_MS = 2500;

export const OPS = ['delete', 'expunge', 'move', 'flags'];

/** A discarded draft must also retire its "unfinished answer to X" mark — the
 *  same clean-up the interactive delete route does. */
function forgetDrafts(accountId, uids) {
  const table = store.getDraftLinks();
  const before = JSON.stringify(table);
  for (const u of uids) draftLinks.unlinkDraft(table, accountId, u);
  if (JSON.stringify(table) !== before) store.saveDraftLinks(table);
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done);
});

/* ---------------------------------------------------------------------------
 * What is still pending
 * ------------------------------------------------------------------------- */

const pending = new Map();        // accountId -> Map(folder -> Map(uidKey -> { jobId, gone, add, remove }))
const pendingFolders = new Map(); // accountId -> Map(folder -> jobId): "empty this folder", uids not known yet

const sub = (map, key) => { if (!map.has(key)) map.set(key, new Map()); return map.get(key); };

function hold(accountId, jobId, folder, uids, entry) {
  const m = sub(sub(pending, accountId), folder);
  for (const u of uids) m.set(cache.uidKey(u), { jobId, ...entry });
}
function release(accountId, jobId, folder, uids) {
  const m = pending.get(accountId)?.get(folder);
  if (!m) return;
  // Only what this job put there: a later job may have claimed the message since.
  for (const u of uids) { const k = cache.uidKey(u); if (m.get(k)?.jobId === jobId) m.delete(k); }
  if (!m.size) pending.get(accountId).delete(folder);
}
function releaseJob(accountId, jobId) {
  for (const [folder, m] of pending.get(accountId) || []) {
    for (const [k, e] of m) if (e.jobId === jobId) m.delete(k);
    if (!m.size) pending.get(accountId).delete(folder);
  }
  for (const [folder, id] of pendingFolders.get(accountId) || []) if (id === jobId) pendingFolders.get(accountId).delete(folder);
}

const SEEN = '\\Seen', FLAGGED = '\\Flagged';

/**
 * A list route's answer as it will look once the running jobs are through.
 * `scope` names the mailbox for a single-folder listing, whose rows carry
 * neither account nor folder; `folders` instead of one when the list shows a
 * folder with its subfolders. Adds `pending` — how many messages were left out
 * — so an empty page can say that work is still going on.
 */
export function overlayList(body, scope = {}) {
  if (!body?.messages?.length && !body?.total) return body;
  if (![...pending.values()].some((m) => m.size) && ![...pendingFolders.values()].some((m) => m.size)) return body;
  // Archived from Gmail's All Mail, a message stays in that list (`stays`), except
  // where it shows only what is not archived yet.
  const leaves = (h) => !!h?.gone && (!h.stays || !!scope.unarchived);
  let gone = 0;
  const messages = [];
  for (const m of body.messages || []) {
    const accountId = m.account?.id || scope.accountId;
    const folder = m.folder || scope.folder;
    const box = pending.get(accountId)?.get(folder);
    const uids = m.threadUids?.length ? m.threadUids : [m.uid];
    if (pendingFolders.get(accountId)?.has(folder)) { gone += uids.length; continue; }
    if (!box) { messages.push(m); continue; }
    const held = uids.map((u) => box.get(cache.uidKey(u)));
    // A conversation goes only when all of it here goes; with part of it left,
    // the row stands for that part.
    if (held.every(leaves)) { gone += uids.length; continue; }
    if (held.every((h) => h && !h.gone)) {
      const next = { ...m };
      if (held.every((h) => h.add?.includes(SEEN))) { next.seen = true; if (m.threadUids) next.threadUnseen = 0; }
      if (held.every((h) => h.remove?.includes(SEEN))) { next.seen = false; if (m.threadUids) next.threadUnseen = uids.length; }
      if (held.every((h) => h.add?.includes(FLAGGED))) next.flagged = true;
      if (held.every((h) => h.remove?.includes(FLAGGED))) next.flagged = false;
      messages.push(next);
      continue;
    }
    messages.push(m);
  }
  if (!gone) return { ...body, messages };
  // The total covers every page, this answer one of them: take off everything
  // pending in the mailboxes listed, and never claim less than is on screen.
  let all = gone;
  if (scope.folders) {
    const whole = pendingFolders.get(scope.accountId);
    all = (body.messages || []).filter((m) => whole?.has(m.folder)).length;
    for (const f of scope.folders) if (!whole?.has(f)) for (const h of pending.get(scope.accountId)?.get(f)?.values() || []) if (leaves(h)) all++;
  } else if (scope.folder) {
    all = pendingFolders.get(scope.accountId)?.has(scope.folder) ? body.total
      : [...(pending.get(scope.accountId)?.get(scope.folder)?.values() || [])].filter(leaves).length;
  } else {
    all = 0;
    for (const folders of pending.values()) for (const m of folders.values()) for (const h of m.values()) if (leaves(h)) all++;
  }
  const before = (Number(body.page || 1) - 1) * Number(body.pageSize || 0);
  return { ...body, messages, total: Math.max(before + messages.filter((m) => !m.returned?.top).length, (body.total || 0) - all), pending: gone };
}

/* ---------------------------------------------------------------------------
 * Chunks, shared by both kinds
 * ------------------------------------------------------------------------- */

/** Tells every open tab that mail moved, but not after each of fifty chunks. */
function mailTicker(ownerKeyOf, accountId) {
  let last = 0;
  return () => {
    if (Date.now() - last < BROADCAST_EVERY_MS) return;
    last = Date.now();
    const key = ownerKeyOf();
    if (key) events.broadcastForAccount(key, accountId);
  };
}

/**
 * One operation on one chunk, on the server and in both local indexes. Runs in
 * the account's context. Returns { destination, uidMap } where the server said
 * where the messages went, which is what makes an undo possible.
 */
async function applyChunk(chunk) {
  const { op, folder, uids, target, add = [], remove = [], unread = [] } = chunk;
  const { userKey: uKey, accountId: acctId } = currentUser();
  let result;
  if (op === 'delete') result = await imap.deleteMessages(folder, uids);
  else if (op === 'expunge') { await imap.hardDelete(folder, uids); result = { action: 'expunged' }; }
  else if (op === 'move') {
    result = await imap.moveMessages(folder, uids, target);
    if (chunk.back) noteFiled(target, result?.uidMap); // put back by an undo, not new mail
    await unreadAgain(target, unread, result?.uidMap);
  }
  else if (op === 'flags') result = await imap.setFlags(folder, uids, { add, remove });
  else throw new Error(`Unknown operation "${op}"`);
  // The uids it landed under are only worth keeping together with this.
  if (result?.destination) result = { ...result, validity: result.validity ?? uidValidity.current(uKey, acctId, result.destination) };
  return mirrorChunk(chunk, result);
}

/** An undo: what was unread before it was deleted is unread again. */
async function unreadAgain(target, unread, uidMap) {
  const back = unread.map((u) => uidMap?.[u]).filter((u) => u !== undefined);
  if (back.length) await imap.setFlags(target, back, { add: [], remove: [SEEN] }).catch((e) => blog.warn('Could not restore unread marks:', e.message));
}

/** What the server has done, in both local indexes. */
function mirrorChunk({ op, folder, uids, target, add = [], remove = [], index = [] }, result) {
  const { userKey: uKey, accountId: acctId } = currentUser();
  if (op === 'delete' || op === 'expunge') forgetDrafts(acctId, uids);
  const acc = accounts.getAccount(acctId);
  if (folder === acc?.draftsFolder && (op === 'delete' || op === 'expunge' || (op === 'move' && target === acc.trashFolder))) {
    for (const draftId of draftFates.noteDiscarded(uKey, acctId, uids)) events.draftFate(uKey, acctId, { draftId, state: 'discarded', at: Date.now() });
  }
  const stays = op === 'flags' || result?.action === 'flagged';
  if (config.cacheEnabled) {
    sync.noteLocalWrite(uKey, acctId, folder);
    if (result?.destination) sync.noteLocalWrite(uKey, acctId, result.destination);
    if (op === 'flags') cache.adjustFolderCounts(uKey, acctId, folder, cache.applyFlags(uKey, acctId, folder, uids, { add, remove }));
    else if (stays) cache.applyFlags(uKey, acctId, folder, uids, { add: ['\\Deleted'] });
    else cache.adjustFolderCounts(uKey, acctId, folder, cache.removeMessages(uKey, acctId, folder, uids, { target: op === 'move' ? target : null }));
    if (!stays) mailIndex.soon(acctId, op === 'move' ? target : result?.destination);
  }
  if (!stays) {
    if (op === 'move') analytics.noteMoved(uKey, acctId, folder, uids, target, result?.uidMap);
    else result = { ...result, index: analytics.takeOut(uKey, acctId, folder, uids) };
    const known = index.map((r) => ({ ...r, uid: result?.uidMap?.[r.uid] })).filter((r) => r.uid !== undefined);
    if (known.length) analytics.putBack(uKey, acctId, target, known);
  }
  return result || {};
}

/** Runs `fn` in the account, held to the uids this chunk was given: a folder the
 *  server has renumbered since makes it fail instead of touching other mail. */
const inFolder = (ctx, chunk, fn) => ctx.inAccount((access) => {
  const { accountId } = ctx.job;
  const seen = (ctx.state.uidv ||= {});
  return uidValidity.holdTo(accountId, chunk.folder, chunk.uidv ?? seen[chunk.folder], async () => {
    const result = await fn(access);
    // A job from before anything was known about the folder: from here on, it is.
    if (!chunk.uidv) seen[chunk.folder] ??= uidValidity.current(access.ownerKey, accountId, chunk.folder);
    return result;
  });
});

/* ----- what was about to happen -----
 * Where messages went is only known from the server's answer. A process that
 * dies while waiting for it finds the chunk done after the restart and nothing
 * to undo it with. So what is about to be moved is written down first: which
 * messages (by what they are, not by uid) and from which uid on they can have
 * arrived. Read back in recover(). IMAP only — the other backends cannot say. */

/** Writes it down and returns which of the messages are unread, since deleting
 *  may mark them read on their way to Trash (settings.markReadOnDelete). */
async function noteIntent(ctx, key, chunk, ownerKey) {
  const { op, folder, uids } = chunk;
  if (op !== 'delete' && op !== 'move') return [];
  const fromCache = () => (op === 'delete' && config.cacheEnabled ? cache.unseenAmong(ownerKey, ctx.job.accountId, folder, uids) : []);
  const acc = accounts.currentAccount();
  const dest = op === 'move' ? chunk.target
    : store.getOwnerSettings().deleteBehavior === 'trash' && folder !== acc.trashFolder ? acc.trashFolder : null;
  const here = dest ? await imap.describeMessages(folder, uids) : null;
  if (!here) return fromCache();
  const unread = [...here].filter(([, m]) => !m.seen).map(([u]) => u);
  const from = await imap.nextUid(dest).catch(() => null);
  if (from) {
    ctx.putItem('intent', key, {
      op, folder, dest, from, uidv: chunk.uidv || null, destUidv: uidValidity.current(ownerKey, ctx.job.accountId, dest),
      messages: [...here].map(([uid, m]) => [uid, m.mark]), unread, restore: chunk.unread || [], index: chunk.index || [], back: !!chunk.back,
    });
  }
  return op === 'delete' ? unread : [];
}

/** Finds out how much of a chunk that was cut off has happened after all, and
 *  makes that part undoable. Returns how many messages. */
async function recover(ctx, key) {
  const intent = jobs.items(ctx.job.id, 'intent').find((i) => i.key === String(key));
  if (!intent) return 0;
  const { op, folder, dest, messages } = intent;
  const n = await inFolder(ctx, intent, async ({ ownerKey }) => {
    const here = await imap.describeMessages(folder, messages.map(([u]) => u));
    // Nothing leaves Gmail's All Mail by being archived: there only the other side tells.
    const stays = op === 'move' && config.cacheEnabled && cache.staysInAllMail(ownerKey, ctx.job.accountId, folder, dest);
    const missing = stays ? messages : messages.filter(([u]) => !here.has(u));
    if (!missing.length) return 0;
    const arrived = await imap.arrivedSince(dest, intent.from);
    const destUidv = uidValidity.current(ownerKey, ctx.job.accountId, dest);
    if (intent.destUidv && intent.destUidv !== destUidv) return 0;
    const taken = new Set(undoGroups(ctx.job.id).filter((g) => g.folder === dest).flatMap((g) => g.uids));
    const byMark = new Map();
    for (const [uid, m] of arrived) if (!taken.has(uid)) byMark.set(m.mark, [...(byMark.get(m.mark) || []), uid]);
    const uidMap = {};
    for (const [uid, mark] of missing) { const at = byMark.get(mark)?.shift(); if (at !== undefined) uidMap[uid] = at; }
    const uids = missing.map(([u]) => u).filter((u) => uidMap[u] !== undefined);
    if (!uids.length) return 0;
    if (intent.back) noteFiled(dest, uidMap);
    if (stays) ctx.recovered = new Set([...ctx.recovered || [], ...uids.map((u) => `${folder}\n${u}`)]);
    await unreadAgain(dest, intent.restore, uidMap);
    const chunk = { op, folder, uids, target: dest, index: intent.index };
    const result = mirrorChunk(chunk, { action: 'moved', destination: dest, uidMap, validity: destUidv });
    return noteUndo(ctx, `${key}-${Date.now()}`, chunk, { ...result, unread: op === 'delete' ? intent.unread : [] });
  });
  if (n) blog.info(`${op} in ${folder}: ${n} message(s) had already moved when it was interrupted`);
  jobs.removeItems(ctx.job.id, 'intent', [key]);
  return n;
}

/** For the start of a run: everything an earlier process left open. */
async function recoverAll(ctx, found = null) {
  let n = 0;
  for (const { key, op } of ctx.items('intent')) {
    try { const here = await recover(ctx, key); n += here; found?.(op, here); }
    catch (e) { if (e.fatal) throw e; blog.warn('Could not find out what an interrupted step had done:', e.message); }
  }
  // Counted from what is there: the last figure may not have been saved.
  const undo = undoGroups(ctx.job.id).reduce((sum, g) => sum + g.uids.length, 0);
  if (undo) ctx.state.undo = undo;
  return n;
}

/** applyChunk with patience: a dropped connection or a busy server gets two
 *  more tries. Throws what the last one threw. `key` is the chunk's name in the
 *  job's items. */
async function applyWithRetry(ctx, chunk, key, delays = RETRY_DELAYS_MS) {
  let unread = null;
  for (let attempt = 0; ; attempt++) {
    try {
      // The try before may have got through although its answer did not.
      if (attempt) ctx.state.undo = (ctx.state.undo || 0) + await recover(ctx, key);
      return await inFolder(ctx, chunk, async ({ ownerKey }) => {
        const now = await noteIntent(ctx, key, chunk, ownerKey);
        unread ??= now; // the first answer: a failed try may have marked them read
        return { ...await applyChunk(chunk), unread };
      });
    } catch (e) {
      if (e.fatal || e.renumbered || ctx.cancelled || attempt >= delays.length) throw e;
      blog.debug(`${chunk.op} in ${chunk.folder} failed (${e.message}), trying again`);
      await sleep(delays[attempt], ctx.signal);
      if (ctx.cancelled) throw e;
    }
  }
}

/** Where a chunk landed, kept for the undo. Returns how many it covers. */
function noteUndo(ctx, key, chunk, result) {
  // Written before the intent goes: one of the two is always there.
  const done = () => jobs.removeItems(ctx.job.id, 'intent', [key]);
  if (!result.destination || !result.uidMap || result.destination === chunk.folder) { done(); return 0; }
  const landed = chunk.uids.map((u) => result.uidMap[u]).filter((u) => u !== undefined);
  const unread = (result.unread || []).map((u) => result.uidMap[u]).filter((u) => u !== undefined);
  // The analytics rows of what was deleted, under the uid each has now.
  const index = (result.index || []).map((r) => ({ ...r, uid: result.uidMap[r.uid] })).filter((r) => r.uid !== undefined);
  if (landed.length) ctx.putItem('undo', key, { folder: result.destination, target: chunk.folder, uids: landed, unread, index, uidv: result.validity || null });
  done();
  return landed.length;
}

/**
 * Once at the end instead of after every chunk: real counts for the folders
 * mail left, and a proper look at the ones it arrived in — the chunks only
 * mirrored what the cache happened to hold.
 */
async function settleFolders(ctx, sources, targets) {
  if (!config.cacheEnabled) return;
  try {
    await ctx.inAccount(async ({ ownerKey }) => {
      const acc = accounts.currentAccount();
      for (const folder of sources) {
        const status = await imap.folderStatus(folder).catch(() => null);
        if (status) cache.setFolderCounts(ownerKey, acc.id, folder, status);
      }
      for (const folder of targets) {
        // As deep as the scheduled poll goes, not the shallower on-demand
        // default: hundreds of messages may just have come back at once, by no
        // means all of them among the newest two hundred.
        const limit = store.getOwnerSettings().syncBackfillLimit || 250;
        try { await sync.syncFolderNow(ownerKey, acc, folder, { limit }); }
        catch (e) { blog.warn(`Could not sync "${folder}" after a background job:`, e.message); }
      }
    });
  } catch (e) { blog.debug('settle after job:', e.message); }
}

/** One chunk of an archiving job: the filters may split it over several folders
 *  (archiveRules.js), each with an undo of its own. Returns those folders. */
async function archiveChunk(ctx, chunk, i, lost) {
  const parts = [];
  const move = async (uids, target) => {
    const key = `${i}:${parts.length}`;
    const part = { ...chunk, uids, target };
    parts.push({ key, part });
    const result = await applyWithRetry(ctx, part, key);
    noteFiled(target, result.uidMap);
    Object.assign(parts.at(-1), { result });
    return result;
  };
  let error = null, moves = [];
  try {
    moves = await inFolder(ctx, chunk, () => archiveRules.file(chunk.folder, chunk.uids, chunk.target, move, {
      lost, stopped: () => ctx.cancelled, // What this job had archived itself before it was cut off is not among them.
      onAlready: (list) => { ctx.state.already = (ctx.state.already || 0) + list.filter((u) => !ctx.recovered?.has(`${chunk.folder}\n${u}`)).length; },
    }));
  } catch (e) { error = e; }
  for (const { key, part, result } of parts) {
    if (!result) continue;
    // Read before a filter marked it: unread again after an undo.
    const unread = moves.find((m) => m.uids === part.uids)?.restore?.find((r) => r.remove.includes(SEEN))?.uids || [];
    ctx.state.undo = (ctx.state.undo || 0) + noteUndo(ctx, key, part, { ...result, unread });
  }
  if (error) throw error;
  return moves.map((m) => m.target);
}

function chunksOf(groups, { op, target, add, remove, archive }, back = false) {
  const out = [];
  for (const g of groups) {
    for (let i = 0; i < g.uids.length; i += CHUNK) {
      const uids = g.uids.slice(i, i + CHUNK);
      out.push({ op, folder: g.folder, uidv: g.uidv || null, uids, target: g.target || target, add, remove, ...(archive ? { archive } : {}), ...(back ? { back } : {}), unread: g.unread?.filter((u) => uids.includes(u)), index: g.index?.filter((r) => uids.includes(r.uid)) });
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * mail
 *
 * payload: { op, groups: [{ folder, uids, uidv?, target? }], target, add, remove,
 *            senders?, archive?, resolve?: { kind: 'all' | 'older', folder, before? } }
 * `resolve` leaves finding the messages to the job itself — "empty this folder"
 * and "archive before" name a rule, and asking the server which messages it
 * covers can take as long as a good part of the work.
 *
 * state: { cursor, redo: [chunk…], bad: [chunk…], undo, uidv: { folder: value } }
 * ------------------------------------------------------------------------- */

/** "All of it" as a search every backend already has: older than next year. */
const nextYear = () => new Date(Date.now() + 366 * 86400e3);

const groupsOf = (job) => {
  if (!job.payload.resolve) return job.payload.groups || [];
  return jobs.items(job.id, 'groups')[0]?.groups || null;
};

jobs.register('mail', {
  summary: ({ state }) => ({
    errors: state.errors || [], cancelling: !!state.cancelling, already: state.already || 0,
    undoable: state.undone ? 0 : (state.undo || 0), undone: !!state.undone,
  }),

  onQueued(job) {
    const { op, add, remove, resolve } = job.payload;
    const groups = groupsOf(job);
    if (!groups) {
      if (resolve.kind === 'all') sub(pendingFolders, job.accountId).set(resolve.folder, job.id);
      return;
    }
    const chunks = chunksOf(groups, job.payload);
    const left = [...(job.state.redo || []), ...chunks.keys()].filter((i, n) => n < (job.state.redo?.length || 0) || i >= (job.state.cursor || 0));
    const ownerKey = jobs.accessFor(job.userId, job.accountId)?.ownerKey;
    const stays = (c) => op === 'move' && config.cacheEnabled && cache.staysInAllMail(ownerKey, job.accountId, c.folder, c.target);
    for (const i of left) hold(job.accountId, job.id, chunks[i].folder, chunks[i].uids, op === 'flags' ? { add, remove } : { gone: true, stays: stays(chunks[i]) });
  },

  onSettled(job) {
    releaseJob(job.accountId, job.id);
    const access = jobs.accessFor(job.userId, job.accountId);
    if (access) events.broadcastForAccount(access.ownerKey, job.accountId);
  },

  // Whatever failed goes first, then on from where it stopped.
  onRetry(job) {
    const { bad = [], redo = [], ...state } = job.state;
    return { ...job, state: { ...state, redo: [...new Set([...redo, ...bad])], bad: [] } };
  },

  async run(ctx) {
    const { payload, state, job } = ctx;
    if (payload.resolve && !groupsOf(job)) {
      const { kind, folder, before } = payload.resolve;
      const cutoff = kind === 'all' ? nextYear() : new Date(before);
      const { uids, uidv } = await ctx.inAccount(async ({ ownerKey }) => ({
        uids: await imap.findOlderThan(folder, cutoff), uidv: uidValidity.current(ownerKey, job.accountId, folder),
      }));
      if (ctx.cancelled) return;
      ctx.putItem('groups', 'resolved', { groups: uids.length ? [{ folder, uids, uidv }] : [] });
      job.total = uids.length;
      releaseJob(job.accountId, job.id);
      hold(job.accountId, job.id, folder, uids, { gone: true });
      ctx.save();
    }
    const chunks = chunksOf(groupsOf(job), payload, !!job.params.undo);
    const owner = () => jobs.accessFor(job.userId, job.accountId)?.ownerKey;
    const tick = mailTicker(owner, job.accountId);
    const sources = new Set(), targets = new Set();
    state.cursor ??= 0;
    state.redo ??= [];
    state.bad ??= [];
    let inARow = 0;
    const lost = new Set(); // folders of filters that turned out not to be there

    try {
      await recoverAll(ctx);
      while ((state.redo.length || state.cursor < chunks.length) && !ctx.cancelled) {
        const again = state.redo.length > 0;
        const i = again ? state.redo[0] : state.cursor;
        const chunk = chunks[i];
        let error = null;
        try {
          if (chunk.archive) {
            for (const t of await archiveChunk(ctx, chunk, i, lost)) targets.add(t);
            sources.add(chunk.folder);
          } else {
            const result = await applyWithRetry(ctx, chunk, i);
            sources.add(chunk.folder);
            if (result.destination) targets.add(result.destination);
            state.undo = (state.undo || 0) + noteUndo(ctx, i, chunk, result);
          }
        } catch (e) {
          if (e.fatal) throw e;
          // Stopped while this chunk was being retried: it stays undone, not failed.
          if (ctx.cancelled) break;
          error = e;
        }
        if (again) state.redo.shift(); else state.cursor = i + 1;
        if (error) {
          state.bad.push(i);
          ctx.noteError(error.message, chunk.folder);
          // One folder that was renumbered says nothing about the others.
          if (!error.renumbered) inARow++;
        } else inARow = 0;
        ctx.save(error ? { failed: job.failed + chunk.uids.length } : { done: job.done + chunk.uids.length });
        release(job.accountId, job.id, chunk.folder, chunk.uids);
        tick();
        if (inARow >= GIVE_UP_AFTER) throw Object.assign(new Error(error.message), { fatal: true });
      }
    } finally {
      await settleFolders(ctx, sources, targets);
    }
  },
});

/** What an undo of this job moves back, as groups for a new `mail` job. */
export function undoGroups(jobId) {
  return jobs.items(jobId, 'undo').map(({ folder, target, uids, unread, index, uidv }) => ({ folder, target, uids, unread, index, uidv }));
}

/* ---------------------------------------------------------------------------
 * unsubscribe
 *
 * payload: { senders: [{ address, name, folder, uid, info, already }], deleteMode, archive? }
 *
 * `info` is read from the headers BEFORE the job exists (analytics.js
 * #resolveUnsubscribe) and travels in the payload, so nothing here depends on a
 * message this same job deletes. deleteMode decides whose mail goes afterwards:
 *   'none'     nobody's
 *   'success'  only senders that were really left ('ok', or left earlier)
 *   'always'   everybody's, whatever became of the unsubscribe — only ever set
 *              when the person ticked exactly that box
 * With `archive` ({ target, skipFolders }) that mail is archived instead, the way the
 * filters for archiving say.
 *
 * One item per sender (kind 'sender'): { name, status, method, target, url,
 * error, at, removed }, status one of
 *   sending   being asked right now
 *   ok        left (one-click POST answered 2xx, or the mail went out)
 *   already   left earlier, nothing sent
 *   website   only a page can do it; `url` is that page
 *   failed    tried, and it did not work
 * ------------------------------------------------------------------------- */

const PARALLEL = 6;
const PER_HOST = 2;
// Between two unsubscribe mails: they go through the user's own SMTP account,
// and a provider reads a burst of two hundred as a hijacked mailbox.
const MAIL_GAP_MS = Number(process.env.UNSUBSCRIBE_MAIL_GAP_MS) || 1500;
const DELETE_BATCH = 20;

/** Many newsletters share one sending service, so "per host" means its domain
 *  (its last two labels), not the subdomain each customer gets. */
function hostKey(info) {
  if (info?.method === 'mail') return 'mail';
  if (info?.method !== 'post') return 'other';
  try { return new URL(info.http).hostname.split('.').slice(-2).join('.'); } catch { return 'other'; }
}

/** Runs `fn` over `list`, PARALLEL at a time and at most `limitOf(key)` per key. */
async function pool(list, keyOf, limitOf, stopped, fn) {
  const waiting = [...list];
  const busy = new Map();
  const running = new Set();
  let failure = null;
  while ((waiting.length || running.size) && !failure) {
    while (waiting.length && running.size < PARALLEL && !stopped()) {
      const i = waiting.findIndex((x) => (busy.get(keyOf(x)) || 0) < limitOf(keyOf(x)));
      if (i < 0) break;
      const [x] = waiting.splice(i, 1);
      const key = keyOf(x);
      busy.set(key, (busy.get(key) || 0) + 1);
      const p = fn(x).catch((e) => { failure ||= e; }).finally(() => { busy.set(key, busy.get(key) - 1); running.delete(p); });
      running.add(p);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  await Promise.all(running);
  if (failure) throw failure;
}

const LEFT = new Set(['ok', 'already']);

jobs.register('unsubscribe', {
  summary: ({ state }) => ({
    errors: state.errors || [], cancelling: !!state.cancelling,
    counts: state.counts || {}, deleted: state.deleted || 0, archived: state.archived || 0, deleteFailed: state.deleteFailed || 0,
    undoable: state.undone ? 0 : (state.undo || 0), undone: !!state.undone,
  }),

  onSettled(job) {
    const access = jobs.accessFor(job.userId, job.accountId);
    if (!access) return;
    events.broadcastForAccount(access.ownerKey, job.accountId);
    const c = job.state.counts || {};
    userLog.record(access.viewerKey, {
      level: c.failed ? 'warn' : 'info', category: 'send',
      message: `Unsubscribed from ${c.ok || 0} sender(s)`,
      detail: `${c.website || 0} need their website, ${c.failed || 0} failed, ${job.state.deleted || 0} message(s) deleted, ${job.state.archived || 0} archived`,
      accountId: job.accountId, accountLabel: job.accountLabel,
    });
  },

  onRetry(job) {
    const failed = jobs.items(job.id, 'sender').filter((i) => i.status === 'failed');
    jobs.removeItems(job.id, 'sender', failed.map((i) => i.key));
    return { ...job, state: { ...job.state, deleteFailed: 0 }, done: job.done };
  },

  async run(ctx) {
    const { payload, state, job } = ctx;
    const done = new Map(ctx.items('sender').map(({ key, ...i }) => [key, i]));
    const wantsDelete = (i) => !i.removed && i.status !== 'sending'
      && (payload.deleteMode === 'always' || (payload.deleteMode === 'success' && LEFT.has(i.status)));
    const sources = new Set(), targets = new Set();
    const tick = mailTicker(() => jobs.accessFor(job.userId, job.accountId)?.ownerKey, job.accountId);

    const progress = () => {
      const counts = {};
      for (const i of done.values()) if (i.status !== 'sending') counts[i.status] = (counts[i.status] || 0) + 1;
      state.counts = counts;
      const failed = counts.failed || 0;
      ctx.save({ failed, done: Object.values(counts).reduce((a, b) => a + b, 0) - failed });
    };
    const note = (address, item) => { done.set(address, item); ctx.putItem('sender', address, item); };

    /* ----- deleting (or archiving), alongside ----- */
    const lost = new Set();
    const gone = payload.archive ? 'archived' : 'deleted';
    let toDelete = [];
    let deleting = Promise.resolve();
    async function deleteNow() {
      const batch = toDelete;
      toDelete = [];
      if (!batch.length || ctx.cancelled) return;
      // Looked up now, by sender, exactly as the confirmation counted them.
      // What lies in Trash stays there: deleting it once more would remove it
      // for good, and one click on a newsletter does not ask for that.
      const plan = await ctx.inAccount(({ ownerKey }) => analytics.planDelete(ownerKey, job.accountId, {
        filter: { fromAny: batch },
        // The owner's setting, like the deleting itself (imapClient.js).
        skipFolders: payload.archive ? payload.archive.skipFolders : (store.getOwnerSettings().deleteBehavior || 'trash') === 'trash' ? [accounts.currentAccount()?.trashFolder].filter(Boolean) : [],
      }));
      let failed = 0;
      const run = Date.now();
      for (const [n, chunk] of chunksOf(plan.groups, payload.archive ? { op: 'move', target: payload.archive.target, archive: true } : { op: 'delete' }).entries()) {
        if (ctx.cancelled) return;
        try {
          sources.add(chunk.folder);
          if (chunk.archive) {
            for (const t of await archiveChunk(ctx, chunk, `${run}-${n}`, lost)) targets.add(t);
          } else {
            const result = await applyWithRetry(ctx, chunk, `${run}-${n}`);
            if (result.destination) targets.add(result.destination);
            state.undo = (state.undo || 0) + noteUndo(ctx, `${run}-${n}`, chunk, result);
          }
          state[gone] = (state[gone] || 0) + chunk.uids.length;
        } catch (e) {
          if (e.fatal) throw e;
          if (ctx.cancelled) return;
          failed += chunk.uids.length;
          ctx.noteError(e.message, chunk.folder);
        }
        progress();
        tick();
      }
      state.deleteFailed = (state.deleteFailed || 0) + failed;
      if (!failed) for (const a of batch) note(a, { ...done.get(a), removed: true });
      progress();
    }
    const queueDelete = (address, flush = false) => {
      if (address) toDelete.push(address);
      if (toDelete.length >= DELETE_BATCH || (flush && toDelete.length)) deleting = deleting.then(deleteNow);
      return deleting;
    };
    // A failure in here must not go unhandled while the senders are still being
    // worked through; it is thrown when `deleting` is awaited at the end.
    const guard = (p) => { p.catch(() => {}); return p; };

    /* ----- one sender ----- */
    let mailTurn = Promise.resolve();
    const mailSlot = (fn) => {
      const mine = mailTurn.then(() => {
        if (ctx.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
        return fn();
      });
      mailTurn = mine.then(() => sleep(MAIL_GAP_MS, ctx.signal), () => {});
      return mine;
    };

    async function leave(s) {
      const base = { name: s.name || '' };
      if (s.already) return note(s.address, { ...base, status: 'already', at: s.already });
      let info = s.info;
      if (!info && s.folder && s.uid != null) {
        // A header nobody can use. The message's own footer may still have a
        // link — the same fallback the reading pane offers.
        info = await ctx.inAccount(async ({ ownerKey }) => {
          // Another sender's footer would unsubscribe from the wrong one.
          const msg = await uidValidity.holdTo(job.accountId, s.folder, s.uidv, () => contentCache.getMessage(ownerKey, job.accountId, s.folder, s.uid));
          return msg.headers?.listUnsubscribe || (msg.html ? pickUnsubscribeAnchor(anchorsIn(msg.html)) : null);
        }).catch((e) => { if (e.fatal) throw e; return null; });
      }
      if (!info) return note(s.address, { ...base, status: 'failed', error: 'This message offers no way to unsubscribe' });
      if (info.method === 'open') return note(s.address, { ...base, status: 'website', url: info.http });

      note(s.address, { ...base, status: 'sending', method: info.method });
      const act = () => ctx.inAccount(() => performUnsubscribe(info, accounts.currentAccount(), { signal: ctx.signal }));
      try {
        let outcome;
        try {
          outcome = await (info.method === 'mail' ? mailSlot(act) : act());
        } catch (e) {
          // The one-click address is dead, but the sender named a mail address too.
          if (info.method !== 'post' || !info.mailto || e.fatal || e.cancelled || ctx.cancelled) throw e;
          outcome = await mailSlot(() => ctx.inAccount(async () => {
            const sent = await sendUnsubscribeMail(info.mailto, accounts.currentAccount());
            return { method: 'mail', target: sent.to, from: sent.from, subject: sent.subject };
          }));
        }
        const entry = await ctx.inAccount(() => rememberUnsubscribe(s.address, outcome));
        return note(s.address, { ...base, status: 'ok', method: outcome.method, target: outcome.target, at: entry.at });
      } catch (e) {
        if (e.fatal) throw e;
        if (e.cancelled || ctx.cancelled) { done.delete(s.address); jobs.removeItems(job.id, 'sender', [s.address]); return; }
        note(s.address, { ...base, status: 'failed', error: e.message, url: info.http || null });
      }
    }

    const todo = [];
    for (const s of payload.senders) {
      const was = done.get(s.address);
      if (was?.status === 'sending' && was.method === 'mail') {
        // The server stopped in the middle of this one. A POST can be repeated;
        // a mail may already be out, and a second one is not ours to decide on.
        note(s.address, { ...was, status: 'failed', error: 'Interrupted — it is not known whether the unsubscribe mail went out', url: s.info?.http || null });
      } else if (!was || was.status === 'sending') { done.delete(s.address); todo.push(s); continue; }
      if (wantsDelete(done.get(s.address))) toDelete.push(s.address);
    }
    progress();

    try {
      state[gone] = (state[gone] || 0) + await recoverAll(ctx);
      await pool(todo, (s) => hostKey(s.info), (key) => (key === 'mail' ? 1 : PER_HOST), () => ctx.cancelled, async (s) => {
        await leave(s);
        const item = done.get(s.address);
        progress();
        if (item && wantsDelete(item)) guard(queueDelete(s.address));
      });
      await queueDelete(null, true);
      await deleting;
    } finally {
      await deleting.catch(() => {});
      await settleFolders(ctx, sources, targets);
    }
  },
});

/* ---------------------------------------------------------------------------
 * filters
 *
 * payload: { folder, filters } — the filters as they were when the person said
 * go; none of them sends mail (filters.js#sendsMail).
 *
 * Which messages is settled ONCE, at the start: moving some of them would make
 * the pages of a listing slip, and what arrives meanwhile is filtered by the
 * sync. They are kept as an item ('groups', like a resolved `mail` job).
 *
 * Block by block: read the envelopes, work out what is to happen to each message
 * (filters.js#planMessage), then do it for all messages with the same steps
 * together. Only copying goes one by one — asked again after an answer that got
 * lost, it would leave two.
 *
 * state: { cursor, again, renumbered, matched, moved, deleted, undo }
 * items: 'failed' (messages a filter could not be applied to, tried again by a
 * retry), 'copied' (copies made in a block that is not finished).
 * ------------------------------------------------------------------------- */

const BLOCK = 200;
// With a rule about the text, messages have to be downloaded one by one: smaller
// blocks, so that the progress moves.
const BLOCK_WITH_TEXT = 25;

const FILTER_OPS = {
  move: ({ value }) => ({ op: 'move', target: value }),
  delete: () => ({ op: 'delete' }),
  markRead: () => ({ op: 'flags', add: [SEEN] }),
  markUnread: () => ({ op: 'flags', remove: [SEEN] }),
  star: () => ({ op: 'flags', add: [FLAGGED] }),
};

jobs.register('filters', {
  summary: ({ state }) => ({
    errors: state.errors || [], cancelling: !!state.cancelling,
    matched: state.matched || 0, moved: state.moved || 0, deleted: state.deleted || 0,
    undoable: state.undone ? 0 : (state.undo || 0), undone: !!state.undone,
  }),

  onSettled(job) {
    const access = jobs.accessFor(job.userId, job.accountId);
    if (access) events.broadcastForAccount(access.ownerKey, job.accountId);
  },

  // On from where it stopped, after what failed. Renumbered meanwhile: the uids
  // are worth nothing, so from the beginning.
  onRetry(job) {
    if (!job.state.renumbered) return { ...job, state: { ...job.state, again: true } };
    for (const kind of ['groups', 'failed', 'copied', 'intent']) jobs.removeItems(job.id, kind, jobs.items(job.id, kind).map((i) => i.key));
    const { renumbered, cursor, again, uidv, ...state } = job.state;
    return { ...job, state, total: 0, done: 0 };
  },

  async run(ctx) {
    const { payload: { folder, filters }, state, job } = ctx;
    const tick = mailTicker(() => jobs.accessFor(job.userId, job.accountId)?.ownerKey, job.accountId);
    const sources = new Set(), targets = new Set();
    const count = (what, n) => { state[what] = (state[what] || 0) + n; };
    const final = (op, n) => { count(op === 'delete' ? 'deleted' : 'moved', n); count('matched', n); };

    /** Something the whole block needs, with patience for a server that is away. */
    const patiently = async (fn) => {
      for (let attempt = 0; ; attempt++) {
        try { return await fn(); } catch (e) {
          if (e.renumbered) { state.renumbered = true; ctx.save(); }
          if (e.renumbered || e.fatal || ctx.cancelled) throw e;
          if (attempt >= RETRY_DELAYS_MS.length) throw Object.assign(e, { fatal: true });
          await sleep(RETRY_DELAYS_MS[attempt], ctx.signal);
          if (ctx.cancelled) throw e;
        }
      }
    };
    /** After a failure: is it this step, or is nobody there at all? The second
     *  must not count hundreds of messages as failed. */
    const orGiveUp = async (e) => {
      if (e.fatal || e.renumbered || ctx.cancelled) throw e;
      try { await ctx.inAccount(() => imap.folderStatus(folder)); } catch (x) { throw x.fatal ? x : e; }
    };

    if (!ctx.items('groups').length) {
      const { uids, uidv } = await patiently(() => ctx.inAccount(async ({ ownerKey }) => ({
        uids: await imap.findOlderThan(folder, nextYear(), { cap: MAX_MESSAGES }), uidv: uidValidity.current(ownerKey, job.accountId, folder),
      })));
      if (ctx.cancelled) return;
      const list = [...new Set(uids)];
      if (typeof list[0] === 'number') list.sort((a, b) => b - a); // newest first
      ctx.putItem('groups', 'resolved', { groups: [{ folder, uids: list, uidv }] });
    }
    const { uids: all, uidv } = ctx.items('groups')[0].groups[0];
    const failed = new Map(ctx.items('failed').map((i) => [i.key, i.uid]));
    const redo = state.again ? [...failed.values()] : [];
    state.cursor ??= 0;
    const save = () => ctx.save({ total: all.length, done: state.cursor - failed.size, failed: failed.size - redo.length });
    save();

    const run = Date.now();
    let step = 0;
    const said = new Set();
    // Steps the server has refused before: no more waiting, and once not one
    // message got through (the folder is gone), no more trying each by itself.
    const refused = new Set(), hopeless = new Set();

    /** One failure per kind is told, not one per message. */
    const complain = (s, e) => {
      const key = JSON.stringify([s.filter, s.type, e.message]);
      if (said.has(key)) return;
      said.add(key);
      ctx.noteError(e.message, s.filter);
      return ctx.inAccount(({ ownerKey }) => userLog.record(ownerKey, {
        level: 'error', category: 'filter', message: `Filter "${s.filter}": ${s.type} failed`,
        detail: `${e.message}\nFolder: ${folder}`, accountId: job.accountId, accountLabel: job.accountLabel,
      }));
    };

    /** One step for these messages. Returns the ones it could not be done to. */
    const together = async (s, list) => {
      const name = JSON.stringify([s.type, s.value]);
      const act = async (part, delays) => {
        const chunk = { ...FILTER_OPS[s.type](s), folder, uidv, uids: part.map((m) => m.uid) };
        const key = `${run}-${step++}`;
        const result = await applyWithRetry(ctx, chunk, key, delays);
        count('undo', noteUndo(ctx, key, chunk, result));
        sources.add(folder);
        if (result.destination) targets.add(result.destination);
        if (s.type === 'move' && result.uidMap) {
          // Only what a sync could take for new mail is worth a note.
          const recent = part.filter((m) => new Date(m.internalDate || m.date || 0) > Date.now() - filterState.MAX_CATCHUP_MS - 86400e3 && result.uidMap[m.uid] !== undefined);
          await ctx.inAccount(() => noteFiled(s.value, Object.fromEntries(recent.map((m) => [m.uid, result.uidMap[m.uid]]))));
        }
        if (chunk.op !== 'flags') final(chunk.op, part.length);
        save();
        tick();
      };
      const lost = [];
      for (let i = 0; i < list.length && !ctx.cancelled; i += CHUNK) {
        const part = list.slice(i, i + CHUNK);
        try { await act(part, refused.has(name) ? [] : undefined); continue; } catch (e) {
          await orGiveUp(e);
          refused.add(name);
          if (part.length === 1 || hopeless.has(name)) { lost.push(...part); await complain(s, e); continue; }
        }
        // Refused as a whole: one bad message must not keep the others back.
        let worked = 0;
        for (const m of part) {
          if (ctx.cancelled) break;
          try { await act([m], []); worked++; } catch (e) { await orGiveUp(e); lost.push(m); await complain(s, e); }
        }
        if (!worked) hopeless.add(name);
      }
      return lost;
    };

    const copies = async (s, list) => {
      const lost = [];
      const made = new Set(ctx.items('copied').map((i) => i.key));
      for (const m of list) {
        if (ctx.cancelled) break;
        const key = JSON.stringify([m.uid, s.filter, s.value]);
        if (made.has(key)) continue;
        try {
          await inFolder(ctx, { folder, uidv }, async ({ ownerKey }) => {
            const result = await imap.copyMessages(folder, [m.uid], s.value);
            ctx.putItem('copied', key, { uid: m.uid });
            noteFiled(s.value, result?.uidMap);
            sync.noteLocalWrite(ownerKey, job.accountId, s.value);
          });
          targets.add(s.value);
        } catch (e) { await orGiveUp(e); lost.push(m); await complain(s, e); }
      }
      return lost;
    };

    const readText = (uid) => async () => {
      try {
        const full = await inFolder(ctx, { folder, uidv }, () => imap.getMessage(folder, uid));
        return full.text || full.html || '';
      } catch (e) { await orGiveUp(e); return null; }
    };

    /** Returns the messages of the block that failed; null when stopped. */
    const filterBlock = async (uids) => {
      const messages = await inFolder(ctx, { folder, uidv }, async () => {
        const list = await imap.getEnvelopes(folder, uids);
        // Marked as deleted and not shown: not there, as for the newest 200.
        return store.getSettings().showDeleted ? list : list.filter((m) => !m.deleted);
      });
      const plans = new Map(); // the steps -> the messages they are for
      for (const m of messages) {
        if (ctx.cancelled) return null;
        const steps = await planMessage(folder, m, filters, readText(m.uid));
        if (!steps.length) continue;
        const key = JSON.stringify(steps);
        if (!plans.has(key)) plans.set(key, { steps, list: [] });
        plans.get(key).list.push(m);
      }
      const bad = [];
      let kept = 0;
      for (const { steps, list } of plans.values()) {
        let left = list;
        for (const s of steps) {
          if (!left.length) break;
          // What failed takes no further step: see the end of filters.js#runFilters.
          const lost = new Set(await (s.type === 'copy' ? copies(s, left) : together(s, left)));
          if (ctx.cancelled) return null;
          bad.push(...lost);
          left = left.filter((m) => !lost.has(m));
        }
        if (!['move', 'delete'].includes(steps.at(-1).type)) kept += left.length;
      }
      count('matched', kept);
      return bad.map((m) => m.uid);
    };

    const size = filters.some(readsText) ? BLOCK_WITH_TEXT : BLOCK;
    try {
      await recoverAll(ctx, final);
      while ((redo.length || state.cursor < all.length) && !ctx.cancelled) {
        const again = redo.length > 0;
        const block = again ? redo.slice(0, size) : all.slice(state.cursor, state.cursor + size);
        const bad = await patiently(() => filterBlock(block));
        if (!bad) break;
        if (again) {
          redo.splice(0, block.length);
          for (const u of block) failed.delete(String(u));
          jobs.removeItems(job.id, 'failed', block);
        } else state.cursor += block.length;
        for (const u of bad) { failed.set(String(u), u); ctx.putItem('failed', u, { uid: u }); }
        const lost = new Set(bad);
        jobs.removeItems(job.id, 'copied', ctx.items('copied').filter((i) => !lost.has(i.uid)).map((i) => i.key));
        save();
        tick();
      }
    } finally {
      await settleFolders(ctx, sources, targets);
    }
  },
});

/** The person's filters over everything in `folder`. Called inside the request,
 *  like the ones at the end of this file. */
export function startFilters({ folder, filterIds = null }) {
  const acc = accounts.currentAccount();
  if (jobs.activeFor(currentUser().userId, acc.id).some((j) => j.type === 'filters' && samePath(j.payload.folder, folder))) {
    throw Object.assign(new Error('Your filters are already going through this folder.'), { status: 409 });
  }
  const filters = activeFilters(filterIds).filter((f) => !sendsMail(f));
  if (!filters.length) throw bad('None of these filters can run over all messages of a folder.');
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'filters',
    params: { folder }, payload: { folder, filters },
  });
}

/* ---------------------------------------------------------------------------
 * folders
 *
 * payload: { folder, paths, delimiter, keepMail }, the deepest of `paths` first.
 * With `keepMail` the messages of each go to `folder` before it is deleted, and it
 * is only deleted once the mail server says that it is empty: deleting a folder
 * takes what is in it along, and there is no way back from that.
 *
 * Each folder that is gone is written down (item 'gone'): one of the same name that
 * turns up later is another folder, and nobody agreed to deleting that when they press
 * "Try again" days afterwards.
 *
 * state: { moved }
 * ------------------------------------------------------------------------- */

const refusal = (message) => Object.assign(new Error(message), { refused: true });
/** Did this come from a server that is there and said no, or from none at all? */
const answered = (e) => !!(e.refused || e.renumbered || e.responseText || e.cause?.responseText || (e.status >= 400 && e.status < 500));

/** Every message of `path` into `target`. Throws unless it is then empty. */
async function moveAllOut(ctx, path, target, n) {
  const { state, job } = ctx;
  let left = Infinity;
  for (let round = 0; ; round++) {
    const { uids, uidv, total } = await ctx.inAccount(async ({ ownerKey }) => ({
      ...await imap.allMessages(path), uidv: uidValidity.current(ownerKey, job.accountId, path),
    }));
    if (!uids.length && total === 0) return;
    if (!uids.length || total >= left) throw refusal('Not all of its messages could be moved, so it was not deleted');
    left = total; // some servers name only the first few thousand at a time
    for (let i = 0; i < uids.length; i += CHUNK) {
      if (ctx.cancelled) return;
      const chunk = { op: 'move', folder: path, target, uidv, uids: uids.slice(i, i + CHUNK) };
      const key = `${n}:${round}:${i}`;
      await applyWithRetry(ctx, chunk, key);
      jobs.removeItems(job.id, 'intent', [key]);
      state.moved = (state.moved || 0) + chunk.uids.length;
      ctx.save();
    }
  }
}

jobs.register('folders', {
  summary: ({ state }) => ({ errors: state.errors || [], cancelling: !!state.cancelling, moved: state.moved || 0 }),

  onSettled(job) {
    const access = jobs.accessFor(job.userId, job.accountId);
    if (access) events.broadcastForAccount(access.ownerKey, job.accountId);
  },

  async run(ctx) {
    const { payload, state, job } = ctx;
    const { folder, paths, delimiter, keepMail } = payload;
    const tick = mailTicker(() => jobs.accessFor(job.userId, job.accountId)?.ownerKey, job.accountId);
    const listed = async () => new Map((await ctx.inAccount(() => imap.listFolders())).map((f) => [f.path, f]));
    // Asked again each time: the account may have been set up differently since.
    const spare = (path) => ctx.inAccount(() => {
      if (isSpecialFolder(accounts.currentAccount(), path, there.get(path)?.specialUse)) throw refusal('This has become a special folder of the account');
    });
    const there = await listed();
    if (!there.has(folder)) throw Object.assign(new Error('That folder is not there any more'), { fatal: true });
    const before = state.moved || 0;
    const gone = new Set(ctx.items('gone').map((i) => i.key));
    const stayed = [];
    let done = 0, inARow = 0;
    try {
      for (const [n, path] of paths.entries()) {
        if (ctx.cancelled) return;
        if (gone.has(path)) { ctx.save({ done: ++done, failed: stayed.length }); continue; }
        try {
          if (there.has(path)) {
            await spare(path);
            // Deleting it would leave the one inside hanging, or be refused. That may
            // also be one that has only been made since, which nobody agreed to.
            if ([...there.keys()].some((p) => p.startsWith(path + delimiter))) throw refusal('A folder inside it is still there');
            if (keepMail) await moveAllOut(ctx, path, folder, n);
            if (ctx.cancelled) return;
            await spare(path);
            try { await ctx.inAccount(() => imap.deleteFolder(path, { onlyEmpty: keepMail })); }
            // A level that only existed for its subfolders can vanish with the last of them.
            catch (e) { if ((await listed()).has(path)) throw e; }
          }
          ctx.putItem('gone', path, {});
          there.delete(path);
          await ctx.inAccount(({ ownerKey }) => {
            if (config.cacheEnabled) cache.removeFolder(ownerKey, job.accountId, path);
            forgetFolder(job.accountId, path);
          });
          inARow = 0;
          ctx.save({ done: ++done, failed: stayed.length });
        } catch (e) {
          if (e.fatal) throw e;
          if (ctx.cancelled) return;
          stayed.push(path);
          ctx.noteError(e.responseText || e.message, path);
          ctx.save({ done, failed: stayed.length });
          if (answered(e)) inARow = 0;
          else if (++inARow >= GIVE_UP_AFTER) throw Object.assign(new Error(e.message), { fatal: true });
        }
        tick();
      }
    } finally {
      if ((state.moved || 0) > before) await settleFolders(ctx, [], [folder]);
    }
  },
});

/** "Delete all subfolders" of a folder. `wanted` are the ones the person was shown. */
export function startSubfolderDelete({ folder, folders, wanted, keepMail = true }) {
  const acc = accounts.currentAccount();
  const { paths, delimiter } = planSubfolderDelete(acc, folders, folder, wanted);
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'folders', total: paths.length,
    params: { folder, count: paths.length, keepMail }, payload: { folder, paths, delimiter, keepMail },
  });
}

/* ---------------------------------------------------------------------------
 * read
 *
 * payload: { folders: [{ path, unseen }] } — `unseen` as the sidebar had it
 * state:   { read: [path…] } — done, and not looked at again after a restart
 *
 * The counts drop to zero when the job is queued, not when the mail server is
 * through: that is what the person sees of their click. Whatever then does not
 * get read has its number put back.
 * ------------------------------------------------------------------------- */

const zeroed = new Map(); // jobId -> Map(path -> unseen): counts to put back unless it works out

jobs.register('read', {
  summary: ({ state }) => ({ errors: state.errors || [], cancelling: !!state.cancelling }),

  onQueued(job) {
    const ownerKey = jobs.accessFor(job.userId, job.accountId)?.ownerKey;
    if (!ownerKey || !config.cacheEnabled) return;
    const read = new Set(job.state.read || []);
    const left = job.payload.folders.filter((f) => !read.has(f.path));
    zeroed.set(job.id, new Map(left.map((f) => [f.path, f.unseen])));
    for (const { path } of left) {
      sync.noteLocalWrite(ownerKey, job.accountId, path);
      cache.clearFolderUnseen(ownerKey, job.accountId, path);
    }
  },

  onSettled(job) {
    const ownerKey = jobs.accessFor(job.userId, job.accountId)?.ownerKey;
    const back = zeroed.get(job.id);
    zeroed.delete(job.id);
    if (!ownerKey) return;
    for (const [path, unseen] of back || []) {
      const f = cache.getFolders(ownerKey, job.accountId).find((x) => x.path === path);
      if (f && !f.unseen) cache.adjustFolderCounts(ownerKey, job.accountId, path, { unseenDelta: unseen });
    }
    events.broadcastForAccount(ownerKey, job.accountId);
  },

  async run(ctx) {
    const { payload, state, job } = ctx;
    const tick = mailTicker(() => jobs.accessFor(job.userId, job.accountId)?.ownerKey, job.accountId);
    state.read ??= [];
    let { done } = job, failed = 0, inARow = 0;
    for (const { path, unseen } of payload.folders) {
      if (ctx.cancelled) return;
      if (state.read.includes(path)) continue;
      try {
        done += await ctx.inAccount(async ({ ownerKey }) => {
          const { marked, uids } = await imap.markAllRead(path);
          if (config.cacheEnabled) {
            sync.noteLocalWrite(ownerKey, job.accountId, path);
            if (uids?.length) cache.applyFlags(ownerKey, job.accountId, path, uids, { add: [SEEN] });
            cache.clearFolderUnseen(ownerKey, job.accountId, path);
          }
          return marked || 0;
        });
        zeroed.get(job.id)?.delete(path);
        state.read.push(path);
        inARow = 0;
      } catch (e) {
        if (e.fatal) throw e;
        if (ctx.cancelled) return;
        failed += unseen || 1;
        ctx.noteError(e.responseText || e.message, path);
        if (answered(e)) inARow = 0;
        else if (++inARow >= GIVE_UP_AFTER) { ctx.save({ done, failed }); throw Object.assign(new Error(e.message), { fatal: true }); }
      }
      // The sidebar's numbers were an estimate; never "120 of 98".
      ctx.save({ done, failed, total: Math.max(job.total, done + failed) });
      tick();
    }
    ctx.save({ total: done + failed });
  },
});

/** "Mark all as read" for one folder, or for it and `below`, the folders under it.
 *  Of those only the ones with something unread: an archive has hundreds. */
export function startRead({ folder, folders, below = null }) {
  const acc = accounts.currentAccount();
  const unseen = new Map(folders.map((f) => [f.path, f.unseen]));
  const list = [folder, ...(below || []).filter((p) => p !== folder && unseen.get(p) !== 0)]
    .map((path) => ({ path, unseen: unseen.get(path) || 0 }));
  const total = list.reduce((n, f) => n + f.unseen, 0);
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'read', total,
    params: { folder, below: !!below, count: total }, payload: { folders: list },
  });
}

/** A sender is still counted as left while this much later nothing newer came;
 *  after that the newsletter evidently ignored it, and leaving again is right. */
const GRACE_MS = 3 * 86400e3;
export function leftAt(entry, lastDate) {
  if (!entry || !['post', 'mail'].includes(entry.method)) return null;
  return (lastDate || 0) <= entry.at + GRACE_MS ? entry.at : null;
}

/** address -> 'unsubscribe' | 'delete' | 'archive' for this person's jobs still at work on
 *  an account, so the Subscriptions page can say so after a reload too. */
export function pendingSenders(userId, accountId) {
  const out = {};
  for (const job of jobs.activeFor(userId, accountId)) {
    if (job.type === 'mail') for (const a of job.payload.senders || []) out[a] = job.payload.op === 'move' ? 'archive' : 'delete';
    if (job.type !== 'unsubscribe') continue;
    const items = new Map(jobs.items(job.id, 'sender').map((i) => [i.key, i]));
    for (const s of job.payload.senders) {
      const i = items.get(s.address);
      if (!i || i.status === 'sending') out[s.address] = 'unsubscribe';
      else if (!i.removed && (job.payload.deleteMode === 'always' || (job.payload.deleteMode === 'success' && LEFT.has(i.status)))) out[s.address] = job.payload.archive ? 'archive' : 'delete';
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Starting one. Called inside the request, in the account's context.
 * ------------------------------------------------------------------------- */

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const FLAGS = new Set([SEEN, FLAGGED]);
const MAX_MESSAGES = 200000;

/** A `mail` job out of a request body. Everything in it is checked here: it
 *  will run later, with nobody watching. */
export function startMail(body = {}, extra = {}) {
  const { op, target = null } = body;
  if (!OPS.includes(op)) throw bad('Unknown operation');
  const groups = (Array.isArray(body.groups) ? body.groups : []).map((g) => ({
    folder: String(g?.folder || ''),
    uids: [...new Set((Array.isArray(g?.uids) ? g.uids : []).filter((u) => (typeof u === 'number' && Number.isInteger(u) && u > 0) || (typeof u === 'string' && u)))],
    ...(g?.target ? { target: String(g.target) } : {}),
    ...(typeof g?.uidv === 'string' ? { uidv: g.uidv } : {}),
    ...(Array.isArray(g?.unread) && g.unread.length ? { unread: g.unread } : {}),
    // Only undoGroups' own: never taken from a request (POST /api/jobs).
    ...(extra.params?.undo && g?.index?.length ? { index: g.index } : {}),
  })).filter((g) => g.folder && g.uids.length);
  const total = groups.reduce((n, g) => n + g.uids.length, 0);
  if (!extra.resolve && !total) throw bad('No messages given');
  if (total > MAX_MESSAGES) throw bad('Too many messages for one task');
  const add = (body.add || []).filter((f) => FLAGS.has(f));
  const remove = (body.remove || []).filter((f) => FLAGS.has(f));
  if (op === 'flags' && !add.length && !remove.length) throw bad('No change given');
  if (op === 'move') {
    if (!target && !groups.every((g) => g.target)) throw bad('No destination folder given');
    if (groups.some((g) => (g.target || target) === g.folder)) throw bad('These messages are already there');
  }
  const acc = accounts.currentAccount();
  for (const g of groups) {
    const now = uidValidity.current(currentUser().userKey, acc.id, g.folder);
    if (g.uidv && now && g.uidv !== now) throw uidValidity.renumberedError();
    g.uidv ??= now;
  }
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'mail', total,
    params: {
      op, count: total, ...(target ? { target } : {}), ...(op === 'flags' ? { add, remove } : {}),
      ...(groups.length === 1 ? { folder: groups[0].folder } : {}), ...(extra.params || {}),
    },
    payload: { op, groups, target, add, remove, senders: extra.senders || null, resolve: extra.resolve || null, ...(extra.archive ? { archive: true } : {}) },
  });
}

/** What unsubscribing from these senders would come to — the confirmation's
 *  numbers — and the sender list the job needs. */
export async function planUnsubscribe(addresses, { archive = null } = {}) {
  const want = [...new Set((Array.isArray(addresses) ? addresses : []).map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))];
  if (!want.length) throw bad('No senders selected');
  const { userKey: uKey } = currentUser();
  const acc = accounts.currentAccount();
  const infos = await analytics.resolveUnsubscribe(uKey, acc.id, want);
  const left = store.getUnsubscribes();
  const wanted = new Set(want);
  const senders = analytics.subscriptions(uKey, acc.id, { unsubscribed: left, ...(archive ? { done: { archive: archive.skipFolders } } : {}) }).rows
    .filter((r) => wanted.has(r.address))
    .map((r) => ({
      address: r.address, name: r.name, messages: archive ? r.open : r.messages, folder: r.folder, uid: r.uid == null ? null : cache.uidOut(r.uid),
      ...(r.folder ? { uidv: uidValidity.current(uKey, acc.id, r.folder) } : {}),
      info: infos.get(r.address) || null, already: leftAt(left[r.address], r.lastBulkDate),
    }));
  if (!senders.length) throw bad('No senders selected');
  const kinds = { post: 0, mail: 0, open: 0, none: 0, already: 0 };
  const messages = { left: 0, other: 0 };
  for (const s of senders) {
    const kind = s.already ? 'already' : (s.info?.method || 'none');
    kinds[kind]++;
    messages[kind === 'open' || kind === 'none' ? 'other' : 'left'] += s.messages;
  }
  return { senders, kinds, messages };
}

export async function startUnsubscribe({ addresses, deleteMode = 'none', archive = null } = {}) {
  if (!['none', 'success', 'always'].includes(deleteMode)) throw bad('Unknown operation');
  const { senders, messages } = await planUnsubscribe(addresses, { archive });
  const acc = accounts.currentAccount();
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'unsubscribe', total: senders.length,
    params: {
      senders: senders.length, deleteMode, ...(archive ? { archive: true } : {}), messages: messages.left + messages.other,
      ...(senders.length === 1 ? { name: senders[0].name || senders[0].address } : {}),
    },
    payload: { deleteMode, ...(archive ? { archive } : {}), senders: senders.map(({ messages: _, ...s }) => s) },
  });
}
