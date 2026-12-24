export default {
  title: 'Zurück-Taste: eine Ebene je Druck, am Ende Hintergrund',
  start: 'list',
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    await t.step('Nachricht → Liste', async () => { await app.openMessage('Rechnung für Dezember'); D.back(); await web.waitHidden(WEB.message); t.assert(app.isFront(), 'App verlassen'); });
    await app.toList();
    await t.step('Ordner-Schubfach → Liste', async () => {
      await web.tap(WEB.navFolders); await web.waitVisible(WEB.sheetHead); D.back();
      await t.until('Schubfach zu', () => web.eval(() => document.querySelector('#nav-folders').getAttribute('aria-expanded') === 'false')); t.assert(app.isFront(), 'App verlassen');
    });
    await app.toList();
    await t.step('Einstellungen → Mehr → Liste', async () => {
      await web.tap(WEB.navMore); await web.waitVisible(WEB.moreItem); await web.tap(WEB.moreItem, { index: 1 }); await web.waitVisible(WEB.settingsBack);
      let n = 0; while (n < 5 && await web.visible(WEB.more)) { D.back(); n++; await t.sleep(500); if (n === 1) await t.shot('nach einmal zurueck'); }
      await web.waitHidden(WEB.more); t.assert(app.isFront(), 'App verlassen');
      return `${n}× Zurück von der Seite bis zur Liste`;
    });
    await app.toList();
    await t.step('Entwurf mit Text → Nachfrage, Zurück bricht sie ab', async () => {
      await web.tap(WEB.fabCompose); await web.waitVisible(WEB.compose);
      await web.tap(WEB.composeSubject); await D.waitIme(true); D.typeText('Entwurf'); await t.sleep(300);
      D.back(); await D.waitIme(false); await t.sleep(400);
      t.assert(await web.visible(WEB.compose), 'Schreibfenster ging schon mit der Tastatur zu');
      D.back(); await web.waitVisible(WEB.dialog); await t.shot('nachfrage');
      D.back(); await web.waitHidden(WEB.dialog); t.assert(await web.visible(WEB.compose), 'Schreibfenster weg');
      D.back(); await web.waitVisible(WEB.dialog); await web.tap(WEB.dialogDanger); await web.waitHidden(WEB.compose);
    });
    await app.toList();
    await t.step('Ganz unten: App geht in den Hintergrund, Zustand bleibt', async () => {
      await web.eval(() => { window.__e2eMark = 1; });
      const pid = D.pidOf(app.pkg);
      D.back(); await t.until('Startbildschirm', () => !app.isFront(), { timeout: 5000 });
      app.start(); await web.waitVisible(WEB.row);
      t.equal(D.pidOf(app.pkg), pid, 'Prozess'); t.equal(await web.eval('window.__e2eMark'), 1, 'Seite neu geladen');
    });
  },
};
