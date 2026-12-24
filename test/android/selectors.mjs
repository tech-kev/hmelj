// Alle Selektoren der Android-Suite an EINER Stelle. Ändert sich die Oberfläche,
// wird nur hier angepasst. WEB = CSS in der WebView, UI = native Ansichten
// (resource-id ohne Paket, oder {text}/{desc}/{pkg} für uiautomator).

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

// Noch nicht im heutigen Stand. Beim Ergänzen der neuen Abschnitte HIER eintragen;
// solange ein Wert null ist, melden die vorbereiteten Abschnitte SKIP.
export const NEXT = {
  sso: null,                  // true, sobald die Anmeldung über den Custom Tab geht
  accountSwitcher: null,      // Öffner des Konto-Umschalters
  accountSwitcherItem: null,  // ein Eintrag darin
  logoutConfirm: null,        // Bestätigen-Knopf der Logout-Rückfrage
  logoutCancel: null,         // Abbrechen-Knopf der Logout-Rückfrage
  zoomIn: null,
  zoomOut: null,
  zoomReset: null,
  singleColumn: null,         // Merkmal der einspaltigen Ansicht
  backgroundService: null,    // Klassenname des Dienstes, z. B. '.MailSyncService'
};
