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
    await t.step('Erlauben kommt in der Seite an', async () => {
      await D.uiTap(UI.permissionAllow); await t.until('granted', () => web.eval('Notification.permission === "granted"'), { timeout: 8000 });
      t.assert(await web.eval('AndroidApp.hasNotificationPermission()'), 'native Seite sagt nein');
      await t.until('Einstellung gespeichert', async () => (await env.api('GET', '/api/settings')).desktopNotifications === true, { timeout: 8000 });
    });
    await app.waitList();
    await web.eval(() => localStorage.setItem('hmelj-battery-prompted', '1'));
    const arrives = async (label, timeout) => {
      const subject = `${label} ${Date.now() % 100000}`; const t0 = Date.now(); await env.deliver({ subject });
      const n = await t.until('Benachrichtigung', () => D.notifications(app.pkg).find((x) => x.text.includes(subject)), { timeout, every: 2000 }).catch(async (e) => { throw new Error(`${e.message}; in der Liste ${await web.visible(WEB.row, subject) ? 'ist die Mail' : 'ist sie auch nicht'}`); });
      return { subject, info: `nach ${Math.round((Date.now() - t0) / 1000)} s: ${n.title} / ${n.text} (Kanal ${n.channel})` };
    };
    // Heutiger Stand: checkNewMailNotifications (app.js) merkt sich beim ersten Abgleich nur den
    // Zählerstand. Die erste neue Mail nach dem Öffnen der App wird deshalb nie gemeldet.
    await t.step('Erste neue Mail nach dem Öffnen wird gemeldet', async () => (await arrives('Erste', 75000)).info);
    let last = null;
    await t.step('Weitere neue Mail bei offener App wird gemeldet', async () => { last = await arrives('Zweite', 100000); return last.info; });
    await t.step('Antippen in der Leiste öffnet die gemeldete Mail', async () => {
      if (!last) t.skip('ohne Benachrichtigung nicht prüfbar');
      D.home(); await t.sleep(800); await D.openShade(); await t.shot('leiste');
      try { await D.uiTap({ text: new RegExp(last.subject) }, { timeout: 8000 }); } finally { D.closeShade(); }
      await t.until('App vorn', () => app.isFront(), { timeout: 8000 }); await t.sleep(2500);
      t.assert(await web.visible(WEB.messageTitle, last.subject), 'App ist offen, zeigt aber nicht die gemeldete Mail');
    });
    await t.step('Ablehnen: App läuft normal weiter', async () => {
      app.reset({ notifications: false }); app.presetServer(); app.start(); await web.waitVisible(WEB.loginUser, null, { timeout: 30000 }); await login();
      await D.uiTap(UI.permissionDeny, { timeout: 30000 }); await app.waitList(); t.equal(await web.eval('Notification.permission'), 'denied');
    });
  },
};
