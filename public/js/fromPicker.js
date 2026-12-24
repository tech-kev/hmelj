// Hmelj — the composer's sender picker: what opens from the chip in the From row.
//
// A popover (on a phone a sheet from the bottom edge) with three ways to a
// sender, because there are three different questions:
//
//   - "as another address of this domain": the box at the top, for an identity
//     with a catch-all domain (server/catchAll.js) — any name, @domain, and
//     optionally another display name, with the finished sender shown as it is
//     typed and a sentence about what is wrong when something is;
//   - "as one of my identities": the list, grouped by account;
//   - "as that address, whatever it is": the search field. It filters the list,
//     and something typed that no identity has is offered as "Send as …" when a
//     catch-all domain covers it.
//
// This file only draws and asks. Which addresses are possible is decided in
// fromAddress.js, what the choice does to the message in compose.js#setFrom,
// and the server checks it once more (server/catchAll.js#assertFrom).
const FromPicker = (() => {
  // The addresses typed at a catch-all domain that mail was really sent from,
  // newest first. This device only, like the recent emoji: a convenience, and
  // the Sent folder is the record. Filtered against the identities each time,
  // so a domain that was taken off an identity takes its addresses with it.
  const RECENT_KEY = 'hmelj-from-recent';
  const RECENT_MAX = 12;
  const RECENT_SHOWN = 4;

  let ui = null; // {root, backdrop, opts, alias, items, active, cleanup}

  function recents() {
    try {
      return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
        .filter((r) => r && typeof r.address === 'string')
        .map((r) => ({ address: r.address, name: typeof r.name === 'string' ? r.name : '' }));
    } catch { return []; }
  }

  /** After a message went out as `address`. */
  function remember(address, name = '') {
    if (!address) return;
    const next = [{ address, name }, ...recents().filter((r) => r.address.toLowerCase() !== address.toLowerCase())].slice(0, RECENT_MAX);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  }

  const t = (s) => I18n.t(s);
  const lc = (s) => String(s || '').toLowerCase();
  const accountOf = (identity) => ui.opts.accounts.find((a) => a.id === identity?.accountId);
  const identityById = (id) => ui.opts.identities.find((i) => i.id === id);

  /** Is this what the message is being sent as right now? */
  function isCurrent(identityId, address = '') {
    const c = ui.opts.current;
    return c.identityId === identityId && lc(c.fromAddress || identityById(identityId)?.email) === lc(address || identityById(identityId)?.email);
  }

  /* ---------- the box for a catch-all domain ---------- */

  function aliasHtml() {
    const { identities, accounts, current } = ui.opts;
    const id = identityById(ui.alias);
    if (!id) return '';
    const wild = FromAddress.wildcards(identities, accounts);
    const domain = FromAddress.domainOf(id);
    const mine = current.identityId === id.id;
    const from = (mine && current.fromAddress) || id.email;
    const local = FromAddress.atDomain(from, domain) ? FromAddress.localPart(from) : '';
    // Folded away until it is wanted: the identity's own name is nearly always
    // the right one, and the preview says it.
    const name = (mine && current.fromName) || '';
    const domainHtml = wild.length > 1
      ? `<select class="fp-domain fp-domain-sel" aria-label="${escAttr(t('Domain'))}" data-no-i18n>${wild.map((w) =>
        `<option value="${escAttr(w.id)}"${w.id === id.id ? ' selected' : ''}>@${esc(FromAddress.domainOf(w))}</option>`).join('')}</select>${iconHtml('chevron-down', 'fp-domain-caret')}`
      : `<span class="fp-domain" data-no-i18n>@${esc(domain)}</span>`;
    return `<form class="fp-alias" novalidate>
      <div class="fp-label-row"><label class="fp-label" for="fp-local">${esc(t('Any address of your domain'))}</label>
        <button type="button" class="link-btn fp-name-toggle"${name ? ' hidden' : ''}>${esc(t('Display name'))}</button></div>
      <div class="fp-field">
        <input id="fp-local" type="text" inputmode="email" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
          value="${escAttr(local)}" placeholder="${escAttr(t('any-name'))}" aria-describedby="fp-preview">${domainHtml}
      </div>
      <div class="fp-name-part"${name ? '' : ' hidden'}>
        <label class="fp-label" for="fp-name">${esc(t('Display name (optional)'))}</label>
        <div class="fp-field"><input id="fp-name" type="text" autocomplete="off" maxlength="100"
          value="${escAttr(name)}" placeholder="${escAttr(id.name || '')}"></div>
      </div>
      <div class="fp-alias-foot">
        <p class="fp-preview" id="fp-preview" aria-live="polite"></p>
        <button type="submit" class="send-btn fp-use">${esc(t('Use'))}</button>
      </div>
    </form>`;
  }

  /** The finished sender under the box, or what is wrong with it. */
  function paintPreview() {
    const box = ui.root.querySelector('.fp-alias');
    if (!box) return;
    const id = identityById(ui.alias);
    const domain = FromAddress.domainOf(id);
    const input = box.querySelector('#fp-local');
    // A whole address pasted into it: the part that belongs here.
    const pasted = input.value.trim();
    if (FromAddress.atDomain(pasted, domain)) input.value = FromAddress.localPart(pasted);
    const local = input.value.trim();
    const at = local.lastIndexOf('@');
    const error = at > 0 && lc(local.slice(at + 1)) !== domain
      ? t('Only addresses at {domain} are possible here.').replace('{domain}', () => '@' + domain)
      : t(FromAddress.localError(local));
    const p = box.querySelector('.fp-preview');
    p.classList.toggle('fp-error', !!error);
    input.setAttribute('aria-invalid', String(!!error));
    box.querySelector('.fp-field').classList.toggle('bad', !!error);
    box.querySelector('.fp-use').disabled = !!error || !local;
    p.textContent = '';
    if (error) { p.textContent = error; return; }
    if (!local) { p.textContent = t('Type the part before the @.'); return; }
    const name = box.querySelector('#fp-name').value.trim() || id.name || '';
    const who = document.createElement('span');
    who.className = 'fp-preview-who';
    who.setAttribute('data-no-i18n', '');
    who.textContent = name ? `${name} <${local}@${domain}>` : `${local}@${domain}`;
    p.append(`${t('Recipients see')} `, who);
  }

  function submitAlias() {
    const box = ui.root.querySelector('.fp-alias');
    paintPreview();
    if (box.querySelector('.fp-use').disabled) { box.querySelector('#fp-local').focus(); return; }
    const id = identityById(ui.alias);
    pickAddress(id, `${box.querySelector('#fp-local').value.trim()}@${FromAddress.domainOf(id)}`, box.querySelector('#fp-name').value.trim());
  }

  /** An address at `identity`'s domain. One that has an identity of its own is
   *  that identity: its name and signature are what belongs to it. */
  function pickAddress(identity, address, name = '') {
    const own = ui.opts.identities.find((i) => i.accountId === identity.accountId && lc(i.email) === lc(address));
    if (own && (!name || own.id === identity.id)) return pick({ identityId: own.id, fromAddress: '', fromName: name === own.name ? '' : name });
    pick({ identityId: identity.id, fromAddress: address, fromName: name === identity.name ? '' : name });
  }

  /* ---------- the list ---------- */

  /** [{heading, color, rows: [{title, sub, pick, …}]}] for what is typed. */
  function sections(query) {
    const { identities, accounts, current } = ui.opts;
    const q = lc(query.trim());
    const has = (...texts) => !q || texts.some((x) => lc(x).includes(q));
    const out = [];
    const wild = FromAddress.wildcards(identities, accounts);
    const ownRow = (i) => ({
      title: i.name || i.email, sub: [i.name ? i.email : '', i.organization].filter(Boolean).join(' — '),
      color: accountOf(i)?.color, selected: isCurrent(i.id), run: () => pick({ identityId: i.id, fromAddress: '', fromName: '' }),
    });

    const known = new Set(identities.map((i) => lc(i.email)));
    const recent = recents().map((r) => ({ ...r, identity: wild.find((i) => FromAddress.atDomain(r.address, FromAddress.domainOf(i))) }))
      .filter((r) => r.identity && !known.has(lc(r.address)) && has(r.address, r.name))
      .slice(0, q ? RECENT_MAX : RECENT_SHOWN);
    if (recent.length) {
      out.push({ heading: t('Recently used'), rows: recent.map((r) => ({
        title: r.address, sub: r.name || r.identity.name, color: accountOf(r.identity)?.color,
        selected: isCurrent(r.identity.id, r.address), run: () => pick({ identityId: r.identity.id, fromAddress: r.address, fromName: r.name }),
      })) });
    }

    for (const a of accounts) {
      const mine = identities.filter((i) => i.accountId === a.id && has(i.name, i.email, i.organization, a.label));
      const rows = mine.map(ownRow);
      if (!q) {
        for (const w of wild.filter((i) => i.accountId === a.id && i.id !== ui.alias)) {
          rows.push({ title: t('Another address at {domain}').replace('{domain}', () => '@' + FromAddress.domainOf(w)), icon: 'plus', keep: true, run: () => showAlias(w.id) });
        }
      }
      if (rows.length) out.push({ heading: a.label, color: a.color, user: true, rows });
    }
    const orphans = identities.filter((i) => !accounts.some((a) => a.id === i.accountId) && has(i.name, i.email, i.organization));
    if (orphans.length) out.push({ heading: t('Other'), rows: orphans.map(ownRow) });

    if (q) {
      const taken = new Set(recent.map((r) => lc(r.address)));
      const { offers, error } = FromAddress.offersFor(query, { identities, accounts, prefer: ui.alias || current.identityId });
      const rows = offers.filter((o) => !taken.has(lc(o.fromAddress))).map((o) => ({
        title: o.fromAddress, sub: `${t('Send as')} · ${accountOf(identityById(o.identityId))?.label || ''}`, icon: 'send',
        run: () => pick({ ...o, fromName: '' }),
      }));
      // With an @ it is an address being typed, not somebody being looked for.
      if (rows.length) out[query.includes('@') ? 'unshift' : 'push']({ heading: t('New address'), rows });
      if (!out.length) out.push({ note: error ? t(error) : t('No matches') });
    }
    return out;
  }

  function paintList() {
    const input = ui.root.querySelector('.fp-search input');
    const list = ui.root.querySelector('.fp-list');
    const secs = sections(input.value);
    ui.items = secs.flatMap((s) => s.rows || []);
    let n = 0;
    list.innerHTML = secs.map((s, si) => (s.note ? `<p class="fp-note" role="status">${esc(s.note)}</p>` : `
      <div class="fp-group" role="group" aria-labelledby="fp-g${si}">
        <div class="fp-heading" id="fp-g${si}" data-no-i18n>${esc(s.heading)}</div>
        ${s.rows.map((r) => `<div class="fp-row${r.selected ? ' sel' : ''}" role="option" id="fp-o${n}" data-i="${n++}" aria-selected="${!!r.selected}">
          ${r.icon ? iconHtml(r.icon, 'fp-ic') : `<span class="fp-dot" style="background:${escAttr(r.color || 'currentColor')}" aria-hidden="true"></span>`}
          <span class="fp-text" data-no-i18n><span class="fp-title">${esc(r.title)}</span>${r.sub ? `<span class="fp-sub">${esc(r.sub)}</span>` : ''}</span>
          ${r.selected ? iconHtml('check', 'fp-check') : ''}
        </div>`).join('')}
      </div>`)).join('');
    // Something typed: Enter takes the first. Nothing typed: nothing is armed,
    // the arrow keys start at the sender in use.
    setActive(input.value.trim() && ui.items.length ? 0 : -1);
  }

  function setActive(i) {
    ui.active = i;
    const input = ui.root.querySelector('.fp-search input');
    ui.root.querySelectorAll('.fp-row').forEach((el, k) => el.classList.toggle('active', k === i));
    const el = i < 0 ? null : ui.root.querySelector(`#fp-o${i}`);
    if (el) { input.setAttribute('aria-activedescendant', el.id); el.scrollIntoView({ block: 'nearest' }); }
    else input.removeAttribute('aria-activedescendant');
  }

  function step(dir) {
    const n = ui.items.length;
    if (!n) return;
    if (ui.active < 0) {
      const cur = ui.items.findIndex((r) => r.selected);
      setActive(cur >= 0 ? cur : dir > 0 ? 0 : n - 1);
    } else setActive((ui.active + dir + n) % n);
  }

  /* ---------- the popover ---------- */

  function pick(sel) {
    const { onPick } = ui.opts;
    close();
    onPick(sel);
  }

  /** Puts the box for `identityId`'s domain at the top and the caret in it. */
  function showAlias(identityId) {
    ui.alias = identityId;
    const slot = ui.root.querySelector('.fp-alias-slot');
    slot.innerHTML = aliasHtml();
    wireAlias();
    paintList();
    place();
    ui.root.querySelector('.fp-scroll').scrollTop = 0;
    const input = ui.root.querySelector('#fp-local');
    input?.focus({ preventScroll: true });
    input?.select();
  }

  function wireAlias() {
    const box = ui.root.querySelector('.fp-alias');
    if (!box) return;
    box.addEventListener('submit', (e) => { e.preventDefault(); submitAlias(); });
    box.addEventListener('input', paintPreview);
    box.querySelector('.fp-name-toggle').addEventListener('click', (e) => {
      e.currentTarget.hidden = true;
      box.querySelector('.fp-name-part').hidden = false;
      place();
      box.querySelector('#fp-name').focus();
    });
    box.querySelector('.fp-domain-sel')?.addEventListener('change', (e) => {
      const typed = box.querySelector('#fp-local').value;
      ui.alias = e.target.value;
      paintPreview();
      const next = identityById(ui.alias);
      box.querySelector('#fp-name').placeholder = next?.name || '';
      box.querySelector('#fp-local').value = typed;
      paintPreview();
      paintList();
    });
    paintPreview();
  }

  function place() {
    const { root, opts, sheet } = ui;
    if (sheet) {
      // The on-screen keyboard covers the bottom of the page rather than
      // shrinking it on some devices; the sheet stands on top of it.
      const vv = window.visualViewport;
      const hidden = vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0;
      root.style.bottom = `${hidden}px`;
      root.style.maxHeight = vv ? `${Math.max(240, vv.height - 32)}px` : '';
      return;
    }
    const inset = safeInsets();
    const a = opts.anchor.getBoundingClientRect();
    const top = inset.top + 8, bottom = innerHeight - inset.bottom - 8;
    const right = innerWidth - inset.right - 8;
    // Under the chip when it fits there or there is more room than above it. It
    // never covers the chip, which says what is chosen now.
    root.style.maxHeight = '';
    const want = root.offsetHeight;
    const below = bottom - a.bottom - 6, above = a.top - top - 6;
    const under = want <= below || below >= above;
    const h = Math.min(want, Math.max(200, under ? below : above));
    root.style.maxHeight = `${h}px`;
    root.style.top = `${under ? a.bottom + 6 : a.top - 6 - h}px`;
    root.style.left = `${Math.max(inset.left + 8, Math.min(a.left, right - root.offsetWidth))}px`;
  }

  function onKeydown(e) {
    if (!ui) return;
    const inSearch = e.target.matches?.('.fp-search input');
    const inBox = ui.root.contains(e.target);
    const done = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === 'Escape') {
      done();
      const s = ui.root.querySelector('.fp-search input');
      // The search first, then the popover — the way a search field clears.
      if (inSearch && s.value) { s.value = ''; paintList(); return; }
      close();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (e.target.matches?.('select')) return;
      done();
      if (!inSearch) ui.root.querySelector('.fp-search input').focus({ preventScroll: true });
      step(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Enter' && inSearch) { done(); if (ui.active >= 0) ui.items[ui.active]?.run(); return; }
    if (e.key === 'Tab') {
      // Stays inside: behind it is the message, under a backdrop.
      const stops = [...ui.root.querySelectorAll('input, select, button:not([disabled])')].filter((el) => el.offsetParent);
      const i = stops.indexOf(document.activeElement);
      done();
      stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
      return;
    }
    // Nothing typed in here is a shortcut of the page behind it.
    if (inBox) e.stopPropagation();
  }

  /**
   * `current`: {identityId, fromAddress, fromName} the message has now.
   * `onPick` gets the same shape; it is not called when nothing was chosen.
   */
  function open(opts) {
    close();
    const sheet = isMobileViewport();
    const backdrop = document.createElement('div');
    backdrop.className = 'ctx-menu-backdrop' + (sheet ? ' ctx-menu-scrim' : '');
    backdrop.addEventListener('mousedown', () => close());
    const root = document.createElement('div');
    root.className = 'from-pop' + (sheet ? ' from-sheet' : '');
    root.id = 'from-pop';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', t('Choose the sender'));
    root.tabIndex = -1;
    const wild = FromAddress.wildcards(opts.identities, opts.accounts);
    // The box is there from the start when the message goes out through a
    // catch-all account; elsewhere it is one click away in the list.
    const now = opts.identities.find((i) => i.id === opts.current.identityId);
    const alias = wild.find((w) => w.id === now?.id) || wild.find((w) => w.accountId === now?.accountId) || null;
    ui = { root, backdrop, opts, sheet, alias: alias?.id || null, items: [], active: -1 };
    root.innerHTML = `
      ${sheet ? `<span class="ctx-grip" aria-hidden="true"></span><div class="fp-head"><span class="fp-head-title">${esc(t('Choose the sender'))}</span>
        <button type="button" class="icon-btn fp-close" aria-label="${escAttr(t('Close'))}">${iconHtml('close')}</button></div>` : ''}
      <div class="fp-scroll">
        <div class="fp-alias-slot">${aliasHtml()}</div>
        <div class="fp-search">${iconHtml('search')}<input type="text" role="combobox" aria-expanded="true" aria-controls="fp-list" aria-autocomplete="list"
          autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
          aria-label="${escAttr(t('Search or type an address'))}" placeholder="${escAttr(t('Search or type an address'))}"></div>
        <div class="fp-list" id="fp-list" role="listbox" aria-label="${escAttr(t('Senders'))}"></div>
      </div>`;
    document.body.append(backdrop, root);
    wireAlias();
    paintList();
    place();

    root.querySelector('.fp-close')?.addEventListener('click', () => close());
    root.querySelector('.fp-search input').addEventListener('input', paintList);
    const list = root.querySelector('.fp-list');
    list.addEventListener('mousedown', (e) => e.preventDefault()); // the caret stays in the field
    list.addEventListener('click', (e) => { const row = e.target.closest('.fp-row'); if (row) ui.items[+row.dataset.i]?.run(); });
    list.addEventListener('mousemove', (e) => { const row = e.target.closest('.fp-row'); if (row && +row.dataset.i !== ui.active) setActiveQuiet(+row.dataset.i); });

    const onResize = () => { if (!ui) return; if (isMobileViewport() !== ui.sheet || !opts.anchor.isConnected) close(); else place(); };
    document.addEventListener('keydown', onKeydown, true);
    addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    ui.cleanup = () => {
      document.removeEventListener('keydown', onKeydown, true);
      removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
    opts.anchor.setAttribute('aria-expanded', 'true');

    // On a phone a focused field raises the keyboard over the list before
    // anybody asked to type.
    if (sheet) root.focus({ preventScroll: true });
    else {
      const first = root.querySelector('#fp-local') || root.querySelector('.fp-search input');
      first.focus({ preventScroll: true });
      first.select();
    }
  }

  /** The pointer moving over a row, without the list scrolling under it. */
  function setActiveQuiet(i) {
    ui.active = i;
    ui.root.querySelectorAll('.fp-row').forEach((el, k) => el.classList.toggle('active', k === i));
    ui.root.querySelector('.fp-search input').setAttribute('aria-activedescendant', `fp-o${i}`);
  }

  function close() {
    if (!ui) return;
    const { root, backdrop, opts, cleanup } = ui;
    ui = null;
    cleanup?.();
    root.remove();
    backdrop.remove();
    opts.anchor.setAttribute('aria-expanded', 'false');
    if (opts.anchor.isConnected) opts.anchor.focus({ preventScroll: true });
  }

  return { open, close, isOpen: () => !!ui, remember, recents };
})();
