// Calendar mails on an IMAP account, end to end: accepting files the meeting,
// and what the organizer changes afterwards arrives in the calendar by itself —
// but only from the organizer, and only for a meeting that is already there.
//
// Runs twice, against a calendar kept in Hmelj and against a CalDAV server.
//
//   node test/invitation-calendar-e2e-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { simpleParser } from 'mailparser';
import { startMockDav } from './mock-dav-server.js';

const ME = 'me@test.local', PASS = 'secret', PETRA = 'petra@org.example';
const FROM = Date.parse('2027-01-01T00:00:00Z'), TO = Date.parse('2027-03-01T00:00:00Z');

const ics = (method, uid, { seq = 0, stamp = seq, hour = 9, day = '14', rec = '', rrule = '', summary = 'Planung', organizer = PETRA, attendee = `PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ME}`, bare = false } = {}) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', `METHOD:${method}`, 'BEGIN:VEVENT', `UID:${uid}`, `SEQUENCE:${seq}`, `DTSTAMP:202612${10 + stamp}T080000Z`,
  ...(rec ? [`RECURRENCE-ID:${rec}`] : []), ...(bare ? [] : [`DTSTART:202701${day}T${String(hour).padStart(2, '0')}0000Z`, `DTEND:202701${day}T${hour + 1}0000Z`, `SUMMARY:${summary}`]), ...(rrule ? [`RRULE:${rrule}`] : []),
  `ORGANIZER:mailto:${organizer}`, `ATTENDEE;${attendee}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
let n = 0;
const mail = (from, method, ical, headers = []) => [...headers, `From: ${from}`, `To: ${ME}`, `Subject: Termin ${++n}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${n}.${Math.random()}@test>`,
  'MIME-Version: 1.0', `Content-Type: text/calendar; charset=utf-8; method=${method}`, '', ical].join('\r\n');

const imap = await startImap({ user: ME, pass: PASS });
const smtp = await startSmtp();
const dav = await startMockDav(await freePort());
try {
  for (const where of ['local', 'caldav']) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-invite-e2e-'));
    const app = await startHmelj({ dataDir, port: await freePort() });
    try {
      const call = api(app.base);
      await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
      const acc = await call('POST', '/api/accounts', {
        type: 'imap', label: 'Test', email: ME,
        imap: { host: '127.0.0.1', port: imap.port, secure: false, user: ME, pass: PASS, tlsRejectUnauthorized: false },
        smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: ME, pass: PASS },
        sentFolder: 'Sent', trashFolder: 'Trash',
      });
      const q = `account=${acc.id}`;
      const sync = () => call('POST', `/api/sync-now?${q}`);
      await sync(); await sync();

      const deliver = async (raw, folder = 'INBOX') => {
        const c = await imapClient({ port: imap.port, user: ME, pass: PASS });
        await c.append(folder, raw, [], new Date()); await c.logout();
        const subject = /^Subject: (.*)$/m.exec(raw)[1].trim();
        await sync();
        if (folder !== 'INBOX') await call('POST', `/api/folders/${folder}/sync-now?${q}`);
        const { messages } = await call('GET', `/api/messages/${folder}?${q}&pageSize=200`);
        return `/api/message/${folder}/${messages.find((m) => m.subject === subject).uid}`;
      };
      const card = async (at) => (await call('GET', `${at}?${q}`)).invitation;
      const answer = (at, action, sendResponse = true) => call('POST', `${at}/invitation?${q}`, { action, sendResponse });
      const agenda = async (uid) => (await call('GET', `/api/calendar/events?from=${FROM}&to=${TO}&tz=UTC`)).events.filter((e) => e.uid === uid);
      /** The change happens in the background, so it is waited for. */
      const until = async (what, check) => {
        for (let i = 0; i < 60; i++) { if (await check()) return; await sleep(100); }
        assert.fail(`${where}: ${what}`);
      };
      const mine = (e) => e.attendees.find((a) => a.address === ME)?.status;
      const at = (e) => new Date(e.start).toISOString().slice(5, 13);

      // Without a calendar the answer goes out and says that much.
      const first = await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'a@org')));
      assert.equal((await card(first)).ical, undefined, 'the raw document stays on the server');
      let r = await answer(first, 'accept');
      assert.deepEqual([r.sent, r.filed.did, r.invitation.calendar.did], [true, 'nowhere', 'nowhere']);

      if (where === 'local') await call('POST', '/api/calendars/sources', { kind: 'local', label: 'Privat' });
      else {
        const found = await call('POST', '/api/calendars/discover', { kind: 'caldav', url: dav.url, username: dav.username, password: dav.password });
        const src = await call('POST', '/api/calendars/sources', { kind: 'caldav', label: 'DAV', url: dav.url, username: dav.username, password: dav.password,
          calendars: found.collections.map((c) => ({ ...c, enabled: true, readOnly: false })) });
        await call('POST', `/api/calendars/sources/${src.id}/sync`);
      }

      // A new invitation is never filed by itself.
      const second = await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'b@org')));
      await sleep(400);
      assert.equal((await agenda('b@org')).length, 0);

      // Answered before there was a calendar: now it can be filed.
      assert.equal((await card(first)).calendar.can, 'add');
      const mails = smtp.sent.length;
      r = await call('POST', `${first}/invitation/apply?${q}`);
      assert.equal(r.filed.did, 'added');
      assert.equal(smtp.sent.length, mails, 'filing it later mails nobody');
      let [e] = await agenda('a@org');
      assert.equal(mine(e), 'ACCEPTED');
      let c = await card(first);
      assert.deepEqual([c.calendar.did, c.calendar.event.uid, c.calendar.event.start, c.answered.action], ['added', 'a@org', e.start, 'accept']);

      // Changing one's mind, both ways.
      await answer(second, 'tentative');
      assert.equal(mine((await agenda('b@org'))[0]), 'TENTATIVE');
      r = await answer(second, 'decline');
      assert.equal(r.filed.did, 'removed');
      assert.equal((await agenda('b@org')).length, 0);
      await answer(second, 'accept', false);
      assert.equal(mine((await agenda('b@org'))[0]), 'ACCEPTED');
      assert.deepEqual(smtp.sent.slice(mails).map((m) => m.to.join()), [PETRA, PETRA], 'only answers, only to the organizer');

      // The organizer moves it.
      const moved = mail(PETRA, 'REQUEST', ics('REQUEST', 'a@org', { seq: 2, hour: 14, summary: 'Planung neu' }));
      const update = await deliver(moved);
      await until('the update arrives', async () => (await agenda('a@org'))[0]?.summary === 'Planung neu');
      [e] = await agenda('a@org');
      assert.deepEqual([at(e), mine(e)], ['01-14T14', 'ACCEPTED']);
      c = await card(update);
      assert.deepEqual([c.calendar.did, c.calendar.timeChanged, c.answered, c.calendar.mine], ['updated', true, null, 'ACCEPTED'], 'asked again');
      assert.equal((await card(first)).calendar.state, 'older');

      // The same mail again, and an older one: nothing.
      await deliver(moved);
      await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'a@org', { seq: 1, hour: 7 })));
      // Somebody else, a failed sender check, the bin: nothing either.
      const forged = await deliver(mail('eve@evil.example', 'CANCEL', ics('CANCEL', 'a@org', { seq: 3 })));
      const spoofed = await deliver(mail(PETRA, 'CANCEL', ics('CANCEL', 'a@org', { seq: 3 }), ['Authentication-Results: mx.test; dmarc=fail header.from=org.example; spf=pass smtp.mailfrom=evil.example']));
      const claims = await deliver(mail('eve@evil.example', 'REQUEST', ics('REQUEST', 'a@org', { seq: 4, hour: 5, organizer: 'eve@evil.example' })));
      await deliver(mail(PETRA, 'CANCEL', ics('CANCEL', 'a@org', { seq: 3, stamp: 4 })), 'Trash');
      await sleep(600);
      [e] = await agenda('a@org');
      assert.deepEqual([at(e), mine(e)], ['01-14T14', 'ACCEPTED'], `${where}: only the organizer may change it`);
      for (const [mailAt, can, why] of [[forged, 'cancel', 'sender'], [spoofed, 'cancel', 'auth'], [claims, 'update', 'organizer']]) {
        c = await card(mailAt);
        assert.deepEqual([c.calendar.did, c.calendar.can, c.calendar.why], [null, can, why], 'offered instead');
      }
      r = await answer(claims, 'accept');
      assert.equal(r.filed.did, 'conflict', 'nor does accepting a stranger\'s copy replace it');
      assert.equal(at((await agenda('a@org'))[0]), '01-14T14');

      // Called off for real.
      const off = await deliver(mail(PETRA, 'CANCEL', ics('CANCEL', 'a@org', { seq: 5, stamp: 6, bare: true }), ['Authentication-Results: mx.test; dmarc=pass header.from=org.example']));
      await until('the cancellation arrives', async () => !(await agenda('a@org')).length);
      assert.deepEqual([(await card(off)).calendar.did, (await card(off)).calendar.event], ['removed', undefined]);
      assert.equal((await card(update)).calendar.state, 'cancelled');
      assert.equal((await answer(update, 'accept')).filed.did, 'cancelled', 'an old invitation does not bring it back');
      assert.equal((await agenda('a@org')).length, 0);

      // A series: one date moved, one called off, one declined.
      const weekly = await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 's@org', { day: '04', rrule: 'FREQ=WEEKLY;COUNT=5' })));
      await answer(weekly, 'accept');
      await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 's@org', { seq: 1, day: '12', hour: 11, rec: '20270111T090000Z' })));
      await deliver(mail(PETRA, 'CANCEL', ics('CANCEL', 's@org', { seq: 1, day: '18', rec: '20270118T090000Z' })));
      await until('single dates arrive', async () => (await agenda('s@org')).map(at).join() === '01-04T09,01-12T11,01-25T09,02-01T09');
      const one = await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 's@org', { seq: 1, day: '25', rec: '20270125T090000Z', summary: 'Mit Gast' })));
      await until('a renamed date', async () => (await agenda('s@org')).some((x) => x.summary === 'Mit Gast'));
      assert.equal((await answer(one, 'decline')).filed.did, 'removed');
      assert.deepEqual((await agenda('s@org')).map(at), ['01-04T09', '01-12T11', '02-01T09'], 'one date declined, the series stays');

      // An answer to a meeting of one's own.
      const calendarId = (await call('GET', '/api/calendars')).calendars.find((x) => x.enabled).id;
      const own = await call('POST', '/api/calendar/events', { calendarId, summary: 'Meins', start: FROM + 9 * 3600e3, end: FROM + 10 * 3600e3, attendees: [PETRA, 'tom@org.example'] });
      const before = smtp.sent.length;
      const yes = await deliver(mail(PETRA, 'REPLY', ics('REPLY', own.uid, { stamp: 20, organizer: ME, attendee: `PARTSTAT=ACCEPTED:mailto:${PETRA}`, bare: true })));
      const status = async (who) => (await agenda(own.uid))[0].attendees.find((a) => a.address === who).status;
      await until('the answer arrives', async () => (await status(PETRA)) === 'ACCEPTED');
      assert.equal((await card(yes)).calendar.did, 'replied');
      const forTom = await deliver(mail(PETRA, 'REPLY', ics('REPLY', own.uid, { stamp: 20, organizer: ME, attendee: 'PARTSTAT=DECLINED:mailto:tom@org.example', bare: true })));
      await deliver(mail('eve@evil.example', 'REPLY', ics('REPLY', own.uid, { stamp: 20, organizer: ME, attendee: 'PARTSTAT=ACCEPTED:mailto:eve@evil.example', bare: true })));
      // Nor can anybody rewrite one's own meeting by mail.
      const hijack = await deliver(mail(ME, 'REQUEST', ics('REQUEST', own.uid, { seq: 9, organizer: ME })));
      await sleep(500);
      assert.equal(await status('tom@org.example'), 'NEEDS-ACTION');
      assert.equal((await agenda(own.uid))[0].attendees.length, 2);
      assert.equal((await agenda(own.uid))[0].summary, 'Meins');
      assert.equal((await card(hijack)).calendar.can, null);
      assert.deepEqual([(await card(forTom)).calendar.can, (await card(forTom)).calendar.why], ['reply', 'sender']);
      await call('POST', `${forTom}/invitation/apply?${q}`);
      assert.equal(await status('tom@org.example'), 'DECLINED');
      assert.equal(smtp.sent.length, before, 'none of this mails anybody');

      // Taken off the list: told so, and nobody else is.
      const put = (ev, body) => call('PUT', `/api/calendar/event/${ev.calendarId}/${encodeURIComponent(ev.uid)}`, { occurrenceStart: Number(ev.recurrenceId) || ev.start, ...body });
      const since = (k) => smtp.sent.slice(k).map((m) => `${/method=(\w+)/i.exec(m.raw)?.[1]} ${m.to.join()}`).sort();
      await put((await agenda(own.uid))[0], { scope: 'all', attendees: [PETRA] });
      assert.deepEqual(since(before), ['CANCEL tom@org.example', `REQUEST ${PETRA}`]);
      const standup = await call('POST', '/api/calendar/events', { calendarId, summary: 'Runde', start: FROM + 9 * 3600e3, end: FROM + 10 * 3600e3, rrule: 'FREQ=DAILY;COUNT=4', attendees: [PETRA, 'tom@org.example'] });
      let k = smtp.sent.length;
      await put((await agenda(standup.uid))[1], { scope: 'one', attendees: [PETRA], color: '#d93025' });
      assert.deepEqual(since(k), ['CANCEL tom@org.example', `REQUEST ${PETRA}`]);
      const cancel = (await simpleParser(smtp.sent.slice(k).find((m) => /method=CANCEL/i.test(m.raw)).raw)).attachments[0].content.toString();
      assert.ok(/RECURRENCE-ID/.test(cancel) && !/RRULE/.test(cancel), 'for that one date');
      assert.deepEqual((await agenda(standup.uid)).map((x) => x.color), ['', '#d93025', '', ''], 'nor does its colour reach the others');
      k = smtp.sent.length;
      await put((await agenda(standup.uid))[2], { scope: 'future', attendees: [PETRA], color: '' });
      assert.deepEqual(since(k).filter((x) => x.includes('tom@')), ['REQUEST tom@org.example'], 'for them the series now ends earlier');

      // Somebody else's meeting, retitled here: their next update still counts.
      const theirs = await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'f@org', { seq: 1 })));
      await answer(theirs, 'accept', false);
      k = smtp.sent.length;
      for (const summary of ['Mein Titel', 'Noch einer']) await put((await agenda('f@org'))[0], { scope: 'all', summary, reminders: [15] });
      await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'f@org', { seq: 2, hour: 15 })));
      await until('the update after an edit', async () => at((await agenda('f@org'))[0]) === '01-14T15');
      assert.deepEqual((await agenda('f@org'))[0].alarms.map((x) => x.minutesBefore), [15]);

      // Moved to another calendar, as the form does it: they still find it.
      const [here] = await agenda('f@org');
      const other = (await call('POST', '/api/calendars/sources', { kind: 'local', label: 'Zweiter' })).calendars[0].id;
      const copy = await call('POST', '/api/calendar/events', { calendarId: other, summary: here.summary, start: here.start, end: here.end, copyOf: { calendarId: here.calendarId, uid: here.uid, occurrenceStart: here.start } });
      assert.equal(copy.uid, 'f@org');
      await call('DELETE', `/api/calendar/event/${here.calendarId}/${encodeURIComponent(here.uid)}?scope=all&start=${here.start}`);
      await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'f@org', { seq: 3, hour: 17 })));
      await until('the update after a move', async () => at((await agenda('f@org'))[0]) === '01-14T17');
      assert.equal((await agenda('f@org'))[0].calendarId, other);

      // Invited to two dates of a series, never to the series.
      for (const day of ['20', '21']) await answer(await deliver(mail(PETRA, 'REQUEST', ics('REQUEST', 'o@org', { day, rec: `202701${day}T090000Z` }))), 'accept', false);
      const lone = await agenda('o@org');
      assert.deepEqual(lone.map((x) => x.recurring), [false, false]);
      await put(lone[0], { scope: 'all', summary: 'Nur dieser' });
      assert.deepEqual((await agenda('o@org')).map((x) => x.summary), ['Nur dieser', 'Planung']);
      await call('DELETE', `/api/calendar/event/${lone[0].calendarId}/${encodeURIComponent('o@org')}?scope=all&start=${Number(lone[0].recurrenceId)}`);
      assert.deepEqual((await agenda('o@org')).map(at), ['01-21T09']);
      assert.equal(smtp.sent.length, k, 'none of which mails anybody');
      console.log(`  ✓ ${where}`);
    } finally {
      app.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  console.log('invitation-calendar-e2e: ok');
} catch (e) { console.error(e); process.exitCode = 1; } finally {
  await Promise.race([Promise.all([imap.close(), smtp.close(), dav.close?.()]), sleep(1000)]);
  process.exit();
}
