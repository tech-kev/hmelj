// Hmelj — main app
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const state = {
  settings: null,
  accounts: [],
  currentAccount: null, // account id, or 'all' for the unified view
  identities: [],
  contacts: [],
  // Named sets of addresses (server/contactGroups.js). Read by compose's
  // recipient autocomplete, which offers each one as a single `👥 Name` token;
  // the server is what turns that back into addresses, at send.
  contactGroups: [],
  // Searches pinned to the sidebar (server/store.js#getSavedSearches). Loaded
  // once at startup and re-read after every edit; each one is re-RUN on open,
  // so nothing here is a cached result.
  savedSearches: [],
  // Unread per saved search, keyed by its id — the badges on the 🔎 sidebar
  // rows. Filled by refreshUnread() from /api/unread, which counts them off the
  // same cache read the folder badges come from. A search the cache cannot
  // answer (a `body:` term with no full-text index) has NO KEY here, which is
  // deliberately different from having a 0: that row shows no badge at all.
  savedSearchUnread: {},
  // Which saved search the list is currently showing, if any. Deliberately NOT
  // folded into currentFolder: a saved search runs against a REAL folder (or the
  // unified view), and everything from the message fetch to "Move to…" reads
  // currentFolder expecting a path a server will answer for. This is only the
  // sidebar's notion of which row is lit.
  savedSearchId: null,
  // Messages waiting to come back (server/snooze.js). Pointers, not mail: the
  // messages themselves are in the account's snooze folder on the server.
  snoozed: [],
  // Follow-up reminders (server/followUps.js): the due ones, and how many are
  // still waiting — the count that decides whether a poll needs to ask.
  followUps: { due: [], waiting: 0 },
  // The row the keyboard is ON, which is not the same as the row that is OPEN
  // (openKey). A row key, not a uid — see makeRowKey. Only
  // public/js/shortcuts.js sets it; rowClassName draws it.
  cursorKey: null,
  folders: [],
  currentFolder: 'INBOX',
  total: 0,
  messages: [],
  selected: new Set(),
  selectMode: false,
  // "Select all N in this list" (the banner under the select toolbar): set to
  // the listSignature() it was chosen for, so a folder switch or a new search
  // quietly turns it off instead of acting on a list the user is
  // no longer looking at. The keys themselves are collected only when an action
  // is run (collectAllListKeys) — selecting costs nothing.
  selectAllList: null,
  // The row showing in the reading pane, as a row key (makeRowKey). For the
  // Scheduled/Outbox/Snoozed pseudo-lists it is that item's own id, which is
  // already unique on its own.
  openKey: null,
  query: '',
  // 'folder' (the default) reads the cache: this folder's newest cached
  // messages, matched on subject/from/to only. 'account' is the escalation the
  // search footer offers — every folder of the account, asked live, matching
  // message bodies too. Reset by any new search and by leaving the folder, so
  // it is never a mode you get stuck in (see searchScopeRow). 'folder-live' is
  // the step in between: this folder only, but all of it (see coverageNote).
  searchScope: 'folder',
  // {held, total} when a search or a sorted list covers only part of its folder.
  covered: null,
  // What the SERVER says actually answered the last search — 'cache', 'index',
  // 'folder', 'inboxes', 'account' or 'starred' (see server/index.js's two list
  // routes). 'index' is 'cache' plus the message bodies, on an account whose
  // full-text index is on.
  // searchScope above is what was ASKED for; this is what was done, and the two
  // genuinely differ: a body: term is answered live even at 'folder' scope. Only
  // this one is safe to describe to the user (searchScopeRow).
  searchScopeUsed: null,
  // {done, of} (folders) while a search is running, else null. state.messages then
  // holds what has been found so far.
  searching: null,
  unreadOnly: false,
  // Toolbar's ★ (#btn-starred-only). Per-tab like unreadOnly, not a stored setting:
  // it narrows the list only, so unlike showMuted below there's nothing computed
  // server-side (badges, push) that has to agree with it.
  //
  // It is the one filter that also WIDENS scope, and does so differently per view:
  //   - All inbox      → every account, every folder that view already spans
  //   - an account's INBOX → INBOX and everything nested under it
  //   - any subfolder  → that folder and everything nested under it
  // The last two are the same rule, and the server does the widening (see
  // /api/messages/:folder) — a folder path here is just the root to search from.
  starredOnly: false,
  // The "With attachment" chip — sent as has:attachment (see listQuery). Per
  // tab, like the two above.
  attachOnly: false,
  unarchivedOnly: false, // in Gmail's All Mail: what is not in the Archive (showsUnarchived)
  // "Show muted" toggle in the All-inbox toolbar. Confirmed polarity (asked directly,
  // not guessed): UNCHECKED (this default) means filtering IS active — unread mail from
  // whatever the notification scheduler (server/schedule.js, Settings' Scheduler tab)
  // currently has muted stays hidden from the list. Checking it reveals everything
  // regardless of schedule. This still matches "by default all is always displayed" for
  // anyone who's never touched the Scheduler tab, since filtering an empty mute-set
  // hides nothing either way — see loadMessages() (sends the INVERSE as the server's
  // `hideMuted` param) and the View menu's "Show muted" (showViewMenu).
  //
  // The toggle also decides whether muted mail is COUNTED: every unread badge
  // (per account, "All inboxes", tab title, favicon, PWA/Android launcher) sums
  // the same folders the list is willing to show, so the badge can never count
  // mail the list is hiding — see server/unread.js. That's why it's a persisted
  // per-user setting (settings.showMuted, seeded into this field at boot) rather
  // than per-tab state: push notifications and the launcher badge are computed
  // server-side with no page open at all.
  showMuted: false,
  // How many messages are waiting in the send-later queue — drives the sidebar
  // badge. Per person, not per account (see SCHEDULED_FOLDER).
  scheduledCount: 0,
  // The last fetched queue, kept so renderList() can repaint the Scheduled view
  // without a round trip (see paintScheduled).
  scheduled: [],
  // Pending auto-mark-as-read, keyed by row key. A Map rather than the single timer
  // this used to be: a conversation opens several messages in one pane, each
  // expanded at its own moment, and each waits out its own delay (see
  // scheduleMarkRead). Leaving the pane clears all of them.
  markReadTimers: new Map(),
  // The row a Shift+click range extends FROM — the last row clicked without
  // Shift, whether that click opened it, Ctrl-picked it, or ticked it in select
  // mode. A row key (makeRowKey), which names the account and folder as well as
  // the uid, so a leftover anchor from another mailbox cannot match a row here.
  // Still cleared on folder/account navigation. Not found in the current list =
  // no anchor, which selectRangeTo handles.
  selectAnchorKey: null,
  // Authoritative total unread across every account, from GET /api/unread
  // (and kept live by the SSE payload + optimistic nudges). null until the
  // first fetch lands, which is when unreadTotal() falls back to the local
  // per-account sum. See refreshUnread().
  unreadTotal: null,
};

/** `onTap` makes the toast actionable — used where the fix needs a real user
 * gesture (e.g. an Android permission intent, which the OS refuses to open
 * from a timer). Without one the toast behaves exactly as it always has. */
/**
 * `actionLabel` turns the tap target into a named action ("UNDO") sitting
 * beside the message rather than the whole sentence being underlined — which,
 * on a phone and in a language whose words are longer than English's, was
 * three underlined lines of centred text and genuinely hard to read. Keeping
 * the message short and the affordance separate is what makes it legible.
 */
function toast(msg, ms = 2600, onTap = null, actionLabel = '') {
  const t = $('#toast');
  t.textContent = '';
  const label = document.createElement('span');
  label.className = 'toast-msg';
  // "Could not …: <reason>" arrives with its first half translated and the
  // reason still as the server (or api.js) words it. Whole phrases only: a
  // single word after the colon may be a name the user gave something.
  label.textContent = String(msg ?? '').replace(/: (\S+ .+)$/, (all, reason) => `: ${I18n.t(reason)}`);
  t.appendChild(label);
  const withAction = !!(onTap && actionLabel);
  if (withAction) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'toast-action';
    action.textContent = actionLabel;
    t.appendChild(action);
  }
  t.classList.toggle('has-action', withAction);
  t.hidden = false;
  t.classList.toggle('tappable', !!onTap);
  t.onclick = onTap ? () => { t.hidden = true; clearTimeout(t._timer); onTap(); } : null;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------- per-device settings ----------
 * theme/uiFont/uiFontSize/uiFontWeight used to be regular synced settings —
 * one value shared by every device signed into the account, so changing the
 * font size on a desktop also changed it on a phone. That's backwards for
 * exactly these: a phone reasonably wants its own text size and possibly
 * its own theme. Kept in localStorage (per browser) instead of server
 * settings.json (per account) from here on; nothing else moved.
 * customThemeBg/customThemeFg (the 'custom' theme's two picked colors) are
 * the same kind of per-device choice — no reason a phone and a desktop
 * should be forced to share one custom palette either. */
/* The subset owned exclusively by the theme picker (showThemePicker), which
 * writes each change straight to localStorage as it's made. Settings has no
 * control for any of them, so its own Save must leave them alone rather than
 * write back the copy its draft happened to snapshot when it was opened. */
const THEME_DEVICE_KEYS = ['theme', 'customThemeBg', 'customThemeFg'];
// keepScreenOn is device-local for the same reason the font size is: whether
// the screen should stay lit is a property of the thing with the screen. A
// phone propped up reading mail and a desktop browser tab want opposite
// answers, and they share one account.
// The offline keys ride along for the same reason: how much mail this machine
// keeps on its own disk is a property of the machine, not of the login. A phone
// and a desktop sharing one account want different answers, and public/js/
// offline.js reads them straight out of localStorage — it runs before boot()
// has a settings object at all (and message.html never gets one).
const DEVICE_SETTINGS_KEYS = [...THEME_DEVICE_KEYS, 'uiFont', 'uiFontSize', 'uiFontWeight', 'keepScreenOn',
  'offlineEnabled', 'offlineMessages', 'offlineAttachments', 'offlineMaxMb'];
const DEVICE_SETTINGS_STORAGE_KEY = 'hmelj-device-settings';

// These keys were named 'hmail-*' before the app was renamed to Hmelj. Carry
// whatever a device already has over to the new names once, then drop the old
// ones: device settings hold the theme and the UI font, so starting from
// defaults would look like the app had forgotten how the user set it up. Runs
// at load, before boot() reads any of them.
(function migrateRenamedStorageKeys() {
  // Every device-local key the app has: the theme/font settings, the login
  // language, the remembered Settings tab and account, the two "we already
  // asked you this" flags, and the cached CodexaPush token.
  const moved = ['device-settings', 'lang', 'settings-tab', 'last-account',
    'notif-prompted', 'battery-prompted', 'codexa-push-token']
    .map((k) => [`hmail-${k}`, `hmelj-${k}`]);
  try {
    for (const [from, to] of moved) {
      const v = localStorage.getItem(from);
      if (v === null) continue;
      if (localStorage.getItem(to) === null) localStorage.setItem(to, v);
      localStorage.removeItem(from);
    }
  } catch { /* private mode / no storage at all — nothing to carry over */ }
})();

function loadDeviceSettings() {
  // Repaired on every read: a font size saved before the field had limits can
  // make the app unreadable, Settings included, and reloading would keep it.
  try { return SettingLimits.repairAll(JSON.parse(localStorage.getItem(DEVICE_SETTINGS_STORAGE_KEY) || '{}')); }
  catch { return {}; }
}
function saveDeviceSettings(patch) {
  const next = { ...loadDeviceSettings(), ...patch };
  localStorage.setItem(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(next));
  Object.assign(state.settings, patch);
  return next;
}
/** Called once right after state.settings loads from the server. Applies this
 * device's own stored values over the server copy; the very first time a
 * given browser is seen (no localStorage entry yet) it seeds one from
 * whatever the server had — a pre-existing account's current look carries
 * over once, rather than every new device silently resetting to defaults —
 * and every device is free to diverge from there. */
function applyDeviceSettings() {
  const local = loadDeviceSettings();
  const seed = {};
  for (const k of DEVICE_SETTINGS_KEYS) {
    if (local[k] !== undefined) state.settings[k] = local[k];
    else seed[k] = state.settings[k];
  }
  if (Object.keys(seed).length) saveDeviceSettings(seed);
}

/** Every `state.settings = await API.saveSettings(patch)` call site needs
 * this instead of calling API.saveSettings directly — the server's response
 * is authoritative for everything EXCEPT the 4 device-local keys, which it
 * knows nothing about (or has a stale/shared value for). Without
 * re-applying them here, saving any unrelated setting — desktop
 * notifications, sort order, list layout, anything — would silently revert
 * this device's own theme/font back to whatever's on the server. */
async function saveServerSettings(patch) {
  const result = await API.saveSettings(patch);
  const local = loadDeviceSettings();
  for (const k of DEVICE_SETTINGS_KEYS) if (local[k] !== undefined) result[k] = local[k];
  state.settings = result;
  // The font settings may have just changed. Fire-and-forget: saving a setting
  // must not wait on a font download, and a failure here costs only the offline
  // copy, never the setting itself.
  ensureOfflineFonts();
  return result;
}

/**
 * One-off moves to a new default that existing users should get too, run once
 * per user and remembered in settings.uiRevision (server-side, so it happens on
 * the first device that loads the new version and never again anywhere).
 *
 * 2 — the redesign: the list layout becomes 'preview'. Most people still have
 * 'table' saved only because it was the old default, so it is switched once;
 * whoever picks a classic layout again afterwards keeps it, because the
 * revision is never lowered. A failed save just means trying again next load.
 *
 * 3 — one column: a message opens in place of the list ('off'). 'right' was
 * the old default and is stored for everybody who ever saved a setting, so it
 * says nothing about a choice; it is switched once. 'bottom' and 'window' were
 * chosen by hand and stay.
 */
const UI_REVISION = 3;
async function migrateUiRevision() {
  const rev = Number(state.settings?.uiRevision) || 0;
  if (rev >= UI_REVISION) return;
  const patch = { uiRevision: UI_REVISION };
  if (rev < 2) patch.listLayout = 'preview';
  if (rev < 3 && state.settings?.readingPane === 'right') patch.readingPane = 'off';
  try { await saveServerSettings(patch); } catch { /* offline — next time */ }
}

/* ---------- theme ---------- */
// Adding a plain preset theme = one new entry here + its [data-theme="id"]
// variable block in app.css — nothing else needs to change (the picker and
// applyTheme both read this list). 'custom' is the one
// exception — it has no static CSS block at all; its colors come from two
// user-picked colors instead (see deriveCustomTheme/applyCustomTheme below).
const THEMES = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
  { id: 'sepia', label: 'Sepia' },
  { id: 'contrast', label: 'High contrast' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'purple', label: 'Purple' },
  { id: 'pink', label: 'Pink' },
  { id: 'red', label: 'Red' },
  { id: 'green', label: 'Green' },
  { id: 'custom', label: 'Custom' },
];
function resolveTheme(pref) {
  if (pref !== 'system') return pref;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
/** Derives a full palette from just two user-picked colors (background,
 * foreground/text) via CSS color-mix() — accent/danger stay fixed at this
 * app's usual defaults (only bg/fg were asked for). Returns plain
 * {--var: value} pairs; color-mix() strings are valid custom-property
 * values, resolved lazily wherever they're actually used, so no JS-side
 * color-space math is needed here at all. */
function deriveCustomTheme(bg, fg) {
  // The light and the dark theme's own accent: one blue for both would be
  // unreadable as text on one of them.
  const light = isLightColor(bg);
  // Two (almost) equal colours would make every word in the app invisible,
  // including the way back to another theme.
  if (contrastRatio(bg, fg) < 1.8) fg = light ? '#1f1f1f' : '#f1f3f7';
  const accent = light ? '#3157d5' : '#8fabff';
  return {
    '--bg': bg,
    '--surface': `color-mix(in srgb, white 8%, ${bg} 92%)`,
    '--surface-2': `color-mix(in srgb, white 16%, ${bg} 84%)`,
    '--text': fg,
    '--text-dim': `color-mix(in srgb, ${fg} 74%, ${bg} 26%)`,
    '--border': `color-mix(in srgb, ${fg} 18%, ${bg} 82%)`,
    '--accent': accent,
    '--on-accent': light ? '#fff' : '#0d1633',
    '--accent-soft': `color-mix(in srgb, ${accent} 18%, ${bg} 82%)`,
    '--unread-bg': `color-mix(in srgb, white 8%, ${bg} 92%)`,
    '--read-bg': `color-mix(in srgb, ${fg} 4%, ${bg} 96%)`,
    '--hover': `color-mix(in srgb, ${fg} 8%, transparent)`,
    '--danger': light ? '#b42318' : '#ff9a90',
    '--on-danger': light ? '#fff' : '#3b0905',
    '--star': light ? '#b57700' : '#efb52f',
    '--ok': light ? '#1b7a48' : '#6fd3a0',
    '--shadow': light ? '0 1px 3px rgba(0,0,0,.18)' : '0 1px 4px rgba(0,0,0,.6)',
  };
}
const CUSTOM_THEME_VARS = Object.keys(deriveCustomTheme('#000000', '#ffffff'));
function applyCustomTheme() {
  const vars = deriveCustomTheme(state.settings?.customThemeBg || '#1b1f24', state.settings?.customThemeFg || '#e3e6ea');
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  // For the pages' head scripts (index.html, message.html): they paint before
  // this file has loaded, or without it, and cannot derive the palette.
  try { localStorage.setItem('hmelj-custom-theme', JSON.stringify(vars)); } catch { /* only costs a flash */ }
}
/** Inline style always wins over a stylesheet rule at equal specificity —
 * switching away from 'custom' to any other theme must explicitly drop these
 * inline overrides, or they'd silently keep overriding every other theme's
 * own CSS block forever after the first time Custom was ever picked. */
function clearCustomThemeOverrides() {
  const root = document.documentElement.style;
  for (const k of CUSTOM_THEME_VARS) root.removeProperty(k);
}
function applyTheme() {
  const resolved = resolveTheme(state.settings?.theme || 'system');
  document.documentElement.dataset.theme = resolved;
  if (resolved === 'custom') applyCustomTheme(); else clearCustomThemeOverrides();
  refreshOpenMessageTheme();
  // Native Android app shell's root-layout background (see MainActivity.kt's
  // JsBridge.setBackgroundColor()) — it shows through the WebView's top/left/right
  // safe-area margin, so it needs to track the real theme instead of staying
  // whatever fixed color the native layout XML defaults to. No-op in a real
  // browser/PWA, where window.AndroidApp doesn't exist at all.
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (bg) window.AndroidApp?.setBackgroundColor?.(bg);
  // Keeps <meta name="theme-color"> in sync with the real resolved theme (not
  // just the OS's light/dark preference — see index.html's comment on that
  // tag). Best-effort for Android Chrome PWA's system nav-bar tinting
  // specifically: that's a known, currently-open Chromium bug independent of
  // whether this tag is correct (installed standalone PWAs can ignore
  // theme-color for the gesture nav bar entirely) — this fixes the tag itself
  // regardless, and gives Chrome the best chance of getting it right.
  const themeMeta = document.getElementById('theme-color-meta');
  if (bg && themeMeta) themeMeta.content = bg;
  // Native Android app shell's status/nav bar ICON color (JsBridge.setStatusBarAppearance)
  // — separate from setBackgroundColor above, which only controls what shows through
  // the transparent bar background, not whether its icons render light or dark. Chrome
  // derives this automatically from theme-color's own luminance for the PWA (why that
  // path already looked right); the native wrapper has no such automatic behavior at
  // all and needs telling explicitly, or it just keeps whatever the system default is
  // (light/white icons) regardless of the app's actual background — invisible against
  // Hmelj's own light themes specifically, which is exactly what was reported.
  if (bg) window.AndroidApp?.setStatusBarAppearance?.(isLightColor(bg));
}
/** Perceived luminance of a '#rrggbb' color (standard weighting) — true if it reads as
 * light enough to need dark icons/text for contrast against it. Computed from the
 * theme's real --bg value rather than a per-theme-name lookup table, so it stays
 * correct automatically for every current theme (and any future one) without needing
 * a second place to keep in sync with app.css's own color choices. */
function isLightColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return true; // unparsable — default to light, matching this app's own default theme
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
}
/** WCAG contrast of two '#rrggbb' colours, 1 (the same) to 21. */
function contrastRatio(a, b) {
  const lum = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  applyTheme();
  // The System preview on the Appearance page follows too.
  const tile = $('.set-theme[data-theme-value="system"] .set-theme-pv');
  if (tile) tile.dataset.theme = resolveTheme('system');
});

/** A message body's iframe bakes its colors into a static srcdoc at render
 * time (see MessageFrame.create in buildMessageCard) — changing the theme
 * afterward doesn't retroactively touch it, so without this the body stays
 * in whatever theme was active when it was opened. Every card carries the
 * options it was built from (card.__frameOpts); rebuilding just the iframes
 * here (not the whole message-view) avoids re-fetching or re-wiring anything
 * that hasn't changed. */
function refreshOpenMessageTheme() {
  if ($('#message-view')?.hidden) return;
  // Every open card, not one: with conversation view on the pane can hold
  // several message bodies at once. Each card parked its own build options on
  // itself when it was built (see buildMessageCard).
  for (const card of $$('#message-view .mv-card')) {
    const slot = $('.mv-body-slot', card);
    if (!slot || !card.__frameOpts) continue;
    slot.innerHTML = '';
    slot.appendChild(MessageFrame.create({ ...card.__frameOpts, ...themeColorsForFrame() }));
  }
}

/**
 * Re-renders every open message body with the CURRENT font settings.
 *
 * refreshOpenMessageTheme above rebuilds from each card's parked
 * `__frameOpts`, which were captured when the card was built — so on their own
 * they carry the font that was in force then, and changing the font in Settings
 * left whatever was already open looking exactly as before. Which reads as the
 * setting not working, since the message you are staring at is the one you
 * changed it for.
 */
function refreshOpenMessageFonts() {
  if ($('#message-view')?.hidden) return;
  const fontFamily = migrateFontValue(state.settings.messageFont);
  const fontSize = state.settings.messageFontSize || 15;
  const fontOverride = !!state.settings.messageFontOverride;
  for (const card of $$('#message-view .mv-card')) {
    if (card.__frameOpts) Object.assign(card.__frameOpts, { fontFamily, fontSize, fontOverride, fonts: state.customFonts });
  }
  refreshOpenMessageTheme();
}

/* ---------- theme picker dialog ---------- */
let themePickerFocus = null;
function closeThemePicker() {
  $('#theme-picker-backdrop')?.remove();
  document.removeEventListener('keydown', themePickerEscHandler);
  themePickerFocus?.();
  themePickerFocus = null;
}
function themePickerEscHandler(e) { if (e.key === 'Escape') closeThemePicker(); }

/** Inline style string for the Custom swatch's own live preview — same idea
 * as every other swatch's `[data-theme="id"]` (a real, live-themed miniature,
 * not a hardcoded color chip), just set directly as inline custom properties
 * on this one preview element instead of via a matching stylesheet rule,
 * since 'custom' has no static CSS block for `[data-theme="custom"]` to hook. */
function customSwatchStyle(bg, fg) {
  return Object.entries(deriveCustomTheme(bg, fg)).map(([k, v]) => `${k}:${v}`).join(';');
}

function showThemePicker() {
  closeThemePicker();
  const current = state.settings.theme || 'system';
  const customBg = state.settings.customThemeBg || '#1b1f24';
  const customFg = state.settings.customThemeFg || '#e3e6ea';
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop dialog-backdrop';
  backdrop.id = 'theme-picker-backdrop';
  themePickerFocus = Dialog.keepFocus('#btn-user-menu');
  backdrop.innerHTML = `
    <div class="modal dialog" role="dialog" aria-modal="true">
      <div class="dialog-title">${I18n.t('Theme')}</div>
      <div class="dialog-body">
        <div class="theme-grid">
          ${THEMES.filter((t) => t.id !== 'custom').map((t) => `
            <button type="button" class="theme-swatch${t.id === current ? ' active' : ''}" data-theme-value="${t.id}">
              <span class="theme-swatch-preview" data-theme="${resolveTheme(t.id)}"><span class="tsp-accent"></span></span>
              <span class="theme-swatch-label">${I18n.t(t.label)}</span>
            </button>`).join('')}
          <button type="button" class="theme-swatch${current === 'custom' ? ' active' : ''}" data-theme-value="custom">
            <span class="theme-swatch-preview" id="custom-swatch-preview" style="${customSwatchStyle(customBg, customFg)}"><span class="tsp-accent"></span></span>
            <span class="theme-swatch-label">${I18n.t('Custom')}</span>
          </button>
        </div>
        <div class="theme-custom-pickers" id="theme-custom-pickers" ${current === 'custom' ? '' : 'hidden'}>
          <label>${I18n.t('Background')} <input type="color" id="theme-custom-bg" value="${customBg}"></label>
          <label>${I18n.t('Foreground')} <input type="color" id="theme-custom-fg" value="${customFg}"></label>
        </div>
      </div>
      <div class="dialog-buttons"><button class="link-btn dialog-cancel">${I18n.t('Close')}</button></div>
    </div>`;
  document.body.appendChild(backdrop);

  const pickers = backdrop.querySelector('#theme-custom-pickers');
  backdrop.querySelectorAll('.theme-swatch').forEach((btn) => btn.addEventListener('click', () => {
    const value = btn.dataset.themeValue;
    backdrop.querySelectorAll('.theme-swatch').forEach((b) => b.classList.toggle('active', b === btn));
    pickers.hidden = value !== 'custom';
    saveDeviceSettings({ theme: value });
    applyTheme();
  }));
  // Native <input type="color"> fires 'input' continuously while dragging —
  // gives the same instant live-preview feel as every other swatch's plain
  // click, both for the real app (applyTheme) and this dialog's own swatch.
  const updateCustom = () => {
    const newBg = backdrop.querySelector('#theme-custom-bg').value;
    const newFg = backdrop.querySelector('#theme-custom-fg').value;
    saveDeviceSettings({ theme: 'custom', customThemeBg: newBg, customThemeFg: newFg });
    applyTheme();
    backdrop.querySelector('#custom-swatch-preview').setAttribute('style', customSwatchStyle(newBg, newFg));
  };
  backdrop.querySelector('#theme-custom-bg').addEventListener('input', updateCustom);
  backdrop.querySelector('#theme-custom-fg').addEventListener('input', updateCustom);
  backdrop.querySelector('.dialog-cancel').addEventListener('click', closeThemePicker);
  Dialog.onOutsideClick(backdrop, closeThemePicker);
  document.addEventListener('keydown', themePickerEscHandler);
}

/* ---------- fonts (App font / Message font) ----------
 * Generic CSS family keywords, not specific named fonts like the old preset
 * list ("Arial", "Georgia", …) — every browser/WebView guarantees these
 * resolve to genuinely distinct installed fonts, unlike a specific name,
 * which silently depends on whatever the OS's own font-substitution table
 * happens to alias it to (often nothing visually different from the default
 * at all — confirmed the actual cause of "changing the font doesn't seem to
 * do anything" on Android). Custom admin-uploaded fonts (server/fonts.js)
 * are appended as their own family names — those DO resolve to a real,
 * specific typeface, since they're registered via an actual @font-face
 * rule, not OS name-substitution. */
const GENERIC_FONTS = [
  ['system-ui', 'System default'],
  ['serif', 'Serif'],
  ['sans-serif', 'Sans-serif'],
  ['monospace', 'Monospace'],
  ['cursive', 'Cursive'],
];
// Old specific-name presets this replaced — remapped lazily wherever a
// stored uiFont/messageFont value is read for display/apply, not rewritten
// in storage until the user next hits Save on that setting (simplest-
// correct: no migration script or version flag needed, self-heals per
// account/device the next time either setting is touched).
const FONT_MIGRATE = {
  Arial: 'sans-serif', Verdana: 'sans-serif', Tahoma: 'sans-serif', Roboto: 'sans-serif',
  Georgia: 'serif', 'Times New Roman': 'serif',
  'Courier New': 'monospace',
};
const GENERIC_FONT_IDS = new Set(GENERIC_FONTS.map(([id]) => id));
function migrateFontValue(v) {
  if (FONT_MIGRATE[v]) return FONT_MIGRATE[v];
  if (GENERIC_FONT_IDS.has(v)) return v;
  if ((state.customFonts || []).some((f) => f.family === v)) return v;
  return 'system-ui';
}
/** A generic keyword (serif, sans-serif, …) must NOT be quoted in CSS — a
 * quoted 'serif' is parsed as a literal (nonexistent) font family NAMED
 * "serif", not the generic keyword, and would silently fail to apply at
 * all. An actual font name (a custom uploaded family, which may contain
 * spaces) needs quoting instead, same as any font-family value normally
 * would. */
function fontFamilyCss(font) {
  return GENERIC_FONT_IDS.has(font) ? font : `'${font}', system-ui, sans-serif`;
}
/** The app chrome ships its own face (Instrument Sans, public/fonts) and puts
 * it behind the long-standing default value 'system-ui', so every existing
 * account gets the new look without a settings migration. 'os-ui' is the
 * escape hatch for people who want the real operating-system font back. The
 * message font is NOT routed through here: mail keeps rendering in the
 * reader's own system font. */
const UI_OS_FONT = 'os-ui';
const UI_FONT_STACK = "'Instrument Sans', system-ui, sans-serif";
const UI_OS_FONT_STACK = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
function uiFontCss(font) {
  if (font === 'system-ui') return UI_FONT_STACK;
  if (font === UI_OS_FONT) return UI_OS_FONT_STACK;
  return fontFamilyCss(font);
}
function migrateUiFontValue(v) {
  return v === UI_OS_FONT ? v : migrateFontValue(v);
}

/** Only 400/700 are kept as options — same root cause as the font-name fix
 * above: an intermediate weight like 500 ("Medium") only renders distinctly
 * if the actual substituted font ships a real Medium face, which generic
 * system-font aliases frequently don't expose even when the underlying font
 * file has one (confirmed the cause of "Normal and Medium look identical").
 * Regular + Bold are the two weights virtually every font, everywhere,
 * reliably provides. A still-stored old 500 (from before this changed) is
 * remapped down to 400 (closer to its old visual result than jumping up to
 * bold) — same lazy, no-migration-script approach as migrateFontValue. */
function migrateUiWeight(w) { return +w === 700 ? 700 : 400; }

/* ---------- UI chrome font (whole app, not the message-content pane) ---------- */
function applyUiFont() {
  const s = state.settings;
  if (!s) return;
  const font = migrateUiFontValue(s.uiFont);
  const root = document.documentElement.style;
  root.setProperty('--ui-font', uiFontCss(font));
  root.setProperty('--ui-scale', SettingLimits.repair('uiFontSize', s.uiFontSize) / 14);
  root.setProperty('--ui-weight', migrateUiWeight(s.uiFontWeight));
}

/** Injects one <style> of @font-face rules for every admin-uploaded custom
 * font into the main document's own <head> — the App font picker's route to
 * an actual custom typeface (the sandboxed message iframe registers the
 * same fonts separately for the Message font picker, see messageFrame.js's
 * buildFontFaceCss — @font-face doesn't cross a srcdoc iframe boundary).
 * Called once at boot and again whenever the Admin tab uploads/deletes a
 * font, so this device picks up the change without a full reload. */
function applyCustomFontFaces() {
  let style = document.getElementById('custom-fonts-css');
  if (!style) {
    style = document.createElement('style');
    style.id = 'custom-fonts-css';
    document.head.appendChild(style);
  }
  style.textContent = MessageFrame.buildFontFaceCss(state.customFonts || []);
}
/**
 * Save the font files this device actually reads mail in, so they survive going
 * offline.
 *
 * Only the families the two font settings NAME, and only their real styles — at
 * most a handful of files. Which families those are is a question only this file
 * can answer, which is why offline.js takes the list rather than working it out:
 * it is a settings question, not a caching one. Passing the current list also
 * evicts whatever family was selected before.
 */
function ensureOfflineFonts() {
  const wanted = new Set([
    migrateFontValue(state.settings?.uiFont),
    migrateFontValue(state.settings?.messageFont),
  ]);
  const urls = (state.customFonts || [])
    .filter((f) => wanted.has(f.family))
    .flatMap((f) => Object.values(f.styles || {}).filter(Boolean));
  return Offline.cacheFonts(urls);
}

async function refreshCustomFonts() {
  try { state.customFonts = await API.fonts(); } catch { state.customFonts = state.customFonts || []; }
  applyCustomFontFaces();
}

/** The active theme's real colors, for the sandboxed message-body iframe (see
 * messageFrame.js) — so a message reads in Sepia/Contrast/Midnight tones
 * like the rest of the app, not always plain white regardless of theme. */
function themeColorsForFrame() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: v('--surface', '#ffffff'),
    fg: v('--text', '#1f1f1f'),
    link: v('--accent', '#3157d5'),
    dim: v('--text-dim', '#888888'),
  };
}

/* ---------- date formatting ---------- */
const MONTHS = { get list() { return I18n.months(); } };
/** The time of day, by Settings › Time format. */
function fmtTime(d) {
  d = new Date(d);
  const min = String(d.getMinutes()).padStart(2, '0');
  if (state.settings.timeFormat === '12') return `${d.getHours() % 12 || 12}:${min} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  return `${String(d.getHours()).padStart(2, '0')}:${min}`;
}

/** The date of an all-day event, which is kept as UTC midnight. */
function fmtDay(ms) {
  const u = new Date(ms);
  return fmtDate(new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate(), 12), { dateOnly: true });
}

function fmtDate(d, { long = false, dateOnly = false } = {}) {
  if (!d) return '';
  d = new Date(d);
  const s = state.settings;
  const pad = (n) => String(n).padStart(2, '0');
  const time = fmtTime(d);
  const today = new Date();
  if (!long && !dateOnly && d.toDateString() === today.toDateString()) return time;
  let date;
  switch (s.dateFormat) {
    case 'MM/DD/YYYY': date = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`; break;
    case 'YYYY-MM-DD': date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; break;
    case 'D MMM YYYY': date = `${d.getDate()} ${MONTHS.list[d.getMonth()]} ${d.getFullYear()}`; break;
    default: date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  }
  // Non-today rows in the compact list column also get the time now (used to
  // be date-only); the date cell has no nowrap so this wraps to two lines.
  return dateOnly ? date : `${date} ${time}`;
}

/* ---------- folders ---------- */
// Names of SVGs in public/images (see iconHtml), not glyphs: the sidebar draws
// them as masks so they follow the theme and the selected row's colour.
const FOLDER_ICONS = { '\\Inbox': 'inbox', '\\Drafts': 'compose', '\\Sent': 'send', '\\Junk': 'spam', '\\Trash': 'trash', '\\Archive': 'archive' };
const FOLDER_ROLES = { '\\Drafts': 'draftsFolder', '\\Sent': 'sentFolder', '\\Junk': 'junkFolder', '\\Trash': 'trashFolder', '\\Archive': 'archiveFolder' };
/** The account's own mapping (Settings > Folders) decides which folder is the
 *  Trash, not the server's flag: that is where mail really goes. The flag only
 *  speaks for a role the account says nothing about. */
function folderIcon(f, account) {
  if (f.path.toUpperCase() === 'INBOX') return 'inbox';
  const a = account || {};
  const role = Object.keys(FOLDER_ROLES).find((use) => a[FOLDER_ROLES[use]] === f.path);
  if (role) return FOLDER_ICONS[role];
  return (!a[FOLDER_ROLES[f.specialUse]] && FOLDER_ICONS[f.specialUse]) || 'folder';
}

/** The sidebar's account order, from settings.accountOrder (server-side, so
 * it's the same on every device — see server/store.js). Ids the saved order
 * doesn't mention keep their natural relative order and sort last, which is
 * what makes a newly added (or newly shared-in) account appear at the bottom
 * instead of silently vanishing from a list that never heard of it. */
function orderedAccounts(list) {
  const order = state.settings?.accountOrder;
  if (!order?.length) return list;
  // Rank of "not in the saved order" is order.length, not Infinity — two such
  // accounts would otherwise compare as Infinity - Infinity = NaN, which is
  // not a valid comparator result. Ties fall through to the original index.
  const rank = (a) => { const i = order.indexOf(a.id); return i === -1 ? order.length : i; };
  return list
    .map((a, i) => [a, i])
    .sort(([a, i], [b, j]) => (rank(a) - rank(b)) || (i - j))
    .map(([a]) => a);
}

/** Accounts eligible for active use (sidebar, unified view, sync) — disabled
 * accounts stay in state.accounts (Settings needs to list/re-enable them)
 * but are otherwise invisible everywhere else. */
function activeAccounts() {
  return orderedAccounts(state.accounts.filter((a) => !a.disabled));
}

/** EVERY account, disabled ones included, in the same order the sidebar shows
 * them — what Settings lists and every account picker in it selects from, so a
 * reordered sidebar doesn't leave the dropdowns in creation order. Disabled
 * accounts sort with the rest (they hold their saved position, see
 * currentAccountOrder) and simply appear wherever that puts them. */
function allAccounts() {
  return orderedAccounts(state.accounts);
}

/* ---------- account reordering ----------
 * "Move up" / "Move down" in each account's menu (showAccountMenu). This used
 * to be a separate edit mode behind a ↕ button next to Compose; with the
 * accounts drawn as stacks that each carry their own menu button, one step per
 * choice is easier to find than a mode, and it saves at once. Settings › Mail
 * accounts has the same order to drag (settings.js#bindAccountDrag). */

/** The full order to save, given `activeIds` — the ids of the rows actually on
 * screen, in the order they're now shown.
 *
 * The sidebar only ever shows ACTIVE accounts, so a disabled one has no row to
 * drag and no say in the new sequence. Rather than sweeping those to the end
 * (which silently threw away a position the user had deliberately set, so
 * re-enabling the account left it stranded at the bottom), each keeps the exact
 * slot it already holds in the saved order, and the visible accounts fill the
 * remaining slots in their new order. Disable → reorder everything else →
 * re-enable therefore puts the account back where it was.
 *
 * An account with no saved slot at all — never ordered, or attached while
 * disabled — still goes last; there's no position to preserve for it. Stale ids
 * (accounts since deleted) are dropped on the way through. */
function mergedAccountOrder(activeIds) {
  const prev = state.settings?.accountOrder || [];
  const queue = [...activeIds];
  const out = [];
  for (const id of prev) {
    if (!state.accounts.some((a) => a.id === id)) continue; // account is gone — drop the stale id
    if (activeIds.includes(id)) { if (queue.length) out.push(queue.shift()); } // a visible slot: fill from the new order
    else out.push(id); // disabled — pinned exactly where it already was
  }
  out.push(...queue); // visible accounts that had no slot yet
  for (const a of state.accounts) if (!out.includes(a.id)) out.push(a.id); // ...and anything else, e.g. attached while disabled
  return out;
}

/** Saves a complete account order straight away. Optimistic: everything that
 *  lists accounts follows at once, and goes back if the server refuses.
 *  Resolves to whether it was saved. */
async function saveAccountOrder(next) {
  const before = state.settings.accountOrder;
  state.settings.accountOrder = next;
  renderAccounts();
  try {
    await saveServerSettings({ accountOrder: next });
    return true;
  } catch (e) {
    // Unless a newer order has replaced this one meanwhile.
    if (state.settings.accountOrder === next) state.settings.accountOrder = before;
    renderAccounts();
    toast('Could not save order: ' + e.message, 5000);
    return false;
  }
}

/** Moves one account a step up (-1) or down (+1) among the visible ones. */
async function moveAccount(id, delta) {
  // Works purely on the visible rows; mergedAccountOrder folds the result back
  // into the full order, disabled accounts included.
  const ids = activeAccounts().map((a) => a.id);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  await saveAccountOrder(mergedAccountOrder(ids));
}

/** The two reorder entries for an account's menu, in the shared menu format
 *  (see openCtxMenu). Disabled at the ends rather than left out, so the menu
 *  keeps its shape and says why nothing moves. `across`: the accounts stand
 *  side by side there (accountSwitcher.js), not one below the other. */
function accountOrderMenuItems(accountId, { across = false } = {}) {
  const ids = activeAccounts().map((a) => a.id);
  const i = ids.indexOf(accountId);
  if (i < 0 || ids.length < 2) return [];
  return [
    { label: across ? 'Move left' : 'Move up', icon: across ? 'chevron-left' : 'chevron-up', disabled: i === 0, onClick: () => moveAccount(accountId, -1) },
    { label: across ? 'Move right' : 'Move down', icon: across ? 'chevron-right' : 'chevron-down', disabled: i === ids.length - 1, onClick: () => moveAccount(accountId, 1) },
  ];
}

/* ---------- no mailbox yet ---------- */

/**
 * True when this user has no mailbox at all — neither one of their own nor one
 * shared with them. `/api/accounts` returns both (accounts.js#listAccounts), so
 * this single check covers a grantee who owns nothing, which is a real case: an
 * account can be shared with a Hmelj user who never adds one themselves.
 *
 * Everything mail-related is meaningless in that state, and used to prove it the
 * hard way — Compose, draft autosave, search and the rest all reached the server
 * and came back with "No mail account selected", one toast per attempt. The app
 * offers the wizard on first run and stops initialising if you cancel it, but
 * the UI stayed live afterwards, so a new user could wander straight into that
 * wall. Now the mail surfaces are simply not offered until there is a mailbox.
 */
function hasNoAccounts() {
  return !state.accounts?.length;
}

/**
 * Gate for anything that needs a mailbox. Returns false (and says why, and
 * offers the wizard) when there is none, so a caller reads as:
 *   if (!requireAccount()) return;
 */
function requireAccount() {
  if (!hasNoAccounts()) return true;
  toast(I18n.t('Add a mail account first'), 4000);
  addFirstAccount();
  return false;
}

/** Opens the account form. Saving it runs accountsChanged(), which brings the
 *  rest of the app up. */
function addFirstAccount() { Settings.accountWizard(); }

/**
 * Catches the screen up with the list of accounts after one was added, removed
 * or switched off here, or shared by (or taken back from) somebody else.
 *
 * Every way of getting a first mailbox ends up here, so it is also what
 * finishes boot(): without that, an account added after the first form was
 * closed showed its mail but got no live updates until the page was reloaded.
 */
async function accountsChanged() {
  const had = !document.body.classList.contains('no-accounts');
  [state.accounts, state.identities] = await Promise.all([API.accounts(), API.identities()]);
  Compose.setIdentities(state.identities);
  applyAccountGate();
  renderAccounts();
  if (hasNoAccounts()) {
    state.currentAccount = 'all';
    API.account = null;
    state.messages = [];
    if (!inCalendar()) closeMessage();
    return;
  }
  if (!state.mailStarted) { await startMail(); return; }
  if (!had) { await switchAccount(AccountSwitcher.home()); return; }
  // The account being viewed was deleted, OR just disabled (it is about to
  // disappear from the sidebar either way).
  if (state.currentAccount !== 'all' && !activeAccounts().some((a) => a.id === state.currentAccount)) {
    await switchAccount(activeAccounts()[0]?.id || 'all');
    return;
  }
  scheduleReconcile();
}

/**
 * Reflects the presence of a mailbox in the chrome. The class does the visual
 * half (app.css hides compose, search, refresh and select-mode); the guards on
 * the handlers do the other half, because hiding a control is not the same as
 * disabling it — a keyboard shortcut or a stale click still reaches the code.
 */
function applyAccountGate() {
  const none = hasNoAccounts();
  document.body.classList.toggle('no-accounts', none);
  if (none) renderNoAccountState();
}

/** The message list, when there is no mailbox to list. */
function renderNoAccountState() {
  const ul = $('#msg-list');
  if (!ul) return;
  ul.innerHTML = `<li class="no-account-state">
    <img class="no-account-mark" src="/icons/icon-mark.svg" alt="" width="88" height="88">
    <h2>${esc(I18n.t('No mail account yet'))}</h2>
    <p>${esc(I18n.t('Hmelj reads mailboxes you attach to it — your own IMAP server, Gmail, Outlook, an Exchange server. Add one and your mail appears here.'))}</p>
    <p><button class="send-btn" id="empty-add-account">${esc(I18n.t('Add mail account'))}</button></p>
    <p class="no-account-hint">${esc(I18n.t('Someone can also share one of their accounts with you — it shows up here on its own once they do.'))}</p>
  </li>`;
  $('#empty-add-account', ul)?.addEventListener('click', () => addFirstAccount());
  // The account may be gone while a scheduled message was still waiting for it.
  API.scheduled().then((list) => {
    if (!list.length || !hasNoAccounts()) return;
    const p = document.createElement('p');
    p.className = 'no-account-kept';
    p.textContent = I18n.t('Messages that were not sent are kept: {n}. You find them under Scheduled mail once there is an account again.').replace('{n}', list.length);
    $('.no-account-state h2', ul)?.after(p);
  }).catch(() => { /* offline: nothing to add */ });
}

/* ---------- sidebar: fixed views, account stacks, folder tree ----------
 * Its parts, top to bottom, but for All inboxes, which leads:
 *   #account-list  one stack per account: the account's avatar, name and
 *                  address and, opened, its folders as a tree drawn to any
 *                  depth from f.parent (server/folderTree.js).
 *   #folder-list   the fixed views — All inboxes, Snoozed, Scheduled, Today,
 *                  All sent, Attachments, Follow up, Outbox (renderSmartRows),
 *                  in a section that folds away. The pseudo-folder rows keep
 *                  their data-path, which is how their own badge painters find
 *                  them. Starred is not among them: it is one of the filters
 *                  over the list, and works in every folder there.
 *   #inbox-list    All inboxes, on its own above the first account. Phones have
 *                  it among the views instead.
 *   #saved-list    the saved searches, in a section that folds away.
 *
 * Only the CURRENT account's folders are state.folders, which is what the rest
 * of the app reads (move targets, folder names, protected-folder checks). Every
 * other account's tree comes from folderCache, fetched the first time its stack
 * is opened and refreshed at the same moments state.folders is.
 *
 * renderAccounts() runs on every count change, so it only rebuilds when the
 * SHAPE of the sidebar changed (sidebarShape); otherwise it patches numbers in
 * place, which keeps the scroll position, a hover and an open menu where they
 * were.
 */
const SIDEBAR_OPEN_KEY = 'hmelj-sidebar-open';
const SAVED_OPEN_KEY = '\u0000saved';
const VIEWS_OPEN_KEY = '\u0000views';
const COLUMN_OPEN_KEY = '\u0000column';
let sidebarOpenState = null;
const folderCache = new Map();    // accountId -> folder list, as /api/folders returns it
const folderLoads = new Map();    // accountId -> the request in flight
const folderLoadedAt = new Map(); // accountId -> ms; throttles the background refreshes
let sidebarShapeSig = '';

/** What is folded open, per device: { key: 1 | 0 }. A missing key means "the
 *  default" (see isStackOpen / isFolderOpen). localStorage can throw (private
 *  mode, a full quota); the tree then still works, it just forgets on reload. */
function openMap() {
  if (!sidebarOpenState) {
    try { sidebarOpenState = JSON.parse(localStorage.getItem(SIDEBAR_OPEN_KEY) || '{}'); } catch { sidebarOpenState = null; }
    if (!sidebarOpenState || typeof sidebarOpenState !== 'object' || Array.isArray(sidebarOpenState)) sidebarOpenState = {};
  }
  return sidebarOpenState;
}
function setOpenFlags(entries) {
  const m = openMap();
  for (const [k, v] of entries) m[k] = v ? 1 : 0;
  try { localStorage.setItem(SIDEBAR_OPEN_KEY, JSON.stringify(m)); } catch { /* see openMap */ }
}
/** Account id, or account id plus folder path, joined by a character no
 *  folder path contains. */
const treeKey = (accountId, path) => (path == null ? String(accountId) : `${accountId}\u001f${path}`);
const singleAccount = () => activeAccounts().length === 1;

/** A stack nobody has folded yet: the first account is open, the rest are
 *  shut, which is what a first start looks like in the design. With only one
 *  account there is nothing to stack, so it is always open. */
function isStackOpen(a) {
  if (singleAccount()) return true;
  const v = openMap()[treeKey(a.id)];
  return v === undefined ? activeAccounts()[0]?.id === a.id : !!v;
}
/** A folder nobody has folded yet: INBOX open (its subfolders are where most
 *  people file mail), everything else shut. */
function isFolderOpen(accountId, f) {
  const v = openMap()[treeKey(accountId, f.path)];
  return v === undefined ? f.path.toUpperCase() === 'INBOX' : !!v;
}

function foldersOf(accountId) {
  if (accountId === state.currentAccount && state.folders?.length) return state.folders;
  return folderCache.get(accountId) || null;
}

/** One account's folder list into folderCache — from the cache when it is
 *  younger than `maxAge`, otherwise asked for. A failure leaves whatever was
 *  there before (or an empty list, so an unreachable account cannot keep the
 *  sidebar asking in a loop). */
function ensureFolders(accountId, { maxAge = Infinity } = {}) {
  const at = folderLoadedAt.get(accountId);
  if (folderCache.has(accountId) && at && Date.now() - at < maxAge) return Promise.resolve(folderCache.get(accountId));
  if (folderLoads.has(accountId)) {
    // "Now" (after a rename or delete) must not settle for a request that may
    // have been answered before it.
    if (!maxAge) return folderLoads.get(accountId).then(() => ensureFolders(accountId, { maxAge }));
    return folderLoads.get(accountId);
  }
  const p = API.folders(accountId)
    .then((list) => {
      folderCache.set(accountId, list);
      if (accountId === state.currentAccount) state.folders = list;
      return list;
    })
    .catch(() => {
      if (!folderCache.has(accountId)) folderCache.set(accountId, []);
      return folderCache.get(accountId);
    })
    .finally(() => { folderLoadedAt.set(accountId, Date.now()); folderLoads.delete(accountId); });
  folderLoads.set(accountId, p);
  return p;
}

/** Re-reads the folder lists of the OTHER accounts whose stacks are open, so
 *  their numbers move with everything else. Throttled: loadFolders() runs
 *  after nearly every action, and these are a request per account. An account
 *  the server has just reported a change for is asked again at once (see
 *  foldersOutdated). */
function refreshOpenStacks(maxAge = 20e3) {
  const want = activeAccounts().filter((a) => a.id !== state.currentAccount && isStackOpen(a));
  if (!want.length) return;
  Promise.all(want.map((a) => ensureFolders(a.id, { maxAge: folderLoadedAt.has(a.id) ? maxAge : 0 }))).then(() => renderAccounts());
}

/** Something changed in this mailbox (every one, without an id): its cached
 *  folder list is drawn until the next refresh, but counts as too old for it. */
function foldersOutdated(accountId) {
  if (accountId) folderLoadedAt.delete(accountId); else folderLoadedAt.clear();
}

/**
 * The folders a sidebar shows, as a tree: { roots, byPath }, each node
 * { f, kids, parent }.
 *
 * Hidden folders and Hmelj's own (`system`, today the Snoozed folder) are not
 * drawn — but they must not take their children with them, so a visible folder
 * whose parent is not drawn hangs from the nearest ancestor that is. The list
 * arrives in depth-first order (folderTree.js#sortFolderTree), so pushing in
 * list order keeps every level sorted the way the server sorted it.
 */
function buildFolderTree(list) {
  const byPath = new Map();
  for (const f of list || []) if (!f.system && !f.hidden) byPath.set(f.path, { f, kids: [], parent: null });
  const all = new Map((list || []).map((f) => [f.path, f]));
  const roots = [];
  for (const f of list || []) {
    const node = byPath.get(f.path);
    if (!node) continue;
    let p = f.parent;
    // Bounded, in case a server ever reports a cycle the server-side sort
    // missed — a loop here would hang the page.
    for (let hops = 0; p && !byPath.has(p) && hops < 64; hops++) p = all.get(p)?.parent ?? null;
    const parent = p && p !== f.path ? byPath.get(p) : null;
    if (parent) { node.parent = parent; parent.kids.push(node); } else roots.push(node);
  }
  return { roots, byPath };
}

const subtreeUnseen = (n) => n.kids.reduce((sum, k) => sum + subtreeUnseen(k), n.f.unseen || 0);

/** The number a folder row shows. Open, or without subfolders: its own. Folded
 *  with subfolders: its own plus everything under it, marked as a roll-up when
 *  that adds anything — otherwise unread mail three levels down would be
 *  invisible until somebody went looking. */
function folderCountFor(accountId, n) {
  const own = n.f.unseen || 0;
  if (!n.kids.length || isFolderOpen(accountId, n.f)) return { n: own, roll: false };
  const sum = subtreeUnseen(n);
  return { n: sum, roll: sum > own };
}

/** Puts `n` into a row's `.f-count`, adding or removing the pill as needed —
 *  a number change never touches anything else in the row. */
function setCount(el, n, { roll = false } = {}) {
  if (!el) return;
  let span = el.querySelector(':scope > .f-count');
  if (!n) { span?.remove(); return; }
  if (!span) {
    span = document.createElement('span');
    span.className = 'f-count';
    el.insertBefore(span, el.querySelector(':scope > .row-more, :scope > .acct-chev, :scope > .saved-chev'));
  }
  if (span.textContent !== String(n)) span.textContent = n;
  span.classList.toggle('roll', !!roll);
}

/** The names servers give the special folders on their own, in English. */
const DEFAULT_FOLDER_NAMES = {
  '\\Drafts': ['Drafts', /^drafts?$/i],
  '\\Sent': ['Sent', /^sent( (items|mail|messages))?$/i],
  '\\Junk': ['Spam', /^(spam|junk|junk e-?mail|bulk mail)$/i],
  '\\Trash': ['Trash', /^(trash|bin|deleted( (items|messages))?)$/i],
  '\\Archive': ['Archive', /^archives?$/i],
};
/** Display name of a folder: the server's own, except INBOX, which every
 *  provider calls something different, and a special folder still carrying its
 *  English default ("Drafts"), which both read better in the user's language.
 *  A name somebody gave it stays. */
function folderLabel(f) {
  if (f.path.toUpperCase() === 'INBOX') return I18n.t('Inbox');
  const [name, isDefault] = DEFAULT_FOLDER_NAMES[f.specialUse] || [];
  return I18n.lang() !== 'en' && isDefault?.test(f.name) ? I18n.t(name) : f.name;
}

/** The same for a whole path, part by part: "Posteingang/Rechnungen" rather
 *  than "INBOX/Rechnungen". `list` is the account's folders. */
function folderPathLabel(f, list = []) {
  const d = f.delimiter || list.find((x) => x.delimiter)?.delimiter;
  if (!d) return folderLabel(f);
  const parts = f.path.split(d);
  return parts.map((part, i) => {
    const path = parts.slice(0, i + 1).join(d);
    return folderLabel(path === f.path ? f : list.find((x) => x.path === path) || { path, name: part });
  }).join(d);
}

/** One row of the fixed views. */
function smartRow(key, icon, label, onClick, { path = null, count = 0 } = {}) {
  const li = document.createElement('li');
  li.className = 'tree-row smart-row';
  li.dataset.smart = key;
  if (path) li.dataset.path = path;
  li.innerHTML = `<button type="button" class="tree-main">${iconHtml(icon, 'f-icon')}<span class="tree-name">${esc(I18n.t(label))}</span></button>`;
  $('.tree-main', li).addEventListener('click', onClick);
  setCount(li, count);
  return li;
}

/** The fixed rows' order, top to bottom.
 *  Rows that come and go (Follow up, Outbox) are inserted at their place by
 *  this rather than appended, so a reminder coming due mid-session doesn't
 *  land at the bottom. */
const SMART_ORDER = ['inbox', 'snoozed', 'scheduled', 'today', 'sent', 'attachments', 'followup', 'outbox', 'calendar'];
function placeSmartRow(ul, li) {
  const rank = SMART_ORDER.indexOf(li.dataset.smart);
  const before = [...ul.children].find((x) => SMART_ORDER.indexOf(x.dataset.smart) > rank);
  ul.insertBefore(li, before || null);
  paintSidebarActive();
}

/** All inboxes — or, with one account, its Inbox — without the starred filter
 *  left over from wherever the list was before. */
async function openSmartInbox() {
  if (!requireAccount()) return;
  state.starredOnly = false;
  state.unarchivedOnly = false;
  syncFilterButtons();
  const target = singleAccount() ? activeAccounts()[0].id : 'all';
  if (state.currentAccount !== target) await switchAccount(target, 'INBOX');
  else await openFolder('INBOX');
}

/** All inboxes was switched on or off, here or on another device: the ways in
 *  come or go, and whoever is standing in it is taken to the first account. */
async function applyUnifiedInbox(on) {
  state.settings.unifiedInbox = on !== false;
  renderSmartRows();
  paintListTitle();
  leaveUnifiedInbox();
}

/** Goes to the first account when the list is All inboxes and that is switched
 *  off. A search over all accounts stays: it is not that view, only its result
 *  is drawn in it. Returns whether it left. */
function leaveUnifiedInbox() {
  if (AccountSwitcher.allOn() || hasNoAccounts() || state.currentAccount !== 'all' || state.currentFolder !== 'INBOX' || state.query) return false;
  switchAccount(AccountSwitcher.home());
  return true;
}

async function openUnifiedSent() {
  if (!requireAccount()) return;
  if (state.currentAccount !== 'all') await switchAccount('all', '__SENT__');
  else await openFolder('__SENT__');
}

function renderSmartRows() {
  const ul = $('#folder-list');
  if (!ul) return;
  ul.innerHTML = '';
  $('#inbox-list').innerHTML = '';
  // The calendar is on the rail, reachable with no mailbox at all.
  if (hasNoAccounts()) return;
  // With one account its Inbox is the first folder of its tree already; with
  // several, All inboxes can be switched off (Settings › Mail accounts).
  if (AccountSwitcher.allOn()) {
    // Twice, and the style sheet shows one of them: above the first account, or on
    // a phone as the first tile of the views.
    for (const to of [$('#inbox-list'), ul]) {
      const inbox = smartRow('inbox', 'all-inboxes', 'All inboxes', () => openSmartInbox(), { count: unreadTotal() });
      // "Mark all as read" for every account.
      const inboxMenu = (x, y) => showAccountMenu('all', x, y);
      inbox.addEventListener('contextmenu', (e) => { e.preventDefault(); inboxMenu(e.clientX, e.clientY); });
      bindLongPress(inbox, inboxMenu);
      to.appendChild(inbox);
    }
  }
  appendSnoozedRow(ul);
  appendScheduledRow(ul);
  appendTodayRow(ul);
  // The unified Sent view only exists with more than one account; with one,
  // that account's own Sent folder is right there in its tree.
  if (activeAccounts().length > 1) ul.appendChild(smartRow('sent', 'send', 'All sent', openUnifiedSent));
  appendAttachmentsRow(ul);
  appendFollowUpRow(ul);
  appendOutboxRow(ul);
  paintViewsSection();
}

/** The section around the fixed views: open until somebody folds it. */
function paintViewsSection() {
  const btn = $('#btn-views-toggle');
  if (!btn) return;
  const stored = openMap()[VIEWS_OPEN_KEY];
  const open = stored === undefined || !!stored;
  btn.setAttribute('aria-expanded', String(open));
  $('.saved-chev', btn).innerHTML = iconHtml(open ? 'chevron-down' : 'chevron-right');
  $('#folder-list').hidden = !open;
  paintViewsCount();
  paintSidebarActive();
}

/** Folded, its header carries what "All inboxes" would show (on a phone, where
 *  that is one of the views). */
function paintViewsCount() {
  setCount($('#btn-views-toggle'), $('#folder-list').hidden && AccountSwitcher.allOn() ? unreadTotal() : 0, { roll: true });
}

/** Everything that decides what the account stacks LOOK like, apart from the
 *  numbers. Equal to the last one drawn = only numbers changed. */
function sidebarShape() {
  const parts = [state.currentAccount, singleAccount() ? 1 : 0, I18n.lang()];
  for (const a of activeAccounts()) {
    parts.push('#', a.id, a.label, a.email, a.color, a.shared ? a.ownerUsername : '',
      (a.sharedWith || []).map((s) => s.username).join(','));
    if (!isStackOpen(a)) { parts.push('-'); continue; }
    const list = foldersOf(a.id);
    if (!list) { parts.push('?'); continue; }
    const walk = (n) => {
      const open = n.kids.length && isFolderOpen(a.id, n.f);
      parts.push(n.f.path, n.f.name, folderIcon(n.f, a), n.kids.length ? (open ? 'o' : 'c') : 'l');
      if (open) n.kids.forEach(walk);
    };
    buildFolderTree(list).roots.forEach(walk);
  }
  return parts.join('\u0000');
}

function renderAccounts() {
  const host = $('#account-list');
  if (!host) return;
  $('#accounts-head')?.toggleAttribute('hidden', hasNoAccounts());
  const shape = sidebarShape();
  if (shape !== sidebarShapeSig) {
    sidebarShapeSig = shape;
    const scroller = host.closest('.sidebar-scroll');
    const keep = scroller?.scrollTop || 0;
    // The keyboard stays on the control that was just pressed.
    const at = host.contains(document.activeElement) ? document.activeElement : null;
    const part = at && ['acct-toggle', 'acct-chev', 'tree-main', 'tree-chev', 'row-more'].find((c) => at.classList.contains(c));
    const { acct: atAcct, path: atPath } = at?.closest('[data-acct]')?.dataset || {};
    buildAccountStacks(host);
    if (part) [...host.querySelectorAll('.' + part)].find((b) => { const d = b.closest('[data-acct]').dataset; return d.acct === atAcct && d.path === atPath; })?.focus({ preventScroll: true });
    if (scroller) scroller.scrollTop = keep;
    // A stack is open whose folders were never fetched (first time opened, or
    // remembered open from an earlier visit): fetch, then draw again.
    for (const a of activeAccounts()) {
      if (isStackOpen(a) && !foldersOf(a.id)) ensureFolders(a.id).then(() => renderAccounts());
    }
  }
  paintSidebarCounts();
  paintSidebarActive();
  paintTreeToggle();
  updateSilenceMarkers();
  updateUnreadIndicator();
}

function buildAccountStacks(host) {
  host.innerHTML = '';
  const single = singleAccount();
  for (const a of activeAccounts()) {
    const open = isStackOpen(a);
    const sec = document.createElement('section');
    sec.className = 'acct-stack ' + (open ? 'open' : 'shut');
    sec.dataset.acctStack = a.id;
    const nameId = 'acct-name-' + a.id;
    sec.setAttribute('aria-labelledby', nameId);
    const shareTip = a.shared ? `${I18n.t('Shared by')} ${a.ownerUsername}` : '';
    // 🔗 used to say "someone shared this with me", 👥 "I share this with
    // others" (grantees in the tooltip; accounts.js#listSharedInAccounts only
    // sends sharedWith to the owner). Same two meanings, as icons.
    const markers = (a.shared ? `<span class="acct-shared" title="${escAttr(shareTip)}">${iconHtml('link')}</span>` : '')
      + (!a.shared && a.sharedWith?.length
        ? `<span class="acct-shared" title="${escAttr(I18n.t('Shared with') + ': ' + a.sharedWith.map((s) => s.username).join(', '))}">${iconHtml('contacts')}</span>`
        : '');
    const card = document.createElement('div');
    card.className = 'acct-card';
    const head = document.createElement('div');
    head.className = 'acct-head';
    head.dataset.acct = a.id;
    head.innerHTML = `<button type="button" class="acct-toggle" title="${escAttr(shareTip || a.email || '')}">`
      + `<span class="acct-avatar" style="--acct:${escAttr(a.color || '')}" aria-hidden="true" data-no-i18n>${esc(([...(a.label || '?')][0] || '?').toUpperCase())}</span>`
      + `<span class="acct-text"><span class="acct-name" id="${escAttr(nameId)}" data-no-i18n>${esc(a.label)}</span>`
      + `<span class="acct-mail" data-no-i18n>${esc(a.email || '')}</span></span></button>`
      + markers
      + `<button type="button" class="icon-btn row-more" aria-label="${escAttr(I18n.t('Account menu'))}" title="${escAttr(I18n.t('Account menu'))}">${iconHtml('more')}</button>`
      + (single ? '' : `<button type="button" class="acct-chev" aria-expanded="${open}" aria-label="${escAttr(`${I18n.t(open ? 'Collapse' : 'Expand')}: ${a.label}`)}" title="${escAttr(I18n.t(open ? 'Collapse' : 'Expand'))}" data-no-i18n>${iconHtml(open ? 'chevron-down' : 'chevron-right')}</button>`);
    const menuAt = (x, y) => showAccountMenu(a.id, x, y);
    // Name and address open the account's Inbox and unfold it; folding away is
    // the arrow's alone, so a second click on the name loses nothing.
    $('.acct-toggle', head).addEventListener('click', () => {
      if (single) { openSmartInbox(); return; }
      setOpenFlags([[treeKey(a.id), true]]);
      openAccountFolder(a.id, 'INBOX');
    });
    $('.acct-chev', head)?.addEventListener('click', () => {
      setOpenFlags([[treeKey(a.id), !open]]);
      renderAccounts();
    });
    // The count beside it is not part of that button (the menu button sits
    // between them), but looks like it.
    head.addEventListener('click', (e) => { if (!e.target.closest('button')) $('.acct-toggle', head).click(); });
    $('.row-more', head).addEventListener('click', (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      menuAt(r.left, r.bottom + 4);
    });
    head.addEventListener('contextmenu', (e) => { e.preventDefault(); menuAt(e.clientX, e.clientY); });
    bindLongPress(head, menuAt);
    card.appendChild(head);
    if (open) {
      const ul = document.createElement('ul');
      ul.className = 'tree';
      const list = foldersOf(a.id);
      if (!list) {
        ul.innerHTML = `<li class="tree-loading">${esc(I18n.t('Loading…'))}</li>`;
      } else {
        const walk = (n, depth) => {
          ul.appendChild(folderRow(a, n, depth));
          if (n.kids.length && isFolderOpen(a.id, n.f)) for (const k of n.kids) walk(k, depth + 1);
        };
        buildFolderTree(list).roots.forEach((n) => walk(n, 0));
      }
      card.appendChild(ul);
    }
    sec.appendChild(card);
    host.appendChild(sec);
  }
}

function folderRow(a, n, depth) {
  const f = n.f;
  const li = document.createElement('li');
  li.className = 'tree-row';
  li.dataset.acct = a.id;
  li.dataset.path = f.path;
  const kids = n.kids.length > 0;
  const open = kids && isFolderOpen(a.id, f);
  const name = folderLabel(f);
  // One guide per level: the thin vertical line that shows which folder a row
  // hangs from, the way the design draws it.
  li.innerHTML = '<span class="tree-guide" aria-hidden="true"></span>'.repeat(depth)
    + (kids
      ? `<button type="button" class="tree-chev" aria-expanded="${open}" aria-label="${escAttr(I18n.t(open ? 'Collapse' : 'Expand'))}">${iconHtml(open ? 'chevron-down' : 'chevron-right')}</button>`
      : '<span class="tree-chev" aria-hidden="true"></span>')
    + `<button type="button" class="tree-main" title="${escAttr(name === f.path ? name : `${name} (${f.path})`)}" data-no-i18n>${iconHtml(folderIcon(f, a), 'f-icon')}<span class="tree-name">${esc(name)}</span></button>`
    + `<button type="button" class="icon-btn row-more" aria-label="${escAttr(I18n.t('Folder menu'))}" title="${escAttr(I18n.t('Folder menu'))}">${iconHtml('more')}</button>`;
  if (kids) {
    $('.tree-chev', li).addEventListener('click', () => {
      setOpenFlags([[treeKey(a.id, f.path), !open]]);
      renderAccounts();
    });
  }
  $('.tree-main', li).addEventListener('click', () => openAccountFolder(a.id, f.path));
  const menuAt = (x, y) => folderMenu(a.id, f.path, x, y);
  $('.row-more', li).addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    menuAt(r.left, r.bottom + 4);
  });
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); menuAt(e.clientX, e.clientY); });
  bindLongPress(li, menuAt);
  return li;
}

/** A folder of any account, from its tree. Another account's folder goes
 *  through switchAccount with the folder as its target, so the click loads one
 *  list rather than that account's Inbox first and then the folder. */
async function openAccountFolder(accountId, path) {
  // The starred filter stays behind with the folder it was set in — the next
  // one would look all but empty.
  if (state.starredOnly || state.unarchivedOnly) { state.starredOnly = false; state.unarchivedOnly = false; syncFilterButtons(); }
  if (state.currentAccount !== accountId) return switchAccount(accountId, path);
  return openFolder(path);
}

/** A folder's menu, for a folder of any account in the column. It leaves the
 *  view alone: every action names its account instead of opening it first. */
function folderMenu(accountId, path, x, y) {
  showFolderMenu(path, x, y, accountId);
}

/** After an action on a folder of `accountId`: that account's tree again. For
 *  the account on screen that is loadFolders, for any other one its cached
 *  list plus the unread totals. */
async function reloadFoldersOf(accountId) {
  if (accountId === state.currentAccount) return loadFolders();
  await ensureFolders(accountId, { maxAge: 0 });
  refreshUnread();
  renderAccounts();
}
/** The tree of an account other than the one on screen, now. In "All inboxes"
 *  those come from a cache that is otherwise up to 20 seconds old
 *  (refreshOpenStacks), which shows when mail was just dropped on one of their
 *  folders or brought back from it. */
function refreshOtherTree(accountId) {
  if (accountId && accountId !== state.currentAccount) reloadFoldersOf(accountId).catch(() => {});
}
/** Whether the list on screen shows this very folder. */
const viewingFolder = (accountId, path) => state.currentAccount === accountId && state.currentFolder === path;

/** Numbers only, on what is already drawn. */
function paintSidebarCounts() {
  for (const li of $$('#inbox-list > li, #folder-list > li[data-smart="inbox"]')) setCount(li, unreadTotal());
  paintViewsCount();
  paintListTitle();
  for (const head of $$('#account-list .acct-head[data-acct]')) {
    const a = state.accounts.find((x) => x.id === head.dataset.acct);
    setCount(head, a && !isStackOpen(a) ? a.unseen || 0 : 0, { roll: true });
  }
  const trees = new Map();
  for (const li of $$('#account-list li.tree-row[data-path]')) {
    const id = li.dataset.acct;
    // Rebuilt from the CURRENT list rather than kept from the last draw: a
    // reconcile replaces state.folders with fresh objects, and a node holding
    // the old ones would keep painting the old number.
    if (!trees.has(id)) trees.set(id, buildFolderTree(foldersOf(id)));
    const node = trees.get(id).byPath.get(li.dataset.path);
    if (!node) continue;
    const c = folderCountFor(id, node);
    setCount(li, c.n, { roll: c.roll });
  }
  paintSavedSectionCount();
}

/** Lights the row for what the list is showing — one row, wherever it is. */
function paintSidebarActive() {
  const cur = state.currentAccount, folder = state.currentFolder, saved = state.savedSearchId;
  const mark = (li, on) => {
    li.classList.toggle('active', !!on);
    const b = li.querySelector(':scope > .tree-main');
    if (b) { if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  };
  for (const li of $$('#inbox-list > li, #folder-list > li')) {
    const k = li.dataset.smart;
    if (k === 'inbox') mark(li, !saved && cur === 'all' && folder === 'INBOX');
    else if (k === 'sent') mark(li, !saved && cur === 'all' && folder === '__SENT__');
    else mark(li, !saved && li.dataset.path === folder);
  }
  for (const li of $$('#account-list li.tree-row')) {
    mark(li, !saved && li.dataset.acct === cur && li.dataset.path === folder);
  }
  // Whose folder it is; the head itself is lit while its tree is folded away.
  for (const head of $$('#account-list .acct-head')) {
    const on = !saved && head.dataset.acct === cur && !singleAccount();
    head.classList.toggle('current', on);
    head.classList.toggle('active', on && head.closest('.acct-stack').classList.contains('shut'));
    const b = $('.acct-toggle', head);
    if (on) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
  }
  for (const li of $$('#saved-list > li')) mark(li, saved && li.dataset.path === savedSearchPath(saved));
  paintRail();
  paintListTitle();
}

/** The rail's current area. (body.calendar-mode, which swaps the folder
 *  column's mail rows for the calendar list, is calendar.js's own.) */
function paintRail() {
  const cal = state.currentFolder === CALENDAR_FOLDER;
  for (const [id, on] of [['rail-mail', !cal], ['rail-calendar', cal]]) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  paintBottomNav();
}

/** The list's heading: where it is, and under it how much is unread there —
 *  plus, in a single account's folder while there are several, whose. */
function listTitleInfo() {
  const f = state.currentFolder, cur = state.currentAccount;
  if (state.savedSearchId) {
    const s = (state.savedSearches || []).find((x) => x.id === state.savedSearchId);
    if (s) return { title: s.name };
  }
  const fixed = {
    [SNOOZED_FOLDER]: 'Snoozed', [SCHEDULED_FOLDER]: 'Scheduled mail', [TODAY_FOLDER]: 'Today',
    [ATTACH_FOLDER]: 'Attachments', [FOLLOWUP_FOLDER]: 'Follow up', [OUTBOX_FOLDER]: 'Outbox', [CALENDAR_FOLDER]: 'Calendar',
  };
  if (fixed[f]) return { title: I18n.t(fixed[f]) };
  if (cur === 'all') {
    if (f === '__SENT__') return { title: I18n.t('All sent') };
    return { title: I18n.t(singleAccount() ? 'Inbox' : AccountSwitcher.allOn() ? 'All inboxes' : 'All accounts'), unread: unreadTotal() };
  }
  const folder = (state.folders || []).find((x) => x.path === f);
  return {
    title: folder ? folderLabel(folder) : String(f || '').split(/[/.]/).pop(),
    unread: folder?.unseen || 0,
    // On a phone the switcher right above the title already names it.
    account: singleAccount() || isMobileViewport() ? '' : acct()?.label || '',
  };
}

function paintListTitle() {
  const h = $('#list-title');
  if (!h) return;
  AccountSwitcher.render();
  paintFilterButtons();
  paintSubfoldersChip();
  const { title, unread = 0, account = '' } = listTitleInfo();
  if (h.textContent !== title) h.textContent = title;
  const sub = $('#list-sub');
  sub.setAttribute('data-no-i18n', '');
  const text = [account, unread ? I18n.t('{n} unread').replace('{n}', unread.toLocaleString(I18n.lang())) : ''].filter(Boolean).join(' · ');
  if (sub.textContent !== text) sub.textContent = text;
}

/** The list's layouts, in the View menu's order. preview and preview-compact
 *  are the design's two (default first); the five before them stay. */
const LIST_LAYOUTS = [
  ['preview', 'With preview', 'list'], ['preview-compact', 'Compact preview', 'list'],
  ['table', 'Table', 'layout'], ['small', 'Small', 'layout'], ['compact', 'Compact', 'layout'],
  ['comfort', 'Comfort', 'layout'], ['wide', 'Wide', 'layout'],
];

/** Where a message opens (settings.readingPane), in the View menu's order —
 *  the same four as in Settings › Reading. */
const READING_PANES = [
  ['off', 'In place of the list', 'list'], ['right', 'Next to the list', 'layout'],
  ['bottom', 'Below the list', 'layout'], ['window', 'In a new window', 'open-with'],
];

async function setReadingPane(pane) {
  try {
    state.settings = await saveServerSettings({ readingPane: pane });
  } catch (err) {
    toast('Save failed: ' + err.message);
    return;
  }
  applyReadingPane();
}

async function setListLayout(layout) {
  try {
    state.settings = await saveServerSettings({ listLayout: layout });
  } catch (err) {
    toast('Save failed: ' + err.message);
    return;
  }
  applyListLayout();
}

/** Persisted, unlike the filter chips: it is a way of reading the list, not
 *  a narrowing of it. */
async function toggleUnreadFirst() {
  try {
    state.settings = await saveServerSettings({ unreadFirst: !state.settings.unreadFirst });
  } catch (err) {
    toast('Save failed: ' + err.message);
    return;
  }
  loadMessages();
}

/** Only means anything in All inboxes (server/index.js's hideMuted filter is
 *  unified-only by design). Persisted, not per tab: the badges are summed
 *  server-side from this same preference (see server/unread.js), including for
 *  a device with no page open, so refreshUnread() repaints them afterwards. */
async function toggleShowMuted() {
  state.showMuted = !state.showMuted;
  loadMessages();
  try { await saveServerSettings({ showMuted: state.showMuted }); } catch { /* offline — the list still filtered locally */ }
  refreshUnread();
}

/** "View" next to the list's title: layout, ordering, and the list's own
 *  actions (the old toolbar's select, layout, unread-first and show-muted
 *  buttons, and refresh). Uses the extended openCtxMenu fields (title,
 *  subtitle, icon, selected, checked); older renderers just show the labels. */
function showViewMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const chosen = state.settings?.listLayout || 'preview';
  const items = [];
  // Where a message opens. Not on a phone, which only ever has one column.
  if (!isMobileViewport()) {
    const pane = state.settings?.readingPane || 'off';
    const now = READING_PANES.find(([key]) => key === pane);
    items.push({
      label: 'Open messages', icon: 'layout', hint: now ? I18n.t(now[1]) : '',
      submenu: () => ({
        title: 'Open messages',
        items: READING_PANES.map(([key, label, icon]) => ({ label, icon, selected: pane === key, onClick: () => setReadingPane(key) })),
      }),
    });
    items.push({ divider: true });
  }
  // The fixed views that are not mail lists (Scheduled, Snoozed, Today, …)
  // have nothing to lay out, order or select — see applyScheduledChrome.
  if (!state.listChromeOff) {
    // The design's two layouts up front; the five older ones stay one step
    // away instead of being dropped (decision 5), with the current one named.
    const [main, classic] = [LIST_LAYOUTS.slice(0, 2), LIST_LAYOUTS.slice(2)];
    for (const [key, label, icon] of main) {
      items.push({ label, icon, selected: chosen === key, onClick: () => setListLayout(key) });
    }
    const classicOn = classic.find(([key]) => key === chosen);
    items.push({
      label: 'Classic layouts', icon: 'layout', selected: !!classicOn, hint: classicOn ? I18n.t(classicOn[1]) : '',
      submenu: () => ({
        title: 'Classic layouts',
        items: classic.map(([key, label, icon]) => ({ label, icon, selected: chosen === key, onClick: () => setListLayout(key) })),
      }),
    });
    items.push({ divider: true });
    if (isPreviewLayout()) {
      items.push({ label: 'Group by day', icon: 'calendar', checked: state.settings?.listGroupByDay !== false, onClick: toggleGroupByDay });
    }
    items.push({ label: 'Unread first', icon: 'unread-first', checked: !!state.settings?.unreadFirst, onClick: toggleUnreadFirst });
    if (state.currentAccount === 'all') items.push({ label: 'Show muted', icon: 'mute', checked: !!state.showMuted, onClick: toggleShowMuted });
    items.push({ divider: true });
    const markRead = markListReadAction();
    if (markRead) items.push({ label: showsSubfolders() ? 'Mark all as read, with subfolders' : 'Mark all as read', icon: 'mail-open', onClick: markRead });
    items.push({ label: 'Select messages', icon: 'select', checked: !!state.selectMode,
      onClick: () => { if (requireAccount()) setSelectMode(!state.selectMode); } });
  }
  items.push({ label: 'Refresh', icon: 'refresh', onClick: () => $('#btn-refresh').click() });
  items.push({ label: 'More options', icon: 'settings', onClick: () => Settings.open('reading') });
  openCtxMenu(items, r.right - 288, r.bottom + 6, { title: 'View', subtitle: 'Applies to all folders', anchor });
}

async function toggleGroupByDay() {
  try {
    state.settings = await saveServerSettings({ listGroupByDay: state.settings?.listGroupByDay === false });
  } catch (err) {
    toast('Save failed: ' + err.message);
    return;
  }
  renderList();
}

/** "Mark all as read" for whatever list is on screen — the same actions the
 *  folder and account menus run. Null where the list is not one folder or the
 *  unified inbox (search results, saved searches, the fixed views), because
 *  "all" there would mean something the server has no single call for. */
function markListReadAction() {
  if (state.query || !state.currentFolder || state.currentFolder.startsWith('__')) return null;
  // Starred and With attachment show a part of the mail; the server calls below
  // would mark everything else as well, and there is no undo. (Unread only is
  // fine: the read ones are already read.)
  if (state.starredOnly || state.attachOnly || showsUnarchived()) return null;
  if (state.currentAccount === 'all') {
    if (state.currentFolder !== 'INBOX') return null;
    return () => markAllReadOptimistic(() => true, () => API.markAllAccountsRead());
  }
  const { currentAccount: accountId, currentFolder: path } = state;
  const below = showsSubfolders();
  return () => markFolderReadTask(accountId, path, { below });
}

/** What is unread in a folder itself and in the ones below it. */
function unreadIn(accountId, path) {
  const folders = foldersOf(accountId) || [];
  const count = new Map(folders.map((f) => [f.path, f.unseen || 0]));
  const below = SearchSyntax.withSubfolders(path, folders, acctById(accountId)).filter((p) => p !== path);
  return { own: count.get(path) || 0, below: below.reduce((n, p) => n + (count.get(p) || 0), 0), paths: below };
}

/**
 * "Mark all as read" for one folder, or for it and everything below it: a
 * background task (js/tasks.js) that says it is running and how it went. The rows
 * and the counts on screen change at the click; the server's own numbers are zero
 * from the moment it has the task, so a refresh meanwhile does not bring them back.
 */
async function markFolderReadTask(accountId, path, { below = false } = {}) {
  const paths = new Set([path, ...(below ? unreadIn(accountId, path).paths : [])]);
  const rows = state.messages.filter((m) => !m.seen && paths.has(rowCtx(m).folder) && (m.account?.id ?? state.currentAccount) === accountId);
  const boxes = (foldersOf(accountId) || []).filter((f) => paths.has(f.path) && f.unseen);
  const before = boxes.map((f) => [f, f.unseen]);
  // Not a single message's nudge (adjustUnreadCounts): all of the folder goes.
  const total = (sign) => {
    const a = acctById(accountId);
    const n = before.reduce((sum, [f, unseen]) => sum + (f.countsUnread === false ? 0 : unseen), 0) * sign;
    if (a) a.unseen = Math.max(0, (a.unseen || 0) + n);
    if (a && state.unreadTotal != null) state.unreadTotal = Math.max(0, state.unreadTotal + n);
    paintSidebarCounts();
    renderAccounts();
  };
  for (const m of rows) m.seen = true;
  for (const f of boxes) f.unseen = 0;
  total(-1);
  if (rows.length) renderList();
  try {
    await trackMutation((async () => Tasks.add(await API.markFolderRead(path, accountId, below ? [...paths].filter((p) => p !== path) : null)))());
  } catch (e) {
    for (const m of rows) m.seen = false;
    for (const [f, unseen] of before) f.unseen = unseen;
    total(1);
    if (rows.length) renderList();
    toast('Mark as read failed: ' + I18n.t(e.message), 6000);
  }
}

/** Such a task is through (js/tasks.js). Where it did not get everything, what the
 *  click had already shown as read is unread again. */
function folderReadSettled(job) {
  reloadFoldersOf(job.accountId).catch(() => {});
  if ((job.failed || job.status !== 'done') && [job.accountId, 'all'].includes(state.currentAccount)) loadMessages();
}

/** Is anything folded open — the question the "collapse/expand everything"
 *  button asks to decide which of the two it is. */
function anyTreeOpen() {
  for (const a of activeAccounts()) {
    if (!isStackOpen(a)) continue;
    if (!singleAccount()) return true;
    for (const n of buildFolderTree(foldersOf(a.id)).byPath.values()) if (n.kids.length && isFolderOpen(a.id, n.f)) return true;
  }
  return false;
}

async function toggleWholeTree() {
  const open = !anyTreeOpen();
  const flags = [];
  for (const a of activeAccounts()) {
    if (!singleAccount()) flags.push([treeKey(a.id), open]);
    // Expanding an account never opened before needs its folders to know
    // which of them HAVE subfolders to open.
    const list = foldersOf(a.id) || (open ? await ensureFolders(a.id) : null);
    for (const n of buildFolderTree(list).byPath.values()) if (n.kids.length) flags.push([treeKey(a.id, n.f.path), open]);
  }
  setOpenFlags(flags);
  renderAccounts();
}

function paintTreeToggle() {
  const collapse = anyTreeOpen();
  const mode = collapse ? 'collapse' : 'expand';
  const label = I18n.t(collapse ? 'Collapse everything' : 'Expand everything');
  const icon = iconHtml(collapse ? 'collapse-all' : 'expand-all');
  const btn = $('#btn-tree-toggle');
  if (btn && btn.dataset.mode !== mode) {
    btn.dataset.mode = mode;
    btn.innerHTML = icon;
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  // The phone's folder sheet carries the same switch in its head, with the
  // words beside the icon (mobil-02, mobil-12).
  const sheetBtn = $('#btn-tree-toggle-sheet');
  if (sheetBtn && sheetBtn.dataset.mode !== mode) {
    sheetBtn.dataset.mode = mode;
    sheetBtn.innerHTML = `${icon}<span>${esc(label)}</span>`;
  }
}

/** Opening a folder unfolds the way to it: its account's stack and every
 *  folder above it, remembered like a fold made by hand. */
function revealInSidebar(accountId, path) {
  if (!accountId || accountId === 'all' || !path || path.startsWith('__')) return;
  const a = state.accounts.find((x) => x.id === accountId);
  if (!a) return;
  const flags = [];
  if (!singleAccount() && openMap()[treeKey(a.id)] !== 1) flags.push([treeKey(a.id), true]);
  const node = buildFolderTree(foldersOf(accountId)).byPath.get(path);
  for (let p = node?.parent; p; p = p.parent) if (!isFolderOpen(accountId, p.f)) flags.push([treeKey(accountId, p.f.path), true]);
  if (flags.length) setOpenFlags(flags);
}

/** The saved searches, folded into one section under the accounts. */
function renderSavedSearches() {
  const sec = $('#saved-section');
  const ul = $('#saved-list');
  if (!sec || !ul) return;
  const list = state.savedSearches || [];
  sec.hidden = !list.length || hasNoAccounts();
  // Closed until opened, as in the design — but never closed over the one
  // that is showing in the list.
  const stored = openMap()[SAVED_OPEN_KEY];
  const open = stored === undefined ? !!state.savedSearchId : !!stored;
  const btn = $('#btn-saved-toggle');
  btn.setAttribute('aria-expanded', String(open));
  $('.saved-chev', btn).innerHTML = iconHtml(open ? 'chevron-down' : 'chevron-right');
  ul.hidden = !open;
  ul.innerHTML = '';
  appendSavedSearchRows(ul);
  paintSavedSectionCount();
  paintSidebarActive();
}

/** Folded, the section header carries the sum of what its rows would show. */
function paintSavedSectionCount() {
  const btn = $('#btn-saved-toggle');
  if (!btn) return;
  const folded = $('#saved-list')?.hidden;
  const sum = (state.savedSearches || []).reduce((s, x) => s + (state.savedSearchUnread?.[x.id] || 0), 0);
  setCount(btn, folded ? sum : 0, { roll: true });
}

/* ---------- "notifications are off here" markers ----------
 * Silencing isn't a flag of its own — it's the notification scheduler
 * (account.notificationSchedule / .folderNotificationSchedules, see
 * server/schedule.js), and what the sidebar shows is whether that schedule is
 * quiet RIGHT NOW: 'never' always, a custom schedule only outside its notify
 * window. Everything needed is already on state.accounts (GET /api/accounts
 * keeps both schedule fields — only credentials are stripped) and
 * ScheduleUtil is the shared client-side mirror of the server's evaluation,
 * so none of this costs an API call. */
let workFreeDateSet = null;

/** ScheduleUtil.isMutedNow() is synchronous and needs the work-free date set
 * handed to it; the set itself arrives asynchronously (GET /api/holidays,
 * cached per year inside ScheduleUtil). Kick it off once and repaint when it
 * lands — until then, only "skip holidays" schedules can read slightly wrong,
 * and only on an actual holiday. */
function ensureSilenceHolidays() {
  ScheduleUtil.ensureHolidaysLoaded().then((set) => {
    if (set === workFreeDateSet) return;
    workFreeDateSet = set;
    updateSilenceMarkers();
  }).catch(() => { /* offline/logged out — treat as no known holidays */ });
}

/** Mirrors settings.showMuted into state + the toolbar button. Called at boot
 * and whenever another device flips it (the settings-changed SSE event) — the
 * button is the only visible trace of a setting that also decides what every
 * unread badge counts, so it must never drift from the stored value. */
function applyShowMuted() {
  state.showMuted = !!state.settings?.showMuted;
}

function isQuietNow(sched) {
  return !!sched && ScheduleUtil.isMutedNow(sched, { workFreeDateSet });
}

/** 'account' — this account notifies nowhere right now; 'folder' — the
 * account itself is loud but at least one of its folders is quiet; null —
 * nothing silenced. A folder override REPLACES the account schedule rather
 * than merging with it (see server/schedule.js#resolveEffectiveSchedule), so
 * only an overridden folder can differ from its account — which is why the
 * partial case needs no folder list at all (the same shortcut
 * mutedFolderPairsFor's fast path takes). */
function accountSilence(a) {
  if (isQuietNow(a.notificationSchedule)) return 'account';
  for (const s of Object.values(a.folderNotificationSchedules || {})) if (isQuietNow(s)) return 'folder';
  // A temporary Mute is per folder by definition, so it can only ever make the
  // account partially quiet — never 'account'.
  const now = Date.now();
  for (const until of Object.values(a.folderMutes || {})) if (until > now) return 'folder';
  return null;
}

function silenceMarkerHtml(kind, title) {
  const partial = kind === 'folder';
  title = title || I18n.t(partial ? 'Some folders silenced' : 'Notifications silenced');
  return `<span class="mute-mark${partial ? ' partial' : ''}" title="${escAttr(title)}">${iconHtml('bell-off')}</span>`;
}

/** Adds/updates/removes one row's marker in place. Inserted BEFORE whatever
 * trails the row (the unread count, the menu button, the chevron) so it stays
 * next to the label. Left alone when it already says the same thing: this runs
 * on every count change, and replacing the node would flicker its tooltip. */
function setSilenceMarker(li, kind, title) {
  const cur = li.querySelector(':scope > .mute-mark');
  if (!kind) { cur?.remove(); return; }
  const html = silenceMarkerHtml(kind, title);
  const tmp = document.createElement('span');
  tmp.innerHTML = html;
  const next = tmp.firstElementChild;
  if (cur) {
    if (cur.title !== next.title || cur.className !== next.className) cur.replaceWith(next);
    return;
  }
  li.insertBefore(next, li.querySelector(':scope > .f-count, :scope > .row-more, :scope > .acct-chev'));
}

/** Repaints every marker in the sidebar. Separate from the row rendering
 * because rows aren't always re-rendered: count updates patch badges in place,
 * and a schedule boundary (22:00 arriving) has to flip markers with nobody
 * touching the sidebar at all — hence the timer in boot(). */
function updateSilenceMarkers() {
  for (const head of $$('#account-list .acct-head[data-acct]')) {
    const a = state.accounts.find((x) => x.id === head.dataset.acct);
    setSilenceMarker(head, a ? accountSilence(a) : null);
  }
  // Every account's folder rows, each against its OWN account's schedule —
  // the tree shows more than the current account now. The fixed views at the
  // top span every account and get no marker.
  for (const li of $$('#account-list li.tree-row[data-path]')) {
    const account = state.accounts.find((x) => x.id === li.dataset.acct);
    // A temporary Mute is checked first and names its own end time in the
    // tooltip — that instant is the only thing that makes a mute different
    // from any other quiet period, and it's the thing the user will want to
    // know when they wonder why this folder is silent.
    const until = account ? ScheduleUtil.folderMutedUntil(account, li.dataset.path) : 0;
    if (until) { setSilenceMarker(li, 'account', I18n.t('Muted until') + ' ' + fmtDate(until)); continue; }
    const effective = account && ScheduleUtil.resolveEffectiveSchedule(account, li.dataset.path);
    setSilenceMarker(li, isQuietNow(effective) ? 'account' : null);
  }
}

/* ---------- tab title / favicon unread badge ----------
 * A pinned tab shows no title text and its icon never changes on its own —
 * a background desktop notification is easy to miss entirely if the tab
 * isn't the active one. This redraws the favicon with a small red dot (and
 * prefixes the title with the count) whenever total unread across active
 * accounts is nonzero, clearing back to plain the moment it's zero. Driven
 * off the same account.unseen numbers the sidebar badges use (kept fresh by
 * loadFolders/reconcileFolders/refreshUnread), so this just piggybacks
 * on renderAccounts() rather than polling on its own. */
const BASE_TITLE = document.title;
let faviconBadgeImg = null;
let faviconCanvas = null;

/** The one unread number this app displays anywhere.
 *
 * Comes from the server (GET /api/unread, see server/unread.js), which is
 * what fixed the counter being wrong: this used to be summed here from each
 * account's cached `unseen`, but nothing ever refreshed an account other than
 * the one currently selected — so with a specific account open, the "All
 * inboxes" row, the tab title and the Android launcher badge all sat frozen
 * at whatever the other accounts happened to be when last visited (and
 * counted as 0 for any account never visited this session).
 *
 * The local sum is kept only as the pre-first-fetch fallback and for
 * optimistic ±1 nudges between fetches (see adjustUnreadCounts). */
function unreadTotal() {
  if (state.unreadTotal != null) return state.unreadTotal;
  return activeAccounts().reduce((sum, a) => sum + (a.unseen || 0), 0);
}

function updateUnreadIndicator() {
  const total = unreadTotal();
  document.title = total > 0 ? `(${total > 99 ? '99+' : total}) ${BASE_TITLE}` : BASE_TITLE;
  drawFaviconBadge(total > 0);
  // The installed-PWA badge (desktop dock/taskbar, iOS home screen, Android
  // launcher for a WebAPK install) — the standard Badging API, which nothing
  // in this app used before. Its counterpart lives in sw.js, so the badge
  // also updates from a push with no page open at all; this call keeps it
  // right while the app IS open, including after a mark-read that happened
  // on some other device.
  setAppBadge(total);
  // Native Android app shell's launcher-icon badge (a separate project — see
  // its own MainActivity.kt#setUnreadBadgeCount). Piggybacking on this exact
  // function is what fixes the stale-badge bug: it already re-runs whenever
  // the unread total changes for ANY reason (a new push, but just as much a
  // background poll/SSE reconcile noticing a message was marked read from a
  // completely different device) — a badge driven only off push arrivals can
  // never reflect the second case, since nothing else ever tells it the
  // count went down. No-op in a real browser/PWA, where window.AndroidApp
  // doesn't exist at all.
  window.AndroidApp?.setUnreadBadgeCount?.(total);
}

/** Badging API, shared with sw.js (which sets it from a push when no page is
 * open). Everything about it is best-effort and permission-free: unsupported
 * browsers simply don't have it, and a rejected promise (Chrome does this
 * when the PWA isn't actually installed) is not worth surfacing. */
function setAppBadge(total) {
  try {
    if (total > 0) navigator.setAppBadge?.(total)?.catch?.(() => {});
    else navigator.clearAppBadge?.()?.catch?.(() => {});
  } catch { /* not supported here */ }
}

function drawFaviconBadge(showBadge) {
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  if (link.dataset.origHref === undefined) { link.dataset.origHref = link.href; link.dataset.origType = link.type; }
  if (!showBadge) {
    link.href = link.dataset.origHref;
    link.type = link.dataset.origType;
    return;
  }
  // The SVG source can't be drawn onto a canvas without its own decode step
  // (and reliably rasterizes at odd sizes across browsers), so the badge is
  // painted onto the PNG icon that already ships for the manifest instead.
  if (!faviconBadgeImg) {
    faviconBadgeImg = new Image();
    faviconBadgeImg.onload = () => drawFaviconBadge(showBadge);
    faviconBadgeImg.src = '/icons/icon-192.png';
    return;
  }
  if (!faviconBadgeImg.complete || !faviconBadgeImg.naturalWidth) return; // still loading; onload above retries
  if (!faviconCanvas) faviconCanvas = document.createElement('canvas');
  const size = 64;
  faviconCanvas.width = size; faviconCanvas.height = size;
  const ctx = faviconCanvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(faviconBadgeImg, 0, 0, size, size);
  const dotColor = getComputedStyle(document.documentElement).getPropertyValue('--danger').trim() || '#c5221f';
  const r = size * 0.27, cx = size - r * 0.9, cy = r * 0.9;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.72, 0, Math.PI * 2);
  ctx.fillStyle = dotColor;
  ctx.fill();
  link.type = 'image/png';
  link.href = faviconCanvas.toDataURL('image/png');
}

/** `at` as in openFolder. */
async function switchAccount(id, target = 'INBOX', at = {}) {
  // Only when actually leaving "All inboxes" for a specific account — not
  // on every switch between two specific accounts, which should stay at
  // the same single "folder" depth for the hardware-back trap (see
  // navPush) rather than stacking up one entry per account visited.
  if (state.currentAccount === 'all' && id !== 'all') navPush();
  state.currentAccount = id;
  API.account = id === 'all' ? null : id;
  // The folder list of the account being entered, straight from the sidebar's
  // cache when it has one, so nothing that reads state.folders between here
  // and the fetch below sees the previous account's tree.
  state.folders = id === 'all' ? [] : (folderCache.get(id) || []);
  // Where to land: the Inbox, unless the sidebar asked for a folder of another
  // account's tree, which it can now show without switching first.
  state.currentFolder = target;
  renderAccounts();
  // With the tree known already, the list does not have to wait for a fresh one.
  const folders = loadFolders();
  if (id === 'all' || !state.folders.length) await folders;
  // Something else was opened while the folders loaded: `target` is a path of
  // THIS account and must not be opened in that one.
  if (state.currentAccount !== id || state.currentFolder !== target) return;
  await openFolder(target, at);
}

const acctById = (id) => state.accounts.find((a) => a.id === id);
const acct = () => acctById(state.currentAccount);

async function loadFolders() {
  // No mailbox: there are no folders to list, and asking produces
  // "No mail account selected (missing ?account= parameter)" as a toast. The
  // guard belongs here rather than at the call sites because there are many of
  // them and they are easy to miss — Settings' Save, the 90-second refresh
  // (which turned this into a toast every 90 seconds, not just the one the
  // report mentioned), the reconnect handler, and every post-action refresh.
  if (hasNoAccounts()) {
    state.folders = [];
    // Except the calendar, which needs no mailbox — a CalDAV server has nothing
    // to do with mail, and somebody who only ever added one would otherwise
    // have no way to reach it. renderSmartRows draws just that one row then.
    renderSmartRows();
    renderSavedSearches();
    renderAccounts();
    return;
  }
  const moveSel = $('#sel-move-target');

  if (state.currentAccount === 'all') {
    // Unified view. "Move to…" doesn't make sense here — accounts have
    // different folder trees, so there's no single target list to offer —
    // hide it entirely.
    state.folders = [];
    moveSel.hidden = true;
    renderSmartRows();
    renderSavedSearches();
    // total unread badge per account is refreshed alongside
    refreshUnread();
    // The stacks that are open show their trees in this view too, so theirs
    // need to be fresh as well — the cache, not a fetch, when recent.
    refreshOpenStacks();
    renderAccounts();
    return;
  }

  const forAccount = state.currentAccount;
  let list;
  try {
    list = await API.folders();
  } catch (e) {
    toast('Cannot load folders: ' + e.message, 5000);
    return;
  }
  // Switched again while this was in flight: these are the wrong folders for
  // what is now on screen. The cache is still right to keep them.
  folderCache.set(forAccount, list);
  folderLoadedAt.set(forAccount, Date.now());
  if (state.currentAccount !== forAccount) return;
  state.folders = list;
  // Every account's number, not just this one's — the whole point of the
  // server-side total (see refreshUnread). Not awaited: the folder tree below
  // doesn't depend on it, and it repaints the sidebar itself when it lands.
  refreshUnread();
  // The selection's Move button opens a tree built from state.folders when it
  // is pressed (showSelectionMoveMenu), so there is no list to fill here.
  moveSel.hidden = false;
  renderSmartRows();
  renderSavedSearches();
  revealInSidebar(forAccount, state.currentFolder);
  renderAccounts();
  refreshOpenStacks();
}

/**
 * The four safe-area insets in px — the notch/status bar, the navigation bar,
 * and (in landscape) whichever side each of them has moved to.
 *
 * Read off the inline style index.html's probe writes onto <html>, NOT
 * getComputedStyle: a custom property whose value is an `env()` expression
 * comes back as the unresolved expression from there, so parseFloat would
 * quietly give 0 on exactly the devices this is for. The probe runs before any
 * of this and re-runs on rotation, so the inline value is both present and
 * current; 0 is the right answer when it is missing (desktop, and the native
 * Android shell, which insets its own WebView instead of telling the page).
 */
function safeInsets() {
  const st = document.documentElement.style;
  const px = (name) => {
    const v = parseFloat(st.getPropertyValue(name));
    return Number.isFinite(v) ? v : 0;
  };
  return { top: px('--sat'), bottom: px('--sab'), left: px('--sal'), right: px('--sar') };
}

/* ---------- shared right-click / long-press context menu ---------- */
// One .ctx-menu at a time, regardless of which kind opened it — opening any
// menu (folder or message) closes whatever else was open first.
// Fired once when the open menu goes away, however it went away — a choice, a
// tap outside, another menu opening on top. Lets a caller that AWAITS a choice
// (Compose.pickSendTime) resolve on dismissal instead of hanging forever.
let ctxMenuOnClose = null;
// What had the focus when the menu opened. It gets it back when the menu goes,
// so a keyboard user carries on from the button they opened it with instead of
// being dropped at the top of the page.
let ctxMenuReturnFocus = null;
// The open menu: its element, the stack of pages (a submenu is a page pushed on
// top, Back pops it) and where it was asked to appear. null while closed.
let ctxMenu = null;
// Where the last menu was opened. A dialog that used to follow a menu choice
// (showMoveDialog) is a menu itself now, and opens where its parent was.
let ctxMenuLastPoint = null;

function closeCtxMenu() {
  $$('.ctx-menu').forEach((m) => m.remove());
  $$('.ctx-menu-backdrop').forEach((b) => b.remove());
  ctxMenu = null;
  const back = ctxMenuReturnFocus;
  ctxMenuReturnFocus = null;
  if (back?.isConnected && typeof back.focus === 'function') {
    try { back.focus({ preventScroll: true }); } catch { /* an element that cannot take focus any more */ }
  }
  const cb = ctxMenuOnClose;
  ctxMenuOnClose = null; // cleared BEFORE calling: the callback may open another menu
  cb?.();
}

/**
 * Builds a .ctx-menu of `items` at (x, y), clamped to the viewport; below 900px
 * it is the same menu as a sheet from the bottom edge instead.
 *
 * Items: `{label, icon, hint, danger, disabled, checked, selected, indent,
 * plain, onClick}`, `{label, icon, submenu: () => page}` (a page is
 * `{title, subtitle, items, quick, search}`, the function may be async),
 * `{divider: true}` and `{heading: 'Text'}`. Labels are HTML and go through
 * I18n.t, exactly as they always have; `plain: true` marks a label that is the
 * user's own text (a folder name), which is escaped and never looked up.
 * Options: `title`/`subtitle` for the head, `quick` for up to four tiles above
 * the list, `search: {placeholder, empty(q)}` for a filter field, `anchor` to
 * line the menu up under an element instead of at a point.
 *
 * Closes on any tap outside it via a full-viewport backdrop — NOT a
 * document-level click listener (the old approach): the message reading pane's
 * body renders inside a sandboxed <iframe> (see messageFrame.js), and a tap
 * landing inside that iframe fires in the IFRAME's own document, which never
 * bubbles up to a listener on the parent document at all — the 3-dot menu could
 * never be dismissed by tapping the (usually screen-filling) message body. A
 * backdrop element sits above the iframe in stacking order instead, so it
 * physically catches the tap regardless of what's underneath. Same idiom
 * #user-menu-backdrop already uses for the user menu sheet.
 */
function openCtxMenu(items, x, y, { onClose = null, title = '', subtitle = '', quick = null, search = null, anchor = null } = {}) {
  // Read BEFORE closing the previous menu, which hands the focus back to
  // whatever opened THAT one — a menu opened from inside another one should
  // return to the same place the first would have.
  let returnTo = document.activeElement;
  if (returnTo?.closest?.('.ctx-menu')) returnTo = ctxMenuReturnFocus;
  closeCtxMenu();
  ctxMenuOnClose = onClose;
  ctxMenuReturnFocus = returnTo && returnTo !== document.body ? returnTo : null;
  ctxMenuLastPoint = { x, y };
  // The same breakpoint every other phone layout in the app uses. A popover
  // next to a fingertip is too small to hit and lands under the hand that
  // opened it; a sheet from the bottom edge is where the thumb already is.
  const sheet = isMobileViewport();
  const backdrop = document.createElement('div');
  backdrop.className = 'ctx-menu-backdrop' + (sheet ? ' ctx-menu-scrim' : '');
  backdrop.addEventListener('mousedown', closeCtxMenu);
  backdrop.addEventListener('contextmenu', (e) => { e.preventDefault(); closeCtxMenu(); });
  document.body.appendChild(backdrop);
  const menu = document.createElement('div');
  menu.className = 'ctx-menu' + (sheet ? ' ctx-sheet' : '');
  menu.setAttribute('role', 'menu');
  document.body.appendChild(menu);
  ctxMenu = { menu, stack: [{ title, subtitle, items, quick, search }], x, y, anchor, sheet };
  menu.addEventListener('click', ctxMenuClick);
  if (sheet) bindSheetDrag(menu, menu, closeCtxMenu, '.ctx-top');
  menu.addEventListener('input', (e) => {
    if (!e.target.matches('.ctx-search-input')) return;
    ctxMenuTop().query = e.target.value;
    ctxMenuRender({ keepSearchFocus: true });
  });
  ctxMenuRender({ focus: true });
}

// How the user last interacted — decides whether a freshly opened menu puts
// the keyboard focus on its first entry (keyboard) or only on itself (pointer).
let ctxLastInput = 'pointer';
document.addEventListener('pointerdown', () => { ctxLastInput = 'pointer'; }, true);
document.addEventListener('keydown', (e) => { if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) ctxLastInput = 'key'; }, true);

/** The page on top of the stack — what the menu is showing right now. */
function ctxMenuTop() { return ctxMenu.stack[ctxMenu.stack.length - 1]; }

/** A label's visible text, for the search filter. Labels are HTML. */
function ctxLabelText(it) {
  if (it.plain) return String(it.label ?? '');
  const d = document.createElement('div');
  d.innerHTML = I18n.t(it.label ?? '');
  return d.textContent || '';
}

/** What the page lists at the moment: everything, or — while something is
 *  typed in its search field — the entries whose label contains it, without
 *  headings, dividers or indentation (a match is shown on its own, so where it
 *  sits in the tree is its hint instead). */
function ctxMenuView(page) {
  const q = (page.query || '').trim().toLowerCase();
  if (!q) return page.items;
  const hits = page.items
    .filter((it) => it.label != null && !it.heading && !it.divider && !it.disabled)
    .filter((it) => (ctxLabelText(it) + ' ' + (it.searchText || '')).toLowerCase().includes(q))
    .map((it) => ({ ...it, indent: 0, hint: it.searchHint ?? it.hint }));
  if (hits.length) return hits;
  const fallback = page.search?.empty?.(page.query.trim());
  return fallback ? [].concat(fallback) : [{ label: 'No matches', disabled: true }];
}

function ctxItemHtml(it, i, withIcons) {
  const sel = it.selected || it.checked;
  const cls = ['ctx-item', it.danger && 'danger', it.disabled && 'ctx-note', sel && 'sel', it.submenu && 'has-sub']
    .filter(Boolean).join(' ');
  // Toggles and choices say what they are, so a screen reader announces
  // "checked" rather than leaving it to the colour of the row.
  const role = it.checked !== undefined ? 'menuitemcheckbox' : it.selected !== undefined ? 'menuitemradio' : 'menuitem';
  const aria = role === 'menuitem' ? '' : ` aria-checked="${sel ? 'true' : 'false'}"`;
  const indent = Number(it.indent) > 0 ? ` style="--indent:${Number(it.indent)}"` : '';
  const icon = withIcons ? (it.icon ? iconHtml(it.icon, 'ctx-ic') : '<span class="ctx-ic" aria-hidden="true"></span>') : '';
  const label = it.plain
    ? `<span class="ctx-label" data-no-i18n>${esc(it.label)}</span>`
    : `<span class="ctx-label">${I18n.t(it.label)}</span>`;
  const hint = it.hint ? `<span class="ctx-hint" data-no-i18n>${esc(it.plain ? it.hint : I18n.t(it.hint))}</span>` : '';
  const more = it.submenu ? iconHtml('chevron-right', 'ctx-more') : '';
  return `<button type="button" role="${role}" data-i="${i}" class="${cls}"${aria}${indent}${it.submenu ? ' aria-haspopup="menu"' : ''}${it.disabled ? ' disabled' : ''}>${icon}${label}${hint}${more}</button>`;
}

/** Paints the page on top of the stack. Also what a search keystroke and Back
 *  call, so it re-positions too: a submenu is rarely as tall as its parent. */
function ctxMenuRender({ focus = false, keepSearchFocus = false, focusIndex = null } = {}) {
  const st = ctxMenu;
  if (!st) return;
  const { menu } = st;
  const page = ctxMenuTop();
  const depth = st.stack.length - 1;
  const view = ctxMenuView(page);
  page.view = view;
  const quick = (!page.query && page.quick?.length) ? page.quick : null;
  // Icons are all or nothing per page: a column of icons with a gap in it
  // reads as a mistake, and a menu with none at all (an older caller) should
  // not be indented by an empty column either.
  const withIcons = view.some((it) => it.icon);
  const title = page.title ? I18n.t(page.title) : '';
  const subtitle = page.subtitle ? I18n.t(page.subtitle) : '';
  menu.setAttribute('aria-label', title || I18n.t('Menu'));
  menu.classList.toggle('has-head', !!(title || subtitle || depth));

  // The search field survives a re-render (it is what triggered it), so the
  // caret and the on-screen keyboard stay where they are.
  const oldSearch = keepSearchFocus ? menu.querySelector('.ctx-search') : null;
  let top = '';
  if (st.sheet) top += '<span class="ctx-grip" aria-hidden="true"></span>';
  if (title || subtitle || depth) {
    top += `<div class="ctx-head">${depth ? `<button type="button" class="ctx-back" aria-label="${escAttr(I18n.t('Back'))}">${iconHtml('chevron-left')}</button>` : ''}
      <div class="ctx-head-text">${title ? `<div class="ctx-title" data-no-i18n>${esc(title)}</div>` : ''}${subtitle ? `<div class="ctx-sub" data-no-i18n>${esc(subtitle)}</div>` : ''}</div></div>`;
  }
  if (page.search && !oldSearch) {
    const ph = I18n.t(page.search.placeholder || 'Search');
    top += `<div class="ctx-search"><input type="search" class="ctx-search-input" aria-label="${escAttr(ph)}" placeholder="${escAttr(ph)}" value="${escAttr(page.query || '')}" autocomplete="off" spellcheck="false"></div>`;
  }
  let body = '';
  if (quick) {
    body += `<div class="ctx-quick" role="group">${quick.map((q, i) => `<button type="button" role="menuitem" class="ctx-quick-btn${q.danger ? ' danger' : ''}" data-q="${i}"${q.disabled ? ' disabled' : ''}>${q.icon ? iconHtml(q.icon) : ''}<span>${I18n.t(q.label)}</span></button>`).join('')}</div>`;
  }
  // Groups: a divider closes one and opens the next. The first group gets a
  // rule above it only when the tiles sit there — under the head the head's
  // own border already separates them.
  const groups = [[]];
  view.forEach((it, i) => {
    if (it.divider) { if (groups[groups.length - 1].length) groups.push([]); return; }
    groups[groups.length - 1].push([it, i]);
  });
  body += groups.filter((g) => g.length).map((g, gi) => `<div class="ctx-sec${gi || quick ? ' ln' : ''}" role="none">${g.map(([it, i]) =>
    it.heading ? `<div class="ctx-heading" role="presentation">${esc(I18n.t(it.heading))}</div>` : ctxItemHtml(it, i, withIcons)).join('')}</div>`).join('');

  if (oldSearch) {
    // Only the list below the field changes while typing.
    menu.querySelectorAll('.ctx-quick, .ctx-sec').forEach((el) => el.remove());
    menu.querySelector('.ctx-top').insertAdjacentHTML('afterend', body);
  } else {
    menu.innerHTML = `<div class="ctx-top">${top}</div>${body}`;
  }
  ctxMenuPlace();
  if (focus && ctxLastInput === 'pointer' && focusIndex == null) {
    // Opened by a click or a long press: the focus moves into the menu (so the
    // arrow keys and Escape still work) but onto the menu itself, not onto an
    // entry — a ring around the first tile nobody pointed at looks like a
    // preselection. The arrow keys start from the top.
    menu.tabIndex = -1;
    menu.focus({ preventScroll: true });
  } else if (focus) {
    const first = (focusIndex != null && menu.querySelector(`.ctx-item[data-i="${focusIndex}"]`))
      // On a phone the field would raise the keyboard over half the sheet
      // before anybody asked to type, so there it is the first entry instead.
      || (!st.sheet && menu.querySelector('.ctx-search-input'))
      || ctxMenuFocusables().find((el) => !el.matches('.ctx-back, .ctx-search-input'));
    first?.focus({ preventScroll: true });
    if (first && !st.sheet) first.scrollIntoView?.({ block: 'nearest' });
  }
}

/** Positions a desktop menu. A sheet is placed by CSS alone. */
function ctxMenuPlace() {
  const st = ctxMenu;
  if (!st || st.sheet) return;
  const { menu } = st;
  // Clamp into the safe area, not merely into the viewport. Two things were
  // wrong before: on a phone in landscape the menu could be positioned under
  // the camera cutout or the navigation bar, and — worse — a menu TALLER than
  // the screen got a negative `top` from `Math.min`, putting its first items
  // above the top edge with no way to scroll to them. The reading pane's ⋯
  // menu has a dozen entries, which is exactly that case on a landscape phone.
  //
  // .ctx-menu carries `overflow-y: auto` and a max-height of the whole safe
  // area; measuring AFTER that is applied is what makes the clamp below see
  // the height the menu will really be.
  const inset = safeInsets();
  const top = inset.top + 8, bottom = inset.bottom + 8;
  const left = inset.left + 8, right = inset.right + 8;
  const r = menu.getBoundingClientRect();
  let { x, y } = st;
  if (st.anchor?.isConnected) {
    // Under the element, left edges aligned; flipped to its right edge when
    // that would run off the screen, and above it when below has no room.
    const a = st.anchor.getBoundingClientRect();
    x = a.left + r.width > innerWidth - right ? a.right - r.width : a.left;
    y = a.bottom + 4;
    if (y + r.height > innerHeight - bottom && a.top - 4 - r.height >= top) y = a.top - 4 - r.height;
  }
  // Math.max(left, …) as well as the min: on a narrow screen a menu wider than
  // the space left would otherwise be pushed off the LEFT edge instead.
  menu.style.left = Math.max(left, Math.min(x, innerWidth - right - r.width)) + 'px';
  menu.style.top = Math.max(top, Math.min(y, innerHeight - bottom - r.height)) + 'px';
}

function ctxMenuFocusables() {
  if (!ctxMenu) return [];
  return [...ctxMenu.menu.querySelectorAll('.ctx-back, .ctx-search-input, .ctx-quick-btn:not([disabled]), .ctx-item:not([disabled])')];
}

async function ctxMenuClick(e) {
  if (e.target.closest('.ctx-back')) { ctxMenuBack(); return; }
  const btn = e.target.closest('button[data-i], button[data-q]');
  if (!btn || btn.disabled || !ctxMenu) return;
  const page = ctxMenuTop();
  const it = btn.dataset.q != null ? page.quick[+btn.dataset.q] : page.view[+btn.dataset.i];
  if (!it) return;
  if (it.submenu) { ctxMenuOpenSub(it, +btn.dataset.i); return; }
  // Picking an item is NOT a dismissal: the item's own handler is the answer.
  // This has to be cleared before closeCtxMenu(), which would otherwise fire
  // onClose first and let a waiting caller resolve "cancelled" ahead of it.
  ctxMenuOnClose = null;
  closeCtxMenu();
  // A disabled button never fires this, but it also carries no onClick — guarded
  // so a future non-disabled note item can't turn into a TypeError either.
  it.onClick?.();
}

/** Opens a submenu as a page of the same menu. Its builder may have to fetch
 *  (a folder tree), so the menu is checked again afterwards: it may have been
 *  closed, or replaced, while the request was out. */
async function ctxMenuOpenSub(it, fromIndex) {
  const st = ctxMenu;
  st.menu.classList.add('loading');
  let page;
  try { page = await it.submenu(); }
  catch (e) { toast(e.message, 5000); }
  if (ctxMenu !== st) return;
  st.menu.classList.remove('loading');
  if (!page) return;
  ctxMenuTop().returnIndex = fromIndex;
  st.stack.push({ ...page, query: '' });
  ctxMenuRender({ focus: true });
}

/** One level back: a submenu returns to its parent, the root page closes the
 *  menu. Escape, the Back arrow, the head's ‹ and Android's back key all come
 *  through here. */
function ctxMenuBack() {
  if (!ctxMenu) return false;
  if (ctxMenu.stack.length > 1) {
    ctxMenu.stack.pop();
    const page = ctxMenuTop();
    ctxMenuRender({ focus: true, focusIndex: page.returnIndex });
    return true;
  }
  closeCtxMenu();
  return true;
}

// Keyboard: arrows walk the entries, Enter/Space pick (they are real buttons),
// Escape and ← go back a level, → opens a submenu, Tab stays inside. On the
// document in the CAPTURE phase so the menu answers before anything under it —
// compose's own Escape, the list's shortcuts — gets the key.
document.addEventListener('keydown', (e) => {
  if (!ctxMenu) return;
  const { menu } = ctxMenu;
  const inField = e.target?.matches?.('.ctx-search-input');
  const list = ctxMenuFocusables();
  const nav = list.filter((el) => !el.matches('.ctx-back'));
  const at = nav.indexOf(document.activeElement);
  const go = (i) => { const el = nav[(i + nav.length) % nav.length]; el?.focus(); el?.scrollIntoView?.({ block: 'nearest' }); };
  const handled = () => { e.preventDefault(); e.stopPropagation(); };
  switch (e.key) {
    case 'Escape': handled(); ctxMenuBack(); return;
    case 'ArrowDown': handled(); go(at < 0 ? 0 : at + 1); return;
    case 'ArrowUp': handled(); go(at < 0 ? nav.length - 1 : at - 1); return;
    case 'Home': if (inField) return; handled(); go(0); return;
    case 'End': if (inField) return; handled(); go(nav.length - 1); return;
    case 'ArrowLeft':
      if (inField) return;
      if (document.activeElement?.matches('.ctx-quick-btn')) { handled(); go(at - 1); return; }
      if (ctxMenu.stack.length > 1) { handled(); ctxMenuBack(); }
      return;
    case 'ArrowRight':
      if (inField) return;
      if (document.activeElement?.matches('.ctx-quick-btn')) { handled(); go(at + 1); return; }
      if (document.activeElement?.matches('.ctx-item.has-sub')) { handled(); document.activeElement.click(); }
      return;
    case 'Enter':
      // In the search field Enter takes the first match — typing a folder's
      // name and pressing Enter is the whole point of having the field.
      if (inField) { handled(); menu.querySelector('.ctx-item:not([disabled])')?.click(); }
      return;
    case 'Tab': {
      handled();
      const i = list.indexOf(document.activeElement);
      const next = list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length];
      next?.focus();
      return;
    }
  }
}, true);

addEventListener('resize', () => { if (ctxMenu && ctxMenu.sheet !== isMobileViewport()) closeCtxMenu(); else ctxMenuPlace(); });

/** A moment in the near future, as short as a menu hint can be: "15:00" for
 *  today, "Thu, 08:00" within the coming week, the full date beyond that. The
 *  time follows the 12/24-hour setting (fmtDate). */
function fmtWhenShort(at) {
  const d = new Date(at);
  const now = new Date();
  // fmtDate gives the time alone for a moment today — so the same clock time
  // put on today's date is how to get just the time in the user's format.
  const sameTimeToday = new Date(now);
  sameTimeToday.setHours(d.getHours(), d.getMinutes(), 0, 0);
  const clock = fmtDate(sameTimeToday);
  if (d.toDateString() === now.toDateString()) return clock;
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 864e5);
  if (days > 0 && days < 7) {
    let wd;
    try { wd = new Intl.DateTimeFormat(I18n.lang(), { weekday: 'short' }).format(d).replace(/\.$/, ''); } catch { wd = ''; }
    return wd ? `${wd}, ${clock}` : fmtDate(d, { long: true });
  }
  return fmtDate(d, { long: true });
}

/**
 * "Mark all as read" (an account, or every account) used to wait
 * on the full server round trip before anything visibly changed — fine for
 * a handful of messages, but a genuinely long wait for an inbox with
 * hundreds/thousands unread, since server/index.js's markAccountRead has to
 * touch every in-scope folder. This flips every currently-LOADED unread
 * message matching `matches(m)` to read immediately (same instant feel as
 * marking one message read — see cardToggleRead), then fires `apiCall()` in
 * the background rather than blocking on it.
 *
 * `apiCall()` must resolve to `{ marked, failedFolders, failedAccounts }`
 * (see server/index.js's mark-read routes) — failedFolders/failedAccounts
 * is what lets this revert exactly the messages that didn't actually get
 * marked server-side back to unread, rather than either lying about the
 * result or reverting everything over one folder's failure. One folder on its
 * own is a background task instead: markFolderReadTask.
 */
async function markAllReadOptimistic(matches, apiCall) {
  const targets = state.messages.filter((m) => !m.seen && matches(m));
  for (const m of targets) { m.seen = true; adjustUnreadCounts(m, -1); }
  if (targets.length) renderList();
  const busy = Tasks.local(I18n.t('Marking everything as read…'));
  try {
    // Held like any other change of ours: the first account being through would
    // otherwise bring back the numbers of those still waiting.
    const r = await trackMutation(apiCall()).finally(() => busy.end());
    // NUL-joined, not a plain space — folder paths routinely contain spaces
    // themselves (same reasoning as schedule.js's pairKey), which a space
    // separator could collide on. Built at runtime, not typed as an escape
    // sequence, to avoid a known tool-call gotcha with literal NUL escapes.
    const sep = String.fromCharCode(0);
    const failedFolderKeys = new Set((r.failedFolders || []).map((f) => f.accountId + sep + f.folder));
    const failedAccountIds = new Set(r.failedAccounts || []);
    const reverted = targets.filter((m) => {
      const acctId = m.account?.id ?? null;
      return failedAccountIds.has(acctId) || failedFolderKeys.has(acctId + sep + m.folder);
    });
    if (reverted.length) {
      for (const m of reverted) { m.seen = false; adjustUnreadCounts(m, 1); }
      renderList();
    }
    const failedCount = (r.failedFolders?.length || 0) + (r.failedAccounts?.length || 0);
    if (failedCount) toast(`Marked ${r.marked} message(s) as read — ${failedCount} folder(s) failed and were reverted to unread`, 6000);
    else toast(r.marked ? `Marked ${r.marked} message(s) as read` : I18n.t('Nothing to do'));
    // Reconciles authoritative folder-badge counts either way (cheap); the
    // list itself is only reloaded when something needed reverting — the
    // optimistic update already matches reality otherwise, so reloading it
    // too would just be a pointless, visible re-render for nothing.
    await loadFolders();
    if (reverted.length) loadMessages();
  } catch (e) {
    // The request failed outright — nothing the server reported succeeded
    // at all, so revert everything this optimistically marked.
    for (const m of targets) { m.seen = false; adjustUnreadCounts(m, 1); }
    if (targets.length) renderList();
    toast('Mark as read failed: ' + e.message, 5000);
  }
}

/* ---------- temporary folder mute ----------
 * "Mute" in a folder's right-click / long-press menu: silence this one folder for a
 * while and let it come back on its own. Stored per account as
 * folderMutes[path] = the epoch-ms instant it ends (server/schedule.js#folderMutedUntil),
 * layered ON TOP of whatever notification schedule that folder otherwise follows rather
 * than replacing it — so a mute lapsing needs no cleanup, and setting one can't quietly
 * destroy a per-folder schedule the Scheduler tab configured.
 *
 * Deliberately the same consequences as a scheduled quiet period, not a weaker
 * "notifications only" flag: no push while it lasts, the sidebar's 🔕 marker, and
 * (unless "Show muted" is on) its unread stays out of the unified list and the account
 * badges — a folder that's muted but still lighting up every badge would be muted in
 * name only.
 *
 * Owner-only, matching the schedules it layers over: notification gating is evaluated
 * once per folder for the owner AND every grantee (server/sync.js#notifyNewMail), so a
 * shared-in account has no per-viewer mute to offer — hence the `shared` check below.
 */
const MUTE_DURATIONS = [
  ['30 minutes', 30],
  ['1 hour', 60],
  ['2 hours', 120],
  ['4 hours', 240],
  ['8 hours', 480],
  ['24 hours', 1440],
];

/** The next moment the clock reads HH:MM locally — later today if it's still ahead,
 * otherwise tomorrow. */
function nextLocalTime(hh, mm) {
  const t = new Date();
  t.setHours(hh, mm, 0, 0);
  if (t.getTime() <= Date.now()) t.setDate(t.getDate() + 1);
  return t.getTime();
}

/** Applies (or lifts, with until = null) a folder mute and repaints everything it
 * changes: the 🔕 markers, the unread badges (the folder's unread drops out of them
 * while it's muted) and, in the unified view with "Show muted" off, the list itself. */
async function setFolderMute(accountId, path, until) {
  const a = state.accounts.find((x) => x.id === accountId);
  if (!a) return;
  const prev = a.folderMutes || {};
  // Optimistic, so the marker flips on the same tap — reverted below if the
  // server refuses (a grantee who got here somehow, a deleted account).
  const next = { ...prev };
  if (until) next[path] = until; else delete next[path];
  a.folderMutes = next;
  updateSilenceMarkers();
  try {
    const r = await API.setFolderMute(accountId, path, until || null);
    a.folderMutes = r.folderMutes || {};
    toast(until ? `${I18n.t('Muted until')} ${fmtDate(until)}` : I18n.t('Notifications back on'));
  } catch (e) {
    a.folderMutes = prev;
    toast('Mute failed: ' + e.message, 5000);
  }
  updateSilenceMarkers();
  // loadFolders() refreshes the badges itself (it calls refreshUnread) — only the
  // other-account case has to ask for them separately.
  if (state.currentAccount === accountId) loadFolders(); else refreshUnread();
  if (state.currentAccount === 'all' && !state.showMuted) loadMessages();
}

/** Second level: how long. A page of the folder menu now (with Back), so on a
 * phone it stays under the same thumb that just long-pressed the folder. The
 * hint on each duration is the moment it ends. */
function muteMenuPage(accountId, path) {
  const items = MUTE_DURATIONS.map(([label, mins]) => ({
    icon: 'bell-off',
    label,
    hint: fmtWhenShort(Date.now() + mins * 60e3),
    onClick: () => setFolderMute(accountId, path, Date.now() + mins * 60e3),
  }));
  // Tomorrow's date, always — not "the next 8:00", which before eight in the
  // morning is today's and silenced the folder for two hours instead of a day.
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(8, 0, 0, 0);
  items.push({
    icon: 'bell-off',
    label: 'Until tomorrow morning',
    hint: fmtWhenShort(tomorrow.getTime()),
    onClick: () => {
      const t = new Date();
      t.setDate(t.getDate() + 1);
      t.setHours(8, 0, 0, 0);
      setFolderMute(accountId, path, t.getTime());
    },
  });
  items.push({ divider: true });
  items.push({
    icon: 'snooze',
    label: 'Until a set time…',
    onClick: async () => {
      const now = new Date(Date.now() + 60 * 60e3);
      const suggested = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const value = await Dialog.form(
        I18n.t('Mute') + ': ' + path,
        `<label class="dialog-label">${I18n.t('Silence notifications until')}</label>
         ${TimeField.html(suggested, 'class="dialog-input"')}
         <div class="set-hint">${I18n.t('A time that has already passed today means that time tomorrow.')}</div>`,
        { okLabel: I18n.t('Mute'), getValue: (r) => TimeField.read(r.querySelector('.dialog-input')) ?? 'invalid' },
      );
      if (!value) return; // cancelled, or the picker left empty
      if (value === 'invalid') { toast(I18n.t('That is not a valid time')); return; }
      const [hh, mm] = value.split(':').map(Number);
      if (!Number.isFinite(hh) || !Number.isFinite(mm)) return;
      setFolderMute(accountId, path, nextLocalTime(hh, mm));
    },
  });
  return { title: 'Mute', subtitle: splitFolderPath(path, accountId).leaf, items };
}

/** The same page as a menu of its own, for a caller that has no folder menu
 *  to open it from. */
function showMuteMenu(accountId, path, x, y) {
  const page = muteMenuPage(accountId, path);
  openCtxMenu(page.items, x, y, { title: page.title, subtitle: page.subtitle });
}

/* ---------- creating and managing folders from the sidebar ----------
 *
 * The server routes and API helpers already existed for Settings › Folders
 * (index.js's /api/folders family, api.js's createFolder/renameFolder/
 * deleteFolder). All that was missing was reaching them from the folder you
 * are actually looking at.
 */

/** The separator this account nests folders with. Read off the folder rows the
 *  server sent (cache.js#getFolders carries it), never assumed: Gmail uses
 *  '/', Courier-style IMAP uses '.', Exchange has its own. Guessing wrong does
 *  not fail — it silently creates a top-level folder with a slash in its
 *  NAME, which then cannot be nested or cleanly deleted. */
function folderDelimiter(accountId = state.currentAccount) {
  return (foldersOf(accountId) || []).find((f) => f.delimiter)?.delimiter || '/';
}

/** The account's own special folders, which may not be renamed or deleted from
 *  here: breaking the link between the account's Sent/Drafts/Trash setting and
 *  a real folder does not announce itself — mail simply stops being filed
 *  where it should be, days later. Settings › Folders is where those are
 *  repointed, deliberately. */
function isProtectedFolder(path, accountId = state.currentAccount) {
  if (String(path).toUpperCase() === 'INBOX') return true;
  const a = acctById(accountId);
  if (!a) return false;
  return [a.sentFolder, a.draftsFolder, a.trashFolder, a.junkFolder, a.archiveFolder, a.snoozeFolder]
    .filter(Boolean).includes(path);
}

/** The leaf name and the parent prefix of a path, split on this account's own
 *  delimiter. Rename edits only the leaf, so renaming can never silently MOVE
 *  a folder to a different parent. */
function splitFolderPath(path, accountId = state.currentAccount) {
  const d = folderDelimiter(accountId);
  const at = String(path).lastIndexOf(d);
  return at < 0 ? { parent: '', leaf: String(path) } : { parent: path.slice(0, at + d.length), leaf: path.slice(at + d.length) };
}

/** Create, then show it: a folder made and left invisible reads as a failure.
 *  loadFolders() re-reads the sidebar; the server already refreshed its own
 *  cache and broadcast to other tabs. */
async function createFolderAt(fullPath, accountId = state.currentAccount) {
  try {
    await API.createFolder(fullPath, accountId);
    toast(`${I18n.t('Folder created')}: ${fullPath}`);
    await reloadFoldersOf(accountId);
    revealInSidebar(accountId, fullPath);
    renderAccounts();
  } catch (e) { toast(I18n.t('Could not create the folder') + ': ' + I18n.t(e.message), 6000); }
}

/** Gives a folder a new path: Rename with another name, Move with another
 *  parent. The server takes mutes, filters and the rest along and answers with
 *  the account fields that changed. The list follows it as well: the old path
 *  is gone, so a list still pointed at it, or at a folder inside it, would sit
 *  there empty with no explanation. Throws what the server refused. */
async function renameFolderPath(accountId, path, target, d) {
  const res = await API.renameFolder(path, target, accountId);
  Object.assign(acctById(accountId) || {}, res?.account);
  await reloadFoldersOf(accountId);
  if (state.currentAccount !== accountId) return;
  const cur = String(state.currentFolder);
  if (cur === path || cur.startsWith(path + d)) await openFolder(target + cur.slice(path.length));
}

/** Folders a date sweep may run on: not the ones with a job of their own.
 *  Mirrors archive.js#isArchivableFolder on the server, which is the one that
 *  actually enforces it. */
function isArchivableFrom(path, accountId = state.currentAccount) {
  const a = acctById(accountId);
  if (!a || !path || path.startsWith('__')) return false;
  return !isInArchive(path, accountId) && ![a.sentFolder, a.draftsFolder, a.trashFolder, a.junkFolder, a.archiveFolder, a.snoozeFolder]
    .filter(Boolean).includes(path);
}

/**
 * "Archive before…": pick a date, hear how many messages that is, then decide.
 *
 * Two round trips on purpose. The count is the whole basis on which somebody
 * says yes to moving mail in bulk, and a confirmation that cannot name one
 * ("archive old mail in this folder?") is not a confirmation.
 */
async function askArchiveBefore(path, accountId = state.currentAccount) {
  // A year back: old enough that the answer is rarely "all of it", recent
  // enough to be a plausible default rather than a number to be overwritten.
  const suggested = new Date();
  suggested.setFullYear(suggested.getFullYear() - 1);
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const before = await Dialog.form(
    I18n.t('Archive before'),
    `<label class="dialog-label">${esc(I18n.t('Move messages that arrived before this date'))}</label>
     <input class="dialog-input" type="date" id="arch-date" value="${escAttr(iso(suggested))}">
     <div class="set-hint">${esc(I18n.t('They move to this account\'s Archive folder. Mail that arrived ON the date you pick stays.'))}</div>`,
    { okLabel: I18n.t('Continue'), getValue: (r) => r.querySelector('#arch-date').value,
      validate: (r) => (r.querySelector('#arch-date').value ? '' : I18n.t('Enter a complete date.')) },
  );
  if (!before) return;

  let count;
  try {
    ({ count } = await API.archiveBefore(path, before, { dryRun: true, accountId }));
  } catch (e) { toast(I18n.t('Could not count those messages') + ': ' + e.message, 6000); return; }
  if (!count) { toast(I18n.t('Nothing in this folder is older than that')); return; }

  if (!await Dialog.confirm(
    `${I18n.t('Move {n} message(s) to the Archive?').replace('{n}', count)} ${I18n.t('This is not undone message by message — they can be moved back from the Archive folder.')}`,
    { title: I18n.t('Archive before'), okLabel: I18n.t('Archive') })) return;

  // A background task (js/tasks.js): it reports its own progress, and the
  // server's events refresh the list and the counts as it goes along.
  try { Tasks.add(await API.archiveBefore(path, before, { accountId, background: true })); } catch (e) { toast(I18n.t('Archiving failed') + ': ' + e.message, 8000); }
}

/**
 * A folder's menu, grouped as in the prototype: reading, managing, quieting
 * and archiving, then the two destructive ones in red. Every entry keeps the
 * condition it always had (shared accounts, protected folders, no Archive
 * folder, the schedule already keeping it quiet).
 */
function showFolderMenu(path, x, y, accountId = state.currentAccount) {
  const account = acctById(accountId);
  const own = account && !account.shared;
  const f = (foldersOf(accountId) || []).find((it) => it.path === path);
  const unseen = f?.unseen || 0;
  const unread = unreadIn(accountId, path);
  const items = [];
  // A folded folder shows the unread mail below it as its own number. Where all of
  // it is below, marking just the folder would do nothing at all.
  if (unread.own || !unread.below) {
    items.push({ icon: 'mail-open', label: 'Mark all as read', onClick: () => markFolderReadTask(accountId, path) });
  }
  if (unread.below) {
    items.push({
      icon: 'mail-open', label: 'Mark all as read, with subfolders', hint: (unread.own + unread.below).toLocaleString(I18n.lang()),
      onClick: () => markFolderReadTask(accountId, path, { below: true }),
    });
  }
  // Folder management. Only on an account of your own: a shared-in account's
  // folders belong to whoever shared it, and the server would refuse anyway —
  // the same reasoning the Mute entry below uses.
  if (own) {
    const d = folderDelimiter(accountId);
    items.push({ divider: true });
    items.push({
      icon: 'plus',
      label: 'New subfolder…',
      onClick: async () => {
        const name = await Dialog.prompt(I18n.t('New subfolder'), {
          label: I18n.t('Name'),
          hint: `${I18n.t('Inside')} ${esc(path)}`,
        });
        // The name is a LEAF, so a delimiter typed into it would create a
        // level nobody asked for — and on a server that forbids it, an error
        // instead of a folder. Folded to a space, which is what the user
        // almost certainly meant by it.
        if (name) createFolderAt(path + d + name.split(d).join(' ').trim(), accountId);
      },
    });
    items.push({
      icon: 'folder-plus',
      label: 'New folder…',
      onClick: async () => {
        const name = await Dialog.prompt(I18n.t('New folder'), { label: I18n.t('Name') });
        if (name) createFolderAt(name, accountId);
      },
    });
    if (!isProtectedFolder(path, accountId)) {
      items.push({
        icon: 'compose',
        label: 'Rename…',
        onClick: async () => {
          const { parent, leaf } = splitFolderPath(path, accountId);
          const next = await Dialog.prompt(I18n.t('Rename folder'), { label: I18n.t('Name'), value: leaf });
          if (!next || next === leaf) return;
          const target = parent + next.split(d).join(' ').trim();
          try {
            await renameFolderPath(accountId, path, target, d);
            toast(I18n.t('Renamed'));
          } catch (e) { toast(I18n.t('Could not rename the folder') + ': ' + I18n.t(e.message), 6000); }
        },
      });
      // A new parent, same rules as Rename (it IS a rename, to another path).
      items.push({ icon: 'move', label: 'Move to…', submenu: () => folderMoveMenuPage(path, accountId) });
    }
  }
  // Mute sits between managing and the destructive entries — see the block
  // above setFolderMute for why it's hidden on a shared-in account rather
  // than offered and then refused.
  const quiet = [];
  if (own) {
    const until = ScheduleUtil.folderMutedUntil(account, path);
    // Three states, in priority order. A temporary Mute wins because it's the one
    // the user set by hand here and the one they'd come back to lift. Otherwise, if
    // the schedule already has this folder quiet right now — its own override, or
    // the account's, since an override REPLACES rather than merges — offering
    // "Mute…" would be offering to silence something that is already silent, so the
    // row explains instead of acting. (A manual mute laid over a quiet period would
    // only start mattering once the schedule turned notifications back on, which is
    // not what reaching for Mute means.)
    if (until) {
      quiet.push({ icon: 'bell', label: 'Unmute', hint: `${I18n.t('muted until')} ${fmtWhenShort(until)}`, onClick: () => setFolderMute(account.id, path, null) });
    } else if (isQuietNow(ScheduleUtil.resolveEffectiveSchedule(account, path))) {
      quiet.push({ icon: 'bell-off', label: 'Silenced by schedule', disabled: true });
    } else {
      quiet.push({ icon: 'bell-off', label: 'Mute', submenu: () => muteMenuPage(account.id, path) });
    }
  }
  // "Archive before…" — only where there is an Archive folder to move into
  // (withRefileBoxes puts hasArchive on the account) and only from a folder it
  // makes sense to sweep. The server checks both again; this is what stops the
  // entry being offered and then refused.
  if (own && account.hasArchive && isArchivableFrom(path, accountId)) {
    quiet.push({ icon: 'archive', label: 'Archive before…', onClick: () => askArchiveBefore(path, accountId) });
  }
  if (own && account.archiveFolder === path && path.toUpperCase() !== 'INBOX') {
    quiet.push({ icon: 'filter', label: 'Suggest folders…', onClick: () => Settings.suggestFolders(accountId) });
  }
  if (quiet.length) items.push({ divider: true }, ...quiet);
  const danger = [];
  // Emptying the account's main Inbox isn't offered at all — unlike every
  // other folder, there's no plausible "I meant to do that" reading of it,
  // just a single confirm dialog standing between one misclick and the
  // entire inbox being gone.
  if (path.toUpperCase() !== 'INBOX') {
    danger.push({
      icon: 'trash',
      label: 'Empty folder', danger: true,
      onClick: async () => {
        if (!await FolderDialogs.confirmEmpty({ accountId, path, name: f ? folderLabel(f) : path })) return;
        try {
          // A background task (js/tasks.js). The list answers as if it were
          // done already, so an open one empties right here.
          Tasks.add(await API.emptyFolder(path, accountId));
          if (viewingFolder(accountId, path)) { closeMessage(); loadMessages(); }
        } catch (e) { toast('Empty failed: ' + e.message); }
      },
    });
  }
  const inside = own ? FolderDialogs.deletable({ account, path, folders: foldersOf(accountId), delimiter: folderDelimiter(accountId), isProtected: (p) => isProtectedFolder(p, accountId) }) : [];
  if (inside.length) {
    danger.push({
      icon: 'close',
      label: 'Delete all subfolders…', danger: true,
      onClick: async () => {
        const answer = await FolderDialogs.confirmDeleteBelow({ path, name: f ? folderLabel(f) : path, inside, delimiter: folderDelimiter(accountId) });
        if (!answer) return;
        // A background task; subfoldersDeleted() below follows when it is through.
        try { Tasks.add(await API.deleteSubfolders(path, accountId, { ...answer, folders: inside.map((x) => x.path) })); }
        catch (e) { toast(I18n.t('Could not delete the subfolders') + ': ' + I18n.t(e.message), 6000); }
      },
    });
  }
  if (own && !isProtectedFolder(path, accountId)) {
    danger.push({
      icon: 'close',
      label: 'Delete folder', danger: true,
      onClick: async () => {
        const delimiter = folderDelimiter(accountId);
        const folders = foldersOf(accountId);
        const answer = await FolderDialogs.confirmDelete({ account, path, folders, delimiter, isProtected: (p) => isProtectedFolder(p, accountId) });
        if (!answer) return;
        const gone = [path, ...(answer.subfolders ? FolderDialogs.below(folders, path, delimiter).map((x) => x.path) : [])];
        try {
          Object.assign(account, (await API.deleteFolder(path, accountId, answer))?.account);
          toast(I18n.t('Folder deleted'));
          await reloadFoldersOf(accountId);
          if (gone.some((p) => viewingFolder(accountId, p))) openFolder('INBOX');
        } catch (e) {
          toast(I18n.t('Could not delete the folder') + ': ' + I18n.t(e.message), 6000);
          if (answer.subfolders) reloadFoldersOf(accountId); // some of them may be gone already
        }
      },
    });
  }
  if (danger.length) items.push({ divider: true }, ...danger);
  const where = account?.label || '';
  const count = unseen ? I18n.t('{n} unread').replace('{n}', unseen)
    : unread.below ? I18n.t('{n} unread in subfolders').replace('{n}', unread.below) : I18n.t('all read');
  openCtxMenu(items, x, y, {
    title: f ? folderLabel(f) : splitFolderPath(path, accountId).leaf,
    subtitle: where ? `${where}, ${count}` : count,
  });
}

/** The task that deletes the folders inside one has ended: the tree without them, and
 *  whoever is looking at one that is gone is taken to the folder it was in. */
async function subfoldersDeleted(job) {
  const { folder } = job.params;
  await reloadFoldersOf(job.accountId);
  if (state.currentAccount !== job.accountId) return;
  const cur = String(state.currentFolder);
  if (cur.startsWith(folder + folderDelimiter(job.accountId)) && state.folders.length && !state.folders.some((x) => x.path === cur)) openFolder(folder);
}

/** Right-click / long-press on an account row (or the "All inboxes" row,
 * accountId 'all') — marks every unread message across every in-scope
 * folder for that account (or, for 'all', every active account) as read.
 * Server-side scope is scope.js#isUnreadScope: INBOX + subfolders, never
 * Sent/Drafts/hidden — see server/index.js's markReadScope. */
function showAccountMenu(accountId, x, y) {
  const items = [{
    icon: 'mail-open',
    label: 'Mark all as read',
    onClick: () => markAllReadOptimistic(
      accountId === 'all' ? () => true : (m) => (m.account?.id ?? state.currentAccount) === accountId,
      () => (accountId === 'all' ? API.markAllAccountsRead() : API.markAccountRead(accountId))
    ),
  }];
  // Only when there is something to open, and never on "All inboxes", which is
  // not one account and so has no one Drafts folder to go to. draftCounts is
  // refreshed with the folder list (see loadFolders), so this is a Map lookup
  // rather than a request made while a menu is waiting to appear.
  const drafts = accountId !== 'all' ? draftCounts.get(accountId) : null;
  if (drafts) {
    items.push({
      icon: 'compose',
      label: 'Open drafts',
      hint: String(drafts.total),
      onClick: () => openAccountDrafts(accountId, drafts.folder),
    });
  }
  // Where the old "edit accounts" mode used to be: the order of the stacks,
  // one step at a time (see moveAccount).
  if (accountId !== 'all') items.push(...accountOrderMenuItems(accountId));
  const a = accountId === 'all' ? null : state.accounts.find((it) => it.id === accountId);
  openCtxMenu(items, x, y, {
    title: a ? a.label : 'All inboxes',
    subtitle: a ? (a.email || '') : '',
  });
}

/** Goes to that account's Drafts folder, switching account first when the menu
 *  was opened on a row that is not the one being viewed — which is the usual
 *  case, since it is reachable from every account row and from the unified
 *  view. switchAccount lands on INBOX and reloads the folder list, so the
 *  folder move has to come after it rather than instead of it. */
async function openAccountDrafts(accountId, folder) {
  if (state.currentAccount !== accountId) await switchAccount(accountId);
  await openFolder(folder);
}

/* {accountId: {folder, total}} for every account with a non-empty Drafts
 * folder — what puts "Open drafts" in the account menu above. Filled by
 * refreshDraftState alongside the ✎ marks, from one request. */
const draftCounts = new Map();

/** Nudge the folder-list and account-sidebar unread badges by `delta` (±1) for message m's
 * own folder, using local arithmetic instead of a network round-trip. This matters because
 * firing a GET /api/folders in parallel with the PUT/DELETE that's still in flight is a
 * race — losing it means the fetch reads the server's unseen count from before the flag/
 * delete actually landed, and the badge freezes on the stale number until the next
 * scheduled poll (up to 90s later) silently corrects it. Local math is instant and, for the
 * single change this backs, always right; reconcileFolders() still runs afterward (once the
 * op is actually confirmed, not racing it) to true up any drift from another client. */
function adjustUnreadCounts(m, delta) {
  const folderPath = rowCtx(m).folder;
  const accountId = m.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null);
  const a = state.accounts.find((x) => x.id === accountId);
  // Does this folder feed the account badge? The server already decided (see
  // scope.js#isUnreadScope) and ships the answer per folder as `countsUnread`,
  // so this no longer re-derives that rule.
  //
  // The unified view has no folder list to look it up in, so it falls back to
  // the one distinction that actually matters there: the unified SENT view
  // lists messages from each account's sent folder, and marking one of those
  // read must not move the inbox badge. Everything else the unified view
  // lists is in-scope by construction (the server builds it from the same
  // predicate). Only an optimistic nudge either way — reconcileFolders()
  // trues it up against /api/unread immediately afterwards.
  let countsUnread = true;

  // The sidebar draws every open account's tree from its cached folder list
  // (state.folders is the current account's entry in that cache), so the
  // nudge goes there — in the unified view too, where the message's own
  // account tree may well be showing.
  const f = a ? (folderCache.get(a.id) || []).find((x) => x.path === folderPath) : null;
  if (state.currentAccount === 'all') {
    countsUnread = folderPath !== a?.sentFolder && folderPath !== a?.draftsFolder;
  } else {
    countsUnread = !!f && f.countsUnread !== false;
  }
  if (f) f.unseen = Math.max(0, (f.unseen || 0) + delta);
  paintSidebarCounts();

  if (a && countsUnread) {
    a.unseen = Math.max(0, (a.unseen || 0) + delta);
    // The "All inboxes" total moves with it. Without this the per-account
    // badge dropped instantly while the total (and the tab title, and both
    // app badges) sat unchanged until the next server round-trip.
    if (state.unreadTotal != null) state.unreadTotal = Math.max(0, state.unreadTotal + delta);
    renderAccounts();
  }
}

/** Toggle one message's read state — shared by the context menu and swipe gestures.
 * Optimistic: flips the row and re-renders immediately (before the IMAP round-trip even
 * starts) so a mobile swipe feels instant instead of leaving the row ambiguous for however
 * long the server call takes — then applies the flag change in the background, rolling the
 * row back and toasting if it actually fails. batchOp is called (not awaited) before the
 * flip on purpose: it reads state.messages synchronously to resolve each uid's folder/account
 * before yielding on the network call, so it must run against the still-unmodified message. */
async function quickToggleRead(m) {
  const prev = m.seen;
  const prevUnseen = m.threadUnseen;
  // A conversation row toggles as a whole (see rowUids): the badge moves by how
  // many of its messages actually change, not by one.
  const seen = m.threadUids ? rowUnread(m) : !prev;
  const changing = m.threadUids ? (seen ? m.threadUnseen : m.threadCount - m.threadUnseen) : 1;
  const op = batchOp(rowKeys(m), (folder, u, acct) => API.flags(folder, u, seen ? ['\\Seen'] : [], seen ? [] : ['\\Seen'], acct));
  m.seen = seen;
  if (m.threadUids) m.threadUnseen = seen ? 0 : m.threadCount;
  adjustUnreadCounts(m, (seen ? -1 : 1) * changing);
  repaintRows();
  syncReadingChrome(); // renderList skips it in Today, Snoozed and the like
  try {
    await op;
    // True up against the server now that the write is confirmed — catches drift
    // from another client. Scheduled, not called: the same POST also broadcasts
    // an SSE event back to this tab, and coalescing means one refresh instead of
    // the two identical /api/unread calls every single click used to cost.
    scheduleReconcile(2);
  } catch (e) {
    m.seen = prev;
    if (m.threadUids) m.threadUnseen = prevUnseen;
    adjustUnreadCounts(m, (seen ? 1 : -1) * changing);
    repaintRows();
    syncReadingChrome();
    toast('Could not update message: ' + e.message);
  }
}

/** Rows that were just taken out of the list. Until the server is done it still names
 *  them, and loading more would put them back at the end (listMore.js). */
const leavingRows = new Set();
const LEAVING_MS = 5000; // for an answer that was already on its way

/** Takes a row out of the list ahead of the server, whose answer is `op`. The number of
 *  messages goes with it, or the list looks as if something were missing at its end.
 *  Returns what puts it back. */
function takeRowOut(m, op) {
  const idx = state.messages.indexOf(m);
  if (idx === -1) return () => {};
  const key = rowKey(m), n = Returned.isPinned(m) ? 0 : 1;
  state.messages.splice(idx, 1);
  state.total = Math.max(0, (Number(state.total) || 0) - n);
  leavingRows.add(key);
  op.then(() => setTimeout(() => leavingRows.delete(key), LEAVING_MS), () => leavingRows.delete(key));
  return () => { state.messages.splice(idx, 0, m); state.total += n; };
}

/** Delete one message — shared by the context menu and swipe gestures. Removes the
 * row immediately (same reasoning as quickToggleRead above — waiting on the IMAP
 * round-trip to see it happen is what makes a delete feel slow) and deletes on the
 * server in the background, restoring the row and toasting if that fails.
 *
 * `confirm: false` is for the swipe, which asks in a different currency: the
 * gesture is deliberate and long (past half the row), and what follows is an
 * offer to undo rather than a dialog to dismiss beforehand — but only where the
 * delete really is reversible, see swipeDeleteIsReversible(). */
async function quickDelete(m, { confirm = true } = {}) {
  const uids = rowUids(m);
  const prompt = uids.length > 1
    ? I18n.t('Delete this conversation ({n} messages)?').replace('{n}', uids.length)
    : I18n.t('Delete this message?');
  if (confirm && !await Dialog.confirm(prompt, { title: I18n.t('Delete'), okLabel: I18n.t('Delete'), danger: true })) return;
  const { folder, accountId } = rowCtx(m);
  const op = trackMutation(API.deleteMsgs(folder, uids, accountId));
  const putBack = takeRowOut(m, op);
  // Was unread — deleting it takes it off the badge too, once per unread
  // message in the conversation.
  const unread = m.threadUids ? (m.threadUnseen || 0) : (m.seen ? 0 : 1);
  if (unread) adjustUnreadCounts(m, -unread);
  // Inside an open conversation this is one message of several: take its card
  // out and leave the rest of the stack alone. Otherwise the pane was showing
  // exactly what was just deleted.
  if (!dropOpenCard(m) && state.openKey === rowKey(m)) closeMessage();
  repaintRows();
  let res;
  try {
    res = await op;
    // What was just deleted may have BEEN a draft (this is how one is thrown
    // away from the Drafts folder) or may have been a message with an unsent
    // answer waiting on it. Either way the ✎ marks and the accounts' draft
    // counts have moved, and nothing else on this path reloads the list.
    syncDraftMarks();
  } catch (e) {
    putBack();
    if (unread) adjustUnreadCounts(m, unread);
    repaintRows();
    toast('Delete failed: ' + e.message);
    return;
  }
  // Outside the try on purpose: the delete has already succeeded by here, and
  // anything that goes wrong while OFFERING the undo must not be reported as
  // the delete having failed — which would put a row back that is genuinely
  // gone from the server.
  scheduleReconcile(); // picks up the real total now that the delete is confirmed, without flashing "Loading…"
  offerUndoDelete(m, folder, accountId, res, uids);
}

/** Can a delete from this row be taken back? Decided BEFORE the delete, because
 * it's what the swipe uses to choose between a confirm dialog and an undo offer.
 *
 * 'trash' moves the message (recoverable, and the server hands back the uid it
 * landed under — see imapClient.js#uidMapOf); 'flag' only sets \Deleted and
 * leaves it in place (recoverable by clearing the flag). 'expunge' destroys it,
 * and so does deleting from inside the Trash folder itself whatever the setting
 * says — those two keep the confirmation, since nothing can bring the message
 * back afterwards. */
function deleteIsReversible(m) {
  const mode = state.settings?.deleteBehavior || 'trash';
  if (mode === 'expunge') return false;
  const { folder, accountId } = rowCtx(m);
  const acc = state.accounts.find((a) => a.id === (accountId || state.currentAccount));
  return !(acc?.trashFolder && folder === acc.trashFolder);
}

/**
 * A brief "tap to undo" after a delete, and the restore behind it.
 *
 * A move mints a new uid in the destination, so putting the message back means
 * naming the copy that is now in Trash — `uidMap` from the delete response is
 * the only thing that can (server/imapClient.js#uidMapOf). Without one (an
 * ancient server with no UIDPLUS, an expunge, a delete from Trash itself) there
 * is nothing to offer and nothing is shown: an undo that might not work is
 * worse than none.
 *
 * Nothing is re-inserted locally on the way back — the restored message has a
 * NEW uid again, so the row object we still hold is a dead handle. The list is
 * reconciled from the server instead.
 */
const UNDO_MS = 6000;
// Deletes offered under ONE undo. Swiping three messages away in three seconds
// is a single act as far as the user is concerned, and one toast per row would
// have meant each new one replacing the last — every message but the final one
// silently losing its undo. Reset once the offer expires.
let undoBatch = null;

function offerUndoDelete(m, folder, accountId, res, uids = [m.uid]) {
  // Everything the delete actually moved — a conversation row deletes all of
  // its messages, so the undo has to bring all of them back, not just the one
  // the row was drawn from.
  const trashUids = res?.action === 'moved' && res.destination
    ? uids.map((u) => res.uidMap?.[u]).filter((u) => u !== undefined) : [];
  // Whether to put the unread mark back (markReadOnDelete may have taken it
  // off on the way out; an undo that silently eats an unread message is not an
  // undo). The server names them (`unread`): the list row knows only HOW MANY
  // messages of a conversation were unread, not which.
  const wholly = m.threadUids ? m.threadUnseen === m.threadCount : !m.seen;
  const wasUnread = (u) => wholly || !!res?.unread?.some((x) => String(x) === String(u));
  const restore = trashUids.length
    ? async () => {
      const back = await trackMutation(API.move(res.destination, trashUids, folder, accountId, res.validity, { undo: true }));
      const again = uids.filter((u) => wasUnread(u)).map((u) => back?.uidMap?.[res.uidMap[u]]).filter((u) => u !== undefined);
      if (again.length) await API.flags(folder, again, [], ['\\Seen'], accountId, back.validity);
    }
    : res?.action === 'flagged'
      ? () => trackMutation(API.flags(folder, uids, [], ['\\Deleted'], accountId))
      : null;
  if (!restore) return;

  if (!undoBatch) undoBatch = { items: [], timer: null };
  const batch = undoBatch;
  batch.items.push(restore);
  clearTimeout(batch.timer);
  // The offer's own lifetime, kept a touch longer than the toast so a tap on
  // the very last visible frame still finds the batch.
  batch.timer = setTimeout(() => { if (undoBatch === batch) undoBatch = null; }, UNDO_MS + 500);

  const n = batch.items.length;
  toast(n === 1 ? I18n.t('Message deleted') : `${I18n.t('Messages deleted')} (${n})`, UNDO_MS, async () => {
    clearTimeout(batch.timer);
    if (undoBatch === batch) undoBatch = null; // this batch is spent either way
    // Sequentially, and each on its own: one message that can't be put back
    // (its folder gone, the connection dropped mid-way) must not take the
    // others with it. Order doesn't matter — every message is moved back by
    // its own uid, independently of the rest.
    let failed = 0;
    let lastError = '';
    for (const fn of batch.items) {
      try { await fn(); } catch (e) { failed++; lastError = e.message; }
    }
    scheduleReconcile();
    refreshOtherTree(accountId);
    if (!failed) toast(batch.items.length === 1 ? I18n.t('Message restored') : `${I18n.t('Messages restored')} (${batch.items.length})`);
    else if (failed === batch.items.length) toast('Restore failed: ' + lastError, 4000);
    else toast(`${I18n.t('Some messages could not be restored')} (${failed}/${batch.items.length})`, 4000);
  }, I18n.t('Undo'));
}

/* ---------- spam and archive ---------- */

/**
 * What "spam" or "archive" means for the account a row belongs to — or null,
 * which is what hides the menu entry.
 *
 * Two ways it can be null, and both matter: the account may have the folder set
 * to (None) in Settings › Folders, and it may name a folder that isn't there —
 * an account added before this existed can carry `junkFolder: 'Junk'` on a
 * server with no such folder. `hasJunk`/`hasArchive` are the server's answer to
 * both (index.js#withRefileBoxes), checked against that account's real folder
 * list. Deliberately not re-derived here from `state.folders`: that holds the
 * folders of the ONE account in the sidebar, and is empty in the unified view —
 * which is exactly where the wrong entries showed up.
 */
function refileFor(m, box) {
  if (!m) return null;
  const { folder, accountId } = rowCtx(m);
  const acc = state.accounts.find((a) => a.id === (accountId || state.currentAccount));
  if (!acc) return null;
  const target = box === 'junk' ? acc.junkFolder : acc.archiveFolder;
  if (!target || !(box === 'junk' ? acc.hasJunk : acc.hasArchive)) return null;
  // `here` — the message is already in that folder, so the action is the way
  // back rather than the way in. It is the same route either way. A folder inside
  // the Archive is the Archive too: a filter may have put it there.
  // `filed`: seen from Gmail's All Mail, where there is no way back to offer.
  if (box === 'archive' && m.archivedIn?.length) return { box, target, folder, accountId, here: true, filed: true };
  return { box, target, folder, accountId, here: folder === target || (box === 'archive' && isInArchive(folder, acc.id)) };
}

/** Is this folder the account's Archive or one inside it? As scope.js#isInArchive
 *  on the server. */
function isInArchive(path, accountId = state.currentAccount) {
  const a = acctById(accountId);
  if (!a?.archiveFolder || a.archiveFolder.toUpperCase() === 'INBOX') return false;
  return path === a.archiveFolder || String(path).startsWith(a.archiveFolder + (a.delimiter || '/'));
}

/** "Archived", or where to if a filter chose the folder (one for all of it). */
function archivedText(accountId, moves) {
  const targets = [...new Set(moves.map((mv) => mv.target))];
  if (targets.length !== 1 || targets[0] === acctById(accountId || state.currentAccount)?.archiveFolder) return I18n.t(REFILE_TEXT.archive.doneTo);
  const list = foldersOf(accountId || state.currentAccount) || [];
  const f = list.find((x) => x.path === targets[0]);
  return I18n.t('Archived in {folder}').replace('{folder}', () => (f ? folderPathLabel(f, list) : targets[0]));
}

const REFILE_TEXT = {
  junk: { to: 'Mark as spam', back: 'Not spam', doneTo: 'Marked as spam', doneBack: 'Moved out of Junk' },
  // 'Move to Archive', not plain 'Archive': the dictionary already translates
  // the bare word as the FOLDER's name (sl. 'Arhiv'), which would read as a
  // noun where a menu wants a verb — and i18n.js translates by whole text node,
  // so the two cannot mean different things.
  archive: { to: 'Move to Archive', back: 'Move out of Archive', doneTo: 'Archived', doneBack: 'Moved out of Archive' },
};

/** The Junk/Archive entries for a menu, in the order they belong, leaving out
 *  whichever of the two this account has no folder for. */
function refileMenuItems(m) {
  const items = [];
  for (const box of ['junk', 'archive']) {
    const r = refileFor(m, box);
    if (!r || r.filed) continue;
    items.push({ icon: box === 'junk' ? 'spam' : 'archive', label: r.here ? REFILE_TEXT[box].back : REFILE_TEXT[box].to, onClick: () => quickRefile(m, box) });
  }
  return items;
}

/**
 * Files a row into Junk/Archive, or sends it back where it came from.
 *
 * Built the same way as quickDelete: the row leaves the list immediately and
 * the server call is awaited afterwards, so the list never sits still waiting
 * for a round trip — and is put back exactly as it was if the call fails.
 */
async function quickRefile(m, box) {
  const r = refileFor(m, box);
  if (!r) return;
  const uids = rowUids(m);
  const op = trackMutation(API.refile(r.folder, uids, box, r.here && !r.filed, r.accountId));
  // Marked as archived already: the server looks, a label may have changed elsewhere.
  if (r.filed || (box === 'archive' && !r.here && staysOnScreen(r.folder, r.accountId))) return archiveInPlace(m, { ...r, here: false }, op);
  const putBack = takeRowOut(m, op);
  // Same bookkeeping a delete does: the messages are leaving this folder, so
  // they leave its unread badge with it. The destination's own count is fixed
  // by the sync the server forces on it.
  const unread = m.threadUids ? (m.threadUnseen || 0) : (m.seen ? 0 : 1);
  if (unread) adjustUnreadCounts(m, -unread);
  if (!dropOpenCard(m) && state.openKey === rowKey(m)) closeMessage();
  repaintRows();
  let res;
  try {
    res = await op;
  } catch (e) {
    putBack();
    if (unread) adjustUnreadCounts(m, unread);
    repaintRows();
    // 'Move failed: ' is an existing translated PREFIX (i18n.js#prefixes), so
    // the server's own sentence — "No Junk folder is set for this account" —
    // still reads as itself after it.
    toast('Move failed: ' + e.message, 8000);
    return;
  }
  scheduleReconcile();
  offerUndoRefile(r, res, res?.already);
}

/** quickRefile for a row of Gmail's All Mail: it stays, and says where it went. */
async function archiveInPlace(m, r, op) {
  try {
    const res = await op;
    const to = (res?.moves || []).map((mv) => mv.target);
    if (to.length) { m.archivedIn = to; repaintRows(); }
    scheduleReconcile();
    offerUndoRefile(r, res, res?.already);
  } catch (e) { toast('Move failed: ' + e.message, 8000); }
}

/**
 * "Marked as spam · Undo".
 *
 * The undo is the same route run the other way, on the uids the messages landed
 * under in the destination (`uidMap` — see offerUndoDelete for the same idea).
 * Coming back out of Junk it is the server's own ledger that decides where each
 * message goes, so an undo puts them back in the folder they were marked from,
 * not merely in the Inbox.
 */
function offerUndoRefile(r, res, already = 0) {
  const text = REFILE_TEXT[r.box];
  if (already && !res?.moves?.length) return toast(inArchiveText(already), 5000);
  const what = r.box === 'archive' && !r.here ? archivedText(r.accountId, res?.moves || []) : I18n.t(r.here ? text.doneBack : text.doneTo);
  const done = already ? `${what} · ${inArchiveText(already)}` : what;
  const moves = (res?.moves || []).filter((mv) => mv.uidMap);
  if (!moves.length) { toast(done); return; }
  toast(done, UNDO_MS, async () => {
    try {
      for (const mv of moves) {
        const landed = mv.uids.map((u) => mv.uidMap[u]).filter((u) => u !== undefined);
        if (!landed.length) continue;
        // Taken out of a folder inside the Archive: back into that one.
        if (r.here && r.folder !== r.target) { await trackMutation(API.move(mv.target, landed, r.folder, r.accountId, mv.validity, { undo: true })); continue; }
        const back = await trackMutation(API.refile(mv.target, landed, r.box, !r.here, r.accountId, mv.validity, { undo: true }));
        // The flags a filter set on the way are taken back as well.
        for (const f of mv.restore || []) {
          for (const to of back?.moves || []) {
            const uids = f.uids.map((u) => to.uidMap?.[mv.uidMap[u]]).filter((u) => u !== undefined);
            if (uids.length) await trackMutation(API.flags(to.target, uids, f.add, f.remove, r.accountId, to.validity));
          }
        }
      }
      scheduleReconcile();
      refreshOtherTree(r.accountId);
      toast(I18n.t('Message restored'));
    } catch (e) {
      scheduleReconcile();
      toast('Undo failed: ' + e.message, 4000);
    }
  }, I18n.t('Undo'));
}

/** Quick actions for a single message row — right-click on desktop, long-press on mobile (see bindLongPress). */
/* ---------- unfinished replies (see server/draftLinks.js) ----------
 *
 * A reply started and left unsent used to be invisible from the message it
 * answers: the only trace of it was a row in the Drafts folder, to be found by
 * subject. The list now draws a ✎ against the message itself, and the row's own
 * menu continues or discards the draft.
 *
 * Held as a flat Map keyed by account+folder+uid, because that is what a row
 * knows about itself — the unified view mixes accounts in one list, so there is
 * no ambient account to key on. Small by nature: one entry per open draft.
 */
const draftLinks = new Map();

function draftLinkKey(accountId, folder, uid) { return `${accountId} ${folder} ${uid}`; }

/** The unfinished answer to this ROW, if there is one. A conversation row is
 *  addressed by its own uid like every other row action (msgCtx), so a draft
 *  answering an older message in the same thread is shown against that message
 *  and not against the whole conversation. */
function draftLinkFor(m) {
  if (!draftLinks.size) return null;
  const { folder, accountId } = msgCtx(m);
  const acct = accountId || state.currentAccount;
  return draftLinks.get(draftLinkKey(acct, folder, m.uid)) || null;
}

/** Re-reads both small tables in one request. Cheap enough to do on every list
 *  load, and that is also the only way a draft saved in ANOTHER tab shows up
 *  here. Never allowed to break a list render: without it the rows simply lack
 *  their mark and the account menu its entry. */
async function refreshDraftState() {
  try {
    const { links, counts } = await API.draftState();
    draftLinks.clear();
    for (const l of links || []) {
      draftLinks.set(draftLinkKey(l.original.accountId, l.original.folder, l.original.uid), l);
    }
    draftCounts.clear();
    for (const [id, info] of Object.entries(counts || {})) draftCounts.set(id, info);
  } catch { /* offline, or the server is older than this feature — no marks, no harm */ }
}

/**
 * "That name is not a lie" — stops the display-name warning for one address.
 *
 * Only that warning. A DMARC failure is a different banner and is left alone:
 * this says the sender is allowed to use whatever name it likes, not that the
 * message is beyond question.
 *
 * The banners already on screen go immediately, all of them for this address
 * rather than only the one that was clicked — a Jira folder holds dozens, and
 * leaving the rest wearing a warning that has just been overruled would look
 * like nothing happened.
 */
async function trustSenderAddress(address, name = '') {
  const addr = String(address || '').trim().toLowerCase();
  if (!addr) return;
  try {
    const { senders } = await API.trustSender(addr);
    state.trustedSenders = senders || [];
  } catch (e) {
    toast(I18n.t('Could not save that') + ': ' + e.message, 6000);
    return;
  }
  $$('.mv-banner-spoof').forEach((b) => {
    if ((b.dataset.addr || '').toLowerCase() === addr) b.remove();
  });
  toast(`${I18n.t('No longer warning about the name on mail from')} ${name || addr}`, 5000);
}

/** Re-reads the links and repaints the list only if the SET of marked messages
 *  changed. Called by the composer as it closes — saving, sending or discarding
 *  a draft all change whether a row wears a ✎, and the list is usually sitting
 *  right behind the window. Comparing keys is the right test: a new draft uid
 *  for the same original changes what the menu opens, which is refreshed
 *  regardless, but not what is drawn. */
async function syncDraftMarks() {
  const before = [...draftLinks.keys()].sort().join('|');
  await refreshDraftState();
  if ([...draftLinks.keys()].sort().join('|') !== before) renderList();
}

/** Opens the draft that answers `m` in the composer, with its reply linkage
 *  restored — see Compose.editDraft's second argument for why that matters. */
async function continueDraft(link) {
  try {
    const msg = await API.message(link.draftFolder, link.draftUid, false, link.draftAccountId);
    msg.__folder = link.draftFolder;
    msg.__account = link.draftAccountId;
    Compose.editDraft(msg, link);
  } catch (e) {
    // The usual cause is a draft deleted elsewhere since the list was drawn.
    toast(I18n.t('Could not open that draft') + ': ' + e.message, 6000);
    await refreshDraftState();
    renderList();
  }
}

async function discardLinkedDraft(link) {
  if (!await Dialog.confirm(I18n.t('Discard the unsent draft for this message?'),
    { title: I18n.t('Discard draft'), okLabel: I18n.t('Discard'), danger: true })) return;
  try {
    await API.deleteMsgs(link.draftFolder, [link.draftUid], link.draftAccountId);
    toast(I18n.t('Draft discarded'));
  } catch (e) {
    toast(I18n.t('Could not discard that draft') + ': ' + e.message, 6000);
  }
  await refreshDraftState();
  renderList();
  loadFolders();
}

/** The ✎ on a row that has an unfinished answer waiting. */
function draftMarkHtml(m) {
  const link = draftLinkFor(m);
  if (!link) return '';
  const label = link.kind === 'forward'
    ? I18n.t('You have an unsent forward of this message')
    : I18n.t('You have an unsent reply to this message');
  return `<span class="m-draftmark" title="${escAttr(label)}">${iconHtml('compose')}</span>`;
}

/**
 * A row's menu, laid out like the prototype: who and what in the head, the
 * four things done most as tiles, then answering, filing, and the rest.
 *
 * Every entry the old flat list had is still here under the same conditions —
 * read/unread and Delete became tiles, Junk/Archive went where they belong
 * (Archive to the tiles when the account has one, spam last and red), Snooze
 * and Move are pages of this menu instead of a second menu or a dialog.
 */
function showMessageMenu(m, x, y) {
  const fromName = m.from?.name || m.from?.address || '';
  const archive = refileFor(m, 'archive');
  const junk = refileFor(m, 'junk');
  const pseudo = String(msgCtx(m).folder || '').startsWith('__');
  // A conversation row acts as a whole (rowUids), so the label has to read
  // off the same aggregate the row draws — not just its newest message.
  const unread = rowUnread(m);
  const quick = [
    { icon: 'reply', label: 'Reply', onClick: () => replyFromRow(m, 'reply') },
    // Archive takes the second tile only when it moves the message INTO the
    // Archive; out of it (or with no Archive folder) Forward stands there and
    // the way back is a list entry, which says which way it goes.
    archive && !archive.here
      ? { icon: 'archive', label: 'Archive', onClick: () => quickRefile(m, 'archive') }
      : { icon: 'forward', label: 'Forward', onClick: () => replyFromRow(m, 'forward') },
    { icon: 'trash', label: 'Delete', onClick: () => quickDelete(m) },
    { icon: unread ? 'mail-open' : 'mail', label: unread ? 'Read' : 'Unread', onClick: () => quickToggleRead(m) },
  ];
  const forwardIsTile = !(archive && !archive.here);
  const items = [
    { icon: 'reply-all', label: 'Reply all', onClick: () => replyFromRow(m, 'all') },
    ...(forwardIsTile ? [] : [{ icon: 'forward', label: 'Forward', onClick: () => replyFromRow(m, 'forward') }]),
    ...draftMenuItems(m),
    { divider: true },
    ...Returned.menuItems(m),
    ...snoozeMenuItems(m, x, y),
    ...(pseudo ? [] : [{ icon: 'move', label: 'Move', submenu: () => moveMenuPage(m) }]),
    { icon: 'star', label: rowStarred(m) ? 'Remove star' : 'Star', onClick: () => quickToggleStar(m) },
    ...(archive?.here && !archive.filed ? [{ icon: 'archive', label: REFILE_TEXT.archive.back, onClick: () => quickRefile(m, 'archive') }] : []),
    { divider: true },
    ...filterLikeThisItems(m, m.from),
    ...(hasWritableCalendar() && !pseudo
      ? [{ icon: 'calendar', label: 'Add to calendar', onClick: () => eventFromRow(m) }] : []),
    // Junk and Archive, whichever of the two this account has a folder for —
    // and each of them says which way it goes, since the same entry moves a
    // message out again when you are already looking at that folder.
    ...(junk ? [{ icon: 'spam', label: junk.here ? REFILE_TEXT.junk.back : REFILE_TEXT.junk.to, danger: !junk.here, onClick: () => quickRefile(m, 'junk') }] : []),
  ];
  openCtxMenu(items, x, y, { title: fromName, subtitle: shownSubject(m.subject), quick });
}

/**
 * Reply, reply all or forward straight from a row. The composer needs the
 * fetched message (body, headers), not the envelope a row carries — the same
 * fetch eventFromRow makes. When the row is the message already open in the
 * pane, that copy is used instead of asking the server again.
 */
async function replyFromRow(m, mode) {
  let msg = state.openKey === rowKey(m) ? state.openMessage : null;
  if (!msg) {
    try {
      msg = await withMsgCtx(m, (folder, acct) => API.message(folder, m.uid, false, acct));
    } catch (e) {
      toast('Could not open the message: ' + e.message, 5000);
      return;
    }
    msg.__folder = m.folder || state.currentFolder;
    msg.__account = accountOf(m);
  }
  if (mode === 'forward') Compose.forward(msg, msg.__folder);
  else Compose.reply(msg, mode === 'all');
}

/** The row's star, from the menu. Same request as the ☆ on the row: a
 *  conversation is starred or unstarred as a whole. */
async function quickToggleStar(m) {
  const on = !rowStarred(m);
  const { folder, accountId } = rowCtx(m);
  try {
    await trackMutation(API.flags(folder, rowUids(m), on ? ['\\Flagged'] : [], on ? [] : ['\\Flagged'], accountId));
  } catch (err) {
    toast('Could not star message: ' + err.message);
    return;
  }
  m.flagged = on;
  if (m.threadUids) m.threadFlagged = on;
  repaintRows();
  syncReadingChrome(); // renderList skips it in Today, Snoozed and the like
  if (on && m.returned) Returned.tickOff(m); // starred is dealt with: to its place in the list
}

/** Add to calendar from a list row: the row has no body, so fetch it first. */
async function eventFromRow(m) {
  try {
    const msg = await withMsgCtx(m, (folder, acct) => API.message(folder, m.uid, false, acct));
    eventFromMessage(msg);
  } catch (e) {
    toast('Could not open the message: ' + e.message, 5000);
  }
}

/* ---------- "Filter messages like this" ----------
 * A filter built from the message that prompted it, instead of from a blank
 * form with that message open in the other half of the screen.
 */

/** The menu entry, or nothing. Not on a shared-in account (its filters belong
 *  to the owner), not on a pseudo-folder row (Snoozed, Scheduled, Follow up —
 *  none of them is a mailbox a filter could watch), and not when there is no
 *  sender address to match on. */
function filterLikeThisItems(m, from) {
  const accountId = m?.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null);
  const account = state.accounts.find((a) => a.id === accountId);
  const folder = m?.folder || state.currentFolder;
  if (!account || account.shared || !from?.address || String(folder).startsWith('__')) return [];
  // subjectOriginal when a subject rule shortened what the list shows: the
  // filter runs against what the SERVER has, so it must match that text.
  return [{ icon: 'filter', label: 'Filter messages like this…', onClick: () => askFilterLikeThis(account.id, from, m?.subjectOriginal || m?.subject || '') }];
}

/** Two choices, because the right one depends entirely on the sender: a shop's
 *  every message is "from this sender", but a person's — or a service that
 *  sends five different kinds of mail from one address — is "this sender,
 *  about this". Guessing would build the wrong filter half the time. */
async function askFilterLikeThis(accountId, from, subject) {
  const choice = await Dialog.choose(I18n.t('Which messages should this filter catch?'), {
    title: I18n.t('Filter messages like this'),
    buttons: [
      { label: I18n.t('Everything from this sender'), value: 'from', primary: true },
      ...(subject ? [{ label: I18n.t('From this sender, with this subject'), value: 'subject' }] : []),
    ],
  });
  if (!choice) return;
  Settings.newFilterFrom({
    accountId,
    from: from.address,
    name: from.name || from.address,
    subject: choice === 'subject' ? subject : '',
  });
}

/** Nothing at all when there is no unfinished answer to this message — which is
 *  almost every row, so this must not add a dead entry to every menu. */
function draftMenuItems(m) {
  const link = draftLinkFor(m);
  if (!link) return [];
  return [
    { icon: 'compose', label: link.kind === 'forward' ? 'Continue unsent forward' : 'Continue unsent reply',
      onClick: () => continueDraft(link) },
    { icon: 'trash', label: 'Discard unsent draft', danger: true, onClick: () => discardLinkedDraft(link) },
  ];
}

/* ---------- snooze (see server/snooze.js) ----------
 * Take a message out of the Inbox now and have it come back at a chosen time.
 * The message really moves, into the account's snooze folder — so it is out of
 * the way on the phone and in every other client too, not only here.
 */
const SNOOZED_FOLDER = '__SNOOZED__';

/* ---------- follow-up reminders (server/followUps.js) ----------
 * Sent messages that nobody has answered within the days chosen in the
 * composer. A pseudo-folder like Snoozed, and for the same reason: these are
 * pointers to mail that lives somewhere else (the account's Sent folder), and
 * nothing here is written into the mailbox. The sidebar row exists only while
 * something is due — a list that is usually empty should not take up a line.
 */
const FOLLOWUP_FOLDER = '__FOLLOWUP__';

async function refreshFollowUps() {
  state.followUps = await API.followUps().catch(() => state.followUps || { due: [], upcoming: [], waiting: 0 });
  paintFollowUpBadge();
}

/** Any reminder at all, due or still waiting — what keeps the sidebar row
 *  there. The number on it counts only the due ones. */
const anyFollowUps = () => !!(state.followUps?.due?.length || state.followUps?.upcoming?.length || state.followUps?.waiting);

function appendFollowUpRow(ul) {
  if (!anyFollowUps() && state.currentFolder !== FOLLOWUP_FOLDER) return;
  placeSmartRow(ul, smartRow('followup', 'bell', 'Follow up', () => openFolder(FOLLOWUP_FOLDER),
    { path: FOLLOWUP_FOLDER, count: state.followUps?.due?.length || 0 }));
}

/** Same rule as appendFollowUpRow: the count follows the list, and the row
 *  goes when the list empties — unless it is the list being looked at. A
 *  reminder that came due while the sidebar was already built gets its row
 *  added in place rather than waiting for the next rebuild to notice. */
function paintFollowUpBadge() {
  const ul = $('#folder-list');
  const li = $(`#folder-list li[data-path="${FOLLOWUP_FOLDER}"]`);
  if (!li) { if (ul && anyFollowUps()) appendFollowUpRow(ul); return; }
  setCount(li, state.followUps?.due?.length || 0);
  if (!anyFollowUps() && state.currentFolder !== FOLLOWUP_FOLDER) li.remove();
}

function paintFollowUps() {
  const ul = $('#msg-list');
  const list = state.followUps?.due || [];
  const upcoming = state.followUps?.upcoming || [];
  state.total = list.length;
  paintListEnd();
  if (!list.length && !upcoming.length) {
    ul.innerHTML = '';
    ul.appendChild(listEmptyRow({ title: 'All done', text: 'Nothing to follow up. Choose a reminder when you send a message, and it appears here if nobody replies in time.', icon: 'bell' }));
    return;
  }
  ul.innerHTML = '';
  for (const item of list) ul.appendChild(followUpRow(item));
  // Still waiting: the reminders that have not come due, soonest first, so
  // one can be seen — and changed or cancelled — before it fires.
  if (upcoming.length) {
    ul.insertAdjacentHTML('beforeend', `<li class="today-head">${iconHtml('snooze')} ${esc(I18n.t('Waiting for a reply'))} <span class="f-count">${upcoming.length}</span></li>`);
    for (const item of upcoming) ul.appendChild(followUpRow(item, { waiting: true }));
  }
}

/** "3 days" without a reply — the thing worth reading off the row. */
function waitedFor(sentAt) {
  const days = Math.max(1, Math.floor((Date.now() - sentAt) / 864e5));
  return I18n.t(days === 1 ? 'No reply for 1 day' : 'No reply for {n} days').replace('{n}', days);
}

/** The key the message of a Follow up or Snoozed entry is open under — what
 *  the row carries as data-open-key, so the arrows of an open message can step
 *  through those lists too (see stepRows). Empty when there is none to open. */
const openKeyOf = (item) => (item.folder && item.uid != null
  ? makeRowKey(item.accountId, item.folder, item.uid) : '');

function followUpRow(item, { waiting = false } = {}) {
  const li = document.createElement('li');
  li.className = 'msg-row mr mr-x' + (waiting ? ' fu-waiting' : '');
  li.dataset.key = item.id;
  li.dataset.openKey = openKeyOf(item);
  const a = state.accounts.find((x) => x.id === item.accountId);
  li.innerHTML = specialRowHtml({
    lead: avatarLead(item.to || '', item.to || ''),
    title: `${esc(I18n.t('To:'))} ${esc(item.to || '—')}`,
    time: esc(waiting ? I18n.t('Reminds you {when}').replace('{when}', fmtListTime(item.dueAt)) : waitedFor(item.sentAt)),
    timeTitle: waiting ? fmtDate(item.dueAt, { long: true }) : fmtDate(item.sentAt, { long: true }),
    sub: esc(shownSubject(item.subject)),
    tag: activeAccounts().length > 1 ? acctTagHtml(a) : '',
  });
  const menu = (x, y) => openCtxMenu(followUpMenuItems(item, { waiting }), x, y,
    { title: shownSubject(item.subject), subtitle: `${I18n.t('To:')} ${item.to || '—'}` });
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY); });
  bindLongPress(li, menu);
  li.addEventListener('click', () => openFollowUpMessage(item));
  return li;
}

/** Remind me again in 1/2/3/5/7 days, or Done. The day labels are the
 *  composer's own (one per choice, for Slovenian grammar — see compose.js). */
function followUpMenuItems(item, { waiting = false } = {}) {
  const days = [[1, 'In 1 day'], [2, 'In 2 days'], [3, 'In 3 days'], [5, 'In 5 days'], [7, 'In 7 days']];
  return [
    { icon: 'eye', label: I18n.t('Open'), onClick: () => openFollowUpMessage(item) },
    { divider: true },
    // A waiting one is moved, counted from now — the same route as "again".
    { heading: waiting ? 'Remind me instead' : 'Remind me again' },
    ...days.map(([d, label]) => ({ icon: 'bell', label: I18n.t(label), hint: fmtWhenShort(Date.now() + d * 864e5), onClick: () => followUpAgain(item, d) })),
    { divider: true },
    waiting
      ? { icon: 'close', label: I18n.t('Cancel reminder'), danger: true, onClick: () => followUpDone(item) }
      : { icon: 'check', label: I18n.t('Done'), onClick: () => followUpDone(item) },
  ];
}

/** The sent message, read from wherever the account keeps it. The list route
 *  resolves the folder and uid by Message-ID; until the Sent folder has synced
 *  there is nothing to address a fetch with yet. */
function openFollowUpMessage(item) {
  if (!item.folder || item.uid == null) {
    toast(I18n.t('That message has not reached the Sent folder here yet — try again in a moment'), 5000);
    return;
  }
  openMessage({ uid: item.uid, folder: item.folder, account: { id: item.accountId }, seen: true, subject: item.subject });
}

async function followUpAgain(item, days) {
  try {
    await API.followUpAgain(item.id, days);
    await refreshFollowUps();
    if (state.currentFolder === FOLLOWUP_FOLDER) paintFollowUps();
    toast(I18n.t('I will remind you again'));
  } catch (e) { toast('Could not reschedule: ' + e.message, 6000); }
}

async function followUpDone(item) {
  try {
    await API.followUpDone(item.id);
    await refreshFollowUps();
    if (state.currentFolder === FOLLOWUP_FOLDER) paintFollowUps();
  } catch (e) { toast('Action failed: ' + e.message, 6000); }
}

/* ---------- ☀ Today ----------
 * One page for the day: what is on the calendar, the follow-ups that came due,
 * snoozed mail coming back, and the unread mail that arrived since midnight.
 * All of it already exists elsewhere — this only gathers it, read-only, from
 * the same routes those views use, so nothing here can disagree with them.
 * Always every account, whichever one the sidebar is showing: a day is not
 * per mailbox.
 */
const TODAY_FOLDER = '__TODAY__';

function appendTodayRow(ul) {
  placeSmartRow(ul, smartRow('today', 'sun', 'Today', () => openFolder(TODAY_FOLDER), { path: TODAY_FOLDER }));
}

let todaySeq = 0;
async function paintToday({ quiet = false } = {}) {
  const ul = $('#msg-list');
  const seq = ++todaySeq;
  state.total = 0;
  paintListEnd();
  if (!quiet) ul.innerHTML = listLoadingHtml();
  const scroller = ul; // .msg-list is its own scroll container
  const keepScroll = quiet ? scroller?.scrollTop || 0 : 0;
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const from = d0.getTime(), to = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 1).getTime();
  const allDayNow = Date.UTC(d0.getFullYear(), d0.getMonth(), d0.getDate());
  // Each source on its own: a calendar that cannot be read must not take the
  // unread mail down with it.
  const [events, snoozed, unread] = await Promise.all([
    // An all-day event is stored midnight to midnight UTC, so by the clock
    // yesterday's runs an hour or two into today: it goes by its dates instead.
    API.calendarEvents(from, to).then((r) => (r.events || []).filter((ev) => !ev.allDay
      || (ev.start <= allDayNow && ev.end > allDayNow))).catch(() => null),
    API.snoozed().catch(() => null),
    API.unified('inbox', { unread: true, hideMuted: true }).then((r) => r.messages || []).catch(() => null),
    refreshFollowUps().catch(() => {}),
  ]);
  if (seq !== todaySeq || state.currentFolder !== TODAY_FOLDER) return;
  // An all-day event runs from UTC midnight to UTC midnight, whatever the
  // viewer's clock says (server/calendarEvents.js), so east of Greenwich
  // yesterday's still overlaps the first hours of today.
  const utcDay = Date.UTC(d0.getFullYear(), d0.getMonth(), d0.getDate());
  const agenda = events?.filter((ev) => !ev.allDay || (ev.start < utcDay + 864e5 && ev.end > utcDay));
  const due = state.followUps?.due || [];
  const back = (snoozed || []).filter((s) => s.wakeAt < to).sort((a, b) => a.wakeAt - b.wakeAt);
  const fresh = (unread || []).filter((m) => new Date(m.date).getTime() >= from);
  const timeOf = (ms) => clockOf(new Date(ms));

  ul.innerHTML = '';
  const head = d0.toLocaleDateString({ sl: 'sl-SI', de: 'de-DE', fr: 'fr-FR' }[I18n.lang()], { weekday: 'long', day: 'numeric', month: 'long' });
  ul.insertAdjacentHTML('beforeend', `<li class="today-title">${esc(head)}</li>`);
  const section = (icon, title, items, empty, row) => {
    ul.insertAdjacentHTML('beforeend', `<li class="today-head">${iconHtml(icon)} ${esc(I18n.t(title))}${items?.length ? ` <span class="f-count">${items.length}</span>` : ''}</li>`);
    if (items == null) { ul.insertAdjacentHTML('beforeend', `<li class="today-empty">${esc(I18n.t('Could not be loaded'))}</li>`); return; }
    if (!items.length) { ul.insertAdjacentHTML('beforeend', `<li class="today-empty">${esc(I18n.t(empty))}</li>`); return; }
    for (const it of items) ul.appendChild(row(it));
  };
  // One row in the preview row's shape (see specialRowHtml).
  const line = (parts, onClick, openKey = '') => {
    const li = document.createElement('li');
    li.className = 'msg-row mr mr-x today-row';
    if (openKey) li.dataset.openKey = openKey;
    li.innerHTML = specialRowHtml(parts);
    li.addEventListener('click', onClick);
    return li;
  };
  const tagOf = (accountId) => activeAccounts().length > 1 ? acctTagHtml(state.accounts.find((x) => x.id === accountId)) : '';

  section('calendar', 'Calendar', agenda?.sort((a, b) => a.start - b.start), 'Nothing on the calendar today', (ev) => line({
    lead: iconLead('calendar', ev.color || ''),
    title: esc(ev.summary || I18n.t('(no title)')),
    time: esc(ev.allDay ? I18n.t('All day') : `${timeOf(ev.start)}–${timeOf(ev.end)}`),
    sub: ev.location ? `<span class="today-dim">${esc(ev.location)}</span>` : '',
  }, () => Calendar.showDay(ev.start)));
  section('bell', 'Follow up', due, 'No follow-ups due', (it) => line({
    lead: avatarLead(it.to || '', it.to || ''),
    title: `${esc(I18n.t('To:'))} ${esc(it.to || '—')}`, time: esc(waitedFor(it.sentAt)),
    sub: esc(shownSubject(it.subject)), tag: tagOf(it.accountId),
  }, () => openFollowUpMessage(it), openKeyOf(it)));
  section('snooze', 'Coming back from snooze', back, 'Nothing snoozed until today', (it) => line({
    lead: avatarLead(it.fromName, it.fromAddr),
    title: esc(it.fromName || it.fromAddr || '—'),
    time: esc(it.wakeAt < Date.now() ? I18n.t('Coming back…') : timeOf(it.wakeAt)),
    sub: esc(shownSubject(it.subject)), tag: tagOf(it.accountId),
  }, () => openFolder(SNOOZED_FOLDER)));
  section('mail', 'Unread since midnight', fresh, 'No new unread mail today', (m) => line({
    lead: avatarLead(m.from?.name, m.from?.address),
    title: esc(m.from?.name || m.from?.address || '—'), time: esc(timeOf(new Date(m.date).getTime())),
    sub: esc(shownSubject(m.subject)),
    snip: m.preview ? `<span data-no-i18n>${esc(m.preview)}</span>` : '', tag: tagOf(m.account?.id),
  }, () => openMessage({ ...m, folder: m.folder || 'INBOX', account: m.account }), rowKey({ ...m, folder: m.folder || 'INBOX' })));
  if (quiet && scroller) scroller.scrollTop = keepScroll;
}

/* ---------- 📎 Attachments ----------
 * Every attachment of the mail Hmelj has downloaded, newest first, across the
 * account in the sidebar (or all of them in All inboxes) — cache.js#
 * listAttachments. Opening one uses the same viewer and the same download
 * route as the reading pane; nothing about fetching a file is new here.
 * The list's own search box searches it (file name, sender, subject).
 */
const ATTACH_FOLDER = '__ATTACH__';
const ATTACH_TYPES = [['', 'All'], ['pdf', 'PDF'], ['documents', 'Documents'], ['spreadsheets', 'Spreadsheets'],
  ['presentations', 'Presentations'], ['images', 'Images'], ['archives', 'Archives'], ['other', 'Other']];
const attachView = { type: '', sort: 'date', q: '', items: [], total: 0 };

function appendAttachmentsRow(ul) {
  placeSmartRow(ul, smartRow('attachments', 'attachment', 'Attachments', () => openFolder(ATTACH_FOLDER), { path: ATTACH_FOLDER }));
}

function fmtBytes(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${I18n.num(n / 1024 / 1024, n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** The icon (public/images/<name>.svg) a file type gets in the Attachments
 *  view; few enough that the shape still says something at a glance. */
function attachIcon(name = '') {
  const ext = String(name).toLowerCase().split('.').pop();
  if (/^(jpe?g|png|gif|webp|heic|heif|bmp|svg|tiff?)$/.test(ext)) return 'image';
  if (/^(zip|rar|7z|gz|tgz|tar|bz2|xz)$/.test(ext)) return 'archive';
  if (ext === 'ics') return 'calendar';
  return 'file';
}

let attachSeq = 0;
/** `quiet` repaints what is there, as far as it was loaded; `more` adds the next part. */
async function paintAttachments({ quiet = false, more = false } = {}) {
  const ul = $('#msg-list');
  const seq = ++attachSeq;
  const scroller = ul; // .msg-list is its own scroll container
  const who = state.currentAccount === 'all' ? 'all' : state.currentAccount;
  const ask = (page) => API.attachments(who, { type: attachView.type, sort: attachView.sort, q: attachView.q, page });
  const PART = 50;
  const from = more ? Math.floor(attachView.items.length / PART) + 1 : 1;
  const upTo = quiet ? Math.max(1, Math.ceil(attachView.items.length / PART)) : from;
  const items = more ? [...attachView.items] : [];
  const known = new Set(items.map(attachKey));
  let total = 0;
  try {
    for (let page = from; page <= upTo; page++) {
      const data = await ask(page);
      if (seq !== attachSeq || state.currentFolder !== ATTACH_FOLDER) return;
      total = data.total;
      for (const it of data.items) if (!known.has(attachKey(it))) { known.add(attachKey(it)); items.push(it); }
      if (page * PART >= total) break;
    }
  } catch (e) {
    if (seq === attachSeq && !more) ul.innerHTML = listErrorHtml(e.message);
    return;
  }
  // Nothing new although there should be: the count and the rows disagree.
  attachView.total = more && items.length === attachView.items.length ? items.length : total;
  attachView.items = items;
  state.total = total;
  // The bar is built once and then left alone, only the rows under it are
  // replaced: rebuilding it on every keystroke would take the search box (and,
  // on a phone, the keyboard) away from the person typing in it.
  let bar = ul.firstElementChild?.classList.contains('att-bar') ? ul.firstElementChild : null;
  if (!bar) {
    ul.innerHTML = `<li class="att-bar">
      <div class="att-types">${ATTACH_TYPES.map(([k, label]) =>
        `<button class="att-type" data-type="${k}">${esc(I18n.t(label))}</button>`).join('')}</div>
      <div class="att-tools">
        <select class="att-sort">
          <option value="date">${esc(I18n.t('Newest first'))}</option>
          <option value="size">${esc(I18n.t('Largest first'))}</option>
          <option value="name">${esc(I18n.t('By name'))}</option>
        </select>
        <input class="att-search" type="search" enterkeyhint="search" autocomplete="off" placeholder="${escAttr(I18n.t('Search attachments'))}">
      </div>
    </li>`;
    bar = ul.firstElementChild;
    $('.att-types', bar).addEventListener('click', (e) => {
      const b = e.target.closest('[data-type]'); if (!b) return;
      attachView.type = b.dataset.type; paintAttachments();
    });
    $('.att-sort', bar).addEventListener('change', (e) => { attachView.sort = e.target.value; paintAttachments(); });
    let t = null;
    $('.att-search', bar).addEventListener('input', (e) => {
      clearTimeout(t);
      t = setTimeout(() => { attachView.q = e.target.value.trim(); paintAttachments(); }, 250);
    });
    $('.att-search', bar).value = attachView.q;
  }
  bar.querySelectorAll('.att-type').forEach((b) => b.classList.toggle('active', b.dataset.type === attachView.type));
  $('.att-sort', bar).value = attachView.sort;
  const keepScroll = scroller.scrollTop; // read now: somebody may have scrolled while it loaded
  while (bar.nextSibling) bar.nextSibling.remove();
  if (!items.length) {
    ul.appendChild(listEmptyRow(attachView.q || attachView.type
      ? { title: 'Nothing found', text: 'No attachments match.', icon: 'search' }
      : { title: 'No attachments yet', icon: 'attachment',
        text: 'They appear here as Hmelj downloads your mail: the newest messages of every synced folder, and anything you open.' }));
    paintListEnd();
    return;
  }
  for (const it of items) ul.appendChild(attachmentRow(it));
  ul.insertAdjacentHTML('beforeend', `<li class="today-empty">${esc(I18n.t('Covers the mail Hmelj has downloaded: the newest messages of every synced folder, and anything you have opened.'))}</li>`);
  paintListEnd();
  if ((quiet || more) && scroller) scroller.scrollTop = keepScroll;
}
const attachKey = (it) => [it.accountId, it.account?.id, it.folder, it.uid, it.idx, it.index, it.filename].join('\u0000');
/** The end of the attachments comes into view (listMore.js). */
function attachMore() {
  if (attachView.items.length < attachView.total && $('#msg-list .att-bar') && !attachView.busy) {
    attachView.busy = true;
    paintAttachments({ more: true }).finally(() => { attachView.busy = false; });
  }
}

function attachmentRow(it) {
  const li = document.createElement('li');
  li.className = 'msg-row mr mr-x att-row';
  const a = state.accounts.find((x) => x.id === it.accountId);
  li.innerHTML = specialRowHtml({
    lead: iconLead(attachIcon(it.filename)),
    title: esc(it.filename),
    time: esc(it.date ? fmtListTime(new Date(it.date)) : ''),
    timeTitle: it.date ? fmtDate(it.date, { long: true }) : '',
    sub: `<span data-no-i18n>${esc(it.from.name || it.from.address || '—')}</span> <span class="today-dim" data-no-i18n>· ${esc(shownSubject(it.subject))}</span>`,
    snip: `<span>${esc(fmtBytes(it.size))}</span>`,
    tag: a && state.currentAccount === 'all' ? acctTagHtml(a) : '',
  });
  const url = API.attachmentUrl(it.folder, it.uid, it.index, it.accountId);
  const view = () => AttachmentViewer.open({ url, filename: it.filename, contentType: it.contentType || '' });
  const msg = () => openMessage({ uid: it.uid, folder: it.folder, account: { id: it.accountId }, seen: true, subject: it.subject });
  const menu = (x, y) => openCtxMenu([
    { icon: 'attachment', label: 'Open', onClick: view },
    { icon: 'mail', label: 'Open message', onClick: msg },
  ], x, y, { title: it.filename, subtitle: shownSubject(it.subject) });
  li.addEventListener('click', view);
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY); });
  bindLongPress(li, menu);
  return li;
}

/** "Snooze", or "Un-snooze" when the row already is one. Nothing at all in the
 *  places where the idea makes no sense: a message already in Drafts or Trash,
 *  and the pseudo-folders, which hold no real mail. */
function snoozeMenuItems(m, x, y) {
  if (state.currentFolder.startsWith('__')) return [];
  const { folder, accountId } = msgCtx(m);
  const acct = accountId || (state.currentAccount !== 'all' ? state.currentAccount : null);
  const snoozeFolder = state.accounts.find((a) => a.id === acct)?.snoozeFolder;
  if (snoozeFolder && folder === snoozeFolder) {
    return [{ icon: 'inbox', label: 'Un-snooze', onClick: () => unsnoozeRow(m) }];
  }
  // A page of the same menu now rather than a second menu opened at (x, y):
  // the same presets and date dialog as before (Compose.sendTimePage).
  return [{ icon: 'snooze', label: 'Snooze', submenu: () => Compose.sendTimePage({ mode: 'snooze' }, (at) => { if (at) snoozeRowAt(m, at); }) }];
}

/** The same entry from a button of its own (hover strip, reading toolbar, the
 *  phone's bottom bar): its page becomes the menu, and Un-snooze, which has no
 *  page, simply runs. */
function openSnoozeMenu(m, x, y) {
  const item = snoozeMenuItems(m, x, y)[0];
  if (!item) return;
  if (item.onClick) { item.onClick(); return; }
  const page = item.submenu();
  openCtxMenu(page.items, x, y, { title: page.title, subtitle: page.subtitle });
}

/**
 * The calendars a reminder could actually be written to.
 *
 * Fetched here rather than read off the count the calendar view publishes
 * (writableCalendarCount): that count only exists once the Calendar has been
 * opened at least once in this session, so somebody who lives in their inbox
 * was never offered a reminder at all. One small request when you snooze is a
 * better trade than a feature that appears only after visiting another screen.
 */
async function writableCalendars() {
  try {
    // `{ calendars, sources, kinds, window, timezone }` — NOT a bare array. Read
    // it as one and `.filter` throws, the catch below swallows it, and the whole
    // feature disappears without a trace: no reminder question, no error, and a
    // snooze that quietly never had a calendar half. Which is exactly what it
    // did. calendar.js reads the same field (calRes.calendars).
    const res = await API.calendars();
    const all = Array.isArray(res) ? res : (res?.calendars || []);
    writableCalendarCache = all.filter((c) => c.writable && !c.readOnly && c.enabled && c.sourceEnabled);
    return writableCalendarCache;
  } catch { return writableCalendarCache || []; }
}

/** Which calendar, when the message's own account has none. Grouped labels
 *  rather than a bare list — "Koledar" is the name of four of them. */
async function pickCalendar(list) {
  const options = list.map((c) =>
    `<option value="${escAttr(c.id)}">${esc(c.sourceLabel)} — ${esc(c.displayName)}</option>`).join('');
  return Dialog.form(I18n.t('Which calendar?'),
    `<p class="dialog-label">${esc(I18n.t('No calendar is attached to the account this message is in. Where should the reminder go?'))}</p>
     <select id="snooze-cal" style="width:100%">${options}</select>`,
    { okLabel: I18n.t('Add reminder'), getValue: (root) => root.querySelector('#snooze-cal').value });
}

async function snoozeRow(m, x, y) {
  // The same picker the composer uses for Send later — one list of presets and
  // one custom date/time dialog, so the two can never drift apart.
  const at = await Compose.pickSendTime(x, y, { mode: 'snooze' });
  if (at) snoozeRowAt(m, at);
}

async function snoozeRowAt(m, at) {
  let addCalendar = false;
  let calendarId = null;
  const uids = rowUids(m);
  // The ROW's own folder and account, not the view's. In "All inboxes" there is
  // no ambient account and each row can belong to a different one — the same
  // resolution every other row action goes through (see quickRefile).
  const { folder, accountId } = rowCtx(m);
  const rowAccount = accountId || (state.currentAccount !== 'all' ? state.currentAccount : null);
  // Only asked when there is somewhere to put it: a question with one possible
  // answer is not a question. Cancelling the dialog abandons the whole snooze,
  // which is why neither button is "no" — both of them snooze.
  const calendars = await writableCalendars();
  if (calendars.length) {
    const answer = await Dialog.choose(I18n.t('Put a reminder in your calendar for that time as well?'), {
      title: I18n.t('Snooze'),
      buttons: [
        { label: I18n.t('Just snooze'), value: 'plain' },
        { label: I18n.t('Snooze and remind me'), value: 'calendar', primary: true },
      ],
    });
    if (!answer) return; // cancelled
    addCalendar = answer === 'calendar';
    if (addCalendar) {
      // A follow-up on a work message belongs in the work calendar. A calendar
      // source records which mail account it signs in through, so the message's
      // own account picks it — no question asked when the answer is obvious.
      calendarId = calendars.find((c) => c.accountId && c.accountId === rowAccount)?.id || null;
      // Nothing attached to that account — a plain IMAP mailbox with no calendar
      // of its own, which is most of them. Ask rather than guess: taking
      // whichever calendar sorted first is how a work follow-up ended up in a
      // personal calendar.
      if (!calendarId) {
        calendarId = await pickCalendar(calendars);
        if (!calendarId) return; // cancelled the picker — same as cancelling above
      }
    }
  }
  try {
    // The row's own envelope, sent along as a fallback. The server prefers its
    // cache, but the cache does not always have the message — most reliably
    // right after a wake, when the move gave it a new uid nothing has synced
    // yet. That is how a snooze ended up recorded with no subject and no
    // sender, showing as "(no subject)" and "—" in the list and reaching the
    // calendar as a reminder that said only "Snoozed message."
    const envelope = { subject: m.subject || '', fromName: m.from?.name || '', fromAddr: m.from?.address || '' };
    const r = await API.snooze(folder, uids, at, addCalendar, accountId, calendarId, envelope);
    // It has left this folder, so it does not stay open either — as with
    // archiving and deleting.
    if (!dropOpenCard(m) && state.openKey === rowKey(m)) closeMessage();
    const where = calendarId ? calendars.find((c) => c.id === calendarId) : null;
    offerUndoSnooze(r?.snoozed, I18n.t('Snoozed until {when}').replace('{when}', fmtDate(at, { long: true }))
      + (where ? ` · ${I18n.t('reminder in')} ${where.sourceLabel} — ${where.displayName}` : ''));
    // The message moved, but the reminder did not get written. Said out loud
    // and separately, because the two halves genuinely had different outcomes —
    // and because the alternative, which is what happened before, is finding
    // out on the morning the reminder was supposed to arrive.
    if (r?.calendarError) {
      toast(`${I18n.t('No calendar reminder was added')} — ${r.calendarError}`, 9000);
    }
    // BEFORE loadFolders, which is what draws the Snoozed row — and it draws it
    // from state.snoozed, which nothing else here updates. Without this the row
    // was built from a list that still said "nothing is snoozed", so it did not
    // appear at all until the page was reloaded and boot fetched the list.
    // (unsnoozeRow has always done this; only the other direction was missing.)
    await refreshSnoozed();
    // It has left the list; the pane must not go on showing it, as after a move.
    if (!dropOpenCard(m) && state.openKey === rowKey(m)) closeMessage();
    await loadMessages();
    loadFolders();
  } catch (e) {
    toast(I18n.t('Could not snooze that') + ': ' + e.message, 6000);
  }
}

/**
 * "Snoozed until … · Undo". A snooze can be taken back exactly: waking it is
 * the route "Bring it back now" already uses, which moves the message back to
 * the folder it came from and removes the calendar reminder with it
 * (server/index.js /api/snoozed/:id/wake). Offered only when the server named
 * the records it made — without their ids there is nothing to wake.
 */
function offerUndoSnooze(records, text) {
  const ids = (records || []).map((rec) => rec?.id).filter(Boolean);
  if (!ids.length) { toast(text); return; }
  toast(text, UNDO_MS, async () => {
    try {
      for (const id of ids) await API.wakeSnoozed(id, { undo: true });
      toast(I18n.t('Back in your inbox'));
    } catch (e) {
      toast(I18n.t('Could not bring that back') + ': ' + e.message, 6000);
    }
    await refreshSnoozed();
    await loadMessages();
    loadFolders();
  }, I18n.t('Undo'));
}

async function unsnoozeRow(m) {
  const { folder, accountId } = msgCtx(m);
  const rec = (state.snoozed || []).find((s) => String(s.uid) === String(m.uid)
    && s.folder === folder && (!accountId || s.accountId === accountId));
  if (!rec) return toast(I18n.t('That message is not snoozed — move it yourself'), 5000);
  try {
    await API.wakeSnoozed(rec.id);
    toast(I18n.t('Back in your inbox'));
    await refreshSnoozed();
    await loadMessages();
    loadFolders();
  } catch (e) {
    toast(I18n.t('Could not bring that back') + ': ' + e.message, 6000);
  }
}

async function refreshSnoozed() {
  // Non-fatal: without it the sidebar badge is stale, which is not a reason to
  // break whatever else the caller was doing.
  state.snoozed = await API.snoozed().catch(() => state.snoozed);
  paintSnoozedBadge();
}

/** Always there, one of the four fixed entries at the top of the sidebar —
 *  a view that only appears once something is in it is one nobody learns
 *  where to find. */
function appendSnoozedRow(ul) {
  placeSmartRow(ul, smartRow('snoozed', 'snooze', 'Snoozed', () => openFolder(SNOOZED_FOLDER),
    { path: SNOOZED_FOLDER, count: (state.snoozed || []).length }));
}

function paintSnoozedBadge() {
  const li = $(`#folder-list li[data-path="${SNOOZED_FOLDER}"]`);
  if (li) setCount(li, (state.snoozed || []).length); // not built yet: appendSnoozedRow paints it from state
}

/**
 * The Snoozed view. Like the Scheduled one it is not backed by state.messages —
 * these are pointers to mail sitting in a folder on the server, listed by when
 * they come back rather than by when they arrived.
 */
function paintSnoozed() {
  const ul = $('#msg-list');
  const list = state.snoozed || [];
  state.total = list.length;
  paintListEnd();
  if (!list.length) {
    ul.innerHTML = '';
    ul.appendChild(listEmptyRow({ title: 'All done', text: isMobileViewport() ? 'Nothing snoozed. Press and hold a message to snooze it.' : 'Nothing snoozed. Right-click a message to snooze it.', icon: 'snooze' }));
    return;
  }
  ul.innerHTML = '';
  for (const item of list) ul.appendChild(snoozedRow(item));
}

function snoozedRow(item) {
  const li = document.createElement('li');
  li.className = 'msg-row mr mr-x';
  li.dataset.key = item.id;
  li.dataset.openKey = openKeyOf(item);
  // Overdue means the runner is working on it (or is about to). Only a repeated
  // failure is worth colouring differently, which lastError shows.
  const late = item.wakeAt < Date.now() - 60e3;
  const when = late ? I18n.t('Coming back…') : fmtDate(item.wakeAt, { long: true });
  const a = state.accounts.find((x) => x.id === item.accountId);
  li.innerHTML = specialRowHtml({
    lead: avatarLead(item.fromName, item.fromAddr),
    title: esc(item.fromName || item.fromAddr || '—'),
    time: esc(late ? when : fmtListTime(item.wakeAt)), timeTitle: when, timeClass: 'm-when' + (late ? ' late' : ''),
    sub: esc(shownSubject(item.subject)),
    marks: item.calendarUid ? `<span class="mr-clip" title="${escAttr(I18n.t('Has a calendar reminder'))}">${iconHtml('calendar')}</span>` : '',
    tag: activeAccounts().length > 1 ? acctTagHtml(a) : '',
  });
  const menu = (x, y) => showSnoozedMenu(item, x, y);
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY); });
  bindLongPress(li, menu);
  // A plain click OPENS it, like a click on any other message row in this app.
  //
  // It used to bring the message back instead, on the reasoning that "the
  // message is not in a folder this view can read". That premise was simply
  // wrong — the record carries the account, the snooze folder and the uid, which
  // is everything needed to fetch it — and the result was that looking at what
  // you had snoozed un-snoozed it: one click, no confirmation, and the reminder
  // gone. Bringing it back early is still on the row's own menu, where a
  // deliberate action belongs.
  li.addEventListener('click', () => openSnoozedMessage(item));
  return li;
}

/** The snoozed message itself, read where it is sleeping. */
function openSnoozedMessage(item) {
  if (item.uid == null) {
    // No uid was recorded — the server had no UIDPLUS when it was filed, so the
    // wake finds it by Message-ID instead (see server/snooze.js). Nothing to
    // address a fetch with until then.
    toast(I18n.t('That message cannot be previewed until it comes back'), 5000);
    return;
  }
  // seen: true suppresses the auto-mark-as-read timer (scheduleMarkRead). Taking
  // a look at something you have deliberately put aside should not quietly
  // change its state — it will come back unread, as you left it.
  // `folder`, not `snoozeFolder`: the list endpoint publishes a summary of the
  // record, not the record (server/snooze.js#summarize). Reading the wrong name
  // left it undefined, openMessage fell back to state.currentFolder — the
  // pseudo-folder __SNOOZED__ — and the fetch only worked at all because an
  // Exchange ItemId is globally unique. On IMAP, where a uid means nothing
  // outside its own folder, it would have opened the wrong message.
  openMessage({ uid: item.uid, folder: item.folder, account: { id: item.accountId }, seen: true });
}

function showSnoozedMenu(item, x, y) {
  const resnooze = async (at) => {
    if (!at) return;
    try {
      await API.resnooze(item.id, at);
      await refreshSnoozed();
      if (state.currentFolder === SNOOZED_FOLDER) paintSnoozed();
      toast(I18n.t('Snoozed until {when}').replace('{when}', fmtDate(at, { long: true })));
    } catch (e) { toast(I18n.t('Could not change that') + ': ' + e.message, 6000); }
  };
  openCtxMenu([
    { icon: 'inbox', label: 'Bring it back now', onClick: () => wakeSnoozedNow(item) },
    // A page of this menu, headed by the time already set — the same presets
    // and date dialog Compose.pickSendTime always offered here.
    { icon: 'snooze', label: 'Snooze until…', submenu: () => Compose.sendTimePage({ mode: 'snooze', current: item.wakeAt }, resnooze) },
  ], x, y, {
    title: shownSubject(item.subject),
    subtitle: `${I18n.t('Comes back')}: ${fmtDate(item.wakeAt, { long: true })}`,
  });
}

async function wakeSnoozedNow(item) {
  try {
    await API.wakeSnoozed(item.id);
    await refreshSnoozed();
    toast(I18n.t('Back in your inbox'));
    if (state.currentFolder === SNOOZED_FOLDER) paintSnoozed();
    loadFolders();
  } catch (e) {
    toast(I18n.t('Could not bring that back') + ': ' + e.message, 6000);
  }
}

/** What a swipe to this side does: 'read', 'archive', 'delete' or 'none'. Until the
 *  two were chosen one by one there was only a switch that swapped them. */
function swipeAction(dir, s = state.settings) {
  const chosen = dir === 'left' ? s.swipeLeft : s.swipeRight;
  if (['read', 'archive', 'delete', 'none'].includes(chosen)) return chosen;
  return (dir === 'left') === !!s.swipeSwapDirection ? 'delete' : 'read';
}

/** Archive by swipe: with an account that has no Archive yet, that is set up first. */
async function swipeArchive(m) {
  if (!refileFor(m, 'archive') && !await setUpArchive(acctById(rowCtx(m).accountId || state.currentAccount))) return;
  return quickRefile(m, 'archive');
}

/** Swipe-to-act on mobile: drag a row left/right past a threshold to fire the
 * action chosen for that side (swipeAction above), or nothing with the whole
 * thing switched off. The action background is a standalone element
 * positioned over the row's live rect rather than a child of it, so it can
 * slide the whole <li> via transform without touching buildRow()'s markup —
 * the card layouts key row children off grid-template-areas, which silently
 * breaks if anything gets wrapped or reordered (bit us once already). */
function bindSwipe(li, m) {
  // A fraction of the row's own width, not a fixed number of pixels: the
  // gesture tracks the finger all the way across (it used to stop dead at
  // 140px, so on a phone the row never got further than halfway and the whole
  // thing felt like it was fighting you). It commits at 30% of the row, not
  // at the middle: having to haul a row past the halfway mark before anything
  // would take read as unresponsive in daily use, while a third of the way is
  // still far enough that a stray horizontal nudge during a scroll can't fire
  // it — and the armed colour plus the vibrate below say plainly that it has.
  const COMMIT_FRACTION = 0.3;
  const commitAt = (width) => width * COMMIT_FRACTION;
  /** Put the row back the way buildRow() left it. */
  const restore = () => { li.style.transition = ''; li.style.transform = ''; li.style.opacity = ''; li.style.position = ''; li.style.zIndex = ''; li.classList.remove('swiping'); };
  let sx = 0, sy = 0, dragging = false, armed = null, bg = null, width = 0, offset = 0;
  // WHICH finger this row belongs to. e.touches[0] is the first touch on the
  // SCREEN, not the one on this row — so with two fingers on two rows, both
  // rows read the same finger and the second one mirrored the first instead of
  // following its own. Every row now tracks its own touch identifier and
  // ignores every other, which is what makes swiping two messages away at once
  // behave like two independent swipes.
  let touchId = null;
  const ownTouch = (list) => (touchId === null ? null : Array.from(list).find((t) => t.identifier === touchId) || null);

  li.addEventListener('touchstart', (e) => {
    if (!state.settings.swipeGestures || state.selectMode) return;
    if (touchId !== null) return; // a finger is already on this row; a second one on the same row is not a swipe
    const t = e.changedTouches[0]; // the touch that just landed HERE
    touchId = t.identifier;
    sx = t.clientX; sy = t.clientY; dragging = false; armed = null; offset = 0;
  }, { passive: true });

  li.addEventListener('touchmove', (e) => {
    if (!state.settings.swipeGestures || state.selectMode) return;
    const t = ownTouch(e.touches);
    if (!t) return;
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (!dragging) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return; // vertical scroll, not a swipe — leave it alone
      dragging = true;
      const r = li.getBoundingClientRect();
      width = r.width;
      bg = document.createElement('div');
      bg.className = 'swipe-action-bg';
      Object.assign(bg.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      document.body.appendChild(bg);
      // The row gets a solid surface while it slides, so it reads as a card
      // being pushed off the coloured action underneath (mobil-11).
      li.classList.add('swiping');
      li.style.transition = 'none';
      li.style.position = 'relative';
      li.style.zIndex = '2';
    }
    e.preventDefault(); // committed to a horizontal drag — stop the list from also scrolling vertically
    const clamped = Math.max(-width, Math.min(width, dx));
    offset = clamped;
    li.style.transform = `translateX(${clamped}px)`;
    const dir = clamped <= -20 ? 'left' : clamped >= 20 ? 'right' : null;
    let action = dir && swipeAction(dir);
    // Nothing to do on this side, or it is in the Archive already: the row goes back.
    if (action === 'none' || (action === 'archive' && refileFor(m, 'archive')?.here)) action = null;
    const wasArmed = armed;
    armed = Math.abs(clamped) >= commitAt(width) ? action : null;
    // One short tick at the moment it crosses the commit line, so the
    // threshold is felt as well as seen — and nothing at all on the way back
    // out. Ignored on hardware/browsers without it (iOS has none).
    if (armed && !wasArmed) navigator.vibrate?.(12);
    bg.className = 'swipe-action-bg' + (action ? ` act-${action}` : '') + (armed ? ' armed' : '');
    const icon = action === 'delete' ? 'trash' : action === 'archive' ? 'archive' : action === 'read' ? (rowUnread(m) ? 'mail-open' : 'mail') : '';
    if (bg.dataset.icon !== icon) { bg.dataset.icon = icon; bg.innerHTML = icon ? iconHtml(icon) : ''; }
    // bg spans the row's full original width, but early in a drag only a
    // sliver of it is uncovered — a centered icon in a 300px+ wide row sat
    // far outside that sliver and wasn't visible until the swipe was nearly
    // done. Hug whichever edge is actually being revealed instead: dragging
    // left uncovers the row's right edge (it's sliding away leftward), and
    // vice versa.
    bg.style.justifyContent = dir === 'left' ? 'flex-end' : dir === 'right' ? 'flex-start' : 'center';
  }, { passive: false });

  // The system claimed the gesture (an edge back-swipe, a call arriving, the
  // finger leaving the screen area). Nothing fires — but the row must not be
  // left sitting half-open with a coloured background behind it.
  li.addEventListener('touchcancel', (e) => {
    if (!ownTouch(e.changedTouches)) return;
    touchId = null;
    if (!dragging) return;
    dragging = false;
    armed = null;
    li.style.transition = 'transform .15s ease';
    li.style.transform = '';
    bg?.remove(); bg = null;
    setTimeout(restore, 160);
  });

  li.addEventListener('touchend', (e) => {
    if (!ownTouch(e.changedTouches)) return; // some other finger came off
    touchId = null;
    if (!dragging) return;
    dragging = false;
    const action = armed;
    // A delete that can be taken back afterwards carries the row off the
    // screen in the direction it was already going — the gesture finishes
    // itself instead of snapping back a row that is about to vanish anyway.
    // Everything else returns home first: a mark-as-read row stays in the
    // list, and an irreversible delete still has a confirm dialog to put in
    // front of the user, which would look absurd over a row flung off-screen.
    const flingOff = action === 'delete' ? deleteIsReversible(m) : action === 'archive' && !!refileFor(m, 'archive') && !staysOnScreen(rowCtx(m).folder, rowCtx(m).accountId);
    if (flingOff) {
      const away = Math.sign(offset) * width;
      li.style.transition = 'transform .18s ease-out, opacity .18s ease-out';
      li.style.transform = `translateX(${away}px)`;
      li.style.opacity = '0';
      // The row is removed by renderList() as soon as the delete lands, so
      // these only matter if it somehow doesn't — restore() then puts a
      // still-present row back to normal rather than leaving it invisible.
      // The action itself waits for the row to actually leave the screen:
      // quickDelete and quickRefile drop it from state.messages and renderList() rebuilds the
      // whole <ul> (innerHTML = ''), so firing it now would destroy the
      // element mid-flight and the gesture would end in a row that just blinks
      // out. 180ms is the animation above; the request is that much later, and
      // nothing else waits on it.
      setTimeout(() => {
        bg?.remove(); bg = null;
        restore(); // only reachable if it fails and the row comes back
        if (action === 'archive') quickRefile(m, 'archive');
        else quickDelete(m, { confirm: false });
      }, 180);
      return;
    }
    li.style.transition = 'transform .15s ease';
    li.style.transform = '';
    bg?.remove(); bg = null;
    setTimeout(restore, 160);
    if (action === 'delete') quickDelete(m);
    else if (action === 'archive') swipeArchive(m);
    else if (action === 'read') quickToggleRead(m);
  });
}

/** Fires fn(x, y) after a ~550ms press-and-hold on a touch device; cancels on move/lift. */
function bindLongPress(el, fn) {
  let timer = null, fired = false;
  el.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    fired = false;
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      // The finger is still down on what is now the menu's backdrop: the
      // browser's own long-press contextmenu, and the mouse events it makes up
      // when the finger lifts, would land there and shut the menu again.
      longPressHoldUntil = Infinity;
      fn(t.clientX, t.clientY);
    }, 550);
  }, { passive: true });
  const stop = () => {
    clearTimeout(timer);
    timer = null;
    if (fired) { fired = false; longPressHoldUntil = Date.now() + 450; }
  };
  el.addEventListener('touchend', stop);
  el.addEventListener('touchcancel', stop);
  el.addEventListener('touchmove', () => { if (!fired) { clearTimeout(timer); timer = null; } });
  // The browser's own long-press contextmenu got here first and the element's
  // contextmenu handler has already opened the menu: don't open it twice (for
  // a folder of another account that would also switch account twice).
  // Its lift is then held back the same way.
  el.addEventListener('contextmenu', () => {
    if (!timer || fired) return;
    clearTimeout(timer);
    timer = null;
    fired = true;
    longPressHoldUntil = Infinity;
  });
}
// See bindLongPress: until then, the leftovers of the press that opened a menu
// are swallowed — before they reach the menu's backdrop (which would close it)
// or one of its entries (a sheet can come up under the finger, and lifting it
// there is not a choice).
let longPressHoldUntil = 0;
for (const type of ['contextmenu', 'mousedown', 'click']) {
  document.addEventListener(type, (e) => {
    if (Date.now() >= longPressHoldUntil) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}
// Also when the pressed element was redrawn away under the finger and never
// hears its own touchend.
for (const type of ['touchend', 'touchcancel']) {
  document.addEventListener(type, () => {
    if (longPressHoldUntil === Infinity) longPressHoldUntil = Date.now() + 450;
  }, true);
}

// Which folders count toward an account's unread badge is decided
// SERVER-side now (server/scope.js), and arrives two ways: as the
// per-account numbers in GET /api/unread, and as a `countsUnread` flag on
// each folder in GET /api/folders (used for the optimistic +/-1 nudges in
// adjustUnreadCounts). This file used to carry its own copy of that rule —
// isLabelOverlapProne/isUnifiedInboxScope/unifiedUnseenFor — which drifted
// from the server's version and made the badge and the unified message list
// disagree about the same mailbox.

/** Pull the authoritative unread counts for EVERY account and repaint.
 *
 * One request, not one per account: the old version fanned out an
 * /api/folders call per account and, on any failure, set that account's
 * count to null — silently dropping it from the total rather than keeping
 * the last known value. */
let refreshUnreadSeq = 0;
async function refreshUnread() {
  // The badge is the thing an optimistic nudge (adjustUnreadCounts) has
  // already moved, so a server total fetched around one of our own writes is
  // exactly the value that must not be allowed to overwrite it.
  if (pendingMutations) { reconcileWants |= 2; return; }
  const seq = ++refreshUnreadSeq;
  let data;
  try { data = await API.unread(); } catch { return; } // offline / logged out — keep the numbers we have rather than zeroing them
  if (seq !== refreshUnreadSeq) return; // superseded — a newer ask is already on its way back
  if (pendingMutations) { reconcileWants |= 2; return; }
  state.unreadTotal = data.total;
  for (const a of state.accounts) {
    if (Object.prototype.hasOwnProperty.call(data.accounts, a.id)) a.unseen = data.accounts[a.id];
  }
  // Older servers don't send this key at all; keeping the last numbers rather
  // than blanking every badge is the same choice the catch above makes.
  if (data.savedSearches) {
    state.savedSearchUnread = data.savedSearches;
    paintSavedSearchCounts();
  }
  renderAccounts();
}

/** Moves the saved-search badges without redrawing the sidebar — the same
 *  in-place patch reconcileFolders does for the folder rows, and for the same
 *  reason: this runs on every reconcile, and rebuilding the list would drop
 *  whatever the user was hovering or mid-long-press on. */
function paintSavedSearchCounts() {
  for (const s of state.savedSearches || []) {
    const li = $(`#saved-list li[data-path="${CSS.escape(savedSearchPath(s.id))}"]`);
    if (li) setCount(li, state.savedSearchUnread?.[s.id] || 0);
  }
  paintSavedSectionCount();
}

/** The last argument opens the folder with something already in it: a search
 *  (`query`, its `scope`, the id of the `saved` one), or the calendar's view and
 *  day (viewUrl.js). */
async function openFolder(path, { query = '', scope = 'folder', saved = null, calendar = null } = {}) {
  // Not a place to go while All inboxes is switched off, only to search in. With
  // every account disabled there is no other one to go to.
  const start = AccountSwitcher.home();
  if (path === 'INBOX' && !query && !saved && state.currentAccount === 'all' && start !== 'all' && !AccountSwitcher.allOn()) return switchAccount(start);
  // A search stayed active across folder/account switches otherwise — every
  // subsequent folder got silently filtered by whatever was last searched
  // for, showing "no messages" anywhere that search term doesn't happen to
  // match. Navigating to a folder (this function, always) is exactly the
  // "I'm done with those search results" signal, so drop it here rather
  // than relying on every call site to remember to.
  state.query = query;
  state.searchScope = scope;
  state.searchScopeUsed = null;
  state.savedSearchId = saved;
  const searchInput = $('#search-input');
  if (searchInput) searchInput.value = query;
  updateSearchClearBtn();
  state.currentFolder = path;
  lastMessageViewKey = null; // gone to, even if it is the one on screen: from its top
  if (state.selectMode) setSelectMode(false); else state.selected.clear();
  state.selectAnchorKey = null;
  state.openKey = null;
  // Unfold the way to it in the tree (a folder opened from search results or
  // a notification may sit inside something folded), then light its row.
  revealInSidebar(state.currentAccount, path);
  renderAccounts();
  closeMessage();
  closeSidebarIfMobile();
  ViewUrl.sync();
  if (path === CALENDAR_FOLDER) { Calendar.open(calendar); return; }
  if (path === TODAY_FOLDER || path === ATTACH_FOLDER) {
    Calendar.close();
    applyScheduledChrome(true); // nothing to select, sort or filter by flag
    return path === TODAY_FOLDER ? paintToday() : paintAttachments();
  }
  if (path === FOLLOWUP_FOLDER) {
    Calendar.close();
    await refreshFollowUps();
    applyScheduledChrome(true); // nothing here is searchable or sortable either
    paintFollowUps();
    return;
  }
  if (path === SNOOZED_FOLDER) {
    Calendar.close();
    await refreshSnoozed();
    applyScheduledChrome(true); // same chrome as the Scheduled view: nothing here is searchable or sortable
    paintSnoozed();
    return;
  }
  // Unconditional, and idempotent when the calendar was never open.
  //
  // This used to ask "am I leaving the calendar?" by reading state.currentFolder
  // — which switchAccount() has ALREADY set to 'INBOX' by the time it calls
  // here. So switching account while the calendar was open answered "no",
  // Calendar.close() never ran, `body.calendar-mode` stayed on, and the message
  // list and reading pane remained hidden with no way back. Inferring the
  // transition from mutable state was the mistake; the destination is the only
  // thing that actually decides it.
  Calendar.close();
  await loadMessages();
}

/* ---------- scheduled messages (see server/scheduledSend.js) ----------
 * Things written but not sent yet, which is why this is its own view and not
 * Drafts: a draft is something you might finish, a scheduled message is already
 * on its way, and conflating the two is how mail goes out that somebody thought
 * they had called back.
 *
 * Per PERSON, not per mailbox — so the row appears in the unified sidebar and in
 * every account's own folder list, belonging to neither. */
const SCHEDULED_FOLDER = '__SCHEDULED__';

/* ---------- the calendar (see public/js/calendar.js) ----------
 *
 * A peer of the mailbox, not a folder: opening it replaces the message list and
 * reading pane with the calendar surface. Listed here because that is where a
 * person looks for "the other things this app can show me", and next to
 * Scheduled because both are per-PERSON rather than per-mailbox.
 *
 * Deliberately NOT gated by requireAccount(): a CalDAV calendar has nothing to
 * do with mail, and somebody who uses Hmelj only for their calendar is a real
 * (if unusual) user. It is the one row that stays reachable with no mailbox at
 * all — which is also why it lives in its own <ul>, since #folder-list is
 * hidden outright in that state.
 */
const CALENDAR_FOLDER = '__CALENDAR__';

const inCalendar = () => state.currentFolder === CALENDAR_FOLDER;

function appendCalendarRow(ul) {
  placeSmartRow(ul, smartRow('calendar', 'calendar', 'Calendar', () => openFolder(CALENDAR_FOLDER), { path: CALENDAR_FOLDER }));
}

/* ---------- saved searches ----------
 * A pinned QUESTION, not a folder: the query is re-run live every time the row
 * is opened, and nothing is filed anywhere. Same pseudo-path convention as the
 * Scheduled and Calendar rows (`__`-prefixed, see listedFolderFor), so every
 * "is this a real mailbox?" test in the app already answers correctly for them.
 */
const SAVED_PREFIX = '__SAVED__';
const savedSearchPath = (id) => SAVED_PREFIX + id;

function appendSavedSearchRows(ul) {
  for (const s of state.savedSearches || []) {
    const li = document.createElement('li');
    li.className = 'tree-row saved-row';
    li.dataset.path = savedSearchPath(s.id);
    // data-no-i18n on the name for the same reason the subject cell carries it
    // (see buildRow): this is the user's own words, not part of the interface.
    // The unread count, drawn with the same `.f-count` chip the folder rows and
    // the Scheduled row use — a saved search sits among them in this list, and
    // a row that is the only one without a number reads as "nothing new" rather
    // than as "not counted". A search with NO entry (see state.savedSearchUnread)
    // gets no chip, which is how "the cache cannot answer this one" looks.
    li.innerHTML = `<button type="button" class="tree-main" title="${escAttr(s.query)}">${iconHtml('search', 'f-icon')}<span class="tree-name" data-no-i18n>${esc(s.name)}</span></button>`;
    setCount(li, state.savedSearchUnread?.[s.id] || 0);
    $('.tree-main', li).addEventListener('click', () => openSavedSearch(s));
    bindLongPress(li, (x, y) => showSavedSearchMenu(s, x, y));
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); showSavedSearchMenu(s, e.clientX, e.clientY); });
    ul.appendChild(li);
  }
}

/**
 * Navigate, then ask. openFolder() deliberately clears any active query — it is
 * the "done with those results" signal — so the query has to be applied AFTER
 * the navigation rather than before it, or opening a saved search would land on
 * the right folder showing everything in it.
 */
async function openSavedSearch(s) {
  const wantAccount = s.accountId || 'all';
  // A saved search for an account that has since been removed (or un-shared)
  // would otherwise switch to an id nothing answers for and leave the list
  // stuck on an error toast.
  if (s.accountId && !state.accounts.some((a) => a.id === s.accountId)) {
    toast(I18n.t('That account is no longer available — edit this saved search in Settings.'), 6000);
    return;
  }
  if (state.currentAccount !== wantAccount) await switchAccount(wantAccount, s.folder || 'INBOX', { query: s.query, scope: 'here' });
  else await openFolder(s.folder || 'INBOX', { query: s.query, scope: 'here' });
  state.savedSearchId = s.id;
  state.query = s.query;
  state.searchScope = 'here'; // the folder it was saved for, or the ones it names
  state.searchScopeUsed = null;
  state.unreadOnly = !!s.unreadOnly;
  state.starredOnly = !!s.flaggedOnly;
  state.attachOnly = false; // part of the query when it was saved (listQuery)
  state.unarchivedOnly = false;
  syncFilterButtons();
  const input = $('#search-input');
  if (input) input.value = s.query;
  updateSearchClearBtn();
  // openFolder above lit the underlying folder's row; the saved search is the
  // truer answer to "where am I", so it takes the highlight.
  paintSidebarActive();
  await loadMessages();
}

function showSavedSearchMenu(s, x, y) {
  openCtxMenu([
    { icon: 'compose', label: 'Rename', onClick: async () => {
      const name = await Dialog.prompt(I18n.t('Name for this saved search'), { value: s.name });
      if (!name || !name.trim()) return;
      s.name = name.trim();
      state.savedSearches = await API.saveSavedSearches(state.savedSearches);
      loadFolders();
    } },
    { divider: true },
    { icon: 'trash', label: 'Remove', danger: true, onClick: async () => {
      state.savedSearches = await API.saveSavedSearches((state.savedSearches || []).filter((x) => x.id !== s.id));
      // Leaving the row we are standing on would show its results under a
      // sidebar entry that no longer exists.
      if (state.savedSearchId === s.id) await openFolder('INBOX');
      loadFolders();
    } },
  ], x, y, { title: s.name, subtitle: s.query });
}

/** "Save this search" — offered under the results, next to the scope line. */
async function saveCurrentSearch() {
  if (!state.query) return;
  const name = await Dialog.prompt(I18n.t('Save this search'), { label: I18n.t('Name for this saved search'), value: state.query.slice(0, 60) });
  if (!name || !name.trim()) return;
  const entry = {
    id: String(Date.now()),
    name: name.trim(),
    // Every folder was searched: the entry says so in words of its own, so its badge
    // counts the same mail.
    query: state.searchScopeUsed === 'mailbox' ? `${listQuery()} in:all` : listQuery(),
    // Where it is being asked right now, so reopening it asks the same
    // question rather than a differently-scoped one that happens to share text.
    accountId: state.currentAccount === 'all' ? null : state.currentAccount,
    folder: state.currentAccount === 'all' ? null : state.currentFolder,
    unreadOnly: !!state.unreadOnly,
    flaggedOnly: !!state.starredOnly,
  };
  state.savedSearches = await API.saveSavedSearches([...(state.savedSearches || []), entry]);
  await loadFolders();
  toast(I18n.t('Saved to the sidebar'));
}

function appendScheduledRow(ul) {
  const li = smartRow('scheduled', 'send', 'Scheduled mail', () => openFolder(SCHEDULED_FOLDER),
    { path: SCHEDULED_FOLDER, count: state.scheduledCount || 0 });
  markScheduledFailed(li);
  placeSmartRow(ul, li);
}

/** Something in the queue was not sent and never will be on its own: the count
 *  says so until somebody has dealt with it, long after the toast has gone. */
function markScheduledFailed(li) {
  const failed = (state.scheduled || []).some((r) => r.state === 'failed');
  li.classList.toggle('has-failed', failed);
  const count = li.querySelector('.f-count');
  if (count) count.title = failed ? I18n.t('Not sent') : '';
}

/* ---------- the Outbox ----------
 *
 * Not a mailbox and not the server's scheduled-send queue: this is what THIS
 * DEVICE did while it could not reach the server (see public/js/outbox.js). It
 * appears only when it has something in it — an empty row that is empty every
 * day for months is chrome, not information — and it empties itself the moment
 * the connection comes back.
 *
 * Built as a peer of the Scheduled row above, deliberately: they are the two
 * places in this app where something is waiting rather than filed, and a person
 * looking for "where did my message go" should find both in the same part of
 * the sidebar. */
const OUTBOX_FOLDER = '__OUTBOX__';

function appendOutboxRow(ul) {
  if (!Outbox.count()) return;
  placeSmartRow(ul, smartRow('outbox', 'outbox', 'Outbox', () => openFolder(OUTBOX_FOLDER),
    { path: OUTBOX_FOLDER, count: Outbox.count() }));
}

/** Keeps the row and its count honest without rebuilding the whole sidebar —
 *  the queue changes on every offline click, and loadFolders() is a network
 *  call that offline would not even complete. Adds the row when the first
 *  action is queued and takes it away when the last one drains; if the view
 *  itself is open, it repaints too. */
function paintOutboxBadge() {
  const ul = $('#folder-list');
  const li = $(`#folder-list li[data-path="${OUTBOX_FOLDER}"]`);
  const n = Outbox.count();
  if (!n) {
    li?.remove();
    // The queue just emptied while its own view was open: there is nothing
    // left to show, so go somewhere there is.
    if (state.currentFolder === OUTBOX_FOLDER) openFolder('INBOX');
    return;
  }
  if (!li) { if (ul) appendOutboxRow(ul); return; }
  setCount(li, n);
  if (state.currentFolder === OUTBOX_FOLDER) renderOutbox();
}

/** One queued action, in the user's own words. The queue stores an API call;
 *  this is the only place that turns one back into a sentence, so every string
 *  it can produce is in the catalogues (see public/i18n/en.json). */
function describeOutboxOp(op) {
  const p = op.payload || {};
  const n = p.uids?.length || 1;
  const box = (path) => (path === 'INBOX' ? I18n.t('Inbox') : path);
  const many = (one, more) => (n === 1 ? I18n.t(one) : `${I18n.t(more)} (${n})`);
  switch (op.type) {
    case 'send': return { icon: 'send', title: I18n.t('Send message'), detail: shownSubject(p.payload?.subject) };
    case 'draft': return { icon: 'compose', title: I18n.t('Save draft'), detail: shownSubject(p.payload?.subject) };
    case 'delete': return { icon: 'trash', title: many('Delete message', 'Delete messages'), detail: box(p.folder) };
    case 'move': return { icon: 'move', title: many('Move message', 'Move messages'), detail: `${box(p.folder)} → ${box(p.target)}` };
    case 'copy': return { icon: 'file', title: many('Copy message', 'Copy messages'), detail: `${box(p.folder)} → ${box(p.target)}` };
    case 'refile': return {
      icon: p.box === 'junk' ? 'spam' : 'archive',
      title: I18n.t(p.box === 'junk'
        ? (p.revert ? 'Not spam' : 'Mark as spam')
        : (p.revert ? 'Move out of Archive' : 'Move to Archive')),
      detail: box(p.folder),
    };
    case 'flags': {
      const has = (list, f) => (list || []).some((x) => String(x).toLowerCase() === f);
      if (has(p.add, '\\seen')) return { icon: 'mail-open', title: many('Mark as read', 'Mark as read'), detail: box(p.folder) };
      if (has(p.remove, '\\seen')) return { icon: 'mail', title: many('Mark as unread', 'Mark as unread'), detail: box(p.folder) };
      if (has(p.add, '\\flagged')) return { icon: 'star-filled', title: many('Star', 'Star'), detail: box(p.folder) };
      if (has(p.remove, '\\flagged')) return { icon: 'star', title: many('Unstar', 'Unstar'), detail: box(p.folder) };
      return { icon: 'filter', title: I18n.t('Change flags'), detail: box(p.folder) };
    }
    case 'returned': return { icon: 'snooze', title: I18n.t(p.done ? 'Tick off a message back from snooze' : 'Undo'), detail: '' };
    default: return { icon: 'more', title: op.type, detail: p.folder || '' };
  }
}

/* ---------- rows of the special views (redesign) ----------
 * Today, Attachments, Snoozed, Scheduled, Outbox and Follow up draw their own
 * rows into #msg-list. They take the preview row's shape (.mr) whatever the
 * list layout is set to: none of them is a mailbox the classic table columns
 * (sender / subject / date, sortable) mean anything for. */

/** A row's left-hand circle: initials in the sender's colour. */
function avatarLead(name, address) {
  return `<span class="mr-av" style="--av:${escAttr(avatarColor(address || name))}" aria-hidden="true"><span class="mr-ini" data-no-i18n>${esc(avatarInitials(name, address))}</span></span>`;
}

/** The same circle holding an icon, for rows that are not a person (a queued
 *  action, a file, a calendar entry). `color` tints it, e.g. a calendar's own. */
function iconLead(icon, color = '') {
  return `<span class="mr-av mr-av-icon"${color ? ` style="--av-icon:${escAttr(color)}"` : ''} aria-hidden="true">${iconHtml(icon)}</span>`;
}

/** Account dot plus name — which mailbox a special row belongs to. */
function acctTagHtml(a) {
  if (!a) return '';
  return `<span class="mr-tag" style="--acct:${escAttr(a.color || 'var(--accent)')}" title="${escAttr(a.label)}"><span class="mr-tag-dot" aria-hidden="true"></span><span class="mr-tag-name" data-no-i18n>${esc(a.label)}</span></span>`;
}

/** The markup of one special row. Every text argument is HTML, already
 *  escaped by the caller. `translateTitle` lets the app's own words in the
 *  first line ("Send message") through i18n; a sender's name must not be. */
function specialRowHtml({ lead = '', title = '', translateTitle = false, time = '', timeTitle = '', timeClass = '', sub = '', marks = '', snip = '', tag = '' }) {
  return `${lead}
    <div class="mr-body">
      <div class="mr-l1"><span class="mr-from"${translateTitle ? '' : ' data-no-i18n'}>${title}</span>${time ? `<span class="mr-time${timeClass ? ' ' + timeClass : ''}"${timeTitle ? ` title="${escAttr(timeTitle)}"` : ''}>${time}</span>` : ''}</div>
      ${sub || marks ? `<div class="mr-l2"><span class="mr-sub" data-no-i18n>${sub}</span>${marks}</div>` : ''}
      ${snip || tag ? `<div class="mr-l3"><span class="mr-snip">${snip}</span>${tag}</div>` : ''}
    </div>`;
}

/** The Outbox view — the message list, showing the queue instead of mail.
 *  Modelled on renderScheduled() next door, down to reusing its row classes,
 *  so the two waiting-rooms of this app look like each other rather than like
 *  two different apps. */
function renderOutbox() {
  const ul = $('#msg-list');
  applyScheduledChrome(true); // no select-all/star/refresh over a queue — same as Scheduled
  const ops = Outbox.list();
  state.messages = []; // nothing here is a mail row; see paintScheduled's own note
  state.total = ops.length;
  paintListEnd();
  if (!ops.length) {
    ul.innerHTML = '';
    ul.appendChild(listEmptyRow({ title: 'All done', text: 'Nothing is waiting to be sent.', icon: 'send' }));
    return;
  }
  ul.innerHTML = '';
  for (const op of ops) {
    const d = describeOutboxOp(op);
    const li = document.createElement('li');
    li.className = 'msg-row mr mr-x outbox-row' + (op.state === 'failed' ? ' outbox-failed' : '');
    li.dataset.key = String(op.id);
    li.innerHTML = specialRowHtml({
      lead: iconLead(d.icon),
      title: esc(d.title), translateTitle: true,
      time: esc(fmtListTime(op.at)), timeTitle: fmtDate(op.at, { long: true }),
      sub: esc(d.detail || ''),
      snip: op.lastError ? `<span class="outbox-error" data-no-i18n>${esc(I18n.t(op.lastError))}</span>` : '',
    });
    const menu = (x, y) => openCtxMenu(outboxMenuItems(op), x, y, { title: d.title, subtitle: d.detail || '' });
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); menu(e.clientX, e.clientY); });
    li.addEventListener('click', (e) => menu(e.clientX, e.clientY));
    bindLongPress(li, menu);
    ul.appendChild(li);
  }
}

function outboxMenuItems(op) {
  const items = [];
  if (Connection.isOnline()) {
    items.push({ icon: 'send', label: I18n.t('Try again now'), onClick: async () => {
      if (op.draftFate && !await DraftFate.ask(op.draftFate)) return;
      Outbox.retry(op.id, { resend: op.draftFate?.token });
    } });
  }
  if (op.type === 'send' || op.type === 'draft') {
    // Back into the composer with everything it was written with — the same
    // door a cancelled scheduled message comes back through (compose.js).
    items.push({
      icon: 'compose',
      label: I18n.t('Edit'),
      onClick: async () => { await Outbox.drop(op.id); Compose.reopen(op.payload?.payload || {}); },
    });
  }
  items.push({ divider: true });
  items.push({
    icon: 'trash',
    label: I18n.t('Discard'),
    danger: true,
    onClick: async () => {
      if (!await Dialog.confirm(I18n.t('Discard this queued action? It will never be sent.'),
        { title: I18n.t('Discard'), okLabel: I18n.t('Discard'), danger: true })) return;
      await Outbox.drop(op.id);
    },
  });
  return items;
}

/** Repaints the sidebar badge from the queue we last fetched. Every path that
 *  fetches one goes through adoptScheduledList() and therefore through here —
 *  opening the Scheduled view used to refresh only the LIST, leaving the badge
 *  showing the pre-send count until the next 90s loadFolders() rebuilt the
 *  sidebar from state. */
function paintScheduledBadge() {
  const li = $(`#folder-list li[data-path="${SCHEDULED_FOLDER}"]`);
  if (!li) return; // not built yet: appendScheduledRow paints it from state
  setCount(li, state.scheduledCount || 0);
  markScheduledFailed(li);
}

let scheduledDueTimer = null;

/** Nothing on the server pushes "the queue changed" — the send runner is a
 *  server-side timer (scheduledSend.js#TICK_MS, 30s) and the browser only ever
 *  learns by asking. So whenever we hold a queue, arm one wake-up around the
 *  moment its earliest message comes due: without it, a message that went out
 *  at 07:00 stayed on screen (and in the badge) until something unrelated
 *  happened to re-ask.
 *
 *  Due or overdue means the runner is mid-flight on it, so re-ask on a short
 *  beat until it disappears; otherwise sleep until just after its send time.
 *  Capped so a message scheduled months out still re-checks occasionally
 *  (a queue emptied from another device, a setTimeout that never survives
 *  that long anyway). */
function armScheduledDueTimer() {
  clearTimeout(scheduledDueTimer);
  scheduledDueTimer = null;
  const list = state.scheduled;
  const waiting = (list || []).filter((r) => r.state !== 'failed');
  if (!waiting.length) return;
  const soonest = Math.min(...waiting.map((r) => r.sendAt));
  const due = soonest - Date.now();
  const delay = Math.min(due > 5000 ? due + 5000 : 20e3, 6 * 3600e3);
  scheduledDueTimer = setTimeout(() => { if (Connection.isOnline()) refreshScheduled(); }, delay);
}

/** The single place a freshly fetched queue becomes the app's state: count,
 *  list, sidebar badge and the next wake-up, together. */
function adoptScheduledList(list) {
  state.scheduledCount = list.length;
  state.scheduled = list;
  paintScheduledBadge();
  armScheduledDueTimer();
}

/** Keeps the sidebar count honest. Cheap — one small JSON array, no mail server
 *  touched — so it needs no throttle of its own. */
async function refreshScheduled() {
  let list;
  try { list = await API.scheduled(); } catch { return; } // offline: keep the count we have
  adoptScheduledList(list);
  // A previewed message that the runner has since sent (or another tab
  // cancelled) is no longer there to look at — close the pane rather than
  // leaving a message on screen that no longer exists anywhere.
  if (state.currentFolder === SCHEDULED_FOLDER && state.openKey &&
      !list.some((r) => r.id === state.openKey)) closeMessage();
  if (state.currentFolder === SCHEDULED_FOLDER) renderScheduled(list);
}

/**
 * Select mode, layout, the unread/starred/muted filters and Move-to all act on
 * mail that exists in a mailbox. None of them mean anything for a queue of
 * messages that haven't been sent, so the Scheduled view hides them rather than
 * offering controls that would silently do nothing.
 */
function applyScheduledChrome(on) {
  if (on && state.selectMode) setSelectMode(false);
  // msg-list-header included for the same reason: its three columns are sort
  // buttons, and sorting a send queue by sender isn't a thing paintScheduled
  // knows how to do, so they would click and do nothing.
  // The filter chips go with them, and the View menu leaves out what does
  // not apply (see showViewMenu, which reads listChromeOff).
  state.listChromeOff = on;
  Returned.columnsHome();
  for (const id of ['list-chips', 'msg-list-header']) {
    const el = $('#' + id);
    if (el) el.hidden = on;
  }
  // The move-to dropdown lives in the select toolbar, which is already
  // unreachable once select mode is off and its button is gone.
}

async function renderScheduled(preloaded) {
  const ul = $('#msg-list');
  applyScheduledChrome(true);
  let list = preloaded;
  if (!list) {
    try { list = await API.scheduled(); }
    catch (e) { ul.innerHTML = listErrorHtml(e.message); return; }
  }
  adoptScheduledList(list);
  state.messages = [];
  paintScheduled();
}

/** The synchronous half of renderScheduled: repaints from the last fetched
 *  queue with no round trip. Split out because renderList() runs on every
 *  open and close of the reading pane, and in this view it has no
 *  state.messages to draw — without a repaint from here, opening a queued
 *  message would blank the list underneath it. */
function paintScheduled() {
  const ul = $('#msg-list');
  const list = state.scheduled;
  state.total = list.length;
  paintListEnd();
  if (!list.length) {
    ul.innerHTML = '';
    ul.appendChild(listEmptyRow({ title: 'All done', text: 'Nothing scheduled yet.', icon: 'send' }));
    return;
  }
  ul.innerHTML = '';
  for (const item of list) ul.appendChild(scheduledRow(item));
}

/** Which account a queued message will go out through. Resolved here the same
 *  way the server resolves it at send time (smtpClient.js#accountForIdentity):
 *  the identity's own account, falling back to the first enabled one when the
 *  identity doesn't name one. Kept client-side so the queue listing stays the
 *  one cheap JSON array it has always been. */
function scheduledAccount(item) {
  const ident = (state.identities || []).find((i) => i.id === item.identityId);
  // None when the account is gone: the server will not swap the sender.
  if (ident?.accountId) return state.accounts.find((x) => x.id === ident.accountId) || null;
  if (item.identityId && !ident) return null;
  return state.accounts.find((a) => !a.disabled) || null;
}

function scheduledRow(item) {
  const li = document.createElement('li');
  li.className = 'msg-row mr mr-x' + (state.openKey === item.id ? ' selected' : '');
  li.dataset.key = item.id;
  li.dataset.openKey = item.id;
  // "Due in the past" means the runner is working on it (or is about to) — not
  // that anything is wrong, unless it has been failing, which lastError shows.
  const late = item.sendAt < Date.now() - 60e3;
  const unresolved = item.state === 'unresolved';
  const failed = item.state === 'failed';
  const when = failed ? I18n.t('Not sent') : unresolved ? I18n.t('May have been sent')
    : late ? I18n.t('Sending…')
    : fmtDate(item.sendAt, { long: true });
  const a = scheduledAccount(item);
  // The account dot says which account the message will go out through — it
  // is not a read/unread toggle (an unsent message has no read state).
  li.innerHTML = specialRowHtml({
    lead: avatarLead(item.to || item.cc || item.bcc || '', item.to || item.cc || item.bcc || ''),
    title: esc(item.to || !(item.cc || item.bcc) ? I18n.t('To') + ': ' + (item.to || '—') : (item.cc ? 'Cc: ' + item.cc : 'Bcc: ' + item.bcc)),
    time: esc(when), timeTitle: when, timeClass: 'm-when' + (failed || late || unresolved ? ' late' : ''),
    sub: esc(shownSubject(item.subject)),
    marks: item.attachmentCount ? `<span class="mr-clip" title="${escAttr(I18n.t('Has attachment'))}">${iconHtml('attachment')}</span>` : '',
    snip: failed ? `<span class="sched-error">${esc(I18n.t(item.lastError || ''))}</span>` : '',
    tag: a ? acctTagHtml(a).replace('title="', `title="${escAttr(I18n.t('Sends from'))}: `) : '',
  });
  if (item.lastError && !failed) li.title = `${I18n.t('attempt')} ${item.attempts}: ${item.lastError}`;
  // Same gesture split as a real message row (buildRow): open it on a plain
  // click, actions on right-click / long-press.
  li.addEventListener('click', () => openScheduledPreview(item));
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); openScheduled(item, e.clientX, e.clientY); });
  bindLongPress(li, (x, y) => openScheduled(item, x, y));
  return li;
}

/**
 * Reads a queued message in the reading pane before it goes out.
 *
 * Always in this window, whatever readingPane is set to: the 'window' mode
 * addresses a message by folder + UID through message.html, and a message that
 * has not been sent has neither.
 */
async function openScheduledPreview(item) {
  navPush(); // hardware back closes the preview instead of exiting
  state.openKey = item.id;
  SinglePane.enter();
  ViewUrl.sync();
  paintScheduled();
  state.openRowIndex = stepRows().findIndex((x) => x.key === state.openKey);
  const view = $('#message-view');
  $('#empty-state').hidden = true;
  view.hidden = false;
  view.classList.add('mv-placeholder');
  view.innerHTML = `<p style="color:var(--text-dim)">${esc(I18n.t('Loading message…'))}</p>`;
  // The phone's star and ⋯ belong to the message that was here; the queue has
  // its own ⋯ (renderScheduledPreview).
  view.__row = null;
  syncReadingChrome();
  let data;
  try { data = await API.scheduledItem(item.id); }
  catch (e) {
    view.innerHTML = `<p class="mv-error">${iconHtml('alert')}<span>${esc('Error: ' + e.message)}</span></p>`;
    return;
  }
  // The runner may have sent it, or another tab cancelled it, between the click
  // and the response landing — don't paint over whatever is open now.
  if (state.openKey !== item.id) return;
  view.classList.remove('mv-placeholder');
  renderScheduledPreview(view, data, item);
}

/** Deliberately not renderMessage(): there is no star, no read/unread, no
 *  reply, no move and no headers to show — none of that exists until the
 *  message is on a server. What it shares is the .mv-* chrome and the sandboxed
 *  MessageFrame, wrapped in the same .mv-card that lets a theme change
 *  rebuild the iframe in place (see refreshOpenMessageTheme). */
function renderScheduledPreview(view, data, item) {
  const fontFamily = migrateFontValue(state.settings.messageFont);
  const fontSize = state.settings.messageFontSize || 15;
  const fontOverride = !!state.settings.messageFontOverride;
  const a = scheduledAccount(item);
  // As the server will send it: a catch-all identity can carry another address
  // and name for this one message.
  const own = (state.identities || []).find((i) => i.id === data.identityId);
  const ident = own && FromAddress.allows(own, state.accounts)
    ? { ...own, name: data.fromName || own.name, email: data.fromAddress || own.email } : own;
  const late = data.sendAt < Date.now() - 60e3;
  const unresolved = data.state === 'unresolved';
  const failed = data.state === 'failed';
  const prio = data.priority && data.priority !== 'normal'
    ? `<span class="mv-prio${data.priority === 'high' ? ' mv-priority-high' : ''}" title="${escAttr(I18n.t('Priority'))}">${iconHtml(data.priority === 'high' ? 'alert' : 'chevron-down')}${esc(I18n.t(data.priority === 'high' ? 'High priority' : 'Low priority'))}</span>` : '';
  const fromLine = ident?.name && ident?.email
    ? `${esc(ident.name)} <span class="mv-from-addr">&lt;${esc(ident.email)}&gt;</span>`
    : esc(ident?.email || a?.label || '');
  const avName = ident?.name || a?.label || '';
  const avAddr = ident?.email || '';
  const toLine = esc(I18n.t('To') + ': ' + (data.to || '—')) +
    (data.cc ? ' · Cc: ' + esc(data.cc) : '') +
    (data.bcc ? ' · Bcc: ' + esc(data.bcc) : '');
  const due = unresolved ? I18n.t('May have been sent')
    : late ? I18n.t('Sending…')
    : `${I18n.t('Will send')} ${fmtDate(data.sendAt, { long: true })}`;
  let banner = `<div class="mv-banner">${iconHtml('send', 'mv-banner-icon')}<span>${esc(due)}${a ? ' — ' + esc(a.label) : ''}</span></div>`;
  if (failed) {
    banner = `<div class="mv-banner mv-banner-danger sched-failed">${iconHtml('alert', 'mv-banner-icon')}<span><b>${esc(I18n.t('Not sent'))}</b> ${esc(I18n.t(data.lastError || ''))}</span>
      <span class="mv-banner-acts"><button type="button" class="btn-sm" id="sched-edit">${esc(I18n.t('Edit and send'))}</button></span></div>`;
  } else if (data.lastError) {
    banner += `<div class="mv-banner mv-banner-danger">${iconHtml('alert', 'mv-banner-icon')}<span>${esc(`${I18n.t('attempt')} ${data.attempts}: ${data.lastError}`)}</span></div>`;
  }

  // Wrapped in the same .mv-card the real message renderer produces, so a
  // theme change rebuilds this frame too (see refreshOpenMessageTheme).
  // Same chrome as a real message (mountReadingChrome) minus everything that
  // needs a message on a server: the toolbar holds only the queue's ⋯.
  view.__row = null;
  const nav = readingNavHtml();
  view.innerHTML = `
    <div class="mv-toolbar mv-toolbar-queue mv-chrome" role="toolbar" aria-label="${escAttr(I18n.t('Message actions'))}">
      ${nav.back}<span class="mv-tb-gap"></span>${nav.steps}
      <button type="button" class="mv-tb-btn" id="mv-more" title="${escAttr(I18n.t('More actions'))}" aria-label="${escAttr(I18n.t('More actions'))}" aria-haspopup="menu">${iconHtml('more')}</button>
    </div>
    <h1 class="mv-title mv-chrome" data-no-i18n>${esc(shownSubject(data.subject))}</h1>
    <article class="mv-card">
    <div class="mv-header-card">
      <div class="mv-sender">
        <span class="mv-avatar" style="--av:${escAttr(avatarColor(avAddr || avName))}" aria-hidden="true">${esc(avatarInitials(avName, avAddr))}</span>
        <div class="mv-sender-main">
          <div class="mv-from-line"><span class="mv-from-name" data-no-i18n>${fromLine}</span>${prio}</div>
          <div class="mv-to-line" data-no-i18n>${toLine}</div>
        </div>
      </div>
      ${banner}
    </div>
    <div class="mv-body mv-body-slot"></div>
    ${data.attachments.length ? `<div class="mv-attachments">${data.attachments.map((f) =>
      // Static tiles: the bytes are in the queue file, not behind a URL, so
      // there is nothing to link to.
      attachmentTileHtml(f, null)).join('')}</div>` : ''}
    </article>`;

  const card = $('.mv-card', view);
  card.__frameOpts = { html: data.html || undefined, imageHosts: true, text: data.text, fontFamily, fontSize, fontOverride, fonts: state.customFonts, expandQuote: true };
  $('.mv-body-slot', view).appendChild(MessageFrame.create({ ...card.__frameOpts, ...themeColorsForFrame() }));
  $('.mv-toolbar', view).addEventListener('click', (e) => {
    const b = e.target.closest('.mv-tb-nav[data-act]');
    if (b) readingAct(b.dataset.act, b);
  });
  syncReadingNav();
  $('#sched-edit', view)?.addEventListener('click', () => cancelScheduled(item, false));
  $('#mv-more', view).addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    openScheduled(item, r.right - 180, r.bottom + 4);
  });
}

/**
 * The actions on a queued message — right-click, long-press, or the ⋯ button in
 * the preview. A plain click reads it instead (openScheduledPreview), matching
 * every other list in the app.
 */
async function openScheduled(item, x, y) {
  const unresolved = item.state === 'unresolved';
  const failed = item.state === 'failed';
  const items = [];
  items.push({ icon: 'eye', label: 'Open', onClick: () => openScheduledPreview(item) });
  // Moving the time never reopens the composer: re-sending a body through it to
  // change one timestamp risks the message coming back subtly different from
  // the one that was approved. A page of this menu, headed by the time it is
  // set for — the same presets and date dialog Compose.pickSendTime offers.
  if (failed) items.push({ icon: 'send', label: 'Try again now', onClick: () => rescheduleScheduledTo(item, Date.now()) });
  if (!unresolved) {
    items.push({ icon: 'snooze', label: 'Reschedule…', submenu: () => Compose.sendTimePage(failed ? {} : { current: item.sendAt }, (at) => { if (at) rescheduleScheduledTo(item, at); }) });
  }
  items.push({ icon: 'compose', label: failed ? 'Edit and send' : 'Cancel and edit', onClick: () => cancelScheduled(item, unresolved) });
  if (failed || unresolved) items.push({ icon: 'trash', label: 'Delete', danger: true, onClick: () => deleteScheduled(item) });
  if (item.lastError || unresolved) items.push({ divider: true });
  if (item.lastError) {
    // The server's own error text, not ours: escaped, never looked up.
    items.push({ icon: 'warning', label: failed ? I18n.t(item.lastError) : `${I18n.t('attempt')} ${item.attempts}: ${item.lastError}`, plain: true, disabled: true });
  }
  if (unresolved) {
    items.push({ icon: 'warning', label: 'May have been sent', disabled: true });
  }
  openCtxMenu(items, x, y, {
    title: shownSubject(item.subject),
    subtitle: failed ? I18n.t('Not sent') : `${I18n.t('Will send')} ${fmtDate(item.sendAt, { long: true })}`,
  });
}

/** Only for one that is not going to be sent on its own any more; a waiting one
 *  is taken back into the composer, where discarding it is a second step. */
async function deleteScheduled(item) {
  if (!await Dialog.confirm(I18n.t('This message was not sent. Deleting it cannot be undone.'),
    { title: shownSubject(item.subject), okLabel: I18n.t('Delete'), danger: true })) return;
  try { await API.cancelScheduled(item.id); }
  catch (e) { return toast('Could not delete: ' + e.message, 5000); }
  if (state.openKey === item.id) closeMessage();
  refreshScheduled();
}

/** The new time, picked on the Reschedule page of openScheduled's menu. That
 *  page is seeded with the time already set: it heads the page and the date
 *  picker opens on it, so "reschedule" starts from what this message is
 *  actually set to rather than from a generic suggestion. */
async function rescheduleScheduledTo(item, at) {
  try { await API.rescheduleScheduled(item.id, at); }
  catch (e) { return toast('Could not reschedule: ' + e.message, 5000); }
  await refreshScheduled();
  // The preview's banner quotes the old time — repaint it from the refreshed
  // record rather than leaving it contradicting the row right next to it.
  if (state.openKey === item.id) {
    const updated = state.scheduled.find((s) => s.id === item.id);
    if (updated) openScheduledPreview(updated); else closeMessage();
  }
  toast(`${I18n.t('Will send')} ${fmtDate(at, { long: true })}`, 4000);
}

/** Takes it back out of the queue and hands it to the composer. Also the
 *  "send it again" path for an interrupted message — one mechanism, so a
 *  cancelled message is never dropped on the floor. */
async function cancelScheduled(item, unresolved) {
  if (unresolved && !await Dialog.confirm(
    I18n.t('Hmelj restarted while this message was being sent, so there is no way to tell whether it went out. Check your Sent folder before sending it again.'),
    { title: I18n.t('May have been sent'), okLabel: I18n.t('Cancel and edit') })) return;
  let payload;
  try { ({ payload } = await API.cancelScheduled(item.id)); }
  catch (e) { return toast('Could not cancel: ' + e.message, 5000); }
  if (state.openKey === item.id) closeMessage(); // it isn't there to preview any more
  refreshScheduled();
  Compose.reopen(payload);
  toast(I18n.t('Taken out of the queue — send or reschedule it from here'), 5000);
}

/* ---------- message list ---------- */

/** The identity of what the list is currently showing. Anything in here changing
 * means the user navigated somewhere new; everything else that calls
 * loadMessages() (the refresh button, a filter run, a folder resync) is a
 * repaint of the SAME view. */
function messageViewKey() {
  return [state.currentAccount, state.currentFolder, state.query, state.unreadOnly ? 1 : 0, state.starredOnly ? 1 : 0, state.attachOnly ? 1 : 0, showsUnarchived() ? 1 : 0, showsSubfolders() ? 1 : 0, sortKey()]
    .join(String.fromCharCode(0)); // NUL — a folder path can contain any printable separator
}
let lastMessageViewKey = null;

/* "With subfolders": the list of a folder also shows what lies in the folders below
 * it. For an Archive sorted into folders, say. Each folder keeps its own answer, on
 * this device; it is off until somebody turns it on. */
const SUBFOLDERS_KEY = 'hmelj-with-subfolders';
let subfoldersOn = null;
function subfoldersSet() {
  if (!subfoldersOn) {
    try { subfoldersOn = new Set(JSON.parse(localStorage.getItem(SUBFOLDERS_KEY)) || []); } catch { subfoldersOn = new Set(); }
  }
  return subfoldersOn;
}
const subfoldersId = () => `${state.currentAccount}/${state.currentFolder}`;
/** The folders the list would then show, the one on screen first. */
const foldersBelow = () => SearchSyntax.withSubfolders(state.currentFolder, state.folders || [], acct());

/** Could the list on screen show subfolders? Only one folder of one account, and not
 *  while a search looks through the whole mailbox anyway. */
function subfoldersPossible() {
  return state.currentAccount !== 'all' && !!state.currentFolder && !state.currentFolder.startsWith('__')
    && (!state.query || state.searchScope === 'here');
}
/** Does it? Never asks the folder tree, which may only arrive after the list. */
const showsSubfolders = () => subfoldersPossible() && subfoldersSet().has(subfoldersId());

function paintSubfoldersChip() {
  const btn = $('#btn-subfolders');
  if (!btn) return;
  const on = showsSubfolders();
  btn.hidden = !on && !(subfoldersPossible() && foldersBelow().length > 1);
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
}

function toggleSubfolders() {
  const set = subfoldersSet();
  const id = subfoldersId();
  if (!set.delete(id)) set.add(id);
  try { localStorage.setItem(SUBFOLDERS_KEY, JSON.stringify([...set])); } catch { /* full or blocked: for this visit then */ }
  paintSubfoldersChip();
  loadMessages();
}

/* ---------- Gmail's All Mail ----------
 * Gmail has labels instead of folders, and All Mail lists every message whatever its
 * labels are: archiving takes nothing out of it. So each row there says where in the
 * Archive it is (`archivedIn`, server/index.js#withArchivePlaces), and a filter shows
 * what is not in there yet. */

/** That folder of an account, or undefined. Never asks the folder tree. */
const allMailOf = (accountId) => (foldersOf(accountId) || []).find((f) => f.specialUse === '\\All');

/** Does a message moved from `folder` to `target` (without: the Archive) stay in it? */
function staysInAllMail(folder, accountId, target = null) {
  if (allMailOf(accountId || state.currentAccount)?.path !== folder) return false;
  const use = target && foldersOf(accountId || state.currentAccount).find((f) => f.path === target)?.specialUse;
  return use !== '\\Trash' && use !== '\\Junk';
}
/** The same for the row on screen: not where the list shows only what is not archived. */
const staysOnScreen = (folder, accountId, target) => !showsUnarchived() && staysInAllMail(folder, accountId, target);

function unarchivedPossible() {
  if (state.currentAccount === 'all' || state.query || !acct()?.hasArchive) return false;
  const all = allMailOf(state.currentAccount);
  return !!all?.archiveKnown && all.path === state.currentFolder;
}
const showsUnarchived = () => !!state.unarchivedOnly && unarchivedPossible();

/** What the server is asked for: the typed search plus the "With attachment"
 *  chip, which is the search operator has:attachment rather than a filter of
 *  its own — the server already answers it, in the cache and live. Kept out
 *  of state.query so the search box keeps showing only what was typed. */
function listQuery() {
  // In front: behind a quote still open in what was typed, it would be part of the phrase.
  return [state.attachOnly ? 'has:attachment' : '', state.query].filter(Boolean).join(' ');
}

/**
 * Which mailboxes the view currently on screen covers, as {account, folder}
 * pairs — what Offline.buildList needs to answer a listing from saved headers.
 *
 * Only this file can work it out: "All inboxes" means one folder per account,
 * and which folder that is (INBOX, or each account's own Sent) is a property of
 * the accounts, not of the cache.
 */
function offlineScopes() {
  if (state.currentAccount !== 'all') {
    const paths = showsSubfolders() ? foldersBelow() : [state.currentFolder];
    return paths.map((folder) => ({ account: state.currentAccount, folder }));
  }
  const sent = state.currentFolder === '__SENT__';
  return activeAccounts()
    .map((a) => ({ account: a.id, folder: sent ? a.sentFolder : 'INBOX' }))
    .filter((s) => s.folder);
}

/** The list container is reused across loads, so its scroll position survives a
 * change of folder. Navigating starts at the top; a plain refresh of the same view
 * deliberately does NOT move, so nothing yanks the list out from under someone
 * reading it. SinglePane's position goes with it — it's the one closeMessage()
 * restores, and it belongs to the list that just went away. */
function scrollListToTopOnNavigation() {
  const key = messageViewKey();
  if (key === lastMessageViewKey) return;
  lastMessageViewKey = key;
  SinglePane.resetScroll();
  const ul = $('#msg-list');
  if (ul) ul.scrollTop = 0;
}

/** A subject for the screen. The server's mail clients put the English
 *  "(no subject)" where a message has none (imapClient.js#toEnvelope and its
 *  siblings), so that text stands for "none" here as much as an empty one. */
function shownSubject(subject) {
  return !subject || subject === '(no subject)' ? I18n.t('(no subject)') : subject;
}

function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }

// Bumped on every loadMessages() call, captured locally as `seq` — a slow call (a
// live IMAP search across every account can take many seconds, see API.unified's own
// timing) whose response lands AFTER a newer call has already started is stale by the
// time it resolves and must never overwrite what that newer call already painted, or
// display briefly "corrects itself" backwards to older results a moment later.
let loadMessagesSeq = 0;
// The search under way. Asking for anything else calls it off, so the mail server is
// not kept busy with a question nobody is waiting for.
let runningSearch = null;
let searchedView = null; // what the rows of the last search answered

/** A part of the list on screen out of what this device has saved, or null. */
const localList = (page, pageSize) => (showsUnarchived() ? null : Offline.buildList({
  scopes: offlineScopes(), page, pageSize,
  q: listQuery(), unread: state.unreadOnly, flagged: state.starredOnly, sort: listSort(), outgoing: listIsOutgoing(),
  everywhere: ['account', 'mailbox'].includes(searchScopeParam()) && state.currentFolder !== '__SENT__',
}));

/**
 * The copy of a list this device has, on screen while the server is still answering.
 *
 * The server is asked at the same time and has the last word (loadMessages takes
 * its answer in where it differs). It gets a moment's head start, so that a quick
 * one does not make the list jump. Not for Drafts: a draft is saved over and
 * over, and its row from before names a copy that no longer exists.
 */
const SAVED_LIST_AFTER_MS = 80;
/** This view has never been asked for on this device: out of the messages saved here,
 *  then. An empty one only where all of the account is saved, or it would say "nothing
 *  here" about a folder nobody has looked into yet. */
async function savedRows(want) {
  const list = await localList(1, want);
  if (!list || (!list.messages.length && !await Offline.allSaved(offlineScopes().map((s) => s.account)))) return null;
  const ctx = { account: state.currentAccount === 'all' ? '' : state.currentAccount, folder: state.currentFolder, unread: state.unreadOnly, flagged: state.starredOnly };
  return OwnWrites.apply(list, ctx, 0);
}
let listAnswered = 0; // the loadMessagesSeq the server has answered
async function paintSavedList(seq, view, want) {
  if (acct()?.draftsFolder === state.currentFolder) return;
  const [data] = await Promise.all([
    ListMore.head(listRequest({ saved: true }), want).catch(() => null).then((saved) => saved || savedRows(want)).catch(() => null),
    new Promise((resolve) => setTimeout(resolve, SAVED_LIST_AFTER_MS)),
  ]);
  // An empty list is an answer too, unless only what was done here has emptied it.
  if (!data?.messages || (!data.messages.length && data.total) || seq !== loadMessagesSeq || seq === listAnswered || view !== listView()) return;
  state.messages = keepOpenRow(data.messages, view);
  messagesView = view;
  ListMore.loaded(want);
  state.total = data.total;
  state.returnedTotal = data.returnedTotal || 0;
  state.listPending = 0;
  state.listCut = listCutOf(data);
  state.listLocal = false;
  state.searchScopeUsed = data.scope || null;
  state.covered = data.covered || null;
  state.searchGaps = {};
  savedListShown = { seq, mutations: mutationsSeen, rev: ListMore.rev() };
  updateRefreshSpin();
  renderList();
  scrollListToTopOnNavigation();
  savedListPainted?.();
}
/** The messages of a list the server has just sent go onto this device at once: one
 *  of them is what is opened next. Not a draft, which is never read from the copy. */
function saveShownMail(data) {
  if (!data?.messages || data._local || data._cachedAt) return;
  Offline.saveShown(data.messages.map((m) => ({ ...msgCtx(m), msg: m }))
    .filter((r) => r.accountId && r.folder !== acctById(r.accountId)?.draftsFolder));
}

/** Set while the app starts: a saved list is on screen. */
let savedListPainted = null;

async function loadMessages() {
  runningSearch?.abort();
  runningSearch = null;
  state.searching = null;
  if (!unarchivedPossible()) state.unarchivedOnly = false; // another folder, or a search
  paintFilterButtons();
  paintSubfoldersChip(); // a search over the whole mailbox puts it away
  ViewUrl.sync(); // a filter or a search: they all end up here
  // The calendar owns the whole content area and fetches its own data. Checked
  // before the no-mailbox guard below, deliberately: a calendar does not need a
  // mail account, and returning early there would leave the grid blank for
  // somebody who has only ever added a CalDAV server.
  if (inCalendar()) return;
  // And if we are NOT in it but it is still on screen, something reached the
  // mail list without going through openFolder. Painting a list into a pane
  // `body.calendar-mode` is hiding produces a window that looks frozen, so the
  // last word on which view is showing belongs here, next to the code that
  // fills it.
  if (Calendar.isOpen()) Calendar.close();
  // A search or a filter while a message fills the area: its results are the
  // answer, so the message makes room for them.
  SinglePane.leaveIfListChanged();
  // No mailbox: there is nothing to list, and asking would only produce
  // "No mail account selected" from the server. The empty state stays put.
  if (hasNoAccounts()) { renderNoAccountState(); return; }
  const seq = ++loadMessagesSeq;
  savedListShown = null;
  updateRefreshSpin();
  const view = listView();
  const ul = $('#msg-list');
  const searchView = state.query ? `${view}\u0000${state.searchScope}` : null;
  // The list that is on screen, once more (the refresh button, a filter run): as far
  // as it was loaded, and without taking it away meanwhile.
  const again = view === messagesView && searchView === searchedView && messageViewKey() === lastMessageViewKey && !!$('li[data-key]', ul);
  const want = again ? Math.min(ListMore.wanted(), searchView ? 500 : Infinity) : ListMore.size();
  if (searchView) {
    runningSearch = new AbortController();
    state.searching = { done: 0, of: 0 };
    // Another question: whatever repaints the list meanwhile must not bring back the
    // rows from before, they would pass for results.
    if (searchView !== searchedView) { state.messages = []; state.total = 0; state.returnedTotal = 0; state.covered = null; }
  }
  searchedView = searchView;
  const live = searchView ? { signal: runningSearch.signal, onPartial: (part) => { if (seq === loadMessagesSeq) { clearTimeout(loadingTimer); paintPartial(part, view); } } } : undefined;
  // Don't clear+repaint "Loading…" immediately — instantly wiping the previous
  // folder's rows on every switch produced a jarring white blink even for
  // responses that came back in well under a second. Only show it once the
  // request has actually been in flight for a bit, and only if nothing newer
  // has superseded this call by then.
  const loadingTimer = setTimeout(() => {
    if (seq === loadMessagesSeq && !savedListShown && (searchView || !again)) ul.innerHTML = state.searching ? searchingHtml() : listLoadingHtml();
  }, 150);
  // The views below paint themselves and return, so they get here what the mail
  // list gets further down: a new view starts at its top.
  if ([SCHEDULED_FOLDER, TODAY_FOLDER, ATTACH_FOLDER, OUTBOX_FOLDER].includes(state.currentFolder)) scrollListToTopOnNavigation();
  if (state.currentFolder === SCHEDULED_FOLDER) {
    clearTimeout(loadingTimer);
    return renderScheduled();
  }
  // The search box and the refresh button all land here.
  if (state.currentFolder === TODAY_FOLDER || state.currentFolder === ATTACH_FOLDER) {
    clearTimeout(loadingTimer);
    applyScheduledChrome(true);
    return state.currentFolder === TODAY_FOLDER ? paintToday() : paintAttachments();
  }
  // Same shape as Scheduled above: a local queue, not a mailbox, and every one
  // of its rows is already in memory — there is nothing to fetch.
  if (state.currentFolder === OUTBOX_FOLDER) {
    clearTimeout(loadingTimer);
    return renderOutbox();
  }
  applyScheduledChrome(false); // leaving the queue view — restore the real toolbar
  if (!searchView && !again) paintSavedList(seq, view, want);
  let data;
  try {
    data = await ListMore.head(listRequest(live), want);
  } catch (e) {
    // api.js has already tried the offline cache for this exact request; an
    // `.offline` error here means it had never seen this particular view —
    // another folder, or a search typed with no connection. Rather than an
    // error where a list should be, build one out of the message headers this
    // device HAS saved, and label it (renderList's local-results note) so it is
    // never mistaken for the server's answer.
    if (e?.offline) {
      const local = await localList(1, want);
      if (local && seq === loadMessagesSeq) { clearTimeout(loadingTimer); data = local; }
    }
    if (!data) {
      clearTimeout(loadingTimer);
      if (seq !== loadMessagesSeq) return; // superseded — a newer call already owns the view
      listAnswered = seq;
      if (savedListShown) { // the copy is still worth having
        savedListShown = null;
        updateRefreshSpin();
        toast(I18n.t('Could not refresh the list') + ': ' + e.message);
        return;
      }
      const found = !!state.searching && state.messages.length > 0;
      state.searching = null;
      if (found) { // what came in before it broke off is still worth having
        state.searchGaps = { cutOff: e.message };
        const top = ul.scrollTop;
        renderList();
        ul.scrollTop = top;
        return;
      }
      ul.innerHTML = listErrorHtml(e.message);
      return;
    }
  }
  clearTimeout(loadingTimer);
  if (seq !== loadMessagesSeq) return; // superseded while this fetch was in flight — discard, don't paint stale data over newer
  listAnswered = seq;
  saveShownMail(data);
  if (savedListShown) {
    const shown = savedListShown;
    savedListShown = null;
    updateRefreshSpin();
    state.listLocal = !!data._local;
    // As in reconcileMessages: not over something done, or loaded, in the meantime.
    if (pendingMutations || shown.mutations !== mutationsSeen || shown.rev !== ListMore.rev()) scheduleReconcile(1);
    else takeInFresh(data, want, { overCopy: true });
    syncDraftMarks();
    runFiltersAfterLoad();
    return;
  }
  const painted = again || (!!state.searching && state.messages.length > 0);
  state.searching = null;
  state.messages = keepOpenRow(data.messages, view);
  messagesView = view;
  ListMore.loaded(want);
  state.total = data.total;
  state.returnedTotal = data.returnedTotal || 0;
  state.listPending = data.pending || 0;
  state.listCut = listCutOf(data);
  state.listLocal = !!data._local;
  state.searchScopeUsed = data.scope || null;
  state.covered = data.covered || null;
  // What the search could not cover — see searchGaps and searchFolders in
  // server/index.js. Empty on every ordinary search.
  state.searchGaps = {
    filenames: data.notSearched, sizes: data.notSearchedSize, folders: data.unknownFolders, incomplete: data.incomplete,
    notAnswered: data.notAnswered, indexing: data.indexing,
  };
  // Before the first paint, so a row's ✎ is there from the start rather than
  // appearing a moment later — it is one small request against a table with one
  // entry per open draft.
  await refreshDraftState();
  if (seq !== loadMessagesSeq) return;
  const top = ul.scrollTop;
  renderList();
  if (painted) ul.scrollTop = top; // someone is reading the results already
  scrollListToTopOnNavigation();
  runFiltersAfterLoad();
}

function runFiltersAfterLoad() {
  if (state.settings.runFiltersOnLoad && state.currentAccount !== 'all' && state.currentFolder === 'INBOX') {
    API.runFilters('INBOX').then((r) => { if (r.matched) { toast(`Filters applied to ${r.matched} message(s)`); loadMessages(); loadFolders(); } }).catch(() => {});
  }
}


/** The line that says how far a running search has got. */
function searchingText() {
  const { done, of } = state.searching || {};
  return of > 1 ? I18n.t('Searching… {done} of {of} folders').replace('{done}', done).replace('{of}', of) : I18n.t('Searching…');
}
const searchingHtml = () => listLoadingHtml(searchingText());

/** What a search has found so far. In place, so that rows can be opened and scrolled
 *  while more of them come in. */
function paintPartial(part, view) {
  const ul = $('#msg-list');
  const first = !state.messages.length;
  const same = !first && messagesSignature(part.messages) === messagesSignature(state.messages);
  state.searching = part.progress || { done: 0, of: 0 };
  state.messages = keepOpenRow(part.messages, view);
  messagesView = view;
  state.total = part.total;
  state.returnedTotal = 0;
  state.listPending = 0;
  state.listLocal = false;
  if (!state.messages.length) ul.innerHTML = searchingHtml();
  else if (first || !$('.search-progress', ul)) { renderList(); scrollListToTopOnNavigation(); }
  else {
    $('.search-progress > span:last-child', ul).textContent = searchingText();
    if (!same) patchList();
  }
}

/* ---------- background sync status ----------
 * The server polls IMAP on its own now (server/sync.js); this just asks it
 * "did anything change since I last checked" every ~15s and, if so, quietly
 * reloads whichever folder/unified view is currently open — so new mail
 * shows up without the user having to hit refresh. Short-poll rather than a
 * persistent connection: simplest to reason about behind a reverse proxy,
 * and trivially recovers from a laptop sleeping or a phone switching networks.
 */
const syncStatus = {}; // accountId -> {lastSyncedAt, syncing, lastError}

// #btn-refresh's spinning state has two independent sources — a manual click and
// the background poll noticing a sync in progress — either of which should keep it
// spinning; used to be a manual .spinning toggle plus a wholly separate #sync-badge
// icon for the background case, which visually implied two different things were
// happening. Tracked as two booleans + one setter so the click handler's own
// try/finally and pollSyncStatus() can't stomp on each other's state.
let manualRefreshInFlight = false;
let backgroundSyncActive = false;
let savedListShown = null; // the list on screen is this device's copy, see paintSavedList
function updateRefreshSpin() {
  const btn = $('#btn-refresh');
  if (btn) btn.classList.toggle('spinning', manualRefreshInFlight || backgroundSyncActive || !!savedListShown);
}

function watchedAccountIds() {
  return state.currentAccount === 'all' ? state.accounts.map((a) => a.id) : [state.currentAccount];
}

/* ---------- reconcile scheduling ----------
 *
 * A reconcile is a READ of server state, and the server cannot possibly know
 * about a write of ours that hasn't finished yet. Marking six messages
 * read/unread in a couple of seconds made that visible: every one of those
 * POSTs broadcasts an SSE event back to this very tab (server/events.js
 * doesn't exclude the originator), each event ran a reconcile, and any
 * reconcile that landed while a SLOW write was still in flight — Gmail
 * routinely takes 1.5-2s for a single STORE — painted that message's
 * pre-change state back over the optimistically-flipped row. When the slow
 * write finally landed, its own event flipped the row forward again. Rows
 * visibly ping-ponged.
 *
 * Three things fix it, and all three are needed:
 *   - pendingMutations: never READ while one of our own WRITES is in flight;
 *     remember that a reconcile is owed and run it once they've all settled.
 *   - the seq guards inside each reconcile below: parallel fetches can resolve
 *     out of order (four /api/unified/inbox calls were in flight inside 80ms),
 *     and the LAST response to arrive is not necessarily the freshest ask.
 *   - the debounce + `wants` bitmask: a burst of clicks, and the duplicate
 *     request each click used to make (the SSE handler and quickToggleRead
 *     both asked for the same folder refresh), collapse into one pass. */
let pendingMutations = 0;
let mutationsSeen = 0; // how many there ever were: has one started since …?
let reconcileWants = 0; // bitmask: 1 = message list, 2 = folders/badges
let reconcileTimer = null;
const RECONCILE_DEBOUNCE_MS = 150;
const MUTATION_MAX_MS = 30000;

/** Wraps one in-flight mutation (anything that changes server-side mail state)
 * so the reconciles above can stay out of its way. Transparent: the caller
 * gets the same resolution/rejection it would have without this. */
function trackMutation(p) {
  pendingMutations++;
  mutationsSeen++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--pendingMutations) return;      // others still running — the last one out flushes
    if (reconcileWants) armReconcile();  // something asked while we were busy; now it can be answered
  };
  // Safety valve. api.js sets no request timeout at all, so a fetch that never
  // settles (a proxy holding the socket open, a phone suspended mid-request)
  // would otherwise leave pendingMutations above zero forever and freeze every
  // future refresh — a far worse failure than the flicker this whole mechanism
  // exists to prevent. Well past any real IMAP write; the slowest measured here
  // was ~2s.
  const bail = setTimeout(release, MUTATION_MAX_MS);
  return Promise.resolve(p).finally(() => { clearTimeout(bail); release(); });
}

function armReconcile() {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    const want = reconcileWants;
    reconcileWants = 0;
    if (want & 1) reconcileMessages();
    if (want & 2) reconcileFolders();
  }, RECONCILE_DEBOUNCE_MS);
}

/** "Something changed, refresh the view" — the coalescing entry point every
 * event-driven caller should use instead of calling the two reconcilers
 * directly. `what` is the same bitmask as reconcileWants. */
function scheduleReconcile(what = 3) {
  reconcileWants |= what;
  if (pendingMutations) return; // trackMutation flushes once the last write settles
  armReconcile();
}

/** Silent counterpart to loadMessages(): fetches fresh data for the
 * currently-open view, but skips the DOM entirely if nothing actually
 * changed, and patches in place (patchList) rather than wiping/rebuilding
 * when something did — avoids the visible "blink" on every background poll.
 *
 * Bails rather than painting whenever it can't prove its data is still the
 * freshest thing available — see the reconcile-scheduling comment above. */
let reconcileMessagesSeq = 0;

/** `is:starred` is answered by a LIVE sweep of every folder in scope
 * (server/index.js's starredLive), not from the cache — seconds of work whose cost
 * scales with how many folders the account has. Repeating it on every background
 * event would mean re-sweeping the whole mailbox each time a star is toggled in the
 * results. Kept in sync by hand with searchQuery.js#STARRED_TERM_RE — the client only
 * needs to recognize the term, never to parse it. */
function queryIsLiveSweep(q) { return /(^|\s)is:(starred|flagged)(?=\s|$)/i.test(q || '') || queryNamesFolders(q); }

/** `in:` looks at folders of its own choosing, some of which (Archive, Spam, Trash)
 * only the server holds — the same two reasons not to repeat it in the background. */
function queryNamesFolders(q) { return SearchSyntax.splitFolderTerms(q).terms.length > 0; }

async function reconcileMessages() {
  // The Scheduled view isn't a mailbox — it holds no state.messages, so letting
  // a reconcile run here would fetch a folder the server has never heard of and
  // then patch the list down to the empty array it compared against.
  if (state.currentFolder === SCHEDULED_FOLDER) return refreshScheduled();
  // And the Outbox is not on the server at all — nothing there could be
  // reconciled against it.
  if (state.currentFolder === OUTBOX_FOLDER) return renderOutbox();
  // Same reasoning: the calendar is not backed by state.messages, and a
  // reconcile here would fetch a folder the server has never heard of.
  if (inCalendar()) return Calendar.refresh();
  // Nor is Snoozed. Without this the background poll fetched the unified inbox
  // — the view is "all accounts", so that is what it asks for — and patched the
  // result straight over the snoozed list: sit on that screen for a minute and
  // it quietly turned into your inbox.
  if (state.currentFolder === SNOOZED_FOLDER) {
    await refreshSnoozed();
    return paintSnoozed();
  }
  // Today and Attachments repaint themselves, quietly — no "Loading…", and the
  // scroll position kept — so new mail turns up there the way it does in the
  // inbox, without a background poll painting the inbox over them.
  if (state.currentFolder === TODAY_FOLDER) return paintToday({ quiet: true });
  if (state.currentFolder === ATTACH_FOLDER) return paintAttachments({ quiet: true });
  // And for the same reason, Follow up: a background poll here would otherwise
  // fetch the unified inbox and paint it over the list.
  if (state.currentFolder === FOLLOWUP_FOLDER) {
    await refreshFollowUps();
    return paintFollowUps();
  }
  if (state.searching) return; // the answer is on its way
  if (pendingMutations) { reconcileWants |= 1; return; }
  // Silent refreshes sit a live sweep out. Everything explicit — the refresh button,
  // re-running the search, navigating anywhere — still goes through loadMessages().
  // An escalated search ("Search everywhere") is the same case for a second reason:
  // it asks the mail server about every folder, which is nothing to repeat in the
  // background.
  if (queryIsLiveSweep(state.query) || !['folder', 'here'].includes(state.searchScope)) return;
  const seq = ++reconcileMessagesSeq;
  const load = loadMessagesSeq; // a full (re)load owns the view outright; never paint over one
  const want = ListMore.wanted();
  const rev = ListMore.rev();
  let data;
  try {
    data = await ListMore.head(listRequest(), want);
  } catch {
    return; // offline / logged out — next poll retries
  }
  if (seq !== reconcileMessagesSeq || load !== loadMessagesSeq) return; // superseded while in flight
  if (pendingMutations) { reconcileWants |= 1; return; } // a write started while we were fetching — this answer predates it
  saveShownMail(data);
  if (rev !== ListMore.rev()) { scheduleReconcile(1); return; } // more rows came in meanwhile: this answer is too short
  takeInFresh(data, want);
}

/** A fresh answer for the rows on screen: only what differs is touched. `overCopy`:
 *  they are this device's copy (paintSavedList), so every row is looked at — the
 *  signature below leaves out what never changes under a list from the server. */
function takeInFresh(data, want, { overCopy = false } = {}) {
  // Today, Snoozed and the like have been opened since: they paint themselves.
  if (messagesView !== listView()) return;
  ListMore.loaded(want);
  data.messages = keepOpenRow(data.messages, listView()); // the message being read must not vanish — see keepOpenRow
  const wasPending = state.listPending;
  state.listCut = listCutOf(data);
  state.listPending = data.pending || 0;
  state.covered = data.covered || null;
  paintCoverageNote();
  if (!data.messages.length && !!wasPending !== !!state.listPending) { state.messages = []; state.total = data.total; renderList(); return; }
  if (!overCopy && data.total === state.total && (data.returnedTotal || 0) === (state.returnedTotal || 0) && messagesSignature(data.messages) === messagesSignature(state.messages)) { paintListEnd(); return; }
  state.returnedTotal = data.returnedTotal || 0;
  state.messages = sameObjects(data.messages);
  state.total = data.total;
  followOpenThread();
  if (!data._local) { patchList(); return; }
  const ul = $('#msg-list');
  const top = ul.scrollTop;
  renderList(); // with its note that this is only what the device has
  ul.scrollTop = top;
}

/**
 * Keeps an open conversation in step with its row after a background refresh.
 *
 * A conversation row is keyed by its newest message, so a reply arriving gives
 * it a new key: without this the pane stood for a row that was no longer in the
 * list — nothing selected, no "x of N", Archive acting on a stale object — and
 * the reply itself was nowhere to be seen until the conversation was reopened.
 * It joins the stack as a collapsed line, so nothing moves under the reader.
 */
async function followOpenThread() {
  const view = $('#message-view');
  const old = view.hidden ? null : view.__row;
  if (!old?.threadUids || !old.threadId || state.openKey !== rowKey(old)) return;
  const row = state.messages.find((m) => m.threadUids && m.threadId === old.threadId && m.account?.id === old.account?.id);
  if (!row) return;
  const key = rowKey(row);
  if (key === state.openKey && row.threadCount === old.threadCount) return;
  if (stickyOpen?.key === state.openKey) stickyOpen = { ...stickyOpen, key };
  state.openKey = key;
  ViewUrl.sync();
  view.__row = row;
  let members;
  try { members = (await API.thread(row.threadId, listedFolderFor(row), accountOf(row))).messages; } catch { return; }
  if (state.openKey !== key || view.hidden) return; // something else was opened while we fetched
  correctThreadCount(row, members.length);
  const cards = $$('.mv-card', view);
  for (const entry of members) {
    if (row.account) entry.account = row.account;
    const k = rowKey(entry);
    if (cards.some((c) => c.__listEntry && rowKey(c.__listEntry) === k)) continue;
    const later = cards.find((c) => c.__listEntry && new Date(c.__listEntry.date) > new Date(entry.date));
    view.insertBefore(buildThreadStub(entry), later || $('.mv-replybar', view));
  }
}

/** The server's answer for a conversation opened from the saved copy: what is no
 *  longer in it goes, what was read elsewhere is read. New messages come the way
 *  they always do, with the list (followOpenThread). */
function correctThreadCards(view, m, members) {
  if (view.hidden || state.openKey !== rowKey(m)) return;
  const now = new Map(members.map((e) => [rowKey(m.account ? { ...e, account: m.account } : e), e]));
  for (const card of $$('.mv-card', view)) {
    const entry = card.__listEntry;
    if (!entry || rowKey(entry) === state.openKey) continue;
    const fresh = now.get(rowKey(entry));
    if (!fresh) { card.remove(); continue; }
    if (!fresh.seen || entry.seen) continue;
    entry.seen = true;
    if (card.classList.contains('mv-stub') && !card.__expanding) card.replaceWith(buildThreadStub(entry));
  }
}

/** Silent counterpart to loadFolders(): patches unread-count badges in place
 * instead of clearing and rebuilding the whole folder tree, unless the
 * folder structure itself changed (rare — falls back to a full rebuild).
 * Same in-flight/superseded rules as reconcileMessages above. */
let reconcileFoldersSeq = 0;
async function reconcileFolders() {
  if (pendingMutations) { reconcileWants |= 2; return; }
  // The Snoozed row is not one of the account's folders, so the loop at the
  // bottom cannot see it — `folders.find()` returns nothing for a pseudo-path
  // and it is skipped. A message waking on the server (which happens on the
  // server's own timer, with nothing here to notice) therefore left the count
  // saying 2 until the page was reloaded.
  //
  // Only asked for when there is something to expire, or when the list is on
  // screen: with nothing snoozed there is nothing that can change, and this
  // runs on every background poll.
  if ((state.snoozed || []).length || state.currentFolder === SNOOZED_FOLDER) {
    const before = (state.snoozed || []).length;
    await refreshSnoozed();
    if (state.currentFolder === SNOOZED_FOLDER && (state.snoozed || []).length !== before) paintSnoozed();
  }
  // A reminder can come due at any moment, server-side, with nothing else
  // changing. Asked on each poll only while one is waiting or due — with none,
  // nothing can come due, and this runs on every background poll.
  if (state.followUps?.waiting || state.followUps?.due?.length || state.currentFolder === FOLLOWUP_FOLDER) {
    const sig = () => `${state.followUps?.due?.length || 0}/${state.followUps?.upcoming?.length || 0}`;
    const before = sig();
    await refreshFollowUps();
    if (state.currentFolder === FOLLOWUP_FOLDER && sig() !== before) paintFollowUps();
  }
  // The other accounts' open trees are numbers too; a short cache age keeps a
  // poll from fetching the same lists twice in a row.
  if (state.currentAccount === 'all') { refreshUnread(); refreshOpenStacks(); return; }
  const forAccount = state.currentAccount;
  const seq = ++reconcileFoldersSeq;
  let folders;
  try { folders = await API.folders(); } catch { return; }
  if (seq !== reconcileFoldersSeq || state.currentAccount !== forAccount) return; // superseded while in flight
  if (pendingMutations) { reconcileWants |= 2; return; }
  const sameShape = folders.length === state.folders.length && folders.every((f, i) => f.path === state.folders[i].path);
  if (!sameShape) return loadFolders();
  state.folders = folders;
  folderCache.set(forAccount, folders);
  folderLoadedAt.set(forAccount, Date.now());
  refreshUnread();
  refreshOpenStacks();
  // Same shape, so this only moves numbers (renderAccounts rebuilds nothing
  // when the shape signature is unchanged).
  renderAccounts();
}

async function pollSyncStatus() {
  let list;
  try {
    list = await API.syncStatus();
  } catch {
    return; // offline / logged out — next tick retries
  }
  const watched = watchedAccountIds();
  let changed = false;
  let anySyncing = false;
  const justSynced = []; // accountIds whose sync cycle just completed — notification check, regardless of what's currently open
  for (const s of list) {
    const prev = syncStatus[s.accountId];
    if (s.syncing) anySyncing = true;
    // Only reload once an account's sync CYCLE has actually finished
    // (s.syncing false), not on every individual folder completion within
    // it — a big first backfill (e.g. a large Gmail account) touches many
    // folders over the better part of a minute, and reloading the
    // interactive view on every single one of those never lets a reload
    // finish before the next one starts.
    const cycleJustFinished = prev && prev.lastSyncedAt && prev.lastSyncedAt !== s.lastSyncedAt && !s.syncing;
    if (watched.includes(s.accountId) && cycleJustFinished) changed = true;
    if (cycleJustFinished) justSynced.push(s.accountId);
    syncStatus[s.accountId] = s;
  }
  backgroundSyncActive = anySyncing;
  updateRefreshSpin();
  if (changed) scheduleReconcile();
  if (justSynced.length) checkNewMailNotifications(justSynced);
}

/* ---------- notifications ----------
 * Two layers, both gated on the same `desktopNotifications` setting +
 * Notification permission:
 *  - Web Push (server/push.js + sw.js's 'push' listener) — real background
 *    delivery, works even with Hmelj fully closed. This is now the primary
 *    path on any device where the browser supports it. Registering for it is
 *    notifications.js; `Notifications.active` says whether it works here.
 *  - This foreground poll-driven notifier — the ONLY thing this app had
 *    before push existed, kept as a fallback for browsers without Push API
 *    support (or where subscribing failed for some other reason). Gated off
 *    below once a device has an active push subscription, so a push-capable
 *    device never gets the same message notified twice. */
const lastUnseenByAccount = {}; // accountId -> unseen count as of the last check
const notifiedUids = new Map(); // accountId -> Set(uid) already popped, so a steady unseen count doesn't re-notify every poll

async function checkNewMailNotifications(accountIds) {
  if (Notifications.active) return; // push already covers this device — avoid double-notifying
  if (!Notifications.wanted) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  // One request covering every account, from the same authoritative source
  // the badges use — this used to fetch each account's whole folder list and
  // re-sum it with the client's own (drifting) copy of the scope rule.
  let counts;
  try { counts = (await API.unread()).accounts; } catch { return; }
  for (const id of accountIds) {
    const a = state.accounts.find((x) => x.id === id);
    if (!a || a.disabled) continue;
    // Notification scheduler (see settings.js's Scheduler tab, server/schedule.js) —
    // best-effort client-side mirror of the authoritative server-side gate in
    // server/sync.js. Only ever checks the account-level schedule against 'INBOX',
    // matching this whole function's own pre-existing INBOX-only scope (it doesn't
    // support per-folder notifications at all — a limitation this feature doesn't
    // widen). Real Web Push delivery is fully covered server-side regardless; this
    // path only ever runs on a device with no active push subscription at all
    // (the check at the top).
    // A temporary Mute on the INBOX silences this fallback too — the server
    // already refuses to push for it (sync.js#notifyNewMail), and a device
    // without push would otherwise be the one place a muted folder still pops
    // up notifications.
    if (ScheduleUtil.folderMutedUntil(a, 'INBOX')) continue;
    const effective = ScheduleUtil.resolveEffectiveSchedule(a, 'INBOX');
    if (effective) {
      const workFreeDateSet = await ScheduleUtil.ensureHolidaysLoaded();
      if (ScheduleUtil.isMutedNow(effective, { workFreeDateSet })) continue;
    }
    const unseen = counts[id];
    if (unseen === undefined) continue;
    const prevUnseen = lastUnseenByAccount[id];
    lastUnseenByAccount[id] = unseen;
    // First observation of this account (prevUnseen undefined) just seeds
    // the baseline — otherwise every account would pop a notification for
    // its entire existing unread backlog the moment notifications get
    // turned on. Only a genuine increase since the last check counts.
    if (prevUnseen === undefined || unseen <= prevUnseen) continue;
    let data;
    try { data = await API.messages('INBOX', { page: 1, unread: true }, id); } catch { continue; }
    const notified = notifiedUids.get(id) || new Set();
    const fresh = data.messages.filter((m) => !notified.has(m.uid)).slice(0, 3);
    for (const m of fresh) { notified.add(m.uid); showMailNotification(a, m); }
    notifiedUids.set(id, notified);
  }
}

async function showMailNotification(account, m) {
  const from = m.from?.name || m.from?.address || '';
  const title = from ? `${from} — ${account.label}` : account.label;
  const body = shownSubject(m.subject);
  const tag = `hmelj-${account.id}-${m.uid}`;
  // Prefer the service worker's own notification: ONLY a persistent
  // notification may carry action buttons, so this is the only way this
  // fallback notifier can offer the same "Mark as read"/"Delete" a real push
  // does — and its clicks land in the very same sw.js#notificationclick
  // handler, so the two are identical to use. Gated on there being an active
  // service worker controlling this page: navigator.serviceWorker.ready never
  // resolves when there is no registration at all (a plain-http LAN origin —
  // no secure context, no service worker, which is exactly where this
  // fallback notifier earns its keep), and awaiting it there would swallow the
  // notification entirely.
  try {
    if (navigator.serviceWorker?.controller) {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(title, {
        body,
        icon: '/icons/icon-192.png',
        tag,
        data: { accountId: account.id, folder: 'INBOX', uid: m.uid },
        actions: [
          { action: 'read', title: I18n.t('Mark as read') },
          { action: 'delete', title: I18n.t('Delete') },
        ],
      });
      return;
    }
  } catch { /* fall through to the plain page notification below */ }
  let n;
  try {
    n = new Notification(title, { body, icon: '/icons/icon-192.png', tag });
  } catch { return; }
  n.addEventListener('click', async () => {
    window.focus();
    if (state.currentAccount !== account.id) await switchAccount(account.id);
    openMessage(m);
    n.close();
  });
}

let syncPollTimer = null;
function startSyncStatusPolling() {
  if (syncPollTimer) return; // already running — offline/online can call this on top of boot's own call
  pollSyncStatus();
  syncPollTimer = setInterval(pollSyncStatus, 15 * 1000);
}
function stopSyncStatusPolling() {
  clearInterval(syncPollTimer);
  syncPollTimer = null;
}

/* ---------- offline/online handling ----------
 * "If offline, do nothing; when back online, refresh and notify": Web Push
 * itself needs no help here — the OS/push service queues a notification
 * and delivers it automatically once THIS device reconnects, regardless of
 * whether this page is even open. What actually needs
 * handling is this page's own foreground polling: a plain setInterval kept
 * firing (and failing) every 15s for no benefit while offline, and without
 * an explicit catch-up, the open view would otherwise sit stale until the
 * background poller's own next scheduled tick (up to config.syncIntervalMs,
 * default 2 minutes) after reconnecting instead of updating right away. */
function updateConnIndicator(online) {
  const el = $('#conn-status');
  if (!el) return;
  el.classList.toggle('ok', online);
  el.classList.toggle('offline', !online);
  if (!online) el.title = I18n.t('No connection to the Hmelj server');
  paintListTitle();
}

/* The transitions themselves are driven by js/connection.js, which decides
 * reachability from what actually happens to requests rather than from
 * navigator.onLine alone (a device with "a network" but no route to a
 * self-hosted server is offline as far as Hmelj is concerned). This is just
 * what the mail UI does on each edge. */
Connection.onChange(async (online) => {
  updateConnIndicator(online);
  updateOfflineBanner();
  if (!online) {
    // Nothing here can succeed until the server is back, and a poll that
    // fails every 15s is just noise — connection.js is already probing.
    stopSyncStatusPolling();
    disconnectEvents();
    // What CAN still be done is disabled rather than left to fail one toast at
    // a time (see the function's own note).
    applyOfflineAffordances();
    // Re-asked on every drop, not just at boot: a session that started with an
    // empty cache has usually filled it by the time the connection goes, and
    // the banner would otherwise still be apologising for mail that is right
    // there on the screen.
    Offline.hasMail().then((has) => {
      state.offlineHasCache = has;
      updateOfflineBanner();
    });
    return;
  }
  applyOfflineAffordances();
  startSyncStatusPolling(); // no-op if it was never actually stopped
  connectEvents();
  scheduleReconnectRefresh();
  const retry = retryOfflineMessage;
  retryOfflineMessage = null;
  retry?.();
  Tasks.load(); // whatever finished meanwhile sent its last event to nobody
});

/* ---------- coming back ----------
 *
 * Reconnecting is expensive: it drains the outbox, asks every account's server
 * to go and talk to IMAP, then reloads the list, the folders and the counts.
 * Doing that once, when the connection returns, is right. Doing it every time
 * `reachable` flips is what turned a flaky link into a page that refreshed
 * itself every few seconds.
 *
 * And it flips easily, for a reason that is not a bug: a self-hosted server
 * that is merely BUSY still answers the cheap /api/session probe while timing
 * out the calls that need IMAP. connection.js is right to report that as up;
 * this is the part that has to be sceptical about it.
 *
 * Two guards, and both are needed. The connection must still be up after a
 * settling delay — a flip that lasted two seconds was never a reconnection —
 * and two full refreshes can never happen close together, however many times
 * it flips in between.
 */
const RECONNECT_SETTLE_MS = 2500;
const RECONNECT_MIN_GAP_MS = 30000;
let reconnectTimer = null;
let reconnectRunning = false;
let lastReconnectAt = 0;

function scheduleReconnectRefresh() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(runReconnectRefresh, RECONNECT_SETTLE_MS);
}

async function runReconnectRefresh() {
  reconnectTimer = null;
  if (!Connection.isOnline() || reconnectRunning) return; // gone again, or already doing it
  if (!await confirmLogin()) return; // unreachable once more, or on the way to another page
  const since = Date.now() - lastReconnectAt;
  if (since < RECONNECT_MIN_GAP_MS) {
    // Too soon after the last one. Not dropped — deferred, so a link that
    // settles down five seconds from now still gets its one refresh.
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(runReconnectRefresh, RECONNECT_MIN_GAP_MS - since);
    // What the user did meanwhile does not wait for that: it is a handful of
    // small requests, not a full sync of every account.
    await flushOutbox().catch((e) => console.error('outbox flush failed', e));
    return;
  }
  reconnectRunning = true;
  lastReconnectAt = Date.now();
  try {
    // Before any refresh: everything done while the connection was gone goes
    // out, in the order it was done. A refresh first would re-read the server's
    // pre-change state and race the queue that is about to change it.
    await flushOutbox().catch((e) => console.error('outbox flush failed', e));
    // Force a real IMAP/EWS sync now for every active account (not just a
    // cache re-read) — this is also what lets the server's own push hook
    // (sync.js#notifyNewMail) discover and notify about anything that
    // arrived while this specific device was offline, not just refresh this
    // page's own view.
    await Promise.all(activeAccounts().map((a) => API.syncAccountNow(a.id).catch(() => {})));
  } finally {
    reconnectRunning = false;
  }
  // Those calls take seconds and can themselves be what proves the connection
  // is not really back. Repainting from a server we have just decided is
  // unreachable would be the same flicker one level down.
  if (!Connection.isOnline()) return;
  loadMessages();
  loadFolders();
  refreshUnread();
  // Well after the refresh, not alongside it: the prefetcher's own requests are
  // the last thing a just-recovered server needs.
  Offline.schedulePrefetch(20000);
}

/* ---------- offline: the queue, the banner, and what is switched off ----------
 *
 * Reading offline needs nothing from this file — api.js answers cached GETs on
 * its own, so loadMessages(), showSingleMessage() and loadFolders() simply
 * work. What lives here is everything a CACHE cannot decide: when the queue
 * drains, what the banner says while it hasn't, and which buttons should stop
 * pretending they can do something. */

/** Drain the outbox and say what happened. Actions the server refused outright
 * — the message was moved or deleted from another client while this device was
 * away — are reported rather than retried forever; see outbox.js. */
async function flushOutbox() {
  if (!Outbox.count() || !await confirmLogin()) return;
  const r = await Outbox.replay({
    onDropped: (dropped) => toast(
      `${I18n.t('Some queued actions could not be applied — those messages are no longer where they were')} (${dropped.length})`,
      6000),
  });
  if (r.refused) toast(I18n.t('Something in the Outbox could not be done. Open the Outbox to see why.'), 8000);
  else if (r.sent) toast(r.sent === 1
    ? I18n.t('Queued action sent')
    : `${I18n.t('Queued actions sent')} (${r.sent})`);
  scheduleReconcile();
  loadFolders();
}

/** The top bar. It has said the same sentence since it was added; now it can
 * say the two things that actually differ — whether there is saved mail to read
 * and whether anything is waiting to go out. */
function updateOfflineBanner() {
  const text = $('.offline-bar-text');
  if (!text) return;
  const queued = Outbox.count();
  const parts = [];
  parts.push(state.offlineHasCache
    ? I18n.t('Offline — showing saved mail. New mail will arrive when the connection is back.')
    : I18n.t('No connection to the Hmelj server — mail can’t be loaded or sent until it’s back.'));
  if (queued) {
    parts.push(queued === 1
      ? I18n.t('1 action is waiting to be sent.')
      : I18n.t('{n} actions are waiting to be sent.').replace('{n}', queued));
  }
  text.textContent = parts.join(' ');
}

/**
 * Switch off the standing controls that cannot work without a server.
 *
 * Not cosmetic. Each of these starts something the server has to go and do —
 * talk to IMAP, run the filters over a mailbox, scan it, hold a message until
 * a chosen time — none of which this device can even begin. Enabled, they fail
 * one toast at a time on top of a banner already saying why; disabled with a
 * reason attached, they say it once and stay out of the way.
 *
 * Deliberately NOT here: everything the outbox can take — read/unread, star,
 * delete, move, archive, spam, compose and send — which keeps working. Nor the
 * per-message server actions (unsubscribe, read receipt, answering an
 * invitation), which are drawn fresh with each card and are rare enough that
 * the ordinary "no connection" error on pressing one is a clearer answer than
 * a button that arrives already dead.
 */
const OFFLINE_DISABLED = [
  '#btn-run-filters',  // filters run server-side, over the whole mailbox
  '#btn-tasks',        // so do the background tasks, and stopping one
  '#btn-analytics',    // a scan of the mailbox, on the server
  '#btn-send-later',   // the scheduled-send queue lives on the server, not here
];

/**
 * The two places that say "you are offline" for as long as you are.
 *
 * The banner above them announces it; these are what remain once it has been
 * read and scrolled past, and they had to be in the chrome rather than over it
 * — an indicator that disappears the moment you open a message is not an
 * indicator, and on a phone that is exactly what happened.
 *
 * Two of them because one is not enough to cover both screens. #btn-refresh
 * lives inside #msg-list-pane, and on a phone opening a message sets
 * .mobile-show-message, which hides that whole pane — the toolbar, the
 * connection dot and the refresh button with it. The message view's own sticky
 * back row is the only chrome left there, so it carries a second copy.
 *
 * Neither is `disabled`. A disabled button fires no click, and a control that
 * silently does nothing when pressed is the thing that sends someone looking
 * for a bug: pressed, each one says what is going on and what it means for
 * what is on screen.
 */
function applyOfflineMarkers(online) {
  // The list's marker is the connection dot beside the title now (see
  // updateConnIndicator); it only shows when something is wrong and says
  // what when pressed. A refresh that was in flight when the connection went
  // is over, however it ends: nothing will come back to stop its spinner.
  if (!online) { manualRefreshInFlight = false; updateRefreshSpin(); }
  const dot = $('#conn-status');
  if (dot && !online) dot.setAttribute('aria-label', I18n.t('Offline — showing saved mail'));
  const chip = $('#mv-offline-chip');
  if (chip) chip.hidden = online;
}

/** What either marker says when pressed. One sentence on what is on screen,
 *  one on what will happen, and — when something is queued — how much is
 *  waiting, since that is the part a person actually needs to decide anything. */
async function explainOffline() {
  const queued = Outbox.count();
  const lines = [I18n.t('Hmelj can’t reach the server, so it can’t check for new mail. Everything on screen is a copy saved on this device.')];
  if (queued) {
    lines.push(queued === 1
      ? I18n.t('1 action is waiting to be sent.')
      : I18n.t('{n} actions are waiting to be sent.').replace('{n}', queued));
  }
  lines.push(I18n.t('It will catch up on its own as soon as the connection is back.'));
  // bodyHtml rather than the plain `message`, which renders into one div where
  // newlines collapse — three sentences run together as a wall is exactly the
  // thing nobody reads. Each line is escaped on its way in.
  await Dialog.alert('', {
    title: I18n.t('Offline'),
    bodyHtml: lines.map((l) => `<p class="dialog-message">${esc(l)}</p>`).join(''),
  });
}

function applyOfflineAffordances() {
  const online = Connection.isOnline();
  applyOfflineMarkers(online);
  // Also a hook for the stylesheet: .is-offline is what dims the parts of the
  // chrome that are standing by rather than broken.
  document.body.classList.toggle('is-offline', !online);
  for (const sel of OFFLINE_DISABLED) {
    for (const el of document.querySelectorAll(sel)) {
      el.disabled = !online;
      // Keep the button's real tooltip to put back — a button that permanently
      // says "not available while offline" after the connection returned is a
      // worse lie than the one this is preventing.
      if (el.dataset.onlineTitle === undefined) el.dataset.onlineTitle = el.title || '';
      el.title = online ? el.dataset.onlineTitle : I18n.t('Not available while offline');
    }
  }
}

/* ---------- live event stream (SSE) ----------
 * "Something changed, go check" from the server (server/events.js) — makes
 * cross-device sync (mark read/delete/move on one device, see it on
 * another) feel instant instead of waiting on the 15s poll above, which
 * only reacts to the BACKGROUND POLLER's own cycle finishing, not to a
 * direct action taken on another device. Supplements that poll rather than
 * replacing it: if this connection is ever unavailable (a proxy that kills
 * long-lived connections, a browser quirk, mid-reconnect), the 15s poll is
 * still there as the worst-case fallback — exactly today's behavior,
 * nothing regresses if SSE isn't working for some reason. */
let eventSource = null;
let eventRetryMs = 2000;
let eventRetryTimer = null;
let lastEventAttempt = 0;
function connectEvents() {
  if (eventSource || !Connection.isOnline()) return;
  // The backoff has to survive an offline/online flip, not just a failed
  // connection. disconnectEvents() clears the retry timer, so without this
  // every flip opened a fresh EventSource immediately — which is why a flaky
  // link produced a steady stream of /api/events requests to a server that had
  // been refusing them for minutes. Defer to when the backoff actually allows.
  const wait = lastEventAttempt + eventRetryMs - Date.now();
  if (wait > 0) {
    clearTimeout(eventRetryTimer);
    eventRetryTimer = setTimeout(connectEvents, wait);
    return;
  }
  clearTimeout(eventRetryTimer);
  lastEventAttempt = Date.now();
  eventSource = new EventSource('/api/events');
  eventSource.addEventListener('open', () => { eventRetryMs = 2000; });
  eventSource.addEventListener('mail-changed', (e) => {
    // The event now carries the new unread total (server/events.js), so the
    // sidebar/tab-title/app-badge move in this same tick rather than only
    // after reconcileFolders' own round trip lands. Older servers send `{}`,
    // and a total of null means the server couldn't compute one — both fall
    // through to the reconcile below, same as before.
    try {
      const d = JSON.parse(e.data || '{}');
      foldersOutdated(d.account);
      // Skipped while one of our own writes is in flight: this total was
      // computed server-side before that write landed, so applying it here is
      // exactly the "badge bounces back to the old number" case.
      if (typeof d.total === 'number' && !pendingMutations) { state.unreadTotal = d.total; renderAccounts(); }
    } catch { /* not JSON — just reconcile */ }
    scheduleReconcile();
  });
  // A mailbox-analytics scan finished (server/analytics.js). Announced here,
  // globally, rather than inside the analytics dialog: the scan keeps running
  // server-side after that dialog is closed — and after a page reload — so
  // "it's done" has to reach the user wherever they actually are. The dialog
  // refreshes itself too, but only if it happens to be open on that account.
  eventSource.addEventListener('analytics-scan', (e) => {
    let d = {};
    try { d = JSON.parse(e.data || '{}'); } catch { /* keep the toast generic */ }
    if (!d.done) return;
    const label = state.accounts.find((a) => a.id === d.accountId)?.label || '';
    if (d.error) toast(`${I18n.t('Analytics scan failed')} — ${label}: ${d.error}`, 6000);
    else if (d.cancelled) toast(`${I18n.t('Analytics scan stopped')} — ${label}`);
    else toast(`${I18n.t('Analytics scan finished')} — ${label}: ${(d.scanned || 0).toLocaleString(I18n.lang())} ${I18n.t('messages indexed')}`, 6000);
    Analytics.onScanFinished(d.accountId);
  });
  // A background task moved on (server/jobs.js) — see js/tasks.js.
  eventSource.addEventListener('job', (e) => {
    try { Tasks.onEvent(JSON.parse(e.data)); } catch { /* the poll in tasks.js catches up */ }
  });
  // The draft that is open here was sent or discarded in another window.
  eventSource.addEventListener('draft-fate', (e) => {
    try { Compose.draftFate(JSON.parse(e.data)); } catch { /* the server still asks on Send */ }
  });
  // A message sent from here was refused after the composer had closed.
  eventSource.addEventListener('send-failed', (e) => {
    let d = {};
    try { d = JSON.parse(e.data || '{}'); } catch { /* the sentence works without the details */ }
    const subject = d.subject || I18n.t('(no subject)');
    if (d.scheduled) {
      refreshScheduled();
      toast(I18n.t('Not sent: {subject}. The message is in Scheduled mail.').replace('{subject}', () => subject), 12000,
        ...(state.currentFolder === SCHEDULED_FOLDER ? [] : [() => openFolder(SCHEDULED_FOLDER), I18n.t('Show')]));
      return;
    }
    toast(d.rejected?.length
      ? I18n.t('{subject} did not reach {addresses}').replace('{subject}', () => subject).replace('{addresses}', () => d.rejected.join(', '))
      : I18n.t('Not sent: {subject}. The message is in Drafts.').replace('{subject}', () => subject) + (d.error ? ` (${d.error})` : ''), 12000);
  });
  // Sent when a "same everywhere" setting changed on another device
  // (server/index.js's PUT /api/settings): the sidebar's account order, or the
  // muted toggle. Deliberately re-reads just those keys rather than replacing
  // state.settings wholesale — the device-local settings (theme, fonts) live
  // only in this browser's localStorage and the server's copy of them is stale
  // by design (see saveServerSettings).
  eventSource.addEventListener('settings-changed', async () => {
    try {
      const s = await API.settings();
      state.settings.accountOrder = s.accountOrder || [];
      const mutedChanged = !!s.showMuted !== !!state.settings.showMuted;
      state.settings.showMuted = !!s.showMuted;
      applyShowMuted();
      renderAccounts();
      if ((s.unifiedInbox !== false) !== (state.settings.unifiedInbox !== false)) applyUnifiedInbox(s.unifiedInbox);
      // Both what the list may show and what the badges count just changed.
      if (mutedChanged) { loadMessages(); refreshUnread(); }
    } catch { /* offline or logged out — next boot picks it up */ }
  });
  // Somebody shared an account with this user, or took one back.
  eventSource.addEventListener('accounts-changed', () => { accountsChanged().then(() => Settings.accountsUpdated()).catch(() => { /* offline — next boot picks it up */ }); });
  // EventSource retries a dropped connection on its own, but ONLY for a
  // transport-level drop. A non-2xx response or a wrong Content-Type — an
  // expired session answering 401, a proxy 502, a login redirect serving
  // HTML — is a FATAL error per spec: readyState goes CLOSED and the browser
  // never retries. Without this handler the variable above stayed truthy, so
  // the `if (eventSource)` guard made every later connectEvents() (from
  // visibilitychange, from 'online') a silent no-op and the app degraded
  // permanently to the 15s poll with nothing indicating why. Reconnect
  // ourselves, backing off so a server that's genuinely down isn't hammered.
  eventSource.addEventListener('error', () => {
    if (eventSource?.readyState !== EventSource.CLOSED) return; // still CONNECTING — its own retry is running, leave it alone
    eventSource = null;
    clearTimeout(eventRetryTimer);
    eventRetryTimer = setTimeout(() => {
      connectEvents();
      // Only when there is something to reconcile AGAINST. Offline this read is
      // answered from the cache, so it repainted the sidebar on every failed
      // reconnect — work, and a flicker, for an answer we already had.
      if (Connection.isOnline()) scheduleReconcile(2);
    }, eventRetryMs);
    eventRetryMs = Math.min(60000, eventRetryMs * 2);
  });
}
function disconnectEvents() {
  clearTimeout(eventRetryTimer);
  if (!eventSource) return;
  eventSource.close();
  eventSource = null;
}
// Mobile browsers can throttle or silently kill a background tab's network
// activity (including an open EventSource) outside of a clean 'offline'
// event — coming back to a backgrounded PWA tab always reconnects if
// needed and forces one reconcile pass, so it's never stale for longer
// than it takes to actually look at it again.
/* ---------- keep the screen awake ---------- */

/**
 * Stops the screen dimming and locking while Hmelj is open, when
 * `settings.keepScreenOn` is on (the default, which is what the Android app
 * has always done — it set FLAG_KEEP_SCREEN_ON unconditionally, with no way to
 * turn it off).
 *
 * Two mechanisms, because they are the two kinds of install:
 *
 *  - The native Android shell holds a real window flag. Android's WebView does
 *    not implement the Wake Lock API at all (`navigator.wakeLock` is simply
 *    undefined there, in every version), so the APK can only be told through
 *    the bridge — which is why it is checked first, and why nothing below is a
 *    fallback for it.
 *  - Everywhere else, the Screen Wake Lock API: Chrome/Edge on Android, and
 *    iOS 16.4+. Absent anywhere older, hence the capability check rather than
 *    a version one.
 *
 * Deliberately touch-devices-only for the web path. A wake lock is what a
 * phone propped up on a desk wants; a desktop browser tab quietly preventing
 * the display from ever sleeping is not something anyone asked this app for,
 * and the setting reads as being about a phone. The APK is by definition a
 * phone, so the bridge path is not gated.
 */
let screenWakeLock = null;

function keepScreenOnWanted() {
  return state.settings.keepScreenOn !== false;
}

async function applyKeepScreenOn() {
  const want = keepScreenOnWanted();
  if (window.AndroidApp?.setKeepScreenOn) { window.AndroidApp.setKeepScreenOn(want); return; }
  if (!navigator.wakeLock || !matchMedia('(any-pointer: coarse)').matches) return;
  try {
    if (!want) {
      const held = screenWakeLock;
      screenWakeLock = null;
      await held?.release();
      return;
    }
    if (screenWakeLock) return;
    const lock = await navigator.wakeLock.request('screen');
    // The browser releases the lock itself whenever the page is hidden (the
    // phone locking, another app coming forward, the tab going to the
    // background). Forgetting the reference here is what lets the
    // visibilitychange handler below take a fresh one on the way back —
    // re-requesting on a released lock object does nothing.
    lock.addEventListener('release', () => { if (screenWakeLock === lock) screenWakeLock = null; });
    screenWakeLock = lock;
  } catch (e) {
    // A request is only allowed while the page is actually visible, and can be
    // refused outright (battery saver on Android). Neither is worth telling
    // the user about: the screen simply behaves as it normally would.
    console.debug('Screen wake lock unavailable:', e?.message || e);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  connectEvents();
  scheduleReconcile();
  Notifications.recheck();
  // The browser drops a screen wake lock whenever the page goes away; coming
  // back is the only moment a new one can be taken.
  applyKeepScreenOn();
});

/** Messages from sw.js — see its 'push' and 'notificationclick' handlers. */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'hmelj-refresh') {
      scheduleReconcile();
    } else if (e.data?.type === 'hmelj-open-message') {
      openMessageDeepLink(e.data.accountId, e.data.folder, e.data.uid);
    } else if (e.data?.type === 'hmelj-open-calendar') {
      // A tapped calendar reminder. The calendar is a view rather than a
      // folder, so this is a navigation and not a message open.
      booted.then(() => openFolder(CALENDAR_FOLDER));
    } else if (e.data?.type === 'hmelj-open-followup') {
      // A tapped "No reply yet" (server/followUps.js) — straight to the list.
      booted.then(() => openFolder(FOLLOWUP_FOLDER));
    } else if (e.data?.type === 'hmelj-open-scheduled') {
      // A scheduled message that could not be sent (server/scheduledSend.js).
      booted.then(() => openFolder(SCHEDULED_FOLDER));
    }
  });
}

/** Open a specific message by raw ids alone — no list-row object on hand
 * (the notification that sent us here only carries account/folder/uid), used
 * both by the SW message listener above and the ?msgAccount=/msgFolder=/
 * msgUid= boot-time deep link (a fresh window opened because no existing
 * Hmelj tab was found to postMessage into instead — see sw.js). */
async function openMessageDeepLink(accountId, folder, uid) {
  if (!accountId || !folder || uid === undefined || uid === null) return;
  await booted;
  if (state.currentAccount !== accountId) await switchAccount(accountId);
  window.focus();
  openMessage({ uid, folder, account: { id: accountId }, seen: false });
}

/** Reply to or forward a message shown in a window of its own (message.html,
 *  which has no composer): /?compose=reply|all|forward&msgAccount=&msgFolder=&msgUid= */
async function answerDeepLink(mode, accountId, folder, uid) {
  try {
    const msg = await API.message(folder, uid, false, accountId || undefined);
    msg.__folder = folder;
    msg.__account = accountId || null;
    if (mode === 'forward') Compose.forward(msg, folder);
    else Compose.reply(msg, mode === 'all');
  } catch (e) { toast('Could not open message: ' + e.message, 6000); }
}

/** Resolve a message's own folder + account (unified view) and hand both to fn explicitly
 * — no shared-state mutation, so no risk of racing a concurrent account switch. */
function withMsgCtx(m, fn) {
  const folder = m.folder || state.currentFolder;
  // A row of a single account's list does not carry its account. Naming it here
  // rather than leaving it to API.account matters to whoever keeps the pair: an
  // Undo pressed after switching accounts would otherwise send this account's
  // uids to the other one.
  return fn(folder, m.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : undefined));
}

/** The same resolution as a plain pair, for callers that hold onto it rather
 * than handing it straight to one call (quickDelete keeps it so its undo can
 * put the message back where it came from, long after the row is gone). */
function msgCtx(m) {
  return withMsgCtx(m, (folder, accountId) => ({ folder, accountId }));
}

/** Every message a row's actions may touch.
 *
 * With conversation view on, a row IS a conversation, and starring, deleting
 * or marking it read has to mean the whole thing — a thread that stays half
 * unread after you read it reads as a bug. threadUids is the server's answer to
 * "which of those live in the folder you are looking at" (cache.js#
 * threadRowToMessage): never the replies in your Sent folder, which deleting an
 * Inbox conversation must leave alone.
 *
 * Ungrouped (or a conversation of one) this is just the message itself, which
 * is what every caller did before threading existed. */
function rowUids(m) {
  return m.threadUids?.length ? m.threadUids : [m.uid];
}

/** The mailbox rowUids(m) are in — what an action on the whole row has to name.
 *  msgCtx(m) is where the row's NEWEST message is, which for a conversation you
 *  answered last is Sent (see cache.js#threadRowToMessage's threadFolder). */
function rowCtx(m) {
  const { folder, accountId } = msgCtx(m);
  return { folder: (m.threadUids?.length && m.threadFolder) || folder, accountId };
}

/** Is this row ticked? By the keys it puts into the selection, which for such a
 *  conversation do not include its own rowKey. */
function rowPicked(m) {
  return rowKeys(m).some((k) => state.selected.has(k));
}

/* ---------- row identity ----------
 *
 * A uid identifies a message inside ONE folder of ONE account, and nowhere
 * else. That was fine while a list was always one folder, and stopped being
 * fine the moment "All inboxes" put several accounts in one list and the
 * starred filter put several folders in one list: two accounts can both have a
 * message with uid 12345 in their INBOX, and IMAP hands out low numbers, so
 * this is ordinary rather than exotic.
 *
 * Everything that used to identify a row by its bare uid — the selection set,
 * the open row, the keyboard cursor, the <li> in the DOM, and the map
 * batchOpInner resolves an action's target folder through — now uses this
 * triple instead. NUL is the separator because it cannot occur in a folder
 * name, an account id or a uid.
 *
 * The key is derived from the row's own fields, never from object identity, so
 * it survives a list reload replacing every row object with an equal one —
 * which is what keeps a selection alive across a background refresh.
 */
const KEY_SEP = '\u0000';

/** The key for an explicit (account, folder, uid) triple. The account and
 *  folder halves are allowed to be empty: a single-account folder view has no
 *  row-level account, and there the uid alone is already unique. */
function makeRowKey(accountId, folder, uid) {
  return `${accountId || ''}${KEY_SEP}${folder || ''}${KEY_SEP}${uid}`;
}

/** The mailbox a row belongs to when it does not name one itself. A
 *  single-account folder listing's rows carry neither account nor folder,
 *  because the request URL did — these are the same defaults batchOpInner has
 *  always applied to exactly that case. Filling them in here (rather than
 *  leaving the halves empty) is what makes a key STABLE across views: the same
 *  message keys identically whether it is being listed under its own account or
 *  mixed into All inboxes, so an open row stays marked open across a switch. */
function rowFallback() {
  return {
    account: state.currentAccount !== 'all' ? state.currentAccount : '',
    folder: state.currentAccount === 'all' ? 'INBOX' : state.currentFolder,
  };
}

/** One list row's key. */
function rowKey(m) {
  const fb = rowFallback();
  return makeRowKey(m?.account?.id || fb.account, m?.folder || fb.folder, m?.uid);
}

/** Every key a row's actions may touch — one per message of a conversation,
 *  all in the row's own folder (see rowUids on why the thread's uids are the
 *  ones listed in THIS folder). */
function rowKeys(m, fb = rowFallback()) {
  const account = m?.account?.id || fb.account;
  const folder = (m?.threadUids?.length && m.threadFolder) || m?.folder || fb.folder;
  return rowUids(m).map((u) => makeRowKey(account, folder, u));
}

/** Is the reading pane showing exactly this message? Asked from compose.js,
 *  which knows the message it is about to delete as an (account, folder, uid)
 *  triple and has no row object to hand. */
function isOpenMessage(accountId, folder, uid) {
  return state.openKey != null && state.openKey === makeRowKey(accountId, folder, uid);
}

/** The uid back out of a key, for the one place that has to talk to the
 *  server. Numeric-looking uids come back as numbers, by exactly the rule the
 *  server applies on the way out (cache.js#uidOut) — so a uid that goes into a
 *  key comes out of it byte-identical, whether it is an IMAP number or an
 *  opaque EWS/Graph string. */
function keyUid(key) {
  const s = String(key).slice(String(key).lastIndexOf(KEY_SEP) + 1);
  return /^\d+$/.test(s) ? Number(s) : s;
}

/** A key's (account, folder) half, for grouping an action by mailbox. */
function keyMailbox(key) {
  const parts = String(key).split(KEY_SEP);
  return { account: parts[0] || null, folder: parts[1] || '' };
}

/** The mail server has renumbered a folder (api.js#_uidv): whatever is ticked or
 *  open from it is named by a uid that belongs to some other message now. */
window.onFolderRenumbered = (accountId, folder) => {
  const mine = (key) => { const box = keyMailbox(key); return box.account === accountId && box.folder === folder; };
  for (const key of [...state.selected]) if (mine(key)) state.selected.delete(key);
  if (state.selectMode) updateSelectToolbar();
  if (state.openKey && mine(state.openKey)) closeMessage();
  Offline.forgetFolder(accountId, folder);
  scheduleReconcile();
};

/** The rows currently in state.messages, by key. Rebuilt per call rather than
 *  cached: state.messages is replaced wholesale by every load and reconcile,
 *  and a stale index here would resolve an action onto a row that is gone. */
function messagesByKey() {
  return new Map(state.messages.map((m) => [rowKey(m), m]));
}

/** Is this row a real conversation (more than one message), rather than a
 *  single message the grouped query happened to return? */
function isThreadRow(m) {
  return (m.threadCount || 1) > 1;
}

/** A row's unread state: any unread message in the conversation. */
function rowUnread(m) {
  return m.threadUids ? (m.threadUnseen || 0) > 0 : !m.seen;
}

/**
 * The whole indication that a row is more than one message.
 *
 * Inside the subject cell rather than a column of its own — the row layouts
 * (table/compact/comfort/…) have no spare column to give it on a phone — and
 * BEFORE the subject, for the same reason the reply marker is: the cell
 * ellipsises, so anything after the text disappears on exactly the long
 * subjects a conversation is most likely to have.
 */
function threadMarkHtml(m) {
  if (!isThreadRow(m)) return '';
  return `<span class="m-thread" title="${escAttr(I18n.t('Messages in this conversation'))}">${m.threadCount}</span>`;
}

/** A row's star: starred if anything in the conversation is. */
function rowStarred(m) {
  return m.threadUids ? !!m.threadFlagged : !!m.flagged;
}

/* ---------- list sorting ---------- */

/**
 * "Unread first" (the toolbar toggle, settings.unreadFirst): is it in force for
 * the list on screen? Not for a search — the server keeps search results in
 * date order (index.js#unreadFirstOn), and the list must agree with it. The
 * same goes for a folder shown with its subfolders.
 */
function unreadFirstActive() {
  return !!state.settings?.unreadFirst && !state.query && !showsSubfolders();
}

/**
 * The view the list shows — what decides which rows belong in it. A row held
 * in the unread half (UnreadFirst.isHeld) is held for this view only.
 */
function listView() {
  return [state.currentAccount, state.currentFolder, state.query, state.unreadOnly, state.starredOnly, state.attachOnly, showsUnarchived(), showsSubfolders(), sortKey()].join('\u0000');
}

/**
 * The unread message opened from an unread-first list: {key, view}, or null.
 * Kept in the unread half while it stays open in that view, so marking it read
 * does not move it — nor, with more than a page of unread mail, drop it onto a
 * later page. Set by openMessage, cleared by a manual refresh; see
 * public/js/unreadFirst.js for why it is this one row and no other.
 */
let stickyOpen = null;
/** The view state.messages was loaded for. Not always listView(): right after
 *  a switch, the previous view's rows stay on screen until the new ones come. */
let messagesView = '';

function unreadFirstCtx() {
  return { isUnread: rowUnread, keyOf: rowKey, sticky: stickyOpen, view: listView(), openKey: state.openKey };
}

/** A fresh page for `view`, keeping the open message if the server moved it. */
function keepOpenRow(fresh, view) {
  if (!unreadFirstActive()) return fresh;
  return UnreadFirst.keepOpenRow(fresh, state.messages, {
    keyOf: rowKey, sticky: stickyOpen, view, currentView: messagesView, openKey: state.openKey,
  });
}

function inUnreadGroup(m) {
  return UnreadFirst.inUnreadHalf(m, unreadFirstCtx());
}

/**
 * The order the list is asked for and shown in: {by, dir}, see listSort.js.
 *
 * Only the Table layout has column headings, so only there does a chosen column
 * apply. In any other layout nothing would show that the list is sorted, and with
 * whole folders being sorted the newest mail could be missing from the first page.
 */
function listSort() {
  return $('#msg-list-pane').dataset.layout === 'table'
    ? ListSort.parse(state.settings?.sortBy, state.settings?.sortDir) : ListSort.DEFAULT;
}
function sortKey() { const { by, dir } = listSort(); return `${by} ${dir}`; }

/** A list of mail you wrote: its rows name the recipients. */
function listIsOutgoing() {
  if (state.query && state.searchScopeUsed === 'mailbox') return false; // mail of all kinds
  const a = acct();
  return state.currentFolder === '__SENT__' || !!(a && [a.sentFolder, a.draftsFolder].includes(state.currentFolder));
}

/** The rows of the page in the order they are shown. The server has sorted them
 *  already, over the whole folder; the same comparison here only finds the place
 *  of the one row that is held against it (keepOpenRow). */
function sortMessages(list) {
  const top = Returned.pinned(list);
  if (top.length) return [...top, ...sortMessages(Returned.rest(list))];
  const sorted = [...list].sort(ListSort.comparator(listSort(), { outgoing: listIsOutgoing() }));
  if (!unreadFirstActive()) return sorted;
  // Stable split: each half keeps the order chosen above.
  return UnreadFirst.split(sorted, unreadFirstCtx());
}

function updateSortHeader() {
  for (const el of $$('.col-head')) {
    const active = el.dataset.sort === (state.settings.sortBy || 'date');
    el.classList.toggle('active', active);
    const arrow = el.querySelector('.sort-arrow');
    if (arrow) arrow.dataset.dir = active ? (state.settings.sortDir === 'asc' ? '▲' : '▼') : '';
  }
}

/** Enter/exit bulk-selection mode: toggles the injected #select-toolbar row
 * and the #msg-list-pane.select-mode class the CSS keys off (swaps each
 * row's account badge for a selection circle in the card layouts, reveals
 * the checkbox in table mode, etc). Leaving select mode always drops the
 * current selection — there's no use for a leftover selection once the
 * controls to act on it are hidden again. */
function setSelectMode(on) {
  state.selectMode = on;
  if (!on) { state.selected.clear(); state.selectAllList = null; allChosen = null; }
  $('#msg-list-pane').classList.toggle('select-mode', on);
  $('#select-toolbar').hidden = !on;
  updateSelectToolbar();
  repaintRows();
}

/** The keys of the loaded rows that `pick` accepts (all, with no test).
 *  Never `flatMap(rowKeys)`: that hands rowKeys the row's index as its mailbox,
 *  and in the folder of a single account no row would match its own key. */
function loadedRowKeys(pick = null) {
  return state.messages.filter((m) => !pick || pick(m)).flatMap((m) => rowKeys(m));
}

/** The selection follows the list: a search, another folder or mail that has
 *  left the folder takes its rows out of it, so nothing is acted on that is
 *  not on screen. With the whole list chosen, whatever comes in is ticked. */
function syncSelectionToList() {
  if (!state.selectMode) return;
  const keys = loadedRowKeys();
  if (state.selectAllList && state.selectAllList === listSignature()) { state.selected = new Set(keys); return; }
  state.selectAllList = null;
  const here = new Set(keys);
  for (const k of [...state.selected]) if (!here.has(k)) state.selected.delete(k);
}

/** Keeps the "X selected" count current — called on every selection change. */
function updateSelectToolbar() {
  const keys = loadedRowKeys();
  const loadedAll = keys.length > 0 && keys.every((k) => state.selected.has(k));
  // Unticking a single row means it is no longer "everything in the list".
  if (state.selectAllList && (!loadedAll || state.selectAllList !== listSignature())) state.selectAllList = null;
  const all = !!state.selectAllList;
  const n = all ? listTotal() : state.selected.size;
  // On a phone the number alone, or the buttons beside it need a second line.
  $('#select-count').textContent = isMobileViewport() ? n.toLocaleString(I18n.lang()) : `${n} selected`;
  paintSelectAllBanner(loadedAll || choseAll(), all);
}

/** "All" was chosen, and nothing has been unticked since. Rows that scrolling brought
 *  in afterwards are not ticked, and must not take the offer of the whole list away. */
let allChosen = null; // { list, keys }
function choseAll() {
  if (!allChosen || allChosen.list !== listSignature()) return false;
  const here = new Set(loadedRowKeys());
  const left = allChosen.keys.filter((k) => here.has(k));
  return left.length > 0 && left.every((k) => state.selected.has(k));
}

/** What "this list" is: the same view, filters and search. */
function listSignature() {
  return JSON.stringify([state.currentAccount, state.currentFolder, state.query, state.searchScope,
    !!state.unreadOnly, !!state.starredOnly, !!state.attachOnly, showsUnarchived(), !!state.showMuted, showsSubfolders(), sortKey()]);
}

/** Is there more of this list than what is loaded? */
function listGoesOn() {
  return state.selectMode && listTotal() > state.messages.length;
}

/** Every row of the list: `total` counts the list itself, and what stands above it
 *  (js/returned.js) comes on top. */
function listTotal() {
  return (Number(state.total) || 0) + (state.returnedTotal || 0);
}

/**
 * Gmail's banner: once every loaded row is ticked and the list goes on past
 * them, offer the whole list; once the whole list is chosen, say so and offer
 * to go back to just the loaded ones.
 */
function paintSelectAllBanner(loadedAll, all) {
  const el = $('#select-all-banner');
  if (!el) return;
  if (!state.selectMode || !loadedAll || !listGoesOn()) { el.hidden = true; el.innerHTML = ''; return; }
  const total = listTotal().toLocaleString(I18n.lang());
  el.innerHTML = all
    ? `<span>${esc(I18n.t('All {n} in this list are selected.').replace('{n}', total))}</span>
       <button class="link-btn" data-act="loaded">${esc(I18n.t('Select only the loaded ones'))}</button>`
    : `<span>${esc(I18n.t('The {n} loaded messages are selected.').replace('{n}', state.messages.filter(rowPicked).length.toLocaleString(I18n.lang())))}</span>
       <button class="link-btn" data-act="list">${esc(I18n.t('Select all {n} in this list').replace('{n}', total))}</button>`;
  el.hidden = false;
}

/** Tick the loaded rows that `pick` accepts (all of them, with no
 *  test), and nothing else — the selection menu's choices are each a fresh
 *  selection, not an addition to the last one, the way Gmail's are. */
function selectWhere(pick) {
  state.selectAllList = null;
  const keys = loadedRowKeys(pick);
  state.selected = new Set(keys);
  allChosen = pick ? null : { list: listSignature(), keys };
  updateSelectToolbar(); repaintRows();
}

/** The "0 selected" button's menu. */
function showSelectMenu(btn) {
  const r = btn.getBoundingClientRect();
  openCtxMenu([
    { icon: 'select', label: 'All', onClick: () => selectWhere(null) },
    // "None" is already "Brez" (a settings choice) in Slovenian; a selection
    // menu wants "Nič", so it has a key of its own that English never sees.
    { icon: 'close', label: I18n.lang() === 'en' ? 'None' : I18n.t('None (select)'), onClick: () => selectWhere(() => false) },
    { divider: true },
    { icon: 'mail-open', label: 'Read', onClick: () => selectWhere((m) => !rowUnread(m)) },
    { icon: 'mail', label: 'Unread', onClick: () => selectWhere((m) => rowUnread(m)) },
    { icon: 'star', label: 'With star', onClick: () => selectWhere((m) => rowStarred(m)) },
    { icon: 'star', label: 'Without star', onClick: () => selectWhere((m) => !rowStarred(m)) },
  ], r.left, r.bottom + 2, { anchor: btn, title: 'Select' });
}

/** What the list on screen is asked for, written down: "select the whole list" is
 *  worked off part by part while the person may already have moved on to another
 *  folder. The answer takes { page, pageSize }; `live` is for a search (api.js). */
function listRequest(live = undefined) {
  const account = state.currentAccount, folder = state.currentFolder;
  const opts = { q: listQuery(), unread: state.unreadOnly, flagged: state.starredOnly, scope: searchScopeParam(), sub: showsSubfolders(), unarchived: showsUnarchived(), sort: listSort(), live };
  const hideMuted = !state.showMuted;
  return (part) => (account === 'all'
    ? API.unified(folder === '__SENT__' ? 'sent' : 'inbox', { ...opts, ...part, hideMuted })
    : API.messages(folder, { ...opts, ...part }, account));
}

/**
 * Every key of every page of a list, read with the view, filters and search it
 * was loaded with. `onPage(done, total)` hears how far it is; `stopped()` ends
 * it early (null). Throws when a page cannot be read, so the caller does
 * nothing rather than act on half a list.
 */
async function collectListKeys(request, total, { onPage = null, stopped = () => false } = {}) {
  const keys = new Set();
  const fallback = rowFallback();
  for (let page = 1; page <= Math.ceil(total / 200); page++) {
    onPage?.(Math.min((page - 1) * 200, total), total);
    const data = await request({ page, pageSize: 200 });
    if (stopped()) return null;
    if (data._local) throw new Error(I18n.t('Not available offline'));
    for (const m of data.messages || []) {
      // The rows of a single folder name neither account nor folder; the ones
      // on screen by now may belong to another. The keys are rowKeys', as for
      // a ticked row: a conversation answered last is drawn from Sent while
      // its uids are the Inbox's, and pairing the two would hit other mail.
      for (const k of rowKeys(m, fallback)) keys.add(k);
    }
    if (!(data.messages || []).length) break;
  }
  return [...keys];
}

/** Builds one message-list <li>, wired with its own listeners — shared by
 * the full rebuild (renderList) and the in-place reconcile (patchList) used
 * for silent background refreshes. */
/** The account a row's badge stands for: whatever the server tagged the message
 * with in the unified view, or simply the account being viewed in a
 * single-account one. Null only in the unified view before an account is known.
 * Shared by buildRow() and the Table layout's header, which reserves the badge
 * column — the two must agree or the header ends up a badge-width out of line
 * with the rows underneath it. */
function rowAccount(m) {
  if (!m.account) return state.currentAccount !== 'all' ? acct() : null;
  // A row built from this device's own cache (offline.js#buildList) knows only
  // the account's id — there is no server response carrying its label and
  // colour. The chip needs both, and state.accounts has them.
  if (m.account.label != null) return m.account;
  return state.accounts.find((a) => a.id === m.account.id) || m.account;
}

/**
 * The ↩ / ↪ every other mail client draws against a message that has been
 * replied to or forwarded. Not Hmelj's own bookkeeping: it comes from the
 * IMAP \Answered flag and the $Forwarded keyword (on Exchange, from
 * PidTagLastVerbExecuted), so it also lights up for a reply sent from
 * Thunderbird or a phone, and a reply sent from Hmelj shows up in those.
 *
 * Forward wins when a message has both, matching what Outlook does — the last
 * thing you did with it is the useful thing to be reminded of, and showing two
 * arrows in a list row that already fights for width is not worth it.
 */
/**
 * The same state as answerMarkHtml, spelled out in the reading pane where
 * there's room for a sentence — the arrow alone in a list row is a reminder,
 * this is the answer to "did I already deal with this?".
 *
 * Reads the LIST row first (kept live by the flag routes, so it updates the
 * moment you reply without waiting for a poll) and falls back to the fetched
 * message's own flags, which is all that exists in the pop-out window.
 */
function answerNoteHtml(listEntry, msg) {
  const has = (f) => (msg?.flags || []).some((x) => String(x).toLowerCase() === f);
  const forwarded = listEntry?.forwarded ?? has('$forwarded');
  const answered = listEntry?.answered ?? has('\\answered');
  if (!forwarded && !answered) return '';
  const label = forwarded ? I18n.t('You forwarded this message') : I18n.t('You replied to this message');
  return `<div class="mv-answered">${iconHtml(forwarded ? 'forward' : 'reply')} ${esc(label)}</div>`;
}

/* Rendered INSIDE .m-subject, not as a sibling: the four grid layouts
 * (app.css's grid-template-areas) have no spare cell, and the end of the row is
 * where text-overflow clips — a marker there would vanish on exactly the long
 * subjects most in need of one. Leading the subject keeps it visible in all five
 * layouts and needs no layout rules at all. */
function answerMarkHtml(m) {
  if (m.forwarded) return `<span class="m-answered" title="${escAttr(I18n.t('Forwarded'))}">${iconHtml('forward')}</span>`;
  if (m.answered) return `<span class="m-answered" title="${escAttr(I18n.t('Replied to'))}">${iconHtml('reply')}</span>`;
  return '';
}

/**
 * A Sent row's recipients, as few as fit a list cell. The cell clips with an
 * ellipsis anyway, but a message to forty people used to build all forty names
 * into it first — and the clip then fell wherever the width happened to put
 * it, often mid-name. The first few, then "…", reads as a list that goes on;
 * buildRow puts the full one in the cell's title.
 */
const RECIPIENTS_SHOWN = 3;
function recipientsShort(names) {
  if (names.length <= RECIPIENTS_SHOWN) return names.join(', ');
  return names.slice(0, RECIPIENTS_SHOWN).join(', ') + ', …';
}

/* ---------- list rows: avatars, day groups, times (redesign) ---------- */

/** The avatar palette. Fixed colours rather than theme variables on purpose:
 *  a sender keeps the same colour in every theme, which is what makes it
 *  recognisable at a glance — and white initials read on all eight. */
const AVATAR_PALETTE = ['#3b6bb0', '#84630f', '#5b5fc7', '#a8436f', '#27737f', '#a94f2a', '#8450a8', '#566179'];

/** A stable colour for an address: the same sender is the same colour in the
 *  list, in the reading pane and on every device, without storing anything. */
function avatarColor(key) {
  const s = String(key || '').toLowerCase();
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
}

/** Up to two initials: first letters of the first two words of the name, or
 *  of the address's local part when there is no name ("lena.berger@" → LB). */
function avatarInitials(name, address) {
  const src = String(name || '').trim() || String(address || '').split('@')[0];
  const words = src.split(/[\s,._-]+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
  if (!words.length) return '?';
  return words.slice(0, 2).map((w) => [...w][0]).join('').toUpperCase();
}

/** The person a row is "about": the sender, or on an outgoing list the first
 *  recipient — the avatar should show who the mail went to, not yourself. */
function rowPerson(m, outgoing) {
  const p = outgoing ? toPeople(m.to)[0] : m.from;
  return { name: p?.name || '', address: p?.address || '' };
}

/** preview / preview-compact (the redesign's rows) versus the five classic
 *  layouts. The two families draw different markup, so switching between them
 *  repaints the list (see applyListLayout). */
function isPreviewLayout() {
  return String($('#msg-list-pane')?.dataset.layout || '').startsWith('preview');
}

/** Day headings ("Today", "Yesterday", "This week", "Older") only make sense
 *  when the list IS in date order: sorted by sender they would repeat at random,
 *  and with "Unread first" the list already has its own two headings. Only in
 *  the preview layouts — the classic ones are dense on purpose.
 *  settings.listGroupByDay (default on) is the switch for the View menu. */
function dayGroupsActive() {
  return isPreviewLayout() && state.settings?.listGroupByDay !== false &&
    listSort().by === 'date' && !unreadFirstActive();
}

/** Midnight at the start of the current week, honouring Settings › Week starts on. */
function startOfWeek(now = new Date()) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  const first = state.settings?.weekStart === 'sunday' ? 0 : 1;
  d.setDate(d.getDate() - ((d.getDay() - first + 7) % 7));
  return d;
}

/** Which day group a date falls in. Anything dated in the future (a clock
 *  that is ahead) counts as today rather than getting a heading of its own. */
function dayGroupOf(date) {
  const t = new Date(date || 0).getTime();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (t >= today.getTime()) return 'today';
  if (t >= today.getTime() - 864e5) return 'yesterday';
  if (t >= startOfWeek().getTime()) return 'week';
  return 'older';
}
const DAY_GROUP_LABEL = { today: 'Today', yesterday: 'Yesterday', week: 'This week', older: 'Older' };

/** The locale the app's language implies, for the few things (weekday names)
 *  the date settings do not spell out themselves. */
function uiLocale() {
  return { sl: 'sl-SI', de: 'de-DE', fr: 'fr-FR' }[I18n.lang()] || 'en-GB';
}

/**
 * The time a preview row shows: the clock time for today (and for yesterday
 * under its own heading), the weekday for the rest of this week, and a short
 * date otherwise — in the order Settings › Date format asks for, with the year
 * only when it is not this one. fmtDate keeps the long form for the tooltip.
 */
function fmtListTime(date) {
  if (!date) return '';
  const d = new Date(date);
  const group = dayGroupOf(d);
  if (group === 'today') return fmtDate(d);
  // Under its own heading the clock time is enough; without headings (sorted
  // by sender, say) a bare "17:20" would read as today.
  if (group === 'yesterday') return dayGroupsActive() ? clockOf(d) : I18n.t('Yesterday');
  if (group === 'week') return d.toLocaleDateString(uiLocale(), { weekday: 'short' }).replace(/\.$/, '');
  const pad = (n) => String(n).padStart(2, '0');
  const sameYear = d.getFullYear() === new Date().getFullYear();
  switch (state.settings?.dateFormat) {
    case 'MM/DD/YYYY': return sameYear ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())}` : `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
    case 'YYYY-MM-DD': return sameYear ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    case 'D MMM YYYY': return `${d.getDate()} ${MONTHS.list[d.getMonth()]}${sameYear ? '' : ' ' + d.getFullYear()}`;
    default: return sameYear ? `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.` : `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  }
}

/** Just the clock time of a date, in the chosen 12/24h format. */
function clockOf(d) {
  // fmtDate's long form always ends in the time ("… 17:20" or "… 5:20 PM").
  return fmtDate(d, { long: true }).split(' ').slice(state.settings?.timeFormat === '12' ? -2 : -1).join(' ');
}

/** Just the date, in the chosen order. */
function dayOf(d) {
  return fmtDate(d, { long: true }).split(' ').slice(0, state.settings?.timeFormat === '12' ? -2 : -1).join(' ');
}

/** The heading over one day group. Not a .msg-row: renderedRows(), the
 *  keyboard cursor and Shift-range selection all walk .msg-row only. */
function dayHeadRow(group) {
  const li = document.createElement('li');
  li.className = 'msg-day-head';
  li.dataset.group = group;
  li.setAttribute('role', 'presentation');
  li.innerHTML = `<h2>${esc(I18n.t(DAY_GROUP_LABEL[group]))}</h2>`;
  return li;
}

/** Everything a row DRAWS, as one string. patchList rebuilds a row whose
 *  signature moved instead of patching individual bits of markup, which is
 *  what kept going stale one forgotten field at a time. */
function rowSig(m) {
  return [rowFolderName(m), (m.archivedIn || []).join(','), m.seen ? 1 : 0, m.flagged ? 1 : 0, m.deleted ? 1 : 0, m.answered ? 1 : 0, m.forwarded ? 1 : 0,
    m.threadCount || 1, m.threadUnseen || 0, m.threadFlagged ? 1 : 0, m.subject || '', m.preview || '',
    draftLinkFor(m) ? 1 : 0, isPreviewLayout() ? 'p' : 'c', dayGroupsActive() ? 'g' : '', Returned.sig(m)].join('|');
}

/** The folder a search result lies in, when that is not the one on screen. Nothing for
 *  Gmail's All Mail: that is where every message is. */
function rowFolderName(m) {
  if (!m.folder || !resultsSpanFolders()) return '';
  const { accountId } = rowCtx(m);
  if (m.folder === state.currentFolder && (!m.account || accountId === state.currentAccount || m.folder === 'INBOX')) return '';
  const f = (foldersOf(accountId) || []).find((x) => x.path === m.folder);
  if (f?.specialUse === '\\All') return '';
  return f ? folderLabel(f) : m.folder.toUpperCase() === 'INBOX' ? I18n.t('Inbox') : m.folder.split(acctById(accountId)?.delimiter || '/').pop();
}
/** The folders of the Archive a row of Gmail's All Mail is in. */
function archivedInHtml(m) {
  const { accountId } = rowCtx(m);
  const list = foldersOf(accountId) || [];
  const home = acctById(accountId || state.currentAccount)?.archiveFolder;
  // Directly in the Archive and in a folder of it: the folder says more.
  const inside = m.archivedIn.filter((p) => p !== home);
  const names = (inside.length ? inside : m.archivedIn).map((p) => { const f = list.find((x) => x.path === p); return f ? folderLabel(f) : p.split(acctById(accountId)?.delimiter || '/').pop(); });
  const title = m.archivedIn.map((p) => { const f = list.find((x) => x.path === p); return f ? folderPathLabel(f, list) : p; }).join(', ');
  return `<span class="m-folder" title="${escAttr(`${I18n.t('In the Archive')}: ${title}`)}">${iconHtml('archive')}${esc(names.join(', '))}</span>`;
}
function rowFolderHtml(m) {
  if (m.archivedIn?.length) return archivedInHtml(m);
  const name = rowFolderName(m);
  if (!name) return '';
  // A folder inside the Archive is called after a sender or a project, and nothing in
  // that name says that the message has been put away already.
  const { accountId } = rowCtx(m);
  const list = foldersOf(accountId) || [];
  const f = list.find((x) => x.path === m.folder);
  // Not in the Archive's own list, where it is true of every row.
  const home = !showsSubfolders() && isInArchive(m.folder, accountId) ? acctById(accountId)?.archiveFolder : null;
  const above = home && home !== m.folder ? list.find((x) => x.path === home) : null;
  const where = home && home !== m.folder ? `<span class="m-folder-in">${esc(above ? folderLabel(above) : home)} › </span>` : '';
  return `<span class="m-folder" title="${escAttr(f ? folderPathLabel(f, list) : m.folder)}">${home ? iconHtml('archive') : ''}${where}${esc(name)}</span>`;
}

/** One icon button on a row's hover strip. */
function rowActBtn(act, icon, label) {
  return `<button type="button" class="mr-act" data-act="${act}" title="${escAttr(I18n.t(label))}" aria-label="${escAttr(I18n.t(label))}">${iconHtml(icon)}</button>`;
}

function buildRow(m) {
  const li = document.createElement('li');
  li.className = rowClassName(m);
  li.dataset.key = rowKey(m);
  const isOutgoing = listIsOutgoing();
  const toNames = toPeople(m.to).map((t) => t.name || t.address).filter(Boolean);
  const fromLabel = isOutgoing
    ? I18n.t('To:') + ' ' + (recipientsShort(toNames) || '—')
    : (m.from?.name || m.from?.address || I18n.t('(unknown)'));
  // The whole list on hover, since the cell only ever shows the first few.
  const fromTitle = isOutgoing && toNames.length > RECIPIENTS_SHOWN ? toNames.join(', ') : '';
  li.dataset.sig = rowSig(m);
  if (isPreviewLayout()) {
    fillPreviewRow(li, m, { isOutgoing, fromLabel, fromTitle });
    bindRowCommon(li, m);
    return li;
  }
  // The badge is drawn in a single-account view too now, not only in "All
  // inboxes" — it's a 20px tap target that toggles read/unread, which is worth
  // having everywhere, and it keeps rows aligned identically between the two
  // views (the sender column used to shift sideways on switching). rowAccount()
  // deliberately doesn't write anything onto `m`: withMsgCtx/batchOp/
  // adjustUnreadCounts all read a present m.account as "this row came from an
  // account other than the one being viewed", which must stay true.
  const chipAccount = rowAccount(m);
  const chip = chipAccount
    ? `<span class="acct-chip" style="--chip:${escAttr(chipAccount.color)}" title="${escAttr(chipAccount.label)} — ${escAttr(I18n.t('click to mark read/unread'))}">${esc(acctInitials(chipAccount.label))}</span>` : '';
  // Settings › accountColorStyle: the row's own colour, for the bar/tint/label
  // styles in app.css. The label is always in the markup (at the start of the
  // subject cell, so every layout has room for it) and CSS shows it only in
  // the "label" style, so switching styles needs no rebuild of the rows.
  if (chipAccount?.color) li.style.setProperty('--acct', chipAccount.color);
  const acctLabel = chipAccount
    ? `<span class="m-acct-label" data-no-i18n>${esc(chipAccount.label)}</span>` : '';
  li.innerHTML = `
    <label class="cb" title="Select"><input type="checkbox" ${rowPicked(m) ? 'checked' : ''}></label>
    ${starBtnHtml(m)}
    ${chip}<span class="m-from"${fromTitle ? ` title="${escAttr(fromTitle)}"` : ''}>${esc(fromLabel)}</span>
    <!-- data-no-i18n: this span holds the user's MAIL, not the app's own words
         — a subject (or a shortened one, see below) that happened to match a
         catalogue entry would otherwise come back translated. The ↩/↪/count
         marks inside are already translated where they're built, and a language
         change reloads the page anyway.
         title: subjectOriginal is set by the server only on a row whose
         subject was rewritten by a Settings > Subject rule
         (server/subjectRules.js), so hovering a shortened row still shows what
         the sender actually wrote. -->
    <span class="m-subject" data-no-i18n title="${escAttr(m.subjectOriginal || shownSubject(m.subject))}">${acctLabel}${rowFolderHtml(m)}${Returned.markHtml(m)}${draftMarkHtml(m)}${answerMarkHtml(m)}${threadMarkHtml(m)}${esc(shownSubject(m.subject))}</span>
    ${m.hasAttachment ? `<span class="m-attach" title="${escAttr(I18n.t('Has attachment'))}">${iconHtml('attachment')}</span>` : ''}
    <span class="m-date" title="${escAttr(fmtDate(m.date, { long: true }))}">${esc(fmtDate(m.date))}</span>`;
  // One tap on the account badge toggles read/unread — the fastest way to do
  // it on desktop (mirroring the mobile swipe gesture), and now available in
  // every view rather than only the unified one (see the `chip` var above).
  // Hidden in select-mode by CSS already (swapped for the selection circle
  // there), so no separate guard needed here.
  li.querySelector('.acct-chip')?.addEventListener('click', (e) => {
    e.stopPropagation();
    quickToggleRead(m);
  });
  bindRowCommon(li, m);
  return li;
}

/** The star toggle, as an icon: outlined, or filled in --star when on. */
function starBtnHtml(m) {
  const on = rowStarred(m);
  return `<button type="button" class="m-star ${on ? 'on' : ''}" title="${escAttr(I18n.t(on ? 'Unstar' : 'Star'))}" aria-label="${escAttr(I18n.t(on ? 'Unstar' : 'Star'))}" aria-pressed="${on}">${iconHtml(on ? 'star-filled' : 'star')}</button>`;
}

/** A row's star click — the whole conversation, see rowUids. */
async function toggleRowStar(m) {
  // A conversation row draws one star for the whole thread, so the click has
  // to move the whole thread — otherwise unstarring a row it says is starred
  // would leave it starred, because some OTHER message in it still is.
  const on = !rowStarred(m);
  const { folder, accountId } = rowCtx(m);
  try {
    await trackMutation(API.flags(folder, rowUids(m), on ? ['\\Flagged'] : [], on ? [] : ['\\Flagged'], accountId));
  } catch (err) {
    toast('Could not star message: ' + err.message);
    return;
  }
  m.flagged = on;
  if (m.threadUids) m.threadFlagged = on;
  repaintRows();
  syncReadingChrome(); // renderList skips it in Today, Snoozed and the like
  if (on && m.returned) Returned.tickOff(m); // starred is dealt with: to its place in the list
}

/** Tick or untick one row (all of its conversation), entering select mode
 *  first if it is not on — the avatar's click, and Ctrl+click. */
function toggleRowPicked(li, m) {
  state.selectAnchorKey = rowKey(m);
  const keys = rowKeys(m);
  if (!state.selectMode) {
    // Before setSelectMode, which is what re-renders the list — so the row
    // this started from comes back already ticked.
    for (const k of keys) state.selected.add(k);
    setSelectMode(true);
    return;
  }
  if (rowPicked(m)) for (const k of keys) state.selected.delete(k);
  else for (const k of keys) state.selected.add(k);
  li.className = rowClassName(m);
  const cb = li.querySelector('.cb input'); if (cb) cb.checked = rowPicked(m);
  const av = li.querySelector('.mr-av');
  if (av) av.setAttribute('aria-pressed', String(rowPicked(m)));
  updateSelectToolbar();
}

/**
 * The redesign's row (Settings › Layout "preview" and "preview-compact"):
 * avatar, sender and time; subject with its marks; the plain-text preview and,
 * in a view over several accounts, which account it came from. The hover
 * strip replaces the time with the row's quickest actions.
 */
function fillPreviewRow(li, m, { isOutgoing, fromLabel, fromTitle }) {
  const person = rowPerson(m, isOutgoing);
  const chipAccount = rowAccount(m);
  if (chipAccount?.color) li.style.setProperty('--acct', chipAccount.color);
  // A view over several accounts says which one each row is from (decision 4);
  // inside one account that is what the folder column already says.
  const multi = state.currentAccount === 'all' || (!!m.account?.id && m.account.id !== state.currentAccount);
  const acctStyle = state.settings?.accountColorStyle || 'chip';
  const acctLabel = chipAccount ? `<span class="m-acct-label" data-no-i18n>${esc(chipAccount.label)}</span>` : '';
  const tag = chipAccount && multi && acctStyle !== 'label'
    ? `<span class="mr-tag" title="${escAttr(chipAccount.label)}"><span class="mr-tag-dot" aria-hidden="true"></span><span class="mr-tag-name" data-no-i18n>${esc(chipAccount.label)}</span></span>` : '';
  const picked = rowPicked(m);
  const who = person.name || person.address || fromLabel;
  const archive = refileFor(m, 'archive');
  const snooze = snoozeMenuItems(m, 0, 0)[0];
  const unread = rowUnread(m);
  const acts = [
    archive && !archive.here ? rowActBtn('archive', 'archive', 'Move to Archive') : '',
    rowActBtn('delete', 'trash', 'Delete'),
    rowActBtn('read', unread ? 'mail-open' : 'mail', unread ? 'Mark as read' : 'Mark as unread'),
    snooze ? rowActBtn('snooze', 'snooze', snooze.label === 'Un-snooze' ? 'Un-snooze' : 'Snooze') : '',
    rowActBtn('more', 'chevron-down', 'More'),
  ].join('');
  const preview = String(m.preview || '').trim();
  li.classList.add('mr');
  li.innerHTML = `
    <span class="mr-dot" aria-hidden="true"></span>
    <button type="button" class="mr-av" style="--av:${escAttr(avatarColor(person.address || person.name))}" aria-pressed="${picked}"
      title="${escAttr(I18n.t('Select'))}" aria-label="${escAttr(I18n.t('Select'))}"><span class="mr-ini" data-no-i18n>${esc(avatarInitials(person.name, person.address))}</span>${iconHtml('check', 'mr-check')}</button>
    <div class="mr-body">
      <div class="mr-l1">
        <span class="mr-from" data-no-i18n${fromTitle ? ` title="${escAttr(fromTitle)}"` : ''}>${esc(isOutgoing ? fromLabel : who)}</span>
        <span class="mr-time" title="${escAttr(fmtDate(m.date, { long: true }))}">${esc(fmtListTime(m.date))}</span>
        <span class="mr-acts">${acts}</span>
      </div>
      <div class="mr-l2">
        <span class="m-subject mr-sub" data-no-i18n title="${escAttr(m.subjectOriginal || shownSubject(m.subject))}">${acctLabel}${rowFolderHtml(m)}${Returned.markHtml(m)}${draftMarkHtml(m)}${answerMarkHtml(m)}${esc(shownSubject(m.subject))}</span>
        ${isThreadRow(m) ? `<span class="m-thread mr-stack" title="${escAttr(I18n.t('Messages in this conversation'))}">${m.threadCount}</span>` : ''}
        ${m.hasAttachment ? `<span class="mr-clip" title="${escAttr(I18n.t('Has attachment'))}">${iconHtml('attachment')}</span>` : ''}
        ${starBtnHtml(m)}
        ${tag ? `<span class="mr-tag-inline">${tag}</span>` : ''}
      </div>
      ${preview ? `<div class="mr-l3"><span class="mr-snip" data-no-i18n>${esc(preview)}</span>${tag}</div>` : ''}
    </div>`;
  // The tag is drawn twice on purpose: on the preview line, and inline after
  // the subject for preview-compact (which hides that line) or a row without
  // any preview. app.css shows exactly one, so switching between the two
  // preview layouts needs no repaint.
  li.querySelector('.mr-av').addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.shiftKey && !isMobileViewport()) pickRangeTo(m); else toggleRowPicked(li, m);
  });
  li.querySelector('.mr-acts').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    e.stopPropagation();
    const r = b.getBoundingClientRect();
    switch (b.dataset.act) {
      case 'archive': quickRefile(m, 'archive'); break;
      case 'delete': quickDelete(m); break;
      case 'read': quickToggleRead(m); break;
      case 'snooze': openSnoozeMenu(m, r.left, r.bottom + 4); break;
      case 'more': showMessageMenu(m, r.left, r.bottom + 4); break;
    }
  });
}

/** What every message row does, whichever layout drew it: open on click,
 *  Shift/Ctrl selection, the star, the context menu, long press and swipe. */
function bindRowCommon(li, m) {
  Returned.bindRow(li, m);
  li.querySelector('.m-star')?.addEventListener('click', (e) => { e.stopPropagation(); toggleRowStar(m); });
  // The checkbox is only ever visible (see CSS) while state.selectMode is
  // on, so a click on it always means "toggle this row's selection" — no
  // separate listener needed, it's covered by the row-level one below via
  // bubbling. Marking as read/unread moved to the select-mode toolbar
  // (batch action on whatever's selected) — there's no more per-row icon
  // for it, see #select-toolbar's #sel-read/#sel-unread.
  li.addEventListener('click', (e) => {
    // Shift+click takes everything between the last row clicked and this one —
    // click a message, hold Shift, click five below it, and all six are picked.
    // Checked BEFORE Ctrl so Ctrl+Shift+click means "extend", the way it does
    // everywhere else. Desktop only, for the same reason as Ctrl below.
    //
    // Unlike Ctrl+click this also works once select mode is already ON: that is
    // the whole point of it, extending a selection you have started rather than
    // ticking twenty rows one at a time.
    if (e.shiftKey && !isMobileViewport()) {
      pickRangeTo(m);
      return;
    }
    // Any click WITHOUT Shift is where the next range will start from — whether
    // it opens the message, Ctrl-picks it, or ticks it in select mode. That is
    // what makes "click one, Shift+click another" work without a separate
    // gesture to place the anchor.
    state.selectAnchorKey = rowKey(m);
    // Ctrl+click (Cmd on a Mac) picks rows out of the list without going to the
    // toolbar's ☑ first — the desktop convention, and what the drag-to-select
    // gesture's space is now free for (see .msg-list's user-select in app.css).
    // Desktop only: a touch screen has no modifier key, and a long press
    // already means something else on these rows.
    //
    // In select mode a click ticks the row instead. Every message of the
    // conversation goes in or out together — state.selected is a flat set of
    // row keys and every batch action reads it as one (batchOp), so nothing
    // downstream needs to know threads exist. toggleRowPicked does both.
    if ((multiSelectClick(e) && !state.selectMode && !isMobileViewport()) || state.selectMode) {
      toggleRowPicked(li, m);
      return;
    }
    openMessage(m);
  });
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); showMessageMenu(m, e.clientX, e.clientY); });
  bindLongPress(li, (x, y) => showMessageMenu(m, x, y));
  bindSwipe(li, m);
  return li;
}

/**
 * Every message row currently ON SCREEN, in the order it is shown.
 *
 * Read back out of the DOM rather than re-deriving it from state.messages and
 * sortMessages(): a range means "everything between these two AS DISPLAYED",
 * and the list on screen is the only thing that knows that for certain — a
 * second opinion computed from the array would silently disagree the moment the
 * two ever drifted (a sort change, a row the list chose not to draw).
 */
function renderedRows() {
  const byKey = messagesByKey();
  return [...$('#msg-list').querySelectorAll('.msg-row')]
    .map((li) => byKey.get(li.dataset.key))
    .filter(Boolean);
}

/**
 * Shift+click: add every row between the anchor (see state.selectAnchorKey) and
 * `m` to the selection, both ends included.
 *
 * Additive, and the anchor deliberately does NOT move: a second Shift+click
 * extends the same range further instead of replacing it, so the gesture can
 * only ever grow a selection. File-manager behaviour would re-cut the range
 * from the anchor and drop whatever fell outside it — which, in a mailbox, is
 * one mis-aimed click away from silently unpicking messages you had already
 * chosen to delete.
 *
 * Whole conversations go in together (rowKeys), exactly as a plain select-mode
 * click does — state.selected is a flat set of row keys and nothing downstream
 * knows threads exist.
 *
 * @returns {boolean} false if there is no usable anchor in the current list,
 *   which is the caller's cue to treat the click as an ordinary Ctrl+click.
 */
function selectRangeTo(m) {
  if (state.selectAnchorKey == null) return false;
  const rows = renderedRows();
  const to = rows.findIndex((r) => rowKey(r) === rowKey(m));
  const from = rows.findIndex((r) => rowKey(r) === state.selectAnchorKey);
  // An anchor left over from another folder or an earlier page simply isn't
  // here any more — no range to draw, rather than a wrong one.
  if (to < 0 || from < 0) return false;
  const [a, b] = from <= to ? [from, to] : [to, from];
  for (let i = a; i <= b; i++) for (const k of rowKeys(rows[i])) state.selected.add(k);
  return true;
}

/** Shift+click on a row or on its avatar: the range from the anchor to `m`. */
function pickRangeTo(m) {
  // No anchor in this list (first click after a folder switch, or one left
  // behind on another page) — nothing to draw a range from, so fall back to
  // exactly what Ctrl+click would have done with this row.
  if (!selectRangeTo(m)) {
    for (const k of rowKeys(m)) state.selected.add(k);
    state.selectAnchorKey = rowKey(m);
  }
  // setSelectMode re-renders (and never clears the set on the way IN), so
  // the newly-picked rows come back already ticked; once it is already on,
  // a plain renderList does the same job. Either way the "X selected" count
  // follows, since renderList ends by updating it.
  if (state.selectMode) repaintRows(); else setSelectMode(true);
}

/**
 * Is this click the "add to a selection" gesture?
 *
 * Ctrl everywhere except a Mac, where Ctrl+click IS the right-click gesture and
 * would fire the row's context menu at the same time — there it is Cmd, which
 * is that platform's multi-select modifier anyway.
 */
const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
function multiSelectClick(e) {
  return IS_MAC ? e.metaKey : e.ctrlKey;
}

function rowClassName(m) {
  // The keyboard cursor rides on top of every other row state — it says where
  // the next j/k/Del will land, which matters most precisely when the row is
  // also selected or open.
  const key = rowKey(m);
  const cursor = state.cursorKey != null && state.cursorKey === key ? ' cursor' : '';
  return 'msg-row' + (isPreviewLayout() ? ' mr' : '') + (rowUnread(m) ? ' unread' : '') + (key === state.openKey ? ' selected' : '') + (m.deleted ? ' deleted' : '') + (Returned.isPinned(m) ? ' returned' : '') +
    (state.selectMode && rowPicked(m) ? ' picked' : '') + cursor;
}

/**
 * The folder a conversation should be read against: the one being LISTED, not
 * the one the row's newest message happens to sit in.
 *
 * A row in the Inbox whose newest message is a reply YOU sent carries
 * `folder: 'Sent'` — it IS that message. Asking the server for the thread with
 * that folder scoped it to [Sent, Sent] and produced a stack of nothing but
 * your own messages, in conversations that plainly had two sides. The server
 * scopes the count the same way (see threadScopeFolders there), so the two have
 * to be given the same folder or the row's number and its stack disagree.
 *
 * Smart folders ('__SENT__', the unified inbox) aren't real paths the server
 * can scope to, so those fall back to the row's own folder.
 */
function listedFolderFor(m) {
  const f = state.currentFolder;
  if (!f || f.startsWith('__') || state.currentAccount === 'all') return m.folder || f;
  return f;
}

/** The `scope` an /api/messages or /api/unified call should carry, or undefined
 *  for the ordinary cached read. Only ever set while a search is active — a
 *  scoped sweep of nothing is just a slow way to list a folder. A search as it is
 *  typed is after the whole mailbox; 'here' keeps it to the folder on screen. */
function searchScopeParam() {
  if (!state.query || state.searchScope === 'here') return undefined;
  return state.searchScope === 'folder' ? 'mailbox' : state.searchScope;
}

/** Do the results come from more folders than the one on screen? */
function resultsSpanFolders() {
  return showsSubfolders() || !!state.query && ['mailbox', 'folders', 'folders-live', 'account', 'starred', 'headers', 'offline'].includes(state.searchScopeUsed);
}

/** Runs the search on screen again: 'folder-live' is this folder as the mail server
 *  has it, 'account' every folder there with the text of the messages, 'here' only
 *  this folder, 'folder' the mailbox again. */
function widenSearch(scope) {
  state.searchScope = scope;
  // The sweep is a live SEARCH per folder and can genuinely take seconds, so
  // say so where the results are rather than leaving the old ones sitting
  // there looking current.
  if (scope !== 'here' && scope !== 'folder') $('#msg-list').innerHTML = listLoadingHtml(I18n.t('Searching the server…'));
  loadMessages();
}

/**
 * The line above a list that covers only part of its folder (state.covered, from
 * the server): a search, or an order other than "newest first", reaches as far as
 * the messages kept here, and page one of either looks the same as if it had seen
 * them all. With a way to the rest: for a search the mail server is asked, for a
 * sorted list it is the setting that says how much is kept.
 */
function coverageNote() {
  const c = state.covered;
  if (!c || state.listLocal || state.searching || !state.messages.length) return null;
  const fill = (text) => esc(I18n.t(text).replace('{held}', c.held.toLocaleString(I18n.lang())).replace('{total}', c.total.toLocaleString(I18n.lang())));
  const cached = ['cache', 'index'].includes(state.searchScopeUsed);
  const searched = !!state.query && cached;
  const li = document.createElement('li');
  li.className = 'msg-list-note list-coverage';
  const [label, act] = searched
    ? (state.currentAccount === 'all' ? ['Search everywhere', () => widenSearch('account')] : ['Search the whole folder', () => widenSearch('folder-live')])
    : (cached && Number(state.settings.syncBackfillLimit) < 5000 ? ['Keep more messages', openKeptSetting] : []);
  li.innerHTML = `<span>${fill(searched ? 'Only the newest {held} of {total} messages were searched.' : 'Only the newest {held} of {total} messages are sorted here.')}</span>
    ${label ? `<button type="button" class="link-btn">${esc(I18n.t(label))}</button>` : ''}`;
  if (label) $('.link-btn', li).addEventListener('click', act);
  return li;
}
/** Settings, at the field that says how many messages of a folder are kept here. */
async function openKeptSetting() {
  await Settings.open('general');
  const field = $('#s-backfill');
  field?.scrollIntoView({ block: 'center' });
  field?.focus({ preventScroll: true });
}
function paintCoverageNote() {
  const ul = $('#msg-list');
  $('.list-coverage', ul)?.remove();
  const note = coverageNote();
  if (note) ul.prepend(note);
}

/**
 * The line under a search's results explaining what was actually searched, and
 * offering the rest.
 *
 * This exists because the default answer is a narrow one and never said so: an
 * ordinary search reads the local cache, which holds each folder's newest
 * `syncBackfillLimit` messages and indexes only their subject, sender and
 * recipients. On a mailbox with 19 000 messages and a 500-message window, "two
 * results" can look like the whole truth. The link asks the SERVER instead:
 * every folder of the account — All Mail where the provider has one, which is
 * the only place archived Gmail lives — matching message bodies too.
 *
 * It says what the server reports it actually DID (state.searchScopeUsed), not
 * what was asked for, because those come apart in the case that matters most: a
 * `body:` term is answered live over the folder's entire history even at the
 * default scope. Claiming "only recently cached mail was searched" there sent a
 * real investigation off after the cache when the thing actually missing was a
 * message sitting one folder over, filed there by a rule. Whatever was searched,
 * the line now names the boundary the results stop at.
 */
const SEARCH_SCOPE_TEXT = {
  account: 'Searched the whole account on the server.',
  starred: 'Searched every folder on the server for starred mail.',
  folder: 'Searched this whole folder on the server, not just cached mail.',
  inboxes: "Searched each account's inbox on the server, not just cached mail.",
  // in: — the folders the query names, whatever view it was typed in.
  folders: 'Searched the chosen folders, by subject, sender and recipients.',
  'folders-live': 'Searched the chosen folders on the server, including message text.',
  cache: 'Only recently cached mail was searched, by subject and sender.',
  // The index covers whole messages, but only the ones whose content is cached
  // — a shallower window than the envelope cache above, not a deeper one. So
  // this says what was read rather than implying the whole mailbox, and keeps
  // the escalation link for the mail that sits behind that window.
  index: 'Searched inside recently cached messages, including their text.',
  offline: 'Searched the mail saved on this device, including its text.',
  mailbox: 'Searched all folders except Trash and Spam, by subject, sender and recipients.',
  // The search index (server/mailIndex.js): every message there is, but only the
  // lines of the list, never the text.
  headers: 'Searched all mail, by subject, sender and recipients.',
  'folder-headers': 'Searched this whole folder, by subject, sender and recipients.',
  subfolders: 'Searched this folder and its subfolders, by subject, sender and recipients.',
};

/** The query without its limit to the subject line, or null if it has none. That
 *  limit is easily set without meaning it: "Subject" is just one of the fields of the
 *  search panel, and the results then look as if nothing else was ever searched. */
function withoutSubjectLimit(query) {
  let limited = false;
  const q = SearchSyntax.rewrite(query, (t) => {
    if (t.field !== 'subject' || t.sign === '-') return undefined;
    limited = true;
    return t.sign + (t.quoted ? `"${t.text}"` : t.text);
  });
  return limited ? q : null;
}
function searchWholeMail(query) {
  $('#search-input').value = query;
  updateSearchClearBtn();
  state.query = query;
  if (state.savedSearchId) { state.savedSearchId = null; paintSidebarActive(); }
  widenSearch('account');
}

function searchScopeRow() {
  if (!state.query || state.searching) return null;
  const li = document.createElement('li');
  li.className = 'search-scope-row';
  const { filenames = [], sizes = [], folders = [], incomplete = false, notAnswered = [], indexing = null, cutOff = '' } = state.searchGaps || {};
  const gap = (text, names = [], tip = '') => `<span class="search-scope-gap"${tip ? ` title="${escAttr(I18n.t(tip))}"` : ''}>${
    esc(I18n.t(text))}${names.length ? ` <span data-no-i18n>${esc(names.join(', '))}</span>` : ''}</span>`;
  // A filetype: search cannot reach a Microsoft or Exchange account — those
  // backends report only whether a message HAS attachments, never their names
  // (server/searchQuery.js#ATTACHMENT_FIELDS). Saying which ones were left out
  // is the difference between an incomplete answer and a misleading one.
  const unlimited = state.listLocal ? null : withoutSubjectLimit(state.query);
  const gaps = [
    cutOff ? gap(cutOff) : '',
    unlimited ? gap('Only the subject line was searched.') : '',
    notAnswered.length ? gap('No answer from:', notAnswered) : '',
    indexing ? gap(I18n.t('The search index is still being built ({done} of {of} folders); until then a search takes longer.')
      .replace('{done}', indexing.done).replace('{of}', indexing.of)) : '',
    folders.length ? gap('No such folder:', folders) : '',
    filenames.length ? gap('Not searched by filename:', filenames, state.listLocal ? '' : 'These accounts report only that a message has attachments, never their filenames.') : '',
    sizes.length ? gap('Not searched by size:', sizes, state.listLocal ? '' : 'These accounts do not report the size of a message in the list. Searching on the server covers them.') : '',
    incomplete ? gap('Only the newest 1,000 messages of each folder were checked.') : '',
  ].join('');
  // 'account' and 'starred' already span every folder there is to span — there
  // is nothing left to escalate to, so they get the line without the button.
  const used = state.searchScopeUsed || 'cache';
  const whole = unlimited ? `<button type="button" class="link-btn" id="search-whole">${esc(I18n.t('Search the whole message'))}</button>` : '';
  const wire = () => {
    $('#search-save', li).addEventListener('click', saveCurrentSearch);
    $('#search-whole', li)?.addEventListener('click', () => searchWholeMail(unlimited));
  };
  if (used === 'account' || used === 'starred' || used === 'folders-live') {
    li.innerHTML = `<span>${esc(I18n.t(SEARCH_SCOPE_TEXT[used]))}</span>${gaps}
      ${whole}<button type="button" class="link-btn" id="search-save">${esc(I18n.t('Save this search'))}</button>`;
    wire();
    return li;
  }
  // Limited to the subject line, there is no text to look at in addition.
  const inAllMail = !!unlimited && ['headers', 'folders', 'mailbox'].includes(used);
  const everywhere = inAllMail ? '' : `<button type="button" class="link-btn" id="search-everywhere">${esc(I18n.t(['headers', 'mailbox'].includes(used) || queryNamesFolders(state.query) ? 'Search message text too' : 'Search everywhere'))}</button>`;
  // All mail or just this folder: one step back and forth, both from the search index.
  const single = state.currentAccount !== 'all' && !String(state.currentFolder).startsWith('__');
  const narrow = used === 'mailbox' && single ? 'here' : ['folder-headers', 'subfolders'].includes(used) && state.searchScope === 'here' ? 'folder' : '';
  const step = narrow ? `<button type="button" class="link-btn" id="search-narrow">${esc(narrow === 'here'
    ? I18n.t('Only in “{folder}”').replace('{folder}', () => listTitleInfo().title) : I18n.t('Search all folders'))}</button>` : '';
  li.innerHTML = `<span>${esc(I18n.t(SEARCH_SCOPE_TEXT[used] || SEARCH_SCOPE_TEXT.cache))}</span>${gaps}
    ${whole}${step}${narrow === 'folder' ? '' : everywhere}
    <button type="button" class="link-btn" id="search-save">${esc(I18n.t('Save this search'))}</button>`;
  wire();
  $('#search-everywhere', li)?.addEventListener('click', () => widenSearch('account'));
  $('#search-narrow', li)?.addEventListener('click', () => widenSearch(narrow));
  return li;
}

function renderList() {
  // The Scheduled view is not backed by state.messages (see paintScheduled).
  // renderList() is what every open and close of the reading pane calls, so
  // without this the queue would be replaced by "No messages here" the moment
  // a queued message was opened.
  if (state.currentFolder === SCHEDULED_FOLDER) return paintScheduled();
  if (state.currentFolder === OUTBOX_FOLDER) return renderOutbox();
  if (state.currentFolder === SNOOZED_FOLDER) return paintSnoozed();
  if (state.currentFolder === FOLLOWUP_FOLDER) return paintFollowUps();
  // Their own lists, already on screen — repainting would refetch them every
  // time a message is opened or closed from them.
  if (state.currentFolder === TODAY_FOLDER || state.currentFolder === ATTACH_FOLDER) return;
  // The calendar draws itself into its own pane; renderList has nothing to do.
  if (inCalendar()) return;
  syncSelectionToList();
  const ul = $('#msg-list');
  Returned.columnsHome();
  ul.innerHTML = '';
  applyAccountColorStyle();
  $('#lh-chip').hidden = !state.messages.some((m) => rowAccount(m));
  updateSortHeader();
  // These rows were assembled on this device out of saved message headers, not
  // answered by the server (see loadMessages' offline branch). Say so where the
  // results are: "no matches" from a local search means "none among the mail
  // this device kept", which is a materially different statement, and one the
  // reader has to be told before they conclude a message isn't there.
  if (state.listLocal) {
    const note = document.createElement('li');
    note.className = 'msg-list-note';
    note.innerHTML = `${iconHtml('offline')}<span>${esc(I18n.t('Offline — showing only mail saved on this device.'))}</span>`;
    ul.appendChild(note);
  }
  if (state.searching) {
    if (!state.messages.length) { ul.innerHTML = searchingHtml(); return; }
    const note = document.createElement('li');
    note.className = 'msg-list-note search-progress';
    note.setAttribute('role', 'status');
    note.innerHTML = `<span class="list-spinner" aria-hidden="true"></span><span>${esc(searchingText())}</span>`;
    ul.appendChild(note);
  }
  if (!state.messages.length) {
    if (hasNoAccounts()) { renderNoAccountState(); return; }
    // What was loaded is gone (all of it filed away), but the list goes on.
    if (ListMore.hasMore()) { paintListEnd(); updateSelectToolbar(); return; }
    // Appended, not assigned: the offline note above it is part of the answer
    // — "nothing here" and "nothing here among what was saved" are different
    // sentences, and overwriting the list would leave only the first.
    // Emptied by a background task that is still at it: "All done" would be
    // one word too many.
    ul.appendChild(listEmptyRow(state.listPending
      ? { title: 'Working on it', text: 'What was here is being handled in the background.', icon: 'check' } : {}));
    const emptyScopeRow = searchScopeRow();
    if (emptyScopeRow) ul.appendChild(emptyScopeRow); // "nothing found" is exactly when the wider search is worth offering
    paintListEnd();
    updateSelectToolbar();
    return;
  }
  paintCoverageNote();
  ul.appendChild(rowsWithHeads(sortMessages(state.messages)));
  Returned.frame(ul);
  const scopeRow = searchScopeRow();
  if (scopeRow) ul.appendChild(scopeRow);
  paintListEnd();
  updateSelectToolbar();
  listPainted = true;
  // The keyboard cursor is a class on a row and the list is rebuilt often —
  // shortcuts.js listens for this rather than renderList knowing about it.
  document.dispatchEvent(new CustomEvent('hmelj:list-rendered'));
  syncReadingChrome();
}

/** The heading a row stands under: { of: 'read' | 'day', g }, or null for none. */
function rowGroup(m) {
  if (Returned.isPinned(m)) return null; // above every group, see Returned.frame
  if (unreadFirstActive()) return inUnreadGroup(m) ? 'unread' : 'read';
  return dayGroupsActive() ? dayGroupOf(m.date) : null;
}

/** Rows with their headings in between; `after` is the row they follow on. */
function rowsWithHeads(list, after = null) {
  const out = document.createDocumentFragment();
  const head = unreadFirstActive() ? groupHeadRow : dayHeadRow;
  let group = after && rowGroup(after);
  for (const m of list) {
    const g = rowGroup(m);
    if (g !== null && g !== group) { out.appendChild(head(g)); group = g; }
    out.appendChild(buildRow(m));
  }
  return out;
}

/** The next part of the list has come in (listMore.js) and is in state.messages
 *  already. Only its rows are built, so that the thousandth one costs no more than
 *  the first. */
function appendRows(more) {
  const ul = $('#msg-list');
  const sorted = sortMessages(state.messages);
  const at = sorted.length - more.length;
  const added = new Set(more);
  if (!listPainted || !at || !$('li[data-key]', ul) || !sorted.slice(at).every((m) => added.has(m))) {
    // They do not simply go below what is there (a row held in its place).
    const top = ul.scrollTop;
    renderList();
    ul.scrollTop = top;
    return;
  }
  syncSelectionToList();
  const end = $$('#msg-list > :is(.search-scope-row, .list-end-row)')[0] || null;
  ul.insertBefore(rowsWithHeads(sorted.slice(at), sorted[at - 1]), end);
  if (unreadFirstActive()) $('.msg-group-head[data-group="unread"]', ul)?.replaceWith(groupHeadRow('unread'));
  paintListEnd();
  updateSelectToolbar();
  syncReadingChrome();
}

/** "All done" — the empty list, with a check mark rather than a shrug. A
 *  search that found nothing says that instead: "all done" would be a lie.
 *  The special views (Snoozed, Scheduled, …) pass their own sentence. */
function listEmptyRow({ title = null, text = null, icon = null } = {}) {
  const searching = !!state.query;
  const li = document.createElement('li');
  li.className = 'list-empty';
  const t = title ?? (text ? '' : (searching ? 'Nothing found' : 'All done'));
  li.innerHTML = `${iconHtml(icon || (searching ? 'search' : 'check'), 'list-empty-icon')}
    ${t ? `<div class="list-empty-title">${esc(I18n.t(t))}</div>` : ''}
    <div class="list-empty-text">${esc(I18n.t(text || (searching ? 'No message matches this search.' : 'No messages here right now.')))}</div>`;
  return li;
}

/** A list that could not be loaded: the reason, in the danger colour, where
 *  the rows would be. */
function listErrorHtml(message) {
  return `<li class="list-error">${iconHtml('wifi-off')}<span>${esc('Error: ' + message)}</span></li>`;
}

/** The "Loading…" placeholder of the list, as one element so every view
 *  shows the same thing while it waits. */
function listLoadingHtml(text = 'Loading…') {
  return `<li class="msg-list-loading"><span class="list-spinner" aria-hidden="true"></span><span>${esc(I18n.t(text))}</span></li>`;
}

/** Applies the chosen row-density layout (table/small/compact/comfort/wide)
 * to #msg-list-pane via a data-layout attribute the CSS keys off. "table"
 * (single-line columns) can't fit a narrow phone screen, so on a mobile
 * viewport it's shown as "compact" instead — same override the CSS used to
 * apply unconditionally before Layout became a user choice. Re-run on every
 * crossing of the mobile breakpoint (see the matchMedia listener below) so
 * resizing the window or rotating a device keeps this correct live. */
function applyListLayout() {
  const saved = state.settings.listLayout;
  const chosen = LIST_LAYOUTS.some(([id]) => id === saved) ? saved : 'preview';
  const effective = (chosen === 'table' && isMobileViewport()) ? 'compact' : chosen;
  const pane = $('#msg-list-pane');
  const before = pane.dataset.layout;
  pane.dataset.layout = effective;
  // The preview rows and the classic ones are different markup (buildRow), and
  // so are their day headings — a switch between the two families has to
  // repaint what is on screen. Not on the very first call (before anything was
  // listed), which would paint an empty "All done" ahead of the real list.
  const family = (l) => String(l || '').startsWith('preview');
  if (before && listPainted && (family(before) !== family(effective) || (before !== effective && state.returnedTotal))) renderList();
  // To or from the Table layout with a column chosen: another order, other rows.
  if (before && listPainted && before !== effective && [before, effective].includes('table')
    && !ListSort.isDefault(ListSort.parse(state.settings.sortBy, state.settings.sortDir))) loadMessages();
}
/** Set once a list has been drawn at all — see applyListLayout. */
let listPainted = false;
matchMedia('(max-width: 900px)').addEventListener('change', () => { if (state.settings) { applyListLayout(); SinglePane.sync(); if (listPainted) paintListEnd(); } });

/** Settings › accountColorStyle, as a data attribute app.css keys off. The
 *  colour itself rides on each row as --acct (see buildRow). */
function applyAccountColorStyle() {
  $('#msg-list-pane').dataset.acctStyle = state.settings?.accountColorStyle || 'chip';
}

/** "Unread · 3" / "Read" — the heading over each half of an unread-first list. */
function groupHeadRow(group) {
  const li = document.createElement('li');
  li.className = 'msg-group-head';
  li.dataset.group = group;
  const n = group === 'unread' ? Returned.rest(state.messages).filter(rowUnread).length : 0;
  li.textContent = group === 'unread' ? `${I18n.t('Unread messages')} · ${n}` : I18n.t('Read messages');
  return li;
}

/** Mirrors the per-tab list filters onto their buttons. Needed
 *  wherever the state changes without a click on the button itself (the
 *  sidebar rows, opening a saved search). */
function syncFilterButtons() {
  paintFilterButtons();
  paintSubfoldersChip();
  paintSidebarActive();
}

function paintFilterButtons() {
  const unarchived = $('#btn-unarchived-only');
  if (unarchived) unarchived.hidden = !unarchivedPossible();
  const none = !state.unreadOnly && !state.starredOnly && !state.attachOnly && !showsUnarchived();
  for (const [id, on] of [['btn-filter-all', none], ['btn-unread-only', state.unreadOnly],
    ['btn-starred-only', state.starredOnly], ['btn-attach-only', state.attachOnly], ['btn-unarchived-only', showsUnarchived()]]) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('active', !!on);
    btn.setAttribute('aria-pressed', String(!!on));
  }
}


/** Signature of {uid, seen, flagged, deleted} per message, order-sensitive —
 * used to detect "nothing actually changed" so a silent background refresh
 * can skip touching the DOM entirely instead of causing a visible flash. */
function messagesSignature(list) {
  // Every per-message bit a row DRAWS has to be in here. reconcileMessages()
  // returns early when this is unchanged, so a state the signature omits stays
  // invisible until something forces a full reload — which is exactly what
  // happened to the reply/forward marker before answered/forwarded were added.
  return list.map((m) => `${m.uid}:${m.seen ? 1 : 0}:${m.flagged ? 1 : 0}:${m.deleted ? 1 : 0}:${m.answered ? 1 : 0}:${m.forwarded ? 1 : 0}:${m.threadCount || 1}:${m.threadUnseen || 0}:${m.threadFlagged ? 1 : 0}:${(m.archivedIn || []).join('|')}:${Returned.sig(m)}`).join(',');
}

/** Far down in the list, a message that arrives at its top must not push what is being
 *  read out of place. Browsers see to that themselves, except for Safari. */
function holdListPlace(ul) {
  if (ul.scrollTop < 5 || !ul.clientHeight || CSS.supports('overflow-anchor', 'auto')) return () => {};
  const edge = ul.getBoundingClientRect().top;
  const first = $$('#msg-list > li[data-key]').find((li) => li.getBoundingClientRect().bottom > edge);
  if (!first) return () => {};
  const { key } = first.dataset;
  const y = first.getBoundingClientRect().top;
  return () => {
    const li = $$('#msg-list > li[data-key]').find((x) => x.dataset.key === key);
    if (li) ul.scrollTop += li.getBoundingClientRect().top - y;
  };
}

/** A fresh answer, in the objects the rows on screen are bound to: a row that stays goes
 *  on acting on the message in state.messages, not on a copy from before. */
function sameObjects(messages) {
  const held = new Map(state.messages.map((m) => [rowKey(m), m]));
  return messages.map((m) => {
    const old = held.get(rowKey(m));
    if (!old || old === m) return m;
    for (const k of Object.keys(old)) if (!(k in m)) delete old[k];
    return Object.assign(old, m);
  });
}

/** After one or some of the rows changed (read, ticked, opened, deleted): the list on
 *  screen is brought in line instead of being built anew, which takes seconds once
 *  thousands of rows have been scrolled in. */
function repaintRows() {
  const own = String(state.currentFolder).startsWith('__') && state.currentFolder !== '__SENT__';
  if (own || state.searching || inCalendar()) { renderList(); return; }
  patchList();
  document.dispatchEvent(new CustomEvent('hmelj:list-rendered'));
}

/** In-place keyed diff against the currently-rendered list — for silent
 * background refreshes (see pollSyncStatus) and repaintRows. Unlike renderList(),
 * this never wipes #msg-list: existing rows for keys still present get
 * patched (read/flag/deleted state, position), rows for keys no longer
 * present are removed, and only genuinely new rows get freshly built.
 * Nothing here should be visible as a flash for an unaffected row. */
function patchList() {
  // The unread-first headings carry a count and move with every read/unread
  // change; repaint instead (still only when the signature says something
  // changed — see reconcileMessages).
  if (unreadFirstActive()) { renderList(); return; }
  const ul = $('#msg-list');
  $('#lh-chip').hidden = !state.messages.some((m) => rowAccount(m));
  updateSortHeader();
  Returned.unframe(ul);
  const sorted = sortMessages(state.messages);
  if (!sorted.length || !listPainted) { renderList(); return; }
  syncSelectionToList();
  const hold = holdListPlace(ul);
  const existing = new Map($$('#msg-list > li[data-key]').map((li) => [li.dataset.key, li]));
  // Day headings are keyed by their group, so a heading that stays on screen
  // is the same element and is moved rather than rebuilt.
  const heads = new Map($$('#msg-list > li.msg-day-head').map((li) => [li.dataset.group, li]));
  const byDay = dayGroupsActive();
  const kept = new Set();
  const keptHeads = new Set();
  let prev = null;
  let group = null;
  const place = (li) => {
    const want = prev ? prev.nextSibling : ul.firstChild;
    if (want !== li) ul.insertBefore(li, want);
    prev = li;
  };
  // The note about what the list covers leads it, whatever is reordered under it.
  const note = $('.msg-list-note', ul);
  if (note) place(note);
  for (const m of sorted) {
    if (byDay && !Returned.isPinned(m)) {
      const g = dayGroupOf(m.date);
      if (g !== group) {
        group = g;
        keptHeads.add(g);
        place(heads.get(g) || dayHeadRow(g));
      }
    }
    const key = rowKey(m);
    kept.add(key);
    let li = existing.get(key);
    if (li && li.dataset.sig === rowSig(m)) {
      // Nothing it draws has changed — only the row states that live in its
      // class (open, picked, keyboard cursor) can have moved.
      li.className = rowClassName(m);
      const cb = li.querySelector('.cb input'); if (cb) cb.checked = rowPicked(m);
      li.querySelector('.mr-av')?.setAttribute('aria-pressed', String(rowPicked(m)));
    } else {
      // New, or something it draws changed (read, star, a reply, the count of
      // a conversation that just grew): rebuild just this row, in place.
      const fresh = buildRow(m);
      if (li) li.replaceWith(fresh);
      li = fresh;
    }
    place(li);
  }
  for (const [key, li] of existing) if (!kept.has(key)) li.remove();
  for (const [g, li] of heads) if (!keptHeads.has(g)) li.remove();
  Returned.frame(ul);
  // The search footer and the end of the list aren't keyed rows, so the diff above
  // leaves them alone — but they have to stay LAST once rows have moved.
  const scopeRow = $('.search-scope-row', ul);
  if (scopeRow) ul.appendChild(scopeRow);
  $('.list-empty', ul)?.remove();
  $('.msg-list-loading', ul)?.remove();
  hold();
  paintListEnd();
  updateSelectToolbar();
  syncReadingChrome();
}

/* ---------- the end of the list ----------
 * There are no pages: scrolling loads more (listMore.js). The last line says that more
 * is on its way, or how many there were. A list with the whole width to itself also
 * has its number in the header, where it can be read without scrolling to the end. */
let listEndRow = null;

/** How much of a folder a list can reach at all, as {held, total, threads}, or null when
 *  that is everything: only until the index has read the folder (server/mailIndex.js),
 *  and with conversations on, which are put together from the newest messages. */
function listCutOf(data) {
  if (data.kept) return { ...data.kept, threads: true };
  return data.realTotal != null && data.realTotal > data.total ? { held: data.total, total: data.realTotal } : null;
}

const LONG_LIST = 300;
/** With many rows the browser leaves out what is far off screen (.long in app.css): laying
 *  out thousands of them again each time the list comes back would take seconds. How tall
 *  such a row is it is told from the ones on screen. */
function sizeLongList(ul) {
  const rows = ul.querySelectorAll(':scope > li.msg-row');
  const long = rows.length > LONG_LIST;
  if (long && !ul.classList.contains('long')) {
    const tall = [...rows].slice(0, 25).map((li) => li.offsetHeight).sort((a, b) => a - b)[12];
    if (!tall) return; // hidden just now, nothing to measure
    ul.style.setProperty('--row-tall', `${tall}px`);
  }
  ul.classList.toggle('long', long);
}

function paintListEnd() {
  const ul = $('#msg-list');
  if (!ul) return;
  sizeLongList(ul);
  const attachments = state.currentFolder === ATTACH_FOLDER && !!$('.att-bar', ul);
  const mail = ListMore.ready() && !!$('li[data-key]', ul);
  const total = attachments ? attachView.total : mail ? listTotal() : 0;
  const unit = attachments ? '{n} attachments' : state.settings?.conversationView && !state.query && !state.unreadOnly && !state.starredOnly && !state.attachOnly && !showsSubfolders() ? '{n} conversations' : '{n} messages';
  const text = total > (attachments ? 50 : ListMore.size()) ? I18n.t(unit).replace('{n}', total.toLocaleString(I18n.lang())) : '';
  const slot = $('#list-count');
  if (slot) { slot.textContent = SinglePane.active() && !isMobileViewport() ? text : ''; slot.hidden = !slot.textContent; }

  const row = listEndRow ||= Object.assign(document.createElement('li'), { className: 'list-end-row' });
  const more = attachments ? attachView.items.length < attachView.total : ListMore.hasMore();
  const cut = mail && !more ? state.listCut : null;
  const kind = more ? (ListMore.failed() && !attachments ? 'failed' : 'more') : cut ? 'cut' : text ? 'end' : '';
  const sig = `${kind}|${text}|${cut ? cut.held + '/' + cut.total : ''}|${I18n.lang()}`;
  if (row.dataset.sig !== sig) {
    row.dataset.sig = sig;
    row.setAttribute('role', 'status');
    const n = (x) => x.toLocaleString(I18n.lang());
    row.innerHTML = kind === 'more' ? `<span class="list-spinner" aria-hidden="true"></span><span>${esc(I18n.t('Loading more…'))}</span>`
      : kind === 'failed' ? `<span>${esc(I18n.t('The rest of the list could not be loaded.'))}</span> <button type="button" class="link-btn">${esc(I18n.t('Try again'))}</button>`
        : kind === 'cut' ? `<span>${esc(I18n.t(cut.threads ? 'Conversations cover the newest {held} of {total} messages. The list goes back further without conversation view.' : 'The newest {held} of {total} messages. Hmelj is still reading the older ones.').replace('{held}', n(cut.held)).replace('{total}', n(cut.total)))}</span>`
          : `<span>${esc(text)}</span>`;
    $('button', row)?.addEventListener('click', () => ListMore.load().then(() => ListMore.check()));
  }
  row.hidden = !kind;
  if (ul.lastElementChild !== row) ul.appendChild(row);
  ListMore.check();
}

/* ---------- installed PWA: hardware/gesture back button ----------
 * An installed standalone PWA has no visible browser back button/toolbar —
 * the only way "back" exists at all is the OS-level hardware button
 * (Android) or edge-swipe gesture (iOS), which by default either closes
 * the app outright or falls through to whatever real page history happens
 * to exist. Neither is right for a single-page app. Trapped instead via
 * the History API so it always does exactly one of three things, in
 * priority order: close an open message (back to the list, wherever it
 * was scrolled to — see closeMessage), or leave a specific account's
 * folder view for "All inboxes," or — once there's nowhere left to
 * collapse — nothing at all, never falling through to actually exiting.
 * Scoped to standalone/installed mode (display-mode matchMedia, plus the
 * older iOS navigator.standalone) OR a mobile-width viewport — a phone's
 * hardware/gesture back button is expected to step through in-app state
 * either way, installed or a plain browser tab, since there's no other
 * "back" affordance visible on a phone screen at all. A DESKTOP browser tab
 * is deliberately excluded unless standalone: there the browser's own
 * back button already gives an obvious, expected way back to wherever the
 * user came from, and trapping that too would be actively hostile. */
function isStandalonePwa() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
function shouldTrapBackNav() {
  return isStandalonePwa() || isMobileViewport();
}

/**
 * Reclaiming Android's bottom 3-button nav bar for an installed PWA used to
 * be attempted here via a JS-triggered Element.requestFullscreen() call on
 * the first tap — removed after it turned out to actively backfire on real
 * devices: entering fullscreen that way could get visibly "stuck" (an
 * Android toast confirming fullscreen, but the nav bar still showing, with
 * no way back out short of reinstalling). The actual, documented fix is
 * declarative: manifest.webmanifest's "display" is now "fullscreen" instead
 * of "standalone" — that's what Chrome/Android honors for hiding the nav
 * bar on an installed PWA; a bare "standalone" declaration keeps more
 * system chrome around regardless of anything this page's own JS does.
 * Nothing else needed here — see manifest.webmanifest, the safe-area
 * handling right below (env(safe-area-inset-*)'s reliability is a related
 * but separate concern from nav-bar visibility), and, for the native
 * Android app shell (a separate project), its own WindowInsetsController-
 * based immersive mode, which doesn't share any of the web Fullscreen
 * API's unreliability since it controls system UI directly.
 */
/** Adds one history entry for hardware back to land on — every "deeper"
 * transition (opening a message, leaving "All inboxes" for a specific
 * account) calls this once. No-op outside a trapped context (see
 * shouldTrapBackNav). */
function navPush() {
  if (!shouldTrapBackNav()) return;
  history.pushState({ hmelj: true }, '', location.href);
}
/** Collapses exactly one level right now, whichever applies — returns
 * whether it actually did anything, so the popstate listener below knows
 * whether to re-arm the trap (nothing left to collapse, i.e. this press
 * would otherwise have fallen through to exiting) or leave things alone
 * (the entry the browser just landed on is already the correct trap for
 * the level above — see navPush's own call at that level). A single-
 * account setup never shows "All inboxes" as a real destination at all
 * (see renderAccounts), so its one folder view is treated as the floor too
 * — same as literal root would be for a multi-account one. */
function navCollapseOneLevel() {
  // Levels are checked outermost-first — literally in front-to-back screen
  // order — so each press dismisses whatever is actually on top and leaves
  // everything it was covering exactly where it was.
  //  0. An open menu — a submenu page first goes back to its parent, the
  //     root page closes (ctxMenuBack), one press per level.
  if (ctxMenu) { ctxMenuBack(); return true; }
  //     The composer's sender picker is on the same layer (fromPicker.js).
  if (FromPicker.isOpen()) { FromPicker.close(); return true; }
  //     So are its font, colour and emoji panels and the spelling suggestions.
  if (Compose.closePicker()) return true;
  //  1. A Dialog.* confirm/prompt (dismissed as a cancel — never as an
  //     implicit OK, so back can't confirm a delete no one meant to confirm).
  //     Also covers compose's own close prompt, which is why compose sits
  //     below this: back opens that prompt, and back again cancels it.
  if (Dialog.cancelTop()) return true;
  //  1a. The search options, which lie over the list and nothing else.
  if (AdvancedSearch.isOpen()) { AdvancedSearch.close(); return true; }
  //  1b. The theme picker — same look as a Dialog.* one, but built by hand
  //     (see showThemePicker), so Dialog's own stack doesn't know about it.
  //     It has no "apply" step to abandon: every swatch/color change is
  //     already saved and live, so back just dismisses it, same as its Close
  //     button.
  if ($('#theme-picker-backdrop')) { closeThemePicker(); return true; }
  //  2. The attachment viewer's full-screen overlay.
  if (AttachmentViewer.isOpen()) { AttachmentViewer.close(); return true; }
  //  3. Compose — via requestClose(), the same save/delete/cancel decision
  //     the X button and Escape go through, so a back press can never throw
  //     away an unsaved draft silently. A minimized compose deliberately
  //     isn't a level (see Compose.isOpen).
  if (Compose.isOpen()) { Compose.requestClose(); return true; }
  //  4. Settings — its own inner levels first (the Filters tab's editor
  //     collapses back to the filter list), then closes without saving, same
  //     as its own X button.
  if (Settings.isOpen()) { if (!Settings.collapseOneLevel()) Settings.close(); return true; }
  //  4a. The background tasks' list, which lies on top of whatever it was
  //     opened over.
  if (Tasks.isOpen()) { Tasks.closePanel(); return true; }
  //  4b. Mailbox analytics, likewise. A scan keeps running in the background
  //     if one is going; closing the page only stops watching it.
  if (Analytics.isOpen()) { Analytics.close(); return true; }
  //  5. The user menu — on a phone the More page, which Settings and
  //     analytics open on top of, so they close first (above) and this second.
  if (isUserMenuOpen()) { closeUserMenu(); return true; }
  //  6. The phone's folder sheet. Guarded on the viewport because outside the
  //     mobile breakpoint the sidebar is permanently visible furniture, not
  //     an overlay anyone can back out of.
  if (isSidebarSheetOpen()) { setSidebarOpen(false); return true; }
  //  7. …then in-page navigation proper: the open message, then a selection,
  //     then a search (back to the list it was asked over), then the calendar (back to the mail it was opened from, the bottom
  //     bar's other area), then back to where the app starts.
  if (state.openKey) { closeMessage(); return true; }
  if (state.selectMode) { setSelectMode(false); return true; }
  if (state.query) { endSearch(); return true; }
  if (inCalendar()) { openFolder('INBOX'); return true; }
  //     The last stop is the view the app starts with: the first account's
  //     Inbox.
  if (activeAccounts().length > 1) {
    const home = AccountSwitcher.home();
    if (state.currentAccount !== home) { switchAccount(home); return true; }
    if (home !== 'all' && state.currentFolder !== 'INBOX') { openFolder('INBOX'); return true; }
  }
  return false;
}
// Every press re-arms the trap, whether it closed something or not. Only some
// levels push an entry of their own when they open (a message, an account); a
// sheet, a menu or the More page does not, and if a press that closed one of
// those were allowed to use up an entry, the press after it would have none
// left to land on and would leave the app. One entry always stays in place,
// so the app is only ever left through the OS's own app switcher.
window.addEventListener('popstate', (e) => {
  // Another address was entered in the open app: not a press of Back.
  if (ViewUrl.onPopState(e)) return;
  // On a desktop there is one entry to come back from: the open message.
  if (!SinglePane.onPopState(e) && shouldTrapBackNav()) {
    navCollapseOneLevel();
    navPush();
  }
  // The entry just landed on brought back the address it had.
  ViewUrl.sync();
});

/**
 * Escape dismisses the topmost overlay — the keyboard's version of the back
 * key, and the same front-to-back order navCollapseOneLevel documents.
 *
 * The OVERLAY levels, and then a message that covers the list (it is one, in
 * the one-column mode). It does not carry on into in-page navigation the way
 * back does: switching account back to All inboxes, which is where that chain
 * ends, plainly is not what Escape means.
 *
 * Everything above Settings owns its own Escape already (Dialog, the theme
 * picker, the attachment viewer, compose — each with its own close semantics,
 * compose's being a save/discard prompt rather than a dismissal). This checks
 * for them and stands aside rather than closing two layers on one press. The
 * dialog case is also guarded at the source now — see dialog.js — since its
 * backdrop is gone by the time a bubbled event reaches here.
 */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if ($('.dialog-backdrop') || $('#theme-picker-backdrop')) return;
  if (AttachmentViewer.isOpen() || Compose.isOpen()) return;
  //  Settings collapses its inner levels first (the Filters tab's editor back
  //  to the filter list), exactly as the back key does.
  if (Settings.isOpen()) { if (!Settings.collapseOneLevel()) Settings.close(); return; }
  if (Analytics.isOpen()) { Analytics.close(); return; }
  if (isUserMenuOpen() || isSidebarSheetOpen()) return;
  // Not out of a field: Escape there belongs to the field (the search box).
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (SinglePane.showing()) { e.preventDefault(); closeMessage(); }
});
// Escape pressed with the caret inside the message, whose frame has its own
// document (messageFind.js passes it on when there is no find bar to close).
document.addEventListener('hmelj:frame-escape', () => {
  if (SinglePane.showing() && !ctxMenu && !document.querySelector('.dialog-backdrop')) closeMessage();
});

/** Native Android app shell's hardware back button hook (a separate project —
 * see its own MainActivity.kt's onBackCallback). isStandalonePwa() (display-mode:
 * standalone / navigator.standalone) never matches inside that app's own plain
 * WebView — it has no browser-driven "installed" concept at all — so the
 * pushState/popstate trap above never engages there. This exposes the same
 * underlying per-level collapse directly, sidestepping the whole push/pop
 * history mechanism (which isn't needed here — native calls this once per
 * hardware back press and acts on the true/false result itself), so whatever
 * overlay is on top closes first (dialog → attachment viewer → compose →
 * Settings → user menu → sidebar), then a message open closes to the list,
 * then a specific account backs out to "All inbox", exactly like the PWA trap
 * above, before native's own change-server flow ever takes over — in
 * particular its double-press "press back again to leave" hint can no longer
 * appear while something is still open on top of the list.
 * No-op / undefined in a real browser tab or PWA. */
window.__hmeljHandleBack = () => navCollapseOneLevel();
// Pre-rename name, still called by an APK built before Hmail became Hmelj.
window.__hmailHandleBack = window.__hmeljHandleBack;

/* ---------- message view ---------- */
function isMobileViewport() { return matchMedia('(max-width: 900px)').matches; }

/** Back out of a search. No focus on the field, unlike its X: on a phone that
 *  would bring the keyboard up over the list just returned to. */
function endSearch() {
  $('#search-input').value = '';
  $('#search-input').blur();
  updateSearchClearBtn();
  state.query = '';
  state.savedSearchId = null;
  paintSidebarActive(); // a pinned search no longer names the list
  state.searchScope = 'folder';
  state.searchScopeUsed = null;
  if (!leaveUnifiedInbox()) loadMessages();
}

/** The folder column on a phone: a sheet from the bottom edge (mobil-02),
 * opened from the bottom bar's Folders or the list's title, closed by the
 * backdrop, a drag on its head, Back, or picking a folder (openFolder). */
function setSidebarOpen(open) {
  const sb = $('#sidebar');
  sb.classList.toggle('collapsed', !open);
  // A shut sheet is only slid off screen (so it can animate), which would
  // leave its rows in the tab order and in front of a screen reader.
  sb.inert = !open && isMobileViewport();
  if (open && isMobileViewport()) paintSidebarSheetHead();
  // Mirrors #sidebar's own toggle exactly (just `open`, no separate
  // isMobileViewport() re-check) — CSS alone already fully suppresses
  // .sidebar-backdrop outside the mobile breakpoint (unconditional
  // `display:none`, only overridden inside the mobile media query), so an
  // extra JS-side viewport check here was redundant and could disagree with
  // the CSS media query for a moment (e.g. a resize landing mid-tap),
  // leaving the sidebar visibly open with no backdrop to catch an
  // outside-tap and close it again.
  $('#sidebar-backdrop').hidden = !open;
  $('#btn-menu').setAttribute('aria-expanded', String(open));
  paintBottomNav();
}
/** The folder column where nobody just opened or shut it: on a desktop the way
 *  its button last left it on this device, on a phone the shut sheet. */
const sidebarAtRest = () => !isMobileViewport() && openMap()[COLUMN_OPEN_KEY] !== 0;
function closeSidebarIfMobile() {
  if (isMobileViewport()) setSidebarOpen(false);
}
const isSidebarSheetOpen = () => isMobileViewport() && !$('#sidebar').classList.contains('collapsed');
const isUserMenuOpen = () => $('#user-menu-backdrop').classList.contains('open');

/** The sheet's head says what the column holds right now: the folders, or —
 *  with the calendar open — the calendars (calendar.js swaps the rows). */
function paintSidebarSheetHead() {
  const cal = inCalendar();
  $('#sidebar-sheet-title').textContent = I18n.t(cal ? 'Calendars' : 'Folders');
  $('#btn-tree-toggle-sheet').hidden = cal || hasNoAccounts();
}

function openFolderSheet() {
  closeCtxMenu();
  closeUserMenu();
  setSidebarOpen(true);
}

/** The bottom bar's current area. Folders and More are lit while their sheet or
 *  page is up; otherwise Calendar or Mail, whichever the content area shows. */
function paintBottomNav() {
  if (!$('#bottom-nav')) return;
  const cur = isSidebarSheetOpen() ? 'folders'
    : isMobileViewport() && isUserMenuOpen() ? 'more'
      : inCalendar() ? 'calendar' : 'mail';
  for (const k of ['mail', 'folders', 'calendar', 'more']) {
    const b = $('#nav-' + k);
    b.classList.toggle('active', k === cur);
    if (k === cur) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('#nav-folders').setAttribute('aria-expanded', String(cur === 'folders'));
  $('#nav-more').setAttribute('aria-expanded', String(cur === 'more'));
}

function bindBottomNav() {
  $('#nav-mail').addEventListener('click', () => {
    // Pressed again while the list is already what is showing: back to its top,
    // as a phone's own tab bars do.
    const home = !inCalendar() && !isSidebarSheetOpen() && !isUserMenuOpen();
    closeUserMenu();
    setSidebarOpen(false);
    if (inCalendar()) openFolder('INBOX');
    else if (home) $('#msg-list').scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  $('#nav-folders').addEventListener('click', () => {
    if (isSidebarSheetOpen()) setSidebarOpen(false); else openFolderSheet();
  });
  $('#nav-calendar').addEventListener('click', () => {
    closeUserMenu();
    setSidebarOpen(false);
    if (!inCalendar()) openFolder(CALENDAR_FOLDER);
  });
  $('#nav-more').addEventListener('click', () => {
    if (isUserMenuOpen()) { closeUserMenu(); return; }
    setSidebarOpen(false);
    openUserMenu();
  });
  // mobil-01: the title is how you change folder. The chevron beside it is the
  // real control (a button, reachable by keyboard and named for a screen
  // reader); the heading only forwards a tap to it.
  $('#btn-title-folders').addEventListener('click', openFolderSheet);
  $('#list-title').addEventListener('click', () => { if (isMobileViewport()) openFolderSheet(); });
  $('#btn-tree-toggle-sheet').addEventListener('click', () => toggleWholeTree());
  bindSheetDrag($('#sidebar-sheet-head'), $('#sidebar'), () => setSidebarOpen(false));
  watchKeyboard();
  // Crossing the breakpoint: the column is furniture on a desktop and a shut
  // sheet on a phone, and the user menu changes from page to popover — so
  // whatever was open in the old shape is put away rather than morphed.
  matchMedia('(max-width: 900px)').addEventListener('change', (e) => {
    closeUserMenu();
    setSidebarOpen(sidebarAtRest());
  });
}

/** Dragging a sheet's head down puts it away, the way a sheet from the bottom
 *  edge is expected to go. A short drag snaps back. `head` may be redrawn at
 *  any time: only the listener's element, `on`, has to stay. */
function bindSheetDrag(on, sheet, close, head = '*') {
  let y0 = null, dy = 0;
  on.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || !e.target.closest(head) || e.target.closest('button, input')) { y0 = null; return; }
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  on.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    sheet.style.transition = 'none';
    sheet.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  const end = () => {
    if (y0 === null) return;
    y0 = null;
    sheet.style.transition = '';
    sheet.style.transform = '';
    if (dy > 80) close();
  };
  on.addEventListener('touchend', end);
  on.addEventListener('touchcancel', () => { dy = 0; end(); });
}

/** body.kbd-open while the on-screen keyboard is up on a phone: the bottom bar
 *  and the compose button step aside, or they would ride up on top of the
 *  keyboard and cover the very field being typed into. Read from the visual
 *  viewport shrinking under a focused field — a browser tab only shrinks that
 *  one, the Android shell's WebView shrinks the window as well, and both show
 *  up here as "noticeably less height than when nothing was focused". */
function watchKeyboard() {
  const vv = window.visualViewport;
  let base = vv ? vv.height : innerHeight;
  const check = () => {
    const el = document.activeElement;
    const typing = !!el && ((el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/.test(el.type))
      || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
    const h = vv ? vv.height : innerHeight;
    if (!typing) base = h;
    document.body.classList.toggle('kbd-open', isMobileViewport() && typing && h < base - 120);
  };
  vv?.addEventListener('resize', check);
  addEventListener('resize', check);
  document.addEventListener('focusin', () => setTimeout(check, 350));
  document.addEventListener('focusout', () => setTimeout(check, 50));
}

/* ---------- the More page (phone) ----------
 * The user menu, drawn as a page above the bottom bar (mobil-06): profile and
 * Log out on top, then a field to narrow the page down, the menu's own tools,
 * and every Settings page in the groups Settings itself uses. Built on open,
 * from the tabs #settings-tabs carries at that moment — so a page Settings
 * adds or hides (Admin for non-admins) is right here without this list being
 * told. Pages it does not know sort into the first group. */
const MORE_GROUPS = [
  ['App', ['appearance', 'general', 'notifications', 'scheduler', 'security']],
  ['Reading and writing', ['reading', 'compose', 'identities', 'templates']],
  ['Organisation', ['folders', 'filters', 'subject', 'saved']],
  ['Accounts and data', ['accounts', 'contacts', 'calendars', 'offline', 'storage']],
  ['System', ['admin', 'log']],
];
const MORE_PAGES = {
  appearance: ['Appearance', 'theme'], general: ['General', 'globe'],
  notifications: ['Notifications', 'bell'], scheduler: ['Scheduler', 'mute'],
  security: ['Login', 'key'], reading: ['Reading', 'reading'], compose: ['Writing', 'compose'],
  identities: ['Identities', 'signature'], templates: ['Templates', 'file'], folders: ['Folders', 'folder'],
  filters: ['Filters', 'filter'], subject: ['Subject rules', 'subject-rules'], saved: ['Saved searches', 'search'],
  accounts: ['Mail accounts', 'mail'], contacts: ['Contacts', 'contacts'], calendars: ['Calendars', 'calendar'],
  offline: ['Offline', 'offline'], storage: ['Storage', 'storage'], admin: ['Administration', 'shield'], log: ['Log', 'list'],
};
// These three pages are also user-menu entries with their own guards and
// handlers (#btn-folders-manage refuses without a mailbox, say): the page
// entry presses that button rather than repeating what it does.
const MORE_VIA_BUTTON = { accounts: 'btn-accounts-manage', folders: 'btn-folders-manage', contacts: 'btn-contacts' };

function buildMorePage() {
  const host = $('#more-settings');
  if (!host) return;
  const tabs = new Map($$('#settings-tabs [data-tab]').map((b) => [b.dataset.tab, b]));
  const known = new Set(MORE_GROUPS.flatMap(([, keys]) => keys));
  const extra = [...tabs.keys()].filter((k) => !known.has(k));
  const shown = (k) => {
    if (k === 'admin' && !state.isAdmin) return false;
    // Settings' own tab strip decides when it is there; without one (not
    // built yet) the pages this list knows stand in for it.
    return tabs.size ? tabs.has(k) && !tabs.get(k).hidden : !!MORE_PAGES[k];
  };
  const label = (k) => {
    if (MORE_PAGES[k]) return I18n.t(MORE_PAGES[k][0]);
    const b = tabs.get(k).cloneNode(true);
    b.querySelector('.tab-icon')?.remove();
    return b.textContent.trim() || k;
  };
  host.innerHTML = MORE_GROUPS.map(([name, keys], i) => {
    const list = (i === 0 ? [...extra, ...keys] : keys).filter(shown);
    if (!list.length) return '';
    return `<section class="more-group"><h2 class="more-heading">${esc(I18n.t(name))}</h2><div class="more-card">`
      + list.map((k) => `<button type="button" class="sheet-item more-item" data-more-tab="${escAttr(k)}">`
        + `${iconHtml(MORE_PAGES[k]?.[1] || 'settings')}<span>${esc(label(k))}</span></button>`).join('')
      + '</div></section>';
  }).join('');
  for (const b of $$('.more-item', host)) {
    b.addEventListener('click', () => {
      const k = b.dataset.moreTab;
      if (MORE_VIA_BUTTON[k]) $('#' + MORE_VIA_BUTTON[k]).click();
      else Settings.open(k);
    });
  }
  $('#more-search').value = '';
  filterMorePage();
}

/** The field at the top of the More page: narrows the tools and the Settings
 *  pages to those whose name contains what was typed. */
function filterMorePage() {
  const q = $('#more-search').value.trim().toLocaleLowerCase();
  let any = false;
  for (const b of $$('#user-menu-sheet .sheet-item')) {
    const hit = !q || b.textContent.toLocaleLowerCase().includes(q);
    b.classList.toggle('more-miss', !hit);
    if (hit && !b.classList.contains('more-dup')) any = true;
  }
  for (const g of $$('#more-settings .more-group')) g.hidden = !$('.sheet-item:not(.more-miss)', g);
  $('#more-empty').hidden = any;
}

/** User menu: everything that used to live in the top bar (theme/settings/
 * logout) plus the old sidebar-footer links, styled like every other menu.
 * Static markup in index.html rather than an openCtxMenu call, because
 * Settings, the tests and the Android shell reach its buttons by id. Toggled
 * via a class (not [hidden]) so it can transition. */
let userMenuReturnFocus = null;
function openUserMenu() {
  closeCtxMenu();
  const sheet = $('#user-menu-sheet');
  // The head: who, and as what — the prototype's "Signed in as admin", or how
  // many mailboxes this login has for everybody else.
  const n = state.accounts.filter((a) => !a.disabled).length;
  // The phone's More page (mobil-06) always names the accounts.
  $('#user-menu-sub').textContent = state.isAdmin && !isMobileViewport()
    ? I18n.t('Signed in as admin')
    : I18n.t(n === 1 ? '1 account connected' : '{n} accounts connected').replace('{n}', n);
  $('#logout-who').textContent = I18n.t('Signed in as {name}').replace('{name}', () => state.username || '');
  // The current theme, beside the entry that changes it.
  const theme = THEMES.find((t) => t.id === (state.settings?.theme || 'system'));
  $('#user-menu-theme').textContent = theme ? I18n.t(theme.label) : '';
  if (!isMobileViewport()) {
    // Beside a narrow trigger (the avatar at the foot of a rail), bottom edges
    // level; above a wide one (a sidebar footer row), left edges level.
    const r = $('#btn-user-menu').getBoundingClientRect();
    const wide = r.width > 120;
    sheet.style.left = Math.max(8, wide ? r.left : r.right + 8) + 'px';
    sheet.style.bottom = Math.max(8, wide ? innerHeight - r.top + 6 : innerHeight - r.bottom) + 'px';
  } else {
    sheet.style.left = '';
    sheet.style.bottom = '';
  }
  // On a phone this is the More page, which holds a search field and links as
  // well as menu items — a page, not a menu, as far as assistive tech goes.
  const page = isMobileViewport();
  sheet.setAttribute('role', page ? 'dialog' : 'menu');
  if (page) { buildMorePage(); sheet.scrollTop = 0; }
  userMenuReturnFocus = document.activeElement;
  $('#user-menu-backdrop').classList.add('open');
  ViewUrl.sync();
  paintBottomNav();
  // Same rule as openCtxMenu: opened from the keyboard, the first entry has
  // the focus so the arrows work at once; opened by a click or a tap, the sheet
  // itself has it — the arrows still work, without a ring on an entry nobody
  // pointed at.
  if (ctxLastInput === 'pointer') { sheet.tabIndex = -1; sheet.focus({ preventScroll: true }); }
  else $$('.sheet-item:not(:disabled)', sheet).find((b) => b.offsetParent)?.focus({ preventScroll: true });
}
function closeUserMenu() {
  const bd = $('#user-menu-backdrop');
  if (!bd.classList.contains('open')) return;
  bd.classList.remove('open');
  ViewUrl.sync();
  paintBottomNav();
  const back = userMenuReturnFocus;
  userMenuReturnFocus = null;
  if (back?.isConnected && $('#user-menu-sheet').contains(document.activeElement)) back.focus?.({ preventScroll: true });
}

function closeMessage() {
  clearMarkReadTimers();
  // The find bar belongs to the frame it was searching — and that frame is
  // about to be gone.
  MessageFind.close();
  MessageZoom.close();
  const hadOpen = state.openKey !== null;
  const lastKey = state.openKey;
  state.openKey = null;
  $('#message-view').hidden = true;
  $('#empty-state').hidden = false;
  const covered = SinglePane.leave();
  ViewUrl.sync();
  // The list comes back with the mark on what was just read, and the keyboard
  // carries on from there. Not on a phone, which has no such mark.
  if (covered && !isMobileViewport() && state.messages.some((m) => rowKey(m) === lastKey)) state.cursorKey = lastKey;
  // Drop the "selected" highlight from whichever row was open — otherwise
  // it stays marked (buildRow keys it off state.openKey) even after the
  // mobile back button returns to the list, well past the point it means
  // anything. Callers that immediately reload the list anyway (loadMessages/
  // reconcileMessages) will just render again on top of this harmlessly.
  if (hadOpen) repaintRows();
  // Exactly where it was scrolled to — after the repaint, which empties it.
  if (covered) SinglePane.restoreList(lastKey);
}

/* ---------- swipe between messages (phone) ----------
 * With a message open full-screen, a sideways swipe on its header — the card
 * with the subject, From and To — opens the next or previous one in the list:
 * left for the row below, right for the row above, the way the list reads.
 * It goes through openMessage like a tap would, so marking read follows the
 * same setting, and a conversation row opens as the whole conversation.
 * Only the header listens: the body is for reading, scrolling and zooming,
 * and a sideways drag there means panning a wide newsletter.
 */

/** The rows a message can be stepped through, as { key, open }: the message
 *  list's own, or — in Today, Snoozed, Scheduled and Follow up, which are not
 *  made of state.messages — whatever rows there open a message. */
function stepRows() {
  const special = $$('#msg-list .msg-row[data-open-key]:not([data-open-key=""])');
  if (special.length) return special.map((li) => ({ key: li.dataset.openKey, open: () => li.click() }));
  return renderedRows().map((m) => ({ key: rowKey(m), open: () => openMessage(m, { stepped: true }) }));
}
const listPaging = (count) => {
  const mail = !$('#msg-list .msg-row[data-open-key]');
  return { count, total: mail ? listTotal() : count };
};

/** Open the row `delta` places from the one being read (+1 below, -1 above),
 *  loading more of the list where what is loaded ends. */
function stepMessage(delta) {
  const rows = stepRows();
  let at = rows.findIndex((x) => x.key === state.openKey);
  // The open row has gone from the list (read, with "unread only" on): what
  // was below it has moved up into its place.
  if (at < 0 && Number.isInteger(state.openRowIndex) && state.openRowIndex >= 0) {
    at = delta > 0 ? state.openRowIndex - 1 : state.openRowIndex;
  } else if (at < 0) return false;
  const to = SinglePane.stepTarget(at, delta, listPaging(rows.length));
  if (!to) {
    toast(I18n.t(delta > 0 ? 'This is the last message' : 'This is the first message'));
    return false;
  }
  if (to.more) stepIntoMore(); else rows[to.index].open();
  return true;
}

async function stepIntoMore() {
  const from = state.openKey;
  await ListMore.load();
  // Closed, or something else opened, while it was on its way.
  if (state.openKey !== from) return;
  const rows = stepRows();
  const at = rows.findIndex((x) => x.key === from);
  const next = at < 0 ? rows[state.openRowIndex] : rows[at + 1];
  if (next) next.open(); else toast(I18n.t(ListMore.failed() ? 'The rest of the list could not be loaded.' : 'This is the last message'));
}

/** "3 of 120" and the two arrows beside it, in the toolbar of an open message
 *  (they only show in the one-column mode, see app.css). */
function readingNavHtml() {
  const btn = (act, icon, label) => `<button type="button" class="mv-tb-btn mv-tb-nav" data-act="${act}" title="${escAttr(I18n.t(label))}" aria-label="${escAttr(I18n.t(label))}">${iconHtml(icon)}</button>`;
  return {
    back: btn('back', 'arrow-left', 'Back to the list') + '<span class="mv-tb-sep mv-tb-nav" aria-hidden="true"></span>',
    steps: `<span class="mv-tb-pos mv-tb-nav" data-no-i18n></span>${btn('prev', 'chevron-left', 'Previous message')}${btn('next', 'chevron-right', 'Next message')}`,
  };
}
function syncReadingNav() {
  const pos = $('#message-view .mv-tb-pos');
  if (!pos) return;
  const rows = stepRows();
  const at = rows.findIndex((x) => x.key === state.openKey);
  const paging = listPaging(rows.length);
  const p = SinglePane.position(at, paging);
  pos.textContent = p ? I18n.t('{i} of {n}').replace('{i}', p.i.toLocaleString(I18n.lang())).replace('{n}', p.n.toLocaleString(I18n.lang())) : '';
  const known = at >= 0 || state.openRowIndex >= 0;
  for (const [act, delta] of [['prev', -1], ['next', 1]]) {
    const b = $(`#message-view .mv-tb-nav[data-act="${act}"]`);
    if (b) b.disabled = !known || (at >= 0 && !SinglePane.stepTarget(at, delta, paging));
  }
}

function bindMessageSwipe() {
  const view = $('#message-view');
  if (!view) return;
  let g = null; // the gesture in progress
  const EDGE = 24;      // px from the screen edge, left to the system back gesture
  const TRIGGER = 70;   // px of travel that counts as a swipe
  const settle = (ms) => {
    view.style.transition = `transform ${ms}ms ease, opacity ${ms}ms ease`;
    view.style.transform = '';
    view.style.opacity = '';
    setTimeout(() => { view.style.transition = ''; }, ms + 20);
  };
  view.addEventListener('touchstart', (e) => {
    g = null;
    if (!isMobileViewport() || e.touches.length !== 1) return;
    if (!e.target.closest('.mv-header-card, .mv-title')) return;
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const t = e.touches[0];
    if (t.clientX < EDGE || t.clientX > innerWidth - EDGE) return;
    g = { x: t.clientX, y: t.clientY, dx: 0, sideways: null };
  }, { passive: true });
  view.addEventListener('touchmove', (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x, dy = t.clientY - g.y;
    // Decided once, on the first real movement: sideways, or the page scrolls
    // as usual and this gesture is over.
    if (g.sideways === null) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      g.sideways = Math.abs(dx) > Math.abs(dy) * 1.5;
      if (!g.sideways) { g = null; return; }
    }
    e.preventDefault();
    g.dx = dx;
    view.style.transition = 'none';
    view.style.transform = `translateX(${dx * 0.5}px)`;
    view.style.opacity = String(Math.max(0.4, 1 - Math.abs(dx) / (innerWidth * 1.2)));
  }, { passive: false });
  view.addEventListener('touchend', () => {
    if (!g) return;
    const { dx, sideways } = g;
    g = null;
    if (!sideways) return;
    if (Math.abs(dx) < TRIGGER) { settle(160); return; }
    // Out the way it was pushed; the next one comes in from the other side.
    const dir = dx < 0 ? -1 : 1;
    view.style.transition = 'transform .15s ease, opacity .15s ease';
    view.style.transform = `translateX(${dir * innerWidth * 0.35}px)`;
    view.style.opacity = '0';
    setTimeout(() => {
      const moved = stepMessage(dx < 0 ? 1 : -1);
      view.style.transition = 'none';
      view.style.transform = moved ? `translateX(${-dir * innerWidth * 0.25}px)` : '';
      requestAnimationFrame(() => requestAnimationFrame(() => settle(180)));
    }, 150);
  });
  view.addEventListener('touchcancel', () => { if (g) { g = null; settle(160); } });
}

async function openMessage(m, { stepped = false } = {}) {
  const s = state.settings;
  const msgFolder = m.folder || state.currentFolder;
  const msgAccount = m.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null);
  // Never on a phone: a window is a tab there, with no way back to the list.
  if (s.readingPane === 'window' && !isMobileViewport()) {
    const win = window.open(`/message.html#${encodeURIComponent(msgFolder)}/${encodeURIComponent(m.uid)}/${encodeURIComponent(msgAccount || '')}`, '_blank', 'width=860,height=720');
    // Nothing opened, so nothing was read either.
    if (!win) { toast('Pop-up blocked — allow pop-ups for Hmelj to open a new view'); return; }
    scheduleMarkRead(m);
    return;
  }
  // A message reached by swiping from another (stepMessage) replaces it rather
  // than stacking on it: Back still goes straight to the list, however many
  // messages were swiped through on the way.
  if (!stepped && !(SinglePane.active() && SinglePane.showing())) navPush(); // hardware back closes this message instead of exiting — see the block above closeMessage()
  clearMarkReadTimers(); // whatever was open is being replaced — it no longer counts as "read for long enough"
  state.openKey = rowKey(m);
  // The message being left must not answer for this one: replyFromRow takes
  // state.openMessage when openKey is the row's, and until the new message has
  // loaded (or for good, in a conversation) that would be the previous sender.
  state.openMessage = null;
  // Unread first: hold this row in the unread half while it is being read.
  stickyOpen = unreadFirstActive() && rowUnread(m) ? { key: state.openKey, view: listView() } : null;
  // One column (a phone, or the "in the same window" mode): the message takes
  // the list's place, and Back returns to it exactly where it was scrolled to
  // — which is why this comes before the list is painted again.
  SinglePane.enter(m);
  ViewUrl.sync();
  repaintRows();
  // Where it sits in the list, for stepMessage: with "unread only" on, the row
  // being read can drop out of the list once it is marked read, and the swipe
  // has to carry on from where it was rather than from nowhere.
  state.openRowIndex = stepRows().findIndex((x) => x.key === state.openKey);
  const view = $('#message-view');
  $('#empty-state').hidden = true;
  view.hidden = false;
  // mv-placeholder makes the view fill the pane and centre its one child, the
  // way .empty-state next to it already does — a transient one-liner pinned to
  // the top-left corner of an otherwise empty pane reads as a rendering glitch.
  // Dropped again the moment renderMessage() puts real content here.
  view.classList.add('mv-placeholder');
  view.__row = null; // the phone's star and menu must not act on the message being left
  MessageFind.close(); // searching the message that was here, not the one arriving
  view.innerHTML = `<p class="mv-loading"><span class="list-spinner" aria-hidden="true"></span><span>${esc(I18n.t('Loading message…'))}</span></p>`;
  syncReadingChrome();
  // A conversation row opens as the whole conversation. Anything that isn't one
  // — a live (uncached) listing, a notification deep link, conversation view
  // simply being off — carries no thread count and falls straight through.
  if (isThreadRow(m)) return openThread(m);
  await showSingleMessage(view, m);
}

/** Fetches one message and renders it into the pane.
 *
 * The tail of openMessage, split out so openThread can fall back to it — a row
 * whose conversation turns out to hold one message after all — without
 * re-running the preamble above (which would push a second history entry and
 * re-do the mobile list/message switch). */
/**
 * Which account a list entry belongs to.
 *
 * `entry.account` only exists in the unified view, where a row has to say which
 * mailbox it came from; browsing one account's folder there is nothing to say,
 * so the answer is the account being browsed. Every fetch got this right by
 * accident — API._acct falls back to the ambient account when none is passed —
 * but `__account` is also what the attachment chip's href is built from, and a
 * hand-built URL has no such fallback: opening a CONVERSATION inside a single
 * account produced attachment links with no `?account=` at all, which the
 * server refuses with "No mail account selected". The attachment never
 * appeared, and before the viewer reported HTTP errors it did that silently,
 * as a black rectangle that looked like a slow load.
 */
function accountOf(entry) {
  return entry?.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null);
}

/**
 * What the reading pane shows for a message this device didn't save.
 *
 * It still knows who it is from, what it is about and when it arrived — that
 * came from the list, which IS cached — so the card shows all three rather than
 * a bare apology. What is missing is only the body, and saying exactly that (and
 * exactly why) is the difference between a limit and a fault.
 */
function offlineMessageCardHtml(m) {
  const from = m.from?.name || m.from?.address || I18n.t('(unknown)');
  return `<div class="mv-offline">
    <div class="mv-offline-icon">${iconHtml('offline')}</div>
    <h2 data-no-i18n>${esc(shownSubject(m.subject))}</h2>
    <p class="mv-offline-meta" data-no-i18n>${esc(from)} · ${esc(fmtDate(m.date, { long: true }))}</p>
    <p>${esc(I18n.t('This message isn’t saved on this device, so it can’t be opened while offline. It will open normally once the connection is back.'))}</p>
    <p class="mv-offline-hint">${esc(I18n.t('Settings › Offline sets how much mail is kept for offline reading.'))}</p>
  </div>`;
}

/** Reopens the message whose offline card is on screen; run on reconnect. */
let retryOfflineMessage = null;

/**
 * The copy of a message this device has, or null.
 *
 * Not of a draft, which is opened to be written on: that has to be its latest
 * state. And only if it is the message of this row: a uid names another one once
 * the mail server has renumbered the folder.
 */
async function savedMessage(m) {
  const { folder, accountId } = msgCtx(m);
  if (folder === acctById(accountId)?.draftsFolder) return null;
  const msg = await API.message(folder, m.uid, false, accountId, { saved: true }).catch(() => null);
  if (!msg) return null;
  const bare = (id) => String(id).trim().replace(/^<|>$/g, '');
  const same = m.messageId && msg.messageId ? bare(m.messageId) === bare(msg.messageId)
    : !m.date || +new Date(m.date) === +new Date(msg.date);
  return same ? msg : null;
}

/** Does a fresh answer show what the saved copy shows? The copy has its pictures in
 *  it where the server names an address, and flags are the list's business. */
function drawsTheSame(a, b) {
  const plain = ({ html, flags, seen, flagged, answered, forwarded, ...msg }) => JSON.stringify([
    Object.entries(msg).filter(([k, v]) => !/^_|^uidv$/.test(k) && v != null).sort(([x], [y]) => (x < y ? -1 : 1)),
    (html || '').replace(/src="(?:\/api\/message\/[^"]*?\/cid\/|data:)[^"]*"/gi, 'src=""'),
  ]);
  return plain(a) === plain(b);
}

/**
 * One message, from this device if it is saved here, else from the server.
 *
 * The server is asked either way: it knows whether the message is still there, and
 * its answer renews the copy. `later` is that answer when the copy came first,
 * and resolves to null when it brings nothing new.
 */
async function readMessage(m) {
  const asked = withMsgCtx(m, (folder, acct) => API.message(folder, m.uid, false, acct));
  const saved = await Promise.race([savedMessage(m), asked.then(() => null, () => null)]);
  if (!saved) return { msg: await asked, later: null };
  return {
    msg: saved,
    later: asked.then(
      (msg) => (msg._cachedAt || drawsTheSame(saved, msg) ? null : { msg }),
      (e) => (e.status === 410 ? { gone: e } : null), // anything else: the copy is still worth having
    ),
  };
}

/** The server's answer for a card drawn from the saved copy. */
async function renewCard(card, entry, later) {
  const r = await later;
  if (!r || !card?.isConnected) return;
  if (r.gone) {
    dropMessageRow(entry);
    toast(r.gone.message, 5000);
    return;
  }
  const old = card.__msg;
  r.msg.__folder = old.__folder;
  r.msg.__account = old.__account;
  if (state.openMessage === old) state.openMessage = r.msg;
  const collapsed = !!$('.mv-header-card.mv-head-collapsed', card);
  card.replaceWith(buildMessageCard(r.msg, entry, { collapsed, inThread: !card.__frameOpts?.expandQuote }));
}

async function showSingleMessage(view, m, { allowImages = false } = {}) {
  const msgFolder = m.folder || state.currentFolder;
  const msgAccount = accountOf(m);
  let msg;
  let later = null;
  try {
    if (allowImages) msg = await withMsgCtx(m, (folder, acct) => API.message(folder, m.uid, true, acct));
    else ({ msg, later } = await readMessage(m));
  } catch (e) {
    // 410: the server says this message is gone — moved, deleted, or (a meeting
    // invitation) consumed by answering it. It has already dropped its own
    // cached row, so the only thing left is to take the row off the screen
    // instead of leaving one that fails every time it is clicked.
    if (e.status === 410) {
      dropMessageRow(m);
      toast(e.message, 5000);
      return;
    }
    // Offline, and this particular message's body was never saved on this
    // device — the prefetcher had not reached it, or it was evicted to stay
    // under the size cap. That is not an error, it is a fact about this
    // device's cache, and it has a specific remedy: read it when the
    // connection is back, or keep more mail offline.
    if (e?.offline) {
      view.classList.remove('mv-placeholder');
      view.innerHTML = offlineMessageCardHtml(m);
      // The card promises the message opens once the connection is back.
      const card = view.firstElementChild;
      retryOfflineMessage = () => {
        if (card.isConnected && state.openKey === rowKey(m)) showSingleMessage(view, m, { allowImages });
      };
      return;
    }
    view.innerHTML = `<p class="mv-error">${iconHtml('alert')}<span>${esc('Error: ' + e.message)}</span></p>`;
    return;
  }
  if (state.openKey !== rowKey(m)) return; // something else was opened while this was in flight
  view.classList.remove('mv-placeholder');
  msg.__folder = msgFolder;
  msg.__account = msgAccount;
  // Kept for the keyboard shortcuts: r/a/f need the FETCHED message (body,
  // headers, attachments), not the envelope the list row carries.
  state.openMessage = msg;
  // A draft is not a message to read — it is something you are still writing,
  // and the composer is where it belongs. It used to be drawn as an ordinary
  // message AS WELL, which meant two copies of it on screen saying different
  // things, and a stale one left behind in the reading pane after the draft
  // was discarded. The row's own account, not the current one, because
  // `state.currentAccount` is 'all' in the unified view.
  const rowAccount = state.accounts.find((x) => x.id === msgAccount);
  if (rowAccount && msgFolder === rowAccount.draftsFolder) {
    Compose.editDraft(msg, [...draftLinks.values()].find((l) => l.draftAccountId === msgAccount && l.draftUid === String(msg.uid)));
    state.openMessage = null;
    closeMessage(); // nothing is open in the pane, so nothing may claim to be
    return;
  }
  renderMessage(view, msg, m);
  scheduleMarkRead(m);
  if (later) renewCard($('.mv-card', view), m, later);
}

/** Drops every pending auto-mark-as-read. Called wherever the messages those
 *  timers belong to stop being on screen — closing the pane, or opening
 *  something else in it — since "you had it open long enough" stops being true
 *  the moment it isn't open any more. */
function clearMarkReadTimers() {
  for (const t of state.markReadTimers.values()) clearTimeout(t);
  state.markReadTimers.clear();
}

function scheduleMarkRead(m) {
  const key = rowKey(m);
  clearTimeout(state.markReadTimers.get(key));
  const s = state.settings;
  if (m.seen || s.autoMarkRead === 'never' || s.autoMarkRead === 'manual') return;
  const delay = s.autoMarkRead === 'immediate' ? 0 : (s.autoMarkReadDelay || 0) * 1000;
  state.markReadTimers.set(key, setTimeout(async () => {
    state.markReadTimers.delete(key);
    // Optimistic, like every other mark-read path (quickToggleRead): flip the
    // row and nudge the badges FIRST, then confirm — and, until this was fixed,
    // the comment was the only place that was true. The write was awaited
    // before any of it, so a message you had opened and were reading sat there
    // in bold for as long as the round trip took. Usually milliseconds, which
    // is why it looked fine; against Gmail it can be a fresh IMAP connection
    // and a queue behind the sync, and then it is ten seconds of a message that
    // plainly will not mark itself read. Reported exactly that way.
    const flip = (seen) => {
      m.seen = seen;
      noteMemberRead(m, seen); // if this message is part of a conversation row, that row's count moves too
      adjustUnreadCounts(m, seen ? -1 : 1);
      repaintRows();
    };
    flip(true);
    try {
      await trackMutation(withMsgCtx(m, (folder, acct) => API.flags(folder, [m.uid], ['\\Seen'], [], acct)));
    } catch (e) {
      // Put it back: the server never took it, so leaving the row read would be
      // this device quietly disagreeing with the mailbox. Previously uncaught
      // inside the timer — an unhandled rejection, no toast, and the message
      // silently left unread either way.
      flip(false);
      toast('Mark as read failed: ' + e.message);
      return;
    }
    scheduleReconcile(2); // true up against the server without rebuilding the tree
  }, delay));
}

function initials(nameOrAddr) {
  const s = (nameOrAddr || '?').trim();
  return s[0]?.toUpperCase() || '?';
}

/** 1-2 character badge for an account's chip: first character of each of the
 * first two words if the label is multi-word ("Personal Gmail" -> "PG"),
 * otherwise the first two characters of a single word ("Work" -> "WO").
 *
 * Punctuation and symbols are dropped first, so "T-2" badges as "T2" rather
 * than spending half of a two-character badge on a hyphen — same for a label
 * that leads with an emoji or a bullet. Letters and digits are matched by
 * Unicode property (\p{L}/\p{N}), not A-Z0-9, so "Šola" keeps its Š; and the
 * characters are taken from a spread array rather than by index, so a label
 * made of astral-plane characters can't be cut through the middle of a
 * surrogate pair. */
function acctInitials(label) {
  const words = (label || '').split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (words.length >= 2) return ([...words[0]][0] + [...words[1]][0]).toUpperCase();
  return ([...(words[0] || '?')].slice(0, 2).join('')).toUpperCase();
}

/**
 * What an unsubscribe actually did, in a sentence.
 *
 * The old banner said "Unsubscribe request sent (0rhmo.mjt.lu)" for all three
 * kinds, which left the obvious questions unanswered: sent how, to whom, and
 * did it work? Each method knows something different and says it:
 *
 *  - post — the server POSTed RFC 8058's one-click form to the sender's own
 *    unsubscribe URL, and the sender's server ANSWERED. Any non-2xx is an error
 *    the caller never gets here with, so the status IS the confirmation.
 *  - mail — an unsubscribe message really was sent, from a real address of
 *    yours, which is worth naming: it is what the list manager matches on.
 *  - open — a page was opened for you to finish. Nothing here knows whether you
 *    did, which is why this one never says "unsubscribed" (see unsubSaid).
 */
function unsubHow(r) {
  const target = esc(r?.target || '');
  if (r?.method === 'post') {
    return `${esc(I18n.t('one-click request accepted by'))} ${target}`
      + (r.status ? ` (HTTP ${esc(String(r.status))})` : '');
  }
  if (r?.method === 'mail') {
    return `${esc(I18n.t('unsubscribe e-mail sent to'))} ${target}`
      + (r.from ? ` · ${esc(I18n.t('sent from'))} ${esc(r.from)}` : '');
  }
  return `${esc(I18n.t('unsubscribe page opened'))} — ${esc(I18n.t('finish it in your browser'))}`;
}

/**
 * The banner's whole line. `when` is set for something that happened on an
 * earlier visit (the stored record), absent for what just happened.
 *
 * 'open' deliberately never claims you unsubscribed — a page was opened, and
 * whether anything came of it happened outside this app entirely.
 */
function unsubSaid(r, when) {
  if (r?.method === 'open') {
    return when ? `${esc(fmtDate(when, { long: false }))} — ${unsubHow(r)}` : unsubHow(r);
  }
  return `${esc(I18n.t('Unsubscribed'))}${when ? ' ' + esc(fmtDate(when, { long: false })) : ''} — ${unsubHow(r)}`;
}

/**
 * Corrects a conversation row's count from what opening it actually found.
 *
 * The chip is drawn once and only repainted when a reconcile happens to run;
 * the stack is fetched fresh at the moment of the click. Between the two, a
 * conversation that grew — a reply landing while the list sat on screen — shows
 * its old number until the next silent refresh. Reported as "the list says 2
 * and the pane shows 4", and both were right when they were computed.
 *
 * Opening a conversation is the one moment the true count is known for free, so
 * the row learns it then instead of waiting. Only the count: `threadUids` still
 * means "the messages in the folder you are looking at", which is what every
 * action on the row is allowed to touch, and the stack may legitimately span
 * more than that.
 */
function correctThreadCount(row, count) {
  if (!row || !count || row.threadCount === count) return;
  row.threadCount = count;
  const chip = $(`#msg-list > li[data-key="${CSS.escape(rowKey(row))}"] .m-thread`);
  if (chip) chip.textContent = count;
}

/**
 * Takes one message out of the list and the reading pane, for a message that is
 * gone from the SERVER rather than from a decision made here.
 *
 * Two things reach this: answering a meeting invitation (both Exchange and
 * Graph file the handled request away), and opening a message that has since
 * been moved or deleted elsewhere. Deliberately no undo — nothing here did it,
 * so there is nothing to take back.
 */
function dropMessageRow(entry) {
  const idx = entry ? state.messages.findIndex((m) => m === entry || rowKey(m) === rowKey(entry)) : -1;
  if (idx !== -1) {
    const m = state.messages[idx];
    const unread = m.threadUids ? (m.threadUnseen || 0) : (m.seen ? 0 : 1);
    if (unread) adjustUnreadCounts(m, -unread);
    state.messages.splice(idx, 1);
    repaintRows();
  }
  if (!dropOpenCard(entry) && entry && state.openKey === rowKey(entry)) closeMessage();
}

/* ---------- meeting invitations ---------- */

/**
 * The "when" line of an invitation.
 *
 * `floating` means the sender named a wall-clock time in a zone nothing could
 * resolve (Exchange writes Windows zone names — see server/icalendar.js). The
 * time is then shown exactly as written with the zone named beside it, rather
 * than converted on a guess: a meeting silently moved by an hour is far worse
 * than one that says which clock it is on.
 */
function inviteWhen(inv) {
  const s = inv.start, e = inv.end;
  if (!s) return '';
  if (inv.allDay) {
    // Dates, not moments: no time of day, no zone, and an end that names the
    // day AFTER the last one.
    const from = Date.parse(s.iso), to = e ? Date.parse(e.iso) - 864e5 : from;
    return to > from ? `${fmtDay(from)} – ${fmtDay(to)}` : fmtDay(from);
  }
  if (s.floating) {
    const t = (x) => String(x.iso).replace('T', ' ').slice(0, 16);
    return `${t(s)}${e ? ' – ' + t(e).slice(11) : ''}${s.zone ? ` (${s.zone})` : ''}`;
  }
  const from = fmtDate(s.iso, { long: true });
  if (!e) return from;
  // Same day: the end needs only its time, which is how anyone reads a meeting.
  const sameDay = new Date(s.iso).toDateString() === new Date(e.iso).toDateString();
  return `${from} – ${sameDay ? fmtTime(e.iso) : fmtDate(e.iso, { long: true })}`;
}

/** What kind of calendar message this is, in a word. */
function inviteKind(inv) {
  if (inv.method === 'CANCEL' || inv.status === 'CANCELLED') return I18n.t('Meeting cancelled');
  if (inv.method === 'REPLY') return I18n.t('Reply to your invitation');
  if (inv.method === 'REQUEST') return I18n.t('Meeting invitation');
  return I18n.t('Calendar event');
}

/**
 * The invitation card, above the message body.
 *
 * Deliberately its own block rather than a `.mv-banner`: an invitation's when
 * and where ARE the message — the body under it is usually a rendering of the
 * same thing plus a joining link — so this is content, not a notice.
 */
function invitationHtml(msg) {
  const inv = msg.invitation;
  if (!inv) return '';
  const rows = [];
  const when = inviteWhen(inv);
  if (when) rows.push([I18n.t('When'), esc(when) + (inv.recurrence ? ` <span class="mv-inv-repeat">${esc(I18n.t('repeats'))}</span>` : '')]);
  if (inv.location) rows.push([I18n.t('Where'), esc(inv.location)]);
  if (inv.organizer) rows.push([I18n.t('Organizer'), addrChip(inv.organizer)]);
  if (inv.attendees.length) {
    // Everyone, but the count first: a 30-person invitation should say 30
    // rather than filling the pane before the message starts.
    // Each with their answer, which on a reply is the whole message.
    const list = inv.attendees.map((a) => addrChip(a) + (INVITE_ANSWER[a.status] ? ` · ${esc(I18n.t(INVITE_ANSWER[a.status]))}` : '')).join(', ');
    rows.push([`${I18n.t('Attendees')} (${inv.attendees.length})`, `<span class="mv-inv-people">${list}</span>`]);
  }
  const cancelled = inv.method === 'CANCEL' || inv.status === 'CANCELLED';
  const actionable = inv.method === 'REQUEST' && !cancelled && inv.calendar?.state !== 'cancelled';
  return `<div class="mv-invite${cancelled ? ' mv-invite-cancelled' : ''}">
    <div class="mv-inv-kind">${iconHtml('calendar')} ${esc(inviteKind(inv))}${inv.summary && inv.summary !== msg.subject ? ' — ' + esc(inv.summary) : ''}</div>
    <dl class="mv-inv-grid">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
    ${actionable && inv.answered ? `<p class="mv-inv-answered">${esc(I18n.t(INVITE_VERB[inv.answered.action]?.done || 'Accepted'))} — ${esc(fmtDate(inv.answered.at, { long: true }))}</p>` : ''}
    ${InviteStatus.html(inv)}
    ${actionable ? `<div class="mv-inv-actions">
      <button class="btn-sm mv-inv-btn" data-action="accept">${esc(I18n.t('Accept'))}</button>
      <button class="btn-sm mv-inv-btn" data-action="tentative">${esc(I18n.t('Maybe'))}</button>
      <button class="btn-sm mv-inv-btn" data-action="decline">${esc(I18n.t('Decline'))}</button>
    </div>` : ''}
  </div>`;
}

/** An attendee's PARTSTAT in words; NEEDS-ACTION is no answer and says nothing. */
const INVITE_ANSWER = { ACCEPTED: 'Accepted', DECLINED: 'Declined', TENTATIVE: 'Maybe' };

const INVITE_VERB = {
  accept: { title: 'Accept', done: 'Accepted' },
  tentative: { title: 'Maybe', done: 'Answered “maybe”' },
  decline: { title: 'Decline', done: 'Declined' },
};

/**
 * Wires the three buttons.
 *
 * Each opens the same three choices Outlook offers, because answering an
 * invitation is really two decisions and only one of them is the verb:
 *
 *   Send the response now      — the plain answer, organizer told
 *   Edit the response first    — the same, after you have written something
 *   Do not send a response     — recorded for you, organizer told nothing
 *
 * The third is the one that needed the backend to change: it is Graph's
 * `sendResponse:false`, and on Exchange the same CreateItem with
 * MessageDisposition="SaveOnly". An earlier version of this offered only the
 * first two and quietly mailed the organizer every time, which is exactly the
 * choice somebody may not want to make.
 */
function bindInvitation(card, listEntry, msg) {
  const box = $('.mv-invite', card);
  if (!box) return;

  // Drawn again with what the server says now, buttons and all: a mind can
  // still be changed.
  const redraw = (invitation) => {
    msg.invitation = invitation;
    box.outerHTML = invitationHtml(msg);
    bindInvitation(card, listEntry, msg);
  };
  InviteStatus.bind(box, msg.invitation, {
    apply: async () => {
      try {
        const r = await trackMutation(withMsgCtx(listEntry, (folder, acct) => API.applyInvitation(folder, listEntry.uid, acct)));
        toast(InviteStatus.outcome(r.filed) || I18n.t('Nothing to change'));
        redraw(r.invitation);
      } catch (e) {
        const btn = $('.mv-inv-apply', box);
        if (btn) btn.disabled = false;
        toast(e.message, 6000);
      }
    },
  });

  const answer = async (action, { comment = '', sendResponse = true }) => {
    const verb = INVITE_VERB[action];
    $$('.mv-inv-btn', box).forEach((b) => { b.disabled = true; });
    try {
      const r = await trackMutation(withMsgCtx(listEntry, (folder, acct) =>
        API.respondToInvitation(folder, listEntry.uid, action, comment, sendResponse, acct)));
      const said = `${I18n.t(verb.done)} — ${I18n.t(r.sent === false ? 'no response sent' : 'the organizer has been told')}`;
      const filed = InviteStatus.outcome(r.filed);
      toast(filed ? `${said}. ${filed}` : said, ['nowhere', 'failed', 'conflict'].includes(r.filed?.did) ? 8000 : undefined);
      if (r.consumed) {
        // Exchange and Graph file a handled invitation away by default, so the
        // message this card is showing no longer exists. Taking the row out
        // here rather than waiting for a sync is what stops the next click
        // landing on "the specified object was not found in the store".
        dropMessageRow(listEntry);
      } else {
        // Still in the mailbox (the "keep answered requests" mailbox setting).
        redraw(r.invitation);
      }
      scheduleReconcile();
      loadFolders();
    } catch (e) {
      $$('.mv-inv-btn', box).forEach((b) => { b.disabled = false; });
      toast('Could not answer the invitation: ' + e.message, 5000);
    }
  };

  const editThenAnswer = async (action) => {
    const typed = await Dialog.form(I18n.t(INVITE_VERB[action].title),
      `<label class="dialog-label">${esc(I18n.t('Message to the organizer (optional)'))}</label>
       <textarea class="dialog-input" id="inv-comment" rows="4"></textarea>`,
      { okLabel: I18n.t('Send'), getValue: (root) => root.querySelector('#inv-comment').value });
    if (typed === null || typed === undefined) return; // cancelled — nothing is sent
    answer(action, { comment: typed });
  };

  // The menu opens under the button that was pressed, the way the ⋯ menu does.
  $$('.mv-inv-btn', box).forEach((btn) => btn.addEventListener('click', (e) => {
    const action = btn.dataset.action;
    const r = e.currentTarget.getBoundingClientRect();
    openCtxMenu([
      { icon: 'send', label: 'Send the response now', onClick: () => answer(action, {}) },
      { icon: 'compose', label: 'Edit the response first', onClick: () => editThenAnswer(action) },
      { icon: 'close', label: 'Do not send a response', onClick: () => answer(action, { sendResponse: false }) },
    ], r.left, r.bottom + 4, { anchor: btn, title: btn.textContent.trim() });
  }));
}

/* ---------- addresses in a message header ---------- */

/**
 * One person in a message header, as markup you can act on.
 *
 * Always name AND address when both are known, which the To line did not do —
 * it printed `name || address`, so a recipient with a display name showed as
 * "NOC Services" and its address appeared nowhere in the app at all. (Cc showed
 * the bare address instead, so the same header disagreed with itself.)
 *
 * The right-click / long-press menu is on the chip (bindAddressMenu below);
 * everything it needs is in the data attributes, so the handler is bound once
 * per card rather than once per address.
 */
/** `show`: 'both' (name <address>), 'name' (the name, or the address when
 *  there is none) or 'address'. Whatever is shown, the chip carries both, so
 *  its menu (Copy address, New message) works the same on all three. */
/** Who a message went to, for showing. Sent to blind copies only, its To says
 *  "undisclosed-recipients:;" — an empty group, which IMAP reports as an address
 *  "undisclosed-recipients@": that is said in words. */
const toPeople = (list) => (list || []).map((p) => (/^"?undisclosed[- ]recipients?"?@?$/i.test(p?.address || p?.name || '')
  ? { name: I18n.t('Undisclosed recipients'), address: '' } : p));

function addrChip(p, { show = 'both' } = {}) {
  const address = p?.address || '';
  const name = p?.name || '';
  if (!address && !name) return '';
  const label = show === 'name' ? esc(name || address)
    : show === 'address' ? esc(address || name)
    : name && address
      ? `${esc(name)} <span class="mv-addr-email">&lt;${esc(address)}&gt;</span>`
      : esc(name || address);
  if (!address) return `<span class="mv-addr-plain">${label}</span>`;
  return `<span class="mv-addr" data-address="${escAttr(address)}" data-name="${escAttr(name)}"
    title="${escAttr(I18n.t('Right-click (or long-press) for options'))}">${label}</span>`;
}

const addrList = (people) => (people || []).map(addrChip).filter(Boolean).join(', ');

/** What one address offers: copying it, and writing to it. */
/* ---------- sender authentication (server/authResults.js) ----------
 * Whether the message really came from where its From line claims. This is the
 * one piece of evidence that speaks to the thing most mail actually gets used
 * to do harm with — impersonation — and unlike a signature it is already in
 * essentially every message, because the receiving server put it there.
 */

/** The chip beside the sender. Structurally the same as the priority span next
 *  to it: one inline element, no layout of its own, and it folds away with the
 *  header for free. Nothing at all for the ordinary cases, because a badge on
 *  every message is a badge nobody reads — only a pass worth stating and a
 *  failure worth stopping at. */
function authChip(msg) {
  if (state.settings.senderAuthBadge === false) return '';
  const a = msg?.headers?.auth;
  if (!a) return '';
  const detail = [
    a.spf ? `SPF: ${a.spf}` : '', a.dkim ? `DKIM: ${a.dkim}` : '', a.dmarc ? `DMARC: ${a.dmarc}` : '',
    a.dkimDomain ? I18n.t('signed by') + ' ' + a.dkimDomain : '',
  ].filter(Boolean).join(' · ');
  if (a.verdict === 'fail') {
    return `<span class="mv-auth mv-auth-fail" title="${escAttr(detail)}">${iconHtml('alert')}${esc(I18n.t('Failed sender checks'))}</span>`;
  }
  if (a.verdict === 'pass') {
    // The redesign's "Verified" badge. Short on purpose; the tooltip says what
    // was checked and by whom.
    return `<span class="mv-auth mv-auth-pass" title="${escAttr(I18n.t('SPF, DKIM and DMARC passed') + (detail ? ' · ' + detail : ''))}">${iconHtml('check')}${esc(I18n.t('Verified'))}</span>`;
  }
  // 'partial' and 'none' get nothing. A mailing list breaks SPF by design and a
  // server that checks nothing is the default on plenty of small hosts; marking
  // either as suspect would put a warning on ordinary mail, which is how people
  // learn to ignore warnings.
  return '';
}

/**
 * The banner, for the two cases worth interrupting a reader over.
 *
 * A DMARC failure means the message claims a From domain it is not authorised
 * to use. A spoofed display name means it wears the name of someone in the
 * address book over an address that is not theirs — which passes every
 * authentication check there is, because the domain it really came from did
 * authorise it. The second is the one that actually catches people.
 */
function authBanner(msg) {
  if (state.settings.senderAuthBadge === false) return '';
  const a = msg?.headers?.auth;
  const from = msg?.from?.[0];
  let out = '';
  if (a?.verdict === 'fail') {
    out += `<div class="mv-banner mv-banner-danger">${iconHtml('alert', 'mv-banner-icon')}<span><b>${esc(I18n.t('This message failed its sender checks.'))}</b>
      ${esc(I18n.t('It claims to be from a domain it is not authorised to send for. Treat links and attachments in it as untrusted.'))}</span></div>`;
  }
  const impersonated = from && authSpoofCheck(from);
  if (impersonated) {
    // Tagged with the address it is about: adding that address to the contacts
    // is what answers this banner, and addAddressToContacts removes it on the
    // spot rather than leaving a warning up that is no longer true.
    out += `<div class="mv-banner mv-banner-danger mv-banner-spoof" data-addr="${escAttr(from.address || '')}">${iconHtml('alert', 'mv-banner-icon')}<span><b>${esc(I18n.t('The sender\'s name does not match their address.'))}</b>
      ${esc(I18n.t('You know this name as {addr} — this message came from somewhere else.').replace('{addr}', () => impersonated))}</span>
      <button class="link-btn mv-trust-sender">${esc(I18n.t('This sender is fine'))}</button></div>`;
  }
  return out;
}

/** Client-side twin of authResults.js#spoofedDisplayName, over the contacts
 *  already loaded here. Kept deliberately conservative in the same way: a name
 *  under four characters, or one that is itself an address, is skipped, because
 *  a false alarm is what teaches people to click past the real one. */
function authSpoofCheck(from) {
  const shown = String(from.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const addr = String(from.address || '').trim().toLowerCase();
  if (shown.length < 4 || !addr || shown.includes('@')) return null;
  // Never accuse the user of impersonating themselves. Anyone with two
  // addresses under one name — a work account and a private one, which is the
  // normal case here — sees their OWN sent mail flagged otherwise, and a
  // warning that fires on your own reply is worse than no warning at all.
  if (isOwnAddress(addr)) return null;
  // Addresses the user has said to leave alone. A ticketing system — Jira, a
  // service desk, a CRM — sends as `Whoever Touched The Ticket
  // <service-desk@firma.si>`, which is character for character the shape this
  // check exists to catch and is not an impersonation at all. Once told, it is
  // told for that address, whatever name turns up on the next one.
  if ((state.trustedSenders || []).includes(addr)) return null;
  // Every address the address book knows this name at, not just the first one.
  // A contact ROW is one name + one address (server/contacts.js), so a person
  // with two addresses is two rows: stopping at the first mismatch reports a
  // spoof for the second address of somebody perfectly legitimate.
  const known = [];
  for (const c of state.contacts || []) {
    const cname = String(c?.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const cmail = String(c?.email || '').trim().toLowerCase();
    if (!cname || !cmail || cname !== shown) continue;
    if (cmail === addr) return null; // known at this very address — nothing to say
    known.push(cmail);
  }
  return known.length ? known[0] : null;
}

/* ---------- turning a message into an event ---------- */

/**
 * Whether anything could receive one.
 *
 * Two sources, because one of them is not always there. The calendar view keeps
 * this current while it is open (it knows the moment a calendar is added or
 * disabled), but it only ever runs if the Calendar has been OPENED — so for
 * anyone who lives in their inbox the count stayed at zero forever and
 * "Add to calendar" was simply missing from the ⋯ menu, with nothing to
 * suggest why. The cache below is primed at boot and by the snooze flow, so the
 * entry is there whether or not the Calendar has been visited.
 */
let writableCalendarCount = 0;
let writableCalendarCache = null;
const hasWritableCalendar = () => writableCalendarCount > 0 || (writableCalendarCache?.length || 0) > 0;
window.__hmeljSetWritableCalendars = (n) => { writableCalendarCount = n; };

/**
 * Opens the event editor prefilled from a message.
 *
 * The subject becomes the title and the body becomes the notes, both trimmed —
 * a whole newsletter pasted into an event's description is not what anybody
 * meant by "add this to my calendar". Nobody is entered as an attendee: whoever
 * is listed gets an invitation on Save, and noting down a date is not inviting.
 */
function eventFromMessage(msg) {
  const text = String(msg.text || '').replace(/\r/g, '').trim();
  // `from` is a list on a fetched message (mailparser's shape).
  const fromList = Array.isArray(msg.from) ? msg.from : (msg.from ? [msg.from] : []);
  // Where it came from, as the last line of the notes — the message is how
  // anyone looking at the event later finds out what it was about.
  const sender = fromList[0] ? (fromList[0].name || fromList[0].address) : '';
  const when = fmtDate(msg.date, { long: true });
  const origin = `${I18n.t('Message')}: ${shownSubject(msg.subject)}${sender ? ' — ' + sender : ''}${when ? ', ' + when : ''}`;
  // 2000 characters is a long note and a short email. Past that it is being
  // stored rather than read.
  const body = text.length > 2000 ? text.slice(0, 2000) + '…' : text;
  Calendar.createFrom({
    summary: msg.subject || '',
    description: `${body}${body ? '\n\n' : ''}${origin}`,
    // The day (and time) the message talks about, when it names one — see
    // public/js/eventTime.js. Otherwise the editor's own default.
    ...(window.EventTime?.find(msg) || {}),
  });
}

/** Is this one of the user's own addresses? Inviting yourself to your own
 *  meeting is the sort of thing that looks like a bug to everyone who sees it. */
function isOwnAddress(address) {
  const a = String(address).toLowerCase();
  return (state.identities || []).some((i) => String(i.email || '').toLowerCase() === a)
    || (state.accounts || []).some((x) => String(x.email || '').toLowerCase() === a)
    // …or anything at a catch-all domain (public/js/fromAddress.js). No such
    // domain configured, no difference.
    || (state.identities || []).some((i) => FromAddress.allows(i, state.accounts) && FromAddress.atDomain(a, FromAddress.domainOf(i)));
}

function showAddressMenu(el, x, y) {
  const address = el.dataset.address;
  if (!address) return;
  const name = el.dataset.name || '';
  openCtxMenu([
    { icon: 'copy', label: 'Copy address', onClick: () => copyAddress(address) },
    // The display name rides along when there is one, so the composer shows
    // "Support Desk <support@example.com>" the way it would for a contact.
    { icon: 'compose', label: 'New message', onClick: () => Compose.open({ to: name ? `${name} <${address}>` : address }) },
    { divider: true },
    addToContactsItem(address, name),
    ...filterSenderItem(el, address, name),
    ...trustSenderItem(address),
  ], x, y, { title: name || address, subtitle: name ? address : '' });
}

/** "Filter messages like this…" on the sender of a message. Not on its recipients —
 *  a filter catches by who wrote — and not on your own address. Straight to the
 *  editor: whoever started from the address means this sender, not this subject. */
function filterSenderItem(el, address, name) {
  const entry = el.closest('.mv-card')?.__listEntry;
  if (!entry || String(entry.from?.address || '').toLowerCase() !== address.toLowerCase() || isOwnAddress(address)) return [];
  const accountId = entry.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null);
  return filterLikeThisItems(entry, entry.from).map((it) => ({ ...it, onClick: () => Settings.newFilterFrom({ accountId, from: address, name: name || address }) }));
}

/** Offered only where it would change something: on an address that IS being
 *  flagged, or one already trusted (so the decision can be taken back from the
 *  same place it was made). Nothing on the vast majority of addresses, which
 *  the check never had an opinion about. */
function trustSenderItem(address) {
  const addr = String(address || '').trim().toLowerCase();
  if (!addr) return [];
  if ((state.trustedSenders || []).includes(addr)) {
    return [{ icon: 'warning', label: 'Warn about this sender’s name again', onClick: () => untrustSenderAddress(addr) }];
  }
  const flagged = $$('.mv-banner-spoof').some((b) => (b.dataset.addr || '').toLowerCase() === addr);
  if (!flagged) return [];
  return [{ icon: 'shield', label: 'Never warn about this sender’s name', onClick: () => trustSenderAddress(addr) }];
}

async function untrustSenderAddress(addr) {
  try {
    const { senders } = await API.untrustSender(addr);
    state.trustedSenders = senders || [];
    toast(I18n.t('Warning about this sender turned back on'));
    // The banner it suppressed is only rebuilt when the message is, so say what
    // will happen rather than pretending it already has.
  } catch (e) {
    toast(I18n.t('Could not save that') + ': ' + e.message, 6000);
  }
}

/**
 * The third entry: this person, in the address book, from where you are
 * reading their mail.
 *
 * It is deliberately a note rather than a missing row in the two cases where
 * there is nothing to do — see openCtxMenu on why. "Already in contacts" is
 * the answer to the question the user came to the menu with; leaving the row
 * out entirely just makes them wonder whether they mis-clicked.
 */
function addToContactsItem(address, name) {
  const addr = address.toLowerCase();
  if (isOwnAddress(addr)) return { icon: 'user', label: 'This is your own address', disabled: true };
  const known = (state.contacts || []).some((c) => String(c?.email || '').trim().toLowerCase() === addr);
  if (known) return { icon: 'contacts', label: 'Already in contacts', disabled: true };
  return { icon: 'user-plus', label: 'Add to contacts', onClick: () => addAddressToContacts(address, name) };
}

/**
 * Saves one address to the address book.
 *
 * The display name goes in exactly as the header spelled it, which matters
 * beyond tidiness: the spoofed-name warning (authSpoofCheck) compares the two
 * character for character, so a contact stored under a tidied-up name would
 * leave the warning firing on every message this person sends.
 *
 * Which is the other half of this — the warning on any message open right now
 * is answered the moment the contact exists, so it goes immediately rather
 * than standing there until the message is reopened. That case is the whole
 * reason for this menu entry: mail from a known person's second address is
 * flagged, and the fix should be one gesture away from the flag.
 *
 * De-duplication is the server's (addContacts in server/contacts.js, on the
 * lowercased address), so a second row for a name already in the book — a
 * colleague's work address next to their private one — is added, and the same
 * address twice is not.
 */
async function addAddressToContacts(address, name) {
  try {
    const { added } = await API.addContacts([{ name, email: address }]);
    // Not the local array with a row pushed onto it: the server assigns the id
    // and decides what counted as a duplicate, and compose's autocomplete reads
    // this same list.
    state.contacts = await API.contacts();
    if (!added) { toast(I18n.t('Already in contacts')); return; }
    const addr = address.toLowerCase();
    $$('.mv-banner-spoof').forEach((b) => {
      if ((b.dataset.addr || '').toLowerCase() === addr) b.remove();
    });
    toast(`${I18n.t('Added to contacts')}: ${name || address}`);
  } catch (e) {
    toast(I18n.t('Could not add contacts: ') + e.message, 5000);
  }
}

async function copyAddress(address) {
  try { await navigator.clipboard.writeText(address); toast(I18n.t('Copied')); }
  catch { toast('Could not copy to clipboard'); }
}

/**
 * Binds the address menu for a whole card at once — delegated, so it covers
 * every header line (From, To, Cc) and survives the header being rebuilt.
 *
 * Long-press for touch, because a phone has no right button. bindLongPress
 * fires on a timer; `user-select: none` on the chip (see app.css) is what stops
 * the browser's own text-selection handles racing it for the same gesture.
 */
function bindAddressMenu(card) {
  card.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.mv-addr');
    if (!el) return;
    e.preventDefault();
    showAddressMenu(el, e.clientX, e.clientY);
  });
  bindLongPress(card, (x, y) => {
    const el = document.elementFromPoint(x, y)?.closest?.('.mv-addr');
    if (el) showAddressMenu(el, x, y);
  });
}

/**
 * "…and it lives in Arhiv" — the one thing a message read outside its own
 * folder does not otherwise say.
 *
 * Shown only where it ADDS something, which is three exclusions rather than a
 * rule about the unified view: nothing when the folder is the one already being
 * looked at (the folder list on the left is saying it), nothing for INBOX
 * (which is where mail is unless stated otherwise, and a chip on every row of
 * All inboxes is noise), and nothing for a pseudo-folder, which is not a place
 * mail can be. What is left is exactly the interesting case — a message the
 * unified view, a search, or a conversation is showing from somewhere else.
 *
 * The leaf name, not the path: "[Gmail]/Poslano" is read as "Poslano", with the
 * whole path on hover. Its icon comes from the folder tree when this account's
 * tree is loaded (it is not, in the unified view), and falls back to a plain
 * folder otherwise.
 */
function folderChipHtml(msg) {
  const path = msg.__folder;
  if (!path || path.startsWith('__')) return '';
  if (path === state.currentFolder) return '';
  if (path.toUpperCase() === 'INBOX') return '';
  const known = (state.folders || []).find((f) => f.path === path);
  // '/' first. A '.' is only treated as a hierarchy delimiter under an INBOX.
  // prefix — that is the Courier-style layout ("INBOX.Arhiv") the dot actually
  // means something in. Splitting on any dot would turn a folder NAMED
  // "Racuni 2026.arhiv" into "arhiv", and a dot in a name is the commoner case
  // of the two.
  const leaf = known?.name
    || (path.includes('/') ? path.slice(path.lastIndexOf('/') + 1)
      : /^INBOX\./i.test(path) ? path.slice(path.lastIndexOf('.') + 1)
        : path);
  const icon = iconHtml(known ? folderIcon(known, state.accounts.find((a) => a.id === (msg.__account || state.currentAccount))) : 'folder');
  return `<span class="mv-folder" title="${escAttr(path)}">${icon}<span data-no-i18n>${esc(leaf)}</span></span>`;
}

/**
 * One icon from public/images, as markup.
 *
 * Drawn with a CSS mask rather than an `<img>`, which is what lets a file on
 * disk still take the colour of the thing it sits in: the SVGs are authored
 * with `fill="currentColor"`, and an `<img>` resolves that against the image's
 * OWN document — black — so every one of them would stay black in dark mode.
 * A mask ignores the file's colours entirely and paints its shape in
 * `currentColor`, so one file serves both themes, hover, and the disabled
 * state.
 *
 * Sized in `em`, so an icon tracks whatever text size its button is set at.
 *
 * Adding an icon: drop the .svg in public/images and use its basename here.
 * If it is one that appears on a screen someone may open OFFLINE, add it to
 * SHELL in public/sw.js as well — the service worker runtime-caches everything
 * else it serves, but only after it has been fetched once.
 */
function iconHtml(name, cls = '') {
  return `<span class="app-icon${cls ? ' ' + cls : ''}" style="--icon:url(/images/${name}.svg)" aria-hidden="true"></span>`;
}

/** The date in a message's sender block: "Today, 11:42", "Yesterday, 17:20",
 *  otherwise the long date — the redesign's form, in the app's date settings. */
function readerDate(date) {
  if (!date) return '';
  const d = new Date(date);
  const group = dayGroupOf(d);
  if (group === 'today') return I18n.t('Today, {time}').replace('{time}', clockOf(d));
  if (group === 'yesterday') return I18n.t('Yesterday, {time}').replace('{time}', clockOf(d));
  return fmtDate(d, { long: true });
}

/** The attachments of a message as tiles (icon, name, size). Shared by the
 *  reading pane and the scheduled preview; `href` null draws a static tile for
 *  a file that only exists in the send queue. */
function attachmentTileHtml(a, href) {
  const inner = `<span class="attach-ico">${iconHtml(attachIcon(a.filename))}</span>
    <span class="attach-text"><span class="attach-name" data-no-i18n>${esc(a.filename)}</span><span class="attach-size">${esc(fmtBytes(a.size))}</span></span>`;
  return href
    ? `<a class="attach-chip" href="${escAttr(href)}" data-filename="${escAttr(a.filename)}" data-content-type="${escAttr(a.contentType || '')}" title="${escAttr(a.filename)}">${inner}</a>`
    : `<span class="attach-chip attach-chip-static" title="${escAttr(a.filename)}">${inner}</span>`;
}

/**
 * One message, rendered: header card, sandboxed body frame, attachments, and
 * every control that acts on that message.
 *
 * Returns an element rather than filling the reading pane, because with
 * conversation view on the pane holds SEVERAL of these at once (see
 * openThread). That is also why nothing in here uses an id — there is no such
 * thing as "the" body slot or "the" ⋯ button any more — and why the frame's
 * build options are parked on the element itself, for refreshOpenMessageTheme
 * to find when the theme changes under an open message.
 *
 * `listEntry` is the list row (or, inside a thread, that message's envelope
 * from the thread listing): the object flag changes are written back to, so
 * the list repaints without a round trip.
 *
 * `inThread` says this card is one of a stack rather than the whole reading
 * pane, which is the only thing that decides whether the quoted half of a
 * reply opens collapsed — see the quote block in messageFrame.js.
 *
 * The subject, the toolbar and the reply bar are not part of the card: they
 * belong to the pane as a whole (mountReadingChrome), once per conversation.
 * Everything a single card can do is on its ⋯ menu (openCardMenu).
 */
function buildMessageCard(msg, listEntry, { collapsed = null, inThread = false } = {}) {
  const from = msg.from?.[0] || {};
  const fontFamily = migrateFontValue(state.settings.messageFont);
  const fontSize = state.settings.messageFontSize || 15;
  // Whether those two are FORCED over the message's own fonts — see
  // messageFrame.js#buildDoc and the setting's note in server/store.js.
  const fontOverride = !!state.settings.messageFontOverride;
  const prio = msg.priority && msg.priority !== 'normal'
    ? `<span class="mv-prio${msg.priority === 'high' ? ' mv-priority-high' : ''}" title="${escAttr(I18n.t('Priority'))}">${iconHtml(msg.priority === 'high' ? 'alert' : 'chevron-down')}${esc(I18n.t(msg.priority === 'high' ? 'High priority' : 'Low priority'))}</span>` : '';
  const authed = authChip(msg);

  let banner = authBanner(msg);
  if (msg.blockedRemote > 0) {
    // "Never load" and "Ask per message" override the list of trusted domains, so adding to it from
    // here would do nothing at all.
    const canTrust = msg.senderDomain && !['never', 'ask'].includes(state.settings.externalImages);
    banner += `<div class="mv-banner">${iconHtml('image', 'mv-banner-icon')}<span>${esc(I18n.t('{n} external image(s) blocked.').replace('{n}', msg.blockedRemote))}</span>
      <span class="mv-banner-acts"><button class="btn-sm mv-show-images">${esc(I18n.t('Show images'))}</button>
      ${canTrust ? `<button class="link-btn mv-trust-domain">${esc(I18n.t('Always trust {domain}').replace('{domain}', msg.senderDomain))}</button>` : ''}</span></div>`;
  }
  // A read receipt is never sent automatically or silently (see the route in
  // server/index.js for why) — the banner says who asked, and the button is the
  // only thing that sends it. $MDNSent is RFC 3503's "already answered" marker,
  // set by whichever client sent the receipt, this one included.
  // The address is flattened server-side (messageParse.js, and contentCache.js
  // for anything cached before that) — but this is the line that rendered
  // "[object Object]" at a user, so it does not trust that on its own.
  const receiptTo = typeof msg.headers?.dispositionNotificationTo === 'string'
    ? msg.headers.dispositionNotificationTo
    : (msg.headers?.dispositionNotificationTo?.value?.[0]?.address || msg.headers?.dispositionNotificationTo?.text || '');
  // Newsletters that publish a way out (RFC 2369/8058 — see server/unsubscribe.js).
  // Off-switch in Settings › Reading, because the OFFER is the decision: nothing
  // is sent without the button, but unsubscribing does tell a sender the address
  // is read, which on mail you never asked for is not always what you want.
  const unsub = state.settings.unsubscribeButton !== false ? msg.headers?.listUnsubscribe : null;
  let unsubBanner = '';
  if (unsub) {
    const what = unsub.source === 'body'
      // Said differently on purpose: the sender didn't publish a way out, this
      // is the most likely link in the message. Worth being honest about, since
      // it may land on a preferences page rather than a confirmation.
      ? I18n.t('Unsubscribe link found in this message')
      : unsub.method === 'open' ? I18n.t('Opens the sender\'s unsubscribe page')
        : unsub.method === 'mail' ? I18n.t('Sends an unsubscribe message') : I18n.t('Unsubscribes you in one step');
    // Compact by default (settings.unsubscribeBannerCompact): one line, "This
    // is a newsletter." and the button, with the explanation folded away
    // behind the icon. It appears above the first line of every newsletter.
    const unsubMin = state.settings.unsubscribeBannerCompact !== false;
    // Already done once? Say so, with the date and where it went, instead of
    // offering the button as though nothing had happened. Recorded per SENDER,
    // so every message from this newsletter says it (server/store.js). The
    // button stays, worded as a repeat: a sender that keeps mailing you is
    // exactly when you want to press it again.
    const already = msg.unsubscribed;
    const said = already
      ? unsubSaid(already, already.at)
      : `${esc(I18n.t('Newsletter'))} — ${esc(what)} (${esc(unsub.label || '')}).`;
    const lead = already ? I18n.t('Unsubscribed') : I18n.t('This is a newsletter.');
    unsubBanner = `<div class="mv-banner mv-unsub-banner${unsubMin ? ' mv-unsub-min' : ''}${already ? ' mv-unsub-done' : ''}">
      <button class="mv-unsub-expand" title="${escAttr(I18n.t('Newsletter'))}" aria-label="${escAttr(I18n.t('Newsletter'))}" aria-expanded="${unsubMin ? 'false' : 'true'}">${iconHtml(already && already.method !== 'open' ? 'check' : 'mail')}</button>
      <span class="mv-unsub-lead">${esc(lead)}</span>
      <span class="mv-unsub-what">${said}</span>
      <button class="btn-sm mv-unsubscribe">${esc(I18n.t(already ? 'Unsubscribe again' : 'Unsubscribe'))}</button></div>`;
  }
  if (receiptTo && !listEntry?.flags?.includes?.('$MDNSent') && !msg.flags?.includes?.('$MDNSent')) {
    banner += `<div class="mv-banner mv-receipt-banner">${iconHtml('mail', 'mv-banner-icon')}<span>${esc(I18n.t('The sender asked to be told when you read this'))}
      (<span data-no-i18n>${esc(receiptTo)}</span>).</span>
      <button class="btn-sm mv-send-receipt">${esc(I18n.t('Send receipt'))}</button></div>`;
  }

  const attach = msg.attachments.filter((a) => !a.inlineUsed);

  // "lena@berger.example to max@berger.example" (prototype): the sender's
  // address, then who it went to — names where there are any, the address on
  // hover and in each chip's menu.
  const recipients = toPeople(msg.to).map((p) => addrChip(p, { show: 'name' })).filter(Boolean).join(', ') || esc(I18n.t('me'));
  const toLine = esc(I18n.t('{from} to {to}'))
    // In one pass, through a function: a name may contain "$&" or "{to}".
    .replace(/\{(from|to)\}/g, (_, k) => (k === 'to' ? recipients : from.address ? addrChip(from, { show: 'address' }) : ''))
    + (msg.cc.length ? ` · ${esc(I18n.t('Cc'))}: ${msg.cc.map((p) => addrChip(p, { show: 'name' })).join(', ')}` : '');
  const person = { name: from.name || '', address: from.address || '' };

  // The header's collapsed/expanded position is remembered across messages
  // (settings.messageHeaderCollapsed) — `collapsed` overrides it for the older
  // messages of a conversation, which always start collapsed no matter what.
  // Collapsed is the sender line alone: who and when, the two things you scan
  // a stack of messages for.
  // A phone opens with sender and time only and remembers its own position on
  // the device, so it neither follows nor changes what the desktop shows.
  const phone = isMobileViewport();
  const startCollapsed = collapsed !== null ? collapsed
    : phone ? localStorage.getItem('hmelj-phone-details') !== '1' : !!state.settings.messageHeaderCollapsed;

  const card = document.createElement('article');
  card.className = 'mv-card';
  card.innerHTML = `
    <div class="mv-header-card${startCollapsed ? ' mv-head-collapsed' : ''}${phone && collapsed === null ? ' mv-head-brief' : ''}">
      <div class="mv-sender">
        <span class="mv-avatar" style="--av:${escAttr(avatarColor(person.address || person.name))}" aria-hidden="true">${esc(avatarInitials(person.name, person.address))}</span>
        <div class="mv-sender-main">
          <div class="mv-from-line" data-no-i18n><span class="mv-from-name">${addrChip(from, { show: 'name' }) || esc(I18n.t('(unknown)'))}</span>${authed}${prio}</div>
          <div class="mv-to-line" data-no-i18n>${toLine}</div>
          <div class="mv-date mv-date-under" title="${escAttr(fmtDate(msg.date, { long: true }))}">${esc(readerDate(msg.date))}</div>
        </div>
        <div class="mv-sender-side">
          <span class="mv-date" title="${escAttr(fmtDate(msg.date, { long: true }))}">${esc(readerDate(msg.date))}</span>
          <div class="mv-header-icons">
            ${inThread ? `<button type="button" class="icon-btn mv-fold" title="${escAttr(I18n.t('Collapse this message'))}" aria-label="${escAttr(I18n.t('Collapse this message'))}">${iconHtml('collapse-all')}</button>` : ''}
            <button type="button" class="icon-btn mv-head-toggle" aria-expanded="${startCollapsed ? 'false' : 'true'}" title="${escAttr(I18n.t(startCollapsed ? 'Show details' : 'Hide details'))}" aria-label="${escAttr(I18n.t(startCollapsed ? 'Show details' : 'Hide details'))}">${iconHtml(startCollapsed ? 'chevron-down' : 'chevron-up')}</button>
            <button type="button" class="icon-btn mv-more" title="${escAttr(I18n.t('More actions'))}" aria-label="${escAttr(I18n.t('More actions'))}" aria-haspopup="menu">${iconHtml('more')}</button>
          </div>
        </div>
      </div>
      ${folderChipHtml(msg) ? `<div class="mv-meta-chips">${folderChipHtml(msg)}</div>` : ''}
      ${answerNoteHtml(listEntry, msg)}
      ${banner}
      ${unsubBanner}
    </div>
    ${invitationHtml(msg)}
    <div class="mv-body mv-body-slot"></div>
    ${attach.length ? `<div class="mv-attachments">${attach.map((a) =>
      attachmentTileHtml(a, API.attachmentUrl(msg.__folder, msg.uid, a.index, msg.__account))).join('')}${
      // Only from two up: offering to bundle a single file is a longer way of
      // doing what the tile beside it already does. `download` and a plain
      // href, so this is the browser's own download rather than something this
      // app has to hold in memory and hand over.
      attach.length > 1 ? `<a class="attach-chip attach-chip-all" download href="${escAttr(API.attachmentsZipUrl(msg.__folder, msg.uid, msg.__account))}"
        title="${escAttr(I18n.t('Download every attachment on this message as one .zip'))}"><span class="attach-ico">${iconHtml('download')}</span>
        <span class="attach-text"><span class="attach-name">${esc(I18n.t('Download all'))}</span><span class="attach-size">${attach.length} · ${esc(fmtBytes(attach.reduce((n, a) => n + (a.size || 0), 0)))}</span></span></a>` : ''
    }</div>` : ''}`;

  // Everything a rebuild of just the iframe needs (theme change) and everything
  // a reload of the whole card needs (the user allowing this message's images).
  card.__frameOpts = { html: msg.html, imageHosts: imageHostsOf(msg), text: msg.text, fontFamily, fontSize, fontOverride, fonts: state.customFonts, expandQuote: !inThread };
  card.__msg = msg;
  card.__listEntry = listEntry;
  $('.mv-body-slot', card).appendChild(MessageFrame.create({ ...card.__frameOpts, ...themeColorsForFrame() }));

  bindAddressMenu(card);
  bindInvitation(card, listEntry, msg);

  // :not(.attach-chip-all) — the bundle chip is a plain download and must keep
  // its default action. Without this it is swallowed like every other chip and
  // handed to the attachment VIEWER, which would try to preview a .zip.
  $$('.attach-chip:not(.attach-chip-all)', card).forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    AttachmentViewer.open({ url: a.href, filename: a.dataset.filename, contentType: a.dataset.contentType });
  }));

  // On the warning itself, which is the one place you are certainly looking when
  // you disagree with it. Same action as the address chip's menu entry.
  $('.mv-trust-sender', card)?.addEventListener('click', () =>
    trustSenderAddress(msg.from?.[0]?.address, msg.from?.[0]?.address));
  // Per message and not remembered: unfolding one banner says what this sender
  // offers, not that the setting was wrong.
  $('.mv-unsub-expand', card)?.addEventListener('click', (e) => {
    const b = e.currentTarget.closest('.mv-unsub-banner');
    const min = b.classList.toggle('mv-unsub-min');
    e.currentTarget.setAttribute('aria-expanded', min ? 'false' : 'true');
  });
  // Whatever the banner ends up saying afterwards is a result, not a standing
  // offer, so it is always shown in full.
  const unsubDone = (text) => {
    const b = $('.mv-unsub-banner', card);
    b.classList.remove('mv-unsub-min');
    b.innerHTML = `${iconHtml('check', 'mv-banner-icon')}<span>${text}</span>`;
  };
  $('.mv-unsubscribe', card)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const info = msg.headers.listUnsubscribe;
    const prompt = info.method === 'open'
      ? I18n.t('Open the unsubscribe page at {x}?').replace('{x}', () => info.label)
      : I18n.t('Send an unsubscribe request to {x}?').replace('{x}', () => info.label);
    if (!await Dialog.confirm(prompt, { title: I18n.t('Unsubscribe'), okLabel: I18n.t('Unsubscribe') })) return;
    // An ordinary link is opened HERE, not by the server: it is a page for a
    // person to finish, and opening it inside the click keeps a pop-up blocker
    // out of it (a window.open after an await is the classic way to lose one).
    if (info.method === 'open') {
      MessageFrame.openLink(info.http);
      // Still told the server, so this is written down under the sender like
      // the other two — it cannot know whether you finished on that page, but
      // "opened on the 27th" beats offering the button as if nothing happened.
      withMsgCtx(listEntry, (folder, acct) => API.unsubscribe(folder, listEntry.uid, acct))
        .then((r) => unsubDone(unsubSaid(r)))
        .catch(() => unsubDone(esc(I18n.t('Unsubscribe page opened'))));
      return;
    }
    btn.disabled = true;
    try {
      const r = await withMsgCtx(listEntry, (folder, acct) => API.unsubscribe(folder, listEntry.uid, acct));
      // Says WHAT was done and how it went, not just that something was sent —
      // an unsubscribe you cannot verify is barely better than none.
      unsubDone(unsubSaid(r));
      msg.unsubscribed = r;
    } catch (err) {
      btn.disabled = false;
      toast('Unsubscribe failed: ' + err.message, 5000);
    }
  });
  $('.mv-send-receipt', card)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await withMsgCtx(listEntry, (folder, acct) => API.sendReceipt(folder, listEntry.uid, acct));
      // The banner is replaced rather than removed: "nothing happened" is
      // exactly what the old version looked like.
      $('.mv-receipt-banner', card).innerHTML = `${iconHtml('check', 'mv-banner-icon')}<span>${esc(I18n.t('Read receipt sent'))} (<span data-no-i18n>${esc(r.to || '')}</span>).</span>`;
    } catch (err) {
      btn.disabled = false;
      toast('Could not send the receipt: ' + err.message);
    }
  });
  $('.mv-show-images', card)?.addEventListener('click', () => reloadCard(card, { allowImages: true }));
  $('.mv-trust-domain', card)?.addEventListener('click', async () => {
    const list = new Set(state.settings.trustedDomains || []);
    list.add(msg.senderDomain);
    state.settings = await saveServerSettings({ trustedDomains: [...list] });
    reloadCard(card, {});
  });
  /** Show/hide the full header block. Remembered as a setting, so the next
   *  message you open comes up the way you left the last one — that is the
   *  whole point of it being a persisted position rather than a per-message
   *  one. Inside a conversation the older cards still override it (they always
   *  start collapsed); toggling any of them still moves the remembered state. */
  function setHeadCollapsed(on, { remember = true } = {}) {
    const head = $('.mv-header-card', card);
    head.classList.toggle('mv-head-collapsed', on);
    const btn = $('.mv-head-toggle', card);
    btn.innerHTML = iconHtml(on ? 'chevron-down' : 'chevron-up');
    btn.title = I18n.t(on ? 'Show details' : 'Hide details');
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', on ? 'false' : 'true');
    if (remember && phone) localStorage.setItem('hmelj-phone-details', on ? '0' : '1');
    else if (remember && !!state.settings.messageHeaderCollapsed !== on) {
      state.settings.messageHeaderCollapsed = on;
      // Fire-and-forget: this is a remembered position, not something to block
      // the click on, and a failed save just means the next message opens the
      // way the last saved one did.
      saveServerSettings({ messageHeaderCollapsed: on }).catch(() => {});
    }
  }
  $('.mv-fold', card)?.addEventListener('click', (e) => { e.stopPropagation(); foldCard(card); });
  $('.mv-head-toggle', card).addEventListener('click', (e) => {
    e.stopPropagation();
    setHeadCollapsed(!$('.mv-header-card', card).classList.contains('mv-head-collapsed'));
  });
  // A collapsed header is also a click target in its own right — the same
  // gesture that opens a collapsed message of a conversation.
  $('.mv-header-card', card).addEventListener('click', (e) => {
    const head = e.currentTarget;
    if (!head.classList.contains('mv-head-collapsed')) return;
    if (e.target.closest('button, a, .mv-banner, .mv-addr')) return; // ⋯ / "show images" / an address mean themselves
    setHeadCollapsed(false);
  });
  $('.mv-more', card).addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    openCardMenu(card, r.right - 180, r.bottom + 4, { everything: true });
  });
  return card;
}

/** Star or unstar the message ONE card shows (the toolbar's star acts on the
 *  whole conversation instead — see mountReadingChrome). */
async function cardToggleStar(card) {
  const listEntry = card.__listEntry;
  const on = !listEntry.flagged;
  try {
    await trackMutation(withMsgCtx(listEntry, (folder, acct) => API.flags(folder, [listEntry.uid], on ? ['\\Flagged'] : [], on ? [] : ['\\Flagged'], acct)));
  } catch (err) { toast('Could not star message: ' + err.message); return; }
  listEntry.flagged = on;
  // A conversation row draws one star for the whole thread, so starring any
  // one of its messages has to be reflected there too.
  const row = state.messages.find((r) => r.threadUids?.includes(listEntry.uid));
  if (row && on) row.threadFlagged = true;
  repaintRows();
  // Starred is dealt with: it goes to its place in the list (js/returned.js).
  const back = listEntry.returned ? listEntry : row;
  if (on && back?.returned) Returned.tickOff(back);
}

async function cardToggleRead(card) {
  const listEntry = card.__listEntry;
  const seen = !listEntry.seen;
  try {
    await trackMutation(withMsgCtx(listEntry, (folder, acct) => API.flags(folder, [listEntry.uid], seen ? ['\\Seen'] : [], seen ? [] : ['\\Seen'], acct)));
  } catch (err) { toast('Could not update message: ' + err.message); return; }
  listEntry.seen = seen;
  noteMemberRead(listEntry, seen);
  repaintRows(); loadFolders();
}

/**
 * The ⋯ menu of one message: "all the other actions" of the redesign.
 *
 * `everything` adds what the pane's toolbar and reply bar already offer
 * (reply, forward, archive, delete, read, snooze, move, star). It is on for a
 * card's own ⋯ and on a phone, where there is no toolbar; off for the
 * desktop toolbar's ⋯, which would otherwise list its own buttons again.
 * `icon` is read by the menu once it draws icons (CONTRACT-menu); before that
 * it is ignored.
 */
function openCardMenu(card, x, y, { everything = false } = {}) {
  const msg = card.__msg;
  const listEntry = card.__listEntry;
  const sender = msg.from?.[0] || listEntry?.from || {};
  const items = [];
  if (everything) items.push({ label: 'Reply', icon: 'reply', onClick: () => Compose.reply(msg, false) });
  items.push({ label: 'Reply all', icon: 'reply-all', onClick: () => Compose.reply(msg, true) });
  if (everything) {
    items.push({ label: 'Forward', icon: 'forward', onClick: () => Compose.forward(msg, msg.__folder) });
    items.push({ label: listEntry?.seen ? 'Mark as unread' : 'Mark as read', icon: listEntry?.seen ? 'mail' : 'mail-open', onClick: () => cardToggleRead(card) });
    items.push(...Returned.menuItems(openRow()), ...snoozeMenuItems(listEntry, x, y).map((it) => ({ ...it, icon: 'snooze' })));
    items.push({ label: 'Move', icon: 'move', onClick: () => showMoveDialog(msg, listEntry) });
    items.push({ label: listEntry?.flagged ? 'Unstar' : 'Star', icon: 'star', onClick: () => cardToggleStar(card) });
  }
  // Archive is a toolbar button; Junk (and "out of Archive") are not.
  items.push(...refileMenuItems(listEntry)
    .filter((it) => everything || !/^Move to Archive$/.test(it.label))
    .map((it) => ({ icon: /spam/i.test(it.label) ? 'spam' : 'archive', ...it })));
  // The fetched message, not the list entry, for the sender and subject:
  // it carries the original subject even where a subject rule shortened
  // the one shown in the list (subjectOriginal).
  items.push(...filterLikeThisItems(listEntry, msg.from?.[0] || listEntry?.from)
    .map((it) => ({ ...it, icon: 'filter', onClick: () => askFilterLikeThis(
      listEntry?.account?.id || (state.currentAccount !== 'all' ? state.currentAccount : null),
      msg.from?.[0] || listEntry?.from, listEntry?.subjectOriginal || msg.subject || '') })));
  // Same bar Ctrl+F opens — the menu entry exists because a phone has no Ctrl
  // key. Scoped to THIS message's frame: in a conversation the pane holds
  // several, and "search in message" means the one whose menu was opened.
  items.push({ label: 'Search in message', icon: 'search', onClick: () => MessageFind.open($('iframe.mv-body-frame', card)) });
  // The text size of every message body on this device, with the current one
  // beside it. Pinching does the same; this is the way that can be seen.
  items.push({ label: 'Text size', icon: 'text-size', hint: MessageZoom.percent(), onClick: () => MessageZoom.open({ ms: 8000 }) });
  // Offered only where there is somewhere to put it — a read-only calendar
  // cannot take one, and neither can no calendar at all.
  if (hasWritableCalendar()) items.push({ label: 'Add to calendar', icon: 'calendar', onClick: () => eventFromMessage(msg) });
  items.push({ label: 'Download', icon: 'download', onClick: () => downloadMessage(msg) });
  items.push({ label: 'View headers', icon: 'file', onClick: () => showHeadersDialog(msg) });
  items.push({ label: 'Print', icon: 'file', onClick: () => printMessage(msg) });
  // Opening a whole new tab is an awkward gesture on a phone — desktop only.
  if (!isMobileViewport()) items.push({ label: 'Open in new view', icon: 'open-with', onClick: () => openMessageInNewView(msg) });
  if (everything) items.push({ label: 'Delete', icon: 'trash', danger: true, onClick: () => quickDelete(listEntry) });
  openCtxMenu(items, x, y, { title: sender.name || sender.address || '', subtitle: msg.subject || '' });
}

/* ---------- the reading pane's own chrome (redesign) ----------
 * Toolbar on top, the subject under it, the reply bar at the bottom. One set
 * per pane rather than per card: a conversation is one thing to archive,
 * delete or star — the same as its row in the list, whose functions these
 * call (quickRefile, quickDelete, quickToggleRead, toggleRowStar). The
 * message-level ones (move, reply, the ⋯) go to the newest card, which is the
 * one being read.
 */

/** The newest real card in the pane — what reply and ⋯ act on. */
function primaryCard(view = $('#message-view')) {
  const cards = $$('.mv-card:not(.mv-stub)', view);
  return cards[cards.length - 1] || null;
}

/** The opened row as the list knows it NOW (a reload replaces the objects). */
function openRow(view = $('#message-view')) {
  const row = view?.__row;
  if (!row) return null;
  const key = rowKey(row);
  return state.messages.find((x) => rowKey(x) === key) || row;
}

function mountReadingChrome(view, row, subject) {
  view.querySelectorAll(':scope > .mv-chrome').forEach((el) => el.remove());
  view.__row = row;
  const btn = (act, icon, label, extra = '') =>
    `<button type="button" class="mv-tb-btn" data-act="${act}" title="${escAttr(I18n.t(label))}" aria-label="${escAttr(I18n.t(label))}"${extra}>${iconHtml(icon)}</button>`;
  const bar = document.createElement('div');
  bar.className = 'mv-toolbar mv-chrome';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', I18n.t('Message actions'));
  const nav = readingNavHtml();
  bar.innerHTML = `${nav.back}${btn('archive', 'archive', 'Move to Archive')}${btn('delete', 'trash', 'Delete')}${btn('read', 'mail', 'Mark as unread')}${btn('snooze', 'snooze', 'Snooze')}${btn('move', 'move', 'Move')}${btn('star', 'star', 'Star', ' aria-pressed="false"')}
    <span class="mv-tb-gap"></span>${nav.steps}${btn('more', 'more', 'More actions', ' aria-haspopup="menu"')}`;
  const title = document.createElement('h1');
  title.className = 'mv-title mv-chrome';
  title.setAttribute('data-no-i18n', '');
  title.textContent = shownSubject(subject);
  const reply = document.createElement('div');
  reply.className = 'mv-replybar mv-chrome';
  reply.innerHTML = `<button type="button" class="mv-reply-btn" data-act="reply">${iconHtml('reply')}<span class="mv-reply-long"></span><span class="mv-reply-short">${esc(I18n.t('Reply'))}</span></button>
    <button type="button" class="mv-forward-btn" data-act="forward" title="${escAttr(I18n.t('Forward'))}" aria-label="${escAttr(I18n.t('Forward'))}">${iconHtml('forward')}<span>${esc(I18n.t('Forward'))}</span></button>
    <span class="mv-replybar-icons">${btn('archive', 'archive', 'Move to Archive')}${btn('delete', 'trash', 'Delete')}${btn('snooze', 'snooze', 'Snooze')}</span>`;
  view.prepend(title);
  view.prepend(bar);
  view.append(reply);
  const onAct = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    e.stopPropagation();
    readingAct(b.dataset.act, b);
  };
  bar.addEventListener('click', onAct);
  reply.addEventListener('click', onAct);
  syncReadingChrome();
}

/** One of the chrome's buttons (toolbar, reply bar, phone top row). */
async function readingAct(act, anchor) {
  const view = $('#message-view');
  const row = openRow(view);
  const card = primaryCard(view);
  const r = anchor.getBoundingClientRect();
  // Archive and delete take the whole conversation with them, so a pane that
  // still shows what is left of it afterwards (dropOpenCard only removes the
  // newest card) is closed — the same as when it was a single message.
  const listed = row && state.messages.includes(row);
  const closeIfGone = () => {
    if (listed && !state.messages.includes(row) && state.openKey === rowKey(row)) closeMessage();
  };
  switch (act) {
    case 'back': closeMessage(); break;
    case 'prev': stepMessage(-1); break;
    case 'next': stepMessage(1); break;
    case 'archive': if (row) { quickRefile(row, 'archive'); closeIfGone(); } break;
    case 'delete': if (row) { await quickDelete(row); closeIfGone(); } break;
    case 'read': if (row) quickToggleRead(row); break;
    case 'snooze': if (row) openSnoozeMenu(row, r.left, r.bottom + 4); break;
    case 'move': if (card) showMoveDialog(card.__msg, card.__listEntry, { x: r.left, y: r.bottom + 4 }); break;
    case 'star': if (row) toggleRowStar(row); break;
    case 'more': if (card) openCardMenu(card, r.right - 220, r.bottom + 4, { everything: isMobileViewport() }); break;
    case 'reply': if (card) Compose.reply(card.__msg, false); break;
    case 'forward': if (card) Compose.forward(card.__msg, card.__msg.__folder); break;
  }
}

/** Brings the chrome's state (read, starred, what applies here) in line with
 *  the row — after every list paint, since that is when any of it changes. */
function syncReadingChrome() {
  const view = $('#message-view');
  const top = $('#mv-top-actions');
  const open = view && !view.hidden && view.__row && view.querySelector(':scope > .mv-toolbar');
  if (top) top.hidden = !open;
  if (view && !view.hidden) syncReadingNav();
  if (!open) return;
  const row = openRow(view);
  const card = primaryCard(view);
  const unread = rowUnread(row);
  const starred = rowStarred(row);
  const archive = refileFor(row, 'archive');
  const canSnooze = snoozeMenuItems(row, 0, 0)[0];
  const set = (sel, fn) => $$(sel).forEach(fn);
  set('#message-view .mv-chrome [data-act="archive"]', (b) => { b.hidden = !archive || archive.here; });
  set('#message-view .mv-chrome [data-act="snooze"]', (b) => {
    b.hidden = !canSnooze;
    if (canSnooze) { const l = I18n.t(canSnooze.label === 'Un-snooze' ? 'Un-snooze' : 'Snooze'); b.title = l; b.setAttribute('aria-label', l); }
  });
  set('#message-view .mv-chrome [data-act="read"]', (b) => {
    const l = I18n.t(unread ? 'Mark as read' : 'Mark as unread');
    b.innerHTML = iconHtml(unread ? 'mail-open' : 'mail'); b.title = l; b.setAttribute('aria-label', l);
  });
  set('#message-view .mv-chrome [data-act="move"], #message-view .mv-chrome [data-act="more"]', (b) => { b.hidden = !card; });
  set('#message-view .mv-chrome [data-act="star"], #btn-mv-star', (b) => {
    const l = I18n.t(starred ? 'Unstar' : 'Star');
    b.innerHTML = iconHtml(starred ? 'star-filled' : 'star'); b.title = l; b.setAttribute('aria-label', l);
    b.setAttribute('aria-pressed', String(starred)); b.classList.toggle('on', starred);
  });
  Returned.paintNote(view);
  const reply = $('#message-view > .mv-replybar');
  if (reply) {
    reply.hidden = !card;
    const from = card?.__msg?.from?.[0] || {};
    // The whole name: a first word is as often a title or half a company.
    const who = String(from.name || from.address || '').trim();
    const long = $('.mv-reply-long', reply);
    if (long) long.textContent = I18n.t('Write a reply to {name}').replace('{name}', () => who);
  }
}

/** Re-fetches one card's message and swaps it in place — the two things that
 *  change what the BODY renders as ("show images", "always trust this
 *  sender"). Used to re-open the whole message; inside a conversation that
 *  would have thrown away every other card and the scroll position with it. */
async function reloadCard(card, { allowImages = false } = {}) {
  const listEntry = card.__listEntry;
  const prev = card.__msg;
  let fresh;
  try {
    fresh = await withMsgCtx(listEntry, (folder, acct) => API.message(folder, listEntry.uid, allowImages, acct));
  } catch (e) { toast('Could not reload message: ' + e.message); return; }
  fresh.__folder = prev.__folder;
  fresh.__account = prev.__account;
  if (!card.isConnected) return; // the pane moved on while we were fetching
  // Keeps this card's own header position across the rebuild — it is the same
  // message being redrawn, not a newly opened one.
  const collapsed = !!$('.mv-header-card.mv-head-collapsed', card);
  // Both of the things a rebuild must not silently change: where the header
  // was, and whether this card is one of a conversation.
  card.replaceWith(buildMessageCard(fresh, listEntry, { collapsed, inThread: !card.__frameOpts?.expandQuote }));
}

/**
 * Drops one message out of an open conversation, after that message has been
 * moved or deleted from under it. Returns false when there was no stack to
 * drop it from — a single open message, which its caller closes outright, the
 * way it always did.
 */
function dropOpenCard(entry) {
  const cards = $$('#message-view .mv-card');
  if (cards.length < 2) return false;
  // The list's row stands for all of them: with it, the whole pane goes.
  if (entry.threadUids?.length > 1 && state.openKey === rowKey(entry)) return false;
  const card = cards.find((c) => c.__listEntry && rowKey(c.__listEntry) === rowKey(entry));
  if (!card) return false;
  card.remove();
  return true;
}

/** One message of a conversation becoming read — keeps the list row's own
 *  unread count (which covers the whole thread) in step with it. */
function noteMemberRead(entry, seen) {
  // Matched on the account too: a bare threadUids.includes() would find a
  // same-uid thread belonging to a different account in the unified view and
  // move ITS unread count instead.
  const row = state.messages.find((r) => r.account?.id === entry.account?.id && r.threadUids?.includes(entry.uid));
  if (!row) return;
  const n = row.threadUnseen || 0;
  row.threadUnseen = Math.max(0, Math.min(row.threadCount, seen ? n - 1 : n + 1));
  if (row.uid === entry.uid) row.seen = seen;
}

function renderMessage(view, msg, listEntry) {
  view.innerHTML = '';
  view.appendChild(buildMessageCard(msg, listEntry));
  mountReadingChrome(view, listEntry, msg.subject);
  // A newly opened message starts at its subject, not wherever the previous
  // one was scrolled to.
  const pane = view.closest('.reading-pane');
  if (pane) pane.scrollTop = 0;
}

/* ---------- conversation (threaded) reading pane ---------- */

/**
 * A conversation, stacked oldest to newest with the newest one open and
 * scrolled to — everything before it is one line you can scroll up to and
 * click open.
 *
 * Collapsed by default for a reason worth stating: every expanded message is a
 * sandboxed iframe plus its own body fetch, so drawing a twenty-message thread
 * in full would cost twenty of each on open. This costs one listing request and
 * one body.
 */
async function openThread(m) {
  const { folder, accountId } = msgCtx(m);
  const view = $('#message-view');
  let members;
  try {
    const ask = (opts) => API.thread(m.threadId, listedFolderFor(m), accountId, opts);
    const asked = ask(); // in any case: the answer renews the copy
    const saved = await Promise.race([ask({ saved: true }).catch(() => null), asked.then(() => null, () => null)]);
    // The copy will do if it is the conversation this row counts.
    const fits = saved?.messages?.length === m.threadCount && String(saved.messages.at(-1).uid) === String(m.uid);
    members = (fits ? saved : await asked).messages;
    if (fits) asked.then((r) => correctThreadCards(view, m, r.messages), () => {});
  } catch (e) {
    // The thread listing is a cache read and can only really fail if the cache
    // is off or the row is stale. Either way the message itself still opens.
    return showSingleMessage(view, m);
  }
  if (state.openKey !== rowKey(m)) return; // something else was opened while we fetched
  if (members.length < 2) return showSingleMessage(view, m);
  correctThreadCount(m, members.length);

  // Each member acts (star, mark read, delete) through the same withMsgCtx path
  // a list row does, which resolves the account off the entry itself — in the
  // unified view there is no ambient one to fall back to.
  for (const entry of members) if (m.account) entry.account = m.account;
  const newest = members[members.length - 1];

  // The newest message's body is fetched BEFORE the pane is touched. Painting
  // the stack first and filling it in afterwards is what made the pane flash on
  // open: collapsed lines appeared, then a card replaced the last of them, then
  // the scroll jumped. One paint, already sitting on the bottom message.
  let newestMsg = null;
  let later = null;
  try {
    ({ msg: newestMsg, later } = await readMessage(newest));
  } catch (e) { /* handled below — the conversation is still perfectly readable */ }
  if (state.openKey !== rowKey(m)) return;

  view.classList.remove('mv-placeholder');
  view.innerHTML = '';
  // Everything older is a one-line header. Its own message opens on click.
  for (const entry of members.slice(0, -1)) view.appendChild(buildThreadStub(entry));

  if (!newestMsg) {
    // Its body didn't load. Leave a line that can be clicked to try again
    // rather than an empty pane or a placeholder that says "Loading…" forever.
    view.appendChild(buildThreadStub(newest));
    mountReadingChrome(view, m, newest.subject || m.subject);
    toast('Could not open the newest message in this conversation');
    return;
  }
  newestMsg.__folder = newest.folder;
  newestMsg.__account = accountOf(newest);
  const card = buildMessageCard(newestMsg, newest, { inThread: true });
  view.appendChild(card);
  mountReadingChrome(view, m, newestMsg.subject);
  // Same read-marking rule as opening a single message — per message, as it is
  // opened, rather than marking a whole conversation read for having glanced at
  // the end of it.
  scheduleMarkRead(newest);
  if (later) renewCard(card, newest, later);

  // "Expand every message in a conversation" (Settings › General). The rest are
  // opened after this one is on screen and pinned, so the pane is readable
  // immediately instead of waiting on N fetches — and the pin is held until
  // they are all in, since each one appears ABOVE the message you are reading.
  const rest = state.settings.conversationExpandAll
    ? freezeWhileLoading(view, members.length, (onProgress) => expandAllStubs(view, onProgress))
    : null;
  // A short stack above the newest message (the subject and a few collapsed
  // lines) stays in view, the way the redesign shows a conversation; only a
  // long one — or one that is about to grow — gets the newest pinned to the top.
  const pane = view.closest('.reading-pane');
  const above = card.offsetTop - view.offsetTop;
  if (rest || !pane || above > pane.clientHeight / 2) stickCardToTop(card, rest);
  else pane.scrollTop = 0;
}

/**
 * Holds the reading pane still while the rest of a conversation loads into it,
 * and says so.
 *
 * Every message of the thread is inserted ABOVE the one being read and grows
 * again a moment later when its body reports a height, so for the few seconds
 * this takes the layout under the reader is moving constantly. Letting them
 * scroll into that means racing it: see the long note on stickCardToTop for why
 * three attempts at compensating afterwards all failed, and why removing the
 * race beats winning it. The wheel does nothing for those few seconds, which is
 * only defensible if it is visibly deliberate — hence the line, which says how
 * far along it is and flashes if somebody tries to scroll anyway.
 *
 * `run(onProgress)` does the loading and resolves when it is done. The freeze
 * is lifted on rejection too: a thread that failed to load must not leave the
 * pane stuck.
 *
 * Returns the same promise, so stickCardToTop still knows when to let go.
 */
function freezeWhileLoading(view, total, run) {
  const pane = view.closest('.reading-pane');
  // Absolutely positioned, deliberately: it must not add a pixel to the stack,
  // which the pin is measuring against.
  const note = document.createElement('div');
  note.className = 'mv-loading-rest';
  const label = (n) => I18n.t('Loading the rest of this conversation… {n}/{m}')
    .replace('{n}', n).replace('{m}', total);
  note.textContent = label(1);
  const frozen = pane && total > 1;
  if (frozen) {
    pane.style.overflowY = 'hidden';
    pane.appendChild(note);
  }
  // A wheel or a touch that is about to do nothing — including one over a
  // message body, which the pane never sees for itself (MessageFrame.onUserInput).
  const flash = () => {
    note.classList.remove('flash');
    void note.offsetWidth; // restart the animation rather than ignore a second try
    note.classList.add('flash');
  };
  const offFrameInput = frozen ? MessageFrame.onUserInput?.(flash) : null;
  const events = ['wheel', 'touchmove', 'keydown'];
  if (frozen) for (const ev of events) pane.addEventListener(ev, flash, { passive: true });

  const thaw = () => {
    if (!frozen) return;
    pane.style.overflowY = '';
    note.remove();
    offFrameInput?.();
    for (const ev of events) pane.removeEventListener(ev, flash);
  };
  const done = run((n) => { if (frozen) note.textContent = label(n); });
  done.then(thaw, thaw);
  // However badly the load goes, the pane is never left frozen.
  setTimeout(thaw, 60000);
  return done;
}

/**
 * How many messages of a conversation are fetched at once by "expand every
 * message".
 *
 * A few, not all of them and not one. All of them means a thirty-three message
 * thread firing thirty-three body fetches at one mail server at once. One at a
 * time — what this did first — means the whole thread takes as long as the sum
 * of its parts, and on a long one that is most of a minute of cards arriving
 * under the reader.
 *
 * Four is chosen for what actually overlaps. Against IMAP the win is real but
 * modest: there is ONE pooled connection per account (imapClient.js) with a
 * mailbox lock, so the fetches themselves still queue — what overlaps is the
 * request, the parse and the render around them, plus any body already in the
 * content cache, which needs no IMAP at all and returns immediately. Against
 * EWS and Graph, which are plain HTTPS with no such lock, four really are in
 * flight together.
 */
const EXPAND_ALL_AT_ONCE = 4;

/**
 * Opens every collapsed message of the conversation, oldest first.
 *
 * Handed out oldest-first to a small pool of workers rather than run as one
 * loop. Completion order does not matter to the layout: each card replaces its
 * own stub where it already sits (expandThreadStub), so one finishing early
 * cannot reorder the thread.
 */
async function expandAllStubs(view, onProgress) {
  const stubs = $$('.mv-stub', view);
  let next = 0;
  let loaded = 0;
  const worker = async () => {
    while (next < stubs.length) {
      const stub = stubs[next++];
      // Checked as it comes up, not once at the start: a message can be deleted
      // or moved out from under a long expansion while it is still running.
      if (!stub.isConnected) continue;
      await expandThreadStub(stub, stub.__listEntry, { collapsed: true });
      // Counted whether or not it succeeded — this is "how far through are we",
      // not "how many worked", and a failed one is still one fewer to wait for.
      onProgress?.(++loaded + 1);
    }
  };
  await Promise.all(Array.from({ length: Math.min(EXPAND_ALL_AT_ONCE, stubs.length) }, worker));
}

/** The collapsed form: sender, date and marks on one line. Clicking it fetches
 *  that message's body and swaps in a full card. */
function buildThreadStub(entry) {
  const el = document.createElement('div');
  el.className = 'mv-card mv-stub' + (entry.seen ? '' : ' unread');
  const who = entry.from?.name || entry.from?.address || I18n.t('(unknown)');
  // A real button inside, so the line is reachable and operable by keyboard.
  el.innerHTML = `<button type="button" class="mv-stub-btn" aria-expanded="false">
    <strong class="mv-stub-from" data-no-i18n>${esc(who)}</strong>
    <span class="mv-stub-snip" data-no-i18n>${esc(String(entry.preview || entry.subject || '').trim())}</span>
    <span class="mv-stub-marks">${entry.flagged ? iconHtml('star-filled', 'mv-stub-star') : ''}${entry.hasAttachment ? iconHtml('attachment') : ''}</span>
    <span class="mv-stub-date" title="${escAttr(fmtDate(entry.date, { long: true }))}">${esc(fmtListTime(entry.date))}</span></button>`;
  el.title = I18n.t('Show this message');
  el.__listEntry = entry; // so dropOpenCard can find it if it is deleted or moved
  el.addEventListener('click', () => expandThreadStub(el, entry, { collapsed: true }));
  return el;
}

/** Fetches one member's body and replaces its collapsed line with a real card.
 *  Returns the card (or null if the fetch failed or the pane moved on).
 *  `collapsed` is passed straight to the card: an older message of a
 *  conversation always opens with its header block collapsed, whatever the
 *  remembered position is. */
async function expandThreadStub(stub, entry, { collapsed = true } = {}) {
  if (!stub || stub.__expanding) return null;
  stub.__expanding = true;
  let msg;
  let later = null;
  try {
    ({ msg, later } = await readMessage(entry));
  } catch (e) {
    stub.__expanding = false;
    toast('Could not open message: ' + e.message);
    return null;
  }
  if (!stub.isConnected) return null;
  msg.__folder = entry.folder;
  msg.__account = accountOf(entry);
  const card = buildMessageCard(msg, entry, { collapsed, inThread: true });
  stub.replaceWith(card);
  scheduleMarkRead(entry);
  if (later) renewCard(card, entry, later);
  return card;
}

/** Back to the one line it was before it was opened. Offered on every message
 *  of a conversation but the newest (app.css): that one is what the pane, the
 *  reply bar and the toolbar are about. */
function foldCard(card) {
  const stub = buildThreadStub(card.__listEntry);
  card.replaceWith(stub);
  // Folded from further down a long message, its line is above the screen now.
  const pane = stub.closest('.reading-pane');
  if (pane && stub.getBoundingClientRect().top < pane.getBoundingClientRect().top + 60) scrollCardToTop(stub);
  $('.mv-stub-btn', stub).focus({ preventScroll: true });
}

/** Scrolls the reading pane so this card's header sits at the top of it. */
function scrollCardToTop(card) {
  const pane = card.closest('.reading-pane');
  if (!pane) { card.scrollIntoView({ block: 'start' }); return; }
  // Under the pane's sticky toolbar (and the phone's top row), not behind it.
  const covered = (pane.querySelector('#message-view > .mv-toolbar')?.offsetHeight || 0)
    + (pane.querySelector('.mv-top-row')?.offsetHeight || 0);
  pane.scrollTop += card.getBoundingClientRect().top - pane.getBoundingClientRect().top - covered;
}

/**
 * Keeps a just-opened card pinned to the top of the pane until the conversation
 * around it has finished loading.
 *
 * Two things move under it. A message body is an iframe whose height is only
 * known once its content has loaded and reported back (messageFrame.js) — and
 * until it does, the stack is barely taller than the pane, so a scroll to the
 * bottom card clamps short and the card visibly jumps into place a moment
 * later. That is what the temporary min-height is for: it makes the target
 * position reachable on the first try. The other is every card ABOVE this one
 * growing as it expands ("expand every message"), which is why `done` holds the
 * pin open for as long as the thread is still arriving.
 *
 * ── Why this no longer tries to hand over to the reader mid-load ─────────────
 * It used to let go the moment the reader scrolled, and then compensate for the
 * remaining growth to keep them where they were. Three separate attempts at
 * that compensation all failed the same way, and the reason is structural, not
 * a bug that was nearly fixed: cards above the viewport change height
 * asynchronously, the reader scrolls asynchronously, and a correction computed
 * in JavaScript always lands a frame after the layout it was measuring. Miss
 * one growth in that gap — and during a wheel gesture, scroll events arrive
 * faster than a ResizeObserver gets its turn, so most of them were missed — and
 * the view is a whole message further up the thread with nothing to tell it so.
 * The errors accumulate; a small nudge of the wheel ended up thousands of
 * pixels away.
 *
 * So the race is removed instead of run: the pane does not scroll at all while
 * the thread is loading (see freezeWhileLoading, which is what actually stops
 * the reader's wheel), and this simply holds the newest message at the top
 * until it is over. Nothing here has to detect the reader, tell their scroll
 * from the browser's, or correct anything after the fact.
 */
function stickCardToTop(card, done) {
  const stack = card.parentElement;
  const pane = card.closest('.reading-pane') || stack;
  if (!stack || !pane) return;
  const frame = $('iframe.mv-body-frame', card);
  const pin = () => { if (card.isConnected) scrollCardToTop(card); };
  // Held for as long as the pin is: its first job is making the card reachable
  // at the top before its body has a height, its second is keeping the scroll
  // range long enough to stay there while thirty-odd collapsed messages sit
  // above it. Dropped early, the scroll the pin asks for is past the end of the
  // range and clamps, and the card slides down the pane instead.
  card.style.minHeight = pane.clientHeight + 'px';
  pin();
  if (!window.ResizeObserver) { card.style.minHeight = ''; return; }

  const ro = new ResizeObserver(pin);
  ro.observe(stack);

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    ro.disconnect();
    card.style.minHeight = '';
    pin();
  };
  // The frame's FIRST report is the observation of its current (empty) size;
  // the next one is its real content height. For a single message that is the
  // end of all movement, so the pin has nothing left to do.
  let firstReport = true;
  const fo = !done && frame ? new ResizeObserver(() => {
    if (firstReport) { firstReport = false; return; }
    fo.disconnect();
    stop();
  }) : null;
  fo?.observe(frame);

  // A tail after the last thing that moves: the settling report of whichever
  // body finished last still has to be caught.
  const end = () => setTimeout(() => { fo?.disconnect(); stop(); }, 1200);
  if (done) done.then(end, end); else setTimeout(end, 1500);
  // Nothing may hold a reservation on screen indefinitely, whatever happens to
  // the promise above.
  setTimeout(() => { fo?.disconnect(); stop(); }, 60000);
}

/* ---------- moving: the folder tree as a menu ----------
 * Moving a message (its menu, the reading pane's ⋯, select mode) and moving a
 * folder all pick a destination from the same tree: the account's folders in
 * their real nesting, indented by depth, with a search field on top. It used
 * to be a <select> of bare paths, which is unreadable once folders nest.
 */

/**
 * One menu entry per folder, in tree order (the server sends depth-first, see
 * server/folderTree.js), indented by DISPLAY depth — `parent`, to any depth.
 *
 * Hmelj's own machinery (`system`, today the Snoozed folder) is never a
 * destination: a message filed in there by hand has no record to bring it
 * back. Hidden folders are left out like in the sidebar, but their children
 * stay — they hang one level higher, under the nearest folder that is shown.
 *
 * `disabled(f)` greys out the ones that cannot be picked (the folder a message
 * is already in), which keeps the tree's shape intact where leaving them out
 * would leave a child without its parent.
 */
function folderTreeItems(folders, { account = null, onPick, disabled = () => false } = {}) {
  const shown = folders.filter((f) => !f.system && !f.hidden);
  const byPath = new Map(folders.map((f) => [f.path, f]));
  const shownPaths = new Set(shown.map((f) => f.path));
  const depthOf = (f) => {
    let depth = 0;
    const seen = new Set([f.path]);
    for (let p = f.parent; p && byPath.has(p) && !seen.has(p); p = byPath.get(p).parent) {
      seen.add(p);
      if (shownPaths.has(p)) depth++;
    }
    return depth;
  };
  const inbox = shown.find((f) => String(f.path).toUpperCase() === 'INBOX');
  return shown.map((f) => ({
    icon: folderIcon(f, account),
    label: folderLabel(f) || f.path,
    plain: true,
    indent: depthOf(f),
    // The account's name beside its Inbox, as in the prototype; while
    // searching, the full path says where a match lives.
    hint: f === inbox && account?.label ? account.label : '',
    searchHint: f.path !== (f.name || f.path) ? f.path : (account?.label || ''),
    searchText: f.path,
    disabled: !!disabled(f),
    onClick: () => onPick(f),
  }));
}

/** The Move page for one row (or the open message): the row's own account,
 *  never another one — a message cannot move between accounts. */
async function moveMenuPage(m, { title = 'Move' } = {}) {
  const { folder } = rowCtx(m);
  const acc = accountOf(m);
  const account = state.accounts.find((a) => a.id === acc) || null;
  const folders = await API.folders(acc || undefined);
  const items = folderTreeItems(folders, {
    account,
    disabled: (f) => f.path === folder,
    onPick: (f) => moveRowTo(m, f.path),
  });
  return {
    title,
    subtitle: 'Choose a destination folder',
    search: {
      placeholder: 'Find folder',
      // Nothing matched: offer to make it. Not on a shared-in account, whose
      // folders belong to whoever shared it (the server would refuse anyway).
      empty: (q) => (account?.shared || !q ? null : {
        icon: 'plus',
        label: `${I18n.t('Create folder')} “${esc(q)}”`,
        onClick: async () => {
          try {
            await API.createFolder(q, acc || undefined);
          } catch (e) { toast(I18n.t('Could not create the folder') + ': ' + e.message, 6000); return; }
          // In "All inboxes" the row's account is not the one on screen, but its
          // tree may well be: the new folder belongs in it straight away.
          await reloadFoldersOf(acc || state.currentAccount);
          moveRowTo(m, q);
        },
      }),
    },
    items,
  };
}

/**
 * Moves one row — a conversation as a whole, like every row action — and
 * offers to take it back. The move route answers with the uids the messages
 * got in the destination, so the undo is real (offerUndoSelection) and is
 * simply not offered when a server does not say.
 */
async function moveRowTo(m, target) {
  const { folder, accountId } = rowCtx(m);
  if (target === folder) return;
  // Picking the Archive from the list is archiving like any other.
  const archive = refileFor(m, 'archive');
  if (archive && (!archive.here || archive.filed) && archive.target === target) return quickRefile(m, 'archive');
  const uids = rowUids(m);
  let res;
  try {
    res = await trackMutation(API.move(folder, uids, target, accountId));
  } catch (e) { toast('Move failed: ' + e.message); return; }
  if (!staysOnScreen(folder, accountId, target)) {
    const idx = state.messages.indexOf(m);
    if (idx !== -1) state.messages.splice(idx, 1);
    if (!dropOpenCard(m) && state.openKey === rowKey(m)) closeMessage();
    repaintRows();
  }
  loadMessages(); loadFolders();
  refreshOtherTree(accountId);
  offerUndoSelection([{ folder, account: accountId, uids, res: res && { ...res, destination: res.destination || target } }],
    `${I18n.t('Moved to')} ${target}`);
}

/** "Move" from the reading pane's ⋯ menu: the same tree, opened where that
 *  menu was. Was a dialog with a <select> of bare paths. */
async function showMoveDialog(msg, listEntry, point = null) {
  let page;
  try { page = await moveMenuPage(listEntry || { uid: msg.uid, folder: msg.__folder, account: msg.__account ? { id: msg.__account } : null }); }
  catch (e) { toast('Cannot load folders: ' + e.message); return; }
  const at = point || ctxMenuLastPoint || { x: innerWidth / 2 - 144, y: 120 };
  openCtxMenu(page.items, at.x, at.y, { title: page.title, subtitle: page.subtitle, search: page.search });
}

/** Select mode's Move: every selected message to one folder of the current
 *  account. The batch logic is the one the old <select> ran on `change`. */
function moveSelectionTo(target) {
  const account = acct();
  return account?.hasArchive && target === account.archiveFolder && !isInArchive(state.currentFolder)
    ? archiveSelection(target) : actOnSelection({ op: 'move', target });
}

/** Of a message in the selection: is it in the Archive of its account already? */
const keyInArchive = (k) => { const { account, folder } = keyMailbox(k); return isInArchive(folder, account || state.currentAccount); };
/** A search finds archived mail as well, so a selection of 2,000 can come to 3 that
 *  move. The rest is said, or it looks as if the task had stopped halfway. */
const inArchiveText = (n) => I18n.t(n === 1 ? '1 is in the Archive already' : '{n} are in the Archive already').replace('{n}', n.toLocaleString(I18n.lang()));

/** What is ticked into the Archive, leaving out what is in there already. */
function archiveSelection(target) {
  return actOnSelection({ op: 'refile', box: 'archive', target, only: (k) => !keyInArchive(k), there: keyInArchive });
}

/**
 * The Archive button of the select toolbar. Works across accounts: each message goes to
 * the Archive of its own. An account that has none (Gmail comes without) is offered one
 * first — the button is how somebody finds out that there is something to set up.
 */
async function archiveSelected() {
  const whole = !!state.selectAllList && state.selectAllList === listSignature();
  const keys = [...state.selected].filter((k) => !keyInArchive(k));
  if (!keys.length && !whole) return toast(state.selected.size ? inArchiveText(state.selected.size) : 'Nothing selected');
  const ids = whole && state.currentAccount === 'all' ? state.accounts.filter((a) => !a.disabled).map((a) => a.id)
    : [...new Set(keys.map((k) => keyMailbox(k).account || state.currentAccount))];
  const without = new Set();
  for (const id of ids) if (!acctById(id)?.hasArchive && !await setUpArchive(acctById(id))) without.add(id);
  if (without.size === ids.length) return;
  return actOnSelection({ op: 'refile', box: 'archive', there: keyInArchive,
    only: (k) => !keyInArchive(k) && !without.has(keyMailbox(k).account || state.currentAccount) });
}

/** Asks for and sets up an Archive folder: an existing one by that name, or a new one.
 *  True when the account has one afterwards. */
async function setUpArchive(account) {
  if (!account) return false;
  const label = account.label || account.email;
  if (account.shared) {
    toast(I18n.t('“{account}” has no Archive folder.').replace('{account}', () => label) + ' ' + I18n.t("Only this account's owner can do that"), 6000);
    return false;
  }
  try {
    const { name, there } = archiveNameFor(await API.folders(account.id));
    const text = I18n.t(there ? '“{account}” has no Archive folder yet. Use the folder “{name}” as the Archive?' : '“{account}” has no Archive folder yet. Make a folder “{name}” and use it as the Archive?');
    if (!await Dialog.confirm(text.replace(/\{(account|name)\}/g, (_, k) => (k === 'name' ? name : label)), { title: I18n.t('Archive'), okLabel: I18n.t(there ? 'Use this folder' : 'Create the folder') })) return false;
    await makeArchive(account, name, there);
    return true;
  } catch (e) { toast(I18n.t(e.message), 6000); return false; }
}

/** What the Archive of an account without one would be: { name, there }. */
function archiveNameFor(folders) {
  const there = (folders || []).find((f) => /^(archives?|archiv|arhiv)$/i.test(f.path) && !f.specialUse);
  return { name: there?.path || { de: 'Archiv', fr: 'Archives', sl: 'Arhiv' }[I18n.lang()] || 'Archive', there: !!there };
}

async function makeArchive(account, name, there) {
  if (!there) await API.createFolder(name, account.id);
  await API.patchAccount(account.id, { archiveFolder: name });
  account.archiveFolder = name;
  account.hasArchive = true;
  renderAccounts();
  loadFolders();
}

function showSelectionMoveMenu(btn) {
  // In "All inboxes" the selection can span accounts with different trees, so
  // there is no one list to offer — hidden there, as the <select> was.
  const account = acct();
  if (!account) return;
  const items = folderTreeItems(state.folders || [], {
    account,
    disabled: (f) => f.path === state.currentFolder && !showsSubfolders(),
    onPick: (f) => moveSelectionTo(f.path),
  });
  openCtxMenu(items, 0, 0, {
    anchor: btn, title: 'Move', subtitle: 'Choose a destination folder',
    search: { placeholder: 'Find folder' },
  });
}

/* ---------- moving a folder ----------
 * "Move to…" in the folder menu: a new parent for the folder, by renaming it
 * to a path under that parent — the same route as Rename, which every protocol
 * implements as a move when the parent changes (see renameFolder in
 * imapClient/ewsClient/graphClient/jmapClient).
 */
function folderMoveMenuPage(path, accountId = state.currentAccount) {
  const account = acctById(accountId);
  const folders = foldersOf(accountId) || [];
  const self = folders.find((f) => f.path === path);
  const d = self?.delimiter || folderDelimiter(accountId);
  const { parent, leaf } = splitFolderPath(path, accountId);
  const realParent = parent ? parent.slice(0, -d.length) : '';
  // Never into itself or anything below it. By path — what the server will
  // actually nest — and by the display tree as well, which can differ.
  const below = new Set([path]);
  for (const f of folders) {
    if (String(f.path).startsWith(path + d)) below.add(f.path);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of folders) if (f.parent && below.has(f.parent) && !below.has(f.path)) { below.add(f.path); grew = true; }
  }
  const items = [
    // The mailbox root has no folder row of its own to click, so it is an
    // entry of its own. Not offered as a no-op for a folder already there.
    { icon: 'folder', label: 'Top level', hint: account?.label || '', disabled: !realParent,
      onClick: () => moveFolderTo(path, '', d, leaf, accountId) },
    { divider: true },
    ...folderTreeItems(folders, {
      account,
      disabled: (f) => below.has(f.path) || f.path === realParent,
      onPick: (f) => moveFolderTo(path, f.path, d, leaf, accountId),
    }),
  ];
  return {
    title: 'Move to…',
    subtitle: self?.name || leaf,
    search: { placeholder: 'Find folder' },
    items,
  };
}

async function moveFolderTo(path, newParent, d, leaf, accountId = state.currentAccount) {
  const target = newParent ? newParent + d + leaf : leaf;
  if (target === path) return;
  if ((foldersOf(accountId) || []).some((f) => f.path === target)) {
    toast(I18n.t('There already is a folder with that name there'), 5000);
    return;
  }
  try {
    await renameFolderPath(accountId, path, target, d);
    toast(`${I18n.t('Moved to')} ${newParent || I18n.t('Top level')}`);
  } catch (e) { toast(I18n.t('Could not move the folder') + ': ' + I18n.t(e.message), 6000); }
}

/* ---------- view headers dialog ---------- */
let headersDialogFocus = null;
function closeHeadersDialog() {
  $('#headers-dialog-backdrop')?.remove();
  document.removeEventListener('keydown', headersDialogEscHandler);
  headersDialogFocus?.();
  headersDialogFocus = null;
}
function headersDialogEscHandler(e) { if (e.key === 'Escape') closeHeadersDialog(); }

async function showHeadersDialog(msg) {
  let data;
  try {
    data = await API.messageHeaders(msg.__folder, msg.uid, msg.__account);
  } catch (e) { toast('Could not load headers: ' + e.message); return; }

  closeHeadersDialog();
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop dialog-backdrop';
  backdrop.id = 'headers-dialog-backdrop';
  headersDialogFocus = Dialog.keepFocus();
  backdrop.innerHTML = `
    <div class="modal dialog" role="dialog" aria-modal="true">
      <div class="dialog-title">${I18n.t('Message headers')}</div>
      <div class="dialog-body">
        <div class="dialog-wide">
          <div class="headers-table-wrap">
            <table class="headers-table" data-no-i18n>
              ${data.list.map((h) => `<tr><th>${esc(h.name)}</th><td>${esc(h.value)}</td></tr>`).join('')}
            </table>
          </div>
        </div>
      </div>
      <div class="dialog-buttons">
        <button class="link-btn" id="headers-copy">${I18n.t('Copy raw headers')}</button>
        <button class="link-btn" id="headers-eml">${I18n.t('Save as EML')}</button>
        <span class="spacer"></span>
        <button class="link-btn dialog-cancel">${I18n.t('Close')}</button>
      </div>
    </div>`;
  document.body.appendChild(backdrop);
  backdrop.querySelector('#headers-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(data.raw); toast('Copied'); }
    catch { toast('Could not copy to clipboard'); }
  });
  backdrop.querySelector('#headers-eml').addEventListener('click', () => downloadMessage(msg));
  backdrop.querySelector('.dialog-cancel').addEventListener('click', closeHeadersDialog);
  Dialog.onOutsideClick(backdrop, closeHeadersDialog);
  document.addEventListener('keydown', headersDialogEscHandler);
}

/** The whole raw message, saved as a .eml file — a plain anchor navigation to
 * the server route rather than a Blob built here, so nothing has to hold the
 * full source in memory and the Android shell's DownloadListener sees a
 * normal download with the session cookie attached (an in-page Blob URL
 * wouldn't reach it, and JS can't read the HttpOnly cookie to re-fetch). */
function downloadMessage(msg) {
  const name = (msg.subject || 'message').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 120) || 'message';
  const a = document.createElement('a');
  a.href = API.messageEmlUrl(msg.__folder, msg.uid, name, msg.__account);
  a.download = name + '.eml';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** "Open in new view" — same message.html popout the readingPane:'window'
 * setting already opens automatically for every message, just available
 * on demand for one message at a time regardless of the current reading-
 * pane mode. Desktop only (see the menu item's own comment). */
function openMessageInNewView(msg) {
  const win = window.open(`/message.html#${encodeURIComponent(msg.__folder)}/${encodeURIComponent(msg.uid)}/${encodeURIComponent(msg.__account || '')}`, '_blank');
  if (!win) toast('Pop-up blocked — allow pop-ups for Hmelj to open a new view');
}

/** Where a message may load images from (MessageFrame.policy). The server says so; for a
 *  copy saved on this device before it did, the settings are asked the same question. */
function imageHostsOf(msg) {
  if (msg.imageHosts !== undefined) return msg.imageHosts;
  const { externalImages, trustedDomains } = state.settings;
  if (externalImages === 'always') return true;
  if (externalImages !== 'trusted') return [];
  const hosts = (trustedDomains || []).map((d) => String(d).trim().toLowerCase());
  const from = msg.senderDomain || '';
  return hosts.some((d) => d && (from === d || from.endsWith('.' + d))) || hosts;
}

/* ---------- print ---------- */
function printMessage(msg) {
  const from = msg.from?.[0] || {};
  const toLine = toPeople(msg.to).map((t) => t.name || t.address).join(', ') || I18n.t('me');
  const ccLine = (msg.cc || []).length ? msg.cc.map((t) => t.name || t.address).join(', ') : '';
  // Linkified like the reading pane (MessageFrame.linkifyText) — a plain-text
  // mail printed to PDF keeps working links instead of flat text.
  const body = msg.html || `<pre style="white-space:pre-wrap;font-family:inherit">${MessageFrame.linkifyText(msg.text)}</pre>`;
  const html = `<!doctype html><html><head><meta charset="utf-8">${MessageFrame.policy(imageHostsOf(msg))}<title>${esc(shownSubject(msg.subject))}</title>
<style>
  body { font-family: system-ui, sans-serif; color: #1f1f1f; margin: 24px; }
  .p-subject { font-size: 20px; font-weight: 600; margin: 0 0 10px; }
  .p-meta { font-size: 13px; color: #555; border-bottom: 1px solid #ccc; padding-bottom: 10px; margin-bottom: 16px; }
  .p-meta div { margin: 2px 0; }
  img { max-width: 100%; }
  @media print { body { margin: 0; } }
</style></head><body>
  <div class="p-subject">${esc(shownSubject(msg.subject))}</div>
  <div class="p-meta">
    <div><b>${esc(I18n.t('From'))}:</b> ${esc(from.name ? from.name + ' <' + from.address + '>' : (from.address || ''))}</div>
    <div><b>${esc(I18n.t('To'))}:</b> ${esc(toLine)}</div>
    ${ccLine ? `<div><b>${esc(I18n.t('Cc'))}:</b> ${esc(ccLine)}</div>` : ''}
    <div><b>${esc(I18n.t('Date'))}:</b> ${esc(fmtDate(msg.date, { long: true }))}</div>
  </div>
  ${body}
</body></html>`;
  // A same-page hidden iframe, not window.open+popup: a WebView wrapper with no
  // multi-window support configured (Android's MainActivity.kt never sets
  // setSupportMultipleWindows/onCreateWindow) makes window.open return null,
  // silently doing nothing — and since that never touched any app navigation
  // state either, it also left the app in a state where the very next
  // back-button press had nothing of ours to consume, surfacing as an
  // unrelated "press back again to change server URL" prompt right after a
  // failed Print tap. An iframe never opens a new window, so neither problem
  // applies here, and modern Chromium-based WebView (what both the APK and
  // PWA use) natively wires an iframe's window.print() to the system print
  // dialog with no app-side support needed.
  // Sandboxed without allow-scripts: this document has the app's own origin (the code
  // below reaches into it, and it has to print), so nothing in a mail may ever run in it.
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-same-origin allow-modals');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
  iframe.setAttribute('aria-hidden', 'true');
  const cleanup = () => iframe.remove();
  iframe.addEventListener('load', () => {
    const win = iframe.contentWindow;
    // A reply arrives with its quoted half hidden behind the ⋯ button (marked
    // by server/quoteCollapse.js, opened by the frame's own click handler —
    // neither of which exists in here). On paper that button does nothing, and
    // a printed reply with the mail it was replying to left out is not a
    // printed reply, so this document gets the whole thing.
    const doc = iframe.contentDocument;
    if (doc) {
      doc.querySelectorAll('.hmelj-quote-toggle').forEach((b) => b.remove());
      doc.querySelectorAll('.hmelj-quoted').forEach((el) => {
        el.classList.remove('hmelj-quoted');
        el.style.removeProperty('display');
      });
    }
    win.addEventListener('afterprint', cleanup);
    win.focus();
    win.print();
    // Backstop: afterprint isn't universally reliable from inside an iframe —
    // don't leave the hidden iframe attached forever if it never fires.
    setTimeout(cleanup, 60000);
  });
  iframe.srcdoc = html;
  document.body.appendChild(iframe);
}

/* ---------- reading pane layout ---------- */
function applyReadingPane() {
  const c = $('#content');
  // classList.add/remove (not className=) so it doesn't clobber the
  // mobile-show-message class toggled independently in openMessage/closeMessage.
  c.classList.remove('pane-right', 'pane-bottom', 'pane-window', 'pane-off');
  c.classList.add('pane-' + (state.settings.readingPane || 'off'));
  SinglePane.sync();
  if (listPainted) paintListEnd();
}

/* ---------- toolbar actions ---------- */
/** Batch op over selected row keys; in the unified view, fan out per source account. */
/** Every mail-state mutation made from the list or the toolbar goes through
 * here, which makes it the one place that has to register itself with
 * trackMutation — see the reconcile-scheduling comment. (Single-message paths
 * that use withMsgCtx instead wrap themselves at their own call sites; that
 * helper is also used for a plain read.) */
function batchOp(keys, fn) {
  return trackMutation(batchOpInner(keys, fn));
}

/**
 * `keys` are row keys (see makeRowKey), not uids.
 *
 * Group by (account, folder) in EVERY view, not just the unified one. A
 * single-account list used to be safe to treat as one folder, but the starred
 * filter spans a folder's whole subtree (see state.starredOnly), so its rows can
 * sit in different folders while state.currentFolder names only the root — acting
 * on them wholesale there would target the wrong mailbox. Where no row carries a
 * folder of its own this still produces exactly the single call it always did.
 *
 * The mailbox comes out of the KEY, not out of a lookup in state.messages. That
 * lookup used to be `new Map(state.messages.map((m) => [m.uid, m]))`, which is
 * only sound while a uid identifies a row — in "All inboxes" two accounts can
 * both have a message with uid 12345, and the Map kept whichever came last, so
 * marking one read silently marked the other account's message instead. It also
 * means a row that has since paged away still resolves correctly, where before
 * it fell back to whatever folder the view happened to be showing.
 */
async function batchOpInner(keys, fn) {
  const defaultFolder = state.currentAccount === 'all' ? 'INBOX' : state.currentFolder;
  const byCtx = new Map();
  for (const key of keys) {
    const { account, folder } = keyMailbox(key);
    const box = folder || defaultFolder;
    const ctx = (account || '') + KEY_SEP + box;
    if (!byCtx.has(ctx)) byCtx.set(ctx, { account, folder: box, uids: [] });
    byCtx.get(ctx).uids.push(keyUid(key));
  }
  // Each mailbox's answer is handed back with it: a delete or move names the
  // uids its messages landed under, which is what offerUndoSelection needs.
  const results = [];
  for (const g of byCtx.values()) {
    results.push({ ...g, res: await fn(g.folder, g.uids, g.account) });
  }
  return results;
}

// From this many messages on, a selection is handed to the server as a
// background task (js/tasks.js) instead of being worked off by this tab. Below
// it one request does it, with its undo in the toast, as always.
const BULK_TASK_MIN = 100;

/**
 * What a selection's action does to the list, at once: the rows leave (or
 * change their mark), the unread badges follow, and select mode ends. Nobody
 * waits for the mail server any more; if it refuses, the caller reloads.
 *
 * `gone` is for delete and move, otherwise `seen` says which mark to set. A
 * conversation row stands for several messages, so it moves the badge by
 * however many of ITS messages actually changed state.
 */
function applyToList(wanted, { gone = false, seen = true, all = false, only = null, stays = null }) {
  // By all the keys a row puts into the selection: a conversation answered last
  // sits under Sent and does not contribute its own rowKey (see rowPicked).
  const hit = state.messages.filter((m) => rowKeys(m).some((k) => (all ? !only || only(k) : wanted.has(k))) && !stays?.(m));
  let openGone = false;
  for (const m of hit) {
    const unread = m.threadUids ? (m.threadUnseen || 0) : (m.seen ? 0 : 1);
    const n = gone || seen ? -unread : (m.threadUids ? m.threadCount : 1) - unread;
    if (n) adjustUnreadCounts(m, n);
    if (gone) openGone ||= state.openKey === rowKey(m);
    else {
      m.seen = seen;
      if (m.threadUids) m.threadUnseen = seen ? 0 : m.threadCount;
    }
  }
  if (gone && (hit.length || !stays)) {
    const out = new Set(hit);
    state.messages = state.messages.filter((m) => !out.has(m));
    const pins = Returned.pinned(hit).length;
    state.total = all && !only ? 0 : Math.max(0, (Number(state.total) || 0) - (out.size - pins));
    state.returnedTotal = all && !only ? 0 : Math.max(0, (state.returnedTotal || 0) - pins);
    // An emptied page says that work goes on, not "All done", until the next
    // answer from the server says which of the two it is.
    state.listPending = out.size;
  }
  setSelectMode(false);
  if (openGone) closeMessage();
}

/**
 * The select toolbar's one way to act: delete, move, or mark what is ticked —
 * or the whole list, every page of it. The question comes first, then the
 * list changes, and only then does the work start.
 *
 * `refile` is Archive/Junk (`box`, and `target` for its folder): one request
 * keeps the way back per message, a large one is an ordinary move there. Either
 * way the server asks the filters for archiving (archiveRules.js).
 * `confirm: false` and `only` are for a drop on a folder (dragMove.js), which
 * has its own say on asking and leaves out what is in the target already.
 * `there`: which of those left out are where they should go, to be named at the end.
 */
async function actOnSelection({ op, target = null, box = null, add = [], remove = [], confirm = true, only = null, there = null }) {
  const whole = !!state.selectAllList && state.selectAllList === listSignature();
  const keys = [...state.selected].filter((k) => !only || only(k));
  const total = whole ? listTotal() : keys.length;
  const already = there ? [...state.selected].filter(there) : [];
  if (!total) return toast(already.length ? inArchiveText(already.length) : 'Nothing selected');
  if (op === 'delete' && confirm) {
    // The whole list is counted in rows, and a row can be a conversation.
    const msg = whole ? I18n.t('Delete everything in this list ({n})?').replace('{n}', total.toLocaleString(I18n.lang()))
      : total === 1 ? I18n.t('Delete this message?') : I18n.t('Delete {n} messages?').replace('{n}', total);
    if (!await Dialog.confirm(msg, { title: I18n.t('Delete'), okLabel: I18n.t('Delete'), danger: true })) return;
  }
  const request = listRequest();
  const task = { op, target, box, add, remove };
  // Out of Gmail's All Mail into a label: those rows stay where they are.
  const stays = op === 'move' || (op === 'refile' && box === 'archive')
    ? (m) => { const { folder, accountId } = rowCtx(m); return staysOnScreen(folder, accountId, target); } : null;
  const effect = { gone: op !== 'flags', seen: add.includes('\\Seen'), all: whole, only, stays };
  // Offline the outbox takes it, whatever its size.
  if (!whole && (total < BULK_TASK_MIN || Outbox.shouldQueue())) return actNow(keys, task, effect, already.length);

  // Started BEFORE the list changes: collecting remembers which mailbox is on
  // screen, and does so in this tick.
  let stopped = false;
  const prep = whole ? Tasks.local(I18n.t('Collecting the selected messages'), { onCancel: () => { stopped = true; } }) : null;
  const collecting = whole
    ? collectListKeys(request, total, { onPage: (n, of) => prep.progress(n, of), stopped: () => stopped })
    : Promise.resolve(keys);
  applyToList(new Set(keys), effect);
  try {
    // Held back until the server knows: it would still list all of it.
    await trackMutation((async () => {
      const found = await collecting;
      const list = found?.filter((k) => !only || only(k));
      const left = !there ? [] : whole ? (found || []).filter(there) : already;
      if (list?.length) await startSelectionTasks(list, op === 'refile' ? { ...task, op: 'move' } : task, left);
      else if (left.length) toast(inArchiveText(left.length), 6000);
    })());
  } catch (e) {
    toast('Action failed: ' + e.message, 6000);
  } finally {
    prep?.end();
    scheduleReconcile();
  }
}

/** One task per mail account — a task works in exactly one. */
async function startSelectionTasks(keys, { op, box, target, add, remove }, left = []) {
  const byAccount = new Map();
  for (const key of keys) {
    const { account, folder } = keyMailbox(key);
    if (!byAccount.has(account)) byAccount.set(account, new Map());
    const boxes = byAccount.get(account);
    if (!boxes.has(folder)) boxes.set(folder, []);
    boxes.get(folder).push(keyUid(key));
  }
  for (const [account, boxes] of byAccount) {
    // Archiving names no folder: every account has its own.
    const to = target || (box === 'archive' ? acctById(account)?.archiveFolder : null);
    const groups = [...boxes].filter(([folder]) => op !== 'move' || folder !== to)
      .map(([folder, uids]) => ({ folder, uids, uidv: API.uidvOf(folder, account) }));
    const already = left.filter((k) => keyMailbox(k).account === account).length;
    if (groups.length) Tasks.add(await API.startJob(account, { op, box, groups, target: to, add, remove, ...(already ? { already } : {}) }));
  }
}

/** Which of `keys` are certainly unread. A conversation row knows how many of
 *  its messages are, not which, so it counts only when all of them are. */
function unreadKeys(keys) {
  const wanted = new Set(keys);
  return new Set(state.messages.filter((m) => (m.threadUids ? m.threadUnseen === m.threadCount : !m.seen))
    .flatMap((m) => rowKeys(m)).filter((k) => wanted.has(k)));
}

/** The small case: one request per mailbox, straight away. */
async function actNow(keys, { op, target, box, add, remove }, effect, already = 0) {
  const run = batchOp(keys, (folder, u, acct) => (op === 'delete' ? API.deleteMsgs(folder, u, acct)
    : op === 'move' ? API.move(folder, u, target, acct)
    : op === 'refile' ? API.refile(folder, u, box, false, acct) : API.flags(folder, u, add, remove, acct)));
  const unread = op === 'delete' ? unreadKeys(keys) : undefined;
  applyToList(new Set(keys), effect);
  let results;
  try { results = await run; } catch (e) {
    toast('Action failed: ' + e.message, 4000);
    // The rows and the numbers were changed ahead of the server; take its word.
    loadMessages(); loadFolders();
    return;
  }
  scheduleReconcile();
  if (op === 'refile') return offerUndoRefile({ box, here: false, accountId: results[0]?.account }, { moves: results.flatMap((g) => g.res?.moves || []) }, already + results.reduce((n, g) => n + (g.res?.already || 0), 0));
  if (op === 'delete') return offerUndoSelection(results, keys.length === 1 ? I18n.t('Message deleted') : `${I18n.t('Messages deleted')} (${keys.length})`, unread);
  // The move route answers {destination, uidMap} like a delete into Trash
  // does, so the same undo works for it.
  if (op === 'move') offerUndoSelection((results || []).map((g) => ({ ...g, res: g.res && { ...g.res, destination: g.res.destination || target } })), `${I18n.t('Moved to')} ${target}`);
}

/**
 * "Deleted 240 messages · Undo" for the select toolbar — the bulk twin of
 * offerUndoDelete. Each mailbox's response names where its messages went
 * (`destination`) and the uid each one landed under (`uidMap`); undo moves
 * them back by those uids. A group with no map (an expunge, a delete inside
 * Trash, a server without UIDPLUS, a write queued offline) cannot be put back,
 * and if no group can, there is no Undo button at all rather than one that
 * might not work. `unread` holds the row keys that were unread before (see
 * unreadKeys), next to what the server itself names (`res.unread`): a delete may
 * have marked them read on the way out.
 */
function offerUndoSelection(results, doneText, unread = new Set()) {
  const groups = (results || []).filter((g) => g.res?.destination && g.res?.uidMap)
    .map((g) => ({ ...g, landed: g.uids.map((u) => g.res.uidMap[u]).filter((u) => u !== undefined) }))
    .filter((g) => g.landed.length);
  if (!groups.length) { toast(doneText); return; }
  toast(doneText, UNDO_MS * 1.5, async () => {
    let failed = 0, back = 0, lastError = '';
    for (const g of groups) {
      try {
        const res = await trackMutation(API.move(g.res.destination, g.landed, g.folder, g.account, g.res.validity, { undo: true }));
        back += g.landed.length;
        const again = g.uids.filter((u) => unread.has(makeRowKey(g.account, g.folder, u)) || g.res.unread?.some((x) => String(x) === String(u)))
          .map((u) => res?.uidMap?.[g.res.uidMap[u]]).filter((u) => u !== undefined);
        if (again.length) await trackMutation(API.flags(g.folder, again, [], ['\\Seen'], g.account, res.validity));
      } catch (e) { failed++; lastError = e.message; }
    }
    loadMessages(); loadFolders(); scheduleReconcile(2);
    for (const id of new Set(groups.map((g) => g.account))) refreshOtherTree(id);
    if (!failed) toast(`${I18n.t('Messages restored')} (${back})`);
    else toast('Restore failed: ' + lastError, 5000);
  }, I18n.t('Undo'));
}

function bindToolbar() {
  ListMore.bind();
  bindMessageSwipe();
  $('#btn-view').addEventListener('click', (e) => showViewMenu(e.currentTarget));
  $('#sel-exit').addEventListener('click', () => setSelectMode(false));
  // The count opens the selection menu (All / None / Read / Unread / starred).
  $('#select-count').addEventListener('click', (e) => showSelectMenu(e.currentTarget));
  $('#select-all-banner').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    state.selectAllList = b.dataset.act === 'list' ? listSignature() : null;
    updateSelectToolbar();
  });
  $('#sel-delete').addEventListener('click', () => actOnSelection({ op: 'delete' }));
  $('#sel-read').addEventListener('click', () => actOnSelection({ op: 'flags', add: ['\\Seen'] }));
  $('#sel-unread').addEventListener('click', () => actOnSelection({ op: 'flags', remove: ['\\Seen'] }));
  $('#sel-archive').addEventListener('click', archiveSelected);
  $('#sel-move-target').addEventListener('click', (e) => showSelectionMoveMenu(e.currentTarget));
  // The filter chips: one at a time, as in the design — "All" is none of
  // them, and pressing the chip that is on goes back to All. Per tab, not
  // stored (see state.starredOnly): a filter that hides most of the mailbox
  // shouldn't outlive the tab that asked for it.
  const setFilter = (which) => {
    const was = { unread: state.unreadOnly, starred: state.starredOnly, attach: state.attachOnly, unarchived: showsUnarchived() }[which];
    state.unreadOnly = which === 'unread' && !was;
    state.starredOnly = which === 'starred' && !was;
    state.attachOnly = which === 'attach' && !was;
    state.unarchivedOnly = which === 'unarchived' && !was;
    syncFilterButtons();
    loadMessages();
  };
  $('#btn-filter-all').addEventListener('click', () => setFilter(null));
  syncFilterButtons();
  $('#btn-unread-only').addEventListener('click', () => setFilter('unread'));
  $('#btn-starred-only').addEventListener('click', () => setFilter('starred'));
  $('#btn-attach-only').addEventListener('click', () => setFilter('attach'));
  $('#btn-unarchived-only').addEventListener('click', () => setFilter('unarchived'));
  $('#btn-subfolders').addEventListener('click', toggleSubfolders);
  // The dot only shows when something is wrong; pressed offline, it says what
  // that means for what is on screen.
  $('#conn-status').addEventListener('click', () => {
    if (!Connection.isOnline()) explainOffline();
    else toast($('#conn-status').title);
  });
  $('#btn-refresh').addEventListener('click', async () => {
    // Offline this button is the offline marker (see applyOfflineMarkers), and
    // pressing it asks a question rather than starting a sync there is no
    // server for.
    if (!Connection.isOnline()) return explainOffline();
    if (!requireAccount()) return;
    // Already spinning — either this same handler still in flight, or a
    // background sync already doing the exact same work (see
    // backgroundSyncActive/pollSyncStatus) — triggering a second one on top
    // would just add load for no benefit.
    if (manualRefreshInFlight || backgroundSyncActive) return;
    // A refresh asked for by hand shows the list as it really is: the message
    // being read goes to its real place in an unread-first list.
    stickyOpen = null;
    manualRefreshInFlight = true;
    updateRefreshSpin();
    try {
      // A plain reload just re-reads whatever's already in the cache — it
      // can't show a flag change made on another mail client any sooner
      // than the next scheduled full sync pass (see sync.js#pollFolder).
      // Force one now for whatever's actually on screen instead.
      //
      // Capped client-side too, separately from the server's own IMAP
      // socket timeout: in the unified view this fires one request per
      // account, and without a cap here the spinner (and the reload right
      // after it) waited on whichever ONE account happened to be slowest —
      // one sluggish server made refresh look hung for everything, not
      // just that account. The requests keep running server-side either
      // way; this only stops the UI from waiting on all of them.
      // Every in-scope folder for each account (INBOX + its subfolders +
      // Sent), not just INBOX — a server-side rule filing new mail straight
      // into a custom subfolder used to go unnoticed by this button even
      // though it already shows up in the unified list either way.
      const withTimeout = (p, ms) => Promise.race([p, new Promise((resolve) => setTimeout(resolve, ms))]);
      if (showsSubfolders()) {
        // Folder by folder would take as long as there are folders.
        await withTimeout(API.syncAccountNow(state.currentAccount).catch(() => {}), 8000);
      } else if (state.currentAccount === 'all') {
        await withTimeout(Promise.all(activeAccounts().map((a) => API.syncAccountNow(a.id).catch(() => {}))), 8000);
      } else {
        await withTimeout(API.syncFolderNow(state.currentFolder).catch(() => {}), 8000);
      }
    } finally {
      manualRefreshInFlight = false;
      updateRefreshSpin();
    }
    loadMessages();
    loadFolders();
  });
  // A search can take many seconds (a live IMAP body-search across every account, not
  // a cache read — see API.unified's own timing) — without this, pressing Enter/
  // clicking again out of impatience while one's still running fires ANOTHER full
  // live search on top of it instead of just waiting, which piles up concurrent IMAP
  // connections to the very accounts already struggling to respond (Gmail in
  // particular actively penalizes an account for multiple concurrent sessions doing
  // heavy work — see imapClient.js's own connection-pooling comment), making the
  // whole thing slower still rather than faster. loadMessages()'s own seq guard
  // already makes a stale response harmless if this is ever bypassed some other way;
  // this stops the redundant fetch from being fired in the first place.
  // Only the SAME question again, though: clearing the field or asking for
  // something else has to win over a search still running. Dropping those left
  // an empty field above the old results.
  let searchInFlight = false;
  let searchSeq = 0;
  const doSearch = async (scope = 'folder') => {
    if (searchInFlight && $('#search-input').value.trim() === state.query && scope === state.searchScope) return;
    searchInFlight = true;
    const seq = ++searchSeq;
    const btn = $('#btn-search');
    btn.classList.add('spinning');
    try {
      state.query = $('#search-input').value.trim();
      // typed over: this is a new question, not the pinned one
      if (state.savedSearchId) { state.savedSearchId = null; paintSidebarActive(); }
      state.searchScope = scope; // a new search always starts cheap; the footer offers the rest
      state.searchScopeUsed = null;   // unknown until this search's own answer lands
      await loadMessages();
    } finally {
      if (seq === searchSeq) {
        searchInFlight = false;
        btn.classList.remove('spinning');
      }
    }
  };
  const clearSearch = () => {
    $('#search-input').value = '';
    updateSearchClearBtn();
    doSearch();
    $('#search-input').focus();
  };
  $('#btn-search').addEventListener('click', () => { if (requireAccount()) doSearch(); });
  AdvancedSearch.init({
    search: doSearch,
  });
  $('#search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { if (requireAccount()) doSearch(); }
    // Left to itself, Escape empties a search field (Chrome, Safari) without
    // the list hearing of it. It drops a suggestion first, then the search.
    else if (e.key === 'Escape') {
      if (rejectSearchSuggestion()) e.preventDefault();
      else if (state.query) { e.preventDefault(); clearSearch(); }
    }
    else if (e.key === 'Tab' && acceptSearchSuggestion()) e.preventDefault(); // only swallow Tab's normal focus-move when there's actually a suggestion to accept
    // First Backspace while a suggestion is showing just dismisses it (back
    // to exactly what was typed) rather than also deleting a real character
    // — native "delete the selection" behavior for this exact case turned
    // out to be unreliable on mobile (the input event it fires can re-fetch
    // and re-apply the very same suggestion before the deletion is even
    // visible, making it look like Backspace does nothing at all). A second
    // Backspace, with nothing selected anymore, behaves normally.
    else if (e.key === 'Backspace' && rejectSearchSuggestion()) e.preventDefault();
  });
  $('#search-input').addEventListener('input', (e) => { onSearchInput(e); updateSearchClearBtn(); });
  $('#btn-search-clear').addEventListener('click', clearSearch);
  $('#btn-menu').addEventListener('click', () => {
    const open = $('#sidebar').classList.contains('collapsed');
    setSidebarOpen(open);
    if (!isMobileViewport()) setOpenFlags([[COLUMN_OPEN_KEY, open]]);
  });
  $('#sidebar-backdrop').addEventListener('click', () => setSidebarOpen(false));
  $('#btn-mv-back').addEventListener('click', () => closeMessage());
  $('#btn-mv-star')?.addEventListener('click', (e) => readingAct('star', e.currentTarget));
  $('#btn-mv-more')?.addEventListener('click', (e) => readingAct('more', e.currentTarget));
  // A real sibling button in the same row (see .mv-top-row), so it needs no
  // event juggling to avoid also triggering Back, and Enter/Space reach it for
  // free.
  $('#mv-offline-chip')?.addEventListener('click', () => explainOffline());

  $('#btn-user-menu').addEventListener('click', openUserMenu);
  $('#user-menu-backdrop').addEventListener('mousedown', (e) => { if (e.target === $('#user-menu-backdrop')) closeUserMenu(); });
  // Not while something opened FROM the More page sits on top of it (Settings,
  // analytics, a dialog): Escape belongs to that one.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (Settings.isOpen() || Analytics.isOpen() || $('.dialog-backdrop') || $('#theme-picker-backdrop')) return;
    closeUserMenu();
  });
  // Every item's own handler (theme/settings/accounts/.../logout) is wired
  // elsewhere and does its thing regardless of where it lives — this just
  // closes the popover afterward without having to touch each one
  // individually. The More page on a phone stays: Settings or analytics open
  // full screen on top of it, and Back returns to it, as in the prototype.
  $('#user-menu-sheet').addEventListener('click', (e) => { if (e.target.closest('.sheet-item') && !isMobileViewport()) closeUserMenu(); });
  $('#more-search').addEventListener('input', filterMorePage);
  // Arrow keys walk the entries, as in every openCtxMenu menu.
  $('#user-menu-sheet').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    if (e.target.id === 'more-search') return;
    const items = $$('#user-menu-sheet .sheet-item:not(:disabled)').filter((b) => b.offsetParent);
    const at = items.indexOf(document.activeElement);
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : at < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1)
      : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    e.preventDefault();
    items[to]?.focus();
  });
  $('#btn-theme').addEventListener('click', showThemePicker);
  $('#btn-tasks').addEventListener('click', () => Tasks.open());
  $('#btn-analytics').addEventListener('click', () => { if (requireAccount()) Analytics.open(); });
  $('#btn-run-filters').addEventListener('click', () => { if (requireAccount()) RunFilters.open(); });
  $('#btn-compose').addEventListener('click', () => { if (requireAccount()) Compose.open(); });
  // Folds the whole sidebar open or shut in one go (see toggleWholeTree).
  $('#btn-tree-toggle')?.addEventListener('click', () => toggleWholeTree());
  $('#btn-views-toggle')?.addEventListener('click', () => {
    setOpenFlags([[VIEWS_OPEN_KEY, $('#folder-list').hidden]]);
    paintViewsSection();
  });
  $('#btn-select-page')?.addEventListener('click', () => {
    if (!requireAccount()) return;
    setSelectMode(true);
    selectWhere(null);
  });
  $('#btn-saved-toggle')?.addEventListener('click', () => {
    setOpenFlags([[SAVED_OPEN_KEY, $('#saved-list').hidden]]);
    renderSavedSearches();
  });
  // Mobile-only FAB — same action as the sidebar's own Compose button;
  // visibility (list view only) is handled entirely in CSS, see app.css's
  // "Redesign: phone shell".
  $('#btn-fab-compose').addEventListener('click', () => { if (requireAccount()) Compose.open(); });
  bindBottomNav();
  // The logo on the rail doubles as a manual reload: a WebView-wrapped install
  // left running in the background never gets a fresh page load on its own
  // (resuming isn't relaunching), so the new-version check that runs on every
  // load never fires until the app is killed. Pressing this is that reload.
  $('#btn-reload-app').addEventListener('click', () => AppUpdate.reload());
  $('#btn-more-reload').addEventListener('click', () => AppUpdate.reload());
  // The rail. Mail and Calendar are places; Contacts and Settings open the
  // same dialogs the user menu does.
  $('#rail-mail').addEventListener('click', () => {
    if (inCalendar()) openFolder('INBOX');
    else if (isMobileViewport()) setSidebarOpen(false);
  });
  $('#rail-calendar').addEventListener('click', () => { if (!inCalendar()) openFolder(CALENDAR_FOLDER); else closeSidebarIfMobile(); });
  $('#rail-contacts').addEventListener('click', () => { closeSidebarIfMobile(); Settings.open('contacts'); });
  $('#rail-settings').addEventListener('click', () => { closeSidebarIfMobile(); Settings.open(); });
  $('#btn-settings').addEventListener('click', () => Settings.open());
  $('#btn-accounts-manage').addEventListener('click', () => Settings.open('accounts'));
  $('#btn-folders-manage').addEventListener('click', () => { if (requireAccount()) Settings.open('folders'); });
  $('#btn-contacts').addEventListener('click', () => Settings.open('contacts'));
}

/* ---------- search box: inline autocomplete ----------
 * Ghost text, browser-address-bar style — not a dropdown. Server side
 * (cache.js#suggestWord) is a local SQLite prefix lookup against words
 * seen across all synced mail, so it's cheap enough to debounce lightly
 * rather than needing to wait for a real search. The "ghost" is just the
 * suggested tail shown SELECTED inside the input itself (no overlay
 * element to keep pixel-aligned with the real text) — which gets most of
 * accept/reject for free from how text selections already behave: →/End
 * collapses the selection to a cursor position (accepts), typing a
 * character replaces it (rejects, continues from what was actually typed),
 * Backspace deletes it (rejects), Enter searches whatever .value currently
 * holds, selected tail included. Tab and Escape both need an explicit
 * handler though (acceptSearchSuggestion/rejectSearchSuggestion, wired
 * above) — Tab's own default action is "move focus to the next element,"
 * not collapse the selection, and Escape's is to empty the whole field. */
let searchSuggestTimer = null;

/* The scope prefix of one search term — an optional +/- sign, an optional
 * recognized `field:`, an optional opening quote — stripped off before the
 * word index is asked to complete it. Without this, typing `from:ali` asked
 * for a completion of the literal string "from:ali", which the index (plain
 * lowercase words, see cache.js#tokenizeWords) can never match, so scoping a
 * search silently turned autocomplete off.
 *
 * The field list is kept in sync BY HAND with server/searchQuery.js's
 * FIELD_NAMES, exactly as queryIsLiveSweep is with STARRED_TERM_RE — and, like
 * that parser, an UNRECOGNIZED prefix is deliberately left whole (a URL, a
 * literal 10:30), since there it is plain text and completing past the colon
 * would suggest a word the search will never look for. */
const SEARCH_TERM_PREFIX_RE = /^[+-]?(?:(?:from|to|subject|body):)?"?/i;

/** Shows/hides the ✕ button at the end of the search field — visible
 * exactly when there's anything to clear. Called on every keystroke and
 * everywhere else the field's value changes programmatically (clearing it
 * on folder/account navigation, the button's own click handler). */
function updateSearchClearBtn() {
  $('#btn-search-clear').hidden = !$('#search-input').value;
}

function onSearchInput(e) {
  clearTimeout(searchSuggestTimer);
  if (!state.settings.searchAutocomplete) return;
  // Deleting is not asking: completing here put back what was just taken away.
  if (e.inputType?.startsWith('delete')) return;
  const input = e.target;
  const val = input.value;
  // Only when the cursor is collapsed at the very end — editing back inside
  // already-typed text should never trigger a stray completion there.
  if (input.selectionStart !== val.length || input.selectionEnd !== val.length) return;
  const lastWord = val.slice(val.lastIndexOf(' ') + 1); // no space found -> lastIndexOf is -1, +1 -> whole value
  // Only the WORD part is looked up; the `from:`/`-subject:"` in front of it is
  // typed text the completion is appended after, untouched (see the regex above).
  const stem = lastWord.replace(SEARCH_TERM_PREFIX_RE, '');
  if (stem.length < 2) return;
  searchSuggestTimer = setTimeout(() => applySearchSuggestion(input, val, stem), 100);
}

async function applySearchSuggestion(input, val, stem) {
  if (input.value !== val) return; // stale — typing continued before this fired
  let completion;
  try { ({ completion } = await API.searchSuggest(stem)); } catch { return; }
  // completion (if any) is a plain lowercase word from the index; slicing
  // off just the extra tail and appending it to `val` verbatim — rather
  // than replacing the whole typed prefix with the (lowercase) completion
  // — preserves whatever casing was actually typed, and keeps any field
  // scope in front of it intact (`stem` is always a suffix of `val`).
  if (!completion || completion.length <= stem.length || input.value !== val) return;
  const fullValue = val + completion.slice(stem.length);
  input.value = fullValue;
  input.setSelectionRange(val.length, fullValue.length);
}

/** A suggestion is the selected tail of the field. A selection ending earlier is
 * the user's own: Backspace on it must not take the rest of the text along. */
function suggestionShown(input) {
  return input.selectionStart !== input.selectionEnd && input.selectionEnd === input.value.length;
}

/** Escape/Backspace: drop a currently-shown suggestion back to just what was
 * typed — returns whether there actually was one to drop, same reasoning as
 * acceptSearchSuggestion below (Backspace needs to know whether it should
 * swallow this press as "just dismiss the suggestion" or fall through to
 * its normal behavior). A no-op, returning false, if nothing's selected. */
function rejectSearchSuggestion() {
  const input = $('#search-input');
  if (!suggestionShown(input)) return false;
  const typed = input.value.slice(0, input.selectionStart);
  input.value = typed;
  input.setSelectionRange(typed.length, typed.length);
  return true;
}

/** Tab: →/End/Home already collapse a text selection to a cursor position
 * as their normal default browser behavior (no code needed for those —
 * see the comment above onSearchInput) — Tab's own default action is
 * "move focus to the next element" instead, which doesn't touch the
 * selection at all, so accepting a suggestion with it needs an explicit
 * handler. Returns whether there actually was a suggestion to accept, so
 * the keydown listener only swallows Tab's normal focus-move when there
 * was one — with nothing showing, Tab still moves focus onward as usual. */
function acceptSearchSuggestion() {
  const input = $('#search-input');
  if (!suggestionShown(input)) return false;
  input.setSelectionRange(input.value.length, input.value.length);
  return true;
}

/** Paints every place the username appears: the sidebar footer, the user
 * menu's header and the avatar letters.
 *
 * A function rather than four lines inside boot() because a username can
 * change while the app is running — changing only its capitalization
 * ("andrej" → "Andrej") keeps the same login name, so it deliberately does NOT
 * sign you out (see server/session.js#renameUser's `unchanged` case) and
 * therefore never gets a reload to repaint it. Settings calls this after a
 * successful rename; without it the new spelling was stored server-side but
 * every visible copy stayed as it was, which looked exactly like the rename
 * having been ignored.
 *
 * No separate "display name" field exists in the user model — just the login
 * username — so the avatar is its first letter and the label/menu header both
 * show the username itself. */
function applyUsername() {
  const name = state.username || '';
  const initial = ([...name][0] || '?').toUpperCase();
  $('#user-avatar').textContent = initial;
  $('#user-menu-avatar-lg').textContent = initial;
  $('#user-menu-label').textContent = name;
  $('#user-menu-username').textContent = name;
}

/* ---------- boot ---------- */
/* Where a start was asked to lead (a notification, a shortcut, a home screen
 * widget) has to wait until boot has opened the Inbox: its last step closes
 * whatever is on screen by then. On a phone it is slower than any fixed delay,
 * and a tapped notification ended up in the list instead of in the message.
 * Settled as well when boot has given up. */
let bootDone;
// From then on every answer is the server's again: what is read to catch up must be.
const booted = new Promise((resolve) => { bootDone = () => { API.calm(); resolve(); }; });
/** The query of this start. Kept for the length of it, because the login page and
 *  an app update both load the page anew; taken out of the address, because
 *  reloading an hour later must not open the same message again. */
const START_QUERY_KEY = 'hmelj-start-query';
const startQuery = (() => {
  if (location.search) return location.search;
  try { return sessionStorage.getItem(START_QUERY_KEY) || ''; } catch { return ''; }
})();
function keepStartQuery() {
  if (!/[?&](compose|msgUid|view)=/.test(location.search)) return;
  try { sessionStorage.setItem(START_QUERY_KEY, location.search); } catch { return; }
  history.replaceState(history.state, '', location.pathname);
}

/* ---------- a start that does not wait for the server ----------
 * This device has everything the app opens with: who is logged in, the settings,
 * the accounts, the folders, the list. The server gets a moment to answer; after
 * that the app opens on what is saved here (api.js#hurry), and what the server
 * says differently is brought in when it comes. */
const START_PATIENCE_MS = 700;
/** Set by login.html: the next start waits until the server has said who this is.
 *  What is saved here may be somebody else's mail. */
const ASK_FIRST_KEY = 'hmelj-ask-first';
function askFirst() { try { return !!localStorage.getItem(ASK_FIRST_KEY); } catch { return true; } }

/** What a start may take from this device, each with the way the app reads it again. */
const CATCH_UP = {
  '/api/settings': freshSettings,
  '/api/fonts': async () => { await refreshCustomFonts(); applyUiFont(); },
  '/api/identities': async () => { state.identities = await API.identities(); Compose.setIdentities(state.identities); },
  '/api/contacts': async () => { state.contacts = await API.contacts(); },
  '/api/trusted-senders': async () => { state.trustedSenders = (await API.trustedSenders()).senders || []; },
  '/api/saved-searches': async () => { state.savedSearches = await API.savedSearches(); renderSavedSearches(); },
  '/api/contact-groups': async () => { state.contactGroups = await API.contactGroups(); },
  '/api/templates': async () => { Compose.setTemplates(await API.templates()); },
  '/api/snoozed': async () => { await refreshSnoozed(); if (state.currentFolder === SNOOZED_FOLDER) paintSnoozed(); },
  '/api/follow-ups': async () => { await refreshFollowUps(); if (state.currentFolder === FOLLOWUP_FOLDER) paintFollowUps(); },
  '/api/accounts': async () => { await accountsChanged(); Settings.accountsUpdated(); },
  '/api/folders': async () => { foldersOutdated(); await loadFolders(); },
  '/api/unread': refreshUnread,
};
const catchUpFor = (url) => CATCH_UP[url.split('?')[0]];

/** The settings were changed on another device since this one was last open. The
 *  language is the one thing that waits for the next start: the page is drawn in it. */
async function freshSettings() {
  const s = await API.settings();
  const unified = (s.unifiedInbox !== false) !== (state.settings.unifiedInbox !== false);
  state.settings = s;
  applyDeviceSettings();
  applyTheme();
  applyUiFont();
  applyKeepScreenOn();
  applyReadingPane();
  applyColumnWidths();
  applyShowMuted();
  applyListLayout();
  updateSortHeader();
  if (unified) applyUnifiedInbox(s.unifiedInbox);
  renderAccounts();
  loadMessages();
  refreshUnread();
}

function adoptSession(session) {
  state.session = session;
  // displayUsername preserves the case actually typed at signup/rename (see
  // server/session.js) — login itself stays case-insensitive either way
  // (matched against the lowercase-normalized username under the hood).
  state.username = session.displayUsername || session.username;
  state.isAdmin = !!session.isAdmin; // the user menu's head says so
  applyUsername();
  Settings.setAdmin(state.isAdmin);
  if (!session.version) return;
  $('#brand-version').textContent = 'v' + session.version;
  $('#user-menu-version').textContent = 'Hmelj v' + session.version;
  // The version used to sit next to the name in the sidebar; the rail has only
  // the logo, so it rides on the logo's tooltip.
  $('#btn-reload-app').title = `${I18n.t('Reload')} · Hmelj v${session.version}`;
}

/** The server's word on who is logged in, after the app has opened on the saved
 *  one. Resolves whether it is still the same person. */
async function sessionArrived(reading) {
  const session = await reading;
  if (!session) return false; // unreachable after all; connection.js looks after it
  if (!session.loggedIn) { ViewUrl.keep(); location.replace('/login.html'); return false; }
  if (session.username !== state.session.username) {
    try { localStorage.setItem(ASK_FIRST_KEY, '1'); } catch { /* askFirst() says yes without storage */ }
    location.reload();
    return false;
  }
  Offline.rememberSession(session);
  await booted;
  adoptSession(session);
  return true;
}
/** Has the server confirmed that this is still the login the app opened with?
 *  Nothing that waited here may go out before that, under whatever name. */
let loginConfirmed = false;
let confirming = null;
function confirmLogin(reading) {
  if (loginConfirmed) return Promise.resolve(true);
  confirming ??= sessionArrived(reading || Connection.session())
    .then((same) => { loginConfirmed = same; return same; })
    .finally(() => { confirming = null; });
  return confirming;
}

async function boot() {
  Connection.start();
  const until = Date.now() + START_PATIENCE_MS;
  // A failed session read used to be indistinguishable from "not logged in", so
  // opening the app with no connection bounced you to a login page you also
  // couldn't use — reading as "signed out" when the truth was "unreachable".
  // Connection.session() returns null only for the latter.
  const reading = Connection.session();
  let early = null;
  if (!askFirst()) {
    const slow = new Promise((resolve) => setTimeout(resolve, START_PATIENCE_MS, 'slow'));
    if (await Promise.race([reading, slow]) === 'slow') early = await Offline.cachedSession();
  }
  let session = early || await reading;
  if (!session) {
    // Unreachable — but if this device has booted successfully before, it has
    // the session (and the mail) it booted with, and can open on that instead.
    // Only a device with nothing cached still gets the boot-offline screen,
    // which polls and reloads itself once the server answers.
    // Somebody signed in here since: what is saved may not be theirs to see.
    session = askFirst() ? null : await Offline.cachedSession();
    if (!session) { Connection.showBootOffline(); return; }
    state.offlineBoot = true;
  }
  keepStartQuery();
  if (!session.loggedIn) { ViewUrl.keep(); location.replace('/login.html'); return; }
  ViewUrl.begin(session.username, { ignore: /[?&](compose|msgUid|view|settings)=/.test(startQuery) });
  // Before anything reads or writes the offline store: it binds to this login,
  // and wipes itself if the last person to use this device was someone else.
  await Offline.init(session.username);
  // connection.js probes /api/session with a raw fetch — deliberately, so no
  // layer of ours can make a dead server look alive — which means the one read
  // that decides whether the app can open offline at all never passes through
  // api.js's cache hook. Hand it over explicitly.
  if (!state.offlineBoot && !early) {
    Offline.rememberSession(session);
    try { localStorage.removeItem(ASK_FIRST_KEY); } catch { /* asked every time, then */ }
  }
  state.session = session;
  if (early) confirmLogin(reading);
  else loginConfirmed = !state.offlineBoot;
  API.hurry(until, (url) => !!catchUpFor(url), (url) => {
    booted.then(() => catchUpFor(url)()).catch((e) => console.warn('could not catch up on', url, e));
  });
  // Loads whatever was queued while this device was last offline, and rebuilds
  // the overlay that keeps those actions visible in cached listings.
  await Outbox.init();
  // #app starts `hidden` (see index.html) so a not-logged-in visitor never sees the
  // full mail UI flash before the redirect above fires — reveal it now that we
  // actually know a session exists, before the rest of boot() renders into it.
  // On a phone with the folder sheet shut. It is open in the markup, which is right
  // for a desktop's sidebar, and what shuts it comes only after the settings, the
  // language and the accounts have loaded: every start showed an empty sheet first.
  if (isMobileViewport()) $('#sidebar').classList.add('collapsed');
  $('#app').hidden = false;
  $('#btn-logout').addEventListener('click', Logout.ask);
  adoptSession(session);

  state.settings = await API.settings();
  applyDeviceSettings();
  // language chosen on the login page wins the first time, then it's a setting
  const loginLang = localStorage.getItem('hmelj-lang');
  if (loginLang && loginLang !== state.settings.language) {
    state.settings = await saveServerSettings({ language: loginLang }).catch(() => state.settings);
  }
  localStorage.removeItem('hmelj-lang');
  // Not from the copy saved here: another device may have done it long since, and
  // somebody chosen otherwise after it.
  if (!API._start.saved.has('/api/settings')) await migrateUiRevision();
  await I18n.init(state.settings.language);
  adoptSession(session); // once more: the tooltip in it needs the language
  // Before applyUiFont() — migrateFontValue() (used there) needs to already
  // know the custom-font list to correctly keep a custom family selected
  // instead of momentarily falling back to system-ui.
  // Before refreshCustomFonts, which paints the @font-face rules: the saved
  // copies have to be in memory by then, because buildFontFaceCss() reads them
  // synchronously (see messageFrame.js).
  await Offline.loadFonts();
  await refreshCustomFonts();
  applyTheme();
  applyUiFont();
  applyKeepScreenOn();
  applyReadingPane();
  applyColumnWidths();
  applyListLayout();
  initColumnResizers();
  initListHeader();
  bindToolbar();
  applyShowMuted(); // after bindToolbar, which is what sets the button's own listener
  Compose.init();
  Settings.init();
  Analytics.init();
  Tasks.init();
  Calendar.init();
  // Last of the four, and deliberately: every shortcut calls into one of the
  // modules above, and its guard asks each of them whether it is open.
  Shortcuts.init();
  AccountSwitcher.init();
  DragMove.init();
  // Sidebar starts closed (a sheet) on mobile, open on desktop; crossing the
  // breakpoint later (a tablet rotated past it) is bindBottomNav's listener.
  setSidebarOpen(sidebarAtRest());
  // Re-probes safe-area insets (see index.html's __applyInsets) on rotation/
  // chrome changes — but NOT on a keyboard-driven resize: an on-screen
  // keyboard opening also fires 'resize', and probing while it's open/
  // animating reads a wrong (usually collapsed) inset that nothing ever
  // corrects back afterward, unlike the startup sequence's own retries —
  // permanently squashing the safe-area padding until a reload.
  addEventListener('resize', () => {
    if (typeof window.__applyInsets !== 'function') return;
    const el = document.activeElement;
    const keyboardLikelyOpen = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true);
    if (keyboardLikelyOpen) return;
    setTimeout(window.__applyInsets, 200);
  });

  state.identities = await API.identities();
  state.contacts = await API.contacts();
  // Non-fatal, both: a failure here costs the sidebar its saved-search rows or
  // the composer its group tokens, neither of which is a reason to stop the app
  // from loading mail.
  // Read alongside the contacts, because the spoof check consults both — see
  // authSpoofCheck. Non-fatal like the rest below: without it the check simply
  // warns as it did before.
  state.trustedSenders = (await API.trustedSenders().catch(() => null))?.senders || [];
  // Not awaited: nothing on screen waits for it. It decides whether the ⋯ menu
  // offers "Add to calendar" and whether snoozing offers a reminder, both of
  // which are user actions that come later than this.
  writableCalendars();
  state.savedSearches = await API.savedSearches().catch(() => []);
  state.contactGroups = await API.contactGroups().catch(() => []);
  Compose.setTemplates(await API.templates().catch(() => []));
  await refreshSnoozed();
  await refreshFollowUps();

  state.accounts = await API.accounts();
  applyAccountGate();
  if (!state.accounts.length) {
    // First run for this user: offer the wizard straight away. Cancelling it is
    // allowed — applyAccountGate() has already put the app in its no-mailbox
    // state, which offers the wizard again. Either way there is no mail to load
    // yet: accountsChanged() goes on from here once there is a mailbox, be it
    // added here or shared by somebody else (hence the live connection).
    renderAccounts();
    connectEvents();
    // The calendar does without a mailbox, and so do most pages of Settings.
    const view = ViewUrl.start();
    if (view?.folder === CALENDAR_FOLDER) openFolder(CALENDAR_FOLDER, view);
    else if (!view?.settings || view.settings === 'accounts') { if (view) view.settings = null; addFirstAccount(); }
    await ViewUrl.settle(view, false);
    bootDone();
    return;
  }
  await startMail();
}

/** The second half of boot(): everything that needs a mailbox. Runs once. */
async function startMail() {
  state.mailStarted = true;
  // After state.accounts resolves either way (not before — see the
  // reported bug) — Compose.setIdentities groups the From dropdown by
  // account (an <optgroup> per account, matched via each identity's own
  // accountId against state.accounts), so calling it while state.accounts
  // was still empty/undefined made every identity fail to match any
  // account and land in a single "Other" catch-all group instead.
  Compose.setIdentities(state.identities);

  const active = activeAccounts();
  // active[0]?.id falls back to 'all' when every account is disabled — an
  // edge case, but must not crash (unified view over zero accounts just
  // shows nothing, rather than throwing on active[0] being undefined).
  // The first account, unless the address says what was open (viewUrl.js).
  const view = ViewUrl.start();
  state.currentAccount = view ? view.account : AccountSwitcher.home();
  API.account = state.currentAccount === 'all' ? null : state.currentAccount;
  renderAccounts();

  const conn = $('#conn-status');
  conn.classList.add('ok');
  conn.title = active.map((a) => a.label).join(', ') || I18n.t('No active mail accounts');

  await loadFolders();
  // The list as it is saved here is enough to go on with; the server's answer is
  // brought in by whoever asked for it (loadMessages).
  const painted = new Promise((resolve) => { savedListPainted = () => resolve('painted'); });
  const opened = view ? ViewUrl.showList(view) : openFolder('INBOX');
  let there = await Promise.race([opened, painted]);
  if (there === 'painted') {
    there = !view || (state.currentAccount === view.account && state.currentFolder === view.folder);
    opened.catch((e) => console.error('could not refresh the list', e));
  }
  savedListPainted = null;
  // Establishes the hardware-back trap even if the very first back press
  // ever happens before any other navigation — without this, a fresh
  // launch sitting at rest has no history entry of ours to catch that
  // press at all yet (see the block above closeMessage()).
  navPush();
  await ViewUrl.settle(view, there);
  bootDone();

  // periodic refresh of folder counts — skipped entirely while the server is
  // unreachable, so an outage doesn't turn into a "Cannot load folders" toast
  // every 90 seconds on top of the banner that already says so. The reconnect
  // handler (Connection.onChange) runs a full refresh anyway.
  setInterval(() => { if (Connection.isOnline()) loadFolders(); }, 90 * 1000);
  // Sidebar 🔕 markers: fetch the holiday calendar once (for schedules with
  // "skip holidays"), then re-evaluate every minute so a schedule boundary
  // flips the markers on its own, with nobody touching the sidebar.
  ensureSilenceHolidays();
  // Paints the Scheduled badge on first load. Also re-run after anything that
  // changes the queue (scheduling from compose, cancelling from the list).
  refreshScheduled();
  setInterval(updateSilenceMarkers, 60 * 1000);
  // background-sync indicator + auto-refresh when the server finds new mail
  startSyncStatusPolling();
  connectEvents(); // instant cross-device sync — see the block above the offline/online listeners

  /* ---------- offline mode ---------- */
  // Whether there is anything saved to read at all decides what the offline
  // banner says, so it is answered once here rather than guessed at each time.
  state.offlineHasCache = state.offlineBoot || await Offline.hasMail();
  OfflineAll.init({ tell: (id, what) => {
    const name = state.accounts.find((a) => a.id === id)?.label || '';
    toast(I18n.t(what === 'space' ? 'No more room on this device. Saving “{name}” has stopped.' : 'All mail of “{name}” is saved on this device.').replace('{name}', () => name), 8000);
  } });
  Outbox.onChange(() => { paintOutboxBadge(); updateOfflineBanner(); });
  paintOutboxBadge();
  updateOfflineBanner();
  applyOfflineAffordances();
  if (Connection.isOnline()) {
    // An online boot has just done everything a reconnect refresh would do, so
    // it counts as one: a connection that flickers in the next half minute
    // defers its refresh instead of repeating the whole load. An OFFLINE boot
    // deliberately does not set this — there, coming back really is the first
    // time anything has been read from the server.
    lastReconnectAt = Date.now();
    // A queue left over from the last time this device was offline — including
    // one left by a tab that was closed before it could drain.
    flushOutbox();
    // And then fill the cache, well after the app has finished painting: this
    // is a background download, and the first seconds after boot belong to the
    // person waiting for their inbox.
    Offline.schedulePrefetch(8000);
    OfflineAll.schedule(8000);
    // Same reasoning, same delay class: a font file is a few hundred kilobytes
    // and nothing on screen is waiting for it. Deliberately not inside
    // refreshCustomFonts(), which runs while the inbox is still loading.
    setTimeout(ensureOfflineFonts, 6000);
  }
  // Outside the branch above, and it has to be: a session that BOOTED offline
  // still wants the top-up once the connection comes back, and a timer only
  // started on an online boot would never exist to do it. The guard inside is
  // what makes that safe.
  // A quiet top-up while the app stays open, so a laptop that has been sitting
  // on a desk all afternoon is still worth closing the lid on.
  setInterval(() => { if (Connection.isOnline() && !document.hidden) Offline.prefetch(); }, 10 * 60 * 1000);
  // Is this device still registered for notifications? If not, it is now — and
  // where it never was, that is offered once. Not awaited by anything: these are
  // server round trips, and nothing here is worth holding up or failing a boot.
  Notifications.boot().catch(() => { /* offline — recheck() tries again */ });
}

/* ---------- native (Android shell) callbacks ----------
 * The shell calls these on the page. onCodexaPushToken, the other one, is in
 * notifications.js. */

/** Tapping a native notification hands its routing data here (the same payload
 * sw.js gets) — the browser equivalent of the ?msgAccount= deep link handled at
 * the bottom of this file. */
window.onCodexaPushTapped = async (data) => {
  const d = typeof data === 'string' ? (() => { try { return JSON.parse(data); } catch { return null; } })() : data;
  if (!d) return;
  await booted; // the shell calls this as soon as the page has loaded
  // A calendar reminder carries no folder at all, so the mail check below would
  // silently swallow it — the tap would do nothing and nothing would say why.
  if (d.kind === 'calendar') { openFolder(CALENDAR_FOLDER); return; }
  if (d.kind === 'followup') { openFolder(FOLLOWUP_FOLDER); return; }
  if (d.kind === 'scheduled') { openFolder(SCHEDULED_FOLDER); return; }
  if (!d.folder || d.uid === undefined) return;
  openMessageDeepLink(d.accountId, d.folder, d.uid);
};

/* ---------- resizable columns ---------- */
function applyColumnWidths() {
  const s = state.settings;
  // Defaults are the design's widths (folder column 272 + its padding, list
  // card 416); a width the user dragged to is kept. The old defaults (232 and
  // 420) count as "never dragged": saving ANY setting writes every default
  // into the stored settings (store.saveSettings merges over them), so nearly
  // everybody has those two numbers stored without ever having chosen them.
  const folderCol = s.folderColWidth && s.folderColWidth !== 232 ? s.folderColWidth : 296;
  const listCol = s.listColWidth && s.listColWidth !== 420 ? s.listColWidth : 416;
  document.documentElement.style.setProperty('--folder-col', folderCol + 'px');
  document.documentElement.style.setProperty('--list-col', listCol + 'px');
  document.documentElement.style.setProperty('--col-from', (s.listColFrom || 170) + 'px');
  document.documentElement.style.setProperty('--col-date', (s.listColDate || 92) + 'px');
}

/** Pointer-capture drag-to-resize for a CSS var, persisted (debounced) to a settings key. */
function makeColumnDragger() {
  let saveTimer;
  return (el, cssVar, min, max, settingKey, sign = 1) => {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      const startX = e.clientX;
      // From what is on screen, not the stored setting: applyColumnWidths may
      // be showing a default in place of a stored old default (see there).
      const startW = parseInt(getComputedStyle(document.documentElement).getPropertyValue(cssVar)) || state.settings[settingKey] || min;
      const move = (ev) => {
        const w = Math.min(max, Math.max(min, startW + sign * (ev.clientX - startX)));
        state.settings[settingKey] = w;
        document.documentElement.style.setProperty(cssVar, w + 'px');
      };
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.classList.remove('dragging');
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => API.saveSettings({ [settingKey]: state.settings[settingKey] }).catch(() => {}), 800);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
    });
  };
}

function initColumnResizers() {
  const drag = makeColumnDragger();
  // 220 at the least: below that an account card's name and address no
  // longer fit beside its avatar and count.
  drag($('#resizer-sidebar'), '--folder-col', 220, 440, 'folderColWidth');
  drag($('#resizer-list'), '--list-col', 280, 720, 'listColWidth');
}

/** Message-list header: click a column to sort by it, drag its edge to resize. */
function initListHeader() {
  const drag = makeColumnDragger();
  drag($('.col-resize[data-col="from"]'), '--col-from', 90, 320, 'listColFrom', 1);
  drag($('.col-resize[data-col="date"]'), '--col-date', 70, 200, 'listColDate', -1);
  for (const el of $$('.col-head')) {
    el.addEventListener('click', async (e) => {
      if (e.target.closest('.col-resize')) return;
      const field = el.dataset.sort;
      const dir = state.settings.sortBy === field
        ? (state.settings.sortDir === 'asc' ? 'desc' : 'asc')
        : (field === 'date' ? 'desc' : 'asc');
      state.settings = await saveServerSettings({ sortBy: field, sortDir: dir });
      // Another order of the whole folder, not of the rows on screen.
      updateSortHeader();
      loadMessages();
    });
  }
}

// Where this start leads, once boot is through (see `booted`): a home screen
// shortcut (/?compose=1), or a notification that sw.js opened a window for
// because there was none to hand it to — /?msgAccount=&msgFolder=&msgUid= for a
// message, /?view=calendar and /?view=followup for the two kinds of reminder,
// /?view=scheduled for a scheduled message that failed.
{
  const qs = new URLSearchParams(startQuery);
  const go = (fn) => booted.then(() => { try { sessionStorage.removeItem(START_QUERY_KEY); } catch { /* none kept */ } return fn(); });
  const msgAccount = qs.get('msgAccount'), msgFolder = qs.get('msgFolder'), msgUid = qs.get('msgUid');
  const answer = { reply: 'reply', all: 'all', forward: 'forward' }[qs.get('compose')];
  if (answer && msgFolder && msgUid) go(() => answerDeepLink(answer, msgAccount, msgFolder, msgUid));
  else if (qs.get('compose')) go(() => Compose.open());
  else if (msgAccount && msgFolder && msgUid !== null) go(() => openMessageDeepLink(msgAccount, msgFolder, msgUid));
  else if (qs.get('view') === 'calendar') go(() => openFolder(CALENDAR_FOLDER));
  else if (qs.get('view') === 'followup') go(() => openFolder(FOLLOWUP_FOLDER));
  else if (qs.get('view') === 'scheduled') go(() => openFolder(SCHEDULED_FOLDER));
  // Back from Settings › Login's "Link with SSO" (server/oidc.js): the server
  // sends a code, never text, so only these sentences can appear.
  const linkResult = qs.get('oidc_link');
  if (qs.get('settings') === 'security' && linkResult) {
    const LINK_MESSAGES = {
      ok: 'Single sign-on is linked to your account',
      link_taken: 'That identity is already linked to another Hmelj user',
      link_session: 'The link was not started from this account — try again from Settings',
      state: 'That sign-in expired or was started in another browser — try again',
      denied: 'The sign-in was cancelled or refused at the identity provider',
      idp: 'The identity provider reported an error — try again or ask your administrator',
      unavailable: 'The identity provider cannot be reached right now — try again later',
    };
    history.replaceState(null, '', '/');
    addEventListener('load', () => setTimeout(async () => {
      await Settings.open('security');
      toast(I18n.t(LINK_MESSAGES[linkResult] || 'Single sign-on failed — the server log has the details'), 6000);
    }, 300));
  }
}

boot().catch((e) => {
  // #app is revealed as soon as a session is known, so its being visible means
  // the mail UI is up and working and whatever failed was one of boot's late,
  // optional steps. Covering a usable mail client with a full-screen "no
  // connection" panel over that would be far worse than the failure itself.
  if (!$('#app').hidden) {
    console.error('boot failed after the app was up', e);
    // Offline, the banner already says why and there is nothing to act on.
    if (Connection.isOnline()) toast('Startup error: ' + e.message, 8000);
    return;
  }
  // Nothing on screen at all. Unreachable here means this device has nothing
  // cached to open with (a first run with no connection, a cleared browser
  // store) — which is exactly what the boot-offline screen says, and it
  // reloads by itself the moment the server answers.
  if (!Connection.isOnline()) return Connection.showBootOffline();
  toast('Startup error: ' + e.message, 8000);
}).finally(bootDone);
