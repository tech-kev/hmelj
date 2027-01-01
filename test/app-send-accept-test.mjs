// Senden mit sendKey: hmelj wird während der Annahme beendet, immer bei Mails aus einem
// Entwurf. Was nicht angenommen war, darf danach nicht als verschickt gelten.
//
//   node --openssl-legacy-provider test/app-send-accept-test.mjs
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
import { anyMoment, ok, same, uuid, dir, call, t, undoFor, mail, send, status, ends, run } from './app-send-kit.mjs';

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

  console.log('\nbeendet zu irgendeinem Zeitpunkt rund um die Annahme');
  await anyMoment('kleine Mail', Array.from({ length: 8 }, (_, i) => i * 3));
  await anyMoment('mit großem Anhang', Array.from({ length: 8 }, () => Math.random() * 250), { attachments: big });
});
