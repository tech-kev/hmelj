// Hmelj — scheduled sending ("send later").
//
// ── Why the queue is files in DATA_DIR, not a table in cache.sqlite ─────────
// cache.sqlite is disposable by contract: it is rebuilt from the mail servers on
// the next sync, and cache.js#addColumn says outright that a migration needing
// more than an added nullable column should delete the file and start over. A
// message that has not been sent yet is the ONLY thing in Hmelj that exists
// nowhere else — losing it means the mail never goes out and nobody finds out.
// So it lives beside settings and identities, in the directory a backup covers.
//
// One file per message rather than one array file: payloads carry base64
// attachments (tens of MB), so flipping one status field must not rewrite all of
// them, and a partial write can then only ever damage a single message.
//
// ── Why it has its own ticker ──────────────────────────────────────────────
// sync.js#start() returns early when CACHE_ENABLED=false. Scheduled sending has
// to work regardless of whether the cache is on, so it does not hang off the
// sync supervisor. Chained setTimeout, not setInterval: a queue is never worked
// through twice at the same time (`busy`).
//
// ── "The server was down past the send time" needs no code ─────────────────
// The tick asks one question: is anything due (sendAt <= now)? A message that
// came due while the process was dead is simply due at boot. That IS the
// catch-up mechanism; there is deliberately no separate path for it.
//
// ── What became of it ──────────────────────────────────────────────────────
// The record is deleted once the mail is out, so the outcome is kept separately
// (`results`, server/ledger.js). Whoever sends with a `sendKey` — the app, and
// the browser's own outbox — repeats what got no answer and asks later how it
// ended (GET /api/sends): the record's id is made from that key, so the same
// key can never queue a second message.
//
// How far an attempt got when the process ended is written down as well:
//   state 'sending', no <id>.handed   the message itself never left: sent again
//   <id>.handed, no result            it may have arrived: a person decides, and
//                                     meanwhile Sent is searched for a copy
//   a result                          it is out: only the tidying up is left
//
// Taken back with a key (recallWithKey), the record stays beside the queue under
// another name, out of the runner's sight, and is handed out again until the app
// says that it has it (server/recalled.js).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from './config.js';
import { log } from './log.js';
import { listUsers, runAsUser, userKey } from './session.js';
import { sendMail, isInSent, allRecipients, resolveIdentityAndAccount } from './smtpClient.js';
import { idFrom, isId, ledger, writeDurably } from './ledger.js';
import * as recalled from './recalled.js';
import { learnRecipients } from './contacts.js';
import * as followUps from './followUps.js';
import * as draftFates from './draftFates.js';
import * as userLog from './userLog.js';
import * as push from './push.js';
import * as events from './events.js';
import * as pushI18n from './pushI18n.js';
import { store } from './store.js';

const sslog = log.scope('schedule-send');

/** Furthest ahead a message may be scheduled. Not a technical limit — a guard
 *  against a bad client-side date computation parking mail in the year 3000. */
const MAX_AHEAD_MS = 366 * 24 * 3600e3;

// How long after each failed attempt to try again. A rejection and an
// unreachable server are different problems: only transient failures walk this
// table (see isPermanent), and running off the end of it is what "give up"
// means. Totals about 72h.
const BACKOFF_MS = [60e3, 5 * 60e3, 15 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3];
const MAX_ATTEMPTS = 16;

/**
 * A send time, or a 400.
 *
 * `Number()` alone is not enough: it maps null and '' to 0, which is perfectly
 * finite, so `PATCH /api/scheduled/:id` with `{"sendAt": null}` passed the
 * obvious Number.isFinite check, got clamped to "now" by the Math.max below,
 * and sent the queued message on the next tick — a malformed request turning
 * into an immediate send of mail the user had deliberately delayed. Rejected
 * explicitly here, for both schedule() and reschedule().
 */
function validSendAt(value) {
  if (value === null || value === undefined || value === '') {
    throw Object.assign(new Error('That send time is not a valid date'), { status: 400 });
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw Object.assign(new Error('That send time is not a valid date'), { status: 400 });
  if (n > Date.now() + MAX_AHEAD_MS) throw Object.assign(new Error('That is more than a year away'), { status: 400 });
  return n;
}

/** How the messages ended. Longer than anybody's outbox waits to ask. */
export const results = ledger('sends', { keepMs: 90 * 24 * 3600e3, cap: 30000 });

/** When to look into Sent for a message nobody can tell the fate of: a server
 *  that files the copy itself takes a moment, and it may be down right now. */
const LOOK_AFTER_MS = [0, 60e3, 600e3, 3600e3];

const TICK_MS = 30e3;
const MAX_SLEEP_MS = 60e3; // never sleep longer than this, so a clock jump can't strand the queue

/* ---------- storage ---------- */

function dirFor(uKey) {
  const dir = path.join(config.dataDir, 'users', uKey, 'scheduled');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Ids are generated here and never taken from a request — but they arrive back
 * as a route parameter, so the path is built from user input regardless of who
 * minted it. Validated as its own step rather than inside readRecord(), whose
 * catch would otherwise turn a rejected id into an indistinguishable "not
 * found" and hide a probe.
 */
function assertId(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw Object.assign(new Error('Bad scheduled id'), { status: 400 });
  return id;
}

function fileFor(uKey, id) {
  return path.join(dirFor(uKey), `${assertId(id)}.json`);
}

/** The summaries of the records with a sendKey: asked for again and again, and
 *  the record itself may be tens of megabytes. Only this process writes them. */
const briefs = new Map();

function writeRecord(uKey, rec) {
  const file = fileFor(uKey, rec.id);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, file); // atomic — a crash mid-write leaves the previous version, never half of one
  noteBrief(uKey, rec);
  return rec;
}

function noteBrief(uKey, rec) {
  if (rec.sendKey) briefs.set(`${uKey}/${rec.id}`, { ...summarize(rec), messageId: rec.payload?.messageId || null });
}
function briefOf(uKey, id) {
  const key = `${uKey}/${id}`;
  if (!briefs.has(key) && fs.existsSync(fileFor(uKey, id))) {
    const rec = readRecord(uKey, id);
    if (rec) noteBrief(uKey, rec);
  }
  return briefs.get(key) || null;
}

const handedFile = (uKey, id) => path.join(dirFor(uKey), `${assertId(id)}.handed`);
const wasHanded = (uKey, id) => fs.existsSync(handedFile(uKey, id));
const forgetHanded = (uKey, id) => fs.rmSync(handedFile(uKey, id), { force: true });

function readRecord(uKey, id) {
  try { return JSON.parse(fs.readFileSync(fileFor(uKey, id), 'utf8')); }
  catch { return null; }
}

function removeRecord(uKey, id) {
  try { fs.unlinkSync(fileFor(uKey, id)); } catch { /* already gone */ }
  try { forgetHanded(uKey, id); } catch { /* means nothing without its record */ }
  briefs.delete(`${uKey}/${id}`);
}

/** Every record for one user, oldest send time first. */
function allRecords(uKey) {
  let names;
  try { names = fs.readdirSync(dirFor(uKey)); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue; // skips a leftover .tmp from a crash mid-write
    try { out.push(JSON.parse(fs.readFileSync(path.join(dirFor(uKey), n), 'utf8'))); }
    catch (e) { sslog.warn(`Unreadable scheduled message ${n}:`, e.message); }
  }
  return out.sort((a, b) => a.sendAt - b.sendAt);
}

/**
 * What the browser gets: everything except the payload's bulk. Attachments can
 * be tens of megabytes and the Scheduled list needs to know only that they
 * exist — shipping them back would make opening the list cost more than sending
 * the message did.
 */
function summarize(rec) {
  const p = rec.payload || {};
  return {
    id: rec.id,
    sendAt: rec.sendAt,
    createdAt: rec.createdAt,
    state: rec.unresolved ? 'unresolved' : rec.state,
    attempts: rec.attempts || 0,
    lastError: rec.lastError || null,
    lastAttemptAt: rec.lastAttemptAt || null,
    subject: p.subject || '',
    to: p.to || '',
    cc: p.cc || '',
    bcc: p.bcc || '',
    identityId: p.identityId || null,
    // A catch-all identity's own choice for this message (server/catchAll.js).
    fromAddress: p.fromAddress || '',
    fromName: p.fromName || '',
    attachmentCount: (p.attachments || []).length,
    // An "undo send" hold rather than a message someone deliberately scheduled.
    // Same record, same queue, same runner — but the Scheduled view filters
    // these out (see list()), because a ten-second row that appears and
    // disappears on every single send is noise, not a queue.
    undo: !!p.undo,
  };
}

/* ---------- public API (the routes in index.js) ---------- */

/**
 * Queues `payload` for `sendAt`. Returns the summary, not the record — the
 * caller is answering an HTTP request and has no use for the payload it just
 * sent us.
 */
export function schedule(uKey, payload, sendAt, id = crypto.randomUUID()) {
  const rec = newRecord(payload, sendAt, { id });
  writeRecord(uKey, rec);
  return queued(rec);
}

function queued(rec) {
  sslog.info(`Scheduled "${rec.payload.subject || '(no subject)'}" for ${new Date(rec.sendAt).toISOString()}`);
  wake();
  return summarize(rec);
}

function newRecord(payload, sendAt, more = {}) {
  const when = validSendAt(sendAt);
  return {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    // A time already past means "send now" rather than an error: the browser
    // computed it a moment ago, and a user who picked 09:00 at 09:00:01 meant
    // now, not a rejection.
    sendAt: Math.max(when, Date.now()),
    state: 'pending',
    attempts: 0,
    lastError: null,
    lastAttemptAt: null,
    unresolved: false,
    ...more,
    payload,
  };
}

/* ---------- with a key ---------- */

/** Without the user in it: the files are his already, and stay when he is renamed. */
export const idFor = (sendKey) => idFrom('send', sendKey);
const accepting = new Map(); // user/id → the request that is being looked at
const leaving = new Set(); // failed, being put into Drafts

/**
 * One request per key at a time. The second of two that arrive together waits
 * for the first and then finds what became of it (statusOf). A first one that
 * was refused has queued nothing, so the second is looked at afresh.
 */
export async function oneAtATime(uKey, sendKey, fn) {
  const id = `${uKey}/${idFor(sendKey)}`;
  while (accepting.has(id)) await accepting.get(id);
  const mine = Promise.resolve().then(fn);
  const settled = mine.then(() => {}, () => {});
  accepting.set(id, settled);
  try { return await mine; } finally { if (accepting.get(id) === settled) accepting.delete(id); }
}

/** schedule() for a message with a key: on disk for good when this returns. The
 *  one file that is created here IS the acceptance — nothing else to keep in step. */
export async function accept(uKey, payload, sendAt, sendKey) {
  const rec = newRecord(payload, sendAt, { id: idFor(sendKey), sendKey });
  await writeDurably(fileFor(uKey, rec.id), JSON.stringify(rec));
  noteBrief(uKey, rec);
  return queued(rec);
}

/**
 * How a message with this key is doing, or null when there is none. The order
 * matters: a record goes only after its result is written, so whoever misses the
 * one finds the other.
 */
export async function statusOf(uKey, sendKey) {
  const id = idFor(sendKey);
  const waiting = briefOf(uKey, id), away = leaving.has(id);
  const result = await results.read(uKey, id);
  if (result) {
    const { ownerKey, accountId, ...told } = result;
    return { sendKey, ...told };
  }
  // Taken back, and the process ended before that could be noted.
  if (!waiting) return recalled.find(uKey, id) ? { sendKey, state: 'cancelled' } : null;
  const { state, sendAt, attempts, lastError, messageId, undo } = waiting;
  const about = { sendKey, id, messageId, scheduled: !undo };
  // On its way to Drafts (giveUp): where it ends up is not known yet.
  if (state === 'failed' && !away) return { ...about, state, error: lastError, keptIn: 'scheduled' };
  if (state === 'unresolved') return { ...about, state: 'unclear', error: lastError };
  if (state === 'cancelled') return { sendKey, state };
  return { ...about, state: state === 'sending' ? 'sending' : 'accepted', sendAt, attempts, error: lastError };
}

/** The same for an app that asks: a request still being looked at is waited for,
 *  so "unknown" means that nothing is on its way in here either. */
export async function askedFor(uKey, sendKey) {
  await accepting.get(`${uKey}/${idFor(sendKey)}`);
  return await statusOf(uKey, sendKey) || { sendKey, state: 'unknown' };
}

/**
 * The Scheduled view's list. Undo-send holds are left out by default: they are
 * the same kind of record, but a row that exists for ten seconds after every
 * send would make the queue unreadable — unless it is stuck there and needs a
 * decision. `includeUndo` is for anything that genuinely needs the whole queue.
 */
export function list(uKey, { includeUndo = false } = {}) {
  const all = allRecords(uKey).filter((r) => r.state !== 'cancelled').map(summarize);
  return includeUndo ? all : all.filter((r) => !r.undo || r.state === 'failed' || r.state === 'unresolved');
}

/**
 * One queued message, with enough of the payload to READ it — the body and the
 * attachment names, but still not the attachment bytes. Fetched only when a row
 * is actually opened, so the list stays as cheap as it was; `summarize` remains
 * the thing the list itself is built from.
 *
 * Deliberately not the same shape as GET /api/message: nothing here has a UID,
 * a folder or flags, because none of it exists on a mail server yet.
 */
export function preview(uKey, id) {
  assertId(id); // before readRecord, whose catch would mask it as a 404
  const rec = readRecord(uKey, id);
  if (!rec) throw Object.assign(new Error('That scheduled message is no longer there'), { status: 404 });
  const p = rec.payload || {};
  return {
    ...summarize(rec),
    priority: p.priority || 'normal',
    html: p.html || null,
    text: p.text || '',
    attachments: (p.attachments || []).map((a) => ({
      filename: a.filename || '',
      contentType: a.contentType || '',
      size: base64Size(a.contentBase64),
    })),
  };
}

/** Decoded byte length of a base64 string, without decoding it — the payload
 *  can hold tens of megabytes and this is only ever used to print "142 KB". */
function base64Size(b64) {
  const s = String(b64 || '');
  if (!s) return 0;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(s.length * 3 / 4) - pad);
}

/**
 * Cancels one, and hands the full payload back so the caller can reopen it in
 * the composer — "cancel" in the UI means "put it back in my hands", and a
 * cancel that dropped the message on the floor would be a data-loss button.
 */
export function cancel(uKey, id) {
  const rec = cancellable(uKey, id);
  removeRecord(uKey, id);
  sslog.info(`Cancelled scheduled message ${id}`);
  return rec.payload;
}

/** cancel() for the route: remembers it for whoever asks by key, first, so that
 *  neither a repeated request nor a restart in between sends it after all. */
export async function recall(uKey, id) {
  const rec = cancellable(uKey, id);
  if (rec.sendKey) {
    writeRecord(uKey, { ...rec, state: 'cancelled' }); // out of the runner's hands from here on
    await results.writeDone(uKey, id, { state: 'cancelled', at: Date.now() });
  }
  return cancel(uKey, id);
}

/**
 * recall() that can be repeated. The same key gets the same message again, also
 * after a restart, until confirmRecall() or for a week. Another key, like a request
 * without one, finds nothing any more: two devices must not both go on with it.
 * `unclear` says that it may have gone out all the same (see unclear() below).
 */
export async function recallWithKey(uKey, id, key) {
  assertId(id);
  assertKey(key);
  await ready; // the last process may have sent it already
  let kept = recalled.find(uKey, id, key), rec;
  if (!kept) {
    // Nothing is awaited between looking and taking, or the runner could start in between.
    rec = takeable(uKey, id);
    kept = recalled.take(uKey, fileFor(uKey, id), { id, key, accountId: accountOf(uKey, rec) });
    forgetHanded(uKey, id);
    briefs.delete(`${uKey}/${id}`);
    sslog.info(`Recalled scheduled message ${id}`);
  }
  try { await settleRecall(uKey, kept); }
  catch (e) { throw e.code === 'ENOENT' ? gone() : e; } // confirmed meanwhile
  rec ??= await recalled.read(kept);
  if (!rec) throw gone();
  sweepRecalled(uKey).catch((e) => sslog.warn('Could not tidy up recalled messages:', e.message));
  return { payload: rec.payload, ...(rec.unresolved ? { unclear: true } : {}) };
}

/** The app has it. Also right when there is nothing (any more). */
export async function confirmRecall(uKey, id, key) {
  assertId(id);
  assertKey(key);
  const kept = recalled.find(uKey, id, key);
  if (kept) await discardRecalled(uKey, kept);
}

function assertKey(key) {
  if (!isId(key)) throw Object.assign(new Error('Bad key'), { status: 400 });
}
const gone = () => Object.assign(new Error('That scheduled message is no longer there'), { status: 404, answer: { code: 'scheduled-gone' } });

function takeable(uKey, id) {
  const rec = readRecord(uKey, id);
  if (!rec || rec.state === 'cancelled') throw gone(); // being taken back by a request without a key
  if ((rec.state === 'sending' && !rec.unresolved) || leaving.has(id)) {
    throw Object.assign(new Error('That message is being sent right now'), { status: 409, answer: { code: 'sending' } });
  }
  return rec;
}

/** Whose mailbox it was to go out through: it goes when that account is removed. */
function accountOf(uKey, rec) {
  try { return runAsUser(queues().find((q) => q.uKey === uKey).user, () => resolveIdentityAndAccount(rec.payload, { anyIdentity: true })).acc.id; }
  catch { return null; } // removed already
}

const settling = new Map(); // file → the work on it, shared by requests that arrive together

/** On disk for good, and noted for whoever asks by sendKey. Before the message is
 *  handed out, and before its file may go: that note is then all there is. */
function settleRecall(uKey, kept) {
  if (!settling.has(kept.file)) {
    settling.set(kept.file, (async () => {
      await recalled.secure(kept);
      if (!await results.read(uKey, kept.id)) await results.writeDone(uKey, kept.id, { state: 'cancelled', at: kept.at });
    })().finally(() => settling.delete(kept.file)));
  }
  return settling.get(kept.file);
}

async function discardRecalled(uKey, kept) {
  await settleRecall(uKey, kept).catch((e) => { if (e.code !== 'ENOENT') throw e; }); // confirmed twice at once
  await recalled.drop(kept);
}
async function sweepRecalled(uKey) {
  for (const kept of await recalled.outdated(uKey)) await discardRecalled(uKey, kept);
}
/** For sweepLoop (server/ledger.js), which goes by shards: here it is one short list. */
export const recalledMail = { sweep: sweepRecalled };

/** A mail account was removed. Somebody it was shared with may have written the message. */
export async function forgetAccount(accountId) {
  for (const { uKey } of queues()) for (const kept of recalled.ofAccount(uKey, accountId)) await discardRecalled(uKey, kept);
}

function cancellable(uKey, id) {
  assertId(id); // before readRecord, whose catch would mask it as a 404
  const rec = readRecord(uKey, id);
  if (!rec) throw Object.assign(new Error('That scheduled message is no longer there'), { status: 404 });
  if (rec.state === 'sending' && !rec.unresolved) {
    // Mid-flight right now: the SMTP conversation is open and there is no way
    // to recall it. Refusing is honest; pretending to cancel would not be.
    throw Object.assign(new Error('That message is being sent right now'), { status: 409 });
  }
  return rec;
}

/**
 * Moves a queued message to a new time. Separate from cancel-and-recompose
 * because it must NOT touch the payload: re-sending the body through the
 * composer to change one timestamp risks the message coming back subtly
 * different from the one that was approved.
 */
export function reschedule(uKey, id, sendAt) {
  assertId(id);
  const when = validSendAt(sendAt);
  const rec = readRecord(uKey, id);
  if (!rec) throw Object.assign(new Error('That scheduled message is no longer there'), { status: 404 });
  if (rec.state === 'sending' && !rec.unresolved) {
    throw Object.assign(new Error('That message is being sent right now'), { status: 409 });
  }
  // Its draft was given free when it failed; it may have gone out from another
  // window since (server/draftFates.js).
  const c = rec.payload?.draftClaim;
  if (c && !c.token) {
    const got = draftFates.claim(c.ownerKey, c.draftId, { state: 'scheduled', at: when, to: allRecipients(rec.payload), sendId: id });
    if (got.fate) throw Object.assign(new Error(draftFates.reason(got.fate)), { status: 409 });
    c.token = got.claim.token;
  }
  forgetHanded(uKey, id); // sending it again is what was just decided
  rec.sendAt = Math.max(when, Date.now());
  // A new time is a fresh start: keeping the attempt count would let a message
  // that had already failed twice give up two tries early, and the old error
  // would sit in the UI describing a run the user has explicitly moved past.
  rec.attempts = 0;
  rec.lastError = null;
  rec.state = 'pending';
  rec.unresolved = false;
  writeRecord(uKey, rec);
  draftFates.settle(rec.payload?.draftClaim, 'scheduled', rec.sendAt);
  wake();
  return summarize(rec);
}

/* ---------- hooks (set by index.js at boot) ----------
 * index.js owns saveDraft() and markOriginal(), and importing it from here
 * would be a cycle. Injected instead, the same way sync.js hands idle.js its
 * activity callback. Both are best-effort: a failure in either must not turn a
 * sent message into a retry. */
let hooks = { saveFailedDraft: null, markOriginal: null, releaseDraft: null };
export function setHooks(h) { hooks = { ...hooks, ...h }; }

/* ---------- the runner ---------- */

let started = false;
let timer = null;
let resolving = false; // finding out what the last process left behind
let ready = Promise.resolve(); // until that is done
const busy = new Set(); // users whose queue is being worked through: one send at a time each

/** Users whose queue might have something in it. Driven off the auth list, not
 *  off directories, so a deleted user's leftover files are never picked up. */
function queues() {
  return listUsers().map((u) => ({ user: { id: u.id, username: u.username }, uKey: userKey(u.username) }));
}

/**
 * A permanent failure must not walk the backoff table. Retrying "550 no such
 * recipient" sixteen times only delays the bad news by three days.
 * nodemailer surfaces the SMTP reply code as `responseCode`.
 *
 * Only 5xx counts. A 4xx is SMTP's own "try again later" and is exactly what the
 * backoff exists for; a socket error carries no code at all and is the most
 * transient thing there is.
 */
export function isPermanent(e) {
  if (e?.permanent) return true;
  const code = Number(e?.responseCode);
  return Number.isFinite(code) && code >= 500 && code < 600;
}

/** How long to wait before attempt N+1, given N attempts have been made. Holds
 *  at the last step rather than running off the end — MAX_ATTEMPTS is what
 *  decides when to stop, not the length of the table. */
export function nextBackoffMs(attempts) {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1) - 1, BACKOFF_MS.length - 1)];
}

/** Whether this failure ends the road: nothing left to try, or nothing worth
 *  trying. Exported alongside the two above so the retry policy can be read as
 *  three lines rather than inferred from onFailure's control flow. */
export function isExhausted(attempts, e) {
  return isPermanent(e) || attempts >= MAX_ATTEMPTS;
}

async function attemptSend(uKey, user, rec) {
  // Written BEFORE the SMTP handshake, on purpose. If the process dies between
  // here and the delete below, the record is found in 'sending' at boot and is
  // NOT retried (see resolveInterrupted) — because from the outside there is no
  // way to tell whether the mail went out. Retrying risks a duplicate, dropping
  // risks a lost message, and that is not a decision to make automatically.
  // Unless the marker is missing that is written when the message itself leaves
  // (`marks`: records of an older Hmelj never had one).
  rec.state = 'sending';
  rec.marks = true;
  rec.lastAttemptAt = Date.now();
  rec.attempts = (rec.attempts || 0) + 1;
  writeRecord(uKey, rec);

  let sent, handed = false;
  try {
    // runAsUser rebuilds the context a request would have had. It is also what
    // re-validates access for free: sendMail resolves through
    // resolveAccountForSending(), which re-checks that THIS user may still use
    // that account — so a share revoked between scheduling and sending fails
    // here rather than sending.
    await runAsUser(user, () => sendMail(rec.payload, {
      onHandOver: async () => { await writeDurably(handedFile(uKey, rec.id), ''); handed = true; },
      onAccepted: async (r) => {
        sent = r;
        await keepResult(uKey, rec, r).catch((e) => sslog.error('Could not note that a message went out:', e.message));
      },
    }));
  } catch (e) {
    if (!sent) {
      if (handed && rec.sendKey && mayHaveArrived(e)) return void unclear(uKey, user, rec, e.message);
      return void onFailure(uKey, user, rec, e);
    }
    sslog.warn('After sending:', e.message); // it is out all the same
  }
  await finish(uKey, user, rec, sent);
}

/**
 * After the hand-over: whether the mail server may have the message. Not when it
 * said no, nor when there was no connection to say anything over. What is left is
 * a line that went dead, or a server in between that gave up waiting (502, 504).
 */
function mayHaveArrived(e) {
  if (e.jmapType) return e.jmapType === 'serverPartialFail'; // every other one: nothing was done (RFC 8620 §3.6.2)
  const http = e.httpStatus || e.graphStatus || e.status;
  if (http === 429 || http === 503 || (http >= 400 && http < 500 && http !== 408)) return false;
  return !e.responseCode && !e.ewsResponseCode && !neverConnected(e);
}

/** For fetch() the reason is in `cause`, with one entry per address tried in `errors`. */
function neverConnected(e) {
  if (!e) return false;
  if (e.errors?.length) return e.errors.every(neverConnected);
  if (e.syscall) return e.syscall === 'connect' || e.syscall === 'getaddrinfo';
  if (/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$|CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e.code || '')) return true;
  return neverConnected(e.cause);
}

const keepResult = (uKey, rec, sent) => results.writeDone(uKey, rec.id, {
  state: 'sent', at: Date.now(), messageId: rec.payload.messageId || null,
  rejected: rejectedBy(sent), accountId: sent.accountId, ownerKey: sent.ownerKey,
});

/** Everything that follows from a message being out, the record's end included. */
async function finish(uKey, user, rec, sent) {
  draftFates.settle(rec.payload.draftClaim, 'sent');

  // A follow-up starts from the moment the message really went out — for a
  // scheduled one that is now, not when Send was pressed hours ago, and for an
  // undo-send that was recalled, never. uKey is the queue owner, i.e. the
  // person who pressed Send, whose list the reminder belongs in.
  try { followUps.register(uKey, sent?.ownerKey, rec.payload, sent?.accountId); }
  catch (e) { sslog.warn('Could not keep the follow-up reminder:', e.message); }

  noteRejected(uKey, sent, rec.payload);

  // Same as an immediate send: everyone it went to becomes a contact, in the
  // SENDER's address book (runAsUser, not the mailbox owner's context) and only
  // now that it has actually gone out. See server/contacts.js.
  runAsUser(user, () => learnRecipients(rec.payload));

  // Sent. Drop the queue entry first: everything below is a nicety, and none of
  // it is worth risking a second send over if it throws.
  removeRecord(uKey, rec.id);
  sslog.info(`Sent scheduled message "${rec.payload.subject || '(no subject)'}" (${rec.attempts} attempt(s))`);

  // The reply/forward marker belongs to the moment the mail actually went out,
  // not to when it was scheduled — which is why `original` rides along in the
  // stored payload rather than being applied up front.
  if (rec.payload.original && hooks.markOriginal) {
    await runAsUser(user, () => hooks.markOriginal(rec.payload.original))
      .catch((e) => sslog.debug('Could not mark the original:', e.message));
  }
}

/**
 * The server took the message for some recipients and refused others. That is
 * not an error to the caller — the mail is out — but the sender has to hear who
 * did not get it. For every way of sending, see also /api/send.
 */
const rejectedBy = (sent) => (sent?.rejected || []).map((a) => a?.address || String(a)).filter(Boolean);

export function noteRejected(uKey, sent, payload) {
  const rejected = rejectedBy(sent);
  if (!rejected.length) return;
  sslog.warn(`"${payload.subject || '(no subject)'}": ${rejected.length} recipient(s) refused by the mail server`);
  userLog.record(uKey, {
    level: 'error',
    category: 'send',
    message: `"${payload.subject || '(no subject)'}" was not accepted for every recipient`,
    detail: `Refused by the mail server: ${rejected.join(', ')}\nEverybody else got it.`,
  });
  events.sendFailed(uKey, { subject: payload.subject || '', rejected });
}

function onFailure(uKey, user, rec, e) {
  forgetHanded(uKey, rec.id); // it is known not to have arrived
  const permanent = isPermanent(e);
  rec.state = 'pending';
  rec.lastError = e.message;
  const backoff = nextBackoffMs(rec.attempts);

  if (!isExhausted(rec.attempts, e)) {
    rec.sendAt = Date.now() + backoff;
    writeRecord(uKey, rec);
    sslog.warn(`Scheduled send failed (attempt ${rec.attempts}), retrying in ${Math.round(backoff / 1000)}s:`, e.message);
    return;
  }

  sslog.warn(`Giving up on scheduled message ${rec.id} after ${rec.attempts} attempt(s):`, e.message);
  giveUp(uKey, user, rec, e, permanent).catch((e2) => sslog.error('Could not report the failed message:', e2.message));
}

/**
 * Out of retries. The message must not evaporate: it stays in this queue as
 * 'failed', which nothing here ever picks up again, and the Scheduled view shows
 * it with the reason, to be edited, tried again or deleted. That needs no
 * mailbox — the account it was to go out through may be the thing that is gone.
 *
 * An undo-send hold was never "scheduled" to the person who pressed Send; it
 * goes back to Drafts like any immediate send that failed, and stays here only
 * when that cannot be done either.
 *
 * The user is told everywhere they might be looking: the open app, the Log, and
 * a push notification for when no tab is open at all, which for a scheduled
 * send is the likely case.
 */
async function giveUp(uKey, user, rec, e, permanent) {
  const subject = rec.payload.subject || '(no subject)';
  const claim = rec.payload.draftClaim;
  // Marked first: whatever happens below, the message is still on disk.
  rec.state = 'failed';
  if (claim) rec.payload.draftClaim = { ...claim, token: null };
  writeRecord(uKey, rec);
  hooks.releaseDraft?.(claim);
  let inDrafts = false;
  if (rec.payload.undo && hooks.saveFailedDraft) {
    leaving.add(rec.id);
    try {
      const draft = await runAsUser(user, () => hooks.saveFailedDraft(rec.payload));
      inDrafts = true;
      if (rec.sendKey) await results.writeDone(uKey, rec.id, { state: 'failed', at: Date.now(), error: e.message, keptIn: 'drafts', draft });
      removeRecord(uKey, rec.id);
    } catch (e2) {
      sslog.error('Also failed to save the abandoned message as a draft:', e2.message);
    } finally { leaving.delete(rec.id); }
  }
  userLog.record(uKey, {
    level: 'error',
    category: 'send',
    message: `Scheduled message "${subject}" could not be sent`,
    detail: `${e.permanent ? '' : permanent ? 'Rejected by the mail server: ' : `Gave up after ${rec.attempts} attempts: `}${e.message}\n`
      + `To: ${allRecipients(rec.payload)}\n${inDrafts ? 'Saved back to Drafts.' : 'It is kept in Scheduled mail.'}`,
  });
  events.sendFailed(uKey, { subject: rec.payload.subject || '', error: e.message, scheduled: !inDrafts, sendKey: rec.sendKey });
  const lang = store.getSettingsFor(uKey).language || 'en';
  await push.sendPushToUser(uKey, {
    notice: inDrafts ? 'send-failed' : 'scheduled-failed',
    title: pushI18n.t(lang, 'Scheduled message failed'),
    body: `${rec.payload.subject || pushI18n.t(lang, '(no subject)')} — ${e.message}`,
    icon: '/icons/icon-192.png',
    tag: `hmelj-sched-fail-${rec.id}`,
    data: inDrafts ? {} : { kind: 'scheduled' },
  }).catch(() => {});
}

/**
 * Nobody can tell whether it went out: the process ended, or the line went dead,
 * after the message itself had left and before the mail server had confirmed it.
 * Kept for a person, never sent again by itself — see the comment in attemptSend.
 */
function unclear(uKey, user, rec, why) {
  rec.unresolved = true;
  rec.lastError = why;
  writeRecord(uKey, rec);
  draftFates.settle(rec.payload?.draftClaim, 'unsure', rec.lastAttemptAt);
  sslog.warn(`Scheduled message ${rec.id} was interrupted mid-send — needs a decision`);
  userLog.record(uKey, {
    level: 'warn',
    category: 'send',
    message: `"${rec.payload.subject || '(no subject)'}" may or may not have been sent`,
    detail: `${why}\nThere is no way to tell whether it went out. Open Scheduled to send it again or discard it.`,
  });
  events.sendFailed(uKey, { subject: rec.payload.subject || '', error: why, scheduled: true, sendKey: rec.sendKey });
  lookIntoSent(uKey, user, rec.id).catch((e) => sslog.warn('Looking into Sent:', e.message));
}

/** A copy in Sent settles it: that is filed only for a message that went out. */
async function lookIntoSent(uKey, user, id) {
  for (const wait of LOOK_AFTER_MS) {
    await new Promise((r) => { setTimeout(r, wait).unref(); });
    const rec = readRecord(uKey, id);
    if (!rec?.unresolved) return; // decided in the meantime
    const there = await runAsUser(user, () => isInSent(rec.payload)).catch(() => false);
    if (!there || !readRecord(uKey, id)?.unresolved) continue;
    const { acc, ownerUser } = runAsUser(user, () => resolveIdentityAndAccount(rec.payload));
    const sent = { accountId: acc.id, ownerKey: userKey(ownerUser.username) };
    writeRecord(uKey, { ...rec, state: 'sending', unresolved: false }); // nobody sends it again meanwhile
    await keepResult(uKey, rec, sent);
    return finish(uKey, user, rec, sent);
  }
}

/**
 * At boot: carries every record to where the process left it. See the top of
 * this file for what the marks mean.
 */
async function resolveInterrupted(claims) {
  const holding = new Set(); // the claims of drafts that are in the queue
  for (const { user, uKey } of queues()) {
    for (const kept of recalled.list(uKey)) {
      await settleRecall(uKey, kept).catch((e) => sslog.error(`Could not note that ${kept.id} was taken back:`, e.message));
    }
    for (const rec of allRecords(uKey)) {
      if (rec.payload?.draftClaim?.token) holding.add(rec.payload.draftClaim.token);
      try { await resolveOne(uKey, user, rec); }
      catch (e) { sslog.error(`Could not resolve what a restart interrupted (${rec.id}):`, e.stack || e.message); }
    }
  }
  for (const c of claims) {
    try { if (!holding.has(c.token)) await resolveClaim(c); }
    catch (e) { sslog.warn('Could not settle what became of a draft:', e.message); }
  }
}

/**
 * A draft counts as sent from the moment Send is pressed, a little before its
 * message is in the queue and until its record is gone. The process ended in
 * between: either it is out, or nothing is on its way and it is free again.
 */
async function resolveClaim(c) {
  for (const { uKey } of queues()) {
    const result = await results.read(uKey, c.sendId);
    if (result?.state === 'sent') return draftFates.settle(c, 'sent', result.at);
  }
  hooks.releaseDraft?.(c);
}

async function resolveOne(uKey, user, rec) {
  const result = await results.read(uKey, rec.id);
  if (result?.state === 'sent') {
    // Not waited for: the record goes at once, only marking the original takes long.
    finish(uKey, user, rec, result).catch((e) => sslog.warn('After sending:', e.message));
  } else if (result || rec.state === 'cancelled') {
    if (!result) await results.writeDone(uKey, rec.id, { state: 'cancelled', at: Date.now() });
    hooks.releaseDraft?.(rec.payload?.draftClaim);
    removeRecord(uKey, rec.id);
  } else if (rec.unresolved) {
    lookIntoSent(uKey, user, rec.id).catch(() => {});
  } else if (wasHanded(uKey, rec.id) || (rec.state === 'sending' && !rec.marks)) {
    // The marker counts for a 'pending' one too: after a power cut it can be on
    // disk while the state that was written before it is not.
    unclear(uKey, user, rec, 'Hmelj restarted while this message was being sent.');
  } else if (rec.state === 'sending') writeRecord(uKey, { ...rec, state: 'pending' });
}

/** Only these are the runner's: a failed or interrupted one waits for a person,
 *  one being sent is already in hand. */
function isWaiting(rec) { return !rec.unresolved && rec.state === 'pending'; }

/** Everybody's queue on its own: a mail server that does not answer holds up its
 *  own user's messages, not those of the others. */
async function tick() {
  if (!resolving) await Promise.all(queues().map(workThrough));
}

async function workThrough({ user, uKey }) {
  if (busy.has(uKey)) return;
  busy.add(uKey);
  try {
    const now = Date.now();
    for (const rec of allRecords(uKey)) {
      if (!isWaiting(rec)) continue;
      if (rec.sendAt > now) break; // sorted by sendAt — nothing later in this queue is due either
      // Re-read: this loop awaits, and a cancel may have landed in between.
      const fresh = readRecord(uKey, rec.id);
      if (!fresh || !isWaiting(fresh) || fresh.sendAt > Date.now()) continue;
      await attemptSend(uKey, user, fresh);
    }
  } catch (e) {
    sslog.error('Scheduled-send tick failed:', e.stack || e.message);
  } finally {
    busy.delete(uKey);
  }
}

/** When the next thing is due, clamped so a bad clock can't park the timer. */
function nextDelay() {
  let soonest = Infinity;
  try {
    for (const { uKey } of queues()) {
      if (busy.has(uKey)) continue; // planned anew when it is through
      for (const rec of allRecords(uKey)) {
        if (!isWaiting(rec)) continue;
        soonest = Math.min(soonest, rec.sendAt);
        break; // sorted
      }
    }
  } catch { /* fall through to the default tick */ }
  if (!Number.isFinite(soonest)) return TICK_MS;
  return Math.max(1000, Math.min(soonest - Date.now(), MAX_SLEEP_MS));
}

function loop() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const done = tick();
    if (!started) return;
    loop(); // for whoever is due next while one of the queues is still at it
    done.then(() => { if (started) loop(); });
  }, nextDelay());
  timer.unref?.();
}

/** Something was just queued — re-plan rather than wait out the current sleep. */
function wake() { if (started) loop(); }

export function start() {
  if (started) return;
  started = true;
  resolving = true; // the runner waits for it
  ready = resolveInterrupted(draftFates.unfinished()).finally(() => { resolving = false; if (started) loop(); });
  sslog.info('Scheduled sending started');
}

export function stop() {
  started = false;
  clearTimeout(timer);
}
