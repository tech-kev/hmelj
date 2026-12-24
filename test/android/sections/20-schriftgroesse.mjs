export default {
  title: 'Große Systemschrift (1,3-fach)',
  start: 'list',
  leavesState: true,
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    const wide = async () => { const s = await web.eval(() => [document.documentElement.scrollWidth, innerWidth]); t.assert(s[0] <= s[1], `Seite ${s[0]} px breit bei ${s[1]}`); };
    try {
      await t.step('Offene Nachricht übersteht das Umstellen', async () => {
        await app.openMessage('Rechnung für Dezember'); D.shq('settings put system font_scale 1.3'); await t.sleep(5000);
        t.assert(await web.visible(WEB.message), 'Nachricht weg, App hat neu geladen');
      });
      await t.step('Liste', async () => { await app.toList(); await wide(); });
      await t.step('Nachricht', async () => { await app.openMessage('Rechnung für Dezember'); await wide(); await web.point(WEB.reply); });
      await t.step('Schreibfenster', async () => { await app.toList(); await web.tap(WEB.fabCompose); await web.waitVisible(WEB.compose); await wide(); await web.point(WEB.composeSend); });
    } finally { D.shq('settings put system font_scale 1.0'); }
  },
};
