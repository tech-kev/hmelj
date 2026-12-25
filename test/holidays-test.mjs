// Holidays behind "Skip holidays": what was chosen for one year survives editing
// another one, and a date that does not exist is neither stored nor moved to the
// day after it (31 February used to be kept as 3 March). And whose holidays they
// are: the German ones per state against the official dates of 2026–2030, and who
// gets which calendar without having chosen one.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startHmelj, freePort } from './filter-e2e-harness.mjs';
import { resolveHolidaysForYear, getHolidaysForYear, normalizeRegion, defaultRegion, GERMAN_STATES } from '../server/holidays.js';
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

/* ---------- Germany, against published dates ---------- */
const de = (year, state = '') => getHolidaysForYear(year, { country: 'DE', state });
const free = (year, state) => de(year, state).filter((h) => h.workFreeDefault).map((h) => h.date.slice(5));
const same = (a, b, name) => check(JSON.stringify(a) === JSON.stringify(b), `${name}${JSON.stringify(a) === JSON.stringify(b) ? '' : `\n       is  ${a}\n       not ${b}`}`);
// [Karfreitag, Ostersonntag, Ostermontag, Christi Himmelfahrt, Pfingstsonntag, Pfingstmontag, Fronleichnam, Buß- und Bettag]
const MOVABLE = {
  2026: ['04-03', '04-05', '04-06', '05-14', '05-24', '05-25', '06-04', '11-18'],
  2027: ['03-26', '03-28', '03-29', '05-06', '05-16', '05-17', '05-27', '11-17'],
  2028: ['04-14', '04-16', '04-17', '05-25', '06-04', '06-05', '06-15', '11-22'],
  2029: ['03-30', '04-01', '04-02', '05-10', '05-20', '05-21', '05-31', '11-21'],
  2030: ['04-19', '04-21', '04-22', '05-30', '06-09', '06-10', '06-20', '11-20'],
};
// What each state has on top of the nine nationwide ones; F = Fronleichnam,
// O = Easter and Whit Sunday, B = Buß- und Bettag.
const EXTRA = {
  BW: ['01-06', 'F', '11-01'], BY: ['01-06', 'F', '08-15', '11-01'], BE: ['03-08'], BB: ['O', '10-31'],
  HB: ['10-31'], HH: ['10-31'], HE: ['F'], MV: ['03-08', '10-31'], NI: ['10-31'], NW: ['F', '11-01'],
  RP: ['F', '11-01'], SL: ['F', '08-15', '11-01'], SN: ['10-31', 'B'], ST: ['01-06', '10-31'], SH: ['10-31'], TH: ['09-20', '10-31'],
};
same(Object.keys(EXTRA).sort(), Object.keys(GERMAN_STATES).sort(), 'all sixteen states');
for (const [year, [fri, sun, mon, asc, whit, whitMon, corpus, repent]] of Object.entries(MOVABLE)) {
  const base = ['01-01', fri, mon, '05-01', asc, whitMon, '10-03', '12-25', '12-26'];
  same(free(+year), [...base].sort(), `${year}: the nine nationwide holidays`);
  const wrong = Object.entries(EXTRA).filter(([state, extra]) => {
    const want = [...base, ...extra.flatMap((x) => ({ F: [corpus], O: [sun, whit], B: [repent] })[x] || [x])];
    if (state === 'BE' && year === '2028') want.push('06-17'); // the one-off of Berlin's holiday act
    return JSON.stringify(free(+year, state)) !== JSON.stringify(want.sort());
  }).map(([state]) => `${state}: ${free(+year, state)}`);
  check(!wrong.length, `${year}: every state has exactly its own${wrong.length ? ' — ' + wrong.join(' | ') : ''}`);
}
{
  const partly = (state) => de(2026, state).filter((h) => h.note).map((h) => `${h.name}:${h.workFreeDefault}`);
  same(partly('BY'), ['Augsburger Friedensfest:false', 'Mariä Himmelfahrt:true'], 'Bavaria: the ones only some places have are marked');
  same([partly('SN'), partly('TH'), partly('NW')], [['Fronleichnam:false'], ['Fronleichnam:false'], []], 'and Fronleichnam in Saxony and Thuringia');
  const set = workFreeDateSetFor(2026, { '2026-08-08': true, '2026-08-15': false }, [], { country: 'DE', state: 'BY' });
  check(set.has('2026-08-08') && !set.has('2026-08-15'), 'both can be switched the other way');
}
{
  const rule = { mode: 'scheduled', days: all, skipHolidays: true };
  const noon = (region) => isMutedNow(rule, { now: new Date(2026, 10, 18, 12), workFreeDateSet: workFreeDateSetFor(2026, {}, [], region) });
  check(noon({ country: 'DE', state: 'SN' }) && !noon({ country: 'DE', state: 'NW' }) && !noon({ country: 'none', state: '' }), 'Buß- und Bettag is quiet in Saxony only');
  check(getHolidaysForYear(2026, { country: 'SI' }).some((h) => h.date === '2026-02-08') && !getHolidaysForYear(2026, null).length, 'Slovenia as before, and none is none');
}
same([normalizeRegion({ country: 'DE', state: 'XX' }), normalizeRegion({ country: 'FR' }), normalizeRegion(null), normalizeRegion({ country: 'DE', state: 'constructor' })], [null, null, null, null], 'an unknown country or state is refused');
same(normalizeRegion({ country: 'SI', state: 'BY' }), { country: 'SI', state: '' }, 'a state belongs to Germany');
same(['de', 'sl', 'en', 'fr', undefined].map((l) => defaultRegion(l).country), ['DE', 'SI', 'none', 'none', 'none'], 'the language picks the calendar until somebody does');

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
  const workFree = async (date) => (await call('GET', `/api/holidays?year=${date.slice(0, 4)}`)).body.find((h) => h.date === date)?.workFree;
  const region = async () => { const { country, state } = (await call('GET', '/api/holidays/region')).body; return country + state; };
  const file = (name) => path.join(dataDir, 'users', userDir, name + '.json');
  const first = await region();
  const [userDir] = fs.readdirSync(path.join(dataDir, 'users'));
  check(first === 'none', 'English: no calendar until one is chosen');
  await call('PUT', '/api/settings', { language: 'de' });
  check(await region() === 'DE', 'German: Germany, nationwide');
  fs.writeFileSync(file('holiday-overrides'), '{"2026-02-08":false}');
  check(await region() === 'SI', 'who had changed a Slovenian holiday keeps Slovenia');
  fs.rmSync(file('holiday-overrides'));
  fs.writeFileSync(file('accounts'), JSON.stringify([{ id: 'x', type: 'graph', graph: {}, disabled: true, label: 'X', email: 'x@example.org', notificationSchedule: { mode: 'scheduled', days: {}, skipHolidays: true } }]));
  check(await region() === 'SI', 'as does who had ticked "Skip Slovenian national holidays"');
  fs.writeFileSync(file('accounts'), JSON.stringify([{ id: 'x', type: 'graph', graph: {}, disabled: true, label: 'X', email: 'x@example.org' }]));
  await call('PATCH', '/api/accounts/x', { notificationSchedule: { mode: 'scheduled', days: {}, skipHolidays: true } });
  check(await region() === 'DE', 'but ticking it now does not turn Germany into Slovenia');
  check((await call('PUT', '/api/holidays/region', { country: 'DE', state: 'XX' })).status === 400, 'an unknown state is refused');
  await call('PATCH', '/api/holidays?year=2026', { '2026-05-01': false });
  await call('PUT', '/api/holidays/region', { country: 'DE', state: 'BY' });
  check(await region() === 'DEBY' && await workFree('2026-01-06') === true && await workFree('2026-05-01') === false, 'a chosen state is kept and answered, with the choices already made');
  await call('PATCH', '/api/holidays?year=2026', { '2026-08-08': true });
  await call('PUT', '/api/holidays/region', { country: 'DE', state: 'HE' });
  await call('PATCH', '/api/holidays?year=2026', {});
  await call('PUT', '/api/holidays/region', { country: 'DE', state: 'BY' });
  check(await workFree('2026-08-08') === true && await workFree('2026-05-01') === true, 'saving under one calendar leaves days only another one has alone');

  await call('PATCH', '/api/holidays?year=2026', { '2026-12-25': false });
  await call('PATCH', '/api/holidays?year=2027', { '2027-12-25': false });
  check(await workFree('2026-12-25') === false && await workFree('2027-12-25') === false, 'choices for two years are both kept');
  await call('PATCH', '/api/holidays?year=2027', {});
  check(await workFree('2026-12-25') === false && await workFree('2027-12-25') === true, 'resetting one year leaves the other alone');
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
