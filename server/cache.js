// Hmelj — local SQLite cache of message envelopes/flags, used to make the
// unified Inbox/Sent view instant (read from disk, no live IMAP round-trip)
// and to let the background poller (sync.js) detect new mail. This is a
// cache, not a source of truth: IMAP is always authoritative, and any
// account/folder can be re-synced from scratch just by polling again.
//
// Scope: envelope fields for every synced message, plus — for accounts that
// opt in — a full-text index over the bodies already held in message_content
// (see the message_fts table below). Populated only for folders the poller
// decided to sync (see sync.js) — the most recent BACKFILL_LIMIT messages per
// folder, not full history.
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { config } from './config.js';
import { parseSearchQuery, queryNeedsBodySearch, parseSize, dateWindow, fold } from './searchQuery.js';
import { log } from './log.js';
import { dbAside } from './dbAside.js';
import { changeLog } from './changeLog.js';
import '../public/js/listSort.js';

const clog = log.scope('cache');
const SLOW_STATEMENT_MS = 1000;
const SORT_KEYS_AFTER_MS = 30e3;

/**
 * Opening the cache is the first thing that touches DATA_DIR, so it is also the
 * first thing that fails when that directory isn't writable — and the failure
 * arrives as a bare `SQLITE_CANTOPEN` (or `EACCES`) stack trace naming a path
 * inside the container, which tells a self-hoster nothing about what to change.
 *
 * The overwhelmingly common cause is a bind-mounted /data owned by root while
 * the image runs as a non-root user (a NAMED volume is seeded from the image,
 * ownership included, so it never hits this). Say that, with the fix.
 */
function cannotWrite(what, e) {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  clog.error(`${what} (${e.code}: ${e.message})`);
  clog.error(`This process runs as uid ${uid}:${gid} and cannot write to ${config.cacheDir}.`);
  clog.error('If that path is a bind-mounted host directory, give it to that user on the host:');
  clog.error(`    chown -R ${uid}:${gid} <the host directory you mounted there>`);
  clog.error('A named Docker volume does not need this — Docker seeds it from the image.');
  clog.error('Alternatively set CACHE_DIR to a writable path, or CACHE_ENABLED=false to run without the cache.');
  process.exit(1);
}

function openCache() {
  const file = path.join(config.cacheDir, 'cache.sqlite');
  try {
    fs.mkdirSync(config.cacheDir, { recursive: true });
  } catch (e) {
    if (e?.code !== 'EACCES' && e?.code !== 'EPERM' && e?.code !== 'EROFS') throw e;
    cannotWrite(`Cannot create the data directory ${config.cacheDir}`, e);
  }
  try {
    return new Database(file);
  } catch (e) {
    if (e?.code !== 'SQLITE_CANTOPEN') throw e;
    cannotWrite(`Cannot open the message cache at ${file}`, e);
  }
}

const db = openCache();
db.pragma('journal_mode = WAL');
// Up to 256 MB of the file kept in memory instead of 16. Every read here holds up the
// whole server, and on a busy disk one that is not in memory takes as long as a round trip.
db.pragma('cache_size = -262144');
// A commit is written to the WAL but not waited for until the disk confirms it: on a busy
// one that took up to twelve seconds, with the whole server waiting. The file cannot be
// damaged by that; after a power cut the last seconds may be missing. Bringing the WAL
// into the file is up to the thread beside this one (dbAside.js), and is only done here
// if that one falls far behind.
db.pragma('synchronous = NORMAL');
db.pragma('wal_autocheckpoint = 20000');
/** Reads that go through much of the file: never here, always beside the main thread. */
const aside = dbAside(path.join(config.cacheDir, 'cache.sqlite'));
/** A second one for the Android app's pages (appSync.js), which must not wait behind a
 *  sum over the whole file. */
export const pages = dbAside(path.join(config.cacheDir, 'cache.sqlite'), { checkpoints: false });
logSlowStatements();

/** SQLite runs inside this process: while a statement reads, nothing else is answered,
 *  and the browser says "Offline". So whatever takes that long is named in the log. The
 *  SQL only, never the values. */
function logSlowStatements() {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  for (const name of ['all', 'get', 'run']) {
    const plain = proto[name];
    if (plain.timed) continue;
    proto[name] = function timed(...args) {
      const from = performance.now();
      try { return plain.apply(this, args); } finally {
        const ms = performance.now() - from;
        if (ms >= SLOW_STATEMENT_MS) clog.warn(`Slow query, ${(ms / 1000).toFixed(1)} s: ${this.source.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
      }
    };
    proto[name].timed = true;
  }
}
// Shared with analytics.js, which keeps its own tables in this same file (one
// SQLite connection per process, so it must not open a second handle to it).
// Nothing else should reach in here — the rest of the app goes through the
// functions below.
export { db };

db.exec(`
CREATE TABLE IF NOT EXISTS messages (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  -- Opaque per-(account,folder) message id, not necessarily numeric: an IMAP
  -- integer UID, or for another protocol client its own id shape (e.g. an
  -- Exchange account's opaque ItemId string). Declared TEXT so a non-numeric
  -- id round-trips exactly as given rather than inviting an implicit
  -- coercion attempt.
  --
  -- Because it's TEXT, everything crossing this boundary MUST go through
  -- uidKey()/uidOut() below — binding a raw JS number here stores '7.0', and
  -- ordering/comparing raw text puts '9' after '1200'. Note databases created
  -- before this column became TEXT have it as INTEGER and CREATE TABLE IF NOT
  -- EXISTS never migrates them, so both shapes are live in the wild; the two
  -- helpers are what make that difference invisible to every caller.
  uid TEXT NOT NULL,
  subject TEXT,
  from_name TEXT,
  from_addr TEXT,
  to_json TEXT,
  date INTEGER,
  size INTEGER,
  seen INTEGER,
  flagged INTEGER,
  answered INTEGER,
  -- The $Forwarded IMAP keyword (RFC 5788), and Exchange's equivalent —
  -- PidTagLastVerbExecuted == 104. Its own column rather than reusing the
  -- answered one: mail clients draw a different arrow for each, and marking a
  -- forward as \Answered would make every other client claim you replied.
  -- Added after this table shipped — see addColumn() below.
  forwarded INTEGER,
  deleted INTEGER,
  draft INTEGER,
  has_attachment INTEGER,
  special_use TEXT,
  -- Conversation grouping (Settings > "Conversation view"). message_id is this
  -- message's own Message-ID; thread_id is the conversation it belongs to —
  -- the root Message-ID of its References chain, or the provider's own
  -- conversation id for Exchange/Graph. Both are computed once, on the way in,
  -- by server/threading.js: every message of one conversation derives the same
  -- thread_id independently, so nothing here ever has to re-thread or fix up
  -- rows inserted out of order (a folder backfills newest-first, so replies
  -- routinely land before what they reply to).
  --
  -- NULL means "not threaded" — a row cached before these columns existed, or
  -- a message with no usable ids. Every query COALESCEs that to a per-message
  -- key, i.e. a conversation of one, and the next full sync pass fills it in.
  -- Added after this table shipped — see addColumn() below.
  message_id TEXT,
  thread_id TEXT,
  -- Every attachment filename on the message, lowercased, space-separated, and
  -- space-padded at both ends so a LIKE can anchor on a whole name. Filled from
  -- the bodystructure the envelope fetch already carries (imapClient.js#
  -- attachmentNames), so it costs nothing extra; this is what answers a
  -- filetype: search, which no mail server can be asked directly. NULL means "we
  -- do not know" rather than "none" — a row cached before this column existed,
  -- or an account whose backend does not supply names (Graph, EWS), which is
  -- why a filetype search reports the accounts it could not cover instead of
  -- quietly leaving them out.
  attachment_names TEXT,
  -- A short plain-text snippet of the body (server/notifyText.js#previewText),
  -- for the preview line under the subject in the message list. Derived from
  -- message_content when a body is cached — never fetched for its own sake —
  -- and deliberately kept on THIS row rather than read from message_content at
  -- list time: bodies age out of that table (contentCacheLimit), the snippet
  -- should not, and a list query must not parse a body per row.
  --
  -- NULL means "not worked out yet" (the envelope is cached, its body is not,
  -- or the row predates the column); '' means "worked out, nothing to show"
  -- (an attachment-only mail). backfillPreviews() keys off exactly that.
  -- Added after this table shipped — see addColumn() below.
  preview TEXT,
  PRIMARY KEY (user_key, account_id, folder, uid)
);
CREATE INDEX IF NOT EXISTS idx_messages_date ON messages (user_key, date DESC);
-- One folder, newest first. Without the date in it SQLite took idx_messages_date for
-- that and read every message of every account until it had a page together: always all
-- of them in a folder with less than a page, and once per folder in every sync. The
-- columns after it answer counts and "which are the newest" from the index alone.
CREATE INDEX IF NOT EXISTS idx_messages_list ON messages (user_key, account_id, folder, date, uid, deleted, special_use, seen);
DROP INDEX IF EXISTS idx_messages_scope;
-- idx_messages_thread is NOT here: this whole block is a no-op on a database
-- that already exists, whose messages table has no thread_id column yet, and
-- CREATE INDEX over a missing column throws. It is created just below instead,
-- after addColumn() has had its say. See there.

CREATE TABLE IF NOT EXISTS sync_state (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  last_synced_at INTEGER,
  last_error TEXT,
  PRIMARY KEY (user_key, account_id, folder)
);

-- Which UIDVALIDITY the uids stored for a folder belong to (server/uidValidity.js).
CREATE TABLE IF NOT EXISTS folder_validity (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  value TEXT NOT NULL,
  -- JSON list of messageMark()s: set while the folder waits to be read again.
  known TEXT,
  PRIMARY KEY (user_key, account_id, folder)
);

CREATE TABLE IF NOT EXISTS folders (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT,
  delimiter TEXT,
  parent TEXT,
  special_use TEXT,
  subscribed INTEGER,
  hidden INTEGER,
  total INTEGER,
  unseen INTEGER,
  sort_rank INTEGER,
  PRIMARY KEY (user_key, account_id, path)
);

-- Proactively-populated cache of PARSED message content (see
-- server/contentCache.js) — deliberately separate from the messages table
-- above, which is envelope-only and covers every synced message; this only covers
-- however many of the newest per folder the user's contentCacheLimit
-- setting asks for, kept warm by sync.js so opening one is a read here
-- instead of a live IMAP/EWS round trip. content_json is
-- messageParse.js#parseMessage()'s output (subject/from/to/html/text/
-- attachment METADATA — never attachment bytes, kept separately fetched
-- on-demand as today) — NULL means "fetched once, too big to cache" (over
-- the size cap), a marker so the backfill pass in sync.js doesn't keep
-- retrying the same oversized message every tick forever; still a real row,
-- so it still counts as "handled" for that purpose.
CREATE TABLE IF NOT EXISTS message_content (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  uid TEXT NOT NULL,
  content_json TEXT,
  size INTEGER,
  cached_at INTEGER,
  PRIMARY KEY (user_key, account_id, folder, uid)
);

-- Word index behind the search box's inline autocomplete (see
-- upsertMessages()'s indexing hook below and suggestWord()). One row per
-- distinct word ever seen in a subject/sender name/sender address across
-- ALL of a user's accounts and folders — count is how many DISTINCT
-- messages contained it (not raw occurrences), used to rank the most
-- plausible completion first. Deliberately growth-only: nothing ever
-- decrements or removes a row when its source message is later deleted —
-- see upsertMessages()'s comment for why that's an accepted trade-off here,
-- not an oversight.
CREATE TABLE IF NOT EXISTS search_words (
  user_key TEXT NOT NULL,
  word TEXT NOT NULL,
  count INTEGER NOT NULL,
  last_seen INTEGER,
  PRIMARY KEY (user_key, word)
);

-- Full-text index over message BODIES, for the accounts whose 'searchIndex'
-- flag is on (Settings > Accounts). Opt-in per account on purpose: this is the
-- one structure here whose size is driven by how much text a mailbox holds
-- rather than by how many messages it has, and most people want it on the one
-- or two mailboxes they actually search.
--
-- It indexes exactly what message_content already holds — never more. That is
-- what bounds it: contentCacheLimit (Settings > General) caps that table at the
-- newest N per folder, so the index inherits the same ceiling for free and
-- there is no second retention policy to keep in step with the first.
--
-- content='' makes this CONTENTLESS: FTS5 stores the term index and no second
-- copy of the text, which is roughly a third of the size of an ordinary FTS5
-- table and the reason enabling this on a big mailbox is affordable. The text
-- itself is already in message_content, so nothing is lost — but it does mean
-- snippet()/highlight() are unavailable here, and that a row must be DELETEd
-- before it is re-INSERTed: writing the same rowid twice leaves BOTH sets of
-- terms in the index, and the stale one goes on matching forever. Always go
-- through indexMessageContent() below, which does the delete.
-- contentless_delete=1 (SQLite 3.43+) is what makes DELETE possible at all.
--
-- rowid IS message_content.rowid. That table is an ordinary rowid table and
-- saveMessageContent() upserts rather than delete-inserting, so the rowid is
-- stable across a re-cache and needs no mapping table of its own.
--
-- remove_diacritics 2 folds accents both ways, so "racun" finds "račun" and
-- vice versa — which is the whole ballgame for Slovene mail typed on a
-- keyboard that happened not to have šumniki that day.
CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
  body, subject, sender, recipients,
  content='', contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);
`);

/**
 * Adds a column to an existing table, if it isn't already there.
 *
 * The schema above is all `CREATE TABLE IF NOT EXISTS`, which does exactly
 * nothing to a database that already exists — so a column added to one of those
 * definitions after the fact reaches new installs only, and every existing cache
 * silently keeps the old shape (the `uid TEXT` note in the messages table is the
 * scar from the last time this bit). This is the first migration in the project;
 * anything added to a shipped table from here on needs a line below.
 *
 * Deliberately additive-only. SQLite's ALTER TABLE can't drop or retype a column
 * without rebuilding the table, and this cache is disposable anyway — it is
 * rebuilt from the mail servers on the next sync — so a migration that can't be
 * expressed as "add a nullable column" should delete the file and start over
 * rather than grow into a migration framework.
 */
export function addColumn(table, column, decl) {
  const has = db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name=?`).get(table, column);
  if (has) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  clog.info(`Cache schema: added ${table}.${column}`);
}

// $Forwarded / PidTagLastVerbExecuted — see the column's comment in the schema.
addColumn('messages', 'forwarded', 'INTEGER');
// Conversation grouping — see the columns' comment in the schema, and the note
// there on why this index can't live in the schema block with the others.
addColumn('messages', 'message_id', 'TEXT');
addColumn('messages', 'thread_id', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (user_key, account_id, thread_id)');
// Attachment filenames — see the column's comment in the schema. No index: every
// query against it is a LIKE with a leading wildcard, which an index cannot serve
// anyway, and the rows are already narrowed by account and folder first.
addColumn('messages', 'attachment_names', 'TEXT');
// List preview snippet — see the column's comment in the schema. The index holds only the
// rows without one: what backfillPreviews() goes through.
addColumn('messages', 'preview', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_no_preview ON messages (user_key, account_id, folder, uid) WHERE preview IS NULL');
// What the Table layout's columns sort by (public/js/listSort.js): sender, recipients
// and subject with accents, case and "Re:/AW:" folded away, worked out when a row is
// written so that sorting a whole folder is a comparison of plain text in SQL. Rows
// from before these columns get theirs in fillSortKeys() below.
addColumn('messages', 'sort_sender', 'TEXT');
addColumn('messages', 'sort_to', 'TEXT');
addColumn('messages', 'sort_subject', 'TEXT');
// When this row's body was written into message_fts — NULL means "not indexed
// yet", which is both the initial state and what saveMessageContent() resets it
// to whenever the content changes. That makes "what still needs indexing?" a
// plain indexed query instead of an attempt to enumerate a contentless FTS
// table's rowids, which is not something FTS5 will do cheaply.
addColumn('message_content', 'indexed_at', 'INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_content_unindexed ON message_content (user_key, account_id, folder, indexed_at)');

/* ---------- the search index (server/mailIndex.js) ----------
 *
 * `messages` holds the newest part of the synced folders. mail_index holds EVERY
 * message of EVERY folder, Archive and Trash included, in the same columns — list
 * rows only, no bodies — so that a search by subject, sender or recipient is one
 * local query instead of a SEARCH per folder at the mail server.
 *
 * The ordinary lists come from here too, or scrolling would end where the cached part
 * does (index.js, `whole`).
 *
 * A folder answers from here once its mail_index_state row says `complete`. The
 * triggers carry over what the sync writes to `messages` (new mail, flags read on
 * another device). Deletes are NOT carried over: a row also leaves `messages` when
 * it falls out of the cached window, and that message still exists. What Hmelj
 * itself removes is taken out in removeMessages() and its neighbours below.
 */
const INDEX_COLS = ['user_key', 'account_id', 'folder', 'uid', 'subject', 'from_name', 'from_addr', 'to_json', 'date', 'size',
  'seen', 'flagged', 'answered', 'forwarded', 'deleted', 'draft', 'has_attachment', 'special_use', 'message_id', 'thread_id',
  'attachment_names', 'preview', 'sort_sender', 'sort_to', 'sort_subject'];
const INDEX_REST = INDEX_COLS.slice(4); // all but the key
const indexValue = (c) => (c === 'preview' ? "COALESCE(NULLIF(NEW.preview, ''), preview)" : `NEW.${c}`);
const INDEX_LIVE = ['subject', 'seen', 'flagged', 'answered', 'forwarded', 'deleted', 'special_use', 'preview'];
db.exec(`
CREATE TABLE IF NOT EXISTS mail_index (
  user_key TEXT NOT NULL, account_id TEXT NOT NULL, folder TEXT NOT NULL, uid TEXT NOT NULL,
  subject TEXT, from_name TEXT, from_addr TEXT, to_json TEXT, date INTEGER, size INTEGER,
  seen INTEGER, flagged INTEGER, answered INTEGER, forwarded INTEGER, deleted INTEGER, draft INTEGER,
  has_attachment INTEGER, special_use TEXT, message_id TEXT, thread_id TEXT, attachment_names TEXT, preview TEXT,
  sort_sender TEXT, sort_to TEXT, sort_subject TEXT,
  PRIMARY KEY (user_key, account_id, folder, uid)
);
-- total/unseen are the server's counts at the last comparison: a different number
-- now is what says that the folder has to be looked at again.
-- Everything a plain listing picks and counts its rows by, so that scrolling through
-- tens of thousands of messages never reads the wide rows that are not shown.
CREATE INDEX IF NOT EXISTS idx_mail_index_list ON mail_index (user_key, account_id, folder, date, uid, deleted, special_use, seen);
CREATE TABLE IF NOT EXISTS mail_index_state (
  user_key TEXT NOT NULL, account_id TEXT NOT NULL, folder TEXT NOT NULL,
  complete INTEGER, checked_at INTEGER, flags_at INTEGER, total INTEGER, unseen INTEGER,
  PRIMARY KEY (user_key, account_id, folder)
);
-- Gmail only: the labels of each message in All Mail, which is what tells whether it is
-- in the Archive (see "Gmail's labels" below). One text per message, every label between
-- two line breaks. Apart from mail_index, whose rows the triggers below write anew.
CREATE TABLE IF NOT EXISTS mail_labels (
  user_key TEXT NOT NULL, account_id TEXT NOT NULL, folder TEXT NOT NULL, uid TEXT NOT NULL, labels TEXT NOT NULL,
  PRIMARY KEY (user_key, account_id, folder, uid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_mail_index_all_mid ON mail_index (user_key, account_id, folder, message_id) WHERE special_use='\\All';
DROP TRIGGER IF EXISTS mail_index_insert;
CREATE TRIGGER mail_index_insert AFTER INSERT ON messages
WHEN EXISTS (SELECT 1 FROM mail_index_state s WHERE s.user_key=NEW.user_key AND s.account_id=NEW.account_id AND s.folder=NEW.folder)
BEGIN
  -- Not deleted and written anew: a message that comes back into the cached window is
  -- unchanged, and would be a change to the app (changeLog.js). A preview is kept, as in
  -- KEEP_PREVIEW below.
  UPDATE mail_index SET ${INDEX_REST.map((c) => `${c}=${indexValue(c)}`).join(', ')}
  WHERE user_key=NEW.user_key AND account_id=NEW.account_id AND folder=NEW.folder AND uid=CAST(NEW.uid AS TEXT)
    AND (${INDEX_REST.map((c) => `${c} IS NOT ${indexValue(c)}`).join(' OR ')});
  INSERT INTO mail_index (${INDEX_COLS.join(', ')}) SELECT ${INDEX_COLS.map((c) => `NEW.${c}`).join(', ')}
  WHERE NOT EXISTS (SELECT 1 FROM mail_index WHERE user_key=NEW.user_key AND account_id=NEW.account_id AND folder=NEW.folder AND uid=CAST(NEW.uid AS TEXT));
END;
DROP TRIGGER IF EXISTS mail_index_update;
CREATE TRIGGER mail_index_update AFTER UPDATE ON messages
WHEN ${INDEX_LIVE.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')}
BEGIN
  UPDATE mail_index SET ${INDEX_LIVE.map((c) => `${c}=NEW.${c}`).join(', ')}
  WHERE user_key=NEW.user_key AND account_id=NEW.account_id AND folder=NEW.folder AND uid=CAST(NEW.uid AS TEXT);
END;
`);

// When the labels of a folder were last read; NULL: not known yet.
addColumn('mail_index_state', 'labels_at', 'INTEGER');

/** What has changed in an account, for the Android app. Written by triggers on the
 *  tables above, so nothing that writes to them has to think of it. */
export const changes = changeLog(db);

/**
 * Canonical JS-side form of a message id, for BOTH binding into a query and
 * comparing two ids in JavaScript. Always call this on anything that will be
 * compared, Set-membership-tested, or used as a Map key.
 *
 * Why this is needed at all: the `uid` column is declared TEXT (so an
 * Exchange ItemId round-trips exactly — see the schema comment above), and
 * binding a JS *number* into a TEXT-affinity column makes SQLite stringify it
 * through its float formatter: 7 goes in and '7.0' comes back out. So
 * `existing.has(m.uid)` compared '7.0' against 7 and was false for every
 * message, every poll — meaning on any database created with this schema,
 * upsertMessages reported the entire folder as brand new on every single
 * tick, re-running filters and re-firing new-mail push notifications for mail
 * that had been sitting there for weeks. (Databases created before the column
 * became TEXT are INTEGER and don't hit this, which is the only reason it
 * wasn't obvious: the bug only appears on a fresh install.)
 *
 * Normalizing to a string on both sides fixes it for either column type —
 * binding '7' stores integer 7 in an old INTEGER column and text '7' in a new
 * TEXT one, and reads go through here either way. The `.0` strip is the
 * compatibility shim for rows an already-running fresh install wrote before
 * this fix; it can't affect an EWS ItemId, which never matches that shape.
 */
export function uidKey(u) {
  const s = String(u);
  return /^\d+\.0$/.test(s) ? s.slice(0, -2) : s;
}

/**
 * The counterpart to uidKey, for ids leaving this module: back to a NUMBER
 * when the id is a plain IMAP UID, left as a string otherwise (an Exchange
 * ItemId).
 *
 * uidKey's string form is right for SQL binds and JS comparisons, but it must
 * not leak outward. Two consumers care about the difference:
 *   - imapClient.js#refreshFlags/fetch, which builds an IMAP sequence set
 *     from these and wants numbers for a numeric UID space;
 *   - the browser, which mixes cached rows (this module) with live IMAP
 *     results (numbers) in one message list and compares uids with ===, so
 *     handing it '1234' for a message it already knows as 1234 would silently
 *     break selection, mark-read and open-message.
 * Keeping the outward shape byte-identical to what live IMAP returns means
 * nothing downstream has to know the cache normalizes anything.
 */
export function uidOut(u) {
  const s = uidKey(u);
  return /^\d+$/.test(s) ? Number(s) : s;
}

// Envelope listings carry no body, so almost every upsert arrives without a
// preview — and a folder is re-upserted wholesale on every full rescan. Taking
// excluded.preview as-is would wipe each snippet the next time its folder was
// listed, and with the body long gone from message_content it could never be
// rebuilt. So an upsert may SET a preview but never clear one.
const KEEP_PREVIEW = "COALESCE(NULLIF(excluded.preview, ''), messages.preview)";

const upsertStmt = db.prepare(`
  INSERT INTO messages (user_key, account_id, folder, uid, subject, from_name, from_addr, to_json, date, size, seen, flagged, answered, forwarded, deleted, draft, has_attachment, special_use, message_id, thread_id, attachment_names, preview, sort_sender, sort_to, sort_subject)
  VALUES (@userKey, @accountId, @folder, @uid, @subject, @fromName, @fromAddr, @toJson, @date, @size, @seen, @flagged, @answered, @forwarded, @deleted, @draft, @hasAttachment, @specialUse, @messageId, @threadId, @attachmentNames, @preview, @sortSender, @sortTo, @sortSubject)
  ON CONFLICT (user_key, account_id, folder, uid) DO UPDATE SET
    subject=excluded.subject, from_name=excluded.from_name, from_addr=excluded.from_addr, to_json=excluded.to_json,
    date=excluded.date, size=excluded.size, seen=excluded.seen, flagged=excluded.flagged, answered=excluded.answered, forwarded=excluded.forwarded,
    deleted=excluded.deleted, draft=excluded.draft, has_attachment=excluded.has_attachment, special_use=excluded.special_use,
    message_id=excluded.message_id, thread_id=excluded.thread_id, attachment_names=excluded.attachment_names,
    preview=${KEEP_PREVIEW},
    sort_sender=excluded.sort_sender, sort_to=excluded.sort_to, sort_subject=excluded.sort_subject
`);

/**
 * Same insert, but a message we already hold keeps the flags the cache has
 * rather than taking the fetched ones.
 *
 * For the case where a fetch's answer is known to be older than a flag change
 * this server made itself: the envelope list carries each message's flags AS
 * THEY WERE when the server answered, so re-upserting it puts the pre-change
 * read state back and the click the user just made appears to undo itself.
 * Only the conflict path differs — a genuinely new message still gets the
 * flags it arrived with, since the cache has no opinion about those yet.
 * See sync.js#pollFolder's `preserveFlags`.
 */
const upsertKeepFlagsStmt = db.prepare(`
  INSERT INTO messages (user_key, account_id, folder, uid, subject, from_name, from_addr, to_json, date, size, seen, flagged, answered, forwarded, deleted, draft, has_attachment, special_use, message_id, thread_id, attachment_names, preview, sort_sender, sort_to, sort_subject)
  VALUES (@userKey, @accountId, @folder, @uid, @subject, @fromName, @fromAddr, @toJson, @date, @size, @seen, @flagged, @answered, @forwarded, @deleted, @draft, @hasAttachment, @specialUse, @messageId, @threadId, @attachmentNames, @preview, @sortSender, @sortTo, @sortSubject)
  ON CONFLICT (user_key, account_id, folder, uid) DO UPDATE SET
    subject=excluded.subject, from_name=excluded.from_name, from_addr=excluded.from_addr, to_json=excluded.to_json,
    date=excluded.date, size=excluded.size, has_attachment=excluded.has_attachment, special_use=excluded.special_use,
    message_id=excluded.message_id, thread_id=excluded.thread_id, attachment_names=excluded.attachment_names,
    preview=${KEEP_PREVIEW},
    sort_sender=excluded.sort_sender, sort_to=excluded.sort_to, sort_subject=excluded.sort_subject
`);

/** Sort keys for rows cached before the columns existed (or written since by an older
 *  version, after a downgrade). Looking for them reads the whole table, even when there are
 *  none, so that is done beside the main thread; here they are only written, a few at a time. */
export async function fillSortKeys() {
  const write = db.prepare('UPDATE messages SET sort_sender=?, sort_to=?, sort_subject=? WHERE rowid=? AND sort_subject IS NULL');
  // An index begun since the start has copied the row as it was.
  const copy = db.prepare(`UPDATE mail_index SET sort_sender=?, sort_to=?, sort_subject=? WHERE sort_subject IS NULL
    AND (user_key, account_id, folder, uid) = (SELECT user_key, account_id, folder, uid FROM messages WHERE rowid=?)`);
  const run = db.transaction((rows) => {
    let n = 0;
    for (const r of rows) {
      let to = [];
      try { to = JSON.parse(r.to_json || '[]'); } catch { /* sorted as if it named nobody */ }
      const keys = [ListSort.senderKey({ name: r.from_name, address: r.from_addr }), ListSort.recipientKey(to), ListSort.subjectKey(r.subject), r.id];
      n += write.run(...keys).changes;
      copy.run(...keys);
    }
    return n;
  });
  let filled = 0;
  for (let after = -1; after !== null;) {
    const rows = await aside.all('SELECT rowid AS id, subject, from_name, from_addr, to_json FROM messages WHERE sort_subject IS NULL AND rowid > ? ORDER BY rowid LIMIT 500', after);
    filled += run(rows);
    after = rows.length ? rows[rows.length - 1].id : null;
  }
  if (filled) clog.info(`Sort keys worked out for ${filled} cached message(s)`);
  return filled;
}
setTimeout(() => fillSortKeys().catch((e) => { if (db.open) clog.warn('Working out sort keys failed:', e.message); }), SORT_KEYS_AFTER_MS).unref();

// ---------- search-box word index (see suggestWord() below) ----------

const WORD_RE = /[\p{L}\p{N}]+/gu;
/** Plain words from free text — lowercased, 2-40 chars, not purely numeric
 * (order numbers/tracking ids aren't useful completions). */
function tokenizeWords(text) {
  if (text == null || text === '') return [];
  const out = [];
  // String(): a backend handing over a non-string subject/name (EWS used
  // to, for numeric subjects) must not take the whole upsert down with it.
  for (const m of String(text).toLowerCase().matchAll(WORD_RE)) {
    const w = m[0];
    if (w.length >= 2 && w.length <= 40 && !/^\d+$/.test(w)) out.push(w);
  }
  return out;
}
/** One message's indexable words, deduped (a Set, not an array) so a word
 * appearing in both the subject and the sender name only counts once per
 * message — count below means "how many messages," not raw occurrences.
 * from_addr is tokenized differently than free text — split only on '@',
 * keeping each side (including dots) intact — so "newsletter@
 * booknotifications.com" indexes as the two tokens "newsletter" and
 * "booknotifications.com" rather than being shredded further by punctuation,
 * which is what lets a search-box completion finish a whole sender domain. */
function tokenizeMessage(m) {
  const words = new Set(tokenizeWords(m.subject));
  for (const w of tokenizeWords(m.from?.name)) words.add(w);
  const addr = m.from?.address || '';
  const at = addr.indexOf('@');
  if (at > 0) {
    const local = addr.slice(0, at).toLowerCase();
    const domain = addr.slice(at + 1).toLowerCase();
    if (local.length >= 2 && local.length <= 40) words.add(local);
    if (domain.length >= 2 && domain.length <= 40) words.add(domain);
  }
  return words;
}
const wordUpsertStmt = db.prepare(`
  INSERT INTO search_words (user_key, word, count, last_seen)
  VALUES (@userKey, @word, 1, @lastSeen)
  ON CONFLICT (user_key, word) DO UPDATE SET
    count = count + 1,
    last_seen = MAX(IFNULL(last_seen, 0), excluded.last_seen)
`);

/* ---------- rows removed while a fetch was in flight ----------
 *
 * A sync reads a folder's listing from the server at some instant T and
 * upserts it afterwards. If the user deleted (or moved, archived, …) a message
 * in between, the delete route already removed its row, and the upsert then
 * put it straight back from the older listing: the message reappeared in the
 * list, was counted as new mail (a second notification), and stayed until the
 * next full scan pruned it again. preserveFlags in sync.js only covers rows
 * that still exist; a removed row has nothing left to preserve.
 *
 * So every removal leaves a short-lived tombstone, and an upsert whose fetch
 * started before that removal skips the message. UIDs are never reused within
 * a folder (UIDVALIDITY), so a message that legitimately returns (undo delete,
 * moved back) arrives under a new uid and is not affected. A fetch that starts
 * after the removal ignores the tombstone, so a wrong skip can at worst last
 * one sync cycle. In memory only: a restart forgets tombstones, but also has no
 * fetch in flight that could predate them. */
const removedRows = new Map(); // `${userKey}\0${accountId}\0${folder}\0${uidKey}` -> ms of removal
const REMOVED_TTL_MS = 10 * 60e3;
const removedKey = (userKey, accountId, folder, key) => `${userKey}\0${accountId}\0${folder}\0${key}`;

function noteRemoved(userKey, accountId, folder, keys) {
  const now = Date.now();
  if (removedRows.size > 1000) {
    for (const [k, t] of removedRows) if (now - t > REMOVED_TTL_MS) removedRows.delete(k);
  }
  for (const key of keys) removedRows.set(removedKey(userKey, accountId, folder, key), now);
}

/** Was this row removed at or after `since` (ms)? */
function removedSince(userKey, accountId, folder, key, since) {
  const t = removedRows.get(removedKey(userKey, accountId, folder, key));
  return t != null && t >= since && Date.now() - t <= REMOVED_TTL_MS;
}

/** One fetched envelope as the bound values of the upserts above. */
function rowParams(userKey, accountId, folder, specialUse, m) {
  return {
    userKey, accountId, folder, uid: uidKey(m.uid),
    subject: m.subject || '', fromName: m.from?.name || '', fromAddr: m.from?.address || '',
    toJson: JSON.stringify(m.to || []), date: m.date ? new Date(m.date).getTime() : 0, size: m.size || 0,
    seen: m.seen ? 1 : 0, flagged: m.flagged ? 1 : 0, answered: m.answered ? 1 : 0, forwarded: m.forwarded ? 1 : 0,
    deleted: m.deleted ? 1 : 0, draft: m.draft ? 1 : 0, hasAttachment: m.hasAttachment ? 1 : 0,
    specialUse: specialUse || null,
    // Computed by each protocol client's envelope mapper (server/threading.js).
    // A client that doesn't supply them — or a message with no usable ids —
    // stores NULL, which every read below treats as a conversation of one.
    messageId: m.messageId || null, threadId: m.threadKey || null,
    sortSender: ListSort.senderKey(m.from), sortTo: ListSort.recipientKey(m.to), sortSubject: ListSort.subjectKey(m.subject),
    // '' from a backend that supplies names and found none; null from one
    // that cannot supply them at all. The difference is what lets a search
    // say which accounts it could not cover.
    attachmentNames: m.attachmentNames ?? null,
    // No protocol client supplies this today; accepted so one that gets a
    // snippet for free with its envelope can pass it straight through.
    preview: typeof m.preview === 'string' && m.preview ? m.preview : null,
  };
}

/** Upsert a folder's freshly-fetched envelope list; returns the UIDs that weren't cached before (i.e. genuinely new mail).
 *  `preserveFlags` keeps existing rows' flag columns — see upsertKeepFlagsStmt.
 *  `fetchedAt` (ms, when the listing was requested from the server) drops
 *  messages removed from this folder after that moment — see removedRows. */
export function upsertMessages(userKey, accountId, folder, specialUse, messages, { preserveFlags = false, fetchedAt = null } = {}) {
  if (fetchedAt != null) {
    messages = messages.filter((m) => !removedSince(userKey, accountId, folder, uidKey(m.uid), fetchedAt));
  }
  const stmt = preserveFlags ? upsertKeepFlagsStmt : upsertStmt;
  const existing = new Set(
    db.prepare('SELECT uid FROM messages WHERE user_key=? AND account_id=? AND folder=?').all(userKey, accountId, folder).map((r) => uidKey(r.uid))
  );
  const tx = db.transaction((rows) => {
    for (const m of rows) {
      stmt.run(rowParams(userKey, accountId, folder, specialUse, m));
      // Only for genuinely new-to-cache messages — not on every re-upsert
      // of an already-cached row (sync.js's periodic full rescan re-fetches
      // and re-upserts the SAME messages regularly; indexing those again
      // every time would inflate popular words' counts forever instead of
      // reflecting "how many distinct messages actually contain this").
      if (!existing.has(uidKey(m.uid))) {
        const lastSeen = m.date ? new Date(m.date).getTime() : Date.now();
        for (const word of tokenizeMessage(m)) {
          wordUpsertStmt.run({ userKey, word, lastSeen });
        }
      }
    }
  });
  tx(messages);
  // The ORIGINAL uid values, not the normalized keys — callers match these
  // back against their own freshly-fetched message objects (sync.js does
  // `newUids.includes(m.uid)`), so what goes out has to be what came in.
  return messages.filter((m) => !existing.has(uidKey(m.uid))).map((m) => m.uid);
}

/** True once this user has ANY search-word index at all — used to gate the
 * one-time backfill below so it runs exactly once (cheap `LIMIT 1` check on
 * every subsequent tick after that, not a real cost). */
export function hasSearchWords(userKey) {
  return !!db.prepare('SELECT 1 FROM search_words WHERE user_key=? LIMIT 1').get(userKey);
}

/** One-time bootstrap: indexes every message ALREADY sitting in the
 * envelope cache (potentially months/years of mail, across every account
 * and folder this user has) — upsertMessages()'s own indexing hook only
 * ever sees messages that are new-to-cache from here on, so without this a
 * mailbox that was fully synced before this feature existed would start
 * with an empty index and only slowly grow it from whatever mail happens
 * to arrive next, which is exactly backwards from "suggest things I
 * already have lots of mail from." Pure local read+write, no network I/O
 * (the data's already cached) — cheap even for a few thousand rows.
 * Returns how many rows it processed, for a one-line log at the call site. */
export function backfillSearchWords(userKey) {
  const rows = db.prepare('SELECT subject, from_name, from_addr, date FROM messages WHERE user_key=?').all(userKey);
  const tx = db.transaction((rs) => {
    for (const r of rs) {
      const m = { subject: r.subject, from: { name: r.from_name, address: r.from_addr } };
      const lastSeen = r.date || Date.now();
      for (const word of tokenizeMessage(m)) {
        wordUpsertStmt.run({ userKey, word, lastSeen });
      }
    }
  });
  tx(rows);
  return rows.length;
}

/**
 * Everyone this user has actually corresponded with, straight out of the
 * envelope cache — the raw material for "suggest contacts from my mail"
 * (server/index.js's GET /api/contacts/suggestions).
 *
 * Both directions count, and they're counted separately on purpose: `sent` is
 * how many messages went TO that address (read out of each row's to_json),
 * `received` is how many came FROM it. Someone you've written to is almost
 * certainly a real contact; someone who has only ever written to you might
 * equally be a newsletter, so the caller ranks on `sent` first. Nothing is
 * filtered here beyond needing an @ in the address — deciding what counts as
 * a contact is the caller's job, and this stays a plain projection of what's
 * in the cache.
 *
 * `accountIds` scopes the scan to accounts the caller actually means, since a
 * userKey's namespace holds an owner's own accounts AND anything they've
 * shared out (see unread.js's owner-key grouping for the same problem).
 *
 * A full-table scan by design, same as backfillSearchWords above: this runs
 * when someone opens the Contacts tab, not on any hot path, and it reads
 * cached rows only — no network I/O.
 */
export function correspondents(userKey, accountList = []) {
  if (!accountList.length) return [];
  const placeholders = accountList.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT account_id, folder, special_use, from_name, from_addr, to_json, date
       FROM messages WHERE user_key=? AND account_id IN (${placeholders})`
  ).all(userKey, ...accountList.map((a) => a.id));
  const sentFolderOf = new Map(accountList.map((a) => [a.id, a.sentFolder]));

  const byEmail = new Map();
  const note = (name, address, date, direction) => {
    const email = String(address || '').trim().toLowerCase();
    if (!email.includes('@')) return;
    let e = byEmail.get(email);
    if (!e) { e = { email, name: '', received: 0, sent: 0, last: 0 }; byEmail.set(email, e); }
    e[direction]++;
    if (date && date > e.last) e.last = date;
    // Keep the longest display name seen for this address: "Marko Novak" beats
    // "marko", and both beat the empty string a bare header gives you.
    const n = String(name || '').trim();
    if (n && !n.includes('@') && n.length > e.name.length) e.name = n;
  };

  for (const r of rows) {
    // Direction is decided by the FOLDER, not by the header: in a message
    // sitting in your inbox the From is the correspondent and the To is you
    // (plus whoever else was copied), and only in your own Sent folder does
    // the To list mean "people I wrote to". Counting every To as sent — the
    // first cut of this — credited you with having written to yourself once
    // per received message, and to every stranger CC'd alongside you.
    const isSent = r.special_use === '\\Sent' || (r.folder && r.folder === sentFolderOf.get(r.account_id));
    if (!isSent) { note(r.from_name, r.from_addr, r.date, 'received'); continue; }
    let to = [];
    try { to = JSON.parse(r.to_json || '[]') || []; } catch { continue; } // a malformed row shouldn't sink the whole scan
    for (const t of Array.isArray(to) ? to : []) note(t?.name, t?.address, r.date, 'sent');
  }
  return [...byEmail.values()];
}

// % and _ are real (if rare) LIKE wildcards — escaping them (paired with ESCAPE '\'
// on every LIKE clause that uses this) keeps arbitrary user-typed search text matching
// only as a literal substring, not silently matching more broadly than intended.
function likeEscape(s) { return String(s).replace(/[%_\\]/g, '\\$&'); }

// SQLite's LIKE folds case for ASCII only, so "übersicht" never found "Übersicht".
db.function('fold', { deterministic: true }, (s) => (s == null ? null : fold(s)));

/** `col LIKE %text%`, as LIKE matches it for plain ASCII. Anything else goes
 *  through fold() on both sides — only then, because it is a call into
 *  JavaScript per row where the plain form is not. */
function contains(cols, text) {
  const ascii = /^[\x00-\x7f]*$/.test(text);
  const like = `%${likeEscape(ascii ? text : fold(text))}%`;
  const sql = cols.map((c) => `${ascii ? c : `fold(${c})`} LIKE ? ESCAPE '\\'`).join(' OR ');
  return { sql: cols.length > 1 ? `(${sql})` : sql, params: cols.map(() => like) };
}

/** Best single completion for the search box's inline autocomplete — the
 * highest-count (tie-broken by most recent) word starting with `prefix`.
 * null if nothing matches (including an empty index — a brand-new install
 * just hasn't synced enough to have vocabulary yet, not an error). */
export function suggestWord(userKey, prefix) {
  const row = db.prepare("SELECT word FROM search_words WHERE user_key=? AND word LIKE ? ESCAPE '\\' ORDER BY count DESC, last_seen DESC LIMIT 1")
    .get(userKey, likeEscape(prefix) + '%');
  return row ? row.word : null;
}

// NULL means "has files, but this backend never says what they are called"
// (Microsoft, Exchange). A message without any file is not unknown: it has none.
const ATTACHMENT_NAMES = "COALESCE(attachment_names, CASE WHEN has_attachment = 1 THEN NULL ELSE '' END)";

/** One parsed search term (server/searchQuery.js) → a WHERE fragment + its bound
 *  params. Unscoped (field=null) covers subject/from/to — the exact same scope the
 *  live IMAP/EWS search backends use for an unscoped term (see imapClient.js's
 *  termToSearchObject) — never body, which isn't cached at all; callers MUST route a
 *  body-needing query elsewhere first (see buildCacheSearchClause below). */
function termToLikeClause(term) {
  const { field, text } = term;
  // Unknown values (0 for a size Graph never reports, or a date nobody could
  // read) come out as NULL, which satisfies neither a term nor its NOT.
  if (field === 'larger') return { sql: 'NULLIF(size, 0) > ?', params: [parseSize(text)] };
  if (field === 'smaller') return { sql: 'NULLIF(size, 0) < ?', params: [parseSize(text)] };
  if (field === 'before' || field === 'after' || field === 'newer_than' || field === 'older_than') {
    const w = dateWindow(term);
    return 'from' in w ? { sql: 'NULLIF(date, 0) >= ?', params: [w.from] } : { sql: 'NULLIF(date, 0) < ?', params: [w.to] };
  }
  if (field === 'is') return { sql: text === 'starred' ? 'flagged = 1' : `seen = ${text === 'read' ? 1 : 0}`, params: [] };
  // Picks folders, not messages, and is split off long before this
  // (searchQuery.js#splitFolderTerms). One that got here matches nothing.
  if (field === 'in') return { sql: '0', params: [] };
  // has:attachment — the one term every backend can answer, since the boolean is
  // cached for all of them. Kept separate from filetype: for exactly that reason.
  if (field === 'has') return { sql: 'has_attachment = 1', params: [] };
  // filetype:pdf. Matched as ".pdf" immediately before a space, which is what
  // the space-padded, space-separated storage format is for: a bare substring
  // would make filetype:doc find every .docx, and filetype:pdf find a file
  // called "pdf-notes.txt". A name with no extension simply never matches.
  if (field === 'filetype') {
    const ext = String(text).replace(/^\./, '').toLowerCase();
    return { sql: `${ATTACHMENT_NAMES} LIKE ? ESCAPE '\\'`, params: [`%.${likeEscape(ext)} %`] };
  }
  if (field === 'filename') return contains([ATTACHMENT_NAMES], text);
  if (field === 'subject') return contains(['subject'], text);
  if (field === 'from') return contains(['from_name', 'from_addr'], text);
  if (field === 'to') return contains(['to_json'], text);
  return contains(['subject', 'from_name', 'from_addr', 'to_json'], text);
}

/** Builds the WHERE-fragment + bound params for a parsed search query — required
 *  terms ANDed together, excluded terms NOT-wrapped. Plain SQL AND/NOT/OR composes
 *  directly here (no De Morgan trick needed, unlike imapClient.js's andAll — a SQL
 *  text fragment has no JS-object-key-collision problem to work around).
 *
 *  Throws if the query needs body search (server/searchQuery.js's
 *  queryNeedsBodySearch) — callers MUST check that first and route a body-needing
 *  query to a live IMAP/EWS fetch instead (message bodies are never cached at all).
 *  Failing loudly here catches a routing mistake at the source instead of silently
 *  returning results that are missing whatever the body: term would have matched. */
/* ---- the full-text half of a search, for accounts that have an index ----
 *
 * One parsed term becomes one FTS5 MATCH expression. The text is always wrapped
 * in double quotes (doubling any it contains), which turns it into a phrase and
 * so neutralises every FTS5 operator a person might type into a mail search box
 * — `AND`, `*`, `:`, `^`, `-` and parentheses are all just words here. The
 * trailing `*` then makes the LAST token of that phrase a prefix, so "contract"
 * finds "contracts" and "prilog" finds "prilogi", which is what a search box is
 * expected to do and what the LIKE path gives for free.
 */
function ftsMatchExpr({ field, text }, { bodyOnly = false } = {}) {
  const phrase = `"${String(text).replace(/"/g, '""')}"*`;
  if (bodyOnly) return `body : ${phrase}`;
  if (field === 'subject') return `subject : ${phrase}`;
  if (field === 'from') return `sender : ${phrase}`;
  if (field === 'to') return `recipients : ${phrase}`;
  if (field === 'body') return `body : ${phrase}`;
  return phrase; // unscoped — every column
}

/**
 * Membership of the FTS result set, as a WHERE fragment over `messages`.
 *
 * Written as a row-value IN over a NON-correlated subquery on purpose. The
 * obvious alternative — `EXISTS (… WHERE mc.uid = messages.uid AND … MATCH ?)`
 * — reads better and is a trap: correlating it runs one full-text lookup per
 * candidate row. This form is evaluated once, materialised, and then each
 * message row is probed against it through its own primary key (verified with
 * EXPLAIN QUERY PLAN: `LIST SUBQUERY` + `SEARCH messages USING INDEX
 * sqlite_autoindex_messages_1`).
 *
 * Nothing here filters by account. It doesn't need to: only accounts with the
 * flag on ever get rows written into message_fts, so an account without an
 * index simply contributes nothing — which is exactly why a `body:` term has to
 * be routed live for those accounts rather than answered from here. See
 * bodySearchServable() below.
 */
function ftsInClause(userKey, matchExpr) {
  return {
    sql: `(account_id, folder, uid) IN (
      SELECT mc.account_id, mc.folder, mc.uid FROM message_fts f
      JOIN message_content mc ON mc.rowid = f.rowid
      WHERE mc.user_key = ? AND f.message_fts MATCH ?)`,
    params: [userKey, matchExpr],
  };
}

/**
 * Builds the WHERE-fragment + bound params for a parsed search query — required
 *  terms ANDed together, excluded terms NOT-wrapped. Plain SQL AND/NOT/OR composes
 *  directly here (no De Morgan trick needed, unlike imapClient.js's andAll — a SQL
 *  text fragment has no JS-object-key-collision problem to work around).
 *
 *  `indexed` (with `userKey`) says at least one account in scope has a full-text
 *  index; `bodyOk` says they ALL do (bodySearchServable()). The two differ only
 *  in a mixed unified view, and the difference matters: widening an unscoped
 *  term to the body is safe there (an un-indexed account simply matches nothing
 *  extra), while answering a `body:` term is not — it would silently return the
 *  indexed half of the mailbox and look complete. So `indexed` enables the FTS
 *  clauses and `bodyOk` alone lifts the refusal below.
 *
 *  With `indexed` set it changes two things and nothing else:
 *
 *    - a `body:` term becomes an FTS membership test instead of being refused
 *    - an UNSCOPED term additionally matches the body, as
 *      `(subject/from/to LIKE … OR body MATCHES …)`
 *
 *  That second one is a deliberate widening: an unscoped search on an indexed
 *  account searches the whole message, which is the entire point of having
 *  turned the index on. Scoped subject:/from:/to: terms are left on the LIKE
 *  path, which is a substring match and so strictly more permissive than the
 *  token-prefix match FTS would add.
 *
 *  Without `indexed`, throws if the query needs body search (server/searchQuery.js's
 *  queryNeedsBodySearch) — callers MUST check that first and route a body-needing
 *  query to a live IMAP/EWS fetch instead (those bodies are not indexed at all).
 *  Failing loudly here catches a routing mistake at the source instead of silently
 *  returning results that are missing whatever the body: term would have matched. */
function buildCacheSearchClause(q, { indexed = false, bodyOk = indexed, userKey = null } = {}) {
  if (!bodyOk && queryNeedsBodySearch(q)) throw new Error('cache: query needs body search, not servable from cache');
  const { required, excluded } = parseSearchQuery(q);
  const parts = [];
  const params = [];
  const clauseFor = (t) => {
    if (!indexed) return termToLikeClause(t);
    if (t.field === 'body') return ftsInClause(userKey, ftsMatchExpr(t));
    const like = termToLikeClause(t);
    if (t.field) return like; // subject:/from:/to: — LIKE already covers these more broadly
    const fts = ftsInClause(userKey, ftsMatchExpr(t, { bodyOnly: true }));
    return { sql: `(${like.sql} OR ${fts.sql})`, params: [...like.params, ...fts.params] };
  };
  for (const t of required) {
    const { sql, params: p } = clauseFor(t);
    parts.push(sql);
    params.push(...p);
  }
  for (const t of excluded) {
    const { sql, params: p } = clauseFor(t);
    parts.push(`NOT ${sql}`);
    params.push(...p);
  }
  return { sql: parts.length ? parts.join(' AND ') : '1=1', params };
}

/**
 * Can this query's body terms be answered from the index for ALL of these
 * accounts? The routing question, asked once per request by server/index.js.
 *
 * A query with no body term never needs the index (`true` — the envelope cache
 * already serves it). A query with one needs every account in scope to be
 * indexed, because a search that quietly skipped the un-indexed half of a
 * unified view would look like an answer and be a lie. When this is false for a
 * mixed set, the caller sweeps the un-indexed accounts live and merges.
 */
export function bodySearchServable(q, accounts) {
  if (!q || !queryNeedsBodySearch(q)) return true;
  return (accounts || []).length > 0 && accounts.every((a) => !!a.searchIndex);
}

/** Every UID currently cached for a folder — used to drive the flags-only
 * reconciliation pass (see imapClient.js#refreshFlags), which needs the
 * complete cached set regardless of where each message ranks in a
 * date-based "newest N" selection. */
export function getCachedUids(userKey, accountId, folder) {
  return db.prepare('SELECT uid FROM messages WHERE user_key=? AND account_id=? AND folder=?')
    .all(userKey, accountId, folder).map((r) => uidOut(r.uid));
}

/** How many cached rows in this folder are currently unread. Used by the
 * poller to notice that a folder's read state moved during a cycle — see
 * sync.js#pollFolder, which samples it before and after. */
export function countUnseenRows(userKey, accountId, folder) {
  return db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_key=? AND account_id=? AND folder=? AND deleted=0 AND seen=0')
    .get(userKey, accountId, folder).n;
}

/** How many messages this folder currently has IN THE CACHE — i.e. how many
 * the UI would actually list, which is deliberately not the same question as
 * the folder's server-side total (see getFolders' `total`, filled from a real
 * STATUS). smtpClient.js#refreshSentFolder samples this before and after a
 * post-send sync: the server total can already include the just-sent copy
 * while the fetch that ran a moment earlier didn't return it yet, so only the
 * row count answers "is it actually visible to the user now?". */
export function countRows(userKey, accountId, folder) {
  return db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_key=? AND account_id=? AND folder=?')
    .get(userKey, accountId, folder).n;
}

const flagsOnlyStmt = db.prepare(
  'UPDATE messages SET seen=?, flagged=?, answered=?, forwarded=?, deleted=? WHERE user_key=? AND account_id=? AND folder=? AND uid=?'
);
/**
 * Applies a flags-only snapshot from refreshFlags — updates just the flag
 * columns for whichever UIDs the server actually returned (deleted-and-gone
 * UIDs simply won't appear in `rows`, and are left alone here; a full
 * listMessages pass is what prunes those, not this).
 *
 * Returns `{ changed, unseenDelta }` describing what this snapshot actually
 * moved, which is what makes cross-client read state work: this is the ONLY
 * place Hmelj ever notices that a message was read (or un-read, or starred)
 * on a completely different client — a phone IMAP app, Outlook, Roundcube.
 * It used to write these silently, so a mark-read on your phone updated
 * SQLite and told nobody: no SSE event, no count refresh, and the browser
 * only found out via the next accidental reconcile. sync.js now broadcasts
 * on a non-zero `changed`. See the caller.
 */
export function applyFlagsSnapshot(userKey, accountId, folder, rows) {
  if (!rows.length) return { changed: 0, unseenDelta: 0 };
  // The pre-state for exactly the UIDs in this snapshot, so "changed" means
  // genuinely different rather than "we ran an UPDATE" (SQLite counts a
  // no-op write as a change, so statement.changes can't answer this).
  const prev = new Map();
  const stmt = db.prepare('SELECT uid, seen, flagged, answered, forwarded, deleted FROM messages WHERE user_key=? AND account_id=? AND folder=?');
  for (const r of stmt.all(userKey, accountId, folder)) prev.set(uidKey(r.uid), r);

  let changed = 0;
  let unseenDelta = 0;
  for (const r of rows) {
    const p = prev.get(uidKey(r.uid));
    if (!p) continue; // not cached (yet) — upsertMessages owns that row, not us
    const seen = r.seen ? 1 : 0;
    if (p.seen !== seen) unseenDelta += seen ? -1 : 1;
    if (p.seen !== seen || p.flagged !== (r.flagged ? 1 : 0)
      || p.answered !== (r.answered ? 1 : 0) || p.forwarded !== (r.forwarded ? 1 : 0)
      || p.deleted !== (r.deleted ? 1 : 0)) changed++;
  }

  const tx = db.transaction((rs) => {
    for (const r of rs) flagsOnlyStmt.run(r.seen ? 1 : 0, r.flagged ? 1 : 0, r.answered ? 1 : 0, r.forwarded ? 1 : 0, r.deleted ? 1 : 0, userKey, accountId, folder, uidKey(r.uid));
  });
  tx(rows);
  return { changed, unseenDelta };
}

/**
 * Drop cached rows that are no longer present in a fresh fetch — but only
 * within the fetched window (>= the lowest UID just fetched), since the
 * cache intentionally only covers the newest BACKFILL_LIMIT messages per
 * folder; older, never-fetched UIDs must not be touched.
 */
export function pruneMissing(userKey, accountId, folder, fetchedUids) {
  if (!fetchedUids.length) return;
  const minUid = Math.min(...fetchedUids.map(Number));
  // A non-numeric id set (an EWS account's opaque ItemIds) makes that floor
  // NaN, and every comparison against NaN is false — so this used to delete
  // nothing at all for Exchange, leaving messages deleted on the server
  // cached forever and inflating that account's unread count. That case has
  // its own function; route to it rather than running a no-op query.
  if (!Number.isFinite(minUid)) return pruneMissingExact(userKey, accountId, folder, fetchedUids);
  const keys = fetchedUids.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');
  // CAST because the column is TEXT (see uidKey): an unqualified `uid>=?`
  // would compare '9' against '1200' lexicographically.
  db.prepare(
    `DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=? AND CAST(uid AS INTEGER)>=? AND uid NOT IN (${placeholders})`
  ).run(userKey, accountId, folder, minUid, ...keys);
}

/**
 * Same purpose as pruneMissing() above (drop cached rows a fresh fetch no
 * longer reports), but a pure set-difference delete with no "at or above the
 * lowest id just fetched" floor — pruneMissing's floor only makes sense
 * because IMAP UIDs are monotonically increasing with arrival order, a
 * guarantee message ids from other protocols (e.g. an Exchange account's
 * opaque ItemId) don't carry at all; applying pruneMissing's floor logic to
 * those would prune by accidental string-lexicographic comparison instead of
 * anything meaningful. Same safety caveat applies here as there: only call
 * this when `fetchedIds` is a *complete* fetch of the folder's tracked
 * window, never a truncated on-demand scan — otherwise this would delete
 * legitimately-cached messages the narrower fetch simply didn't ask about.
 */
export function pruneMissingExact(userKey, accountId, folder, fetchedIds) {
  if (!fetchedIds.length) return;
  const keys = fetchedIds.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');
  db.prepare(
    `DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid NOT IN (${placeholders})`
  ).run(userKey, accountId, folder, ...keys);
}

/** True if this (account, folder) has ever been synced before — used to
 * suppress running filters against a folder's very first backfill (that
 * backlog isn't "new mail," and blindly running delete/move filter actions
 * against a user's entire pre-existing mailbox the first time we see it
 * would be destructive). */
export function hasSyncedBefore(userKey, accountId, folder) {
  return !!db.prepare('SELECT 1 FROM sync_state WHERE user_key=? AND account_id=? AND folder=?').get(userKey, accountId, folder);
}

// ---------- filter send ledger (see server/filters.js) ----------
//
// "Has this filter already sent something about this message?" — the record
// that makes `redirect` and `reply` fire exactly once per delivered message,
// for good, across every path that can run a filter.
//
// filters.js#claimFiled already stops the ONE case the background poller
// creates (our own copy landing in a folder that is itself polled). It cannot
// help with the others: /api/filters/run re-reads the newest 200 messages and
// runs every rule over all of them regardless of age, so a redirect rule whose
// message is still sitting in INBOX forwarded it again on every single manual
// run — and again on every Inbox load with `runFiltersOnLoad` on. A restart
// also empties claimFiled's in-memory map.
//
// Keyed on the Message-ID rather than a uid, deliberately: a uid is per-folder
// and a MOVE mints a new one, so the same delivered mail has several over its
// life, while its Message-ID is stable across folders, servers and restarts —
// which is exactly the identity "once per delivered message" is about. On disk
// rather than in memory for the same reason: surviving a restart is the point.
db.exec(`
CREATE TABLE IF NOT EXISTS filter_sends (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  filter_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (user_key, account_id, message_key, filter_id)
);

-- "This filter has already been applied to this message." Same shape and same
-- claim idiom as filter_sends above, asking the broader question: not only
-- "has this been forwarded", but "has this been moved/deleted/marked". It is
-- what lets a filter run be repeated safely, which is what lets Hmelj catch up
-- on mail that arrived while it was not running (see server/filterState.js).
CREATE TABLE IF NOT EXISTS filter_applied (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  filter_id TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (user_key, account_id, message_key, filter_id)
);
CREATE INDEX IF NOT EXISTS idx_filter_applied_at ON filter_applied (applied_at);
`);

const claimSendStmt = db.prepare(
  'INSERT OR IGNORE INTO filter_sends (user_key, account_id, message_key, filter_id, sent_at) VALUES (?, ?, ?, ?, ?)'
);
// Long enough that no plausible re-run window reaches past it, short enough
// that the table stays small. Swept on the way in, like filters.js's own map.
const FILTER_SEND_TTL_MS = 90 * 24 * 3600e3;
let lastSendSweep = 0;

/**
 * Claims the right to send for (message, filter). Returns true exactly once —
 * the caller may send — and false every time after, forever.
 *
 * INSERT OR IGNORE plus a `changes` check rather than SELECT-then-INSERT: the
 * decision and the record are then one atomic statement, so two filter runs
 * racing on the same message (a manual run landing on top of a poll) can't
 * both read "not sent yet" and both send.
 *
 * @param messageKey the message's Message-ID, or a folder/uid fallback for the
 *   rare message that has none — see filters.js.
 */
/**
 * "Has this filter already been applied to this message?" — true exactly once.
 *
 * The sibling of claimFilterSend above, and the same claim idiom, but a
 * broader question: that one exists so a `redirect` cannot forward twice, this
 * one so a message cannot be MOVED, deleted or marked twice by the same rule.
 *
 * It is what makes filters safe to re-run, which is what makes catching up
 * after downtime possible at all. Without it the only thing standing between a
 * restart and a second pass over the same mail was a two-day window, and a
 * two-day window is also what made an outage longer than two days leave mail
 * unfiltered forever.
 *
 * Keyed on Message-ID for the reason spelled out on filter_sends: a uid is
 * per-folder and a MOVE mints a new one, while a Message-ID survives folders,
 * servers and restarts — which is exactly the identity "once per delivered
 * message" is about.
 *
 * In the disposable cache rather than DATA_DIR, deliberately: losing it costs
 * at most one repeated filter run, which is bounded by the high-water mark in
 * DATA_DIR (server/filterState.js) that decides how far back a run may reach.
 * The two are belt and braces, and only the cheap one is in the cache.
 */
export function claimFilterApplied(userKey, accountId, messageKey, filterId) {
  const now = Date.now();
  if (now - lastAppliedSweep > 3600e3) {
    lastAppliedSweep = now;
    db.prepare('DELETE FROM filter_applied WHERE applied_at < ?').run(now - FILTER_SEND_TTL_MS);
  }
  return db.prepare(`INSERT OR IGNORE INTO filter_applied (user_key, account_id, message_key, filter_id, applied_at)
    VALUES (?, ?, ?, ?, ?)`).run(userKey, accountId || '', String(messageKey), String(filterId), now).changes > 0;
}
let lastAppliedSweep = 0;

/** Undoes a claim whose actions then failed, so a later run can retry it —
 *  same reasoning as releaseFilterSend. */
export function releaseFilterApplied(userKey, accountId, messageKey, filterId) {
  db.prepare('DELETE FROM filter_applied WHERE user_key=? AND account_id=? AND message_key=? AND filter_id=?')
    .run(userKey, accountId || '', String(messageKey), String(filterId));
}

export function claimFilterSend(userKey, accountId, messageKey, filterId) {
  const now = Date.now();
  if (now - lastSendSweep > 3600e3) {
    lastSendSweep = now;
    db.prepare('DELETE FROM filter_sends WHERE sent_at < ?').run(now - FILTER_SEND_TTL_MS);
  }
  return claimSendStmt.run(userKey, accountId || '', String(messageKey), String(filterId), now).changes > 0;
}

/** Whether it was claimed. For the sends of an outbox that an older Hmelj noted
 *  here; since then they are kept in DATA_DIR (scheduledSend.js#statusOf). */
export function wasFilterSendClaimed(userKey, accountId, messageKey, filterId) {
  return !!db.prepare('SELECT 1 FROM filter_sends WHERE user_key=? AND account_id=? AND message_key=? AND filter_id=?')
    .get(userKey, accountId || '', String(messageKey), String(filterId));
}

/** Undoes a claim whose send then failed, so a later run can retry it. Without
 *  this a transient SMTP error would silently mean the forward never happens at
 *  all — the claim would stand as if it had been delivered. */
export function releaseFilterSend(userKey, accountId, messageKey, filterId) {
  db.prepare('DELETE FROM filter_sends WHERE user_key=? AND account_id=? AND message_key=? AND filter_id=?')
    .run(userKey, accountId || '', String(messageKey), String(filterId));
}

// ---------- message content cache (see server/contentCache.js) ----------

/** Parsed message content for uid, or null on a cache miss OR the "known
 * too big, don't cache" marker row (content_json NULL either way — the
 * caller can't tell the difference and doesn't need to, both mean "go live
 * for this one"). */
export function getMessageContent(userKey, accountId, folder, uid) {
  const row = db.prepare('SELECT content_json FROM message_content WHERE user_key=? AND account_id=? AND folder=? AND uid=?')
    .get(userKey, accountId, folder, uidKey(uid));
  if (!row || row.content_json == null) return null;
  try { return JSON.parse(row.content_json); } catch { return null; } // corrupt row — treat as a miss, next open just re-fetches live
}

/** `msg` null means "fetched, but over the size cap" — see the table comment above.
 *  Returns the row's rowid, which is also its message_fts rowid (see that table's
 *  comment) — indexMessageContent() below needs it and this is the one moment it
 *  is free. `indexed_at` is reset on every write: the body just changed, so
 *  whatever is in the index for it is now stale.
 *
 *  `preview` is the list snippet the caller derived from `msg` (cache.js stores
 *  JSON and does not know which fields are prose — server/contentCache.js does).
 *  Written onto the envelope row here because this is the one place every body
 *  enters the cache. Taken even for an over-the-cap message: the snippet lives
 *  on the envelope row, so it does not depend on the body being kept. No
 *  envelope row yet (a message opened in a folder that is not synced) is fine —
 *  the UPDATE matches nothing and backfillPreviews() picks it up later. */
export function saveMessageContent(userKey, accountId, folder, uid, msg, size, preview = null) {
  if (msg) {
    try { indexAttachments(userKey, accountId, folder, uid, msg.attachments); } catch { /* the page is a convenience — never fail a cache write for it */ }
  }
  const row = db.prepare(`
    INSERT INTO message_content (user_key, account_id, folder, uid, content_json, size, cached_at, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT (user_key, account_id, folder, uid) DO UPDATE SET
      content_json=excluded.content_json, size=excluded.size, cached_at=excluded.cached_at, indexed_at=NULL
    RETURNING rowid
  `).get(userKey, accountId, folder, uidKey(uid), msg == null ? null : JSON.stringify(msg), size, Date.now());
  if (typeof preview === 'string') {
    try { setPreviewStmt.run(preview, userKey, accountId, folder, uidKey(uid)); } catch { /* a list nicety — never fail a cache write for it */ }
  }
  return row?.rowid ?? null;
}

/** Adds one flag to a cached message in place. Its own statement rather than a
 *  save: the body is unchanged, so its search index and its age stay as they are. */
export function addMessageContentFlag(userKey, accountId, folder, uid, flag) {
  const msg = getMessageContent(userKey, accountId, folder, uid);
  if (!msg || msg.flags?.includes(flag)) return;
  msg.flags = [...(msg.flags || []), flag];
  db.prepare('UPDATE message_content SET content_json=? WHERE user_key=? AND account_id=? AND folder=? AND uid=?')
    .run(JSON.stringify(msg), userKey, accountId, folder, uidKey(uid));
}

const setPreviewStmt = db.prepare('UPDATE messages SET preview=? WHERE user_key=? AND account_id=? AND folder=? AND uid=?');

/** How many rows one backfill tick handles, and how long it then yields. Each
 *  row is a JSON extract in SQLite plus an HTML-to-text pass in JS, and
 *  better-sqlite3 is synchronous, so a tick has to stay short enough that a
 *  request arriving meanwhile is not noticeably held up. */
const PREVIEW_BACKFILL_CHUNK = 200;
/** Bodies read in one slice. They are the expensive part: scattered over the whole file. */
const PREVIEW_BACKFILL_BODIES = 25;
const PREVIEW_BACKFILL_PAUSE_MS = 250;
/** A full pass after boot, then again now and then: a body can be cached BEFORE
 *  its envelope row exists (opened in a folder the poller had not listed yet),
 *  and then nothing else would ever fill that row's snippet. */
const PREVIEW_BACKFILL_EVERY_MS = 60 * 60e3;
/** Neither part is worth handing over whole: previewText() only ever looks at
 *  the first 20k characters of what it is given, and an HTML newsletter can be
 *  megabytes. Generous for the HTML because its first stretch is often nothing
 *  but <head> and <style>. */
const PREVIEW_TEXT_MAX = 20000;
const PREVIEW_HTML_MAX = 256 * 1024;

/**
 * Fills `messages.preview` for rows whose body is already in message_content
 * but whose snippet was never worked out — everything cached before the column
 * existed, plus the body-before-envelope gap described above.
 *
 * Only ever reads what is already on disk: the whole point is that the list can
 * show a snippet without anything being fetched from a mail server for it. A
 * message whose body is not cached simply keeps NULL until it is opened or
 * proactively cached, and the client leaves the line out.
 *
 * Walks the rows WITHOUT a snippet (idx_messages_no_preview) and probes message_content
 * by key. The other way round, one statement had to read every cached body before it
 * could say that there was nothing to do: over a minute on a slow disk, every hour, with
 * the whole server waiting. A slice per tick with a pause in between, timers unref'd, so
 * it never holds the process open and never stalls a request for long; a restart part-way
 * through just starts over, which costs nothing because finished rows no longer match.
 *
 * `makePreview({text, html})` is passed in for the same reason saveMessageContent
 * takes a finished string: turning a body into a snippet is contentCache.js's
 * business. Returns a handle whose stop() ends the loop (tests use it).
 */
export function backfillPreviews(makePreview, { startDelayMs = 20e3, chunk = PREVIEW_BACKFILL_CHUNK, pauseMs = PREVIEW_BACKFILL_PAUSE_MS, everyMs = PREVIEW_BACKFILL_EVERY_MS, onPassDone = null } = {}) {
  // json_valid() first: one corrupt row would otherwise make json_extract throw
  // and take the whole slice down with it, every pass, forever. json_type() so a
  // part mailparser stored as `false` (no HTML) does not come back as the text "0".
  const step = db.prepare(`
    SELECT rowid AS mr, user_key, account_id, folder, uid FROM messages INDEXED BY idx_messages_no_preview
    WHERE preview IS NULL AND (user_key, account_id, folder, uid) > (?, ?, ?, ?)
    ORDER BY user_key, account_id, folder, uid LIMIT ?`);
  const body = db.prepare(`
    SELECT
      CASE WHEN json_valid(content_json) AND json_type(content_json, '$.text') = 'text'
        THEN substr(json_extract(content_json, '$.text'), 1, ${PREVIEW_TEXT_MAX}) END AS text,
      CASE WHEN json_valid(content_json) AND json_type(content_json, '$.html') = 'text'
        THEN substr(json_extract(content_json, '$.html'), 1, ${PREVIEW_HTML_MAX}) END AS html
    FROM message_content
    WHERE user_key=? AND account_id=? AND folder=? AND uid=? AND content_json IS NOT NULL`);
  // `preview IS NULL` again: the write path may have filled it between the read
  // and this write, with a snippet made from the very same body.
  const write = db.prepare('UPDATE messages SET preview=? WHERE rowid=? AND preview IS NULL');
  let timer = null;
  let stopped = false;
  const START = ['', '', '', ''];
  let after = START;
  let filled = 0;
  const schedule = (fn, ms) => {
    if (stopped) return;
    timer = setTimeout(fn, ms);
    timer.unref?.();
  };
  const tick = () => {
    if (stopped) return;
    let rows;
    const found = [];
    try {
      rows = step.all(...after, chunk);
      for (const m of rows) {
        const key = [m.user_key, m.account_id, m.folder, m.uid];
        after = key;
        const b = body.get(...key);
        if (b && found.push({ ...b, mr: m.mr }) >= PREVIEW_BACKFILL_BODIES) break;
      }
    } catch (e) { clog.warn('Preview backfill stopped:', e.message); return; }
    if (!rows.length) {
      if (filled) clog.info(`Preview backfill: filled ${filled} list preview(s) from cached bodies`);
      onPassDone?.(filled);
      after = START;
      filled = 0;
      schedule(tick, everyMs);
      return;
    }
    const out = found.map((r) => {
      let p = '';
      // One odd body is not worth stopping for; '' marks it done so it is not
      // retried on every pass.
      try { p = String(makePreview({ text: r.text, html: r.html }) || ''); } catch { p = ''; }
      return [p, r.mr];
    });
    try {
      db.transaction(() => { for (const [p, mr] of out) filled += write.run(p, mr).changes; })();
    } catch (e) { clog.warn('Preview backfill stopped:', e.message); return; }
    schedule(tick, pauseMs);
  };
  schedule(tick, startDelayMs);
  return { stop() { stopped = true; if (timer) clearTimeout(timer); } };
}

/** Drops one message's cached content — for a write that made it stale on its
 *  own (answering a meeting invitation: Exchange rewrites the item and usually
 *  files it elsewhere). The envelope row is left to the folder re-sync. */
export function removeMessageContent(userKey, accountId, folder, uid) {
  const where = 'user_key=? AND account_id=? AND folder=? AND uid=?';
  const args = [userKey, accountId, folder, uidKey(uid)];
  // Index first, while the message_content row that carries its rowid still
  // exists — the other order orphans the FTS entry, and an orphan in a
  // contentless table cannot be found again to delete.
  db.prepare(`DELETE FROM message_fts WHERE rowid IN (SELECT rowid FROM message_content WHERE ${where})`).run(...args);
  db.prepare(`DELETE FROM message_content WHERE ${where}`).run(...args);
}

/** The newest `limit` cached envelopes' uids for a folder, by date — the
 * proactive-caching window sync.js's backfill pass fills content in for. */
export function getRecentUids(userKey, accountId, folder, limit) {
  return db.prepare('SELECT uid FROM messages WHERE user_key=? AND account_id=? AND folder=? AND deleted=0 ORDER BY date DESC LIMIT ?')
    .all(userKey, accountId, folder, limit).map((r) => uidOut(r.uid));
}

/** Which of `uids` already have a message_content row (cached content OR the
 * "too big" marker — either way, already handled, nothing to fetch). */
export function getCachedContentUids(userKey, accountId, folder, uids) {
  if (!uids.length) return [];
  const keys = uids.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');
  return db.prepare(`SELECT uid FROM message_content WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${placeholders})`)
    .all(userKey, accountId, folder, ...keys).map((r) => uidOut(r.uid));
}

/** Drop cached content for anything that's fallen out of the current
 * top-`contentCacheLimit` window (aged out, or genuinely gone from the
 * folder) — keeps this table bounded to the configured size instead of
 * growing forever. `keepUids` is the folder's current recent-window list
 * (getRecentUids's own return), so this is safe to call every tick. */
export function pruneMessageContent(userKey, accountId, folder, keepUids) {
  // Both branches drop the FTS rows first, for the reason in removeMessageContent:
  // the rowid that identifies an index entry only exists on the content row.
  if (!keepUids.length) {
    const where = 'user_key=? AND account_id=? AND folder=?';
    db.prepare(`DELETE FROM message_fts WHERE rowid IN (SELECT rowid FROM message_content WHERE ${where})`).run(userKey, accountId, folder);
    db.prepare(`DELETE FROM message_content WHERE ${where}`).run(userKey, accountId, folder);
    return;
  }
  const keys = keepUids.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');
  const where = `user_key=? AND account_id=? AND folder=? AND uid NOT IN (${placeholders})`;
  db.prepare(`DELETE FROM message_fts WHERE rowid IN (SELECT rowid FROM message_content WHERE ${where})`)
    .run(userKey, accountId, folder, ...keys);
  db.prepare(`DELETE FROM message_content WHERE ${where}`).run(userKey, accountId, folder, ...keys);
}

/* ---------------- full-text index (see the message_fts table comment) ----------------
 *
 * Writing the index is deliberately split from writing message_content: the
 * content cache is unconditional, the index is per-account opt-in, and the text
 * that goes into it (HTML flattened to words) is shaped by the caller, which is
 * the one holding the parsed message. server/contentCache.js is that caller.
 *
 * Deleting is the opposite — always unconditional, wherever content rows go
 * away, so that turning the flag off, emptying a folder or dropping an account
 * can never leave entries behind that go on matching searches. */

/** Puts one message's text into the index, replacing whatever was there for it.
 *  `rowid` is saveMessageContent()'s return value. The DELETE is not optional —
 *  see the table comment on why a double INSERT leaves stale terms behind. */
export function indexMessageContent(rowid, { body = '', subject = '', sender = '', recipients = '' } = {}) {
  if (!rowid) return;
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM message_fts WHERE rowid=?').run(rowid);
    db.prepare('INSERT INTO message_fts (rowid, body, subject, sender, recipients) VALUES (?, ?, ?, ?, ?)')
      .run(rowid, body || '', subject || '', sender || '', recipients || '');
    db.prepare('UPDATE message_content SET indexed_at=? WHERE rowid=?').run(Date.now(), rowid);
  });
  tx();
}

/**
 * Cached-but-not-yet-indexed rows for an ACCOUNT, oldest content first.
 *
 * Account-wide rather than per-folder, deliberately. Content is cached for any
 * folder a message is OPENED in, including ones the poller never visits —
 * Trash, All Mail, anything out of sync scope. A per-folder worklist is only
 * ever consulted for folders that are polled, so rows cached in those other
 * folders (typically: everything opened before the setting was switched on)
 * would sit unindexed forever, showing a "waiting" count that never drains.
 *
 * Skips the "too big to cache" marker rows (content_json NULL): there is no
 * text to index and they would otherwise be picked up on every single tick.
 */
export function unindexedContent(userKey, accountId, limit) {
  return db.prepare(`
    SELECT rowid, uid, folder, content_json FROM message_content
    WHERE user_key=? AND account_id=? AND indexed_at IS NULL AND content_json IS NOT NULL
    ORDER BY cached_at ASC LIMIT ?
  `).all(userKey, accountId, limit)
    .map((r) => ({ rowid: r.rowid, uid: uidOut(r.uid), folder: r.folder, contentJson: r.content_json }));
}

/** Drops an account's whole index — what turning `searchIndex` off does. The
 *  cached CONTENT is left alone: it is what makes opening a message fast, and
 *  it is governed by its own setting. Only the index goes. */
/* ---------- follow-up reminders (server/followUps.js) ---------- */

/**
 * The conversation key the cache gave OUR sent copy, found by its Message-ID.
 *
 * This is what makes reply detection backend-neutral. The thread key is the
 * conversation root's Message-ID on IMAP, but Exchange's and Graph's
 * ConversationId — a value nobody can predict at send time. Reading it back off
 * the sent copy means the key is computed by the same code, the same way, for
 * our message and for any reply to it, whatever the account is.
 *
 * `messageId` must already be normalised (threading.js#normalizeId): that is
 * the form all three clients store.
 */
export function findThreadKeyFor(userKey, accountId, messageId) {
  if (!messageId) return null;
  const r = db.prepare(
    'SELECT thread_id FROM messages WHERE user_key=? AND account_id=? AND message_id=? AND thread_id IS NOT NULL LIMIT 1',
  ).get(userKey, accountId, messageId);
  return r?.thread_id || null;
}

/** Where our sent copy is, by Message-ID — so the Follow up list can open the
 *  message itself. Its folder as well as its uid: the copy may sit in whatever
 *  the account calls its Sent folder, and on Gmail it can also appear under a
 *  label. The Sent copy is preferred when there is more than one. */
export function locateByMessageId(userKey, accountId, messageId) {
  if (!messageId) return null;
  const r = db.prepare(`
    SELECT folder, uid FROM messages
     WHERE user_key=? AND account_id=? AND message_id=? AND deleted=0
     ORDER BY CASE WHEN special_use = '\\Sent' THEN 0 ELSE 1 END, date DESC
     LIMIT 1`).get(userKey, accountId, messageId);
  return r ? { folder: r.folder, uid: uidOut(r.uid) } : null;
}

/**
 * Has anyone answered? True when the conversation holds a message that arrived
 * after `sinceMs`, is not from one of `ownAddresses`, and is not in one of
 * `excludeFolders` (Sent and Drafts — a draft of your own reply, or a second
 * message you sent yourself, is not an answer).
 *
 * One indexed lookup (idx_messages_thread), and nothing asked of the mail
 * server: replies land in folders the sync already keeps current.
 */
export function hasReplyInThread(userKey, accountId, threadKey, sinceMs, { ownAddresses = [], ownDomains = [], excludeFolders = [] } = {}) {
  if (!threadKey) return false;
  const own = ownAddresses.map((a) => String(a).toLowerCase()).filter(Boolean);
  // Catch-all domains (server/catchAll.js): a message from ANY address at one
  // of them is the user's own, so it is not a reply either. Empty for everyone
  // who has none, and then the query is the one it always was.
  const domains = ownDomains.map((d) => String(d).toLowerCase()).filter(Boolean);
  const folders = excludeFolders.filter(Boolean);
  const r = db.prepare(`
    SELECT 1 FROM messages
     WHERE user_key=? AND account_id=? AND thread_id=? AND deleted=0 AND date > ?
       ${own.length ? `AND LOWER(COALESCE(from_addr, '')) NOT IN (${own.map(() => '?').join(',')})` : ''}
       ${domains.map(() => `AND LOWER(COALESCE(from_addr, '')) NOT LIKE ? ESCAPE '\\'`).join(' ')}
       ${folders.length ? `AND folder NOT IN (${folders.map(() => '?').join(',')})` : ''}
       AND COALESCE(special_use, '') NOT IN ('\\Sent', '\\Drafts')
     LIMIT 1`).get(userKey, accountId, threadKey, sinceMs, ...own, ...domains.map((d) => `%@${likeEscape(d)}`), ...folders);
  return !!r;
}

/* ---------- storage report (Settings › Storage) ---------- */

/**
 * Which human category a table or index belongs to, by its SQLite name.
 *
 * dbstat reports every b-tree separately — tables, explicit indexes, and the
 * `sqlite_autoindex_<table>_<n>` ones SQLite creates for a PRIMARY KEY or
 * UNIQUE — and an index is part of what its table costs. So the autoindex
 * prefix and suffix are stripped first, and then the name is matched most
 * specific first: `message_content` and `message_fts` both start with
 * `message`, and `messages` must not swallow either.
 */
/* ---------------- the Attachments page ----------------
 *
 * One row per real attachment (not an image the body draws inline) of every
 * message whose body has been cached. Written by saveMessageContent from the
 * parsed message it is already holding, so it costs no extra fetch, and filled
 * once for bodies cached before this existed (backfillAttachmentIndex).
 *
 * Deliberately NOT removed when a cached body ages out of the newest-N window
 * (pruneMessageContent): the attachment is still in the mailbox, and opening it
 * fetches it live, so the page keeps covering more than the body cache does.
 * What hides a row is its message being gone — every read joins `messages`, so
 * a moved or deleted message drops out at once, and pruneAttachmentIndex tidies
 * the leftovers.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS attachment_index (
  user_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  uid TEXT NOT NULL,
  idx INTEGER NOT NULL,
  filename TEXT,
  content_type TEXT,
  size INTEGER,
  PRIMARY KEY (user_key, account_id, folder, uid, idx)
);
CREATE TABLE IF NOT EXISTS cache_flags (name TEXT PRIMARY KEY, value TEXT);
`);

const insAttachment = db.prepare(`INSERT OR REPLACE INTO attachment_index
  (user_key, account_id, folder, uid, idx, filename, content_type, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

// Parts a mail client hands over as "attachments" that nobody would call a
// file: the invitation an invite is drawn from, Gmail's AMP copy of the body,
// a bounce's machine-readable report.
const NOT_A_FILE = /^(text\/calendar|text\/x-amp-html|text\/html|text\/plain|message\/(global-)?(headers|delivery-status|disposition-notification)|message\/global-delivery-status|text\/rfc822-headers)$/i;
// What messageParse.js calls a part that has no name of its own.
const UNNAMED = /^attachment-\d+$/;
// A nameless part is listed only when its type says what it is — and then
// under a name that says so. Anything else nameless (above all
// application/octet-stream, "some bytes") is dropped: bolha.com notifications
// carry a handful of 4 KB parts named just "." that no one could open as
// anything, and a row called "file" says nothing more.
const NAME_FOR_TYPE = {
  'message/rfc822': 'message.eml', 'image/png': 'image.png', 'image/jpeg': 'image.jpg', 'image/gif': 'image.gif',
  'image/webp': 'image.webp', 'image/heic': 'image.heic', 'application/pdf': 'document.pdf',
  'application/zip': 'archive.zip', 'text/csv': 'table.csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'spreadsheet.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'presentation.pptx',
  'application/msword': 'document.doc', 'application/vnd.ms-excel': 'spreadsheet.xls',
};

/**
 * Whether a part belongs on the Attachments page, and the name to show it by —
 * or null. Exported for the tests.
 *
 * Left out: images the body draws (inlineUsed), and the ones it was MEANT to
 * draw — a small image carrying a Content-ID is a logo or a signature picture
 * even when the HTML never got round to referencing it (Exchange forwards and
 * marketplace notifications are full of them, named "img-<uuid>" or just ".").
 * An unnamed part is kept only if it is a real kind of file, and then given a
 * name that says what it is instead of "attachment-0".
 */
export function attachmentEntry(a) {
  if (!a || a.inlineUsed || a.index == null) return null;
  const type = String(a.contentType || '').toLowerCase();
  const name = String(a.filename || '').trim();
  const unnamed = !name || UNNAMED.test(name) || !/[\p{L}\p{N}]/u.test(name);
  const size = Number(a.size) || 0;
  if (unnamed && NOT_A_FILE.test(type)) return null;
  if (NOT_A_FILE.test(type) && /^text\/(calendar|x-amp-html)$/i.test(type)) return null;
  const decoration = a.cid && (type.startsWith('image/') || type === 'application/octet-stream') && size < 100 * 1024;
  if (decoration && (a.inline || unnamed || /^img-[0-9a-f-]+$/i.test(name))) return null;
  if (unnamed && !NAME_FOR_TYPE[type]) return null;
  return { filename: unnamed ? NAME_FOR_TYPE[type] : name, contentType: type || null, size: size || null };
}

function indexAttachments(userKey, accountId, folder, uid, list) {
  const key = uidKey(uid);
  db.prepare('DELETE FROM attachment_index WHERE user_key=? AND account_id=? AND folder=? AND uid=?').run(userKey, accountId, folder, key);
  for (const a of list || []) {
    const e = attachmentEntry(a);
    if (e) insAttachment.run(userKey, accountId, folder, key, Number(a.index), e.filename, e.contentType, e.size);
  }
}

/** Filled in the background, a slice at a time, so a large existing cache does
 *  not freeze the server (better-sqlite3 is synchronous). Runs once per
 *  database; a restart part-way through simply starts again. */
export function backfillAttachmentIndex() {
  // v3: the rules for what counts as a file changed (attachmentEntry), so the
  // index is rebuilt once from the cached bodies under the new ones. Bump the
  // name whenever they change again.
  if (db.prepare("SELECT value FROM cache_flags WHERE name='attachment_index_v3'").get()) return;
  db.prepare('DELETE FROM attachment_index').run();
  let after = 0;
  const step = db.prepare(`SELECT rowid AS r, user_key, account_id, folder, uid, json_extract(content_json, '$.attachments') AS a
    FROM message_content WHERE rowid > ? ORDER BY rowid LIMIT 150`);
  const tick = () => {
    let rows;
    try { rows = step.all(after); } catch { return; }
    if (!rows.length) {
      db.prepare("INSERT OR REPLACE INTO cache_flags (name, value) VALUES ('attachment_index_v3', ?)").run(String(Date.now()));
      pruneAttachmentIndex();
      return;
    }
    db.transaction(() => {
      for (const r of rows) {
        if (!r.a || r.a === '[]') continue;
        try { indexAttachments(r.user_key, r.account_id, r.folder, r.uid, JSON.parse(r.a)); } catch { /* one odd row is not worth stopping for */ }
      }
    })();
    after = rows[rows.length - 1].r;
    setTimeout(tick, 40).unref?.();
  };
  setTimeout(tick, 15e3).unref?.();
}

/** Rows whose message is no longer cached anywhere. */
export function pruneAttachmentIndex() {
  return db.prepare(`DELETE FROM attachment_index WHERE NOT EXISTS (SELECT 1 FROM messages m
    WHERE m.user_key=attachment_index.user_key AND m.account_id=attachment_index.account_id
      AND m.folder=attachment_index.folder AND m.uid=attachment_index.uid)`).run().changes;
}

const ATTACH_TYPES = {
  pdf: ['pdf'],
  documents: ['doc', 'docx', 'odt', 'rtf', 'txt', 'pages', 'md'],
  spreadsheets: ['xls', 'xlsx', 'xlsm', 'ods', 'csv', 'numbers'],
  presentations: ['ppt', 'pptx', 'odp', 'key'],
  images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'svg', 'tif', 'tiff'],
  archives: ['zip', 'rar', '7z', 'gz', 'tgz', 'tar', 'bz2', 'xz'],
};
export const ATTACHMENT_TYPES = Object.keys(ATTACH_TYPES);

function extClause(exts) {
  return { sql: '(' + exts.map(() => "lower(a.filename) LIKE ? ESCAPE '\\'").join(' OR ') + ')', params: exts.map((e) => `%.${e}`) };
}

/**
 * The page's list: newest (or largest) first, one row per attachment even when
 * the same message is filed in several folders (Gmail labels), across the
 * asking user's chosen accounts only.
 */
export function listAttachments(userKey, accountIds, { type = '', q = '', sort = 'date', page = 1, pageSize = 50 } = {}) {
  if (!accountIds.length) return { total: 0, items: [] };
  const where = [`a.user_key=?`, `a.account_id IN (${accountIds.map(() => '?').join(',')})`, 'm.deleted=0'];
  const params = [userKey, ...accountIds];
  if (type === 'other') {
    const all = extClause(Object.values(ATTACH_TYPES).flat());
    where.push(`NOT ${all.sql}`); params.push(...all.params);
  } else if (ATTACH_TYPES[type]) {
    const c = extClause(ATTACH_TYPES[type]); where.push(c.sql); params.push(...c.params);
  }
  if (q) {
    const like = `%${likeEscape(String(q).toLowerCase())}%`;
    where.push(`(lower(a.filename) LIKE ? ESCAPE '\\' OR lower(m.from_addr) LIKE ? ESCAPE '\\' OR lower(m.from_name) LIKE ? ESCAPE '\\' OR lower(m.subject) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  const base = `FROM attachment_index a JOIN messages m ON m.user_key=a.user_key AND m.account_id=a.account_id AND m.folder=a.folder AND m.uid=a.uid
    WHERE ${where.join(' AND ')}
    GROUP BY a.account_id, COALESCE(m.message_id, a.folder || char(0) || a.uid), a.idx`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${base})`).get(...params).n;
  const order = sort === 'size' ? 'att_size DESC, att_date DESC' : sort === 'name' ? 'lower(att_name) ASC, att_date DESC' : 'att_date DESC';
  const ps = Math.max(1, Math.min(200, Number(pageSize) || 50));
  const rows = db.prepare(`SELECT a.account_id, a.folder, a.uid, a.idx, a.filename AS att_name, a.content_type, a.size AS att_size,
      m.subject, m.from_name, m.from_addr, MAX(m.date) AS att_date ${base}
    ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, ps, (Math.max(1, Number(page) || 1) - 1) * ps);
  return {
    total,
    items: rows.map((r) => ({
      accountId: r.account_id, folder: r.folder, uid: uidOut(r.uid), index: r.idx,
      filename: r.att_name, contentType: r.content_type, size: r.att_size,
      subject: r.subject, from: { name: r.from_name || '', address: r.from_addr || '' }, date: r.att_date,
    })),
  };
}

export function storageCategoryOf(name) {
  const n = String(name || '').replace(/^sqlite_autoindex_/, '').replace(/_\d+$/, '');
  if (n === 'message_content' || n.startsWith('idx_content')) return 'bodies';
  if (n.startsWith('message_fts') || n === 'search_words' || n.startsWith('attachment_index') || n.startsWith('idx_attach')) return 'search';
  if (n.startsWith('analytics_') || n.startsWith('idx_an_')) return 'analytics';
  if (n === 'messages' || n.startsWith('mail_index') || n === 'mail_labels' || n.startsWith('change_') || n.startsWith('idx_messages') || n === 'folders' || n === 'sync_state') return 'list';
  if (n.startsWith('calendar_') || n.startsWith('idx_calendar') || n.startsWith('idx_reminders') || n.startsWith('idx_snoozes')) return 'calendars';
  return 'other';
}

/**
 * The whole file, by category. Instance-wide — every user's rows share one
 * database — so the route only shows it to an admin.
 *
 * dbstat walks every page, which on a slow disk takes minutes, so it is asked beside
 * the main thread and the answer is kept for a minute. It is a virtual table SQLite may be built without;
 * this build has it, but a different one would fall back to the page count,
 * which still gives the total and the free space, just not the breakdown.
 */
let storageCache = { at: 0, value: null };
const STORAGE_TTL_MS = 60e3;
async function wholeFile() {
  const now = Date.now();
  if (storageCache.value && now - storageCache.at < STORAGE_TTL_MS) return storageCache.value;
  const pageSize = db.pragma('page_size', { simple: true });
  const pageCount = db.pragma('page_count', { simple: true });
  const freePages = db.pragma('freelist_count', { simple: true });
  const categories = { bodies: 0, analytics: 0, list: 0, search: 0, calendars: 0, other: 0 };
  let breakdown = true;
  try {
    for (const r of await aside.all('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name')) {
      categories[storageCategoryOf(r.name)] += r.bytes;
    }
  } catch {
    breakdown = false;
  }
  const file = path.join(config.cacheDir, 'cache.sqlite');
  const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const value = {
    fileBytes: sizeOf(file),
    walBytes: sizeOf(file + '-wal'),
    // Pages SQLite has freed and will hand out again before growing the file.
    // Deleting rows lands here rather than shrinking anything, which is why the
    // page has to say so — or a prune looks like it did nothing at all.
    reclaimableBytes: freePages * pageSize,
    usedBytes: (pageCount - freePages) * pageSize,
    categories: breakdown ? categories : null,
  };
  storageCache = { at: now, value };
  return value;
}

/** Forget the memoised whole-file numbers — for a write elsewhere (clearing
 *  analytics) that the next Storage page view has to reflect rather than show
 *  a figure from before it. */
export function invalidateStorageReport() { storageCache.at = 0; }

/** Rows per account for one table, as `{ accountId: n }`. A table that does not
 *  exist (analytics' is created by analytics.js, on import) answers empty
 *  rather than failing the whole report. */
async function countsByAccount(sql, userKey) {
  try {
    return Object.fromEntries((await aside.all(sql, userKey)).map((r) => [r.account_id, r.n]));
  } catch { return {}; }
}

/**
 * What one user's own accounts take up.
 *
 * Bytes are exact only for cached bodies — message_content keeps each row's
 * size. dbstat cannot split a table by account, so the message list and the
 * analytics index are given as the account's share of that table's real size,
 * by row count: rows of one table are much the same size, so the estimate is
 * close, and it is labelled approximate in the page all the same.
 *
 * `accountIds` is the caller's OWN accounts. A shared-in account's rows live
 * under its owner's key, so they belong in the owner's report and never here.
 */
export async function storageReport(userKey, accountIds, { includeWholeFile = false } = {}) {
  const whole = await wholeFile();
  const bodies = await countsByAccount(
    'SELECT account_id, SUM(size) AS n FROM message_content WHERE user_key=? AND content_json IS NOT NULL GROUP BY account_id', userKey);
  const bodyCounts = await countsByAccount(
    'SELECT account_id, COUNT(*) AS n FROM message_content WHERE user_key=? AND content_json IS NOT NULL GROUP BY account_id', userKey);
  const rowsOf = (t) => countsByAccount(`SELECT account_id, COUNT(*) AS n FROM ${t} WHERE user_key=? GROUP BY account_id`, userKey);
  const envelopes = await rowsOf('messages');
  const searchable = await rowsOf('mail_index');
  const analytics = await countsByAccount('SELECT account_id, COUNT(*) AS n FROM analytics_messages WHERE user_key=? GROUP BY account_id', userKey);
  const indexed = await countsByAccount(
    'SELECT account_id, COUNT(*) AS n FROM message_content WHERE user_key=? AND indexed_at IS NOT NULL GROUP BY account_id', userKey);

  // Whole-table row counts, for turning a row share into bytes.
  const total = async (sql) => { try { return (await aside.all(sql))[0].n || 0; } catch { return 0; } };
  const allEnvelopes = await total('SELECT COUNT(*) AS n FROM messages') + await total('SELECT COUNT(*) AS n FROM mail_index');
  const allAnalytics = await total('SELECT COUNT(*) AS n FROM analytics_messages');
  const share = (part, all, bytes) => (all && bytes ? Math.round((part / all) * bytes) : 0);

  const accounts = accountIds.map((id) => ({
    accountId: id,
    bodies: { bytes: bodies[id] || 0, count: bodyCounts[id] || 0 },
    list: { count: Math.max(envelopes[id] || 0, searchable[id] || 0), bytes: share((envelopes[id] || 0) + (searchable[id] || 0), allEnvelopes, whole.categories?.list) },
    analytics: { count: analytics[id] || 0, bytes: share(analytics[id] || 0, allAnalytics, whole.categories?.analytics) },
    indexed: indexed[id] || 0,
  }));
  return { accounts, whole: includeWholeFile ? whole : null };
}

/**
 * Drop one account's cached bodies — what "Clear cached bodies" does.
 *
 * Search-index rows go FIRST, while the message_content rows that carry their
 * rowids still exist: the other order orphans them in a contentless FTS table,
 * where nothing can find them again to delete (the same ordering rule
 * removeMessageContent follows). The envelopes are untouched, so the list is
 * unchanged; the bodies come back as messages are opened, and the background
 * backfill re-fills the newest contentCacheLimit per folder on its own.
 */
export function clearMessageContentFor(userKey, accountId) {
  const sub = 'SELECT rowid FROM message_content WHERE user_key=? AND account_id=?';
  db.prepare(`DELETE FROM message_fts WHERE rowid IN (${sub})`).run(userKey, accountId);
  const n = db.prepare('DELETE FROM message_content WHERE user_key=? AND account_id=?').run(userKey, accountId).changes;
  storageCache.at = 0;           // the next report has to see this
  contentSize.forget();
  return n;
}

export function dropSearchIndex(userKey, accountId) {
  const sub = 'SELECT rowid FROM message_content WHERE user_key=? AND account_id=?';
  const n = db.prepare(`DELETE FROM message_fts WHERE rowid IN (${sub})`).run(userKey, accountId).changes;
  db.prepare('UPDATE message_content SET indexed_at=NULL WHERE user_key=? AND account_id=?').run(userKey, accountId);
  // A delete from an FTS5 table writes a tombstone rather than reclaiming the
  // space, so without this the reported size barely moves and someone who just
  // turned the feature off to get their disk back would reasonably conclude it
  // did nothing. Merging the segments is the part worth doing here; the file
  // itself still won't shrink (SQLite reuses the freed pages instead), and a
  // VACUUM to force that is not worth locking the database on a slow disk for.
  try { db.prepare("INSERT INTO message_fts(message_fts) VALUES('optimize')").run(); }
  catch (e) { clog.warn('Could not compact the search index after dropping it:', e.message); }
  return n;
}

/** What Settings shows: how many messages are indexed for this account, and
 *  what the index costs on disk.
 *
 *  The byte figure is the whole file's index — FTS5 keeps one shadow table for
 *  every message_fts row regardless of which account it came from, and there is
 *  no per-account attribution to be had short of dbstat, which is not compiled
 *  in. So `indexedBytes` is reported once for the database, alongside a
 *  per-account share estimated from row counts. Approximate, and labelled that
 *  way in the UI rather than dressed up as exact. */
/** A sum over a whole table, for those who cannot wait for it: the last one known (0
 *  before the first), while a newer one is worked out beside the main thread. */
function knownSum(sql, ttlMs) {
  let at = 0, bytes = 0, running = false;
  return {
    get() {
      if (!running && Date.now() - at >= ttlMs) {
        running = true;
        aside.all(sql).then(([r]) => { bytes = r.b; at = Date.now(); })
          .catch((e) => { at = Date.now(); clog.warn('Could not add up the cache:', e.message); })
          .finally(() => { running = false; });
      }
      return bytes;
    },
    forget() { at = 0; },
  };
}
/* The index's own size. Asked before every single indexing write (see
 * searchIndexOverBudget), and it only ever moves by kilobytes between ticks. */
const indexSize = knownSum('SELECT COALESCE(SUM(LENGTH(block)), 0) AS b FROM message_fts_data', 5 * 60e3);

/**
 * Is the index at its configured size ceiling (Settings > General)?
 *
 * Deliberately a STOP, not an evictor. The obvious design — drop the oldest
 * entries when the budget is hit — cannot work here: the backfill pass's job is
 * to index every cached body that isn't indexed yet, so anything evicted would
 * be re-indexed on the very next tick, forever, burning the disk to stay in
 * exactly the same place. Refusing new writes instead is stable, and the index
 * still shrinks on its own as old content ages out of message_content and takes
 * its entries with it — at which point indexing simply resumes.
 *
 * 0 means no limit.
 */
const contentSize = knownSum('SELECT COALESCE(SUM(size), 0) AS b FROM message_content', 60 * 60e3);
/**
 * Whether the cached bodies would come to more than `budget` with `more` on top.
 *
 * They cannot be larger than the file they are in, so that is asked first: it takes no
 * reading at all, and adding the bodies up takes minutes on a slow disk.
 */
export function contentOverBudget(more, budget) {
  const file = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true });
  return file + more > budget && contentSize.get() + more > budget;
}

export function searchIndexOverBudget(maxMb) {
  const max = Number(maxMb) || 0;
  if (max <= 0) return false;
  return indexSize.get() > max * 1024 * 1024;
}

export async function searchIndexStats(userKey, accountId = null) {
  const one = async (sql, ...params) => (await aside.all(sql, ...params))[0].n;
  const total = await one('SELECT COUNT(*) AS n FROM message_content WHERE indexed_at IS NOT NULL');
  const bytes = await one('SELECT COALESCE(SUM(LENGTH(block)), 0) AS n FROM message_fts_data');
  if (!accountId) return { messages: total, bytes, share: bytes };
  const mine = await one('SELECT COUNT(*) AS n FROM message_content WHERE user_key=? AND account_id=? AND indexed_at IS NOT NULL', userKey, accountId);
  const pending = await one('SELECT COUNT(*) AS n FROM message_content WHERE user_key=? AND account_id=? AND indexed_at IS NULL AND content_json IS NOT NULL', userKey, accountId);
  return { messages: mine, pending, bytes, share: total ? Math.round((bytes * mine) / total) : 0 };
}

/** Highest cached UID for a folder — the boundary for the poller's cheap incremental "anything newer?" check. */
export function getMaxUid(userKey, accountId, folder) {
  // CAST because the column is TEXT (see uidKey) — MAX() on text would
  // compare lexicographically and answer '9' > '1200', handing the poller's
  // incremental "anything newer than this?" search a UID far below the real
  // high-water mark and making it re-fetch (and re-notify for) old mail.
  const row = db.prepare('SELECT MAX(CAST(uid AS INTEGER)) AS maxUid FROM messages WHERE user_key=? AND account_id=? AND folder=?').get(userKey, accountId, folder);
  return row?.maxUid || 0;
}

// $Forwarded is an IMAP KEYWORD, not a system flag — lowercase here and matched
// case-insensitively in applyFlags, because keywords are case-insensitive per
// RFC 3501 and servers differ on the case they echo back ($Forwarded/$forwarded).
const FLAG_COLUMN = { '\\seen': 'seen', '\\flagged': 'flagged', '\\answered': 'answered', '$forwarded': 'forwarded', '\\deleted': 'deleted', '\\draft': 'draft' };

/** Which of these messages are unread right now, as far as the cache knows. */
export function unseenAmong(userKey, accountId, folder, uids) {
  if (!uids.length) return [];
  const want = new Set(uids.map(uidKey));
  return db.prepare('SELECT uid FROM messages WHERE user_key=? AND account_id=? AND folder=? AND seen=0')
    .all(userKey, accountId, folder).map((r) => uidOut(r.uid)).filter((u) => want.has(uidKey(u)));
}

/* ---------- writing the search index (server/mailIndex.js) ---------- */

const indexStateStmt = db.prepare('SELECT * FROM mail_index_state WHERE user_key=? AND account_id=? AND folder=?');
const indexInsertStmt = db.prepare(upsertStmt.source.replaceAll('messages', 'mail_index'));

export function indexState(userKey, accountId, folder) {
  return indexStateStmt.get(userKey, accountId, folder) || null;
}
export function indexReady(userKey, accountId, folder) {
  return !!indexStateStmt.get(userKey, accountId, folder)?.complete;
}

/** Is every folder this account's cache lists indexed as a whole? Then a list over
 *  several of them can come from the index without missing one. */
export function indexCoversCache(userKey, accountId) {
  return !db.prepare(`SELECT 1 FROM sync_state s JOIN folders f ON f.user_key=s.user_key AND f.account_id=s.account_id AND f.path=s.folder
    WHERE s.user_key=? AND s.account_id=? AND s.last_synced_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM mail_index_state x WHERE x.user_key=s.user_key AND x.account_id=s.account_id AND x.folder=s.folder AND x.complete=1)
    LIMIT 1`).get(userKey, accountId);
}

/** Starts a folder's index with the rows the cache has anyway. */
export const indexBegin = db.transaction((userKey, accountId, folder) => {
  if (indexState(userKey, accountId, folder)) return;
  db.prepare('INSERT INTO mail_index_state (user_key, account_id, folder, complete) VALUES (?, ?, ?, 0)').run(userKey, accountId, folder);
  const cols = INDEX_COLS.join(', ');
  db.prepare(`INSERT OR REPLACE INTO mail_index (${cols}) SELECT ${cols} FROM messages WHERE user_key=? AND account_id=? AND folder=?`).run(userKey, accountId, folder);
});

/** A comparison with the server is through. No-op when the folder was forgotten meanwhile. */
export function indexSetState(userKey, accountId, folder, patch) {
  const cols = Object.keys(patch);
  db.prepare(`UPDATE mail_index_state SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE user_key=? AND account_id=? AND folder=?`)
    .run(...cols.map((c) => patch[c]), userKey, accountId, folder);
}

export function indexUids(userKey, accountId, folder) {
  return new Set(db.prepare('SELECT uid FROM mail_index WHERE user_key=? AND account_id=? AND folder=?').all(userKey, accountId, folder).map((r) => uidKey(r.uid)));
}

/** Adds fetched envelopes. False when the folder is no longer being indexed
 *  (account deleted, folder renumbered): the caller stops. */
export const indexAdd = db.transaction((userKey, accountId, folder, specialUse, messages, fetchedAt) => {
  if (!indexState(userKey, accountId, folder)) return false;
  for (const m of messages) {
    if (!removedSince(userKey, accountId, folder, uidKey(m.uid), fetchedAt)) indexInsertStmt.run(rowParams(userKey, accountId, folder, specialUse, m));
  }
  return true;
});

export function indexRemove(userKey, accountId, folder, uids) {
  const stmts = ['mail_index', 'mail_labels'].map((t) => db.prepare(`DELETE FROM ${t} WHERE user_key=? AND account_id=? AND folder=? AND uid=?`));
  db.transaction(() => { for (const u of uids) for (const stmt of stmts) stmt.run(userKey, accountId, folder, uidKey(u)); })();
}

/** Flags as the server has them, for rows of the index the sync does not look after.
 *  Writes only those that differ. */
export function indexFlags(userKey, accountId, folder, rows) {
  const stmt = db.prepare(`UPDATE mail_index SET seen=?, flagged=?, answered=?, forwarded=?, deleted=?
    WHERE user_key=? AND account_id=? AND folder=? AND uid=?
      AND (seen, flagged, answered, forwarded, deleted) IS NOT (?, ?, ?, ?, ?)
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.user_key=mail_index.user_key AND m.account_id=mail_index.account_id AND m.folder=mail_index.folder AND m.uid=mail_index.uid)`);
  const bit = (v) => (v ? 1 : 0);
  db.transaction(() => {
    for (const r of rows) {
      if (r.gone) continue;
      const flags = [bit(r.seen), bit(r.flagged), bit(r.answered), bit(r.forwarded), bit(r.deleted)];
      stmt.run(...flags, userKey, accountId, folder, uidKey(r.uid), ...flags);
    }
  })();
}

/** Who wrote the mail in these folders, from the index: one row per address, with the
 *  name it used last. `loose` counts what lies directly in `archive`. */
export function senderCounts(userKey, accountId, folders, archive) {
  if (!folders.length) return [];
  return db.prepare(`
    SELECT LOWER(from_addr) AS address, from_name AS name, COUNT(*) AS count, SUM(folder = ?) AS loose, MAX(date) AS lastDate
    FROM mail_index WHERE user_key=? AND account_id=? AND from_addr <> '' AND deleted = 0 AND folder IN (${folders.map(() => '?').join(',')})
    GROUP BY LOWER(from_addr)`).all(archive || '', userKey, accountId, ...folders);
}

export function indexForget(userKey, accountId, folder) {
  db.prepare('DELETE FROM mail_index_state WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
  dropIndexRows(userKey, accountId, folder);
}

function dropIndexRows(userKey, accountId, folder) {
  changes.wholeFolder(userKey, accountId, folder, () => {
    db.prepare('DELETE FROM mail_index WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
    db.prepare('DELETE FROM mail_labels WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
  });
}

/* ---------- Gmail's labels ----------
 * Gmail has no folders, only labels, and All Mail shows every message whatever labels it
 * has. Archiving from there takes nothing out of the list, so which messages are in the
 * Archive has to be said by the labels. Read by mailIndex.js, kept up to date for what
 * Hmelj itself moves in removeMessages(). */

const labelText = (labels) => `\n${labels.join('\n')}\n`;

/** Labels as the server has them, [{ uid, labels }]. Returns how many had changed. */
export const setLabels = db.transaction((userKey, accountId, folder, rows) => {
  const was = db.prepare('SELECT labels FROM mail_labels WHERE user_key=? AND account_id=? AND folder=? AND uid=?').pluck();
  const put = db.prepare('INSERT OR REPLACE INTO mail_labels (user_key, account_id, folder, uid, labels) VALUES (?, ?, ?, ?, ?)');
  let changed = 0;
  for (const r of rows) {
    const at = [userKey, accountId, folder, uidKey(r.uid)];
    const text = labelText([...r.labels].sort());
    if (was.get(...at) === text) continue;
    put.run(...at, text);
    changed++;
  }
  return changed;
});

/** The account's All Mail, once its labels are known: { userKey, path }, or null. */
export function labelledFolder(accountId) {
  return db.prepare('SELECT user_key AS userKey, folder AS path FROM mail_index_state WHERE account_id=? AND complete=1 AND labels_at IS NOT NULL').get(accountId) || null;
}

/** Which of these messages are in `archive` or a folder inside it: Map uidKey -> [folder…]. */
export function archivedIn(userKey, accountId, folder, uids, archive, delimiter = '/') {
  const out = new Map();
  if (!uids.length || !archive) return out;
  const rows = db.prepare(`SELECT uid, labels FROM mail_labels WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${uids.map(() => '?').join(',')})`)
    .all(userKey, accountId, folder, ...uids.map(uidKey));
  for (const r of rows) {
    const inside = r.labels.split('\n').filter((l) => l === archive || l.startsWith(archive + delimiter));
    if (inside.length) out.set(uidKey(r.uid), inside);
  }
  return out;
}

const labelRevs = new Map();
/** Counts what Hmelj itself does to an account's labels (`writes`): an answer asked for
 *  before that is outdated. And how often they stopped being sure (`stale`). */
export const labelRev = (accountId) => labelRevs.get(accountId) || { writes: 0, stale: 0 };

/** The labels kept here are no longer sure: read again with the next pass of the index. */
export function labelsStale(accountId) {
  const n = labelRev(accountId);
  labelRevs.set(accountId, { writes: n.writes + 1, stale: n.stale + 1 });
  db.prepare('UPDATE mail_index_state SET labels_at=0 WHERE account_id=? AND labels_at IS NOT NULL').run(accountId);
}

/** Messages of All Mail whose labels have not been read. */
export function unlabelled(userKey, accountId, folder) {
  return db.prepare(`SELECT uid FROM mail_index i WHERE user_key=? AND account_id=? AND folder=?
    AND NOT EXISTS (SELECT 1 FROM mail_labels l WHERE l.user_key=i.user_key AND l.account_id=i.account_id AND l.folder=i.folder AND l.uid=i.uid)`)
    .pluck().all(userKey, accountId, folder);
}

/** Hmelj has moved these messages from `folder` to `target`. */
function moveLabels(userKey, accountId, folder, keys, target) {
  const all = db.prepare("SELECT path FROM folders WHERE user_key=? AND account_id=? AND special_use='\\All'").pluck().get(userKey, accountId);
  if (!all || !indexState(userKey, accountId, all)) return;
  const n = labelRev(accountId);
  labelRevs.set(accountId, { ...n, writes: n.writes + 1 });
  const use = db.prepare('SELECT special_use FROM folders WHERE user_key=? AND account_id=? AND path=?').pluck().get(userKey, accountId, target);
  if (['\\Trash', '\\Junk'].includes(use)) return; // leaves All Mail, and its labels with it
  const marks = keys.map(() => '?').join(',');
  // From another label the message has another uid there: found by its Message-ID.
  const here = folder === all ? keys : db.prepare(`SELECT uid FROM mail_index WHERE user_key=? AND account_id=? AND folder=? AND special_use='\\All'
      AND message_id IN (SELECT message_id FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${marks}) AND message_id <> ''
        UNION SELECT message_id FROM mail_index WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${marks}) AND message_id <> '')`)
    .pluck().all(userKey, accountId, all, userKey, accountId, folder, ...keys, userKey, accountId, folder, ...keys);
  // A label that is not synced itself: nothing here says which messages these were.
  if (here.length < keys.length) labelsStale(accountId);
  const read = db.prepare('SELECT labels FROM mail_labels WHERE user_key=? AND account_id=? AND folder=? AND uid=?').pluck();
  const label = (path) => (path.toUpperCase() === 'INBOX' ? '\\Inbox' : path);
  const rows = [];
  for (const uid of here) {
    const was = read.get(userKey, accountId, all, uidKey(uid));
    if (was === undefined) continue; // not read yet: comes with all its labels
    const labels = new Set(was.split('\n').filter(Boolean));
    if (folder !== all) labels.delete(label(folder));
    if (target !== all) labels.add(label(target));
    rows.push({ uid, labels });
  }
  setLabels(userKey, accountId, all, rows);
}

const UIDS_PER_STATEMENT = 10000; // SQLite takes 32766 values at most

/**
 * Mirror a flag change made through Hmelj (flags/delete routes in index.js)
 * into the cache immediately, so the very next read of this folder — a
 * reload, a folder switch — reflects it instead of waiting for the next
 * background poll (up to ~20 minutes for a full reconcile). The poller
 * remains the source of truth for drift from OTHER clients; this is only
 * for writes that went through this server.
 */
export function applyFlags(userKey, accountId, folder, uids, { add = [], remove = [] } = {}) {
  if (!uids.length) return { unseenDelta: 0 };
  if (uids.length > UIDS_PER_STATEMENT) {
    let unseenDelta = 0;
    for (let i = 0; i < uids.length; i += UIDS_PER_STATEMENT) unseenDelta += applyFlags(userKey, accountId, folder, uids.slice(i, i + UIDS_PER_STATEMENT), { add, remove }).unseenDelta;
    return { unseenDelta };
  }
  const assignments = [];
  const col = (f) => FLAG_COLUMN[String(f).toLowerCase()];
  for (const f of add) if (col(f)) assignments.push(`${col(f)}=1`);
  for (const f of remove) if (col(f)) assignments.push(`${col(f)}=0`);
  if (!assignments.length) return { unseenDelta: 0 };
  const keys = uids.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');

  // How many of these messages are ACTUALLY about to change read state —
  // measured before the write, because that's the only moment the old value
  // still exists. This is what lets callers nudge the folder's unread count
  // by a delta (adjustFolderCounts) instead of recounting the whole cached
  // window afterwards: recounting silently replaced the accurate server
  // STATUS number with one bounded by syncBackfillLimit, which under-counted
  // every folder holding more unread mail than the cache keeps rows for.
  //
  // Counted rather than assumed to be uids.length: re-marking an already-read
  // message as read is a no-op for the badge, and both the list UI and
  // "mark all as read" routinely pass mixed sets.
  let unseenDelta = 0;
  const marksSeen = add.includes('\\Seen');
  const marksUnseen = remove.includes('\\Seen');
  if (marksSeen || marksUnseen) {
    const row = db.prepare(
      `SELECT COUNT(*) AS n FROM messages WHERE user_key=? AND account_id=? AND folder=? AND deleted=0 AND seen=? AND uid IN (${placeholders})`
    ).get(userKey, accountId, folder, marksSeen ? 0 : 1, ...keys);
    unseenDelta = marksSeen ? -(row?.n || 0) : (row?.n || 0);
  }

  db.prepare(
    `UPDATE messages SET ${assignments.join(', ')} WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${placeholders})`
  ).run(userKey, accountId, folder, ...keys);
  // Not left to the trigger: most of the index has no row in `messages`.
  db.prepare(
    `UPDATE mail_index SET ${assignments.join(', ')} WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${placeholders})`
  ).run(userKey, accountId, folder, ...keys);
  return { unseenDelta };
}

/**
 * Cached envelopes for specific uids in one folder, in the shape every other
 * read here returns.
 *
 * For code that has to know something about a message it is ABOUT to move —
 * snoozing reads the subject and Message-ID here, because a moment later those
 * uids name nothing and the record it writes would have nothing to show in a
 * list or to find the message by afterwards.
 */
export function getMessagesByUids(userKey, accountId, folder, uids) {
  if (!uids?.length) return [];
  const keys = uids.map(uidKey);
  const placeholders = keys.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${placeholders})`)
    .all(userKey, accountId, folder, ...keys).map(rowToMessage);
}

/**
 * Where a message a notification is about is NOW, or null when it is in no
 * cached folder any more.
 *
 * A notification names a folder and a uid, and both can be out of date by the
 * time it is shown: a filter files the message away in the same poll that
 * announced it, or it was read on another device while this one was offline
 * (server/pushJournal.js replays what was missed). The same row first, then the
 * same Message-ID anywhere else in the account — never the Sent or Drafts copy.
 */
export function locateNotified(userKey, accountId, folder, uid, messageId) {
  const at = db.prepare(
    'SELECT folder, uid, seen, special_use, message_id FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid=? AND deleted=0',
  ).get(userKey, accountId, folder, uidKey(uid));
  // A renumbered folder can hold another message under that uid.
  const row = (at && (!messageId || !at.message_id || at.message_id === messageId) ? at : null)
    || (messageId && db.prepare(
      `SELECT folder, uid, seen, special_use FROM messages
       WHERE user_key=? AND account_id=? AND message_id=? AND deleted=0
         AND COALESCE(special_use, '') NOT IN ('\\Sent', '\\Drafts')
       ORDER BY COALESCE(special_use, '') IN ('\\Trash', '\\Junk') LIMIT 1`,
    ).get(userKey, accountId, messageId));
  if (!row) return null;
  return {
    folder: row.folder, uid: uidOut(row.uid), seen: !!row.seen,
    discarded: row.special_use === '\\Trash' || row.special_use === '\\Junk',
  };
}

/**
 * One message in a folder, found by its Message-ID.
 *
 * The way back when a uid has stopped being trustworthy: a uid is per-folder and
 * a MOVE mints a new one, while a Message-ID is stable across folders, servers
 * and restarts. Snoozing uses it when the uid it wrote down months ago is no
 * longer in the folder — see server/snooze.js.
 *
 * Newest first, because a Message-ID is only unique in practice, not by
 * guarantee: a message forwarded back to itself, or a server that filed two
 * copies, can leave duplicates, and the most recent one is the better guess.
 */
export function findByMessageId(userKey, accountId, folder, messageId) {
  if (!messageId) return null;
  const row = db.prepare(
    'SELECT * FROM messages WHERE user_key=? AND account_id=? AND folder=? AND message_id=? AND deleted=0 ORDER BY date DESC LIMIT 1'
  ).get(userKey, accountId, folder, messageId);
  return row ? rowToMessage(row) : null;
}

/* ---------- messages back from a snooze (server/returned.js) ---------- */

/** The stored row itself, every column — what a message about to be moved has
 *  to be remembered by when its new folder may never list it (placeRow). */
export function rawRow(userKey, accountId, folder, uid) {
  if (uid == null) return null;
  return db.prepare('SELECT * FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid=?')
    .get(userKey, accountId, folder, uidKey(uid)) || null;
}

/** Puts a row from rawRow() into another folder under its new uid, unless the
 *  cache already has one there. A folder's listing covers its newest messages
 *  by date, so an old message moved into it would otherwise never turn up. */
export function placeRow(row, { folder, uid, specialUse = null, seen = null }) {
  const next = { ...row, folder, uid: uidKey(uid), special_use: specialUse, ...(seen == null ? {} : { seen: seen ? 1 : 0 }) };
  const cols = Object.keys(next);
  return db.prepare(`INSERT OR IGNORE INTO messages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map((c) => next[c])).changes > 0;
}

/** Where a message that came back is within its folder now: by its uid, or by
 *  its Message-ID when it has been moved out and in again since, or the server
 *  has renumbered the folder and the uid is somebody else's (uidValidity.js). */
export function locateReturned(userKey, accountId, folder, uid, messageId) {
  const cols = `uid, flagged, message_id, ${TID_EXPR} AS tid`;
  const byUid = (uid != null && db.prepare(`SELECT ${cols} FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid=? AND deleted=0`)
    .get(userKey, accountId, folder, uidKey(uid)));
  const same = byUid && (!messageId || !byUid.message_id || byUid.message_id === messageId);
  const row = (same && byUid)
    || (messageId && db.prepare(`SELECT ${cols} FROM messages WHERE user_key=? AND account_id=? AND folder=? AND message_id=? AND deleted=0 ORDER BY date DESC LIMIT 1`)
      .get(userKey, accountId, folder, messageId));
  return row ? { uid: uidOut(row.uid), flagged: !!row.flagged, messageId: row.message_id || null, tid: row.tid } : null;
}

/**
 * Narrows a listing by the messages pinned to its top (server/returned.js):
 * `only` keeps nothing but them, otherwise they are left out — so the same
 * message is in one of the two answers and never in both. With conversations
 * on, it is the whole conversation that is pinned.
 */
function pinClause(pins, { threaded, only }) {
  if (!pins?.length) return { sql: only ? ' AND 0' : '', params: [] };
  const values = (n) => `(VALUES ${pins.map(() => `(${Array(n).fill('?').join(',')})`).join(',')})`;
  const not = only ? '' : 'NOT ';
  return threaded
    ? { sql: ` AND (account_id, ${TID_EXPR}) ${not}IN ${values(2)}`, params: pins.flatMap((p) => [p.accountId, p.tid]) }
    : { sql: ` AND (account_id, folder, uid) ${not}IN ${values(3)}`, params: pins.flatMap((p) => [p.accountId, p.folder, uidKey(p.uid)]) };
}

/** A move that takes nothing out of the folder: from Gmail's All Mail to a label. */
export function staysInAllMail(userKey, accountId, folder, target) {
  const use = db.prepare('SELECT special_use FROM folders WHERE user_key=? AND account_id=? AND path=?').pluck();
  return use.get(userKey, accountId, folder) === '\\All' && !['\\Trash', '\\Junk'].includes(use.get(userKey, accountId, target));
}

/** Drop cached rows for messages that moved away or were expunged through
 * Hmelj (move/delete routes). Returns the same {unseenDelta, totalDelta}
 * shape applyFlags does, for the same reason — how much of this folder's
 * badge just went away, measured before the rows are gone.
 *
 * `target` is where a move took them. Gmail's All Mail does not lose a message by it:
 * filing one only adds a label, and just Trash and Spam really take it out. Nothing is
 * dropped then: in:all would miss everything archived from its own results, and the list
 * would lose rows that are still there. */
export function removeMessages(userKey, accountId, folder, uids, { target = null } = {}) {
  if (!uids.length) return { unseenDelta: 0, totalDelta: 0 };
  const keys = uids.map(uidKey);
  if (target) moveLabels(userKey, accountId, folder, keys, target);
  if (target && staysInAllMail(userKey, accountId, folder, target)) return { unseenDelta: 0, totalDelta: 0 };
  const placeholders = keys.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END) AS unseen
       FROM messages WHERE user_key=? AND account_id=? AND folder=? AND deleted=0 AND uid IN (${placeholders})`
  ).get(userKey, accountId, folder, ...keys);
  db.prepare(
    `DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=? AND uid IN (${placeholders})`
  ).run(userKey, accountId, folder, ...keys);
  indexRemove(userKey, accountId, folder, keys);
  noteRemoved(userKey, accountId, folder, keys);
  return { unseenDelta: -(row?.unseen || 0), totalDelta: -(row?.total || 0) };
}

/** Drop every cached row for a folder at once (the "Empty folder" action) —
 * same reasoning as removeMessages, just for the whole folder instead of a
 * uid list, so the message list and folder counts reflect it immediately
 * instead of only after the next background sync tick. */
export function clearFolder(userKey, accountId, folder) {
  dropIndexRows(userKey, accountId, folder);
  db.prepare('DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
  // The cached bodies and their index rows go too. Emptying a folder used to
  // leave both behind: harmless while nothing read bodies without an envelope
  // row to reach them by, but a full-text hit is found by matching TEXT, so a
  // stale index entry surfaces a message that is no longer there.
  pruneMessageContent(userKey, accountId, folder, []);
  // Emptying a folder is the one mutation whose resulting counts are known
  // exactly without measuring anything: nothing is left in it.
  db.prepare('UPDATE folders SET total=0, unseen=0 WHERE user_key=? AND account_id=? AND path=?')
    .run(userKey, accountId, folder);
}

/** Everything stored by uid for a folder whose uids have lost their meaning
 *  (uidValidity.js). Unlike clearFolder the folder is not empty, so its counts
 *  stay, and so does sync_state: this is not a first sync. */
export function forgetFolderRows(userKey, accountId, folder) {
  indexForget(userKey, accountId, folder);
  db.prepare('DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
  pruneMessageContent(userKey, accountId, folder, []);
  db.prepare('DELETE FROM attachment_index WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, folder);
}

/** Same idea as clearFolder, for the "Delete folder" action — drops the
 * folder's own row too so a just-deleted folder doesn't linger as a ghost
 * entry in the sidebar/settings until the next background sync tick. */
export function removeFolder(userKey, accountId, path) {
  labelsStale(accountId); // in Gmail the messages lost that label, or have it under a new name
  indexForget(userKey, accountId, path);
  db.prepare('DELETE FROM messages WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, path);
  pruneMessageContent(userKey, accountId, path, []); // content AND its index rows, in that order
  db.prepare('DELETE FROM sync_state WHERE user_key=? AND account_id=? AND folder=?').run(userKey, accountId, path);
  db.prepare('DELETE FROM folders WHERE user_key=? AND account_id=? AND path=?').run(userKey, accountId, path);
}

/**
 * A folder has a new path (`moves`: [{ from, to }], the folders below it included). Its
 * messages are read again under the new one; the folder itself is there at once, in one
 * step with the entry that says so. An app that asks in between must find the new folder
 * among those still to be read, or it takes the messages it has moved there for gone.
 * So anything kept from an earlier folder of that name goes first.
 */
export const renameFolders = db.transaction((userKey, accountId, moves) => {
  for (const { from, to } of moves) {
    changes.renamed(userKey, accountId, from, to);
    const row = db.prepare('SELECT * FROM folders WHERE user_key=? AND account_id=? AND path=?').get(userKey, accountId, from);
    removeFolder(userKey, accountId, from);
    forgetFolderRows(userKey, accountId, to);
    if (!row) continue;
    const at = row.delimiter ? to.lastIndexOf(row.delimiter) : -1;
    upsertFolderStmt.run({
      userKey, accountId, path: to, name: at < 0 ? to : to.slice(at + 1), delimiter: row.delimiter, parent: at < 0 ? '' : to.slice(0, at),
      specialUse: row.special_use, subscribed: row.subscribed, hidden: row.hidden, total: row.total, unseen: row.unseen, sortRank: row.sort_rank,
    });
  }
});

/**
 * Drops everything cached under folder paths the server no longer lists.
 *
 * A folder deleted or renamed in another client leaves its rows behind: nothing
 * ever swept them, because every read is scoped to a path that came FROM the
 * folder listing, so orphaned rows are invisible — right up until the unified
 * view, which spans folders by special_use rather than by name and happily
 * lists them. Observed on a live Exchange account whose inbox path changed
 * spelling from `Inbox` to `INBOX`: 250 stale rows, last synced weeks earlier,
 * showing up as duplicates in All inboxes wherever the two windows overlapped.
 *
 * `keepPaths` must be the account's FULL folder listing — including hidden
 * folders, which are excluded from syncing but very much still exist. The
 * caller is responsible for not passing an empty/partial listing: this deletes.
 */
export function pruneMissingFolders(userKey, accountId, keepPaths) {
  const keep = new Set(keepPaths || []);
  if (!keep.size) return { folders: [], messages: 0 };
  const seen = new Set([
    ...db.prepare('SELECT DISTINCT folder AS p FROM messages WHERE user_key=? AND account_id=?').all(userKey, accountId).map((r) => r.p),
    ...db.prepare('SELECT path AS p FROM folders WHERE user_key=? AND account_id=?').all(userKey, accountId).map((r) => r.p),
    ...db.prepare('SELECT folder AS p FROM mail_index_state WHERE user_key=? AND account_id=?').all(userKey, accountId).map((r) => r.p),
    ...db.prepare('SELECT DISTINCT folder AS p FROM sync_state WHERE user_key=? AND account_id=?').all(userKey, accountId).map((r) => r.p),
  ]);
  const gone = [...seen].filter((p) => p != null && !keep.has(p));
  if (!gone.length) return { folders: [], messages: 0 };
  let messages = 0;
  const tx = db.transaction((paths) => {
    for (const p of paths) {
      messages += db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_key=? AND account_id=? AND folder=?').get(userKey, accountId, p).n;
      removeFolder(userKey, accountId, p);
    }
  });
  tx(gone);
  clog.info(`Pruned ${messages} cached message(s) from ${gone.length} folder(s) no longer on the server: ${gone.join(', ')}`);
  return { folders: gone, messages };
}

/**
 * Nudge a folder's cached badge counts by a delta, right after a mutation
 * whose exact effect we just measured (applyFlags/removeMessages return it).
 *
 * This replaced recomputeFolderCounts on every mutation path, and the
 * difference matters: recomputing counted the cached ROWS, which only ever
 * cover the newest syncBackfillLimit (default 250) messages per folder. On a
 * folder holding more unread than that, every single click silently
 * overwrote the accurate server STATUS number written by upsertFolders with
 * a smaller one, and it stayed wrong until the next poll cycle. A delta
 * leaves STATUS authoritative and only applies the change we actually made.
 *
 * Clamped at zero: the cache can legitimately not know about an unread
 * message (it's outside the window), so a delta must never be able to drive
 * a count negative.
 */
export function adjustFolderCounts(userKey, accountId, folder, { unseenDelta = 0, totalDelta = 0 } = {}) {
  if (!unseenDelta && !totalDelta) return;
  db.prepare(
    `UPDATE folders SET total = MAX(0, total + ?), unseen = MAX(0, unseen + ?)
       WHERE user_key=? AND account_id=? AND path=?`
  ).run(totalDelta, unseenDelta, userKey, accountId, folder);
}

/**
 * Recompute a folder's unseen/total badge counts from the cached messages
 * themselves. Bounded to the cached window (the newest syncBackfillLimit
 * messages per folder, not full mailbox history), so it UNDER-COUNTS any
 * folder with unread mail older than that window.
 *
 * Because of that this is now a last-resort fallback only, used where a real
 * server STATUS was attempted and failed (see sync.js#syncFolderNow) — an
 * approximation beats leaving a visibly stale number. Mutation paths must use
 * adjustFolderCounts above instead; they know their own exact delta and have
 * no reason to throw away the accurate STATUS baseline to get it.
 */
export function recomputeFolderCounts(userKey, accountId, folder) {
  const row = db.prepare(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END) AS unseen FROM messages WHERE user_key=? AND account_id=? AND folder=? AND deleted=0'
  ).get(userKey, accountId, folder);
  db.prepare('UPDATE folders SET total=?, unseen=? WHERE user_key=? AND account_id=? AND path=?')
    .run(row.total || 0, row.unseen || 0, userKey, accountId, folder);
}

/**
 * Cross-check a folder's stored unread counter against the cached message rows
 * and correct it — but only when the cache demonstrably holds every message in
 * the folder.
 *
 * The badge and the message list read from two different places: rows carry
 * `messages.seen`, while every unread number (server/unread.js, the sidebar,
 * the tab title, the launcher badge) comes from `folders.unseen`, a counter
 * nudged by deltas and periodically overwritten by a server STATUS. Those two
 * can end up disagreeing — that's the drift the guards in sync.js now prevent
 * at the source — and when they do, nothing noticed until the next full poll
 * cycle rewrote the counter from a fresh STATUS. This is the check that
 * notices, so a mutation can leave the two provably consistent instead of
 * hoping they are.
 *
 * Deliberately narrow, and it must stay that way. recomputeFolderCounts'
 * warning applies in full: counting cached rows UNDER-counts any folder
 * holding unread mail older than the cache window, which is exactly the bug
 * that made every click quietly shrink a large folder's badge. So this refuses
 * to touch anything unless it can prove the window isn't a window at all:
 *
 *   - one cached row per message the server says the folder holds, and
 *   - no \Deleted-but-unexpunged rows, since those count toward the server's
 *     STATUS numbers but are excluded from every unread total here, so the two
 *     definitions are only provably comparable when there are none.
 *
 * Returns `{from, to}` when it corrected something, null when it didn't (no
 * coverage, or the counter was already right — the overwhelmingly common case).
 */
export function reconcileFolderCounts(userKey, accountId, folder) {
  const f = db.prepare('SELECT total, unseen FROM folders WHERE user_key=? AND account_id=? AND path=?')
    .get(userKey, accountId, folder);
  if (!f || typeof f.total !== 'number') return null;
  const row = db.prepare(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN deleted=1 THEN 1 ELSE 0 END) AS gone,
            SUM(CASE WHEN seen=0 AND deleted=0 THEN 1 ELSE 0 END) AS unseen
       FROM messages WHERE user_key=? AND account_id=? AND folder=?`
  ).get(userKey, accountId, folder);
  if (!row || row.n !== f.total || row.gone) return null; // cache doesn't provably cover the folder — the delta counter stays authoritative
  const unseen = row.unseen || 0;
  if (unseen === f.unseen) return null;
  db.prepare('UPDATE folders SET unseen=? WHERE user_key=? AND account_id=? AND path=?')
    .run(unseen, userKey, accountId, folder);
  return { from: f.unseen, to: unseen };
}

/** Same shape as recomputeFolderCounts, but with real server-reported
 * counts (see imapClient.js#folderStatus) instead of approximating from
 * cache rows — the cache only ever holds the newest syncBackfillLimit
 * messages per folder, so a row-count approximation under-counts unseen
 * whenever an older unread message falls outside that window. Used anywhere
 * the count needs to actually match the server; together with upsertFolders
 * this is the authoritative baseline that adjustFolderCounts nudges between
 * polls. */
export function setFolderCounts(userKey, accountId, folder, { total, unseen }) {
  db.prepare('UPDATE folders SET total=?, unseen=? WHERE user_key=? AND account_id=? AND path=?')
    .run(total || 0, unseen || 0, userKey, accountId, folder);
}

/**
 * Force a folder's cached unread count to zero, leaving its total alone.
 *
 * For "mark all as read", which is the one operation that knows the answer
 * outright: it SEARCHes the server for every unseen message and marks all of
 * them, so afterwards the folder has none left — whatever this cache happens to
 * hold rows for. The delta path (applyFlags + adjustFolderCounts) cannot express
 * that: it counts only the uids present in the cached window, so on a folder
 * with more unread mail than the window keeps (75k messages, ~250 cached) it
 * computes a delta of 0 and the badge stays stuck at its old value even though
 * the server now reports nothing unread.
 */
export function clearFolderUnseen(userKey, accountId, folder) {
  db.prepare('UPDATE folders SET unseen=0 WHERE user_key=? AND account_id=? AND path=?')
    .run(userKey, accountId, folder);
}

/**
 * Flip the cached `hidden` flag for an account's folders to match a freshly
 * saved hiddenFolders list — without this, toggling "Show in sidebar" in
 * Settings only took effect on the next full background sync tick (up to
 * config.syncIntervalMs later, since `hidden` otherwise only gets written by
 * upsertFolders, run once per poll), which read as the sidebar/settings
 * checkbox silently ignoring the change until some unrelated "hard refresh."
 * No-op for folders not yet cached; they'll get the right value the first
 * time upsertFolders sees them.
 */
export function setFoldersHidden(userKey, accountId, hiddenPaths) {
  const hidden = new Set(hiddenPaths || []);
  const rows = db.prepare('SELECT path FROM folders WHERE user_key=? AND account_id=?').all(userKey, accountId);
  const stmt = db.prepare('UPDATE folders SET hidden=? WHERE user_key=? AND account_id=? AND path=?');
  const tx = db.transaction(() => {
    for (const r of rows) stmt.run(hidden.has(r.path) ? 1 : 0, userKey, accountId, r.path);
  });
  tx();
}

/** Re-keys every cached row after a Hmelj login username change (see session.js#renameUser). */
export function renameUserKey(oldKey, newKey) {
  const tx = db.transaction(() => {
    changes.rekey(oldKey, newKey);
    db.prepare('UPDATE messages SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE mail_index SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE mail_index_state SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE OR REPLACE mail_labels SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE folders SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE sync_state SET user_key=? WHERE user_key=?').run(newKey, oldKey);
    db.prepare('UPDATE OR REPLACE folder_validity SET user_key=? WHERE user_key=?').run(newKey, oldKey);
  });
  tx();
}

/**
 * Every cached row a deleted Hmelj user left behind — messages, calendars,
 * analytics, the log, filter marks, all of it.
 *
 * Found by looking, not by a list: any table with a user_key column is
 * included, so a table added later cannot be forgotten here. Run AFTER each of
 * the user's accounts went through deleteAccountCache, which also clears the
 * full-text index (keyed by rowid, not user_key, so this sweep cannot reach it).
 */
export function deleteUserKey(userKey) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%user_key%'",
  ).all().map((r) => r.name);
  const tx = db.transaction(() => {
    changes.retire(userKey);
    for (const t of tables) db.prepare(`DELETE FROM "${t.replace(/"/g, '""')}" WHERE user_key=?`).run(userKey);
  });
  tx();
  invalidateStorageReport();
  return tables.length;
}

const upsertFolderStmt = db.prepare(`
  INSERT INTO folders (user_key, account_id, path, name, delimiter, parent, special_use, subscribed, hidden, total, unseen, sort_rank)
  VALUES (@userKey, @accountId, @path, @name, @delimiter, @parent, @specialUse, @subscribed, @hidden, @total, @unseen, @sortRank)
  ON CONFLICT (user_key, account_id, path) DO UPDATE SET
    name=excluded.name, delimiter=excluded.delimiter, parent=excluded.parent, special_use=excluded.special_use,
    subscribed=excluded.subscribed, hidden=excluded.hidden, sort_rank=excluded.sort_rank,
    -- COALESCE, so a listing that could not obtain a count leaves the last
    -- known one alone. A missing count is "I did not find out", never "zero":
    -- writing NULL over a real number is how INBOX's unread badge disappeared
    -- a minute after every manual refresh put it back (see
    -- imapClient.js#listFolders — STATUS is skipped for the SELECTED mailbox,
    -- which is INBOX almost all of the time).
    total=COALESCE(excluded.total, folders.total),
    unseen=COALESCE(excluded.unseen, folders.unseen)
`);

/**
 * Snapshot an account's full folder list (as returned by
 * imapClient.js#listFolders, including per-folder total/unseen counts) —
 * the background poller already fetches this every cycle to decide what's
 * in sync scope, so this just persists that result for interactive reads
 * (see queryFolders below) instead of letting every folder-list open pay
 * for its own live IMAP LIST+STATUS call, which is what was making a
 * heavily-loaded account feel slow to even open.
 */
/**
 * `skipCountsFor` — paths whose total/unseen must NOT be written yet.
 *
 * The listing carries the server's real counts, and writing them here means a
 * folder's unread badge jumps the moment the sync STARTS, while the messages it
 * is counting are still several folders away from being fetched. That is the
 * "it says 2 unread and there is nothing there" report: a badge describing rows
 * that do not exist on this device yet. For a folder this cycle is about to
 * poll, the count is left to sync.js#pollFolder, which writes it once the rows
 * are actually in — so the number and the mail it stands for appear together.
 * Folders NOT being polled still take their counts from here; this listing is
 * the only count they will ever get.
 *
 * Passing null relies on the UPSERT's COALESCE, which already means exactly
 * this: "I did not find out", never "zero".
 *
 * An empty list is a failed answer, not an account without folders: every one
 * has an Inbox.
 */
export function upsertFolders(userKey, accountId, folders, { skipCountsFor = null } = {}) {
  if (!folders.length) return;
  const tx = db.transaction((rows) => {
    // Delete only folders the server no longer reports — NOT "delete
    // everything, then re-insert". The wholesale version dropped and
    // recreated every row each cycle, which threw away any delta a mutation
    // had applied since the poll started (adjustFolderCounts) and reset the
    // rows' identity for no reason. Now a folder that's simply still there
    // gets UPDATEd in place by the UPSERT below.
    const keep = new Set(rows.map((f) => f.path));
    const existing = db.prepare('SELECT path FROM folders WHERE user_key=? AND account_id=?').all(userKey, accountId);
    const gone = existing.filter((r) => !keep.has(r.path)).map((r) => r.path);
    if (gone.length) {
      const placeholders = gone.map(() => '?').join(',');
      db.prepare(`DELETE FROM folders WHERE user_key=? AND account_id=? AND path IN (${placeholders})`)
        .run(userKey, accountId, ...gone);
    }
    rows.forEach((f, i) => {
      upsertFolderStmt.run({
        userKey, accountId, path: f.path, name: f.name, delimiter: f.delimiter, parent: f.parent,
        specialUse: f.specialUse || null, subscribed: f.subscribed ? 1 : 0, hidden: f.hidden ? 1 : 0,
        ...(skipCountsFor?.has(f.path) ? { total: null, unseen: null } : { total: f.total, unseen: f.unseen }),
        sortRank: i,
      });
    });
  });
  tx(folders);
}

export const FOLDERS_SQL = 'SELECT * FROM folders WHERE user_key=? AND account_id=? ORDER BY sort_rank';
export const rowToFolder = (r) => ({
  path: r.path, name: r.name, delimiter: r.delimiter, parent: r.parent,
  specialUse: r.special_use, subscribed: !!r.subscribed, hidden: !!r.hidden,
  total: r.total, unseen: r.unseen,
});
export function getFolders(userKey, accountId) {
  return db.prepare(FOLDERS_SQL).all(userKey, accountId).map(rowToFolder);
}

export function setSyncState(userKey, accountId, folder, { lastError = null } = {}) {
  db.prepare(`
    INSERT INTO sync_state (user_key, account_id, folder, last_synced_at, last_error)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_key, account_id, folder) DO UPDATE SET last_synced_at=excluded.last_synced_at, last_error=excluded.last_error
  `).run(userKey, accountId, folder, Date.now(), lastError);
}

/** Per-account status for the client's "syncing…" indicator (see sync.js for the in-memory `syncing` flag). */
export function getSyncSummary(userKey, accountIds) {
  if (!accountIds.length) return [];
  const placeholders = accountIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT account_id, MAX(last_synced_at) AS last_synced_at,
      MAX(CASE WHEN last_error IS NOT NULL THEN last_error END) AS last_error
    FROM sync_state WHERE user_key=? AND account_id IN (${placeholders}) GROUP BY account_id
  `).all(userKey, ...accountIds);
  return rows;
}

/* ---------- shared list-query machinery (queryUnified / queryFolder) ---------- */

/**
 * One cached row in the shape the browser expects. Both list queries return
 * exactly this — they differ only in what they select, never in how a row is
 * presented — and live IMAP results have the same shape, which is the contract
 * uidOut() exists to protect (see its comment).
 */
export function rowToMessage(r) {
  return {
    uid: uidOut(r.uid),
    subject: r.subject,
    from: { name: r.from_name, address: r.from_addr },
    to: JSON.parse(r.to_json || '[]'),
    date: r.date ? new Date(r.date).toISOString() : null,
    size: r.size,
    seen: !!r.seen, flagged: !!r.flagged, answered: !!r.answered, forwarded: !!r.forwarded, deleted: !!r.deleted, draft: !!r.draft,
    hasAttachment: !!r.has_attachment,
    // '' when nothing is known yet (body never cached) — the client drops the
    // line rather than leaving a gap. See the column's comment in the schema.
    preview: r.preview || '',
    // What an offline filetype:/filename: search on this device reads.
    ...(r.attachment_names != null ? { attachmentNames: r.attachment_names } : {}),
    // Always present, not just for a subtree read: with subtreeDelimiter (or a
    // conversation spanning Sent) the rows genuinely span folders and the
    // client has no other way to know which one a message came from (it
    // opens/stars/moves by this — see app.js#withMsgCtx), and without it this
    // is simply the folder that was asked for, which is what that same
    // client-side fallback would have produced anyway.
    folder: r.folder,
  };
}

/**
 * The conversation a row belongs to. NULL/'' thread_id — a row cached before
 * the column existed, or a message with no usable Message-ID — falls back to a
 * key unique to that one message, i.e. a conversation of one. char(0) is a
 * separator that cannot occur in either a folder name or a uid.
 */
const TID_EXPR = `COALESCE(NULLIF(thread_id, ''), 'u:' || folder || char(0) || uid)`;

/** Flat (one row per message) page — what both list queries have always done. */
/**
 * Just the number — how many rows a listing's WHERE clause matches.
 *
 * The `countOnly` option on queryUnified/queryFolder exists for the sidebar's
 * badges (server/unread.js), which want a count and never a page. Worth its own
 * path rather than asking for a one-row page and reading `total` off it: that
 * would still run the ORDER BY … LIMIT select, and in conversation mode the
 * whole three-statement grouping pass, to build a row nobody looks at.
 *
 * Deliberately counts MESSAGES even where the listing would group them into
 * conversations: a badge says how much unread mail there is, which is the same
 * question a folder's own unread count answers, and counting conversations
 * would make the two disagree on the same mail.
 */
function countMessages({ where, params, table = 'messages' }) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params).n;
}

// A viewer's subject rules (Settings > Subject) change what a row SHOWS, and a list
// sorted by something else than what it shows looks unsorted. The rules belong to the
// viewer, not to the cached row, so with rules in force the key is worked out while
// sorting. Every query here is synchronous: the function is only set for its duration.
let shownSubject = null;
db.function('shown_subject_key', (accountId, subject) => ListSort.subjectKey(shownSubject ? shownSubject(subject, accountId) : subject));
function withShownSubject(subjectOf, query) {
  shownSubject = subjectOf || null;
  try { return query(); } finally { shownSubject = null; }
}

/**
 * The ORDER BY of a listing, for `sort` = {by, dir} (public/js/listSort.js).
 *
 * Always ends in something unique per row: messages with the same sender, or the same
 * second, would otherwise be free to change places between two pages, and one of them
 * would be shown twice and the other never. `unread` and `tie` differ for conversations.
 */
function orderBy(sort, { unreadFirst = false, outgoing = false, subjectOf = null,
  unread = 'COALESCE(seen, 0) ASC', date = 'date', tie = 'account_id, folder, CAST(uid AS INTEGER) DESC, uid' } = {}) {
  const { by, dir } = sort || ListSort.DEFAULT;
  const way = dir === 'asc' ? 'ASC' : 'DESC';
  const key = by === 'subject' ? (subjectOf ? 'shown_subject_key(account_id, subject)' : 'sort_subject')
    : (outgoing ? 'sort_to' : 'sort_sender');
  return [
    ...(unreadFirst ? [unread] : []),
    ...(by === 'date' ? [`${date} ${way}`] : [`${key} ${way}`, `${date} DESC`]),
    tie,
  ].join(', ');
}

/**
 * How much of the listed folders the cache holds, as {held, total} — or null when that
 * is all of it. The cache keeps each folder's newest syncBackfillLimit messages, so a
 * whole-folder sort or a search in it covers only those, and the list has to say so.
 * `total` is the mail server's own count (the folders table). A folder with next to
 * nothing cached is one that has just started syncing, not one that is cut off.
 */
const CUT_OFF_FROM = 50;
function coverage(userKey, folders) {
  let held = 0;
  let missing = 0;
  const total = db.prepare('SELECT total FROM folders WHERE user_key=? AND account_id=? AND path=?');
  for (const { account_id: accountId, folder } of folders) {
    const here = countRows(userKey, accountId, folder);
    held += here;
    if (here >= CUT_OFF_FROM) missing += Math.max(0, (total.get(userKey, accountId, folder)?.total || 0) - here);
  }
  return missing ? { held, total: held + missing } : null;
}

function pageMessages({ where, params, page, pageSize, unreadFirst = false, sort = null, outgoing = false, subjectOf = null, table = 'messages' }) {
  const total = countMessages({ where, params, table });
  // The page is picked by rowid first: sorting twenty thousand whole rows to show
  // fifty of them is most of the cost of a long folder.
  const order = orderBy(sort, { unreadFirst, outgoing, subjectOf });
  const rows = withShownSubject(subjectOf, () => db.prepare(
    `SELECT * FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?) ORDER BY ${order}`
  ).all(...params, pageSize, (page - 1) * pageSize));
  return { total, rows };
}

/**
 * Grouped (one row per conversation) page.
 *
 * Three statements rather than one clever join, because a page of threads is
 * genuinely two questions: WHICH conversations belong on this page (grouped,
 * ordered by their newest message, paged), and then everything in them.
 *
 * `homeSql` is what makes a conversation belong to the folder being listed at
 * all: the scoped set deliberately reaches beyond that folder (an Inbox thread
 * includes the replies you sent, which live in Sent), but a thread made ONLY of
 * Sent messages is not an Inbox thread and must not appear in an Inbox listing.
 * Omitting it means "every scoped row counts", which is what the unified view
 * wants — it has no single home folder.
 *
 * Parameter order is textual, so: `where` params (inside the CTE), then
 * `homeParams`, then LIMIT/OFFSET.
 */
function pageThreads({ where, params, page, pageSize, tidExpr = TID_EXPR, homeSql = null, homeParams = [],
  convoWhere = null, convoParams = [], unreadFirst = false, sort = null, outgoing = false, subjectOf = null }) {
  const scoped = `WITH scoped AS (SELECT *, ${tidExpr} AS tid FROM messages WHERE ${where})`;
  const homeCount = homeSql ? `SUM(CASE WHEN ${homeSql} THEN 1 ELSE 0 END)` : 'COUNT(*)';
  const having = homeSql ? `HAVING ${homeCount} > 0` : '';

  const total = db.prepare(
    `${scoped} SELECT COUNT(*) AS n FROM (SELECT tid FROM scoped GROUP BY tid ${having})`
  ).get(...params, ...homeParams).n;

  // Sorted by sender or subject, a conversation stands where its newest message
  // belongs: that is the one the row shows. SQLite takes the bare columns of a group
  // from the row its MAX() came from, but only while that is the ONE min/max in the
  // statement — hence the SUM for the unread half.
  const order = orderBy(sort, { unreadFirst, outgoing, subjectOf, unread: 's DESC', date: 'd', tie: 'tid' });
  const heads = withShownSubject(subjectOf, () => db.prepare(
    // Unread first: a conversation counts as unread while any message in it is.
    `${scoped} SELECT tid, MAX(date) AS d, SUM(CASE WHEN COALESCE(seen, 0) = 0 THEN 1 ELSE 0 END) > 0 AS s, account_id, subject, sort_sender, sort_to, sort_subject
     FROM scoped GROUP BY tid ${having} ORDER BY ${order} LIMIT ? OFFSET ?`
  ).all(...params, ...homeParams, pageSize, (page - 1) * pageSize));
  if (!heads.length) return { total, rows: [] };

  const holes = heads.map(() => '?').join(',');
  const members = db.prepare(
    // +date: sorted afterwards. Taken from an index, it would be idx_messages_date again.
    `${scoped} SELECT * FROM scoped WHERE tid IN (${holes}) ORDER BY +date ASC`
  ).all(...params, ...heads.map((h) => h.tid));

  const byTid = new Map();
  for (const m of members) {
    if (!byTid.has(m.tid)) byTid.set(m.tid, []);
    byTid.get(m.tid).push(m);
  }

  // HOW MANY messages the conversation really has, counted over the whole
  // conversation (cache.js#conversationFolders) rather than over whatever this
  // listing happens to show. `members` above stays the listing's own rows —
  // they are what the row is drawn from and what an action on it may touch —
  // so only the number widens.
  //
  // This is the fix for a count that kept disagreeing with the stack: a thread
  // half-filed into another folder read 2 in one view and 4 in another, and
  // dropped back to 2 whenever that folder was muted and muted folders were
  // hidden. What a conversation IS cannot depend on the view it is seen from.
  let convoCounts = null;
  if (convoWhere) {
    convoCounts = new Map(db.prepare(
      `WITH convo AS (SELECT *, ${tidExpr} AS tid FROM messages WHERE ${convoWhere})
       SELECT tid, COUNT(*) AS n FROM convo WHERE tid IN (${holes}) GROUP BY tid`
    ).all(...convoParams, ...heads.map((h) => h.tid)).map((r) => [r.tid, r.n]));
  }
  // Head order, not member order: `heads` is already the correct page, sorted
  // by each conversation's newest message.
  const rows = [];
  for (const h of heads) {
    const group = byTid.get(h.tid) || [];
    if (!group.length) continue;
    rows.push({ ...group[group.length - 1], __thread: group, __tid: h.tid, __convoCount: convoCounts?.get(h.tid) || group.length });
  }
  return { total, rows };
}

/**
 * Turns a grouped row into a list entry: the conversation's NEWEST message,
 * annotated with what the row has to draw and what an action on it may touch.
 *
 * threadUids covers only the messages in `homeFolders` — the folder the user is
 * actually looking at. Deleting an Inbox conversation must not delete the
 * replies you sent from your own Sent folder, and every batch action in the
 * client works from this list (see app.js#buildRow).
 */
function threadRowToMessage(r, homeFolders) {
  const group = r.__thread;
  const msg = rowToMessage(r);
  msg.threadId = r.__tid;
  // The whole conversation, not just the part this listing shows (see
  // pageThreads' convoWhere). Everything BELOW stays over the listing's own
  // members: the unread mark has to match what clicking the row will mark read,
  // and threadUids is what an action on it is allowed to touch.
  msg.threadCount = r.__convoCount || group.length;
  // Aggregates: a conversation is unread if anything in it is, starred if
  // anything in it is — the same way every other mail client reads a thread.
  msg.threadUnseen = group.filter((m) => !m.seen).length;
  msg.threadFlagged = group.some((m) => !!m.flagged);
  msg.hasAttachment = group.some((m) => !!m.has_attachment);
  msg.threadUids = group
    .filter((m) => !homeFolders || homeFolders.has(m.folder))
    .map((m) => uidOut(m.uid));
  // The folder those uids are in — NOT always `folder`, which is the newest
  // message's: a conversation you answered last is drawn from the reply in
  // Sent, while its threadUids are the messages in the Inbox. An action that
  // paired the two would reach whatever carries those numbers in Sent.
  if (homeFolders) [msg.threadFolder] = homeFolders;
  return msg;
}

const EXCLUDED_INBOX_USE = ['\\Trash', '\\Junk', '\\Drafts', '\\Sent'];

/**
 * Unified Inbox/Sent, pure SQLite read — replaces the old "fan out live IMAP
 * calls to every account, re-fetching page*pageSize each time" approach.
 * `accounts` is [{id, label, color, sentFolder}] for the requesting user's
 * mail accounts (cache.js has no notion of accounts on its own).
 */
export function queryUnified(userKey, accounts, { box, page = 1, pageSize = 50, q = '', unreadOnly = false, flaggedOnly = false, mutedPairs = null, threaded = false, countOnly = false, unreadFirst = false, showDeleted = false, sort = null, subjectOf = null, pins = null, pinsOnly = false, fromIndex = false }) {
  const table = fromIndex ? 'mail_index' : 'messages'; // see queryFolder
  if (!accounts.length) return { total: 0, messages: [] };
  const ids = accounts.map((a) => a.id);
  const placeholders = ids.map(() => '?').join(',');
  const params = [userKey, ...ids];
  let where = `user_key=? AND account_id IN (${placeholders})`;
  if (!showDeleted) where += ' AND deleted=0';

  if (box === 'sent') {
    const clauses = accounts.map((a) => { params.push(a.id, a.sentFolder || 'Sent'); return '(account_id=? AND folder=?)'; });
    where += ` AND (${clauses.join(' OR ')})`;
  } else {
    where += ` AND (${EXCLUDED_INBOX_USE.map(() => 'special_use IS NOT ?').join(' AND ')})`;
    params.push(...EXCLUDED_INBOX_USE);
    // Belt-and-suspenders alongside the specialUse check above: specialUse
    // detection isn't always reliable (a self-hosted server or an unusual
    // Gmail locale can fail to report \Sent on the real Sent folder), but
    // each account's own sentFolder mapping is — it's the same one used to
    // actually save outgoing mail, so exclude by that path too, not just
    // the specialUse flag.
    const sentClauses = accounts.filter((a) => a.sentFolder).map((a) => { params.push(a.id, a.sentFolder); return '(account_id=? AND folder=?)'; });
    if (sentClauses.length) where += ` AND NOT (${sentClauses.join(' OR ')})`;
  }
  // A plain list shows what the cache would, only further back: no folder more.
  if (fromIndex && !q) {
    const synced = db.prepare(`SELECT account_id, folder FROM sync_state WHERE user_key=? AND account_id IN (${placeholders})`).all(userKey, ...ids);
    where += synced.length ? ` AND (account_id, folder) IN (VALUES ${synced.map(() => '(?,?)').join(',')})` : ' AND 0';
    params.push(...synced.flatMap((s) => [s.account_id, s.folder]));
  }
  // The index also has the folders the cache never holds. The Archive is welcome in
  // a search; the virtual ones would list every message twice, and what the account
  // uses as Trash, Spam and Drafts stays out even where the server does not mark it.
  if (fromIndex) {
    where += " AND COALESCE(special_use, '') NOT IN ('\\All', '\\Flagged', '\\Important')";
    for (const a of accounts) {
      for (const path of [a.trashFolder, a.junkFolder, a.draftsFolder].filter(Boolean)) { where += ' AND NOT (account_id=? AND folder=?)'; params.push(a.id, path); }
    }
  }
  // A folder hidden via the per-account "Show in sidebar" toggle shouldn't
  // surface here either — mirrors sync.js's own hidden-folder skip (which
  // only stops future syncing; messages already cached from before a folder
  // was hidden, or synced by some other path, stick around in this table
  // otherwise). Without this, those rows were always included in "All
  // inbox" — normally just buried by newer mail and easy not to notice, but
  // impossible to miss once unreadOnly shrinks the pool down to them.
  const hiddenClauses = [];
  for (const a of accounts) {
    for (const path of a.hiddenFolders || []) { hiddenClauses.push('(account_id=? AND folder=?)'); params.push(a.id, path); }
  }
  if (hiddenClauses.length) where += ` AND NOT (${hiddenClauses.join(' OR ')})`;
  // Notification scheduler's "Hide muted" toggle (server/schedule.js's
  // mutedFolderPairsFor, computed once by the caller in server/index.js and handed in
  // here — cache.js deliberately has no import dependency on schedule.js itself, to
  // keep this a plain "exclude these precomputed pairs" filter like hiddenClauses
  // above, not a second place that knows how to evaluate a schedule). Same
  // pairKey(accountId, folderPath) join format as schedule.js — split back apart here
  // rather than importing that helper, for the same reason.
  if (mutedPairs?.size) {
    const mutedClauses = [];
    for (const key of mutedPairs) {
      const sepIdx = key.indexOf(String.fromCharCode(0));
      mutedClauses.push('(account_id=? AND folder=?)');
      params.push(key.slice(0, sepIdx), key.slice(sepIdx + 1));
    }
    where += ` AND NOT (${mutedClauses.join(' OR ')})`;
  }
  // Snoozed mail is out of sight until it comes back — the same rule the unread
  // count follows (scope.js#isUnreadScope). A search or the starred filter
  // still finds it: there it was asked for.
  if (box !== 'sent' && !q && !flaggedOnly) {
    const snoozeClauses = accounts.filter((a) => a.snoozeFolder).map((a) => { params.push(a.id, a.snoozeFolder); return '(account_id=? AND folder=?)'; });
    if (snoozeClauses.length) where += ` AND NOT (${snoozeClauses.join(' OR ')})`;
    // The Archive likewise: it counts for no badge either, and without this a
    // message just archived came straight back into the list it was filed out
    // of, as soon as the cache had picked up the Archive. By use and by the
    // account's own mapping, as for Sent above.
    where += ' AND special_use IS NOT ?';
    params.push('\\Archive');
    const archiveClauses = accounts.filter((a) => a.archiveFolder && a.archiveFolder.toUpperCase() !== 'INBOX')
      .map((a) => {
        // With what is filed below it, Archive/2026 (scope.js#isInArchive says the
        // same for the badges).
        const below = db.prepare('SELECT delimiter FROM folders WHERE user_key=? AND account_id=? AND delimiter IS NOT NULL LIMIT 1').get(userKey, a.id)?.delimiter || '/';
        params.push(a.id, a.archiveFolder, likeEscape(a.archiveFolder + below) + '%');
        return "(account_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\'))";
      });
    if (archiveClauses.length) where += ` AND NOT (${archiveClauses.join(' OR ')})`;
  }
  const inFolders = [where, [...params]];
  if (unreadOnly) where += ' AND seen=0';
  // "Starred only" (the toolbar's ★ — see public/js/app.js's #btn-starred-only).
  // Nothing else narrows the folder set: in the unified view starred means every
  // account and every folder this query already spans, which is the whole point
  // of asking for it from here rather than folder by folder.
  if (flaggedOnly) where += ' AND flagged=1';
  if (q) {
    // `some` enables the FTS clauses, `every` permits a body: term — see
    // buildCacheSearchClause's own note on why a mixed unified view treats
    // those two differently.
    const built = buildCacheSearchClause(q, {
      indexed: accounts.some((a) => a.searchIndex),
      bodyOk: accounts.every((a) => a.searchIndex),
      userKey,
    });
    where += ` AND (${built.sql})`;
    params.push(...built.params);
  }

  if (pins) { const pin = pinClause(pins, { threaded, only: pinsOnly }); where += pin.sql; params.push(...pin.params); }

  if (countOnly) return { total: countMessages({ where, params, table }), messages: [] };

  // Grouped per ACCOUNT as well as per conversation: a Message-ID is globally
  // unique, so the same mail delivered to two of the user's accounts would
  // otherwise merge into one row belonging to neither, and every action on it
  // would have to guess which account it meant.
  // Same reasoning as queryFolder's: the LISTING is filtered (hidden folders,
  // muted ones while "show muted" is off, unread/starred, a search), the COUNT
  // is over the conversation. A folder being muted silences its notifications;
  // it does not take its messages out of a conversation they belong to — which
  // is exactly what made this thread read 2 with muted folders hidden and 4
  // with them shown.
  const convoClauses = [];
  const convoParams = [userKey];
  for (const a of accounts) {
    for (const path of conversationFolders(userKey, a)) {
      convoClauses.push('(account_id=? AND folder=?)');
      convoParams.push(a.id, path);
    }
  }
  const convo = convoClauses.length
    ? { convoWhere: `user_key=? AND deleted=0 AND (${convoClauses.join(' OR ')})`, convoParams }
    : {};
  const { total, rows } = threaded
    ? pageThreads({ where, params, page, pageSize, tidExpr: `account_id || char(0) || ${TID_EXPR}`, ...convo, unreadFirst, sort, outgoing: box === 'sent', subjectOf })
    : pageMessages({ where, params, page, pageSize, unreadFirst, sort, outgoing: box === 'sent', subjectOf, table });
  const covered = !fromIndex && (q || !ListSort.isDefault(sort))
    ? coverage(userKey, db.prepare(`SELECT DISTINCT account_id, folder FROM messages WHERE ${inFolders[0]}`).all(...inFolders[1])) : null;

  const byId = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const messages = rows.map((r) => {
    // Actions on a unified row are scoped to the folder its newest message is
    // in, even though the count spans more: this view lists several folders per
    // account, and the client resolves a batch action's target folder from the
    // ROW (app.js#batchOpInner). Handing it uids from a sibling folder would
    // have it delete whatever happens to carry those uids in the row's folder.
    const m = threaded ? threadRowToMessage(r, new Set([r.folder])) : rowToMessage(r);
    // Strip the account_id this view grouped by (see tidExpr above) back off
    // the key it hands the client: `account` already carries that, and
    // getThread() is asked for one account's conversation by its bare key.
    if (threaded) m.threadId = m.threadId.slice(m.threadId.indexOf('\0') + 1);
    m.account = byId[r.account_id] ? { id: r.account_id, label: byId[r.account_id].label, color: byId[r.account_id].color } : { id: r.account_id };
    return m;
  });
  return { total, messages, ...(covered ? { covered } : {}) };
}

/**
 * Single-account, single-folder read from cache — used for interactively
 * browsing a specific account's INBOX or Sent folder (the two folders the
 * background poller keeps warm) instead of hitting live IMAP on every page
 * load. On a large, long-lived Sent folder this is what avoids repeating the
 * multi-second full-envelope date scan (see imapClient.js#listMessages) on
 * every open — the poller already pays that cost once in the background,
 * on its own schedule, instead of blocking whoever's waiting on a click.
 */
export function queryFolder(userKey, accountId, folder, { page = 1, pageSize = 50, q = '', unreadOnly = false, flaggedOnly = false, subtreeDelimiter = null, showDeleted = false, threaded = false, threadFolders = [], convoFolders = [], indexed = false, countOnly = false, unreadFirst = false, sort = null, outgoing = false, subjectOf = null, pins = null, pinsOnly = false, fromIndex = false, folders = null, unarchived = null } = {}) {
  // `unarchived` ({ archive, delimiter }): only what is not in that Archive, for Gmail's
  // All Mail (labelledFolder() has been asked).
  // `folders`: these instead of `folder`, in one query — a search over two hundred
  // folders one by one takes seconds.
  // `fromIndex`: the whole folder (mail_index) instead of its cached part. The caller
  // has asked indexReady(); never together with `threaded`.
  const table = fromIndex ? 'mail_index' : 'messages';
  // `subtreeDelimiter` widens the read to this folder AND everything nested under
  // it — what the starred view (flaggedOnly, from /api/messages/:folder's
  // `flagged=1`) means by "starred in Work": the whole Work tree, not just its top
  // level. It's the account's real hierarchy separator ('/', '.', '\\'), passed in
  // from the folders table rather than assumed, since it differs per provider.
  // Rows can then span several folders, so each one carries its own `folder` below.
  // `threadFolders` widens the read the other way: with conversation view on,
  // an Inbox listing also has to SEE this account's Sent folder, or a thread's
  // count and its stacked view would silently leave out your own replies. Only
  // threads with at least one message in `folder` itself are listed, though —
  // see pageThreads' homeSql.
  const extraFolders = threaded ? (threadFolders || []).filter((f) => f && f !== folder) : [];
  let where = 'user_key=? AND account_id=? AND folder=?';
  const params = [userKey, accountId, folder];
  if (folders) {
    where = `user_key=? AND account_id=? AND folder IN (${folders.map(() => '?').join(',')})`;
    params.splice(2, 1, ...folders);
  } else if (subtreeDelimiter) {
    where = `user_key=? AND account_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')`;
    params.push(likeEscape(folder + subtreeDelimiter) + '%');
  } else if (extraFolders.length) {
    where = `user_key=? AND account_id=? AND folder IN (${['?', ...extraFolders.map(() => '?')].join(',')})`;
    params.push(...extraFolders);
  }
  if (!showDeleted) where += ' AND deleted=0';
  if (unreadOnly) where += ' AND seen=0';
  if (flaggedOnly) where += ' AND flagged=1';
  if (unarchived) {
    where += ` AND uid NOT IN (SELECT uid FROM mail_labels WHERE user_key=? AND account_id=? AND folder=? AND (instr(labels, ?) > 0 OR instr(labels, ?) > 0))`;
    params.push(userKey, accountId, folder, `\n${unarchived.archive}\n`, `\n${unarchived.archive}${unarchived.delimiter}`);
  }
  if (q) {
    // One account here, so "some" and "every" are the same question.
    const built = buildCacheSearchClause(q, { indexed, userKey });
    where += ` AND (${built.sql})`;
    params.push(...built.params);
  }

  if (pins) { const pin = pinClause(pins, { threaded, only: pinsOnly }); where += pin.sql; params.push(...pin.params); }

  if (countOnly) return { total: countMessages({ where, params, table }), realTotal: null, page, pageSize, messages: [] };

  const homeFolders = new Set([folder]);
  // `threadFolders` is what the LISTING reads (this folder + Sent);
  // `convoFolders` is what a CONVERSATION spans (index.js#threadScopeFolders →
  // conversationFolders). Widening the listing to the second set would put
  // other folders' mail in an Inbox, so only the COUNT uses it — which is what
  // makes the number on a row equal the stack that opens from it.
  // Falls back to the LISTING's own folders (this one plus whatever
  // threadFolders widened it to), never to threadFolders alone — that set does
  // not contain `folder` itself, so counting over it would answer "how many of
  // this conversation are in Sent".
  const convoScope = (convoFolders || []).length ? convoFolders : [folder, ...extraFolders];
  const convo = threaded && (convoScope || []).length
    ? {
      convoWhere: `user_key=? AND account_id=? AND deleted=0 AND folder IN (${convoScope.map(() => '?').join(',')})`,
      convoParams: [userKey, accountId, ...convoScope],
    }
    : {};
  const { total, rows } = threaded
    ? pageThreads({ where, params, page, pageSize, homeSql: 'folder=?', homeParams: [folder], ...convo, unreadFirst, sort, outgoing, subjectOf })
    : pageMessages({ where, params, page, pageSize, unreadFirst, sort, outgoing, subjectOf, table });
  const messages = threaded ? rows.map((r) => threadRowToMessage(r, homeFolders)) : rows.map(rowToMessage);
  // `total` above is how many rows are actually cached and pageable — for a
  // folder bigger than BACKFILL_LIMIT that's NOT the same as the real
  // mailbox size, and showing it bare as "1-50 of 1038" reads as "this
  // folder has 1038 messages," which would just be wrong. realTotal is the
  // server-reported count from the folders table (populated from IMAP
  // STATUS, not this cache) — only meaningful without a search/unread
  // filter active, since it doesn't know about either.
  // Never alongside threading: `total` is then a count of CONVERSATIONS, and
  // pairing it with the server's message count would render as "1-50 of 1038"
  // over a list where 50 rows are not 50 messages.
  let realTotal = null;
  if (!q && !unreadOnly && !flaggedOnly && !subtreeDelimiter && !threaded && !fromIndex) {
    const row = db.prepare('SELECT total FROM folders WHERE user_key=? AND account_id=? AND path=?').get(userKey, accountId, folder);
    // Without the ones pinned to the top, which `total` does not count either.
    if (row && row.total != null) realTotal = row.total - (pins?.length || 0);
  }
  const covered = !fromIndex && !subtreeDelimiter && (q || !ListSort.isDefault(sort)) ? coverage(userKey, [{ account_id: accountId, folder }]) : null;
  // Conversations are put together from the cached part only; the end of the list says so.
  const kept = threaded ? coverage(userKey, [{ account_id: accountId, folder }]) : null;
  return { total, realTotal, page, pageSize, messages, ...(covered ? { covered } : {}), ...(kept ? { kept } : {}) };
}

/**
 * Every message of one conversation, oldest first — what the stacked reading
 * pane draws (see app.js#openThread).
 *
 * `folders` is the same scope the listing used (the folder being read plus that
 * account's Sent), so the stack contains exactly the messages the row's count
 * promised. Envelopes only: bodies are fetched per message, on expand, through
 * the ordinary message route, which is already content-cached.
 *
 * A conversation of one — a message with no usable thread_id — is addressed by
 * the same synthetic key the list handed out, so the client never needs a
 * special case for "this row wasn't really a thread".
 */
/**
 * What a CONVERSATION spans, for one account: every folder except Trash, Junk
 * and Drafts, plus Sent, minus the ones hidden from the sidebar.
 *
 * One definition used by the count, by the stack, and by every view — because
 * the count and the stack disagreeing has now been reported three times, each
 * time for a different reason, and each time because one of them was taken over
 * the LISTING's folder set instead of the conversation's:
 *
 *   1. the stack was scoped to [the row's folder, Sent] while the unified count
 *      spanned everything — a conversation filed into "Tickets" opened as
 *      a single message under a chip saying 2;
 *   2. the same thread read 2 in a single-account Inbox and 4 in All inboxes;
 *   3. the count dropped to 2 again because that folder is MUTED and the list
 *      was hiding muted folders.
 *
 * So: what a conversation IS does not depend on what is being listed, on a
 * notification schedule, or on a view toggle. Mutes are deliberately ignored
 * here — muting a folder silences its alerts, it does not remove its messages
 * from a conversation they are part of. Hidden folders are still excluded: that
 * one really is a statement about not wanting to see a folder's mail.
 *
 * Sent is included even though no listing shows it as rows: a conversation is
 * not a conversation without your own half of it.
 */
export function conversationFolders(userKey, account) {
  const hidden = new Set(account.hiddenFolders || []);
  const sent = account.sentFolder;
  const paths = getFolders(userKey, account.id)
    .filter((f) => !EXCLUDED_INBOX_USE.includes(f.specialUse) && f.path !== sent && !hidden.has(f.path) && !f.hidden)
    .map((f) => f.path);
  if (sent) paths.push(sent);
  return [...new Set(paths)];
}

export function getThread(userKey, accountId, threadId, folders) {
  const list = (folders || []).filter(Boolean);
  if (!list.length || !threadId) return [];
  const holes = list.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT * FROM messages
     WHERE user_key=? AND account_id=? AND folder IN (${holes}) AND deleted=0 AND ${TID_EXPR} = ?
     ORDER BY date ASC`
  ).all(userKey, accountId, ...list, threadId);
  return rows.map(rowToMessage);
}

/**
 * Everything cached for one removed mail account.
 *
 * This used to drop only `messages` and `sync_state`, leaving the account's
 * cached bodies and folder rows behind for good — invisible, since every read
 * is scoped by an account id that no longer exists, but never reclaimed either.
 * A full-text index makes that leak visible rather than merely untidy: its
 * entries are found by matching text, not by account, so a deleted account's
 * mail would keep turning up in searches. All four tables now go together.
 *
 * `search_words` is deliberately NOT touched: it is a per-USER vocabulary for
 * the search box's autocomplete, already documented as growth-only, and it has
 * no account column to filter by in the first place.
 */
export function deleteAccountCache(userKey, accountId) {
  changes.retire(userKey, accountId);
  // The state first: an indexing run still under way stops when it is gone.
  db.prepare('DELETE FROM mail_index_state WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM mail_index WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM mail_labels WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM messages WHERE user_key=? AND account_id=?').run(userKey, accountId);
  dropSearchIndex(userKey, accountId);
  db.prepare('DELETE FROM message_content WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM attachment_index WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM folders WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM sync_state WHERE user_key=? AND account_id=?').run(userKey, accountId);
  db.prepare('DELETE FROM folder_validity WHERE user_key=? AND account_id=?').run(userKey, accountId);
}

/* ---------------- calendar events ---------------- */
//
// Cached, like everything else in this file: every row here can be rebuilt by
// asking the calendar server again, which is why it lives in cache.sqlite and
// not in DATA_DIR. Events AUTHORED in Hmelj's own local calendars do not — they
// exist nowhere else — and are stored as .ics files beside the scheduled-send
// queue, for the reason that file's header spells out.
//
// ── One row per COMPONENT, not per occurrence ───────────────────────────────
// A weekly meeting running for three years is ONE row carrying its RRULE, not
// 156 rows. Occurrences are expanded at query time (server/rrule.js) over the
// window actually being looked at. Pre-expanding would mean deciding how far
// into the future to materialise, re-materialising whenever a rule changed, and
// storing tens of thousands of rows for a calendar with a handful of events.
//
// An edited occurrence of a series is its own row, told apart from the master by
// `recurrence_id` — '' for the master, the occurrence's own start for an
// exception. That pair is what makes (uid, recurrence_id) a stable identity
// across syncs even though both share a UID.
//
// ── Why `until_ms` is stored ────────────────────────────────────────────────
// So a window query can rule out a finished series WITHOUT expanding it. A rule
// bounded by COUNT rather than UNTIL cannot be resolved without expanding, so it
// stores NULL and is expanded — which is cheap, because expansion stops as soon
// as the count is spent.
db.exec(`
CREATE TABLE IF NOT EXISTS calendar_events (
  user_key TEXT NOT NULL,
  source_id TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  -- '' for the master component; the replaced occurrence's start for an
  -- exception. Part of the key, so a series and its edited occurrences coexist.
  recurrence_id TEXT NOT NULL DEFAULT '',
  href TEXT,
  etag TEXT,
  -- The FIRST occurrence, for a recurring event. Everything after it comes from
  -- expanding the rule, so this is the only start that needs indexing.
  dtstart_ms INTEGER,
  dtend_ms INTEGER,
  all_day INTEGER NOT NULL DEFAULT 0,
  -- The last instant the series can possibly reach, or NULL for "endless, or
  -- bounded by a COUNT we would have to expand to resolve".
  until_ms INTEGER,
  rrule TEXT,
  summary TEXT,
  -- The parsed event, so a window query does not re-parse iCalendar for every
  -- row it touches, and the raw component, so nothing the source carries is
  -- lost on the way to a write-back or a DAV subscriber.
  json TEXT,
  ical TEXT,
  updated_at INTEGER,
  PRIMARY KEY (user_key, source_id, calendar_id, uid, recurrence_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_window ON calendar_events (user_key, calendar_id, dtstart_ms);
`);

const upsertEventStmt = db.prepare(`
  INSERT INTO calendar_events
    (user_key, source_id, calendar_id, uid, recurrence_id, href, etag,
     dtstart_ms, dtend_ms, all_day, until_ms, rrule, summary, json, ical, updated_at)
  VALUES (@user_key, @source_id, @calendar_id, @uid, @recurrence_id, @href, @etag,
          @dtstart_ms, @dtend_ms, @all_day, @until_ms, @rrule, @summary, @json, @ical, @updated_at)
  ON CONFLICT (user_key, source_id, calendar_id, uid, recurrence_id) DO UPDATE SET
    href=excluded.href, etag=excluded.etag,
    dtstart_ms=excluded.dtstart_ms, dtend_ms=excluded.dtend_ms, all_day=excluded.all_day,
    until_ms=excluded.until_ms, rrule=excluded.rrule, summary=excluded.summary,
    json=excluded.json, ical=excluded.ical, updated_at=excluded.updated_at
`);

/** Writes a batch of components. One transaction, because a sync that replaces
 *  a whole calendar is hundreds of statements and better-sqlite3's writes are
 *  synchronous — see this file's header on what that costs on slow storage. */
export const upsertCalendarEvents = db.transaction((rows) => {
  for (const r of rows) upsertEventStmt.run(r);
  return rows.length;
});

/** Everything one href stood for. A single .ics resource holds a master AND its
 *  exceptions, so replacing it means removing every row that came from it — a
 *  per-uid delete would leave an exception behind after the occurrence it
 *  edited had been deleted upstream. */
export function deleteCalendarHref(userKey, sourceId, calendarId, href) {
  return db.prepare(
    'DELETE FROM calendar_events WHERE user_key=? AND source_id=? AND calendar_id=? AND href=?',
  ).run(userKey, sourceId, calendarId, href).changes;
}

export function deleteCalendar(userKey, sourceId, calendarId) {
  return db.prepare(
    'DELETE FROM calendar_events WHERE user_key=? AND source_id=? AND calendar_id=?',
  ).run(userKey, sourceId, calendarId).changes;
}

export function deleteCalendarSource(userKey, sourceId) {
  return db.prepare('DELETE FROM calendar_events WHERE user_key=? AND source_id=?').run(userKey, sourceId).changes;
}

/** href → etag for one calendar, which is what the ETag-diff sync path compares
 *  against. Only the master row's href is needed, but every row carries it, so
 *  DISTINCT does the collapsing. */
export function calendarEtags(userKey, sourceId, calendarId) {
  const rows = db.prepare(
    'SELECT DISTINCT href, etag FROM calendar_events WHERE user_key=? AND source_id=? AND calendar_id=?',
  ).all(userKey, sourceId, calendarId);
  return new Map(rows.filter((r) => r.href).map((r) => [r.href, r.etag || '']));
}

/**
 * How many EVENTS one calendar holds — the number Settings shows beside it.
 *
 * Distinct uid, not row count: a recurring series is one event however many
 * occurrences it has, and on Microsoft and Exchange (which store expanded
 * occurrences rather than rules) that is the difference between "3 collections"
 * and "275 rows". Exceptions to a series share its uid too, and are likewise
 * part of the same event rather than extra ones.
 */
export function calendarEventCount(userKey, sourceId, calendarId) {
  return db.prepare(
    'SELECT COUNT(DISTINCT uid) AS n FROM calendar_events WHERE user_key=? AND source_id=? AND calendar_id=?',
  ).get(userKey, sourceId, calendarId).n;
}

/**
 * Components that COULD have an occurrence in `[from, to)`.
 *
 * Deliberately a candidate filter, not an answer: whether a recurring event
 * actually falls in the window is a question only expansion can settle, and
 * doing that in SQL is not possible. What this does is cheaply exclude the two
 * large groups that certainly cannot — anything starting after the window, and
 * any series that had already finished before it — so the expander only ever
 * runs over a handful of rows.
 */
export function calendarCandidates(userKey, calendarIds, from, to) {
  if (!calendarIds?.length) return [];
  const marks = calendarIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT * FROM calendar_events
     WHERE user_key = ?
       AND calendar_id IN (${marks})
       AND dtstart_ms IS NOT NULL
       AND dtstart_ms < ?
       AND (
         -- one-off: it just has to overlap the window
         (rrule IS NULL AND (dtend_ms IS NULL OR dtend_ms > ? OR dtstart_ms >= ?))
         -- recurring: unbounded, or not yet finished when the window opens
         OR (rrule IS NOT NULL AND (until_ms IS NULL OR until_ms >= ?))
       )
     ORDER BY dtstart_ms
  `).all(userKey, ...calendarIds, to, from, from, from);
}

/**
 * The hrefs a calendar holds whose first occurrence falls inside a window.
 *
 * For the backends whose server expands recurrence for them (Graph, EWS): what
 * comes back from those is the complete truth for ONE RANGE, so reconciling
 * means deleting what is stored inside that range and was not returned — and
 * leaving everything outside it strictly alone. A plain "delete what was not
 * returned" would wipe every event beyond the window on the first sync.
 */
export function calendarHrefsInWindow(userKey, sourceId, calendarId, from, to) {
  const rows = db.prepare(`
    SELECT DISTINCT href FROM calendar_events
     WHERE user_key=? AND source_id=? AND calendar_id=?
       AND dtstart_ms >= ? AND dtstart_ms < ? AND href IS NOT NULL
  `).all(userKey, sourceId, calendarId, from, to);
  return new Set(rows.map((r) => r.href));
}

/** Several hrefs at once, in one transaction — a window refresh routinely
 *  removes dozens. */
export const deleteCalendarHrefs = db.transaction((userKey, sourceId, calendarId, hrefs) => {
  const stmt = db.prepare('DELETE FROM calendar_events WHERE user_key=? AND source_id=? AND calendar_id=? AND href=?');
  let n = 0;
  for (const href of hrefs) n += stmt.run(userKey, sourceId, calendarId, href).changes;
  return n;
});

/** One component by its identity, for opening a single event. */
export function calendarEvent(userKey, calendarId, uid, recurrenceId = '') {
  return db.prepare(
    'SELECT * FROM calendar_events WHERE user_key=? AND calendar_id=? AND uid=? AND recurrence_id=?',
  ).get(userKey, calendarId, uid, recurrenceId) || null;
}

/** Every component stored under one iCalendar UID, in whichever calendar — a
 *  calendar mail names the meeting and not where it was filed. */
export function calendarEventsByUid(userKey, uid) {
  return db.prepare('SELECT * FROM calendar_events WHERE user_key=? AND uid=? ORDER BY recurrence_id').all(userKey, uid);
}

/** Every exception belonging to a series, so an expansion can replace the
 *  occurrences they override. */
export function calendarExceptions(userKey, calendarId, uid) {
  return db.prepare(
    "SELECT * FROM calendar_events WHERE user_key=? AND calendar_id=? AND uid=? AND recurrence_id<>''",
  ).all(userKey, calendarId, uid);
}

/* ---------------- calendar reminders ---------------- */
//
// Two small ledgers, both derived data and both rebuildable — which is why they
// are here and not in DATA_DIR. Losing them costs at most one duplicate
// reminder and one forgotten snooze, and the first tick after a restart primes
// the ledger rather than replaying a night's worth (see
// server/calendarReminders.js#tick).
//
// Keyed on the OCCURRENCE, not the event: a weekly meeting reminds you every
// week, and a key that stopped at the uid would fire once and then never again.
db.exec(`
CREATE TABLE IF NOT EXISTS calendar_reminders_fired (
  user_key TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  occurrence_start INTEGER NOT NULL,
  -- Several reminders on one occurrence are independent: "1 day before" firing
  -- must not suppress "10 minutes before".
  minutes_before INTEGER NOT NULL,
  fired_at INTEGER NOT NULL,
  PRIMARY KEY (user_key, calendar_id, uid, occurrence_start, minutes_before)
);
CREATE INDEX IF NOT EXISTS idx_reminders_fired_at ON calendar_reminders_fired (fired_at);

CREATE TABLE IF NOT EXISTS calendar_snoozes (
  user_key TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  occurrence_start INTEGER NOT NULL,
  fire_at INTEGER NOT NULL,
  PRIMARY KEY (user_key, calendar_id, uid, occurrence_start)
);
CREATE INDEX IF NOT EXISTS idx_snoozes_fire_at ON calendar_snoozes (fire_at);
`);

const markFiredStmt = db.prepare(`
  INSERT INTO calendar_reminders_fired (user_key, calendar_id, uid, occurrence_start, minutes_before, fired_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT DO NOTHING
`);

/**
 * Records a reminder as sent, and says whether it had already been.
 *
 * The check and the write are one statement on purpose: two ticks overlapping
 * (a slow send, a manual sync running alongside the timer) would otherwise both
 * read "not fired" and both send. `changes` is 1 only for the insert that won.
 */
export function claimReminder(userKey, calendarId, uid, occurrenceStart, minutesBefore, now = Date.now()) {
  return markFiredStmt.run(userKey, calendarId, uid, occurrenceStart, minutesBefore, now).changes === 1;
}

/** Marks reminders as already sent WITHOUT sending them — how the first tick
 *  after a restart avoids replaying everything that came due while the process
 *  was down. */
export const primeReminders = db.transaction((rows, now) => {
  for (const r of rows) markFiredStmt.run(r.userKey, r.calendarId, r.uid, r.occurrenceStart, r.minutesBefore, now);
  return rows.length;
});

/** Old rows are of no further use: an occurrence in the past cannot come round
 *  again, and the ledger would otherwise grow forever. */
export function pruneReminders(olderThanMs) {
  return db.prepare('DELETE FROM calendar_reminders_fired WHERE fired_at < ?').run(olderThanMs).changes;
}

export function snoozeReminder(userKey, calendarId, uid, occurrenceStart, fireAt) {
  db.prepare(`
    INSERT INTO calendar_snoozes (user_key, calendar_id, uid, occurrence_start, fire_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_key, calendar_id, uid, occurrence_start) DO UPDATE SET fire_at=excluded.fire_at
  `).run(userKey, calendarId, uid, occurrenceStart, fireAt);
  return true;
}

/** Snoozes that have come due, and are therefore this tick's to send. */
export function dueSnoozes(userKey, now = Date.now()) {
  return db.prepare(
    'SELECT * FROM calendar_snoozes WHERE user_key=? AND fire_at <= ? ORDER BY fire_at',
  ).all(userKey, now);
}

export function clearSnooze(userKey, calendarId, uid, occurrenceStart) {
  return db.prepare(
    'DELETE FROM calendar_snoozes WHERE user_key=? AND calendar_id=? AND uid=? AND occurrence_start=?',
  ).run(userKey, calendarId, uid, occurrenceStart).changes;
}

/** A snooze for an occurrence that has since been deleted, or one left over
 *  from an event long past, is swept with everything else. */
export function pruneSnoozes(olderThanMs) {
  return db.prepare('DELETE FROM calendar_snoozes WHERE occurrence_start < ?').run(olderThanMs).changes;
}
