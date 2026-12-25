// Messages back from a snooze, in the client (public/js/returned.js): which
// rows make up the section, in what order, and what ticking one off does to
// the list before the server has answered.
//
//   node test/returned-list-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, extra = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ' — ' + extra : '')); } };

const calls = [];
let toastArgs = null, reject = false;
const ctx = vm.createContext({
  window: {}, console, Date,
  state: { messages: [], total: 0, returnedTotal: 0 },
  I18n: { t: (s) => s },
  API: { returnedDone: async (ids) => { calls.push(['done', ...ids]); if (reject) throw new Error('no'); }, returnedRestore: async (ids) => { calls.push(['restore', ...ids]); } },
  toast: (...a) => { toastArgs = a; },
  trackMutation: (p) => p, scheduleReconcile: () => calls.push(['reconcile']), renderList: () => {}, syncReadingChrome: () => {},
  ListSort: { isDefault: (s) => s === 'default' }, listSort: () => ctx.sort, sort: 'default',
  esc: (s) => s, escAttr: (s) => s, iconHtml: () => '', UNDO_MS: 1,
  dayGroupOf: (d) => (d.getTime() > 1000 ? 'today' : 'older'), clockOf: () => '08:00', readerDate: () => 'Yesterday, 08:00', fmtListTime: () => '21.12.',
});
vm.runInContext(fs.readFileSync(new URL('../public/js/returned.js', import.meta.url), 'utf8'), ctx);
const R = ctx.window.Returned;
const names = () => ctx.state.messages.map((m) => m.k).join(',');
const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
const back = (since, id, top = true) => ({ ids: [id], since, top });
const load = (total) => {
  ctx.state.messages = [
    { k: 'old', date: day(1), returned: back(2000, 'a') }, { k: 'mid', date: day(9), returned: back(3000, 'b') },
    { k: 'x', date: day(10) }, { k: 'y', date: day(8) },
  ];
  ctx.state.total = total; ctx.state.returnedTotal = 2; calls.length = 0; toastArgs = null;
};

console.log('the section');
load(2);
ok(R.pinned(ctx.state.messages).map((m) => m.k).join() === 'mid,old', 'the latest return comes first, whatever the date of the message');
ok(R.rest(ctx.state.messages).map((m) => m.k).join() === 'x,y', 'the rest is the list');
const inSearch = { k: 's', returned: back(2000, 'c', false) };
ok(!R.isPinned(inSearch) && R.markHtml(inSearch).includes('since 08:00'), 'in a search a message is marked but keeps its place');
ok(R.markHtml({ k: 'n' }) === '' && !R.menuItems({ k: 'n' }).length, 'any other row has neither mark nor menu entry');

console.log('\nticking off');
await R.tickOff(ctx.state.messages[0]);
ok(!ctx.state.messages[0].returned && names() === 'old,mid,x,y', 'the last page keeps the row, to be sorted in by date');
ok(ctx.state.total === 3 && ctx.state.returnedTotal === 1, 'and it moves from one count to the other', `${ctx.state.total}/${ctx.state.returnedTotal}`);
ok(calls[0].join() === 'done,a' && toastArgs?.[0] === 'Ticked off' && toastArgs[3] === 'Undo', 'the server is told, and there is an undo');
await toastArgs[2]();
ok(calls.some((c) => c.join() === 'restore,a'), 'which asks for it back');

load(50);
await R.tickOff(ctx.state.messages[0]);
ok(names() === 'mid,x,y', 'older than everything on a page with more behind it: it belongs further back');
load(50);
await R.tickOff(ctx.state.messages[1]);
ok(names() === 'old,mid,x,y', 'between two rows of the page: it stays');

load(50); ctx.sort = 'subject';
await R.tickOff(ctx.state.messages[0]);
ok(names() === 'old,mid,x,y', 'sorted by a column, its date says nothing about the page');
ctx.sort = 'default';

load(50);
const stale = { ...ctx.state.messages[1] };
await R.tickOff(stale);
ok(!ctx.state.messages.find((m) => m.k === 'mid').returned, 'a row drawn before the list was fetched anew ticks off the same message');

load(50); reject = true;
await R.tickOff(ctx.state.messages[1]);
ok(/no$/.test(toastArgs[0]) && calls.some((c) => c[0] === 'reconcile'), 'refused: it says so and fetches the list again');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
