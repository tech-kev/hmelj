// "Save all mail" (public/js/offlineAll.js): one account kept whole on a device,
// with the real client scripts, a real Hmelj and a real IMAP server.
//
//   node --openssl-legacy-provider test/offline-all-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { startHmelj, startImap, api, imapClient, rawMail, freePort, sleep, REPO } from './filter-e2e-harness.mjs';
import { MiniIndexedDB, IDBKeyRange } from './mini-indexeddb.mjs';
import { deviceCopyScope } from '../server/scope.js';

let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${ok || extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`); if (!ok) failed++; };
const until = async (fn, what, ms = 90000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const r = await fn(); if (r) return r; } throw new Error(`waited in vain: ${what}`); };

const SCRIPTS = ['settingLimits', 'searchSyntax', 'listSort', 'offlineDb', 'ownWrites', 'offline', 'api', 'offlineAll'].map((n) => [n, fs.readFileSync(path.join(REPO, 'public/js', `${n}.js`), 'utf8')]);
/** One opened app. The same `idb` again is the same device after a restart. */
function open(idb, answer, settings = {}) {
  const storage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  const net = { up: true };
  const asked = []; // [folder, uid] of every body asked for
  const window = { Connection: { isOnline: () => net.up, onChange() {}, noteFailure() {}, noteSuccess() {} } };
  const ctx = vm.createContext({
    window, console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, AbortController, indexedDB: idb, IDBKeyRange, structuredClone,
    localStorage: storage(), sessionStorage: storage(), location: { pathname: '/' }, document: { hidden: false, addEventListener() {} },
    navigator: { storage: { estimate: async () => (idb.quota === Infinity ? {} : { quota: idb.quota + 50 * 1024 * 1024, usage: idb.used }) } },
    fetch: async (url, opts) => {
      if (!net.up) throw new TypeError('Failed to fetch');
      const m = /\/api\/messages\/([^/]+)\/bodies/.exec(url);
      if (m) for (const uid of JSON.parse(opts.body).uids) asked.push([decodeURIComponent(m[1]), String(uid)]);
      return answer(url, opts);
    },
  });
  ctx.localStorage.setItem('hmelj-device-settings', JSON.stringify({ offlineMessages: 10, offlineMaxMb: 8, ...settings }));
  for (const [name, code] of SCRIPTS) vm.runInContext(code, ctx, { filename: `${name}.js` });
  Object.assign(window, vm.runInContext('({ API })', ctx));
  const { Offline, OfflineAll, OfflineDb } = window;
  const state = async (id) => (await OfflineAll.states()).get(id);
  return { ...window, net, asked, state, settled: (id) => until(async () => { const s = await state(id); return s && !s.open && !OfflineAll.isRunning() && s; }, 'all of it saved') };
}
const twice = (asked) => asked.length - new Set(asked.map(String)).size;
const rows = async (dev, store) => dev.OfflineDb.getAll(store);
const FOLDER_TYPES = (list) => list.map(([p, specialUse]) => ({ path: p, specialUse, delimiter: '/' }));

console.log('which folders');
{
  const gmail = { imap: { host: 'imap.gmail.com' } };
  const g = deviceCopyScope(FOLDER_TYPES([['INBOX'], ['Work'], ['[Gmail]/All Mail', '\\All'], ['[Gmail]/Starred', '\\Flagged'], ['[Gmail]/Important', '\\Important'], ['[Gmail]/Trash', '\\Trash'], ['[Gmail]/Spam', '\\Junk']]), gmail);
  check(JSON.stringify([...g]) === JSON.stringify([['INBOX', 'label'], ['Work', 'label'], ['[Gmail]/All Mail', 'own']]), 'Gmail: All Mail holds them, labels only show them again, no Trash, no Spam', [...g]);
  const o = deviceCopyScope(FOLDER_TYPES([['INBOX'], ['Trash', '\\Trash'], ['Trash/Old'], ['Junk', '\\Junk'], ['All', '\\All'], ['Projects']]), { imap: { host: 'mail.example' } });
  check(JSON.stringify([...o]) === JSON.stringify([['INBOX', 'own'], ['Projects', 'own']]), 'elsewhere: every folder is its own, "all messages" is left out', [...o]);
}

console.log('Gmail on the device');
{
  // 40 messages in All Mail, 10 of them also in the inbox, under other uids.
  const row = (uid, n) => ({ uid, mid: `m${n}`, subject: `Subject ${n}`, from: { address: 'x@test.example' }, date: new Date(1.7e12 + n * 1e6).toISOString() });
  const all = Array.from({ length: 40 }, (_, i) => row(1000 + i, i));
  const boxes = { INBOX: all.slice(30).map((m, i) => ({ ...m, uid: i + 1 })), 'All Mail': all };
  const answer = async (url, opts) => {
    const json = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('/api/accounts')) return json([{ id: 'g' }]);
    if (url.startsWith('/api/folders')) return json([{ path: 'INBOX', deviceCopy: 'label', total: 10 }, { path: 'All Mail', deviceCopy: 'own', total: 40 }, { path: 'Trash', deviceCopy: null, total: 5 }]);
    const [, folder, what] = /messages\/([^/]+)\/(\w+)/.exec(decodeURIComponent(url));
    if (what === 'ids') return json({ uids: boxes[folder].map((m) => m.uid) });
    const { uids, idsOnly } = JSON.parse(opts.body);
    const list = boxes[folder].filter((m) => uids.includes(m.uid));
    if (what === 'rows') return json({ messages: idsOnly ? list.map(({ uid, mid }) => ({ uid, mid })) : list });
    return json({ messages: list.map(({ mid, ...m }) => ({ ...m, text: `text of ${mid}` })), gone: [], failed: [] });
  };
  const dev = open(new MiniIndexedDB(), answer);
  await dev.Offline.init('tester');
  await dev.API.get('/api/accounts');
  check((await dev.OfflineAll.estimate('g')).total === 40, 'counted once: 40, not 50');
  await dev.OfflineAll.start('g');
  const s = await dev.settled('g');
  check(s.done === 40 && s.total === 40, 'the figures say 40 of 40', s);
  check(dev.asked.length === 40, 'each body was asked for once', dev.asked.length);
  check((await rows(dev, 'bodies')).length === 40 && (await rows(dev, 'envelopes')).length === 50, '40 bodies, 50 list rows');
  dev.net.up = false;
  const fromInbox = await dev.Offline.recall('/api/message/INBOX/10?account=g');
  check(fromInbox?.text === 'text of m39' && fromInbox.uid === 10, 'opens from the inbox as well', fromInbox);
  const inbox = await dev.Offline.buildList({ scopes: [{ account: 'g', folder: 'INBOX' }] });
  check(inbox.total === 10 && inbox.messages[0].folder === 'INBOX' && inbox.messages[0].uid === 10, 'the inbox lists its ten', inbox.messages[0]);
  const hits = await dev.Offline.buildList({ scopes: [{ account: 'g', folder: 'INBOX' }], q: 'text', everywhere: true });
  check(hits.total === 40, 'a search over everything finds each once', hits.total);
}

console.log('a database from before');
{
  const idb = new MiniIndexedDB();
  await new Promise((done) => {
    const req = idb.open('hmelj-offline', 1);
    req.onupgradeneeded = () => {
      for (const n of ['envelopes', 'kv', 'lists', 'bodies', 'bodyIndex', 'meta']) req.result.createObjectStore(n, { keyPath: 'key' });
      req.result.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true });
      req.transaction.objectStore('envelopes').put({ key: 'tester\0a\0INBOX\0' + '1', user: 'tester', account: 'a', folder: 'INBOX', uid: 1, date: 5, search: 'hello find me', text: 'find me', msg: { uid: 1, subject: 'Hello' } });
      req.transaction.objectStore('meta').put({ key: 'user', value: 'tester' });
    };
    req.onsuccess = done;
  });
  const dev = open(idb, async () => { throw new TypeError('offline'); });
  await dev.Offline.init('tester');
  const [row] = await rows(dev, 'envelopes');
  check(row.search === 'hello' && row.text === undefined, 'the text is no longer in the row', row);
  const r = await dev.Offline.buildList({ scopes: [{ account: 'a', folder: 'INBOX' }], q: 'find' });
  check(r.total === 1 && (await dev.Offline.buildList({ scopes: [{ account: 'a', folder: 'INBOX' }] })).total === 1, 'and is still found, and listed');
}

const USER = 'me@test.local', PASS = 'geheim';
const imap = await startImap({ user: USER, pass: PASS });
const box = await imapClient({ port: imap.port, user: USER, pass: PASS });
for (const f of ['Junk', 'Projects', 'Projects.Old']) await box.mailboxCreate(f);
const put = (folder, n, day) => imap.server.appendMessage(folder, [], new Date(Date.UTC(2020, 0, 1 + day)), Buffer.from(rawMail({ from: 'x@test.example', to: USER, subject: `${folder} ${n}`, body: `needle-${folder.replace('.', '')}-${n}. ${'lorem ipsum '.repeat(100)}`, date: new Date(Date.UTC(2020, 0, 1 + day)) })));
for (let i = 0; i < 130; i++) put('INBOX', i, 1000 + i);
for (let i = 0; i < 70; i++) put('Projects', i, 500 + i);
for (let i = 0; i < 30; i++) put('Projects.Old', i, i);
for (let i = 0; i < 4; i++) { put('Trash', i, i); put('Junk', i, i); }
const TOTAL = 230;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-offline-all-'));
const app = await startHmelj({ dataDir, port: await freePort() });
try {
  const call = api(app.base);
  let cookie = '';
  const answer = async (url, opts = {}) => {
    const r = await fetch(app.base + url, { ...opts, headers: { ...opts.headers, cookie } });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return r;
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  await answer('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: 'tester-passwort' }) });
  const server = { host: '127.0.0.1', secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false };
  const { id } = await call('POST', '/api/accounts', { type: 'imap', label: 'T', email: USER, imap: { ...server, port: imap.port }, smtp: { ...server, sameServer: false, sameCredentials: false, port: 1 }, sentFolder: 'Sent', trashFolder: 'Trash', junkFolder: 'Junk' });
  await call('PUT', '/api/settings', { syncBackfillLimit: 50 });
  const sync = () => call('POST', `/api/sync-now?account=${id}`);
  await sync(); await sync();

  console.log('all of it, with a break');
  const idb = new MiniIndexedDB();
  let dev = open(idb, answer);
  await dev.Offline.init('tester');
  await dev.API.get('/api/accounts');
  check((await dev.OfflineAll.countOf(id)) === TOTAL, 'the count is known beforehand, without Trash and Spam', await dev.OfflineAll.countOf(id));
  await dev.OfflineAll.start(id);
  await until(async () => { const x = await dev.state(id); return x.phase === 'bodies' && x.done >= 40; }, 'a part');
  await dev.OfflineAll.pause(id);
  await until(() => !dev.OfflineAll.isRunning(), 'standing still');
  const had = (await rows(dev, 'bodies')).length;
  const newest = Math.min(...(await rows(dev, 'bodies')).map((b) => b.date));
  check(had >= 40 && had < TOTAL, 'paused in the middle', had);
  check((await rows(dev, 'bodies')).every((b) => b.folder === 'INBOX') && newest > Date.UTC(2022, 0, 1), 'the newest came first');
  await sleep(1500);
  check((await rows(dev, 'bodies')).length === had && (await dev.state(id)).paused === 'user', 'and stays paused');

  const asked = dev.asked;
  dev = open(idb, answer); // the app was closed and opened again
  await dev.Offline.init('tester');
  dev.OfflineAll.schedule(0);
  await sleep(300);
  check(dev.asked.length === 0, 'opened again: still paused');
  await dev.OfflineAll.resume(id);
  await until(async () => (await rows(dev, 'bodies')).length >= had + 30, 'some more');
  dev.net.up = false; // the connection goes, in the middle of it
  await until(() => !dev.OfflineAll.isRunning(), 'standing still');
  check((await dev.state(id)).wait === 'offline', 'waits for the connection');
  dev.net.up = true;
  dev.OfflineAll.schedule(0);
  const s = await dev.settled(id);
  check(s.done === TOTAL && s.total === TOTAL && !s.failed && !s.lost, `${TOTAL} of ${TOTAL}, far beyond syncBackfillLimit`, s);
  check((await rows(dev, 'bodies')).length === TOTAL, 'every body is here');
  check(Math.abs(s.bytes - (await dev.Offline.usage()).accounts[id].bytes) < 10, 'the size shown is the size saved');
  // Only what was on its way as the connection went is asked for again.
  check(twice([...asked, ...dev.asked]) <= 10, 'nothing was loaded twice', twice([...asked, ...dev.asked]));
  check(!(await rows(dev, 'envelopes')).some((e) => ['Trash', 'Junk'].includes(e.folder)), 'nothing from Trash or Spam');

  console.log('the ordinary limits leave it alone');
  await dev.Offline.prefetch({ force: true });
  await dev.OfflineDb.evictTo(0, new Set((await dev.OfflineAll.states()).keys()));
  check((await rows(dev, 'bodies')).length === TOTAL, 'ten messages per account and a full cache: still all of it', (await rows(dev, 'bodies')).length);

  console.log('without a connection');
  dev.net.up = false;
  const old = [{ account: id, folder: 'Projects.Old' }];
  const page2 = await dev.Offline.buildList({ scopes: old, page: 2, pageSize: 20 });
  check(page2.total === 30 && page2.messages.length === 10 && page2.messages[9].subject === 'Projects.Old 0', 'the last page of a subfolder', page2.messages.at(-1));
  const found = await dev.Offline.buildList({ scopes: [{ account: id, folder: 'INBOX' }], q: 'needle-ProjectsOld-3.', everywhere: true });
  check(found.total === 1 && found.messages[0].folder === 'Projects.Old', 'a search finds the text of an old message', found.total);
  const read = await dev.API.get(`/api/message/${found.messages[0].folder}/${found.messages[0].uid}?account=${id}`);
  check(/needle-ProjectsOld-3\./.test(read.text), 'and it opens');
  dev.net.up = true;

  console.log('afterwards');
  put('INBOX', 'new', 2000);
  await box.mailboxOpen('Projects');
  await box.messageDelete('1:3', { uid: true });
  await box.mailboxClose();
  await sync(); await sync();
  dev.asked.length = 0;
  await dev.OfflineAll.check();
  await until(async () => (await rows(dev, 'bodies')).some((b) => b.msg.subject === 'INBOX new'), 'the new message');
  await dev.settled(id);
  check(dev.asked.length === 1, 'only the new message is loaded', dev.asked);
  check(!(await rows(dev, 'envelopes')).some((e) => e.folder === 'Projects' && e.uid <= 3) && (await rows(dev, 'bodies')).length === TOTAL - 2, 'deleted ones are gone here too', (await rows(dev, 'bodies')).length);

  console.log('only the newest again');
  await dev.OfflineAll.stop(id);
  check((await rows(dev, 'bodies')).length === 10 && (await rows(dev, 'envelopes')).length === 10 && (await rows(dev, 'texts')).length === 10, 'ten are left', (await rows(dev, 'bodies')).length);
  check((await dev.OfflineAll.states()).size === 0, 'and it is no longer kept whole');

  console.log('no room');
  const small = new MiniIndexedDB();
  small.quota = 500 * 1024;
  dev = open(small, answer);
  await dev.Offline.init('tester');
  await dev.API.get('/api/accounts');
  await dev.OfflineAll.start(id);
  const full = await until(async () => { const x = await dev.state(id); return x.paused && !dev.OfflineAll.isRunning() && x; }, 'the end of the room');
  const some = (await rows(dev, 'bodies')).length;
  check(full.paused === 'space' && some > 0 && some < TOTAL - 2, 'stops and says why', { full, some });
  check((await rows(dev, 'bodyIndex')).length === some, 'nothing half written');
  const before = dev.asked.length;
  await sleep(1500);
  check(dev.asked.length === before, 'and does not go on trying');
  small.quota = Infinity;
  await dev.OfflineAll.resume(id);
  check((await dev.settled(id)).done === TOTAL - 2, 'goes on once there is room');

  console.log('logging out in the middle');
  dev = open(new MiniIndexedDB(), answer);
  await dev.Offline.init('tester');
  await dev.API.get('/api/accounts');
  await dev.OfflineAll.start(id);
  await until(async () => (await rows(dev, 'bodies')).length > 5, 'the first ones');
  await dev.Offline.wipe();
  await sleep(1500);
  await until(() => !dev.OfflineAll.isRunning(), 'standing still');
  for (const store of ['envelopes', 'texts', 'bodies', 'bodyIndex', 'meta']) check((await rows(dev, store)).length === 0, `nothing left in ${store}`, (await rows(dev, store)).length);
} finally {
  app.close();
  await box.logout().catch(() => {});
  await imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `\n${failed} FAILED` : '\nall ok');
process.exit(failed ? 1 : 0);
