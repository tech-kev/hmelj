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
        const v = D.lastView(); const where = `${v.data} → ${D.topActivity()}`;
        t.assert(t.cdp.inBrowser() && v.data.includes(host), where);
        return where;
      });
      await t.step('Zurück: Nachricht ist noch offen', async () => {
        for (let i = 0; i < 3 && !app.isFront(); i++) { D.back(); await t.sleep(900); }
        if (!app.isFront()) app.start();
        t.assert(await web.visible(WEB.message), 'Nachricht nicht mehr offen');
      });
    }
    const mail = async () => web.tap('a', { text: 'Mail schreiben', frame: true });
    await t.step('mailto öffnet das eigene Schreibfenster', async () => {
      await mail(); await t.sleep(2500);
      t.assert(app.isFront(), `geöffnet wurde ${D.topActivity()} statt des eigenen Schreibfensters`);
      await web.waitVisible(WEB.compose, null, { timeout: 4000 });
      const s = await web.eval((W) => [document.querySelector(W.composeTo).value, document.querySelector(W.composeSubject).value], [WEB]);
      t.assert(s[0].includes('post@example.org') && s[1] === 'Frage', s.join(' | '));
    });
    const gmail = 'com.google.android.gm';
    if (D.shq(`pm list packages -e ${gmail}`).includes(gmail)) {
      await t.step('mailto ohne andere Mail-App auf dem Gerät: kein Absturz', async () => {
        D.shq(`pm disable-user --user 0 ${gmail}`);
        try {
          if (!app.isFront()) app.start();
          await app.toList(); await app.openMessage(subject); const pid = D.pidOf(app.pkg);
          await mail(); await t.sleep(2500);
          t.equal(D.pidOf(app.pkg), pid, 'App abgestürzt, Prozess'); t.assert(app.isFront(), `vorn ist ${D.topActivity()}`);
        } finally { D.shq(`pm enable ${gmail}`); }
      });
    }
  },
};
