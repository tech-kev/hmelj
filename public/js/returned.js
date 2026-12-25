// Hmelj — messages back from a snooze: the section above the message list.
//
// The server decides which they are and puts them in front of the first page
// (server/returned.js); a row carries `returned: { ids, since, top }`. `top`
// means it belongs in the section — in a search or the starred list the same
// message keeps its place and only wears the mark.
//
// They are ordinary rows of state.messages, first in it and first on screen,
// so opening, selecting, the keyboard, swiping and every row action work on
// them without knowing any of this. What is here: which rows those are, the
// heading, the mark, the tick, the note in the open message, and — in the
// table layout — the column headings below the section, because sorting by
// them does not touch it.
/* global $, state, I18n, API, ListSort, listSort, toast, esc, escAttr, iconHtml, dayGroupOf, readerDate, clockOf, fmtListTime,
   UNDO_MS, trackMutation, scheduleReconcile, renderList, syncReadingChrome, openRow */

const Returned = (() => {
  const isPinned = (m) => !!m?.returned?.top;
  /** The section's rows, the latest return first; whatever the list is sorted by. */
  const pinned = (list) => list.filter(isPinned).sort((a, b) => b.returned.since - a.returned.since);
  const rest = (list) => list.filter((m) => !isPinned(m));

  /* ---------- what a row draws ---------- */

  /** "since 08:00", "since yesterday, 08:00", "since 21.12." */
  function sinceText(ms) {
    const d = new Date(ms), group = dayGroupOf(d);
    const when = group === 'today' ? clockOf(d) : group === 'yesterday' ? lower(readerDate(d)) : fmtListTime(d);
    return I18n.t('since {when}').replace('{when}', when);
  }
  // "Yesterday, 08:00" in the middle of a sentence.
  const lower = (s) => s.charAt(0).toLocaleLowerCase() + s.slice(1);

  /** In front of the subject, where every layout has room for it. */
  function markHtml(m) {
    if (!m.returned) return '';
    const tip = I18n.t('Snoozed, back {since}').replace('{since}', sinceText(m.returned.since));
    return `<span class="m-returned" title="${escAttr(tip)}">${iconHtml('snooze')}<span>${esc(sinceText(m.returned.since))}</span></span>`;
  }
  const sig = (m) => (m.returned ? `${m.returned.top ? 't' : 'm'}${sinceText(m.returned.since)}` : '');

  /** The tick at the end of a pinned row — always there, on a phone too. */
  function bindRow(li, m) {
    if (!isPinned(m)) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'm-tick';
    b.title = I18n.t('Tick off and sort in by date');
    b.setAttribute('aria-label', b.title);
    b.innerHTML = iconHtml('check');
    b.addEventListener('click', (e) => { e.stopPropagation(); tickOff(m); });
    li.appendChild(b);
  }

  function headRow(n) {
    const li = document.createElement('li');
    li.className = 'msg-returned-head';
    li.setAttribute('role', 'presentation');
    li.innerHTML = `${iconHtml('snooze')}<h2>${esc(I18n.t('Back from snooze'))}</h2><span class="msg-returned-n">${n}</span>
      <span class="msg-returned-hint">${esc(I18n.t('stays here until you tick it off'))}</span>`;
    return li;
  }

  /* ---------- ticking off ---------- */

  /** Takes a row out of the section at once: to its place by date, or out of
   *  the page when that lies further back. */
  function unpin(m) {
    const was = m.returned;
    delete m.returned;
    if (!was?.top) return;
    state.returnedTotal = Math.max(0, (state.returnedTotal || 0) - 1);
    const others = rest(state.messages).filter((x) => x !== m);
    // Sorted by a column, the server says where it goes.
    const more = Number(state.total) > others.length && ListSort.isDefault(listSort());
    const at = (x) => new Date(x.date || 0).getTime();
    if (more && !others.some((x) => at(x) < at(m))) state.messages = state.messages.filter((x) => x !== m);
    state.total = (Number(state.total) || 0) + 1;
  }

  /** Also what a star on a pinned message amounts to (app.js). */
  async function tickOff(m) {
    const ids = m.returned?.ids;
    if (!ids?.length) return;
    // The list may have been fetched anew since this row was drawn.
    for (const row of new Set([m, ...state.messages.filter((x) => x.returned?.ids.some((id) => ids.includes(id)))])) unpin(row);
    renderList();
    syncReadingChrome();
    try {
      await trackMutation(API.returnedDone(ids));
    } catch (e) {
      toast(I18n.t('Could not save that') + ': ' + e.message, 6000);
      scheduleReconcile(1);
      return;
    }
    scheduleReconcile(1);
    toast(I18n.t('Ticked off'), UNDO_MS, async () => {
      try { await trackMutation(API.returnedRestore(ids)); }
      catch (e) { toast(I18n.t('Could not save that') + ': ' + e.message, 6000); }
      scheduleReconcile(1);
    }, I18n.t('Undo'));
  }

  const menuItems = (m) => (m?.returned ? [{ icon: 'check', label: 'Tick off', onClick: () => tickOff(m) }] : []);

  /* ---------- the open message ---------- */

  /** The note under the subject, with the tick. */
  function paintNote(view) {
    const who = openRow(view);
    const old = $(':scope > .mv-returned', view);
    const text = who?.returned ? sinceText(who.returned.since) : '';
    if (old?.dataset.for === text && text) { old.__who = who; return; }
    old?.remove();
    if (!text) return;
    const note = document.createElement('div');
    note.className = 'mv-returned mv-chrome';
    note.dataset.for = text;
    note.__who = who;
    note.innerHTML = `${iconHtml('snooze')}<span>${esc(I18n.t('Snoozed, back {since}').replace('{since}', text))}</span>
      <button type="button" class="btn-sm">${iconHtml('check')} ${esc(I18n.t('Tick off'))}</button>`;
    $('button', note).addEventListener('click', () => tickOff(note.__who));
    $(':scope > .mv-title', view)?.after(note);
  }

  /* ---------- the column headings of the table ---------- */

  let headerNode = null;
  /** Back above the list, where they stand without a section — also whenever
   *  something else has emptied the list with them in it. */
  function columnsHome() {
    if (!headerNode) return;
    const list = $('#msg-list');
    if (headerNode.nextElementSibling !== list) list.before(headerNode);
  }
  function placeColumns(after) {
    if (!headerNode) {
      headerNode = $('#msg-list-header');
      new MutationObserver(() => { if (!headerNode.isConnected) columnsHome(); }).observe($('#msg-list'), { childList: true });
    }
    const li = document.createElement('li');
    li.className = 'msg-cols';
    li.setAttribute('role', 'presentation');
    li.appendChild(headerNode);
    after.after(li);
  }

  /** Puts the heading in front of the section's rows and closes the section
   *  behind them, once they are in the list. */
  function frame(ul) {
    const rows = [...ul.querySelectorAll(':scope > .msg-row.returned')];
    if (!rows.length) return;
    rows[0].before(headRow(rows.length));
    const last = rows[rows.length - 1];
    if ($('#msg-list-pane').dataset.layout === 'table') { placeColumns(last); return; }
    if (!last.nextElementSibling) return;
    const end = document.createElement('li');
    end.className = 'msg-returned-end';
    end.setAttribute('role', 'presentation');
    last.after(end);
  }
  function unframe(ul) {
    columnsHome();
    for (const li of ul.querySelectorAll(':scope > :is(.msg-returned-head, .msg-returned-end, .msg-cols)')) li.remove();
  }

  return { isPinned, pinned, rest, markHtml, sig, bindRow, tickOff, menuItems, paintNote, columnsHome, frame, unframe };
})();
window.Returned = Returned;
