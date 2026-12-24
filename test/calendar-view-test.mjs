// The parts of the calendar view that are arithmetic rather than markup, and
// the one line of a dialog that shows text somebody else wrote.
//
// Run in Berlin time, because what is asserted here is the difference between
// the clock and the hours gone by, and between this device and a chosen zone.
//
//   node test/calendar-view-test.mjs
process.env.TZ = 'Europe/Berlin';
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const src = (f) => fs.readFileSync(new URL(`../public/js/${f}`, import.meta.url), 'utf8');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const app = src('app.js');
const dates = ['fmtTime', 'fmtDay', 'fmtDate'].map((n) => new RegExp(`^function ${n}\\([\\s\\S]*?^}`, 'm').exec(app)[0]).join('\n');
const ctx = vm.createContext({
  state: { settings: { timeFormat: '24', dateFormat: 'DD.MM.YYYY' } }, console, Intl, esc,
  I18n: { t: (s) => s }, localStorage: { getItem: () => null }, window: {},
});
vm.runInContext(`const API = { calendarZone: () => state.settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone };
${dates}\n${src('calendar.js')}\nthis.view = Calendar.__test;`, ctx);
const { layout, toView, fromView, whenText, splitEnd, untilDay, untilValue } = ctx.view;
const at = (d, h, mi = 0) => new Date(2027, 2, d, h, mi).getTime();
const ev = (id, a, b) => ({ id, vs: a, ve: b });

console.log('side by side');
const placed = Object.fromEntries(layout([ev('a', at(1, 9), at(1, 10)), ev('b', at(1, 9, 30), at(1, 11)), ev('c', at(1, 10), at(1, 11)), ev('d', at(1, 15), at(1, 16))]).map((p) => [p.ev.id, `${p.col}/${p.cols}`]));
ok(placed.a === '0/2' && placed.b === '1/2' && placed.c === '0/2', 'a chain of overlaps shares two columns', JSON.stringify(placed));
ok(placed.d === '0/1', 'an event that overlaps nothing has the whole day', placed.d);

console.log('a zone that is not this device\'s');
ok(toView(at(1, 9)) === at(1, 9), 'without a setting nothing moves');
ctx.state.settings.timezone = 'America/New_York';
ok(toView(at(1, 15)) === at(1, 9), '15:00 in Berlin is drawn at 9:00 in New York');
ok(fromView(at(1, 9)) === at(1, 15), 'and 9:00 typed there is 15:00 here');
// 14–28 March: New York has changed its clocks, Berlin has not.
ok(fromView(toView(at(20, 15))) === at(20, 15) && toView(at(20, 15)) === at(20, 10), 'between the two clock changes too');
ctx.state.settings.timezone = '';

console.log('when it is, in words');
const day = (d) => Date.UTC(2027, 2, d);
ok(whenText({ allDay: true, start: day(5), end: day(6) }) === 'All day · 05.03.2027', 'one whole day', whenText({ allDay: true, start: day(5), end: day(6) }));
ok(whenText({ allDay: true, start: day(5), end: day(8) }) === 'All day · 05.03.2027 – 07.03.2027', 'three whole days end on the third, not the day after');
ok(whenText(ev('x', at(5, 22), at(6, 1))) === '05.03.2027 22:00 – 06.03.2027 01:00', 'past midnight the end says its date', whenText(ev('x', at(5, 22), at(6, 1))));

console.log('the end of a series');
ok(JSON.stringify(splitEnd('FREQ=WEEKLY;COUNT=5;BYDAY=MO')) === '{"base":"FREQ=WEEKLY;BYDAY=MO","until":"","count":5}', 'the end is taken off the rule', JSON.stringify(splitEnd('FREQ=WEEKLY;COUNT=5;BYDAY=MO')));
ok(untilValue('2027-03-10', true) === '20270310', 'all-day series end on a date', untilValue('2027-03-10', true));
ok(untilValue('2027-03-10', false) === '20270310T225959Z', 'timed ones at the end of that day here', untilValue('2027-03-10', false));
ok(untilValue('2027-07-10', false) === '20270710T215959Z', 'in summer time too', untilValue('2027-07-10', false));
ok(untilDay(untilValue('2027-03-10', false)) === '2027-03-10' && untilDay('20270310') === '2027-03-10', 'and the form reads back the day it wrote');

console.log('dragging');
vm.runInContext(`${src('calendarDrag.js')}\nthis.moved = CalendarDrag.moved;`, ctx);
const timed = { vs: at(27, 9), start: at(27, 9), end: at(27, 10) };
const next = ctx.moved(timed, { days: 1, minutes: 15 });
ok(next.start === at(28, 9, 15) && next.end - next.start === 3600000, 'onto the day the clocks change it stays the hour on the clock, and as long', new Date(next.start).toString());
const whole = ctx.moved({ allDay: true, start: day(27), end: day(29) }, { days: 3, minutes: 0 });
ok(whole.start === day(30) && whole.end === day(32), 'an all-day event keeps its number of days');

console.log('a title somebody else wrote');
const made = [];
// Enough of an element for the escaping both files do through textContent.
const node = () => ({ set textContent(v) { this.text = esc(v); }, get innerHTML() { return this.text; }, set innerHTML(v) { made.push(v); }, classList: { add() {} }, dataset: {}, appendChild() {}, querySelector: () => null });
const dlg = vm.createContext({ esc, I18n: { t: (s) => s }, document: { addEventListener() {}, createElement: node, body: { appendChild() {} } }, window: {}, localStorage: { getItem: () => null } });
vm.runInContext(`${src('dialog.js')}\nthis.Dialog = Dialog;`, dlg);
await dlg.Dialog.form('<img src=x onerror=alert(1)>', '').catch(() => {});
ok(made.length === 1 && !made[0].includes('<img') && made[0].includes('&#60;img'), 'a dialog title is text, never markup', made[0]?.slice(0, 200));

console.log('saving with the form still open');
// Buttons are the only elements that have to answer; everything else is there
// so that the dialog can be built at all.
const buttons = [];
let said = '';
const live = (tag) => {
  const el = { on: {}, dataset: {}, className: '', textContent: '', innerHTML: '', classList: { add() {} },
    addEventListener(type, f) { this.on[type] = f; }, appendChild() {}, focus() {}, setAttribute() {}, before(p) { said = p.textContent; }, remove() {}, contains: () => false,
    querySelector: (q) => (/dialog-expand|input/.test(q) ? null : live('div')), querySelectorAll: () => buttons };
  if (tag === 'button') buttons.push(el);
  return el;
};
const box = vm.createContext({ toast() {}, console, I18n: { t: (s) => s }, window: {}, localStorage: { getItem: () => null },
  document: { createElement: live, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} } });
vm.runInContext(`${src('dialog.js')}\nthis.Dialog = Dialog;`, box);
let calls = 0, answer, closed = false;
const shown = box.Dialog.form('x', '', { getValue: () => 'typed', submit: (v) => { calls++; return new Promise((r, fail) => { answer = () => (calls > 1 && v === 'typed' ? r() : fail(new Error('offline'))); }); } }).then((v) => { closed = v; });
const save = buttons.find((b) => b.dataset.value === 'ok');
const tick = () => new Promise((r) => setTimeout(r, 5));
save.on.click(); save.on.click(); await tick();
ok(calls === 1, 'pressing twice saves once', String(calls));
answer(); await tick();
ok(closed === false && said === 'offline', 'nothing saved: the form stays and says why', said);
save.on.click(); await tick(); answer(); await shown;
ok(closed === 'typed' && calls === 2, 'saved at the second try: it closes', String(closed));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
