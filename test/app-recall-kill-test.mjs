// Eine geplante oder gerade gesendete Mail mit einem Schlüssel der App zurückholen, und hmelj
// endet dabei vor jeder einzelnen Änderung auf der Platte: Danach ist sie entweder noch
// geplant oder zurückholbar, nie beides und nie keins von beiden.
//
//   node --openssl-legacy-provider test/app-recall-kill-test.mjs
import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
import { ok, uuid, dir, call, t, count, undoFor, mail, send, status, run } from './app-send-kit.mjs';
import { DAY, files, queue, kept, del, recall, confirm, plan, whole } from './app-recall-kit.mjs';

const stopAt = path.join(dir, 'stop-at');
process.env.HMELJ_STOP_AT = stopAt;
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --import=${pathToFileURL(path.join(import.meta.dirname, 'stop-at-file-op.mjs'))}`;

await run(async () => {
  await t.again(); // jetzt mit dem Haltepunkt
  let a, r, key;
  console.log('Hmelj endet vor jedem einzelnen Schritt');
  for (const [what, prepare] of [
    ['geplant', (s) => plan(s, { draftId: uuid() })],
    ['in der Rückruf-Frist', async (s) => { await undoFor(60); const m = mail(s, { attachments: files, draftId: uuid() }); const x = await send(m); await undoFor(0); return { m, id: x.undo.id }; }],
    ['am Desktop geplant, ohne sendKey', (s) => plan(s, { sendKey: undefined })],
  ]) {
    let stops = 0; const wrong = [];
    for (let n = 1; n < 40; n++) {
      const subject = `Schritt ${what} ${n}`;
      a = await prepare(subject); key = uuid();
      fs.writeFileSync(stopAt, `${n} ${key}`);
      r = await recall(a.id, key).catch(() => null);
      fs.rmSync(stopAt);
      if (r) { if (!whole(r, subject)) wrong.push([n, r.status]); break; }
      stops++;
      const planned = fs.existsSync(path.join(queue(), `${a.id}.json`)), held = kept().some((x) => x.startsWith(a.id));
      await t.boot(); await t.login();
      if (planned === held) wrong.push([n, planned ? 'beides' : 'keins von beiden']);
      const state = a.m.sendKey && (await status(a.m)).state;
      if (state && state !== (planned ? 'accepted' : 'cancelled')) wrong.push([n, state]);
      if (!whole(await recall(a.id, key), subject)) wrong.push([n, 'nicht zurückholbar']);
      if (a.m.sendKey && (await status(a.m)).state !== 'cancelled') wrong.push([n, 'danach nicht zurückgenommen']);
      if (a.m.draftId) { const again = await send({ ...a.m, sendKey: uuid(), sendAt: Date.now() + DAY }); if (again.status !== 200) wrong.push([n, 'Entwurf gesperrt']); else await del(`/api/scheduled/${again.scheduled.id}`); }
      if (count(subject)) wrong.push([n, 'verschickt']);
    }
    ok(stops >= 5 && !wrong.length, `${what}: ${stops} Stellen, immer entweder geplant oder zurückholbar`, JSON.stringify(wrong));
  }
  {
    let stops = 0; const wrong = [];
    for (let n = 1; n < 20; n++) {
      key = uuid(); a = await plan(`Bestätigt ${n}`); await recall(a.id, key);
      fs.writeFileSync(stopAt, `${n} ${key}`);
      r = await confirm(a.id, key).catch(() => null);
      fs.rmSync(stopAt);
      if (r) break;
      stops++;
      await t.boot(); await t.login();
      if ((await confirm(a.id, key)).status !== 200 || kept().some((x) => x.startsWith(a.id)) || (await status(a.m)).state !== 'cancelled') wrong.push(n);
    }
    ok(stops >= 2 && !wrong.length, `beim Bestätigen: ${stops} Stellen, die Wiederholung räumt auf`, JSON.stringify(wrong));
  }
});
