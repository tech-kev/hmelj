// Tablet-Maße über `wm size`: breite Oberfläche in der App, mit Fingern und Zurück-Taste.
export default {
  title: 'Tablet (1280×800): Liste, Nachricht, Zurück',
  start: 'none',
  leavesState: true,
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    try {
      app.stop(); D.shq('wm size 1600x2560; wm density 320'); D.rotate(1); await t.sleep(3000);
      await t.must('Liste', async () => { await app.toLogin(); D.rotate(1); await t.until('Querformat', () => web.eval('innerWidth > 900'), { timeout: 15000 }); await app.quickLogin(); const s = await web.eval(() => [innerWidth, innerHeight, document.documentElement.scrollWidth]); t.assert(s[0] > 900, `nur ${s[0]} breit`); t.assert(s[2] <= s[0], 'zu breit'); return `${s[0]}×${s[1]}`; });
      await t.must('Nachricht öffnen', () => app.openMessage('Rechnung für Dezember'));
      if (t.S.NEXT.singlePane) await t.step('Nachricht steht im selben Fenster statt neben der Liste', async () => t.assert(!await web.visible(WEB.row), 'Liste ist daneben noch sichtbar'));
      await t.step('Zurück schließt die Nachricht', async () => { D.back(); await web.waitHidden(WEB.message); t.assert(app.isFront(), 'App verlassen'); t.assert(await web.visible(WEB.row), 'keine Liste'); });
      await t.step('Hochformat', async () => { D.rotate(0); await t.sleep(2500); const s = await web.eval(() => [innerWidth, document.documentElement.scrollWidth]); t.assert(s[1] <= s[0], `Seite ${s[1]} px breit bei ${s[0]}`); await web.waitVisible(WEB.row); return `${s[0]} breit`; });
    } finally { app.stop(); D.shq('wm size reset; wm density reset'); D.rotate(0); await t.sleep(2500); }
  },
};
