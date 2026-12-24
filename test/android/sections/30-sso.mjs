// Anmeldung per SSO im Custom Tab (SOF-206): Hin- und Rückweg, Abbruch, vom
// System beendete App, fremder Rücksprung-Link, Verknüpfen in den Einstellungen.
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
    const oidc = env.oidc.state;
    const uris = oidc.redirectUris;
    const roundTrip = async (open) => {
      const seen = new Set();
      await open();
      await t.until('Rückkehr in die App', () => { seen.add(D.topActivity()); return seen.size > 1 && app.isFront(); }, { timeout: 30000, every: 200 });
      return [...seen].join(' → ');
    };
    const loggedIn = () => web.eval(() => fetch('/api/session').then((r) => r.json()).then((s) => s.loggedIn));

    await t.step('Unverknüpfte Identität: zurück in der App mit Hinweis', async () => {
      const way = await roundTrip(() => web.tap(WEB.loginSso, { settle: 0 }));
      const s = await t.until('Meldung', () => web.text(WEB.loginError), { timeout: 15000 });
      t.assert(/verknüpft/.test(s), s); return way;
    });

    await t.step('Verknüpfen in Einstellungen › Anmeldung', async () => {
      await app.toLogin(); await app.quickLogin();
      await web.eval(() => { Settings.open('security'); });
      await web.waitVisible('#sso-link');
      await roundTrip(() => web.tap('#sso-link', { settle: 0 }));
      await web.waitVisible('#sso-unlink', null, { timeout: 30000 });
    });

    await app.toLogin();
    await t.must('Antippen öffnet den Browser und kommt von selbst zurück', () => roundTrip(() => web.tap(WEB.loginSso, { settle: 0 })));
    await t.step('Redirect-URI ist unverändert', () => { const u = oidc.lastAuthorize.redirect_uri; t.assert(/\/auth\/oidc\/callback$/.test(u), u); return u; });
    await t.step('App ist angemeldet', () => app.waitList(20000));
    await t.step('Sitzung übersteht einen Kaltstart', async () => { D.home(); await t.sleep(800); app.stop(); app.start(); await app.waitList(); });

    await t.step('App wird beendet, während der Browser vorn ist', async () => {
      await app.toLogin();
      oidc.redirectUris = []; // der Mock bleibt mit einer Fehlerseite stehen
      try {
        await web.tap(WEB.loginSso);
        const page = await cdp.chromePage((x) => /\/application\/o\/authorize\//.test(x.url), { timeout: 20000 });
        const pid = D.pidOf(app.pkg);
        D.runAs(app.pkg, `kill -9 ${pid}`); web.drop();
        await t.until('Prozess weg', () => D.pidOf(app.pkg) !== pid);
        oidc.redirectUris = uris;
        await page.eval(() => { setTimeout(() => location.reload(), 50); });
      } finally { oidc.redirectUris = uris; }
      await t.until('App vorn', () => app.isFront(), { timeout: 30000 });
      await app.waitList(30000);
    });

    await t.step('Abbruch beim Anbieter: Meldung auf der Anmeldeseite', async () => {
      await app.toLogin();
      oidc.authorizeError = 'access_denied';
      try {
        await roundTrip(() => web.tap(WEB.loginSso, { settle: 0 }));
        const s = await t.until('Meldung', () => web.text(WEB.loginError), { timeout: 15000 });
        t.assert(/abgebrochen/.test(s), s); return s;
      } finally { oidc.authorizeError = null; }
    });

    await t.step('Fremder Rücksprung-Link meldet niemanden an', async () => {
      await app.toLogin();
      D.shq(`am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d 'com.hmelj.app.debug://auth?code=fremd&state=aaaaaaaaaaaaaaaaaaaaaa'`);
      await t.sleep(2500);
      t.assert(app.isFront() && !(await loggedIn()), 'angemeldet oder App nicht vorn');
      await web.waitVisible(WEB.loginSso);
    });
  },
};
