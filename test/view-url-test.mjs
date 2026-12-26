// What is on screen, kept in the address (public/js/viewUrl.js): both
// directions of the format, what happens to an address this login has nothing
// for, whose address a login may continue, and how a typed address is told
// apart from Back.
//
//   node test/view-url-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `${JSON.stringify(a)} instead of ${JSON.stringify(b)}`);
const src = fs.readFileSync(new URL('../public/js/viewUrl.js', import.meta.url), 'utf8');
const SEP = '\u0000';
const tick = () => new Promise((r) => { setTimeout(r, 0); });

/** A tab: its history, its sessionStorage, and as much of the app as is asked. */
function tab({ hash = '', user = null, stored = {}, accounts = ['a', 'b'], home = 'all', allOn = true, folders = ['INBOX', 'Projekte/2026'], rows = [], missing = false, pane = 'off', phone = false } = {}) {
  const stack = [{ state: null, hash }]; let at = 0; let backs = 0;
  const session = new Map(Object.entries(stored));
  const calls = [];
  const state = {
    accounts: accounts.map((id) => ({ id, draftsFolder: 'Drafts' })), currentAccount: 'all', currentFolder: 'INBOX', query: '', searchScope: 'folder',
    savedSearchId: null, savedSearches: [{ id: '7', query: 'rechnung' }], openKey: null, settings: { readingPane: pane },
  };
  const layer = (name, value = null) => ({
    where: () => value, isOpen: () => value !== null, open: async (x) => { value = x ?? 'x'; calls.push([name, x]); },
    show: async (x) => { value = x; calls.push([name, x]); }, close: () => { value = null; calls.push([name, 'closed']); }, closePanel: () => { value = null; },
  });
  const ctx = vm.createContext({
    URLSearchParams, console, state, KEY_SEP: SEP,
    location: { pathname: '/', search: '', get hash() { return stack[at].hash; } },
    history: {
      get state() { return stack[at].state; },
      replaceState(s, _t, u) { stack[at] = { state: s, hash: u.includes('#') ? u.slice(u.indexOf('#')) : '' }; },
      back() { backs++; },
    },
    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) },
    $$: () => [], activeAccounts: () => state.accounts, hasNoAccounts: () => !state.accounts.length, isMobileViewport: () => phone,
    AccountSwitcher: { home: () => home, allOn: () => allOn }, SinglePane: { returning: () => false, adoptEntry() {}, forgetStaleEntry() {} },
    Settings: layer('settings'), Analytics: layer('analytics'), Tasks: { ...layer('tasks'), isOpen: () => false },
    Calendar: { where: () => ({ view: 'week', date: null }) }, AttachmentViewer: { isOpen: () => false }, Dialog: { cancelTop: () => false },
    makeRowKey: (a, f, u) => [a, f, u].join(SEP), rowKey: (m) => [m.account.id, m.folder, m.uid].join(SEP),
    keyMailbox: (k) => ({ account: k.split(SEP)[0], folder: k.split(SEP)[1] }), keyUid: (k) => { const s = k.split(SEP).pop(); return /^\d+$/.test(s) ? Number(s) : s; },
    renderedRows: () => rows, ensureFolders: async () => folders.map((path) => ({ path })), syncFilterButtons() {},
    API: { message: async () => { calls.push('asked'); if (missing) throw new Error('gone'); return {}; } },
    switchAccount: async (id, f, x) => { state.currentAccount = id; await ctx.openFolder(f, x); },
    openFolder: async (f, x = {}) => { Object.assign(state, { currentFolder: f, query: x.query || '', searchScope: x.scope || 'folder', savedSearchId: x.saved ?? null, openKey: null }); calls.push(['list', state.currentAccount, f]); },
    openMessage: (m) => { state.openKey = [m.account.id, m.folder, m.uid].join(SEP); calls.push(['mail', m.uid, m.seen]); }, closeMessage: () => { state.openKey = null; },
    closeCtxMenu() {}, isUserMenuOpen: () => false, openUserMenu() {}, closeUserMenu() {}, inCalendar: () => state.currentFolder === '__CALENDAR__',
  });
  vm.runInContext(src + '\nthis.V = ViewUrl;', ctx);
  const V = ctx.V;
  /** What boot() does with it. */
  const boot = async (as = user || 'eva', o) => {
    V.begin(as, o);
    const v = V.start();
    let there;
    if (v) { state.currentAccount = v.account; there = await V.showList(v); } else { state.currentAccount = home; await ctx.openFolder('INBOX'); }
    await V.settle(v, there);
  };
  return {
    V, ctx, state, calls, session, boot, hash: () => stack[at].hash, entry: () => stack[at], backs: () => backs,
    /** The browser's part when somebody types another fragment. */
    type(h) { stack.length = at + 1; stack.push({ state: null, hash: h }); at++; return V.onPopState({ state: null }); },
    arrive(d) { at += d; return V.onPopState({ state: stack[at].state }); },
  };
}
const { V } = tab();
const view = (o = {}) => ({ ...V.parse('#/all/INBOX'), ...o });

console.log('there and back');
for (const [name, v, want] of [
  ['the inbox of all accounts', view(), '#/all/INBOX'],
  ['a folder with a slash, unread', view({ account: 'a', folder: 'Projekte/2026', filter: 'unread' }), '#/a/Projekte%2F2026?filter=unread'],
  ['a search over everything', view({ q: 'from:"Eva Ä" 50% #1&2', scope: 'account' })],
  ['a search in the folder alone', view({ account: 'a', q: 'x', scope: 'here' }), '#/a/INBOX?q=x&scope=here'],
  ['a saved search', view({ account: 'a', q: 'rechnung', saved: '7' })],
  ['a fixed view', view({ folder: '__TODAY__' }), '#/all/~today'],
  ['a real folder that looks like one', view({ account: 'a', folder: '~today' }), '#/a/%7Etoday'],
  ['a message of the folder itself', view({ account: 'a', mail: { account: 'a', folder: 'INBOX', uid: '42' } }), '#/a/INBOX?mail=42'],
  ['a message in All inboxes', view({ mail: { account: 'b', folder: 'INBOX', uid: 'AAMk/+=Z' } })],
  ['a message out of a fixed view', view({ folder: '__SNOOZED__', mail: { account: 'b', folder: 'Später', uid: '3' } })],
  ['a waiting message', view({ folder: '__SCHEDULED__', mail: { account: null, folder: null, uid: 'x1' } }), '#/all/~scheduled?mail=x1'],
  ['the calendar', view({ folder: '__CALENDAR__', calendar: { view: 'week', date: '2026-12-25' } }), '#/all/~calendar?view=week&date=2026-12-25'],
  ['Settings over analytics over More', view({ more: true, tasks: true, analytics: { tab: 'subs', account: 'b' }, settings: 'accounts' })],
]) {
  const h = V.format(v);
  ok(want === undefined || h === want, `${name}: ${h}`, want);
  eq(V.parse(h), v, '  reads back the same');
}

console.log('\nwhat is not ours, and nonsense');
for (const h of ['', '#', '#foo', '#/', '#//evil.example/x', '#/%', '#/a/%E0%A4%A', 'https://evil.example/#/a/INBOX', '#/a%00b/INBOX', '#/a/IN%00BOX', '#/a/b/c']) eq(V.parse(h), null, `${JSON.stringify(h)} is no view`);
{
  const v = V.parse('#/a/INBOX?page=-3&filter=%3Cimg%3E&scope=x&view=week&settings=%22%5D%3Cscript%3E&analytics=../x&mail=4%002&date=2026-02-31');
  eq(v, view({ account: 'a' }), 'single bad values are dropped, the folder stays');
  eq(V.parse('#/all/~calendar?view=day&date=2026-02-31').calendar, { view: 'day', date: null }, 'a day that does not exist');
  eq(V.parse('#/a/~constructor').folder, '~constructor', 'an unknown fixed view is only a folder name');
  eq(V.parse('#/a').folder, 'INBOX', 'an account alone is its inbox');
}

console.log('\nwhat this login does not have');
{
  const two = { accounts: ['a', 'b'], start: 'b' };
  const lost = V.fit(V.parse('#/gone/Geheim?page=4&q=x&filter=unread&mail=9&settings=general'), two);
  eq(lost, view({ account: 'b', settings: 'general' }), 'an unknown account: the usual start, without its search and message');
  eq(V.fit(V.parse('#/gone/~today'), two).folder, '__TODAY__', 'but a view that belongs to nobody stays');
  eq(V.fit(V.parse('#/all/INBOX?mail=9&of=gone'), two).mail, null, 'a message of an unknown account');
  eq(V.fit(V.parse('#/all/Projekte'), two).folder, 'INBOX', 'All accounts have no folders of their own');
  eq(V.fit(V.parse('#/a/~sent'), two).folder, 'INBOX', 'nor has one account the common Sent');
  eq(V.fit(V.parse('#/all/INBOX?q=x'), { accounts: ['a'], start: 'a' }), view({ account: 'a', q: 'x' }), 'one account left: its inbox');
  eq(V.fit(V.parse('#/a/INBOX'), { accounts: [], start: 'all' }).account, 'all', 'none left');
  const off = { accounts: ['a', 'b'], start: 'a', allOn: false };
  eq(V.fit(V.parse('#/all/INBOX?page=3&mail=9&of=b&settings=general'), off), view({ account: 'a', settings: 'general' }), 'All inboxes switched off: the first account');
  eq(V.fit(V.parse('#/all/INBOX?q=x&saved=7'), off), view({ q: 'x', saved: '7' }), 'but a search over all accounts stays');
  eq(['~today', '~sent', '~calendar'].map((f) => V.fit(V.parse('#/all/' + f), off).account), ['all', 'all', 'all'], 'and so do the views that never belonged to one account');
}

console.log('\nopening it');
{
  const t = tab({ hash: '#/a/Projekte%2F2026?page=2&filter=unread&q=rechnung&saved=7&settings=general' });
  await t.boot();
  eq([t.state.currentAccount, t.state.currentFolder, t.state.unreadOnly, t.state.query, t.state.savedSearchId], ['a', 'Projekte/2026', true, 'rechnung', '7'], 'folder, filter and saved search');
  eq(t.calls, [['list', 'a', 'Projekte/2026'], ['settings', 'general']], 'one list, then Settings');
  eq(t.hash(), '#/a/Projekte%2F2026?filter=unread&q=rechnung&saved=7&settings=general', 'and the address is the same afterwards, but for the page it once named');
  ok(t.entry().state !== null, 'the entry is known as ours');
}
{
  const t = tab({ hash: '#/a/Weg?page=2&mail=5' });
  await t.boot();
  eq([t.calls, t.hash()], [[['list', 'a', 'INBOX']], '#/a/INBOX'], 'a deleted folder: the inbox of that account, nothing else');
}
{
  const row = { uid: 5, folder: 'INBOX', account: { id: 'a' }, seen: false };
  const t = tab({ hash: '#/a/INBOX?mail=5', rows: [row] });
  await t.boot();
  eq(t.calls.slice(1), [['mail', 5, false]], 'a message on the page is opened as its row, unread as it may be');
  const u = tab({ hash: '#/a/INBOX?mail=6' });
  await u.boot();
  eq(u.calls.slice(1), ['asked', ['mail', 6, true]], 'one that is not is asked for first');
  const w = tab({ hash: '#/a/INBOX?mail=6', missing: true });
  await w.boot();
  eq([w.calls.slice(1), w.hash()], [['asked'], '#/a/INBOX'], 'and one that is gone leaves the list');
  const d = tab({ hash: '#/a/Drafts?mail=6', folders: ['Drafts'] });
  await d.boot();
  eq(d.calls.length, 1, 'a draft is not opened');
  const p = tab({ hash: '#/a/INBOX?mail=5', rows: [row], pane: 'window' });
  await p.boot();
  eq(p.calls.length, 1, 'nor a window of its own');
}
{
  const t = tab({ home: 'b' });
  await t.boot();
  eq([t.calls, t.hash()], [[['list', 'b', 'INBOX']], '#/b/INBOX'], 'no address: where the app always starts');
  const n = tab({ hash: '#/a/INBOX?mail=5' });
  await n.boot('eva', { ignore: true });
  eq(n.calls, [['list', 'all', 'INBOX']], 'a notification or shortcut goes first');
}

console.log('\nlogging in and out');
{
  const link = tab({ hash: '#/a/INBOX?filter=unread' });
  link.V.keep();
  const login = (t, as) => { const n = tab({ stored: Object.fromEntries(t.session) }); return n.boot(as).then(() => n); };
  eq((await login(link, 'eva')).hash(), '#/a/INBOX?filter=unread', 'a link opened logged out is there after logging in');
  ok(!(await login(link, 'eva')).session.has('hmelj-view'), 'once');

  const t = tab({ hash: '#/a/INBOX?q=geheim' });
  await t.boot('eva');
  t.V.keep(); // the session ran out
  eq((await login(t, 'eva')).hash(), '#/a/INBOX?q=geheim', 'a session that ran out: back to where it was');
  eq((await login(t, 'max')).hash(), '#/all/INBOX', 'but not for somebody else');
  const back = tab({ hash: '#/a/INBOX?q=geheim', stored: { 'hmelj-view-user': 'eva' } });
  await back.boot('max');
  eq(back.hash(), '#/all/INBOX', 'nor by reloading a tab the other one left open');
  t.V.forget();
  t.V.keep();
  t.state.currentFolder = 'Geheim'; t.V.sync();
  ok(!t.session.has('hmelj-view') && !t.hash().includes('Geheim'), 'logging out keeps nothing');
  const evil = tab({ stored: { 'hmelj-view': JSON.stringify({ hash: 'https://evil.example/' }) } });
  await evil.boot();
  eq(evil.hash(), '#/all/INBOX', 'only an address of ours is taken from there');
  const broken = tab({ stored: { 'hmelj-view': '{' } });
  await broken.boot();
  eq(broken.hash(), '#/all/INBOX', 'and a broken one does not stop the start');
}

console.log('\nanother address in the open app');
{
  const t = tab();
  await t.boot();
  ok(!t.arrive(0), 'Back is not touched');
  ok(t.type('#/b/INBOX?q=x'), 'a typed address is');
  eq([t.backs(), t.state.currentAccount], [1, 'all'], 'the entry the browser added is given back first');
  ok(t.arrive(-1), 'then'); await tick(); await tick();
  eq([t.state.currentAccount, t.state.query, t.hash(), t.backs()], ['b', 'x', '#/b/INBOX?q=x', 1], 'the view is opened, once');
  t.type('#unsinn'); t.arrive(-1); await tick();
  eq([t.state.currentAccount, t.hash()], ['b', '#/b/INBOX?q=x'], 'nonsense changes nothing');
  const n = t.calls.length;
  t.type('#/b/INBOX?q=x&settings=general'); t.arrive(-1); await tick(); await tick();
  eq(t.calls.slice(n), [['settings', 'general']], 'the same list is not loaded again');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
