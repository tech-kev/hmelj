// Senden mit sendKey: hmelj wird zu irgendeinem Zeitpunkt beendet, immer bei einer Mail aus
// einem Entwurf. Danach wiederholt die App, und die Mail ist genau einmal da oder in Klärung.
//
//   node --openssl-legacy-provider test/app-send-anytime-test.mjs
import crypto from 'node:crypto';
import { same, uuid, sleep, t, count, mail, send, status, ends, run } from './app-send-kit.mjs';

await run(async () => {
  const big = [{ filename: 'gross.bin', contentBase64: crypto.randomBytes(9e6).toString('base64') }];
  console.log('beendet zu irgendeinem Zeitpunkt');
  const wrong = [], saw = {};
  for (let i = 0; i < 32; i++) {
    const subject = `Irgendwann ${i}`, large = i >= 24;
    const m = mail(subject, { draftId: uuid(), ...(large ? { attachments: big } : {}) });
    const sending = send(m).catch(() => null);
    // Zuerst rund um die Annahme, dann rund um den Versand eine Sekunde später, zuletzt
    // wieder die Annahme, die mit einem großen Anhang länger dauert.
    await sleep(large ? Math.random() * 250 : i < 8 ? i * 3 : 1000 + (i - 8) * 8);
    await t.kill(); const answered = await sending; await t.again();
    const known = (await status(m)).state !== 'unknown';
    if (answered && !known) wrong.push([i, 'angenommen und vergessen']);
    const r = await send(m);
    const s = await ends(m);
    saw[s?.state] = (saw[s?.state] || 0) + 1;
    if (r.status !== 200 || !s || count(subject) > 1 || (s.state === 'sent' && count(subject) !== 1)) wrong.push([i, r, s, count(subject)]);
  }
  await sleep(1500);
  for (let i = 0; i < 32; i++) if (count(`Irgendwann ${i}`) > 1) wrong.push([i, 'doppelt']);
  same(wrong, [], `32-mal, immer aus einem Entwurf: nie doppelt, nie unbemerkt verloren (${JSON.stringify(saw)})`);
});
