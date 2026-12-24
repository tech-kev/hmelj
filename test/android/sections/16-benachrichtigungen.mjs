export default {
  title: 'Benachrichtigungen: Berechtigung, Anzeige, Antippen',
  start: 'fresh',
  notifications: false,
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB, UI } = t.S;
    const login = () => web.eval(async (l) => { await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...l, remember: true }) }); setTimeout(() => location.replace('/'), 50); }, [t.LOGIN]);
    app.presetServer(); app.start(); await web.waitVisible(WEB.loginUser, null, { timeout: 30000 });
    await t.must('Nach der Anmeldung fragt das System um Erlaubnis', async () => { await login(); return (await D.uiWait(UI.permissionAllow, { timeout: 30000 })).text; });
    await t.step('Erlauben: App-Dienst verbindet sich', async () => {
      await D.uiTap(UI.permissionAllow); await t.until('erlaubt', () => web.eval('AndroidApp.hasNotificationPermission()'), { timeout: 8000 });
      return app.pushConnected();
    });
    await app.waitList();
    await web.eval(() => localStorage.setItem('hmelj-battery-prompted', '1'));
    let last = null;
    await t.step('Erste neue Mail nach dem Öffnen wird gemeldet', async () => (await app.notified(env, 'Erste')).info);
    await t.step('Weitere neue Mail bei offener App wird gemeldet', async () => { last = await app.notified(env, 'Zweite'); return last.info; });
    await t.step('Antippen in der Leiste öffnet die gemeldete Mail', async () => {
      if (!last) t.skip('ohne Benachrichtigung nicht prüfbar');
      D.home(); await t.sleep(800); await D.openShade(); await t.shot('leiste');
      try { await D.uiTap({ text: new RegExp(last.subject) }, { timeout: 8000 }); } finally { await D.closeShade(); }
      await t.until('App vorn', () => app.isFront(), { timeout: 8000 });
      await web.waitVisible(WEB.messageTitle, last.subject, { timeout: 10000 });
    });
    await t.step('Ablehnen: App läuft normal weiter', async () => {
      app.reset({ notifications: false }); app.presetServer(); app.start(); await web.waitVisible(WEB.loginUser, null, { timeout: 30000 }); await login();
      await D.uiTap(UI.permissionDeny, { timeout: 30000 }); await app.waitList(); t.assert(!await web.eval('AndroidApp.hasNotificationPermission()'), 'trotzdem erlaubt');
    });
  },
};
