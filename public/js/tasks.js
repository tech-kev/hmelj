// Hmelj — the background tasks on screen: a small pill that says something is
// being worked on, and a panel listing every task with its progress, its
// result and what can be done about it (stop, try again, undo).
//
// The work itself happens on the server (server/jobs.js) and goes on when this
// tab is closed; everything here is a view of it. Progress arrives as `job`
// events over the app's one event stream (app.js#connectEvents → onEvent), and
// a slow poll stands in while a task runs and that stream is silent.
//
// Nothing in here ever blocks: no dialog waits for a task, and the pill never
// takes the focus.
const Tasks = (() => {
  const ACTIVE = new Set(['queued', 'running']);
  const FADE_MS = 15000;     // how long a finished task keeps the pill up
  const POLL_MS = 5000;
  const SILENCE_MS = 8000;   // no event for this long while a task runs -> ask
  const DETAIL_MS = 2000;    // re-read of an open details list, at most
  const SEEN_KEY = 'hmelj-tasks-seen';

  const jobs = new Map();     // id -> the server's public view
  const locals = new Map();   // id -> { title, done, total, onCancel }: still being prepared in this tab
  const finishedAt = new Map(); // id -> when it finished before this tab's eyes
  const details = new Map();  // id -> { senders, at, loading }
  const expanded = new Set();
  let panelOpen = false;
  let lastNews = 0;
  let localSeq = 0;
  let pill = null, panel = null;

  const esc = (s) => { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML.replace(/"/g, '&quot;'); };
  const num = (n) => (Number(n) || 0).toLocaleString(I18n.lang());
  /** I18n.t with {placeholders}. */
  const tr = (key, vars = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, () => v), I18n.t(key));

  /* ---------- words ---------- */

  const box = (path) => (/^inbox$/i.test(path || '') ? I18n.t('Inbox') : path || '');
  /** As the folder list calls it ("Archiv"), once that is loaded. */
  const nameIn = (accountId, path) => {
    const list = folderCache.get(accountId) || [];
    const f = list.find((x) => x.path === path);
    return f ? folderPathLabel(f, list) : box(path);
  };
  /** Archived out of a search: what was in the Archive before (app.js#inArchiveText). */
  const already = (job) => { const n = (job.params?.already || 0) + (job.already || 0); return n ? inArchiveText(n) : ''; };
  const isUnread = (p) => (p.remove || []).includes('\\Seen');
  function title(job) {
    const p = job.params || {};
    const n = num(p.count || job.total);
    if (job.type === 'unsubscribe') {
      const del = p.deleteMode && p.deleteMode !== 'none';
      if (del && p.archive) {
        return p.senders === 1 && p.name ? tr('Unsubscribe from {name} and archive the mail', { name: p.name })
          : tr('Unsubscribe from {n} newsletters and archive their mail', { n: num(p.senders || job.total) });
      }
      if (p.senders === 1 && p.name) return tr(del ? 'Unsubscribe from {name} and delete the mail' : 'Unsubscribe from {name}', { name: p.name });
      return tr(del ? 'Unsubscribe from {n} newsletters and delete their mail' : 'Unsubscribe from {n} newsletters', { n: num(p.senders || job.total) });
    }
    if (job.type === 'filters') return tr('Run filters over “{folder}”', { folder: nameIn(job.accountId, p.folder) });
    if (job.type === 'folders') return tr('Delete the subfolders of “{folder}”', { folder: nameIn(job.accountId, p.folder) });
    if (job.type === 'read') return tr(p.below ? 'Mark “{folder}” and its subfolders as read' : 'Mark “{folder}” as read', { folder: nameIn(job.accountId, p.folder) });
    if (p.undo) return tr('Put {n} messages back', { n });
    if (p.whole) return tr('Empty the folder “{folder}”', { folder: box(p.folder) });
    if (p.senders === 1 && p.name) return tr(p.op === 'move' ? 'Archive the mail of {name}' : 'Delete the mail of {name}', { name: p.name });
    if (p.senders) return tr(p.op === 'move' ? 'Archive the mail of {n} senders' : 'Delete the mail of {n} senders', { n: num(p.senders) });
    if (p.archive && !p.count) return tr('Archive old messages from “{folder}”', { folder: box(p.folder) });
    if (p.op === 'move') return p.archive ? tr('Archive {n} messages', { n }) : tr('Move {n} messages to “{folder}”', { n, folder: box(p.target) });
    if (p.op === 'flags') return tr(isUnread(p) ? 'Mark {n} messages as unread' : 'Mark {n} messages as read', { n });
    return tr('Delete {n} messages', { n });
  }

  /** The unsubscribe result in words: "12 unsubscribed · 3 need their website". */
  function outcome(job) {
    const c = job.counts || {};
    return [
      c.ok ? tr('{n} unsubscribed', { n: num(c.ok) }) : '',
      c.already ? tr('{n} already unsubscribed', { n: num(c.already) }) : '',
      c.website ? tr('{n} only on their website', { n: num(c.website) }) : '',
      c.failed ? tr('{n} failed', { n: num(c.failed) }) : '',
      job.deleted ? tr('{n} messages deleted', { n: num(job.deleted) }) : '',
      job.archived ? tr('{n} messages archived', { n: num(job.archived) }) : '',
      job.deleteFailed ? tr(job.params?.archive ? '{n} messages could not be archived' : '{n} messages could not be deleted', { n: num(job.deleteFailed) }) : '',
    ].filter(Boolean).join(' · ');
  }

  /** What the filters did: "312 moved · 4 deleted". Whatever else they changed
   *  (stars, read marks, copies) is only in the first number. */
  function filtered(job) {
    const only = (job.moved || 0) + (job.deleted || 0) === job.matched;
    return [
      job.matched && !only ? tr('{n} affected', { n: num(job.matched) }) : '',
      job.moved ? tr('{n} moved', { n: num(job.moved) }) : '',
      job.deleted ? tr('{n} deleted', { n: num(job.deleted) }) : '',
      job.failed ? tr('{n} failed', { n: num(job.failed) }) : '',
    ].filter(Boolean).join(' · ');
  }

  /** Deleting subfolders: how much mail was moved out of them. */
  const rescued = (job) => (job.moved ? tr('{n} messages moved', { n: num(job.moved) }) : '');

  const progressOf = (j) => (j.total ? Math.min(100, Math.round((((j.done || 0) + (j.failed || 0)) / j.total) * 100)) : null);

  function subline(job) {
    const filters = job.type === 'filters';
    const folders = job.type === 'folders';
    const count = tr(filters ? '{n} of {total} checked' : folders ? '{n} of {total} folders' : '{n} of {total}', { n: num((job.done || 0) + (job.failed || 0)), total: num(job.total) });
    if (job.status === 'queued') return I18n.t('Waiting for the task before it');
    if (job.status === 'running') {
      const head = job.cancelling ? I18n.t('Stopping…') : (job.total ? count : I18n.t('Preparing…'));
      const rest = job.type === 'unsubscribe' ? outcome(job) : filters ? filtered(job) : [folders ? rescued(job) : '', job.failed ? tr('{n} failed', { n: num(job.failed) }) : ''].filter(Boolean).join(' · ');
      return [head, rest].filter(Boolean).join(' · ');
    }
    const result = job.type === 'unsubscribe' ? outcome(job)
      : filters ? (job.total ? [tr('{n} checked', { n: num((job.done || 0) + (job.failed || 0)) }), filtered(job) || I18n.t('no message matched')].join(' · ') : '')
      : [job.done ? tr(folders ? '{n} folders deleted' : '{n} done', { n: num(job.done) }) : '', folders ? rescued(job) : '', job.failed ? tr('{n} failed', { n: num(job.failed) }) : '', already(job)].filter(Boolean).join(' · ');
    const undone = job.undone ? I18n.t('Undone') : '';
    if (job.status === 'cancelled') return [tr('Stopped after {n} of {total}', { n: num((job.done || 0) + (job.failed || 0)), total: num(job.total) }), job.type === 'unsubscribe' ? result : filters ? filtered(job) : '', undone].filter(Boolean).join(' · ');
    if (job.status === 'interrupted') return [I18n.t('Interrupted by a server restart'), count, undone].filter(Boolean).join(' · ');
    if (job.status === 'failed') return [I18n.t('Failed'), job.error ? I18n.t(job.error) : '', result, undone].filter(Boolean).join(' · ');
    return [result || I18n.t('Nothing to do'), undone].filter(Boolean).join(' · ');
  }

  /** Something the person has to do or should know about. */
  const needsYou = (j) => !ACTIVE.has(j.status)
    && (j.status === 'failed' || j.status === 'interrupted' || j.failed > 0 || j.deleteFailed > 0 || (j.counts?.website || 0) > 0);
  const canRetry = (j) => !j.undone && (['failed', 'interrupted', 'cancelled'].includes(j.status) || (j.status === 'done' && j.failed > 0));

  /* ---------- "seen", per device ---------- */

  function seenIds() { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); } }
  function markSeen() {
    const ids = [...jobs.values()].filter((j) => !ACTIVE.has(j.status)).map((j) => j.id);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(ids)); } catch { /* private mode: it just stays */ }
  }

  /* ---------- data ---------- */

  // The finished tasks one "Undo" stands for. Running the filters over all
  // inboxes, or deleting across accounts, is one act but a task per account, and
  // they end within seconds of each other: with a toast each, the last one took
  // the Undo of the others off the screen.
  const OFFER_MS = 9000;
  let offer = null; // { jobs: Map(id -> job), putBack, timer }

  /** Takes a finished task into the Undo on screen, or starts one. False when
   *  there is nothing to undo, and no Undo on screen that has to stay. */
  function offerUndo(job) {
    const putBack = !!job.params?.undo;
    // What put messages back never shares an Undo with what moved them: that
    // would move the one half back out again. The panel has both.
    if (offer && putBack && !offer.putBack) return true;
    if (offer && offer.putBack !== putBack) { clearTimeout(offer.timer); offer = null; }
    if (!offer && !job.undoable) return false;
    offer ||= { jobs: new Map(), putBack, timer: null };
    const mine = offer;
    mine.jobs.set(job.id, job);
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => { if (offer === mine) offer = null; }, OFFER_MS + 500);
    const all = [...mine.jobs.values()];
    const count = num(all.reduce((n, j) => n + (j.undoable || 0), 0));
    const text = all.length > 1 ? (putBack ? `${I18n.t('Messages restored')} (${count})` : `${tr('{n} tasks done', { n: num(all.length) })} · ${tr('{n} messages', { n: count })}`)
      : job.type === 'filters' ? `${title(job)} — ${subline(job)}`
      : [`${title(job)} — ${I18n.t('Done')}`, already(job)].filter(Boolean).join(' · ');
    toast(text, OFFER_MS, async () => {
      clearTimeout(mine.timer);
      if (offer === mine) offer = null;
      // Each on its own: one that cannot be put back must not keep the others.
      for (const j of all) if ((jobs.get(j.id) || j).undoable) await undo(j.id);
    }, I18n.t('Undo'));
    return true;
  }

  function finished(job) {
    finishedAt.set(job.id, Date.now());
    setTimeout(paint, FADE_MS + 50);
    if (panelOpen) return;
    const tail = needsYou(job) || job.type === 'unsubscribe';
    if (job.status === 'cancelled') return toast(I18n.t('Task stopped'), 5000, () => open(job.id), I18n.t('Show'));
    if (!tail && offerUndo(job)) return undefined;
    if (job.type === 'filters' && !tail) return toast(`${title(job)} — ${subline(job)}`, 9000);
    if (job.type === 'unsubscribe') return toast(subline(job), 9000, () => open(job.id), I18n.t('Show'));
    if (job.type === 'read' && !tail) return toast(`${title(job)} — ${job.done ? tr('{n} messages marked', { n: num(job.done) }) : I18n.t('Nothing to do')}`, 5000);
    if (tail) return toast(`${title(job)} — ${subline(job)}`, 9000, () => open(job.id), I18n.t('Show'));
    toast([`${title(job)} — ${I18n.t('Done')}`, already(job)].filter(Boolean).join(' · '), 5000);
  }

  function take(job) {
    const was = jobs.get(job.id);
    jobs.set(job.id, job);
    if (was && ACTIVE.has(was.status) && !ACTIVE.has(job.status)) {
      finished(job);
      if (job.type === 'folders') subfoldersDeleted(job).catch(() => {});
      if (job.type === 'read') folderReadSettled(job);
    }
    Analytics.onJob?.(job, was);
    if (expanded.has(job.id)) loadDetails(job.id);
  }

  /** A `job` event from the server. */
  function onEvent(job) {
    if (!job?.id) return;
    lastNews = Date.now();
    take(job);
    paint();
  }

  /** The server's whole list — at start, after a reconnect, and as the poll. */
  async function load() {
    let list;
    try { list = (await API.jobs()).jobs || []; } catch { return; }
    lastNews = Date.now();
    const ids = new Set(list.map((j) => j.id));
    for (const id of [...jobs.keys()]) if (!ids.has(id)) { jobs.delete(id); expanded.delete(id); }
    for (const j of list) take(j);
    paint();
  }

  /** A task this tab has just started: on screen now, not at its first event. */
  function add(job) {
    if (!job?.id) return job;
    if (!jobs.has(job.id)) take(job);
    lastNews = Date.now();
    paint();
    return job;
  }

  /** Work this tab still has to do before the server can take over. */
  function local(text, { onCancel = null } = {}) {
    const id = `local-${++localSeq}`;
    locals.set(id, { title: text, done: 0, total: 0, onCancel });
    paint();
    return {
      progress(done, total) { const l = locals.get(id); if (l) { Object.assign(l, { done, total }); paint(); } },
      end() { locals.delete(id); paint(); },
    };
  }

  const activeCount = () => locals.size + [...jobs.values()].filter((j) => ACTIVE.has(j.status)).length;

  async function act(fn, failure) {
    try { const r = await fn(); if (r?.id) { jobs.delete(r.id); add(r); } return r; } catch (e) { toast(`${I18n.t(failure)}: ${I18n.t(e.message)}`, 6000); return null; }
  }
  const cancel = (id) => (locals.has(id) ? locals.get(id).onCancel?.() : act(() => API.jobCancel(id), 'Could not stop the task'));
  const retry = (id) => { finishedAt.delete(id); return act(() => API.jobRetry(id), 'Could not start the task again'); };
  async function undo(id) {
    if (await act(() => API.jobUndo(id), 'Could not undo')) {
      const j = jobs.get(id);
      if (j) jobs.set(id, { ...j, undone: true, undoable: 0 });
      paint();
    }
  }
  async function dismiss(id) {
    jobs.delete(id); expanded.delete(id); paint();
    try { await API.jobDismiss(id); } catch { load(); }
  }
  async function dismissAll() {
    for (const j of [...jobs.values()]) if (!ACTIVE.has(j.status)) { jobs.delete(j.id); expanded.delete(j.id); }
    paint();
    try { await API.jobsClear(); } catch { load(); }
  }

  /* ---------- details of one task ---------- */

  async function loadDetails(id) {
    const d = details.get(id) || {};
    if (d.loading) return;
    const wait = (d.at || 0) + DETAIL_MS - Date.now();
    d.loading = true;
    details.set(id, d);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try { d.senders = (await API.job(id)).senders || []; d.error = null; } catch (e) { d.error = e.message; }
    d.at = Date.now();
    d.loading = false;
    paint();
  }

  const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);
  const ORDER = { website: 0, failed: 1, sending: 2, ok: 3, already: 4 };

  function detailsHtml(job) {
    const out = [];
    for (const e of job.errors || []) out.push(`<p class="task-err">${esc([e.what, I18n.t(e.message || '')].filter(Boolean).join(': '))}</p>`);
    if (job.type !== 'unsubscribe') return out.join('');
    const d = details.get(job.id);
    if (!d?.senders) return out.join('') + `<p class="task-dim">${esc(d?.error ? I18n.t(d.error) : I18n.t('Loading…'))}</p>`;
    const rows = [...d.senders].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || String(a.name || a.address).localeCompare(String(b.name || b.address)));
    if (!rows.length) out.push(`<p class="task-dim">${esc(I18n.t('No sender has been handled yet.'))}</p>`);
    for (const s of rows) {
      const url = safeUrl(s.url);
      const text = {
        website: s.opened ? I18n.t('Unsubscribe page opened') : I18n.t('Can only be left on its website'),
        failed: `${I18n.t('Failed')}${s.error ? ': ' + I18n.t(s.error) : ''}`,
        sending: I18n.t('Unsubscribing…'),
        ok: I18n.t(s.method === 'mail' ? 'Unsubscribed by email' : 'Unsubscribed'),
        already: I18n.t('Was already unsubscribed'),
      }[s.status] || '';
      out.push(`<div class="task-sender" data-status="${esc(s.status)}">
        <span class="task-sender-who"><b title="${esc(s.address)}">${esc(s.name || s.address)}</b>
          <span>${esc(text)}${s.removed ? ' · ' + esc(I18n.t('mail deleted')) : ''}</span></span>
        ${url && (s.status === 'website' || s.status === 'failed') ? `<a class="btn-sm task-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-address="${esc(s.address)}">${esc(I18n.t('Open page'))}</a>` : ''}
      </div>`);
    }
    return out.join('');
  }

  /* ---------- drawing ---------- */

  function build() {
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'tasks-pill';
    pill.className = 'tasks-pill';
    pill.hidden = true;
    pill.setAttribute('aria-controls', 'tasks-panel');
    pill.setAttribute('aria-expanded', 'false');
    pill.setAttribute('data-no-i18n', '');
    pill.addEventListener('click', () => (panelOpen ? closePanel() : open()));

    panel = document.createElement('section');
    panel.id = 'tasks-panel';
    panel.className = 'tasks-panel';
    panel.hidden = true;
    panel.setAttribute('aria-label', I18n.t('Background tasks'));
    panel.setAttribute('data-no-i18n', '');
    panel.innerHTML = `<header class="tasks-head"><h2>${esc(I18n.t('Background tasks'))}</h2>
        <button type="button" class="link-btn" data-act="clear">${esc(I18n.t('Clear finished'))}</button>
        <button type="button" class="icon-btn" data-act="close" aria-label="${esc(I18n.t('Close'))}" title="${esc(I18n.t('Close'))}">${iconHtml('close')}</button></header>
      <ul class="tasks-list"></ul>
      <p class="tasks-none" hidden>${iconHtml('check')}<span>${esc(I18n.t('No background tasks. Large deletions, moves and unsubscribes show up here.'))}</span></p>`;
    panel.addEventListener('click', onPanelClick);
    panel.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault(); e.stopPropagation();
      closePanel(); if (!pill.hidden) pill.focus();
    });
    const host = document.getElementById('app') || document.body;
    host.append(panel, pill);
  }

  function onPanelClick(e) {
    const link = e.target.closest('a.task-link');
    const li = e.target.closest('.task');
    if (link && li) {
      // The page opens by itself; this only writes down that it did.
      API.jobOpened(li.dataset.id, link.dataset.address)
        .then(() => { const d = details.get(li.dataset.id); if (d) d.at = 0; loadDetails(li.dataset.id); Analytics.onOpened?.(link.dataset.address); })
        .catch(() => {});
      return;
    }
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const id = li?.dataset.id;
    if (b.dataset.act === 'close') closePanel();
    else if (b.dataset.act === 'clear') dismissAll();
    else if (b.dataset.act === 'cancel') cancel(id);
    else if (b.dataset.act === 'retry') retry(id);
    else if (b.dataset.act === 'undo') undo(id);
    else if (b.dataset.act === 'dismiss') dismiss(id);
    else if (b.dataset.act === 'details') {
      if (expanded.has(id)) expanded.delete(id);
      else { expanded.add(id); if (jobs.get(id)?.type === 'unsubscribe') loadDetails(id); }
      paint();
    }
  }

  const button = (act, label) => `<button type="button" class="btn-sm" data-act="${act}">${esc(I18n.t(label))}</button>`;

  /** One task as a view: what its row is made of, and the parts that move. */
  function rowOf(id, j, isLocal) {
    const active = isLocal || ACTIVE.has(j.status);
    const hasDetails = !isLocal && (j.type === 'unsubscribe' ? !!(j.done || j.failed || j.status !== 'queued') : (j.errors || []).length > 0);
    const icon = active ? null : needsYou(j) ? 'warning' : j.status === 'cancelled' ? 'close' : 'check';
    const acts = [
      hasDetails ? `<button type="button" class="btn-sm" data-act="details" aria-expanded="${expanded.has(id)}">${esc(I18n.t(expanded.has(id) ? 'Hide details' : 'Details'))}</button>` : '',
      active && !j.cancelling && (!isLocal || j.onCancel) ? button('cancel', 'Cancel') : '',
      !active && canRetry(j) ? button('retry', j.status === 'cancelled' || j.status === 'interrupted' ? 'Resume' : 'Try again') : '',
      !active && j.undoable ? button('undo', 'Undo') : '',
    ].filter(Boolean).join('');
    const label = !isLocal && (state.accounts || []).length > 1 ? j.accountLabel : '';
    const shell = `<div class="task-top">${icon ? iconHtml(icon, 'task-icon') : '<span class="list-spinner" aria-hidden="true"></span>'}
        <div class="task-text"><div class="task-title">${esc(isLocal ? j.title : title(j))}</div>
          ${label ? `<div class="task-account">${esc(label)}</div>` : ''}<div class="task-sub"></div></div>
        ${active ? '' : `<button type="button" class="icon-btn task-x" data-act="dismiss" aria-label="${esc(I18n.t('Remove from the list'))}" title="${esc(I18n.t('Remove from the list'))}">${iconHtml('close')}</button>`}</div>
      ${active ? '<div class="task-bar"><span></span></div>' : ''}
      ${acts ? `<div class="task-acts">${acts}</div>` : ''}
      <div class="task-details"${expanded.has(id) ? '' : ' hidden'}></div>`;
    return {
      id, shell, tone: icon === 'warning' ? 'warn' : active ? 'active' : 'done',
      sub: isLocal ? (j.total ? tr('Collecting messages… {n} of {total}', { n: num(j.done), total: num(j.total) }) : I18n.t('Preparing…')) : subline(j),
      pct: active ? progressOf(j) : null, details: expanded.has(id) && !isLocal ? detailsHtml(j) : '',
    };
  }

  /** Only what changed is touched: a row rebuilt on every progress event would
   *  take the button away between pressing and releasing it. */
  function paintPanel() {
    const list = panel.querySelector('.tasks-list');
    const order = { running: 0, queued: 1 };
    const rows = [
      ...[...locals].map(([id, l]) => rowOf(id, l, true)),
      ...[...jobs.values()].sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2)
        || (ACTIVE.has(a.status) ? a.createdAt - b.createdAt : (b.finishedAt || 0) - (a.finishedAt || 0))).map((j) => rowOf(j.id, j, false)),
    ];
    const have = new Map([...list.children].map((li) => [li.dataset.id, li]));
    rows.forEach((r, i) => {
      let li = have.get(r.id);
      have.delete(r.id);
      if (!li) { li = document.createElement('li'); li.className = 'task'; li.dataset.id = r.id; }
      if (li._shell !== r.shell) {
        const focused = li.contains(document.activeElement) ? document.activeElement.dataset.act : null;
        li.innerHTML = r.shell; li._shell = r.shell; li._details = null;
        if (focused) li.querySelector(`[data-act="${focused}"]`)?.focus();
      }
      li.dataset.tone = r.tone;
      const sub = li.querySelector('.task-sub');
      if (sub.textContent !== r.sub) sub.textContent = r.sub;
      const bar = li.querySelector('.task-bar');
      if (bar) { bar.classList.toggle('unknown', r.pct == null); bar.firstElementChild.style.width = r.pct == null ? '' : `${r.pct}%`; }
      if (li._details !== r.details) { li.querySelector('.task-details').innerHTML = r.details; li._details = r.details; }
      if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
    });
    for (const li of have.values()) li.remove();
    panel.querySelector('.tasks-none').hidden = rows.length > 0;
    panel.querySelector('[data-act="clear"]').hidden = ![...jobs.values()].some((j) => !ACTIVE.has(j.status));
  }

  function paintPill() {
    const running = [...locals.values(), ...[...jobs.values()].filter((j) => ACTIVE.has(j.status))];
    const seen = seenIds();
    const attention = [...jobs.values()].filter((j) => needsYou(j) && !seen.has(j.id));
    const fresh = [...jobs.values()].filter((j) => Date.now() - (finishedAt.get(j.id) || 0) < FADE_MS)
      .sort((a, b) => finishedAt.get(b.id) - finishedAt.get(a.id))[0];
    let tone = null, text = '', pct = null;
    if (running.length) {
      tone = 'active';
      const known = running.filter((j) => j.total);
      const total = known.reduce((n, j) => n + j.total, 0);
      pct = total ? Math.min(100, Math.round((known.reduce((n, j) => n + (j.done || 0) + (j.failed || 0), 0) / total) * 100)) : null;
      const one = running[0];
      text = running.length > 1 ? tr('{n} tasks running', { n: running.length }) : (one.type ? title(one) : one.title);
    } else if (attention.length) {
      tone = 'warn';
      text = attention.length > 1 ? tr('{n} tasks need a look', { n: attention.length }) : I18n.t('One task needs a look');
    } else if (panelOpen) { tone = 'done'; text = I18n.t('Background tasks'); }
    else if (fresh) { tone = 'done'; text = I18n.t(fresh.status === 'cancelled' ? 'Task stopped' : 'Done'); }
    const show = !!tone;
    pill.hidden = !show;
    document.body.classList.toggle('has-tasks', show);
    const hint = document.getElementById('user-menu-tasks');
    if (hint) hint.textContent = running.length ? num(running.length) : '';
    if (!show) return;
    if (pill.dataset.tone !== tone) {
      pill.dataset.tone = tone;
      pill.innerHTML = `${tone === 'active' ? '<span class="tasks-ring" aria-hidden="true"></span>' : iconHtml(tone === 'warn' ? 'warning' : 'check')}<span class="tasks-pill-text"></span><span class="tasks-pill-pct"></span>`;
    }
    pill.querySelector('.tasks-pill-text').textContent = text;
    pill.querySelector('.tasks-pill-pct').textContent = pct == null ? '' : `${pct} %`;
    const ring = pill.querySelector('.tasks-ring');
    if (ring) { ring.classList.toggle('unknown', pct == null); ring.style.setProperty('--pct', pct ?? 25); }
    pill.setAttribute('aria-label', `${I18n.t('Background tasks')}: ${text}${pct == null ? '' : ` ${pct} %`}`);
  }

  function paint() {
    if (!pill) return;
    if (panelOpen) { markSeen(); paintPanel(); }
    paintPill();
  }

  /* ---------- open / close ---------- */

  /** Show the list; `id` opens that task's details with it. */
  function open(id = null) {
    panelOpen = true;
    ViewUrl.sync();
    const job = id && jobs.get(id);
    if (job && (job.type === 'unsubscribe' || job.errors?.length)) { expanded.add(id); if (job.type === 'unsubscribe') loadDetails(id); }
    panel.hidden = false;
    pill.setAttribute('aria-expanded', 'true');
    paint();
    if (id) panel.querySelector(`.task[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }
  function closePanel() {
    if (!panelOpen) return;
    panelOpen = false;
    ViewUrl.sync();
    panel.hidden = true;
    pill.setAttribute('aria-expanded', 'false');
    paint();
  }

  function init() {
    if (pill) return;
    build();
    load();
    setInterval(() => {
      if (document.hidden || !Connection.isOnline()) return;
      if ([...jobs.values()].some((j) => ACTIVE.has(j.status)) && Date.now() - lastNews > SILENCE_MS) load();
    }, POLL_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && Connection.isOnline()) load(); });
    // The corner is the content's, not the window's: the rail and the folder
    // tree stay free, however wide they are.
    const content = document.getElementById('content');
    const place = () => document.body.style.setProperty('--tasks-left', innerWidth > 900 && content ? `${Math.round(content.getBoundingClientRect().left)}px` : '0px');
    if (content) new ResizeObserver(place).observe(content);
    place();
    // The toast is wider than its corner on a phone, and lives where the pill
    // does: while one is up, the pill makes room (app.css, body.toast-up).
    const t = document.getElementById('toast');
    if (t) new MutationObserver(() => document.body.classList.toggle('toast-up', !t.hidden)).observe(t, { attributes: true, attributeFilter: ['hidden'] });
  }

  return { init, load, onEvent, add, local, open, closePanel, isOpen: () => panelOpen, activeCount, title, undo };
})();
