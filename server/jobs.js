// Hmelj — background jobs: work that takes longer than anybody should have to
// watch. Deleting 3,000 messages, leaving 400 newsletters. The request that
// starts one answers at once; the work runs here, reports its progress over the
// SSE channel (events.js#sendJob), and does not care whether the browser that
// asked for it is still open.
//
// This file is the queue and nothing else: it knows nothing about mail. What a
// job DOES lives in server/bulkJobs.js, which registers a handler per type.
//
// ── Order ────────────────────────────────────────────────────────────────────
// One job at a time per mail account, in the order they were started: two mass
// operations on one mailbox share one IMAP connection anyway, and "delete" and
// "move" of overlapping selections must not race. Different accounts run side
// by side, up to MAX_RUNNING on the whole server.
//
// ── Restart ──────────────────────────────────────────────────────────────────
// Everything needed to carry on is in SQLite: the job's input (`payload`,
// written once), how far it got (`state`, small, written after every step) and
// what it recorded along the way (job_items). A job that was running when the
// server stopped is picked up again where it was. Steps are therefore written
// to be repeatable — a uid that has already left its folder is simply not there
// the second time. Two cases are NOT resumed but shown as interrupted, with a
// button to go on: one that has already been restarted MAX_RESUMES times (it
// may be what is bringing the server down), and one whose start is more than a
// day old — nobody expects a mass delete to wake up after a week.
//
// ── Whose job ────────────────────────────────────────────────────────────────
// A job belongs to the PERSON who started it (their user id, which survives a
// rename) and only they can see or stop it — on a shared mailbox neither the
// owner nor the other grantees can. The right to the mailbox itself is checked
// again before every step, so revoking a share stops a job in its tracks.
import crypto from 'node:crypto';
import { db } from './cache.js';
import * as events from './events.js';
import * as accounts from './accounts.js';
import * as userLog from './userLog.js';
import { listUsers, userKey, runAsViewer } from './session.js';
import { log } from './log.js';

const jlog = log.scope('jobs');

// No per-user cache key in either table on purpose: jobs hang off the user's id.
db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_label TEXT,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  params TEXT,
  payload TEXT,
  state TEXT,
  total INTEGER,
  done INTEGER,
  failed INTEGER,
  error TEXT,
  resumes INTEGER DEFAULT 0,
  created_at INTEGER,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, created_at);
CREATE TABLE IF NOT EXISTS job_items (
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  data TEXT,
  PRIMARY KEY (job_id, kind, key)
);
`);

const MAX_RUNNING = 4;
const MAX_RESUMES = 3;
const RESUME_WINDOW_MS = 24 * 3600e3;
// Finished jobs stay long enough to come back to (an undo, a list of websites
// still to visit), not forever.
const KEEP_FINISHED_MS = 7 * 24 * 3600e3;
const KEEP_PER_USER = 40;
const EMIT_EVERY_MS = 300;
const MAX_ERRORS = 20;

const ACTIVE = new Set(['queued', 'running']);
const handlers = new Map(); // type -> { run, summary?, onQueued?, onSettled?, onRetry? }
const live = new Map();     // id -> { abort: AbortController, accountId }  — running right now
let started = false;

/** `run(ctx)` does the work. The rest is optional: `summary(job)` adds fields to
 *  what the client sees, `onQueued(job)` runs whenever a job (re)enters the
 *  queue and `onSettled(job)` whenever it stops being active, however that came
 *  about; `onRetry(job)` returns the job as it should be started again. */
export function register(type, handler) { handlers.set(type, handler); }

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
function fromRow(r, { withPayload = false } = {}) {
  if (!r) return null;
  return {
    id: r.id, userId: r.user_id, accountId: r.account_id, accountLabel: r.account_label || '',
    type: r.type, status: r.status, params: parse(r.params, {}), state: parse(r.state, {}),
    total: r.total || 0, done: r.done || 0, failed: r.failed || 0, error: r.error || null,
    createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at, resumes: r.resumes || 0,
    ...(withPayload ? { payload: parse(r.payload, {}) } : {}),
  };
}
// Without the payload unless asked: it can be a hundred thousand uids.
const COLS = 'id, user_id, account_id, account_label, type, status, params, state, total, done, failed, error, resumes, created_at, started_at, finished_at';
const getStmt = db.prepare(`SELECT ${COLS} FROM jobs WHERE id=?`);
const getFullStmt = db.prepare('SELECT * FROM jobs WHERE id=?');
const progressStmt = db.prepare('UPDATE jobs SET state=?, total=?, done=?, failed=? WHERE id=?');
const statusStmt = db.prepare('UPDATE jobs SET status=?, error=?, started_at=?, finished_at=?, resumes=? WHERE id=?');
const putItemStmt = db.prepare('INSERT INTO job_items (job_id, kind, key, data) VALUES (?, ?, ?, ?) ON CONFLICT (job_id, kind, key) DO UPDATE SET data=excluded.data');

const get = (id) => fromRow(getStmt.get(id));

/** What the browser gets to see: everything about the job except its input. */
export function publicView(job) {
  const { payload, state, userId, resumes, ...rest } = job;
  return { ...rest, ...(handlers.get(job.type)?.summary?.(job) || {}) };
}

/* ---------- who may do this ---------- */

/** The user and the mailbox owner's key, or null when this person has no
 *  (longer any) access to that account, or no account of their own any more. */
export function accessFor(userId, accountId) {
  const user = listUsers().find((u) => u.id === userId);
  if (!user || user.disabled) return null;
  const viewerKey = userKey(user.username);
  const ownerKey = accounts.isOwnAccount(viewerKey, accountId) ? viewerKey : accounts.resolveSharedOwnerKey(accountId, userId);
  return ownerKey ? { user, viewerKey, ownerKey } : null;
}

/* ---------- telling the browser ---------- */

const lastEmit = new Map(); // id -> { at, timer }
function emitNow(id) {
  const e = lastEmit.get(id);
  if (e?.timer) clearTimeout(e.timer);
  lastEmit.set(id, { at: Date.now(), timer: null });
  const job = get(id);
  if (!job) { lastEmit.delete(id); return; }
  if (!ACTIVE.has(job.status)) lastEmit.delete(id);
  const user = listUsers().find((u) => u.id === job.userId);
  if (user) events.sendJob(userKey(user.username), publicView(job));
}
/** At most a few times a second, and always including the last word. */
function emit(id) {
  const e = lastEmit.get(id);
  const wait = e ? e.at + EMIT_EVERY_MS - Date.now() : 0;
  if (wait <= 0) return emitNow(id);
  if (!e.timer) { e.timer = setTimeout(() => emitNow(id), wait); e.timer.unref?.(); }
}

/* ---------- the API ---------- */

/** Start a job. `params` is what the client needs to describe it, `payload`
 *  what the handler needs to do it. Throws a 404 without access. */
export function create({ userId, accountId, accountLabel = '', type, params = {}, payload = {}, total = 0 }) {
  if (!handlers.has(type)) throw new Error(`Unknown job type "${type}"`);
  if (!accessFor(userId, accountId)) throw Object.assign(new Error('Mail account not found'), { status: 404 });
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO jobs (id, user_id, account_id, account_label, type, status, params, payload, state, total, done, failed, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, '{}', ?, 0, 0, ?)`)
    .run(id, userId, accountId, accountLabel, type, JSON.stringify(params), JSON.stringify(payload), total, Date.now());
  prune(userId);
  const job = fromRow(getFullStmt.get(id), { withPayload: true });
  handlers.get(type).onQueued?.(job);
  emitNow(id);
  // After the answer has gone out, not inside the request that asked for it.
  setImmediate(pump);
  return publicView(job);
}

export function list(userId) {
  return db.prepare(`SELECT ${COLS} FROM jobs WHERE user_id=? ORDER BY created_at DESC, rowid DESC`).all(userId)
    .map((r) => publicView(fromRow(r)));
}

/** Somebody's own job, or a 404 — a stranger's id and a made-up one look the
 *  same from outside. */
function own(userId, id, full = false) {
  const job = fromRow((full ? getFullStmt : getStmt).get(id), { withPayload: full });
  if (!job || job.userId !== userId) throw Object.assign(new Error('No such task'), { status: 404 });
  return job;
}
export const find = (userId, id) => own(userId, id);

export function items(id, kind) {
  return db.prepare('SELECT key, data FROM job_items WHERE job_id=? AND kind=? ORDER BY rowid').all(id, kind)
    .map((r) => ({ key: r.key, ...parse(r.data, {}) }));
}

export function putItem(id, kind, key, data) { putItemStmt.run(id, kind, String(key), JSON.stringify(data)); }
export function removeItems(id, kind, keys) {
  const del = db.prepare('DELETE FROM job_items WHERE job_id=? AND kind=? AND key=?');
  for (const k of keys) del.run(id, kind, String(k));
}

/** Note something about a finished job — that it has been undone, say. */
export function patchState(id, patch) {
  const job = get(id);
  if (!job) return;
  db.prepare('UPDATE jobs SET state=? WHERE id=?').run(JSON.stringify({ ...job.state, ...patch }), id);
  emitNow(id);
}

export function cancel(userId, id) {
  const job = own(userId, id);
  if (job.status === 'queued') settle(job, 'cancelled');
  // Running: the handler stops at the next step, and requests already out are
  // aborted. It reports 'cancelled' itself, once it really has stopped.
  else if (job.status === 'running') {
    live.get(id)?.abort.abort();
    db.prepare('UPDATE jobs SET state=? WHERE id=?').run(JSON.stringify({ ...job.state, cancelling: true }), id);
    emitNow(id);
  }
  return publicView(get(id));
}

/** Go on with a job that was interrupted, stopped or did not fully succeed.
 *  The handler decides what is left to do from its own state. */
export function retry(userId, id) {
  const job = own(userId, id, true);
  if (ACTIVE.has(job.status)) return publicView(job);
  if (!accessFor(userId, job.accountId)) throw Object.assign(new Error('Mail account not found'), { status: 404 });
  const next = handlers.get(job.type)?.onRetry?.(job) || job;
  const { cancelling, errors, ...state } = next.state;
  progressStmt.run(JSON.stringify(state), next.total, next.done, 0, id);
  statusStmt.run('queued', null, null, null, 0, id);
  // Back of the queue, and a fresh day for the resume window.
  db.prepare('UPDATE jobs SET created_at=? WHERE id=?').run(Date.now(), id);
  handlers.get(job.type)?.onQueued?.(fromRow(getFullStmt.get(id), { withPayload: true }));
  emitNow(id);
  setImmediate(pump);
  return publicView(get(id));
}

function drop(id) {
  db.prepare('DELETE FROM jobs WHERE id=?').run(id);
  db.prepare('DELETE FROM job_items WHERE job_id=?').run(id);
}

/** Take a finished job off the list. A running one has to be stopped first. */
export function dismiss(userId, id) {
  const job = own(userId, id);
  if (ACTIVE.has(job.status)) throw Object.assign(new Error('This task is still running'), { status: 409 });
  drop(id);
}
export function dismissFinished(userId) {
  const ids = db.prepare("SELECT id FROM jobs WHERE user_id=? AND status NOT IN ('queued','running')").all(userId);
  for (const { id } of ids) drop(id);
  return ids.length;
}

/** A deleted user's jobs go with them. */
export function forgetUser(userId) {
  for (const { id } of db.prepare('SELECT id FROM jobs WHERE user_id=?').all(userId)) {
    live.get(id)?.abort.abort();
    const job = get(id);
    if (job && ACTIVE.has(job.status)) handlers.get(job.type)?.onSettled?.(job);
    drop(id);
  }
}

/** This person's queued and running jobs on one account, payload included. */
export function activeFor(userId, accountId) {
  return db.prepare("SELECT * FROM jobs WHERE user_id=? AND account_id=? AND status IN ('queued','running')").all(userId, accountId)
    .map((r) => fromRow(r, { withPayload: true }));
}

function prune(userId) {
  const old = db.prepare("SELECT id, finished_at FROM jobs WHERE user_id=? AND status NOT IN ('queued','running') ORDER BY finished_at DESC").all(userId);
  old.forEach((j, i) => { if (i >= KEEP_PER_USER || j.finished_at < Date.now() - KEEP_FINISHED_MS) drop(j.id); });
}

/* ---------- running ---------- */

function settle(job, status, error = null) {
  const now = get(job.id);
  if (!now) return; // dismissed or forgotten meanwhile
  statusStmt.run(status, error, now.startedAt, Date.now(), now.resumes, job.id);
  if (now.state.cancelling) {
    const { cancelling, ...state } = now.state;
    db.prepare('UPDATE jobs SET state=? WHERE id=?').run(JSON.stringify(state), job.id);
  }
  const final = get(job.id);
  try { handlers.get(job.type)?.onSettled?.(final); } catch (e) { jlog.warn(`onSettled(${job.type}):`, e.message); }
  emitNow(job.id);
  jlog.info(`${job.type} ${job.id.slice(0, 8)} ${status}: ${final.done}/${final.total}, ${final.failed} failed${error ? ` — ${error}` : ''}`);
  if (status === 'failed') {
    const user = listUsers().find((u) => u.id === job.userId);
    if (user) {
      userLog.record(userKey(user.username), {
        level: 'error', category: 'general', message: `A background task failed (${job.type})`,
        detail: error, accountId: job.accountId, accountLabel: job.accountLabel,
      });
    }
  }
}

function pump() {
  if (!started) return;
  const busy = new Set([...live.values()].map((l) => l.accountId));
  for (const r of db.prepare("SELECT id, account_id FROM jobs WHERE status='queued' ORDER BY created_at, rowid").all()) {
    if (live.size >= MAX_RUNNING) return;
    if (busy.has(r.account_id)) continue;
    busy.add(r.account_id);
    runJob(r.id);
  }
}

async function runJob(id) {
  const job = fromRow(getFullStmt.get(id), { withPayload: true });
  const abort = new AbortController();
  live.set(id, { abort, accountId: job.accountId });
  statusStmt.run('running', null, job.startedAt || Date.now(), null, job.resumes, id);
  emitNow(id);

  const errors = job.state.errors || (job.state.errors = []);
  const ctx = {
    job,
    state: job.state,
    payload: job.payload,
    signal: abort.signal,
    get cancelled() { return abort.signal.aborted; },
    /** Write down how far this got, and tell the browser. */
    save({ done = job.done, failed = job.failed, total = job.total } = {}) {
      Object.assign(job, { done, failed, total });
      progressStmt.run(JSON.stringify(abort.signal.aborted ? { ...job.state, cancelling: true } : job.state), total, done, failed, id);
      emit(id);
    },
    noteError(message, what = '') {
      if (errors.length < MAX_ERRORS) errors.push({ message: String(message), ...(what ? { what } : {}) });
    },
    putItem: (kind, key, data) => putItem(id, kind, key, data),
    items: (kind) => items(id, kind),
    /** Run one step in the mailbox, as the person who started the job. Asked
     *  per step, so a share revoked meanwhile ends the job here. */
    inAccount(fn) {
      const access = accessFor(job.userId, job.accountId);
      if (!access) throw Object.assign(new Error('This mail account is no longer available to you'), { fatal: true });
      return runAsViewer(access.user, access.ownerKey, job.accountId, () => fn(access), { purpose: 'sync' });
    },
  };

  try {
    const handler = handlers.get(job.type);
    if (!handler) throw new Error(`Unknown job type "${job.type}"`);
    await handler.run(ctx);
    if (abort.signal.aborted) settle(job, 'cancelled');
    else if (job.failed && job.failed >= job.total) settle(job, 'failed', errors[0]?.message || null);
    else settle(job, 'done');
  } catch (e) {
    if (abort.signal.aborted) settle(job, 'cancelled');
    else {
      if (!e.fatal) jlog.warn(`${job.type} ${id.slice(0, 8)}:`, e.stack || e.message);
      settle(job, 'failed', e.message);
    }
  } finally {
    live.delete(id);
    setImmediate(pump);
  }
}

/** Picks up what a restart left behind, then opens the queue. */
export function start() {
  if (started) return;
  for (const r of db.prepare("SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created_at, rowid").all()) {
    const job = fromRow(r, { withPayload: true });
    const wasRunning = job.status === 'running';
    const resumes = job.resumes + (wasRunning ? 1 : 0);
    if (job.state.cancelling) {
      settle(job, 'cancelled');
    } else if (resumes > MAX_RESUMES || job.createdAt < Date.now() - RESUME_WINDOW_MS || !handlers.has(job.type)) {
      settle(job, 'interrupted');
    } else {
      statusStmt.run('queued', null, job.startedAt, null, resumes, job.id);
      handlers.get(job.type).onQueued?.(job);
      if (wasRunning) jlog.info(`${job.type} ${job.id.slice(0, 8)}: continuing after a restart at ${job.done}/${job.total}`);
    }
  }
  started = true;
  pump();
}
