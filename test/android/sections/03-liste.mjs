export default {
  title: 'Liste: Aufbau, Rollen, Auswahl, Wischen',
  start: 'list',
  async run(t) {
    const { device: D, web, env } = t;
    const { WEB } = t.S;
    await t.step('Zeilen, Titel und untere Leiste', async () => {
      const s = await web.eval((W) => ({ rows: document.querySelectorAll(W.row).length, title: document.querySelector(W.listTitle).innerText, nav: !!document.querySelector(W.bottomNav)?.offsetHeight }), [WEB]);
      t.assert(s.rows >= 10, `nur ${s.rows} Zeilen`); t.assert(s.nav, 'untere Leiste fehlt');
      return `${s.title}, ${s.rows} Zeilen`;
    });
    await t.step('Kein seitliches Überlaufen', async () => {
      const s = await web.eval(() => [document.documentElement.scrollWidth, innerWidth]);
      t.assert(s[0] <= s[1], `Seite ${s[0]} px breit bei ${s[1]} px Fenster`);
    });
    await t.step('WebView meidet Systemleisten', () => {
      const v = web.webView(); const { w, h } = D.screenSize();
      t.assert(v.x === 0 && v.w === w, `Breite ${v.w}/${w}`); t.assert(v.y + v.h <= h, 'unten zu lang');
      return `oben ${v.y}, unten ${h - v.y - v.h} frei`;
    });
    await t.step('Rollen mit dem Finger', async () => {
      const { w, h } = D.screenSize();
      D.swipe(w / 2, h * 0.75, w / 2, h * 0.3, 300); await t.sleep(900);
      const top = await web.eval((s) => document.querySelector(s).scrollTop, [WEB.list]);
      t.assert(top > 100, `scrollTop ${top}`); return `scrollTop ${Math.round(top)}`;
    });
    await web.eval((s) => { document.querySelector(s).scrollTop = 0; }, [WEB.list]);
    await t.step('Auswahl über das Rundbild, Zurück beendet sie', async () => {
      await web.tap(`${WEB.row} ${WEB.rowAvatar}`);
      await web.waitVisible('#select-toolbar'); await t.shot('auswahl');
      D.back(); await web.waitHidden('#select-toolbar');
    });
    await t.step('Wisch nach links schaltet gelesen/ungelesen', async () => {
      const subject = `Wischen ${Date.now() % 100000}`;
      await t.app.deliverAndShow(env, { subject });
      const p = await web.point(WEB.row, { text: subject });
      const { w } = D.screenSize();
      D.swipe(w * 0.85, p.y, w * 0.15, p.y, 350);
      await t.until('gelesen', () => web.eval((s, x) => { const r = [...document.querySelectorAll(s)].find((e) => e.textContent.includes(x)); return r && !r.classList.contains('unread'); }, [WEB.row, subject]), { timeout: 8000 });
    });
  },
};
