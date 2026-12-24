export default {
  title: 'Textgröße in Mails: Bedienleiste (SOF-208)',
  start: 'list',
  next: 'textZoom',
  leavesState: true,
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB, NEW } = t.S;
    const height = () => web.eval(() => { const r = document.createRange(); r.selectNodeContents(document.body); return r.getClientRects()[0].height; }, [], { frame: true });
    await app.openMessage('Rechnung für Dezember');
    const normal = await height(); const factor = async () => +(await height() / normal).toFixed(2);
    await t.must('Menü der Nachricht → „Textgröße“ zeigt die Leiste', async () => { await web.tap(NEW.messageMenu); await web.tap(NEW.menuItem, { text: 'Textgröße' }); await web.waitVisible(NEW.zoomBar); });
    await t.step('Größer', async () => { await web.tap(NEW.zoomIn); await web.tap(NEW.zoomIn); const f = await factor(); t.assert(f > 1.05, `Faktor ${f}`); return `Faktor ${f}`; });
    await t.step('Gilt auch in der nächsten Mail und nach einem Kaltstart', async () => {
      D.home(); await t.sleep(1500); app.stop(); app.start(); await app.waitList(); await app.openMessage('Rechnung für Dezember'); const f = await factor(); t.assert(f > 1.05, `Faktor ${f}`); return `Faktor ${f}`;
    });
    await t.step('Zurück auf 100 %', async () => { await web.tap(NEW.messageMenu); await web.tap(NEW.menuItem, { text: 'Textgröße' }); await web.tap(NEW.zoomReset); const f = await factor(); t.assert(Math.abs(f - 1) < 0.03, `Faktor ${f}`); });
    void WEB;
  },
};
