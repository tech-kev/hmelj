// „Später senden“ / „Zurückstellen“ mit eigener Zeit (compose.js#sendTimePage).
//
// Der Server behandelt eine vergangene Zeit als „jetzt“. Ein vertipptes Jahr
// hat die Mail deshalb sofort verschickt, mit der Meldung „Wird gesendet
// 01.01.2020“ und ohne Rückgängig.
//
//   node test/send-time-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/js/compose.js', import.meta.url), 'utf8');
const from = src.indexOf('  function sendTimePage('), to = src.indexOf('  function pickSendTime(');
let picked = null; const toasts = [];
const ctx = vm.createContext({
  Date, Number, I18n: { t: (s) => s }, toast: (s) => toasts.push(s), fmtDate: String, fmtWhenShort: String,
  nextLocalAt: () => Date.now() + 864e5, nextWeekday: () => Date.now() + 864e5, nextMonday: () => Date.now() + 864e5,
  TimeField: { dateTimeHtml: () => '' }, Dialog: { form: async () => picked },
});
vm.runInContext(src.slice(from, to) + '\nthis.page = sendTimePage;', ctx);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + ' — ' + JSON.stringify(e)); } };
const choose = async (value, mode) => {
  picked = value; toasts.length = 0; const got = [];
  await ctx.page({ mode }, (v) => got.push(v)).items.at(-1).onClick();
  return { got, toasts: [...toasts] };
};
for (const mode of ['send', 'snooze']) {
  console.log(mode);
  const soon = Date.now() + 5 * 60e3;
  ok((await choose(soon, mode)).got[0] === soon, 'eine kommende Zeit gilt');
  const now = Date.now() - 30e3;
  ok((await choose(now, mode)).got[0] === now, 'die laufende Minute gilt als jetzt');
  const past = await choose(Date.parse('2020-01-01T10:00'), mode);
  ok(past.got.length === 1 && past.got[0] === null && past.toasts[0] === 'That time has already passed', 'eine vergangene wird mit Meldung abgelehnt', past);
  const bad = await choose(NaN, mode);
  ok(bad.got[0] === null && bad.toasts[0] === 'That is not a valid date', 'eine unlesbare ebenso', bad);
  const none = await choose('empty', mode);
  ok(none.got[0] === null && !none.toasts.length, 'leer = nichts gewählt', none);
}
console.log(`\n${pass} ok, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
