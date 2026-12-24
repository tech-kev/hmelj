// Hmelj — styled, promise-based dialogs replacing prompt()/confirm()/alert().
// All content is regular DOM, so the i18n observer translates it automatically.
const Dialog = (() => {
  // Every dialog currently on screen, innermost last — Dialog.* calls can nest
  // (compose's close prompt can open on top of the account wizard's form).
  // Only cancelTop() reads it, so the hardware back key can dismiss exactly the
  // topmost one, the same as its Escape key / backdrop tap would.
  const open = [];

  /** Calls `leave` for a click beside the window: both ends of it on the
   *  backdrop itself, not just the press. Selecting an address out of an event's
   *  notes and releasing past the edge of the dialog is a drag that ENDS on the
   *  backdrop — closing there throws away the selection and the dialog with it,
   *  which is what makes text look uncopyable. And a press that dismissed
   *  something on top (a menu, another dialog) has not started here, so one
   *  click only ever closes one layer. */
  function onOutsideClick(backdrop, leave) {
    let pressed = false;
    backdrop.addEventListener('mousedown', (e) => { pressed = e.target === backdrop && !e.button; });
    backdrop.addEventListener('mouseup', (e) => {
      const both = pressed && e.target === backdrop;
      pressed = false;
      if (both) leave();
    });
  }

  /** Watches what is typed under `root`; the answer says whether any of it is
   *  still there. Ticks and selections do not count: they are quickly made again. */
  function watchTyping(root) {
    const typed = new Set();
    root.addEventListener('input', (e) => typed.add(e.target));
    return () => [...typed].some((el) => el.isConnected && !['checkbox', 'radio', 'range', 'color', 'search'].includes(el.type) && el.tagName !== 'SELECT'
      && (el.isContentEditable ? !!el.textContent.trim() : el.value !== el.defaultValue));
  }
  const discardTyped = () => confirm(I18n.t('What you typed here has not been saved.'), { title: I18n.t('Discard your input?'), okLabel: I18n.t('Discard'), danger: true });

  /** Remembers who has the keyboard; the answer gives it back, to be called once
   *  the window that took it is gone. A button that was drawn again meanwhile is
   *  found by its id; one inside a menu that has closed hands over to `fallback`.
   *  Not into a text field on a touch screen, which would bring the keyboard up. */
  function keepFocus(fallback = null) {
    const from = document.activeElement;
    return () => {
      if (!from || from === document.body) return;
      const shown = (el) => el?.isConnected && el.checkVisibility();
      const to = [from, from.id && document.getElementById(from.id), fallback && document.querySelector(fallback)].find(shown);
      if (!to || (to.matches('input, textarea, [contenteditable="true"]') && matchMedia('(hover: none)').matches)) return;
      to.focus({ preventScroll: true });
    };
  }

  // `title` is TEXT and escaped here: it is routinely something out of a mail or
  // a calendar somebody else writes to (an event's title, a folder's name).
  function build({ title, bodyHtml, buttons, expandable = false }) {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop dialog-backdrop';
    // `expandable` adds a maximize toggle beside the title, for a dialog whose
    // content has no natural length — a meeting request's notes run to dial-in
    // numbers and a legal footer, and reading that through a 440px column is
    // most of a screen of scrolling.
    backdrop.innerHTML = `
      <div class="modal dialog" role="dialog" aria-modal="true">
        ${title || expandable ? `<div class="dialog-title">
          <span class="dialog-title-text">${esc(title || '')}</span>
          ${expandable ? `<button type="button" class="dialog-expand icon-btn"
            aria-label="Expand" title="Expand">⤢</button>` : ''}
        </div>` : ''}
        <div class="dialog-body">${bodyHtml}</div>
        <div class="dialog-buttons"></div>
      </div>`;
    const btnRow = backdrop.querySelector('.dialog-buttons');
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = b.primary ? 'send-btn' : 'link-btn dialog-cancel';
      if (b.danger) el.classList.add('danger');
      el.textContent = b.label;
      el.dataset.value = b.value;
      btnRow.appendChild(el);
    }
    document.body.appendChild(backdrop);
    return backdrop;
  }

  // `keep`: what is shown exists nowhere else (recovery codes, a new app
  // password), so a click beside the window does nothing.
  function run(opts) {
    return new Promise((resolve) => {
      const giveFocusBack = keepFocus('#btn-user-menu');
      const backdrop = build(opts);
      const modal = backdrop.querySelector('.dialog');
      const input = backdrop.querySelector('input, textarea, select');

      // Remembered, so somebody who prefers the big one gets it every time
      // rather than clicking the same button on every event they open.
      const expand = backdrop.querySelector('.dialog-expand');
      if (expand) {
        const KEY = 'hmelj.dialogExpanded';
        const setMax = (on) => {
          modal.classList.toggle('dialog-max', on);
          expand.textContent = on ? '⤡' : '⤢';
          expand.title = on ? 'Restore' : 'Expand';
          expand.setAttribute('aria-label', expand.title);
        };
        let want = false;
        try { want = localStorage.getItem(KEY) === '1'; } catch { /* private mode */ }
        setMax(want);
        expand.addEventListener('click', () => {
          const on = !modal.classList.contains('dialog-max');
          setMax(on);
          try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* nothing to do */ }
        });
      }
      const finish = (value) => {
        document.removeEventListener('keydown', onDocEscape);
        backdrop.remove();
        const i = open.indexOf(entry);
        if (i !== -1) open.splice(i, 1);
        giveFocusBack();
        resolve(value);
      };
      // `validate` answers with what is wrong, or nothing. The form then stays
      // open: closing it first and complaining afterwards throws away
      // everything that was typed.
      // `submit` does the actual saving while the form is still there: offline,
      // or with a server that says no, it throws and everything that was typed
      // stays on screen. An error with no message (the user backed out of a
      // question) leaves it open without a word. One at a time — a second press
      // while the first is on its way would save twice.
      // Said above the buttons, not in a toast: that one sits behind the dialog.
      const complain = (message) => {
        backdrop.querySelector('.dialog-error')?.remove();
        if (!message) return;
        const p = document.createElement('p');
        p.className = 'dialog-error';
        p.setAttribute('role', 'alert');
        p.textContent = message;
        const row = backdrop.querySelector('.dialog-buttons');
        row.before(p);
        row.scrollIntoView?.({ block: 'nearest' });
      };
      let submitting = false;
      const accept = async () => {
        if (submitting) return;
        // A text prompt without a text stays open and says so, instead of
        // vanishing as if it had done something.
        if (input?.required && !input.value.trim()) {
          input.focus();
          input.setCustomValidity(I18n.t('This cannot be empty'));
          input.addEventListener('input', () => input.setCustomValidity(''), { once: true });
          input.reportValidity();
          return;
        }
        const wrong = opts.validate?.(backdrop);
        if (wrong) { complain(wrong); return; }
        const value = opts.getValue ? opts.getValue(backdrop) : true;
        if (opts.submit) {
          submitting = true;
          try { await opts.submit(value); } catch (e) { complain(e.message); return; } finally { submitting = false; }
        }
        finish(value);
      };
      const entry = { cancel: () => finish(null) };
      open.push(entry);

      /**
       * Escape, when the keystroke never reaches the modal.
       *
       * The listener further down is on the modal, so it only ever sees a key
       * pressed while focus is INSIDE it. Click something that takes focus away
       * — a colour swatch, a picker button that is re-rendered, the dialog's own
       * padding — and focus lands on <body>, where that listener is deaf. The
       * app's global Escape handler is no help either: it deliberately stands
       * down whenever a .dialog-backdrop exists, on the grounds that a dialog
       * owns its own Escape. Between the two, Escape did nothing at all.
       *
       * Scoped to keystrokes aimed OUTSIDE the modal so the existing listener
       * keeps handling everything it already did — including its
       * stopPropagation, which is what stops compose reopening its own prompt.
       * Topmost dialog only: with two stacked, Escape closes the front one.
       */
      const onDocEscape = (e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        if (modal.contains(e.target)) return;
        if (open[open.length - 1] !== entry) return;
        e.preventDefault();
        finish(null);
      };
      document.addEventListener('keydown', onDocEscape);

      // 'ok' resolves the dialog's own value (getValue / true), 'cancel'
      // resolves null; any other value resolves as itself, which is what lets
      // choose() below offer more than the two standard outcomes.
      backdrop.querySelectorAll('.dialog-buttons button').forEach((b) =>
        b.addEventListener('click', () => {
          const v = b.dataset.value;
          if (v === 'ok') accept();
          else if (v === 'cancel') finish(null);
          else finish(v);
        }));
      // Beside the window is Cancel — unless that would lose something typed,
      // which a stray click should not do without asking.
      const typed = watchTyping(modal);
      onOutsideClick(backdrop, async () => {
        if (opts.keep || submitting) return;
        if (typed() && !await discardTyped()) return;
        finish(null);
      });
      modal.addEventListener('keydown', (e) => {
        // stopPropagation, because this keypress is now SPENT. finish() removes
        // the backdrop synchronously, but the event carries on along the path
        // it was dispatched with — so a document-level Escape handler further
        // out still runs, and its "is a dialog open?" guard now finds nothing.
        // That is not theoretical: compose's own close prompt IS one of these,
        // so Escape cancelled the prompt and compose's handler immediately
        // reopened it.
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
        // Enter on a button presses THAT button: it used to mean OK wherever the
        // focus was, so tabbing to "Cancel" and pressing Enter deleted, and Enter
        // on "Copy" closed the recovery codes nobody can be shown twice.
        if (e.key === 'Enter' && !e.target.closest('textarea, button, a[href]')) {
          // Spent as well: with the dialog gone the same key would go on to
          // the list underneath, where Enter opens a message.
          e.preventDefault(); e.stopPropagation();
          accept();
        }
      });
      // After the DOM is in place and before focus: a form whose fields depend
      // on each other — the calendar's all-day toggle, which decides whether
      // the date inputs are dates or date-times — has no other moment to bind
      // in, and getValue() runs only when it is already too late.
      try { opts.onOpen?.(backdrop); } catch (e) { console.warn('dialog onOpen failed', e); }

      // Without a field the main button has the focus, so that Enter is OK.
      (input || backdrop.querySelector('.dialog-buttons .send-btn:not(:disabled)') || backdrop.querySelector('.dialog-buttons button')).focus();
      if (input && input.select) input.select();
    });
  }

  /** Text input. Resolves with the string, or null when cancelled. */
  function prompt(title, { label = '', value = '', placeholder = '', hint = '' } = {}) {
    return run({
      title,
      bodyHtml: `
        ${label ? `<label class="dialog-label">${label}</label>` : ''}
        <input class="dialog-input" type="text" required value="${esc(value)}" placeholder="${esc(placeholder)}">
        ${hint ? `<div class="set-hint">${hint}</div>` : ''}`,
      buttons: [{ label: 'Cancel', value: 'cancel' }, { label: 'OK', value: 'ok', primary: true }],
      getValue: (root) => root.querySelector('.dialog-input').value.trim() || null,
    });
  }

  /** Confirmation. Resolves true / null. `danger` styles the OK button red. */
  function confirm(message, { title = '', okLabel = 'OK', danger = false } = {}) {
    return run({
      title,
      bodyHtml: `<div class="dialog-message">${esc(message)}</div>`,
      buttons: [{ label: 'Cancel', value: 'cancel' }, { label: okLabel, value: 'ok', primary: true, danger }],
    }).then((v) => (v ? true : null));
  }

  /** `bodyHtml` for a caller with real markup to show — the app password, which
   *  is a field to copy out of rather than a sentence. Only one of the two is
   *  ever used, and `message` is escaped; `bodyHtml` is not, so it must never
   *  carry anything a user typed. */
  function alert(message, { title = '', bodyHtml = null, onOpen = null, keep = false } = {}) {
    return run({
      title,
      onOpen,
      keep,
      bodyHtml: bodyHtml ?? `<div class="dialog-message">${esc(message)}</div>`,
      buttons: [{ label: 'OK', value: 'ok', primary: true }],
    });
  }

  /** Three-or-more-way choice, for the cases confirm()'s single OK can't
   * express (compose's close prompt: save the draft, delete it, or go back to
   * editing). Cancel is prepended automatically and resolves null — the same
   * result as Escape, a backdrop tap, or the hardware back key — so callers
   * only pass the affirmative buttons and only ever have to handle their own
   * values. Enter picks the primary one. */
  /**
   * A question with more than two answers.
   *
   * `bodyHtml` replaces the escaped `message` for a caller that has real markup
   * to show — the calendar's event details, which are a list of labelled rows
   * rather than a sentence. Only one of the two is ever used, and `message`
   * stays the default so the escaping is what a caller gets without asking.
   */
  function choose(message, { title = '', buttons = [], bodyHtml = null, expandable = false, cancelLabel = 'Cancel' } = {}) {
    const primary = buttons.find((b) => b.primary);
    return run({
      title,
      bodyHtml: bodyHtml ?? `<div class="dialog-message">${esc(message)}</div>`,
      buttons: [{ label: cancelLabel, value: 'cancel' }, ...buttons],
      expandable,
      getValue: () => primary?.value ?? null,
    });
  }

  /** Dismisses the topmost open dialog exactly as cancelling it would, and
   * reports whether there was one — the hardware back key's first collapse
   * level (see app.js's navCollapseOneLevel). */
  function cancelTop() {
    const top = open[open.length - 1];
    if (!top) return false;
    top.cancel();
    return true;
  }

  /** Arbitrary form dialog: bodyHtml + getValue(root). Used by the account wizard. */
  function form(title, bodyHtml, { okLabel = 'Save', getValue, wide = false, onOpen = null, danger = false, validate = null, submit = null, keep = false } = {}) {
    return run({ title, onOpen, validate, submit, keep, bodyHtml: wide ? `<div class="dialog-wide">${bodyHtml}</div>` : bodyHtml,
      buttons: [{ label: 'Cancel', value: 'cancel' }, { label: okLabel, value: 'ok', primary: true, danger }],
      getValue });
  }

  function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }

  return { prompt, confirm, alert, form, choose, cancelTop, onOutsideClick, watchTyping, discardTyped, keepFocus };
})();

/* ---------- Tab stays in the window on top ----------
 * Settings, the mailbox analysis and every dialog cover the app; Tab past
 * their last control used to walk on into the page behind, out of sight. Menus
 * and pickers opened over one of them sit in <body> and keep their own keys. */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const shown = (el) => el.checkVisibility({ visibilityProperty: true });
  const top = [...document.querySelectorAll('[aria-modal="true"]')].filter(shown).pop();
  if (!top) return;
  const at = document.activeElement;
  const inside = top.contains(at);
  if (!inside && at !== document.body && !at.closest('#app, [aria-modal="true"]')) return;
  const stops = [...top.querySelectorAll('a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]')]
    .filter((el) => el.tabIndex >= 0 && !el.disabled && shown(el)
      // Of a radio group only the picked one is a stop.
      && !(el.type === 'radio' && !el.checked && el.name && top.querySelector(`input[type="radio"][name="${CSS.escape(el.name)}"]:checked`)));
  if (!stops.length) return;
  const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
  // `at === top`: the window itself has the focus (a dialog that focuses its box).
  if (inside && at !== edge && !(e.shiftKey && at === top)) return;
  e.preventDefault();
  (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
});

/** UUID that also works on plain-HTTP origins where crypto.randomUUID is unavailable. */
function uid() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
