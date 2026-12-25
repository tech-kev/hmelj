// Registering this device for push (public/js/notifications.js, public/sw.js):
// one registration at a time, whoever asks for it, the last press of on or off
// is what holds, and nothing that hangs or fails stands in the way of the next
// one. And what the page says after a test arrived, for each system.
//
//   node test/push-register-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const read = (f) => fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
const SRC = read('js/notifications.js'), SW = read('sw.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'AQID';
// The limits of 30 and 65 seconds pass a hundred times faster here.
const fast = (fn, ms = 0) => setTimeout(fn, ms >= 1000 ? ms / 100 : ms);

/** Web Locks as the browser has them: first come, first served, across tabs. */
function lockManager() {
  let held = false; const queue = [];
  const next = () => { if (!held) queue.shift()?.(); };
  return {
    request: (_name, { signal } = {}, fn) => new Promise((yes, no) => {
      const go = async () => { signal?.removeEventListener('abort', gone); held = true; try { yes(await fn({})); } catch (e) { no(e); } held = false; next(); };
      const gone = () => { queue.splice(queue.indexOf(go), 1); no(new Error('AbortError')); };
      signal?.addEventListener('abort', gone);
      queue.push(go); next();
    }),
  };
}

/** One browser: its push service, its storage, its locks, and the server. */
function machine({ locks = true } = {}) {
  const m = { sub: null, made: 0, running: 0, most: 0, hang: 0, refuse: 0, server: new Map(), posts: 0, storage: new Map(), locks: locks ? lockManager() : undefined, hangPost: 0 };
  const object = (s) => s && { ...s, options: { applicationServerKey: Uint8Array.from([1, 2, 3]).buffer }, toJSON: () => ({ endpoint: s.endpoint }), unsubscribe: async () => { await sleep(2); if (m.sub === s) m.sub = null; return true; } };
  m.pushManager = {
    getSubscription: async () => { await sleep(1); return object(m.sub); },
    subscribe: async () => {
      m.running++; m.most = Math.max(m.most, m.running);
      try {
        if (m.hang) { m.hang--; await new Promise((r) => { m.release = r; }); }
        await sleep(8);
        if (m.refuse) { m.refuse--; throw new Error('push service error'); }
        const s = m.sub = { endpoint: `https://push.example/${++m.made}` };
        return object(s);
      } finally { m.running--; }
    },
  };
  m.reg = { pushManager: m.pushManager };
  m.subscribe = async (sub, _ua, replaces) => { m.posts++; if (m.hangPost) { m.hangPost--; await new Promise(() => {}); } await sleep(3); if (replaces) m.server.delete(replaces); m.server.set(sub.endpoint, {}); };
  m.agrees = () => m.server.size === (m.sub ? 1 : 0) && (!m.sub || m.server.has(m.sub.endpoint));
  return m;
}

function tab(m, { ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', nav = {}, standalone = false, permission = 'granted', ...more } = {}) {
  const NotificationStub = { permission, requestPermission: async () => { await m.question; return (NotificationStub.permission = 'granted'); } };
  const ctx = vm.createContext({
    console: { warn() {} }, setTimeout: fast, clearTimeout, AbortController, Uint8Array, Response, atob, URL,
    I18n: { t: (s) => s }, document: { hidden: false, addEventListener() {}, getElementById: () => null },
    localStorage: { getItem: (k) => m.storage.get(k) ?? null, setItem: (k, v) => m.storage.set(k, v), removeItem: (k) => m.storage.delete(k) },
    caches: { open: async () => ({ match: async () => null, put: async () => {} }), delete: async () => true },
    navigator: { userAgent: ua, platform: '', maxTouchPoints: 0, locks: m.locks, serviceWorker: { ready: Promise.resolve(m.reg), getRegistration: async () => m.reg, getRegistrations: async () => [m.reg] }, ...nav },
    Notification: NotificationStub, PushManager: class {}, matchMedia: () => ({ matches: standalone }), location: { hostname: 'mail.example.org' },
    state: { session: { vapidPublicKey: KEY }, settings: { desktopNotifications: true } },
    saveServerSettings: async (p) => ({ ...p }),
    API: {
      pushSubscribe: m.subscribe, pushMissed: async () => ({ cursor: 0 }),
      pushUnsubscribe: async (id) => { await sleep(2); m.server.delete(id); },
      pushSubscriptions: async () => { await sleep(3); return [...m.server].map(([id, d]) => ({ id, ...d })); },
    },
    ...more,
  });
  ctx.window = ctx; ctx.window.isSecureContext = true;
  vm.runInContext(SRC + '\nthis.N = Notifications;', ctx);
  return ctx.N;
}

/** The service worker's answer to `pushsubscriptionchange`. */
function worker(m) {
  const on = {};
  const self = { addEventListener: (n, f) => { on[n] = f; }, navigator: { userAgent: 'x', locks: m.locks }, registration: m.reg, clients: {}, location: { origin: 'https://mail.example.org' } };
  const ctx = vm.createContext({
    self, console, setTimeout: fast, clearTimeout, AbortController, Response, Request, URL, caches: {},
    fetch: async (url, o) => {
      if (url === '/api/session') return { ok: true, json: async () => ({ loggedIn: true, vapidPublicKey: KEY }) };
      const b = JSON.parse(o.body); await m.subscribe(b.subscription, '', b.replaces); return { ok: true };
    },
  });
  vm.runInContext(SW, ctx);
  return () => { let done; on.pushsubscriptionchange({ waitUntil: (p) => { done = p; } }); return done; };
}

for (const locks of [true, false]) {
  console.log(locks ? 'one at a time, with locks' : 'one at a time, in a browser without locks');
  {
    const m = machine({ locks }), n = tab(m);
    const r = await Promise.all([n.ensure(), n.turnOn(), n.ensure(), n.turnOn()]);
    ok(m.made === 1 && m.most === 1 && m.agrees(), 'the check at the start and the switch together make one subscription', JSON.stringify([m.made, m.most]));
    ok(m.posts === 1 && r[1] && r[3] && n.active, 'they share it, and both say it worked', String(m.posts));
  }
  {
    const m = machine({ locks }), n = tab(m);
    const [a, b] = [n.turnOn(), n.turnOff()]; await Promise.all([a, b]);
    ok(!m.sub && !m.server.size && !n.active, 'on, then off at once: off');
    await Promise.all([n.turnOn(), n.turnOff(), n.turnOn()]);
    ok(m.sub && m.agrees() && n.active && m.most === 1, 'on, off, on: on');
    await Promise.all([n.turnOff(), n.turnOn(), n.turnOff()]);
    ok(!m.sub && !m.server.size && !n.active, 'off, on, off: off');
  }
  {
    const m = machine({ locks }), n = tab(m); m.refuse = 1;
    ok(!await n.turnOn() && /push service error/.test((await n.explain([])).text), 'one that fails is reported');
    ok(await n.turnOn() && m.agrees(), 'and the next one goes through');
  }
  {
    const m = machine({ locks }), n = tab(m); m.hang = 1;
    const first = n.turnOn(); await sleep(20);
    const off = n.turnOff(), again = n.turnOn();
    ok(!await first, 'one that hangs is given up'); await off;
    ok(await again && m.agrees(), 'and holds up neither off nor on');
    const posts = m.posts; m.release(); await sleep(40);
    ok(m.posts === posts && n.active, 'answering after all, it no longer tells the server anything');
  }
  {
    const m = machine({ locks }), n = tab(m); m.hangPost = 1;
    ok(!await n.turnOn() && await n.turnOn() && m.made === 1 && m.agrees(), 'the server not answering: the next attempt keeps the subscription');
  }
}

console.log('off while something is still being asked');
{
  const m = machine(); let answer; m.question = new Promise((r) => { answer = r; });
  const n = tab(m, { permission: 'default' });
  const on = n.turnOn(); await sleep(5); await n.turnOff(); answer();
  ok(!await on && !m.sub && m.storage.get('hmelj-notify-off') === '1', 'the permission given only after "off" does not turn it on');
}
{
  const m = machine(), n = tab(m); await n.turnOn();
  const check = n.ensure(); await sleep(2); await n.turnOff(); await check;
  ok(!n.active && !m.sub, 'nor does the check that was under way');
}
{
  const m = machine(), n = tab(m); m.hang = 1;
  const on = n.turnOn(); await sleep(20); const t0 = Date.now(); await n.logout();
  ok(Date.now() - t0 < 100, 'logging out does not wait for a registration that hangs');
  m.release(); await on; await sleep(20);
  ok(!m.sub && !m.server.size && !m.posts, 'and what it still brings belongs to nobody');
}

console.log('several tabs, and the service worker');
{
  const m = machine(), a = tab(m), b = tab(m);
  await Promise.all([a.ensure(), b.ensure(), b.turnOn()]);
  ok(m.made === 1 && m.most === 1 && m.agrees() && a.active && b.active, 'two tabs make one subscription');
  m.server.get(m.sub.endpoint).renew = true;
  await Promise.all([a.ensure(), b.ensure()]);
  ok(m.made === 2 && m.agrees(), 'one that has to be renewed is renewed once', String(m.made));
  await Promise.all([a.turnOff(), b.turnOn()]);
  ok(m.sub && m.agrees(), 'off here, then on there: on');
  await Promise.all([b.turnOn(), a.turnOff()]);
  ok(!m.sub && !m.server.size, 'on there, then off here: off');
}
for (const first of ['page', 'service worker']) {
  const m = machine(), n = tab(m), changed = worker(m);
  await Promise.all(first === 'page' ? [n.turnOn(), changed()] : [changed(), n.turnOn()]);
  ok(m.made === 1 && m.most === 1 && m.agrees() && n.active, `the permission given again (Chrome wakes both), the ${first} first: one subscription`, JSON.stringify([m.made, m.most]));
}
{
  const m = machine(), n = tab(m); m.locks.request('hmelj-push', {}, () => new Promise(() => {}));
  ok(await n.turnOn() && m.agrees(), 'a frozen tab that never gives the lock back is not waited for for ever');
}

console.log('nothing to see although it arrived');
{
  const UA = {
    mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
    android: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
    samsung: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  };
  const chrome = { userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Google Chrome' }] } };
  const hint = (ua, o = {}) => tab(machine(), { ua: UA[ua], ...o }).testHint();
  const is = (text, name, where, what) => ok(text.includes(`for ${name} `) || text.includes(`on ${name} `) ? text.includes(where) && !text.includes('{') : false, what, text);
  is(hint('mac', { nav: chrome }), 'Google Chrome', 'System Settings › Notifications', 'Chrome on a Mac');
  is(hint('mac', { nav: chrome, standalone: true }), 'Hmelj (Google Chrome)', 'System Settings', 'installed there, under either name');
  is(hint('safari'), 'mail.example.org', 'System Settings', 'Safari on a Mac lists the site itself');
  is(hint('safari', { standalone: true }), 'Hmelj', 'System Settings', 'and an app in the Dock by its name');
  is(hint('edge'), 'Microsoft Edge', 'Settings › System › Notifications', 'Edge on Windows');
  is(hint('android', { nav: chrome }), 'Chrome', 'Settings › Apps', 'Chrome on Android');
  is(hint('samsung'), 'Samsung Internet', 'Settings › Apps', 'Samsung Internet');
  is(hint('iphone', { standalone: true }), 'Hmelj', 'under Settings › Notifications', 'the web app on an iPhone');
  is(hint('safari', { standalone: true, nav: { platform: 'MacIntel', maxTouchPoints: 5 } }), 'Hmelj', 'under Settings › Notifications', 'an iPad, which calls itself a Mac');
  is(hint('linux'), 'Firefox', 'in the system settings', 'Firefox on Linux');
  is(hint('mac', { nav: { userAgentData: { brands: [{ brand: 'Chromium' }] } } }), 'your browser', 'System Settings', 'a browser nobody knows is not called Chrome');
  const used = [...SRC.matchAll(/t\('(Nothing to see\?[^']*|Arrived on this device|your browser)'\)/g)].map((x) => x[1]);
  for (const l of ['de', 'en', 'fr', 'sl']) {
    const c = JSON.parse(read(`i18n/${l}.json`)); const all = Object.assign({}, ...Object.values(c).filter((v) => v && typeof v === 'object' && !Array.isArray(v)), c);
    ok(used.length >= 6 && [...used, 'Arrived on this device'].every((k) => all[k] && all[k].includes('{name}') === k.includes('{name}')), `translated with the name in it: ${l}`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
