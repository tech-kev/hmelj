export default {
  title: 'Links in Nachrichten: Browser und mailto',
  start: 'list',
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    const subject = `Links ${Date.now() % 100000}`;
    await app.deliverAndShow(env, { subject, text: 'Links', html: '<p style="font-size:20px"><a href="https://example.org/seite">Sichere Seite</a></p><p style="font-size:20px"><a href="http://example.net/">Alte Seite</a></p><p style="font-size:20px"><a href="mailto:post@example.org?subject=Frage">Mail schreiben</a></p>' });
    await t.must('Nachricht öffnen', () => app.openMessage(subject));
    for (const [text, host] of [['Sichere Seite', 'example.org'], ['Alte Seite', 'example.net']]) {
      await t.step(`„${text}“ öffnet den Browser`, async () => {
        await web.tap('a', { text, frame: true });
        await t.until('andere App vorn', () => !app.isFront(), { timeout: 8000 });
        await t.sleep(1500);
        const where = `${D.topActivity()} ${D.topIntent().match(/dat=\S+/)?.[0] || ''}`;
        t.assert(t.cdp.inBrowser() || where.includes(host), where);
        return where;
      });
      await t.step('Zurück: Nachricht ist noch offen', async () => {
        for (let i = 0; i < 3 && !app.isFront(); i++) { D.back(); await t.sleep(900); }
        if (!app.isFront()) app.start();
        t.assert(await web.visible(WEB.message), 'Nachricht nicht mehr offen');
      });
    }
    await t.step('mailto öffnet das eigene Schreibfenster', async () => {
      await web.tap('a', { text: 'Mail schreiben', frame: true }); await web.waitVisible(WEB.compose, null, { timeout: 6000 });
      const s = await web.eval((W) => [document.querySelector(W.composeTo).value, document.querySelector(W.composeSubject).value], [WEB]);
      t.assert(s[0].includes('post@example.org') && s[1] === 'Frage', s.join(' | '));
    });
  },
};
