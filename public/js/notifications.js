// Hmelj — notifications on THIS device: whether they work, why not, and what
// puts it right. Registering with the server, the checks that notice a
// registration that was lost, and the Notifications page of Settings.
//
// What actually shows a notification is elsewhere: public/sw.js in a browser,
// the Android app itself in the app. Three ways lead there, and one device uses
// exactly one of them (transport()):
//
//   web  Web Push. The browser holds a connection to its maker's push service.
//   fcm  the Android app in a build with Firebase, on a server that has it too
//   app  the Android app with its own connection to this server
//        (Android/…/PushConnectionService.kt, server/pushDevices.js)
//
// The setting `desktopNotifications` belongs to the login: "I want to be told
// about new mail". Whether a particular device does so is that device's own
// affair — the permission, the registration, and OFF_KEY for "not on this one".
const Notifications = (() => {
  const OFF_KEY = 'hmelj-notify-off';              // '1': switched off here, whatever the login's setting says
  const PROMPTED_KEY = 'hmelj-notif-prompted';     // offered once already
  // The Firebase token this device registered last. The bridge cannot be asked
  // for the current one, and taking the device off the list needs it.
  const FCM_TOKEN_KEY = 'hmelj-codexa-push-token';
  const PUSH_STATE = 'hmelj-push-state';           // the service worker's memory, see sw.js
  const LOCK = 'hmelj-push';                       // sw.js registers under the same one
  const DOCS_URL = 'https://github.com/tech-kev/hmelj/blob/main/docs/benachrichtigungen.md';

  const t = (s) => I18n.t(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: only not remembered */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* same */ } },
  };

  /** This device has a working registration. app.js's own notifier, which only
   *  runs while the page is open, stays quiet then. */
  let active = false;
  let lastError = '';       // why the last attempt to register failed

  /* ---------- where we are ---------- */

  const inApp = () => !!(window.AndroidApp || window.CodexaPush);
  const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
  const isPhone = () => /Android|iPhone|iPad|Mobile/.test(navigator.userAgent);
  const installed = () => navigator.standalone === true || !!window.matchMedia?.('(display-mode: standalone)').matches;

  /** The app's own connection, or null in an app too old to have one. */
  function bridgeState() {
    try {
      const s = JSON.parse(window.AndroidPush.getState());
      return s?.supported ? s : null;
    } catch { return null; }
  }

  function transport() {
    if (inApp()) {
      try { if (state.session?.fcm && window.CodexaPush?.isSupported()) return 'fcm'; } catch { /* no such bridge */ }
      return bridgeState() ? 'app' : null;
    }
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && state.session?.vapidPublicKey ? 'web' : null;
  }

  function permission() {
    if (inApp()) {
      // Asked anew: it can be taken away in Android's settings at any time, and
      // the page's stand-in for `Notification` only knows how it was at load.
      try { return window.AndroidApp.hasNotificationPermission() ? 'granted' : (window.Notification?.permission === 'denied' ? 'denied' : 'default'); } catch { /* old app */ }
    }
    return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  }

  const wanted = () => !!state.settings?.desktopNotifications && store.get(OFF_KEY) !== '1';

  /* ---------- registering ---------- */

  // Standard conversion — pushManager.subscribe() needs the VAPID public key
  // (base64url, as served by /api/session) as a raw Uint8Array, not a string.
  function keyBytes(base64) {
    const b64 = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from([...atob(b64)].map((c) => c.charCodeAt(0)));
  }

  /** The service worker's registration — `ready` never settles without one. */
  async function worker() {
    const reg = await Promise.race([navigator.serviceWorker.ready, sleep(8000)]);
    if (!reg) throw new Error('No service worker');
    return reg;
  }

  function sameKey(sub) {
    const used = sub.options?.applicationServerKey;
    if (!used) return true; // the browser does not say; the server notices (`renew`)
    const a = new Uint8Array(used), b = keyBytes(state.session.vapidPublicKey);
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }

  async function webSubscription() {
    try {
      // getRegistration() answers only for THIS page's scope; a subscription
      // under another one (an older build, an install in a subdirectory) is
      // still this browser's.
      const regs = [await navigator.serviceWorker.getRegistration(), ...(await navigator.serviceWorker.getRegistrations?.() || [])];
      for (const r of regs) {
        const sub = await r?.pushManager?.getSubscription();
        if (sub) return sub;
      }
    } catch { /* no service worker here */ }
    return null;
  }

  /** What this device is called in the server's list, or null. Settings marks
   *  its row with it: two laptops with the same browser look the same there. */
  async function deviceId() {
    const how = transport();
    if (how === 'fcm') return store.get(FCM_TOKEN_KEY);
    if (how === 'app') return bridgeState()?.deviceId || null;
    if (how === 'web') return (await webSubscription())?.endpoint || null;
    return null;
  }

  /* One change to this device's registration at a time. Turning on, the check at
   * the start, another tab and the service worker (which Chrome wakes the moment
   * the permission is given again) can all come within milliseconds; each made a
   * subscription of its own, and one of them was dead at once. The lock is
   * handed out in the order it was asked for, so the last wish is also the last
   * to be carried out. */
  const JOB_MS = 30000;     // no answer by then: given up, the next one gets its turn
  const WAIT_MS = 65000;    // a frozen tab must not keep the lock for ever
  let tail = Promise.resolve(); // the queue where there are no locks (plain http in the app)
  let logins = 0;           // goes up at logout: what was still under way is void

  /** Runs `fn(live)` alone. `live()` turns false once it was given up or the
   *  login ended: it must not touch the registration any more then. */
  async function exclusive(fn) {
    const login = logins;
    const run = async () => {
      let late = false, timer;
      const live = () => !late && login === logins;
      if (!live()) throw new Error('Logged out');
      try {
        return await Promise.race([fn(live), new Promise((_, no) => { timer = setTimeout(() => { late = true; no(new Error(t('Timed out'))); }, JOB_MS); })]);
      } finally { clearTimeout(timer); }
    };
    if (navigator.locks) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), WAIT_MS);
      let started = false;
      try {
        return await navigator.locks.request(LOCK, { signal: ctl.signal }, () => { started = true; clearTimeout(timer); return run(); });
      } catch (e) {
        if (started) throw e; // else: no lock to be had, on with the queue
      } finally { clearTimeout(timer); }
    }
    const mine = tail.then(run);
    tail = mine.catch(() => {});
    return mine;
  }

  let pending = null;       // { renew, done }: the registration under way, shared by whoever wants the same

  /** Registers this device. `renew`: the id the push service no longer takes,
   *  to be replaced. Throws with the reason. */
  function register({ renew = null } = {}) {
    if (pending && (!renew || pending.renew === renew)) return pending.done;
    const job = pending = { renew };
    job.done = exclusive((live) => registerNow(renew, live)).finally(() => { if (pending === job) pending = null; });
    return job.done;
  }

  async function registerNow(renew, live) {
    if (store.get(OFF_KEY) === '1') return; // switched off while this was waiting
    const login = logins;
    const how = transport();
    const check = () => { if (!live()) throw new Error('Given up'); };
    if (how === 'fcm') {
      const token = await window.CodexaPush.subscribe();
      check();
      await API.pushSubscribe({ type: 'fcm', token, installId: bridgeState()?.installId }, navigator.userAgent);
      store.set(FCM_TOKEN_KEY, token);
      try { window.AndroidPush?.stop(); window.AndroidPush?.setFirebaseWanted(true); } catch { /* an app without its own connection */ }
    } else if (how === 'app') {
      const s = bridgeState();
      const d = await API.pushAddDevice({ installId: s.installId, name: s.deviceName, ua: navigator.userAgent });
      check();
      window.AndroidPush.configure(JSON.stringify(d));
      const old = store.get(FCM_TOKEN_KEY);
      if (old) { store.del(FCM_TOKEN_KEY); await API.pushUnsubscribe(old).catch(() => {}); }
    } else if (how === 'web') {
      const reg = await worker();
      const old = await webSubscription();
      const keep = old && old.endpoint !== renew && sameKey(old);
      check();
      if (old && !keep) await old.unsubscribe();
      const sub = keep ? old : await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(state.session.vapidPublicKey) });
      if (login !== logins) await sub.unsubscribe().catch(() => {}); // logged out meanwhile: nobody's device
      check();
      await API.pushSubscribe(sub.toJSON(), navigator.userAgent, old && old.endpoint !== sub.endpoint ? old.endpoint : undefined);
      markSeen(true);
    } else {
      throw new Error('Not supported here');
    }
    check();
    active = true;
    lastError = '';
  }

  /**
   * Makes sure this device is registered, doing it again if it is not. Runs at
   * every start and now and then after that, because registrations get LOST:
   * browsers rotate a subscription, push services expire one, Android replaces a
   * Firebase token, somebody takes the device off the list, the server gets a
   * new key. Each of those used to mean "notifications worked for a while and
   * then stopped", with the switch still showing them as on.
   */
  async function ensure() {
    active = false;
    if (!transport() || !wanted() || permission() !== 'granted') return;
    const id = await deviceId();
    let mine;
    try { mine = (await API.pushSubscriptions()).find((d) => d.id === id); }
    catch { active = !!id && wanted(); return; } // cannot ask right now: what is registered stands
    if (!wanted()) return; // switched off while the server was answering
    const s = transport() === 'app' ? bridgeState() : null;
    const sub = transport() === 'web' && id ? await webSubscription() : null;
    if (id && mine && !mine.renew && !(sub && !sameKey(sub)) && !(s && !s.enabled)) { active = true; return; }
    try { await register({ renew: mine?.renew ? id : null }); }
    catch (e) { lastError = e?.message || String(e); console.warn('Registering for notifications failed:', e); }
  }

  // On a machine where Hmelj sits in a pinned tab for weeks, "at every start"
  // is never — so coming back to the tab checks too, a few times a day.
  const RECHECK_MS = 6 * 3600e3;
  let lastCheck = Date.now();
  function recheck() {
    markSeen();
    if (Date.now() - lastCheck < RECHECK_MS) return;
    lastCheck = Date.now();
    ensure().catch(() => { /* offline — the next time */ });
  }

  /** The message list is on screen: whatever has arrived up to now needs no
   *  announcing later (sw.js#fetchMissed). At most once a minute. */
  let seenAt = 0;
  async function markSeen(force = false) {
    if (transport() !== 'web' || (!force && (!active || document.hidden || Date.now() - seenAt < 60e3))) return;
    seenAt = Date.now();
    try {
      const { cursor } = await API.pushMissed();
      const cache = await caches.open(PUSH_STATE);
      const have = Number(await (await cache.match('/seq'))?.text()) || 0;
      if (cursor > have) await cache.put('/seq', new Response(String(cursor)));
    } catch { /* offline, or no cache storage */ }
  }

  /* ---------- on and off ---------- */

  /** Asks for the permission and registers. Must be called from a tap: Firefox
   *  and Safari ask nobody anything otherwise. True when it worked. */
  let wish = 0;             // counts presses of on and off: the last one is what holds
  async function turnOn() {
    const mine = ++wish;
    lastError = '';
    if (permission() !== 'granted') {
      if (typeof Notification === 'undefined') return false;
      const answer = await Notification.requestPermission();
      if (answer !== 'default') store.set(PROMPTED_KEY, '1');
      if (answer !== 'granted' || mine !== wish) return false;
    }
    store.del(OFF_KEY);
    try { await register(); } catch (e) { lastError = e?.message || String(e); console.warn('Registering for notifications failed:', e); }
    // Also without a registration: app.js's notifier works with the page open.
    state.settings = await saveServerSettings({ desktopNotifications: true }).catch(() => state.settings);
    return active;
  }

  /** Not on this device any more. The others keep theirs. */
  async function turnOff() {
    wish++;
    store.set(OFF_KEY, '1');
    pending = null; // turned on again after this, it has to register anew
    await exclusive(unregister);
  }

  async function unregister(live = () => true) {
    const how = transport();
    const id = await deviceId();
    if (!live()) return;
    active = false;
    // setFirebaseWanted: the app uploads its Firebase token by itself as well, and
    // would put this device back on the list the next time it is opened.
    if (inApp()) { try { window.AndroidPush.stop(); window.AndroidPush.setFirebaseWanted(false); } catch { /* the server drops the device either way */ } }
    if (how === 'web') await (await webSubscription())?.unsubscribe().catch(() => {});
    if (id) await API.pushUnsubscribe(id).catch(() => {});
    store.del(FCM_TOKEN_KEY);
  }

  /** Logging out ends it here as well: the next person at this device must not
   *  read the last one's subjects. Never in the way of the logout itself. */
  async function logout() {
    // Not in the queue: there is no time to wait for a registration that hangs.
    logins++; wish++; pending = null;
    await Promise.race([unregister().catch(() => {}), sleep(3000)]);
    try { await caches.delete(PUSH_STATE); } catch { /* none */ }
  }

  /* ---------- at the start ---------- */

  async function boot() {
    await ensure();
    markSeen();
    offer();
    batteryHint();
  }

  /**
   * Offered once per device, so nobody has to find the page in Settings first.
   * As a line with a button rather than the browser's own question right away:
   * Firefox and Safari only ask after a tap, Chrome holds a question nobody
   * asked for against the site. In the app Android's question comes directly —
   * somebody who installs a mail app expects it to say when there is mail.
   */
  async function offer() {
    if (store.get(PROMPTED_KEY) || store.get(OFF_KEY) || active || !transport()) return;
    if (inApp()) {
      const ok = await turnOn();
      store.set(PROMPTED_KEY, '1');
      if (ok) batteryHint();
      return;
    }
    if (permission() !== 'default') return;
    // Counts as offered once it has been readable for a while: the very first
    // visit reloads the page a few seconds in, when the service worker takes
    // over, and would otherwise use up the one chance.
    setTimeout(() => store.set(PROMPTED_KEY, '1'), 10000);
    toast(t('Get told about new mail even when Hmelj is closed?'), 20000, async () => {
      store.set(PROMPTED_KEY, '1');
      toast(await turnOn() ? t('Notifications are on for this device') : (await explain()).text, 8000);
    }, t('Turn on'));
  }

  function batteryExempt() {
    try { return window.AndroidApp.isIgnoringBatteryOptimizations() !== false; } catch { return true; }
  }
  function askBattery() {
    try { window.AndroidApp.requestIgnoreBatteryOptimizations(); } catch { /* the bridge opens the settings screen itself where the dialog is blocked */ }
  }

  /** The Android setting that most often delays notifications in silence
   *  (Xiaomi, Huawei, Oppo, Samsung above all). Offered once; the Notifications
   *  page keeps showing it. */
  function batteryHint() {
    if (!inApp() || !active || store.get('hmelj-battery-prompted') || batteryExempt()) return;
    store.set('hmelj-battery-prompted', '1');
    toast(t('Android may delay new-mail notifications for this app. Tap to allow background delivery.'), 12000, askBattery);
  }

  /* ---------- the state, in words ----------
   * One answer for this device: on or off, a sentence that says why, and what
   * can be done about it — `action` 'on' | 'off' | 'settings' | null. `warn` are
   * things that are not in order although it is on. */
  async function explain(devices = null) {
    const off = (text, action = 'on') => ({ on: false, text, action, warn: [] });
    const how = transport();
    const perm = permission();
    if (inApp()) {
      if (!how) return off(t('This version of the app can only notify you while it is open. Install the current version of the app.'), null);
    } else {
      if (!window.isSecureContext) return off(t('This page is open over plain http. Browsers only allow notifications over https, so open Hmelj under its https address.'), null);
      if (isIos() && !installed()) return off(t('On iPhone and iPad this needs Hmelj on the home screen: tap Share, then “Add to Home Screen”, and open Hmelj from there.'), null);
      if (!how) {
        return off('PushManager' in window && 'Notification' in window && !state.session?.vapidPublicKey
          ? t('The server has no key for notifications. Its log says why it could not store one.')
          : t('This browser cannot receive notifications while Hmelj is closed. Current versions of Chrome, Edge, Firefox and Safari can.'), null);
      }
      if (perm === 'denied') return off(t('The browser blocks notifications for this page. Click the icon to the left of the address, allow notifications there and reload the page.'), null);
    }
    if (!wanted()) return off(t('New mail is not announced on this device.'));
    if (perm !== 'granted') {
      return inApp()
        ? off(t('Android does not let this app show notifications.'), perm === 'denied' ? 'settings' : 'on')
        : off(t('The browser has not been asked for permission yet.'));
    }
    const id = await deviceId();
    const mine = devices?.find((d) => d.id === id);
    if (!id || (devices && !mine)) {
      return off(lastError
        ? `${t('This device could not be registered')}: ${lastError}`
        : t('This device is not registered with the server at the moment.'));
    }
    const warn = [];
    if (how === 'app') {
      const s = bridgeState();
      if (!s.connected) warn.push({ text: `${t('The app is not connected to the server right now and keeps trying.')}${s.lastError ? ` (${s.lastError})` : ''}` });
    } else if (mine?.renew) {
      warn.push({ text: t('The push service no longer accepts this registration. Turn it off and on again.') });
    }
    if (inApp() && !batteryExempt()) warn.push({ text: t('Android may put the app to sleep to save battery, and notifications then come late.'), label: t('Allow background activity'), run: askBattery });
    const text = how === 'app' ? t('The app keeps its own connection to your server, so new mail arrives when the app is closed too.')
      : how === 'fcm' ? t('New mail arrives through Firebase, when the app is closed too.')
        : isPhone() ? t('New mail is announced even when Hmelj is closed.')
          : t('New mail is announced even when Hmelj is closed. Only the browser has to be running.');
    return { on: true, text, action: 'off', warn };
  }

  /* ---------- Settings → Notifications ---------- */

  function describe(d) {
    const ua = d.ua || '';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
      : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
    if (d.type === 'app') return `${t('Hmelj app')} · ${d.name || 'Android'}`;
    if (d.type === 'fcm') return `${t('Hmelj app')} · ${os || 'Android'} · Firebase`;
    const browser = /Firefox/.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera'
      : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : t('Browser');
    return [browser, os].filter(Boolean).join(' · ');
  }

  const when = (iso) => fmtDate(new Date(iso), { long: true });

  /** An error as the server noted it. The usual one, a server without a way out
   *  to the push service, in words; the code stays for looking it up. */
  const reason = (e) => (/^(ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOST|ENETUN|Socket timeout)/.test(e || '')
    ? `${t('The server cannot reach the push service')} (${e})` : String(e || ''));

  /** One line under a device: what is known about it, the newest thing first. */
  function deviceNote(d) {
    if (d.renew) return { bad: true, text: t('Has to be registered again: open Hmelj there once.') };
    if (d.lastError && (!d.lastOkAt || d.lastErrorAt > d.lastOkAt)) return { bad: true, text: `${t('Last attempt failed')} ${when(d.lastErrorAt)}: ${reason(d.lastError)}` };
    if (d.type === 'app' && !d.connected) return { bad: false, text: d.lastSeenAt ? `${t('Not connected, last seen')} ${when(d.lastSeenAt)}` : t('Not connected yet') };
    if (d.lastOkAt) return { bad: false, text: `${d.type === 'app' ? `${t('Connected')} · ` : ''}${t('Last delivered')} ${when(d.lastOkAt)}` };
    return { bad: false, text: d.type === 'app' ? t('Connected') : `${t('Registered')} ${when(d.createdAt)}` };
  }

  /** What became of the test on one device. `seen` is the device's own word for
   *  it; without it nobody can promise more than "accepted". A browser only
   *  knows that it handed the notification to the system, see testHint(). */
  function testNote(d, r, seen, over) {
    if (seen) return { cls: 'ok', icon: 'check', text: t(d.type === 'app' || d.type === 'fcm' ? 'Shown on this device' : 'Arrived on this device') };
    if (r.status === 'gone') return { cls: 'bad', icon: 'close', text: t('No longer exists and was removed from the list') };
    if (r.status === 'failed') return { cls: 'bad', icon: 'close', text: `${t('Not delivered')}: ${r.error === 'renew' ? t('Has to be registered again: open Hmelj there once.') : reason(r.error)}` };
    if (r.status === 'waiting') return { cls: 'wait', icon: 'snooze', text: t('Not connected. It gets the notification as soon as it is.') };
    if (!over) return { cls: 'wait', icon: 'snooze', text: t('Sent, waiting for the device …') };
    return { cls: 'wait', icon: 'warning', text: t('Accepted by the push service, but the device has not confirmed it. It may be switched off, offline or set to “do not disturb”.') };
  }

  /** This browser as the system's own list of notifications has it, or ''. */
  function browserName() {
    const ua = navigator.userAgent;
    if (/Edg(A|iOS)?\//.test(ua)) return /Android/.test(ua) ? 'Edge' : 'Microsoft Edge';
    if (/OPR\//.test(ua)) return 'Opera';
    if (/SamsungBrowser\//.test(ua)) return 'Samsung Internet';
    if (/Vivaldi\//.test(ua)) return 'Vivaldi';
    if (navigator.brave) return 'Brave';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Chrome\//.test(ua)) {
      // Chromium's other children all call themselves Chrome up there.
      const brands = navigator.userAgentData?.brands;
      if (brands && !brands.some((b) => b.brand === 'Google Chrome')) return '';
      return /Android/.test(ua) ? 'Chrome' : 'Google Chrome';
    }
    return /Version\/.*Safari\//.test(ua) ? 'Safari' : '';
  }

  /** The test arrived and still nothing was to be seen: then the system kept it
   *  back, and no page is told so. Where to look, for the system at hand. */
  function testHint() {
    const ua = navigator.userAgent, browser = browserName(), mac = /Mac OS X/.test(ua) && !isIos();
    // Installed, it may be listed under its own name or under the browser's,
    // depending on their versions. Safari on a Mac lists each site by itself.
    const name = isIos() || (installed() && (!browser || browser === 'Safari')) ? 'Hmelj'
      : installed() ? `Hmelj (${browser})`
        : mac && browser === 'Safari' ? location.hostname
          : browser || t('your browser');
    const text = isIos() ? t('Nothing to see? Allow notifications for {name} as banners under Settings › Notifications, and turn off Focus (“Do Not Disturb”).')
      : /Android/.test(ua) ? t('Nothing to see? Allow notifications for {name} under Settings › Apps, and turn off “Do Not Disturb”.')
        : mac ? t('Nothing to see? Allow notifications for {name} under System Settings › Notifications, as banners or alerts on the desktop. Focus (“Do Not Disturb”) has to be off.')
          : /Windows/.test(ua) ? t('Nothing to see? Turn on {name} under Settings › System › Notifications, and turn off “Do not disturb”.')
            : t('Nothing to see? Allow notifications for {name} in the system settings, and turn off “Do Not Disturb”.');
    return text.replace('{name}', () => name);
  }

  let test = null;      // { results: Map(id -> result), seen: Set, over } while the page is open
  let drawing = 0;

  function pageHtml() {
    return `<div class="nt-state" id="nt-state" aria-live="polite"><p class="nt-text">${esc(t('Checking …'))}</p></div>
      <div class="set-section">${esc(t('Your devices'))}</div>
      <div class="nt-devices" id="nt-devices"></div>
      <div class="set-section">${esc(t('When it stays quiet'))}</div>
      <div class="nt-line"><span>${esc(t('Quiet hours, muted folders and holidays are set per account.'))}</span>
        <button type="button" class="btn-sm" id="nt-quiet">${esc(t('Scheduler'))}</button></div>
      <div class="set-section">${esc(t('If nothing arrives'))}</div>
      <ul class="nt-help">
        <li>${esc(t('Computer: the browser has to be running, a window need not be open. Windows and macOS have a switch of their own for the browser’s notifications.'))}</li>
        <li>${esc(t('iPhone and iPad: only with Hmelj on the home screen, from iOS 16.4.'))}</li>
        <li>${esc(t('Android app: allow notifications and background activity. Some makers stop apps to save battery; the guide says where to change that.'))}</li>
      </ul>
      <a class="nt-guide" href="${DOCS_URL}" target="_blank" rel="noopener noreferrer">${iconHtml('external')}<span>${esc(t('Guide with all steps (in German)'))}</span></a>`;
  }

  async function paintState(devices, offline) {
    const host = document.getElementById('nt-state');
    if (!host) return;
    const s = await explain(devices);
    if (!host.isConnected) return;
    host.className = `nt-state ${s.on ? (s.warn.length ? 'is-warn' : 'is-on') : 'is-off'}`;
    host.innerHTML = `<div class="nt-head">
        <span class="nt-ic">${iconHtml(s.on ? 'bell' : 'bell-off')}</span>
        <div class="nt-words"><h3>${esc(t(s.on ? 'Notifications are on for this device' : 'Notifications are off for this device'))}</h3>
          <p class="nt-text">${esc(s.text)}</p></div>
      </div>
      ${offline ? `<p class="nt-warn">${iconHtml('warning')}<span>${esc(t('The server cannot be reached, so this could not be checked.'))}</span></p>` : ''}
      ${s.warn.map((w, i) => `<p class="nt-warn">${iconHtml('warning')}<span>${esc(w.text)}</span>${w.run ? `<button type="button" class="btn-sm" data-warn="${i}">${esc(w.label)}</button>` : ''}</p>`).join('')}
      <div class="nt-actions">
        ${s.action === 'on' ? `<button type="button" class="send-btn" id="nt-on">${esc(t('Turn on'))}</button>` : ''}
        ${s.action === 'settings' ? `<button type="button" class="send-btn" id="nt-android">${esc(t('Open Android settings'))}</button>` : ''}
        ${devices?.length ? `<button type="button" class="${s.on ? 'send-btn' : 'btn-sm'}" id="nt-test">${esc(t('Send test notification'))}</button>` : ''}
        ${s.action === 'off' ? `<button type="button" class="btn-sm" id="nt-off">${esc(t('Turn off on this device'))}</button>` : ''}
      </div>`;
    host.querySelectorAll('[data-warn]').forEach((b) => b.addEventListener('click', () => s.warn[+b.dataset.warn].run()));
    const press = (id, fn) => host.querySelector(id)?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      try { await fn(); } catch (err) { toast(err.message, 6000); }
      await paint();
    });
    press('#nt-on', turnOn);
    press('#nt-off', turnOff);
    press('#nt-android', async () => { window.AndroidPush.openNotificationSettings(); });
    press('#nt-test', runTest);
  }

  async function paintDevices(devices) {
    const host = document.getElementById('nt-devices');
    if (!host) return;
    if (!devices) { host.innerHTML = `<p class="nt-none">${esc(t('Could not load device list'))}</p>`; return; }
    if (!devices.length) { host.innerHTML = `<p class="nt-none">${esc(t('No device gets notifications yet.'))}</p>`; return; }
    const mine = await deviceId();
    if (!host.isConnected) return;
    const sorted = [...devices].sort((a, b) => (b.id === mine) - (a.id === mine));
    host.innerHTML = sorted.map((d) => {
      const note = deviceNote(d);
      const r = test?.results.get(d.id);
      const seen = !!test?.seen.has(d.id);
      const tn = r ? testNote(d, r, seen, test.over) : null;
      const hint = tn && seen && d.id === mine && !inApp() ? testHint() : '';
      return `<div class="nt-dev" data-id="${escAttr(d.id)}" data-no-i18n>
        <span class="nt-dev-ic">${iconHtml(d.type === 'app' || d.type === 'fcm' ? 'mail' : 'globe')}</span>
        <div class="nt-dev-text"><div class="nt-dev-name">${esc(describe(d))}${d.id === mine ? `<span class="nt-mine">${esc(t('this device'))}</span>` : ''}</div>
          ${tn ? `<div class="nt-test is-${tn.cls}">${iconHtml(tn.icon)}<span>${esc(tn.text)}</span></div>${hint ? `<div class="nt-dev-note nt-hint">${esc(hint)}</div>` : ''}`
            : `<div class="nt-dev-note${note.bad ? ' is-bad' : ''}">${esc(note.text)}</div>`}</div>
        <button type="button" class="icon-btn nt-remove" title="${escAttr(t('Remove'))}" aria-label="${escAttr(`${t('Remove')}: ${describe(d)}`)}">${iconHtml('delete')}</button>
      </div>`;
    }).join('');
    host.querySelectorAll('.nt-remove').forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('.nt-dev').dataset.id;
      // Another device is not asked: it registers again the next time Hmelj is
      // opened there. Said before, not found out afterwards.
      if (id !== mine && !await Dialog.confirm(
        `${describe(devices.find((d) => d.id === id))}\n\n${t('This device gets no notifications until Hmelj is opened on it again: then it puts itself back on the list. To keep it off, log out of Hmelj on that device.')}`,
        { title: t('Remove device from the list?'), okLabel: t('Remove'), danger: true })) return;
      b.disabled = true;
      try {
        // Taking this very device off the list means "not here": without
        // turnOff() the next start would register it again.
        if (id === mine) await turnOff(); else await API.pushUnsubscribe(id);
        toast(t('Device removed'));
      } catch (e) { toast(`${t('Remove failed')}: ${e.message}`, 6000); }
      await paint();
    }));
  }

  /** Both halves of the page from one answer of the server. */
  async function paint() {
    const turn = ++drawing;
    if (!document.getElementById('nt-state')) return;
    const devices = await API.pushSubscriptions().catch(() => null);
    if (turn !== drawing) return;
    await paintState(devices, !devices);
    await paintDevices(devices);
  }

  /** Sends one to every device, then listens for a while which of them say
   *  that it arrived. */
  async function runTest() {
    const r = await API.pushTest();
    const mine = { results: new Map(r.results.map((x) => [x.id, x])), seen: new Set(), over: false };
    test = mine;
    const devices = await API.pushSubscriptions().catch(() => null);
    const open = () => test === mine && document.getElementById('nt-devices');
    await paintDevices(devices);
    const until = Date.now() + 15000;
    while (open() && Date.now() < until && r.results.some((x) => ['accepted', 'sent', 'waiting'].includes(x.status) && !mine.seen.has(x.id))) {
      await sleep(1000);
      const seen = (await API.pushTestStatus(r.testId).catch(() => null))?.seen || [];
      if (seen.length === mine.seen.size) continue;
      mine.seen = new Set(seen);
      if (open()) await paintDevices(devices);
    }
    mine.over = true;
  }

  /** The page itself, into Settings' body (settings.js#renderTab). */
  function renderPage(host, { openTab }) {
    test = null;
    host.innerHTML = pageHtml();
    host.querySelector('#nt-quiet').addEventListener('click', () => openTab('scheduler'));
    return paint();
  }

  // Coming back from Android's settings, or from allowing the page in the
  // browser: the open page shows how things are now.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.getElementById('nt-state') && !test) ensure().then(paint, paint);
  });

  /* ---------- called by the Android app ---------- */

  /** Firebase replaced this device's token while the page is open (with it
   *  closed the app uploads it itself, PushTokenWorker). Also called after every
   *  subscribe(), and by a build with Firebase on a server without. */
  window.onCodexaPushToken = async (token) => {
    if (!token || transport() !== 'fcm' || !wanted()) return;
    try {
      await API.pushSubscribe({ type: 'fcm', token, installId: bridgeState()?.installId }, navigator.userAgent);
      store.set(FCM_TOKEN_KEY, token);
      active = true;
    } catch (e) { console.warn('Re-registering rotated FCM token failed:', e); }
  };

  return {
    boot, ensure, recheck, turnOn, turnOff, logout, explain, testHint, renderPage, transport, deviceId,
    get active() { return active; },
    get wanted() { return wanted(); },
  };
})();
