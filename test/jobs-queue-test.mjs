// server/jobs.js: the queue itself, with made-up work instead of mail.
// Order per account, side by side across accounts, stopping, restarting, and
// above all: whose job it is.
//
//   node test/jobs-queue-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-jobs-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir; process.env.LOG = 'error';
const srv = (m) => new URL(`../server/${m}`, import.meta.url).href;
const { db } = await import(srv('cache.js'));
const { createUser, userKey, currentUser, runAsUser } = await import(srv('session.js'));
const accounts = await import(srv('accounts.js'));
const events = await import(srv('events.js'));
const jobs = await import(srv('jobs.js'));

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 5000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await sleep(10); }
  throw new Error('timed out waiting for ' + what);
};
const status404 = (fn) => { try { fn(); return false; } catch (e) { return e.status === 404; } };

const anna = createUser('anna', 'pw-anna-123');
const bert = createUser('bert', 'pw-bert-123');
const mk = (label) => ({
  label, email: `${label}@test.invalid`, type: 'imap',
  imap: { host: 'x.invalid', port: 993, secure: true, user: 'u', pass: 'p' },
  smtp: { host: 'x.invalid', port: 465, secure: true, user: 'u', pass: 'p' },
});
const a1 = runAsUser(anna, () => accounts.saveAccount(mk('a1')));
const a2 = runAsUser(anna, () => accounts.saveAccount(mk('a2')));
const b1 = runAsUser(bert, () => accounts.saveAccount(mk('b1')));
accounts.shareAccount(userKey('anna'), a2.id, 'bert');

// A handler that takes a step every few ms and says what it did.
const trace = [];
let stepMs = 5;
jobs.register('steps', {
  async run(ctx) {
    trace.push(`start ${ctx.payload.name}`);
    ctx.state.step ??= 0;
    while (ctx.state.step < ctx.job.total && !ctx.cancelled) {
      await sleep(stepMs);
      ctx.inAccount(() => { ctx.state.ran = { user: currentUser().userKey, viewer: currentUser().viewerKey, account: currentUser().accountId }; });
      ctx.state.step++;
      if (ctx.payload.failAt === ctx.state.step) { ctx.noteError('nope'); ctx.save({ failed: ctx.job.failed + 1 }); } else ctx.save({ done: ctx.job.done + 1 });
      if (ctx.payload.throwAt === ctx.state.step) throw new Error('broke');
    }
    trace.push(`end ${ctx.payload.name}`);
  },
});
const start = (user, acc, name, total = 5, more = {}) =>
  jobs.create({ userId: user.id, accountId: acc.id, accountLabel: acc.label, type: 'steps', params: { name }, payload: { name, ...more }, total });
const row = (id) => db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
const finished = (id) => !['queued', 'running'].includes(row(id)?.status);

console.log('nothing runs before start(), everything after it');
const first = start(anna, a1, 'first');
await sleep(30);
eq(row(first.id).status, 'queued', 'a job waits until the queue is open');
jobs.start();
await until(() => finished(first.id), 'first');
eq([row(first.id).status, row(first.id).done], ['done', 5], 'it runs to the end');

console.log('\none at a time per account, side by side across accounts');
trace.length = 0;
const x = start(anna, a1, 'x'), y = start(anna, a1, 'y'), z = start(bert, b1, 'z');
await until(() => [x, y, z].every((j) => finished(j.id)), 'x y z');
ok(trace.indexOf('end x') < trace.indexOf('start y'), 'the second job on an account starts after the first', trace.join(', '));
ok(trace.indexOf('start z') < trace.indexOf('end x'), 'another account does not wait for it', trace.join(', '));

console.log('\neverybody sees their own jobs only');
eq(jobs.list(bert.id).map((j) => j.params.name), ['z'], 'bert sees his');
ok(!jobs.list(anna.id).some((j) => j.params.name === 'z'), 'anna does not see bert\'s');
for (const [what, fn] of [['read', () => jobs.find(bert.id, x.id)], ['stop', () => jobs.cancel(bert.id, x.id)],
  ['repeat', () => jobs.retry(bert.id, x.id)], ['dismiss', () => jobs.dismiss(bert.id, x.id)]]) ok(status404(fn), `bert cannot ${what} anna's job`);
ok(status404(() => start(bert, a1, 'theft')), 'nor start one on a mailbox that was never shared with him');
ok(!('payload' in jobs.list(anna.id)[0]) && !('state' in jobs.list(anna.id)[0]) && !('userId' in jobs.list(anna.id)[0]), 'the public view carries neither input nor internals');

console.log('\na shared mailbox: runs in the owner\'s mailbox, belongs to the grantee');
const got = { anna: [], bert: [] };
const listen = (key, into) => { const res = { write: (s) => { if (s.startsWith('event: job')) into.push(JSON.parse(/data: (.*)/.exec(s)[1])); } }; events.addClient(key, res); };
listen(userKey('anna'), got.anna); listen(userKey('bert'), got.bert);
const shared = start(bert, a2, 'shared', 3);
await until(() => finished(shared.id), 'shared');
const ran = JSON.parse(row(shared.id).state).ran;
eq([ran.user, ran.viewer, ran.account], [userKey('anna'), userKey('bert'), a2.id], 'works under the owner\'s key, on behalf of the grantee');
ok(got.bert.some((j) => j.id === shared.id && j.status === 'done'), 'the grantee is told how it went');
eq(got.anna.length, 0, 'the owner hears nothing of it');
ok(!jobs.list(anna.id).some((j) => j.id === shared.id), 'and does not have it on her list');

console.log('\na share that ends, ends the job');
stepMs = 20;
const doomed = start(bert, a2, 'doomed', 50);
await until(() => row(doomed.id).done >= 2, 'doomed under way');
accounts.unshareAccount(userKey('anna'), a2.id, bert.id);
await until(() => finished(doomed.id), 'doomed');
eq(row(doomed.id).status, 'failed', 'the next step is refused');
ok(row(doomed.id).done < 10, 'it did not go on', String(row(doomed.id).done));

console.log('\nstopping');
const long = start(anna, a1, 'long', 200), waits = start(anna, a1, 'waits', 3);
await until(() => row(long.id).done >= 2, 'long under way');
jobs.cancel(anna.id, waits.id);
eq(row(waits.id).status, 'cancelled', 'a waiting job is simply gone');
ok(jobs.cancel(anna.id, long.id).status === 'running', 'a running one finishes its step first');
await until(() => finished(long.id), 'long to stop');
eq(row(long.id).status, 'cancelled', 'then it is stopped');
ok(row(long.id).done > 0 && row(long.id).done < 20, 'with what it had done still counted', String(row(long.id).done));
stepMs = 1;
jobs.retry(anna.id, long.id);
await until(() => finished(long.id), 'long to finish');
eq([row(long.id).status, row(long.id).done], ['done', 200], 'and goes on from there when asked to');

console.log('\nfailures');
const partly = start(anna, a1, 'partly', 5, { failAt: 2 });
await until(() => finished(partly.id), 'partly');
eq([row(partly.id).status, row(partly.id).done, row(partly.id).failed], ['done', 4, 1], 'one failed step does not fail the job');
const broke = start(anna, a1, 'broke', 5, { throwAt: 2 }), after = start(anna, a1, 'after', 2);
await until(() => finished(after.id), 'after');
eq([row(broke.id).status, row(broke.id).error], ['failed', 'broke'], 'a job that throws is marked failed, with the reason');
eq(row(after.id).status, 'done', 'and does not block the next one');

console.log('\ncleaning up');
ok((() => { const j = start(anna, a1, 'busy', 500); try { jobs.dismiss(anna.id, j.id); return false; } catch (e) { jobs.cancel(anna.id, j.id); return e.status === 409; } })(), 'a running job cannot be dismissed');
await until(() => !jobs.list(anna.id).some((j) => ['queued', 'running'].includes(j.status)), 'quiet');
jobs.dismissFinished(anna.id);
eq(jobs.list(anna.id).length, 0, 'finished ones can, all at once');
ok(jobs.list(bert.id).length > 0, 'without touching anybody else\'s');
jobs.forgetUser(bert.id);
eq(db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 0, 'a deleted user leaves none behind');

console.log('\nafter a restart');
// What a killed server leaves: rows still marked running, picked up by a fresh
// module instance (the query string makes node load it anew).
const put = (id, over = {}) => {
  const r = { status: 'running', state: '{"step":2}', done: 2, resumes: 0, created_at: Date.now(), ...over };
  db.prepare(`INSERT INTO jobs (id, user_id, account_id, account_label, type, status, params, payload, state, total, done, failed, resumes, created_at)
    VALUES (?, ?, ?, 'a1', 'steps', ?, ?, ?, ?, 5, ?, 0, ?, ?)`)
    .run(id, anna.id, a1.id, r.status, JSON.stringify({ name: id }), JSON.stringify({ name: id }), r.state, r.done, r.resumes, r.created_at);
};
put('resumed'); put('old', { created_at: Date.now() - 2 * 86400e3 }); put('looping', { resumes: 3 }); put('stopped', { state: '{"step":2,"cancelling":true}' });
trace.length = 0;
const again = await import(srv('jobs.js') + '?restart');
again.register('steps', { async run(ctx) { while (ctx.state.step < ctx.job.total) { ctx.state.step++; trace.push(ctx.state.step); ctx.save({ done: ctx.job.done + 1 }); } } });
again.start();
await until(() => finished('resumed'), 'resumed');
eq([row('resumed').status, row('resumed').done, trace], ['done', 5, [3, 4, 5]], 'a running job goes on where it was, not from the start');
eq(row('old').status, 'interrupted', 'one from days ago is shown as interrupted instead');
eq(row('looping').status, 'interrupted', 'so is one that keeps being there when the server dies');
eq(row('stopped').status, 'cancelled', 'one that was being stopped stays stopped');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
