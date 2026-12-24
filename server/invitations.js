// Hmelj — calendar mails and the calendar they belong in.
//
// On an Exchange or Microsoft 365 account the mail server does all of this
// itself, and nothing here runs. Everywhere else (IMAP, JMAP) a meeting request
// is only a mail, and somebody has to keep the calendar in step with it:
//
//   answering     accepting files the meeting, declining takes it out again
//   an update     changes the meeting that is already there
//   a CANCEL      removes it, or one date of it
//   a REPLY       notes who is coming to a meeting of one's own
//
// ── What happens without being asked ────────────────────────────────────────
// Only the last three, only to a meeting that is ALREADY in the calendar, and
// only when the mail comes from the person who may say so: the organizer the
// STORED event names (not the one the mail names), or for a REPLY somebody on
// its guest list. A mail that fails its sender check, or lies in Spam or Trash,
// changes nothing. Anything short of that is offered on the card instead and
// waits for a click. A new invitation is never filed by itself: a calendar that
// strangers can write into is how calendar spam works.
//
// ── Doing it twice ──────────────────────────────────────────────────────────
// Every step compares versions (SEQUENCE, then DTSTAMP) with what is stored, so
// the same mail again — another folder, another account, a restart — is a
// no-op, and mails that arrive out of order cannot turn a meeting back.
//
// Nothing in here sends mail. The answer to the organizer is itip.js's.
import crypto from 'node:crypto';
import * as cache from './cache.js';
import * as accounts from './accounts.js';
import * as calendarStore from './calendarStore.js';
import * as calendars from './calendar/index.js';
import * as mailClient from './mailClient.js';
import * as events from './events.js';
import * as userLog from './userLog.js';
import { currentWindow } from './calendarSync.js';
import { currentDocument } from './calendarWrite.js';
import { store } from './store.js';
import { answerKey, invitedAs, ANSWERS } from './itip.js';
import { OwnAddresses, domainsOf } from './catchAll.js';
import { listUsers, runAsUser, userKey } from './session.js';
import { splitDoc, recKey, compareVersion, isCancelled, mergeRequest, answerIn, removeFrom, recordReply, dateToShow, withoutKeys, hasDate } from './itipApply.js';
import { log } from './log.js';

const ilog = log.scope('invitations');
const lower = (v) => String(v || '').trim().toLowerCase();

/* ---------------- who is who ---------------- */

function ownAddresses() {
  const identities = store.getIdentities();
  return new OwnAddresses([...identities, ...accounts.listAccounts()].map((x) => x.email), domainsOf(identities));
}

/** The domains agree when one is the other or lies beneath it — the relaxed
 *  alignment DMARC uses, near enough without a public-suffix list. */
function aligned(a, b) {
  const x = lower(a).split('@').at(-1), y = lower(b).split('@').at(-1);
  return !!x && !!y && (x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`));
}

/**
 * May the From address be believed enough to act on?
 *
 * Stricter than the badge in the reading pane (authResults.js#summarize): an
 * SPF pass for some OTHER domain reads as "pass" there, and says nothing about
 * the organizer. A server that reports no check at all is taken at its word —
 * there is nothing that failed, and otherwise nobody behind such a server would
 * ever get an update.
 */
export function senderProven(auth, from) {
  const { spf, dkim, dmarc, spfDomain, dkimDomain } = auth || {};
  if (dmarc === 'pass') return true;
  if (dmarc === 'fail') return false;
  if ((spf === 'pass' && aligned(spfDomain, from)) || (dkim === 'pass' && aligned(dkimDomain, from))) return true;
  return [spf, dkim].every((r) => !r || r === 'none' || r === 'neutral');
}

/** Mail in these folders has already been judged. */
export function isDiscarded(account, folder) {
  return ['\\Trash', '\\Junk'].includes(folder?.specialUse) || [account.trashFolder, account.junkFolder].filter(Boolean).includes(folder?.path);
}

/* ---------------- where it is, or would go ---------------- */

const canWrite = (source, calendar) => source.enabled !== false && calendar.enabled && calendar.readOnly === false
  // Microsoft and Exchange cannot be given an event under somebody else's UID,
  // and would mail everybody on it.
  && calendars.backendFor(source.kind).writable && !calendars.backendFor(source.kind).nativeWrite;

function locate(uKey, uid) {
  for (const row of cache.calendarEventsByUid(uKey, uid)) {
    const found = row.ical && calendarStore.resolveCalendarFor(uKey, row.calendar_id);
    if (found && canWrite(found.source, found.calendar)) return { ...found, row, ical: row.ical };
  }
  return null;
}

/** Where a newly accepted meeting goes: the calendar that belongs to the mail
 *  account, or the one a new event would go into. */
export function calendarFor(uKey, acc) {
  const all = calendarStore.rawSourcesFor(uKey)
    .flatMap((source) => (source.calendars || []).filter((c) => canWrite(source, c)).map((calendar) => ({ source, calendar })));
  return all.find((x) => x.source.accountId === acc.id)
    || all.find((x) => x.source.username && lower(x.source.username) === lower(acc.email))
    || all[0] || null;
}

/* ---------------- what a mail means for what is there ---------------- */

const digest = (...parts) => crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 24);
const seenKey = (uid, key, who = '') => digest(uid, key, lower(who));

/** Names one calendar mail by what it says, so its copy in another folder is
 *  the same one. */
function mailKey(inv) {
  const { blocks } = splitDoc(inv.ical);
  return digest(inv.method, inv.uid, ...blocks.map(({ ev }) => [recKey(ev), ev.sequence, ev.dtstamp].join()),
    ...(inv.method === 'REPLY' ? inv.attendees.map((a) => `${lower(a.address)}=${a.status}`) : []));
}

/** The newest version known of one component: what was last applied from a
 *  mail, or what the calendar says when somebody else has moved on since. The
 *  first is needed because Google stamps DTSTAMP anew on every download. */
function knownVersion(seen, uid, ev, key) {
  const s = seen[seenKey(uid, key)];
  return s && (!ev || s.sequence >= (ev.sequence || 0)) ? s : ev || null;
}

/**
 * What `msg` would do. Answers `{ kind, found, keys, ical, blocked }`:
 *
 *   kind     'update' | 'cancel' | 'reply', or null when there is nothing (left) to do
 *   found    the stored meeting, or null
 *   state    for a null kind: 'same' | 'older' | 'new' | 'cancelled'
 *   blocked  why it may not happen by itself: 'sender' | 'organizer' | 'auth'
 */
function assess(uKey, msg, found) {
  const inv = msg.invitation;
  const doc = splitDoc(inv.ical);
  const { seen } = store.getInvitationLog();
  const blocks = doc.blocks.filter((b) => b.ev.uid === inv.uid);
  const from = msg.from?.length === 1 ? lower(msg.from[0].address) : '';
  if (!found) {
    const off = inv.method === 'REQUEST' && blocks.some(({ ev }) => ['', recKey(ev)].some((key) => {
      const s = seen[seenKey(inv.uid, key)];
      return s?.cancelled && compareVersion(ev, s) <= 0;
    }));
    return { kind: null, found, state: off ? 'cancelled' : 'new' };
  }

  const stored = splitDoc(found.ical).blocks;
  const master = stored.find((b) => !b.ev.recurrenceId);
  const storedFor = (key) => stored.find((b) => recKey(b.ev) === key)?.ev;
  const organizer = lower((master || stored[0])?.ev.organizer?.address);
  // A meeting of one's own, unless it is one that came here by invitation: a
  // family shares mailboxes, and then the organizer can be "me" as well.
  const mine = ownAddresses().has(organizer) && !/^ORGANIZER[^:]*;SCHEDULE-AGENT=CLIENT/im.test(found.ical.replace(/\r?\n[ \t]/g, ''));
  const nothing = (state) => ({ kind: null, found, state, mine });

  if (inv.method === 'REPLY') {
    const who = lower(inv.attendees[0]?.address);
    if (!mine || !who || inv.attendees.length !== 1) return nothing('same');
    if (!recordReply(found.ical, inv.ical, { from: who })) return nothing('same');
    const fresh = blocks.every(({ ev }) => {
      const last = seen[seenKey(inv.uid, recKey(ev), who)];
      return (!last || compareVersion(ev, last) > 0) && (ev.sequence || 0) >= (storedFor(recKey(ev)) || master?.ev || ev).sequence;
    });
    if (!fresh) return nothing(seen[seenKey(inv.uid, recKey(blocks[0].ev), who)] ? 'same' : 'older');
    return { kind: 'reply', found, who, mine, blocked: from !== who ? 'sender' : senderProven(msg.headers?.auth, from) ? null : 'auth' };
  }
  if (mine || !['REQUEST', 'CANCEL'].includes(inv.method)) return nothing('same');

  // Component by component: a series and its changed dates have versions of
  // their own, and one mail can carry several.
  const verdicts = blocks.map(({ ev }) => {
    const key = recKey(ev);
    const off = isCancelled(doc, ev);
    const there = storedFor(key);
    const known = knownVersion(seen, inv.uid, there, key);
    let age = known ? compareVersion(ev, known) : 1;
    // A date nobody changed before: older than the whole series means it was
    // overtaken by it.
    if (!known && master && (ev.sequence || 0) < master.ev.sequence && compareVersion({ dtstamp: ev.dtstamp }, { dtstamp: knownVersion(seen, inv.uid, master.ev, '').dtstamp }) < 0) age = -1;
    // Several calendars call a meeting off under the number it already had.
    if (off && age === 0 && !seen[seenKey(inv.uid, key)]?.cancelled) age = 1;
    // Not the meeting that is here: another date of the same series, say.
    if (!there && !master) age = off ? 0 : null;
    // Or one that was declined and is gone from the series: that is a question
    // again, not an update.
    if (!there && key && !off && !hasDate(found.ical, key) && master?.ev.exdates.some((d) => recKey({ recurrenceId: d }) === key)
      && !seen[seenKey(inv.uid, key)]?.cancelled && age > 0) age = null;
    return { key, off, age };
  });
  const fresh = verdicts.filter((v) => v.age > 0);
  if (!fresh.length) return nothing(verdicts.some((v) => v.age === null) ? 'new' : verdicts.some((v) => v.age < 0) ? 'older' : 'same');

  let blocked = null;
  if (!organizer || lower(inv.organizer?.address) !== organizer) blocked = 'organizer';
  else if (from !== organizer) blocked = 'sender';
  else if (!senderProven(msg.headers?.auth, from)) blocked = 'auth';
  return {
    kind: fresh.every((v) => v.off) ? 'cancel' : 'update', found, mine, blocked,
    keys: fresh.filter((v) => v.off).map((v) => v.key),
    ical: withoutKeys(inv.ical, verdicts.filter((v) => !(v.age > 0)).map((v) => v.key)),
  };
}

/* ---------------- writing ---------------- */

const queues = new Map(); // one person's calendar, one change at a time
function serial(uKey, fn) {
  const next = (queues.get(uKey) || Promise.resolve()).then(fn, fn);
  const settled = next.catch(() => {});
  queues.set(uKey, settled);
  settled.then(() => { if (queues.get(uKey) === settled) queues.delete(uKey); });
  return next;
}

async function refresh(uKey, { source, calendar }) {
  try { await calendars.refreshCalendarFor(uKey, source.id, calendar.id, { window: currentWindow() }); }
  catch (e) { ilog.debug(`Post-write refresh failed: ${e.message}`); } // the write stands; the next poll shows it
  events.broadcastSettings(uKey);
}

/** Runs `fn` with the meeting as its server has it right now — and once more
 *  when somebody else changed it in between, or it turns out to exist. */
async function withMeeting(uKey, uid, fn) {
  for (let again = false; ; again = true) {
    const found = locate(uKey, uid);
    if (found) {
      found.ical = await calendars.withSource(uKey, found.source, (ctx) =>
        currentDocument({ ...ctx, uKey }, calendars.backendFor(found.source.kind), found.calendar, found.row));
    }
    try { return await fn(found); } catch (e) {
      if (e.status !== 412 || again) throw e;
      const at = found || e.at;
      if (at) await refresh(uKey, at);
    }
  }
}

/** Stores `ical` as the meeting, or deletes it when there is none left. */
async function put(uKey, found, uid, ical) {
  const { source, calendar, row } = found;
  const backend = calendars.backendFor(source.kind);
  const run = (fn) => calendars.withSource(uKey, source, (ctx) => fn({ ...ctx, uKey }));
  const at = row && { url: row.url || row.href, uid, etag: row.etag };
  if (!row) {
    try { await run((ctx) => backend.createEvent(ctx, calendar, { uid, ical })); }
    catch (e) { throw Object.assign(e, { at: found }); }
  } else if (ical) await run((ctx) => backend.updateEvent(ctx, calendar, at, ical));
  else {
    await run((ctx) => backend.deleteEvent(ctx, calendar, at));
    cache.deleteCalendarHref(uKey, source.id, calendar.id, row.href);
    calendarStore.forgetEventColorFor(uKey, calendar.id, uid);
  }
  await refresh(uKey, found);
}

/** Remembers what this mail did, for its card, and the versions it brought. */
function note(inv, did, { cancelled = false, who = '', ...more } = {}) {
  const book = store.getInvitationLog();
  const add = (o, k, v) => { delete o[k]; o[k] = v; };
  add(book.done, mailKey(inv), { did, at: Date.now(), ...more });
  for (const { ev } of splitDoc(inv.ical).blocks) {
    const k = seenKey(inv.uid, recKey(ev), who);
    const version = { sequence: ev.sequence || 0, dtstamp: ev.dtstamp, ...(cancelled || ev.status === 'CANCELLED' ? { cancelled: true } : {}) };
    if (!book.seen[k] || compareVersion(version, book.seen[k]) > 0 || version.cancelled) add(book.seen, k, version);
  }
  store.saveInvitationLog(book);
  return did;
}

const guestsStayOut = (source) => !!calendars.backendFor(source.kind).sendsInvitationsItself;

/** Carries out what assess() found, or answers null when there is nothing. */
function carryOut(uKey, msg, { byItself }) {
  const inv = msg.invitation;
  return withMeeting(uKey, inv.uid, async (found) => {
    const plan = assess(uKey, msg, found);
    if (!plan.kind || (byItself && plan.blocked)) return null;
    if (plan.kind === 'reply') {
      await put(uKey, found, inv.uid, recordReply(found.ical, inv.ical, { from: plan.who }).ical);
      return note(inv, 'replied', { who: plan.who });
    }
    if (plan.kind === 'cancel') {
      await put(uKey, found, inv.uid, removeFrom(found.ical, plan.keys));
      return note(inv, 'removed', { cancelled: true });
    }
    const { ical, timeChanged } = mergeRequest(found.ical, plan.ical, { isOwn: (a) => ownAddresses().has(a), onlyOwn: guestsStayOut(found.source) });
    await put(uKey, found, inv.uid, ical);
    return note(inv, 'updated', { timeChanged });
  });
}

/* ---------------- mail coming in ---------------- */

const RETRY_MS = [60e3, 10 * 60e3, 60 * 60e3];

async function takeInOne(uKey, account, msg, attempt = 0) {
  const what = msg.invitation.summary || msg.subject || '';
  const about = { category: 'calendar', accountId: account.id, accountLabel: account.label };
  try {
    const did = await serial(uKey, () => carryOut(uKey, msg, { byItself: true }));
    if (!did) return;
    ilog.info(`${did} from a mail in ${account.label}`);
    userLog.record(uKey, { ...about, level: 'info', detail: msg.from?.[0]?.address || null,
      message: `${{ updated: 'Event updated from a mail', removed: 'Cancelled event removed', replied: 'Answer to an invitation noted' }[did]}: ${what}` });
  } catch (e) {
    ilog.warn(`Could not apply a calendar mail (attempt ${attempt + 1}): ${e.message}`);
    // The calendar server may simply be away. The card offers the change too.
    if (attempt < RETRY_MS.length) setTimeout(() => takeInOne(uKey, account, msg, attempt + 1), RETRY_MS[attempt]).unref?.();
    else userLog.record(uKey, { ...about, level: 'warn', message: `A calendar mail could not be applied: ${what}`, detail: e.message });
  }
}

/** The calendar mails among newly arrived ones, out of the content cache. */
export function pick(ownerKey, account, folder, messages) {
  if (isDiscarded(account, folder) || mailClient.canRespondToMeeting()) return [];
  return messages.map((m) => ({ uid: m.uid, msg: cache.getMessageContent(ownerKey, account.id, folder.path, m.uid) }))
    .filter(({ msg }) => msg?.invitation?.ical && msg.invitation.uid);
}

/**
 * Applies them, from server/sync.js. Returns at once: a slow calendar server
 * must not hold up the mail. Everybody who can see the mailbox has a calendar
 * of their own, and each is looked after separately.
 */
export function takeIn(ownerKey, account, mails) {
  const users = listUsers().filter((u) => !u.disabled);
  for (const uKey of accounts.accessorKeysFor(ownerKey, account.id)) {
    const user = users.find((u) => userKey(u.username) === uKey);
    if (user) runAsUser(user, () => { for (const { msg } of mails) takeInOne(uKey, account, msg); });
  }
}

/* ---------------- answering, and the card ---------------- */

/**
 * Puts the reader's answer into the calendar. Answers `{ did }`: 'added',
 * 'removed', 'none' (declined, was not there), 'cancelled' (called off since),
 * 'nowhere' (no calendar to write to) or 'conflict' (another organizer's event
 * under the same identifier, which is left alone).
 */
export function fileAnswer(uKey, acc, msg, action) {
  const inv = msg.invitation;
  const { me } = invitedAs(store.getIdentities().filter((i) => i.accountId === acc.id), acc, inv.attendees);
  const { partstat } = ANSWERS[action];
  const isOwn = (a) => ownAddresses().has(a) || lower(a) === lower(me);
  const keys = splitDoc(inv.ical).blocks.map((b) => recKey(b.ev));
  const whole = keys.includes('');

  return serial(uKey, () => withMeeting(uKey, inv.uid, async (found) => {
    const plan = assess(uKey, msg, found);
    const organizers = found && splitDoc(found.ical).blocks.map((b) => lower(b.ev.organizer?.address));
    if (found && !organizers.includes(lower(inv.organizer?.address))) return { did: 'conflict' };
    if (action === 'decline') {
      if (!found) return { did: note(inv, 'none') };
      if (!plan.mine) await put(uKey, found, inv.uid, whole ? null : removeFrom(found.ical, keys));
      else await put(uKey, found, inv.uid, answerIn(found.ical, { me, partstat }));
      return { did: note(inv, plan.mine ? 'added' : 'removed') };
    }
    if (plan.state === 'cancelled') return { did: 'cancelled' };
    const at = found || calendarFor(uKey, acc);
    if (!at) return { did: note(inv, 'nowhere') };
    let ical = found?.ical;
    if (!found || plan.kind === 'update' || plan.state === 'new') ical = mergeRequest(ical || null, plan.ical || inv.ical, { isOwn, onlyOwn: guestsStayOut(at.source) }).ical;
    if (!ical) return { did: 'cancelled' };
    for (const key of whole ? [''] : keys) ical = answerIn(ical, { me, partstat, key });
    await put(uKey, at, inv.uid, ical);
    return { did: note(inv, 'added') };
  }));
}

/** The card's button: what did not happen by itself, now that somebody said so. */
export function applyMail(uKey, acc, msg) {
  const answered = store.getInvitationAnswers()[answerKey(msg.invitation)];
  if (!locate(uKey, msg.invitation.uid) && ['accept', 'tentative'].includes(answered?.action)) return fileAnswer(uKey, acc, msg, answered.action);
  return serial(uKey, () => carryOut(uKey, msg, { byItself: false })).then((did) => ({ did: did || 'none' }));
}

/**
 * What the card says about the calendar: `did` (what this mail did), `can`
 * (what the button would do, with `why` it did not happen by itself), and the
 * way to the event when it is there.
 */
export function statusFor(uKey, acc, msg, answered) {
  const inv = msg.invitation;
  if (!inv?.ical || !inv.uid || mailClient.canRespondToMeeting()) return null;
  const found = locate(uKey, inv.uid);
  const plan = assess(uKey, msg, found);
  const done = store.getInvitationLog().done[mailKey(inv)] || null;
  const out = { did: done?.did || null, at: done?.at || null, timeChanged: !!done?.timeChanged, can: plan.kind, why: plan.kind ? plan.blocked : null, state: plan.state || null };
  if (found) {
    const stored = splitDoc(found.ical).blocks;
    const key = recKey(splitDoc(inv.ical).blocks[0].ev);
    const ev = (stored.find((b) => recKey(b.ev) === key) || stored[0]).ev;
    const own = ownAddresses();
    if (hasDate(found.ical, key)) out.event = { calendarId: found.calendar.id, calendar: found.calendar.displayName, uid: inv.uid, start: dateToShow(found.ical, key) };
    out.mine = plan.mine ? null : ev.attendees.find((a) => own.has(a.address))?.status || null;
  } else if (inv.method === 'REQUEST' && ['accept', 'tentative'].includes(answered?.action) && plan.state !== 'cancelled') {
    if (calendarFor(uKey, acc)) out.can = 'add'; else out.did = 'nowhere';
  }
  return out;
}
