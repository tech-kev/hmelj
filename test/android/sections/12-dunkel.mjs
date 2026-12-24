export default {
  title: 'Dark Mode des Systems',
  start: 'list',
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    const theme = () => web.eval('document.documentElement.dataset.theme');
    await t.step('Umschalten im Betrieb: Oberfläche wird dunkel', async () => { D.night(true); await t.until('dunkel', async () => (await theme()) === 'dark', { timeout: 15000 }); await app.waitList(); });
    await t.step('Nachricht im Dunkeln', () => app.openMessage('Schneeschuhtouren'));
    await t.step('Offene Nachricht bleibt beim Umschalten offen', async () => { D.night(false); await t.until('hell', async () => (await theme()) === 'light', { timeout: 15000 }); await t.sleep(2500); t.assert(await web.visible(WEB.message), 'Nachricht weg, App steht wieder in der Liste'); });
    await app.toList();
    await t.step('Angefangener Entwurf übersteht das Umschalten', async () => {
      await web.tap(WEB.fabCompose); await web.waitVisible(WEB.compose); await web.tap(WEB.composeSubject); await D.waitIme(true); D.typeText('Nachttest'); await t.sleep(300);
      D.night(true); await t.until('dunkel', async () => (await theme()) === 'dark', { timeout: 15000 }); await t.sleep(3000);
      if (!await web.visible(WEB.compose)) {
        const saved = (await t.env.source('privat', 'Drafts')).some((m) => m.includes('Nachttest'));
        throw new Error(`Schreibfenster weg, Text ${saved ? 'liegt aber in den Entwürfen' : 'auch nicht in den Entwürfen: verloren'}`);
      }
      t.equal(await web.eval((s) => document.querySelector(s).value, [WEB.composeSubject]), 'Nachttest');
    });
    await t.step('Kaltstart im Dunkeln', async () => { app.stop(); D.shq(`am start -n ${app.pkg}/${t.S.MAIN_ACTIVITY}`); await t.sleep(500); await t.shot('kaltstart'); await app.waitList(); t.equal(await theme(), 'dark'); });
  },
};
