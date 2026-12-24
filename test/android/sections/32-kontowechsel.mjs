// Vorbereitet: Konto-Umschalter. NEXT.accountSwitcher und NEXT.accountSwitcherItem eintragen.
export default {
  title: 'Konto-Umschalter',
  start: 'list',
  next: 'accountSwitcher',
  async run(t) {
    const { device: D, web } = t;
    const { WEB, NEXT } = t.S;
    await t.must('Öffnen', async () => { await web.tap(NEXT.accountSwitcher); await web.waitVisible(NEXT.accountSwitcherItem); });
    await t.step('„Arbeit“ zeigt nur dessen Mails', async () => {
      await web.tap(NEXT.accountSwitcherItem, { text: 'Arbeit' }); await web.waitVisible(WEB.row, 'Agenda Jahresplanung');
      t.assert(!(await web.visible(WEB.row, 'Stadtwerke')), 'Mails eines anderen Kontos sichtbar');
    });
    await t.step('Zurück führt zu allen Eingängen', async () => { D.back(); await web.waitVisible(WEB.row, 'Stadtwerke'); });
  },
};
