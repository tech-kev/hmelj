// The one-column reading mode (public/js/singlePane.js), its default and the
// one-off switch of existing users to it (app.js#migrateUiRevision).
//
//   node test/single-pane-test.mjs
import fs from 'fs';
import vm from 'vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `${JSON.stringify(a)} statt ${JSON.stringify(b)}`);
const read = (f) => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');

/** A window with a real history stack, and just enough of app.js around it. */
function makeCtx({ pane = 'off', phone = false, installed = false } = {}) {
  const classes = new Set();
  const list = { scrollTop: 0 };
  const stack = [null]; let at = 0;
  const pending = [];
  const ctx = {
    state: { settings: { readingPane: pane }, openKey: null },
    location: { href: '/' },
    view: 'inbox',
    calls: { opened: [], collapsed: 0 },
    isMobileViewport: () => phone,
    shouldTrapBackNav: () => phone || installed,
    messageViewKey: () => ctx.view,
    inCalendar: () => false,
    rowKey: (m) => m.key,
    renderedRows: () => [{ key: 'a' }, { key: 'b' }],
    $: (sel) => (sel === '#content'
      ? { classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) } }
      : sel === '#msg-list' ? list : { scrollTop: 0, focus() {} }),
    $$: () => [],
    history: {
      get length() { return stack.length; }, get state() { return stack[at]; },
      pushState(s) { stack.length = at + 1; stack.push(s); at++; },
      replaceState(s) { stack[at] = s; },
      back() { pending.push(-1); },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(read('public/js/singlePane.js') + '\nglobalThis.SinglePane = SinglePane;', ctx);
  const SP = ctx.SinglePane;
  // What app.js does around it.
  ctx.openMessage = (m) => { ctx.calls.opened.push(m.key); ctx.state.openKey = m.key; SP.enter(m); };
  ctx.closeMessage = () => { const k = ctx.state.openKey; ctx.state.openKey = null; if (SP.leave()) SP.restoreList(k); };
  ctx.navCollapseOneLevel = () => { ctx.calls.collapsed++; if (ctx.overlay) { ctx.overlay = false; return true; } if (ctx.state.openKey) { ctx.closeMessage(); return true; } return false; };
  const go = (d) => { at += d; return SP.onPopState({ state: stack[at] }); };
  const flush = () => { while (pending.length) go(pending.shift()); };
  return { ctx, SP, list, go, flush, depth: () => at };
}

console.log('which modes are one column');
for (const [pane, phone, want] of [['off', false, true], ['window', false, true], ['right', false, false], ['bottom', false, false], ['right', true, true]]) {
  eq(makeCtx({ pane, phone }).SP.active(), want, `${pane}${phone ? ' on a phone' : ''}: ${want}`);
}

console.log('\nopening and coming back');
{
  const { ctx, SP, list, flush, depth } = makeCtx();
  list.scrollTop = 400;
  ctx.openMessage({ key: 'a' });
  ok(SP.showing(), 'the message takes the list’s place');
  eq(depth(), 1, 'one history entry');
  list.scrollTop = 0; // what a browser reports for a hidden element
  ctx.openMessage({ key: 'b' });
  eq(depth(), 1, 'the next message does not add another');
  ctx.closeMessage(); flush();
  ok(!SP.showing() && list.scrollTop === 400, 'back at the same place in the list');
  eq(depth(), 0, 'and no entry is left behind');
}
{
  const { ctx, SP, list, go } = makeCtx();
  list.scrollTop = 120;
  ctx.openMessage({ key: 'a' });
  go(-1);
  ok(!SP.showing() && list.scrollTop === 120, 'the browser’s Back returns to the list');
  go(1);
  ok(SP.showing() && ctx.state.openKey === 'a', 'Forward opens it again');
  go(-1);
  ok(!SP.showing(), 'and Back closes it again');
}
{
  const { ctx, SP, go } = makeCtx();
  ctx.openMessage({ key: 'a' });
  ctx.overlay = true;
  go(-1);
  ok(SP.showing() && !ctx.overlay, 'Back with something on top closes that first');
  go(-1);
  ok(!SP.showing(), 'then the message');
}
{
  const { ctx, depth, SP } = makeCtx({ phone: true });
  ctx.openMessage({ key: 'a' });
  eq(depth(), 0, 'a phone keeps its own Back handling (no entry from here)');
  ok(SP.onPopState({ state: null }) === false, 'and gets the popstate');
}
{
  const { ctx, SP } = makeCtx();
  ctx.openMessage({ key: 'a' });
  SP.leaveIfListChanged();
  ok(SP.showing(), 'reloading the same list leaves the message open');
  ctx.view = 'search';
  SP.leaveIfListChanged();
  ok(!SP.showing(), 'another list closes it');
}
{
  // A reload with a message open: its entry outlives the page (viewUrl.js).
  const { ctx, SP, go, depth } = makeCtx();
  ctx.history.pushState({ hmeljMsg: true });
  SP.adoptEntry();
  ctx.openMessage({ key: 'a' });
  eq(depth(), 1, 'opened again after a reload, it takes over the entry that is there');
  SP.forgetStaleEntry();
  ok(ctx.history.state?.hmeljMsg, 'which then is not stale');
  go(-1);
  ok(!SP.showing() && depth() === 0, 'Back returns to the list at once');
}
{
  const { ctx, SP, depth } = makeCtx();
  ctx.history.pushState({ hmeljMsg: true });
  SP.adoptEntry();
  SP.forgetStaleEntry();
  ok(!ctx.history.state, 'nothing opened again: the old entry stands for nothing');
  ctx.openMessage({ key: 'a' });
  eq(depth(), 2, 'and the next message gets its own');
}
{
  const { ctx, SP } = makeCtx({ pane: 'right' });
  ctx.openMessage({ key: 'a' });
  ok(!SP.showing(), 'beside the list nothing is covered');
  ctx.state.settings.readingPane = 'off';
  SP.sync();
  ok(SP.showing(), 'switching the mode with a message open puts it in place of the list');
  ctx.state.settings.readingPane = 'right';
  SP.sync();
  ok(!SP.showing(), 'and back');
}

console.log('\n"x of N" and stepping');
{
  const { SP } = makeCtx();
  const paging = { count: 50, page: 2, pageSize: 50, total: 120 };
  eq(SP.position(0, paging), { i: 51, n: 120 }, 'the first row of page 2 of 120 is 51');
  eq(SP.position(-1, paging), null, 'unknown row: no number');
  eq(SP.position(0, { count: 0, total: 0 }), null, 'empty list: no number');
  eq(SP.stepTarget(3, 1, paging), { index: 4 }, 'within the page');
  eq(SP.stepTarget(49, 1, paging), { page: 3, end: 'first' }, 'over the end: next page, first row');
  eq(SP.stepTarget(0, -1, paging), { page: 1, end: 'last' }, 'over the start: previous page, last row');
  eq(SP.stepTarget(19, 1, { count: 20, page: 3, pageSize: 50, total: 120 }), null, 'nothing after the last');
  eq(SP.stepTarget(0, -1, { ...paging, page: 1 }), null, 'nothing before the first');
}

console.log('\ndefault and one-off switch');
{
  ok(/readingPane: 'off'/.test(read('server/store.js')), 'new users start with one column');
  const app = read('public/js/app.js');
  const src = app.slice(app.indexOf('const UI_REVISION'), app.indexOf('/* ---------- theme ---------- */'));
  const run = async (settings) => {
    const ctx = { state: { settings }, saveServerSettings: async (p) => { Object.assign(settings, p); return settings; } };
    vm.createContext(ctx);
    await vm.runInContext(`${src}\nmigrateUiRevision()`, ctx);
    return settings;
  };
  eq((await run({ readingPane: 'right', uiRevision: 2 })).readingPane, 'off', 'the old default is switched');
  eq((await run({ readingPane: 'bottom', uiRevision: 2 })).readingPane, 'bottom', 'a choice made by hand stays');
  eq((await run({ readingPane: 'window', uiRevision: 0 })).readingPane, 'window', 'also for somebody coming from far back');
  const s = await run({ readingPane: 'right', uiRevision: 2 });
  s.readingPane = 'right'; // chosen in Settings afterwards
  eq((await run(s)).readingPane, 'right', 'choosing "next to the list" later sticks');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
