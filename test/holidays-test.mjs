// Holidays behind "Skip holidays": what was chosen for one year survives editing
// another one, and a date that does not exist is neither stored nor moved to the
// day after it (31 February used to be kept as 3 March).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { resolveHolidaysForYear } from '../server/holidays.js';
import { isMutedNow, workFreeDateSetFor } from '../server/schedule.js';

let failed = 0;
const check = (ok, name) => { console.log(`${ok ? '  ok ' : 'FAIL '} ${name}`); if (!ok) failed++; };

const leap = [{ id: 'x', month: 2, day: 29, name: 'Leap', workFree: true }];
check(resolveHolidaysForYear(2028, leap).some((h) => h.custom && h.date === '2028-02-29'), '29 February exists in a leap year');
check(!resolveHolidaysForYear(2027, leap).some((h) => h.custom), '29 February is no 1 March in the others');

const all = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { active: true, from: '08:00', to: '18:00' }]));
const at = (h) => new Date(2027, 9, 3, h, 0);
const workFreeDateSet = workFreeDateSetFor(2027, {}, [{ id: 'y', month: 10, day: 3, name: 'Own', workFree: true }]);
check(isMutedNow({ mode: 'scheduled', days: all, skipHolidays: true }, { now: at(12), workFreeDateSet }), 'an own holiday is quiet with "Skip holidays"');
check(!isMutedNow({ mode: 'scheduled', days: all, skipHolidays: false }, { now: at(12), workFreeDateSet }), 'and not without it');
check(isMutedNow({ mode: 'scheduled', days: all }, { now: at(18) }) && !isMutedNow({ mode: 'scheduled', days: all }, { now: at(8) }), 'from is included, to is not');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-holidays-'));
const app = await startHmelj({ dataDir, port: await freePort() });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const free = async (date) => (await call('GET', `/api/holidays?year=${date.slice(0, 4)}`)).body.find((h) => h.date === date)?.workFree;
  await call('PATCH', '/api/holidays?year=2026', { '2026-12-25': false });
  await call('PATCH', '/api/holidays?year=2027', { '2027-12-25': false });
  check(await free('2026-12-25') === false && await free('2027-12-25') === false, 'choices for two years are both kept');
  await call('PATCH', '/api/holidays?year=2027', {});
  check(await free('2026-12-25') === false && await free('2027-12-25') === true, 'resetting one year leaves the other alone');
  for (const [month, day] of [[2, 31], [4, 31], [2, 30], [0, 5], [5, 0]]) {
    check((await call('POST', '/api/holidays/custom', { month, day, name: 'Nonsense' })).status === 400, `day ${day}, month ${month} is refused`);
  }
  check((await call('POST', '/api/holidays/custom', { month: 2, day: 29, name: 'Leap' })).status === 200, '29 February is accepted');
} finally {
  app.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `\n${failed} FAILED` : '\nall ok');
process.exit(failed ? 1 : 0);
