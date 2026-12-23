// Hmelj — folder-tree ordering, shared by every mail protocol client.
//
// Purely generic: operates on {path, name, parent, specialUse} records, with
// no IMAP (or EWS) specifics — imapClient.js#listFolders() and
// ewsClient.js#listFolders() each build their own list of those records
// (from LIST/STATUS or from a synthesized EWS FindFolder tree respectively)
// and both hand the result through sortFolderTree() so a custom subfolder
// sorts and nests identically regardless of which protocol produced it.

const FOLDER_RANK = { '\\Inbox': 0, '\\Drafts': 1, '\\Sent': 2, '\\Junk': 3, '\\Trash': 4, '\\Archive': 5 };
export function folderRank(f) { return FOLDER_RANK[f.specialUse] ?? (f.path.toUpperCase() === 'INBOX' ? 0 : 9); }

// Folders that always sit at the sidebar's top level — see sortFolderTree's
// display-parent normalization below.
const TOP_LEVEL_SPECIAL_USE = new Set(['\\Inbox', '\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\Archive']);
function isTopLevelByConvention(f) {
  return f.path.toUpperCase() === 'INBOX' || TOP_LEVEL_SPECIAL_USE.has(f.specialUse);
}

/**
 * Depth-first tree order over the DISPLAY hierarchy.
 *
 * INBOX and the special-use folders (Sent, Drafts, Trash, Junk, Archive) always
 * sit at the top level, wherever a server physically keeps them — providers
 * disagree about that, and a sidebar whose shape depends on the provider reads
 * as arbitrary. Everything else keeps its REAL nesting, to any depth.
 *
 * A folder's display parent is, in this order:
 *   1. its real parent, when that folder is in the list
 *   2. the nearest ancestor in the list, found by shortening the path — a
 *      \\Noselect container is filtered out before it gets here
 *   3. INBOX, for a custom folder that is top-level on the server (Exchange and
 *      Gmail file rule-based folders as siblings of INBOX)
 *
 * This overwrites `parent` on the objects passed in, so indentation can key off
 * it; `path` is left alone — it is what API calls and cache keys match on.
 */
export function sortFolderTree(folders) {
  const inboxPath = folders.find((f) => f.path.toUpperCase() === 'INBOX')?.path ?? null;
  const known = new Map(folders.map((f) => [f.path, f]));

  const realParent = (f) => {
    if (f.parent && f.parent !== f.path && known.has(f.parent)) return f.parent;
    if (f.delimiter) {
      const parts = f.path.split(f.delimiter);
      while (parts.length > 1) {
        parts.pop();
        const p = parts.join(f.delimiter);
        if (known.has(p)) return p;
      }
    }
    return inboxPath;
  };
  // Resolved for every folder BEFORE any is written back: realParent() reads
  // `parent`, and a half-rewritten list would answer differently by order.
  const resolved = new Map(folders.map((f) => [f.path, isTopLevelByConvention(f) ? null : realParent(f)]));
  // A cycle would make the walk below skip those folders entirely.
  for (const f of folders) {
    const seen = new Set([f.path]);
    for (let p = resolved.get(f.path); p; p = resolved.get(p)) {
      if (seen.has(p)) { resolved.set(f.path, f.path === inboxPath ? null : inboxPath); break; }
      seen.add(p);
    }
  }
  for (const f of folders) f.parent = resolved.get(f.path);

  const paths = new Set(folders.map((f) => f.path));
  const byParent = new Map();
  for (const f of folders) {
    // A parent that got filtered out (e.g. a \Noselect container, or no
    // INBOX found at all) can't be walked into — treat as top-level rather
    // than silently dropping the folder.
    const key = f.parent && paths.has(f.parent) ? f.parent : '';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(f);
  }
  const cmp = (a, b) => folderRank(a) - folderRank(b) || a.name.localeCompare(b.name);
  const out = [];
  (function walk(parentKey) {
    for (const f of (byParent.get(parentKey) || []).sort(cmp)) {
      out.push(f);
      walk(f.path);
    }
  })('');
  return out;
}
