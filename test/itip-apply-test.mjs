// What a calendar mail does to the event it is about (server/itipApply.js):
// updates, cancellations and answers, for single events, whole series and one
// date of a series — and what they must leave alone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-itip-apply-'));
const { mergeRequest, answerIn, removeFrom, recordReply, compareVersion, dateToShow, splitDoc } = await import('../server/itipApply.js');
const { parseCalendar } = await import('../server/icalendar.js');

const ME = 'alex@privat.example';
const isOwn = (a) => a.toLowerCase() === ME;
const event = (...lines) => ['BEGIN:VEVENT', 'UID:m1@org.example', ...lines, 'END:VEVENT'];
const cal = (method, ...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', `METHOD:${method}`,
  'BEGIN:VTIMEZONE', 'TZID:W. Europe Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
  ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
const people = ['ORGANIZER;CN="Petra; Org":mailto:petra@org.example', `ATTENDEE;CN="Alex: B";PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ME}`, 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:tom@org.example'];
const alarm = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT30M', 'END:VALARM'];
const single = (seq, hour, ...more) => event(`SEQUENCE:${seq}`, `DTSTAMP:2027010${seq + 1}T080000Z`, `DTSTART;TZID=W. Europe Standard Time:20270114T${hour}0000`,
  `DTEND;TZID=W. Europe Standard Time:20270114T${hour + 1}0000`, 'SUMMARY:Planung', ...people, ...more);
const series = (seq, ...more) => event(`SEQUENCE:${seq}`, `DTSTAMP:2027010${seq + 1}T080000Z`, 'DTSTART;TZID=Europe/Berlin:20270104T090000', 'DTEND;TZID=Europe/Berlin:20270104T100000',
  'RRULE:FREQ=WEEKLY;COUNT=6', 'SUMMARY:Jour fixe', ...people, ...more);
const oneDate = (seq, day, from, ...more) => event(`SEQUENCE:${seq}`, `DTSTAMP:2027010${seq + 1}T080000Z`, `RECURRENCE-ID;TZID=Europe/Berlin:202701${day}T090000`,
  `DTSTART;TZID=Europe/Berlin:202701${day}T${from}0000`, `DTEND;TZID=Europe/Berlin:202701${day}T${from + 1}0000`, 'SUMMARY:Jour fixe', ...people, ...more);

const parse = (ical) => parseCalendar(ical).events;
const mine = (e) => e.attendees.find((a) => isOwn(a.address))?.status;
const key = (iso) => String(Date.parse(iso));
const set = (stored, k, v) => stored.replace(new RegExp(`^${k}:.*$`, 'm'), `${k}:${v}`);

// ── Filing an invitation ──────────────────────────────────────────────────
let filed;
{
  const { ical } = mergeRequest(null, cal('REQUEST', single(0, 10, ...alarm)), { isOwn });
  filed = answerIn(ical, { me: ME, partstat: 'ACCEPTED' });
  const [e] = parse(filed);
  assert.equal(e.uid, 'm1@org.example');
  assert.equal(e.sequence, 0);
  assert.equal(mine(e), 'ACCEPTED');
  assert.equal(e.attendees.find((a) => a.address === 'tom@org.example').status, 'ACCEPTED', 'the others keep theirs');
  assert.equal(e.alarms.length, 0, 'the organizer\'s reminder is not the reader\'s');
  assert.ok(!/^METHOD/m.test(filed), 'a stored event carries no METHOD');
  assert.match(filed.replace(/\r\n /g, ''), /ORGANIZER;CN="Petra; Org";SCHEDULE-AGENT=CLIENT:mailto:petra/, 'a scheduling server must not answer as well');
  assert.match(filed, /CN="Alex: B"/, 'quoted names survive');
  assert.match(filed, /TZID:W\. Europe Standard Time/, 'its own time zone comes along');
}
{
  const { ical } = mergeRequest(null, cal('REQUEST', single(0, 10)), { isOwn, onlyOwn: true });
  assert.deepEqual(parse(ical)[0].attendees.map((a) => a.address), [ME], 'nobody else to mail, for a server that would');
}
{
  const list = cal('REQUEST', single(0, 10)).replace(new RegExp(`mailto:${ME}`, 'g'), 'mailto:verteiler@org.example');
  const ical = answerIn(mergeRequest(null, list, { isOwn }).ical, { me: ME, partstat: 'TENTATIVE' });
  assert.equal(mine(parse(ical)[0]), 'TENTATIVE', 'invited through a mailing list');
}

// ── An update ─────────────────────────────────────────────────────────────
{
  const withReminder = filed.replace('END:VEVENT', ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT5M', 'END:VALARM', 'END:VEVENT'].join('\r\n'));
  const r = mergeRequest(withReminder, cal('REQUEST', single(1, 14, 'LOCATION:Raum 2', ...alarm)), { isOwn });
  const [e] = parse(r.ical);
  assert.equal(r.timeChanged, true);
  assert.equal(e.start.iso, '2027-01-14T13:00:00.000Z');
  assert.equal(e.location, 'Raum 2');
  assert.equal(e.sequence, 1);
  assert.equal(mine(e), 'ACCEPTED', 'the answer given stays');
  assert.deepEqual(e.alarms.map((a) => a.minutesBefore), [5], 'and so does the reminder');
  assert.equal(mergeRequest(filed, cal('REQUEST', single(1, 10, 'LOCATION:Raum 2')), { isOwn }).timeChanged, false);
}
{
  const v = (sequence, dtstamp) => ({ sequence, dtstamp });
  assert.ok(compareVersion(v(1, '20270101T000000Z'), v(2, '20260101T000000Z')) < 0, 'a smaller SEQUENCE is old, whatever its date');
  assert.ok(compareVersion(v(2, '20270102T000000Z'), v(2, '20270101T000000Z')) > 0);
  assert.equal(compareVersion(v(2, '20270102T000000Z'), v(2, '20270102T000000Z')), 0);
}

// ── A series ──────────────────────────────────────────────────────────────
const weekly = answerIn(mergeRequest(null, cal('REQUEST', series(0), oneDate(0, '11', 11)), { isOwn }).ical, { me: ME, partstat: 'ACCEPTED' });
{
  assert.equal(parse(weekly).length, 2, 'with its changed date');
  assert.ok(parse(weekly).every((e) => mine(e) === 'ACCEPTED'));
  // One date moved.
  const moved = mergeRequest(weekly, cal('REQUEST', oneDate(1, '18', 15)), { isOwn });
  assert.equal(moved.timeChanged, true);
  assert.equal(parse(moved.ical).length, 3);
  const e = parse(moved.ical).find((x) => x.recurrenceId?.iso === '2027-01-18T08:00:00.000Z');
  assert.equal(e.start.iso, '2027-01-18T14:00:00.000Z');
  assert.equal(mine(e), 'ACCEPTED');
  assert.equal(parse(moved.ical).filter((x) => !x.recurrenceId).length, 1, 'the series itself is untouched');
  // One date called off, then on again.
  const off = removeFrom(moved.ical, [key('2027-01-18T08:00:00Z')]);
  assert.equal(parse(off).length, 2);
  assert.deepEqual(parse(off)[0].exdates.map((d) => d.iso), ['2027-01-18T08:00:00.000Z']);
  assert.equal(removeFrom(off, [key('2027-01-18T08:00:00Z')]).match(/EXDATE/g).length, 1, 'twice is once');
  const back = mergeRequest(off, cal('REQUEST', oneDate(2, '18', 9)), { isOwn });
  assert.equal(parse(back.ical)[0].exdates.length, 0, 'an occurrence that is back on is not hidden');
  // Renamed as a whole: single dates stand. Moved as a whole: they do not.
  const renamed = mergeRequest(off, set(cal('REQUEST', series(3)), 'SUMMARY', 'Neuer Name'), { isOwn });
  assert.equal(renamed.timeChanged, false);
  assert.equal(parse(renamed.ical).length, 2);
  assert.equal(parse(renamed.ical)[0].exdates.length, 1);
  const shifted = mergeRequest(off, cal('REQUEST', series(3)).replace(/T090000/g, 'T120000'), { isOwn });
  assert.equal(shifted.timeChanged, true);
  assert.equal(parse(shifted.ical).length, 1);
  assert.equal(parse(shifted.ical)[0].exdates.length, 0);
  // Shortened: what is still in it stands.
  const short = mergeRequest(off, cal('REQUEST', series(3)).replace('COUNT=6', 'COUNT=2'), { isOwn });
  assert.equal(parse(short.ical).length, 2);
  assert.equal(parse(short.ical)[0].exdates.length, 0);
  assert.equal(removeFrom(weekly, ['']), null, 'the whole series');
}
{
  // Invited to one date only, with no series behind it.
  const one = answerIn(mergeRequest(null, cal('REQUEST', oneDate(0, '18', 9)), { isOwn }).ical, { me: ME, partstat: 'ACCEPTED', key: key('2027-01-18T08:00:00Z') });
  assert.equal(parse(one).length, 1);
  assert.equal(mine(parse(one)[0]), 'ACCEPTED');
  assert.equal(removeFrom(one, [key('2027-01-18T08:00:00Z')]), null);
}
{
  // An update that calls one of its dates off.
  const r = mergeRequest(weekly, cal('REQUEST', series(1), [...oneDate(1, '11', 11).slice(0, -1), 'STATUS:CANCELLED', 'END:VEVENT']), { isOwn });
  assert.equal(parse(r.ical).length, 1);
  assert.deepEqual(parse(r.ical)[0].exdates.map((d) => d.iso), ['2027-01-11T08:00:00.000Z']);
}

// ── Somebody's answer to one's own meeting ────────────────────────────────
{
  const reply = (who, partstat, rec = '') => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REPLY', ...event('SEQUENCE:0', 'DTSTAMP:20270105T080000Z', ...(rec ? [rec] : []), `ATTENDEE;PARTSTAT=${partstat}:mailto:${who}`), 'END:VCALENDAR', ''].join('\r\n');
  const status = (ical, who = 'tom@org.example', i = 0) => parse(ical)[i].attendees.find((a) => a.address === who)?.status;
  const r = recordReply(weekly, reply('Tom@Org.example', 'DECLINED'), { from: 'tom@org.example' });
  assert.equal(status(r.ical), 'DECLINED');
  assert.equal(parse(r.ical)[0].sequence, 0, 'an answer is not a change to the meeting');
  assert.equal(status(r.ical, ME), 'ACCEPTED');
  const date = recordReply(weekly, reply('tom@org.example', 'DECLINED', 'RECURRENCE-ID:20270118T080000Z'), { from: 'tom@org.example' });
  assert.equal(status(date.ical), 'ACCEPTED', 'one date only');
  assert.equal(parse(date.ical).length, 3);
  assert.equal(status(date.ical, 'tom@org.example', 2), 'DECLINED');
  assert.equal(parse(date.ical)[2].start.iso, '2027-01-18T08:00:00.000Z', 'at the time the series has');
  assert.equal(recordReply(weekly, reply('eve@evil.example', 'ACCEPTED'), { from: 'eve@evil.example' }), null, 'nobody invites themselves');
  assert.equal(recordReply(weekly, reply('tom@org.example', 'ACCEPTED'), { from: 'eve@evil.example' }), null, 'nor answers for somebody else');
  assert.equal(recordReply(weekly, reply('tom@org.example', 'ACCEPTED', 'RECURRENCE-ID:20270119T080000Z'), { from: 'tom@org.example' }), null, 'nor invents a date');
}

assert.equal(dateToShow(weekly, '', Date.parse('2027-01-20T00:00:00Z')), Date.parse('2027-01-25T08:00:00Z'), 'the next date of a series');
assert.equal(splitDoc('nothing'), null);
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
console.log('itip-apply: ok');
process.exit(0);
