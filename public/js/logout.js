// Hmelj — logging out: the question before it, and doing it properly.
//
// Logging out is one tap, sits in a menu among harmless entries, and on a phone
// costs a password (and often a second factor) to take back. So it asks first,
// and the question says what will really happen on THIS device right now rather
// than reading out a standard warning nobody reads twice: a line about offline
// copies only where there are any, a warning only where something would be lost.
//
// What happens, in order:
//   1. a half-written message in the composer goes to Drafts;
//   2. this device stops getting notifications (they would otherwise keep
//      showing senders and subjects to whoever holds the phone);
//   3. the server ends the session;
//   4. only then the mail kept offline on this device is deleted.
//
// The session comes before the wipe on purpose. Without a connection the server
// cannot end it, the cookie would still be good, and the login page would let
// anybody straight back in — so offline there is no logging out at all, and it
// says so instead of pretending.
/* global Dialog, I18n, state, esc, Compose, Connection, Offline, Outbox,
   Notifications, ViewUrl, toast */
const Logout = (() => {
  /** What the dialog says, as [{text, warn}]. Text is English (i18n keys). */
  function lines({ offlineCopies = false, push = false, unsavedDraft = false, queued = 0 } = {}) {
    const out = [{ text: 'You will be logged out on this device only. Your mail stays on the server.' }];
    if (offlineCopies && push) out.push({ text: 'The mail saved here for offline reading is deleted, and notifications stop on this device.' });
    else if (offlineCopies) out.push({ text: 'The mail saved here for offline reading is deleted.' });
    else if (push) out.push({ text: 'Notifications stop on this device.' });
    if (unsavedDraft) out.push({ text: 'The message you are writing is saved to Drafts first.' });
    if (queued) {
      out.push({ warn: true, n: queued, text: queued === 1
        ? '1 change has not reached the server yet and would be lost.'
        : '{n} changes have not reached the server yet and would be lost.' });
    }
    return out;
  }

  function bodyHtml(ctx) {
    return `<div class="logout-ask">${ctx.username ? `<p class="logout-who">${esc(I18n.t('Signed in as {name}').replace('{name}', () => ctx.username))}</p>` : ''}`
      + lines(ctx).map((l) => `<p${l.warn ? ' class="logout-warn"' : ''}>${esc(I18n.t(l.text).replace('{n}', l.n))}</p>`).join('') + '</div>';
  }

  /** Never longer than `ms`: a push service that does not answer must not keep
   *  somebody from logging out. */
  const within = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(r, ms))]).catch(() => {});

  let running = false;
  async function ask() {
    if (running) return;
    running = true;
    try { await run(); } finally { running = false; }
  }

  async function run() {
    const offline = () => Dialog.alert(I18n.t('Hmelj cannot reach the server right now, and only the server can end your session. Try again when the connection is back.'),
      { title: I18n.t('Not logged out') });
    if (!Connection.isOnline()) { await offline(); return; }
    const unsavedDraft = Compose.hasUnsavedText();
    const answer = await Dialog.choose('', {
      title: I18n.t('Log out?'),
      bodyHtml: bodyHtml({
        username: state.username, offlineCopies: Offline.enabled(), push: Notifications.active, unsavedDraft, queued: Outbox.count(),
      }),
      buttons: [{ label: I18n.t('Log out'), value: 'logout', primary: true, danger: true }],
    });
    if (answer !== 'logout') return;
    if (unsavedDraft && !await Compose.saveOpenDraft()) {
      if (!await Dialog.confirm(I18n.t('The message you are writing could not be saved to Drafts. Logging out would lose it.'),
        { title: I18n.t('Log out anyway?'), okLabel: I18n.t('Log out'), danger: true })) return;
    }
    await within(Notifications.logout(), 3000);
    // `redirect`: the identity provider's logout page, when this session came
    // from single sign-on and the server is set to end that one too
    // (OIDC_IDP_LOGOUT, server/oidc.js#logoutUrl).
    let out = null;
    try {
      const res = await fetch('/api/logout', { method: 'POST' });
      if (res.ok) out = await res.json().catch(() => ({}));
    } catch { /* unreachable after all */ }
    if (!out) { await offline(); return; }
    ViewUrl.forget();
    // The offline store holds this person's mail in plain form on this device.
    // Logging out is the one unambiguous "I am done here", so it goes — a
    // session that merely expired does not wipe it (see api.js's 401 path),
    // because re-logging in as the same user should not cost a re-download.
    await Offline.wipe();
    const idpLogout = /^https?:\/\//.test(out.redirect || '') ? out.redirect : null;
    // In the Android app that page belongs in the browser, where the provider's
    // session is. Navigating there would open it, too, but leave this view
    // standing behind it, still showing the mail of somebody who logged out.
    const bridge = globalThis.AndroidApp || globalThis.AndroidCodexa;
    if (idpLogout && bridge?.openExternal) {
      bridge.openExternal(idpLogout);
      location.replace('/login.html');
      return;
    }
    location.replace(idpLogout || '/login.html');
  }

  return { ask, lines };
})();
