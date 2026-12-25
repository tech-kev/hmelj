// Hmelj — creating, changing and deleting calendar events.
//
// The interesting part is not the writing. It is that "change this meeting" has
// three different answers when the meeting repeats, and a calendar that does not
// ask which one you meant will eventually do the wrong one.
//
// ── The three scopes ────────────────────────────────────────────────────────
//
//   'one'       Just this occurrence. Written as an EXCEPTION: a second VEVENT
//               sharing the series' UID and carrying a RECURRENCE-ID naming the
//               occurrence it replaces. The master is untouched, so next week is
//               still next week.
//
//   'future'    This one and everything after it. Written as a SPLIT: the
//               original master gains an UNTIL ending it just before this
//               occurrence, and a SECOND master with a NEW UID carries the
//               changed series onward. Two series, because there is no way to
//               say "the rule changes halfway" in one.
//
//   'all'       The whole series. The master itself is edited.
//
// A one-off event has no scope; the prompt is never shown for one.
//
// ── Why 'future' mints a new UID ────────────────────────────────────────────
// Because the two halves are now genuinely different series and a client that
// saw them share a UID would treat the second as an exception to the first — one
// occurrence, not a run of them. Every other calendar client does the same, and
// it is why moving a weekly meeting "from here on" leaves the old one visibly
// ending rather than disappearing.
//
// ── The double-invite guard ─────────────────────────────────────────────────
// Graph, EWS and Google all mail invitations themselves when an event with
// attendees is saved. CalDAV servers and Hmelj's own local calendars do not. So
// whether Hmelj sends its own iTIP mail is decided by the BACKEND, once, here —
// not by each call site remembering. Sending both means every attendee is
// invited twice, from two addresses, and the second one usually cancels the
// first in their client.
import crypto from 'node:crypto';
import * as store from './calendarStore.js';
import * as cache from './cache.js';
import * as calendarEvents from './calendarEvents.js';
import * as itip from './itip.js';
import {
  parseCalendar, serializeCalendar, serializeEvent, patchEvent, alarmLines, withTimezones,
  dateLine, icalUtc, icalDate, instantToWall, wallToInstant, ianaZone,
} from './icalendar.js';
import { escapeText, foldLine } from './contentLine.js';
import { parseRRule, expand, untilInstant, sameRule } from './rrule.js';
import { log } from './log.js';

const clog = log.scope('calendar-write');

export const SCOPES = ['one', 'future', 'all'];

/* ---------------- resolving what is being written to ---------------- */

/**
 * The source, calendar and backend for one calendar id, with the write refused
 * up front when it cannot succeed.
 *
 * Refusing here rather than letting the backend throw means the message names
 * the actual reason — a read-only provider, a collection the server marked
 * read-only, a source switched off — instead of whatever the protocol layer
 * happened to say.
 */
export function resolveWritable(uKey, calendarId, backendFor) {
  const found = store.resolveCalendarFor(uKey, store.assertId(calendarId));
  if (!found) throw Object.assign(new Error('No such calendar'), { status: 404 });
  const { source, calendar } = found;
  const backend = backendFor(source.kind);
  if (!backend.writable) {
    // The backend's own refusal explains WHY for its own protocol, which is
    // more useful than anything this layer could say.
    backend.createEvent();
  }
  if (calendar.readOnly) {
    throw Object.assign(
      new Error(`${calendar.displayName} is read-only on the server — Hmelj cannot change it.`),
      { status: 400 },
    );
  }
  if (source.enabled === false) {
    throw Object.assign(new Error(`${source.label} is switched off.`), { status: 400 });
  }
  return { source, calendar, backend };
}

/* ---------------- turning a form into iCalendar ---------------- */

/** The shape the API takes from a client, normalised. Times arrive as epoch
 *  milliseconds because that is the one representation that cannot be
 *  misunderstood; the zone is separate and says how to WRITE them. */
export function normalizeInput(input, { existing = null } = {}) {
  const allDay = input.allDay !== undefined ? !!input.allDay : !!existing?.allDay;
  const start = Number(input.start ?? existing?.start);
  if (!Number.isFinite(start)) throw Object.assign(new Error('An event needs a start time'), { status: 400 });
  let end = Number(input.end ?? existing?.end);
  if (!Number.isFinite(end) || end < start) end = start + (allDay ? 86400000 : 3600000);

  // `undefined` means NOT MENTIONED and is what keeps an edit non-destructive:
  // patchFor omits those properties entirely, so the stored line survives. An
  // explicit empty string or null is different and DOES clear the property —
  // which is what "remove the location" has to mean.
  //
  // Collapsing the two (`?? existing?.x ?? ''`) is what made changing a
  // repeating event's title silently delete its RRULE: the title edit sent no
  // rrule, the fallback turned that into null, and null removes.
  const text = (a, b) => (a !== undefined ? String(a).trim() : (b !== undefined ? String(b).trim() : undefined));
  return {
    summary: text(input.summary, existing?.summary),
    location: text(input.location, existing?.location),
    description: text(input.description, existing?.description),
    start,
    end,
    allDay,
    // An all-day event has no zone by definition — see server/calendarEvents.js.
    zone: allDay ? null : (input.zone || existing?.zone || null),
    // Whose wall clock the change was made on — an all-day event has no zone,
    // but turning a timed series into one still needs to know which day it was.
    clock: input.zone || existing?.zone || null,
    rrule: input.rrule !== undefined ? (input.rrule || null) : existing?.rrule,
    attendees: Array.isArray(input.attendees)
      ? input.attendees
        .map((a) => (typeof a === 'string' ? { address: a } : a))
        .filter((a) => String(a?.address || '').includes('@'))
        // The form sends bare addresses. Who somebody is and what they already
        // answered is on the stored event, and a save must not forget it.
        .map((a) => {
          const address = String(a.address).trim();
          const was = existing?.attendees?.find((x) => x.address.toLowerCase() === address.toLowerCase());
          return { name: String(a.name || was?.name || '').trim(), address, status: a.status || was?.status || 'NEEDS-ACTION', optional: a.optional === undefined ? !!was?.optional : !!a.optional };
        })
      : existing?.attendees,
    alarms: Array.isArray(input.reminders)
      ? input.reminders.filter((m) => Number.isFinite(Number(m))).map((m) => ({ minutesBefore: Number(m), related: 'START' }))
      : existing?.alarms,
    transparent: input.transparent !== undefined ? !!input.transparent : existing?.transparent,
    categories: Array.isArray(input.categories) ? input.categories.map(String) : existing?.categories,
  };
}

/**
 * A colour that is safe to store and to interpolate into a `style` attribute in
 * the browser.
 *
 * Still here rather than in calendarStore.js because it guards BOTH ends: the
 * colours Hmelj stores itself (calendarStore.js's per-event colours) and the
 * COLOR property read back out of somebody ELSE's iCalendar, which is the more
 * dangerous of the two — that one is written by a server Hmelj does not
 * control.
 *
 * Deliberately strict rather than clever: `#rgb`/`#rrggbb`, or a bare CSS
 * colour NAME (which is what RFC 7986 actually specifies, and what another
 * client may well have written). Anything else becomes null — cleared — rather
 * than being passed through, because this value ends up inside a style
 * attribute in the browser and `red;background:url(...)` is not a colour.
 *
 * @returns {string|null} null both for "cleared" and for "not a colour", which
 *   are the same outcome: the event falls back to its calendar's colour.
 */
export function normalizeEventColor(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (/^#[0-9a-f]{3}$|^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
  if (/^[a-z]{3,24}$/i.test(v)) return v.toLowerCase();
  return null;
}

/** The property lines an edit replaces. Everything not listed here is left
 *  exactly as the other client wrote it — see icalendar.js#patchEvent. */
function patchFor(ev, { organizer = null, foreign = false } = {}) {
  const zone = ev.allDay ? null : ev.zone;
  const patch = {
    ...(ev.start === undefined ? {} : {
      DTSTART: dateLine('DTSTART', ev.start, { allDay: ev.allDay, zone }),
      DTEND: dateLine('DTEND', ev.end, { allDay: ev.allDay, zone }),
      // DURATION and DTEND are alternatives; leaving a stale DURATION beside a new
      // DTEND is how an edited event ends up the wrong length in half the clients
      // that read it.
      DURATION: null,
    }),
    'LAST-MODIFIED': `LAST-MODIFIED:${icalUtc(Date.now())}`,
    // In somebody else's meeting this is their version, not ours: the next
    // update from them is compared with it (server/invitations.js).
    ...(foreign ? {} : { DTSTAMP: `DTSTAMP:${icalUtc(Date.now())}` }),
  };
  // Only what the caller actually mentioned — see normalizeInput. A property
  // left out of the patch keeps whatever the other client wrote; one set to
  // null is deliberately removed.
  const maybe = (name, value, line) => { if (value !== undefined) patch[name] = value ? line() : null; };
  maybe('SUMMARY', ev.summary, () => `SUMMARY:${escapeText(ev.summary)}`);
  maybe('LOCATION', ev.location, () => `LOCATION:${escapeText(ev.location)}`);
  maybe('DESCRIPTION', ev.description, () => `DESCRIPTION:${escapeText(ev.description)}`);
  maybe('RRULE', ev.rrule, () => `RRULE:${ev.rrule}`);
  maybe('TRANSP', ev.transparent, () => 'TRANSP:TRANSPARENT');
  if (ev.attendees) {
    patch.ATTENDEE = ev.attendees.map((a) =>
      `ATTENDEE${a.name ? `;CN=${a.name.replace(/[";:]/g, ' ')}` : ''}`
      + `;ROLE=${a.optional ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT'}`
      + `;PARTSTAT=${a.status || 'NEEDS-ACTION'};RSVP=TRUE:mailto:${a.address}`);
    if (!patch.ATTENDEE.length) patch.ATTENDEE = null;
  }
  if (ev.alarms) patch.VALARM = ev.alarms.flatMap((al) => alarmLines(al, ev.summary));
  if (organizer?.address) {
    patch.ORGANIZER = `ORGANIZER${organizer.name ? `;CN=${organizer.name.replace(/[";:]/g, ' ')}` : ''}:mailto:${organizer.address}`;
  }
  return patch;
}

/** SEQUENCE must go up whenever an event with attendees changes — it is how
 *  their clients know the update is newer than the invitation they already
 *  have, and an unchanged SEQUENCE is silently ignored by several of them. */
function bumpSequence(text) {
  const current = parseCalendar(text)?.events?.[0]?.sequence || 0;
  return patchEvent(text, { SEQUENCE: `SEQUENCE:${current + 1}` });
}

/* ---------------- the three scopes ---------------- */

const DAY = 86400000;
const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const { refInstant, startWall, durationOf } = calendarEvents._internals;

/** The zone a series is edited in: its OWN, when it names a real one — a
 *  meeting kept in New York time must not start following Berlin's daylight
 *  saving because somebody in Berlin corrected its title. Otherwise the one the
 *  change was made in. */
function seriesZone(master, fallback) {
  const own = master.allDay || master.start?.floating ? null : ianaZone(master.start?.zone);
  return (own && own !== 'UTC' ? own : fallback) || 'UTC';
}

/** A wall clock as one number, so moving an event is plain addition: "a day
 *  later and two hours earlier" is the same sum either side of a DST change. */
const wallMs = (ms, allDay, zone) => {
  const w = instantToWall(ms, allDay ? 'UTC' : zone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
};
const fromWallMs = (wall, allDay, zone) => (allDay
  ? Math.floor(wall / DAY) * DAY
  : wallToInstant(instantToWall(wall, 'UTC'), zone));

/** RRULE without the parts named, everything else exactly as it was written. */
const ruleWithout = (rrule, names) => String(rrule).split(';').filter((p) => !names.includes(p.split('=')[0].toUpperCase()));

/** An UNTIL is typed like DTSTART (RFC 5545): a DATE for an all-day series, a
 *  UTC instant for a timed one. */
const untilText = (ms, allDay) => `UNTIL=${allDay ? icalDate(ms, 'UTC') : icalUtc(ms)}`;

/** What the edit actually changed, with everything it merely repeated left out.
 *  The form sends every field back, and "all events" opened from ONE edited
 *  occurrence must not write that occurrence's own title over the series. */
function changedOnly(next, shown, moved) {
  const out = { ...next, start: undefined, end: undefined, rrule: undefined };
  const text = (v) => String(v ?? '').trim();
  for (const k of ['summary', 'location', 'description']) {
    if (shown[k] !== undefined && text(next[k]) === text(shown[k])) out[k] = undefined;
  }
  const people = (l) => (l || []).map((a) => `${a.address.toLowerCase()}|${a.name}|${!!a.optional}`).sort().join();
  if (!moved && shown.attendees && people(next.attendees) === people(shown.attendees)) out.attendees = undefined;
  const alarms = (l) => (l || []).map((a) => `${a.minutesBefore}|${a.related || 'START'}|${a.absolute?.iso || ''}`).sort().join();
  if (shown.alarms && alarms(next.alarms) === alarms(shown.alarms)) out.alarms = undefined;
  return out;
}

/**
 * One document — an event, or a series with its exceptions — with an edit
 * applied to all of it.
 *
 * The times that arrive are those of the occurrence somebody had OPEN, which is
 * rarely the first one. They are applied as a DIFFERENCE: the series moves by as
 * much as that occurrence did, and so does everything addressed by an
 * occurrence's time (EXDATE, RECURRENCE-ID, UNTIL). Writing them as DTSTART, as
 * this once did, cut off everything before the occurrence that was open.
 */
function editWhole(ical, { occurrenceStart, next, shown, organizer, foreign = false }) {
  const master = parseCalendar(ical).events.find((e) => !e.recurrenceId);
  const moved = next.start !== shown.start || next.end !== shown.end || next.allDay !== !!shown.allDay;
  const change = changedOnly(next, shown, moved);
  const zone = seriesZone(master, next.clock || next.zone);
  const patch = (ev, extra) => ({ ...patchFor({ ...change, zone, ...ev }, { organizer, foreign }), ...extra });
  const at = (d) => refInstant(d, zone);

  const dropsRule = !!master.rrule && next.rrule === null;
  if (!master.rrule || dropsRule) {
    // One event from here on: the occurrence that was open, and nothing beside it.
    const times = moved || dropsRule ? { start: next.start, end: next.end } : {};
    return patchEvent(ical, (e) => (e.recurrenceId ? null : patch({ ...times, rrule: dropsRule ? null : (next.rrule || undefined) },
      dropsRule ? { EXDATE: null, RDATE: null } : {})));
  }

  const keepsRule = next.rrule === undefined || sameRule(next.rrule, master.rrule);
  const from = wallMs(occurrenceStart, master.allDay, zone);
  const to = moved ? wallMs(next.start, next.allDay, zone) : from;
  const days = Math.floor(to / DAY) - Math.floor(from / DAY);
  const rule = parseRRule(master.rrule);
  // "Mondays and Wednesdays", and the Wednesday goes to Thursday: only the
  // Wednesdays move. The other days take the new time and stay where they are.
  const byday = rule.freq === 'WEEKLY' && rule.byday?.length ? rule.byday.map((d) => d.day) : null;
  const dow = (wall) => new Date(wall).getUTCDay();
  const shift = (ms) => {
    if (!moved) return ms;
    const wall = wallMs(ms, master.allDay, zone);
    const stays = byday && byday.length > 1 && dow(wall) !== dow(from);
    return fromWallMs(wall + (to - from) - (stays ? days * DAY : 0), next.allDay, zone);
  };

  let rrule = next.rrule;
  if (keepsRule) {
    rrule = undefined;
    const parts = ruleWithout(master.rrule, moved && rule.until ? ['UNTIL'] : []);
    if (byday && days % 7) {
      const codes = byday.map((d) => (d === dow(from) ? dow(to) : d));
      parts[parts.findIndex((p) => /^BYDAY=/i.test(p))] = `BYDAY=${[...new Set(codes)].map((d) => DAY_CODES[d]).join(',')}`;
    }
    if (moved && rule.until) parts.push(untilText(shift(untilInstant(rule.until, master.allDay ? 'UTC' : zone)), next.allDay));
    if (moved) rrule = parts.join(';');
  }

  const length = next.end - next.start;
  const dates = (list, name) => (moved && list.length
    ? { [name]: list.map((d) => dateLine(name, shift(at(d)), { allDay: next.allDay, zone })) } : {});
  return patchEvent(ical, (e) => {
    if (!e.recurrenceId) {
      const start = shift(at(master.start));
      return patch({ ...(moved ? { start, end: start + length } : {}), rrule },
        { ...dates(master.exdates, 'EXDATE'), ...dates(master.rdates, 'RDATE') });
    }
    // Under a different rule there is no telling which occurrence it replaced.
    if (!keepsRule) return null;
    const id = at(e.recurrenceId);
    const own = at(e.start) !== id; // moved by itself earlier: it stays where it was put
    const start = shift(id);
    return patch(moved && !own ? { start, end: start + length } : { allDay: e.allDay },
      moved ? { 'RECURRENCE-ID': dateLine('RECURRENCE-ID', start, { allDay: next.allDay, zone }) } : {});
  });
}

/** The series ended just before `occurrenceStart`, without the exceptions and
 *  deleted dates that came after it. A COUNT goes: it would contradict UNTIL. */
function headOf(ical, master, occurrenceStart, zone) {
  const keep = (list, name) => (list.some((d) => refInstant(d, zone) >= occurrenceStart)
    ? { [name]: list.filter((d) => refInstant(d, zone) < occurrenceStart)
      .map((d) => dateLine(name, refInstant(d, zone), { allDay: master.allDay, zone })) } : {});
  const rrule = [...ruleWithout(master.rrule, ['UNTIL', 'COUNT']), untilText(occurrenceStart - 1000, master.allDay)].join(';');
  return patchEvent(ical, (e) => {
    if (e.recurrenceId) return refInstant(e.recurrenceId, zone) < occurrenceStart ? {} : null;
    return { RRULE: `RRULE:${rrule}`, ...keep(master.exdates, 'EXDATE'), ...keep(master.rdates, 'RDATE') };
  });
}

/** The other half: the same series from `occurrenceStart` on, under a new uid.
 *  What is left of a COUNT is counted, or five meetings split after the second
 *  would become seven. */
function tailOf(ical, master, occurrenceStart, zone, uid) {
  const count = parseRRule(master.rrule).count;
  const before = count ? expand({ start: startWall(master, zone), zone: master.allDay ? 'UTC' : zone, rrule: master.rrule },
    { from: -8.64e15, to: occurrenceStart, max: count }).length : 0;
  const rrule = [...ruleWithout(master.rrule, ['COUNT']), ...(count ? [`COUNT=${Math.max(1, count - before)}`] : [])].join(';');
  const later = (list, name) => (list.length
    ? { [name]: list.filter((d) => refInstant(d, zone) >= occurrenceStart)
      .map((d) => dateLine(name, refInstant(d, zone), { allDay: master.allDay, zone })) } : {});
  const line = { allDay: master.allDay, zone };
  return patchEvent(ical, (e) => {
    const own = { UID: `UID:${uid}`, SEQUENCE: 'SEQUENCE:0' };
    if (e.recurrenceId) return refInstant(e.recurrenceId, zone) >= occurrenceStart ? own : null;
    return {
      ...own, DURATION: null, RRULE: `RRULE:${rrule}`,
      DTSTART: dateLine('DTSTART', occurrenceStart, line), DTEND: dateLine('DTEND', occurrenceStart + durationOf(master), line),
      ...later(master.exdates, 'EXDATE'), ...later(master.rdates, 'RDATE'),
    };
  });
}

/** The document reduced to one component, for a mail about just that one. */
const onlyOccurrence = (ical, occurrenceStart, zone) =>
  patchEvent(ical, (e) => (e.recurrenceId && refInstant(e.recurrenceId, zone) === occurrenceStart ? {} : null));

function readMaster(original) {
  const parsed = parseCalendar(original);
  const master = parsed?.events?.find((e) => !e.recurrenceId) || parsed?.events?.[0];
  if (!master?.start) throw Object.assign(new Error('That event could not be read back'), { status: 409 });
  return master;
}

/**
 * The document(s) an edit produces, given its scope.
 *
 * Returns `{ documents, itip }` where each document is `{ uid, ical, replaces }`
 * — `replaces` naming the stored uid whose resource this overwrites, or null for
 * a new one — and `itip` the `{ method, ical }` messages attendees need. The
 * caller writes and sends them; deciding what to write is entirely this
 * function's job, and it does no I/O at all so it can be tested directly.
 *
 * `occurrenceStart` is the occurrence's ORIGINAL time — its RECURRENCE-ID when
 * it had been moved before. `shown` is what the edit form was opened with, which
 * is what tells a changed field from one that was merely sent back.
 */
export function planEdit({ scope, original, occurrenceStart, next, organizer, shown = null, foreign = false }) {
  // Only the organizer numbers versions (RFC 5546 §2.1.4). A copy that ran
  // ahead of them would take their next update for an old one.
  const bump = foreign ? (text) => text : bumpSequence;
  const master = readMaster(original);
  const uid = master.uid;
  const zone = seriesZone(master, next.clock || next.zone);
  const masterStart = refInstant(master.start, zone);
  if (!SCOPES.includes(scope)) throw Object.assign(new Error(`Unknown edit scope: ${scope}`), { status: 400 });
  // Invited to single dates of a series and never to the series: there is no
  // master to change, each date stands alone.
  if (master.recurrenceId) scope = 'one';

  // Nothing to choose between in a one-off event; and "this and following" from
  // the first occurrence on IS the whole series.
  if (!master.recurrenceId && (!master.rrule || scope === 'all' || (scope === 'future' && occurrenceStart <= masterStart))) {
    const at = master.rrule ? occurrenceStart : masterStart;
    const open = shown || { start: at, end: at + durationOf(master), allDay: master.allDay };
    const ical = withTimezones(bump(editWhole(original, { occurrenceStart: at, next, shown: open, organizer, foreign })));
    return { documents: [{ uid, ical, replaces: uid }], itip: [{ method: 'REQUEST', ical }] };
  }

  const open = shown || { start: occurrenceStart, end: occurrenceStart + durationOf(master), allDay: master.allDay };

  if (scope === 'one') {
    // An EXCEPTION component, added to the same resource. Sharing the UID is
    // what makes it an exception rather than a separate event; the
    // RECURRENCE-ID says which occurrence it replaces. One that is there already
    // is changed in place — a second one would be a second event.
    const isIt = (e) => !!e.recurrenceId && refInstant(e.recurrenceId, zone) === occurrenceStart;
    let ical;
    if (parseCalendar(original).events.some(isIt)) {
      ical = patchEvent(original, patchFor({ ...next, zone, rrule: undefined }, { organizer, foreign }), { match: isIt });
    } else {
      const exception = serializeEvent({
        ...next,
        uid,
        zone,
        recurrenceId: occurrenceStart,
        recurrenceAllDay: master.allDay,
        sequence: (master.sequence || 0) + (foreign ? 0 : 1),
        organizer: organizer || master.organizer,
        url: master.url,
        status: master.status,
        // An exception has no rule of its own — it IS one occurrence. Carrying the
        // master's rule here would expand it a second time.
        rrule: null,
        exdates: [],
        rdates: [],
      });
      if (foreign && master.dtstamp) exception.splice(exception.findIndex((l) => l.startsWith('DTSTAMP:')), 1, `DTSTAMP:${master.dtstamp}`);
      // Appended before END:VCALENDAR so the master and its exceptions stay in one
      // resource, which is what CalDAV requires of components sharing a UID.
      ical = original.replace(/END:VCALENDAR\s*$/i, () => `${exception.map(foldLine).join('\r\n')}\r\nEND:VCALENDAR\r\n`);
    }
    ical = withTimezones(ical);
    return { documents: [{ uid, ical, replaces: uid }], itip: [{ method: 'REQUEST', ical: onlyOccurrence(ical, occurrenceStart, zone) }] };
  }

  // The split. The original series is ended just before this occurrence, and
  // a NEW series with a NEW uid carries the change onward — see this file's
  // header for why the uid has to be new.
  const head = bump(headOf(original, master, occurrenceStart, zone));
  const tailUid = crypto.randomUUID();
  // Compared with the rule the form was opened with; the tail's own has a
  // shorter COUNT by now and would read as a change.
  const untouched = next.rrule != null && sameRule(next.rrule, master.rrule);
  const tail = withTimezones(editWhole(tailOf(original, master, occurrenceStart, zone, tailUid),
    { occurrenceStart, next: untouched ? { ...next, rrule: undefined } : next, shown: open, organizer, foreign }));
  return {
    documents: [
      { uid, ical: head, replaces: uid },
      { uid: tailUid, ical: tail, replaces: null },
    ],
    itip: [{ method: 'REQUEST', ical: head }, { method: 'REQUEST', ical: tail }],
  };
}

/**
 * The document a DELETE produces — which for one occurrence of a series is not
 * a delete at all but an EXDATE added to the master.
 *
 * Returns `{ documents, deleteUid, itip }`: either a rewritten document to
 * store, or a uid whose whole resource goes.
 */
export function planDelete({ scope, original, occurrenceStart, timezone = null, foreign = false }) {
  const bump = foreign ? (text) => text : bumpSequence;
  const master = readMaster(original);
  const zone = seriesZone(master, timezone);
  if (!SCOPES.includes(scope)) throw Object.assign(new Error(`Unknown delete scope: ${scope}`), { status: 400 });

  // Single dates without a master (see planEdit): the other dates stay.
  if (master.recurrenceId && parseCalendar(original).events.length > 1) {
    const ical = patchEvent(original, (e) => (refInstant(e.recurrenceId, zone) === occurrenceStart ? null : {}));
    return { documents: [{ uid: master.uid, ical, replaces: master.uid }], deleteUid: null, itip: [] };
  }

  if (!master.rrule || scope === 'all' || (scope === 'future' && occurrenceStart <= refInstant(master.start, zone))) {
    return { documents: [], deleteUid: master.uid, itip: [{ method: 'CANCEL', ical: bumpSequence(patchEvent(original, { STATUS: 'STATUS:CANCELLED' })) }] };
  }

  if (scope === 'one') {
    // An EXDATE, not a removal: the occurrence becomes a hole in the series and
    // every other one is untouched. Appended to whatever EXDATEs are already
    // there rather than replacing them, or cancelling a second occurrence would
    // silently restore the first. An exception that had moved this occurrence
    // goes with it, or the "deleted" event would still be drawn from there.
    const line = (ms) => dateLine('EXDATE', ms, { allDay: master.allDay, zone });
    const exdates = [...new Set([...(master.exdates || []).map((d) => line(refInstant(d, zone))), line(occurrenceStart)])];
    const ical = bump(patchEvent(original, (e) => {
      if (!e.recurrenceId) return { EXDATE: exdates };
      return refInstant(e.recurrenceId, zone) === occurrenceStart ? null : {};
    }));
    // Attendees are told about this occurrence only. The series' own document
    // with METHOD:CANCEL would take every other week off their calendar too.
    const gone = {
      uid: master.uid, start: occurrenceStart, end: occurrenceStart + durationOf(master), allDay: master.allDay, zone,
      recurrenceId: occurrenceStart, summary: master.summary, location: master.location, status: 'CANCELLED',
      sequence: (master.sequence || 0) + 1, organizer: master.organizer, attendees: master.attendees,
    };
    return { documents: [{ uid: master.uid, ical, replaces: master.uid }], deleteUid: null, itip: [{ method: 'CANCEL', ical: serializeCalendar(gone) }] };
  }

  // Everything from here on: end the series just before this occurrence. For the
  // attendees that is an update — the earlier meetings still stand.
  const ical = bump(headOf(original, master, occurrenceStart, zone));
  return { documents: [{ uid: master.uid, ical, replaces: master.uid }], deleteUid: null, itip: [{ method: 'REQUEST', ical }] };
}

/* ---------------- the operations ---------------- */

/** Reads the stored document for an event, preferring the server's copy over
 *  the cached one: an edit is conditional on an ETag, and patching a stale
 *  document would send back an event missing whatever changed in between. */
export async function currentDocument(ctx, backend, calendar, row) {
  try {
    const live = await backend.readEvent(ctx, calendar, { url: row.href?.startsWith('local:') ? undefined : row.url || row.href, uid: row.uid });
    if (live) return live;
  } catch (e) {
    clog.debug(`Could not re-read ${row.uid} before editing (${e.message}) — using the cached copy`);
  }
  return row.ical;
}

/** The row an edit starts from: the event itself, or for somebody invited to
 *  single dates of a series only, one of those. */
const rowOf = (uKey, calendarId, uid) => cache.calendarEvent(uKey, calendarId, uid, '') || cache.calendarExceptions(uKey, calendarId, uid)[0] || null;

/** Whether this is somebody else's meeting. Then Hmelj may keep a private copy
 *  up to date, but it is not the one who invites, updates or cancels: doing so
 *  would call off a stranger's meeting for everybody in it. */
const isForeign = (organizer, own) => !!organizer?.address && !(own || []).includes(organizer.address.toLowerCase());

/**
 * What the people taken off the list are told: that it is off, for them.
 *
 * About as much of it as the edit was about — the series, the one date, or from
 * a date on, where the old series simply ends (that is `itip[0]`, an update).
 */
export function cancelFor(plan, { scope, removed }) {
  if (!removed.length || !plan.itip.length) return null;
  if (plan.documents.length > 1) return plan.itip[0];
  const lines = removed.map((a) => `ATTENDEE${a.name ? `;CN=${a.name.replace(/[";:]/g, ' ')}` : ''}:mailto:${a.address}`);
  return { method: 'CANCEL', ical: patchEvent(plan.itip[0].ical, (e) => (scope !== 'one' && e.recurrenceId && plan.itip[0].ical.includes('RRULE:') ? null
    : { STATUS: 'STATUS:CANCELLED', ATTENDEE: lines })) };
}

/** The mails an edit or a delete needs, each about its own document. */
async function tell(plan, { attendees, ...ctx }) {
  for (const m of plan.itip) await itip.maybeInvite({ ...ctx, attendees, method: m.method, ical: m.ical });
}

/**
 * The document behind an event being moved to another calendar (`copyOf` names
 * it), with the form's changes applied and a uid of its own — or null when
 * there is none to copy, as with Microsoft and Exchange.
 *
 * Built from the form alone, a moved SERIES would start at whichever occurrence
 * happened to be open and forget every exception and deleted date it had.
 */
async function copiedDocument(uKey, copyOf, { next, organizer, own, timezone, backendFor, withSource }) {
  if (!copyOf) return null;
  const found = store.resolveCalendarFor(uKey, store.assertId(copyOf.calendarId));
  const row = found && cache.calendarEvent(uKey, found.calendar.id, String(copyOf.uid), '');
  if (!row?.ical) return null;
  const { source, calendar } = found;
  const occurrenceStart = Number(copyOf.occurrenceStart);
  const original = await withSource(uKey, source, (ctx) => currentDocument({ ...ctx, uKey }, backendFor(source.kind), calendar, row));
  const shown = calendarEvents.eventDetail(uKey, calendar.id, row.uid, { occurrenceStart, timezone });
  const foreign = isForeign(shown.organizer, own);
  const { ical } = planEdit({
    scope: 'all', original, occurrenceStart, next: normalizeInput(next, { existing: shown }), shown,
    organizer: shown.organizer?.address ? null : organizer, foreign,
  }).documents[0];
  // A meeting somebody invited to stays theirs in another calendar too: only
  // under its own uid do their updates still find it.
  return { foreign, uid: row.uid, ical, as: (id) => patchEvent(ical, { UID: `UID:${id}`, ...(foreign ? {} : { SEQUENCE: 'SEQUENCE:0' }) }) };
}

export async function createEventFor(uKey, calendarId, input, { backendFor, withSource, organizer, own, timezone }) {
  const { source, calendar, backend } = resolveWritable(uKey, calendarId, backendFor);
  const next = normalizeInput(input);

  // Microsoft and Exchange have their own event model and their own answer for
  // "this occurrence / this and following / the whole series". Building
  // iCalendar documents and asking them to translate back would re-derive what
  // they already do, and get it wrong at the edges — see the writing sections
  // in calendar/graphCalendar.js and calendar/ewsCalendar.js.
  if (backend.nativeWrite) {
    const res = await withSource(uKey, source, (ctx) =>
      backend.createEventNative({ ...ctx, uKey }, calendar, next));
    // No iTIP: both backends declare sendsInvitationsItself, so the server has
    // already mailed the attendees and a second invitation would double up.
    return res;
  }

  let uid = `${crypto.randomUUID()}@hmelj`;
  const copied = await copiedDocument(uKey, input.copyOf, { next: input, organizer, own, timezone, backendFor, withSource });
  const ical = copied ? copied.as(uid) : serializeCalendar({ ...next, uid, sequence: 0, organizer });

  const write = (id, text) => withSource(uKey, source, (ctx) => backend.createEvent({ ...ctx, uKey }, calendar, { uid: id, ical: text }));
  let res = null;
  if (copied?.foreign) {
    // Some servers want a uid once per account. Then the copy gets its own.
    try { res = await write(copied.uid, copied.ical); uid = copied.uid; } catch (e) { clog.debug(`Could not keep the uid of a moved meeting: ${e.message}`); }
  }
  res ||= await write(uid, ical);

  // Filing somebody else's meeting in another calendar invites nobody to it.
  if (!copied?.foreign) {
    await itip.maybeInvite({
      uKey, backend, method: 'REQUEST', organizer,
      attendees: next.attendees, ical, summary: next.summary,
    });
  }
  return { uid, ...res };
}

export async function updateEventFor(uKey, calendarId, uid, input, { scope = 'all', occurrenceStart = null, backendFor, withSource, organizer, own, timezone }) {
  const { source, calendar, backend } = resolveWritable(uKey, calendarId, backendFor);
  const row = rowOf(uKey, calendar.id, uid);
  if (!row) throw Object.assign(new Error('No such event'), { status: 404 });

  const ctxRun = (fn) => withSource(uKey, source, (ctx) => fn({ ...ctx, uKey }));

  if (backend.nativeWrite) {
    const detail = calendarEvents.eventDetail(uKey, calendar.id, uid, { occurrenceStart });
    if (!detail) throw Object.assign(new Error('No such event'), { status: 404 });
    // What is filled in below for a field the edit did not mention. The notes
    // stored here are a preview at best, and an occurrence does not know its
    // rule: writing either back would be a loss. The new series a split makes
    // is written whole, so for that the rest is fetched.
    const existing = { ...detail, rrule: detail.recurring ? undefined : detail.rrule };
    if (detail.partialDescription) {
      existing.description = undefined;
      if (scope === 'future') Object.assign(existing, await ctxRun((ctx) => backend.fetchDetail?.(ctx, detail)));
    }
    const next = normalizeInput(input, { existing });
    return {
      uid, scope,
      ...await ctxRun((ctx) => backend.updateEventNative(ctx, calendar, { detail, scope }, next)),
    };
  }

  const original = await ctxRun((ctx) => currentDocument(ctx, backend, calendar, row));
  if (!original) throw Object.assign(new Error('That event could not be read back'), { status: 409 });

  const existing = calendarEvents.eventDetail(uKey, calendar.id, uid, { occurrenceStart, timezone });
  const next = normalizeInput(input, { existing });
  // Somebody moved the meeting: what people answered was for the old time.
  if (next.attendees && existing && (next.start !== existing.start || next.end !== existing.end)) {
    next.attendees = next.attendees.map((a) => ((own || []).includes(a.address.toLowerCase()) ? a : { ...a, status: 'NEEDS-ACTION' }));
  }
  const foreign = isForeign(existing?.organizer, own);
  const plan = planEdit({
    scope, original, occurrenceStart: Number(occurrenceStart) || existing?.start, next, shown: existing,
    // An event keeps the organizer it has. Replacing it re-addresses every answer.
    organizer: existing?.organizer?.address ? null : organizer,
    foreign,
  });

  for (const doc of plan.documents) {
    if (doc.replaces) {
      await ctxRun((ctx) => backend.updateEvent(ctx, calendar, { url: row.url || row.href, uid: doc.uid, etag: row.etag }, doc.ical));
    } else {
      await ctxRun((ctx) => backend.createEvent(ctx, calendar, { uid: doc.uid, ical: doc.ical }));
    }
  }

  if (!foreign) {
    const mail = { uKey, backend, organizer: existing?.organizer || organizer, summary: next.summary };
    await tell(plan, { ...mail, attendees: next.attendees });
    const stay = new Set((next.attendees || []).map((a) => a.address.toLowerCase()));
    const removed = next.attendees ? (existing?.attendees || []).filter((a) => !stay.has(a.address.toLowerCase()) && !(own || []).includes(a.address.toLowerCase())) : [];
    const bye = cancelFor(plan, { scope, removed });
    if (bye) await itip.maybeInvite({ ...mail, summary: existing?.summary || next.summary, attendees: removed, ...bye });
  }
  // The uid the edit ended up under — after a split that is the new series, and
  // it is what the route files the event's colour under.
  return { uid: plan.documents.at(-1).uid, scope, documents: plan.documents.length };
}

export async function deleteEventFor(uKey, calendarId, uid, { scope = 'all', occurrenceStart = null, backendFor, withSource, organizer, own, timezone }) {
  const { source, calendar, backend } = resolveWritable(uKey, calendarId, backendFor);
  const row = rowOf(uKey, calendar.id, uid);
  if (!row) throw Object.assign(new Error('No such event'), { status: 404 });

  const ctxRun = (fn) => withSource(uKey, source, (ctx) => fn({ ...ctx, uKey }));

  if (backend.nativeWrite) {
    const d = calendarEvents.eventDetail(uKey, calendar.id, uid, { occurrenceStart });
    if (!d) throw Object.assign(new Error('No such event'), { status: 404 });
    const res = await ctxRun((ctx) => backend.deleteEventNative(ctx, calendar, { detail: d, scope }));
    // The row is dropped locally too. The post-write refresh in index.js will
    // re-read the calendar anyway, but between here and there the deleted event
    // would still be on screen.
    if (res?.deleted) cache.deleteCalendarHref(uKey, source.id, calendar.id, row.href);
    return { uid, scope, ...res };
  }

  const original = await ctxRun((ctx) => currentDocument(ctx, backend, calendar, row));
  if (!original) throw Object.assign(new Error('That event could not be read back'), { status: 409 });

  const detail = calendarEvents.eventDetail(uKey, calendar.id, uid, { occurrenceStart, timezone });
  const plan = planDelete({ scope, original, occurrenceStart: Number(occurrenceStart) || detail?.start, timezone, foreign: isForeign(detail?.organizer, own) });

  if (plan.deleteUid) {
    await ctxRun((ctx) => backend.deleteEvent(ctx, calendar, { url: row.url || row.href, uid: plan.deleteUid, etag: row.etag }));
    cache.deleteCalendarHref(uKey, source.id, calendar.id, row.href);
  } else {
    for (const doc of plan.documents) {
      await ctxRun((ctx) => backend.updateEvent(ctx, calendar, { url: row.url || row.href, uid: doc.uid, etag: row.etag }, doc.ical));
    }
  }

  if (!isForeign(detail?.organizer, own)) {
    await tell(plan, { uKey, backend, organizer: detail?.organizer || organizer, attendees: detail?.attendees || [], summary: detail?.summary });
  }
  return { uid, scope, deleted: !!plan.deleteUid };
}
