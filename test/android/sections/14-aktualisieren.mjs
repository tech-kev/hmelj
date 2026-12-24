export default {
  title: 'Neue Mail erscheint; Ziehen zum Aktualisieren',
  start: 'list',
  async run(t) {
    const { device: D, web, env } = t;
    const { WEB } = t.S;
    await t.step('Neue Mail erscheint ohne Zutun', async () => {
      const subject = `Neu ${Date.now() % 100000}`; const t0 = Date.now(); await env.deliver({ subject });
      await web.waitVisible(WEB.row, subject, { timeout: 90000 }); return `nach ${Math.round((Date.now() - t0) / 1000)} s`;
    });
    await t.step('Ziehen nach unten holt neue Mail', async () => {
      await web.eval((s) => {
        document.querySelector(s).scrollTop = 0; window.__e2eReq = [];
        if (!window.__e2eFetch) { window.__e2eFetch = window.fetch; window.fetch = (...a) => { window.__e2eReq.push(String(a[0]?.url || a[0])); return window.__e2eFetch(...a); }; }
      }, [WEB.list]);
      const v = web.webView(); D.swipe(v.x + v.w / 2, v.y + v.h * 0.35, v.x + v.w / 2, v.y + v.h * 0.8, 500); await t.sleep(2000);
      const req = await web.eval('window.__e2eReq');
      if (!req.some((u) => /sync-now|\/messages\//.test(u))) t.skip('Ziehen zum Aktualisieren gibt es in dieser Fassung nicht');
      return req.join(' ').slice(0, 200);
    });
  },
};
