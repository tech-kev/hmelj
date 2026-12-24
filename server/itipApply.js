// Hmelj — what a calendar mail does to the event it is about.
//
// Text in, text out: the stored iCalendar document and the one that arrived in
// a mail go in, the document to store comes out. No I/O and no opinion about
// WHO may change what — that is server/invitations.js, which also does the
// writing. Kept apart because this half is all edge cases (series, exceptions,
// somebody's own reminder) and can be tested without a calendar.
//
// ── What belongs to whom ────────────────────────────────────────────────────
// The organizer owns the event: when, where, what it is called, who is asked.
// The person whose calendar it is owns three things in their copy — the answer
// they gave, the reminder they set, and how they filed it (category, colour).
// An update replaces the first group and leaves the second alone; the
// organizer's own reminder is dropped, it is theirs and not the reader's.
//
// Raw lines are kept throughout, never regenerated: a meeting carries far more
// than Hmelj models (see icalendar.js#patchEvent for the same rule).
import { unfold, foldLine } from './contentLine.js';
import { parseCalendar, parseLine, dateLine, ianaZone, withTimezones } from './icalendar.js';
import { expand } from './rrule.js';
import { _internals as ev_ } from './calendarEvents.js';

const { refInstant, startWall, durationOf } = ev_;

/* ---------------- a document as its pieces ---------------- */

/** `{ head, blocks }`: everything around the events, and one `{ lines, ev }`
 *  per VEVENT. Null when it is not a calendar at all. */
export function splitDoc(text) {
  const parsed = parseCalendar(text);
  if (!parsed) return null;
  const head = [], blocks = [];
  let cur = null, depth = 0;
  for (const raw of unfold(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    if (!cur) {
      if (/^BEGIN:VEVENT\s*$/i.test(line)) { cur = [line]; depth = 0; } else head.push(line);
      continue;
    }
    cur.push(line);
    if (/^BEGIN:/i.test(line)) depth++;
    else if (/^END:/i.test(line) && depth-- === 0) { blocks.push({ lines: cur }); cur = null; }
  }
  blocks.forEach((b, i) => { b.ev = parsed.events[i]; });
  return { method: parsed.method, head, blocks: blocks.filter((b) => b.ev) };
}

/** A stored document has no METHOD: that is what makes it an event rather than
 *  a message about one (RFC 4791 §4.1). */
function joinDoc(head, blocks) {
  const around = head.filter((l) => !/^METHOD:/i.test(l) && !/^END:VCALENDAR/i.test(l));
  return withTimezones([...around, ...blocks.flatMap((b) => b.lines), 'END:VCALENDAR'].map(foldLine).join('\r\n') + '\r\n');
}

/** The VTIMEZONEs of `from` that `head` does not define. */
function missingZones(head, from) {
  const have = new Set(head.filter((l) => /^TZID/i.test(l)));
  const out = [];
  let cur = null;
  for (const l of from) {
    if (/^BEGIN:VTIMEZONE/i.test(l)) cur = [];
    if (cur) cur.push(l);
    if (cur && /^END:VTIMEZONE/i.test(l)) { if (!cur.some((x) => have.has(x))) out.push(...cur); cur = null; }
  }
  return out;
}
const withZonesOf = (head, from) => [...head.filter((l) => !/^END:VCALENDAR/i.test(l)), ...missingZones(head, from)];

/** Runs `fn(line, raw)` over a component's own properties, not those of an
 *  alarm inside it. It answers with the line(s) to keep; null drops it. */
function mapProps(lines, fn) {
  let depth = 0;
  return lines.flatMap((raw, i) => {
    if (/^BEGIN:/i.test(raw)) { if (i) depth++; return [raw]; }
    if (/^END:/i.test(raw)) { depth--; return [raw]; }
    if (depth > 0) return [raw];
    const line = parseLine(raw);
    return line ? [].concat(fn(line, raw) ?? []) : [raw];
  });
}

/** Properties added to a component: before its first alarm, or its end. */
function addProps(lines, extra) {
  const at = lines.findIndex((l, i) => i && /^(BEGIN|END):/i.test(l));
  return [...lines.slice(0, at), ...extra, ...lines.slice(at)];
}
const without = (lines, names) => mapProps(lines, (p, raw) => (names.includes(p.name) ? null : raw));
const propsNamed = (lines, names) => { const out = []; mapProps(lines, (p, raw) => { if (names.includes(p.name)) out.push(raw); return raw; }); return out; };

/** `[lines without alarms, the alarms]`. */
function takeAlarms(lines) {
  const rest = [], alarms = [];
  let inside = false;
  for (const l of lines) {
    if (/^BEGIN:VALARM/i.test(l)) inside = true;
    (inside ? alarms : rest).push(l);
    if (/^END:VALARM/i.test(l)) inside = false;
  }
  return [rest, alarms];
}

/** One raw line with parameters set (null removes one). */
function setParams(raw, params) {
  const { value } = parseLine(raw);
  const parts = [];
  let cur = '', quoted = false;
  for (const c of raw.slice(0, raw.length - value.length - 1)) {
    if (c === '"') quoted = !quoted;
    if (c === ';' && !quoted) { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  const kept = parts.filter((p, i) => !i || !(p.split('=')[0].toUpperCase() in params));
  const added = Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => `${k}=${v}`);
  return `${[...kept, ...added].join(';')}:${value}`;
}

const lower = (v) => String(v || '').trim().toLowerCase();
const mailOf = (line) => lower(String(line.value).replace(/^mailto:/i, ''));

/** One person's answer. They are added when the list does not name them — an
 *  invitation sent to a mailing list names the list. */
function setAnswer(lines, address, partstat, { add = true } = {}) {
  let found = false;
  const out = mapProps(lines, (p, raw) => {
    if (p.name !== 'ATTENDEE' || mailOf(p) !== lower(address)) return raw;
    found = true;
    return setParams(raw, { PARTSTAT: partstat, RSVP: null });
  });
  return found || !add ? out : addProps(out, [`ATTENDEE;PARTSTAT=${partstat}:mailto:${address}`]);
}

/* ---------------- which component, which version ---------------- */

/** What tells the components of one event apart: '' for the event itself, the
 *  original time for one changed date of a series. */
export const recKey = (ev) => (ev?.recurrenceId ? String(refInstant(ev.recurrenceId, 'UTC')) : '');

function stampMs(v) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(String(v || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

/** RFC 5546 §2.1.4: a higher SEQUENCE is newer, and between equal ones the
 *  later DTSTAMP is. Positive when `a` is the newer one. */
export function compareVersion(a, b) {
  const bySequence = (a.sequence || 0) - (b.sequence || 0);
  if (bySequence) return bySequence;
  const x = stampMs(a.dtstamp), y = stampMs(b.dtstamp);
  return x != null && y != null ? Math.sign(x - y) : 0;
}

const masterOf = (blocks) => blocks.find((b) => !b.ev.recurrenceId) || null;
const blockFor = (blocks, key) => blocks.find((b) => recKey(b.ev) === key) || null;
export const isCancelled = (doc, ev) => doc.method === 'CANCEL' || ev.status === 'CANCELLED';

const startOf = (ev) => refInstant(ev.start, 'UTC');
const sameTime = (a, b) => startOf(a) === startOf(b) && durationOf(a) === durationOf(b) && a.allDay === b.allDay;
/** The rule as a set of parts (two programs need not write them in one order),
 *  and the clock it runs on. */
const ruleOf = (ev) => (ev.rrule ? [...ev.rrule.toUpperCase().split(';').filter((p) => p && p !== 'INTERVAL=1').sort(), seriesZone(ev)].join(';') : '');
const seriesZone = (ev) => (ev.allDay || ev.start?.floating ? 'UTC' : ianaZone(ev.start?.zone) || 'UTC');

/** A date typed the way the event's own start is. */
function lineLike(name, ms, ev) {
  if (ev.start?.floating) return dateLine(name, ms, {}).replace(/Z$/, '');
  return dateLine(name, ms, { allDay: ev.allDay, zone: ev.allDay ? null : ianaZone(ev.start?.zone) });
}

const seriesOf = (ev, exdates = []) => ({ start: startWall(ev, seriesZone(ev)), zone: seriesZone(ev), rrule: ev.rrule,
  exdates, rdates: ev.rdates.map((d) => refInstant(d, 'UTC')) });

/** Is `ms` really a date of this series? Asked before a mail may add a
 *  component for it, or a made-up date would become an event. Deleted dates
 *  count unless told otherwise. */
function occursAt(ev, ms, { deleted = true } = {}) {
  if (!ev.rrule || !Number.isFinite(ms)) return false;
  try {
    const exdates = deleted ? [] : ev.exdates.map((d) => refInstant(d, 'UTC'));
    return expand(seriesOf(ev, exdates), { from: ms, to: ms + 1, max: 1 }).includes(ms);
  } catch { return false; }
}

/* ---------------- the operations ---------------- */

/** An organizer's component made fit for the reader's calendar: `was` is what
 *  they had there before (or the series it belongs to), if anything. */
function adopt(block, was, { isOwn, onlyOwn }) {
  let [lines] = takeAlarms(block.lines);
  const answers = new Map((was?.ev.attendees || []).filter((a) => isOwn(a.address) && a.status).map((a) => [lower(a.address), a.status]));
  lines = mapProps(lines, (p, raw) => {
    // The answer goes out from here by mail. Without this a CalDAV server that
    // does its own scheduling (RFC 6638 §7.1) would send a second one.
    if (p.name === 'ORGANIZER') return setParams(raw, { 'SCHEDULE-AGENT': 'CLIENT' });
    if (p.name !== 'ATTENDEE') return raw;
    const mail = mailOf(p);
    if (onlyOwn && !isOwn(mail)) return null;
    return answers.has(mail) ? setParams(raw, { PARTSTAT: answers.get(mail), RSVP: null }) : raw;
  });
  for (const [mail, status] of answers) lines = setAnswer(lines, mail, status);
  if (was) {
    const mine = ['CATEGORIES', 'COLOR'].filter((n) => propsNamed(was.lines, [n]).length);
    lines = addProps(without(lines, mine), propsNamed(was.lines, mine));
    lines.splice(lines.length - 1, 0, ...takeAlarms(was.lines)[1]);
  }
  return { ...block, lines };
}

/** The series without the deleted date `key`, so an occurrence that is back on
 *  is not hidden by it. */
function restoreDate(master, key) {
  if (!master || !master.ev.exdates.some((d) => String(refInstant(d, 'UTC')) === key)) return master;
  const kept = master.ev.exdates.map((d) => refInstant(d, 'UTC')).filter((ms) => String(ms) !== key);
  return { ...master, lines: addProps(without(master.lines, ['EXDATE']), kept.map((ms) => lineLike('EXDATE', ms, master.ev))) };
}

/**
 * An invitation or an update to one, put into the calendar's document.
 *
 * `stored` is null for one that is not there yet. `onlyOwn` leaves the other
 * people out of what is stored, for a server that mails whoever it finds on a
 * new event. Answers `{ ical, timeChanged }`.
 */
export function mergeRequest(stored, incoming, { isOwn = () => false, onlyOwn = false } = {}) {
  const inc = splitDoc(incoming);
  const fresh = inc.blocks.filter((b) => !isCancelled(inc, b.ev));
  const old = stored ? splitDoc(stored) : { head: inc.head, blocks: [] };
  const oldMaster = masterOf(old.blocks);
  const opts = { isOwn, onlyOwn };
  const timeChanged = fresh.some(({ ev }) => {
    const was = blockFor(old.blocks, recKey(ev));
    if (was) return !sameTime(was.ev, ev) || (!ev.recurrenceId && ruleOf(was.ev) !== ruleOf(ev));
    return !!oldMaster && (startOf(ev) !== Number(recKey(ev)) || durationOf(ev) !== durationOf(oldMaster.ev));
  });
  const adopted = fresh.map((b) => adopt(b, blockFor(old.blocks, recKey(b.ev)) || oldMaster, opts));

  // A date called off inside an update is one the organizer deleted.
  const off = inc.blocks.filter((b) => isCancelled(inc, b.ev)).map((b) => recKey(b.ev));
  const done = (head, blocks) => {
    const ical = joinDoc(head, blocks);
    return { ical: off.length ? removeFrom(ical, off) : ical, timeChanged };
  };

  const master = masterOf(adopted);
  if (master) {
    // What was changed or deleted on single dates still stands, as long as the
    // series still has those dates. One that moved to another time does not.
    const known = new Set(adopted.map((b) => recKey(b.ev)));
    const gone = new Set(master.ev.exdates.map((d) => refInstant(d, 'UTC')));
    const stands = (ms) => !gone.has(ms) && !known.has(String(ms)) && occursAt(master.ev, ms);
    const mine = (oldMaster?.ev.exdates || []).map((d) => refInstant(d, 'UTC')).filter(stands);
    master.lines = addProps(master.lines, mine.map((ms) => lineLike('EXDATE', ms, master.ev)));
    const kept = old.blocks.filter((b) => b.ev.recurrenceId && stands(Number(recKey(b.ev))));
    return done(withZonesOf(inc.head, old.head), [...adopted, ...kept]);
  }

  let blocks = [...old.blocks];
  for (const b of adopted) {
    const key = recKey(b.ev);
    const at = blocks.findIndex((x) => recKey(x.ev) === key);
    if (at >= 0) blocks[at] = b; else blocks.push(b);
    blocks = blocks.map((x) => (x.ev.recurrenceId ? x : restoreDate(x, key)));
  }
  return done(withZonesOf(old.head, inc.head), blocks);
}

/** The reader's own answer, on the whole event or on one date of it. */
export function answerIn(stored, { me, partstat, key = '' }) {
  const doc = splitDoc(stored);
  const master = masterOf(doc.blocks);
  let blocks = doc.blocks;
  if (key && !blockFor(blocks, key) && master && occursAt(master.ev, Number(key))) blocks = [...blocks, exceptionOf(master, Number(key))];
  return joinDoc(doc.head, blocks.map((b) => (!key || recKey(b.ev) === key ? { ...b, lines: setAnswer(b.lines, me, partstat) } : b)));
}

/** One date of a series as a component of its own, saying what the series does. */
function exceptionOf(master, ms) {
  const lines = addProps(without(master.lines, ['RRULE', 'RDATE', 'EXDATE', 'DTSTART', 'DTEND', 'DURATION', 'RECURRENCE-ID']), [
    lineLike('RECURRENCE-ID', ms, master.ev), lineLike('DTSTART', ms, master.ev), lineLike('DTEND', ms + durationOf(master.ev), master.ev),
  ]);
  const at = { iso: new Date(ms).toISOString(), allDay: false, floating: false };
  return { lines, ev: { ...master.ev, rrule: null, exdates: [], rdates: [], recurrenceId: master.ev.allDay ? { ...at, iso: at.iso.slice(0, 10), allDay: true } : at } };
}

/**
 * Dates taken out of an event: '' is the event itself. Answers with the
 * document that is left, or null when nothing is.
 */
export function removeFrom(stored, keys) {
  if (keys.includes('')) return null;
  const doc = splitDoc(stored);
  const master = masterOf(doc.blocks);
  const blocks = doc.blocks.filter((b) => !b.ev.recurrenceId || !keys.includes(recKey(b.ev)));
  if (!blocks.length) return null;
  const gone = new Set(master?.ev.exdates.map((d) => String(refInstant(d, 'UTC'))));
  const extra = keys.filter((k) => !gone.has(k));
  return joinDoc(doc.head, blocks.map((b) => (b.ev.recurrenceId || !master?.ev.rrule ? b
    : { ...b, lines: addProps(b.lines, extra.map((k) => lineLike('EXDATE', Number(k), b.ev))) })));
}

/**
 * Somebody's answer to a meeting of one's own. Answers `{ ical, answers }`,
 * or null when they are not on the list or name a date that does not exist:
 * an answer never adds a person or an event.
 */
export function recordReply(stored, incoming, { from }) {
  const doc = splitDoc(stored);
  const master = masterOf(doc.blocks);
  let blocks = doc.blocks;
  const answers = [];
  for (const { ev } of splitDoc(incoming).blocks) {
    const said = ev.attendees.find((a) => lower(a.address) === lower(from));
    if (!said?.status) continue;
    const key = recKey(ev);
    let target = blockFor(blocks, key);
    if (!target && key && master && occursAt(master.ev, Number(key), { deleted: false })) { target = exceptionOf(master, Number(key)); blocks = [...blocks, target]; }
    if (!target?.ev.attendees.some((a) => lower(a.address) === lower(from))) continue;
    answers.push({ key, status: said.status });
    blocks = blocks.map((b) => {
      // The whole series also answers for its changed dates, unless they said
      // something about one of those already.
      const open = !key && (b.ev.attendees.find((a) => lower(a.address) === lower(from))?.status || 'NEEDS-ACTION') === 'NEEDS-ACTION';
      return b === target || (b.ev.recurrenceId && open) ? { ...b, lines: setAnswer(b.lines, from, said.status, { add: false }) } : b;
    });
  }
  return answers.length ? { ical: joinDoc(doc.head, blocks), answers } : null;
}

/** Whether that date (or, with '', the event) is in the calendar. */
export function hasDate(ical, key) {
  const { blocks } = splitDoc(ical);
  const master = masterOf(blocks);
  return !!blockFor(blocks, key) || (!!key && !!master && occursAt(master.ev, Number(key), { deleted: false }));
}

/** A message without some of its components: the ones that are out of date. */
export function withoutKeys(ical, keys) {
  if (!keys.length) return ical;
  const doc = splitDoc(ical);
  return [...doc.head.filter((l) => !/^END:VCALENDAR/i.test(l)), ...doc.blocks.filter((b) => !keys.includes(recKey(b.ev))).flatMap((b) => b.lines), 'END:VCALENDAR'].map(foldLine).join('\r\n') + '\r\n';
}

/** A date to look at: the changed one, or the next one of a series. */
export function dateToShow(ical, key = '', now = Date.now()) {
  const blocks = splitDoc(ical)?.blocks || [];
  const { ev } = (key && blockFor(blocks, key)) || masterOf(blocks) || blocks[0] || {};
  if (!ev?.start) return null;
  if (!ev.rrule) return startOf(ev);
  if (key) return Number(key);
  try {
    const next = expand(seriesOf(ev, ev.exdates.map((d) => refInstant(d, 'UTC'))), { from: now, to: now + 400 * 86400000, max: 1 });
    return next[0] ?? startOf(ev);
  } catch { return startOf(ev); }
}
