// Hmelj — public holiday calendars: Germany (nationwide or one of its 16 states),
// Slovenia, or none. Pure calendar module: no I/O, no external date library (none
// exists anywhere in this project — see server/schedule.js for the
// notification-scheduler logic that consumes this). Which calendar applies to a user
// is normalizeRegion()/defaultRegion() below; store.js keeps the choice.
//
// Two categories, both surfaced in the Scheduler UI's holidays list: work-free (dela
// prost dan — a real paid day off) and non-work-free "state holidays"/observances
// (praznik, ni dela prost dan). Only work-free ones make sense for a default "skip
// notifications on holidays" toggle, but the user can flip any individual holiday's
// work-free flag (see server/store.js's getHolidayOverrides()) — e.g. to also treat a
// non-work-free observance as quiet, or to NOT skip a work-free day they still want
// notified on.

/** Easter Sunday (Western/Gregorian) for a given year, via the Anonymous Gregorian
 *  algorithm (aka Meeus/Jones/Butcher) — integer arithmetic only, accurate for any
 *  Gregorian-calendar year. Returns a UTC-midnight Date.
 *  Verified for 2026: returns April 5 — matches independently-sourced references. */
export function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3 = March, 4 = April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function addDays(date, n) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + n);
  return d;
}

function ymd(date) {
  return date.toISOString().slice(0, 10);
}

const fixed = (year, month, day) => ymd(new Date(Date.UTC(year, month - 1, day)));
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

// Slovenia. The 12 non-Easter-derived work-free days (dela prost dan), fixed month/day every
// year. These 12 + Easter Sunday + Easter Monday + Whit Sunday (Pentecost) = 15,
// which matches the official "15 paid work-free days per calendar year" figure.
const SI_FIXED_HOLIDAYS = [
  { month: 1, day: 1, name: 'Novo leto' },
  { month: 1, day: 2, name: 'Novo leto' },
  { month: 2, day: 8, name: 'Prešernov dan, slovenski kulturni praznik' },
  { month: 4, day: 27, name: 'Dan upora proti okupatorju' },
  { month: 5, day: 1, name: 'Praznik dela' },
  { month: 5, day: 2, name: 'Praznik dela' },
  { month: 6, day: 25, name: 'Dan državnosti' },
  { month: 8, day: 15, name: 'Marijino vnebovzetje' },
  { month: 10, day: 31, name: 'Dan reformacije' },
  { month: 11, day: 1, name: 'Dan spomina na mrtve' },
  { month: 12, day: 25, name: 'Božič' },
  { month: 12, day: 26, name: 'Dan samostojnosti in enotnosti' },
];

// Official state holidays that are NOT work-free (praznik, ni dela prost dan) —
// gathered from public sources but NOT fully cross-verified against the authoritative
// legal text (Zakon o praznikih in dela prostih dnevih v RS) as of this writing.
// Cosmetic risk only: workFreeDefault is always false for these, so they never factor
// into "skip holidays" notification gating even if a date below is slightly off — only
// the informational list shown in the Scheduler UI would show a wrong date. VERIFY DATE
// against an authoritative source before treating any of these as certain.
const SI_OBSERVANCES = [
  { month: 6, day: 8, name: 'Dan Primoža Trubarja' }, // VERIFY DATE
  { month: 8, day: 17, name: 'Dan združitve prekmurskih Slovencev z matičnim narodom' }, // VERIFY DATE
  { month: 9, day: 15, name: 'Vrnitev Primorske k matični domovini' }, // VERIFY DATE
  { month: 9, day: 23, name: 'Dan slovenskega športa' }, // VERIFY DATE
  { month: 10, day: 25, name: 'Dan suverenosti' }, // VERIFY DATE
  { month: 11, day: 10, name: 'Dan slovenske znanosti' }, // VERIFY DATE
  { month: 11, day: 23, name: 'Dan Rudolfa Maistra' }, // VERIFY DATE
];

function slovenianHolidays(year) {
  const easter = easterSunday(year);
  return [
    ...SI_FIXED_HOLIDAYS.map((h) => ({ date: fixed(year, h.month, h.day), name: h.name, workFreeDefault: true })),
    { date: ymd(easter), name: 'Velika noč', workFreeDefault: true },
    { date: ymd(addDays(easter, 1)), name: 'Velikonočni ponedeljek', workFreeDefault: true },
    { date: ymd(addDays(easter, 49)), name: 'Binkošti', workFreeDefault: true },
    ...SI_OBSERVANCES.map((h) => ({ date: fixed(year, h.month, h.day), name: h.name, workFreeDefault: false })),
  ];
}

/** The German states, by the code ISO 3166-2 gives them. */
export const GERMAN_STATES = {
  BW: 'Baden-Württemberg', BY: 'Bayern', BE: 'Berlin', BB: 'Brandenburg', HB: 'Bremen', HH: 'Hamburg',
  HE: 'Hessen', MV: 'Mecklenburg-Vorpommern', NI: 'Niedersachsen', NW: 'Nordrhein-Westfalen',
  RP: 'Rheinland-Pfalz', SL: 'Saarland', SN: 'Sachsen', ST: 'Sachsen-Anhalt', SH: 'Schleswig-Holstein', TH: 'Thüringen',
};

// The statutory holidays of Germany. `day` is [month, day], or a number of days
// after Easter Sunday, or a function of the year. Without `states` it applies
// nationwide. `partly` lists states where it is one only in some municipalities:
// `free` says whether it starts out as work-free there (the majority of places
// have it) and `note` is what the settings page says beside it — an English i18n
// key; the names stay German in every language, as the Slovenian ones stay
// Slovenian.
const DE_HOLIDAYS = [
  { name: 'Neujahr', day: [1, 1] },
  { name: 'Heilige Drei Könige', day: [1, 6], states: ['BW', 'BY', 'ST'] },
  { name: 'Internationaler Frauentag', day: [3, 8], states: ['BE', 'MV'] },
  { name: 'Karfreitag', day: -2 },
  // Easter and Whit Sunday are Sundays like any other in the law of every state but one.
  { name: 'Ostersonntag', day: 0, states: ['BB'] },
  { name: 'Ostermontag', day: 1 },
  { name: 'Tag der Arbeit', day: [5, 1] },
  { name: 'Christi Himmelfahrt', day: 39 },
  { name: 'Pfingstsonntag', day: 49, states: ['BB'] },
  { name: 'Pfingstmontag', day: 50 },
  // Once only, by Berlin's holiday act: 75 years since the uprising of 1953.
  { name: '75. Jahrestag des Volksaufstands in der DDR', day: [6, 17], states: ['BE'], only: 2028 },
  { name: 'Fronleichnam', day: 60, states: ['BW', 'BY', 'HE', 'NW', 'RP', 'SL'],
    partly: { SN: { free: false, note: 'only in some Catholic municipalities' }, TH: { free: false, note: 'only in some Catholic municipalities' } } },
  { name: 'Augsburger Friedensfest', day: [8, 8], states: [], partly: { BY: { free: false, note: 'only in the city of Augsburg' } } },
  { name: 'Mariä Himmelfahrt', day: [8, 15], states: ['SL'], partly: { BY: { free: true, note: 'only in mostly Catholic municipalities' } } },
  { name: 'Weltkindertag', day: [9, 20], states: ['TH'] },
  { name: 'Tag der Deutschen Einheit', day: [10, 3] },
  { name: 'Reformationstag', day: [10, 31], states: ['BB', 'HB', 'HH', 'MV', 'NI', 'SH', 'SN', 'ST', 'TH'] },
  { name: 'Allerheiligen', day: [11, 1], states: ['BW', 'BY', 'NW', 'RP', 'SL'] },
  { name: 'Buß- und Bettag', day: repentanceDay, states: ['SN'] },
  { name: '1. Weihnachtstag', day: [12, 25] },
  { name: '2. Weihnachtstag', day: [12, 26] },
];

/** Buß- und Bettag: the Wednesday before 23 November, so 16–22 November. */
function repentanceDay(year) {
  const last = new Date(Date.UTC(year, 10, 22));
  return ymd(addDays(last, -((last.getUTCDay() - 3 + 7) % 7)));
}

function germanHolidays(year, state) {
  const easter = easterSunday(year);
  const list = [];
  for (const h of DE_HOLIDAYS) {
    if (h.only && h.only !== year) continue;
    const partly = h.partly?.[state];
    if (h.states && !h.states.includes(state) && !partly) continue;
    const date = typeof h.day === 'function' ? h.day(year)
      : Array.isArray(h.day) ? fixed(year, ...h.day) : ymd(addDays(easter, h.day));
    list.push({ date, name: h.name, workFreeDefault: partly ? partly.free : true, ...(partly ? { note: partly.note } : {}) });
  }
  return list;
}

/** What a stored or submitted choice means: {country: 'DE'|'SI'|'none', state}, or
 *  null for anything else. `state` is '' for nationwide, and always outside Germany. */
export function normalizeRegion(input) {
  const country = input?.country;
  if (!['DE', 'SI', 'none'].includes(country)) return null;
  const state = country === 'DE' ? String(input.state || '') : '';
  if (state && !Object.hasOwn(GERMAN_STATES, state)) return null;
  return { country, state };
}

/** The calendar of somebody who never chose one. `slovenianInUse`: they set
 *  something up while Slovenian holidays were the only ones there were, and it must
 *  go on meaning what it meant. Otherwise the app's language decides. */
export function defaultRegion(language, slovenianInUse = false) {
  const country = slovenianInUse ? 'SI' : { de: 'DE', sl: 'SI' }[language] || 'none';
  return { country, state: '' };
}

/** The built-in holidays of one region in one year, sorted chronologically. Pure, safe
 *  to call repeatedly/uncached — cheap even called once per notification check. */
export function getHolidaysForYear(year, region) {
  const list = region?.country === 'DE' ? germanHolidays(year, region.state)
    : region?.country === 'SI' ? slovenianHolidays(year) : [];
  return list.sort(byDate);
}

/** getHolidaysForYear() plus a user's own custom holidays (server/store.js's
 * getCustomHolidays() — {id, month, day, name, workFree}, no year: recurs every year
 * automatically, exactly like SI_FIXED_HOLIDAYS above, so a user only ever enters one
 * once). Lets a user whose country has no calendar here build their own holiday list.
 *
 * A custom entry's own `workFree` field is authoritative — unlike the built-in
 * entries (whose workFreeDefault a user can only override via the separate
 * store.js holiday-overrides map, see server/schedule.js), a custom holiday has no
 * separate "default" to override at all: editing/removing the entry itself IS how its
 * work-free status changes. Marked `custom: true` so callers (the Scheduler UI, and the
 * /api/holidays route's own override-merge step) can tell the two kinds apart. */
export function resolveHolidaysForYear(year, customHolidays = [], region = null) {
  // 29 February only in the years that have one, not as 1 March in the others.
  const exists = (h) => new Date(Date.UTC(year, h.month - 1, h.day)).getUTCMonth() === h.month - 1;
  const custom = customHolidays.filter(exists).map((h) => ({
    id: h.id,
    date: fixed(year, h.month, h.day),
    name: h.name,
    workFreeDefault: !!h.workFree,
    custom: true,
  }));
  return [...getHolidaysForYear(year, region), ...custom].sort(byDate);
}
