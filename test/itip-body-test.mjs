// What the text of an invitation says about WHEN (server/itip.js) — the part a
// recipient reads whose mail program knows nothing of calendars.
//
//   node test/itip-body-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-itip-'));
process.env.DATA_DIR = TMP;
const { humanBody } = await import('../server/itip.js');
const { parseCalendar } = await import('../server/icalendar.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const when = (lang, start, end, tz) => {
  const ev = parseCalendar(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:a', `DTSTART${start}`, `DTEND${end}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')).events[0];
  return humanBody(lang, 'REQUEST', ev, null, tz).split('\n')[2].replace(/[\u2009\u202f\u00a0]/g, ' ');
};

let s = when('de', ';TZID=Europe/Berlin:20270326T173000', ';TZID=Europe/Berlin:20270326T183000', null);
ok(/^Wann: Freitag, 26\. März 2027/.test(s) && /17:30 ?– ?18:30/.test(s) && s.includes('(Europe/Berlin)'), 'on the event\'s own clock, in the sender\'s language', s);
s = when('de', ':20270326T163000Z', ':20270326T173000Z', 'Europe/Berlin');
ok(/17:30 ?– ?18:30/.test(s), 'a UTC time on the sender\'s clock', s);
s = when('de', ';VALUE=DATE:20270326', ';VALUE=DATE:20270327', null);
ok(s === 'Wann: Freitag, 26. März 2027 (Ganztägig)', 'one whole day is one date', s);
s = when('de', ';VALUE=DATE:20270326', ';VALUE=DATE:20270329', null);
ok(/26\..*28\. März 2027/.test(s) && !s.includes('29'), 'several end on the last one, not the day after', s);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
