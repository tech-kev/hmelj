// Hmelj — the text size of message bodies: remembering it, and its controls.
//
// The gestures themselves live inside the body frames (messageFrame.js, the
// zoom block): a frame is a document of its own, and a pinch over it never
// reaches this page. What is out here is everything that is not one message's
// business:
//
//   - the size, kept per DEVICE (localStorage): a phone and a desktop reading
//     the same mail want different ones, like the app's own font size;
//   - telling the other bodies on screen when one of them changed it. A
//     conversation is several frames and must not end up in several sizes;
//   - the visible controls: a small bar with "smaller, 130 %, larger", opened
//     from a message's ⋯ menu, by the keys (shortcuts.js) and, to say what just
//     happened and offer the way back, after a pinch.
//
// Loaded by message.html as well, which has neither app.js nor shortcuts.js.
/* global MessageFrame, I18n */
const MessageZoom = (() => {
  const KEY = 'hmelj-mail-text-zoom';
  // What the buttons step through. A pinch may land in between (it goes in
  // steps of 5 %); the next press then moves to the neighbouring one of these.
  const STEPS = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];
  const { min: MIN, max: MAX } = MessageFrame.TEXT_ZOOM;

  function clean(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(MAX, Math.max(MIN, Math.round(n * 100) / 100)) : 1;
  }
  function read() {
    try { return clean(localStorage.getItem(KEY) ?? 1); } catch { return 1; }
  }
  let value = read();
  const factor = () => value;
  const percent = (v = value) => `${Math.round(v * 100)} %`;

  /** The step after `v` in direction `dir` (+1 larger, -1 smaller); `v` itself
   *  at either end. */
  function nextStep(v, dir) {
    if (dir > 0) return STEPS.find((s) => s > v + 0.001) ?? v;
    return [...STEPS].reverse().find((s) => s < v - 0.001) ?? v;
  }

  const frames = () => [...document.querySelectorAll('iframe.mv-body-frame')];

  /** Where in `frame` the reader is: the first visible line of it, a little
   *  below the top edge. null when that line is not in this frame, or there is
   *  nothing scrolled away above it — then nothing has to be held in place. */
  function readingLine(frame) {
    const scroller = MessageFrame.scrollerFor(frame);
    if (!scroller) return null;
    const page = scroller === document.scrollingElement || scroller === document.documentElement;
    const top = (page ? 0 : scroller.getBoundingClientRect().top) + 80;
    const r = frame.getBoundingClientRect();
    return r.top < top - 80 && r.bottom > top ? top - r.top : null;
  }

  function set(v, { from = null, store = true } = {}) {
    const next = clean(v);
    const changed = next !== value;
    value = next;
    if (store && changed) {
      try {
        if (value === 1) localStorage.removeItem(KEY); else localStorage.setItem(KEY, String(value));
      } catch { /* private mode: it holds until the page is closed */ }
    }
    for (const f of frames()) if (f !== from) MessageFrame.setTextZoom(f, value, readingLine(f));
    paint();
  }

  const step = (dir) => { set(nextStep(value, dir)); open(); };
  const reset = () => { set(1); open(); };

  /* ---------- the bar ---------- */
  let bar = null, hideTimer = null;
  const t = (s) => (typeof I18n !== 'undefined' ? I18n.t(s) : s);

  function build() {
    const el = document.createElement('div');
    el.className = 'mail-zoom';
    el.setAttribute('role', 'toolbar');
    el.setAttribute('aria-label', t('Text size'));
    const btn = (act, label, inner) => `<button type="button" data-zoom="${act}" title="${t(label)}" aria-label="${t(label)}">${inner}</button>`;
    el.innerHTML = btn('-1', 'Smaller text', '<span class="mz-a mz-small" aria-hidden="true">A</span><span class="mz-sign" aria-hidden="true">−</span>')
      + btn('0', 'Text size back to 100 %', '<span class="mz-value" aria-live="polite" data-no-i18n></span>')
      + btn('1', 'Larger text', '<span class="mz-a mz-large" aria-hidden="true">A</span><span class="mz-sign" aria-hidden="true">+</span>');
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-zoom]');
      if (!b) return;
      const dir = +b.dataset.zoom;
      if (dir) step(dir); else reset();
    });
    // Not while it is being used: a mouse resting on it, or the keyboard in it.
    el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') clearTimeout(hideTimer); });
    el.addEventListener('pointerleave', () => linger());
    return el;
  }

  function paint() {
    if (!bar) return;
    bar.querySelector('.mz-value').textContent = percent();
    bar.querySelector('[data-zoom="-1"]').disabled = nextStep(value, -1) === value;
    bar.querySelector('[data-zoom="1"]').disabled = nextStep(value, 1) === value;
    bar.classList.toggle('is-100', value === 1);
  }

  /** Bottom middle of the pane the message is in, above its reply bar. */
  function place() {
    if (!bar) return;
    const pane = document.querySelector('.reading-pane') || document.documentElement;
    const r = pane === document.documentElement
      ? { left: 0, width: innerWidth, bottom: innerHeight } : pane.getBoundingClientRect();
    const reply = document.querySelector('#message-view > .mv-replybar')?.getBoundingClientRect();
    let bottom = Math.min(r.bottom, innerHeight);
    if (reply && reply.height && reply.top < bottom) bottom = Math.max(120, reply.top);
    bar.style.left = `${r.left + r.width / 2}px`;
    bar.style.bottom = `${innerHeight - bottom + 14}px`;
  }

  function linger(ms = 4000) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (bar?.contains(document.activeElement) && bar.querySelector(':focus-visible')) linger();
      else close();
    }, ms);
  }

  function open({ ms = 4000 } = {}) {
    if (!frames().length) return;
    if (!bar) {
      bar = build();
      document.body.appendChild(bar);
      addEventListener('resize', place);
    }
    paint();
    place();
    linger(ms);
  }

  function close() {
    clearTimeout(hideTimer);
    if (!bar) return;
    removeEventListener('resize', place);
    bar.remove();
    bar = null;
  }

  MessageFrame.onTextZoom((frame, v) => { set(v, { from: frame }); open(); });
  // Another window of this app (the message popout) changed it.
  addEventListener('storage', (e) => { if (e.key === KEY) set(read(), { store: false }); });

  return { factor, set, step, reset, open, close, isOpen: () => !!bar, percent, nextStep, STEPS };
})();
if (typeof window !== 'undefined') window.MessageZoom = MessageZoom;
