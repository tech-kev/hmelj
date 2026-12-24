export default {
  title: 'Push-Dienst nach einem Neustart des Telefons, ohne die App zu öffnen',
  start: 'fresh',
  next: 'backgroundService',
  leavesState: true,
  async run(t) {
    const { app, web, env } = t;
    await app.toLogin(); await app.quickLogin();
    await t.must('Dienst verbindet sich', async () => { await web.eval('Notifications.turnOn()'); return app.pushConnected(); });
    await t.must('Neustart', async () => { t.device.home(); await t.sleep(2000); web.drop(); await t.reboot(); });
    await t.step('Dienst läuft wieder', () => t.until('Vordergrunddienst', () => app.pushService(), { timeout: 120000, every: 2000 }));
    await t.step('Neue Mail wird gemeldet', async () => (await app.notified(env, 'Nach Neustart', 120000)).info);
    await t.step('App öffnen: noch angemeldet', async () => { app.start(); await app.waitList(60000); });
  },
};
