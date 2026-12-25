// The phone's account switcher (public/js/accountSwitcher.js): which view the
// app opens with, and the order a swipe goes through.
//
// The rules worth pinning down: the app always opens with the first account,
// and with All inboxes switched off no way leads into it.
//
//   node test/account-switcher-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const src = fs.readFileSync(new URL('../public/js/accountSwitcher.js', import.meta.url), 'utf8');

const A = { id: 'a', label: 'Privat', email: 'a@x.example', color: '#123', unseen: 3 };
const B = { id: 'b', label: '<b>Arbeit', email: 'b@x.example', color: '#456', unseen: 0 };
const C = { id: 'c', label: 'Verein', email: 'c@x.example', color: '#789', unseen: 1 };

// As much of a DOM as render() touches: the drawn buttons, read out of the HTML.
class Btn {
  constructor(id) { this.dataset = { acct: id }; this.attr = {}; this.cls = new Set(); this.dot = { hidden: true }; this.shown = 0; this.classList = { toggle: (c, on) => (on ? this.cls.add(c) : this.cls.delete(c)) }; }
  setAttribute(k, v) { this.attr[k] = v; }
  removeAttribute(k) { delete this.attr[k]; }
  scrollIntoView() { this.shown++; }
}
class Host {
  constructor() { this.hidden = true; this.html = ''; this.draws = 0; this.btns = []; this.name = {}; }
  set innerHTML(v) { this.html = v; this.draws++; this.btns = [...v.matchAll(/class="as-other" data-acct="([^"]*)"/g)].map((m) => new Btn(m[1])); this.name = {}; }
  get innerHTML() { return this.html; }
  addEventListener() {}
  querySelectorAll() { return this.btns; }
}

function make(accounts, { mobile = true, unified } = {}) {
  const cls = new Set();
  const nodes = {
    '#acct-switch': new Host(),
    '#msg-list': { classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } },
    '#btn-acct-switch': {},
  };
  const calls = [];
  const state = { currentAccount: 'all', currentFolder: 'INBOX', starredOnly: false, query: '', settings: { unifiedInbox: unified } };
  let sheet = null;
  const ctx = vm.createContext({
    state, $: (s, root) => (root instanceof Btn ? root.dot : s === '.as-name' ? root.name : nodes[s] ?? null),
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'), escAttr: (s) => String(s).replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    iconHtml: (n) => `<i ${n}></i>`, activeAccounts: () => accounts, unreadTotal: () => 4, isMobileViewport: () => mobile,
    switchAccount: async (id, f) => { calls.push([id, f]); state.currentAccount = id; state.currentFolder = f; },
    openCtxMenu: (items, x, y, o) => { sheet = { items, o }; }, bindLongPress: (el, fn) => { nodes.hold = fn; }, accountOrderMenuItems: (id, o) => [{ label: `${o.across ? 'across' : 'down'}:${id}` }], syncFilterButtons: () => calls.push('filter'),
    Settings: { open: (t) => calls.push('settings:' + t) }, I18n: { t: (s) => s, lang: () => 'en' }, matchMedia: () => ({ addEventListener() {} }),
  });
  vm.runInContext(src + '\nthis.S = AccountSwitcher;', ctx);
  return { S: ctx.S, state, nodes, calls, cls, sheet: () => sheet };
}

console.log('the start view');
{
  ok(make([A, B]).S.home() === 'a', 'the first account');
  ok(make([B, A]).S.home() === 'b', 'in the order set in Settings');
  ok(make([A, B], { unified: false }).S.home() === 'a', 'with All inboxes off as well');
  ok(make([]).S.home() === 'all', 'no account at all does not throw');
  const m = make([A, B, C]);
  await m.S.choose('c'); await m.S.choose('all');
  ok(m.S.home() === 'a' && m.calls.length === 2, 'whatever was looked at last');
}

console.log('All inboxes switched off');
{
  ok(make([A, B]).S.allOn() && !make([A]).S.allOn() && !make([A, B], { unified: false }).S.allOn(), 'offered with several accounts, unless switched off');
  const m = make([A, B, C], { unified: false });
  m.S.render(); m.S.openSheet();
  const rows = m.sheet().items.filter((i) => i.label);
  ok(rows.length === 4 && !rows.some((r) => r.label.includes('All inboxes')), 'not in the sheet');
  ok(m.S.neighbour([A, B], 'b', 1) === 'a' && m.S.neighbour([A, B], 'a', -1) === 'b', 'not in the swipe order');
  ok(m.S.neighbour([A, B], 'all', 1) === 'a' && m.S.neighbour([A, B], 'all', -1) === 'b', 'and a swipe out of "All sent" lands on an account');
  // leaveUnifiedInbox, out of app.js.
  const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const fn = /function leaveUnifiedInbox\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const leave = (over, on = false) => {
    const calls = [];
    const ctx = vm.createContext({ state: { currentAccount: 'all', currentFolder: 'INBOX', query: '', ...over }, hasNoAccounts: () => false,
      AccountSwitcher: { allOn: () => on, home: () => 'a' }, switchAccount: (id) => calls.push(id) });
    return vm.runInContext(fn + '\nleaveUnifiedInbox()', ctx) === (calls.length === 1) ? calls.join() : 'mismatch';
  };
  ok(leave({}) === 'a', 'whoever stands in it is taken to the first account');
  ok(leave({}, true) === '' && leave({ query: 'x' }) === '' && leave({ currentFolder: '__SENT__' }) === '' && leave({ currentAccount: 'b' }) === '', 'but not out of a search, "All sent" or an account');
}

console.log('what choosing does');
{
  const m = make([A, B]);
  m.state.starredOnly = true;
  await m.S.choose('a');
  ok(m.state.starredOnly === false && m.calls[0] === 'filter', 'the starred filter is not carried into the other mailbox');
  ok(!m.cls.has('as-leaving'), 'the dimmed list is undimmed when the switch is through');
  const n = m.calls.length;
  await m.S.choose('a');
  ok(m.calls.length === n, 'choosing what is already open loads nothing');
  m.state.currentFolder = 'Sent';
  await m.S.choose('a');
  ok(m.calls.length === n + 1, 'but from another folder it goes to the Inbox');
}

console.log('the swipe order');
{
  const { S } = make([A, B]);
  const all = [A, B];
  ok(S.neighbour(all, 'a', 1) === 'b' && S.neighbour(all, 'b', 1) === 'all' && S.neighbour(all, 'all', 1) === 'a', 'forward: accounts, All inboxes, around');
  ok(S.neighbour(all, 'a', -1) === 'all' && S.neighbour(all, 'b', -1) === 'a', 'and backward');
}

console.log('what is drawn');
{
  const m = make([A, B, C]);
  m.state.currentAccount = 'b';
  m.S.render();
  const h = m.nodes['#acct-switch'];
  ok(!h.hidden && h.name.textContent === '<b>Arbeit' && !h.innerHTML.includes('<b>Arbeit'), 'the current account by name, as text');
  const order = () => h.btns.map((b) => b.dataset.acct).join('');
  const lit = () => h.btns.filter((b) => b.cls.has('on') && b.attr['aria-current'] === 'true').map((b) => b.dataset.acct).join('');
  ok(order() === 'abc' && lit() === 'b', 'every account, the current one among them and marked');
  ok(h.btns.map((b) => b.dot.hidden).join() === 'false,true,false', 'a dot only where something is unread');
  const before = h.btns;
  for (const id of ['c', 'a', 'b']) {
    m.state.currentAccount = id;
    m.S.render();
    ok(order() === 'abc' && lit() === id && h.btns === before, `on to ${id}: same buttons at the same places, only the mark moves`);
  }
  B.unseen = 5; m.S.render(); B.unseen = 0;
  ok(h.draws === 1 && !h.btns[1].dot.hidden && h.btns[1].attr['aria-label'].endsWith('{n} unread'.replace('{n}', '5')), 'a new count is painted on, not drawn anew');
  const shown = h.btns[1].shown; m.S.render();
  ok(shown > 0 && h.btns[1].shown === shown, 'the chosen one is brought into sight once, not with every repaint');
  m.state.currentAccount = 'all'; m.S.render();
  ok(order() === 'abc' && lit() === '' && h.name.textContent === 'All accounts', 'All accounts: the same strip, none marked');
  m.state.currentAccount = 'b'; m.S.render();
  m.S.openSheet();
  const rows = m.sheet().items.filter((i) => i.label);
  ok(rows.length === 5, 'the sheet: three accounts, All inboxes, Manage accounts');
  ok(rows.filter((i) => i.selected).length === 1 && rows[1].selected, 'exactly the current one is marked');
  ok(rows[0].label.includes('a@x.example') && rows[0].label.includes('>3<'), 'with address and unread count');
  rows[4].onClick();
  ok(m.calls.includes('settings:accounts'), 'Manage accounts opens that page');
}
{
  const one = make([A]); one.S.render();
  ok(one.nodes['#acct-switch'].hidden, 'nothing with a single account');
  const desk = make([A, B], { mobile: false }); desk.S.render();
  ok(desk.nodes['#acct-switch'].hidden, 'nothing on a desktop');
}

console.log('the "All inboxes" row of the folder column');
{
  // The function itself, out of app.js: a name in it that nothing declares
  // made the row do nothing at all, which no other suite noticed.
  const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const fn = /async function openSmartInbox\(\) \{[\s\S]*?\n\}/.exec(app)[0];
  const go = async (accounts, current) => {
    const state = { currentAccount: current, starredOnly: true }, calls = [];
    const ctx = vm.createContext({ state, requireAccount: () => true, syncFilterButtons() {}, activeAccounts: () => accounts,
      singleAccount: () => accounts.length === 1,
      switchAccount: async (id) => calls.push('switch:' + id), openFolder: async (f) => calls.push('open:' + f) });
    await vm.runInContext(fn + '\nopenSmartInbox()', ctx);
    return state.starredOnly ? 'starred filter left on' : calls.join(' ');
  };
  ok(await go([A, B], 'a') === 'switch:all', 'from an account to all of them');
  ok(await go([A, B], 'all') === 'open:INBOX', 'from another view of all accounts');
  ok(await go([A], 'a') === 'open:INBOX', 'one account: its Inbox');
}

console.log('the order of the accounts');
{
  // Out of app.js as they are: what the sidebar, the switcher, the pickers
  // (activeAccounts / allAccounts) and Settings' drag handle share.
  const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const grab = (name) => new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(app)[0];
  const fns = ['orderedAccounts', 'activeAccounts', 'allAccounts', 'mergedAccountOrder', 'saveAccountOrder', 'moveAccount'].map(grab).join('\n');
  const setup = ({ order = [], save = async () => {} } = {}) => {
    const log = [], state = { accounts: [A, { ...B, disabled: true }, C], settings: { accountOrder: order } };
    const ctx = vm.createContext({ state, renderAccounts: () => log.push(ctx.F.active()), toast: (t) => log.push(t),
      saveServerSettings: async (p) => { log.push('PUT ' + p.accountOrder.join('')); await save(p); } });
    vm.runInContext(fns + `\nthis.F = { active: () => activeAccounts().map((a) => a.id).join(''), all: () => allAccounts().map((a) => a.id).join(''), save: saveAccountOrder, move: moveAccount };`, ctx);
    return { F: ctx.F, state, log };
  };
  const t = setup();
  ok(t.F.all() === 'abc' && t.F.active() === 'ac', 'nothing saved: as they were added, a disabled one only in the full list');
  ok(await t.F.save(['c', 'b', 'a']) === true, 'dragging in Settings saves the order as given');
  ok(t.F.all() === 'cba' && t.F.active() === 'ca', 'and both lists follow it', t.F.all());
  ok(t.log.join(' ') === 'ca PUT cba', 'the sidebar moves before the server has answered', t.log.join(' '));
  await t.F.move('a', -1);
  ok(t.F.all() === 'abc', 'a step in the sidebar menu leaves the disabled account in its place', t.F.all());
  t.state.accounts.push({ id: 'd' });
  ok(t.F.all() === 'abcd', 'a new account goes last');

  const bad = setup({ order: ['c', 'a', 'b'], save: async () => { throw new Error('no'); } });
  ok(await bad.F.save(['a', 'b', 'c']) === false && bad.F.all() === 'cab', 'refused by the server: back to the order before');
  ok(bad.log.includes('Could not save order: no') && bad.log.at(-2) === 'ca', 'with a message, and the sidebar redrawn', bad.log.join(' '));

  let refuse;
  const late = setup({ order: ['a', 'b', 'c'], save: (p) => (p.accountOrder[0] === 'c' ? new Promise((_, no) => { refuse = no; }) : Promise.resolve()) });
  const first = late.F.save(['c', 'b', 'a']);
  await late.F.save(['b', 'a', 'c']);
  refuse(new Error('late')); await first;
  ok(late.F.all() === 'bac', 'a late refusal does not undo a newer order', late.F.all());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
