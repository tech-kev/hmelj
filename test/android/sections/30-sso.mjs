// Vorbereitet: Anmeldung per SSO im Custom Tab. Läuft, sobald NEXT.sso gesetzt ist
// (oder mit E2E_NEXT=1 zum Ausprobieren).
export default {
  title: 'SSO über Custom Tab und mock-oidc-server',
  start: 'login',
  next: 'sso',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env, cdp } = t;
    const { WEB } = t.S;
    if (!t.info.chrome) t.skip('Chrome fehlt auf dem Emulator');
    env.reverseOidc();
    await env.linkOidc();
    await t.must('SSO-Knopf ist da', () => web.waitVisible(WEB.loginSso));
    await t.must('Antippen öffnet den Browser oder kommt direkt zurück', async () => {
      await web.tap(WEB.loginSso, { settle: 0 });
      const seen = new Set();
      await t.until('Rückkehr in die App', () => { seen.add(D.topActivity()); return seen.size > 1 && app.isFront(); }, { timeout: 25000, every: 200 });
      return [...seen].join(' → ');
    });
    await t.step('Der Identitätsanbieter wurde gefragt', () => { const a = env.oidc.state.lastAuthorize; t.assert(a, 'keine Anfrage'); return a.redirect_uri; });
    await t.step('App ist angemeldet', () => app.waitList(20000));
    await t.step('Sitzung übersteht einen Kaltstart', async () => { D.home(); await t.sleep(800); app.stop(); app.start(); await app.waitList(); });
    await t.step('Abbruch im Browser: Anmeldeseite bleibt nutzbar', async () => {
      env.oidc.state.authorizeError = 'access_denied';
      try { await app.toLogin(); await web.tap(WEB.loginSso); await t.sleep(5000); await t.shot('abgelehnt'); for (let i = 0; i < 3 && !app.isFront(); i++) { D.back(); await t.sleep(800); } await web.waitVisible(WEB.loginUser); return web.text(WEB.loginError); }
      finally { env.oidc.state.authorizeError = null; }
    });
    void cdp;
  },
};
