// Hmelj — the calendar views.
//
// Four of them, and the reason there are four rather than three is the phone.
// A seven-column time grid at 380px gives each day about 45 pixels, which is
// not enough for a title, so a week view built only for a desktop is a week
// view nobody uses on a phone. Agenda is the honest answer there, and is what
// opens by default on a narrow screen.
//
// ── Where the times come from ────────────────────────────────────────────────
// Nowhere in this file. The server has already resolved every occurrence to an
// instant and told us which DAY it belongs to (see server/calendarEvents.js):
// an all-day event is grouped in UTC and a timed one in the viewer's zone, and
// a browser that applied one rule to both would put every late-evening event on
// the wrong day for half the world. So `ev.day` is used as given and never
// recomputed here, and `ev.allDay` decides whether a time is shown at all.
//
// ── Why this is not a modal ──────────────────────────────────────────────────
// It replaces the message list and reading pane rather than covering them. A
// month grid wants the whole content area, and none of the list's chrome — sort
// columns, pager, select toolbar — means anything over it. The sidebar stays,
// so switching accounts and toggling calendars work as they do everywhere else.
const Calendar = (() => {
  const VIEWS = ['month', 'week', 'day', 'agenda'];
  const VIEW_KEY = 'hmelj-calendar-view';

  /** Below this, a seven-column time grid stops being usable — see the header. */
  const NARROW = 600;
  const isNarrow = () => window.innerWidth < NARROW;

  let view = 'month';
  let anchor = new Date();        // any instant inside the period being shown
  let events = [];                 // the last fetched window
  let calendars = [];              // every calendar, for the sidebar and colours
  let timezone = 'UTC';
  let windowInfo = null;           // the rolling window Graph/EWS are known over
  let loadSeq = 0;
  let opened = false;
  let dragging = null;             // calendarDrag.js's handle, once wired up

  const el = (id) => document.getElementById(id);
  const body = () => el('cal-body');

  /* ---------- the zone everything is drawn in ----------
   *
   * Settings › Calendars › Time zone, which need not be this device's. All the
   * drawing below works with the browser's own Date, so an instant is turned
   * once into the local moment that READS the same as the clock over there
   * (`vs`/`ve` on an event, for "view start/end") and a form's time is turned
   * back. Both do nothing when the two zones agree, which is nearly always. */
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const otherZone = () => { const z = API.calendarZone(); return z && z !== deviceZone ? z : null; };
  function toView(ms) {
    const z = otherZone();
    if (!z || !Number.isFinite(ms)) return ms;
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: z, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      }).formatToParts(ms).map((x) => [x.type, +x.value]));
      return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second).getTime();
    } catch { return ms; }
  }
  function fromView(local) {
    if (!otherZone() || !Number.isFinite(local)) return local;
    let ms = local;
    for (let i = 0; i < 2; i++) ms += local - toView(ms); // twice: the first guess can sit across a DST change
    return ms;
  }
  const nowHere = () => new Date(toView(Date.now()));

  /** What names this occurrence to the server: where the series puts it, which
   *  is not where it is once it has been moved by itself. */
  const occurrenceOf = (ev) => (ev.recurrenceId ? Number(ev.recurrenceId) : ev.start);

  /* ---------- periods ---------- */

  const startOfDay = (d) => { const t = new Date(d); t.setHours(0, 0, 0, 0); return t; };
  const addDays = (d, n) => { const t = new Date(d); t.setDate(t.getDate() + n); return t; };
  const addMonths = (d, n) => { const t = new Date(d); t.setDate(1); t.setMonth(t.getMonth() + n); return t; };

  /** How many day columns the week view draws — see the note in range(). */
  const weekDays = () => (isNarrow() ? 3 : 7);

  /** Settings → General → Week starts on. Monday unless the user says Sunday. */
  const sundayFirst = () => state.settings?.weekStart === 'sunday';

  /** A Monday-first list of seven (day names, BYDAY chips) in the order the
   *  user's week runs: Sunday moves to the front. */
  const weekOrdered = (days) => (sundayFirst() ? [days[6], ...days.slice(0, 6)] : days);

  /** The first day of the week containing `d` — a Monday, or a Sunday. */
  function startOfWeek(d) {
    const t = startOfDay(d);
    return addDays(t, -(sundayFirst() ? t.getDay() : (t.getDay() + 6) % 7));
  }

  /** The half-open range a view covers, plus the range to FETCH.
   *
   *  The fetch is deliberately wider than the view: paging to the next month
   *  should not wait on a request, and a month grid already shows the tail of
   *  the previous month and the head of the next. */
  function range() {
    switch (view) {
      case 'day': {
        const from = startOfDay(anchor);
        return { from, to: addDays(from, 1), fetchFrom: addDays(from, -7), fetchTo: addDays(from, 8) };
      }
      case 'week': {
        const n = weekDays();
        // On a phone the "week" is three days starting from the anchor, not
        // seven starting from Monday. Seven columns at 380px is 45px each,
        // which fits neither a title nor a legible time — and the obvious CSS
        // fix (scroll the grid sideways) desynchronises the day header from the
        // columns beneath it the moment either one is scrolled on its own.
        // Rendering fewer columns has neither problem.
        const from = n === 7 ? startOfWeek(anchor) : startOfDay(anchor);
        return { from, to: addDays(from, n), fetchFrom: addDays(from, -7), fetchTo: addDays(from, n + 7) };
      }
      case 'agenda': {
        const from = startOfDay(anchor);
        return { from, to: addDays(from, 30), fetchFrom: addDays(from, -1), fetchTo: addDays(from, 60) };
      }
      default: {
        const first = addMonths(anchor, 0);
        const gridFrom = startOfWeek(first);
        // As many weeks as the month touches, like the design: a sixth row that
        // only holds the next month costs every other cell a line of events.
        const last = addDays(addMonths(first, 1), -1);
        const gridTo = addDays(startOfWeek(last), 7);
        return { from: gridFrom, to: gridTo, fetchFrom: addDays(gridFrom, -7), fetchTo: addDays(gridTo, 7) };
      }
    }
  }

  /** Intl in the app's language, which need not be the browser's. */
  const intl = (d, opts) => new Intl.DateTimeFormat(I18n.lang(), opts).format(d);
  const capital = (t) => t.charAt(0).toUpperCase() + t.slice(1);

  function periodLabel() {
    // Beside the arrows on a phone a day or a span has no room for long names.
    const monthName = (d) => intl(d, { month: isNarrow() && ['day', 'week'].includes(view) ? 'short' : 'long' });
    switch (view) {
      case 'day': return `${anchor.getDate()}. ${monthName(anchor)} ${anchor.getFullYear()}`;
      case 'week': {
        const r = range();
        const a = r.from; const b = addDays(r.to, -1);
        return a.getMonth() === b.getMonth()
          ? `${a.getDate()}.–${b.getDate()}. ${monthName(a)} ${a.getFullYear()}`
          : `${a.getDate()}. ${monthName(a)} – ${b.getDate()}. ${monthName(b)} ${b.getFullYear()}`;
      }
      // The agenda starts with the anchor's month; the ones it runs on into get
      // a heading of their own (renderAgenda). A phone has no room for the year.
      case 'agenda': if (isNarrow()) return capital(monthName(anchor)); // falls through
      default: return `${capital(monthName(anchor))} ${anchor.getFullYear()}`;
    }
  }

  /* ---------- data ---------- */

  const dayKeyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  /** The same, in UTC — which is the clock an all-day event is stored in, and
   *  so the one it has to be grouped by. The server uses exactly this rule (see
   *  calendarEvents.js#occurrence), and the two must agree or an event lands in
   *  a grid cell its own `day` says it is not in. */
  const dayKeyUtc = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

  async function load({ quiet = false } = {}) {
    ViewUrl.sync();
    const seq = ++loadSeq;
    const r = range();
    if (!quiet && !events.length) body().innerHTML = `<div class="cal-loading">${esc(I18n.t('Loading…'))}</div>`;
    try {
      const [evRes, calRes] = await Promise.all([
        API.calendarEvents(r.fetchFrom.getTime(), r.fetchTo.getTime()),
        API.calendars(),
      ]);
      if (seq !== loadSeq) return; // a newer navigation owns the view
      events = (evRes.events || []).map((ev) => ({ ...ev, vs: ev.allDay ? ev.start : toView(ev.start), ve: ev.allDay ? ev.end : toView(ev.end) }));
      timezone = evRes.timezone || timezone;
      calendars = calRes.calendars || [];
      windowInfo = calRes.window || null;
      // So the message menu's "Add to calendar" appears as soon as there IS one
      // to add to, rather than at the next full reload.
      window.__hmeljSetWritableCalendars?.(writableCalendars().length);
    } catch (e) {
      if (seq !== loadSeq) return;
      body().innerHTML = `<div class="cal-loading" style="color:var(--danger)">${esc(e.message)}</div>`;
      return;
    }
    render();
    renderSidebar();
  }

  /** Events grouped by the day they belong to. `ev.day` comes from the server
   *  already resolved — see this file's header for why it is not recomputed. */
  function byDay(from, to) {
    const map = new Map();
    for (let d = new Date(from); d < to; d = addDays(d, 1)) map.set(dayKeyOf(d), []);
    const hidden = new Set(calendars.filter((c) => !c.visible).map((c) => c.id));
    for (const ev of events) {
      // Switched off in the sidebar since the last fetch.
      if (hidden.has(ev.calendarId)) continue;
      // A multi-day event belongs to every day it covers, not only the one it
      // starts on — otherwise a week-long holiday shows on Monday and vanishes.
      //
      // Walked in the event's OWN clock. An all-day event is stored as UTC
      // midnight to UTC midnight (see server/calendarEvents.js), so stepping it
      // through local days is off by the viewer's offset: in Ljubljana a
      // one-day event ending at 00:00Z ends at 02:00 local the NEXT day, and
      // the walk put it on both. A timed event is the opposite — it belongs to
      // the days the viewer's own clock says.
      const utc = !!ev.allDay;
      const keyOf = utc ? dayKeyUtc : dayKeyOf;
      const nextDay = utc
        ? (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))
        : (d) => addDays(startOfDay(d), 1);
      let d = new Date(ev.vs);
      // Half-open: an event ending at midnight is not on the next day.
      const end = new Date(Math.max(ev.ve - 1, ev.vs));
      for (let i = 0; i < 400 && d <= end; i++, d = nextDay(d)) {
        const key = i === 0 ? ev.day : keyOf(d);
        if (map.has(key)) map.get(key).push({ ...ev, continued: i > 0 });
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => (b.allDay ? 1 : 0) - (a.allDay ? 1 : 0) || a.vs - b.vs);
    }
    return map;
  }

  /**
   * What colour to draw an occurrence in: its OWN colour if it has one
   * (iCalendar's COLOR — see server/icalendar.js), otherwise its calendar's.
   *
   * The event wins on purpose. A calendar's colour says where something lives;
   * an event's says what it IS, which is the finer distinction and the one
   * somebody went to the trouble of setting — "paper", "plastic" and "the rest"
   * all sitting in one Bins calendar is exactly the case this exists for.
   */
  const colorOf = (ev) => ev.color || calendars.find((c) => c.id === ev.calendarId)?.color || 'var(--accent)';

  /** Text on a filled event: white or near-black, whichever contrasts more. The
   *  colour is the user's own, so neither can be assumed — white on a yellow
   *  calendar is unreadable. */
  function inkOn(color) {
    const hex = /^#([0-9a-f]{6})/i.exec(color)?.[1];
    if (!hex) return 'var(--on-accent)';
    const [r, g, b] = [0, 2, 4].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return 1.05 / (lum + 0.05) >= (lum + 0.05) / 0.055 ? '#fff' : '#111';
  }
  const colorVars = (ev) => { const c = colorOf(ev); return `--c:${c};--on-c:${inkOn(c)}`; };

  /* The colours the event form offers. Deliberately a small fixed set rather
   * than a free colour input: these are picked at a glance against a list of
   * other events, and a palette that is legible in both themes is worth more
   * than being able to choose any of sixteen million. "" is the first swatch —
   * follow the calendar, which is what most events should do. */
  const EVENT_COLORS = ['', '#0b57d0', '#0f9d58', '#e37400', '#a142f4', '#d93025', '#00897b', '#f6bf26',
    '#795548', '#9e9e9e', '#5f6368'];

  function timeLabel(ms) {
    const d = new Date(ms);
    const h = d.getHours(), mi = d.getMinutes();
    if (state.settings?.timeFormat === '12') {
      const ampm = h < 12 ? 'am' : 'pm';
      return `${((h + 11) % 12) + 1}${mi ? ':' + String(mi).padStart(2, '0') : ''}${ampm}`;
    }
    return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  }

  /* ---------- views ---------- */

  function render() {
    if (dragging?.active()) return; // a sync must not pull the event out of the hand
    el('cal-period').textContent = periodLabel();
    // The design's quiet "Heute, Mittwoch 23." — here it is also the way back.
    const now = nowHere();
    el('cal-today').title = I18n.t('Today');
    el('cal-today').textContent = isNarrow() ? I18n.t('Today')
      : `${I18n.t('Today')}, ${intl(now, { weekday: 'long' })} ${now.getDate()}.`;
    for (const b of el('cal-views').querySelectorAll('button')) {
      b.classList.toggle('active', b.dataset.view === view);
    }
    const r = range();
    if (view === 'month') renderMonth(r);
    else if (view === 'week') renderWeek(r);
    else if (view === 'day') renderWeek(r);
    else renderAgenda(r);
    if (!calendars.some((c) => c.enabled)) renderEmptyState();
  }

  function renderEmptyState() {
    body().innerHTML = `<div class="cal-empty">
      <div class="cal-empty-glyph">${iconHtml('calendar')}</div>
      <h2>${esc(I18n.t('No calendars yet'))}</h2>
      <p>${esc(I18n.t('Add a CalDAV server, or turn calendar sync on for a mail account you already have.'))}</p>
      <p><button class="send-btn" id="cal-add">${esc(I18n.t('Set up a calendar'))}</button></p>
    </div>`;
    el('cal-add')?.addEventListener('click', () => Settings.open('calendars'));
  }

  function renderMonth(r) {
    const groups = byDay(r.from, r.to);
    const today = dayKeyOf(nowHere());
    const month = anchor.getMonth();
    const dow = weekOrdered(I18n.t('Mon Tue Wed Thu Fri Sat Sun').split(' '));
    // On a phone the grid shows dots rather than titles: six rows of seven
    // cells leaves about 45px of width, and a truncated title in that space is
    // noise. Tapping a day opens it.
    const compact = isNarrow();
    const weeks = Math.round((r.to - r.from) / (7 * 86400000));
    const fit = compact ? 0 : chipsPerCell(weeks);
    let html = `<div class="cal-month${compact ? ' compact' : ''}" style="--weeks:${weeks}">
      <div class="cal-dow">${dow.map((d) => `<span>${esc(d)}</span>`).join('')}</div>
      <div class="cal-grid">`;
    for (let d = new Date(r.from); d < r.to; d = addDays(d, 1)) {
      const key = dayKeyOf(d);
      const list = groups.get(key) || [];
      const classes = ['cal-cell'];
      if (d.getMonth() !== month) classes.push('other-month');
      if (key === today) classes.push('today');
      html += `<div class="${classes.join(' ')}" data-day="${key}">
        <div class="cal-cell-num">${d.getDate()}</div>`;
      if (compact) {
        html += `<div class="cal-dots">${list.slice(0, 4).map((ev) =>
          `<span class="cal-dot" style="--c:${escAttr(colorOf(ev))}"></span>`).join('')}</div>`;
      } else {
        const n = list.length > fit ? Math.max(0, fit - 1) : fit;
        html += list.slice(0, n).map((ev) => chip(ev)).join('');
        if (list.length > n) html += `<button type="button" class="cal-more" data-day="${key}">+${list.length - n} ${esc(I18n.t('more'))}</button>`;
      }
      html += '</div>';
    }
    body().innerHTML = html + '</div></div>';
    bindCells();
  }

  /** How many event lines a month cell has room for at its current height: the
   *  grid shares the pane's height out, and a chip cut in half reads as a bug.
   *  At least two, which the cell's minimum height always holds. */
  function chipsPerCell(weeks) {
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
    const cell = (body().clientHeight - 48 - 6 * weeks) / weeks;
    return Math.max(2, Math.floor((cell - 16 - 26) / (6 + 18.2 * scale + 4)));
  }

  function chip(ev) {
    const time = ev.allDay || ev.continued ? '' : `<span class="cal-chip-time">${esc(timeLabel(ev.vs))}</span>`;
    return `<button type="button" class="cal-chip${ev.allDay ? ' all-day' : ''}" data-event="${escAttr(ev.id)}"
      style="${escAttr(colorVars(ev))}" title="${escAttr(ev.summary || I18n.t('(no title)'))}">
      ${time}<span class="cal-chip-title" data-no-i18n>${esc(ev.summary || I18n.t('(no title)'))}</span></button>`;
  }

  /** Week and Day share one time grid — Day is a week of one column, which is
   *  also what makes the week view usable on a phone: it shows three days and
   *  scrolls, rather than seven columns of nothing. */
  function renderWeek(r) {
    const days = [];
    for (let d = new Date(r.from); d < r.to; d = addDays(d, 1)) days.push(new Date(d));
    const groups = byDay(r.from, r.to);
    const today = dayKeyOf(nowHere());
    const m = I18n.months ? I18n.months() : null;
    const dowNames = I18n.t('Mon Tue Wed Thu Fri Sat Sun').split(' ');

    const head = days.map((d) => {
      const key = dayKeyOf(d);
      return `<button type="button" class="cal-daycol-head${key === today ? ' today' : ''}" data-day="${key}">
        <span class="cal-daycol-dow">${esc(dowNames[(d.getDay() + 6) % 7])}</span>
        <span class="cal-daycol-num">${d.getDate()}</span>
      </button>`;
    }).join('');

    // All-day events get their own band above the grid: they have no position
    // on a 24-hour axis, and stretching them across it makes every timed event
    // beneath them unreadable.
    const allDayBand = days.map((d) => {
      const list = (groups.get(dayKeyOf(d)) || []).filter((ev) => ev.allDay);
      return `<div class="cal-allday-cell" data-day="${dayKeyOf(d)}">${list.map((ev) => chip(ev)).join('')}</div>`;
    }).join('');
    const hasAllDay = days.some((d) => (groups.get(dayKeyOf(d)) || []).some((ev) => ev.allDay));

    const hours = Array.from({ length: 24 }, (_, h) =>
      `<div class="cal-hour"><span>${state.settings?.timeFormat === '12'
        ? `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}` : String(h).padStart(2, '0')}</span></div>`).join('');

    const cols = days.map((d) => {
      const dayStart = startOfDay(d).getTime(), dayEnd = addDays(startOfDay(d), 1).getTime();
      // By the clock, not by the hours gone since midnight: on the day the
      // clocks change those differ, and everything after 3:00 sat an hour off.
      const hour = (ms) => { const t = new Date(ms); return t.getHours() + t.getMinutes() / 60; };
      const list = (groups.get(dayKeyOf(d)) || []).filter((ev) => !ev.allDay);
      const blocks = layout(list).map(({ ev, col, cols: n }) => {
        const top = ev.vs <= dayStart ? 0 : hour(ev.vs);
        const bottom = ev.ve >= dayEnd ? 24 : hour(ev.ve);
        // A zero-length event still has to be clickable, and one that runs past
        // midnight is clipped to this day rather than overflowing the column.
        const height = Math.max(0.45, bottom - top);
        const title = ev.summary || I18n.t('(no title)');
        // Under three quarters of an hour there is one line's height: the time
        // and the title share it, or only the time would be left to read.
        return `<button type="button" class="cal-block${height < 0.75 ? ' short' : ''}" data-event="${escAttr(ev.id)}" title="${escAttr(title)}"
          style="--c:${escAttr(colorOf(ev))};top:${(top / 24) * 100}%;height:${(height / 24) * 100}%;
                 left:${(col / n) * 100}%;width:${(1 / n) * 100}%">
          <span class="cal-block-time">${esc(timeLabel(ev.vs))}</span>
          <span class="cal-block-title" data-no-i18n>${esc(title)}</span>
        </button>`;
      }).join('');
      return `<div class="cal-daycol" data-day="${dayKeyOf(d)}">${blocks}</div>`;
    }).join('');

    const scrolled = body().querySelector('.cal-time-scroll')?.scrollTop;
    body().innerHTML = `<div class="cal-time${view === 'day' ? ' one-day' : ''}" style="--days:${days.length}">
      <div class="cal-time-head"><div class="cal-gutter-head"></div><div class="cal-heads">${head}</div></div>
      ${hasAllDay ? `<div class="cal-allday"><div class="cal-gutter-head">${esc(I18n.t('All day'))}</div>
        <div class="cal-allday-cells">${allDayBand}</div></div>` : ''}
      <div class="cal-time-scroll">
        <div class="cal-gutter">${hours}</div>
        <div class="cal-cols">${cols}${nowLine(days)}</div>
      </div>
    </div>`;
    bindCells();
    // Open on the working day, not on midnight — three hours of empty night at
    // the top is what every calendar scrolls past on load. Drawn again (a sync,
    // an event saved), it stays where it was.
    const scroll = body().querySelector('.cal-time-scroll');
    if (scroll) scroll.scrollTop = scrolled ?? (7 / 24) * scroll.scrollHeight;
  }

  /** A red line at the current time, when today is on screen. */
  function nowLine(days) {
    const now = nowHere();
    const key = dayKeyOf(now);
    if (!days.some((d) => dayKeyOf(d) === key)) return '';
    const frac = (now.getHours() * 60 + now.getMinutes()) / 1440;
    return `<div class="cal-now" style="top:${frac * 100}%"></div>`;
  }

  /**
   * Side-by-side placement for events that overlap in time.
   *
   * Greedy by design: events are taken in start order and each one goes in the
   * leftmost column whose last event has already ended. Two meetings at the
   * same time end up half-width each rather than stacked on top of one another,
   * which is the only thing that makes a busy day readable at all.
   */
  function layout(list) {
    const placed = [];
    // Everything in one overlap group — events joined by an unbroken chain of
    // overlaps — shares its widest column count, so two events that overlap are
    // as wide as each other and one that overlaps nothing has the whole day.
    let group = [], cols = [];   // cols: per column, the end of its last event
    const close = () => { for (const p of group) p.cols = cols.length; group = []; cols = []; };
    for (const ev of [...list].sort((a, b) => a.vs - b.vs || b.ve - a.ve)) {
      if (cols.every((end) => end <= ev.vs)) close();
      let col = cols.findIndex((end) => end <= ev.vs);
      if (col === -1) { col = cols.length; cols.push(0); }
      cols[col] = Math.max(ev.ve, ev.vs + 27 * 60000); // as tall as a short event is drawn, see `height`
      const p = { ev, col };
      group.push(p);
      placed.push(p);
    }
    close();
    return placed;
  }

  function renderAgenda(r) {
    const groups = byDay(r.from, r.to);
    const today = dayKeyOf(nowHere());
    const dow = I18n.t('Mon Tue Wed Thu Fri Sat Sun').split(' ');
    const rows = [];
    let month = r.from.getMonth(); // the first month is the title itself
    for (const [key, list] of groups) {
      if (!list.length) continue;
      const d = new Date(key + 'T12:00:00');
      if (d.getMonth() !== month) {
        month = d.getMonth();
        rows.push(`<h3 class="cal-agenda-month">${esc(capital(intl(d, { month: 'long' })))}</h3>`);
      }
      rows.push(`<div class="cal-agenda-day${key === today ? ' today' : ''}">
        <button type="button" class="cal-agenda-date" data-day="${key}" aria-label="${escAttr(intl(d, { weekday: 'long', day: 'numeric', month: 'long' }))}">
          <span class="cal-agenda-num">${d.getDate()}</span>
          <span class="cal-agenda-dow">${esc(dow[(d.getDay() + 6) % 7])}</span></button>
        <div class="cal-agenda-events">${list.map((ev) => `
          <button type="button" class="cal-agenda-row" data-event="${escAttr(ev.id)}" style="${escAttr(colorVars(ev))}">
            <span class="cal-dot" aria-hidden="true"></span>
            <span class="cal-agenda-text" data-no-i18n><span class="cal-agenda-title">${esc(ev.summary || I18n.t('(no title)'))}</span>
            ${ev.location ? `<span class="cal-agenda-loc">${esc(ev.location)}</span>` : ''}</span>
            ${ev.allDay || ev.continued ? '' : `<span class="cal-agenda-time">${esc(timeLabel(ev.vs))}</span>`}
          </button>`).join('')}</div>
      </div>`);
    }
    body().innerHTML = rows.length
      ? `<div class="cal-agenda">${rows.join('')}</div>`
      : `<div class="cal-loading">${esc(I18n.t('Nothing in the next 30 days.'))}</div>`;
    bindCells();
  }

  function bindCells() {
    for (const b of body().querySelectorAll('[data-event]')) {
      b.addEventListener('click', (e) => { e.stopPropagation(); openEvent(b.dataset.event); });
    }
    for (const b of body().querySelectorAll('.cal-more, .cal-daycol-head, .cal-agenda-date')) {
      b.addEventListener('click', () => { anchor = new Date(b.dataset.day + 'T12:00:00'); setView('day'); });
    }
    // On a phone the month grid shows dots, so the cell itself is the way in.
    if (isNarrow() && view === 'month') {
      for (const c of body().querySelectorAll('.cal-cell')) {
        c.addEventListener('click', () => { anchor = new Date(c.dataset.day + 'T12:00:00'); setView('day'); });
      }
      return;
    }
    // Everywhere else an empty spot is a new event, there and then.
    for (const c of body().querySelectorAll('.cal-cell, .cal-daycol, .cal-allday-cell')) {
      c.addEventListener('click', (e) => { if (!e.target.closest('button')) newEventAt(c, e); });
    }
  }

  /** The form, for the empty spot that was clicked: the half hour in the time
   *  grid, the day in the month grid, a whole day in the all-day band. */
  function newEventAt(cell, e) {
    const [y, m, d] = cell.dataset.day.split('-').map(Number);
    if (cell.classList.contains('cal-allday-cell')) {
      const start = Date.UTC(y, m - 1, d);
      return editEvent(null, { start, end: start + 86400000, allDay: true });
    }
    let start;
    if (cell.classList.contains('cal-daycol')) {
      const box = cell.getBoundingClientRect();
      start = new Date(y, m - 1, d, 0, Math.min(47, Math.floor(((e.clientY - box.top) / box.height) * 48)) * 30);
    } else {
      // Today's next half hour, 09:00 on any other day, like the + button.
      const now = nowHere();
      start = cell.dataset.day === dayKeyOf(now) ? new Date(Math.ceil(now / 1800000) * 1800000) : new Date(y, m - 1, d, 9);
    }
    const from = fromView(start.getTime());
    return editEvent(null, { start: from, end: from + 3600000 });
  }

  /* ---------- dragging (calendarDrag.js) ---------- */

  const isEditable = (ev) => { const cal = calendars.find((c) => c.id === ev?.calendarId); return !!cal && !cal.readOnly && cal.writable !== false; };

  /** What a drop writes: the new times, on the clock the view is drawn in. */
  function timesAfter(ev, change) {
    const to = CalendarDrag.moved(ev, change);
    if (ev.allDay) return to;
    const start = fromView(to.start);
    return { start, end: start + (ev.end - ev.start) };
  }

  async function dropEvent(id, change) {
    const ev = events.find((e) => e.id === id);
    if (!ev) return;
    const before = { start: ev.start, end: ev.end };
    const times = timesAfter(ev, change);
    const occurrence = occurrenceOf(ev);
    let scope = 'all';
    if (ev.recurring) {
      // One that was moved by itself before is on its own already.
      scope = occurrence !== ev.start ? 'one' : await askScope(I18n.t('This event repeats. Which occurrences should change?'));
      if (!scope) return;
    }
    // Everybody invited gets a mail about it, and a slip of the mouse is quick.
    const mine = !ev.organizer || isOwnAddress(ev.organizer.address);
    if (mine && ev.attendees?.some((a) => !isOwnAddress(a.address))
      && !await Dialog.confirm(I18n.t('Everyone invited is told the new time by email.'), { title: I18n.t('Move the event?'), okLabel: I18n.t('Move') })) return;

    const write = (e, to, which, at) => API.updateCalendarEvent(e.calendarId, e.uid,
      { ...to, allDay: !!ev.allDay, zone: API.calendarZone() }, { scope: which, occurrenceStart: at });
    // Shown at its new place at once; what the server makes of it follows.
    Object.assign(ev, times, ev.allDay ? { vs: times.start, ve: times.end } : { vs: toView(times.start), ve: toView(times.end) });
    ev.day = (ev.allDay ? dayKeyUtc : dayKeyOf)(new Date(ev.vs));
    render();
    try {
      const saved = await write(ev, times, scope, occurrence);
      await load({ quiet: true });
      // Back the same way. After "this and following" it is a series of its own
      // by now, and goes back as a whole.
      const now = events.find((e) => e.calendarId === ev.calendarId && e.start === times.start && e.summary === ev.summary
        && ([saved.uid, ev.uid].includes(e.uid) || (e.recurring && !e.rrule)));
      toast(I18n.t('Event moved'), 7000, now && (async () => {
        try { await write(now, before, scope === 'one' ? 'one' : 'all', occurrenceOf(now)); }
        catch (e) { toast(e.message, 8000); }
        load({ quiet: true });
      }), I18n.t('Undo'));
    } catch (e) {
      toast(e.message, 8000);
      load({ quiet: true });
    }
  }

  /* ---------- one event ---------- */

  /**
   * Linkifies plain text without letting any of it become markup.
   *
   * Escape FIRST, then match — matching first and escaping the pieces is how a
   * summary containing `<img onerror=…>` ends up in the DOM. `&amp;` is put
   * back inside the href because the escaping above rewrote the query string's
   * separators, and a Teams URL is mostly query string.
   */
  function linkify(text) {
    return esc(String(text || ''))
      // Web links first. esc() turned every & into &amp; and every < into
      // &lt;, so the match carries entity text: decode the ampersands to
      // rebuild the real URL — a Teams link is mostly query string — and strip
      // what the sentence around it contributed, a full stop, a closing
      // bracket, or the > of a <https://…> pair the escaping pulled in.
      .replace(/(https?:\/\/[^\s<>"']+)/g, (m) => {
        const raw = m.replace(/&amp;/g, '&').replace(/&gt;$/, '');
        const url = raw.replace(/[.,;:!?)\]>]+$/, '');
        return `<a href="${escAttr(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>${esc(raw.slice(url.length))}`;
      })
      // Then addresses. A meeting request's body is mostly an attendee list,
      // and an address you cannot click or copy out of it is the reason
      // somebody goes and opens Outlook instead.
      .replace(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
        (m, addr) => `<a href="mailto:${escAttr(addr)}">${esc(addr)}</a>`)
      .replace(/\n/g, '<br>');
  }

  /** "25.12.2026 14:00 – 15:00", with the end's date only when it is another day. */
  function whenText(ev) {
    if (ev.allDay) {
      // The stored end is the day AFTER the last one.
      const last = Math.max(ev.start, ev.end - 86400000);
      return `${I18n.t('All day')} · ${fmtDay(ev.start)}${last > ev.start ? ` – ${fmtDay(last)}` : ''}`;
    }
    const from = fmtDate(ev.vs, { long: true });
    if (ev.ve <= ev.vs) return from;
    const sameDay = dayKeyOf(new Date(ev.vs)) === dayKeyOf(new Date(ev.ve));
    return `${from} – ${sameDay ? fmtTime(ev.ve) : fmtDate(ev.ve, { long: true })}`;
  }

  async function openEvent(id) {
    const ev = events.find((e) => e.id === id);
    if (!ev) return;
    const cal = calendars.find((c) => c.id === ev.calendarId);

    // Microsoft and Exchange list events without their bodies, so the notes and
    // the join link are asked for here, once, for the event being opened. The
    // dialog is not held up by a failure — it opens with what the last sync
    // knew, which is what it would have shown anyway.
    if (ev.partialDescription && !ev.__full) {
      try {
        const full = await API.calendarEvent(ev.calendarId, ev.uid, occurrenceOf(ev));
        Object.assign(ev, full, { __full: true });
      } catch { ev.__full = true; }
    }
    const when = whenText(ev);
    const row = (label, value) => (value
      ? `<div class="cal-detail-row"><span>${esc(label)}</span><div>${value}</div></div>` : '');
    const who = (p) => esc(p.name ? `${p.name} <${p.address}>` : p.address);
    const guest = (p) => who(p) + (INVITE_ANSWER[p.status] ? ` <span class="set-hint" style="margin:0">· ${esc(I18n.t(INVITE_ANSWER[p.status]))}</span>` : '');

    const bodyHtml = `
      <div class="cal-detail">
        ${row(I18n.t('When'), esc(when))}
        ${ev.recurring ? row(I18n.t('Repeats'), esc(I18n.t('Part of a series'))) : ''}
        ${row(I18n.t('Calendar'), `<span class="cal-swatch" style="--c:${escAttr(cal?.color || '')}"></span>${esc(cal?.displayName || '')}`)}
        ${row(I18n.t('Where'), esc(ev.location))}
        ${row(I18n.t('Organizer'), ev.organizer ? who(ev.organizer) : '')}
        ${ev.attendees?.length ? row(I18n.t('Attendees'), ev.attendees.map(guest).join('<br>')) : ''}
        ${ev.joinUrl ? row(I18n.t('Join'),
          `<a class="cal-join" href="${escAttr(ev.joinUrl)}" target="_blank" rel="noopener noreferrer">${esc(I18n.t('Join the call'))}</a>`) : ''}
        ${ev.url && ev.url !== ev.joinUrl && /^https?:/i.test(ev.url)
          ? row(I18n.t('Link'), `<a href="${escAttr(ev.url)}" target="_blank" rel="noopener noreferrer">${esc(ev.url)}</a>`) : ''}
        ${ev.description ? row(I18n.t('Notes'), `<div class="cal-notes">${linkify(ev.description)}</div>`) : ''}
        ${// A zone is named only when it is NOT the viewer's own. Saying "in
          // Europe/Ljubljana" to somebody in Ljubljana is noise; saying it to
          // somebody in London is the whole point.
          ev.zone && ev.zone !== timezone && ev.zone !== 'UTC'
            ? row(I18n.t('Time zone'), esc(ev.zone)) : ''}
        ${ev.floating ? `<p class="set-hint">${esc(I18n.t('This event was written without a time zone, so it is shown in yours.'))}</p>` : ''}
      </div>`;

    // Edit and Delete are offered only where they would actually work. A
    // read-only calendar — a colleague's shared one, or a provider Hmelj cannot
    // write to — gets the details and nothing that would be refused.
    const editable = isEditable(ev);
    Dialog.choose('', {
      title: ev.summary || I18n.t('(no title)'),
      bodyHtml,
      // A meeting request's notes have no natural length — dial-in numbers, a
      // conference ID, a legal footer — and reading that through a 440px
      // column is most of a screen of scrolling. The choice is remembered.
      expandable: true,
      cancelLabel: 'Close',
      buttons: editable
        ? [{ label: I18n.t('Delete'), value: 'delete', danger: true }, { label: I18n.t('Edit'), value: 'edit', primary: true }]
        : [],
    }).then((answer) => {
      if (answer === 'edit') editEvent(ev);
      else if (answer === 'delete') removeEvent(ev);
    });
  }

  /* ---------- creating and editing ---------- */

  // Settings has its own `field`/`sel` helpers, but they are private to that
  // module's IIFE. These are the same two shapes, kept here rather than by
  // exporting Settings' internals — the alternative is widening a module's
  // surface so a second one can borrow four lines of markup.
  const field = (label, inputHtml, hint = '') =>
    `<label class="set-field"><span class="set-label">${esc(label)}</span>${inputHtml}` +
    `${hint ? `<span class="set-hint">${esc(hint)}</span>` : ''}</label>`;
  const sel = (id, options, value) =>
    `<select id="${escAttr(id)}">${options.map(([v, label]) =>
      `<option value="${escAttr(v)}"${String(v) === String(value ?? '') ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>`;


  /** The calendars an event can actually be put in. A read-only one, or one
   *  from a provider Hmelj cannot write to, is left out of the picker rather
   *  than offered and then refused. */
  const writableCalendars = () => calendars.filter((c) => c.sourceEnabled && c.enabled && !c.readOnly && c.writable !== false);

  /** `<input type="datetime-local">` wants the LOCAL wall clock with no zone,
   *  which is exactly what the browser will hand back — so both directions go
   *  through the same pair rather than through toISOString(), which answers in
   *  UTC and is off by the offset. */
  function toLocalInput(ms, dateOnly = false) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    // An all-day instant IS UTC midnight (see fromLocalInput), so it has to be
    // read back in UTC. Reading it with the local getters showed the previous
    // day to everyone west of Greenwich — the same off-by-one, in the other
    // direction, that the UTC anchoring exists to prevent.
    if (dateOnly) return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  const fromLocalInput = (v, dateOnly = false) => {
    if (!v) return NaN;
    // An all-day date is anchored to UTC midnight, because that is how the
    // server stores and groups one — see server/calendarEvents.js. Reading it
    // as local midnight would move it a day for anyone east of Greenwich.
    //
    // Only the date PART is read, whatever shape arrives. The input's type is
    // switched when the all-day box is ticked, but a value written before the
    // switch can still be a date-time, and splitting one of those on '-' used
    // to yield NaN and the unhelpful "That is not a valid date".
    if (dateOnly) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
    }
    return new Date(v).getTime();
  };

  /* The named repeats. Anything not on this list is reached through CUSTOM
   * below, which builds the rule from a number and a unit — so "every fourth
   * day" needs no entry of its own, and neither does every other interval
   * somebody might want. */
  const CUSTOM = '__custom__';
  /** A repeat whose rule is not known here: Microsoft and Exchange only say
   *  that there is one. Left alone unless another is picked. */
  const KEEP = '__keep__';
  const REPEATS = [
    ['', 'Does not repeat'],
    ['FREQ=DAILY', 'Every day'],
    ['FREQ=WEEKLY', 'Every week'],
    ['FREQ=WEEKLY;INTERVAL=2', 'Every two weeks'],
    ['FREQ=MONTHLY', 'Every month'],
    // The one rule worth a name of its own, because it is the one people
    // reliably get wrong by hand: BYMONTHDAY=-1 lands on the 28th, 30th or
    // 31st as the month requires, where "every month on the 30th" silently
    // skips February. Microsoft has no absolute pattern for it either — see
    // server/recurrenceMap.js, which translates it to the relative one Outlook
    // itself uses.
    ['FREQ=MONTHLY;BYMONTHDAY=-1', 'The last day of the month'],
    ['FREQ=YEARLY', 'Every year'],
    [CUSTOM, 'Custom…'],
  ];

  /** The units a custom repeat can count in — FREQ plus what to call it. */
  const CUSTOM_UNITS = [['DAILY', 'days'], ['WEEKLY', 'weeks'], ['MONTHLY', 'months'], ['YEARLY', 'years']];

  /* iCalendar's two-letter days, Monday first here; drawn through weekOrdered()
   * so the chips follow the user's own week, like the month grid.
   * The label is one letter, because seven of them have to fit on a phone. */
  const WEEKDAYS = [['MO', 'Mon'], ['TU', 'Tue'], ['WE', 'Wed'], ['TH', 'Thu'], ['FR', 'Fri'], ['SA', 'Sat'], ['SU', 'Sun']];
  /** The BYDAY code for the weekday an instant falls on. */
  const dayCodeOf = (ms, allDay = false) => ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][allDay ? new Date(ms).getUTCDay() : new Date(toView(ms)).getDay()];

  /** A rule without its end, and the end by itself. */
  function splitEnd(rrule) {
    const parts = String(rrule || '').split(';').filter(Boolean);
    const value = (name) => parts.find((p) => p.toUpperCase().startsWith(`${name}=`))?.slice(name.length + 1) || '';
    return { base: parts.filter((p) => !/^(UNTIL|COUNT)=/i.test(p)).join(';'), until: value('UNTIL'), count: Number(value('COUNT')) || 0 };
  }

  /** The day an UNTIL names, as the date field wants it. */
  function untilDay(until) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(until);
    if (!m) return '';
    return m[7] ? dayKeyOf(new Date(toView(Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6])))) : `${m[1]}-${m[2]}-${m[3]}`;
  }

  /** And back: a date for an all-day series, else the last second of that day
   *  as an instant, which is what a timed one has to state (RFC 5545). */
  function untilValue(day, allDay) {
    if (allDay) return day.replace(/-/g, '');
    return `${new Date(fromView(new Date(`${day}T23:59:59`).getTime())).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  }

  /**
   * A custom rule split back into the two controls that make it, or null if it
   * is not one of those — which is what decides whether opening an existing
   * event shows "Custom…" filled in or falls back to "keep what is there".
   *
   * Deliberately strict: ONLY `FREQ=<unit>` with an optional INTERVAL. A rule
   * that also carries BYMONTHDAY, say, says more than these two controls can, and
   * showing it as "every N weeks" would quietly offer to throw the rest away on
   * the next save. Its end has fields of its own and is taken off before.
   */
  function customParts(rrule) {
    const m = /^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(?:;INTERVAL=(\d+))?(?:;BYDAY=((?:[A-Z]{2})(?:,[A-Z]{2})*))?$/
      .exec(String(rrule || '').trim().toUpperCase());
    if (!m) return null;
    const interval = Math.max(1, parseInt(m[2] || '1', 10));
    const byday = m[3] ? m[3].split(',').filter((d) => WEEKDAYS.some(([v]) => v === d)) : [];
    // BYDAY only means anything on a weekly rule here — the controls do not
    // offer it for the others, so a rule that carries one anyway says more than
    // this form can and belongs under "keep the existing rule".
    if (byday.length && m[1] !== 'WEEKLY') return null;
    if (byday.length) return { freq: m[1], interval, byday };
    // Anything the list already has a NAME for belongs under that name, not
    // under Custom — otherwise "Every week" opens as "Custom: every 1 weeks"
    // and "Every two weeks" stops being reachable by its own label. Checked
    // against REPEATS rather than against `interval === 1`, so adding a named
    // interval to that list needs nothing here.
    if (REPEATS.some(([v]) => v === `FREQ=${m[1]}${interval > 1 ? `;INTERVAL=${interval}` : ''}`)) return null;
    return { freq: m[1], interval, byday: [] };
  }
  const REMINDERS = [['', 'No reminder'], ['0', 'At the time of the event'], ['5', '5 minutes before'],
    ['10', '10 minutes before'], ['15', '15 minutes before'], ['30', '30 minutes before'],
    ['60', '1 hour before'], ['1440', '1 day before']];

  const opt = (list, value) => list.map(([v, label]) =>
    `<option value="${escAttr(v)}"${String(v) === String(value ?? '') ? ' selected' : ''}>${esc(I18n.t(label))}</option>`).join('');

  /**
   * The colour row of the event form — a strip of swatches backed by a hidden
   * input, rather than a <select> of colour names or a native colour well.
   *
   * Offered for every calendar. It was once hidden for the backends that could
   * not store the colour, which was most of them — the colour lived in the
   * iCalendar document and Microsoft, Exchange and (by measurement) Google all
   * dropped it. Hmelj keeps it itself now, so there is no such calendar left.
   */
  function colorPickerHtml(existing) {
    const current = existing?.color || '';
    const swatches = EVENT_COLORS.map((c) => `<button type="button" class="ce-swatch${c === current ? ' on' : ''}"
      data-color="${escAttr(c)}" style="--c:${escAttr(c || 'transparent')}"
      title="${escAttr(c ? c : I18n.t('Same as the calendar'))}"
      aria-label="${escAttr(c ? c : I18n.t('Same as the calendar'))}">${c ? '' : iconHtml('close')}</button>`).join('');
    // Wrapped, because the whole row is hidden and shown as the CALENDAR
    // dropdown moves (bindRepeatPicker) — Microsoft and Exchange calendars
    // cannot store a per-event colour, and offering the strip for one is how a
    // colour gets picked and silently dropped.
    return `<div id="ce-color-row">${field(I18n.t('Colour'),
      `<input type="hidden" id="ce-color" value="${escAttr(current)}"><div class="ce-colors">${swatches}</div>`,
      I18n.t('Kept by Hmelj and shown here only. Google, Outlook and Exchange colour events their own way, and do not store this one.'))}</div>`;
  }

  /**
   * The repeat rule the form is currently describing, or null for a one-off.
   *
   * `Custom…` is not itself a rule — it is the marker that says "read the two
   * controls next to me instead", which is why this cannot just be the select's
   * value the way it used to be.
   */
  function rruleFromForm() {
    const picked = document.getElementById('ce-rrule').value;
    if (picked === KEEP) return undefined;
    if (!picked) return null;
    const rule = picked === CUSTOM ? customFromForm() : picked;
    const ends = document.getElementById('ce-ends');
    const day = document.getElementById('ce-until').value;
    if (ends.value === 'count') return `${rule};COUNT=${countFromForm()}`;
    // An end nobody touched is given back as it was written.
    if (ends.value === 'until') return `${rule};UNTIL=${ends.dataset.until && ends.dataset.day === day ? ends.dataset.until : untilValue(day, document.getElementById('ce-allday').checked)}`;
    return rule;
  }

  const countFromForm = () => parseInt(document.getElementById('ce-count').value, 10);

  function customFromForm() {
    // One is a real answer: "every week, on Monday and Wednesday".
    const n = Math.max(1, Math.min(999, parseInt(document.getElementById('ce-interval').value, 10) || 1));
    const freq = document.getElementById('ce-unit').value;
    let rule = `FREQ=${freq}${n > 1 ? `;INTERVAL=${n}` : ''}`;
    if (freq === 'WEEKLY') {
      const days = [...document.querySelectorAll('.ce-day.on')].map((b) => b.dataset.day);
      // Only when it says something the start does not already: a weekly rule
      // lands on its own start's weekday anyway, so BYDAY=MO on an event that
      // starts on a Monday is noise — and noise Microsoft has to translate.
      // Several days, or a day other than the start's, is a real instruction.
      if (days.length && !(days.length === 1 && days[0] === dayCodeOf(currentFormStart(), document.getElementById('ce-allday').checked))) {
        rule += `;BYDAY=${days.join(',')}`;
      }
    }
    return rule;
  }

  /** A date and a time field (timeField.js), for `ce-start` / `ce-end`. The
   *  time half is hidden, not removed, for an all-day event: ticking the box
   *  off again brings back the time that was there. `ms` is a timed instant;
   *  `day` the 'YYYY-MM-DD' of an all-day one. */
  function dateTimeFields(id, ms, day, allDay) {
    const html = TimeField.dateTimeHtml(id, ms == null ? null : toView(ms), { timeAttrs: allDay ? 'hidden' : '' });
    return day ? html.replace(`id="${id}-date" value=""`, `id="${id}-date" value="${day}"`) : html;
  }

  /** What one of the two holds, as the ms fromLocalInput would give: UTC
   *  midnight for an all-day date, the local instant otherwise. */
  function formInstant(id, allDay) {
    if (allDay) return fromLocalInput(document.getElementById(`${id}-date`)?.value || '', true);
    const t = TimeField.readDateTime(id);
    return t == null ? NaN : fromView(t);
  }

  /** The start the form currently holds, for deciding whether a BYDAY adds
   *  anything — read live, because moving the event moves its weekday. */
  function currentFormStart() {
    const t = formInstant('ce-start', document.getElementById('ce-allday')?.checked);
    return Number.isFinite(t) ? t : Date.now();
  }

  /** Shows the interval controls only while Custom… is chosen, the weekday
   *  strip only while the unit is weeks, and the colour strip only while the
   *  chosen CALENDAR can actually store a colour. */
  function bindRepeatPicker() {
    const sel = document.getElementById('ce-rrule');
    const row = document.getElementById('ce-custom');
    const unit = document.getElementById('ce-unit');
    const days = document.getElementById('ce-days');
    if (sel && row) sel.addEventListener('change', () => { row.hidden = sel.value !== CUSTOM; });
    const ends = document.getElementById('ce-ends');
    const showEnd = () => {
      document.getElementById('ce-end-row').hidden = !sel.value || sel.value === KEEP;
      document.getElementById('ce-until').hidden = ends.value !== 'until';
      document.getElementById('ce-count-row').hidden = ends.value !== 'count';
    };
    for (const x of [sel, ends]) x.addEventListener('change', showEnd);
    showEnd();
    if (unit && days) unit.addEventListener('change', () => { days.hidden = unit.value !== 'WEEKLY'; });
    for (const b of document.querySelectorAll('.ce-day')) {
      b.addEventListener('click', () => { b.classList.toggle('on'); days.dataset.picked = '1'; });
    }
  }

  /**
   * What follows when the start is changed: the end, which keeps its distance —
   * an appointment put off to Friday does not end last Tuesday — and the
   * preselected weekday, as long as nobody has picked days of their own.
   */
  function bindStart(root, { ownDays }) {
    const allDay = () => root.querySelector('#ce-allday').checked;
    let start = formInstant('ce-start', allDay());
    for (const el of root.querySelectorAll('#ce-start-date, #ce-start-time')) {
      el.addEventListener('change', () => {
        const was = start;
        const now = formInstant('ce-start', allDay());
        if (!Number.isFinite(now)) return;
        start = now;
        const days = root.querySelector('#ce-days');
        if (!ownDays && !days.dataset.picked) {
          for (const b of days.querySelectorAll('.ce-day')) b.classList.toggle('on', b.dataset.day === dayCodeOf(now, allDay()));
        }
        const end = formInstant('ce-end', allDay());
        if (!Number.isFinite(was) || !Number.isFinite(end) || end < was) return;
        const to = now + (end - was);
        root.querySelector('#ce-end-date').value = toLocalInput(allDay() ? to : toView(to), allDay()).slice(0, 10);
        if (!allDay()) root.querySelector('#ce-end-time').value = TimeField.format(toLocalInput(toView(to)).slice(11));
      });
    }
    root.querySelector('#ce-allday').addEventListener('change', () => { start = formInstant('ce-start', allDay()); });
  }

  /** Click-to-pick for the swatch strip above. Bound after the dialog is drawn,
   *  since Dialog.form owns the markup until then. */
  function bindColorPicker() {
    const hidden = document.getElementById('ce-color');
    if (!hidden) return;
    for (const b of document.querySelectorAll('.ce-swatch')) {
      b.addEventListener('click', () => {
        hidden.value = b.dataset.color;
        for (const other of document.querySelectorAll('.ce-swatch')) other.classList.toggle('on', other === b);
      });
    }
  }

  /**
   * The event form. One dialog for creating and for editing — the fields are
   * the same and the difference is entirely in what happens on Save.
   */
  async function editEvent(existing = null, prefill = {}) {
    const writable = writableCalendars();
    if (!writable.length) {
      toast(I18n.t('No calendar you can add to. Add a Hmelj calendar in Settings › Calendars.'), 6000);
      return;
    }
    const allDay = existing?.allDay ?? !!prefill.allDay;
    const start = existing?.start ?? prefill.start ?? Math.ceil(Date.now() / 1800000) * 1800000;
    const end = existing?.end ?? prefill.end ?? start + 3600000;
    // A recurring event's rule lives on the master; the occurrence carries it
    // along so the picker can show what it actually is.
    const { base: rrule, until, count } = splitEnd(existing?.rrule);
    const unknownRule = !!existing?.recurring && !rrule;
    const untilDate = untilDay(until);
    const inFourWeeks = dayKeyOf(addDays(new Date(allDay ? start : toView(start)), 28));
    const custom = customParts(rrule);
    const known = REPEATS.some(([v]) => v === rrule);
    const reminder = existing?.alarms?.[0]?.minutesBefore;
    // A reminder another app set need not be one of ours, and a list without it
    // would show "No reminder" for an event that has one.
    const reminders = REMINDERS.some(([v]) => v === String(reminder ?? '')) ? REMINDERS
      : [...REMINDERS, [String(reminder), `${reminder} ${I18n.t('minutes before')}`]];

    const bodyHtml = `
      ${field(I18n.t('Title'), `<input id="ce-summary" value="${escAttr(existing?.summary ?? prefill.summary ?? '')}" placeholder="${escAttr(I18n.t('Title'))}">`)}
      <label class="mini-toggle" style="gap:6px;margin:2px 0 8px">
        <input type="checkbox" id="ce-allday" ${allDay ? 'checked' : ''}> <span>${esc(I18n.t('All day'))}</span>
      </label>
      ${field(I18n.t('Starts'), dateTimeFields('ce-start', allDay ? null : start, allDay ? toLocalInput(start, true) : null, allDay))}
      ${field(I18n.t('Ends'), dateTimeFields('ce-end', allDay ? null : end, allDay ? toLocalInput(end - 1, true) : null, allDay))}
      ${field(I18n.t('Calendar'), sel('ce-cal', writable.map((c) => [c.id, `${c.displayName} (${c.sourceLabel})`]),
        existing?.calendarId || writable[0].id))}
      ${field(I18n.t('Repeats'), `<select id="ce-rrule">${opt(REPEATS, custom ? CUSTOM : (known ? rrule : ''))}${
        !known && !custom && rrule ? `<option value="${escAttr(rrule)}" selected>${esc(I18n.t('Keep the existing repeat rule'))}</option>` : ''}${
        unknownRule ? `<option value="${KEEP}" selected>${esc(I18n.t('Keep the existing repeat rule'))}</option>` : ''}</select>`)}
      <div id="ce-custom" class="ce-custom"${custom ? '' : ' hidden'}>
        <div class="ce-custom-row">
          <span>${esc(I18n.t('Every'))}</span>
          <input id="ce-interval" type="number" min="1" max="999" step="1" value="${custom?.interval ?? 4}">
          <select id="ce-unit">${opt(CUSTOM_UNITS, custom?.freq || 'DAILY')}</select>
        </div>
        <div id="ce-days" class="ce-days"${custom?.freq === 'WEEKLY' ? '' : ' hidden'}>
          ${weekOrdered(WEEKDAYS).map(([code, label]) => `<button type="button" class="ce-day${
            (custom?.byday?.length ? custom.byday.includes(code) : code === dayCodeOf(start, allDay)) ? ' on' : ''
          }" data-day="${escAttr(code)}">${esc(I18n.t(label))}</button>`).join('')}
        </div>
      </div>
      <div id="ce-end-row">${field(I18n.t('Repeat ends'), `<span class="ce-ends">
        <select id="ce-ends" data-until="${escAttr(until)}" data-day="${escAttr(untilDate)}">${opt([['', 'Never'], ['until', 'On a date'], ['count', 'After a number of times']], until ? 'until' : count ? 'count' : '')}</select>
        <input type="date" id="ce-until" aria-label="${escAttr(I18n.t('Last day'))}" value="${escAttr(untilDate || inFourWeeks)}">
        <span id="ce-count-row"><input type="number" id="ce-count" min="1" max="999" step="1" aria-label="${escAttr(I18n.t('Number of events'))}" value="${count || 10}"> ${esc(I18n.t('events'))}</span></span>`)}</div>
      ${colorPickerHtml(existing)}
      ${field(I18n.t('Remind me'), `<select id="ce-remind">${opt(reminders, reminder ?? '')}</select>`)}
      ${field(I18n.t('Where'), `<input id="ce-location" value="${escAttr(existing?.location ?? prefill.location ?? '')}">`)}
      ${field(I18n.t('Attendees'), `<input id="ce-attendees" value="${escAttr((existing?.attendees || prefill.attendees || []).map((a) => a.address).join(', '))}" placeholder="a@example.com, b@example.com">`,
        I18n.t('Everyone listed here is emailed an invitation when you save.'))}
      ${field(I18n.t('Notes'), `<textarea id="ce-description" rows="3">${esc(existing?.description ?? prefill.description ?? '')}</textarea>`)}`;

    await Dialog.form(existing ? I18n.t('Edit event') : I18n.t('New event'), bodyHtml, {
      okLabel: I18n.t('Save'),
      wide: true,
      // The all-day box can be ticked AFTER the form is drawn, and it decides
      // whether the time halves of Starts/Ends are shown and read at all.
      onOpen: (root) => {
        bindColorPicker();
        bindRepeatPicker();
        // The same contact autocomplete the composer's To/Cc/Bcc use — typing
        // every attendee's address in full while the composer completes them
        // two clicks away was an oversight, not a decision. Without groups:
        // a group token is expanded server-side on the mail paths only, so one
        // left here would reach the calendar server as an address that is not
        // one (see attachRecipients in compose.js).
        Compose.attachRecipients?.(root.querySelector('#ce-attendees'), { groups: false });
        const box = root.querySelector('#ce-allday');
        // A time that was never there (the event was all-day when the form
        // opened) gets a working morning rather than midnight when the box is
        // ticked off — midnight to midnight is not what anybody means by an
        // untimed event made timed. The end date follows the start if empty.
        box.addEventListener('change', () => {
          const on = box.checked;
          for (const [id, def] of [['ce-start', '09:00'], ['ce-end', '10:00']]) {
            const t = root.querySelector(`#${id}-time`);
            t.hidden = on;
            if (!on && !t.value.trim()) t.value = TimeField.format(def);
          }
          const sd = root.querySelector('#ce-start-date');
          const ed = root.querySelector('#ce-end-date');
          if (!sd.value) sd.value = toLocalInput(Date.now(), true);
          if (!ed.value) ed.value = sd.value;
        });
        // Last, so it sees the times the box has just filled in.
        bindStart(root, { ownDays: !!custom?.byday?.length });
      },
      validate: () => {
        if (!document.getElementById('ce-summary').value.trim()) return I18n.t('An event needs a title');
        const isAllDay = document.getElementById('ce-allday').checked;
        const [s, e] = ['ce-start', 'ce-end'].map((id) => formInstant(id, isAllDay));
        if (!Number.isFinite(s) || !Number.isFinite(e)) return I18n.t('That is not a valid date');
        if (e < s) return I18n.t('The end is before the start');
        if (document.getElementById('ce-end-row').hidden) return '';
        const ends = document.getElementById('ce-ends').value;
        if (ends === 'count' && !(countFromForm() >= 1 && countFromForm() <= 999)) return I18n.t('An event can repeat 1 to 999 times');
        if (ends !== 'until') return '';
        const day = document.getElementById('ce-until').value;
        if (!day) return I18n.t('That is not a valid date');
        return day < document.getElementById('ce-start-date').value ? I18n.t('The repeat ends before it begins') : '';
      },
      getValue: () => {
        const isAllDay = document.getElementById('ce-allday').checked;
        const s = formInstant('ce-start', isAllDay);
        let e = formInstant('ce-end', isAllDay);
        // An all-day event's stored end is EXCLUSIVE — the day after the last
        // one — while the form shows the last day itself, which is what a person
        // means by "ends on".
        if (isAllDay && Number.isFinite(e)) e += 86400000;
        const rem = document.getElementById('ce-remind').value;
        return {
          summary: document.getElementById('ce-summary').value.trim(),
          location: document.getElementById('ce-location').value.trim(),
          description: document.getElementById('ce-description').value,
          start: s, end: e, allDay: isAllDay,
          calendarId: document.getElementById('ce-cal').value,
          rrule: rruleFromForm(),
          // '' is meaningful: it CLEARS the event's own colour back to
          // "follow the calendar" (server/calendarWrite.js#normalizeInput
          // distinguishes an empty string from not-mentioned). Absent entirely
          // when the calendar cannot store one, so the property is left alone
          // rather than being cleared on every save.
          ...(document.getElementById('ce-color')
            ? { color: document.getElementById('ce-color').value } : {}),
          // Left out when untouched: an event can carry several, or one this
          // list cannot show, and saving a new title must not cost it those.
          ...(existing && rem === String(reminder ?? '') ? {} : { reminders: rem === '' ? [] : [Number(rem)] }),
          attendees: document.getElementById('ce-attendees').value
            .split(',').map((x) => x.trim()).filter((x) => x.includes('@')),
          // The form collects a wall-clock time, and this is what says which
          // clock it was.
          zone: API.calendarZone(),
        };
      },
      submit: (vals) => saveEvent(existing, vals),
    });
  }

  /** Stores what the form holds, or throws and leaves it open: nothing was
   *  saved then, and what was typed is still good. */
  async function saveEvent(existing, vals) {
    // A recurring event being edited has to say WHICH occurrences are meant.
    let scope = 'all';
    if (existing?.recurring) {
      scope = await askScope(I18n.t('This event repeats. Which occurrences should change?'));
      if (!scope) throw new Error('');
    }

    const { calendarId, ...event } = vals;
    const movingTo = existing && calendarId !== existing.calendarId ? calendarId : null;
    // Moving ONE occurrence, or the tail of a series, out of its calendar is a
    // different operation from moving the event: it would have to split the
    // series first and leave two halves in two places. Refused rather than
    // half-done.
    if (movingTo && scope !== 'all') {
      throw new Error(I18n.t('A repeating event can only be moved to another calendar as a whole. Choose "All events", or move it after the change.'));
    }

    // Its rule is only known on their server, so a copy would be one event, and
    // the series would be gone.
    if (movingTo && existing.recurring && !existing.rrule) {
      throw new Error(I18n.t('A repeating Microsoft or Exchange event cannot be moved to another calendar.'));
    }

    try {
      if (movingTo) await moveEvent(existing, movingTo, event);
      else if (existing) {
        await API.updateCalendarEvent(existing.calendarId, existing.uid, event,
          { scope, occurrenceStart: occurrenceOf(existing) });
      } else {
        await API.createCalendarEvent(calendarId, event);
      }
      toast(existing ? I18n.t('Event saved') : I18n.t('Event created'));
    } catch (e) {
      // Closed all the same in two cases. The copy did land: saving the form
      // again would make another one. Or somebody else changed the event: what
      // is shown next is theirs, and this form would overwrite it unseen.
      if (!e.copied && e.status !== 412) throw e;
      toast(e.message, 8000);
    }
    load({ quiet: true });
  }

  /**
   * Moves an event to another calendar, which is create-then-delete rather than
   * a move: the two calendars are routinely on different servers (an Exchange
   * one and a Google one have nothing in common but this app), and no provider
   * has an operation that spans them.
   *
   * ORDER MATTERS, and this is the whole reason this is a function rather than
   * two lines inline. Create first: if the second half fails, the event exists
   * TWICE and the user deletes one. Delete first and a failure loses it
   * outright, with nothing left to recover from. A duplicate is an annoyance; a
   * deletion is not undoable.
   *
   * The failure between the two halves is reported for what it is, rather than
   * as "could not save" — the copy did land, and somebody who is not told that
   * will make a second one.
   */
  async function moveEvent(existing, toCalendarId, event) {
    // `copyOf` lets the server start from the stored event instead of from this
    // form, which knows neither a series' beginning nor its exceptions.
    await API.createCalendarEvent(toCalendarId, { ...event,
      copyOf: { calendarId: existing.calendarId, uid: existing.uid, occurrenceStart: occurrenceOf(existing) } });
    try {
      await API.deleteCalendarEvent(existing.calendarId, existing.uid,
        { scope: 'all', occurrenceStart: occurrenceOf(existing) });
    } catch (e) {
      throw Object.assign(new Error(`${I18n.t('The event was copied to the new calendar, but the original could not be removed')}: ${e.message}`), { copied: true });
    }
  }

  /**
   * "This one, this and future, or all of them?"
   *
   * Asked rather than defaulted, and with no pre-selected answer, because the
   * three are not more and less of the same thing — one of them changes a
   * meeting you have not thought about yet.
   */
  function askScope(message) {
    return Dialog.choose(message, {
      title: I18n.t('Repeating event'),
      buttons: [
        { label: I18n.t('This event'), value: 'one' },
        { label: I18n.t('This and following'), value: 'future' },
        { label: I18n.t('All events'), value: 'all' },
      ],
    }).then((v) => (v && v !== 'cancel' ? v : null));
  }

  async function removeEvent(ev) {
    let scope = 'all';
    if (ev.recurring) {
      scope = await askScope(I18n.t('This event repeats. Which occurrences should be deleted?'));
      if (!scope) return;
    } else if (!await Dialog.confirm(
      I18n.t('Delete “{title}”?').replace('{title}', () => ev.summary || I18n.t('(no title)')),
      { title: I18n.t('Delete'), okLabel: I18n.t('Delete'), danger: true })) return;

    try {
      await API.deleteCalendarEvent(ev.calendarId, ev.uid, { scope, occurrenceStart: occurrenceOf(ev) });
      toast(I18n.t('Event deleted'));
      await load({ quiet: true });
    } catch (e) {
      toast(e.message, 8000);
    }
  }

  /* ---------- the sidebar's calendar list ---------- */

  function renderSidebar() {
    const host = document.getElementById('calendar-list');
    if (!host) return;
    const shown = calendars.filter((c) => c.sourceEnabled && c.enabled);
    host.hidden = !isOpen();
    if (!shown.length) { host.innerHTML = ''; return; }
    // Grouped by source, not one flat list. Every provider names its default
    // calendar the same localized thing — three accounts give three entries
    // reading "Koledar" — and which account one belongs to was only in the
    // title attribute, which a phone has no way to show. The heading is
    // dropped when there is nothing to tell apart.
    const bySource = [];
    for (const c of shown) {
      const g = bySource.find((x) => x.id === c.sourceId);
      if (g) g.items.push(c);
      else bySource.push({ id: c.sourceId, label: c.sourceLabel, items: [c] });
    }
    const heading = (text, cls = '') => `<li class="folder-section${cls}">${esc(text)}</li>`;

    host.innerHTML = (bySource.length > 1 ? '' : heading(I18n.t('Calendars'), ' cal-all'))
      + bySource.map((g) => (bySource.length > 1 ? heading(g.label) : '')
        + g.items.map((c) => `<li><button type="button" class="cal-toggle${c.visible ? '' : ' off'}" data-cal="${escAttr(c.id)}"
          aria-pressed="${!!c.visible}" title="${escAttr(c.lastError || `${c.sourceLabel} · ${c.displayName}`)}">
          <span class="cal-swatch" style="--c:${escAttr(c.color)}"></span>
          <span class="cal-name" data-no-i18n>${esc(c.displayName)}</span>
          ${c.lastError ? '<span class="cal-warn" title="' + escAttr(c.lastError) + '">' + iconHtml('warning') + '</span>' : ''}
        </button></li>`).join('')).join('');
    for (const li of host.querySelectorAll('.cal-toggle')) {
      li.addEventListener('click', () => toggleCalendar(li.dataset.cal));
    }
  }

  async function toggleCalendar(id) {
    const cal = calendars.find((c) => c.id === id);
    if (!cal) return;
    cal.visible = !cal.visible;
    renderSidebar();
    // Repaint from what we already hold rather than refetching: hiding a
    // calendar is a filter over events already on screen, and a round trip for
    // it would make the toggle feel broken.
    render();
    try { await API.setCalendarVisible(id, cal.visible); } catch { /* the load below corrects it */ }
    // One that was off when the events were fetched has none here to show.
    load({ quiet: true });
  }

  /* ---------- navigation ---------- */

  function step(n) {
    if (view === 'month') anchor = addMonths(anchor, n);
    // A page moves by exactly what is on screen, which on a phone is three days
    // rather than seven — paging by a week there would skip four days.
    else if (view === 'week') anchor = addDays(anchor, weekDays() * n);
    else anchor = addDays(anchor, view === 'agenda' ? 30 * n : n);
    load({ quiet: true });
  }

  function setView(next) {
    if (!VIEWS.includes(next)) return;
    view = next;
    try { localStorage.setItem(VIEW_KEY, view); } catch { /* private mode */ }
    load({ quiet: true });
  }

  function today() { anchor = nowHere(); load({ quiet: true }); }

  /**
   * A new event, starting at a sensible moment for whatever is on screen.
   *
   * Today's next half hour when today is in view, and 09:00 on the anchor day
   * otherwise — because pressing "+" while looking at next March means an event
   * next March, not one this afternoon.
   */
  function newEventHere() {
    const now = nowHere();
    const r = range();
    const inView = now >= r.from && now < r.to;
    const start = inView
      ? Math.ceil(Date.now() / 1800000) * 1800000
      : fromView(new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), 9, 0).getTime());
    editEvent(null, { start, end: start + 3600000 });
  }

  /** Entry point for the composer's "turn this message into an event" — see
   *  app.js. Opens the editor prefilled and lets the ordinary save path do the
   *  rest, so there is one place an event is created. */
  function createFrom(prefill) {
    if (!opened) openFolder(CALENDAR_FOLDER);
    // After the view has opened and loaded its calendars, or the picker would
    // have nothing to choose from.
    const run = () => (calendars.length ? editEvent(null, prefill) : setTimeout(run, 120));
    setTimeout(run, opened ? 0 : 300);
  }

  /** The Today page's "open this event": the calendar, on that day. */
  function showDay(ms) {
    const wasOpen = opened;
    if (!opened) openFolder(CALENDAR_FOLDER);
    setTimeout(() => { anchor = new Date(toView(ms)); setView('day'); }, wasOpen ? 0 : 300);
  }

  /** "Show event" on an invitation: that day, with the event open. `start` as
   *  the server has it — for an all-day one UTC midnight, whose date counts. */
  function showEvent({ calendarId, uid, start, allDay = false }) {
    const day = allDay ? new Date(new Date(start).toISOString().slice(0, 10) + 'T12:00:00').getTime() : toView(start);
    const wasOpen = opened;
    if (!opened) openFolder(CALENDAR_FOLDER);
    setTimeout(async () => {
      anchor = new Date(day);
      view = 'day';
      await load({ quiet: true });
      const ev = events.find((e) => e.calendarId === calendarId && e.uid === uid && e.start === start);
      if (ev && isOpen()) openEvent(ev.id);
    }, wasOpen ? 0 : 300);
  }

  const isOpen = () => opened;

  /** What the address keeps (viewUrl.js). Today is left out, so that it is
   *  still today when the address is opened tomorrow. */
  function where() {
    const day = dayKeyOf(anchor);
    return { view, date: day === dayKeyOf(nowHere()) ? null : day };
  }

  /** `at`: the view and day an address asks for, in place of the usual ones. */
  function open(at = null) {
    opened = true;
    document.body.classList.add('calendar-mode');
    el('calendar-view').hidden = false;
    let saved = null;
    try { saved = localStorage.getItem(VIEW_KEY); } catch { /* ignore */ }
    // Agenda on a phone: see the header. A view the user explicitly chose is
    // respected, so this is only the default they start from.
    view = at?.view || (VIEWS.includes(saved) ? saved : (isNarrow() ? 'agenda' : 'month'));
    anchor = at?.date ? new Date(at.date + 'T12:00:00') : nowHere();
    load();
  }

  function close() {
    opened = false;
    document.body.classList.remove('calendar-mode');
    el('calendar-view').hidden = true;
    const host = document.getElementById('calendar-list');
    if (host) { host.hidden = true; host.innerHTML = ''; }
  }

  /** Called by app.js's SSE handler and its refresh loop. Silent: a background
   *  sync must not blank the grid somebody is reading. */
  function refresh() { if (opened) load({ quiet: true }); }

  function init() {
    dragging = CalendarDrag.bind(body(), {
      canMove: (id) => !isNarrow() && isEditable(events.find((e) => e.id === id)),
      label: (id, change) => timeLabel(CalendarDrag.moved(events.find((e) => e.id === id), change).start),
      drop: dropEvent,
    });
    el('cal-today').addEventListener('click', today);
    el('cal-prev').addEventListener('click', () => step(-1));
    el('cal-next').addEventListener('click', () => step(1));
    el('cal-refresh').addEventListener('click', () => load({ quiet: true }));
    el('cal-new').addEventListener('click', () => newEventHere());
    el('cal-period').addEventListener('click', () => setView(view === 'month' ? 'agenda' : 'month'));
    for (const b of el('cal-views').querySelectorAll('button')) {
      b.addEventListener('click', () => setView(b.dataset.view));
    }

    document.addEventListener('keydown', (e) => {
      if (!opened) return;
      // Never while typing, and never over a dialog — the same guard every
      // other keyboard shortcut in the app uses.
      if (e.target.closest('input, textarea, [contenteditable], .modal-backdrop')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (e.key === 't' || e.key === 'T') { e.preventDefault(); today(); }
      else if (e.key === 'm') setView('month');
      else if (e.key === 'w') setView('week');
      else if (e.key === 'd') setView('day');
      else if (e.key === 'a') setView('agenda');
    });

    // Swipe to page, on the grid only. Vertical movement is left alone so the
    // week view's own scrolling still works.
    let sx = 0, sy = 0, tracking = false;
    const surface = el('calendar-view');
    surface.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { tracking = false; return; }
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; tracking = true;
    }, { passive: true });
    surface.addEventListener('touchend', (e) => {
      if (!tracking) return;
      tracking = false;
      const dx = (e.changedTouches[0]?.clientX ?? sx) - sx;
      const dy = (e.changedTouches[0]?.clientY ?? sy) - sy;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 2) step(dx < 0 ? 1 : -1);
    }, { passive: true });

    // A phone rotated into landscape crosses the narrow threshold, and the
    // month grid has to switch between dots and titles when it does.
    let wasNarrow = isNarrow();
    let refit = 0;
    window.addEventListener('resize', () => {
      if (!opened) return;
      if (isNarrow() === wasNarrow) {
        // How many events a month cell holds follows the window's height.
        if (view === 'month' && !wasNarrow) { clearTimeout(refit); refit = setTimeout(render, 150); }
        return;
      }
      wasNarrow = isNarrow();
      // Re-fetch as well as repaint: crossing the threshold changes how many
      // days the week view covers, and therefore the window itself.
      if (view === 'week') load({ quiet: true }); else render();
    });
  }

  return { init, open, close, refresh, isOpen, where, renderSidebar, setView, createFrom, showDay, showEvent, newEvent: newEventHere,
    __test: { layout, toView, fromView, whenText, splitEnd, untilDay, untilValue } };
})();
