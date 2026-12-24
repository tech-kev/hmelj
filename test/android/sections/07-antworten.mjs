export default {
  title: 'Antworten und senden, Tastatur (adjustResize)',
  start: 'list',
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB } = t.S;
    const mark = `E2E-Antwort ${Date.now() % 100000}`;
    await app.openMessage('Weihnachten bei uns');
    await t.must('Antworten öffnet das Schreibfenster', async () => {
      await web.tap(WEB.reply); await web.waitVisible(WEB.compose);
      const s = await web.eval((W) => [document.querySelector(W.composeTo).value, document.querySelector(W.composeSubject).value], [WEB]);
      t.assert(/sabine@familie\.example/.test(s[0]) && /^Re: /.test(s[1]), s.join(' | ')); return s.join(' | ');
    });
    await t.must('Tippen in den Text', async () => {
      await web.tap(WEB.composeEditor, { dy: 0.04 }); await D.waitIme(true); D.typeText(mark); await t.sleep(500);
      t.assert((await web.text(WEB.composeEditor)).includes(mark), 'Text kam nicht an');
    });
    await t.step('Fenster schrumpft, Senden und Einfügemarke bleiben sichtbar', async () => {
      const ime = D.imeState(); const v = web.webView();
      t.assert(ime.top && v.y + v.h <= ime.top + 2, `WebView bis ${v.y + v.h}, Tastatur ab ${ime.top}`);
      const send = await web.point(WEB.composeSend); t.assert(send.y > v.y && send.y < ime.top, 'Senden verdeckt');
      const caret = await web.eval(() => { const r = getSelection().getRangeAt(0).getBoundingClientRect(); return [r.top, innerHeight]; });
      t.assert(caret[0] >= 0 && caret[0] < caret[1], `Einfügemarke bei ${caret[0]} von ${caret[1]}`);
      return `WebView bis ${v.y + v.h}, Tastatur ab ${ime.top}`;
    });
    await t.step('Umlaute und langer Text: Einfügemarke rollt mit', async () => {
      await web.insertText(' Schöne Grüße '); for (let i = 0; i < 14; i++) D.key('KEYCODE_ENTER'); D.typeText('Ende'); await t.sleep(500);
      const c = await web.eval(() => { const r = getSelection().getRangeAt(0).getBoundingClientRect(); const e = document.querySelector('.compose-footer').getBoundingClientRect(); return [r.bottom, e.top, innerHeight]; });
      t.assert(c[0] > 0 && c[0] <= c[1] + 1, `Einfügemarke bei ${Math.round(c[0])}, Fußleiste ab ${Math.round(c[1])}`);
    });
    const before = env.smtp.length; let tapped;
    await t.must('Senden schließt das Fenster', async () => {
      tapped = Date.now(); await web.tap(WEB.composeSend); await web.waitHidden(WEB.compose, { timeout: 20000 });
      return `nach ${((Date.now() - tapped) / 1000).toFixed(1)} s, Hinweis: ${await web.text(WEB.toast)}`;
    });
    await t.step('Kommt beim Mailserver an (nach der Rückruffrist)', async () => {
      await t.until('SMTP', () => env.smtp.length > before, { timeout: 40000 });
      t.equal(env.smtp.at(-1).to, 'sabine@familie.example'); return `nach ${((Date.now() - tapped) / 1000).toFixed(1)} s`;
    });
    await t.step('Liegt mit Text in „Gesendet“', () => t.until('Kopie in Sent', async () => {
      const last = (await env.source('privat', 'Sent')).at(-1) || '';
      const text = last.replace(/=\r?\n/g, '');
      return text.includes(mark) || [...last.matchAll(/\r\n\r\n([A-Za-z0-9+/=\r\n]{40,})/g)].some((m) => Buffer.from(m[1], 'base64').toString().includes(mark));
    }, { timeout: 20000, every: 1000 }));
  },
};
