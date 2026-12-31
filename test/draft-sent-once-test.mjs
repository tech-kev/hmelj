// Derselbe Entwurf in zwei Fenstern oder auf zwei Geräten: Es geht genau eine
// Mail raus (server/draftFates.js, POST /api/send). Gegen einen echten Server
// mit Mock-Postfach; gezählt wird, was in der SMTP-Senke ankommt.
//
//   node test/draft-sent-once-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMail } from './mock-mail-server.js';
import { startSmtp, startHmelj, imapClient, freePort, sleep } from './filter-e2e-harness.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-draftonce-'));
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };

const PASS = 'secret', email = 'eins@a.example';
const smtp = await startSmtp();
const mock = await startMockMail({ imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', mailbox: 'privat', users: { [email]: { password: PASS } }, insecureSmtp: true, smtpLog: () => {} });
const imapPort = mock.imap.server.address().port;
const port = await freePort();
let app = await startHmelj({ dataDir: path.join(dir, 'app'), port });
const browser = () => { let cookie = ''; return async (method, url, body) => {
  const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
  if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const data = await r.json();
  return Array.isArray(data) ? data : { status: r.status, ...data };
}; };
try {
  const call = browser(), other = browser();
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'A', email,
    imap: { host: '127.0.0.1', port: imapPort, secure: false, user: email, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: email, pass: PASS },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash',
  });
  const settings = async (more) => call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), ...more });
  await settings({ undoSendSeconds: 0 });
  const identityId = (await call('GET', '/api/identities')).identities?.[0]?.id || acc.id;
  const q = `?account=${acc.id}`;
  const msg = (subject, more = {}) => ({ identityId, to: 'x@y.example', subject, text: 'hi', ...more });
  const save = (subject, more) => call('POST', '/api/drafts' + q, msg(subject, more));
  const send = (subject, more, who = call) => who('POST', '/api/send' + q, msg(subject, more));
  const open = async (uid) => (await call('GET', `/api/message/Drafts/${uid}${q}`)).draftId;
  const count = (subject) => smtp.sent.filter((m) => m.subject === subject).length;
  const arrived = async (subject, n = 1) => { for (let i = 0; i < 100 && count(subject) < n; i++) await sleep(50); return count(subject); };
  let seq = 0;
  /** Ein Entwurf, wie ihn das Verfassen-Fenster anlegt: mit eigener ID. */
  const draft = async (subject) => { const id = `test-entwurf-${++seq}`; const { uid } = await save(subject, { draftId: id }); return { uid, id, as: { draftId: id, previousUid: uid } }; };

  console.log('zwei Fenster, eins nach dem anderen');
  const a = await draft('Zweimal offen');
  ok(await open(a.uid) === a.id, 'beim Öffnen kommt die ID des Entwurfs mit', await open(a.uid));
  const b = await save('Zweimal offen', a.as); // Fenster B speichert: neue UID
  ok(b.uid !== a.uid && await open(b.uid) === a.id, 'automatisches Speichern: neue UID, dieselbe ID');
  ok((await send('Zweimal offen', a.as)).queued, 'Fenster A sendet (mit der alten UID)');
  const no = await send('Zweimal offen', { draftId: a.id, previousUid: b.uid });
  ok(no.status === 409 && no.draftFate?.state === 'sent' && no.draftFate.to === 'x@y.example' && Date.now() - no.draftFate.at < 60e3, 'Fenster B erfährt: schon gesendet, wann, an wen', no);
  await arrived('Zweimal offen'); await sleep(500);
  ok(count('Zweimal offen') === 1, 'eine Mail', count('Zweimal offen'));
  ok(!/X-Hmelj-Draft/i.test(smtp.sent[0].raw), 'die Entwurfs-ID steht nicht in der verschickten Mail');
  ok((await send('Zweimal offen', { draftId: a.id, resend: no.draftFate.token - 1 })).status === 409, 'eine Bestätigung für einen anderen Versand gilt nicht');
  ok((await send('Zweimal offen', { draftId: a.id, resend: no.draftFate.token })).queued && await arrived('Zweimal offen', 2) === 2, 'bewusst noch einmal: geht');
  ok((await send('Zweimal offen', { draftId: a.id, resend: no.draftFate.token })).status === 409, 'dieselbe Bestätigung zählt nur einmal');

  console.log('\ngleichzeitig');
  const c = await draft('Wettlauf');
  await other('POST', '/api/login', { username: 'demo', password: 'demo-passwort' });
  const race = await Promise.all([send('Wettlauf', c.as), send('Wettlauf', c.as, other), send('Wettlauf', c.as), send('Wettlauf', { ...c.as, sendAt: Date.now() + 86400e3 }, other)]);
  ok(race.filter((r) => r.status === 200).length === 1 && race.filter((r) => r.status === 409).length === 3, 'genau einer kommt durch', race.map((r) => r.status));
  const queued = (await call('GET', '/api/scheduled')).length;
  await sleep(1000);
  ok(count('Wettlauf') + queued === 1, 'eine Mail', [count('Wettlauf'), queued]);
  for (const s of await call('GET', '/api/scheduled')) await call('DELETE', `/api/scheduled/${s.id}`);

  console.log('\nEntwurf aus einem anderen Programm, ohne ID');
  const box = await imapClient({ port: imapPort, user: email, pass: PASS });
  const { uid: foreign } = await box.append('Drafts', Buffer.from(`From: ${email}\r\nTo: x@y.example\r\nSubject: Fremd\r\nMessage-ID: <fremd@tb.example>\r\n\r\nhi\r\n`), ['\\Draft']) || {};
  const fid = await open(foreign || 1);
  ok(/^mid-/.test(fid) && fid === await open(foreign || 1), 'beide Fenster leiten dieselbe ID ab', fid);
  const kept = await save('Fremd', { draftId: fid, previousUid: foreign });
  ok(await open(kept.uid) === fid, 'und sie bleibt nach dem Speichern');

  console.log('\nspäter senden');
  const d = await draft('Morgen');
  const at = Date.now() + 86400e3;
  const plan = await send('Morgen', { ...d.as, sendAt: at });
  let r = await send('Morgen', d.as);
  ok(r.status === 409 && r.draftFate.state === 'scheduled' && r.draftFate.at === at, 'geplant: auch dann nicht noch einmal', r);
  await call('PATCH', `/api/scheduled/${plan.scheduled.id}`, { sendAt: at + 3600e3 });
  ok((await send('Morgen', d.as)).draftFate?.at === at + 3600e3, 'verschoben: die Rückfrage nennt die neue Zeit');
  const back = await call('DELETE', `/api/scheduled/${plan.scheduled.id}`);
  ok(back.payload?.draftId === d.id && !('draftClaim' in back.payload), 'zurückgeholt: noch derselbe Entwurf');
  ok((await send('Morgen', { draftId: d.id })).queued && await arrived('Morgen') === 1, 'und er lässt sich senden');
  ok((await send('Unsinn', { draftId: 'test-unsinn-1', sendAt: 'morgen' })).status === 400 && (await send('Unsinn', { draftId: 'test-unsinn-1' })).queued, 'eine abgelehnte Uhrzeit verbraucht nichts');

  console.log('\nRückgängig');
  await settings({ undoSendSeconds: 30 });
  const u = await draft('Doch nicht');
  const held = await send('Doch nicht', u.as);
  r = await send('Doch nicht', u.as);
  ok(!!held.undo && r.status === 409 && r.draftFate.state === 'sent', 'in der Bedenkzeit gilt er als gesendet', r);
  await call('DELETE', `/api/scheduled/${held.undo.id}`);
  await settings({ undoSendSeconds: 0 });
  ok((await send('Doch nicht', { draftId: u.id })).queued && await arrived('Doch nicht') === 1, 'nach Rückgängig ohne Rückfrage, eine Mail');

  console.log('\ngescheitert, dann noch einmal');
  const f = await draft('Abgelehnt');
  ok((await send('Abgelehnt', { ...f.as, to: 'refused@y.example' })).queued, 'angenommen, dann vom Mailserver abgelehnt');
  let recovered;
  for (let i = 0; i < 100 && !recovered; i++) { await sleep(100); recovered = (await call('GET', '/api/messages/Drafts' + q)).messages.find((m) => m.subject === 'Abgelehnt' && m.uid !== f.uid); }
  ok(await open(recovered.uid) === f.id, 'liegt wieder in den Entwürfen, als derselbe');
  ok((await send('Abgelehnt', { draftId: f.id, previousUid: recovered.uid })).queued && await arrived('Abgelehnt') === 1, 'der neue Versuch fragt nichts');
  ok((await send('Abgelehnt', f.as)).status === 409, 'das andere Fenster danach schon');

  console.log('\nverworfen');
  const v = await draft('Weg damit');
  await call('POST', `/api/messages/Drafts/delete${q}`, { uids: [v.uid] });
  r = await send('Weg damit', v.as);
  ok(r.status === 409 && r.draftFate.state === 'discarded', 'eine andere Rückfrage', r);
  ok((await send('Weg damit', { ...v.as, resend: r.draftFate.token })).queued && await arrived('Weg damit') === 1, 'trotzdem senden geht');
  const w = await draft('Ersetzt');
  const w2 = await save('Ersetzt', w.as);
  await call('POST', `/api/messages/Drafts/delete${q}`, { uids: [w.uid] });
  ok((await send('Ersetzt', { draftId: w.id, previousUid: w2.uid })).queued, 'eine längst ersetzte Kopie zu löschen verwirft nichts');

  console.log('\nPostausgang');
  const p = await draft('Unterwegs');
  ok((await send('Unterwegs', { ...p.as, sendKey: 'k1' })).queued && (await send('Unterwegs', { ...p.as, sendKey: 'k1' })).already === true, 'die Wiederholung derselben Mail ist keine zweite und kein Fall für eine Rückfrage');
  const both = [await send('Unterwegs', { ...p.as, sendKey: 'k2' }), await send('Unterwegs', { ...p.as, sendKey: 'k2' })];
  ok(both.every((x) => x.status === 409 && x.error === 'This draft has already been sent'), 'ein anderes Gerät: abgelehnt mit Grund, auch beim zweiten Anlauf', both);
  ok((await send('Unterwegs', { ...p.as, sendKey: 'k2', resend: both[1].draftFate.token })).queued && await arrived('Unterwegs', 2) === 2, 'nach Bestätigung geht genau diese raus');

  console.log('\nohne Verbindung zueinander');
  ok((await send('Neu')).queued && (await send('Neu')).queued && await arrived('Neu', 2) === 2, 'Mails ohne Entwurf gehen wie immer raus');

  console.log('\nNeustart mitten im Versand');
  const { default: Database } = await import('better-sqlite3');
  app.close(); await sleep(500);
  const file = [path.join(dir, 'app', 'cache.sqlite'), path.join(dir, 'app', 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x));
  const db = new Database(file); db.prepare("UPDATE draft_fates SET state='sending' WHERE draft_id=?").run(w.id); db.close();
  app = await startHmelj({ dataDir: path.join(dir, 'app'), port });
  await call('POST', '/api/login', { username: 'demo', password: 'demo-passwort' });
  ok((await send('Ersetzt', { draftId: w.id })).draftFate?.state === 'unsure', 'sagt ehrlich, dass es niemand weiß');

  console.log('\ngeteiltes Postfach');
  const guest = browser();
  await call('PATCH', '/api/admin/settings', { allowSignup: true });
  await guest('POST', '/api/signup', { username: 'gast', password: 'gast-passwort' });
  const shared = await call('POST', `/api/accounts/${acc.id}/share`, { username: 'gast' });
  if (shared.status === 200) {
    await guest('PUT', '/api/settings', { ...(await guest('GET', '/api/settings')), undoSendSeconds: 0 });
    const g = await draft('Zu zweit');
    ok((await guest('GET', `/api/message/Drafts/${g.uid}${q}`)).draftId === g.id, 'beide sehen denselben Entwurf');
    const gid = ((x) => (Array.isArray(x) ? x : x.identities || Object.values(x)))(await guest('GET', '/api/identities')).find?.((i) => i?.accountId === acc.id)?.id;
    ok((await send('Zu zweit', { ...g.as, identityId: gid }, guest)).queued, 'der Gast sendet');
    ok((await send('Zu zweit', g.as)).status === 409, 'der Besitzer erfährt es');
    ok(await arrived('Zu zweit') === 1, 'eine Mail');
  } else ok(false, 'Teilen ging nicht', shared);
  await box.logout().catch(() => {});
} finally {
  app.close();
  mock.imap.close?.(() => {}); mock.smtp?.close?.(() => {});
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
