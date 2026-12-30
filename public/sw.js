// Hmelj — service worker
// Strategy:
//  - App shell (HTML/CSS/JS/icons): network-first, fall back to cache when offline.
//    Network-first keeps self-hosted tweaking painless (edit a file, refresh, see it).
//  - /api/*: network only, and it stays that way. Mail data IS cached offline —
//    but in IndexedDB, in the page (public/js/offlineDb.js), not here. That is
//    deliberate: the Android shell usually points at a plain-http LAN address,
//    which is not a secure context, so on the device most likely to be offline
//    there is no service worker at all and a cache living here would simply not
//    exist. What this branch contributes is the SIGNAL — the X-Hmelj-Offline
//    503 below is how api.js tells "nothing answered" from "the server said no",
//    and it is what makes it reach for the offline store.
const VERSION = 'hmelj-202612310055';
const SHELL = [
  '/',
  '/index.html',
  '/message.html',
  '/login.html',
  '/css/app.css',
  '/js/i18n.js',
  '/js/connection.js',
  // Offline mode's three modules. They must be in the shell cache for the same
  // reason connection.js is: without them the app loads and then cannot read a
  // single cached message, which is precisely the situation they exist for.
  '/js/searchSyntax.js',
  '/js/senderFolders.js',
  '/js/listMore.js',
  '/js/listSort.js',
  '/js/settingLimits.js',
  '/js/offlineDb.js',
  '/js/ownWrites.js',
  '/js/offline.js',
  '/js/offlineAll.js',
  '/js/outbox.js',
  '/i18n/en.json',
  '/i18n/de.json',
  '/i18n/fr.json',
  '/i18n/sl.json',
  '/js/bigBody.js',
  '/js/api.js',
  '/js/dialog.js',
  '/js/timeField.js',
  // Was missing until 2026-08-31 — a pre-existing gap found while adding
  // calendar.js below. app.js calls ScheduleUtil.ensureHolidaysLoaded() during
  // its notification setup, so offline this was an undefined global on a path
  // that runs for everyone, not a missing feature.
  '/js/scheduleUtil.js',
  '/js/messageFrame.js',
  '/js/messageZoom.js',
  '/js/mailHtml.js',
  '/js/messageFind.js',
  '/js/attachmentViewer.js',
  '/js/oauth.js',
  // Read by the contacts importer's field mapper (settings.js) at call time,
  // but a global script all the same — missing offline it is an undefined
  // global the moment somebody opens Settings and picks a file.
  '/js/csv.js',
  '/js/contactDraft.js',
  '/js/settings.js',
  '/js/analytics.js',
  '/js/tasks.js',
  '/js/proofread.js',
  '/js/plainText.js',
  '/js/draftFate.js',
  '/js/compose.js',
  // Before app.js, which calls Calendar.init() at boot: a missing precache
  // entry means the global is undefined offline and the whole app dies on that
  // line, not just the calendar.
  '/js/eventTime.js',
  '/js/inviteStatus.js',
  '/js/fromAddress.js',
  '/js/fromPicker.js',
  '/js/calendarDrag.js',
  '/js/calendar.js',
  '/js/shortcuts.js',
  '/js/accountSwitcher.js',
  '/js/runFilters.js',
  '/js/logout.js',
  '/js/dragMove.js',
  '/js/singlePane.js',
  '/js/viewUrl.js',
  '/js/composeGuards.js',
  '/js/unreadFirst.js',
  '/js/returned.js',
  '/js/folderDialogs.js',
  '/js/advancedSearch.js',
  '/js/notifications.js',
  '/js/appUpdate.js',
  '/js/app.js',
  // Every icon in public/images. They are in the shell rather than left to
  // runtime caching because a runtime-cached file is only there after it has
  // been fetched once, and offline that first fetch is the one that fails —
  // the rail, the folder column, the list, the menus, the composer and
  // Settings are all reachable offline, and a missing mask is a blank square.
  // ONE list, each name once: cache.addAll() rejects the whole install when a
  // URL appears twice, which would leave every client on the old version
  // without a word (test/client-scripts-load-test.mjs checks both).
  ...[
     'alert', 'align-center', 'align-left', 'align-right', 'all-inboxes', 'analytics', 'archive',
     'arrow-down', 'arrow-left', 'arrow-up', 'attachment', 'bell', 'bell-off', 'calendar', 'check', 'chevron-down',
     'chevron-left', 'chevron-right', 'chevron-up', 'close', 'cloud', 'code', 'collapse-all', 'compose',
     'contacts', 'copy', 'delete', 'download', 'enlarge', 'eraser', 'expand-all', 'external', 'eye', 'file',
     'filter', 'folder', 'folder-plus', 'format', 'forward', 'globe', 'image', 'inbox', 'indent', 'key',
     'layout', 'link', 'list', 'list-bullet', 'list-numbered', 'logout', 'mail', 'mail-open', 'maximize',
     'minimize', 'minus', 'more', 'move', 'mute', 'offline', 'open-with', 'outbox', 'outdent', 'plain-text',
     'plus', 'quote', 'read', 'reading', 'receipt', 'refresh', 'reply', 'reply-all', 'restore', 'save',
     'search', 'select', 'send', 'settings', 'shield', 'sidebar', 'signature', 'smile', 'snooze', 'spam',
     'star', 'star-filled', 'storage', 'subject-rules', 'sun', 'text-size', 'theme', 'trash', 'tune', 'unread',
     'unread-first', 'user', 'user-plus', 'view', 'warning', 'wifi-off',
  ].map((n) => `/images/${n}.svg`),
  // The bundled UI font. Without it an offline start falls back to the OS
  // font for the whole session and the layout shifts once the network returns.
  '/fonts/instrument-sans-latin-wght-normal.woff2',
  '/fonts/instrument-sans-latin-ext-wght-normal.woff2',
  '/images/logo-hopfen.svg',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  // The transparent logo variant — the login card and the no-mailbox empty
  // state both draw it, and both are reachable offline.
  '/icons/icon-mark.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

// What this browser has been told so far (see "Web Push" below). Not part of
// the app shell, so an update must not throw it away with the old one.
const PUSH_STATE = 'hmelj-push-state';

const NAVIGATE_PATIENCE_MS = 1500;
const PAGES = ['/', '/index.html', '/message.html', '/login.html'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== PUSH_STATE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/**
 * "Nothing answered" wearing a perfectly good HTTP response.
 *
 * When the origin is down, a proxy in front of it answers for it: Cloudflare's
 * 52x/530 ("Web Server Is Down", "Origin Is Unreachable", DNS 1016), nginx's
 * 502/504. Those are not transport failures — `fetch` RESOLVES, with a real
 * status and an HTML error page — so every offline check that keyed off a
 * rejected fetch sailed straight past them. On a phone that meant the app
 * showed Cloudflare's error page instead of the saved mail sitting right there
 * in IndexedDB, and api.js read the response as proof the server was UP.
 *
 * Hmelj's own errors are always JSON (`res.status(...).json({error})`,
 * without exception — including the meaningful 503 the spell checker returns
 * when it has no dictionaries). So a 5xx that is not JSON did not come from
 * Hmelj, whatever it says. That test needs no list of proxy status codes and
 * cannot swallow a real answer from the app.
 */
function originUnreachable(res) {
  if (res.status < 500) return false;
  return !(res.headers.get('Content-Type') || '').includes('json');
}

/** What api.js reads as "the server could not be reached" — see its
 *  _offlineAnswer, which then serves the request from the offline store. */
function offlineStandIn() {
  return new Response(JSON.stringify({ error: 'No connection to the Hmelj server' }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json',
      // Marks this as "nothing answered", not "the server said 503".
      // public/js/api.js keys the app's whole offline state off it — a
      // real 503 from a live server must NOT be read as being offline.
      'X-Hmelj-Offline': '1',
    },
  });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;

  // The live event stream stays open for as long as the page does. Answered
  // from here it would keep this worker busy that whole time, and an update
  // would wait behind it (skipWaiting waits for pending fetches to finish).
  if (url.pathname === '/api/events') return;

  // Mail data: network only, structured offline error.
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(
      fetch(e.request)
        .then((res) => (originUnreachable(res) ? offlineStandIn() : res))
        .catch(offlineStandIn),
    );
    return;
  }

  // The way back from a login elsewhere (OIDC, a mailbox's own sign-in) carries a
  // one-time code: only the server can answer it, never a copy of the last one.
  if (/^\/(auth|oauth)\//.test(url.pathname)) return;

  // Shell & static: network-first with cache fallback. A page is kept under its
  // path alone: what follows the "?" says where to go, not which page it is.
  const page = PAGES.includes(url.pathname);
  const asked = fetch(e.request).then((res) => {
    if (res.ok && (page || e.request.mode !== 'navigate')) {
      const copy = res.clone();
      e.waitUntil(caches.open(VERSION).then((c) => c.put(page ? url.pathname : e.request, copy)).catch(() => {}));
    }
    return res;
  });
  asked.catch(() => {}); // it may fail after the copy was handed out
  if (e.request.mode === 'navigate') e.waitUntil(asked.catch(() => {}));
  e.respondWith((async () => {
    // The page itself, from a server that is there but takes its time: the copy
    // of last time. Only for the page, whose scripts carry their version and are
    // in the browser's own cache already — anything else has nothing to tell an
    // old file from a new one by.
    if (page && e.request.mode === 'navigate') {
      const slow = new Promise((resolve) => setTimeout(resolve, NAVIGATE_PATIENCE_MS));
      if (!await Promise.race([asked, slow]).catch(() => true)) {
        const copy = await (await caches.open(VERSION)).match(url.pathname);
        if (copy) return copy;
      }
    }
    try {
      const res = await asked;
      if (res.ok) return res;
      // A proxy's error page is not the application. Serving it would replace a
      // working offline app with somebody else's "this site is down" screen —
      // which is exactly what happened. Fall through to the cache instead.
      if (!originUnreachable(res)) return res;
    } catch { /* transport failure — the cache is the answer either way */ }
    // ignoreSearch for everything, not just '/': the app shell now loads its
    // scripts with a ?v= version stamp (see server/index.js), and the URLs
    // pre-cached in SHELL carry no query. Without this, going offline would
    // find no cached match for a versioned URL and the app would fail to
    // load at all — from a cache that has the file.
    const cached = await caches.match(e.request, { ignoreSearch: true });
    return cached
      || (e.request.mode === 'navigate' ? caches.match('/index.html') : Response.error());
  })());
});

/** App-icon badge (dock/taskbar/home screen). Nothing in this app used the
 * Badging API before, which is why an installed PWA's icon never showed a
 * count at all — and why the count could never be corrected while the app was
 * closed, since only a live page was updating anything. `total` comes from the
 * push payload (server/push.js); a non-number means the sender didn't include
 * one, so leave whatever's there rather than wrongly clearing it. */
async function setBadge(total) {
  if (typeof total !== 'number') return;
  try {
    if (total > 0) await self.navigator.setAppBadge?.(total);
    else await self.navigator.clearAppBadge?.();
  } catch { /* unsupported, or not installed — never worth failing a push over */ }
}

// ---------- Web Push (new-mail notifications, see server/push.js) ----------
// Delivered here independent of whether any Hmelj window/tab is even open —
// that's the entire point over the older foreground-only notifier in
// app.js. Payload shape: {title, body, icon, tag, test, data:{accountId, folder, uid}}
// — `test` (top-level, separate from `data`) marks Settings' "Send test
// notification", see the focused-check below. `sentAt`/`staleAfterMs`/
// `staleBody` are the late-delivery handling immediately below.

// How late a push has to be before it's treated as a replay of something
// that happened while this device was away rather than as news. The server
// sends its own answer (its push TTL plus slack, so raising that one knob
// moves both ends — see config.pushTtlSeconds); this is only the fallback
// for a push from a server predating that. Rough by nature either way: the
// browser and the server each stamp their own clock here, which is why the
// slack exists, and the only thing it decides between is the real
// notification or a single "while you were away" line.
const STALE_PUSH_MS = 20 * 60e3;

/* ---------- nothing lost, nothing twice ----------
 * Every notification carries its number in this login's journal (`seq`) and the
 * number of the one before it (`prev`, see server/pushJournal.js). The last
 * number seen here is kept, so a push whose predecessor never arrived — the
 * push service dropped it, folded several into one, or this browser was closed
 * for longer than it keeps them — is noticed, and what is missing is fetched
 * from the server, which only returns mail that is still unread. app.js moves
 * the number forward whenever the message list is on screen
 * (Notifications.markSeen): what somebody has had in front of them is not
 * announced to them afterwards.
 */
async function lastSeq() {
  try { return Number(await (await (await caches.open(PUSH_STATE)).match('/seq'))?.text()) || 0; } catch { return 0; }
}
async function storeSeq(seq) {
  try {
    if (seq > await lastSeq()) await (await caches.open(PUSH_STATE)).put('/seq', new Response(String(seq)));
  } catch { /* storage refused: catching up is off, everything else works */ }
}

/** `{ events, news }` from the server, or null when it cannot be asked (no
 *  connection, no session). It gets a few seconds: the notification in hand is
 *  waiting for the answer. */
async function fetchMissed(since, current) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch(`/api/push/missed?since=${since}&current=${current}`, { signal: ctl.signal }).finally(() => clearTimeout(timer));
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

/** Tells the server that a test notification really is on this screen — the
 *  only honest answer to "did it work?" (server/push.js#sendTest). */
async function ackTest(testId) {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (sub) await apiPost('/api/push/ack', { testId, endpoint: sub.endpoint });
  } catch { /* Settings then says it was accepted but not confirmed */ }
}

function showPush(data, { silent = false } = {}) {
  return self.registration.showNotification(data.title || 'Hmelj', {
    body: data.body || '',
    icon: data.icon || '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: data.tag,
    silent,
    // Without this, a second notification reusing the same `tag` (the
    // test button always does — 'hmelj-test' every time; real mail never
    // does, each message has its own uid-based tag) silently replaces the
    // first in the tray with no new alert/heads-up, so repeat presses
    // after the first one can look like they simply stopped arriving.
    // Pointless (and contradictory) when we've deliberately gone silent —
    // and without a tag, which some browsers refuse outright.
    renotify: !silent && !!data.tag,
    ...(data.sentAt ? { timestamp: Number(data.sentAt) } : {}),
    data: data.data || {},
    // Mark as read / Delete — see the notificationclick handler below.
    // Titles arrive already translated into the recipient's own Hmelj
    // language (server/sync.js#notificationActions): nothing of ours is
    // running on this device to translate them afterwards, and I18n isn't
    // loaded in a service worker anyway.
    //
    // Rendered as real buttons by Chrome/Edge (desktop and Android, tab or
    // installed PWA). Firefox and iOS Safari have never implemented
    // notification actions — they ignore this array silently, leaving the
    // default tap-to-open there, which is why the native Android app builds
    // its own buttons from the same payload instead of relying on this.
    actions: data.actions || [],
  });
}

// One at a time: several queued pushes arrive together, and each decides from
// what the one before it has just written.
let pushQueue = Promise.resolve();

self.addEventListener('push', (e) => {
  let data = {};
  // A payload that won't parse still has to end in a visible notification —
  // see the userVisibleOnly note below.
  try { data = e.data ? e.data.json() : {}; } catch { data = {}; }
  const done = pushQueue.then(() => handlePush(data));
  pushQueue = done.catch(() => {});
  e.waitUntil(done);
});

async function handlePush(data) {
  // Any open Hmelj window/tab — focused or just sitting in a background
  // tab — gets told to quietly refresh its own counts/badges right now
  // (reconcileMessages/reconcileFolders, see the 'hmelj-refresh' listener
  // in app.js) instead of waiting on its own ~15s poll to eventually
  // notice.
  const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of clientsList) c.postMessage({ type: 'hmelj-refresh' });

  // A push the push service was holding for us while this browser wasn't
  // running (see server/push.js's TTL/topic) can still arrive minutes
  // late, and when several were queued they all land at once — the
  // "switched the laptop on and Firefox replayed everything I already
  // read on my phone" report. Those are answered with ONE collapsed
  // entry (fixed tag, so the whole burst folds into a single tray item,
  // silent, no repeated alert) rather than a wall of stale mail, and the
  // badge is re-read from the server rather than trusted from a payload
  // that was composed before any of it was read. `test` pushes are never
  // treated this way — the whole point of that button is to see the real
  // thing arrive.
  const sentAt = Number(data.sentAt) || 0;
  const staleAfter = Number(data.staleAfterMs) || STALE_PUSH_MS;
  // A CALENDAR reminder is never collapsed. The collapse exists because a
  // burst of stale mail notifications is noise standing for mail that is
  // still in the mailbox; a stale reminder is different in both halves —
  // there is never a burst of them (the server already refuses to send one
  // whose moment has passed, see server/calendarReminders.js), and folding
  // one into "New mail arrived while you were away" would be actively wrong.
  const isCalendar = data.kind === 'calendar';
  const stale = !data.test && !data.badgeOnly && !isCalendar && sentAt > 0 && Date.now() - sentAt > staleAfter;

  // The launcher/dock/home-screen badge, straight from the payload — this
  // is the only thing that can keep it correct while the app is CLOSED
  // (nothing else runs then), and it's what lets the badge go DOWN after
  // mail is read somewhere else, not just up when mail arrives.
  // Mail's unread count, and only mail's: a calendar reminder carries no
  // unreadTotal and must not be able to blank the badge by omission.
  if (!isCalendar) await setBadge(data.unreadTotal);
  if (stale) {
    await refreshBadgeFromServerThrottled();
    if (data.seq) await storeSeq(Number(data.seq));
    // No action buttons here deliberately: this stands for an unknown
    // number of messages the way the "N more" summary does, and a Delete
    // on a notification that may be hours old and already dealt with
    // elsewhere is the one action you can't take back.
    return self.registration.showNotification('Hmelj', {
      body: data.staleBody || 'New mail arrived while you were away',
      icon: data.icon || '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: 'hmelj-away',
      renotify: false,
      silent: true,
      data: { accountId: data.data?.accountId },
    });
  }

  // IMPORTANT: every path out of this handler from here on must call
  // showNotification(). Chrome enforces userVisibleOnly — a push that
  // shows nothing burns budget, surfaces the "This site has been updated
  // in the background" notification instead, and after repeated offences
  // REVOKES the subscription outright. That is a real candidate for
  // "notifications worked for a while and then silently stopped."
  //
  // This used to return early whenever any client reported .focused, to
  // avoid a redundant popup over a window you're already looking at. Two
  // problems: it was by far the most frequent path (so it burned budget
  // constantly), and `focused` is unreliable on Android — a PWA the user
  // isn't actually looking at can still report focused after a resume, so
  // real mail was silently swallowed. Now a focused client only makes the
  // notification silent rather than suppressing it.
  const focused = !data.test && clientsList.some((c) => c.focused);
  const seq = Number(data.seq) || 0;
  const seen = seq ? await lastSeq() : 0;
  let silent = focused;
  let gapOpen = false;
  if (seq && seen && !data.test) {
    if (seq <= seen) {
      // Told already, or on screen in the meantime. It still has to show
      // something (above) — the same tag, so it takes the old one's place.
      silent = true;
    } else if (Number(data.prev) > seen || Date.now() - sentAt > 2 * 60e3) {
      const missed = await fetchMissed(seen, seq);
      for (const m of missed?.events || []) await showPush(m.payload, { silent: true });
      // Read on another device while this was under way.
      if (missed && !missed.news) silent = true;
      // Could not ask: the number stays where it is, so the next push asks again.
      gapOpen = !missed && Number(data.prev) > seen;
    }
  }
  await showPush(data, { silent });
  if (seq && !gapOpen) await storeSeq(seq);
  if (data.testId) await ackTest(data.testId);
}

/** One registration at a time, together with every open page: the lock is the
 *  one of notifications.js#exclusive, and so are its two limits. */
async function registerAlone(fn) {
  const limited = () => Promise.race([fn(), new Promise((r) => setTimeout(r, 30000))]);
  if (!self.navigator.locks) return limited();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 65000);
  return self.navigator.locks.request('hmelj-push', { signal: ctl.signal }, () => { clearTimeout(timer); return limited(); });
}

/**
 * The browser rotated this device's push subscription out from under us.
 *
 * This happens on its own — certificate/quota churn in the push service, a
 * profile restore, a browser update — and there was no handler at all, so the
 * server kept its now-dead endpoint, every notification to it failed, it got
 * pruned as gone, and this device silently never received another one. The
 * page-side Notifications.ensure() repairs it on the next load; this repairs
 * it immediately, without needing the app to be opened.
 *
 * `newSubscription` is populated by some browsers and not others, so this
 * subscribes again itself: with the key the server uses NOW, and with the old
 * subscription's own when the server cannot be asked. The endpoint it replaces
 * goes along, or the dead one would stay in the device list until a push to it
 * failed.
 *
 * Chrome (138 and later) also sends this, with both subscriptions empty, the
 * moment a permission that had been taken away is given again. That is just
 * when the page registers as well: whoever gets the lock second takes what
 * the first one made.
 */
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(registerAlone(async () => {
    try {
      const have = await self.registration.pushManager.getSubscription();
      let sub = e.newSubscription || (have?.endpoint !== e.oldSubscription?.endpoint ? have : null);
      if (!sub) {
        const session = await fetch('/api/session', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        // Nobody is logged in here any more: this device is nobody's.
        if (session && !session.loggedIn) return;
        const key = session?.vapidPublicKey || e.oldSubscription?.options?.applicationServerKey;
        if (key) sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      if (!sub) return;
      await apiPost('/api/push/subscribe', { subscription: sub.toJSON(), ua: self.navigator.userAgent, replaces: e.oldSubscription?.endpoint });
    } catch { /* no session, or offline — Notifications.ensure() catches it on the next page load */ }
  }).catch(() => { /* the lock was not to be had: likewise */ }));
});

/** Same request shape public/js/api.js's flags()/deleteMsgs() build —
 * same-origin fetch sends the session cookie automatically, no auth
 * plumbing needed here. */
async function apiPost(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
}

async function refreshOpenClients() {
  const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of clientsList) c.postMessage({ type: 'hmelj-refresh' });
}

/** As refreshBadgeFromServer, but at most once every half minute: a queued
 * burst of stale pushes is delivered all at once, and they all want the same
 * one number. */
let lastBadgeRefresh = 0;
async function refreshBadgeFromServerThrottled() {
  if (Date.now() - lastBadgeRefresh < 30e3) return;
  lastBadgeRefresh = Date.now();
  return refreshBadgeFromServer();
}

/** Re-read the authoritative unread total and apply it to the app badge. */
async function refreshBadgeFromServer() {
  try {
    const res = await fetch('/api/unread');
    if (!res.ok) return;
    await setBadge((await res.json()).total);
  } catch { /* offline — the next push or page load fixes it */ }
}

/** The open window a notification can be handed to, if any. Only the app itself
 *  listens for it: a message in a window of its own and the login page are Hmelj
 *  windows too, and a tap that ended in one of them did nothing at all. */
async function appWindow() {
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return list.find((c) => /^\/(index\.html)?$/.test(new URL(c.url).pathname));
}

/** Focus an already-open Hmelj window and hand it the message to open, or
 * open a fresh one that'll do the same once it boots (see the
 * msgAccount/msgFolder/msgUid handling at the bottom of app.js). This is
 * the default tap behavior, and — on platforms without action-button
 * support (notably iOS Safari) — the ONLY behavior. */
async function openOrFocusMessage(accountId, folder, uid) {
  const target = await appWindow();
  if (target) {
    target.postMessage({ type: 'hmelj-open-message', accountId, folder, uid });
    return target.focus();
  }
  const params = new URLSearchParams();
  if (accountId) params.set('msgAccount', accountId);
  if (folder) params.set('msgFolder', folder);
  if (uid) params.set('msgUid', uid);
  return self.clients.openWindow('/?' + params.toString());
}

/** A calendar reminder's tap targets: snooze it, or open the calendar. There is
 *  deliberately no "dismiss" — closing the notification already is that, and an
 *  action that does nothing but close is a button people press expecting more. */
async function handleCalendarClick(action, data) {
  if (action === 'snooze') {
    try {
      await apiPost('/api/calendar/snooze', {
        calendarId: data.calendarId, uid: data.uid, start: data.start, minutes: 5,
      });
      return; // no window needs to open for this
    } catch {
      // Offline, most likely. Falling through to opening the app is better
      // than a tap that silently does nothing.
    }
  }
  const target = await appWindow();
  if (target) {
    target.postMessage({ type: 'hmelj-open-calendar', ...data });
    return target.focus();
  }
  return self.clients.openWindow('/?view=calendar');
}

/** A follow-up reminder (server/followUps.js) or a scheduled message that failed
 *  (server/scheduledSend.js): bring the app up on that list. An open window is
 *  told rather than replaced, the same way the calendar reminder above does it,
 *  so whatever the user was doing survives. `view`: 'followup' | 'scheduled'. */
async function openView(view) {
  const target = await appWindow();
  if (target) {
    target.postMessage({ type: `hmelj-open-${view}` });
    return target.focus();
  }
  return self.clients.openWindow(`/?view=${view}`);
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  const { accountId, folder, uid, messageId } = data;
  const action = e.action; // '' for a plain tap; 'read'/'delete'/'snooze' for the action buttons above
  e.waitUntil((async () => {
    if (data.kind === 'calendar') return handleCalendarClick(action, data);
    if (data.kind === 'followup') return openView('followup');
    if (data.kind === 'scheduled') return openView('scheduled');
    if ((action === 'read' || action === 'delete') && folder && uid !== undefined) {
      try {
        // Only when we actually have one: '?account=undefined' is not the same
        // as leaving it off (the server would look for an account by that id
        // and 400), and the "N more" summary push carries no accountId.
        const acct = accountId ? '?account=' + encodeURIComponent(accountId) : '';
        // The message may have moved since: with its Message-ID the server finds it,
        // and leaves alone whatever has that uid by now.
        if (action === 'read') {
          await apiPost(`/api/messages/${encodeURIComponent(folder)}/flags${acct}`, { uids: [uid], messageId, add: ['\\Seen'], remove: [] });
        } else {
          await apiPost(`/api/messages/${encodeURIComponent(folder)}/delete${acct}`, { uids: [uid], messageId });
        }
        // Handling the action from the tray changed the unread count, and
        // with no window open nothing else would correct the badge — it would
        // sit one too high until the app was next opened. /api/unread is the
        // same authoritative number the page uses (server/unread.js).
        await refreshBadgeFromServer();
        return refreshOpenClients(); // done entirely in the background — no window needs to open for this to work
      } catch (err) {
        // Most likely this device is offline right now (same-origin fetch
        // already carries the session cookie automatically, so auth isn't
        // the likely failure). Rather than silently lose the action, fall
        // through to opening/focusing the app instead — its own
        // online/offline handling can pick this up once connectivity is
        // back, instead of the tap just doing nothing with no feedback.
      }
    }
    return openOrFocusMessage(accountId, folder, uid);
  })());
});
