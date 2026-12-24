export default {
  title: 'Einstellungen: jede Seite öffnen, Farbschema wählen',
  start: 'list',
  async run(t) {
    const { device: D, web } = t;
    const { WEB } = t.S;
    await t.must('Mehr-Seite', async () => { await web.tap(WEB.navMore); await web.waitVisible(WEB.moreItem); });
    await t.must('Erste Seite, von dort zur Übersicht der Einstellungen', async () => {
      await web.tap(WEB.moreItem, { text: 'Darstellung' }); await web.waitVisible(WEB.settingsBack); D.back(); await web.waitVisible(WEB.settingsItem);
    });
    const names = await web.eval((s) => [...document.querySelectorAll(s)].filter((e) => e.checkVisibility()).map((e) => e.textContent.trim()), [WEB.settingsItem]);
    await t.step(`Alle ${names.length} Seiten öffnen und zurück`, async () => {
      const wrong = [];
      for (const [i, n] of names.entries()) {
        try {
          await web.tap(WEB.settingsItem, { index: i }); await web.waitVisible(WEB.settingsBack, null, { timeout: 8000 }); await t.sleep(400);
          const over = await web.eval(() => { const w = innerWidth; return document.documentElement.scrollWidth > w ? `Seite ${document.documentElement.scrollWidth - w} px zu breit` : ''; });
          if (over) wrong.push(`${n}: ${over}`);
          await t.shot(n);
          D.back(); await web.waitVisible(WEB.settingsItem, null, { timeout: 5000 });
        } catch (e) { wrong.push(`${n}: ${e.message}`); if (await web.visible(WEB.settingsBack)) { D.back(); await t.sleep(500); } }
      }
      t.assert(!wrong.length, wrong.join(' · ')); return names.join(', ');
    });
    await t.step('Farbschema „Dunkel“ und zurück auf „System“', async () => {
      await web.tap(WEB.settingsItem, { text: 'Darstellung' }); await web.tap('.set-theme', { text: 'Dunkel' });
      await t.until('dunkel', () => web.eval(() => document.documentElement.dataset.theme === 'dark')); await t.shot('dunkel gewaehlt');
      await web.tap('.set-theme', { text: 'System' }); await t.until('hell', () => web.eval(() => document.documentElement.dataset.theme === 'light')); D.back();
    });
  },
};
