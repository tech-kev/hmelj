// Hmelj — dragging mail from the list onto a folder in the sidebar.
//
// Desktop and mouse only. On a phone the folder column is a sheet that covers
// the list and a finger on a row already means scroll, swipe or long press, so
// there the Move menu stays the way to do it (and it is the keyboard's way
// everywhere).
//
// ── Why pointer events and not HTML5 drag-and-drop ────────────────────────
// `draggable=true` rows would make Android start its own drag on a long press,
// and a touch laptop has the same problem; the browser's drag image cannot be
// updated while dragging, and the rows are full of buttons, which Firefox does
// not let a drag start from. Pointer capture on <html> also keeps the drag
// alive over the reading pane's iframe and across a list or sidebar redraw,
// both of which happen underneath a drag all the time.
//
// ── What it relies on ─────────────────────────────────────────────────────
// Delegation only: `.msg-row[data-key]` in #msg-list, `.tree-row[data-path]
// [data-acct]` and `.acct-head[data-acct]` in #sidebar. Nothing is bound to a
// row. Nothing here moves mail either: every drop ends in the function the menu
// entry for the same thing calls (app.js's moveRowTo/moveSelectionTo,
// quickDelete/deleteSelection, quickRefile), so toast, undo, counters and the
// offline queue are theirs.
//
// The first half is pure functions over plain values — what is being dragged
// and where it may go — tested without a browser (test/drag-move-test.mjs).
const DragMove = (() => {
  /* ---------- the rules ---------- */

  /**
   * What a drag starting on a row takes along. A ticked row takes the whole
   * selection, any other row only itself, the way file managers do it.
   * `count` is messages, not rows: a conversation counts each of its own, like
   * the "n selected" in the toolbar does.
   */
  function dragged(row, { selectMode = false, selected = new Set(), allInList = false, total = 0 } = {}) {
    if (selectMode && selected.has(row.key)) {
      return { kind: 'selection', keys: [...selected], allInList, count: allInList ? total : selected.size };
    }
    return { kind: 'row', keys: row.keys, allInList: false, count: row.keys.length };
  }

  /** The distinct (account, folder) pairs behind a set of row keys. */
  function mailboxes(keys, mailboxOf) {
    const seen = new Map();
    for (const k of keys) {
      const { account, folder } = mailboxOf(k);
      seen.set(`${account}\u0000${folder}`, { account, folder });
    }
    return [...seen.values()];
  }

  const spansAccounts = (boxes, unknown) => unknown || new Set(boxes.map((b) => b.account)).size > 1;

  /**
   * May mail from `boxes` be dropped on this folder, and what does that do?
   *
   * `account` is the target's account settings (trashFolder and so on). With
   * `unknown`, the selection reaches past the rows on screen over several
   * accounts, so its accounts cannot be told and nothing is offered.
   *
   * No protocol here moves a message between two mailboxes (the server's move
   * route works inside one account), so another account is always a no.
   *
   * @returns {{ok: true, action: 'move'|'delete'|'archive'|'junk'} |
   *           {ok: false, reason: 'none'|'mixed'|'account'|'same'}}
   */
  function verdict(boxes, { path, account, folder } = {}, { unknown = false } = {}) {
    if (!path || !account || String(path).startsWith('__') || !folder || folder.system) return { ok: false, reason: 'none' };
    if (spansAccounts(boxes, unknown)) return { ok: false, reason: 'mixed' };
    if (boxes[0]?.account !== account.id) return { ok: false, reason: 'account' };
    if (boxes.every((b) => b.folder === path)) return { ok: false, reason: 'same' };
    if (path === account.trashFolder) return { ok: true, action: 'delete' };
    if (path === account.junkFolder && account.hasJunk) return { ok: true, action: 'junk' };
    if (path === account.archiveFolder && account.hasArchive) return { ok: true, action: 'archive' };
    return { ok: true, action: 'move' };
  }

  /** Pixels per frame the sidebar scrolls with the pointer at `y`: nothing in
   *  the middle, faster the closer to (or further past) the edge. */
  function edgeSpeed(y, top, bottom, zone = 44, max = 14) {
    const up = top + zone - y, down = y - (bottom - zone);
    const d = up > 0 ? -up : down > 0 ? down : 0;
    return Math.sign(d) * Math.min(max, Math.ceil((Math.abs(d) / zone) * max));
  }

  /* ---------- the gesture ---------- */

  const START_PX = 6;    // less than this is a click with an unsteady hand
  const SPRING_MS = 600; // resting on something folded opens it

  let press = null;        // the button is down on a row, nothing dragged yet
  let drag = null;         // a drag under way
  let swallowClick = false; // the click the browser makes of the drag's release

  const labelOf = (f) => folderLabel(f) || f.path;

  function onDown(e) {
    swallowClick = false;
    press = null;
    if (drag || e.pointerType !== 'mouse' || e.button !== 0 || !e.isPrimary) return;
    // Modifiers belong to the selection (Shift range, Ctrl/Cmd pick).
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || isMobileViewport()) return;
    const li = e.target.closest?.('#msg-list .msg-row[data-key]');
    // Only rows that are mail in a folder. The fixed views' rows (Today,
    // Snoozed, Outbox, …) use other keys and have no Move in their menu.
    const m = li && messagesByKey().get(li.dataset.key);
    if (!m || String(msgCtx(m).folder || '').startsWith('__')) return;
    press = { x: e.clientX, y: e.clientY, id: e.pointerId, m, key: rowKey(m) };
  }

  function onMove(e) {
    if (drag) {
      if (e.pointerId !== drag.id) return;
      // Released outside the window without us hearing of it.
      if (!(e.buttons & 1)) { finish(false); return; }
      drag.x = e.clientX; drag.y = e.clientY;
      return;
    }
    if (!press || e.pointerId !== press.id) return;
    if (!(e.buttons & 1)) { press = null; return; }
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) >= START_PX) begin(e);
  }

  function begin(e) {
    const { m, key, id } = press;
    press = null;
    const allInList = !!state.selectAllList && state.selectAllList === listSignature();
    const what = dragged({ key, keys: rowKeys(m) },
      { selectMode: state.selectMode, selected: state.selected, allInList, total: Number(state.total) || 0 });
    drag = {
      ...what, m, key, id, x: e.clientX, y: e.clientY,
      boxes: mailboxes(what.keys, keyMailbox),
      unknown: what.allInList && state.currentAccount === 'all' && activeAccounts().length > 1,
      view: listSignature(),
      target: null, hover: null, hoverSince: 0, sprung: [], dirty: true, frame: 0,
      // Dragging mail with the folder column switched off can only be headed
      // for a folder, so the column comes out for as long as the drag lasts.
      column: $('#sidebar').classList.contains('collapsed'),
    };
    if (drag.column) setSidebarOpen(true);
    closeCtxMenu();
    try { document.documentElement.setPointerCapture(id); } catch { /* the pointer is gone; onMove notices */ }
    document.documentElement.classList.add('mail-dragging');
    drag.ghost = buildGhost(drag);
    // The list and the sidebar redraw themselves whenever something changes on
    // the server; the marks this puts on their rows have to follow.
    drag.watch = new MutationObserver(() => { if (drag) drag.dirty = true; });
    for (const el of [$('#sidebar'), $('#msg-list')]) drag.watch.observe(el, { childList: true, subtree: true });
    tick();
  }

  function buildGhost(d) {
    const el = document.createElement('div');
    const many = d.kind === 'selection' && d.count > 1;
    el.className = 'drag-ghost' + (d.count > 1 ? ' many' : '');
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-no-i18n', '');
    const title = many ? I18n.t('{n} mails').replace('{n}', d.count.toLocaleString()) : d.m.subject || I18n.t('(no subject)');
    el.innerHTML = `<div class="dg-card">${iconHtml('mail', 'dg-icon')}<span class="dg-title">${esc(title)}</span>`
      + (!many && d.count > 1 ? `<span class="dg-count">${d.count}</span>` : '')
      + '</div><div class="dg-hint"></div>';
    document.body.appendChild(el);
    return el;
  }

  /** What is under the pointer in the folder column. */
  function hitTest() {
    const el = document.elementFromPoint(drag.x, drag.y);
    const row = el?.closest('#sidebar .tree-row, #sidebar .acct-head');
    if (!row) return null;
    return { row, account: row.dataset.acct || '', path: row.dataset.path || '', head: row.classList.contains('acct-head') };
  }

  function verdictFor(accountId, path) {
    const folder = accountId && path ? (foldersOf(accountId) || []).find((f) => f.path === path) : null;
    return { folder, ...verdict(drag.boxes, { path, account: acctById(accountId), folder }, { unknown: drag.unknown }) };
  }

  /** Once per frame while dragging: the pointer may be standing still while the
   *  sidebar scrolls, unfolds or redraws under it. */
  function tick() {
    if (!drag) return;
    // Another view arrived under the drag (a tapped notification, another tab's
    // change of folder): the rows it started from are not on screen any more.
    if (drag.view !== listSignature() || isMobileViewport()) { finish(false); return; }
    const box = $('#sidebar .sidebar-scroll');
    const r = box?.getBoundingClientRect();
    if (r && drag.x >= r.left && drag.x <= r.right) {
      const v = edgeSpeed(drag.y, r.top, r.bottom);
      if (v) box.scrollTop += v;
    }
    // Unfolding first: it redraws the sidebar, and the marks have to be back on
    // the new rows before this frame is shown.
    spring(hitTest());
    if (drag.dirty) paintMarks();
    paintTarget(hitTest());
    drag.ghost.style.transform = `translate(${Math.min(drag.x + 14, innerWidth - drag.ghost.offsetWidth - 8)}px, ${Math.min(drag.y + 12, innerHeight - drag.ghost.offsetHeight - 8)}px)`;
    drag.frame = requestAnimationFrame(tick);
  }

  /** Dims every row that cannot take this mail, and the rows being dragged. */
  function paintMarks() {
    drag.dirty = false;
    for (const row of $$('#sidebar .tree-row')) {
      row.classList.toggle('drop-no', !verdictFor(row.dataset.acct, row.dataset.path).ok);
    }
    for (const head of $$('#sidebar .acct-head')) {
      head.classList.toggle('drop-no', !canHold(head.dataset.acct));
    }
    const keys = new Set(drag.keys);
    for (const li of $$('#msg-list .msg-row[data-key]')) li.classList.toggle('drag-source', keys.has(li.dataset.key));
  }

  /** Is there anything to look for inside this account at all? */
  const canHold = (accountId) => !drag.unknown && drag.boxes.every((b) => b.account === accountId);

  const HINTS = {
    none: 'You can’t move mail here',
    same: 'Already in this folder',
    account: 'Mail can only be moved within its own account',
    mixed: 'The selection spans several accounts – mail can only be moved within one',
  };

  function paintTarget(hit) {
    let target = null, reason = '';
    if (hit?.head) reason = canHold(hit.account) ? '' : spansAccounts(drag.boxes, drag.unknown) ? 'mixed' : 'account';
    else if (hit) {
      const v = verdictFor(hit.account, hit.path);
      if (v.ok) target = { account: hit.account, path: hit.path, folder: v.folder, action: v.action };
      else reason = v.reason;
    }
    drag.target = target;
    drag.reason = reason;
    for (const el of $$('#sidebar .drop-into')) if (!target || el !== hit.row) el.classList.remove('drop-into');
    // Written only when it changes: this runs every frame, and setting a class
    // that is already there still counts as a change of the attribute.
    if (target && !hit.row.classList.contains('drop-into')) hit.row.classList.add('drop-into');
    const root = document.documentElement;
    if (root.classList.contains('mail-drag-no') !== !!reason) root.classList.toggle('mail-drag-no', !!reason);

    const text = target
      ? { delete: () => I18n.t('Delete'), junk: () => I18n.t('Mark as spam'), archive: () => I18n.t('Move to Archive'),
        move: () => I18n.t('Move to “{folder}”').replace('{folder}', () => labelOf(target.folder)) }[target.action]()
      : I18n.t(reason ? HINTS[reason] : 'Drag onto a folder');
    const hint = $('.dg-hint', drag.ghost);
    if (hint.textContent !== text) hint.textContent = text;
    const tone = target ? 'ok' : reason ? 'no' : '';
    if (drag.ghost.dataset.tone !== tone) drag.ghost.dataset.tone = tone;
  }

  /** Resting on something folded unfolds it, in the account the mail is from. */
  function spring(hit) {
    const id = hit ? `${hit.account}\u0000${hit.path}` : null;
    if (id !== drag.hover) { drag.hover = id; drag.hoverSince = performance.now(); return; }
    if (!hit || performance.now() - drag.hoverSince < SPRING_MS || !canHold(hit.account)) return;
    if (!isFolded(hit.account, hit.path)) return;
    drag.sprung.push({ account: hit.account, path: hit.path });
    setFolded(hit.account, hit.path, false);
    drag.dirty = true;
    drag.hoverSince = performance.now();
  }

  function isFolded(accountId, path) {
    if (!path) { const a = acctById(accountId); return !!a && !isStackOpen(a); }
    const node = buildFolderTree(foldersOf(accountId)).byPath.get(path);
    return !!node?.kids.length && !isFolderOpen(accountId, node.f);
  }
  function setFolded(accountId, path, folded) {
    setOpenFlags([[treeKey(accountId, path || null), !folded]]);
    renderAccounts();
  }

  /** Folds back what the drag unfolded on its way, except what the mail was
   *  dropped into — that is where the user is looking now. */
  function foldBack(sprung, target) {
    const keep = new Set();
    if (target) {
      keep.add('');
      const tree = buildFolderTree(foldersOf(target.account)).byPath;
      for (let n = tree.get(target.path)?.parent; n; n = n.parent) keep.add(n.f.path);
    }
    for (const s of sprung.reverse()) if (!keep.has(s.path)) setFolded(s.account, s.path, true);
  }

  function finish(dropped) {
    const d = drag;
    if (!d) return;
    if (dropped) paintTarget(hitTest()); // the last move may be newer than the last frame
    drag = null;
    swallowClick = true;
    cancelAnimationFrame(d.frame);
    d.watch.disconnect();
    try { document.documentElement.releasePointerCapture(d.id); } catch { /* already released */ }
    document.documentElement.classList.remove('mail-dragging', 'mail-drag-no');
    for (const el of $$('.drop-no, .drop-into, .drag-source')) el.classList.remove('drop-no', 'drop-into', 'drag-source');
    d.ghost.classList.add('gone');
    setTimeout(() => d.ghost.remove(), 160);
    if (d.column) setSidebarOpen(false);
    const target = dropped ? d.target : null;
    foldBack(d.sprung, target);
    if (target) drop(d, target);
    // Let go on another account: that was meant to do something, so say why it
    // did not. Anywhere else (its own folder, the list) is just letting go.
    else if (dropped && (d.reason === 'account' || d.reason === 'mixed')) toast(I18n.t(HINTS[d.reason]), 5000);
  }

  /* ---------- the drop ---------- */

  async function drop(d, { account, path, action }) {
    if (d.kind === 'row') {
      // The row as the list has it now: a reload during the drag replaced the
      // object, and the list is edited by identity.
      const m = messagesByKey().get(d.key) || d.m;
      if (action === 'delete') await quickDelete(m, { confirm: !deleteIsReversible(m) });
      else if (action === 'move') await moveRowTo(m, path);
      else await quickRefile(m, action);
    } else {
      // In the starred filter or a search, some of the selection may be in the
      // target already; moving those onto themselves is an error on IMAP.
      const only = (k) => keyMailbox(k).folder !== path;
      if (action === 'delete') {
        // Dropping is deliberate and there is an undo, so it only asks where
        // the swipe asks too — and before a whole list, which goes further than
        // the rows on screen.
        await deleteSelection({ only, confirm: d.allInList || !deleteIsReversible(d.m) });
      } else if (action === 'move') await moveSelectionTo(path, { only });
      else await refileSelection(action, account, only);
    }
    // In "All inboxes" the folder trees come from a cache refreshed every 20
    // seconds, and the one just dropped on is in plain sight.
    if (account !== state.currentAccount) reloadFoldersOf(account).catch(() => {});
  }

  /** quickRefile for a selection: the same route, one call per folder. */
  async function refileSelection(box, accountId, only) {
    const keys = (await selectedKeys())?.filter(only);
    if (!keys?.length) return;
    const results = await runBatch(keys, (folder, u, acct) => API.refile(folder, u, box, false, acct), -1);
    if (!results) return;
    setSelectMode(false); closeMessage(); loadMessages(); scheduleReconcile(2);
    offerUndoRefile({ box, here: false, accountId }, { moves: results.flatMap((g) => g.res?.moves || []) });
  }

  function init() {
    // On window, capturing: nothing below may see a gesture that is ours.
    addEventListener('pointerdown', onDown, true);
    addEventListener('pointermove', onMove, true);
    addEventListener('pointerup', (e) => {
      press = null;
      if (!drag || e.pointerId !== drag.id) return;
      drag.x = e.clientX; drag.y = e.clientY;
      finish(true);
    }, true);
    addEventListener('pointercancel', (e) => { press = null; if (drag?.id === e.pointerId) finish(false); }, true);
    addEventListener('blur', () => { press = null; finish(false); });
    addEventListener('click', (e) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.preventDefault(); e.stopImmediatePropagation();
    }, true);
    // The right button during a drag.
    addEventListener('contextmenu', (e) => {
      press = null;
      if (!drag) return;
      e.preventDefault(); e.stopImmediatePropagation();
      finish(false);
    }, true);
    // Escape lets go; every other key would act on the list under the drag
    // (Delete, j/k, the shortcuts).
    addEventListener('keydown', (e) => {
      if (!drag) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.key === 'Escape') finish(false);
    }, true);
    // The browser's own drag of an image or a selection inside a row.
    addEventListener('dragstart', (e) => { if (press || drag) e.preventDefault(); }, true);
  }

  return { init, dragged, mailboxes, verdict, edgeSpeed };
})();
window.DragMove = DragMove;
