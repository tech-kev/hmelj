export default {
  title: 'Abmelden',
  start: 'list',
  leavesState: true,
  async run(t) {
    const { app, device: D, web } = t;
    const { WEB } = t.S;
    await t.must('Abmelden über „Mehr“', () => app.logout());
    await t.step('Sitzung ist auf dem Server beendet', async () => t.equal(await web.eval(async () => (await fetch('/api/accounts')).status), 401, 'Status'));
    await t.step('Zurück-Taste führt nicht in die Mails', async () => { D.back(); await t.sleep(1200); if (!app.isFront()) app.start(); await web.waitVisible(WEB.loginUser); t.assert(!(await web.visible(WEB.row)), 'Liste sichtbar'); });
    await t.step('Nach Neustart weiter abgemeldet, Offline-Mails gelöscht', async () => {
      app.stop(); app.start(); await web.waitVisible(WEB.loginUser, null, { timeout: 25000 });
      const n = await web.eval(async () => { let n = 0; for (const d of await indexedDB.databases()) { const db = await new Promise((r, j) => { const q = indexedDB.open(d.name); q.onsuccess = () => r(q.result); q.onerror = () => j(q.error); }); for (const s of db.objectStoreNames) if (/mess|mail|body|list/i.test(s)) n += await new Promise((r) => { const q = db.transaction(s).objectStore(s).count(); q.onsuccess = () => r(q.result); }); db.close(); } return n; });
      t.equal(n, 0, 'gespeicherte Einträge');
    });
    await t.step('Zähler-Benachrichtigung ist weg', () => { const n = D.notifications(app.pkg); t.assert(!n.length, n.map((x) => `${x.channel}: ${x.title} ${x.text}`).join(' · ')); });
  },
};
