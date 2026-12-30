// Die gespeicherte Kopie, die auf dem Schirm steht, solange der Server noch antwortet
// (offline.js#peek, ownWrites.js, api.js#_peek): was sie zeigen darf und was nicht.
//
//   node test/saved-first-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { MiniIndexedDB, IDBKeyRange } from './mini-indexeddb.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (ok, name, extra) => { console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${ok || extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCRIPTS = ['settingLimits', 'searchSyntax', 'listSort', 'offlineDb', 'ownWrites', 'offline', 'api'].map((n) => [n, fs.readFileSync(path.join(REPO, 'public/js', `${n}.js`), 'utf8')]);

const storage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
/** Eine geöffnete App. Dieselben `idb` und `local` noch einmal sind dasselbe Gerät nach dem Neuladen. */
async function open({ idb = new MiniIndexedDB(), local = storage(), answer }) {
  const window = { Connection: { isOnline: () => true, onChange() {}, noteFailure() {}, noteSuccess() {} } };
  const ctx = vm.createContext({
    window, console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, AbortController, indexedDB: idb, IDBKeyRange, structuredClone,
    localStorage: local, sessionStorage: storage(), location: { pathname: '/' }, document: { hidden: false, addEventListener() {} },
    navigator: { storage: { estimate: async () => ({}) } }, fetch: (url, opts) => answer(url, opts),
  });
  for (const [name, code] of SCRIPTS) vm.runInContext(code, ctx, { filename: `${name}.js` });
  const api = vm.runInContext('API', ctx);
  window.API = api;
  await window.Offline.init('tester');
  return { ...window, API: api, idb, local };
}
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const row = (uid, more = {}) => ({ uid, subject: `Mail ${uid}`, date: '2026-12-29T10:00:00.000Z', seen: false, flagged: false, ...more });
const uids = (list) => list && Array.from(list.messages, (m) => m.uid);

/** Ein Server mit einem Postfach, dessen Antworten sich festhalten lassen. */
function server(boxes, uidv = '1') {
  const s = { boxes, uidv, hold: null, fail: false, html: '<p>hi</p>' };
  s.answer = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      if (s.hold) await s.hold;
      return s.fail ? json({ error: 'nope' }, 500) : json({ ok: true });
    }
    const p = decodeURIComponent(url.split('?')[0]);
    const list = /^\/api\/messages\/([^/]+)$/.exec(p);
    if (list) return json({ total: s.boxes[list[1]].length, page: 1, messages: s.boxes[list[1]], uidv: { a: { [list[1]]: s.uidv } } });
    if (p === '/api/unified/inbox') return json({ total: s.boxes.INBOX.length, page: 1, messages: s.boxes.INBOX.map((m) => ({ ...m, folder: 'INBOX', account: { id: 'a' } })) });
    if (p.startsWith('/api/message/')) return json({ uid: Number(p.split('/').pop()), subject: 'x', html: s.html });
    if (p.startsWith('/api/thread/')) return json({ messages: s.boxes.INBOX.slice(0, 2) });
    return json([]);
  };
  return s;
}
const SAVED = { live: { saved: true } };

console.log('list');
{
  const s = server({ INBOX: [row(1), row(2), row(3, { seen: true })] });
  const dev = await open({ answer: s.answer });
  const saved = (opts = {}) => dev.API.messages('INBOX', { page: 1, ...opts, ...SAVED }, 'a');
  check(await saved() === null, 'never asked for: no copy');
  await dev.API.messages('INBOX', { page: 1 }, 'a');
  await dev.API.messages('INBOX', { page: 1, unread: true }, 'a');
  await dev.API.unified('inbox', { page: 1 });
  await sleep(30);
  check(String(uids(await saved())) === '1,2,3', 'the copy has what the server said', uids(await saved()));

  let go; s.hold = new Promise((r) => { go = r; });
  const del = dev.API.deleteMsgs('INBOX', [1], 'a');
  check(String(uids(await saved())) === '2,3', 'deleted, not confirmed yet: gone', uids(await saved()));
  check((await saved()).total === 2, 'and not counted');
  check(String(uids(await dev.API.unified('inbox', { page: 1, ...SAVED }))) === '2,3', 'gone from All inboxes as well');
  go(); s.hold = null; await del;
  check(String(uids(await saved())) === '2,3', 'confirmed: still gone');

  const again = await open({ idb: dev.idb, local: dev.local, answer: s.answer });
  check(String(uids(await again.API.messages('INBOX', { page: 1, ...SAVED }, 'a'))) === '2,3', 'after reloading the page: still gone');

  await dev.API.flags('INBOX', [2], ['\\Seen', '\\Flagged'], [], 'a');
  const two = (await saved()).messages[0];
  check(two.seen === true && two.flagged === true, 'read and starred here: shown so', two);
  check(!uids(await saved({ unread: true })).includes(2), 'and out of the unread list', uids(await saved({ unread: true })));

  s.fail = true;
  await dev.API.move('INBOX', [3], 'Work', 'a').catch(() => {});
  s.fail = false;
  check(uids(await saved()).includes(3), 'a move that failed took nothing away');

  await sleep(5);
  s.boxes.INBOX = [row(1), row(2)];
  await dev.API.messages('INBOX', { page: 1 }, 'a');
  await sleep(30);
  check(String(uids(await saved())) === '1,2' && (await saved()).messages[1].seen === false, 'asked for after that: the server is right again', await saved());

  await dev.API.startJob('a', { op: 'delete', groups: [{ folder: 'INBOX', uids: [1, 2] }] });
  check(await saved() === null, 'a whole selection in the background: no copy until the folder is read again');
  await sleep(5);
  await dev.API.messages('INBOX', { page: 1 }, 'a');
  await sleep(30);
  check(!!await saved(), 'then there is one again');

  dev.API._learnUidv({ uidv: { a: { INBOX: '2' } } });
  check(await saved() === null, 'the folder was renumbered: the copy names other messages, so none');
}

console.log('conversation');
{
  const s = server({ INBOX: [row(9, { threadUids: [8, 9], threadCount: 2, threadUnseen: 2 })] });
  const dev = await open({ answer: s.answer });
  await dev.API.messages('INBOX', { page: 1 }, 'a');
  await sleep(30);
  const saved = async () => (await dev.API.messages('INBOX', { page: 1, ...SAVED }, 'a')).messages;
  await dev.API.flags('INBOX', [8], ['\\Seen'], [], 'a');
  check((await saved())[0].seen === false, 'one of two read: still unread');
  await dev.API.flags('INBOX', [9], ['\\Seen'], [], 'a');
  check((await saved())[0].seen === true && (await saved())[0].threadUnseen === 0, 'both read: read');
  await dev.API.flags('INBOX', [8, 9], [], ['\\Seen'], 'a');
  check((await saved())[0].threadUnseen === 2, 'and unread again: both counted');
  await dev.API.flags('INBOX', [9], ['\\Flagged'], [], 'a');
  check((await saved())[0].threadFlagged === true, 'a star shows on the row of the conversation');
  await dev.API.flags('INBOX', [8, 9], [], ['\\Flagged'], 'a');
  check((await saved())[0].threadFlagged === false, 'and goes again');
  await dev.API.deleteMsgs('INBOX', [8], 'a');
  check((await saved()).length === 1, 'one of two deleted: the row stays');
  await dev.API.deleteMsgs('INBOX', [9], 'a');
  check((await saved()).length === 0, 'both deleted: gone');
}

console.log('inside a conversation');
{
  const s = server({ INBOX: [row(1), row(2)] });
  const dev = await open({ answer: s.answer });
  await dev.API.thread('t', 'INBOX', 'a');
  await sleep(30);
  const saved = async () => (await dev.API.thread('t', 'INBOX', 'a', { saved: true })).messages;
  await dev.API.flags('INBOX', [2], ['\\Seen'], [], 'a');
  check((await saved())[1].seen === true, 'read here: read when it is opened again');
  await dev.API.deleteMsgs('INBOX', [1], 'a');
  check((await saved()).length === 1, 'deleted here: no longer in it');
}

console.log('whole folders and accounts');
{
  const s = server({ INBOX: [row(1)], Trash: [row(5)] });
  const dev = await open({ answer: s.answer });
  const saved = async (folder) => !!await dev.API.messages(folder, { page: 1, ...SAVED }, 'a');
  const visit = async () => { await sleep(5); await dev.API.messages('INBOX', { page: 1 }, 'a'); await dev.API.messages('Trash', { page: 1 }, 'a'); await sleep(30); };
  await visit();
  await dev.API.emptyFolder('Trash', 'a');
  check(!await saved('Trash') && await saved('INBOX'), 'Trash emptied: no copy of it, the Inbox keeps its own');
  await visit();
  check(await saved('Trash'), 'read again since: there is one');
  await dev.API.anArchive('a', { dryRun: true });
  await dev.API.archiveBefore('INBOX', '2026-01-01', { dryRun: true, accountId: 'a' });
  check(await saved('INBOX'), 'a dry run changes nothing');
  await dev.API.anArchive('a', {});
  check(!await saved('INBOX') && !await saved('Trash'), 'archived from the analytics page: no copy for the whole account');
  await visit();
  await dev.API.markAllAccountsRead();
  check(!await saved('INBOX'), 'every account marked read: none at all');
}

console.log('message');
{
  const s = server({ INBOX: [row(1)] });
  s.html = '<img src="/api/message/INBOX/1/cid/logo">';
  const dev = await open({ answer: s.answer });
  check(await dev.API.message('INBOX', 1, false, 'a', { saved: true }) === null, 'never opened: no copy');
  await dev.API.message('INBOX', 1, false, 'a');
  await dev.API.thread('t', 'INBOX', 'a');
  await sleep(30);
  const copy = await dev.API.message('INBOX', 1, false, 'a', { saved: true });
  check(copy?.html === s.html, 'opened before: there, and its picture keeps the address on the server', copy);
  check((await dev.API.thread('t', 'INBOX', 'a', { saved: true }))?.messages.length === 1, 'a conversation too');
  check(await dev.API.get('/api/settings', { saved: true }) === null, 'nothing else is answered from the copy');
  await dev.API.message('INBOX', 2, true, 'a');
  await sleep(30);
  check(await dev.API.message('INBOX', 2, false, 'a', { saved: true }) === null, 'opened with its remote images: not shown in place of the normal view');
  check(!!(await dev.Offline.recall('/api/message/INBOX/2?account=a')), 'but still readable offline');
  await dev.Offline.wipe();
  check(dev.local.getItem('hmelj-own-writes') === null, 'signing out forgets the list of what was done');
}

console.log('the list on screen');
{
  const s = server({ INBOX: [] });
  const asked = [];
  const bodies = {};
  const answer = async (url, opts = {}) => {
    if (!/\/bodies\?/.test(url)) return s.answer(url, opts);
    const { uids: want } = JSON.parse(opts.body);
    asked.push(want.join());
    if (s.hold) await s.hold;
    if (s.fail) return json({ error: 'nope' }, 500);
    return json({ messages: want.filter((u) => !bodies[u]).map((uid) => ({ uid, subject: 'x', text: `Text ${uid}` })), gone: want.filter((u) => bodies[u] === 'gone'), failed: [] });
  };
  const dev = await open({ answer });
  const rows = (...list) => list.map((uid) => ({ accountId: 'a', folder: 'INBOX', msg: row(uid) }));
  const copy = (uid) => dev.API.message('INBOX', uid, false, 'a', { saved: true });
  await dev.API.message('INBOX', 3, false, 'a');
  await sleep(30);
  bodies[4] = 'gone';
  await dev.Offline.saveShown(rows(1, 2, 3, 4, 5, 6, 7));
  check(asked.join(' ') === '1,2,4,5,6 7', 'what is not saved yet is fetched, in small batches', asked);
  check((await copy(1))?.text === 'Text 1' && !!await copy(7), 'and is there when it is opened');
  check(!(await dev.Offline.rowsOf('a', 'INBOX', [4]))[0], 'one that is gone leaves no row behind');
  asked.length = 0;
  await dev.Offline.saveShown(rows(1, 2, 4, 7));
  check(!asked.length, 'nothing is asked for twice', asked);

  let go; s.hold = new Promise((r) => { go = r; });
  const run = dev.Offline.saveShown(rows(...Array.from({ length: 30 }, (_, i) => 100 + i)));
  await sleep(20);
  dev.Offline.saveShown(rows(200));
  go(); s.hold = null;
  await run;
  check(asked.length === 2 && asked[1] === '200', 'a newer list takes over', asked);
  asked.length = 0;
  await dev.Offline.saveShown(rows(...Array.from({ length: 30 }, (_, i) => 300 + i)));
  check(asked.length === 4, 'only the top of a long list', asked);

  asked.length = 0;
  s.fail = true;
  await dev.Offline.saveShown(rows(401, 402, 403, 404, 405, 406));
  s.fail = false;
  await dev.Offline.saveShown(rows(407));
  check(asked.length === 1, 'a server in trouble is left alone', asked);
}

console.log('start');
{
  const s = server({ INBOX: [row(1)] });
  const state = { settings: { sortBy: 'date' }, accounts: [{ id: 'a' }], fail: false };
  let gate = null;
  const answer = async (url, opts) => {
    const key = url.split('?')[0].slice(5);
    if (!(key in state)) return s.answer(url, opts);
    if (gate) await gate;
    return state.fail ? json({ error: 'nope' }, 500) : json(state[key]);
  };
  const dev = await open({ answer });
  const late = [];
  const hurry = (ms) => dev.API.hurry(Date.now() + ms, (u) => u.startsWith('/api/settings') || u.startsWith('/api/accounts'), (u) => late.push(u));
  const slowly = () => { let go; gate = new Promise((r) => { go = () => { gate = null; r(); }; }); return go; };

  hurry(20);
  let go = slowly();
  let got = null;
  dev.API.settings().then((v) => { got = v; });
  await sleep(60);
  check(got === null, 'nothing saved here yet: the start waits for the server');
  go();
  await sleep(30);
  check(got?.sortBy === 'date' && !late.length, 'and takes its answer');
  await dev.API.accounts();
  await sleep(30);

  hurry(500);
  state.settings = { sortBy: 'from' };
  check((await dev.API.settings()).sortBy === 'from' && !dev.API._start.saved.size, 'a server that answers in time is what counts');
  await sleep(30);

  hurry(20);
  go = slowly();
  state.settings = { sortBy: 'subject' };
  let t = Date.now();
  const copy = await dev.API.settings();
  const accounts = await dev.API.accounts();
  check(copy.sortBy === 'from' && accounts.length === 1 && Date.now() - t < 200, 'a slow one is not waited for');
  check(!('_cachedAt' in copy) && dev.API._start.saved.has('/api/settings'), 'the copy looks like an answer, and is known to be one');
  dev.API.calm();
  go();
  await sleep(40);
  check(late.join() === '/api/settings', 'only what came out different is read again', late);
  check((await dev.API.settings()).sortBy === 'subject', 'and then from the server');

  late.length = 0;
  hurry(0);
  go = slowly();
  state.fail = true;
  await dev.API.settings();
  go();
  await sleep(40);
  check(!late.length, 'an error that comes late changes nothing');

  state.fail = false;
  state.accounts = [];
  dev.API.calm();
  await dev.API.accounts();
  await sleep(30);
  hurry(0);
  go = slowly();
  got = null;
  dev.API.accounts().then((v) => { got = v; });
  await sleep(40);
  check(got === null, 'saved without a mailbox: the server is asked before the form for the first one opens');
  go();
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
