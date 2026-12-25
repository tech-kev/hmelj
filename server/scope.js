// Hmelj — which of an account's folders "count" for what.
//
// Two closely-related but genuinely different questions used to be answered
// in three places that could disagree with each other:
//
//   1. "Which folders does the background poller sync?"  — was sync.js#isInScope
//   2. "Which folders' unread adds up to this account's badge?"
//                                          — was public/js/app.js#isUnifiedInboxScope
//   3. isLabelOverlapProne — copy-pasted verbatim into BOTH of the above
//
// Keeping (1) and (2) in different files (one server, one browser) meant they
// drifted: the server keyed its decision on `specialUse` + sentFolder, the
// client on `hidden` + sentFolder + draftsFolder. A server that doesn't report
// \Drafts therefore counted drafts in the badge while the unified list hid
// them — the badge and the list disagreeing about the same mailbox. Both now
// come from here, and the client no longer has an opinion at all (it reads
// GET /api/unread, see index.js).
//
// The two scopes are still deliberately different, just in one place where
// the difference is visible: syncing INCLUDES Sent (the unified Sent view
// needs it cached), counting EXCLUDES it (nobody wants a Sent badge).

// Folders that are never synced and never counted, under any provider.
const EXCLUDED_SPECIAL_USE = new Set(['\\Trash', '\\Junk', '\\Drafts', '\\All', '\\Flagged', '\\Important', '\\Archive']);

/**
 * Gmail specifically can show the SAME physical message under more than one
 * folder at once — a custom label doesn't remove a message from INBOX the
 * way filing it into a real folder does elsewhere, so summing unread across
 * "every folder" double-counts it (this is exactly what caused the "Gmail
 * Andrej: 4 unread, only 2 real" bug). No other provider we've seen does
 * this: a well-behaved IMAP server's folders are a strict, non-overlapping
 * tree, and so is Exchange's EWS folder tree — a message rule-filed into a
 * custom top-level folder (not nested under INBOX at all, which is the
 * normal place Outlook/Exchange puts them) has genuinely left INBOX, nothing
 * to double-count. Gated on this instead of applying the conservative
 * INBOX-only scope to everyone, which is what silently hid an Exchange
 * account's rule-filed subfolder (and would do the same on a plain
 * self-hosted IMAP server) even though nothing there was ambiguous.
 *
 * An EWS account has no `imap` block at all, so this is always false for one.
 */
export function isLabelOverlapProne(account) {
  return /(^|\.)gmail\.com$/i.test(account?.imap?.host || '');
}

/** INBOX itself, or one of its children — the conservative scope applied only
 * to label-overlap-prone providers (see above). */
function isInboxTree(folder) {
  const upper = (folder.path || '').toUpperCase();
  if (upper === 'INBOX') return true;
  const delim = (folder.delimiter || '/').toUpperCase();
  return upper.startsWith('INBOX' + delim);
}

/**
 * Does the background poller sync this folder? Sent IS included — the
 * unified Sent view reads from the same cache.
 *
 * NOTE: callers additionally filter out the account's own hiddenFolders
 * (sync.js does this before calling), which is a user preference rather than
 * a property of the folder, and isn't visible from `folder` alone for an
 * account whose cached rows haven't been written yet.
 */
export function isSyncScope(folder, account) {
  if (EXCLUDED_SPECIAL_USE.has(folder.specialUse)) return false;
  if (folder.path === account?.sentFolder) return true;
  if (!isLabelOverlapProne(account)) return true; // no known overlap risk — every remaining folder is safe to sync
  return isInboxTree(folder);
}

/** The account's own Archive or a folder inside it. An account that archives into
 *  its INBOX has no archive in this sense. */
export function isInArchive(folder, account) {
  const archive = account?.archiveFolder;
  if (!archive || archive.toUpperCase() === 'INBOX') return false;
  return folder.path === archive || folder.path.startsWith(archive + (folder.delimiter || '/'));
}

/**
 * Where mail lies that has been dealt with: `archive` (the Archive with all its
 * subfolders) and `away` (Trash and Spam). By the account's settings and by what
 * the server flags. `archiveFolder` is the resolved one (index.js#refileFolderFor).
 *
 * A \All folder is never either: it also holds what is still in the Inbox. For
 * the same reason Gmail has no archive here — its scan reads All Mail only, and
 * a row from there does not say whether the message has left the Inbox.
 */
export function doneFolders(folders, account, archiveFolder) {
  const all = new Set(folders.filter((f) => f.specialUse === '\\All').map((f) => f.path));
  const paths = (list) => [...new Set(list.filter((p) => p && !all.has(p) && p.toUpperCase() !== 'INBOX'))];
  const flagged = (use) => folders.filter((f) => f.specialUse === use).map((f) => f.path);
  const roots = isLabelOverlapProne(account) ? [] : paths([archiveFolder, ...flagged('\\Archive')]);
  return {
    archive: paths([...roots, ...folders.filter((f) => roots.some((r) => isInArchive(f, { archiveFolder: r }))).map((f) => f.path)]),
    away: paths([account?.trashFolder, account?.junkFolder, ...flagged('\\Trash'), ...flagged('\\Junk')]),
  };
}

/**
 * What "save all mail on this device" (public/js/offlineAll.js) covers: every
 * folder without Trash and Spam. Map path -> 'own', or 'label' for a folder that
 * only shows messages of another one again: with Gmail that is everything beside
 * All Mail. Labels are still listed, so that they can be opened without a
 * connection, but their messages are not further messages.
 */
export function deviceCopyScope(folders, account) {
  const away = doneFolders(folders, account, null).away;
  const kept = folders.filter((f) => !['\\Flagged', '\\Important'].includes(f.specialUse)
    && !away.some((r) => f.path === r || f.path.startsWith(r + (f.delimiter || '/'))));
  const labels = isLabelOverlapProne(account) && kept.some((f) => f.specialUse === '\\All');
  // Elsewhere an "all messages" folder is a view of the others.
  return new Map(kept.filter((f) => labels || f.specialUse !== '\\All')
    .map((f) => [f.path, labels && f.specialUse !== '\\All' ? 'label' : 'own']));
}

/**
 * Does this folder's unread count contribute to the account's badge (and
 * therefore to the "All inboxes" total, the tab title, the PWA app badge and
 * the Android launcher badge)?
 *
 * Differs from isSyncScope in exactly five ways, all of them "this is synced
 * but shouldn't show up as unread mail":
 *   - hidden folders (the user turned them off in the sidebar)
 *   - Sent (synced for the unified Sent view; never unread mail)
 *   - Drafts (a draft is never actually unread — it's just APPENDed without
 *     \Seen, which was inflating the badge by however many drafts happened to
 *     be sitting there). Path-based rather than specialUse-based because
 *     specialUse isn't reliably reported for either by every server, e.g.
 *     some Gmail locales.
 *   - Snoozed (server/snooze.js). It has to stay in SYNC scope — waking a
 *     message means finding it there again — but it is not shown in the
 *     sidebar, and an unread message inside it would put a number on the
 *     account that the reader has no way to reach and clear. A snoozed
 *     message comes back marked unread, in the Inbox, where it counts.
 *   - the Archive an account names itself, for a server that does not report
 *     \Archive, and everything filed below it (Archive/2026). "All inboxes"
 *     leaves both out too (cache.js#queryUnified).
 */
export function isUnreadScope(folder, account) {
  if (folder.hidden) return false;
  if (folder.path === account?.sentFolder) return false;
  if (folder.path === account?.draftsFolder) return false;
  if (account?.snoozeFolder && folder.path === account.snoozeFolder) return false;
  if (isInArchive(folder, account)) return false;
  if (EXCLUDED_SPECIAL_USE.has(folder.specialUse)) return false;
  if (!isLabelOverlapProne(account)) return true;
  return isInboxTree(folder);
}

/** Sum of unread across every folder that counts for one account — the single
 * definition every unread number in Hmelj now derives from. `folders` is a
 * cache.getFolders() result (or anything with the same {path, unseen, hidden,
 * specialUse, delimiter} shape). */
export function unreadTotalFor(folders, account) {
  return (folders || [])
    .filter((f) => isUnreadScope(f, account))
    .reduce((sum, f) => sum + (f.unseen || 0), 0);
}
