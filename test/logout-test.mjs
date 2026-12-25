// Logging out (public/js/logout.js): the question says what will really happen,
// and the order of what does happen loses nothing and pretends nothing.
//
//   node test/logout-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const src = fs.readFileSync(new URL('../public/js/logout.js', import.meta.url), 'utf8');

function make({ online = true, answer = 'logout', confirm = true, unsaved = false, saves = true, queued = 0, push = false, offline = true, server = { ok: true, json: async () => ({ ok: true }) } } = {}) {
  const log = [];
  let asked = '';
  const ctx = vm.createContext({
    setTimeout, console, state: { username: '<eva>' }, esc: (s) => String(s).replace(/</g, '&lt;'), I18n: { t: (s) => s },
    Dialog: {
      alert: async () => { log.push('alert'); }, confirm: async () => { log.push('confirm'); return confirm; },
      choose: async (_m, o) => { asked = o.bodyHtml; log.push('ask'); return answer; },
    },
    Connection: { isOnline: () => online }, Offline: { enabled: () => offline, wipe: async () => log.push('wipe') }, Outbox: { count: () => queued },
    Compose: { hasUnsavedText: () => unsaved, saveOpenDraft: async () => { log.push('draft'); return saves; } },
    Notifications: { get active() { return push; }, logout: async () => { log.push('push-off'); } },
    fetch: async (u) => { log.push(u); if (!server) throw new Error('down'); return server; },
    location: { replace: (u) => log.push('go ' + u) },
    ViewUrl: { forget: () => log.push('forget') },
  });
  vm.runInContext(src + '\nthis.L = Logout;', ctx);
  return { L: ctx.L, log, asked: () => asked };
}
const run = async (o) => { const m = make(o); await m.L.ask(); return m; };

console.log('the question');
{
  const { L } = make();
  const text = (c) => L.lines(c).map((l) => l.text).join('|');
  ok(L.lines({}).length === 1, 'nothing special: one plain sentence');
  ok(/offline reading/.test(text({ offlineCopies: true })) && !/otification/.test(text({ offlineCopies: true })), 'offline copies only where there are any');
  ok(/otifications/.test(text({ push: true })), 'notifications only where this device gets them');
  ok(!L.lines({ offlineCopies: true, push: true, unsavedDraft: true }).some((l) => l.warn), 'none of that is a warning');
  ok(L.lines({ queued: 3 }).filter((l) => l.warn).length === 1, 'changes that would be lost are');
  ok(/^1 change /.test(L.lines({ queued: 1 }).at(-1).text), 'one of them is singular');
  const m = await run({ queued: 3 });
  ok(m.asked().includes('&lt;eva>') && m.asked().includes('3 changes'), 'it names the user (escaped) and the number');
}

console.log('what happens');
{
  ok((await run({ answer: null })).log.join() === 'ask', 'cancelled: nothing at all');
  ok((await run()).log.join() === 'ask,push-off,/api/logout,forget,wipe,go /login.html', 'in order, and the wipe only after the server ended the session');
  ok((await run({ unsaved: true })).log[1] === 'draft', 'a half-written message is saved first');
  ok((await run({ unsaved: true, saves: false, confirm: false })).log.join() === 'ask,draft,confirm', 'not saved: asked again, and No stays');
  ok((await run({ unsaved: true, saves: false })).log.at(-1) === 'go /login.html', 'and Yes goes on');
}

console.log('without a connection');
{
  ok((await run({ online: false })).log.join() === 'alert', 'known to be offline: says so, deletes nothing');
  const m = await run({ server: null });
  ok(!m.log.includes('wipe') && m.log.at(-1) === 'alert', 'the server not answering after all: the same');
  const sw = await run({ server: { ok: false, json: async () => ({}) } });
  ok(!sw.log.includes('wipe') && sw.log.at(-1) === 'alert', 'so does the service worker\'s 503 stand-in');
}
{
  const go = async (redirect) => (await run({ server: { ok: true, json: async () => ({ redirect }) } })).log.at(-1);
  ok(await go('https://idp.example/end') === 'go https://idp.example/end', 'single sign-on: on to the provider\'s logout page');
  ok(await go('javascript:alert(1)') === 'go /login.html', 'but only to a web address');
}

console.log('the button');
{
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const btn = /<button[^>]*id="btn-logout"[\s\S]*?<\/button>/.exec(html)?.[0] || '';
  ok(/<span>Log out<\/span>/.test(btn) && /logout\.svg/.test(btn), 'carries the words and the door icon');
  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  ok(!/#btn-logout(?!\))[^{]*\{[^}]*(clip-path|position: absolute)/.test(css), 'and no width hides the words again');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
