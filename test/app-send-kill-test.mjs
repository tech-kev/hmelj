// Senden mit sendKey: hmelj wird an jeder Stelle des Versands beendet, bei Mails aus einem
// Entwurf. Während der Annahme: app-send-accept-test.mjs, zu beliebigen Zeitpunkten rund um
// den Versand: app-send-anytime-test.mjs.
//
//   node --openssl-legacy-provider test/app-send-kill-test.mjs
import { ok, same, until, uuid, call, t, count, imap, mail, send, status, ends, run } from './app-send-kit.mjs';

await run(async () => {
  let m, s;
  console.log('Hmelj wird beendet');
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
