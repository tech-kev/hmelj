// Vorbereitet: Benachrichtigungsdienst im Hintergrund. NEXT.backgroundService = Klassenname.
export default {
  title: 'Hintergrunddienst meldet neue Mail bei geschlossener App',
  start: 'list',
  next: 'backgroundService',
  leavesState: true,
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB, NEXT } = t.S;
    await env.api('PUT', '/api/settings', { desktopNotifications: true }).catch(() => {});
    const service = () => D.shq(`dumpsys activity services ${app.pkg}`).includes((NEXT.backgroundService || 'ServiceRecord').split('.').pop());
    await t.step('Dienst läuft', () => t.until('Dienst', service, { timeout: 15000 }));
    const arrives = async (label) => {
      const subject = `${label} ${Date.now() % 100000}`; const t0 = Date.now(); await env.deliver({ subject });
      const n = await t.until('Benachrichtigung', () => D.notifications(app.pkg).find((x) => `${x.title} ${x.text}`.includes(subject)), { timeout: 120000, every: 1500 });
      return { subject, n, info: `nach ${Math.round((Date.now() - t0) / 1000)} s: ${n.title} / ${n.text} [${n.actions.join(', ')}]` };
    };
    D.home();
    await t.step('App im Hintergrund', async () => (await arrives('Hintergrund')).info);
    let last;
    await t.step('App aus „Letzte Apps“ entfernt (Prozess beendet)', async () => { app.web.drop(); D.shq(`am kill ${app.pkg}`); await t.sleep(1500); last = await arrives('Beendet'); return last.info; });
    await t.step('Netz weg und wieder da: meldet weiter', async () => { await D.network(false); await t.sleep(3000); await D.network(true); return (await arrives('Netzwechsel')).info; });
    await t.step('Antippen öffnet genau diese Mail', async () => {
      await D.openShade(); await t.shot('leiste'); await D.uiTap({ text: new RegExp(last.subject) }); await web.waitVisible(WEB.messageTitle, last.subject, { timeout: 30000 });
    });
  },
};
