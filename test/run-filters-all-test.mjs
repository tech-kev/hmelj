// "Run filters" over ALL messages of a folder (server/bulkJobs.js, type
// 'filters'), end to end: far more than the newest 200, the same decisions as
// the ordinary run, no mail sent, and nothing lost or done twice when it is
// stopped, the mail server says no or goes away, or Hmelj itself is killed.
//
//   node test/run-filters-all-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startImap, startSmtp, startHmelj, api, freePort, rawMail, sleep } from './filter-e2e-harness.mjs';
import { startMockEws } from './mock-ews-server.js';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';
import { startMockJmap } from './mock-jmap-server.js';

const T0 = Date.now(); if (process.env.TIMING) { const l = console.log; console.log = (...a) => l(((Date.now() - T0) / 1000).toFixed(1), ...a); }
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const USER = 'me@test.local', PASS = 'geheim', DAY = 86400e3;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-filterall-'));
// A server that announces WITHIN, as Dovecot does: ImapFlow then turns "before next
// year" into "OLDER 0", which Dovecot refuses and this one does not know either.
const within = (server) => server.registerCapability('WITHIN');
const imap = await startImap({ user: USER, pass: PASS, plugins: [within] });
const smtp = await startSmtp();
const graph = await startMockGraph(await freePort());
const oauth = await startMockOAuth(await freePort());
fs.writeFileSync(path.join(dataDir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));

/** What the mail server does with a command: `faults[command](n-th call)` says
 *  'no', 'drop' (carried out, but the line dies before the answer), 'dead', or a delay in ms. */
const faults = {}, calls = {};
for (const command of ['UID MOVE', 'UID COPY', 'UID STORE', 'UID FETCH', 'STATUS']) {
  const real = imap.server.getCommandHandler(command);
  imap.server.setCommandHandler(command, (conn, parsed, data, cb) => {
    const f = faults[command]?.(calls[command] = (calls[command] || 0) + 1, parsed);
    if (f === 'no') { conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Quota exceeded' }] }, 'FAIL', parsed, data); return cb(); }
    if (f === 'dead') { conn.socket.destroy(); return cb(); }
    if (f === 'drop') { real(conn, parsed, data, () => {}); conn.socket.destroy(); return cb(); }
    if (f) return void setTimeout(() => real(conn, parsed, data, cb), f);
    return real(conn, parsed, data, cb);
  });
}
const healthy = () => { for (const k of Object.keys(faults)) delete faults[k]; for (const k of Object.keys(calls)) delete calls[k]; };

const box = (f) => imap.server.getMailbox(f)?.messages || [];
const subjectOf = (m) => /^Subject: (.*)$/m.exec(String(m.raw))[1].trim();
const fill = (folder, subjects, { days = 400, body } = {}) => subjects.forEach((subject, i) => {
  const date = new Date(Date.now() - days * DAY - i * 60e3);
  imap.server.appendMessage(folder, [], date, rawMail({ from: 'x@test.local', to: USER, subject, date, body: body?.(i) }));
});
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const empty = (...folders) => { for (const f of folders) box(f).splice(0); };
/** Everything about a folder that a filter can change. */
const stateOf = (...folders) => folders.map((f) => [f, box(f).map((m) => `${subjectOf(m)} ${m.flags.filter((x) => x !== '\\Recent').sort()}`).sort()]);

const port = await freePort();
const boot = () => startHmelj({ dataDir, port, extraEnv: { HMELJ_GRAPH_BASE: graph.base } });
let app = await boot();
const call = api(app.base);
const refused = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
const job = (id) => call('GET', `/api/jobs/${id}`);
const finish = async (id) => {
  for (let i = 0; i < 1200; i++) { const j = await job(id); if (!['queued', 'running'].includes(j.status)) return j; await sleep(50); }
  throw new Error('job did not finish');
};
const until = async (fn) => { for (let i = 0; i < 1500; i++) { if (await fn()) return; await sleep(10); } throw new Error('waited in vain'); };

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Me', email: USER, senderName: 'Me', sentFolder: 'Sent', trashFolder: 'Trash',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
  });
  const q = `account=${acc.id}`;
  for (const f of ['Archiv', 'Vergleich', 'Rechnungen', 'Vereine', 'Kopien', 'Weg']) await call('POST', `/api/folders?${q}`, { path: f });
  const start = (folder, filterIds) => call('POST', `/api/filters/run?${q}`, { folder, filterIds, all: true });
  const filter = (id, value, actions, over = {}) => ({ id, name: id, enabled: true, match: 'all', accountId: acc.id, rules: value ? [{ field: 'subject', op: 'contains', value }] : [], actions, ...over });
  const save = (list) => call('PUT', '/api/filters', list);
  const move = (value) => ({ type: 'move', value });

  console.log('the same decisions as the ordinary run');
  const rules = [
    filter('selbst', 'Rechnung', [move('Archiv')]), // into the folder it runs on (once 'Archiv', once 'Vergleich')
    filter('stern', 'wichtig', [{ type: 'star' }, { type: 'copy', value: 'Kopien' }], { accountId: null }),
    filter('erste', 'Rechnung', [move('Rechnungen'), { type: 'markRead' }]),
    filter('zweite', 'Rechnung', [move('Vereine')]),
    filter('kopie', 'Verein', [{ type: 'copy', value: 'Kopien' }, { type: 'markRead' }]),
    filter('text', '', [{ type: 'star' }], { match: 'any', rules: [{ field: 'content', op: 'contains', value: 'ananas' }, { field: 'subject', op: 'is', value: 'Hallo 7' }] }),
    filter('weg', 'Werbung', [{ type: 'delete' }, move('Vereine')]),
    filter('leer', '', [{ type: 'delete' }]), // no rule filled in: matches nothing
    filter('zuletzt', 'Verein', [move('Vereine')], { accountId: null }), // "all accounts" goes first
  ];
  const mixed = range(60, (i) => `${['Rechnung', 'Hallo', 'Verein', 'Werbung', 'wichtig Rechnung', 'wichtig Verein'][i % 6]} ${i}`);
  const results = ['Rechnungen', 'Vereine', 'Kopien', 'Trash'];
  fill('Archiv', mixed, { body: (i) => (i % 7 === 1 ? 'mit Ananas' : 'ohne') });
  await save(rules);
  const ordinary = await call('POST', `/api/filters/run?${q}`, { folder: 'Archiv' });
  const expected = stateOf('Archiv', ...results);
  ok(expected.every(([, list]) => list.length), 'every folder of the comparison got something', JSON.stringify(expected.map(([f, l]) => [f, l.length])));
  empty('Archiv', ...results);
  fill('Archiv', mixed, { body: (i) => (i % 7 === 1 ? 'mit Ananas' : 'ohne') });
  const same = await finish((await start('Archiv')).id);
  eq(stateOf('Archiv', ...results), expected, 'the same messages in the same folders with the same marks');
  eq([same.status, same.done, same.failed, same.deleted], ['done', 60, 0, 10], 'and the task counts them');
  eq(same.moved, ordinary.departed.length - 10, 'moved and deleted apart');

  console.log('\n1,100 messages, and nothing is forwarded');
  empty('Archiv', ...results);
  const many = range(1100, (i) => `${['Rechnung', 'Verein', 'Hallo'][i % 3]} ${i}`);
  fill('Archiv', many);
  await save([
    filter('weiter', '', [{ type: 'redirect', value: 'chef@test.local' }, { type: 'delete' }], { match: 'always' }),
    filter('antwort', '', [{ type: 'reply', value: 'Danke' }], { match: 'always' }),
    filter('r', 'Rechnung', [move('Rechnungen')]), filter('v', 'Verein', [move('Vereine')]),
  ]);
  ok(/-> 400/.test(await refused(start('Archiv', ['weiter', 'antwort']))), 'filters that send mail alone are refused');
  const seen = [];
  const t0 = Date.now();
  // Slow enough to look at it.
  faults['UID MOVE'] = () => 30;
  const big = await start('Archiv');
  ok(Date.now() - t0 < 1500 && ['queued', 'running'].includes(big.status), 'the request answers at once');
  ok(/-> 409/.test(await refused(start('Archiv'))), 'the same folder is not gone through twice at a time');
  // New mail while it runs: not the task's business, and it must not shift anything.
  await until(async () => { const j = await job(big.id); seen.push(j.done); return j.done >= 200; });
  fill('Archiv', ['Rechnung neu'], { days: 300 });
  const bigDone = await finish(big.id);
  eq([bigDone.status, bigDone.done, bigDone.total, bigDone.moved, bigDone.matched], ['done', 1100, 1100, 734, 734], 'all of them are checked, two thirds moved');
  eq([box('Rechnungen').length, box('Vereine').length], [367, 367], 'none is skipped because the others moved away');
  eq(box('Archiv').filter((m) => !/Hallo/.test(subjectOf(m))).map(subjectOf), ['Rechnung neu'], 'what arrived meanwhile is left alone');
  eq(smtp.sent.length, 0, 'no mail went out');
  console.log(`    (${((Date.now() - t0) / 1000).toFixed(1)} s, ${calls['UID MOVE']} MOVE commands for 734 messages)`);
  ok(calls['UID MOVE'] <= 14, 'moved together, not one by one', String(calls['UID MOVE']));
  const list = await call('GET', `/api/messages/Archiv?${q}&pageSize=50`);
  ok(list.messages.every((m) => !/Rechnung \d|Verein/.test(m.subject)), 'the list of the folder knows');
  const folders = await call('GET', `/api/folders?${q}`);
  eq([folders.find((f) => f.path === 'Rechnungen').total, folders.find((f) => f.path === 'Archiv').total], [367, 367], 'so do the folder counts');

  console.log('\nputting them back');
  healthy();
  await finish((await call('POST', `/api/jobs/${big.id}/undo`)).id);
  eq([box('Archiv').length, box('Rechnungen').length, box('Vereine').length], [1101, 0, 0], 'undo moves all of them back');

  console.log('\nstopped, then resumed');
  faults['UID MOVE'] = () => 40;
  const stop = await start('Archiv', ['r', 'v']);
  await until(async () => (await job(stop.id)).done >= 200);
  await call('POST', `/api/jobs/${stop.id}/cancel`);
  const stopped = await finish(stop.id);
  ok(stopped.status === 'cancelled' && stopped.done < 1101 && box('Archiv').length > 367, 'it stops where it is', JSON.stringify(stopped));
  eq(box('Archiv').length + box('Rechnungen').length + box('Vereine').length, 1101, 'nothing is lost');
  healthy();
  await call('POST', `/api/jobs/${stop.id}/retry`);
  const resumed = await finish(stop.id);
  eq([resumed.status, resumed.done, resumed.moved, box('Archiv').length], ['done', 1101, 735, 366], 'and goes on from there');

  console.log('\nthe server is killed in the middle');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 450));
  await save([filter('kopie', 'Verein', [{ type: 'copy', value: 'Kopien' }]), filter('r', 'Rechnung', [move('Rechnungen')])]);
  faults['UID MOVE'] = () => 60;
  const crash = await start('Archiv');
  await until(async () => box('Rechnungen').length > 60);
  app.close();
  await sleep(200);
  healthy();
  app = await boot();
  const after = await finish(crash.id);
  eq([after.status, after.done, box('Rechnungen').length, box('Archiv').length], ['done', 450, 150, 300], 'it goes on after the restart');
  const copies = box('Kopien').map(subjectOf);
  ok(new Set(copies).size === 150 && copies.length <= 151, 'copies are not made again', `${copies.length} copies of ${new Set(copies).size}`);
  eq(after.undoable, 150, 'and all of it can be undone, what had moved before the crash included');

  console.log('\na mail server that is away for a moment, or for good');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 450));
  await save([filter('r', 'Rechnung', [move('Rechnungen')]), filter('s', 'Hallo', [{ type: 'star' }])]);
  faults['UID MOVE'] = (n) => (n === 2 ? 'drop' : 0);
  const blink = await finish((await start('Archiv')).id);
  eq([blink.status, blink.done, blink.failed, box('Rechnungen').length, box('Archiv').length], ['done', 450, 0, 150, 300], 'a lost connection is got over, each message once');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 450));
  healthy();
  faults.STATUS = faults['UID FETCH'] = faults['UID MOVE'] = (() => { let dead = false; return () => { dead ||= box('Rechnungen').length > 0; return dead ? 'dead' : 0; }; })();
  const lost = await finish((await start('Archiv')).id);
  ok(lost.status === 'failed' && lost.failed === 0 && lost.done < 450, 'away for good: it ends, without counting the rest as failed', JSON.stringify(lost));
  healthy();
  await call('POST', `/api/jobs/${lost.id}/retry`);
  const back = await finish(lost.id);
  eq([back.status, back.done, box('Rechnungen').length, box('Archiv').length], ['done', 450, 150, 300], 'trying again does the rest');

  console.log('\na folder that is gone');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 240));
  await save([filter('nichts', 'Verein', [{ type: 'markRead' }, move('Gibtsnicht'), { type: 'star' }]), filter('danach', 'Verein', [move('Vereine')]), filter('r', 'Rechnung', [move('Rechnungen')])]);
  const gone = await finish((await start('Archiv')).id);
  eq([gone.status, gone.done, gone.failed, gone.moved], ['done', 160, 80, 80], 'only the messages of that filter fail');
  eq([box('Archiv').length, box('Vereine').length], [160, 0], 'they stay where they are, and no later filter takes them');
  eq([gone.errors.length, gone.errors[0].what], [1, 'nichts'], 'the reason is told once', JSON.stringify(gone.errors));
  ok((await call('GET', '/api/log')).entries.some((e) => /nichts/.test(e.message)), 'and is in the log');
  await call('POST', `/api/folders?${q}`, { path: 'Gibtsnicht' });
  await call('POST', `/api/jobs/${gone.id}/retry`);
  const mended = await finish(gone.id);
  eq([mended.status, mended.done, mended.failed, box('Gibtsnicht').length, box('Archiv').length], ['done', 240, 0, 80, 80], 'with the folder there, trying again files them');

  console.log('\none message the server refuses');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 30));
  await save([filter('r', 'Rechnung', [move('Rechnungen')])]);
  const poison = String(box('Archiv')[3].uid);
  faults['UID MOVE'] = (n, parsed) => {
    const has = String(parsed.attributes[0].value).split(',').some((p) => { const [a, b = a] = p.split(':').map(Number); return a <= +poison && +poison <= b; });
    return has ? 'no' : 0;
  };
  const one = await finish((await start('Archiv')).id);
  eq([one.done, one.failed, box('Rechnungen').length], [29, 1, 9], 'does not keep the others back');
  healthy();

  console.log('\nthe folder is renumbered while it runs');
  empty('Archiv', ...results);
  fill('Archiv', many.slice(0, 240));
  const renumber = () => { const f = imap.server.getMailbox('Archiv'); f.uidvalidity += 7; f.messages.forEach((m, i) => { m.uid = f.uidnext + i; }); f.uidnext += f.messages.length; };
  faults['UID MOVE'] = (n) => { if (n === 1) setTimeout(renumber, 60); return 50; };
  const other = await finish((await start('Archiv')).id);
  ok(other.status === 'failed' && /renumbered/.test(other.error), 'it stops instead of moving other mail', JSON.stringify(other));
  healthy();
  await call('POST', `/api/jobs/${other.id}/retry`);
  const anew = await finish(other.id);
  eq([anew.status, box('Rechnungen').length, box('Archiv').length], ['done', 80, 160], 'and trying again reads the folder anew');

  console.log('\nthe Archive sorted into its subfolders, by filters for archiving');
  const archived = { Rechnungen: 'Archive/Rechnungen', Vereine: 'Archive/Vereine' };
  for (const f of ['Archive', ...Object.values(archived)]) if (!imap.server.getMailbox(f)) await call('POST', `/api/folders?${q}`, { path: f });
  const subject = ['Rechnung', 'Verein', 'Hallo', 'Werbung'];
  // Newest first nothing for the filters: what they want lies beyond the newest 200.
  fill('Archive', range(250, (i) => `Hallo vorn ${i}`), { days: 100 });
  fill('Archive', range(600, (i) => `${subject[i % 4]} ${i}`), { days: 500 });
  await save([
    filter('ar', 'Rechnung', [{ type: 'markRead' }, move(archived.Rechnungen)], { when: 'archive' }),
    filter('av', 'Verein', [move(archived.Vereine)], { when: 'archive', accountId: null }),
    filter('neu', 'Werbung', [move('Vereine')]),
  ]);
  empty('Vereine');
  await call('GET', `/api/messages/Archive?${q}&pageSize=50`);
  const db = new Database(path.join(dataDir, 'cache.sqlite'), { readonly: true });
  const cached = db.prepare("SELECT COUNT(*) n FROM messages WHERE folder = 'Archive'").get().n;
  db.close();
  ok(cached < 850, `the cache knows only ${cached} of the 850 messages`);
  const sorted = () => [box('Archive').length, box(archived.Rechnungen).length, box(archived.Vereine).length, box('Vereine').length];
  const unnamed = await finish((await start('Archive')).id);
  eq([unnamed.done, unnamed.moved, sorted()], [850, 150, [700, 0, 0, 150]], 'not named, they do not run: only the filter for new mail did');
  const chosen = await finish((await start('Archive', ['ar', 'av'])).id);
  eq([chosen.status, chosen.done, chosen.moved, sorted()], ['done', 700, 300, [400, 150, 150, 150]], 'chosen, they sort the whole folder');
  ok(box(archived.Rechnungen).every((m) => m.flags.includes('\\Seen')) && box(archived.Vereine).every((m) => !m.flags.includes('\\Seen')), 'with the marks they set');
  const twice = await finish((await start('Archive', ['ar', 'av'])).id);
  eq([twice.done, twice.moved, sorted()], [400, 0, [400, 150, 150, 150]], 'again: nothing left to do');
  await save([filter('ar', 'Rechnung', [move(archived.Rechnungen)], { when: 'archive' })]);
  ok(/-> 400/.test(await refused(start('Archive'))), 'nothing but unnamed ones: refused rather than an empty run');
  await finish((await call('POST', `/api/jobs/${chosen.id}/undo`)).id);
  eq(sorted(), [700, 0, 0, 150], 'and undo puts them back into the Archive');

  console.log('\nExchange, Microsoft and JMAP');
  const ews = await startMockEws(), jm = startMockJmap(), jmUrl = await jm.start();
  const flow = await call('POST', '/api/oauth/start', { provider: 'microsoft', email: 'me@outlook.example' });
  await fetch((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
  const others = [
    [{ type: 'ews', email: 'chef@firma.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } },
      'Projekt Köln', (s, i) => ews.mail(s, 'Text', 600000 + i), () => [...ews.items.values()].filter((i) => i.folder === ews.ids.projekt).length],
    [{ type: 'graph', email: 'me@outlook.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', graph: { state: flow.state } },
      'Projects', (s, i) => graph.addMessage(graph.ids.inboxId, { subject: s, ageMinutes: 600000 + i, isRead: true }), () => [...graph.messages.values()].filter((m) => m.folderId === graph.ids.projectsId).length],
    [{ type: 'jmap', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', jmap: { url: jmUrl, user: 'me@example.com', pass: 'secret' } },
      'INBOX/Biblos', (s, i) => jm.addEmail(Buffer.from(rawMail({ from: 'a@b.example', to: 'me@example.com', subject: s })), { 'mb-inbox': true }, {}, new Date(Date.now() - (600000 + i) * 60e3).toISOString()),
      () => [...jm.state.emails.values()].filter((e) => e.mailboxIds['mb-biblos'] && !e.mailboxIds['mb-inbox']).length],
  ];
  for (const [input, target, add, arrived] of others) {
    for (let i = 0; i < 430; i++) add(`${i % 2 ? 'Rechnung' : 'Hallo'} ${i}`, i);
    const other = await call('POST', '/api/accounts', { label: input.type, senderName: 'Ich', ...input });
    await save([filter('r', 'Rechnung', [{ type: 'markRead' }, move(target)], { accountId: other.id })]);
    const r = await finish((await call('POST', `/api/filters/run?account=${other.id}`, { folder: 'INBOX', all: true })).id);
    ok(r.status === 'done' && r.done === r.total && r.total >= 430 && r.moved === 215 && arrived() === 215, `${input.type}: every message is checked, 215 moved`, `${JSON.stringify(r)} ${arrived()}`);
  }
  await ews.close(); await jm.close?.();
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close(); await imap.close(); await smtp.close();
  graph.server.closeAllConnections?.(); await graph.close(); oauth.close?.();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
