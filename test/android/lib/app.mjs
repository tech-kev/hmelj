// Die App als Ganzes: Ausgangszustände herstellen und wiederkehrende Abläufe.
import fs from 'node:fs';
import { MAIN_ACTIVITY, UI, WEB } from '../selectors.mjs';
import { LOGIN, URLS } from './env.mjs';
import * as D from './device.mjs';
import { WebPage } from './cdp.mjs';

const { sleep, until } = D;

export class App {
  constructor(pkg) { this.pkg = pkg; this.web = new WebPage(pkg); this.fresh = true; }

  start() { return D.start(this.pkg, MAIN_ACTIVITY); }
  stop() { this.web.drop(); D.stop(this.pkg); }
  isFront() { return D.topActivity().startsWith(this.pkg + '/'); }
  onServerSelect() { return D.topActivity().includes('ServerSelectActivity'); }

  /** Daten löschen: wie frisch installiert, deutsche App-Sprache. */
  reset({ notifications = true } = {}) {
    this.web.drop();
    D.shq(`pm clear ${this.pkg}`);
    D.shq(`cmd locale set-app-locales ${this.pkg} --locales de-DE`);
    D.shq(`pm ${notifications ? 'grant' : 'revoke'} ${this.pkg} android.permission.POST_NOTIFICATIONS`);
    if (!notifications) D.shq(`pm clear-permission-flags ${this.pkg} android.permission.POST_NOTIFICATIONS user-set user-fixed`);
  }

  /** Serveradresse von Hand eingeben und verbinden (echte Tastatur). */
  async enterServer(url) {
    await D.uiType(UI.serverUrl, url);
    if (D.imeState().shown) { D.key('KEYCODE_ESCAPE'); await sleep(300); }
    await D.uiTap(UI.serverConnect);
  }

  /** Serveradresse direkt setzen, ohne Oberfläche (für Abschnitte, denen es nicht darum geht). */
  presetServer(url = URLS.http) {
    D.runAs(this.pkg, `mkdir -p shared_prefs; echo "<?xml version=\\"1.0\\" encoding=\\"utf-8\\" standalone=\\"yes\\" ?><map><string name=\\"server_url\\">${url}</string></map>" > shared_prefs/codexa_prefs.xml`);
  }

  /** Frisch starten bis zur Anmeldeseite. */
  async toLogin({ url = URLS.http, notifications = true } = {}) {
    this.reset({ notifications });
    this.presetServer(url);
    this.start();
    await this.web.waitVisible(WEB.loginUser, null, { timeout: 30000 });
  }

  /** Anmelden über die API der Seite, ohne Tippen. */
  async quickLogin() {
    await this.web.eval(async (login) => {
      localStorage.setItem('hmelj-notif-prompted', '1'); localStorage.setItem('hmelj-battery-prompted', '1');
      const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...login, remember: true }) });
      if (!r.ok) throw new Error('Login ' + r.status);
      setTimeout(() => location.replace('/'), 50);
    }, [LOGIN]);
    await this.waitList();
  }
  async waitList(timeout = 30000) { await this.web.waitVisible(WEB.row, null, { timeout }); await sleep(600); }

  /** Angemeldet in der Liste aller Eingänge, nichts darüber offen. */
  async toList() {
    if (!this.fresh) {
      try {
        if (!this.isFront()) this.start();
        if (await this.web.visible('#app')) {
          for (let i = 0; i < 8 && await this.web.eval('!!window.__hmeljHandleBack()'); i++) {
            await sleep(250);
            // Nachfrage beim Verlassen eines Entwurfs: verwerfen.
            if (await this.web.visible(WEB.dialogDanger)) await this.web.tap(WEB.dialogDanger);
          }
          await this.web.waitVisible(WEB.row, null, { timeout: 8000 });
          await this.web.eval((s) => { document.querySelector(s).scrollTop = 0; }, [WEB.list]);
          return;
        }
      } catch { /* dann eben ganz von vorn */ }
    }
    await this.toLogin();
    await this.quickLogin();
    this.fresh = false;
  }

  /** Aus einer Einstellungsseite zurück zur Mehr-Seite, per Zurück-Taste. */
  async leaveSettings() {
    for (let i = 0; i < 4 && (await this.web.visible(WEB.settingsBack) || await this.web.visible(WEB.settingsItem)); i++) { D.back(); await sleep(450); }
  }

  /** Nachricht aus der Liste per Antippen öffnen. */
  async openMessage(subject) {
    await this.web.waitVisible(WEB.row, subject, { timeout: 20000 });
    await this.web.tap(WEB.row, { text: subject });
    await this.web.waitVisible(WEB.message);
    await until('Nachrichtentext geladen', () => this.web.eval(() => document.readyState === 'complete' && document.body.innerText.trim().length > 0, [], { frame: true }), { timeout: 15000 });
    await sleep(400);
  }

  /** Wartet, bis der App-Dienst mit dem Server verbunden ist. */
  async pushConnected(timeout = 30000) {
    const t0 = Date.now();
    await until('App-Dienst verbunden', () => this.web.eval(() => { const s = JSON.parse(AndroidPush.getState()); if (!s.connected && s.lastError) throw new Error(s.lastError); return s.connected; }), { timeout, every: 500 });
    return `nach ${Math.round((Date.now() - t0) / 1000)} s`;
  }
  pushService() { return /isForeground=true/.test(D.shq(`dumpsys activity services ${this.pkg}`)); }
  findNotification(subject) { return D.notifications(this.pkg).filter((n) => `${n.title} ${n.text}`.includes(subject)); }
  /** Neue Mail zustellen, auf die Benachrichtigung warten; mehr als eine ist ein Fehler.
   *  Der Server holt neue Mail im Mock nur alle 60 s ab, bis dahin kann nichts kommen. */
  async notified(env, label, timeout = 100000) {
    const subject = `${label} ${Date.now() % 100000}`; const t0 = Date.now();
    await env.deliver({ subject });
    await until('Benachrichtigung', () => this.findNotification(subject).length, { timeout, every: 1000 })
      .catch((e) => { const d = D.shq('dumpsys notification --noredact'); if (process.env.E2E_OUT) fs.writeFileSync(`${process.env.E2E_OUT}/notif-${label}.txt`, d); throw new Error(`${e.message}${d.includes(subject) ? ' (steht aber im Abzug des Systems)' : ''}`); });
    const s = Math.round((Date.now() - t0) / 1000);
    await sleep(2500);
    const all = this.findNotification(subject);
    if (all.length !== 1) throw new Error(`${all.length} Benachrichtigungen für eine Mail`);
    const n = all[0];
    return { subject, n, info: `nach ${s} s: ${n.title} / ${n.text} [${n.actions.join(', ')}]` };
  }

  /** Neue Mail zustellen und warten, bis die Liste sie zeigt. */
  async deliverAndShow(env, mail) {
    await env.deliver({ ...mail, sync: true });
    await this.web.waitVisible(WEB.row, mail.subject, { timeout: 30000 });
  }

  /** Abmelden; bestätigt die Rückfrage, falls die Fassung eine hat. */
  async logout() {
    await this.web.tap(WEB.navMore);
    await this.web.tap(WEB.logout);
    await sleep(700);
    if (await this.web.visible(WEB.dialog).catch(() => false)) await this.web.tap(WEB.dialogOk);
    await this.web.waitVisible(WEB.loginUser, null, { timeout: 20000 });
  }
}
