// Hmelj — the "in the same window" reading mode.
//
// One column: the list fills the content area, an opened message takes its
// place, and leaving it brings the list back exactly as it was. That is how a
// phone has always worked here; since the wide list became the default
// (settings.readingPane 'off') the desktop works the same way, through the
// same class on #content. The class is still called mobile-show-message, from
// when phones were the only ones to use it.
//
// This file owns three things and nothing else: whether that mode applies,
// where the list was scrolled to, and the one history entry that makes the
// browser's own Back button return to the list on a desktop. Phones and the
// installed app have their own Back handling (app.js#navPush), which is why
// everything here that touches history checks shouldTrapBackNav() first.
/* global $, $$, state, isMobileViewport, shouldTrapBackNav, messageViewKey,
   closeMessage, openMessage, navCollapseOneLevel, renderedRows, rowKey, inCalendar */

const SinglePane = (() => {
  const CLASS = 'mobile-show-message';
  let listScroll = 0;
  let viewKey = null;    // which list the open message was opened from
  let pushed = false;    // our history entry is on top of the stack
  let ownBacks = 0;      // history.back() calls of ours whose popstate is still to come
  let inherited = false; // the entry on top is ours from before a reload
  let lastRow = null;    // what Forward would open again

  /** One column? 'window' counts: a message there opens in a window of its
   *  own, so the pane is only ever used for what has no such window (the
   *  preview of a queued message) — and that must not need a second column. */
  function active() {
    const pane = state.settings?.readingPane || 'off';
    return isMobileViewport() || pane === 'off' || pane === 'window';
  }
  const showing = () => $('#content').classList.contains(CLASS);

  /** A message is about to fill the content area. `row` is what to open again
   *  on Forward; null for what cannot be (a queued message). */
  function enter(row = null) {
    if (!active()) return;
    lastRow = row;
    viewKey = messageViewKey();
    if (showing()) return; // the next message, not a second one on top of it
    // Read before the class hides the list: a hidden element scrolls to 0.
    listScroll = $('#msg-list').scrollTop;
    $('#content').classList.add(CLASS);
    if (!shouldTrapBackNav()) {
      // Opened again after a reload: its entry is still there.
      if (!inherited) history.pushState({ hmeljMsg: true }, '', location.href);
      inherited = false;
      pushed = true;
    }
    // So that Space, Page Down and the arrow keys scroll the message without a
    // click into it first.
    const pane = $('#reading-pane');
    pane.scrollTop = 0;
    if (!isMobileViewport()) pane.focus({ preventScroll: true });
  }

  /** Back to the list. Returns whether a message was filling the area. */
  function leave() {
    if (!showing()) return false;
    $('#content').classList.remove(CLASS);
    if (pushed) {
      pushed = false;
      ownBacks++;
      history.back();
    }
    return true;
  }

  /** Puts the list back to where it was, `key` being the row just read. After
   *  stepping through several messages that one may be further down than what
   *  was on screen, so it is brought into view — which does nothing when it
   *  already is. */
  function restoreList(key) {
    const list = $('#msg-list');
    list.scrollTop = listScroll;
    if (key == null) return;
    const li = $$('#msg-list .msg-row').find((x) => (x.dataset.openKey || x.dataset.key) === String(key));
    li?.scrollIntoView({ block: 'nearest' });
    // The fixed views' rows are not state.messages, so nothing else marks them.
    if (li?.dataset.openKey && !isMobileViewport()) {
      for (const x of $$('#msg-list .msg-row.cursor')) x.classList.remove('cursor');
      li.classList.add('cursor');
    }
  }

  /** The mode or the window changed while something was open. */
  function sync() {
    const want = active() && state.openKey != null;
    if (want === showing()) return;
    if (want) enter(lastRow);
    else leave();
  }

  /** The list is being replaced by another one (a folder, a search): the
   *  message that was opened from the old one goes with it. */
  function leaveIfListChanged() {
    if (showing() && viewKey !== null && viewKey !== messageViewKey()) closeMessage();
  }

  /** Desktop: the browser's Back and Forward. Returns true when it was dealt
   *  with here, false when app.js's own trap is to handle it. */
  function onPopState(e) {
    if (ownBacks > 0) { ownBacks--; return true; }
    if (shouldTrapBackNav()) { pushed = false; return false; }
    if (pushed) {
      pushed = false;
      // Whatever lies on top of the message goes first (a dialog, compose,
      // Settings), the same order as the hardware Back key; only when that was
      // the message itself is there nothing left to come back from.
      navCollapseOneLevel();
      if (showing()) { history.pushState({ hmeljMsg: true }, '', location.href); pushed = true; }
      return true;
    }
    if (e.state?.hmeljMsg && lastRow && active() && !showing() && !inCalendar()
      && renderedRows().some((m) => rowKey(m) === rowKey(lastRow))) {
      pushed = true;
      openAgain(lastRow);
    }
    return true;
  }
  function openAgain(row) {
    // enter() would push a second entry; the one just landed on is ours.
    viewKey = messageViewKey();
    listScroll = $('#msg-list').scrollTop;
    $('#content').classList.add(CLASS);
    openMessage(row);
  }

  /** After a reload the entry on top may be ours from before it: a message that
   *  is opened again (viewUrl.js) takes it over instead of adding another. */
  function adoptEntry() { inherited = !pushed && !!history.state?.hmeljMsg; }
  /** ...and with nothing opened again it stands for nothing any more. */
  function forgetStaleEntry() {
    inherited = false;
    if (history.state?.hmeljMsg && !pushed) history.replaceState(null, '', location.href);
  }
  /** Between a history.back() of ours and its arrival. */
  const returning = () => ownBacks > 0;

  const resetScroll = () => { listScroll = 0; };
  /** Stepping onto another page of the same list is not leaving it. */
  const followList = () => { if (showing()) viewKey = messageViewKey(); };

  /** Where a row stands in the whole list: { i, n }, or null when it cannot be
   *  told. `index` counts from 0 within the page on screen; `above` are the rows
   *  over the first page that `total` leaves out (js/returned.js). */
  function position(index, { page = 1, pageSize = 0, total = 0, above = 0 } = {}) {
    const n = total + above;
    if (!(index >= 0) || !(n > 0)) return null;
    const i = (Math.max(1, page) - 1) * (pageSize || 0) + (page > 1 ? above : 0) + index + 1;
    return i > n ? null : { i, n };
  }

  /** What stepping by `delta` from `index` leads to: a row of this page, a
   *  neighbouring page, or nothing. */
  function stepTarget(index, delta, { count = 0, page = 1, pageSize = 0, total = 0 } = {}) {
    const at = index + delta;
    if (at >= 0 && at < count) return { index: at };
    if (pageSize && at < 0 && page > 1) return { page: page - 1, end: 'last' };
    if (pageSize && at >= count && page * pageSize < total) return { page: page + 1, end: 'first' };
    return null;
  }

  return { active, showing, enter, leave, restoreList, sync, leaveIfListChanged, onPopState, adoptEntry, forgetStaleEntry, returning, resetScroll, followList, position, stepTarget };
})();
