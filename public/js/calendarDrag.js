// Hmelj — dragging an event to another day or time, with a mouse.
//
// Works on what the views draw (calendar.js): in the month grid and the all-day
// band an event changes its day, in the time grid its day and its time, by the
// quarter hour. This file knows positions only. What a drop means — which
// occurrences, who is told, how it is undone — is the caller's.
//
// Mouse only: on a touch screen the same gesture scrolls and turns the page.
const CalendarDrag = (() => {
  const THRESHOLD = 5;   // px before a press becomes a drag
  const STEP = 15;       // minutes

  /** `ev` moved on the wall clock: 9:00 stays 9:00 across a clock change. The
   *  times are those the view draws (`vs`); an all-day event counts UTC days. */
  function moved(ev, { days = 0, minutes = 0 }) {
    if (ev.allDay) return { start: ev.start + days * 86400000, end: ev.end + days * 86400000 };
    const d = new Date(ev.vs);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, d.getHours(), d.getMinutes() + minutes, d.getSeconds()).getTime();
    return { start, end: start + (ev.end - ev.start) };
  }

  const dayNumber = (key) => Math.round(Date.parse(`${key}T00:00:00Z`) / 86400000);

  /**
   * Wires it up, once, for everything `host` will ever contain.
   *
   * `canMove(id)` says whether an event may be dragged; `label(id, change)` is
   * what the moving copy shows for a time; `drop(id, change)` gets
   * `{ days, minutes }`, never both zero.
   */
  function bind(host, { canMove, label, drop }) {
    let drag = null;
    let justDragged = false;

    const cellAt = (x, y, sel) => document.elementsFromPoint(x, y).map((e) => e.closest(sel)).find((c) => c && host.contains(c)) || null;

    function start(e) {
      const { source, cell } = drag;
      const box = source.getBoundingClientRect();
      drag.on = true;
      drag.grab = { x: e.clientX - box.left, y: e.clientY - box.top };
      const ghost = source.cloneNode(true);
      ghost.removeAttribute('data-event');
      ghost.classList.add('cal-ghost');
      drag.ghost = ghost;
      if (drag.timed) {
        drag.scroll = host.querySelector('.cal-time-scroll');
        drag.height = cell.getBoundingClientRect().height;
        cell.appendChild(ghost);
      } else {
        Object.assign(ghost.style, { width: `${box.width}px`, position: 'fixed' });
        document.body.appendChild(ghost);
      }
      source.classList.add('cal-dragged');
      document.body.classList.add('cal-dragging');
    }

    function move(e) {
      if (!drag) return;
      if (!drag.on) {
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < THRESHOLD) return;
        start(e);
      }
      e.preventDefault();
      if (drag.timed) {
        const box = drag.scroll.getBoundingClientRect();
        if (e.clientY < box.top + 24) drag.scroll.scrollTop -= 12;
        else if (e.clientY > box.bottom - 24) drag.scroll.scrollTop += 12;
      }
      const over = cellAt(e.clientX, e.clientY, drag.cells);
      if (over && over !== drag.over) {
        drag.over?.classList.remove('cal-drop');
        over.classList.add('cal-drop');
        drag.over = over;
      }
      const days = drag.over ? dayNumber(drag.over.dataset.day) - dayNumber(drag.cell.dataset.day) : 0;
      let minutes = 0;
      if (drag.timed) {
        const travelled = (e.clientY - drag.y) + (drag.scroll.scrollTop - drag.scrolled);
        minutes = Math.round((travelled / drag.height) * 1440 / STEP) * STEP;
        // Stays within the day it is dropped on.
        const top = (drag.source.offsetTop / drag.height) * 1440;
        minutes = Math.max(-Math.floor(top / STEP) * STEP, Math.min(1440 - STEP - Math.floor(top / STEP) * STEP, minutes));
        if (drag.over && drag.ghost.parentElement !== drag.over) drag.over.appendChild(drag.ghost);
        drag.ghost.style.top = `${((top + minutes) / 1440) * 100}%`;
        const time = drag.ghost.querySelector('.cal-block-time');
        if (time) time.textContent = label(drag.id, { days, minutes });
      } else {
        drag.ghost.style.left = `${e.clientX - drag.grab.x}px`;
        drag.ghost.style.top = `${e.clientY - drag.grab.y}px`;
      }
      drag.change = { days, minutes };
    }

    function end() {
      const was = drag;
      drag = null;
      document.removeEventListener('pointermove', move);
      if (!was?.on) return null;
      was.ghost.remove();
      was.over?.classList.remove('cal-drop');
      was.source.classList.remove('cal-dragged');
      document.body.classList.remove('cal-dragging');
      // The click that follows the release belongs to the drag.
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 0);
      return was;
    }

    host.addEventListener('pointerdown', (e) => {
      const source = e.target.closest('[data-event]');
      if (e.pointerType !== 'mouse' || e.button !== 0 || !source || !canMove(source.dataset.event)) return;
      const timed = source.classList.contains('cal-block');
      const cells = timed ? '.cal-daycol' : '.cal-cell, .cal-allday-cell';
      const cell = source.closest(cells);
      if (!cell?.dataset.day) return;
      drag = { source, id: source.dataset.event, timed, cells, cell, x: e.clientX, y: e.clientY, scrolled: host.querySelector('.cal-time-scroll')?.scrollTop || 0 };
      document.addEventListener('pointermove', move);
    });
    document.addEventListener('pointerup', () => {
      const was = end();
      if (was?.change && (was.change.days || was.change.minutes)) drop(was.id, was.change);
    });
    document.addEventListener('pointercancel', end);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && drag?.on) { e.preventDefault(); e.stopPropagation(); end(); }
    }, true);
    host.addEventListener('click', (e) => { if (justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);
    host.addEventListener('dragstart', (e) => e.preventDefault());
    return { active: () => !!drag?.on };
  }

  return { bind, moved };
})();
