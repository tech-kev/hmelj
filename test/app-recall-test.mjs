// Eine geplante oder gerade gesendete Mail mit einem Schlüssel der App zurückholen: Geht die
// Antwort verloren, kommt sie beim nächsten Mal. Nie ist sie verschickt und zurückgeholt
// zugleich. Hmelj an jeder Stelle beendet: app-recall-kill-test.mjs.
//
//   node --openssl-legacy-provider test/app-recall-test.mjs
import fs from 'node:fs'; import path from 'node:path';
import { ok, same, until, sleep, uuid, api, add, me, dir, call, t, count, send, status, ends, run, USER, PASS, imap, smtpPort } from './app-send-kit.mjs';
import { DAY, queue, kept, del, recall, confirm, plan, whole } from './app-recall-kit.mjs';

await run(async () => {
  let a, r, r2, key;
  console.log('Verlorene Antwort');
  a = await plan('Verloren', { draftId: uuid() }); key = uuid();
  r = await recall(a.id, key); r2 = await recall(a.id, key);
  ok(whole(r, 'Verloren'), 'kommt mit Text und Anhängen'); same(r2, r, 'dieselbe Anfrage noch einmal: dieselbe Antwort');
  await t.again();
  same(await recall(a.id, key), r, 'auch nach einem Neustart');
  same((await status(a.m)).state, 'cancelled', 'der Sendestatus ist zurückgenommen');
  ok(!(await call('GET', '/api/scheduled')).some((x) => x.id === a.id), 'sie steht nicht mehr in Geplant');
  ok((await send(a.m)).already, 'die Sendeanfrage noch einmal schickt sie nicht');
  r = await send({ ...a.m, sendKey: uuid() });
  same([r.status, r.draftFate], [200, undefined], 'ihr Entwurf ist wieder frei');
  await del(`/api/scheduled/${r.scheduled.id}`);
  r = await recall(a.id, uuid());
  same([r.status, r.body.code, r.body.payload], [404, 'scheduled-gone', undefined], 'ein anderer Schlüssel, etwa von einem zweiten Gerät, bekommt sie nicht');
  r = await del(`/api/scheduled/${a.id}`);
  same([r.status, r.body.code], [404, undefined], 'eine Anfrage ohne Schlüssel auch nicht');
  ok(await call('PATCH', `/api/scheduled/${a.id}`, { sendAt: Date.now() }).then(() => false, (e) => /404/.test(e.message)), 'und niemand kann sie neu planen');

  console.log('\nBestätigen');
  same((await confirm(a.id, uuid())).status, 200, 'mit einem falschen Schlüssel geschieht nichts'); same(kept().length, 1, '  sie liegt noch da');
  same([(await confirm(a.id, key)).status, kept().length], [200, 0], 'mit dem richtigen ist sie sofort gelöscht');
  same([(await confirm(a.id, key)).status, (await recall(a.id, key)).body.code], [200, 'scheduled-gone'], 'noch einmal bestätigen schadet nicht, holen geht nicht mehr');
  same((await status(a.m)).state, 'cancelled', 'der Sendestatus bleibt');
  a = await plan('Zugleich'); key = uuid();
  const many = await Promise.all(Array.from({ length: 6 }, () => recall(a.id, key)));
  ok(many.every((x) => whole(x, 'Zugleich')), 'sechs gleiche Anfragen zugleich: sechsmal dieselbe');
  same((await Promise.all([confirm(a.id, key), confirm(a.id, key)])).map((x) => x.status), [200, 200], 'zwei Bestätigungen zugleich');
  a = await plan('Zwei Geräte');
  const two = await Promise.all([recall(a.id, uuid()), recall(a.id, uuid()), del(`/api/scheduled/${a.id}`)]);
  same(two.map((x) => x.status).sort(), [200, 404, 404], 'zwei Geräte und der Desktop zugleich: genau einer bekommt sie');
  for (const bad of ['', 'abc', '../../x', `${uuid()}&key=${uuid()}`]) same([(await recall(a.id, bad)).status, (await confirm(a.id, bad)).status], [400, 400], `ungültiger Schlüssel „${bad.slice(0, 12)}“`);

  console.log('\nOhne Schlüssel wie bisher');
  a = await plan('Desktop'); const before = kept().length;
  r = await del(`/api/scheduled/${a.id}`); r2 = await del(`/api/scheduled/${a.id}`);
  ok(whole(r, 'Desktop'), 'kommt mit Anhängen');
  same([r2.status, r2.body, kept().length], [404, { error: 'That scheduled message is no longer there' }, before], 'beim zweiten Mal 404, und nichts bleibt liegen');

  console.log('\nGenau wenn sie rausgeht');
  {
    const wrong = [], saw = { geholt: 0, verschickt: 0, unklar: 0 };
    for (let i = 0; i < 24; i++) {
      const subject = `Wettlauf ${i}`, kill = i % 3 === 2;
      a = await plan(subject, { sendAt: Date.now() + 300 }); key = uuid();
      await sleep(900 + i * 12); // die Warteschlange läuft frühestens nach einer Sekunde
      const asking = recall(a.id, key).catch(() => null);
      if (kill) { await sleep(Math.random() * 40); await t.kill(); await asking; await t.boot(); await t.login(); } else await asking; // Antwort verworfen
      r = await until(async () => { const x = await recall(a.id, key); return x.status !== 409 && x; });
      const got = whole(r, subject), { unclear } = r.body;
      await sleep(kill ? 1500 : 100);
      const s = await ends(a.m), n = count(subject);
      saw[unclear ? 'unklar' : got ? 'geholt' : 'verschickt']++;
      // Unklar darf nur sein, was beim Abbruch gerade beim Mailserver war, und das steht dabei.
      if (unclear ? !kill || !got : got ? n !== 0 || s.state !== 'cancelled' : n !== 1 || s.state !== 'sent') wrong.push([i, kill, got, n, s.state]);
    }
    ok(!wrong.length && saw.geholt && saw.verschickt, `24-mal: verschickt oder zurückgeholt, nie beides und nie nichts (${JSON.stringify(saw)})`, JSON.stringify(wrong));
  }
  {
    a = await plan('Gerade unterwegs', { sendAt: Date.now() }); t.fault = { at: 'content', how: 'hang' };
    await until(() => !t.fault); // der Inhalt ist beim Mailserver, die Bestätigung fehlt
    r = await recall(a.id, uuid());
    same([r.status, r.body.code, r.body.payload], [409, 'sending', undefined], 'während sie rausgeht: 409');
    await t.again();
    same((await ends(a.m)).state, 'unclear', 'danach weiß niemand, ob sie ankam');
    key = uuid(); r = await recall(a.id, key);
    ok(whole(r, 'Gerade unterwegs') && r.body.unclear, 'auch so eine lässt sich zurückholen, mit dem Hinweis');
    same(await recall(a.id, key), r, '  und wiederholbar');
    a = await plan('Gesendet', { sendAt: Date.now() }); await ends(a.m);
    r = await until(async () => { const x = await recall(a.id, uuid()); return x.status !== 409 && x; }); // die Kopie nach Gesendet dauert noch
    same([r.status, r.body.code], [404, 'scheduled-gone'], 'verschickt: nicht mehr zurückzuholen');
  }

  console.log('\nRechte');
  const eva = api(t.app.base);
  await eva('POST', '/api/signup', { username: 'eva', password: 'ein-passwort' });
  a = await plan('Nur für mich'); key = uuid();
  same([(await recall(a.id, key, eva.cookie())).status, (await recall(a.id, key, '')).status], [404, 401], 'ein fremder Benutzer und wer nicht angemeldet ist, holen nichts zurück');
  await recall(a.id, key);
  r = await recall(a.id, key, eva.cookie());
  same([r.status, r.body.payload], [404, undefined], 'auch mit dem richtigen Schlüssel nicht');
  await confirm(a.id, key, eva.cookie());
  ok(whole(await recall(a.id, key), 'Nur für mich'), 'und sie kann sie nicht wegbestätigen');

  console.log('\nAufräumen');
  for (const n of kept()) fs.rmSync(path.join(queue(), n));
  const fake = (age, size = 10) => { const n = `${uuid()}.${uuid()}.${Date.now() - age}.x.recalled`; fs.writeFileSync(path.join(queue(), n), '{}'); fs.truncateSync(path.join(queue(), n), size); return n; };
  const tooOld = fake(7 * DAY + 1000), fine = fake(7 * DAY - 60e3);
  a = await plan('Aufräumen 1'); key = uuid(); await recall(a.id, key);
  ok(await until(() => !kept().includes(tooOld)) && kept().includes(fine), 'nach sieben Tagen weg, vorher nicht');
  const young = fake(DAY / 2, 190e6), big = fake(2 * DAY, 90e6);
  a = await plan('Aufräumen 2'); key = uuid(); await recall(a.id, key);
  ok(await until(() => !kept().includes(big) && !kept().includes(fine)), 'über 200 MB gehen die ältesten');
  ok(kept().includes(young) && whole(await recall(a.id, key), 'Aufräumen 2'), 'aber nichts, was jünger als ein Tag ist');
  fs.rmSync(path.join(queue(), young));

  // Das Konto, über das sie gehen sollte, wird gelöscht.
  const other = await add('zweites', { type: 'imap', email: 'zwei@test.local', sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
    imap: { host: 'localhost', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: PASS } });
  const here = await plan('Erstes Konto'), there = await plan('Zweites Konto', { identityId: await me(other.id) });
  const [k1, k2] = [uuid(), uuid()];
  await recall(here.id, k1); await recall(there.id, k2);
  await call('DELETE', `/api/accounts/${other.id}`);
  ok(await until(() => !kept().some((n) => n.startsWith(there.id))), 'mit dem Mailkonto gelöscht');
  ok(whole(await recall(here.id, k1), 'Erstes Konto'), 'die des anderen Kontos bleiben');

  // Der Benutzer wird gelöscht: Sein Ordner kommt nach deleted-users, sie nicht.
  fs.mkdirSync(queue('eva'), { recursive: true });
  fs.writeFileSync(path.join(queue('eva'), `${uuid()}.${uuid()}.${Date.now()}.x.recalled`), '{}');
  fs.writeFileSync(path.join(queue('eva'), 'bleibt.txt'), '');
  await call('DELETE', `/api/admin/users/${(await call('GET', '/api/admin/users')).find((u) => u.username === 'eva').id}`);
  const moved = fs.readdirSync(path.join(dir, 'deleted-users')).find((n) => n.startsWith('eva'));
  same(fs.readdirSync(path.join(dir, 'deleted-users', moved, 'scheduled')), ['bleibt.txt'], 'mit dem Benutzer gelöscht');
});
