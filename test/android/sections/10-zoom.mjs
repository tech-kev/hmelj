export default {
  title: 'Pinch-Zoom in der Nachricht',
  start: 'list',
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    if (!t.info.root) t.skip('Pinch braucht root auf dem Emulator');
    const subject = `Zoom ${Date.now() % 100000}`;
    const cells = Array.from({ length: 14 }, (_, i) => `<tr><td>Zeile ${i + 1}</td><td style="width:420px">Eine breite Tabelle wie in vielen Rundmails</td><td>${i * 7},00 €</td></tr>`).join('');
    await app.deliverAndShow(env, { subject, text: 'Zoom', html: `<h2>Zoomtest</h2><table width="640" border="1" cellpadding="6">${cells}</table>` });
    await t.must('Breite Nachricht öffnen', () => app.openMessage(subject));
    // Gemessen wird die Höhe einer Textzeile, wie sie auf dem Schirm steht: gilt für
    // Zoom per transform ebenso wie für eine geänderte Schriftgröße.
    const line = () => web.eval(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('h2')); return r.getClientRects()[0].height; }, [], { frame: true });
    const normal = await line();
    const page = () => web.eval(() => ({ vv: visualViewport.scale, sw: document.documentElement.scrollWidth, iw: innerWidth }));
    const v = web.webView(); const x = v.x + v.w / 2, y = v.y + v.h * 0.6;
    await t.step('Aufziehen vergrößert den Inhalt', async () => {
      await D.pinch(x, y, 160, 720); await t.sleep(700); const f = await line() / normal;
      t.assert(f > 1.25, `Faktor ${f.toFixed(2)}`); return `Faktor ${f.toFixed(2)}`;
    });
    await t.step('Die Oberfläche selbst zoomt nicht mit', async () => { const p = await page(); t.assert(p.vv < 1.01 && p.sw <= p.iw, JSON.stringify(p)); });
    await t.step('Verschieben mit einem Finger im gezoomten Inhalt', async () => {
      const before = await web.eval(() => [document.body.getBoundingClientRect().left, document.querySelector('td').getBoundingClientRect().left].map(Math.round).join('|'), [], { frame: true });
      D.swipe(x + 250, y, x - 250, y, 300); await t.sleep(500);
      const after = await web.eval(() => [document.body.getBoundingClientRect().left, document.querySelector('td').getBoundingClientRect().left].map(Math.round).join('|'), [], { frame: true });
      t.assert(before !== after, `unverändert (${before})`);
    });
    await t.step('Zuziehen verkleinert wieder auf Normalgröße', async () => { await D.pinch(x, y, 760, 120); await D.pinch(x, y, 760, 120); await t.sleep(500); const f = await line() / normal; t.assert(f < 1.05, `Faktor ${f.toFixed(2)}`); return `Faktor ${f.toFixed(2)}`; });
    await t.step('Pinch auf der Liste ändert nichts', async () => { D.back(); await web.waitHidden(WEB.message); await D.pinch(x, y, 160, 720); const p = await page(); t.assert(p.vv < 1.01, `Seitenzoom ${p.vv}`); });
  },
};
