export default {
  title: 'Drehen: Liste, Nachricht, Entwurf',
  start: 'list',
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    const turn = async (r) => { D.rotate(r); await t.until('gedreht', () => web.eval((l) => (innerWidth > innerHeight) === l, [r % 2 === 1]), { timeout: 10000 }); await t.sleep(900); };
    const fits = async () => { const s = await web.eval(() => [document.documentElement.scrollWidth, innerWidth, innerHeight]); t.assert(s[0] <= s[1], `Seite ${s[0]} px breit bei ${s[1]}`); return `${s[1]}×${s[2]}`; };
    await web.eval(() => { window.__e2eMark = 2; });
    await t.step('Liste quer', async () => { await turn(1); await web.waitVisible(WEB.row); return fits(); });
    await t.step('Quer andersherum (Kamera-Aussparung, Leiste)', async () => { await turn(3); return fits(); });
    await t.step('Zurück ins Hochformat, ohne Neuladen', async () => { await turn(0); t.equal(await web.eval('window.__e2eMark'), 2, 'Seite neu geladen'); await web.waitVisible(WEB.bottomNav); });
    await t.step('Offene Nachricht bleibt offen', async () => { await app.openMessage('Rechnung für Dezember'); await turn(1); await fits(); t.assert(await web.visible(WEB.message), 'Nachricht weg'); });
    await t.step('… und auch wieder im Hochformat', async () => { await turn(0); t.assert(await web.visible(WEB.message), 'Nachricht weg'); });
    await t.step('Entwurf übersteht das Drehen mit offener Tastatur', async () => {
      await app.toList(); await web.tap(WEB.fabCompose); await web.waitVisible(WEB.compose); await web.tap(WEB.composeSubject); await D.waitIme(true); D.typeText('Drehtest'); await t.sleep(300);
      D.rotate(1); await t.sleep(2500); await t.shot('entwurf-quer');
      t.equal(await web.eval((s) => document.querySelector(s).value, [WEB.composeSubject]), 'Drehtest'); D.rotate(0); await t.sleep(1500);
      t.equal(await web.eval((s) => document.querySelector(s).value, [WEB.composeSubject]), 'Drehtest');
    });
  },
};
