// Was eine Benachrichtigung ist (`notice`), und dass beim Nachreichen nichts verloren geht
// (server/pushJournal.js). Die Android-App unterscheidet danach eine neue Mail von einem
// Termin, einer Erinnerung oder einer Fehlermeldung. Alles, woran sich die bisherige App und
// public/sw.js halten (`kind`, `data`, `tag`, `test`), muss dabei bleiben, wie es war.
//
// „Nicht gesendet“ und neue Mail prüfen scheduled-failed-test.mjs und push-e2e-test.mjs.
//
//   node test/push-notices-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-notices-'));
process.env.DATA_DIR = dir; process.env.CACHE_DIR = path.join(dir, 'cache');
process.env.LOG = process.env.HMELJ_TEST_LOG || 'error';
const srv = (m) => import(`../server/${m}.js`);
const session = await srv('session'), cache = await srv('cache'), push = await srv('push'), journal = await srv('pushJournal');
const snooze = await srv('snooze'), followUps = await srv('followUps'), reminders = await srv('calendarReminders');
const { parseCalendar } = await srv('icalendar');

let pass = 0, fail = 0;
const same = (a, b, m) => { if (JSON.stringify(a) === JSON.stringify(b)) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log(`  ✗ ${m}\n      ist  ${JSON.stringify(a)}\n      soll ${JSON.stringify(b)}`); } };

session.createUser('anna', 'pw-anna-12345');
const U = session.userKey('anna'), A = 'konto-1', MIN = 60e3;
const home = path.join(dir, 'users', U);
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify([{ id: A, email: 'anna@x.example', label: 'Test', sentFolder: 'Sent', draftsFolder: 'Drafts', imap: {}, smtp: {} }]));
const device = push.addAppDevice(U, { installId: 'telefon', name: 'Pixel' });
const replay = (since) => journal.missed(U, since, { deviceId: device.deviceId });
let cursor = device.cursor;
/** Was seit dem letzten Aufruf gesendet wurde, ohne die Texte. */
const sent = () => {
  const r = replay(cursor); cursor = r.cursor;
  return r.events.map(({ payload: { title, body, icon, actions, sentAt, unreadTotal, catchUp, testId, ...rest } }) => (title && body !== undefined ? rest : { title, body, rest }));
};

try {
  console.log('jede Meldung sagt, was sie ist');
  let moved = () => ({ uid: 99, folder: 'INBOX' });
  snooze.setHooks({ wakeMove: async () => moved() });
  const put = () => snooze.remember(U, { accountId: A, ownerUsername: 'anna', fromFolder: 'INBOX', snoozeFolder: 'Snoozed', uid: 12, messageId: '<z@x>', subject: 'Angebot', fromName: 'Ben', wakeAt: Date.now() });
  let z = put();
  await snooze.runFor(U, { now: Date.now() + 1000 });
  same(sent(), [{ notice: 'returned', tag: `hmelj-snooze-${z.id}`, data: { accountId: A, folder: 'INBOX', uid: 99, kind: 'snooze', messageId: '<z@x>' } }], 'Zurückgestellte ist wieder da');
  moved = () => { throw new Error('Connection reset'); };
  z = put();
  for (let i = 0; i < 30 && snooze.list(U).length; i++) await snooze.runFor(U, { now: snooze.list(U)[0].wakeAt + 1000 });
  same(sent(), [{ notice: 'return-failed', tag: `hmelj-snooze-fail-${z.id}`, data: {} }], 'Zurückgestellte konnte nicht zurückkommen');

  const rec = followUps.register(U, U, { messageId: '<f@x>', followUpDays: 3, subject: 'Rechnung', to: 'ben@x.example' }, A);
  fs.writeFileSync(path.join(home, 'follow-ups', `${rec.id}.json`), JSON.stringify({ ...rec, dueAt: Date.now() - 1000 }));
  await followUps.__test.pass();
  same(sent(), [{ notice: 'followup', tag: 'hmelj-followup', kind: 'followup', data: { kind: 'followup' } }], 'noch keine Antwort');

  const CAL = '11111111-1111-4111-8111-111111111111', SRC = '22222222-2222-4222-8222-222222222222';
  fs.writeFileSync(path.join(home, 'calendar-sources.json'), JSON.stringify([{ id: SRC, kind: 'caldav', label: 'K', url: 'https://x.example/', username: 'u', enabled: true,
    calendars: [{ id: CAL, href: '/c/', url: 'https://x.example/c/', displayName: 'Arbeit', color: '#000', readOnly: true, enabled: true, visible: true, defaultReminder: null, followQuietHours: false, ctag: '', syncToken: '', lastSyncAt: 0, lastError: '', count: 0 }] }]));
  await reminders.runFor(U, { now: Date.now() });
  const start = Math.ceil(Date.now() / MIN) * MIN + 15 * MIN, stamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const ical = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:treffen', 'SUMMARY:Treffen', `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 60 * MIN)}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  cache.upsertCalendarEvents([{ user_key: U, source_id: SRC, calendar_id: CAL, uid: 'treffen', recurrence_id: '', href: '/c/t.ics', etag: '"1"', dtstart_ms: start, dtend_ms: start + 60 * MIN, all_day: 0,
    until_ms: null, rrule: null, summary: 'Treffen', json: JSON.stringify(parseCalendar(ical).events[0]), ical, updated_at: Date.now() }]);
  await reminders.runFor(U, { now: start - 15 * MIN });
  const calendar = { notice: 'calendar', kind: 'calendar', tag: `hmelj-cal-${CAL}-treffen-${start}`, data: { calendarId: CAL, uid: 'treffen', start, kind: 'calendar' } };
  same(sent(), [calendar], 'ein Termin');

  await push.sendTest(U);
  same(sent(), [{ notice: 'test', tag: 'hmelj-test', test: true, data: {} }], 'die Testmeldung');

  console.log('\nnachreichen');
  const arrive = (uid) => cache.upsertMessages(U, A, 'INBOX', null, [{ uid, subject: `M${uid}`, from: { address: 'x@y.z' }, date: new Date().toISOString(), seen: false, messageId: `<m${uid}@x>` }]);
  const mail = (uid) => { arrive(uid); return push.sendPushToUser(U, { notice: 'mail', title: 'Ben', body: `M${uid}`, tag: `m${uid}`, data: { accountId: A, folder: 'INBOX', uid } }, { owner: U, messageId: `<m${uid}@x>` }); };
  const failed = (tag, data, notice = 'send-failed') => push.sendPushToUser(U, { notice, title: 'Nicht gesendet', body: tag, tag, data });
  const term = (tag) => push.sendPushToUser(U, { ...calendar, title: 'Treffen', body: tag, tag });
  const names = (r) => r.events.map((e) => (e.payload.tag === 'hmelj-catchup' ? `+${parseInt(e.payload.body, 10)}` : e.payload.tag));
  const rising = (r) => r.events.every((e, i, all) => !i || e.seq > all[i - 1].seq);

  await failed('f1', { accountId: A, folder: 'Drafts', uid: 7 }); await term('t1');
  for (let i = 1; i <= 4; i++) await mail(i);
  await failed('f2', { kind: 'scheduled' }, 'scheduled-failed'); await term('t2');
  for (let i = 5; i <= 9; i++) await mail(i);
  await failed('f3', { accountId: A, folder: 'Drafts', uid: 8 });
  let r = replay(cursor);
  same(names(r), ['f1', 't1', '+4', 'f2', 't2', 'm5', 'm6', 'm7', 'm8', 'm9', 'f3'], 'neun Mails: die ältesten vier als eine Zeile, Termine und Fehlermeldungen alle einzeln');
  same([rising(r), r.events.find((e) => e.payload.tag === 'hmelj-catchup').payload.notice], [true, 'more'], '  nach Nummer, auch die Zeile');
  // Wie die App: was unter der zuletzt gesehenen Nummer liegt, kennt sie schon.
  let at = cursor; const shown = r.events.filter((e) => e.seq > at && (at = e.seq));
  same(shown.length, r.events.length, '  ein Gerät, das sich an die Nummern hält, zeigt alles');

  cursor = r.cursor;
  for (let i = 101; i <= 103; i++) await mail(i);
  await failed('f4', { accountId: A, folder: 'Drafts', uid: 9 }); await term('t4');
  r = replay(cursor);
  same(names(r), ['m101', 'm102', 'm103', 'f4', 't4'], 'bis fünf Mails: keine Zeile');

  cursor = r.cursor;
  await failed('f5', {}); await term('t5');
  for (let i = 200; i < 320; i++) await mail(i);
  r = replay(cursor);
  same([names(r).filter((n) => !/^\+/.test(n)), rising(r)], [['f5', 't5', 'm315', 'm316', 'm317', 'm318', 'm319'], true], 'auch hundertzwanzig Mails danach verdrängen sie nicht');
  same(JSON.parse(fs.readFileSync(path.join(home, 'push-journal.json'), 'utf8')).entries.length, 100, '  und der Verlauf bleibt begrenzt');

  // Von vor dem Update: noch ohne `notice`.
  cursor = r.cursor;
  for (let i = 400; i < 407; i++) { arrive(i); await push.sendPushToUser(U, { title: 'Ben', body: 'x', tag: `m${i}`, data: { accountId: A, folder: 'INBOX', uid: i } }, { owner: U, messageId: `<m${i}@x>` }); }
  same(names(replay(cursor)), ['+2', 'm402', 'm403', 'm404', 'm405', 'm406'], 'Einträge von früher werden wie früher zusammengefasst');
} catch (e) { fail++; console.log(e); } finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
