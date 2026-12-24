import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default {
  title: 'Anhang öffnen, herunterladen, hochladen',
  start: 'list',
  async run(t) {
    const { app, device: D, web, env } = t;
    const { WEB, UI } = t.S;
    await t.must('Nachricht mit PDF öffnen', async () => { await app.openMessage('Rechnung für Dezember'); await web.waitVisible(WEB.attachmentChip, 'Rechnung_2026-12.pdf'); });
    await t.step('Antippen lädt die Datei und öffnet sie in einer anderen App', async () => {
      D.runAs(app.pkg, 'rm -rf cache/attachments');
      await web.tap(WEB.attachmentChip, { text: 'Rechnung_2026-12.pdf' });
      const size = await t.until('Datei im App-Cache', () => /(\d+) \S+ \S+ Rechnung_2026-12\.pdf/.exec(D.runAs(app.pkg, 'ls -l cache/attachments'))?.[1], { timeout: 15000 });
      const head = D.runAs(app.pkg, 'head -c 5 cache/attachments/Rechnung_2026-12.pdf'); t.equal(head, '%PDF-', 'Dateianfang');
      await t.until('Auswahl der Apps', () => !app.isFront() || /resolver|chooser/i.test(D.topActivity()), { timeout: 8000 });
      await t.sleep(1000);
      const texts = D.uiNodes().map((n) => n.text).filter(Boolean).slice(0, 8).join(' | ');
      return `${size} Bytes, vorn: ${D.topActivity()} – ${texts}`;
    });
    await t.step('Zurück führt wieder in die Nachricht', async () => {
      for (let i = 0; i < 3 && !(app.isFront() && !/resolver|chooser/i.test(D.topActivity())); i++) { D.back(); await t.sleep(900); }
      t.assert(await web.visible(WEB.message), 'Nachricht nicht mehr offen');
    });
    await t.step('Öffentliche Kopie, wenn keine App das PDF kann', () => {
      const f = D.shq('ls /sdcard/Download'); return f.includes('Rechnung_2026-12.pdf') ? 'liegt in Downloads' : 'nicht in Downloads (nur im App-Cache)';
    });
    // Hochladen über die Dateiauswahl des Systems.
    const name = `e2e-upload-${Date.now() % 100000}.txt`;
    const file = path.join(os.tmpdir(), name); fs.writeFileSync(file, 'Inhalt der hochgeladenen Datei\n');
    D.adb('push', file, `/sdcard/Download/${name}`);
    D.shq(`content call --uri content://media --method scan_volume --arg external_primary; am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/${name}`);
    await app.toList();
    await t.must('Neue Nachricht, Büroklammer öffnet die Dateiauswahl', async () => {
      await web.tap(WEB.fabCompose); await web.waitVisible(WEB.compose);
      await web.tap(WEB.composeTo); D.typeText('ziel@example.org'); D.key('KEYCODE_TAB'); await t.sleep(300);
      await web.tap(WEB.composeSubject); D.typeText('Mit Anhang'); await t.sleep(300);
      await web.tap(WEB.composeAttach);
      await t.until('Dateiauswahl', () => /documentsui|resolver|chooser/i.test(D.topActivity()), { timeout: 10000 });
      return D.topActivity();
    });
    await t.must('Datei auswählen', async () => {
      await t.sleep(1200);
      if (!D.uiFind({ text: name })) {
        const menu = D.uiFind(UI.docsRoots); if (menu) { D.tap((menu.x1 + menu.x2) / 2, (menu.y1 + menu.y2) / 2); await t.sleep(900); }
        const dl = D.uiFind(UI.docsDownloads); if (dl) { D.tap((dl.x1 + dl.x2) / 2, (dl.y1 + dl.y2) / 2); await t.sleep(1200); }
      }
      await D.uiTap({ text: name });
      await web.waitVisible(WEB.composeAttachments, name, { timeout: 10000 });
    });
    const before = env.smtp.length;
    await t.step('Senden, Anhang kommt vollständig an', async () => {
      if (D.imeState().shown) { D.back(); await D.waitIme(false); }
      await web.tap(WEB.composeSend); await web.waitHidden(WEB.compose, { timeout: 20000 });
      await t.until('SMTP', () => env.smtp.length > before, { timeout: 40000 });
      await t.until('Kopie in Sent mit Anhang', async () => {
        const last = (await env.source('privat', 'Sent')).at(-1) || '';
        return last.includes(name) && last.replace(/\s/g, '').includes(Buffer.from('Inhalt der hochgeladenen').toString('base64'));
      }, { timeout: 20000, every: 1000 });
    });
  },
};
