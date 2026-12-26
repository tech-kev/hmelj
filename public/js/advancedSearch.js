// Hmelj — the search options panel under the search field.
//
// A form over the search language, not a second search: what it produces is an
// ordinary query with operators, put into the search box where it can be read
// and edited by hand, and what it shows when opened is read back out of that
// box. parseToForm() and formToQuery() are the two directions; whatever the
// form has no field for (body:, older_than:, filename:, …) lands in "Has the
// words" as typed, so opening the panel never loses a part of the query.
const AdvancedSearch = (() => {
  /* ---------- query ⇄ form (pure) ---------- */

  const EMPTY = {
    from: '', to: '', subject: '', words: '', not: '',
    sizeOp: 'larger', size: '', sizeUnit: 'M',
    period: '', date: '', after: '', before: '',
    where: '', attachment: false, unread: false, starred: false,
  };
  const PERIODS = ['1d', '3d', '1w', '2w', '1m', '2m', '6m', '1y'];
  const UNITS = [['M', 1024 ** 2], ['K', 1024], ['B', 1]];

  /** A plain field's text as single terms: words, and phrases in quotes. The
   *  punctuation of a pasted address ("Hans <h@x.de>, ") is not part of one. */
  function splitText(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/(-?)(?:"([^"]*)"?|([^\s"]+))/g)) {
      const value = m[2] !== undefined ? m[2].trim() : m[3].replace(/^[<,;]+|[>,;]+$/g, '');
      if (value && value !== '-') out.push({ not: m[1] === '-', value });
    }
    return out;
  }

  const quote = (v) => (/\s/.test(v) ? `"${v}"` : v);
  /** An open quote would swallow whatever is appended behind it. */
  const closeQuotes = (s) => ((s.match(/"/g) || []).length % 2 ? `${s}"` : s);
  const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const fromIso = (s) => { const d = SearchSyntax.parseDay(s); return d ? new Date(d.y, d.m - 1, d.d) : null; };

  /** `day` (JJJJ-MM-TT) moved by a period, a month ending on its last day. */
  function shiftDay(day, period, sign) {
    const { n, unit } = SearchSyntax.parseSpan(period);
    const d = fromIso(day);
    if (unit === 'd' || unit === 'w') d.setDate(d.getDate() + sign * n * (unit === 'w' ? 7 : 1));
    else {
      const keep = d.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + sign * n * (unit === 'y' ? 12 : 1));
      d.setDate(Math.min(keep, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    }
    return isoDay(d);
  }

  /** after/before → "within `period` of `date`", when they are exactly that. */
  function findPeriod(after, before) {
    const a = fromIso(after);
    const b = fromIso(before);
    const mid = new Date(a.getFullYear(), a.getMonth(), a.getDate() + Math.round((b - a) / 86400e3 / 2));
    for (const period of PERIODS) {
      for (const off of [0, -1, 1, -2, 2, -3, 3]) { // months are not symmetric around their middle
        const day = isoDay(new Date(mid.getFullYear(), mid.getMonth(), mid.getDate() + off));
        if (shiftDay(day, period, -1) === after && shiftDay(day, period, 1) === before) return { period, date: day };
      }
    }
    return null;
  }

  /** "7d" and "1w" are the same span; the form offers one of them. */
  function samePeriod(text) {
    const days = (p) => { const s = SearchSyntax.parseSpan(p); return s && { d: 1, w: 7, m: 1000, y: 12000 }[s.unit] * s.n; };
    return PERIODS.find((p) => days(p) === days(text)) || null;
  }

  function sizeFields(text) {
    const bytes = SearchSyntax.parseSize(text);
    for (const [unit, u] of UNITS) {
      const n = Number((bytes / u).toFixed(2));
      if (n >= 1 && Math.round(n * u) === bytes) return { size: String(n), sizeUnit: unit };
    }
    return { size: String(bytes), sizeUnit: 'B' };
  }

  function parseToForm(query) {
    const f = { ...EMPTY };
    const q = String(query || '');
    const lists = { from: [], to: [], subject: [], words: [], not: [], where: [] };
    let after = null;
    let before = null;
    // Backwards, so that of two terms for one field the later one gets it and the
    // earlier one stays with the words — in front of it, where it is written again.
    for (const t of SearchSyntax.tokens(q).reverse()) {
      const typed = q.slice(t.start, t.end);
      const day = t.field === 'after' || t.field === 'before' ? SearchSyntax.parseDay(t.text) : null;
      if (t.sign === '-') { lists.not.unshift(typed.slice(1)); continue; }
      const value = t.text.replace(/"/g, ''); // from an unclosed quote
      if (['from', 'to', 'subject'].includes(t.field) && value && !value.startsWith('-')) { lists[t.field].unshift(quote(value)); continue; }
      if (t.field === 'in') { lists.where.unshift(typed.replace(/^\+/, '')); continue; }
      if (t.field === 'has') { f.attachment = true; continue; }
      if (t.field === 'is' && t.text === 'unread') { f.unread = true; continue; }
      if (t.field === 'is' && t.text === 'starred') { f.starred = true; continue; }
      if ((t.field === 'larger' || t.field === 'smaller') && !f.size) {
        Object.assign(f, { sizeOp: t.field }, sizeFields(t.text));
        continue;
      }
      if (t.field === 'newer_than' && !f.period && samePeriod(t.text)) { f.period = samePeriod(t.text); continue; }
      if (day && !(t.field === 'after' ? after : before)) {
        const iso = isoDay(new Date(day.y, day.m - 1, day.d));
        if (t.field === 'after') after = { iso, typed }; else before = { iso, typed };
        continue;
      }
      lists.words.unshift(typed);
    }
    if (f.period) lists.words.unshift(...[after, before].filter(Boolean).map((x) => x.typed));
    else if (after || before) {
      Object.assign(f, (after && before && findPeriod(after.iso, before.iso))
        || { period: 'custom', after: after?.iso || '', before: before?.iso || '' });
    }
    for (const [k, v] of Object.entries(lists)) f[k] = v.join(' ');
    return f;
  }

  const sizeText = (f) => {
    const n = String(f.size || '').trim().replace(',', '.');
    return n && SearchSyntax.parseSize(n + (f.sizeUnit === 'B' ? '' : f.sizeUnit)) !== null ? n + (f.sizeUnit === 'B' ? '' : f.sizeUnit) : '';
  };

  /** The days a form's period stands for: {after, before} as JJJJ-MM-TT, or null
   *  for none and for a rolling one ("the last week"). */
  function periodDays(f) {
    if (f.period === 'custom') return { after: fromIso(f.after) ? f.after : '', before: fromIso(f.before) ? f.before : '' };
    if (!f.period || !fromIso(f.date)) return null;
    return { after: shiftDay(f.date, f.period, -1), before: shiftDay(f.date, f.period, 1) };
  }

  function formToQuery(form) {
    const f = { ...EMPTY, ...form };
    const out = [];
    const words = tidy(closeQuotes(String(f.words)));
    if (words) out.push(words);
    for (const field of ['from', 'to', 'subject']) {
      for (const t of splitText(f[field])) out.push(`${t.not ? '-' : ''}${field}:${quote(t.value)}`);
    }
    const not = tidy(closeQuotes(String(f.not)));
    for (const t of SearchSyntax.tokens(not)) out.push('-' + not.slice(t.start, t.end).replace(/^[+-]/, ''));
    if (sizeText(f)) out.push(`${f.sizeOp}:${sizeText(f)}`);
    const days = periodDays(f);
    if (days) {
      if (days.after) out.push(`after:${days.after}`);
      if (days.before) out.push(`before:${days.before}`);
    } else if (f.period && f.period !== 'custom') out.push(`newer_than:${f.period}`);
    if (f.attachment) out.push('has:attachment');
    if (f.unread) out.push('is:unread');
    if (f.starred) out.push('is:starred');
    if (f.where) out.push(f.where);
    return out.join(' ');
  }

  /**
   * The form as rules of a mail filter, plus the parts a filter has no word for.
   * A filter looks at one message as it arrives, so a period and a folder make no
   * sense there; attachments and stars it simply has no condition on.
   */
  function formToRules(form) {
    const f = { ...EMPTY, ...form };
    const rules = [];
    const dropped = [];
    const add = (field, value, not) => rules.push({ field, op: not ? 'notContains' : 'contains', value });
    for (const field of ['from', 'to', 'subject']) for (const t of splitText(f[field])) add(field, t.value, t.not);
    const general = (text, not) => {
      const q = closeQuotes(String(text || ''));
      for (const t of SearchSyntax.tokens(q)) {
        const field = { from: 'from', to: 'to', subject: 'subject', body: 'content' }[t.field || 'body'];
        if (field) add(field, t.text, not || t.sign === '-');
        else dropped.push(q.slice(t.start, t.end));
      }
    };
    general(f.words, false);
    general(f.not, true);
    if (sizeText(f)) {
      rules.push({ field: 'size', op: f.sizeOp === 'larger' ? 'greater' : 'less', value: String(Math.max(1, Math.round(SearchSyntax.parseSize(sizeText(f)) / 1024))) });
    }
    if (f.attachment) dropped.push(I18n.t('With attachment'));
    if (f.unread) dropped.push(I18n.t('Unread only'));
    if (f.starred) dropped.push(I18n.t('Starred only'));
    if (f.period) dropped.push(I18n.t('Period'));
    if (f.where && f.where !== 'in:all') dropped.push(I18n.t('Search in'));
    return { rules, dropped };
  }

  /* ---------- the panel ---------- */

  let panel = null;
  let scrim = null;
  let runSearch = async () => {};
  let folderSeq = 0;
  // The form behind the query this panel last wrote. Two days can give the same
  // range (one month around the 30th and the 31st of May), so the query alone
  // cannot always tell which one was picked.
  let written = { query: null, form: null };

  const $p = (sel) => panel.querySelector(sel);
  const button = () => document.getElementById('btn-search-filters');
  const box = () => document.getElementById('search-input');
  const isOpen = () => !!panel;
  const isSheet = () => matchMedia('(max-width: 900px)').matches;
  const opt = (value, label, plain = false) => `<option value="${escAttr(value)}"${plain ? ' data-no-i18n' : ''}>${esc(label)}</option>`;

  const PERIOD_LABELS = {
    '1d': '1 day', '3d': '3 days', '1w': '1 week', '2w': '2 weeks',
    '1m': '1 month', '2m': '2 months', '6m': '6 months', '1y': '1 year',
  };
  const PLACES = [
    ['in:all', 'All mail'], ['in:inbox', 'Inbox'], ['in:sent', 'Sent'], ['in:drafts', 'Drafts'],
    ['in:archive', 'Archive'], ['in:spam', 'Spam'], ['in:trash', 'Trash'], ['in:anywhere', 'All mail, spam and trash too'],
  ];

  function html() {
    const text = (id, label, extra = '') => `
      <label class="as-label" for="as-${id}">${esc(I18n.t(label))}</label>
      <input class="as-ctl" id="as-${id}" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore data-bwignore data-form-type="other"${extra}>`;
    const check = (id, label) => `<label class="as-check"><input type="checkbox" id="as-${id}"> ${esc(I18n.t(label))}</label>`;
    const accounts = activeAccounts();
    return `
      <div class="as-head">
        <h2 id="as-title">${esc(I18n.t('Search options'))}</h2>
        <button type="button" class="icon-btn" id="as-close" title="${escAttr(I18n.t('Close'))}" aria-label="${escAttr(I18n.t('Close'))}">${iconHtml('close')}</button>
      </div>
      <div class="as-fields">
        ${text('from', 'From')}
        ${text('to', 'To')}
        ${text('subject', 'Subject')}
        ${text('words', 'Has the words')}
        ${text('not', "Doesn't have")}
        <label class="as-label" for="as-size">${esc(I18n.t('Size'))}</label>
        <div class="as-ctl as-row">
          <select id="as-sizeOp" aria-label="${escAttr(I18n.t('Size'))}">${opt('larger', I18n.t('larger than'))}${opt('smaller', I18n.t('smaller than'))}</select>
          <input id="as-size" type="text" inputmode="decimal" autocomplete="off" aria-describedby="as-size-error">
          <select id="as-sizeUnit" aria-label="${escAttr(I18n.t('Unit'))}">${opt('M', 'MB', true)}${opt('K', 'KB', true)}${opt('B', I18n.t('Bytes'))}</select>
        </div>
        <p class="as-note as-error" id="as-size-error" role="alert" hidden>${esc(I18n.t('Enter a number, for example 5 or 1.5.'))}</p>
        <label class="as-label" for="as-period">${esc(I18n.t('Period'))}</label>
        <div class="as-ctl as-row">
          <select id="as-period">${opt('', I18n.t('Any time'))}${PERIODS.map((p) => opt(p, I18n.t(PERIOD_LABELS[p]))).join('')}${opt('custom', I18n.t('From – to'))}</select>
          <span class="as-row" id="as-around"><span class="as-between">${esc(I18n.t('around'))}</span><input type="date" id="as-date" aria-label="${escAttr(I18n.t('Around this date'))}"></span>
          <span class="as-row" id="as-range" hidden><input type="date" id="as-after" aria-label="${escAttr(I18n.t('From this day'))}"><span class="as-between" aria-hidden="true">–</span><input type="date" id="as-before" aria-label="${escAttr(I18n.t('Up to this day'))}"></span>
        </div>
        <p class="as-note" id="as-period-note" aria-live="polite" data-no-i18n hidden></p>
        ${accounts.length > 1 ? `
        <label class="as-label" for="as-account">${esc(I18n.t('Account'))}</label>
        <select class="as-ctl" id="as-account">${opt('all', I18n.t('All accounts'))}${accounts.map((a) => opt(a.id, a.label || a.email, true)).join('')}</select>` : ''}
        <label class="as-label" for="as-where">${esc(I18n.t('Search in'))}</label>
        <select class="as-ctl" id="as-where"></select>
        <div class="as-checks">
          ${check('attachment', 'With attachment')}${check('unread', 'Unread only')}${check('starred', 'Starred only')}
        </div>
      </div>
      <div class="as-foot">
        <button type="button" class="link-btn" id="as-reset">${esc(I18n.t('Reset'))}</button>
        <span class="spacer"></span>
        <button type="button" class="link-btn" id="as-filter">${esc(I18n.t('Create filter'))}</button>
        <button type="button" class="send-btn" id="as-submit">${esc(I18n.t('Search mail now'))}</button>
      </div>`;
  }

  const pickedAccount = () => $p('#as-account')?.value || state.currentAccount;

  /** The places to search in: this view, the ones every account has, and — once
   *  a single account is picked — its own folders. `value` stays selected even
   *  if nothing here knows it (typed by hand, or a folder of another account). */
  async function fillWhere(value) {
    const seq = ++folderSeq;
    const id = pickedAccount();
    const paint = (folders) => {
      const account = state.accounts.find((a) => a.id === id);
      const here = id === state.currentAccount && !String(state.currentFolder).startsWith('__') ? listTitleInfo().title
        : id === state.currentAccount && state.currentFolder === '__SENT__' ? I18n.t('All sent')
          : I18n.t(id === 'all' ? 'All inboxes' : 'Inbox');
      const pathsOf = (v) => SearchSyntax.resolveFolders(SearchSyntax.splitFolderTerms(v).terms, folders || [], account).paths;
      const places = PLACES.filter(([v]) => !folders || pathsOf(v).length);
      // Sent, Trash and the like are on offer above already, by their usual name.
      const listed = new Set(places.filter(([v]) => !/^in:(all|anywhere)$/.test(v)).flatMap(([v]) => pathsOf(v)));
      const own = (folders || []).filter((f) => !f.system && !f.hidden && !f.path.includes('"') && !listed.has(f.path))
        .map((f) => [`in:"${f.path}"`, f.path]);
      const sel = $p('#as-where');
      sel.innerHTML = opt('', I18n.t('This view: {name}').replace('{name}', here), true)
        + places.map(([v, label]) => opt(v, I18n.t(label))).join('')
        + (own.length ? `<optgroup label="${escAttr(I18n.t('Folders'))}">${own.map(([v, label]) => opt(v, label, true)).join('')}</optgroup>` : '');
      if (value && ![...sel.options].some((o) => o.value === value)) {
        sel.insertAdjacentHTML('beforeend', opt(value, SearchSyntax.splitFolderTerms(value).terms.map((t) => t.text).join(', '), true));
      }
      sel.value = value;
    };
    paint(id === 'all' ? null : foldersOf(id));
    if (id === 'all' || foldersOf(id)) return;
    const folders = await ensureFolders(id);
    // Chosen meanwhile: keep that. Closed, or another account: not ours to paint.
    if (panel && seq === folderSeq) { value = $p('#as-where').value; paint(folders); }
  }

  const FIELDS = ['from', 'to', 'subject', 'words', 'not', 'sizeOp', 'size', 'sizeUnit', 'period', 'date', 'after', 'before', 'where'];
  const CHECKS = ['attachment', 'unread', 'starred'];

  function readForm() {
    const f = {};
    for (const k of FIELDS) f[k] = $p('#as-' + k).value;
    for (const k of CHECKS) f[k] = $p('#as-' + k).checked;
    return f;
  }

  function writeForm(f) {
    for (const k of FIELDS) if (k !== 'where') $p('#as-' + k).value = f[k];
    if (I18n.lang() !== 'en') $p('#as-size').value = f.size.replace('.', ','); // sizeText() reads both
    for (const k of CHECKS) $p('#as-' + k).checked = f[k];
    fillWhere(f.where);
    refresh();
  }

  /** What follows from the values: which date fields apply, the days they come
   *  to, and whether anything here could become a filter. */
  function refresh() {
    const f = readForm();
    $p('#as-around').hidden = f.period === 'custom';
    $p('#as-range').hidden = f.period !== 'custom';
    const note = $p('#as-period-note');
    const days = periodDays(f);
    const say = (iso) => fromIso(iso).toLocaleDateString(I18n.lang(), { day: 'numeric', month: 'short', year: 'numeric' });
    note.textContent = f.period === 'custom' || !days ? ''
      : I18n.t('{from} to {to}, both days included').replace('{from}', say(days.after)).replace('{to}', say(days.before));
    note.hidden = !note.textContent;
    const bad = !!f.size.trim() && !sizeText(f);
    $p('#as-size').setAttribute('aria-invalid', String(bad));
    if (!bad) $p('#as-size-error').hidden = true;
    const account = state.accounts.find((a) => a.id === pickedAccount());
    $p('#as-filter').disabled = !formToRules(f).rules.length || !!account?.shared;
    return { f, bad };
  }

  function place() {
    if (!panel) return;
    const sheet = isSheet();
    panel.classList.toggle('as-sheet', sheet);
    scrim.hidden = !sheet;
    if (sheet) { panel.removeAttribute('style'); return; }
    const r = box().closest('.search').getBoundingClientRect();
    if (!r.width) return close({ focus: false }); // the list is not on screen any more
    const width = Math.min(Math.max(r.width, 560), innerWidth - 16);
    panel.style.width = `${width}px`;
    panel.style.left = `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`;
    panel.style.top = `${r.bottom + 6}px`;
    panel.style.maxHeight = `${Math.max(200, innerHeight - r.bottom - 14)}px`;
  }

  function open() {
    if (panel || !requireAccount()) return;
    scrim = document.createElement('div');
    scrim.className = 'as-scrim';
    panel = document.createElement('div');
    panel.className = 'as-panel';
    panel.id = 'search-filters';
    panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', String(isSheet()));
    panel.setAttribute('aria-labelledby', 'as-title');
    panel.innerHTML = html();
    document.body.append(scrim, panel);
    place();

    if ($p('#as-account')) $p('#as-account').value = activeAccounts().some((a) => a.id === state.currentAccount) ? state.currentAccount : 'all';
    const query = box().value.trim();
    // Nothing typed yet: the whole mailbox, which is what a search with options
    // is usually after. Otherwise what is there, including no folder at all.
    const form = !query ? { ...EMPTY, where: 'in:all' } : query === written.query ? written.form : parseToForm(query);
    // Typed without a folder, a search goes through all of them.
    const wide = query && !form.where && state.searchScope !== 'here' && state.currentFolder !== '__SENT__' && [null, 'mailbox'].includes(state.searchScopeUsed);
    writeForm(wide ? { ...form, where: 'in:all' } : form);

    Compose.attachRecipients($p('#as-from'), { search: true });
    Compose.attachRecipients($p('#as-to'), { search: true });
    panel.addEventListener('input', refresh);
    $p('#as-date').addEventListener('change', () => {
      if ($p('#as-date').value && !$p('#as-period').value) { $p('#as-period').value = '1d'; refresh(); }
    });
    $p('#as-account')?.addEventListener('change', () => {
      // A folder path belongs to the account it was picked from.
      const v = $p('#as-where').value;
      fillWhere(/^in:"/.test(v) ? 'in:all' : v);
    });
    $p('#as-close').addEventListener('click', () => close());
    scrim.addEventListener('click', () => close());
    $p('#as-reset').addEventListener('click', () => { writeForm({ ...EMPTY, where: 'in:all' }); $p('#as-from').focus(); });
    $p('#as-filter').addEventListener('click', createFilter);
    $p('#as-submit').addEventListener('click', submit);
    panel.addEventListener('keydown', onKeydown);
    document.addEventListener('mousedown', onOutside, true);
    addEventListener('resize', place);
    button().setAttribute('aria-expanded', 'true');
    // On a phone the focus would bring up the keyboard over half the sheet.
    (isSheet() ? panel : $p('#as-from')).focus();
  }

  function close({ focus = true } = {}) {
    if (!panel) return;
    const within = panel.contains(document.activeElement);
    document.removeEventListener('mousedown', onOutside, true);
    removeEventListener('resize', place);
    if (within) document.activeElement.blur(); // takes the contact suggestions with it
    panel.remove();
    scrim.remove();
    panel = scrim = null;
    button().setAttribute('aria-expanded', 'false');
    if (focus) button().focus({ preventScroll: true });
  }

  function onOutside(e) {
    if (panel.contains(e.target) || button().contains(e.target) || e.target === scrim) return;
    if (e.target.closest?.('.contact-suggest, .ctx-menu, .ctx-menu-backdrop, .dialog-backdrop')) return;
    close({ focus: false });
  }

  function onKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); submit(); return; }
    if (e.key !== 'Tab') return;
    const items = [...panel.querySelectorAll('input, select, button')].filter((x) => !x.disabled && x.offsetParent);
    const at = items.indexOf(document.activeElement);
    if (e.shiftKey ? at <= 0 : at === items.length - 1) { e.preventDefault(); items[e.shiftKey ? items.length - 1 : 0].focus(); }
  }

  async function submit() {
    const { f, bad } = refresh();
    if (bad) { $p('#as-size-error').hidden = false; $p('#as-size').focus(); return; }
    const query = formToQuery(f);
    const account = pickedAccount();
    written = { query, form: f };
    close();
    // Leaving a view clears its search, so the query goes in afterwards. The
    // calendar, Today, Scheduled and so on are no mailbox to search in.
    if (account !== state.currentAccount) await switchAccount(account, 'INBOX', { query });
    else if (String(state.currentFolder).startsWith('__') && state.currentFolder !== '__SENT__') await openFolder('INBOX', { query });
    box().value = query;
    updateSearchClearBtn();
    await runSearch(f.where ? 'folder' : 'here');
  }

  async function createFilter() {
    const { f, bad } = refresh();
    if (bad) { $p('#as-size-error').hidden = false; $p('#as-size').focus(); return; }
    const { rules, dropped } = formToRules(f);
    const account = pickedAccount();
    close({ focus: false });
    await Settings.newFilterFrom({
      accountId: account === 'all' ? null : account, everyAccount: account === 'all',
      name: rules.find((r) => r.op === 'contains')?.value || '', rules,
    });
    if (dropped.length) toast(`${I18n.t('A filter has no condition for:')} ${dropped.join(', ')}`, 7000);
  }

  function init({ search }) {
    runSearch = search;
    button()?.addEventListener('click', () => (panel ? close() : open()));
  }

  return { init, open, close, isOpen, parseToForm, formToQuery, formToRules };
})();
