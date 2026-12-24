// Alle Selektoren der Android-Suite an EINER Stelle. Ändert sich die Oberfläche,
// wird nur hier angepasst. WEB = CSS in der WebView, UI = native Ansichten
// (resource-id ohne Paket, oder {text}/{desc}/{pkg} für uiautomator).

import { readFileSync } from 'node:fs';

export const PKG_DEBUG = 'com.hmelj.app.debug';
export const PKG_RELEASE = 'com.hmelj.app';
export const MAIN_ACTIVITY = 'com.hmelj.app.MainActivity';

export const UI = {
  // Serverauswahl (ServerSelectActivity)
  serverUrl: { id: 'et_url' },
  serverConnect: { id: 'btn_connect' },
  serverCancel: { id: 'btn_cancel' },
  serverError: { id: 'tv_error' },
  serverEink: { id: 'row_eink' },
  // Systemdialoge
  permissionAllow: { id: 'permission_allow_button' },
  permissionDeny: { id: 'permission_deny_button' },
  // Dateiauswahl (DocumentsUI)
  docsRoots: { desc: /Show roots|Navigationsmenü|Stammverzeichnisse/i },
  docsDownloads: { text: /^Downloads$/ },
};

export const WEB = {
  // Anmeldung
  loginUser: '#username',
  loginPass: '#password',
  loginSubmit: '#btn-login',
  loginError: '#error',
  loginSso: '#btn-oidc',
  // Liste
  list: '#msg-list',
  row: '#msg-list .msg-row',
  rowAvatar: '.mr-av',
  listTitle: '#list-title',
  offlineBanner: '#offline-banner',
  search: '#search-input',
  toast: '.toast',
  // Untere Leiste
  bottomNav: '#bottom-nav',
  navMail: '#nav-mail',
  navFolders: '#nav-folders',
  navCalendar: '#nav-calendar',
  navMore: '#nav-more',
  fabCompose: '#btn-fab-compose',
  // Ordner-Schubfach
  sheet: '#sidebar',
  sheetHead: '#sidebar-sheet-head',
  folderButton: '#sidebar .tree-main',
  accountToggle: '#sidebar .acct-toggle',
  // Mehr-Seite
  more: '#user-menu-sheet',
  moreItem: '#user-menu-sheet .more-item',
  moreSearch: '#more-search',
  logout: '#btn-logout',
  settingsBack: '#btn-settings-back',
  settingsItem: '.set-nav-item',      // Übersicht der Einstellungen (zwischen Seite und „Mehr“)
  selectToolbar: '#select-toolbar',
  // Nachricht
  message: '#message-view',
  messageTitle: '#message-view .mv-title',
  messageFrame: 'iframe.mv-body-frame',
  messageBack: '#btn-mv-back',
  reply: '.mv-reply-btn',
  attachmentChip: '.mv-attachments .attach-chip',
  // Schreiben
  compose: '#compose-window',
  composeTo: '#c-to',
  composeSubject: '#c-subject',
  composeEditor: '#c-editor',
  composeSend: '#btn-send',
  composeAttach: '#btn-attach',
  composeAttachments: '#c-attach-list .attach-chip',
  composeClose: '#btn-compose-close',
  composeDiscard: '#btn-compose-discard',
  // Dialoge
  dialog: '.dialog-backdrop',
  dialogCancel: '.dialog-backdrop .dialog-cancel:not(.danger)',
  dialogDanger: '.dialog-backdrop .danger',
  dialogOk: '.dialog-backdrop .danger, .dialog-backdrop .send-btn',
  // Offline-Seite der App (assets/offline.html)
  offlineTitle: '#title',
  offlineServer: '#server',
  offlineRetry: '#retry',
  offlineChange: '#change',
};

// Funktionen, die beim Schreiben der Suite noch in eigenen Branches steckten. Ob
// eine da ist, entscheidet der Code im Checkout: Nach dem Zusammenführen laufen
// die Abschnitte dazu von selbst mit, vorher melden sie SKIP. E2E_NEXT=1 erzwingt sie.
const code = (f) => { try { return readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'); } catch { return ''; } };
const kotlin = 'Android/app/src/main/java/com/hmelj/app';
export const NEXT = {
  /** SOF-206 */
  sso: !!code(`${kotlin}/SsoLogin.kt`),
  /** SOF-209: erster Dienst im Manifest, der nicht von Firebase ist, z. B. ".MailWatchService" */
  backgroundService: [...code('Android/app/src/main/AndroidManifest.xml').matchAll(/<service[^>]*android:name="([^"]+)"/g)].map((m) => m[1]).find((n) => !/Firebase|androidx/.test(n)) || null,
  /** SOF-205 */
  accountSwitcher: !!code('public/js/accountSwitcher.js'),
  /** SOF-207 */
  logoutConfirm: !!code('public/js/logout.js'),
  /** SOF-208 */
  textZoom: !!code('public/js/messageZoom.js'),
  /** SOF-195 */
  singlePane: !!code('public/js/singlePane.js'),
};
/** Ihre Selektoren (Stand der Branches vom 24.12.2026). */
export const NEW = {
  switcher: '#btn-acct-switch',
  switcherQuick: '#acct-switch .as-other',
  switcherRow: '.ctx-menu .as-row',
  logoutConfirm: '.dialog-backdrop .danger',
  messageMenu: '#btn-mv-more',
  menuItem: '.ctx-menu button',
  zoomBar: '.mail-zoom',
  zoomOut: '.mail-zoom [data-zoom="-1"]',
  zoomReset: '.mail-zoom [data-zoom="0"]',
  zoomIn: '.mail-zoom [data-zoom="1"]',
};
