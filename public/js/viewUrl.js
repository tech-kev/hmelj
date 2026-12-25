// Hmelj — what is on screen, kept in the address.
//
//   #/all/INBOX                                  All inboxes
//   #/<account>/Projekte%2F2026?page=2&filter=unread
//   #/<account>/INBOX?q=invoice&mail=4711        a search, with a message open
//   #/all/~calendar?view=week&date=2026-12-25
//   #/all/INBOX?settings=accounts                Settings on top of the list
//
// A reload, a bookmark or a link opens the same view again. It is the fragment
// on purpose: that part never reaches the server or its logs.
//
// The address only ever FOLLOWS the screen: sync() reads the state and rewrites
// the entry that is current. It never adds one, so Back does exactly what it
// did before (app.js#navCollapseOneLevel, singlePane.js). Going Back brings an
// older entry's address with it, which is why every popstate ends in a sync().
//
// What comes in from outside is data, never trusted: parse() lets known shapes
// through, fit() replaces what this login does not have, and Settings and
// Analytics check a page's name themselves.
/* global $, $$, state, activeAccounts, hasNoAccounts, isMobileViewport,
   AccountSwitcher, SinglePane, Settings, Analytics, Tasks, Calendar,
   AttachmentViewer, Dialog, API, KEY_SEP, keyMailbox, keyUid, makeRowKey,
   rowKey, renderedRows, ensureFolders, syncFilterButtons, switchAccount,
   openFolder, openMessage, closeMessage, closeCtxMenu, isUserMenuOpen,
   openUserMenu, closeUserMenu, inCalendar */
const ViewUrl = (() => {
  // The fixed views. '~' keeps them apart from a real folder of the same name.
  const FIXED = {
    sent: '__SENT__', today: '__TODAY__', snoozed: '__SNOOZED__', scheduled: '__SCHEDULED__',
    attachments: '__ATTACH__', followup: '__FOLLOWUP__', outbox: '__OUTBOX__', calendar: '__CALENDAR__',
  };
  const FIXED_NAME = Object.fromEntries(Object.entries(FIXED).map(([name, path]) => [path, name]));
  const isFixed = (folder) => Object.hasOwn(FIXED_NAME, folder);
  const FILTERS = ['unread', 'starred', 'attachment'];
  const SCOPES = ['folder-live', 'account'];
  const CAL_VIEWS = ['month', 'week', 'day', 'agenda'];
  const NAME = /^[a-z]{1,30}$/;

  const EMPTY = {
    account: 'all', folder: 'INBOX', page: 1, filter: null, q: '', scope: 'folder', saved: null,
    calendar: null, mail: null, more: false, tasks: false, analytics: null, settings: null,
  };

  /* ---------- the two directions, as plain functions ---------- */

  /** Where a message of this view lives unless it says otherwise. */
  const home = (v) => ({
    account: v.account === 'all' ? null : v.account,
    folder: isFixed(v.folder) ? null : v.folder,
  });

  function format(v) {
    const p = new URLSearchParams();
    if (v.page > 1) p.set('page', v.page);
    if (v.filter) p.set('filter', v.filter);
    if (v.q) {
      p.set('q', v.q);
      if (v.scope && v.scope !== 'folder') p.set('scope', v.scope);
      if (v.saved) p.set('saved', v.saved);
    }
    if (v.calendar) {
      p.set('view', v.calendar.view);
      if (v.calendar.date) p.set('date', v.calendar.date);
    }
    if (v.mail) {
      const at = home(v);
      p.set('mail', v.mail.uid);
      if (v.mail.folder && v.mail.folder !== at.folder) p.set('in', v.mail.folder);
      if (v.mail.folder && v.mail.account && v.mail.account !== at.account) p.set('of', v.mail.account);
    }
    if (v.more) p.set('more', '1');
    if (v.tasks) p.set('tasks', '1');
    if (v.analytics) {
      p.set('analytics', v.analytics.tab);
      if (v.analytics.account) p.set('for', v.analytics.account);
    }
    if (v.settings) p.set('settings', v.settings);
    const folder = isFixed(v.folder) ? '~' + FIXED_NAME[v.folder] : encodeURIComponent(v.folder).replace(/^~/, '%7E');
    const query = p.toString();
    return `#/${encodeURIComponent(v.account)}/${folder}${query ? '?' + query : ''}`;
  }

  function realDate(s) {
    if (!/^\d{4}-\d\d-\d\d$/.test(s || '')) return null;
    const d = new Date(s + 'T12:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s) ? s : null;
  }

  /** An address back into a view; null for anything that is not one of ours.
   *  Single values that make no sense are dropped, the rest still counts. */
  function parse(hash) {
    const m = /^#\/([^/?]+)(?:\/([^/?]*))?(?:\?(.*))?$/s.exec(hash || '');
    if (!m) return null;
    let account, folder;
    try {
      account = decodeURIComponent(m[1]);
      const raw = m[2] || 'INBOX';
      const fixed = raw.startsWith('~') ? raw.slice(1) : '';
      folder = Object.hasOwn(FIXED, fixed) ? FIXED[fixed] : decodeURIComponent(raw);
    } catch { return null; }
    const p = new URLSearchParams(m[3] || '');
    // A row key is held together by a control character (KEY_SEP in app.js).
    const clean = (s) => (s && !/[\u0000-\u001f]/.test(s) ? s : null);
    const oneOf = (list, s) => (list.includes(s) ? s : null);
    if (!clean(account) || !clean(folder)) return null;
    const v = { ...EMPTY, account, folder };
    if (/^[1-9]\d{0,6}$/.test(p.get('page') || '')) v.page = Number(p.get('page'));
    v.filter = oneOf(FILTERS, p.get('filter'));
    v.q = p.get('q') || '';
    if (v.q) { v.scope = oneOf(SCOPES, p.get('scope')) || 'folder'; v.saved = clean(p.get('saved')); }
    if (folder === FIXED.calendar && CAL_VIEWS.includes(p.get('view'))) v.calendar = { view: p.get('view'), date: realDate(p.get('date')) };
    const uid = clean(p.get('mail'));
    if (uid) {
      const at = home(v);
      v.mail = { account: clean(p.get('of')) || at.account, folder: clean(p.get('in')) || at.folder, uid };
      // A waiting message is known by its own id alone.
      if (!v.mail.folder) v.mail.account = null;
    }
    v.more = p.get('more') === '1';
    v.tasks = p.get('tasks') === '1';
    if (NAME.test(p.get('analytics') || '')) v.analytics = { tab: p.get('analytics'), account: clean(p.get('for')) };
    v.settings = NAME.test(p.get('settings') || '') ? p.get('settings') : null;
    return v;
  }

  /** The nearest view this login has: `accounts` are the ids that are there and
   *  switched on, `start` is where the app opens by itself, `allOn` whether All
   *  inboxes is a place to go. Whether a folder exists is asked later, once the
   *  account's folders are known (showList). */
  function fit(v, { accounts, start, allOn = true }) {
    const list = (account, folder) => ({ ...v, account, folder, page: 1, filter: null, q: '', scope: 'folder', saved: null, mail: null });
    let out = v;
    const all = v.account === 'all';
    if (!all && !accounts.includes(v.account)) {
      // Search and page were about mail that is not here.
      out = list(start, isFixed(v.folder) ? v.folder : 'INBOX');
    } else if (all && start !== 'all' && accounts.length < 2) out = { ...v, account: start };
    if (out.account === 'all' ? !isFixed(out.folder) && out.folder !== 'INBOX' : out.folder === FIXED.sent) out = list(out.account, 'INBOX');
    // Switched off it is still what a search over all accounts is shown in.
    if (out.account === 'all' && out.folder === 'INBOX' && !out.q && !allOn) out = list(start, 'INBOX');
    if (out.mail?.folder && !accounts.includes(out.mail.account)) out = { ...out, mail: null };
    return out;
  }

  const here = () => ({ accounts: activeAccounts().map((a) => a.id), start: AccountSwitcher.home(), allOn: AccountSwitcher.allOn() });

  /* ---------- the screen into the address ---------- */

  function openMail() {
    if (state.openKey == null) return null;
    const key = String(state.openKey);
    if (!key.includes(KEY_SEP)) return { account: null, folder: null, uid: key };
    const at = keyMailbox(key);
    // Drafts open in the composer, which looks after itself.
    if (isDrafts(at.account, at.folder)) return null;
    return { ...at, uid: String(keyUid(key)) };
  }
  const isDrafts = (account, folder) => state.accounts.some((a) => a.id === account && a.draftsFolder === folder);

  function read() {
    return {
      account: state.currentAccount, folder: state.currentFolder,
      page: inCalendar() ? 1 : state.page,
      filter: inCalendar() || (isFixed(state.currentFolder) && state.currentFolder !== FIXED.sent) ? null
        : state.unreadOnly ? 'unread' : state.starredOnly ? 'starred' : state.attachOnly ? 'attachment' : null,
      q: state.query, scope: state.searchScope, saved: state.savedSearchId,
      calendar: inCalendar() ? Calendar.where() : null,
      mail: openMail(),
      more: isMobileViewport() && isUserMenuOpen(), tasks: Tasks.isOpen(),
      analytics: Analytics.where(), settings: Settings.where(),
    };
  }

  // Off until the start has led somewhere, and again once this login has ended.
  let on = false;
  // Any entry of ours has a state. One without was made by the browser: somebody
  // typed another address, or picked a bookmark, while the app was open.
  const MARK = { hmeljView: true };
  const mark = (hash) => { try { history.replaceState(history.state || MARK, '', hash); } catch { /* a browser that limits how often: the next change catches up */ } };

  function sync() {
    // On its way back already: this entry is being left, the next one is told
    // when it arrives.
    if (!on || arriving || SinglePane.returning()) return;
    const hash = format(read());
    if (location.hash !== hash || !history.state) mark(hash);
  }

  /* ---------- the address onto the screen ---------- */

  async function showList(v) {
    let to = v;
    if (to.account !== 'all' && !isFixed(to.folder) && to.folder !== 'INBOX') {
      const folders = await ensureFolders(to.account);
      // An empty list means they could not be read, not that there are none.
      if (folders.length && !folders.some((f) => f.path === to.folder)) to = { ...EMPTY, account: to.account };
    }
    state.unreadOnly = to.filter === 'unread';
    state.starredOnly = to.filter === 'starred';
    state.attachOnly = to.filter === 'attachment';
    syncFilterButtons();
    const saved = (state.savedSearches || []).find((s) => String(s.id) === to.saved && s.query === to.q);
    const at = { query: to.q, scope: to.scope, saved: saved?.id ?? null, calendar: to.calendar };
    if (state.currentAccount !== to.account) await switchAccount(to.account, to.folder, to.page, at);
    else await openFolder(to.folder, to.page, at);
    // Something else was opened meanwhile: that is what stays.
    return state.currentAccount === to.account && state.currentFolder === to.folder && to.folder === v.folder;
  }

  const keyOf = (mail) => (mail.folder ? makeRowKey(mail.account, mail.folder, mail.uid) : mail.uid);

  async function showMail(mail) {
    // There it would be a window of its own, which only a click may open.
    if (state.settings.readingPane === 'window' && !isMobileViewport()) return;
    if (mail.folder && isDrafts(mail.account, mail.folder)) return;
    const key = keyOf(mail);
    if (String(state.openKey) === key) return;
    const line = $$('#msg-list .msg-row').find((li) => li.dataset.openKey === key);
    if (line) { line.click(); return; }
    const row = renderedRows().find((m) => rowKey(m) === key);
    if (row) { openMessage(row); return; }
    if (!mail.folder) return;
    // Not on this page of the list (any more). Asked for first, so that one that
    // is gone leaves the list on screen instead of an error.
    const was = state.openKey, account = state.currentAccount, folder = state.currentFolder;
    const uid = keyUid(key);
    try { await API.message(mail.folder, uid, false, mail.account); } catch { return; }
    if (state.openKey !== was || state.currentAccount !== account || state.currentFolder !== folder) return;
    openMessage({ uid, folder: mail.folder, account: { id: mail.account }, seen: true });
  }

  /** What lies on top of the list, from the back to the front. */
  async function showOnTop(v) {
    if (v.more && isMobileViewport() && !isUserMenuOpen()) openUserMenu();
    if (v.analytics && !hasNoAccounts()) await Analytics.open(v.analytics);
    if (v.tasks && !Tasks.isOpen()) Tasks.open();
    if (v.settings) await Settings.show(v.settings);
  }

  /* ---------- starting ---------- */

  const KEPT = 'hmelj-view';       // an address waiting for somebody to log in
  const USER = 'hmelj-view-user';  // whose view this tab shows
  const store = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, value) { try { sessionStorage.setItem(k, value); } catch { /* then it opens the way it always did */ } },
    drop(k) { try { sessionStorage.removeItem(k); } catch { /* as above */ } },
  };
  let wanted = null, ended = false;

  /** On the way to the login page: come back here afterwards. Only the text of
   *  the fragment is kept, and it is parsed again before it is used. */
  function keep() {
    if (ended || !parse(location.hash)) return;
    store.set(KEPT, JSON.stringify({ hash: location.hash, user: store.get(USER) }));
  }

  /** Logged out on purpose. The user's name stays in this tab's storage: Back
   *  can still reach their address, and it must not open for the next person. */
  function forget() {
    ended = true;
    on = false;
    store.drop(KEPT);
  }

  /** Somebody is logged in. `ignore`: a notification or a shortcut has already
   *  said where this start leads. */
  function begin(user, { ignore = false } = {}) {
    let kept = null;
    try { kept = JSON.parse(store.get(KEPT)); } catch { /* not ours */ }
    store.drop(KEPT);
    const own = parse(location.hash);
    const from = own ? { view: own, user: store.get(USER) } : { view: parse(kept?.hash), user: kept?.user };
    wanted = !ignore && from.view && (!from.user || from.user === user) ? from.view : null;
    store.set(USER, user);
    if (!history.state) mark(location.pathname + location.search + location.hash);
  }

  /** The view this start leads to, or null for the usual one. Once: a mailbox
   *  added later opens like any first one. */
  function start() {
    const v = wanted;
    wanted = null;
    SinglePane.adoptEntry();
    return v && fit(v, here());
  }

  /** The list is there; now what was open on top of it. From here on the address
   *  follows the screen. `there`: the list is the one that was asked for. */
  async function settle(v, there = true) {
    try {
      if (v?.mail && there) await showMail(v.mail);
      if (v) await showOnTop(v);
    } catch (e) {
      console.warn('could not reopen everything that was open', e);
    } finally {
      if (!on) SinglePane.forgetStaleEntry();
      on = true;
      sync();
    }
  }

  /* ---------- another address in the open app ---------- */

  let arriving = null;

  /** First look at every popstate. True: dealt with here, it was no Back. */
  function onPopState(e) {
    if (arriving) {
      const { view } = arriving;
      arriving = null;
      if (view) go(view); else sync();
      return true;
    }
    if (!on || e.state || !location.hash) return false;
    // The entry the browser added is given back, and the view opened the way a
    // click would: otherwise Back would find entries this app knows nothing of.
    arriving = { view: parse(location.hash) };
    history.back();
    return true;
  }

  const listOf = (v) => format({ ...v, mail: null, more: false, tasks: false, analytics: null, settings: null });

  async function go(asked) {
    const v = fit(asked, here());
    closeCtxMenu();
    Dialog.cancelTop();
    if (AttachmentViewer.isOpen()) AttachmentViewer.close();
    // Unsaved work there is asked about first; until that is answered nothing moves.
    if (!v.settings && Settings.isOpen()) Settings.close();
    if (!v.settings && Settings.isOpen()) { sync(); return; }
    if (!v.analytics && Analytics.isOpen()) Analytics.close();
    if (!v.tasks) Tasks.closePanel();
    if (!v.more) closeUserMenu();
    let there = true;
    if (hasNoAccounts()) { if (v.folder === FIXED.calendar || inCalendar()) await openFolder(v.folder, 1, { calendar: v.calendar }); }
    else if (listOf(v) !== listOf(read())) there = await showList(v);
    else if (state.openKey != null && (!v.mail || keyOf(v.mail) !== String(state.openKey))) closeMessage();
    await settle(v, there);
  }

  return { format, parse, fit, sync, keep, forget, begin, start, showList, settle, onPopState };
})();
