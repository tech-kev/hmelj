// Hmelj — what the background jobs of server/jobs.js actually do. Two kinds:
//
//   mail         one operation (delete, move, flags, expunge) over many
//                messages of one account, in chunks;
//   unsubscribe  leaves many newsletters at once and, if asked, then deletes
//                their mail.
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
import * as contentCache from './contentCache.js';
import * as accounts from './accounts.js';
import * as jobs from './jobs.js';
import * as userLog from './userLog.js';
import * as draftLinks from './draftLinks.js';
import * as draftFates from './draftFates.js';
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
 * neither account nor folder. Adds `pending` — how many messages were left out
 * — so an empty page can say that work is still going on.
 */
export function overlayList(body, scope = {}) {
  if (!body?.messages?.length && !body?.total) return body;
  if (![...pending.values()].some((m) => m.size) && ![...pendingFolders.values()].some((m) => m.size)) return body;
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
    if (held.every((h) => h?.gone)) { gone += uids.length; continue; }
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
  if (scope.folder) {
    all = pendingFolders.get(scope.accountId)?.has(scope.folder) ? body.total
      : [...(pending.get(scope.accountId)?.get(scope.folder)?.values() || [])].filter((h) => h.gone).length;
  } else {
    all = 0;
    for (const folders of pending.values()) for (const m of folders.values()) for (const h of m.values()) if (h.gone) all++;
  }
  const before = (Number(body.page || 1) - 1) * Number(body.pageSize || 0);
  return { ...body, messages, total: Math.max(before + messages.length, (body.total || 0) - all), pending: gone };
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
async function applyChunk({ op, folder, uids, target, add = [], remove = [], unread = [], index = [] }) {
  const { userKey: uKey, accountId: acctId } = currentUser();
  let result;
  if (op === 'delete') result = await imap.deleteMessages(folder, uids);
  else if (op === 'expunge') { await imap.hardDelete(folder, uids); result = { action: 'expunged' }; }
  else if (op === 'move') {
    result = await imap.moveMessages(folder, uids, target);
    // An undo: what was unread before it was deleted is unread again.
    const back = unread.map((u) => result?.uidMap?.[u]).filter((u) => u !== undefined);
    if (back.length) await imap.setFlags(target, back, { add: [], remove: [SEEN] }).catch((e) => blog.warn('Could not restore unread marks:', e.message));
  }
  else if (op === 'flags') result = await imap.setFlags(folder, uids, { add, remove });
  else throw new Error(`Unknown operation "${op}"`);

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
    else cache.adjustFolderCounts(uKey, acctId, folder, cache.removeMessages(uKey, acctId, folder, uids));
  }
  if (!stays) {
    if (op === 'move') analytics.noteMoved(uKey, acctId, folder, uids, target, result?.uidMap);
    else result = { ...result, index: analytics.takeOut(uKey, acctId, folder, uids) };
    const known = index.map((r) => ({ ...r, uid: result?.uidMap?.[r.uid] })).filter((r) => r.uid !== undefined);
    if (known.length) analytics.putBack(uKey, acctId, target, known);
  }
  return result || {};
}

/** applyChunk with patience: a dropped connection or a busy server gets two
 *  more tries. Throws what the last one threw. */
async function applyWithRetry(ctx, chunk) {
  // Asked before the first try: deleting may mark the messages read on their
  // way to Trash (settings.markReadOnDelete), and an undo that quietly turned
  // eighty unread messages into read ones would not be one.
  const unread = chunk.op !== 'delete' || !config.cacheEnabled ? []
    : await ctx.inAccount(({ ownerKey }) => cache.unseenAmong(ownerKey, ctx.job.accountId, chunk.folder, chunk.uids));
  for (let attempt = 0; ; attempt++) {
    try {
      return { ...await ctx.inAccount(() => applyChunk(chunk)), unread };
    } catch (e) {
      if (e.fatal || ctx.cancelled || attempt >= RETRY_DELAYS_MS.length) throw e;
      blog.debug(`${chunk.op} in ${chunk.folder} failed (${e.message}), trying again`);
      await sleep(RETRY_DELAYS_MS[attempt], ctx.signal);
      if (ctx.cancelled) throw e;
    }
  }
}

/** Where a chunk landed, kept for the undo. Returns how many it covers. */
function noteUndo(ctx, key, chunk, result) {
  if (!result.destination || !result.uidMap || result.destination === chunk.folder) return 0;
  const landed = chunk.uids.map((u) => result.uidMap[u]).filter((u) => u !== undefined);
  const unread = (result.unread || []).map((u) => result.uidMap[u]).filter((u) => u !== undefined);
  // The analytics rows of what was deleted, under the uid each has now.
  const index = (result.index || []).map((r) => ({ ...r, uid: result.uidMap[r.uid] })).filter((r) => r.uid !== undefined);
  if (landed.length) ctx.putItem('undo', key, { folder: result.destination, target: chunk.folder, uids: landed, unread, index });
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

function chunksOf(groups, { op, target, add, remove }) {
  const out = [];
  for (const g of groups) {
    for (let i = 0; i < g.uids.length; i += CHUNK) {
      const uids = g.uids.slice(i, i + CHUNK);
      out.push({ op, folder: g.folder, uids, target: g.target || target, add, remove, unread: g.unread?.filter((u) => uids.includes(u)), index: g.index?.filter((r) => uids.includes(r.uid)) });
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * mail
 *
 * payload: { op, groups: [{ folder, uids, target? }], target, add, remove,
 *            senders?, resolve?: { kind: 'all' | 'older', folder, before? } }
 * `resolve` leaves finding the messages to the job itself — "empty this folder"
 * and "archive before" name a rule, and asking the server which messages it
 * covers can take as long as a good part of the work.
 *
 * state: { cursor, redo: [chunk…], bad: [chunk…], undo }
 * ------------------------------------------------------------------------- */

const groupsOf = (job) => {
  if (!job.payload.resolve) return job.payload.groups || [];
  return jobs.items(job.id, 'groups')[0]?.groups || null;
};

jobs.register('mail', {
  summary: ({ state }) => ({
    errors: state.errors || [], cancelling: !!state.cancelling,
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
    for (const i of left) hold(job.accountId, job.id, chunks[i].folder, chunks[i].uids, op === 'flags' ? { add, remove } : { gone: true });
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
      // "All of it" as a search every backend already has: older than next year.
      const cutoff = kind === 'all' ? new Date(Date.now() + 366 * 86400e3) : new Date(before);
      const uids = await ctx.inAccount(() => imap.findOlderThan(folder, cutoff));
      if (ctx.cancelled) return;
      ctx.putItem('groups', 'resolved', { groups: uids.length ? [{ folder, uids }] : [] });
      job.total = uids.length;
      releaseJob(job.accountId, job.id);
      hold(job.accountId, job.id, folder, uids, { gone: true });
      ctx.save();
    }
    const chunks = chunksOf(groupsOf(job), payload);
    const owner = () => jobs.accessFor(job.userId, job.accountId)?.ownerKey;
    const tick = mailTicker(owner, job.accountId);
    const sources = new Set(), targets = new Set();
    state.cursor ??= 0;
    state.redo ??= [];
    state.bad ??= [];
    let inARow = 0;

    try {
      while ((state.redo.length || state.cursor < chunks.length) && !ctx.cancelled) {
        const again = state.redo.length > 0;
        const i = again ? state.redo[0] : state.cursor;
        const chunk = chunks[i];
        let error = null;
        try {
          const result = await applyWithRetry(ctx, chunk);
          sources.add(chunk.folder);
          if (result.destination) targets.add(result.destination);
          state.undo = (state.undo || 0) + noteUndo(ctx, i, chunk, result);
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
          inARow++;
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
  return jobs.items(jobId, 'undo').map(({ folder, target, uids, unread, index }) => ({ folder, target, uids, unread, index }));
}

/* ---------------------------------------------------------------------------
 * unsubscribe
 *
 * payload: { senders: [{ address, name, folder, uid, info, already }], deleteMode }
 *
 * `info` is read from the headers BEFORE the job exists (analytics.js
 * #resolveUnsubscribe) and travels in the payload, so nothing here depends on a
 * message this same job deletes. deleteMode decides whose mail goes afterwards:
 *   'none'     nobody's
 *   'success'  only senders that were really left ('ok', or left earlier)
 *   'always'   everybody's, whatever became of the unsubscribe — only ever set
 *              when the person ticked exactly that box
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
    counts: state.counts || {}, deleted: state.deleted || 0, deleteFailed: state.deleteFailed || 0,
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
      detail: `${c.website || 0} need their website, ${c.failed || 0} failed, ${job.state.deleted || 0} message(s) deleted`,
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

    /* ----- deleting, alongside ----- */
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
        skipFolders: (store.getSettings().deleteBehavior || 'trash') === 'trash' ? [accounts.currentAccount()?.trashFolder].filter(Boolean) : [],
      }));
      let failed = 0;
      for (const [n, chunk] of chunksOf(plan.groups, { op: 'delete' }).entries()) {
        if (ctx.cancelled) return;
        try {
          const result = await applyWithRetry(ctx, chunk);
          sources.add(chunk.folder);
          if (result.destination) targets.add(result.destination);
          state.deleted = (state.deleted || 0) + chunk.uids.length;
          state.undo = (state.undo || 0) + noteUndo(ctx, `${Date.now()}-${n}`, chunk, result);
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
          const msg = await contentCache.getMessage(ownerKey, job.accountId, s.folder, s.uid);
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

/** A sender is still counted as left while this much later nothing newer came;
 *  after that the newsletter evidently ignored it, and leaving again is right. */
const GRACE_MS = 3 * 86400e3;
export function leftAt(entry, lastDate) {
  if (!entry || !['post', 'mail'].includes(entry.method)) return null;
  return (lastDate || 0) <= entry.at + GRACE_MS ? entry.at : null;
}

/** address -> 'unsubscribe' | 'delete' for this person's jobs still at work on
 *  an account, so the Subscriptions page can say so after a reload too. */
export function pendingSenders(userId, accountId) {
  const out = {};
  for (const job of jobs.activeFor(userId, accountId)) {
    if (job.type === 'mail') for (const a of job.payload.senders || []) out[a] = 'delete';
    if (job.type !== 'unsubscribe') continue;
    const items = new Map(jobs.items(job.id, 'sender').map((i) => [i.key, i]));
    for (const s of job.payload.senders) {
      const i = items.get(s.address);
      if (!i || i.status === 'sending') out[s.address] = 'unsubscribe';
      else if (!i.removed && (job.payload.deleteMode === 'always' || (job.payload.deleteMode === 'success' && LEFT.has(i.status)))) out[s.address] = 'delete';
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
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'mail', total,
    params: {
      op, count: total, ...(target ? { target } : {}), ...(op === 'flags' ? { add, remove } : {}),
      ...(groups.length === 1 ? { folder: groups[0].folder } : {}), ...(extra.params || {}),
    },
    payload: { op, groups, target, add, remove, senders: extra.senders || null, resolve: extra.resolve || null },
  });
}

/** What unsubscribing from these senders would come to — the confirmation's
 *  numbers — and the sender list the job needs. */
export async function planUnsubscribe(addresses) {
  const want = [...new Set((Array.isArray(addresses) ? addresses : []).map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))];
  if (!want.length) throw bad('No senders selected');
  const { userKey: uKey } = currentUser();
  const acc = accounts.currentAccount();
  const infos = await analytics.resolveUnsubscribe(uKey, acc.id, want);
  const left = store.getUnsubscribes();
  const wanted = new Set(want);
  const senders = analytics.subscriptions(uKey, acc.id, { unsubscribed: left }).rows
    .filter((r) => wanted.has(r.address))
    .map((r) => ({
      address: r.address, name: r.name, messages: r.messages, folder: r.folder, uid: r.uid == null ? null : cache.uidOut(r.uid),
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

export async function startUnsubscribe({ addresses, deleteMode = 'none' } = {}) {
  if (!['none', 'success', 'always'].includes(deleteMode)) throw bad('Unknown operation');
  const { senders, messages } = await planUnsubscribe(addresses);
  const acc = accounts.currentAccount();
  return jobs.create({
    userId: currentUser().userId, accountId: acc.id, accountLabel: acc.label, type: 'unsubscribe', total: senders.length,
    params: {
      senders: senders.length, deleteMode, messages: messages.left + messages.other,
      ...(senders.length === 1 ? { name: senders[0].name || senders[0].address } : {}),
    },
    payload: { deleteMode, senders: senders.map(({ messages: _, ...s }) => s) },
  });
}
