// Hmelj — offline reads: what gets cached, what comes back when the server is
// unreachable, and the background prefetch that puts mail there before it is
// needed.
//
// The shape of the whole thing is one idea: **every GET that succeeds is
// remembered under its own URL, and every GET that fails because nothing
// answered is served from that memory instead.** That single hook in api.js is
// what makes boot(), loadMessages(), showSingleMessage(), loadFolders(), the
// calendar, contact autocomplete and message.html all work offline without one
// line changing at any of their call sites.
//
// Two things that hook alone can't do, and which live here too:
//
//   - **Mail you never opened.** A passive cache only ever holds what you
//     already read online, which is precisely not what "open my email offline"
//     means. So there is a prefetcher: while online and idle it walks the newest
//     N messages per account and pulls their bodies down.
//   - **A view the cache has never seen** — page 3 of a folder, a search typed
//     while offline. Those are answered from the `envelopes` store instead, by
//     building the list locally. Such an answer is labelled, never passed off as
//     the server's.
//
// An account can also be kept whole on this device, every message of it instead
// of the newest N. That run is in offlineAll.js; what this file knows of it is
// wholeAccounts(): their mail is not subject to the limits below, and a list of
// theirs is always built here, because here is all of it.
//
// Policy only. The IndexedDB mechanics are in offlineDb.js; queued WRITES and
// the overlay they impose on these reads are in outbox.js.
const Offline = (() => {
  const USER_KEY = 'hmelj-offline-user';
  const DEVICE_SETTINGS_KEY = 'hmelj-device-settings'; // shared with app.js's loadDeviceSettings()

  // Defaults duplicated from server/store.js's DEFAULT_SETTINGS on purpose:
  // this module runs before boot() has read any settings at all (message.html
  // never reads them), and a prefetcher that silently does nothing because the
  // settings object wasn't there yet is worse than one with a sane default.
  const DEFAULTS = {
    offlineEnabled: true,
    offlineMessages: 300,   // newest messages per account whose bodies are kept
    offlineAttachments: false,
    offlineMaxMb: 250,
  };

  // Per-message ceilings for inlined inline images. A newsletter with a 6 MB
  // hero image is not worth six ordinary messages' worth of the cache.
  const INLINE_MAX_ONE = 512 * 1024;
  const INLINE_MAX_TOTAL = 2 * 1024 * 1024;
  // Prefetch pacing. Every number here was made smaller after a first run
  // showed why it matters: a self-hosted Hmelj answers a /bodies request by
  // going to IMAP for each message in it, so a big batch occupies the server —
  // and one of the browser's handful of connections to it — for a long time.
  // The visible result was /api/sync-now and the SSE stream timing out behind
  // the prefetcher, the connection reading as down, and the app refreshing
  // itself every few seconds. A background nicety must never be able to do
  // that, so: small batches, real gaps, a timeout, and a long stand-down at the
  // first sign the server is struggling.
  const BODY_BATCH = 5;             // uids per /bodies request
  const PREFETCH_PAUSE_MS = 1500;   // between batches
  const BODIES_TIMEOUT_MS = 20000;  // give up on one batch rather than hold a connection
  const PASS_MIN_GAP_MS = 60000;    // between whole passes
  const STAND_DOWN_MS = 5 * 60000;  // after a failure or a timeout
  const QUIET_MS = 3000;            // how long since the app's last request counts as idle
  const QUIET_MAX_WAIT_MS = 20000;  // …but never wait longer than this to start a batch

  let user = null;
  let ready = null;           // Promise<boolean> — the bindUser handshake
  let lastHits = null;        // the last list built here: its pages are cut from it
  let held = new Map();       // "user\0account\0folder\0" -> its saved rows (heldRows)
  let heldTimer = null;
  const HELD_MS = 3 * 60000;
  const envelopesChanged = () => { lastHits = null; held = new Map(); };

  /* ---------- small helpers ---------- */

  function deviceSettings() {
    try { return SettingLimits.repairAll({ ...DEFAULTS, ...JSON.parse(localStorage.getItem(DEVICE_SETTINGS_KEY) || '{}') }); }
    catch { return { ...DEFAULTS }; }
  }
  function enabled() { return deviceSettings().offlineEnabled !== false; }
  function currentUser() {
    if (user) return user;
    try { user = localStorage.getItem(USER_KEY) || null; } catch { user = null; }
    return user;
  }
  const path = (url) => String(url).split('?')[0];
  /** Epoch ms, or 0 — never NaN. NaN would poison every sort this field is read
   *  by (the local list builder, the prefetcher's newest-first walk, eviction's
   *  oldest-first one) and would do it silently. */
  const dateMs = (d) => { const t = d ? new Date(d).getTime() : 0; return Number.isFinite(t) ? t : 0; };
  const query = (url) => new URLSearchParams(String(url).split('?')[1] || '');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * Bind the cache to a Hmelj login. Called from boot() the moment a session is
   * known, and from nowhere else — until it has run, every entry point below is
   * a no-op, which is what keeps a logged-out or never-booted device from
   * accumulating anything.
   */
  function init(username) {
    if (!username) return Promise.resolve(false);
    user = String(username);
    // Before bindUser, which may be about to wipe the store because the last
    // person to use this device was someone else: a wipe cannot reach what is
    // still in memory.
    envelopesChanged();
    try { localStorage.setItem(USER_KEY, user); } catch { /* private mode */ }
    ready = OfflineDb.bindUser(user).then((ok) => {
      if (ok) OfflineDb.requestPersistence(); // fire-and-forget; a refusal is fine
      return ok;
    });
    return ready;
  }

  /** Everything gone — logout, a different user, or the Settings button. */
  async function wipe() {
    envelopesChanged();
    tried.clear();
    await OfflineDb.wipe();
    window.OwnWrites?.clear();
    try { localStorage.removeItem(USER_KEY); } catch {}
    user = null;
    ready = null;
  }

  /** "Delete saved mail" in Settings: the mail, and only the mail. What is
   *  waiting in the outbox is not a copy of anything, and the session and the
   *  account list are what the next download starts from. An account kept whole
   *  no longer is: otherwise all of it would be on its way back at once. */
  async function clearMail() {
    tried.clear();
    await OfflineDb.deleteByPrefix('meta', OfflineDb.k('whole', currentUser(), ''));
    for (const s of ['lists', 'envelopes', 'texts', 'bodies', 'bodyIndex']) await OfflineDb.clear(s);
    for (const p of ['/api/thread/', '/api/message/']) await OfflineDb.deleteByPrefix('kv', OfflineDb.k(currentUser(), p));
    envelopesChanged();
  }

  /* ---------- accounts kept whole (offlineAll.js) ---------- */

  const wholeKey = (account) => OfflineDb.k('whole', currentUser(), account);
  /** Asked in the middle of a pass as well: from the moment somebody wants all of
   *  an account, the pass and offlineAll.js would load the same messages twice. */
  const isWhole = async (account) => !!await OfflineDb.get('meta', wholeKey(account));
  /** Map account -> what offlineAll.js has noted about it. */
  async function wholeAccounts() {
    const rows = await OfflineDb.getAllByPrefix('meta', OfflineDb.k('whole', currentUser(), ''));
    return new Map(rows.map((r) => [r.account, r]));
  }

  /** Whether everything this list could show is on this device: then it is built
   *  here, rather than taken from a saved answer that knew only the newest mail. */
  async function hasWholeList(url) {
    const one = query(url).get('account');
    return allSaved(one ? [one] : (await accountsForPrefetch()).filter((a) => !a.disabled).map((a) => a.id));
  }
  async function allSaved(ids) {
    const whole = await wholeAccounts();
    return ids.length > 0 && ids.every((id) => whole.get(id)?.listed);
  }

  async function usable() {
    if (!currentUser() || !enabled()) return false;
    if (!ready) ready = OfflineDb.bindUser(currentUser());
    return !!(await ready);
  }

  /* ---------- which URLs are cached, and where ---------- */

  // An ALLOWLIST, never a denylist. Everything here is either the user's own
  // mail or their own configuration; what is deliberately absent is just as
  // important — /api/app-passwords (secrets shown once), /api/admin/* (other
  // people's accounts), /api/oauth/* (sign-in state that must never be
  // replayed), /api/log, /api/export/*, /api/proofread, /api/analytics/*.
  // A route added to the API is not cached until someone puts it here.
  const KV_ALLOW = [
    '/api/session', '/api/status', '/api/settings', '/api/identities',
    '/api/accounts', '/api/folders', '/api/saved-searches', '/api/templates',
    '/api/snoozed', '/api/scheduled', '/api/unread', '/api/filters',
    '/api/subject-rules', '/api/holidays', '/api/fonts',
    '/api/contacts', '/api/contact-sources', '/api/contact-groups',
    '/api/trusted-senders', '/api/follow-ups',
    '/api/calendars', '/api/calendar/events',
    '/api/thread/', '/api/message/', // /api/message/... that isn't a body: /headers
  ];

  const IS_LIST = /^\/api\/(messages|unified)\/[^/]+$/;
  const IS_BODY = /^\/api\/message\/[^/]+\/[^/]+$/;

  /** 'list' | 'body' | 'kv' | null — null means "never cache this". */
  function route(url) {
    const p = path(url);
    // "Not archived": which messages those are, only the server knows.
    if (IS_LIST.test(p)) return query(url).get('unarchived') ? null : 'list';
    if (IS_BODY.test(p)) return 'body';
    if (KV_ALLOW.some((a) => p === a || p.startsWith(a))) return 'kv';
    return null;
  }

  /**
   * The cache key for a URL.
   *
   * `allowImages` is stripped: it changes only whether REMOTE images survive
   * sanitizing, and offline no remote image can load anyway — keeping both
   * variants would double the store to hold two copies of the same reading
   * experience. The user prefix is what makes a stale record from another login
   * unreachable even if a wipe were somehow missed.
   */
  function urlKey(url) {
    const p = path(url);
    const q = query(url);
    q.delete('allowImages');
    const rest = q.toString();
    return OfflineDb.k(currentUser(), rest ? `${p}?${rest}` : p);
  }

  /** Which account/folder/uid a /api/message/:f/:uid URL is about. */
  function bodyRef(url) {
    const m = path(url).match(/^\/api\/message\/([^/]+)\/([^/]+)$/);
    if (!m) return null;
    return {
      folder: decodeURIComponent(m[1]),
      uid: decodeURIComponent(m[2]),
      account: query(url).get('account') || '',
    };
  }

  const bodyKey = (account, folder, uid) => OfflineDb.k(currentUser(), account, folder, uid);

  /* ---------- envelopes ---------- */

  /** Is there any mail on this device? */
  async function hasMail() {
    return await usable() && await OfflineDb.count('envelopes', OfflineDb.k(currentUser(), '')) > 0;
  }

  const rowsOf = async (account, folder, uids) => (await usable() ? OfflineDb.getMany('envelopes', uids.map((uid) => bodyKey(account, folder, uid))) : []);

  /** The messages of one account, light enough to hold a whole mailbox of them:
   *  the newest `keep` in `top`, everything older in `rest`. `body` is the key its
   *  body is saved under; the same message in a second folder counts once. */
  async function newestOf(account, keep = Infinity, inFolder = () => true) {
    const rows = [];
    await OfflineDb.scan('envelopes', OfflineDb.k(currentUser(), account, ''), (slice) => {
      for (const e of slice) if (inFolder(e.folder)) rows.push({ key: e.key, body: e.midKey || e.key, folder: e.folder, uid: e.uid, date: e.date || 0 });
    });
    rows.sort((a, b) => b.date - a.date);
    const top = new Map();
    const rest = [];
    for (const r of rows) {
      if (top.has(r.body)) continue;
      if (top.size < keep) top.set(r.body, r); else rest.push(r);
    }
    return { top: [...top.values()], rest };
  }

  /** Text an offline search matches against, beside that of the body (`texts`).
   *  Built once, at write time. */
  function searchTextOf(m) {
    const people = [...(m.from ? [m.from] : []), ...(m.to || []), ...(m.cc || [])]
      .map((p) => `${p?.name || ''} ${p?.address || ''}`).join(' ');
    return `${m.subject || ''} ${m.subjectOriginal || ''} ${people}`.toLowerCase();
  }

  /**
   * Record every message a list response mentioned.
   *
   * This is what makes offline search and the local list builder possible at
   * all, and it is free: the rows are already in hand. In the unified view a
   * row names its own account and folder; in a single account's folder view
   * those come from the request URL, exactly as API._acct put them there.
   */
  async function harvest(url, data) {
    const rows = data?.messages;
    if (!Array.isArray(rows) || !rows.length) return;
    const urlAccount = query(url).get('account') || '';
    const m = path(url).match(/^\/api\/messages\/([^/]+)$/);
    const urlFolder = m ? decodeURIComponent(m[1]) : '';
    const records = [];
    for (const msg of rows) {
      const account = msg.account?.id || urlAccount;
      const folder = msg.folder || urlFolder;
      // A unified row with neither is not addressable and must not be stored:
      // it could never be opened again, and it would pollute every local list.
      if (!account || !folder || msg.uid === undefined) continue;
      records.push(envelopeOf(account, folder, msg));
    }
    if (records.length) await writeEnvelopes(records);
  }

  /** `mid` is the server's id of the message itself, the same in every folder it
   *  is in (Gmail's labels). Its body is then saved once, under that. */
  function envelopeOf(account, folder, { mid, ...msg }) {
    const u = currentUser();
    return {
      key: OfflineDb.k(u, account, folder, msg.uid),
      user: u, account, folder, uid: msg.uid,
      date: dateMs(msg.date),
      search: searchTextOf(msg),
      ...(mid ? { midKey: OfflineDb.k(u, account, '', mid) } : {}),
      // Without the mark of a message back from a snooze: once it is ticked
      // off, nothing would come by to take it away again here.
      msg: msg.returned ? { ...msg, returned: undefined } : msg,
    };
  }

  /** One transaction for the whole page: 50 separate ones is 50 commits. */
  async function writeEnvelopes(records, guard = null) {
    const done = await OfflineDb.commit(['envelopes', 'texts', 'bodies', 'bodyIndex'], guard, (t) => {
      const store = t.objectStore('envelopes');
      for (const r of records) {
        store.get(r.key).onsuccess = (e) => {
          const known = e.target.result?.midKey;
          // A list does not say it, and must not take it away again.
          if (known) r.midKey ||= known;
          store.put(r);
          if (r.midKey && !known) rekeyBody(t, r.key, r.midKey);
        };
      }
    });
    envelopesChanged();
    return done;
  }

  /** A body saved under its folder's uid, now that the message's own id is known. */
  function rekeyBody(t, from, to) {
    const bodies = t.objectStore('bodies');
    const texts = t.objectStore('texts');
    bodies.get(from).onsuccess = (e) => {
      const rec = e.target.result;
      if (!rec) return;
      texts.get(from).onsuccess = (x) => {
        dropBody(t, from);
        bodies.count(to).onsuccess = (c) => {
          if (c.target.result) return;
          OfflineDb.writeBody(t, { ...rec, key: to });
          if (x.target.result) texts.put({ ...x.target.result, key: to });
        };
      };
    };
  }

  function dropBody(t, key) {
    for (const s of ['bodies', 'bodyIndex', 'texts']) t.objectStore(s).delete(key);
  }

  /** The saved body of a message, under whichever of the two keys it is. */
  async function savedBody({ account, folder, uid }) {
    const own = bodyKey(account, folder, uid);
    const rec = await OfflineDb.get('bodies', own);
    if (rec) return rec;
    const env = await OfflineDb.get('envelopes', own);
    const shared = env?.midKey && await OfflineDb.get('bodies', env.midKey);
    // Saved from another folder, where it has another uid.
    return shared ? { ...shared, msg: { ...shared.msg, uid: env.uid } } : null;
  }

  /* ---------- inline (cid:) images ---------- */

  // The server rewrites <img src="cid:…"> to a same-origin URL of its own
  // (server/index.js's img sanitizer). That URL is useless offline, and — this
  // is the part that forces the whole approach — it cannot be repaired later
  // either: the reading pane renders a body inside a SANDBOXED srcdoc iframe
  // with no allow-same-origin (messageFrame.js#buildFrame), so that document
  // has an opaque origin. Its requests reach no service worker, and its DOM is
  // unreachable from the page afterwards. The only moment an inline image can
  // be substituted is before the HTML string is handed to srcdoc — which means
  // the bytes have to be sitting in the HTML we cached.
  const CID_SRC = /src="(\/api\/message\/[^"]*?\/cid\/[^"]*?)"/gi;

  // 1×1 transparent GIF. What an inline image becomes when it wasn't cached —
  // a broken-image glyph in the middle of a newsletter reads as a rendering
  // fault, which this isn't.
  const BLANK_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  async function fetchDataUrl(url, maxBytes) {
    // Same reasoning as the batch route's timeout (see the pacing constants):
    // these are background fetches of parts the server pulls out of IMAP, and
    // one that never answers would hold a connection the app needs.
    const ctl = new AbortController();
    const bail = setTimeout(() => ctl.abort(), BODIES_TIMEOUT_MS);
    let res;
    try { res = await fetch(url, { credentials: 'same-origin', signal: ctl.signal }); }
    finally { clearTimeout(bail); }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (blob.size > maxBytes) throw new Error('too large');
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('read failed'));
      fr.readAsDataURL(blob);
    });
  }

  /** Replace every cid: image reference in `html` with a data: URL. Returns
   *  null when there was nothing to do, so a caller can tell "already fine"
   *  from "tried and failed". `strict`: a lost connection is thrown, so that the
   *  message is not put away without its pictures. */
  async function inlineCids(html, { strict = false } = {}) {
    if (!html) return null;
    const urls = [...new Set([...html.matchAll(CID_SRC)].map((m) => m[1]))];
    if (!urls.length) return null;
    let budget = INLINE_MAX_TOTAL;
    let out = html;
    for (const raw of urls) {
      // The HTML is escaped, so a query separator arrives as &amp;. Fetch the
      // decoded URL, but substitute against the escaped one that is actually
      // in the document.
      const fetchUrl = raw.replace(/&amp;/g, '&');
      let data;
      try { data = await fetchDataUrl(fetchUrl, Math.min(INLINE_MAX_ONE, budget)); }
      catch (e) {
        // A timeout is about the SERVER, not this image: stop asking it for
        // things rather than working through the rest of the list.
        if (e?.name === 'AbortError') { standDown(); break; }
        if (strict && e?.name === 'TypeError') throw e;
        continue; // too big, or gone — leave it for replaceUninlined()
      }
      budget -= data.length;
      out = out.split(`src="${raw}"`).join(`src="${data}"`);
      if (budget <= 0) break;
    }
    return out === html ? null : out;
  }

  /** Anything still pointing at the server when we are serving from cache can
   *  never load — swap it for the blank rather than a broken-image glyph. */
  function replaceUninlined(html) {
    if (!html) return html;
    return html.replace(CID_SRC, `src="${BLANK_GIF}" data-hmelj-offline-image="1"`);
  }

  /* ---------- custom fonts ---------- */

  // The same problem the inline images have, and the same only answer.
  //
  // A message body renders inside a sandboxed srcdoc iframe with no
  // allow-same-origin, so that document has an opaque origin: its font request
  // is cross-origin even though it points back at this very server (which is
  // why /fonts/custom has to send Access-Control-Allow-Origin at all — see
  // server/index.js), and it reaches no service worker, so nothing can serve it
  // from a cache offline. The bytes have to already be in the @font-face rule.
  //
  // Only the family actually in use is kept, and only its real styles — at most
  // four files. This is not a font cache, it is "the font this device reads mail
  // in", which is a small and bounded thing.
  const FONT_MAX_BYTES = 2 * 1024 * 1024;
  let fontCache = null; // {url: dataUrl}, loaded once at boot

  const fontKey = (url) => OfflineDb.k(currentUser(), 'font', url);

  /** Load the stored fonts into memory. Must finish before the first
   *  buildFontFaceCss() call, because that one is synchronous — boot() awaits
   *  it just ahead of refreshCustomFonts(). */
  async function loadFonts() {
    fontCache = {};
    try {
      if (!await usable()) return fontCache;
      const prefix = OfflineDb.k(currentUser(), 'font') + '\u0000';
      for (const rec of await OfflineDb.getAllByPrefix('kv', prefix)) {
        if (rec?.url && rec?.data) fontCache[rec.url] = rec.data;
      }
    } catch { /* no cache is not an error — the font falls back */ }
    return fontCache;
  }

  /**
   * The saved copy of one font file, or null.
   *
   * Only offered while OFFLINE. Online the real URL is better: a font file can
   * be replaced in place by an admin re-upload (the URL carries the family id
   * and the style, not a content hash), and serving a stale face from here
   * would be a change nobody could explain.
   */
  function fontUrl(url) {
    if (!url || !fontCache) return null;
    if (window.Connection?.isOnline?.() !== false) return null;
    return fontCache[url] || null;
  }

  /**
   * Keep exactly `urls` saved and drop everything else.
   *
   * The caller decides what matters (app.js: the styles of the families the App
   * font and Message font settings actually name), because only it knows which
   * settings are in force. Changing the setting therefore also evicts the
   * previous family on the next pass, rather than accumulating every font ever
   * selected.
   */
  async function cacheFonts(urls) {
    try {
      if (!await usable() || !window.Connection?.isOnline?.()) return;
      if (!fontCache) await loadFonts();
      const want = new Set((urls || []).filter(Boolean));
      const prefix = OfflineDb.k(currentUser(), 'font') + '\u0000';
      for (const rec of await OfflineDb.getAllByPrefix('kv', prefix)) {
        if (rec?.url && !want.has(rec.url)) {
          await OfflineDb.del('kv', rec.key);
          delete fontCache[rec.url];
        }
      }
      for (const url of want) {
        if (fontCache[url]) continue;
        let data;
        try { data = await fetchDataUrl(url, FONT_MAX_BYTES); }
        catch { continue; } // too big, gone, or slow — the message just reads in the fallback face
        await OfflineDb.put('kv', { key: fontKey(url), url, at: Date.now(), data });
        fontCache[url] = data;
      }
    } catch { /* never worth failing anything over */ }
  }

  /* ---------- attachments ---------- */

  // Off by default (`offlineAttachments`), and capped when on. Attachments are
  // by a wide margin the largest thing in a mailbox, and unlike a body they are
  // not what "read my mail offline" usually means — so this is opt-in, and even
  // then it takes the small ones and leaves the 40 MB video.
  const ATTACH_MAX_ONE = 1024 * 1024;
  const ATTACH_MAX_TOTAL = 4 * 1024 * 1024;

  /** The attachment URLs the server builds (API.attachmentUrl), parsed back.
   *  `download=1` is stripped: it asks for a different Content-Disposition, not
   *  a different file, and keying on it would cache the same bytes twice. */
  function attachmentRef(url) {
    const m = path(url).match(/^\/api\/message\/([^/]+)\/([^/]+)\/attachment\/([^/]+)$/);
    if (!m) return null;
    return {
      folder: decodeURIComponent(m[1]),
      uid: decodeURIComponent(m[2]),
      index: String(decodeURIComponent(m[3])),
      account: query(url).get('account') || '',
    };
  }

  /**
   * One saved attachment, as a Blob — what the attachment viewer falls back to
   * when its fetch cannot reach the server (see attachmentViewer.js).
   *
   * Stored on the message record rather than in a store of its own, and that is
   * the point: an attachment is evicted exactly when its message is, which is
   * the only sensible answer. Keeping the file after losing the mail it arrived
   * with would leave bytes nothing can reach or explain.
   */
  async function attachment(url) {
    try {
      if (!await usable()) return null;
      const ref = attachmentRef(url);
      if (!ref) return null;
      const rec = await savedBody(ref);
      const dataUrl = rec?.msg?.__offlineAttachments?.[ref.index];
      if (!dataUrl) return null;
      const res = await fetch(dataUrl); // a data: URL — no network involved
      const blob = await res.blob();
      return { blob, type: blob.type };
    } catch { return null; }
  }

  /** Download the attachments of one already-cached message, within the caps,
   *  and fold them into its stored record. Inline images are skipped — they are
   *  already in the HTML (see inlineCids). */
  async function saveAttachmentsFor(rec) {
    await storeBody(rec, await withAttachments(rec), { inlined: rec.inlined });
  }

  /** The message with them in it. `strict` as for inlineCids. */
  async function withAttachments(rec, { strict = false } = {}) {
    const msg = rec.msg || {};
    const list = (msg.attachments || []).filter((a) => !a.inlineUsed && (a.size || 0) <= ATTACH_MAX_ONE);
    const saved = { ...(msg.__offlineAttachments || {}) };
    let budget = ATTACH_MAX_TOTAL;
    for (const a of list) {
      if (saved[String(a.index)]) continue;
      if (!window.Connection?.isOnline?.()) break;
      const url = `/api/message/${encodeURIComponent(rec.folder)}/${encodeURIComponent(rec.uid)}`
        + `/attachment/${encodeURIComponent(a.index)}?account=${encodeURIComponent(rec.account)}`;
      try {
        const data = await fetchDataUrl(url, Math.min(ATTACH_MAX_ONE, budget));
        saved[String(a.index)] = data;
        budget -= data.length;
      } catch (e) {
        if (e?.name === 'AbortError') { standDown(); break; } // the server is busy — see standDown()
        if (strict && e?.name === 'TypeError') throw e;
        /* too large, or gone — the next pass retries */
      }
      if (budget <= 0) break;
    }
    // The marker goes on whether or not anything was saved, so a message whose
    // attachments are all too big is not re-examined on every pass forever.
    return { ...msg, __offlineAttachments: saved, __attachmentsDone: true };
  }

  /* ---------- remember (the success path) ---------- */

  /**
   * Called by api.js for every GET that came back 2xx. Never awaited by the
   * caller — a cache write must not add a millisecond to a response the user
   * is waiting for.
   */
  async function remember(url, data, asked = Date.now()) {
    try {
      if (!await usable()) return;
      const kind = route(url);
      if (!kind || !data || typeof data !== 'object') return;
      if (kind === 'list') {
        await OfflineDb.put('lists', { key: urlKey(url), url: path(url), at: Date.now(), asked, data });
        await harvest(url, data);
        return;
      }
      if (kind === 'body') {
        const ref = bodyRef(url);
        if (!ref?.account) return; // unaddressable without one — see harvest()
        // Opened with its remote images: good enough to be read offline, where none
        // load, but not to stand in for the message as it is normally shown.
        const images = query(url).get('allowImages') === '1';
        if (images && await savedBody(ref)) return;
        await storeBody(ref, data, { inlined: false, images });
        return;
      }
      await OfflineDb.put('kv', { key: urlKey(url), url: path(url), at: Date.now(), asked, data });
    } catch { /* a cache that cannot write is not an error the user should see */ }
  }

  // How much of a body a search looks at. A 400 KB newsletter would otherwise put
  // its entire boilerplate in the way of every search.
  const TEXT_MAX = 4000;

  /** Write one message body and its searchable text, and keep the cache under its
   *  cap. With `guard`, the account is kept whole and has none (offlineAll.js). */
  async function storeBody(ref, msg, { inlined, guard = null, images = false }) {
    if (!currentUser()) return { done: 'gone', bytes: 0 };
    const own = bodyKey(ref.account, ref.folder, ref.uid);
    const env = await OfflineDb.get('envelopes', own);
    const key = env?.midKey || own;
    if (!inlined) {
      // Opened online after it was saved: the answer refers to its pictures on the
      // server, and the copy here has them.
      const had = await OfflineDb.get('bodies', key);
      if (had?.inlined) {
        const { html, __offlineAttachments, __attachmentsDone } = had.msg;
        msg = { ...msg, html, __offlineAttachments, __attachmentsDone };
        inlined = true;
      }
    }
    const record = {
      key, user: currentUser(), account: ref.account, folder: ref.folder, uid: ref.uid,
      date: dateMs(msg.date),
      at: Date.now(), inlined: !!inlined, msg,
      ...(images ? { images } : {}),
    };
    record.bytes = OfflineDb.sizeOf(record);
    const text = env ? String(msg.text || '').slice(0, TEXT_MAX).toLowerCase() : '';
    const done = await OfflineDb.commit(['bodies', 'bodyIndex', 'texts'], guard, (t) => {
      OfflineDb.writeBody(t, record);
      if (text) t.objectStore('texts').put({ key, text });
    });
    if (text) envelopesChanged();
    if (!guard) await maybeEvict(record.bytes);
    return { done, bytes: record.bytes };
  }

  // Eviction has to look at every cached body to decide anything, so it must
  // not run on every single write — a prefetch pass storing three hundred
  // messages would otherwise scan the whole index three hundred times. Instead
  // the bytes written since the last check are counted, and the real check runs
  // when enough have accumulated to be worth it (or when a pass ends, with
  // force). The cap is a ceiling to stay under, not a byte-exact budget, so a
  // few megabytes of slack between checks costs nothing.
  const EVICT_CHECK_BYTES = 5 * 1024 * 1024;
  let bytesSinceEvictCheck = 0;

  async function maybeEvict(added = 0, { force = false } = {}) {
    bytesSinceEvictCheck += added;
    if (!force && bytesSinceEvictCheck < EVICT_CHECK_BYTES) return;
    bytesSinceEvictCheck = 0;
    const cap = Math.max(8, Number(deviceSettings().offlineMaxMb) || DEFAULTS.offlineMaxMb) * 1024 * 1024;
    await OfflineDb.evictTo(cap, new Set((await wholeAccounts()).keys()));
  }

  /* ---------- recall (the offline path) ---------- */

  /**
   * Called by api.js when a GET could not reach the server. Returns the cached
   * answer, stamped with `_cachedAt` so the UI can say how old it is, or null —
   * and null means api.js throws exactly the error it threw before offline mode
   * existed.
   */
  async function recall(url) {
    try {
      if (!await usable()) return null;
      const kind = route(url);
      if (!kind) return null;
      if (kind === 'body') {
        const ref = bodyRef(url);
        if (!ref) return null;
        const rec = await savedBody(ref);
        if (!rec) return null;
        const msg = { ...rec.msg, html: replaceUninlined(rec.msg.html), _cachedAt: rec.at };
        return window.Outbox?.decorateMessage?.(msg, ref) ?? msg;
      }
      if (kind === 'list' && await hasWholeList(url)) return null;
      const rec = await OfflineDb.get(kind === 'list' ? 'lists' : 'kv', urlKey(url));
      if (!rec) return null;
      return decorate(url, rec.data, rec.at);
    } catch { return null; }
  }

  /* ---------- peek (the copy shown while the server is still answering) ---------- */

  /**
   * What this device has saved for a GET that is on its way to the server at the
   * same moment. Null when there is nothing, or nothing that may be shown.
   *
   * Unlike recall(), the server is there: pictures inside a message keep their
   * address, and the copy has to stand up to what was done since it was made
   * (ownWrites.js), because it is on screen beside a server that knows better.
   */
  async function peek(url) {
    try {
      if (!await usable()) return null;
      const kind = route(url);
      if (kind === 'body') {
        const ref = bodyRef(url);
        const rec = ref?.account ? await savedBody(ref) : null;
        return rec && !rec.images ? { ...rec.msg, _cachedAt: rec.at } : null;
      }
      if (kind === 'list') {
        const rec = await OfflineDb.get('lists', urlKey(url));
        // `asked` is missing on what was saved before it was kept.
        const ctx = { ...listCtx(url), unread: query(url).get('unread') === '1', flagged: query(url).get('flagged') === '1' };
        const data = rec && OwnWrites.apply(rec.data, ctx, rec.asked || 0);
        return data ? decorate(url, data, rec.at) : null;
      }
      if (path(url).startsWith('/api/thread/')) {
        const rec = await OfflineDb.get('kv', urlKey(url));
        const ctx = { account: query(url).get('account') || '', folder: query(url).get('folder') || '' };
        const data = rec && OwnWrites.apply(rec.data, ctx, rec.asked || 0);
        return data ? decorate(url, data, rec.at) : null;
      }
      return null;
    } catch { return null; }
  }

  /** Apply anything queued in the Outbox on top of a cached answer, so an
   *  action taken offline is not undone on screen by the very cache it was
   *  taken against (see outbox.js). */
  function decorate(url, data, at) {
    const p = path(url);
    let out = data;
    if (IS_LIST.test(p)) out = window.Outbox?.decorateList?.(data, listCtx(url)) ?? data;
    // A conversation is a list of messages too, and the stacked reading pane
    // draws it from exactly this — so a message deleted offline has to leave
    // the thread as well, or it reappears the moment its conversation is
    // reopened. Its own folder is named per row where the thread spans several;
    // the request's is the fallback, as everywhere else.
    else if (p.startsWith('/api/thread/')) {
      out = window.Outbox?.decorateList?.(data, {
        account: query(url).get('account') || '', folder: query(url).get('folder') || '',
      }) ?? data;
    } else if (p === '/api/unread') out = window.Outbox?.decorateUnread?.(data) ?? data;
    else if (p === '/api/folders') out = window.Outbox?.decorateFolders?.(data, query(url).get('account') || '') ?? data;
    // Arrays are objects: stamping one is harmless, and every consumer of these
    // reads named fields rather than iterating keys.
    return Object.assign(Array.isArray(out) ? out.slice() : { ...out }, { _cachedAt: at });
  }

  /** The account/folder a single-account list URL is about — the context a row
   *  in it inherits when it doesn't name its own (see harvest()). */
  function listCtx(url) {
    const m = path(url).match(/^\/api\/messages\/([^/]+)$/);
    return { account: query(url).get('account') || '', folder: m ? decodeURIComponent(m[1]) : '' };
  }

  /** The session this device last booted with — what lets boot() open the app
   *  offline instead of showing the "can't reach the server" screen. */
  async function cachedSession() {
    try {
      if (!await usable()) return null;
      const rec = await OfflineDb.get('kv', urlKey('/api/session'));
      return rec?.data?.loggedIn ? rec.data : null;
    } catch { return null; }
  }

  /** connection.js probes /api/session with a raw fetch (deliberately — it must
   *  bypass every layer that could make a dead server look alive), so the one
   *  read that matters most for booting offline never passes through api.js.
   *  boot() hands it over explicitly instead. */
  async function rememberSession(session) {
    try {
      if (!await usable() || !session) return;
      await OfflineDb.put('kv', { key: urlKey('/api/session'), url: '/api/session', at: Date.now(), data: session });
    } catch {}
  }

  /* ---------- building a list locally ---------- */

  /* The search language is the server's own — both sides run the same file
     (searchSyntax.js). What differs is only what there is to look at: the rows
     saved on this device, and the text of the messages whose bodies are. */

  /** The folders of one account as far as this device knows them: the saved
   *  folder list, or failing that the folders its saved messages sit in. */
  async function foldersOf(account) {
    const rec = await OfflineDb.get('kv', urlKey(`/api/folders?account=${encodeURIComponent(account)}`));
    if (Array.isArray(rec?.data) && rec.data.length) return rec.data;
    const keys = await OfflineDb.keysByPrefix('envelopes', OfflineDb.k(currentUser(), account, ''));
    return [...new Set(keys.map((key) => key.split('\u0000')[2]))].map((path) => ({ path, name: path.split(/[/.]/).pop() }));
  }

  /** The mailboxes an `in:` search means, for every account the view covers. */
  async function namedScopes(terms, accountIds) {
    const accounts = await accountsForPrefetch();
    const scopes = [];
    const unknown = new Map();
    for (const id of accountIds) {
      const r = SearchSyntax.resolveFolders(terms, await foldersOf(id), accounts.find((a) => a.id === id));
      for (const folder of r.paths) scopes.push({ account: id, folder });
      for (const name of r.unknown) unknown.set(name, (unknown.get(name) || 0) + 1);
    }
    // As on the server: only a name no account knows is worth mentioning.
    return { scopes, unknown: [...unknown].filter(([, n]) => n === accountIds.length).map(([name]) => name) };
  }

  /** "Search everywhere": every folder of these accounts except Trash and Spam.
   *  Of an account kept whole, the folders that hold its messages. */
  async function everyScope(accountIds) {
    const accounts = await accountsForPrefetch();
    const whole = await wholeAccounts();
    const scopes = [];
    for (const id of accountIds) {
      const a = accounts.find((x) => x.id === id) || {};
      for (const f of await foldersOf(id)) {
        if (whole.has(id) && f.deviceCopy !== undefined ? f.deviceCopy !== 'own'
          : [a.trashFolder, a.junkFolder].includes(f.path) || ['\\Trash', '\\Junk'].includes(f.specialUse)) continue;
        scopes.push({ account: id, folder: f.path });
      }
    }
    return scopes;
  }

  /**
   * Build a message list out of cached envelopes.
   *
   * Used when the exact request URL was never cached — page 3 of a folder, a
   * search typed while offline — so the alternative is an error, not a better
   * answer. Flat by design: conversation grouping is the server's
   * (cache.js#getThread), and a locally-invented approximation of it would
   * disagree with the real one the moment the connection came back. Rows carry
   * no threadCount, which app.js's isThreadRow() already reads as "open this
   * one message".
   *
   * `scopes` is [{account, folder}] — the caller resolves which mailboxes the
   * current view covers, because only it knows what "all inboxes" means for
   * this user's accounts.
   */
  async function buildList({ scopes = [], page = 1, pageSize = 50, q = '', unread = false, flagged = false, sort = null, outgoing = false, everywhere = false }) {
    if (!await hasMail()) return null;
    const { terms: inTerms, rest } = SearchSyntax.splitFolderTerms(q);
    let unknownFolders = [];
    if (inTerms.length || everywhere) {
      const ids = [...new Set(scopes.length ? scopes.map((s) => s.account) : (await accountsForPrefetch()).map((a) => a.id))];
      if (inTerms.length) ({ scopes, unknown: unknownFolders } = await namedScopes(inTerms, ids));
      else scopes = await everyScope(ids);
    }
    const plain = !rest && !unread && !flagged && ListSort.isDefault(sort)
      && !scopes.some((s) => window.Outbox?.removesFrom?.(s.account, s.folder));
    const { rows, total, notSearched = [], notSearchedSize = [] } = plain
      ? await newestPage(scopes, page, pageSize)
      : await filteredPage({ scopes, page, pageSize, rest, unread, flagged, sort, outgoing });
    return {
      total, page, pageSize,
      messages: rows,
      scope: 'offline', _local: true, _cachedAt: Date.now(),
      ...(unknownFolders.length ? { unknownFolders } : {}),
      ...(notSearched.length ? { notSearched } : {}),
      ...(notSearchedSize.length ? { notSearchedSize } : {}),
    };
  }

  /** Newest first and nothing left out: the page alone is read, however large the
   *  folder is. */
  async function newestPage(scopes, page, pageSize) {
    const u = currentUser();
    const offset = (page - 1) * pageSize;
    let total = 0;
    const found = [];
    for (const { account, folder } of scopes) {
      total += await OfflineDb.count('envelopes', OfflineDb.k(u, account, folder, ''));
      found.push(...await OfflineDb.newest(u, account, folder, ...(scopes.length === 1 ? [offset, pageSize] : [0, offset + pageSize])));
    }
    if (scopes.length > 1) found.sort((a, b) => (b.date || 0) - (a.date || 0));
    const slice = scopes.length === 1 ? found : found.slice(offset, offset + pageSize);
    return { total, rows: slice.map(listRow).filter(Boolean) };
  }

  /** Everything else has to look at each row. The hits are kept for the next page. */
  async function filteredPage({ page, pageSize, ...what }) {
    const id = JSON.stringify([currentUser(), what]);
    if (lastHits?.id !== id) lastHits = { id, ...await findRows(what) };
    const { hits, ...gaps } = lastHits;
    // The queue is applied HERE rather than to what is kept, because it changes
    // with every click. A row a queued delete or move has taken out of this
    // mailbox drops out entirely.
    const live = hits.map(listRow).filter(Boolean);
    const start = (page - 1) * pageSize;
    return { total: live.length, rows: live.slice(start, start + pageSize), ...gaps };
  }

  /** The saved rows of a folder. Held in memory for as long as somebody is looking
   *  through them, because reading twenty thousand takes seconds on a phone. */
  async function heldRows(account, folder) {
    clearTimeout(heldTimer);
    heldTimer = setTimeout(envelopesChanged, HELD_MS);
    const key = OfflineDb.k(currentUser(), account, folder, '');
    if (held.has(key)) return held.get(key);
    const from = held;
    const rows = [];
    await OfflineDb.scan('envelopes', key, (slice) => { rows.push(...slice); }, 1000);
    from.set(key, rows); // `held` is another map by now if anything has changed
    return rows;
  }

  /** `fn(row, text)` for each row, with the saved text of its body. */
  async function withTexts(rows, fn) {
    const TEXTS = 300;
    const byKey = new Map();
    for (const e of rows) { const key = e.midKey || e.key; if (byKey.has(key)) byKey.get(key).push(e); else byKey.set(key, [e]); }
    const keys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : 1));
    // Neighbours are read as one range, which is many times faster than one by
    // one, unless most of what lies between them belongs to other folders.
    const ranges = keys.length * 4 > await OfflineDb.count('texts', OfflineDb.k(currentUser(), ''));
    let at = 0;
    const reader = async () => {
      while (at < keys.length) {
        const part = keys.slice(at, at += TEXTS);
        const got = await (ranges ? OfflineDb.getAll('texts', IDBKeyRange.bound(part[0], part[part.length - 1])) : OfflineDb.getMany('texts', part));
        const texts = new Map(got.filter(Boolean).map((r) => [r.key, r.text]));
        for (const key of part) for (const e of byKey.get(key)) fn(e, texts.get(key) || '');
      }
    };
    await Promise.all([reader(), reader(), reader()]);
  }

  async function findRows({ scopes, rest, unread, flagged, sort, outgoing }) {
    const terms = SearchSyntax.parse(SearchSyntax.resolveDates(rest));
    const all = [...terms.required, ...terms.excluded];
    const asks = (...fields) => all.some((t) => fields.includes(t.field));
    const inText = all.some((t) => !t.field || t.field === 'body');
    const byName = asks('filename', 'filetype');
    const bySize = asks('larger', 'smaller');
    // Accounts with messages in reach that a term could not be checked against,
    // because the saved row does not say (no size, no attachment names).
    const noNames = new Set();
    const noSize = new Set();
    const hits = new Map();
    const rows = [];
    for (const { account, folder } of scopes) {
      for (const e of await heldRows(account, folder)) if (!(unread && e.msg.seen) && !(flagged && !e.msg.flagged)) rows.push(e);
    }
    const look = (e, text) => {
      if (byName && e.msg.hasAttachment && e.msg.attachmentNames == null) noNames.add(e.account);
      if (bySize && !(e.msg.size > 0)) noSize.add(e.account);
      // Once, also where the folders searched show it twice.
      if (SearchSyntax.matches(e.msg, terms, { text: text ? `${e.search} ${text}` : e.search }) && !hits.has(e.midKey || e.key)) hits.set(e.midKey || e.key, e);
    };
    if (inText) await withTexts(rows, look);
    else for (let i = 0; i < rows.length; i++) { look(rows[i], ''); if (i % 2000 === 1999) await sleep(0); }
    const found = [...hits.values()].sort((a, b) => (b.date || 0) - (a.date || 0));
    if (!ListSort.isDefault(sort)) {
      const cmp = ListSort.comparator(sort, { outgoing });
      found.sort((a, b) => cmp(a.msg, b.msg));
    }
    const accounts = await accountsForPrefetch();
    const named = (ids) => accounts.filter((a) => ids.has(a.id)).map((a) => a.label || a.email);
    return { hits: found, notSearched: named(noNames), notSearchedSize: named(noSize) };
  }

  /** A saved row as a list shows it, or null when a queued action has taken it out
   *  of its mailbox. Only the envelope knows which account its row belongs to.
   *
   *  A local row must always name its own mailbox — BOTH halves of it. It may be
   *  shown in a view that spans several, and unlike the server's answer there is
   *  no request URL standing behind it to fall back on. Without the account every
   *  action on such a row in the unified view sent no ?account= at all, and failed
   *  with a 400. Only the id is known at this level; buildRow's chip fills in the
   *  label and colour from state.accounts. */
  function listRow(e) {
    const row = window.Outbox?.decorateRow ? window.Outbox.decorateRow(e.msg, e.account, e.folder) : e.msg;
    if (!row) return null;
    return { ...row, folder: row.folder || e.folder, account: row.account || (e.account ? { id: e.account } : undefined) };
  }

  /* ---------- prefetch ---------- */

  let prefetching = null; // the pass under way
  let prefetchTimer = null;
  let lastPassAt = 0;
  let standDownUntil = 0;

  /** Data-saver mode is a direct instruction from the user of this device: do
   *  not use my bandwidth on things I did not ask for. A prefetch is exactly
   *  that. (Reading a message still fetches it, and still caches it.) */
  function saveDataOn() {
    try { return navigator.connection?.saveData === true; } catch { return false; }
  }

  /**
   * Fill the cache with the newest mail, in the background.
   *
   * Serialised — one pass at a time, one batch at a time, with a pause between
   * batches. This runs while somebody is using the app, and a prefetch that
   * makes the list feel slow has defeated itself.
   */
  async function prefetch({ force = false } = {}) {
    if (force) {
      // Asked for by hand: neither a pass already under way nor an earlier
      // stand-down is an answer to that.
      await prefetching;
      standDownUntil = 0;
    }
    if (prefetching || !await usable()) return;
    if (!window.Connection?.isOnline?.()) return;
    if (saveDataOn() && !force) return;
    if (!force && Date.now() < standDownUntil) return;
    if (!force && Date.now() - lastPassAt < PASS_MIN_GAP_MS) return;
    lastPassAt = Date.now();
    prefetching = prefetchPass();
    try { return await prefetching; } finally { prefetching = null; }
  }

  /** True when the pass got to its end, false when it had to stop early. */
  async function prefetchPass() {
    try {
      const s = deviceSettings();
      const keep = Math.max(0, Number(s.offlineMessages) || 0);
      const whole = await wholeAccounts(); // offlineAll.js looks after those
      const accounts = (await accountsForPrefetch()).filter((a) => !a.disabled && !whole.has(a.id));
      for (const acct of accounts) {
        if (!window.Connection?.isOnline?.() || Date.now() < standDownUntil) return false;
        await primeEnvelopes(acct.id, keep);
        await fetchMissingBodies(acct.id, keep);
        // A separate pass, not part of the body loop: a message whose body was
        // cached by simply reading it online never went through that loop, and
        // turning the setting on later has to reach back over everything
        // already saved rather than only what is downloaded from now on.
        if (s.offlineAttachments) await fetchMissingAttachments(acct.id, keep);
        // Lowering "messages kept per account" has to mean something. Bodies
        // are otherwise only ever removed by the size cap, so a device that ran
        // at 300 and was turned down to 150 would sit on 300 until it happened
        // to fill up — the setting would look ignored, because for that device
        // it was.
        await pruneBodiesBeyond(acct.id, keep);
      }
      // End of a pass is the natural moment to settle up with the size cap,
      // whatever the running counter says.
      await maybeEvict(0, { force: true });
      await OfflineDb.put('meta', { key: 'lastPrefetch', value: Date.now() });
      window.OfflineAll?.check();
      return window.Connection?.isOnline?.() !== false && Date.now() >= standDownUntil;
    } catch { /* nothing here is worth a toast; the next pass tries again */ }
    return false;
  }

  /**
   * Stop, and stay stopped for a while.
   *
   * Called when a prefetch request fails or times out. Both mean the same
   * thing in practice — the server is busy, quite possibly with this very
   * prefetch — and the worst available response is to try again immediately.
   */
  function standDown() { standDownUntil = Date.now() + STAND_DOWN_MS; }

  /**
   * Wait for the app to stop asking for things.
   *
   * The prefetcher shares a small pool of connections with everything the user
   * is actually waiting for, so it starts a batch in a gap rather than on top
   * of a folder switch. Bounded: on a device someone is using continuously it
   * eventually proceeds anyway, slowly, rather than never running at all.
   */
  async function waitForQuiet() {
    const until = Date.now() + QUIET_MAX_WAIT_MS;
    while (Date.now() < until) {
      const idleFor = Date.now() - (window.API?.lastUserRequestAt || 0);
      if (idleFor >= QUIET_MS) return;
      await sleep(500);
    }
  }

  /** Drop the bodies of everything past the newest `keep` for one account. The
   *  envelopes stay: they are tiny, they are what offline search reads, and a
   *  row whose body is gone still opens to an honest card. */
  async function pruneBodiesBeyond(accountId, keep) {
    if (await isWhole(accountId)) return;
    const { top, rest } = await newestOf(accountId, keep);
    if (!rest.length) return;
    const kept = new Set(top.map((e) => e.body));
    const doomed = new Set(rest.map((e) => e.body).filter((key) => !kept.has(key)));
    for (const key of await OfflineDb.keysByPrefix('bodyIndex', OfflineDb.k(currentUser(), accountId, ''))) {
      if (doomed.has(key)) await OfflineDb.deleteBody(key);
    }
  }

  /** Everything of an account beyond its newest `keep`, list entries and all: it is
   *  not kept whole any more, and nobody would compare those with the server. */
  async function trim(account, keep) {
    const byFolder = new Map();
    for (const e of (await newestOf(account, keep)).rest) {
      if (!byFolder.has(e.folder)) byFolder.set(e.folder, []);
      byFolder.get(e.folder).push(e.uid);
    }
    for (const [folder, uids] of byFolder) await forget(account, folder, uids);
  }

  /** The accounts to prefetch for. Read from the cache rather than app.js's
   *  `state` so this module stays usable from message.html and from a pass that
   *  starts before boot() has finished. */
  async function accountsForPrefetch() {
    const rec = await OfflineDb.get('kv', urlKey('/api/accounts'));
    const list = rec?.data;
    return Array.isArray(list) ? list : [];
  }

  /**
   * Make sure we know about the newest `keep` messages of an account's INBOX,
   * by walking its pages. Without this, offline mode would only ever cover the
   * folders and pages somebody happened to browse — the first page of the inbox
   * is what "my email, offline" actually means.
   */
  async function primeEnvelopes(accountId, keep) {
    const pageSize = 50;
    const pages = Math.min(10, Math.ceil(keep / pageSize));
    for (let page = 1; page <= pages; page++) {
      if (!window.Connection?.isOnline?.() || await isWhole(accountId)) return;
      await waitForQuiet();
      let data;
      const url = `/api/messages/INBOX?page=${page}&account=${encodeURIComponent(accountId)}`;
      try {
        // Through API.get, so the response lands in the `lists` cache and its
        // rows in `envelopes` by exactly the same path a real page view takes.
        // `background` keeps it out of the reachability decision, and the
        // timeout keeps a slow answer from holding a connection — see api.js.
        data = await API.get(url,
          { background: true, timeoutMs: BODIES_TIMEOUT_MS });
        // api.js does not wait for the rows to be stored, and the next step
        // reads them back: on a fresh device it found none and saved nothing.
        await harvest(url, data);
      } catch (e) {
        if (e?.timedOut) standDown();
        return; // offline again, slow, or this account can't be listed
      }
      if (!data?.messages?.length || data.messages.length < pageSize) return;
      await sleep(PREFETCH_PAUSE_MS);
    }
  }

  /**
   * Download the bodies this account is missing, newest first, in batches.
   *
   * Newest first matters: a pass that is interrupted (the phone leaves wifi,
   * the tab closes) has then cached the mail most likely to be wanted, rather
   * than a random prefix of it.
   */
  async function fetchMissingBodies(accountId, keep) {
    const envs = (await newestOf(accountId, keep)).top;
    // "Which of these do we already have" answered with ONE read of the small
    // index, rather than a lookup per message — at three hundred messages an
    // account that is three hundred transactions, every pass, to discover that
    // nothing needs doing.
    const have = new Set(await OfflineDb.keysByPrefix('bodyIndex', OfflineDb.k(currentUser(), accountId, '')));
    // Group by folder: the batch route is folder-scoped, like every other
    // message route in this API.
    const byFolder = new Map();
    for (const e of envs) {
      if (have.has(e.body)) continue;
      if (!byFolder.has(e.folder)) byFolder.set(e.folder, []);
      byFolder.get(e.folder).push(e);
    }
    for (const [folder, list] of byFolder) {
      for (let i = 0; i < list.length; i += BODY_BATCH) {
        if (!window.Connection?.isOnline?.() || !enabled() || await isWhole(accountId)) return;
        if (Date.now() < standDownUntil) return;
        await waitForQuiet();
        const slice = list.slice(i, i + BODY_BATCH);
        let res;
        try {
          res = await API.post(
            `/api/messages/${encodeURIComponent(folder)}/bodies?account=${encodeURIComponent(accountId)}`,
            { uids: slice.map((e) => e.uid) },
            { background: true, timeoutMs: BODIES_TIMEOUT_MS },
          );
        } catch (e) {
          // Timed out, or the server refused: either way it is busy, and the
          // one thing that must not happen next is another request from here.
          standDown();
          return;
        }
        for (const msg of res?.messages || []) {
          const ref = { account: accountId, folder, uid: String(msg.uid) };
          const html = await inlineCids(msg.html);
          await storeBody(ref, html ? { ...msg, html } : msg, { inlined: true });
        }
        // Messages the server says are not there any more (moved or deleted
        // from another client). Their list entries go too: keeping them would
        // show rows that cannot be opened, and would have this pass ask for
        // exactly the same dead uids again on every future pass.
        await forget(accountId, folder, res?.gone || []);
        await sleep(PREFETCH_PAUSE_MS);
      }
    }
  }

  // What saveShown takes on: about what a phone shows before anybody has scrolled far.
  const SHOWN_MAX = 20;
  let shown = null;    // the rows asked for last
  let showing = null;  // the run that sees to them
  // Once per message: one beyond the newest that are kept is taken away again by the
  // next pass, and a list is read afresh every few minutes.
  const tried = new Set();

  /**
   * The bodies of the list on screen, without waiting for a pass: what has arrived
   * since the app was last open is what gets tapped first, and a pass starts seconds
   * later and may have hundreds of folders to compare before it gets to a body.
   *
   * `rows`: [{ folder, accountId, msg }], in the order they are shown. A newer list
   * takes over from one that is not through yet. Still one small request at a time.
   */
  function saveShown(rows) {
    shown = rows.slice(0, SHOWN_MAX);
    showing ||= (async () => {
      try { while (shown) { const now = shown; shown = null; await saveRows(now); } }
      catch { /* the next pass gets them */ } finally { showing = null; }
    })();
    return showing;
  }

  async function saveRows(rows) {
    const may = () => !!window.Connection?.isOnline?.() && !saveDataOn() && Date.now() >= standDownUntil;
    if (!rows.length || !may() || !await usable()) return;
    const whole = await wholeAccounts();
    const kept = rows.filter((r) => whole.has(r.accountId) || Number(deviceSettings().offlineMessages) > 0);
    const keys = kept.map((r) => bodyKey(r.accountId, r.folder, r.msg.uid));
    const known = await OfflineDb.getMany('envelopes', keys);
    // api.js does not wait for the rows to be stored, and a body needs its row.
    const fresh = kept.filter((r, i) => !known[i]).map((r) => envelopeOf(r.accountId, r.folder, r.msg));
    if (fresh.length) await writeEnvelopes(fresh);
    const own = await OfflineDb.getMany('bodyIndex', keys);
    const shared = await OfflineDb.getMany('bodyIndex', keys.map((key, i) => known[i]?.midKey || key));
    let missing = kept.filter((r, i) => !own[i] && !shared[i] && !tried.has(keys[i]));
    while (missing.length && !shown && may() && enabled()) {
      const { accountId, folder } = missing[0];
      const batch = missing.filter((r) => r.accountId === accountId && r.folder === folder).slice(0, BODY_BATCH);
      missing = missing.filter((r) => !batch.includes(r));
      for (const r of batch) tried.add(bodyKey(accountId, folder, r.msg.uid));
      let res;
      try {
        res = await API.post(`/api/messages/${encodeURIComponent(folder)}/bodies?account=${encodeURIComponent(accountId)}`,
          { uids: batch.map((r) => r.msg.uid) }, { background: true, timeoutMs: BODIES_TIMEOUT_MS });
      } catch { standDown(); return; }
      const guard = whole.has(accountId) ? wholeKey(accountId) : null;
      for (const msg of res?.messages || []) {
        const html = await inlineCids(msg.html, { strict: true });
        await storeBody({ account: accountId, folder, uid: String(msg.uid) }, html ? { ...msg, html } : msg, { inlined: true, guard });
      }
      await forget(accountId, folder, res?.gone || []);
    }
  }

  /** The attachment half of a prefetch pass, over the messages whose bodies are
   *  already saved. Newest first, like everything else here, and it stops the
   *  moment the connection does. */
  async function fetchMissingAttachments(accountId, keep) {
    for (const e of (await newestOf(accountId, keep)).top) {
      if (!window.Connection?.isOnline?.() || !enabled() || await isWhole(accountId)) return;
      if (Date.now() < standDownUntil) return;
      const rec = await OfflineDb.get('bodies', e.body);
      if (!rec || rec.msg?.__attachmentsDone) continue;
      if (!(rec.msg?.attachments || []).length) continue;
      await waitForQuiet();
      await saveAttachmentsFor(rec);
      await sleep(PREFETCH_PAUSE_MS);
    }
  }

  /** Drop what is no longer on the server: the message list entry and any body
   *  saved for it. Also used when a queued action comes back "gone" — the two
   *  are the same fact arriving by different routes. */
  async function forget(account, folder, uids) {
    if (!uids?.length || !await usable()) return;
    for (let i = 0; i < uids.length; i += 200) {
      await OfflineDb.commit(['envelopes', 'texts', 'bodies', 'bodyIndex'], null, (t) => {
        const store = t.objectStore('envelopes');
        for (const uid of uids.slice(i, i + 200)) {
          const key = bodyKey(account, folder, uid);
          store.get(key).onsuccess = (e) => {
            const shared = e.target.result?.midKey;
            store.delete(key);
            dropBody(t, key);
            if (!shared) return;
            // Gone from one folder. The body stays for as long as another has it.
            store.index('midKey').count(IDBKeyRange.only(shared)).onsuccess = (n) => { if (!n.target.result) dropBody(t, shared); };
          };
        }
      });
    }
    envelopesChanged();
  }

  /** A folder the mail server has renumbered (api.js#_uidv): what is saved of it
   *  is filed under uids that are other messages now. */
  async function forgetFolder(account, folder) {
    if (!await usable()) return;
    const keys = await OfflineDb.keysByPrefix('envelopes', OfflineDb.k(currentUser(), account, folder, ''));
    await forget(account, folder, keys.map((key) => key.split('\u0000')[3]));
    for (const p of ['/api/thread/', '/api/message/']) await OfflineDb.deleteByPrefix('kv', OfflineDb.k(currentUser(), p));
  }

  /** Kick a pass shortly from now, collapsing a burst of callers into one. */
  function schedulePrefetch(delayMs = 5000) {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      const run = () => prefetch();
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 10000 });
      else run();
    }, delayMs);
  }

  /* ---------- storage figures, for Settings ---------- */

  async function usage() {
    if (!currentUser()) return { bytes: 0, accounts: {}, counts: { bodies: 0, envelopes: 0, outbox: 0 }, quota: null, used: null };
    return OfflineDb.usage();
  }

  return {
    init, wipe, clearMail, usable, enabled,
    remember, recall, peek, cachedSession, rememberSession,
    buildList, allSaved, hasMail, rowsOf, attachment, forget, forgetFolder,
    loadFonts, fontUrl, cacheFonts,
    prefetch, schedulePrefetch, saveShown,
    usage,
    // For offlineAll.js.
    currentUser, deviceSettings, saveDataOn, accountsForPrefetch, wholeKey, wholeAccounts,
    envelopeOf, writeEnvelopes, newestOf, trim, storeBody, inlineCids, withAttachments,
  };
})();
if (typeof window !== 'undefined') window.Offline = Offline;
