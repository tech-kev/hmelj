// Hmelj — "Run filters" in the user menu: which filters, over which folder.
//
// Filters look at new mail by themselves. Running them by hand is for the mail
// that was there before the filter was, and it moves, deletes or forwards for
// real — so it says what is about to happen and asks first, instead of going
// over the open folder at a click.
//
// Two reaches: the newest 200 messages, while the dialog waits, or everything in
// the folder, as a background task (js/tasks.js). The second leaves out filters
// that forward or answer: over years of old mail that is a mass mailing. The
// server skips them as well (server/bulkJobs.js#startFilters).
/* global $, state, esc, escAttr, activeAccounts, ensureFolders, folderPathLabel,
   loadMessages, loadFolders, isInArchive, Dialog, Settings, API, I18n, Tasks, toast */
const RunFilters = (() => {
  const ALL = 'all';
  const SEP = '\u001f'; // between account id and folder path; in neither of them
  const t = (key, vars = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, () => v), I18n.t(key));

  /** The enabled filters that apply to one account, or to any of `accounts`. */
  const applying = (filters, accounts) => filters.filter((f) => f.enabled && (!f.accountId || accounts.some((a) => a.id === f.accountId)));

  /** Where the dialog starts: the folder on screen, if it is one of a mailbox
   *  (not a search, "Today", the outbox …), else that account's Inbox. */
  function startPlace(accounts, folders, account, folder) {
    if (accounts.length > 1 && !accounts.some((a) => a.id === account)) return ALL;
    const a = accounts.find((x) => x.id === account) || accounts[0];
    const known = (folders.get(a.id) || []).some((f) => f.path === folder && !f.system);
    return a.id + SEP + (known ? folder : 'INBOX');
  }

  /** What to ask the server for: one run per account, each with only the picked
   *  filters that belong there. Accounts none of them applies to are left out. */
  function plan(place, accounts, filters, picked) {
    const [accountId, path] = place.split(SEP);
    return (place === ALL ? accounts : accounts.filter((a) => a.id === accountId))
      .map((account) => ({ account, folder: place === ALL ? 'INBOX' : path, ids: applying(filters, [account]).filter((f) => picked.has(f.id)).map((f) => f.id) }))
      .filter((run) => run.ids.length);
  }

  const does = (f, ...types) => (f.actions || []).some((x) => types.includes(x.type));
  const sendsMail = (f) => does(f, 'redirect', 'reply');

  /** Mails, not hits: two filters can catch the same one. */
  function tally(applied) {
    const failed = new Set(applied.filter((x) => x.failed).map((x) => x.uid));
    return { mails: new Set(applied.map((x) => x.uid)).size - failed.size, failed: failed.size };
  }

  const summary = ({ mails, failed, unreachable }) => [
    mails === 1 ? t('Filters run: 1 message affected') : mails ? t('Filters run: {n} messages affected', { n: mails.toLocaleString(I18n.lang()) }) : t('Filters run: no message matched'),
    failed ? t('{n} failed, see Settings › Log', { n: failed }) : '',
    unreachable.length ? t('not reachable: {names}', { names: unreachable.join(', ') }) : '',
  ].filter(Boolean).join(' · ');

  async function noFilters(any) {
    const go = await Dialog.choose('', {
      title: I18n.t('Run filters'),
      bodyHtml: `<p class="dialog-message">${esc(t('Filters sort your mail by themselves: move the newsletter to a folder, star what the boss writes. Here you run them over mail that has already arrived.'))}</p>
        <p class="dialog-message">${esc(t(any ? 'All your filters are switched off.' : 'You have no filters yet.'))}</p>`,
      buttons: [{ label: I18n.t(any ? 'Open filters' : 'Create a filter'), value: 'go', primary: true }],
    });
    if (go) Settings.open('filters');
  }

  /** One task per mailbox; the panel shows them from here on. */
  async function startTasks(runs) {
    const refused = [];
    for (const run of runs) {
      try { Tasks.add(await API.runFiltersOverAll(run.folder, run.account.id, run.ids)); } catch (e) { refused.push([run.account.label, I18n.t(e.message)]); }
    }
    if (refused.length === runs.length) throw new Error(refused[0][1]);
    if (refused.length) toast(refused.map((r) => r.join(': ')).join(' · '), 9000);
  }

  async function open() {
    const accounts = activeAccounts();
    let filters;
    try { filters = await API.filters(); } catch (e) { toast(I18n.t(e.message), 6000); return; }
    const usable = applying(filters, accounts);
    if (!usable.length) return noFilters(filters.length > 0);
    const lists = await Promise.all(accounts.map((a) => ensureFolders(a.id)));
    const folders = new Map(accounts.map((a, i) => [a.id, lists[i]]));
    const start = startPlace(accounts, folders, state.currentAccount, state.currentFolder);

    const options = (a) => {
      const list = folders.get(a.id).filter((f) => !f.system);
      return (list.length ? list : [{ path: 'INBOX', name: 'INBOX' }]).map((f) => {
        const value = a.id + SEP + f.path;
        return `<option value="${escAttr(value)}"${value === start ? ' selected' : ''}>${esc(folderPathLabel(f, list))}</option>`;
      }).join('');
    };
    const chosen = new Map(); // filter id -> ticked by hand
    let running = null; // the dialog's root while it is up
    const place = (root) => root.querySelector('#rf-place').value;
    const overAll = (root) => root.querySelector('#rf-scope').value === 'all';
    const placeAccounts = (root) => (place(root) === ALL ? accounts : accounts.filter((a) => a.id === place(root).split(SEP)[0]));

    // Over the Archive the filters for archiving start ticked, elsewhere the others.
    const inArchive = (root) => { const [id, path] = place(root).split(SEP); return !!path && isInArchive(path, id); };
    const ticked = (root, f) => chosen.get(f.id) ?? (f.when === 'archive') === inArchive(root);

    const paint = (root) => {
      const here = applying(filters, placeAccounts(root));
      const name = (id) => accounts.find((a) => a.id === id)?.label || '';
      const off = (f) => overAll(root) && sendsMail(f);
      root.querySelector('#rf-list').innerHTML = here.map((f) => `<label class="rf-filter${off(f) ? ' rf-off' : ''}">
          <input type="checkbox" value="${escAttr(f.id)}"${off(f) ? ' disabled' : ticked(root, f) ? ' checked' : ''}>
          <span class="rf-name" data-no-i18n>${esc(f.name || I18n.t('New filter'))}</span>
          ${accounts.length > 1 ? `<span class="rf-acct" data-no-i18n>${esc(f.accountId ? name(f.accountId) : I18n.t('All accounts'))}</span>` : ''}
          ${f.when === 'archive' ? `<span class="rf-note">${esc(t('on archiving'))}</span>` : ''}
          ${sendsMail(f) ? `<span class="rf-note">${esc(t(off(f) ? 'sends mail, so not over all messages' : 'sends mail'))}</span>` : ''}
        </label>`).join('') || `<p class="set-hint">${esc(t('No filter that is switched on applies to this account.'))}</p>`;
      root.querySelector('#rf-all').hidden = boxes(root).length < 2;
      paintAll(root);
    };
    const boxes = (root) => [...root.querySelectorAll('.rf-filter input:not(:disabled)')];
    const paintAll = (root) => {
      const on = boxes(root).filter((b) => b.checked).length;
      root.querySelector('#rf-all').textContent = t(on === boxes(root).length ? 'Select none' : 'Select all');
      paintReach(root);
    };

    // How many messages a run over everything would check: asked for once per
    // place, of the mail server, since the cache only knows the newest.
    const counts = new Map(); // place -> number, null when nobody could say, or the promise
    const countOf = (root) => {
      const at = place(root);
      if (!counts.has(at)) {
        const boxesAt = at === ALL ? accounts.map((a) => [a.id, 'INBOX']) : [at.split(SEP)];
        counts.set(at, Promise.all(boxesAt.map(([id, path]) => API.folderStatus(path, id)))
          .then((all) => all.reduce((n, s) => n + s.total, 0)).catch(() => null)
          .then((n) => { counts.set(at, Number.isFinite(n) ? n : null); if (root.isConnected) paintReach(root); }));
      }
      return counts.get(at);
    };
    /** What is about to be gone through, and that something will be deleted. */
    const paintReach = (root) => {
      const all = overAll(root);
      const n = all ? countOf(root) : 0;
      const counting = n instanceof Promise;
      root.querySelector('#rf-reach').textContent = !all
        ? t('Only the newest 200 messages of a folder are checked. Whatever a filter does — move, delete, forward — happens right away.')
        : counting ? t('Counting the messages…')
          : [n === null ? t('All messages in the folder are checked.') : n === 1 ? t('1 message is checked.') : t('{n} messages are checked.', { n: n.toLocaleString(I18n.lang()) }),
            t('This goes on in the background, even when you close Hmelj, and can be stopped at any time.')].join(' ');
      const on = picked(root);
      const deleting = all ? usable.filter((f) => on.has(f.id) && does(f, 'delete')).map((f) => t('“{name}”', { name: f.name || I18n.t('New filter') })) : [];
      const warn = root.querySelector('#rf-warn');
      warn.hidden = !deleting.length;
      warn.textContent = deleting.length ? t('Careful: every message that matches {names} will be deleted.', { names: deleting.join(', ') }) : '';
      root.querySelector('.dialog-buttons .send-btn').disabled = counting;
    };
    const picked = (root) => new Set(boxes(root).filter((b) => b.checked).map((b) => b.value));

    let result = null;
    await Dialog.form(I18n.t('Run filters'), `
      <p class="dialog-message">${esc(t('Applies your filters to mail that is already in a folder. New mail is filtered by itself.'))}</p>
      <label class="dialog-label" for="rf-place">${esc(I18n.t('Folder'))}</label>
      <select id="rf-place" class="dialog-input" data-no-i18n>
        ${accounts.length > 1 ? `<option value="${ALL}"${start === ALL ? ' selected' : ''}>${esc(I18n.t('All inboxes'))}</option>${accounts.map((a) => `<optgroup label="${escAttr(a.label)}">${options(a)}</optgroup>`).join('')}` : options(accounts[0])}
      </select>
      <label class="dialog-label rf-scope-label" for="rf-scope">${esc(t('Which messages'))}</label>
      <select id="rf-scope" class="dialog-input" data-no-i18n>
        <option value="newest">${esc(t('Newest 200'))}</option>
        <option value="all">${esc(t('All messages in the folder'))}</option>
      </select>
      <div class="rf-head"><span class="dialog-label" id="rf-which">${esc(I18n.t('Filters'))}</span><button type="button" class="link-btn" id="rf-all" data-no-i18n></button></div>
      <div class="rf-list" id="rf-list" role="group" aria-labelledby="rf-which"></div>
      <p class="set-hint" id="rf-reach" aria-live="polite" data-no-i18n></p>
      <p class="rf-warn" id="rf-warn" role="alert" data-no-i18n hidden></p>`,
    {
      okLabel: I18n.t('Run'),
      onOpen: (root) => {
        running = root;
        paint(root);
        let archive = inArchive(root);
        root.querySelector('#rf-place').addEventListener('change', () => {
          if (archive !== inArchive(root)) { archive = !archive; chosen.clear(); }
          paint(root);
        });
        root.querySelector('#rf-scope').addEventListener('change', () => paint(root));
        root.querySelector('#rf-list').addEventListener('change', (e) => {
          chosen.set(e.target.value, e.target.checked);
          paintAll(root);
        });
        root.querySelector('#rf-all').addEventListener('click', () => {
          const on = !boxes(root).every((b) => b.checked);
          for (const b of boxes(root)) { b.checked = on; chosen.set(b.value, on); }
          paintAll(root);
        });
      },
      getValue: (root) => plan(place(root), accounts, filters, picked(root)),
      validate: (root) => (picked(root).size ? '' : t('Choose at least one filter.')),
      submit: async (runs) => {
        if (overAll(running)) return startTasks(runs);
        const ok = running.querySelector('.dialog-buttons .send-btn');
        const label = ok.textContent;
        ok.disabled = true;
        ok.textContent = t('Running…');
        const sum = { mails: 0, failed: 0, unreachable: [] };
        try {
          for (const run of runs) {
            try {
              const n = tally((await API.runFilters(run.folder, run.account.id, run.ids)).applied || []);
              sum.mails += n.mails;
              sum.failed += n.failed;
            } catch (e) {
              // One mailbox alone: the dialog stays and says why. Of several,
              // the others have been done, and the report names this one.
              if (runs.length === 1) throw new Error(I18n.t(e.message));
              sum.unreachable.push(run.account.label);
            }
          }
          result = sum;
        } finally { ok.disabled = false; ok.textContent = label; }
      },
    });
    if (!result) return;
    toast(summary(result), 6000);
    loadMessages();
    loadFolders();
  }

  return { open, applying, startPlace, plan, tally };
})();
