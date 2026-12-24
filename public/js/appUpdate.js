// Hmelj — loading a new version of the app without costing anybody their work.
//
// A new service worker takes over an open page by itself (sw.js: skipWaiting +
// clients.claim), but the scripts that page is already running stay the old
// ones until it reloads. So it does reload — and it used to do that at once,
// in the middle of a sentence, with the text gone when no draft had been saved
// yet. Now it waits while something unsaved is open, says so in a bar at the
// top, and reloads once that has been closed for a few seconds.
//
// The very first takeover is not an update: a page that had no service worker
// came straight from the server. Reloading there only threw away what somebody
// typed in the first seconds after signing in.
const AppUpdate = (() => {
  const POLL_MS = 1000;
  // Free for this long before the reload, so it does not land on the draft that
  // closing the composer is just saving, or between two dialogs.
  const CALM_MS = 5000;

  /** The waiting itself, without a browser (test/app-update-test.mjs).
   *  `busy()` says whether something unsaved is open. */
  function controller({ controlled, busy, reload, hint, now = Date.now }) {
    let waiting = false;
    let done = false;
    let freeSince = null;

    /** A service worker took this page over. */
    function takenOver() {
      if (!controlled) { controlled = true; return; }
      if (waiting || done) return;
      if (busy()) { waiting = true; hint(true); } else go();
    }
    /** Once a second while waiting, and when the page is put away — then there
     *  is nobody to interrupt, and only unsaved work counts. */
    function check({ hidden = false } = {}) {
      if (!waiting) return;
      if (busy()) { freeSince = null; return; }
      freeSince ??= now();
      if (hidden || now() - freeSince >= CALM_MS) go();
    }
    function go() { done = true; waiting = false; reload(); }
    return { takenOver, check, waiting: () => waiting };
  }

  /** Is anything open that a reload would lose? Asked of the page rather than
   *  of each module, so a dialog added later counts without being listed. */
  function unsavedOpen() {
    // Written in the composer: minimized, too.
    const compose = document.getElementById('compose-window');
    if (compose && !compose.hidden) return true;
    // Settings, the event editor, the account form, every question asked.
    if (document.querySelector('.modal-backdrop:not([hidden])')) return true;
    // "Undo" on a message just sent exists only in this toast.
    if (document.querySelector('#toast.has-action:not([hidden])')) return true;
    // Half a word in the search box.
    const a = document.activeElement;
    if (a?.matches?.('input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), textarea')) return !!a.value;
    return !!a?.isContentEditable;
  }

  /** The user's own reload (the logo, "Reload" under More, the bar's button, a
   *  new language). A message being written goes to Drafts first; what cannot
   *  be kept is asked about. `settled` when Settings has already asked. */
  async function reload({ settled = false } = {}) {
    if (!settled && document.querySelector('.modal-backdrop:not([hidden])')
      && !await Dialog.confirm(I18n.t('What you have not saved yet in the open window will be lost.'),
        { title: I18n.t('Reload anyway?'), okLabel: I18n.t('Reload'), danger: true })) return;
    if (Compose.hasUnsavedText()) {
      if (await Compose.saveOpenDraft()) {
        try { sessionStorage.setItem(DRAFT_KEY, '1'); } catch { /* only the message below */ }
      } else if (!await Dialog.confirm(I18n.t('The message you are writing could not be saved to Drafts. Reloading would lose it.'),
        { title: I18n.t('Reload anyway?'), okLabel: I18n.t('Reload'), danger: true })) return;
    }
    location.reload();
  }
  const DRAFT_KEY = 'hmelj-reload-draft';

  function showHint(on) {
    const bar = document.getElementById('update-bar');
    if (bar) bar.hidden = !on;
  }

  function start() {
    // After a reload that put a message away: say where it is.
    try {
      if (sessionStorage.getItem(DRAFT_KEY)) {
        sessionStorage.removeItem(DRAFT_KEY);
        setTimeout(() => toast(I18n.t('The message you were writing is in Drafts'), 6000), 1500);
      }
    } catch { /* no storage, no note */ }
    document.getElementById('btn-update-now')?.addEventListener('click', () => reload());
    if (!('serviceWorker' in navigator)) return;
    const c = controller({
      controlled: !!navigator.serviceWorker.controller,
      busy: unsavedOpen, reload: () => location.reload(), hint: showHint,
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => c.takenOver());
    setInterval(() => c.check(), POLL_MS);
    document.addEventListener('visibilitychange', () => { if (document.hidden) c.check({ hidden: true }); });
  }

  return { controller, unsavedOpen, reload, start };
})();
if (typeof window !== 'undefined') window.AppUpdate = AppUpdate;
