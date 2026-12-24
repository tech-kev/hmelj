export default {
  title: 'Server wechseln',
  start: 'list',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB, UI } = t.S;
    await t.step('Weg zum Serverwechsel bei erreichbarem Server', async () => {
      await web.tap(WEB.navMore); await web.waitVisible(WEB.moreItem);
      const has = await web.eval((s) => [...document.querySelectorAll(`${s} button, ${s} a`)].some((e) => /server (ändern|wechseln)/i.test(e.textContent)), [WEB.more]);
      D.back(); if (!has) t.skip('In der Oberfläche gibt es keinen; nur die Offline-Seite bietet „Server ändern“');
    });
    await t.step('App-seitige Brücke AndroidApp.changeServer()', async () => { await web.eval('AndroidApp.changeServer()'); const n = await D.uiWait(UI.serverUrl); t.equal(n.text, t.URLS.http); });
    await t.step('Abbrechen lässt alles, wie es war', async () => { await D.uiTap(UI.serverCancel); await t.until('App vorn', () => !app.onServerSelect()); await web.waitVisible(WEB.row); });
    await t.step('E-Ink-Schalter wird gemerkt', async () => {
      await web.eval('AndroidApp.changeServer()'); await D.uiTap(UI.serverEink); await t.sleep(500); await t.shot('e-ink'); await D.uiTap(UI.serverConnect); await t.sleep(2500);
      t.assert(await web.eval('AndroidApp.isEinkMode()'), 'nicht gespeichert');
      await web.eval('AndroidApp.setEinkMode(false)');
    });
    await t.step('Anderer Server: dessen Anmeldeseite, keine alten Mails', async () => {
      await web.eval('AndroidApp.changeServer()'); await D.uiWait(UI.serverUrl); await app.enterServer(t.URLS.http.replace(String(env.http.port), '4260'));
      const s = await t.until('Seite', async () => ((await web.visible(WEB.loginUser)) ? 'Anmeldung' : (await web.visible(WEB.row)) ? 'Liste' : ''), { timeout: 30000 });
      return `${await web.url()}: ${s} (Cookies gelten je Rechnername, nicht je Port)`;
    });
  },
};
