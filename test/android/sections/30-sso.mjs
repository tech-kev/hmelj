// Anmeldung über den Browser (SOF-206). Der OIDC-Mock lauscht auf 127.0.0.1 und wird
// per `adb reverse` ins Gerät gespiegelt; er leitet ohne eigene Seite sofort zurück.
export default {
  title: 'SSO über den Browser, Rücksprung in die App',
  start: 'login',
  next: 'sso',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    if (!t.info.chrome) t.skip('Chrome fehlt auf dem Emulator');
    env.reverseOidc(); await env.linkOidc();
    await t.must('SSO-Knopf ist da', () => web.waitVisible(WEB.loginSso));
    const viaBrowser = async () => {
      env.oidc.state.lastAuthorize = null;
      await web.tap(WEB.loginSso, { settle: 0 });
      const seen = []; const t0 = Date.now(); let tapped = false;
      await t.until('Rückkehr in die App', async () => {
        const a = D.topActivity(); if (a && a !== seen.at(-1)) seen.push(a);
        // Bleibt der Browser auf der Zwischenseite stehen, deren Link antippen.
        if (!tapped && Date.now() - t0 > 8000 && !app.isFront()) {
          tapped = true; await t.shot('im browser');
          const n = D.uiNodes().find((x) => /hmelj/i.test(x.text || x.desc || '') && /button|view/i.test(x.cls) && x.y2 - x.y1 > 40 && x.y1 > 250);
          if (n) { seen.push(`[getippt: ${n.text || n.desc}]`); D.tap((n.x1 + n.x2) / 2, (n.y1 + n.y2) / 2); }
        }
        return seen.length > 1 && app.isFront();
      }, { timeout: 30000, every: 150 }).catch((e) => { throw new Error(`${e.message}; gesehen: ${seen.join(' → ')}`); });
      t.assert(env.oidc.state.lastAuthorize, 'Identitätsanbieter wurde nicht gefragt');
      return seen.join(' → ');
    };
    await t.step('Browser und zurück in die App', viaBrowser);
    await t.step('App ist angemeldet', () => app.waitList(20000));
    await t.step('Sitzung übersteht einen Kaltstart', async () => { D.home(); await t.sleep(1500); app.stop(); app.start(); await app.waitList(); });
    await t.step('Ablehnung beim Anbieter: verständliche Meldung auf der Anmeldeseite', async () => {
      env.oidc.state.authorizeError = 'access_denied';
      try { await app.toLogin(); await viaBrowser(); await web.waitVisible(WEB.loginUser); return await t.until('Meldung', () => web.text(WEB.loginError), { timeout: 8000 }); } finally { env.oidc.state.authorizeError = null; }
    });
    await t.step('Browser per Zurück verlassen: Anmeldeseite weiter nutzbar', async () => {
      if (!app.isFront()) app.start();
      await web.waitVisible(WEB.loginUser); await app.quickLogin();
    });
  },
};
