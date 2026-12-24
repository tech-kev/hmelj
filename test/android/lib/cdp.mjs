// Zugriff auf die WebView (und Chrome) über das DevTools-Protokoll, ohne
// Playwright: connectOverCDP scheitert an der WebView, weil ihr die
// Browser-Domäne fehlt. Im Debug-Build ist das Debugging schon an
// (MainActivity: BuildConfig.DEBUG).
import { adb, adbRaw, pidOf, sh, shq, sleep, tap, longPress, until, viewBounds, topActivity } from './device.mjs';

let nextPort = Number(process.env.E2E_CDP_PORT || 4270);

export class CdpPage {
  constructor(ws, info) {
    this.ws = ws; this.info = info; this.id = 0; this.wait = new Map(); this.contexts = new Map();
    this.logs = [];
    ws.addEventListener('message', (m) => this.onMessage(JSON.parse(m.data)));
    ws.addEventListener('close', () => { this.closed = true; for (const w of this.wait.values()) w.reject(new Error('DevTools-Verbindung beendet')); this.wait.clear(); });
  }

  static async connect(info, port) {
    const ws = new WebSocket(info.webSocketDebuggerUrl.replace(/ws:\/\/[^/]*/, `ws://127.0.0.1:${port}`));
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('DevTools: WebSocket kommt nicht zustande')); });
    const p = new CdpPage(ws, info);
    await p.send('Runtime.enable'); await p.send('Page.enable'); await p.send('Log.enable').catch(() => {});
    return p;
  }

  onMessage(d) {
    if (d.id) { const w = this.wait.get(d.id); this.wait.delete(d.id); d.error ? w?.reject(new Error(d.error.message)) : w?.resolve(d.result); return; }
    const p = d.params;
    if (d.method === 'Runtime.executionContextCreated') this.contexts.set(p.context.id, p.context);
    else if (d.method === 'Runtime.executionContextDestroyed') this.contexts.delete(p.executionContextId);
    else if (d.method === 'Runtime.executionContextsCleared') this.contexts.clear();
    else if (d.method === 'Runtime.exceptionThrown') this.logs.push('Ausnahme: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text).slice(0, 400));
    else if (d.method === 'Runtime.consoleAPICalled' && p.type === 'error') this.logs.push('console.error: ' + p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    else if (d.method === 'Log.entryAdded' && p.entry.level === 'error') this.logs.push(`${p.entry.source}: ${p.entry.text} ${p.entry.url || ''}`.slice(0, 400));
  }

  send(method, params = {}, timeout = 15000) {
    if (this.closed) return Promise.reject(new Error('DevTools-Verbindung beendet'));
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const t = setTimeout(() => { this.wait.delete(id); reject(new Error(`DevTools ${method}: keine Antwort`)); }, timeout);
      this.wait.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** fn läuft in der Seite. opts.frame: im Rahmen der (zuletzt geladenen) Nachricht. */
  async eval(fn, args = [], { frame = false, timeout } = {}) {
    const expression = typeof fn === 'string' ? fn : `(${fn})(...${JSON.stringify(args)})`;
    let contextId;
    if (frame) {
      const main = [...this.contexts.values()].filter((c) => c.auxData?.isDefault);
      const top = (await this.send('Page.getFrameTree')).frameTree.frame.id;
      contextId = main.filter((c) => c.auxData.frameId !== top).at(-1)?.id;
      if (!contextId) throw new Error('Kein Nachrichtenrahmen geladen');
    }
    const r = await this.send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true, userGesture: true }, timeout);
    if (r.exceptionDetails) throw new Error('In der Seite: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0]);
    return r.result.value;
  }

  close() { try { this.ws.close(); } catch { /* schon zu */ } }
}

/** Verbindet zur ersten passenden Seite eines DevTools-Sockets auf dem Gerät. */
export async function connectSocket(socket, match = () => true, { timeout = 15000 } = {}) {
  const port = nextPort++;
  if (nextPort > 4279) nextPort = 4270;
  adbRaw(['forward', '--remove', `tcp:${port}`], { quiet: true });
  adb('forward', `tcp:${port}`, `localabstract:${socket}`);
  const info = await until(`DevTools ${socket}`, async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
    return list.filter((x) => x.type === 'page').find(match);
  }, { timeout });
  return CdpPage.connect(info, port);
}

/**
 * Die Seite in der WebView der App. Verbindet sich von selbst neu, wenn der
 * Prozess oder die Activity gewechselt hat. Getippt wird über adb, also mit
 * echten Touch-Ereignissen durch die native Ansicht hindurch.
 */
export class WebPage {
  constructor(pkg) { this.pkg = pkg; this.logs = []; }

  async cdp() {
    const pid = pidOf(this.pkg);
    if (!pid) throw new Error('App läuft nicht');
    if (this.page && !this.page.closed && this.pid === pid) return this.page;
    this.drop();
    this.page = await connectSocket(`webview_devtools_remote_${pid}`);
    this.pid = pid;
    return this.page;
  }
  drop() { if (this.page) { this.logs.push(...this.page.logs); this.page.close(); } this.page = null; }
  takeLogs() { const l = [...this.logs, ...(this.page?.logs || [])]; this.logs = []; if (this.page) this.page.logs = []; return l; }

  async eval(fn, args, opts) {
    try { return await (await this.cdp()).eval(fn, args, opts); }
    catch (e) {
      // Nach einem Seitenwechsel oder Activity-Neustart ist die alte Verbindung tot.
      if (!/beendet|keine Antwort|context|navigated/i.test(e.message)) throw e;
      this.drop(); await sleep(400);
      return (await this.cdp()).eval(fn, args, opts);
    }
  }
  url() { return this.eval('location.href'); }
  waitFor(what, fn, args = [], opts = {}) { return until(what, () => this.eval(fn, args, opts), { timeout: 15000, ...opts }); }

  /** Sichtbar = hat Fläche und ist nicht versteckt. Sucht optional nach Text. */
  visible(sel, text, opts) {
    return this.eval((s, t) => [...document.querySelectorAll(s)].some((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().width > 0 && (!t || e.textContent.includes(t))), [sel, text ?? null], opts);
  }
  waitVisible(sel, text, opts = {}) { return until(`sichtbar: ${sel}${text ? ` „${text}“` : ''}`, () => this.visible(sel, text, opts), { timeout: 15000, ...opts }); }
  waitHidden(sel, opts = {}) { return until(`verschwunden: ${sel}`, async () => !(await this.visible(sel, null, opts)), { timeout: 10000, ...opts }); }
  text(sel, opts) { return this.eval((s) => document.querySelector(s)?.innerText ?? null, [sel], opts); }

  /** Lage der WebView auf dem Bildschirm, in Pixeln. */
  webView() {
    const v = viewBounds(this.pkg, /webView/);
    if (!v) throw new Error('WebView nicht in der Ansichtshierarchie gefunden');
    return v;
  }

  /** Bildschirmpunkt der Mitte eines Elements; rollt es vorher ins Bild. */
  async point(sel, { text = null, frame = false, index = 0, dx = 0.5, dy = 0.5, cover = true } = {}) {
    const rect = await this.eval(async (s, t, i, c) => {
      const all = [...document.querySelectorAll(s)].filter((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0 && (!t || e.textContent.includes(t)));
      const e = all[i];
      if (!e) return null;
      const vis = () => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; };
      if (!vis()) { e.scrollIntoView({ block: 'center', inline: 'nearest' }); await new Promise((r) => setTimeout(r, 250)); }
      let r = e.getBoundingClientRect();
      const at = () => (c ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : e);
      let on = at();
      // Unter einer festen Leiste: hervorrollen, wie es ein Mensch auch täte.
      if (!on || !(e.contains(on) || on.contains(e))) { e.scrollIntoView({ block: 'center', inline: 'nearest' }); await new Promise((q) => setTimeout(q, 250)); r = e.getBoundingClientRect(); on = at(); }
      return { x: r.left, y: r.top, w: r.width, h: r.height, dpr: devicePixelRatio, scale: visualViewport.scale, ox: visualViewport.offsetLeft, oy: visualViewport.offsetTop,
        blocked: on && (e.contains(on) || on.contains(e)) ? null : (on ? `${on.tagName.toLowerCase()}#${on.id}.${on.className}` : 'nichts (außerhalb)') };
    }, [sel, text, index, cover && !frame], { frame });
    if (!rect) throw new Error(`Nicht sichtbar: ${sel}${text ? ` „${text}“` : ''}`);
    if (rect.blocked) throw new Error(`${sel} ist verdeckt von ${rect.blocked}`);
    let { x, y } = rect;
    if (frame) {
      const f = await this.eval(async (yIn) => {
        const e = [...document.querySelectorAll('iframe.mv-body-frame')].at(-1);
        let r = e.getBoundingClientRect();
        if (r.top + yIn < 60 || r.top + yIn > innerHeight - 140) { // hinter Kopf oder Fußleiste
          let n = e.parentElement;
          while (n && !(n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY))) n = n.parentElement;
          if (n) n.scrollTop += r.top + yIn - innerHeight / 2;
          await new Promise((q) => setTimeout(q, 250)); r = e.getBoundingClientRect();
        }
        return { x: r.left, y: r.top, dpr: devicePixelRatio };
      }, [y + rect.h / 2]);
      x += f.x; y += f.y;
    }
    const v = this.webView();
    const k = rect.dpr * (frame ? 1 : rect.scale);
    return { x: v.x + (x + rect.w * dx - (frame ? 0 : rect.ox)) * k, y: v.y + (y + rect.h * dy - (frame ? 0 : rect.oy)) * k, rect, k };
  }
  async tap(sel, opts = {}) {
    if (typeof opts === 'string') opts = { text: opts };
    const p = await until(`antippen: ${sel}${opts.text ? ` „${opts.text}“` : ''}`, () => this.point(sel, opts), { timeout: opts.timeout ?? 8000 });
    tap(p.x, p.y);
    await sleep(opts.settle ?? 350);
    return p;
  }
  async longPress(sel, opts = {}) { const p = await this.point(sel, opts); longPress(p.x, p.y); await sleep(350); return p; }

  /** Text wie von einer Tastatur bestätigt einsetzen (auch Umlaute). */
  async insertText(text) { return (await this.cdp()).send('Input.insertText', { text }); }
}

/** Die Seite im System-Browser/Custom Tab (Chrome), z. B. für SSO. */
export const chromePage = (match, opts) => connectSocket('chrome_devtools_remote', match, opts);
export const chromeInstalled = () => shq('pm list packages com.android.chrome').includes('com.android.chrome');
/** Chrome ohne Einführungsseiten starten lassen. */
export function prepareChrome() {
  if (!chromeInstalled()) return false;
  shq('am set-debug-app --persistent com.android.chrome');
  sh("echo 'chrome --disable-fre --no-default-browser-check --no-first-run --disable-notifications' > /data/local/tmp/chrome-command-line");
  shq('pm grant com.android.chrome android.permission.POST_NOTIFICATIONS');
  return true;
}
export const inBrowser = () => /chrome|browser|firefox/i.test(topActivity());
