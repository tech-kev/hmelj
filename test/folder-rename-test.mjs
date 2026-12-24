// Creating and renaming folders: names that cannot work are refused with a
// reason, and everything that knows a folder by its path follows a rename —
// mutes, hidden folders, filter targets and snoozed mail (server/folderRename.js).
//
//   node test/folder-rename-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, api, rawMail, freePort } from './filter-e2e-harness.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-rename-'));
process.env.DATA_DIR ||= dataDir;
const { movedPath, accountPatch, movedFilters, planFolderDelete } = await import('../server/folderRename.js');

const USER = 'me@test.local', PASS = 'secret';
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };

console.log('paths');
ok(movedPath('A', 'A', 'B/A') === 'B/A' && movedPath('A/x/y', 'A', 'B') === 'B/x/y', 'the folder and what is below it');
ok(movedPath('Another', 'A', 'B') === 'Another' && movedPath('A.x', 'A', 'B', '.') === 'B.x', 'by whole levels, on the account\'s own separator');
const move = (p) => movedPath(p, 'A', 'B');
const patch = accountPatch({ sentFolder: 'Sent', archiveFolder: 'A/Archive', hiddenFolders: ['A', 'C'], folderMutes: { 'A/x': 5, C: 6 } }, move);
ok(JSON.stringify(patch) === '{"archiveFolder":"B/Archive","hiddenFolders":["B","C"],"folderMutes":{"B/x":5,"C":6}}', 'only the account fields that change', patch);
const rule = (accountId, value) => ({ accountId, actions: [{ type: 'markRead' }, { type: 'move', value }] });
ok(movedFilters([rule('1', 'A/x'), rule('2', 'A')], '1', move).map((f) => f.actions[1].value).join() === 'B/x,A', 'a filter of this account, not of another');
ok(movedFilters([rule(null, 'A')], '1', move) === null && movedFilters([rule(null, 'A')], '1', move, { onlyAccount: true })[0].actions[1].value === 'B', 'a filter for every account only when there is one');

console.log('what a delete takes along');
const tree = ['A', 'A/x', 'A/x/y', 'A/z', 'Ab', 'Sent'].map((path) => ({ path, delimiter: '/' }));
const plan = (type, opts, acc = {}) => { try { const p = planFolderDelete({ type, sentFolder: 'Sent', ...acc }, tree, 'A', opts); return `${p.requests} | ${p.gone}`; } catch (e) { return e.message; } };
ok(plan('imap', {}) === 'A | A', 'IMAP: the folder alone, its subfolders stay', plan('imap', {}));
ok(plan('imap', { subfolders: true }) === 'A/x/y,A/x,A/z,A | A/x/y,A/x,A/z,A', 'with them: the deepest first', plan('imap', { subfolders: true }));
ok(plan('jmap', { subfolders: true }).startsWith('A/x/y,'), 'JMAP the same');
ok(plan('ews', {}) === 'A | A/x/y,A/x,A/z,A' && plan('graph', {}) === plan('ews', {}), 'Exchange and Microsoft: one request, the branch is gone', plan('ews', {}));
ok(/special folder/.test(plan('imap', { subfolders: true }, { archiveFolder: 'A/x' })) && plan('imap', {}, { archiveFolder: 'A/x' }) === 'A | A', 'never a special folder below it');

let imap, smtp, app, c;
try {
  imap = await startImap({ user: USER, pass: PASS });
  smtp = await startSmtp();
  c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  app = await startHmelj({ dataDir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  try { await call('POST', '/api/login', { username: 'tester', password: 'pw123456' }); } catch { /* signed in already */ }
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER,
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent',
  });
  const q = `?account=${acc.id}`;
  await call('POST', '/api/sync-now' + q);
  const paths = async () => (await call('GET', '/api/folders' + q)).map((f) => f.path);
  const refused = async (p) => { try { await call('POST', '/api/folders' + q, { path: p }); return 'created'; } catch (e) { return e.message; } };

  console.log('creating');
  await call('POST', '/api/folders' + q, { path: 'Alt' });
  await call('POST', '/api/folders' + q, { path: 'Alt.Tief' });
  ok((await paths()).includes('Alt.Tief'), 'a folder and one below it');
  ok(/already is a folder/.test(await refused('Alt')), 'a name that is taken is refused with the reason');
  for (const p of ['', ' ', '.', 'Alt.', 'Alt..x']) ok(/not a valid folder name/.test(await refused(p)), `"${p}" is refused`);

  for (const p of ['Alt.50% Rabatt', 'Stern*']) ok(/cannot contain \* or %/.test(await refused(p)), `"${p}" is refused with the reason`);

  console.log('renaming');
  await c.append('Alt.Tief', rawMail({ from: 'ana@x.test', to: USER, subject: 'Schläft' }));
  await call('POST', '/api/sync-now' + q); await call('POST', '/api/sync-now' + q);
  const uid = (await call('GET', `/api/messages/${encodeURIComponent('Alt.Tief')}${q}`)).messages[0].uid;
  await call('POST', `/api/messages/${encodeURIComponent('Alt.Tief')}/snooze${q}`, { uids: [uid], wakeAt: Date.now() + 3600e3 });
  await call('POST', `/api/accounts/${acc.id}/folder-mute`, { folder: 'Alt.Tief', until: Date.now() + 3600e3 });
  await call('PUT', '/api/filters', [{ id: 'f', name: 'x', enabled: true, match: 'all', accountId: acc.id, rules: [], actions: [{ type: 'move', value: 'Alt' }] }]);
  const r = await call('POST', `/api/folders/Alt/rename${q}`, { newPath: 'Neu' });
  ok(Object.keys(r.account?.folderMutes || {}).join() === 'Neu.Tief', 'the answer carries the moved mute', r);
  const now = await paths();
  ok(now.includes('Neu.Tief') && !now.some((p) => p.startsWith('Alt')), 'the tree has the new paths only', now);
  ok((await call('GET', '/api/filters'))[0].actions[0].value === 'Neu', 'the filter moves to the new path');
  const [sleeping] = await call('GET', '/api/snoozed');
  ok(sleeping.from === 'Neu.Tief', 'the snoozed message comes back to the new path', sleeping);
  await call('POST', `/api/snoozed/${sleeping.id}/wake`);
  await call('POST', '/api/sync-now' + q);
  ok((await call('GET', `/api/messages/${encodeURIComponent('Neu.Tief')}${q}`)).messages.some((m) => m.subject === 'Schläft'), 'and does');

  console.log('deleting');
  const gone = await call('DELETE', `/api/folders/${encodeURIComponent('Neu.Tief')}${q}`);
  ok(Object.keys(gone.account?.folderMutes || { x: 1 }).length === 0, 'the mute goes with the folder', gone);
  for (const p of ['Neu.Eins', 'Neu.Eins.Zwei', 'Neuer']) await call('POST', '/api/folders' + q, { path: p });
  await c.append('Neu.Eins', rawMail({ from: 'ana@x.test', to: USER, subject: 'Eins' }));
  const counted = await call('GET', `/api/folders/${encodeURIComponent('Neu.Eins')}/status${q}`);
  ok(counted.total === 1, 'the count before emptying comes from the mail server', counted);
  await call('DELETE', `/api/folders/Neu${q}&subfolders=1`);
  const left = (await call('GET', `/api/folders${q}&live=1`)).map((f) => f.path);
  ok(!left.some((p) => p === 'Neu' || p.startsWith('Neu.')) && left.includes('Neuer'), 'with its subfolders, and only those', left);
} finally {
  try { await c?.logout(); } catch { /* gone */ }
  app?.close?.(); await imap?.close?.(); await smtp?.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
