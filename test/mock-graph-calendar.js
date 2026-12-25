// The calendar half of the mock Graph server: one calendar, series masters that
// are expanded for calendarView, and occurrences with ids of their own.
//
// Strict about the two things that matter for writing: a PATCH on an occurrence
// changes that one and refuses a recurrence, and a master's rule has to fit its
// start — Graph refuses a Monday rule on a series that begins on a Wednesday.
import { fromGraph } from '../server/recurrenceMap.js';
import { expand } from '../server/rrule.js';
import { instantToWall } from '../server/icalendar.js';

const ms = (d) => Date.parse(`${d.dateTime.slice(0, 19)}Z`);
const at = (t) => ({ dateTime: `${new Date(t).toISOString().slice(0, 19)}.0000000`, timeZone: 'UTC' });
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function startMockCalendar(mkId) {
  const CAL = mkId('calendar');
  const events = new Map();   // masters and one-offs by id
  const single = new Map();   // occurrence id -> what was changed about it
  const requests = [];
  const notFound = { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } } };
  const bad = (message) => ({ status: 400, body: { error: { code: 'ErrorInvalidRequest', message } } });

  const occurrencesOf = (e, from, to) => {
    const start = ms(e.start), length = ms(e.end) - start;
    return expand({ start: instantToWall(start, 'UTC'), zone: 'UTC', rrule: fromGraph(e.recurrence) }, { from, to }).map((t) => {
      const id = `${e.id}.${t}`;
      const own = single.get(id);
      const { recurrence, ...rest } = e;
      return own?.gone ? null : { ...rest, start: at(t), end: at(t + length), ...own, id, seriesMasterId: e.id, type: own ? 'exception' : 'occurrence' };
    }).filter(Boolean);
  };
  const find = (id) => {
    if (events.has(id)) return events.get(id);
    const [master, t] = [id.slice(0, id.lastIndexOf('.')), Number(id.slice(id.lastIndexOf('.') + 1))];
    return events.has(master) ? occurrencesOf(events.get(master), t, t + 1).find((o) => o.id === id) : null;
  };
  const misfit = (e) => {
    if (!e.recurrence) return null;
    const { pattern, range } = e.recurrence;
    if (pattern.type === 'weekly' && !pattern.daysOfWeek?.includes(DAYS[new Date(ms(e.start)).getUTCDay()])) return bad('The recurrence pattern does not fit the start.');
    if (range.startDate !== e.start.dateTime.slice(0, 10)) return bad('The recurrence range does not begin at the start.');
    return null;
  };
  const add = (body) => {
    const id = mkId('event');
    const e = { iCalUId: id, bodyPreview: String(body.body?.content || '').slice(0, 255), isAllDay: false, attendees: [], showAs: 'busy', ...body, id, type: body.recurrence ? 'seriesMaster' : 'singleInstance' };
    events.set(id, e);
    return e;
  };

  function handle(method, p, q, bodyText) {
    if (!/^\/me\/(calendars|events)/.test(p)) return null;
    const body = bodyText ? JSON.parse(bodyText) : null;
    requests.push({ method, path: p, body });
    if (method === 'GET' && p === '/me/calendars') return { status: 200, body: { value: [{ id: CAL, name: 'Kalender', canEdit: true, isDefaultCalendar: true }] } };
    if (method === 'GET' && p.endsWith('/calendarView')) {
      const from = Date.parse(q.get('startDateTime')), to = Date.parse(q.get('endDateTime'));
      return { status: 200, body: { value: [...events.values()].flatMap((e) => (e.recurrence ? occurrencesOf(e, from, to) : [e])).filter((e) => ms(e.end) > from && ms(e.start) < to) } };
    }
    if (method === 'POST' && p.endsWith('/events')) return misfit(body) || { status: 201, body: add(body) };
    const id = /^\/me\/events\/(.+)$/.exec(p)?.[1];
    const e = id && find(id);
    if (!e) return notFound;
    if (method === 'GET') return { status: 200, body: e };
    if (method === 'DELETE') { if (e.seriesMasterId) single.set(id, { gone: true }); else events.delete(id); return { status: 204, body: null }; }
    if (e.seriesMasterId) {
      if ('recurrence' in body) return bad('An occurrence cannot carry a recurrence.');
      single.set(id, { ...single.get(id), ...body });
      return { status: 200, body: find(id) };
    }
    const next = { ...e, ...body };
    const refused = misfit(next);
    if (refused) return refused;
    events.set(id, next);
    return { status: 200, body: next };
  }
  return { handle, add, events, requests, id: CAL };
}
