export default {
  title: 'https mit vertrauter Test-CA: sicherer Kontext, Service Worker',
  start: 'fresh',
  leavesState: true,
  async run(t) {
    const { app, web, env, device: D } = t;
    const { WEB } = t.S;
    if (!env.trustCa()) t.skip('CA lässt sich nur mit root hinterlegen');
    try {
      app.presetServer(t.URLS.https); app.start();
      await t.must('Anmeldeseite über https', async () => { await web.waitVisible(WEB.loginUser, null, { timeout: 30000 }); return web.url(); });
      await t.step('Sicherer Kontext', async () => t.equal(await web.eval('isSecureContext'), true));
      await t.must('Anmelden', () => app.quickLogin());
      await t.step('Service Worker läuft', () => web.waitFor('Service Worker aktiv', async () => !!(await navigator.serviceWorker?.getRegistration())?.active, [], { timeout: 15000 }));
      const cookies = async () => (await (await web.cdp()).send('Network.getCookies', { urls: [t.URLS.https] })).cookies.map((c) => `${c.name}${c.session ? ' (nur Sitzung)' : ''}`).join(', ') || 'keine';
      for (const wait of [800, 5000]) {
        await t.step(`Sitzung übersteht einen Kaltstart (${wait / 1000} s im Hintergrund)`, async () => {
          if (!await web.visible(WEB.row)) await app.quickLogin();
          const before = await cookies(); t.device.home(); await t.sleep(wait); app.stop(); app.start();
          try { await app.waitList(20000); } catch { throw new Error(`Seite ${await web.url()}, Cookies vorher: ${before}, nachher: ${await cookies()}, /api/session: ${await web.eval(async () => (await (await fetch('/api/session')).text()).slice(0, 120))}`); }
        });
      }
      await t.step('Kaltstart ohne Netz: Liste aus dem Service Worker, deutsch', async () => {
        if (!await web.visible(WEB.row)) await app.quickLogin();
        await t.sleep(5000); // Vorrat des Service Workers füllen lassen
        app.stop(); await D.network(false); app.start(); await app.waitList(30000);
        const s = await web.text(WEB.navMore); t.assert(/Mehr/.test(s), `untere Leiste sagt „${s.trim()}“`);
      });
    } finally { env.untrustCa(); await D.network(true); }
  },
};
