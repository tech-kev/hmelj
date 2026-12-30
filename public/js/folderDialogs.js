// Hmelj — the questions before a folder loses its mail: deleting it, deleting the
// folders in it, and emptying it. Asked from the sidebar's folder menu (app.js) and from Settings ›
// Folders (settings.js), and they have to say the same in both: how much goes, and
// what happens to the folders below.
const FolderDialogs = (() => {
  const SHOWN = 8;

  /** The folders inside `path`, at any depth, in the order they are listed. */
  function below(folders, path, delimiter = '/') {
    return (folders || []).filter((f) => f.path.startsWith(path + delimiter));
  }

  const escape = (s) => { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; };

  /** "Reisen, Reisen/2026 and 3 more" — relative to the folder in question. */
  function names(list, path, delimiter) {
    const all = list.map((f) => f.path.slice(path.length + delimiter.length));
    const rest = all.length - SHOWN;
    return all.slice(0, SHOWN).join(', ') + (rest > 0 ? ` ${I18n.t('and {n} more').replace('{n}', rest)}` : '');
  }

  /**
   * "Delete this folder?" Resolves to null for no, otherwise {subfolders}: whether
   * the ones below go as well.
   *
   * On IMAP that is a choice — the folder can go and its subfolders stay, which is
   * what used to happen without a word. Exchange, Microsoft and JMAP have no such
   * half: there a folder goes with everything in it, and the question says so.
   */
  async function confirmDelete({ account, path, folders, delimiter = '/', isProtected = () => false }) {
    const question = I18n.t('Delete the folder “{name}” and every message in it?').replace('{name}', () => path);
    const options = { okLabel: I18n.t('Delete'), danger: true };
    const title = I18n.t('Delete folder');
    const inside = below(folders, path, delimiter);
    if (!inside.length) return await Dialog.confirm(question, { ...options, title }) ? { subfolders: false } : null;

    const choice = (account?.type || 'imap') === 'imap';
    const special = inside.filter((f) => isProtected(f.path));
    if (special.length && !choice) {
      await Dialog.alert(I18n.t('This folder cannot be deleted: a special folder of the account is inside it ({name}).').replace('{name}', () => special[0].path), { title });
      return null;
    }
    const line = (text) => `<p class="fd-line">${escape(text)}</p>`;
    const list = names(inside, path, delimiter);
    const say = (text) => line(I18n.t(text).replace('{list}', () => list));
    let body = line(question);
    if (!choice) body += say('Its subfolders and their messages go with it: {list}');
    else if (special.length) body += say('Its subfolders stay: {list}');
    else {
      body += say('It has subfolders: {list}')
        + `<label class="fd-check"><input type="checkbox" id="fd-below"><span>${escape(I18n.t('Delete the subfolders and their messages too'))}</span></label>`
        + `<p class="set-hint">${escape(I18n.t('Otherwise the subfolders stay with their messages.'))}</p>`;
    }
    return Dialog.form(title, body, { ...options, getValue: (r) => ({ subfolders: !choice || !!r.querySelector('#fd-below')?.checked }) });
  }

  /** The folders "Delete all subfolders" would take, or none where it is not offered:
   *  as folderRename.js#planSubfolderDelete on the server, which has the last word. */
  function deletable({ account, path, folders, delimiter = '/', isProtected = () => false }) {
    if (!['imap', 'jmap'].includes(account?.type || 'imap') || String(path).toUpperCase() === 'INBOX') return [];
    const inside = below(folders, path, delimiter);
    return inside.some((f) => f.specialUse || isProtected(f.path)) ? [] : inside;
  }

  /** "Delete all subfolders?" of `path`, `inside` being them. Resolves to null for no,
   *  otherwise {keepMail}: whether their messages are moved to `path` first. */
  async function confirmDeleteBelow({ path, name = path, inside, delimiter = '/' }) {
    const n = (v) => v.toLocaleString(I18n.lang());
    const mails = inside.reduce((sum, f) => sum + (Number(f.total) || 0), 0);
    const fill = (text, count) => escape(I18n.t(text).replace('{n}', n(count)).replace('{name}', () => name));
    const body = `<p class="fd-line">${fill(inside.length === 1 ? 'Delete the one subfolder of “{name}”?' : 'Delete all {n} subfolders of “{name}”?', inside.length)}</p>`
      + `<p class="fd-line">${escape(names(inside, path, delimiter))}</p>`
      + (mails ? `<label class="fd-check"><input type="checkbox" id="fd-keep" checked><span>${fill(mails === 1 ? 'Keep the one message in them: move it to “{name}”' : 'Keep the {n} messages in them: move them to “{name}”', mails)}</span></label>`
        + `<p class="set-hint">${fill('Otherwise they are deleted permanently. What lies directly in “{name}” stays either way.', 0)}</p>` : '');
    return Dialog.form(I18n.t('Delete all subfolders'), body, { okLabel: I18n.t('Delete'), danger: true,
      getValue: (r) => ({ keepMail: r.querySelector('#fd-keep')?.checked !== false }) });
  }

  /** "Empty this folder?", with the number of messages that would be gone — asked of
   *  the mail server now, because the figure kept here can be minutes old. */
  async function confirmEmpty({ accountId, path, name = path }) {
    const total = await API.folderStatus(path, accountId).then((s) => s?.total, () => null);
    if (total === 0) { toast(I18n.t('This folder is already empty')); return false; }
    const text = !total ? I18n.t(`Permanently delete ALL messages in "${path}"?`)
      : I18n.t(total === 1 ? 'Permanently delete the one message in “{name}”?' : 'Permanently delete all {n} messages in “{name}”?')
        .replace('{n}', total.toLocaleString(I18n.lang())).replace('{name}', () => name);
    return Dialog.confirm(text, { title: I18n.t('Empty'), okLabel: I18n.t('Empty'), danger: true });
  }

  /** "1 message, 3 unread" for a folder's row in Settings. */
  function countText({ total, unseen }) {
    const n = (v) => Number(v || 0).toLocaleString(I18n.lang());
    return `${total === 1 ? I18n.t('1 message') : I18n.t('{n} messages').replace('{n}', n(total))}, ${I18n.t('{n} unread').replace('{n}', n(unseen))}`;
  }

  return { below, names, deletable, confirmDelete, confirmDeleteBelow, confirmEmpty, countText };
})();
if (typeof window !== 'undefined') window.FolderDialogs = FolderDialogs;
