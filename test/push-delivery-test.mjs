// Push delivery (server/vapid.js, push.js, pushJournal.js, pushDevices.js)
// against a mock push service: a key pair made without anybody asking for one,
// what each answer of a push service leads to, retries, the per-device state
// Settings shows, and that nobody is told about somebody else's mail.
//
//   node test/push-delivery-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-push-'));
process.env.DATA_DIR = dataDir;
process.env.CACHE_DIR = path.join(dataDir, 'cache');
process.env.VAPID_PUBLIC_KEY = ''; // what docker-compose passes when nothing is set
process.env.VAPID_PRIVATE_KEY = '';
process.env.VAPID_SUBJECT = '';
process.env.HMELJ_PUBLIC_URL = '';
delete process.env.PUSH_TTL_SECONDS;
process.env.LOG = process.env.HMELJ_TEST_LOG || 'error';
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // the mock push service signs its own certificate
process.removeAllListeners('warning'); process.on('warning', () => {});

const here = path.dirname(new URL(import.meta.url).pathname);
const srv = (m) => path.join(here, '..', 'server', m);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(20); } return false; };

/* ---------- the mock push service ---------- */
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-push-cert-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
  '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem')], { stdio: 'ignore' });
const hits = [];               // { path, headers, body }
const answers = new Map();     // path -> [ { status, headers, body } ... ], the last one repeats
const pushServer = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) }, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    hits.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    const list = answers.get(req.url) || [{ status: 201 }];
    const a = list.length > 1 ? list.shift() : list[0];
    if (a.silent) return;
    res.writeHead(a.status, a.headers || {}); res.end(a.body || '');
  });
});
await new Promise((r) => pushServer.listen(0, '127.0.0.1', r));
const pushBase = `https://127.0.0.1:${pushServer.address().port}`;
const hitsOf = (p) => hits.filter((h) => h.path === p);

function subscription(p) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: pushBase + p, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

try {
  const { createUser, requireAuth, createSession, userKey, setUserDisabled } = await import(srv('session.js'));
  const accounts = await import(srv('accounts.js'));
  const { store } = await import(srv('store.js'));
  const cache = await import(srv('cache.js'));
  const v = await import(srv('vapid.js'));
  const push = await import(srv('push.js'));
  const devices = await import(srv('pushDevices.js'));
  const journal = await import(srv('pushJournal.js'));

  console.log('VAPID');
  const file = path.join(dataDir, 'vapid.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok(push.vapidConfigured && stored.publicKey === push.vapidPublicKey, 'a key pair is generated on the first start and used');
  ok((fs.statSync(file).mode & 0o777) === 0o600, 'only the server can read it (0600)');
  const again = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `const v = await import(${JSON.stringify(srv('vapid.js'))}); console.log(JSON.stringify({ k: v.vapid.publicKey, s: v.vapid.source, sub: v.subjectFor('https://seen.example') }));`],
  { env: { ...process.env, LOG: 'error', ...env }, encoding: 'utf8' }).trim().split('\n').pop());
  ok(again({}).k === stored.publicKey, 'the next start uses the same pair');
  const envPair = { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' };
  { const wp = (await import('web-push')).default.generateVAPIDKeys(); envPair.VAPID_PUBLIC_KEY = wp.publicKey; envPair.VAPID_PRIVATE_KEY = wp.privateKey; }
  ok(again(envPair).k === envPair.VAPID_PUBLIC_KEY, 'a pair in the environment wins');
  ok(again({ VAPID_PUBLIC_KEY: 'nonsense', VAPID_PRIVATE_KEY: 'x' }).k === stored.publicKey, 'an invalid one is ignored instead of stopping the server');
  ok(again({ HMELJ_PUBLIC_URL: 'https://mail.example.com/' }).sub === 'https://mail.example.com', 'the contact comes from HMELJ_PUBLIC_URL');
  ok(again({ VAPID_SUBJECT: 'mailto:admin@localhost', HMELJ_PUBLIC_URL: 'http://192.168.1.2:3000' }).sub === 'https://seen.example', 'a localhost contact is not used; the address the browser subscribed from is');
  ok(again({ VAPID_SUBJECT: 'mailto:me@example.com', HMELJ_PUBLIC_URL: 'https://mail.example.com' }).sub === 'mailto:me@example.com', 'VAPID_SUBJECT wins');

  /* ---------- users and one shared mailbox ---------- */
  const asUser = (user, fn) => new Promise((resolve) => {
    requireAuth({ query: {}, headers: { cookie: `hmelj_session=${createSession(user)}` } }, {}, () => resolve(fn()));
  });
  const anna = createUser('anna', 'pw-anna-12345'), ben = createUser('ben', 'pw-ben-12345');
  const A = userKey('anna'), B = userKey('ben');
  const mk = (label) => ({ label, email: `${label}@t.invalid`, type: 'imap', imap: { host: 'x.invalid', port: 993, secure: true, user: 'u', pass: 'p' }, smtp: { host: 'x.invalid', port: 465, secure: true, user: 'u', pass: 'p' } });
  let own, shared;
  await asUser(anna, () => { own = accounts.saveAccount(mk('own')); shared = accounts.saveAccount(mk('shared')); });
  accounts.shareAccount(A, shared.id, 'ben');
  const mail = (acc, uid, seen = false) => cache.upsertMessages(A, acc.id, 'INBOX', null, [{ uid, subject: `S${uid}`, from: { address: 'x@y.z' }, date: new Date().toISOString(), seen, messageId: `<${acc.id}-${uid}@t>` }]);
  const payload = (acc, uid) => ({ title: `T${uid}`, body: `B${uid}`, tag: `hmelj-${acc.id}-${uid}`, data: { accountId: acc.id, folder: 'INBOX', uid } });
  const meta = (acc, uid) => ({ owner: A, messageId: `<${acc.id}-${uid}@t>` });
  const sendMail = (key, acc, uid) => push.sendPushToUser(key, payload(acc, uid), meta(acc, uid));

  console.log('What a push service answers');
  const sub = subscription('/ok');
  push.addSubscription(A, sub, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140', { origin: 'https://mail.example.com' });
  mail(own, 1);
  let r = await sendMail(A, own, 1);
  ok(r.length === 1 && r[0].status === 'accepted', '201 → accepted');
  const h = hitsOf('/ok')[0];
  ok(h.headers.urgency === 'high' && h.headers.ttl === '900' && !!h.headers.topic, 'sent with urgency, TTL and topic', JSON.stringify(h.headers));
  const jwt = JSON.parse(Buffer.from(/t=([^,]+)/.exec(h.headers.authorization)[1].split('.')[1], 'base64url'));
  ok(jwt.sub === 'https://mail.example.com', 'signed with a real contact', jwt.sub);
  ok(!!push.listSubscriptions(A)[0].lastOkAt, 'the device list says when it last worked');
  ok(!JSON.stringify(push.listSubscriptions(A)).includes(sub.keys.auth), 'and does not give the keys away');

  push.addSubscription(A, subscription('/phone'), 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile');
  await sendMail(A, own, 1);
  ok(hitsOf('/phone')[0].headers.ttl === String(4 * 3600), 'a phone may be out of reach for longer');
  push.removeSubscription(A, pushBase + '/phone');

  answers.set('/gone', [{ status: 410 }]);
  push.addSubscription(A, subscription('/gone'), 'gone');
  r = await sendMail(A, own, 1);
  ok(r.some((x) => x.status === 'gone') && !push.listSubscriptions(A).some((s) => s.endpoint.endsWith('/gone')), '410 → the device is removed');

  answers.set('/key', [{ status: 403, body: 'the VAPID credentials do not correspond' }]);
  push.addSubscription(A, subscription('/key'), 'key');
  await sendMail(A, own, 1);
  let dev = push.listSubscriptions(A).find((s) => s.endpoint.endsWith('/key'));
  ok(dev?.renew === true && /403/.test(dev.lastError), '403 → kept, marked for subscribing again, with the reason');
  const before = hitsOf('/key').length;
  await sendMail(A, own, 1);
  ok(hitsOf('/key').length === before, 'and not tried again until it has');
  push.addSubscription(A, { ...subscription('/key') }, 'key');
  ok(!push.listSubscriptions(A).find((s) => s.endpoint.endsWith('/key')).renew, 'subscribing again clears it');
  push.removeSubscription(A, pushBase + '/key');
  { const l = store.getPushSubscriptionsFor(A); l[0].vapidKey = 'another'; store.savePushSubscriptionsFor(A, l); }
  ok(push.listSubscriptions(A)[0].renew === true, 'a changed server key is noticed without sending anything');
  push.addSubscription(A, subscription('/ok2'), 'x', { replaces: sub.endpoint });
  ok(push.listSubscriptions(A).length === 1, 'the new subscription replaces the old one');

  console.log('Retries');
  push.setRetryDelays([60, 60, 60]);
  answers.set('/busy', [{ status: 503 }, { status: 429, headers: { 'retry-after': '1' } }, { status: 201 }]);
  push.addSubscription(A, subscription('/busy'), 'busy', { replaces: pushBase + '/ok2' });
  const t0 = Date.now();
  r = await sendMail(A, own, 1);
  ok(r[0].status === 'queued' && Date.now() - t0 < 2000, '503 → tried again later, without holding up the caller');
  ok(await until(() => hitsOf('/busy').length === 3), '429 → once more', String(hitsOf('/busy').length));
  ok(Date.now() - t0 >= 1000, 'not before the Retry-After the service asked for');
  ok(await until(() => push.listSubscriptions(A)[0].lastOkAt && !push.listSubscriptions(A)[0].lastError), 'and the list shows it as working again');

  answers.set('/read', [{ status: 500 }, { status: 201 }]);
  push.addSubscription(A, subscription('/read'), 'read', { replaces: pushBase + '/busy' });
  await sendMail(A, own, 1);
  mail(own, 1, true); // read elsewhere before the retry
  await sleep(300);
  ok(hitsOf('/read').length === 1, 'mail read in the meantime is not announced late');

  { // nobody listens there any more
    const s = subscription('/x'); s.endpoint = 'https://127.0.0.1:1/x';
    push.addSubscription(A, s, 'down', { replaces: pushBase + '/read' });
    mail(own, 2);
    r = await sendMail(A, own, 2);
    ok(r[0].status === 'queued', 'no connection → tried again later');
    push.removeSubscription(A, s.endpoint);
  }
  { // the service is down and Hmelj is restarted before the retry
    push.setRetryDelays([60e3]);
    answers.set('/later', [{ status: 503 }, { status: 201 }]);
    const s = subscription('/later');
    push.addSubscription(A, s, 'later');
    mail(own, 3); mail(own, 4);
    await sendMail(A, own, 3);
    await sendMail(A, own, 4); // this one goes through
    const pending = () => store.getPushSubscriptionsFor(A).find((x) => x.endpoint === s.endpoint).pending;
    ok(pending()?.length === 1, 'what is still to be sent is written down with the device', JSON.stringify(pending()));
    ok(!JSON.stringify(push.listSubscriptions(A)).includes('pending'), 'which is nobody else’s business');
    await push.resumePending(); // what a start does
    ok(hitsOf('/later').length === 3 && !pending(), 'the next start sends it');
    await push.resumePending();
    ok(hitsOf('/later').length === 3, 'once');
    push.removeSubscription(A, s.endpoint);
    push.setRetryDelays([60, 60, 60]);
  }
  { // one push service accepts the connection and says nothing
    const deaf = subscription('/deaf'), fine = subscription('/fine');
    answers.set('/deaf', [{ silent: true }]);
    push.addSubscription(A, deaf, 'deaf'); push.addSubscription(A, fine, 'fine');
    const t1 = Date.now();
    for (const u of [5, 6, 7, 8]) { mail(own, u); await sendMail(A, own, u); }
    ok(hitsOf('/fine').length === 4 && Date.now() - t1 < 6000, 'does not make the other devices wait', `${Date.now() - t1} ms`);
    push.removeSubscription(A, deaf.endpoint); push.removeSubscription(A, fine.endpoint);
  }
  { // the same mail under another uid
    const m = { messageId: '<x@y>', internalDate: '2026-12-24T10:00:00.500Z' };
    const k = journal.mailKey('acc', m);
    ok(k === journal.mailKey('acc', { ...m, uid: 99, internalDate: '2026-12-24T10:00:00Z' }), 'a mail is recognised after a move');
    ok(k !== journal.mailKey('acc', { ...m, internalDate: '2026-12-24T11:00:00Z' }), 'a sender that never changes its Message-ID is still announced every time');
    ok(journal.mailKey('acc', { uid: 1 }) === null, 'without a Message-ID nothing is taken for known');
    journal.markTold(A, [k, null]);
    ok(journal.toldSet(A).has(k) && !journal.toldSet(A).has(null) && !journal.toldSet(B).has(k), 'remembered per person');
  }
  const big = subscription('/big');
  push.addSubscription(A, big, 'big');
  await push.sendPushToUser(A, { title: 'x'.repeat(5000), body: 'y'.repeat(9000), tag: 'big', data: {} });
  ok(hitsOf('/big')[0].body.length < 4096, 'an endless subject still fits in a push', String(hitsOf('/big')[0].body.length));
  push.removeSubscription(A, big.endpoint);

  /* ---------- the app's own connection ---------- */
  console.log('App devices');
  const express = (await import('express')).default;
  const app = express(); app.use(express.json());
  devices.mount(app, { remove: push.removeSubscription });
  const server = http.createServer(app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (token, p, opt = {}) => fetch(base + p, { ...opt, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...opt.headers } });
  async function listen(token, since) {
    const ctl = new AbortController();
    const res = await call(token, `/api/device/stream${since ? `?since=${since}` : ''}`, { signal: ctl.signal });
    const out = { status: res.status, type: res.headers.get('content-type'), events: [], ended: false, close: () => ctl.abort() };
    (async () => {
      let buf = '';
      try {
        for await (const c of res.body) {
          buf += Buffer.from(c).toString();
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const f = buf.slice(0, i); buf = buf.slice(i + 2);
            const e = /^event: (.*)$/m.exec(f)?.[1];
            if (e) out.events.push({ event: e, id: Number(/^id: (.*)$/m.exec(f)?.[1]) || 0, data: JSON.parse(/^data: (.*)$/m.exec(f)[1]) });
          }
        }
      } catch { /* aborted */ }
      out.ended = true;
    })();
    return out;
  }
  const notifies = (s) => s.events.filter((e) => e.event === 'notify');

  // hmd_<id>_<secret>, and the secret may contain a _ itself. One that begins with it is
  // what this device gets, so that every run has the awkward case (one in 64).
  const secretOf = (token) => /^hmd_[0-9a-f]{24}_(.{43})$/.exec(token)[1];
  let da;
  do da = push.addAppDevice(A, { installId: 'phone-a', name: 'Pixel A' }); while (!secretOf(da.token).startsWith('_'));
  const db = push.addAppDevice(B, { installId: 'phone-b', name: 'Pixel B' });
  const raw = fs.readFileSync(path.join(dataDir, 'users', A, 'push-subscriptions.json'), 'utf8');
  ok(!raw.includes(da.token) && !raw.includes(secretOf(da.token)), 'the token itself is not stored');
  ok(!JSON.stringify(push.listSubscriptions(A)).includes('tokenHash'), 'nor its hash shown');
  ok((await call('hmd_' + '0'.repeat(24) + '_' + 'x'.repeat(43), '/api/device/pull')).status === 401, 'an unknown token gets 401');
  ok((await call(da.token.slice(0, -2) + 'zz', '/api/device/pull')).status === 401, 'so does a known device with a wrong secret');

  const sa = await listen(da.token, da.cursor), sb = await listen(db.token, db.cursor);
  ok(await until(() => sa.events.some((e) => e.event === 'cursor')) && sa.events[0].event === 'hello' && /event-stream/.test(sa.type), 'the connection opens with hello and the cursor');
  ok(push.listSubscriptions(A)[0].connected === true, 'the list shows it as connected');
  mail(own, 10); mail(shared, 11);
  r = await sendMail(A, own, 10);
  ok(r[0].status === 'sent' && await until(() => notifies(sa).length === 1), 'a notification arrives on it');
  ok(notifies(sa)[0].data.data.uid === 10 && notifies(sa)[0].id > da.cursor, 'with the message to open and the next cursor');
  await sendMail(B, shared, 11);
  ok(await until(() => notifies(sb).length === 1), 'a grantee is told about the shared mailbox');
  await sleep(100);
  ok(notifies(sb).every((e) => e.data.data.accountId === shared.id) && notifies(sa).length === 1, 'and each only about their own: no crossing over');

  console.log('Catching up');
  const cursor = notifies(sa)[0].id;
  sa.close(); await until(() => !push.listSubscriptions(A)[0].connected);
  ok(!push.listSubscriptions(A)[0].connected, 'a closed connection is noticed');
  for (const u of [21, 22, 23]) { mail(own, u); r = await sendMail(A, own, u); }
  ok(r[0].status === 'waiting', 'while it is away the notification waits');
  mail(own, 22, true);
  const back = await listen(da.token, cursor);
  await until(() => back.events.some((e) => e.event === 'cursor'));
  ok(notifies(back).map((e) => e.data.data.uid).join() === '21,23', 'coming back it gets what is still unread, in order', notifies(back).map((e) => e.data.data.uid).join());
  const cur2 = back.events.find((e) => e.event === 'cursor').data.cursor;
  back.close();
  ok((await (await call(da.token, `/api/device/pull?since=${cur2}`)).json()).events.length === 0, 'and nothing twice');
  for (let u = 30; u < 42; u++) { mail(own, u); await sendMail(A, own, u); }
  let p = await (await call(da.token, `/api/device/pull?since=${cur2}`)).json();
  ok(p.events.length === journal.MAX_REPLAY + 1 && /^7 /.test(p.events[0].payload.body), 'twelve at once are five and "7 more"', p.events.map((e) => e.payload.body).join(' | '));
  // moved by a filter
  cache.removeMessages(A, own.id, 'INBOX', [41]);
  cache.upsertMessages(A, own.id, 'Filed', null, [{ uid: 5, subject: 'S41', date: new Date().toISOString(), seen: false, messageId: `<${own.id}-41@t>` }]);
  p = await (await call(da.token, `/api/device/pull?since=${cur2}`)).json();
  ok(p.events.at(-1).payload.data.folder === 'Filed' && p.events.at(-1).payload.data.uid === 5, 'a message filed away since opens where it is now');

  const curB = notifies(sb)[0].id;
  sb.close(); await sleep(50);
  mail(shared, 12); await sendMail(B, shared, 12);
  ok((await (await call(db.token, `/api/device/pull?since=${curB}`)).json()).events.length === 1, 'a share works while it lasts');
  accounts.unshareAccount(A, shared.id, ben.id);
  ok((await (await call(db.token, `/api/device/pull?since=${curB}`)).json()).events.length === 0, 'a share taken back leaks nothing afterwards');

  console.log('Test notification, revoking, one owner');
  const sc = await listen(da.token, cur2);
  await until(() => sc.events.some((e) => e.event === 'cursor'));
  const t = await push.sendTest(A);
  ok(await until(() => notifies(sc).some((e) => e.data.testId === t.testId)), 'the test reaches the app');
  ok(push.testStatus(A, t.testId).seen.length === 0, 'it does not count as shown yet');
  await call(da.token, '/api/device/ack', { method: 'POST', body: JSON.stringify({ testId: t.testId }) });
  ok(push.testStatus(A, t.testId).seen[0] === da.deviceId, 'only once the device has said so');
  ok(push.testStatus(B, t.testId) === null, 'and nobody else can look at it');

  const da2 = push.addAppDevice(A, { installId: 'phone-a', name: 'Pixel A' });
  ok(push.listSubscriptions(A).filter((s) => s.type === 'app').length === 1 && await until(() => sc.ended), 'registering again replaces the device and ends its old connection');
  ok((await (await call(da.token, '/api/device/pull')).json()).code === 'device-revoked', 'the old token is dead, and says why');
  const dOther = push.addAppDevice(B, { installId: 'phone-a', name: 'Pixel A' });
  ok(!push.listSubscriptions(A).some((s) => s.type === 'app') && (await call(da2.token, '/api/device/pull')).status === 401, 'another login on the same phone takes it over');
  push.addSubscription(B, { type: 'fcm', token: 'tok', installId: 'phone-a' }, 'fcm');
  ok(!push.listSubscriptions(B).some((s) => s.type === 'fcm'), 'a Firebase token is no second way in while Firebase is not set up here');
  const sd = await listen(dOther.token, dOther.cursor);
  await until(() => sd.events.length > 1);
  push.removeSubscription(B, dOther.deviceId);
  ok(await until(() => sd.ended) && (await call(dOther.token, '/api/device/pull')).status === 401, 'removing a device cuts it off at once');
  setUserDisabled(ben.id, true, anna.id);
  ok((await call(db.token, '/api/device/pull')).status === 401, 'a disabled login’s app is locked out');
  ok((await push.sendPushToUser(B, payload(shared, 12))).length === 0, 'and gets nothing sent');
  ok((fs.statSync(path.join(dataDir, 'users', A, 'push-journal.json')).mode & 0o777) === 0o600, 'the journal is private (0600)');
  server.closeAllConnections?.(); server.close();
} catch (e) { fail++; console.error(e); } finally {
  pushServer.closeAllConnections?.(); pushServer.close();
  fs.rmSync(certDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
