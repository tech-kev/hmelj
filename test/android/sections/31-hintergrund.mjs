// Eigene Verbindung der App zum Server (SOF-209, PushConnectionService): Mails werden
// gemeldet, auch wenn die App zu ist, ohne Firebase.
export default {
  title: 'Push-Dienst: neue Mail bei geschlossener App, Netzwechsel, Server-Neustart, Doze',
  start: 'fresh',
  next: 'backgroundService',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    await app.toLogin(); await app.quickLogin();
    await t.must('Dienst verbindet sich', async () => { await web.eval('Notifications.turnOn()'); return app.pushConnected(); });
    await t.step('Läuft als Vordergrunddienst mit eigener, leiser Benachrichtigung', async () => {
      t.assert(app.pushService(), 'kein Vordergrunddienst'); // Android zeigt sie absichtlich erst nach rund 10 s (FOREGROUND_SERVICE_DEFERRED).
      const n = await t.until('Benachrichtigung im Kanal hmelj_connection', () => D.notifications(app.pkg).find((x) => x.channel === 'hmelj_connection'), { timeout: 25000, every: 1000 }); return `${n.title} ${n.text}`;
    });
    D.home(); await t.sleep(2000);
    let last;
    await t.step('App im Hintergrund', async () => { last = await app.notified(env, 'Hintergrund'); return last.info; });
    await t.step('Knopf „Als gelesen markieren“ wirkt auf dem Server', async () => {
      const label = last.n.actions.find((a) => /gelesen|read/i.test(a)); t.assert(label, `Knöpfe: ${last.n.actions.join(', ') || 'keine'}`);
      await D.openShade(); await t.shot('leiste');
      try {
        if (!D.uiFind({ text: label })) { const n = await D.uiWait({ text: new RegExp(last.subject) }); D.swipe((n.x1 + n.x2) / 2, n.y1, (n.x1 + n.x2) / 2, n.y1 + 500, 400); await t.sleep(700); }
        await D.uiTap({ text: label }, { timeout: 6000 });
      } finally { await D.closeShade(); }
      await t.until('gelesen auf dem Server', () => env.imap('privat', async (c) => { const l = await c.getMailboxLock('INBOX'); try { for await (const m of c.fetch('1:*', { envelope: true, flags: true })) if (m.envelope.subject === last.subject) return m.flags.has('\\Seen'); return false; } finally { l.release(); } }), { timeout: 20000, every: 1000 });
      return label;
    });
    await t.step('Prozess beendet: Dienst kommt wieder, Mail wird gemeldet', async () => {
      web.drop(); const pid = D.pidOf(app.pkg); D.shq(`kill -9 ${pid}`); await t.sleep(1000);
      const r = await app.notified(env, 'Beendet', 120000); t.assert(D.pidOf(app.pkg) !== pid, 'Prozess lief weiter'); return r.info;
    });
    await t.step('Ohne Netz kommt nichts, danach wird nachgeholt', async () => {
      await D.network(false); await t.sleep(2000); const subject = `Ohne Netz ${Date.now() % 100000}`; await env.deliver({ subject, sync: true }); await t.sleep(5000);
      t.assert(!app.findNotification(subject).length, 'kam trotzdem an'); await D.network(true); const t0 = Date.now();
      await t.until('nachgeholt', () => app.findNotification(subject).length, { timeout: 90000, every: 1500 }); return `nach ${Math.round((Date.now() - t0) / 1000)} s`;
    });
    await t.step('Server weg und wieder da: meldet weiter', async () => { await env.http.down(); await t.sleep(5000); await env.http.up(); return (await app.notified(env, 'Serverneustart', 120000)).info; });
    await t.step('Doze (Telefon liegt ungenutzt)', async () => {
      D.shq('dumpsys battery unplug; dumpsys deviceidle enable; dumpsys deviceidle force-idle'); await t.sleep(3000);
      try { return (await app.notified(env, 'Doze', 120000)).info; } finally { D.shq('dumpsys deviceidle unforce; dumpsys battery reset'); }
    });
    await t.step('Antippen öffnet genau diese Mail', async () => {
      last = await app.notified(env, 'Antippen'); await D.openShade();
      try { await D.uiTap({ text: new RegExp(last.subject) }); } finally { await D.closeShade(); }
      await web.waitVisible(WEB.messageTitle, last.subject, { timeout: 30000 });
    });
    await t.step('Nach dem Abmelden: Dienst aus, nichts wird mehr gemeldet', async () => {
      await app.toList(); await app.logout(); await t.until('Dienst beendet', () => !app.pushService(), { timeout: 20000 });
      const subject = `Abgemeldet ${Date.now() % 100000}`; await env.deliver({ subject, sync: true }); await t.sleep(10000); t.assert(!app.findNotification(subject).length, 'Mail wurde nach dem Abmelden gemeldet');
    });
  },
};
