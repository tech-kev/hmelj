// From the mail server to the device, end to end: a real IMAP server, a real
// Hmelj process, and a device on the connection the Android app holds
// (server/pushDevices.js). What the unit suite (push-delivery-test.mjs) cannot
// show: that mail really sets it off — by polling and by IDLE, across a restart
// and a dropped connection — and that the settings about silence are kept.
//
//   node test/push-e2e-test.mjs
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, api, rawMail, freePort, sleep } from './filter-e2e-harness.mjs';

const USER = 'me@test.local', PASS = 'secret';
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(100); } return false; };

/** The app's side, as PushClient.kt does it: reconnects, keeps its cursor. */
function device(base, token, cursor) {
  const d = { got: [], cursor, up: false, stop: false };
  d.titles = () => d.got.map((g) => g.payload.body.split('\n')[0]);
  d.run = (async () => {
    while (!d.stop) {
      d.ctl = new AbortController();
      try {
        const res = await fetch(`${base}/api/device/stream?since=${d.cursor}`, { headers: { authorization: `Bearer ${token}` }, signal: d.ctl.signal });
        if (!res.ok) { d.status = res.status; throw new Error(String(res.status)); }
        let buf = '';
        for await (const c of res.body) {
          buf += Buffer.from(c).toString();
          for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
            const f = buf.slice(0, i);
            const event = /^event: (.*)$/m.exec(f)?.[1];
            if (!event) continue;
            const data = JSON.parse(/^data: (.*)$/m.exec(f)[1]);
            const id = Number(/^id: (.*)$/m.exec(f)?.[1]) || 0;
            if (event === 'notify' && id > d.cursor) { d.got.push({ id, payload: data }); d.cursor = id; }
            if (event === 'cursor') { d.cursor = Math.max(d.cursor, data.cursor); d.up = true; }
          }
        }
      } catch { /* down */ }
      d.up = false;
      if (!d.stop) await sleep(150);
    }
  })();
  d.close = () => { d.stop = true; d.ctl?.abort(); return d.run; };
  return d;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-push-e2e-'));
let imap, smtp, app, c, dev, proxy;
const wires = new Set();
try {
  imap = await startImap({ user: USER, pass: PASS, plugins: ['IDLE'] });
  smtp = await startSmtp();
  c = await imapClient({ port: imap.port, user: USER, pass: PASS });
  await c.mailboxCreate('INBOX.Filed');
  // Hmelj reaches the mail server through this, so the line can be cut.
  let lineUp = true;
  proxy = net.createServer((s) => {
    if (!lineUp) { s.destroy(); return; }
    const u = net.connect(imap.port, '127.0.0.1');
    for (const x of [s, u]) { wires.add(x); x.on('error', () => {}); x.on('close', () => { wires.delete(x); s.destroy(); u.destroy(); }); }
    s.pipe(u); u.pipe(s);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const cutLine = () => { for (const w of wires) w.destroy(); };

  const port = await freePort();
  const env = { extraEnv: { SYNC_INTERVAL_MS: '3600000' } };
  app = await startHmelj({ dataDir, port, ...env });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER,
    imap: { host: '127.0.0.1', port: proxy.address().port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent',
  });
  const sync = () => call('POST', `/api/sync-now?account=${acc.id}`);
  const deliver = (subject, to = USER) => c.append('INBOX', rawMail({ from: 'Erika <a@x.test>', to, subject, body: `Text ${subject}` }));

  await deliver('Seed');
  await sync(); await sync();

  const reg = await call('POST', '/api/push/devices', { installId: 'phone', name: 'Pixel' });
  dev = device(app.base, reg.token, reg.cursor);
  ok(await until(() => dev.up), 'the device is connected');

  console.log('polling');
  await deliver('One'); await sync();
  ok(await until(() => dev.got.length === 1), 'new mail reaches the device', JSON.stringify(dev.titles()));
  const p = dev.got[0]?.payload || {};
  ok(/Erika/.test(p.title) && /One/.test(p.body) && p.data?.folder === 'INBOX' && p.data?.uid && p.actions?.length === 2, 'with sender, subject, target and buttons', JSON.stringify(p));
  ok(p.notice === 'mail' && p.kind === undefined, 'and named as new mail', JSON.stringify(p));
  await sync(); await sleep(300);
  ok(dev.got.length === 1, 'and once');

  console.log('its buttons, pressed after the message has moved');
  {
    const q = `account=${acc.id}`;
    const boxes = () => Object.fromEntries(['INBOX', 'INBOX.Filed', 'Trash'].map((f) => [f, imap.server.getMailbox(f).messages]));
    const { uid, messageId } = p.data;
    ok(/@test\.local/.test(messageId || ''), 'the notification names the message itself, not only its place', JSON.stringify(p.data));
    // As another program would: Hmelj has not looked since, and by then another
    // message has the old uid.
    await c.mailboxOpen('INBOX'); await c.messageMove([uid], 'INBOX.Filed', { uid: true }); await c.mailboxClose();
    imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'x@test.local', to: USER, subject: 'Other' }));
    boxes().INBOX.at(-1).uid = uid;
    const before = boxes().INBOX.length;
    const seen = (f) => boxes()[f].filter((m) => f !== 'INBOX' || m.uid === uid).map((m) => m.flags.includes('\\Seen'));
    await call('POST', `/api/messages/INBOX/flags?${q}`, { uids: [uid], messageId, add: ['\\Seen'], remove: [] });
    ok(seen('INBOX.Filed').join() === 'true' && seen('INBOX').join() === 'false', '"Mark as read" finds it and leaves the other one alone', JSON.stringify([seen('INBOX.Filed'), seen('INBOX')]));
    await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uid], messageId });
    ok(!boxes()['INBOX.Filed'].length && boxes().Trash.length === 1 && boxes().INBOX.length === before, 'so does "Delete"');
    const again = await call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [uid], messageId });
    ok(again.gone && boxes().Trash.length === 1, 'pressed on another device as well, it does not delete it for good');
    // An app from before this sends the uid alone.
    await call('POST', `/api/messages/INBOX/flags?${q}`, { uids: [uid], add: ['\\Seen'], remove: [] });
    ok(seen('INBOX').join() === 'true', 'an older app still works, by uid');
    await sync(); await sleep(300); dev.got.length = 1;
  }

  console.log('silence');
  await call('POST', `/api/accounts/${acc.id}/folder-mute`, { folder: 'INBOX', until: Date.now() + 3600e3 });
  await deliver('Muted'); await sync(); await sleep(500);
  ok(dev.got.length === 1, 'a muted folder stays quiet', JSON.stringify(dev.titles()));
  await call('POST', `/api/accounts/${acc.id}/folder-mute`, { folder: 'INBOX', until: 0 });
  await sync(); await sleep(300);
  ok(dev.got.length === 1, 'and does not catch up on what came during it');

  console.log('filters');
  await call('PUT', '/api/filters', [{ id: 'f1', name: 'F', enabled: true, match: 'all', accountId: acc.id,
    rules: [{ field: 'subject', op: 'contains', value: 'File me' }], actions: [{ type: 'move', value: 'INBOX.Filed' }] }]);
  await deliver('File me'); await sync();
  ok(await until(() => dev.got.length === 2), 'filed mail is announced too', JSON.stringify(dev.titles()));
  ok(dev.got[1]?.payload.data.folder === 'INBOX.Filed', 'and opens in the folder it is in now', JSON.stringify(dev.got[1]?.payload.data));
  await sync(); await sync(); await sleep(300);
  ok(dev.got.length === 2, 'and only once, whichever folder is looked at', JSON.stringify(dev.titles()));

  console.log('the same mail, the same number, a late one');
  await deliver('Moved later'); await sync();
  ok(await until(() => dev.got.length === 3), 'announced in the Inbox', JSON.stringify(dev.titles()));
  await c.mailboxOpen('INBOX');
  await c.messageMove(await c.search({ subject: 'Moved later' }, { uid: true }), 'INBOX.Filed', { uid: true });
  await sync(); await sync(); await sleep(300);
  ok(dev.got.length === 3, 'filed unread from another device it does not ring again', JSON.stringify(dev.titles()));
  for (const f of ['INBOX.T1', 'INBOX.T2']) { await c.mailboxCreate(f); await c.append(f, rawMail({ from: 'x@x.test', to: USER, subject: 'old' }), ['\\Seen']); }
  await sync();
  for (const f of ['INBOX.T1', 'INBOX.T2']) await c.append(f, rawMail({ from: 'x@x.test', to: USER, subject: `Twin ${f}` }));
  await sync(); await until(() => dev.got.length === 5);
  ok(dev.got.length === 5 && dev.got[3].payload.data.uid === dev.got[4].payload.data.uid && dev.got[3].payload.tag !== dev.got[4].payload.tag, 'two with the same uid in two folders stand side by side', JSON.stringify(dev.got.slice(3).map((g) => g.payload.tag)));
  await c.append('INBOX', rawMail({ from: 'x@x.test', to: USER, subject: 'Held back' }), [], new Date(Date.now() - 5 * 60e3)); await sync();
  ok(await until(() => dev.got.length === 6), 'mail that was held up on its way is announced, although later mail came first', JSON.stringify(dev.titles()));

  console.log('Hmelj restarts');
  app.close(); await until(() => !dev.up);
  await deliver('While down');
  app = await startHmelj({ dataDir, port, ...env });
  await until(() => dev.up);
  ok(dev.up, 'the device comes back by itself, with the credential it has');
  await sync().catch(() => {});
  ok(await until(() => dev.titles().some((t) => /While down/.test(t))), 'mail from the time in between is announced', JSON.stringify(dev.titles()));
  ok(dev.got.length === 7, 'and nothing a second time', JSON.stringify(dev.titles()));

  console.log('IDLE');
  await call('PATCH', `/api/accounts/${acc.id}`, { monitorMode: 'idle' });
  await sleep(1500);
  await deliver('Pushed'); // imapflow goes into IDLE up to 15 s after its last command
  ok(await until(() => dev.titles().some((t) => /Pushed/.test(t)), 30000), 'arrives without anybody polling', JSON.stringify(dev.titles()));
  lineUp = false; cutLine(); await sleep(300);
  await deliver('Line cut');
  await sleep(500);
  ok(!dev.titles().some((t) => /Line cut/.test(t)), 'with the line cut there is nothing to hear');
  lineUp = true;
  ok(await until(() => dev.titles().some((t) => /Line cut/.test(t)), 60000), 'reconnected, it asks what it missed', JSON.stringify(dev.titles()));
  await deliver('After');
  ok(await until(() => dev.titles().some((t) => /After/.test(t)), 30000), 'and goes on listening', JSON.stringify(dev.titles()));
  ok(new Set(dev.got.map((g) => g.payload.tag)).size === dev.got.length, 'nothing came twice', JSON.stringify(dev.titles()));

  console.log('an Inbox that had been cleared');
  const all = async () => (await call('GET', '/api/unified/inbox')).messages.filter((m) => m.folder === 'INBOX').map((m) => m.subject);
  await c.mailboxOpen('INBOX'); await c.messageDelete('1:*'); await c.mailboxClose();
  await sync(); await sync();
  ok(!(await all()).length, 'nothing is left in it', JSON.stringify(await all()));
  await deliver('Into the empty one');
  ok(await until(() => dev.titles().some((t) => /Into the empty one/.test(t)), 30000), 'the next mail is announced at once, not with the next full scan', JSON.stringify(dev.titles()));
  ok((await all()).join() === 'Into the empty one', 'and is in All inboxes', JSON.stringify(await all()));

  console.log('many at once');
  const before = dev.got.length;
  await call('PATCH', `/api/accounts/${acc.id}`, { monitorMode: 'poll' }); await sleep(500);
  for (let i = 1; i <= 8; i++) imap.server.appendMessage('INBOX', [], new Date(), rawMail({ from: 'x@x.test', to: USER, subject: `Burst ${i}` }));
  await sync();
  const more = () => dev.got.slice(before).filter((g) => g.payload.notice === 'more');
  ok(await until(() => more().length), 'the rest is one line', JSON.stringify(dev.got.slice(before)));
  ok(more()[0]?.payload.data.uid === undefined && dev.got.slice(before).every((g) => g.payload.notice === (g.payload.data.uid ? 'mail' : 'more')), 'that names no message', JSON.stringify(dev.got.slice(before).map((g) => g.payload)));

  console.log('the end of a device');
  await call('DELETE', `/api/push/subscribe/${encodeURIComponent(reg.deviceId)}`);
  ok(await until(() => dev.status === 401), 'removed in Settings, its credential is worth nothing');
} catch (e) { fail++; console.error(e); console.error(app?.out?.join('').slice(-3000)); } finally {
  await dev?.close(); app?.close(); for (const w of wires) w.destroy(); proxy?.close();
  await c?.logout().catch(() => {}); await imap?.close?.().catch?.(() => {}); 
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
