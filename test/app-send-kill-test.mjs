// Senden mit sendKey: hmelj wird während der Annahme und an jeder Stelle des Versands beendet, auch
// bei Mails aus einem Entwurf. Zu zufälligen Zeitpunkten: app-send-anytime-test.mjs.
//
//   node --openssl-legacy-provider test/app-send-kill-test.mjs
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { ok, same, until, uuid, sleep, dir, call, t, count, imap, undoFor, mail, send, status, ends, run } from './app-send-kit.mjs';

await run(async () => {
  let m = mail('Vorweg'), r, s;
  await send(m); await ends(m); // legt die Ordner an
  console.log('Hmelj stirbt während der Annahme einer Mail aus einem Entwurf');
  const queueDir = () => path.join(dir, 'users', fs.readdirSync(path.join(dir, 'users')).find((x) => fs.existsSync(path.join(dir, 'users', x, 'sends'))), 'scheduled');
  const big = [{ filename: 'gross.bin', contentBase64: crypto.randomBytes(9e6).toString('base64') }];
  /** Beendet hmelj, während es die Datei der Warteschlange schreibt. */
  const dieWriting = async (m) => {
    const files = queueDir();
    const before = new Set(fs.readdirSync(files)); // auch Reste früherer Abbrüche
    let over = false;
    const sending = send(m).catch(() => null).then((x) => { over = true; return x; });
    while (!over) {
      const now = fs.readdirSync(files).filter((f) => !before.has(f));
      if (now.some((f) => f.endsWith('.tmp'))) { t.app.child.kill('SIGKILL'); break; }
      if (now.some((f) => f.endsWith('.json'))) break;
      await new Promise((r) => setImmediate(r));
    }
    await t.again();
    return sending;
  };
  for (const [what, more, seconds] of [['mit Schlüssel', {}, 0], ['mit Schlüssel und Rücknahmefrist', {}, 30], ['geplant', { sendAt: Date.now() + 86400e3 }, 0], ['ohne Schlüssel, mit Rücknahmefrist', { sendKey: undefined }, 30]]) {
    await undoFor(seconds);
    const draftId = uuid(), subject = `Halb angenommen ${what}`;
    let hit = false;
    for (let i = 0; i < 8 && !hit; i++) {
      m = mail(subject, { draftId, attachments: big, ...more });
      await dieWriting(m);
      hit = !fs.readdirSync(queueDir()).some((f) => f.endsWith('.json'));
      if (!hit) for (const x of fs.readdirSync(queueDir())) if (x.endsWith('.json')) await call('DELETE', `/api/scheduled/${x.slice(0, -5)}`);
    }
    ok(hit && (!m.sendKey || (await status(m)).state === 'unknown'), `${what}: nicht angenommen`);
    // Dieselbe noch einmal, oder derselbe Entwurf aus einem anderen Fenster.
    r = await send({ ...m, attachments: [] });
    same([r.status, r.draftFate], [200, undefined], '  die Wiederholung wird angenommen');
    await call('DELETE', `/api/scheduled/${(r.send || r.undo || r.scheduled).id}`);
    if (what !== 'mit Schlüssel') continue;
    for (let i = 0; i < 8 && (i === 0 || !hit); i++) { m = mail(`${subject} 2`, { draftId: uuid(), attachments: big }); await dieWriting(m); hit = (await status(m)).state === 'unknown'; }
    r = await send({ ...m, sendKey: uuid(), attachments: [] });
    same([r.status, r.draftFate], [200, undefined], '  auch derselbe Entwurf mit einem anderen Schlüssel');
  }
  await undoFor(0);

  console.log('\nHmelj wird beendet');
  for (const [where, what, may] of [
    ['auth', 'bei der Anmeldung am Mailserver', ['sent']],
    ['rcpt', 'nach dem Empfänger', ['sent']],
    ['data', 'als der Inhalt beginnt', ['sent', 'unclear']],
    ['content', 'als der Inhalt da, aber noch nicht bestätigt ist', ['unclear']],
    ['accepted', 'im Moment der Bestätigung', ['sent', 'unclear']],
  ]) {
    const subject = `Tod ${where}`;
    m = mail(subject, { draftId: uuid() });
    t.fault = { at: where, how: 'kill' };
    await send(m).catch(() => null);
    ok(await until(() => !t.fault), `${what}`);
    await t.again();
    s = await ends(m);
    const n = where === 'accepted' ? 1 : s.state === 'sent' ? 1 : 0;
    ok(may.includes(s.state) && count(subject) === n && (await send(m)).already, `  ${s.state}, ${n} Mal angekommen`, JSON.stringify([s, count(subject)]));
    if (s.state === 'unclear') {
      ok((await call('GET', '/api/scheduled')).some((x) => x.id === s.id && x.state === 'unresolved'), '  auch die Weboberfläche fragt nach');
      if (n) { await call('DELETE', `/api/scheduled/${s.id}`); same((await status(m)).state, 'cancelled', '  verworfen'); }
      else {
        await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
        same([(await ends(m)).state, count(subject)], ['sent', 1], '  auf Wunsch noch einmal: jetzt ist sie da');
      }
    }
  }
  {
    // Angenommen und vermerkt, aber alles danach steht noch aus.
    m = mail('Tod danach', { followUpDays: 3 });
    const append = imap.server.getCommandHandler('APPEND');
    let hit = false;
    imap.server.setCommandHandler('APPEND', async (conn) => { hit = true; await t.kill(); conn.socket?.destroy(); });
    await send(m);
    await until(() => hit);
    imap.server.setCommandHandler('APPEND', append);
    await t.again();
    same([(await ends(m)).state, count('Tod danach')], ['sent', 1], 'als die Kopie nach Gesendet soll: verschickt, und nicht noch einmal');
    ok(await until(async () => (await call('GET', '/api/follow-ups')).some?.((x) => x.subject === 'Tod danach') || JSON.stringify(await call('GET', '/api/follow-ups')).includes('Tod danach'), 5000), 'die Erinnerung an die Antwort gibt es trotzdem');
  }
});
