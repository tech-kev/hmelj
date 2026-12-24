export default {
  title: 'Nachricht öffnen, lesen, weiterblättern',
  start: 'list',
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    const subject = `Lesen ${Date.now() % 100000}`;
    await app.deliverAndShow(env, { subject, text: 'Erste Zeile.\n\nGrüße aus München' });
    await t.must('Öffnen per Antippen', () => app.openMessage(subject));
    await t.step('Betreff und Text stimmen, Umlaute heil', async () => {
      t.assert((await web.text(WEB.messageTitle)).includes(subject), 'Betreff fehlt');
      const body = await web.eval('document.body.innerText', [], { frame: true });
      t.assert(body.includes('Grüße aus München'), body.slice(0, 80));
    });
    await t.step('Wird auf dem Server als gelesen markiert', () => t.until('\\Seen', async () => {
      const seen = await env.imap('privat', async (c) => { const l = await c.getMailboxLock('INBOX'); try { let f = null; for await (const m of c.fetch('1:*', { envelope: true, flags: true })) if (m.envelope.subject === subject) f = [...m.flags]; return f; } finally { l.release(); } });
      return seen?.includes('\\Seen');
    }, { timeout: 15000, every: 1000 }));
    await t.step('Wisch über den Kopf öffnet die nächste Nachricht', async () => {
      const p = await web.point(WEB.messageTitle); const { w } = D.screenSize();
      D.swipe(w * 0.8, p.y, w * 0.25, p.y, 300);
      await t.until('anderer Betreff', async () => { const s = await web.text(WEB.messageTitle); return s && !s.includes(subject); }, { timeout: 8000 });
      return web.text(WEB.messageTitle);
    });
    await t.step('Pfeil oben führt zur Liste', async () => { await web.tap(WEB.messageBack); await web.waitHidden(WEB.message); t.assert(await web.visible(WEB.row), 'keine Liste'); });
  },
};
