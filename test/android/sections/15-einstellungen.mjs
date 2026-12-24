export default {
  title: 'Einstellungen: jede Seite öffnen, Farbschema wählen',
  start: 'list',
  async run(t) {
    const { device: D, web } = t;
    const { WEB } = t.S;
    await t.must('Mehr-Seite', async () => { await web.tap(WEB.navMore); await web.waitVisible(WEB.moreItem); });
    const names = await web.eval((s) => [...document.querySelectorAll(s)].filter((e) => e.checkVisibility()).map((e) => e.textContent.trim()), [WEB.moreItem]);
    await t.step(`Alle ${names.length} Seiten öffnen und zurück`, async () => {
      const wrong = [];
      for (const n of names) {
        try {
          await web.tap(WEB.moreItem, { text: n }); await web.waitVisible(WEB.settingsBack, null, { timeout: 8000 }); await t.sleep(300);
          const s = await web.eval(() => ({ over: document.documentElement.scrollWidth - innerWidth, len: document.querySelector('#app').innerText.length }));
          if (s.over > 0) wrong.push(`${n}: ${s.over} px zu breit`);
          if (['Allgemein', 'Benachrichtigungen', 'Mailkonten'].includes(n)) await t.shot(n);
          D.back(); await web.waitHidden(WEB.settingsBack, { timeout: 5000 });
        } catch (e) { wrong.push(`${n}: ${e.message}`); for (let i = 0; i < 3 && await web.visible(WEB.settingsBack); i++) { D.back(); await t.sleep(400); } }
      }
      t.assert(!wrong.length, wrong.join(' · ')); return names.join(', ');
    });
    await t.step('Farbschema „Dunkel“ und zurück auf „System“', async () => {
      await web.tap(WEB.moreItem, { text: 'Darstellung' }); await web.tap('.set-theme', { text: 'Dunkel' });
      await t.until('dunkel', () => web.eval(() => document.documentElement.dataset.theme === 'dark')); await t.shot('dunkel gewaehlt');
      await web.tap('.set-theme', { text: 'System' }); await t.until('hell', () => web.eval(() => document.documentElement.dataset.theme === 'light')); D.back();
    });
  },
};
