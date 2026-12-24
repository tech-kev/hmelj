export default {
  title: 'Offline: Balken, Cache-Start, Offline-Seite, Wiederkehr',
  start: 'list',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    await t.step('Server weg im Betrieb: Balken erscheint', async () => {
      await env.http.down(); await web.tap(WEB.row, { text: 'Kassenprüfung', settle: 100 }).catch(() => {});
      await web.waitVisible(WEB.offlineBanner, null, { timeout: 40000 }); return web.text(WEB.offlineBanner);
    });
    await t.step('Server wieder da: Balken geht von selbst weg', async () => { await env.http.up(); const t0 = Date.now(); await web.waitHidden(WEB.offlineBanner, { timeout: 90000 }); return `nach ${Math.round((Date.now() - t0) / 1000)} s`; });
    await t.step('… und die offline angetippte Mail öffnet sich von selbst', () => web.waitVisible(WEB.messageTitle, 'Kassenprüfung', { timeout: 20000 }));
    await app.toList();
    await t.step('Flugmodus: Balken erscheint', async () => { await D.network(false); await web.waitVisible(WEB.offlineBanner, null, { timeout: 30000 }); });
    await t.step('Kaltstart ohne Netz: App kommt aus dem Cache', async () => {
      app.stop(); await t.sleep(500); app.start();
      const what = await t.until('Liste oder Offline-Seite', async () => ((await web.visible(WEB.row)) ? 'Liste' : (await web.visible(WEB.offlineRetry)) ? 'Offline-Seite' : ''), { timeout: 30000 });
      t.equal(what, 'Liste', 'Anzeige');
    });
    const german = async () => { await web.waitVisible(WEB.navMore, null, { timeout: 20000 }); const s = await web.text(WEB.navMore); t.assert(/Mehr/.test(s), `untere Leiste sagt „${s.trim()}“`); };
    await t.step('… und bleibt dabei deutsch', german);
    await t.step('Netz zurück: App ist wieder verbunden', async () => { await D.network(true); await web.waitVisible(WEB.row, null, { timeout: 30000 }); await web.waitHidden(WEB.offlineBanner, { timeout: 60000 }); });
    await t.step('… danach wieder deutsch', german);
    // Ohne Cache: frische Installation, Server schon eingetragen.
    await t.must('Erster Start ohne Netz: Offline-Seite', async () => { await D.network(false); app.reset(); app.presetServer(); app.start(); await web.waitVisible(WEB.offlineRetry, null, { timeout: 30000 }); return web.text(WEB.offlineTitle); });
    await t.step('Netz zurück: lädt von selbst', async () => { await D.network(true); const t0 = Date.now(); await web.waitVisible(WEB.loginUser, null, { timeout: 40000 }); return `nach ${Math.round((Date.now() - t0) / 1000)} s`; });
    await t.step('Server weg, „Erneut versuchen“ nach Rückkehr', async () => {
      await env.http.down(); app.reset(); app.presetServer(); app.start(); await web.waitVisible(WEB.offlineRetry, null, { timeout: 30000 });
      await web.tap(WEB.offlineRetry); await t.sleep(2500); t.assert(await web.visible(WEB.offlineRetry), 'Offline-Seite weg, obwohl der Server fehlt');
      await env.http.up(); await web.tap(WEB.offlineRetry); await web.waitVisible(WEB.loginUser, null, { timeout: 20000 });
    });
  },
};
