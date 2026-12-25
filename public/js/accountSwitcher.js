// Hmelj — the phone's account switcher.
//
// With several mailboxes, changing to another one used to mean: open the
// folder sheet, unfold that account, tap its Inbox. This puts the account on
// top of the list, always in reach, in three ways of increasing effort:
//
//   - a swipe over the row goes to the next or previous account;
//   - the avatars at its right end go straight to that account. All of them,
//     always in the same order and at the same place, the current one ringed:
//     a finger can go through them without looking where they went;
//   - a tap on the current account's name opens a sheet with all of them, "All
//     inboxes" and the way to the account settings.
//
// What was chosen last is where the app opens next time, on this device, and
// where Back leads (see `home`). "All inboxes" counts as a choice like any
// other: whoever picked that keeps starting there, and so does everybody who
// never picked anything — that is what the app did before.
//
// Only up to 900px. On a desktop the folder column shows every account at once
// and needs no switcher. With a single account there is nothing to switch, and
// nothing is shown.
/* global $, state, esc, escAttr, iconHtml, activeAccounts, unreadTotal,
   isMobileViewport, switchAccount, openCtxMenu, accountOrderMenuItems, bindLongPress, syncFilterButtons, inCalendar,
   Settings, I18n */
const AccountSwitcher = (() => {
  const KEY = 'hmelj-start-account';
  const ALL = 'all';

  /* ---------- the choice ---------- */

  function saved() { try { return localStorage.getItem(KEY); } catch { return null; } }
  function remember(id) { try { localStorage.setItem(KEY, id); } catch { /* private mode: only for this visit */ } }

  /** Which view belongs to a stored choice: the account, while it still exists
   *  and is switched on, else All inboxes. One account is always itself. */
  function resolve(accounts, stored) {
    if (accounts.length === 1) return accounts[0].id;
    return accounts.some((a) => a.id === stored) ? stored : ALL;
  }
  /** The view the app opens with, and the last stop of the Back key. */
  const home = () => resolve(activeAccounts(), saved());

  /** A folder was opened from an account's tree. That moves the start view
   *  along between accounts, but never away from All inboxes: somebody who
   *  starts there and looks into one folder has not chosen that account. */
  function visited(id) { if (home() !== ALL) remember(id); }

  /** The view after `current` in swipe order: the accounts as the folder
   *  column lists them, then All inboxes, then around again. */
  function neighbour(accounts, current, dir) {
    const ring = [...accounts.map((a) => a.id), ALL];
    const at = ring.indexOf(current);
    return ring[((at < 0 ? 0 : at) + dir + ring.length) % ring.length];
  }

  async function choose(id) {
    remember(id);
    if (state.currentAccount === id && state.currentFolder === 'INBOX' && !state.query && !state.savedSearchId) return;
    // The starred filter is a destination of its own in the folder sheet;
    // carried along it would make the other mailbox look all but empty.
    if (state.starredOnly) { state.starredOnly = false; syncFilterButtons(); }
    // The old account's mail is still on screen until the new list is here.
    // Dimmed, it does not pass for the new one's.
    const list = $('#msg-list');
    list.classList.add('as-leaving');
    try { await switchAccount(id, 'INBOX'); } finally { if (state.currentAccount === id) list.classList.remove('as-leaving'); }
  }

  /* ---------- drawing ---------- */

  const initial = (a) => ([...(a.label || a.email || '?')][0] || '?').toUpperCase();
  const avatar = (a) => (a
    ? `<span class="acct-avatar" style="--acct:${escAttr(a.color || '')}" aria-hidden="true" data-no-i18n>${esc(initial(a))}</span>`
    : `<span class="acct-avatar as-all" aria-hidden="true">${iconHtml('all-inboxes')}</span>`);
  const unreadText = (n) => I18n.t('{n} unread').replace('{n}', n.toLocaleString(I18n.lang()));

  let drawn = '', shownFor = null;
  /** Called with every repaint of the list's title, so it follows the view,
   *  the counts, a renamed account and the language without asking. */
  function render() {
    const host = $('#acct-switch');
    if (!host) return;
    const accounts = activeAccounts();
    const show = accounts.length > 1 && isMobileViewport();
    host.hidden = !show;
    if (!show) { drawn = ''; host.innerHTML = ''; return; }
    // The buttons are only drawn again when the accounts themselves changed.
    // Counts and the current account are painted onto what is there: replacing
    // it would take the focus, the scroll position, and the second of two quick
    // taps with it.
    const html = `<button type="button" class="as-current" id="btn-acct-switch" aria-haspopup="menu" title="${escAttr(I18n.t('Switch account'))}">`
      + `<span class="as-name" data-no-i18n></span>${iconHtml('chevron-down', 'as-chev')}</button>`
      + `<span class="as-quick" role="group" aria-label="${escAttr(I18n.t('Accounts'))}">` + accounts.map((a) =>
        `<button type="button" class="as-other" data-acct="${escAttr(a.id)}" data-no-i18n>${avatar(a)}<span class="as-dot" aria-hidden="true" hidden></span></button>`).join('') + '</span>';
    if (html !== drawn) { drawn = html; host.innerHTML = html; shownFor = null; }
    paint(host, accounts);
  }

  function paint(host, accounts) {
    const cur = accounts.find((a) => a.id === state.currentAccount) || null;
    $('.as-name', host).textContent = cur ? cur.label : I18n.t('All accounts');
    let on = null;
    host.querySelectorAll('.as-other').forEach((b, i) => {
      const a = accounts[i];
      const label = `${a.label}${a.unseen ? ', ' + unreadText(a.unseen) : ''}`;
      b.title = label;
      b.setAttribute('aria-label', label);
      b.classList.toggle('on', a === cur);
      if (a === cur) { on = b; b.setAttribute('aria-current', 'true'); } else b.removeAttribute('aria-current');
      $('.as-dot', b).hidden = !a.unseen;
    });
    // More accounts than fit: the strip scrolls, and shows the one that was
    // just chosen (by a swipe, say) — but does not move for one in sight.
    if (on && shownFor !== cur.id) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    shownFor = cur?.id ?? null;
  }

  function sheetRow({ lead, name, sub, count, on }) {
    return `<span class="as-row"${on ? ' data-on' : ''} data-no-i18n>${lead}<span class="as-row-text"><span class="as-row-name">${esc(name)}</span>`
      + `${sub ? `<span class="as-row-sub">${esc(sub)}</span>` : ''}</span>`
      + `${count ? `<span class="as-count" aria-label="${escAttr(unreadText(count))}">${count.toLocaleString(I18n.lang())}</span>` : ''}`
      + `${on ? iconHtml('check', 'as-check') : ''}</span>`;
  }

  function openSheet() {
    const cur = state.currentAccount;
    const items = activeAccounts().map((a) => ({
      label: sheetRow({ lead: avatar(a), name: a.label, sub: a.email, count: a.unseen || 0, on: a.id === cur }),
      selected: a.id === cur,
      onClick: () => choose(a.id),
    }));
    items.push({ divider: true }, {
      label: sheetRow({ lead: avatar(null), name: I18n.t('All inboxes'), count: unreadTotal(), on: cur === ALL }),
      selected: cur === ALL,
      onClick: () => choose(ALL),
    }, { divider: true }, {
      label: sheetRow({ lead: `<span class="acct-avatar as-manage" aria-hidden="true">${iconHtml('settings')}</span>`, name: I18n.t('Manage accounts') }),
      onClick: () => Settings.open('accounts'),
    });
    openCtxMenu(items, 0, 0, { title: 'Switch account', anchor: $('#btn-acct-switch') });
  }

  /** Held down, an account's button offers to change its place in the row. */
  function openPlaceMenu(b, x, y) {
    const a = activeAccounts().find((v) => v.id === b?.dataset.acct);
    if (!a) return;
    openCtxMenu([...accountOrderMenuItems(a.id, { across: true }), { divider: true },
      { label: 'Manage accounts', icon: 'settings', onClick: () => Settings.open('accounts') }], x, y, { title: a.label, subtitle: a.email, anchor: b });
  }
  function bindHold(host) {
    let held = null;
    host.addEventListener('touchstart', (e) => { held = e.target.closest('.as-other'); }, { passive: true });
    bindLongPress(host, (x, y) => openPlaceMenu(held, x, y));
    host.addEventListener('contextmenu', (e) => {
      const b = e.target.closest('.as-other');
      if (!b) return;
      e.preventDefault();
      openPlaceMenu(b, e.clientX, e.clientY);
    });
  }

  /* ---------- the swipe ---------- */

  function bindSwipe(host) {
    const TRIGGER = 45; // px of travel that counts
    let g = null, swiped = false;
    const settle = () => { const b = $('.as-current', host); if (b) { b.style.transition = 'transform .16s ease'; b.style.transform = ''; } };
    host.addEventListener('touchstart', (e) => {
      swiped = false;
      const t = e.touches[0];
      // A strip with more avatars than fit is scrolled sideways instead.
      const strip = e.target.closest('.as-quick');
      if (strip && strip.scrollWidth > strip.clientWidth) { g = null; return; }
      g = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, dx: 0, sideways: null } : null;
    }, { passive: true });
    host.addEventListener('touchmove', (e) => {
      if (!g) return;
      const t = e.touches[0];
      const dx = t.clientX - g.x, dy = t.clientY - g.y;
      if (g.sideways === null) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        g.sideways = Math.abs(dx) > Math.abs(dy);
      }
      if (!g.sideways) return;
      g.dx = dx;
      swiped = true;
      const b = $('.as-current', host);
      if (b) { b.style.transition = 'none'; b.style.transform = `translateX(${Math.max(-60, Math.min(60, dx * 0.5))}px)`; }
    }, { passive: true });
    const end = (e) => {
      if (!g) return;
      const dx = g.dx;
      g = null;
      settle();
      if (e.type === 'touchcancel' || Math.abs(dx) < TRIGGER) return;
      // Pulling the row to the left brings in what is to its right, the way
      // the pages of any swiped thing follow the finger.
      const dir = dx < 0 ? 1 : -1;
      choose(neighbour(activeAccounts(), state.currentAccount, dir));
      const b = $('.as-current', host);
      if (b) { b.style.transition = ''; b.style.transform = ''; b.classList.add(dir > 0 ? 'as-from-right' : 'as-from-left'); }
    };
    host.addEventListener('touchend', end);
    host.addEventListener('touchcancel', end);
    host.addEventListener('click', (e) => {
      if (swiped) { swiped = false; return; } // the end of a swipe, not a tap
      const other = e.target.closest('.as-other');
      if (other) { choose(other.dataset.acct); return; }
      if (e.target.closest('.as-current')) openSheet();
    });
  }

  function init() {
    const host = $('#acct-switch');
    if (!host) return;
    bindSwipe(host);
    bindHold(host);
    matchMedia('(max-width: 900px)').addEventListener('change', render);
    render();
  }

  return { init, render, choose, home, visited, remember, openSheet, resolve, neighbour };
})();
