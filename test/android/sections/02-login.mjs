export default {
  title: 'Anmelden mit Tastatur: falsches und richtiges Passwort',
  start: 'login',
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    const fill = async (sel, text) => {
      await web.tap(sel); await D.waitIme(true);
      await web.eval((s) => { const e = document.querySelector(s); e.select(); }, [sel]);
      D.typeText(text); await t.sleep(300);
      t.equal(await web.eval((s) => document.querySelector(s).value, [sel]), text, `Feld ${sel}`);
    };
    await t.step('Sprache der Seite ist Deutsch', async () => {
      const s = await web.text(WEB.loginSubmit); t.assert(/Anmelden/.test(s), s); return s;
    });
    await t.must('Name und falsches Passwort eintippen', async () => { await fill(WEB.loginUser, t.LOGIN.username); await fill(WEB.loginPass, 'falsch'); });
    await t.step('Passwortfeld und Knopf bleiben über der Tastatur', async () => {
      const ime = D.imeState(); const v = web.webView();
      t.assert(ime.top, 'Lage der Tastatur unbekannt');
      t.assert(v.y + v.h <= ime.top + 2, `WebView reicht bis ${v.y + v.h}, Tastatur beginnt bei ${ime.top}`);
      const p = await web.point(WEB.loginPass);
      t.assert(p.y < ime.top, 'Passwortfeld liegt unter der Tastatur');
      return `Tastatur ab ${ime.top}, WebView bis ${v.y + v.h}`;
    });
    await t.step('Falsches Passwort: Fehlermeldung', async () => {
      D.key('KEYCODE_ENTER');
      const s = await t.until('Fehlermeldung', () => web.text(WEB.loginError), { timeout: 8000 });
      return s;
    });
    await t.step('… und sie ist trotz offener Tastatur zu sehen', async () => {
      if (!D.imeState().shown) return 'Tastatur ist zu';
      await t.sleep(500);
      const [top, bottom, h] = await web.eval((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.top, r.bottom, innerHeight].map(Math.round); }, [WEB.loginError]);
      t.assert(top >= 0 && bottom <= h, `Meldung liegt bei ${top}–${bottom} px, sichtbar sind nur ${h} px: hinter der Tastatur`);
    });
    await t.must('Richtiges Passwort: Liste', async () => {
      await fill(WEB.loginPass, t.LOGIN.password);
      if (D.imeState().shown) { D.key('KEYCODE_ESCAPE'); await t.sleep(400); }
      await web.tap(WEB.loginSubmit);
      await app.waitList();
    });
    await t.step('Tastatur ist wieder zu', () => D.waitIme(false));
    await t.step('Sitzung übersteht einen Kaltstart', async () => {
      D.home(); await t.sleep(1000); app.stop();
      const t0 = Date.now(); app.start(); await app.waitList();
      return `Liste nach ${((Date.now() - t0) / 1000).toFixed(1)} s`;
    });
    await t.step('Sitzung übersteht hartes Beenden gleich nach der Anmeldung', async () => {
      await app.toLogin(); await app.quickLogin(); app.stop(); app.start();
      const what = await t.until('Liste oder Anmeldung', async () => ((await web.visible(WEB.row)) ? 'Liste' : (await web.visible(WEB.loginUser)) ? 'Anmeldung' : ''), { timeout: 30000 });
      t.equal(what, 'Liste', 'Anzeige');
    });
  },
};
