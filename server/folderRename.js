// Hmelj — what else has to change when a folder gets a new path, or goes.
//
// A folder is known by its path everywhere: in the account's special folders,
// its hidden folders, mutes and notification schedules, in the filters that
// move mail into it, and in the snoozes that will bring mail back to it. The
// mail server knows about none of that, so after a rename (or a move, which is
// a rename to another parent) every one of them would go on naming a folder
// that no longer exists: filters fail, a mute is lost, and a snoozed message
// cannot find its way home.
import * as accounts from './accounts.js';
import * as snooze from './snooze.js';
import * as returned from './returned.js';
import { store } from './store.js';
import { currentUser } from './session.js';

/** `path` as it reads after `from` became `to` — for the folder itself and for
 *  everything below it. Anything else comes back unchanged. */
export function movedPath(path, from, to, delimiter = '/') {
  if (path === from) return to;
  if (delimiter && String(path).startsWith(from + delimiter)) return to + String(path).slice(from.length);
  return path;
}

const FOLDER_FIELDS = ['sentFolder', 'draftsFolder', 'trashFolder', 'junkFolder', 'archiveFolder', 'snoozeFolder'];
const FOLDER_MAPS = ['folderMutes', 'folderNotificationSchedules'];

/** The account fields that name the renamed folder, with their new values.
 *  Empty when none does. */
export function accountPatch(account, move) {
  const patch = {};
  for (const k of FOLDER_FIELDS) if (account[k] && move(account[k]) !== account[k]) patch[k] = move(account[k]);
  if ((account.hiddenFolders || []).some((p) => move(p) !== p)) patch.hiddenFolders = account.hiddenFolders.map(move);
  for (const k of FOLDER_MAPS) {
    const old = account[k] || {};
    if (Object.keys(old).some((p) => move(p) !== p)) patch[k] = Object.fromEntries(Object.entries(old).map(([p, v]) => [move(p), v]));
  }
  return patch;
}

/** The filters with their move and copy targets followed, or null when nothing
 *  changed. A filter for every account only counts when this is the only one:
 *  its folder may just as well be meant in another mailbox. */
export function movedFilters(filters, accountId, move, { onlyAccount = false } = {}) {
  let changed = false;
  const next = (filters || []).map((f) => {
    if (f.accountId ? f.accountId !== accountId : !onlyAccount) return f;
    if (!(f.actions || []).some((a) => ['move', 'copy'].includes(a.type) && a.value && move(a.value) !== a.value)) return f;
    changed = true;
    return { ...f, actions: f.actions.map((a) => (['move', 'copy'].includes(a.type) && a.value ? { ...a, value: move(a.value) } : a)) };
  });
  return changed ? next : null;
}

/**
 * What deleting a folder means on this account: `requests`, the folders to ask the
 * mail server to delete, in that order, and `gone`, every folder that is then gone.
 *
 * IMAP deletes one folder at a time and leaves the ones below it alone, JMAP refuses
 * while there are any: both need them deleted first, the deepest ones first of all.
 * Exchange and Microsoft take the whole branch along with the one request.
 */
export function planFolderDelete(account, folders, path, { subfolders = false } = {}) {
  const type = account?.type || 'imap';
  const d = (folders || []).find((f) => f.delimiter)?.delimiter || '/';
  const below = (folders || []).map((f) => f.path).filter((p) => p.startsWith(path + d))
    .sort((a, b) => b.split(d).length - a.split(d).length);
  const wholeBranch = type === 'ews' || type === 'graph';
  if (!below.length || (!subfolders && !wholeBranch)) return { requests: [path], gone: [path] };
  const special = FOLDER_FIELDS.map((k) => account?.[k]).filter(Boolean);
  if (below.some((p) => special.includes(p))) {
    throw Object.assign(new Error('A special folder of this account is inside that folder'), { status: 409 });
  }
  return { requests: wholeBranch ? [path] : [...below, path], gone: [...below, path] };
}

/** Sent, Trash, Archive and so on: by the account's settings or by what the server says. */
export const isSpecialFolder = (account, path, specialUse = null) => !!specialUse || FOLDER_FIELDS.some((k) => account?.[k] === path);

/**
 * "Delete all subfolders" of `path`: which ones, in the order they have to go, the
 * deepest first. `wanted` are the ones the person was shown and said yes to; one that
 * has turned up since stays.
 *
 * Only for IMAP and JMAP. Exchange and Microsoft do not delete a folder, they put it
 * in Deleted Items, which for a folder that already lies there means nothing happens.
 */
export function planSubfolderDelete(account, folders, path, wanted) {
  const refuse = (message, status) => { throw Object.assign(new Error(message), { status }); };
  if (!['imap', 'jmap'].includes(account?.type || 'imap')) refuse('This account cannot delete all subfolders at once', 400);
  if (String(path).toUpperCase() === 'INBOX') refuse('The subfolders of the Inbox can only be deleted one by one', 400);
  const d = (folders || []).find((f) => f.delimiter)?.delimiter || '/';
  const said = new Set(Array.isArray(wanted) ? wanted : []);
  const below = (folders || []).filter((f) => f.path.startsWith(path + d) && said.has(f.path));
  if (!below.length) refuse('There are no subfolders to delete', 400);
  if (below.some((f) => isSpecialFolder(account, f.path, f.specialUse))) refuse('A special folder of this account is inside that folder', 409);
  return { delimiter: d, paths: below.map((f) => f.path).sort((a, b) => b.split(d).length - a.split(d).length) };
}

/** A deleted folder takes its mute, its schedule and its place among the hidden
 *  ones with it: they would mark the account as partly silenced with no folder
 *  left to lift that on. Returns the changed account fields, as below. */
export function forgetFolder(accountId, path) {
  const viewerKey = currentUser().viewerKey || currentUser().userKey;
  if (!accounts.isOwnAccount(viewerKey, accountId)) return {};
  const account = accounts.getAccount(accountId) || {};
  const patch = {};
  if ((account.hiddenFolders || []).includes(path)) patch.hiddenFolders = account.hiddenFolders.filter((p) => p !== path);
  for (const k of FOLDER_MAPS) {
    if (account[k]?.[path] === undefined) continue;
    const { [path]: _gone, ...rest } = account[k];
    patch[k] = rest;
  }
  if (Object.keys(patch).length) accounts.updateAccountFields(accountId, patch);
  return patch;
}

/** Runs all of it for the current request's account. Returns the account
 *  fields that changed, for the page's own copy of the account. */
export function followRename(accountId, from, to, delimiter) {
  const move = (p) => movedPath(p, from, to, delimiter);
  const viewerKey = currentUser().viewerKey || currentUser().userKey;
  snooze.folderMoved(accountId, move);
  returned.folderMoved(accountId, move);
  // The rest belongs to the account's owner, who is also the only one the app
  // lets rename a folder.
  if (!accounts.isOwnAccount(viewerKey, accountId)) return {};
  const patch = accountPatch(accounts.getAccount(accountId) || {}, move);
  if (Object.keys(patch).length) accounts.updateAccountFields(accountId, patch);
  const filters = movedFilters(store.getFilters(), accountId, move, { onlyAccount: accounts.listAccounts().length === 1 });
  if (filters) store.saveFilters(filters);
  return patch;
}
