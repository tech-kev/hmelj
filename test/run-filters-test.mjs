// "Run filters": what the dialog asks for (public/js/runFilters.js), and that the
// server runs only the filters named — never one that is switched off, belongs to
// another account, or was unticked.
//
//   node test/run-filters-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import { startImap, startHmelj, freePort, rawMail } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../public/js/runFilters.js', import.meta.url), 'utf8') + '\nthis.R = RunFilters;', ctx);
const { R } = ctx;
{
  const [a, b] = [{ id: 'a' }, { id: 'b' }];
  const filters = [{ id: 'both', enabled: true, accountId: null }, { id: 'fa', enabled: true, accountId: 'a' }, { id: 'fb', enabled: true, accountId: 'b' }, { id: 'off', enabled: false, accountId: 'a' }];
  const every = new Set(filters.map((f) => f.id));
  const said = (runs) => runs.map((r) => `${r.account.id}:${r.folder}:${r.ids}`);
  eq(R.applying(filters, [a]).map((f) => f.id), ['both', 'fa'], 'offered: what is switched on and applies to the account');
  eq(said(R.plan('a\u001fRechnungen', [a, b], filters, every)), ['a:Rechnungen:both,fa'], 'one folder: one run, with that account\'s filters');
  eq(said(R.plan('all', [a, b], filters, every)), ['a:INBOX:both,fa', 'b:INBOX:both,fb'], 'all Inboxes: each account with its own');
  eq(said(R.plan('all', [a, b], filters, new Set(['fb']))), ['b:INBOX:fb'], 'an account with nothing ticked is left alone');
  const folders = new Map([['a', [{ path: 'INBOX' }, { path: 'X' }, { path: 'Snoozed', system: true }]], ['b', [{ path: 'INBOX' }]]]);
  eq([['a', 'X'], ['a', '__TODAY__'], ['a', 'Snoozed'], ['all', 'INBOX']].map((x) => R.startPlace([a, b], folders, ...x)), ['a\u001fX', 'a\u001fINBOX', 'a\u001fINBOX', 'all'], 'starts on the open folder, or the Inbox where that is no folder');
  eq(R.startPlace([a], folders, 'all', 'INBOX'), 'a\u001fINBOX', 'a single account has no "all"');
  eq(R.tally([{ uid: 1 }, { uid: 1 }, { uid: 2 }, { uid: 3, failed: true }]), { mails: 2, failed: 1 }, 'counts mails, not hits, and failures apart');
}

const user = 'me@test.local', pass_ = 'pw';
const imap = await startImap({ user, pass: pass_ });
const dataDir = fs.mkdtempSync('/tmp/hmelj-runfilters-');
const app = await startHmelj({ dataDir, port: await freePort() });
try {
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json() };
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'tester-passwort' });
  const added = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Me', email: user, senderName: 'Me', sentFolder: 'Sent', trashFolder: 'Trash',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user, pass: pass_, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user, pass: pass_ },
  });
  const id = added.body.id || (await call('GET', '/api/accounts')).body[0]?.id;
  ok(id, 'account added', added.body);
  for (const subject of ['Rechnung 1', 'Hallo', 'Rechnung 2']) imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'x@test.local', to: user, subject }));
  await call('POST', `/api/sync-now?account=${id}`);
  const filter = (fid, over = {}) => ({ id: fid, name: fid, enabled: true, match: 'all', accountId: id, rules: [{ field: 'subject', op: 'contains', value: 'Rechnung' }], actions: [{ type: 'star' }], ...over });
  await call('PUT', '/api/filters', [filter('star'), filter('move', { actions: [{ type: 'move', value: 'Trash' }] }), filter('off', { enabled: false }), filter('other', { accountId: 'someone-else' })]);
  const run = (body) => call('POST', `/api/filters/run?account=${id}`, { folder: 'INBOX', ...body });
  const left = async () => (await call('GET', `/api/messages/INBOX?account=${id}`)).body.messages.length;

  eq((await run({ filterIds: [] })).body.matched, 0, 'nothing ticked: nothing runs');
  eq((await run({ filterIds: ['off', 'other', 'unknown'] })).body.matched, 0, 'nor does one that is off, another account\'s, or made up');
  const starred = (await run({ filterIds: ['star'] })).body;
  eq([starred.applied.map((x) => x.filter), starred.departed], [['star', 'star'], []], 'only the ticked one runs, the other leaves the mail where it is');
  eq((await run({ filterIds: 'star' })).status, 400, 'something that is no list is refused rather than taken for "all"');
  const everything = (await run({})).body;
  eq([new Set(everything.applied.map((x) => x.filter)).size, everything.departed.length, await left()], [2, 2, 1], 'without a choice all of them run, as before');
} catch (e) {
  fail++; console.log('  ✗ ' + e.stack); console.log(app.out?.join('').slice(-1500));
} finally {
  app.close(); await imap.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
