export default {
  title: 'Rückfrage vor dem Abmelden (SOF-207)',
  start: 'list',
  next: 'logoutConfirm',
  leavesState: true,
  async run(t) {
    const { device: D, web } = t;
    const { WEB, NEW } = t.S;
    const ask = async () => { if (!await web.visible(WEB.logout)) await web.tap(WEB.navMore); await web.tap(WEB.logout); await web.waitVisible(NEW.logoutConfirm); };
    const status = () => web.eval(async () => (await fetch('/api/accounts')).status);
    await t.must('Abmelden fragt nach', async () => { await ask(); return web.text(WEB.dialog); });
    await t.step('Abbrechen: weiter angemeldet', async () => { await web.tap(WEB.dialogCancel); await web.waitHidden(WEB.dialog); t.equal(await status(), 200); });
    await t.step('Zurück-Taste gilt als Abbrechen', async () => { await ask(); D.back(); await web.waitHidden(WEB.dialog); t.equal(await status(), 200); });
    await t.step('Bestätigen: abgemeldet', async () => { await ask(); await web.tap(NEW.logoutConfirm); await web.waitVisible(WEB.loginUser); });
  },
};
