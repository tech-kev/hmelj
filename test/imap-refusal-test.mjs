// A mail server that says no. ImapFlow does not throw then, it resolves to
// `false`, and Hmelj used to report a refused delete as done — the messages
// were gone from the list although they still lay in the folder. Worse without
// MOVE: ImapFlow's stand-in expunged the originals after a refused COPY.
//
//   node test/imap-refusal-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hoodiecrow from 'hoodiecrow-imap';
import { startHmelj, api, freePort, sleep, rawMail, startImap } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const USER = 'me@test.local', PASS = 'geheim';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-refusal-'));

const withMove = await startImap({ user: USER, pass: PASS });
// The same mailbox on a server that can only COPY.
const plainPort = await freePort();
const plainServer = hoodiecrow({
  plugins: ['ID', 'SASL-IR', 'ENABLE', 'NAMESPACE', 'SPECIAL-USE', 'UIDPLUS', 'LITERALPLUS'], id: { name: 'test', version: '1' },
  storage: { INBOX: { messages: [] }, '': { separator: '.', folders: { Sent: { 'special-use': '\\Sent', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] } } } },
});
plainServer.users = { [USER]: { password: PASS } };
await new Promise((r) => plainServer.listen(plainPort, '127.0.0.1', r));
const servers = { move: { port: withMove.port, server: withMove.server }, copy: { port: plainPort, server: plainServer } };

/** What `command` answers next: 'no', 'drop' (the line goes dead) or normal. */
const faults = {};
for (const [name, { server }] of Object.entries(servers)) {
  for (const command of ['UID MOVE', 'UID COPY', 'UID STORE', 'UID SEARCH']) {
    const real = server.getCommandHandler(command);
    if (!real) continue;
    server.setCommandHandler(command, (conn, parsed, data, cb) => {
      const f = faults[`${name} ${command}`];
      if (f === 'no') { conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Quota exceeded' }] }, 'FAIL', parsed, data); return cb(); }
      if (f === 'drop') { conn.socket.destroy(); return cb(); }
      return real(conn, parsed, data, cb);
    });
  }
}
const only = (...on) => { for (const k of Object.keys(faults)) delete faults[k]; for (const [k, v] of on) faults[k] = v; };

const app = await startHmelj({ dataDir, port: await freePort() });
const call = api(app.base);
const refused = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };
const finish = async (id) => {
  for (let i = 0; i < 400; i++) {
    const j = await call('GET', `/api/jobs/${id}`);
    if (!['queued', 'running'].includes(j.status)) return j;
    await sleep(100);
  }
  throw new Error('job did not finish');
};

try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  for (const [name, { port, server }] of Object.entries(servers)) {
    console.log(`\n${name === 'move' ? 'a server with MOVE' : 'a server that can only COPY'}`);
    const box = (f) => server.getMailbox(f).messages;
    for (let i = 0; i < 4; i++) server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'a@b.example', to: USER, subject: `Mail ${i}` }));
    const acc = await call('POST', '/api/accounts', {
      type: 'imap', label: name, email: `${name}@test.local`, senderName: 'Me',
      imap: { host: '127.0.0.1', port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
      smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
      sentFolder: 'Sent', trashFolder: 'Trash',
    });
    const q = `account=${acc.id}`;
    await call('POST', `/api/sync-now?${q}`);
    await call('POST', `/api/sync-now?${q}`);
    const listed = async () => (await call('GET', `/api/messages/INBOX?${q}`)).messages.length;
    const uids = box('INBOX').map((m) => m.uid);
    const command = name === 'move' ? 'move UID MOVE' : 'copy UID COPY';

    only([command, 'no']);
    ok(/Quota exceeded/.test(await refused(call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uids[0]] }))), 'a refused delete is an error, with the server\'s reason');
    ok(/Quota exceeded/.test(await refused(call('POST', `/api/messages/INBOX/move?${q}`, { uids: [uids[0]], target: 'Sent' }))), 'so is a refused move');
    eq([box('INBOX').length, box('Trash').length, await listed()], [4, 0, 4], 'nothing is lost, neither there nor in the list');
    const job = await finish((await call('POST', `/api/jobs?${q}`, { op: 'delete', groups: [{ folder: 'INBOX', uids }] })).id);
    eq([job.status, job.done, job.failed], ['failed', 0, 4], 'a background task says it failed');
    ok(/Quota exceeded/.test(job.error || ''), 'and why', job.error);
    eq([box('INBOX').length, await listed()], [4, 4], 'its messages come back into the list');

    await call('PUT', '/api/filters', [{ id: 'f', name: 'Ablage', enabled: true, match: 'always', accountId: acc.id, rules: [], actions: [{ type: 'move', value: 'Weg' }, { type: 'star' }] }]);
    only();
    const run = await call('POST', `/api/filters/run?${q}`, { folder: 'INBOX' });
    eq([run.departed, box('INBOX').length], [[], 4], 'a filter whose folder is gone leaves the mail where it is');
    ok((await call('GET', '/api/log')).entries.some((e) => /Ablage/.test(e.message)), 'and says so in the log');
    await call('PUT', '/api/filters', []);

    only([command, 'drop']);
    ok(await refused(call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uids[0]] })), 'a connection that dies is an error too');
    eq(box('INBOX').length, 4, 'and nothing is lost');
    only([`${name} UID SEARCH`, 'no']);
    ok(await refused(call('POST', `/api/folders/INBOX/archive-before?${q}`, { before: '2020-01-01', dryRun: true })), 'a refused search is not "nothing found"');

    only();
    const after = await finish((await call('POST', `/api/jobs/${job.id}/retry`)).id);
    eq([after.status, after.done, box('INBOX').length, box('Trash').length], ['done', 4, 0, 4], 'trying again afterwards deletes all of it, once');
  }
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app.out.join('').slice(-3000));
} finally {
  app.close();
  await withMove.close();
  await new Promise((r) => plainServer.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
