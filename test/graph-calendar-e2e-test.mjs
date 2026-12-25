// A Microsoft calendar, end to end against the mock: the series is known to be
// one, and "all events" changes the series rather than cutting it off at the
// occurrence that happened to be open.
//
//   node test/graph-calendar-e2e-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHmelj, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-graph-cal-'));
const graph = await startMockGraph(await freePort());
const oauth = await startMockOAuth(await freePort());
fs.writeFileSync(path.join(dataDir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));
const app = await startHmelj({ dataDir, port: await freePort(), extraEnv: { HMELJ_GRAPH_BASE: graph.base } });
try {
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  const flow = await call('POST', '/api/oauth/start', { provider: 'microsoft', email: 'me@outlook.example' });
  await fetch((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
  const acc = await call('POST', '/api/accounts', { type: 'graph', label: 'Outlook', email: 'me@outlook.example', senderName: 'Ich', graph: { state: flow.state } });

  // What a device that keeps the whole account asks for (offlineAll.js).
  const { uids } = await call('GET', `/api/messages/INBOX/ids?account=${acc.id}`);
  const page = await call('GET', `/api/messages/INBOX?account=${acc.id}`);
  const given = await call('POST', `/api/messages/INBOX/rows?account=${acc.id}`, { uids: [...uids, 'not-there'] });
  assert.ok(uids.length > 0 && uids.length === page.total, 'every id of a folder');
  assert.deepEqual(given.messages.map((m) => [m.uid, m.subject]), uids.map((uid) => [uid, page.messages.find((m) => m.uid === uid).subject]), 'and the rows of given ids');

  // A Monday, 8:00 UTC, five weeks back: the series is well under way.
  const DAY = 86400000, WEEK = 7 * DAY, HOUR = 3600000;
  const today = new Date(); today.setUTCHours(8, 0, 0, 0);
  const first = today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY - 5 * WEEK;
  const stamp = (t) => ({ dateTime: `${new Date(t).toISOString().slice(0, 19)}.0000000`, timeZone: 'UTC' });
  const series = graph.calendar.add({
    subject: 'Standup', start: stamp(first), end: stamp(first + HOUR), body: { contentType: 'text', content: 'Lange Notiz' },
    recurrence: { pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' }, range: { type: 'noEnd', startDate: new Date(first).toISOString().slice(0, 10) } },
  });
  const found = await call('POST', '/api/calendars/discover', { kind: 'graph', accountId: acc.id });
  const src = await call('POST', '/api/calendars/sources', { kind: 'graph', label: 'Outlook', accountId: acc.id, calendars: found.collections.map((c) => ({ ...c, enabled: true })) });
  await call('POST', `/api/calendars/sources/${src.id}/sync`);

  const from = first - WEEK, to = first + 8 * WEEK;
  const list = async () => (await call('GET', `/api/calendar/events?from=${from}&to=${to}&tz=UTC`)).events;
  const put = (ev, body) => call('PUT', `/api/calendar/event/${ev.calendarId}/${encodeURIComponent(ev.uid)}`, { occurrenceStart: ev.start, zone: 'UTC', ...body });
  let evs = await list();
  assert.equal(evs.length, 8);
  assert.ok(evs.every((e) => e.recurring && !e.rrule && e.seriesId === undefined), 'marked as a series, though the rule is not known');

  // All events, from the fourth: a new title and an hour later.
  await put(evs[3], { scope: 'all', summary: 'Runde', start: evs[3].start + HOUR, end: evs[3].end + HOUR, color: '#d93025' });
  let master = graph.calendar.events.get(series.id);
  assert.deepEqual([master.subject, master.start.dateTime.slice(0, 19), !!master.recurrence], ['Runde', stamp(first + HOUR).dateTime.slice(0, 19), true]);
  assert.equal(master.body.content, 'Lange Notiz', 'the notes, of which only a preview is known here, are left alone');
  evs = await list();
  assert.equal(evs.length, 8, 'nothing before the open occurrence is lost');
  assert.ok(evs.every((e) => e.color === '#d93025'), 'the colour is the series\'');

  // One of them, dragged to Wednesday and coloured.
  await put(evs[2], { scope: 'one', start: evs[2].start + 2 * DAY, end: evs[2].end + 2 * DAY, color: '#0b57d0' });
  evs = await list();
  assert.deepEqual(evs.map((e) => e.color === '#0b57d0'), evs.map((_, i) => i === 2));
  assert.equal(evs[2].start, first + 2 * WEEK + 2 * DAY + HOUR);

  // From the sixth on, dragged a day on: a new series, with its content.
  await put(evs[5], { scope: 'future', start: evs[5].start + DAY, end: evs[5].end + DAY });
  evs = await list();
  assert.deepEqual(evs.map((e) => new Date(e.start).getUTCDay()), [1, 1, 3, 1, 1, 2, 2, 2]);
  const tail = [...graph.calendar.events.values()].find((e) => e.id !== series.id);
  assert.deepEqual([tail.subject, tail.body.content], ['Runde', 'Lange Notiz']);
  assert.equal(evs[6].color, '#d93025', 'which keeps its colour');

  await call('DELETE', `/api/calendar/event/${evs[6].calendarId}/${encodeURIComponent(evs[6].uid)}?scope=all&start=${evs[6].start}`);
  assert.equal((await list()).length, 5, 'and deleting all of it deletes the series');
  console.log('graph-calendar-e2e: ok');
} catch (e) { console.error(e, app.out?.slice?.(-5)); process.exitCode = 1; } finally {
  app.close();
  await Promise.race([Promise.all([graph.close(), oauth.close?.()]), sleep(500)]);
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit();
}
