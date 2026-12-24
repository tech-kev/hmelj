export default {
  title: 'Serverauswahl: falsche Adresse, http/https, Erfolg',
  start: 'fresh',
  async run(t) {
    const { app, device: D, web } = t;
    const { UI, WEB } = t.S;
    app.start();
    await t.must('Serverauswahl beim ersten Start', () => D.uiWait(UI.serverUrl, { timeout: 25000 }));
    await t.step('Zurück-Taste schließt sie nicht', async () => {
      D.back(); await t.sleep(500); D.back(); await t.sleep(700);
      t.assert(app.onServerSelect(), `vorn ist ${D.topActivity()}`);
    });
    for (const wrong of ['foo', 'ftp://10.0.2.2', 'http://']) {
      await t.step(`Ungültig: ${wrong}`, async () => {
        await app.enterServer(wrong);
        const n = await D.uiWait(UI.serverError, { timeout: 4000 });
        return n.text;
      });
    }
    await t.step('Fehlertext verschwindet beim Weitertippen', async () => {
      await D.uiTap(UI.serverUrl); D.typeText('x'); await t.sleep(400);
      t.assert(!D.uiFind(UI.serverError), 'Fehlertext steht noch da');
    });
    await t.step('Adresse ohne http:// führt zum Fehlertext oder wird ergänzt', async () => {
      await app.enterServer(t.URLS.dead.replace('http://', ''));
      await t.sleep(1500);
      return D.uiFind(UI.serverError)?.text || `angenommen, vorn: ${D.topActivity()}`;
    });
    if (!app.onServerSelect()) { app.reset(); app.start(); }
    await t.must('Nicht erreichbarer Server: Offline-Seite', async () => {
      await app.enterServer(t.URLS.dead);
      await web.waitVisible(WEB.offlineRetry, null, { timeout: 25000 });
      t.equal(await web.text(WEB.offlineServer), t.URLS.dead, 'Adresse auf der Offline-Seite');
      await t.sleep(2000); // bis sie auch gezeichnet ist
      return web.text(WEB.offlineTitle);
    });
    await t.must('„Server ändern“ führt zurück, Adresse vorausgefüllt', async () => {
      await web.tap(WEB.offlineChange);
      const n = await D.uiWait(UI.serverUrl);
      t.equal(n.text, t.URLS.dead);
      t.assert(D.uiFind(UI.serverCancel), 'Abbrechen fehlt');
    });
    await t.step('https auf einem http-Port: Offline-Seite', async () => {
      await app.enterServer(t.URLS.http.replace('http:', 'https:'));
      await web.waitVisible(WEB.offlineRetry, null, { timeout: 25000 });
      await t.sleep(2000); await web.tap(WEB.offlineChange); await D.uiWait(UI.serverUrl);
    });
    // Selbst signiertes Zertifikat: Die App muss etwas zeigen, womit man weiterkommt.
    await t.step('https mit unbekanntem Zertifikat: verständliche Seite statt leerer', async () => {
      app.reset(); app.start();
      await app.enterServer(t.URLS.https);
      await t.sleep(6000);
      const s = await web.eval(() => ({ href: location.href, text: document.body?.innerText.trim().replace(/\s+/g, ' ').slice(0, 80) || '' }));
      t.assert(s.text, `leere Seite (${s.href}), kein Hinweis und kein Weg zurück zur Serverauswahl`);
      return s.text;
    });
    await t.step('… und nach einem Neustart der App', async () => {
      app.stop(); app.start(); await t.sleep(6000);
      if (app.onServerSelect()) return 'Serverauswahl';
      const s = await web.eval(() => ({ href: location.href, text: document.body?.innerText.trim() || '' }));
      t.assert(s.text, `wieder leere Seite (${s.href}); nur „App-Daten löschen“ hilft`);
    });
    if (!app.onServerSelect()) { app.reset(); app.start(); }
    await t.must('Erfolg über http: Anmeldeseite', async () => {
      await app.enterServer(t.URLS.http);
      await web.waitVisible(WEB.loginUser, null, { timeout: 25000 });
      return web.url();
    });
    await t.step('Neustart fragt nicht erneut nach dem Server', async () => {
      app.stop(); app.start();
      await web.waitVisible(WEB.loginUser, null, { timeout: 25000 });
      t.assert(!app.onServerSelect(), 'Serverauswahl kam wieder');
    });
  },
};
