// Vorbereitet: Rückfrage vor dem Abmelden. NEXT.logoutConfirm / NEXT.logoutCancel eintragen.
export default {
  title: 'Rückfrage vor dem Abmelden',
  start: 'list',
  next: 'logoutConfirm',
  leavesState: true,
  async run(t) {
    const { device: D, web } = t;
    const { WEB, NEXT } = t.S;
    const ask = async () => { if (!await web.visible(WEB.logout)) await web.tap(WEB.navMore); await web.tap(WEB.logout); await web.waitVisible(NEXT.logoutConfirm); };
    await t.must('Abmelden fragt nach', ask);
    await t.step('Abbrechen: weiter angemeldet', async () => { await web.tap(NEXT.logoutCancel); await web.waitHidden(NEXT.logoutConfirm); t.equal(await web.eval(async () => (await fetch('/api/accounts')).status), 200); });
    await t.step('Zurück-Taste gilt als Abbrechen', async () => { await ask(); D.back(); await web.waitHidden(NEXT.logoutConfirm); t.equal(await web.eval(async () => (await fetch('/api/accounts')).status), 200); });
    await t.step('Bestätigen: abgemeldet', async () => { await ask(); await web.tap(NEXT.logoutConfirm); await web.waitVisible(WEB.loginUser); });
  },
};
