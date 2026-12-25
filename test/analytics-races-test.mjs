// Hmelj — the mailbox analytics page never shows (and so never offers for
// deletion) rows of an account, tab or search that is no longer the chosen one.
//
// Its tables delete by folder + uid in the account chosen in the header. A slow
// answer for the account before, drawn after the switch, would put other
// people's uids under that account — so late answers must be dropped.
//
// Runs public/js/analytics.js against a stub page: no browser, no server.
import fs from 'node:fs';
import vm from 'node:vm';

let passed = 0, failed = 0;
const ok = (cond, name, detail = '') => { if (cond) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, detail); } };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const els = new Map();
const node = (id) => {
  const on = {};
  return { id, hidden: true, value: '', dataset: {}, innerHTML: '', textContent: '', on,
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener: (t, f) => { on[t] = f; }, querySelectorAll: () => [], querySelector: () => null };
};
const el = (id) => { if (!els.has(id)) els.set(id, node(id)); return els.get(id); };
const tabs = ['overview', 'senders', 'largest', 'cleanup', 'subs'].map((t) => Object.assign(node(t), { dataset: { tab: t } }));

// Every answer is held back until the test lets it through.
const waiting = [];
const held = (what, answer) => new Promise((resolve) => waiting.push({ what, go: () => resolve(answer) }));
const release = async (what) => { const i = waiting.findIndex((w) => w.what === what); if (i < 0) throw new Error(`nothing waits for ${what}`); waiting.splice(i, 1)[0].go(); await tick(); };
const rows = (name) => ({ rows: [{ folder: 'INBOX', uid: 7, subject: `Mail in ${name}`, from_addr: 'a@b.example', size: 9 }], total: 1, messages: 1, bytes: 9 });
const deleted = [];
const API = {
  anSummary: (a) => held(`summary ${a}`, { messages: 5, sizesAvailable: true }),
  anScanStatus: async () => ({ running: false }),
  anLargest: (a) => held(`largest ${a}`, rows(a)),
  anSenders: (a) => held(`senders ${a}`, { rows: [], total: 0 }),
  anQuery: (a, { filter }) => held(`query ${filter.q}`, rows(`search ${filter.q}`)),
  anDelete: (a, req) => { deleted.push({ a, req }); return held(`plan ${a}`, { messages: 1, bytes: 9, folders: [] }); },
};
const ctx = vm.createContext({
  API, console, setTimeout, clearTimeout, activeAccounts: () => ctx.state.accounts, state: { accounts: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }], currentAccount: 'A', settings: {} },
  I18n: { t: (s) => s, lang: () => 'en', num: (n, d = 0) => n.toFixed(d) }, toast() {}, ViewUrl: { sync() {} }, iconHtml: () => '', Tasks: { add() {} }, Dialog: { onOutsideClick() {}, keepFocus: () => () => {}, confirm: async () => { ctx.asked = true; return false; } }, loadMessages() {},
  document: {
    getElementById: el,
    querySelector: () => null,
    querySelectorAll: (q) => (q === '#an-tabs button' ? tabs : []),
    createElement: () => ({ set textContent(v) { this.innerHTML = String(v); }, innerHTML: '' }),
  },
});
vm.runInContext(`${fs.readFileSync(new URL('../public/js/analytics.js', import.meta.url), 'utf8')}\nthis.Analytics = Analytics;`, ctx);

const page = () => el('an-body').innerHTML;
const go = async (t) => { tabs.find((x) => x.id === t).on.click(); await tick(); };
const account = async (a) => { el('an-account').value = a; el('an-account').on.change({ target: el('an-account') }); await tick(); };
const search = async (q) => { el('an-q').value = q; el('btn-an-search').on.click(); await tick(); };

ctx.Analytics.init();
ctx.Analytics.open();
await tick();
await release('summary A');

await go('largest');
await release('largest A');
ok(/Mail in A/.test(page()), 'the table of the chosen account is shown');

await account('B');
ok(!/Mail in A/.test(page()), 'the old account\'s rows are gone the moment another one is chosen');
await release('summary B');
await release('largest B');
ok(/Mail in B/.test(page()), 'the new account\'s rows appear');

// The old account's table is still under way when the switch happens.
await go('overview');
await go('largest');
await account('A');
await release('summary A');
await release('largest A');
await release('largest B');
ok(/Mail in A/.test(page()) && !/Mail in B/.test(page()), 'a late table of the old account is dropped');

await account('B');
await account('A');
await release('summary A');
await release('largest A');
await release('summary B');
ok(/Mail in A/.test(page()), 'a late summary of the old account is dropped');

await go('largest');
await go('overview');
await release('largest A');
ok(!/Mail in A/.test(page()), 'a late table does not replace the tab opened since');

await go('cleanup');
await search('one');
await search('two');
await release('query two');
await release('query one');
ok(/search two/.test(el('an-results').innerHTML) && !/search one/.test(el('an-results').innerHTML), 'an older search does not overtake a newer one');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
