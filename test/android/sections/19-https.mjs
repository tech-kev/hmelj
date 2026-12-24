export default {
  title: 'https mit vertrauter Test-CA: sicherer Kontext, Service Worker',
  start: 'fresh',
  leavesState: true,
  async run(t) {
    const { app, web, env } = t;
    const { WEB } = t.S;
    if (!env.trustCa()) t.skip('CA lässt sich nur mit root hinterlegen');
    try {
      app.presetServer(t.URLS.https); app.start();
      await t.must('Anmeldeseite über https', async () => { await web.waitVisible(WEB.loginUser, null, { timeout: 30000 }); return web.url(); });
      await t.step('Sicherer Kontext', async () => t.equal(await web.eval('isSecureContext'), true));
      await t.must('Anmelden', () => app.quickLogin());
      await t.step('Service Worker läuft', () => web.waitFor('Service Worker aktiv', async () => !!(await navigator.serviceWorker?.getRegistration())?.active, [], { timeout: 15000 }));
      await t.step('Sitzung übersteht einen Kaltstart', async () => { t.device.home(); await t.sleep(800); app.stop(); app.start(); await app.waitList(); });
    } finally { env.untrustCa(); }
  },
};
