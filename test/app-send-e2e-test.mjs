// Senden mit sendKey (server/scheduledSend.js): angenommen heißt auf der Platte, und wie
// es ausging, ist danach abzufragen. Verschluckte Antworten, Ablehnungen, Verbindungen,
// die mitten in der Übergabe abreißen oder hängen. Eine Mail darf dabei nie zweimal
// ankommen und nie unbemerkt fehlen. Wo hmelj stirbt: app-send-accept-, -kill- und -anytime-test.mjs,
// Mailserver über HTTP: app-send-http-test.mjs.
//
//   node --openssl-legacy-provider test/app-send-e2e-test.mjs
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { ok, same, until, uuid, api, sleep, dir, call, t, delivered, smtpPort, count, imap, inFolder, acc, undoFor, mail, send, status, ends, run, USER, PASS } from './app-send-kit.mjs';

await run(async () => {
  console.log('der gewöhnliche Weg');
  let m = mail('Eins');
  let r = await send(m);
  same([r.status, r.queued, r.send?.state, r.send?.scheduled], [200, true, 'accepted', false], 'angenommen');
  let s = await ends(m);
  ok(s?.state === 'sent' && s.at > Date.now() - 60e3 && s.rejected.length === 0 && delivered[0].raw.includes(s.messageId) && !('ownerKey' in s), 'verschickt, mit Zeit und Message-ID', JSON.stringify(s));
  r = await send(m);
  same([r.queued, r.already, r.send.state], [true, true, 'sent'], 'dieselbe noch einmal: schon verschickt');
  await sleep(1500);
  same([count('Eins'), await until(() => inFolder('Sent', 'Eins'))], [1, 1], 'einmal angekommen, einmal in Gesendet');
  same(await status({ sendKey: 'nie-geschickt' }), { sendKey: 'nie-geschickt', state: 'unknown' }, 'ein Schlüssel, den es nicht gibt');
  const uKey = fs.readdirSync(path.join(dir, 'users')).find((x) => fs.existsSync(path.join(dir, 'users', x, 'sends'))); // noch gibt es nur einen Benutzer
  const other = api(t.app.base);
  await other('POST', '/api/signup', { username: 'gast', password: 'ein-passwort' });
  same((await status(m, other)).state, 'unknown', 'ein anderer Benutzer erfährt nichts');
  for (const keys of ['', ',', Array.from({ length: 51 }, uuid).join(), 'x'.repeat(101)]) same(await call('GET', `/api/sends?keys=${keys}`).catch((e) => /-> (\d+)/.exec(e.message)[1]), '400', `abgelehnt: ${keys.length} Zeichen`);

  console.log('\nabgelehnt, bevor sie angenommen ist');
  m = mail('Ohne Adresse', { to: '' });
  same([(await send(m)).status, (await status(m)).state], [400, 'unknown'], 'ist nicht im Ausgang');
  same([(await send({ ...m, to: 'b@test.example' })).send.state, (await ends(m)).state, count('Ohne Adresse')], ['accepted', 'sent', 1], 'berichtigt geht sie mit demselben Schlüssel raus');

  console.log('\nRücknahmefrist und später senden');
  await undoFor(30);
  m = mail('Doch nicht');
  r = await send(m);
  same([r.undoSeconds, r.undo.id === r.send.id, r.send.state], [30, true, 'accepted'], 'gehalten');
  ok((await status(m)).sendAt > Date.now() + 20e3, 'und die App weiß, bis wann');
  r = await call('DELETE', `/api/scheduled/${r.send.id}`);
  same([r.payload.subject, (await status(m)).state, (await send(m)).already], ['Doch nicht', 'cancelled', true], 'zurückgenommen, und eine Wiederholung schickt sie nicht doch');
  await t.again();
  same([(await status(m)).state, count('Doch nicht')], ['cancelled', 0], 'auch nach einem Neustart');
  m = mail('Gehalten');
  const held = await send(m);
  await t.again();
  await call('PATCH', `/api/scheduled/${held.send.id}`, { sendAt: Date.now() });
  same([(await ends(m)).state, count('Gehalten')], ['sent', 1], 'ein Neustart in der Frist verliert nichts');
  m = mail('Morgen', { sendAt: Date.now() + 86400e3 });
  r = await send(m);
  same([r.scheduled.id, r.send.scheduled, (await status(m)).state, (await call('GET', '/api/scheduled')).length], [r.send.id, true, 'accepted', 1], 'geplant');
  await call('DELETE', `/api/scheduled/${r.send.id}`);
  await undoFor(0);

  console.log('\ndie Antwort geht verloren');
  m = mail('Verschluckt', { attachments: [{ filename: 'a.bin', contentBase64: crypto.randomBytes(3e6).toString('base64') }] });
  const cut = new AbortController();
  const first = send(m, { signal: cut.signal }).catch((e) => e.name);
  setTimeout(() => cut.abort(), 60);
  const three = await Promise.all([send(m), send(m), send(m)]);
  same([await first, three.filter((x) => x.already).length >= 2, new Set(three.map((x) => x.send.id)).size], ['AbortError', true, 1], 'dreimal gleichzeitig wiederholt: eine angenommen');
  same([(await ends(m)).state, (await sleep(1500), count('Verschluckt'))], ['sent', 1], 'einmal angekommen');

  console.log('\ngescheitert');
  m = mail('Abgelehnt', { to: 'refused@test.example' });
  await send(m);
  s = await ends(m); // der erste endgültige Zustand nennt schon den richtigen Ort
  ok(s?.state === 'failed' && /unavailable/i.test(s.error) && s.draft.account === acc.id && s.draft.folder === 'Drafts' && imap.server.getMailbox('Drafts').messages.some((x) => x.uid === s.draft.uid), 'mit Grund, und dem Entwurf, in dem sie jetzt liegt', JSON.stringify(s));
  await t.again();
  same([(await status(m)).state, (await send(m)).send.state, count('Abgelehnt')], ['failed', 'failed', 0], 'auch wer die Meldung verpasst hat, erfährt es');
  m = mail('Halb', { to: 'b@test.example, refused@test.example' });
  await send(m);
  same([(await ends(m)).rejected, count('Halb')], [['refused@test.example'], 1], 'einer von zweien abgelehnt: verschickt, und wer sie nicht bekam');
  m = mail('Morgen nicht', { to: 'refused@test.example', sendAt: Date.now() + 300 });
  const planned = await send(m);
  same(((x) => [x.state, x.keptIn, x.id])(await ends(m)), ['failed', 'scheduled', planned.send.id], 'eine geplante bleibt in der Warteschlange');
  await call('DELETE', `/api/scheduled/${planned.send.id}`);

  console.log('\ndie Verbindung zum Mailserver reißt ab');
  m = mail('Riss vorher');
  t.fault = { at: 'rcpt', how: 'drop' };
  await send(m);
  s = await until(async () => { const x = await status(m); return x.attempts === 1 && x.error && x; });
  ok(s?.state === 'accepted' && s.sendAt > Date.now() + 30e3, 'vor der Übergabe: Hmelj versucht es von selbst wieder, und die App sieht wann und warum', JSON.stringify(s));
  await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
  same([(await ends(m)).state, count('Riss vorher')], ['sent', 1], 'dann geht sie raus');
  m = mail('Riss mittendrin');
  t.fault = { at: 'content', how: 'drop' };
  await send(m);
  same([(await ends(m)).state, (await sleep(1500), count('Riss mittendrin'))], ['unclear', 0], 'nach der Übergabe, ohne Bestätigung: niemand weiß es, also nicht einfach noch einmal');

  console.log('\nein Mailserver antwortet nicht');
  await other('PUT', '/api/settings', { ...(await other('GET', '/api/settings')), undoSendSeconds: 0 });
  const theirs = await other('POST', '/api/accounts', { label: 'gast', senderName: 'Gast', type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: PASS } });
  const guest = (await other('GET', '/api/identities')).find((i) => i.accountId === theirs.id).id;
  t.fault = { at: 'rcpt', how: 'hang' };
  const stuck = mail('Hängt');
  await send(stuck);
  await until(() => !t.fault);
  m = mail('Andere Leute', { identityId: guest });
  await send(m, { cookie: other.cookie() });
  const waited = Date.now();
  s = await until(async () => { const x = await status(m, other); return x.state === 'sent' && x; }, 10000);
  same([s?.state, (await status(stuck)).state], ['sent', 'sending'], `die Mail eines anderen Benutzers wartet nicht darauf (${Date.now() - waited} ms)`);

  console.log('\naus der Zeit vor dieser Fassung');
  await t.kill();
  const file = [path.join(dir, 'cache.sqlite'), path.join(dir, 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x));
  const db = new Database(file);
  m = mail('Von früher');
  db.prepare("INSERT INTO filter_sends (user_key, account_id, message_key, filter_id, sent_at) VALUES (?, '', ?, 'outbox', ?)").run(uKey, m.sendKey, Date.now());
  db.close();
  // Und eine, bei deren Versand ein älteres Hmelj beendet wurde.
  const old = uuid();
  fs.writeFileSync(path.join(dir, 'users', uKey, 'scheduled', `${old}.json`), JSON.stringify({ id: old, createdAt: 1, sendAt: 1, state: 'sending', attempts: 1, unresolved: false, payload: { ...mail('Alter Versand'), sendKey: undefined } }));
  await t.boot(); await t.login();
  same([(await send(m)).already, (await sleep(1500), count('Von früher'))], [true, 0], 'ein damals verbrauchter Schlüssel gilt weiter');
  same([(await call('GET', '/api/scheduled')).find((x) => x.id === old)?.state, count('Alter Versand')], ['unresolved', 0], 'und eine damals abgebrochene wird nicht von selbst wiederholt');
});
