export default {
  title: 'Konto-Umschalter (SOF-205)',
  start: 'list',
  next: 'accountSwitcher',
  leavesState: true,
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB, NEW } = t.S;
    const only = async (yes, no) => { await web.waitVisible(WEB.row, yes); t.assert(!await web.visible(WEB.row, no), `„${no}“ ist noch zu sehen`); };
    await t.must('Blatt öffnen', async () => { await web.tap(NEW.switcher); await web.waitVisible(NEW.switcherRow, 'Arbeit'); });
    await t.step('„Arbeit“ zeigt nur dessen Mails', async () => { await web.tap(NEW.switcherRow, { text: 'Arbeit' }); await only('Agenda Jahresplanung', 'Stadtwerke'); });
    await t.step('Rundbild eines anderen Kontos wechselt direkt', async () => {
      const label = await web.eval((s) => document.querySelector(s).getAttribute('aria-label'), [NEW.switcherQuick]); await web.tap(NEW.switcherQuick); await t.sleep(1500);
      t.assert(!await web.visible(WEB.row, 'Agenda Jahresplanung'), 'Liste blieb stehen'); return label;
    });
    await t.step('Seitlich wischen wechselt das Konto', async () => {
      const name = () => web.text(`${NEW.switcher} .as-name`); const a = await name(); const p = await web.point(NEW.switcher); D.swipe(p.x + 120, p.y, p.x - 220, p.y, 250);
      await t.until('anderer Name', async () => (await name()) !== a, { timeout: 6000 }); return `${a} → ${await name()}`;
    });
    await t.step('Wahl übersteht einen Kaltstart', async () => {
      await web.tap(NEW.switcher); await web.tap(NEW.switcherRow, { text: 'Arbeit' }); await only('Agenda Jahresplanung', 'Stadtwerke');
      D.home(); await t.sleep(1500); app.stop(); app.start(); await app.waitList(); await only('Agenda Jahresplanung', 'Stadtwerke');
    });
    await t.step('„Alle Eingänge“', async () => { await web.tap(NEW.switcher); await web.tap(NEW.switcherRow, { text: 'Alle Eingänge' }); await web.waitVisible(WEB.row, 'Stadtwerke'); });
  },
};
