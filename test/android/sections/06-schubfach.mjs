export default {
  title: 'Ordner-Schubfach: Ordner wählen, zuziehen',
  start: 'list',
  async run(t) {
    const { device: D, web } = t;
    const { WEB } = t.S;
    const closed = () => t.until('Schubfach zu', () => web.eval(() => document.querySelector('#nav-folders').getAttribute('aria-expanded') === 'false'));
    await t.must('Öffnen über die untere Leiste', async () => { await web.tap(WEB.navFolders); await web.waitVisible(WEB.sheetHead); await web.waitVisible(WEB.folderButton, 'Reisen'); });
    await t.step('Ordner „Reisen“ antippen: Liste wechselt', async () => {
      await web.tap(WEB.folderButton, { text: 'Reisen' }); await closed();
      await web.waitVisible(WEB.row, 'Ideen für den Sommerurlaub'); return web.text(WEB.listTitle);
    });
    await t.step('Nach unten ziehen schließt es', async () => {
      await web.tap(WEB.navFolders); await web.waitVisible(WEB.sheetHead); await t.sleep(300);
      const p = await web.point(WEB.sheetHead, { cover: false }); const { h } = D.screenSize();
      D.swipe(p.x, p.y, p.x, Math.min(h - 50, p.y + h * 0.45), 300); await closed();
    });
    await t.step('Tippen daneben schließt es', async () => {
      await web.tap(WEB.navFolders); await web.waitVisible(WEB.sheetHead); await t.sleep(300);
      const v = web.webView(); D.tap(v.x + v.w / 2, v.y + 30); await closed();
    });
    await t.step('Zurück zu „Alle Eingänge“', async () => {
      await web.tap(WEB.navFolders); await web.tap(WEB.folderButton, { text: 'Alle Eingänge' }); await closed(); await web.waitVisible(WEB.row, 'Dr. Petra Lang');
    });
  },
};
