// Hmelj — what became of a draft: sent, scheduled, or thrown away.
//
// The same draft can be open twice — on the desktop and on the phone, or in two
// tabs. Each window only knows its own copy, so pressing Send in both delivered
// the message twice, to real people. POST /api/send therefore CLAIMS the draft
// here before anything goes out, and the second window is told (409, with what
// happened and when) instead of being obeyed. Sending again on purpose is
// possible: the request then names the fate the person was shown (`resend`), so
// that a third send in between is asked about once more.
//
// ── Which draft is it? ───────────────────────────────────────────────────────
// Not the uid: every autosave appends a new copy under a new uid, and picking
// another sender moves the draft to another mailbox. A draft carries an id of
// its own in the header X-Hmelj-Draft, minted by the composer and written on
// every save (index.js#saveDraft). One written by another client, or by an older
// Hmelj, has none; idOf() then derives it from the Message-ID, which both
// windows read off the same copy. The uid is remembered as well, only to find
// out which draft a DELETE in the Drafts folder threw away.
//
// ── Who is asked? ────────────────────────────────────────────────────────────
// Keyed on the OWNER of the mailbox the draft is in, not on whoever sends: a
// shared mailbox's draft can be open at the owner and at a grantee.
//
// In cache.sqlite, beside the outbox's own "sent once" ledger (filter_sends):
// losing it costs a warning, never a message.
import crypto from 'node:crypto';
import { addColumn, db } from './cache.js';

export const HEADER = 'X-Hmelj-Draft';

db.exec(`
CREATE TABLE IF NOT EXISTS draft_fates (
  owner_key TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  account_id TEXT,
  uid TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  token INTEGER,
  at INTEGER,
  recipients TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_key, draft_id)
);
CREATE INDEX IF NOT EXISTS idx_draft_fates_uid ON draft_fates (owner_key, account_id, uid);
`);
// The queue entry a claim was made for (server/scheduledSend.js). The claim comes first
// and the entry's file takes a while, so the process can end in between. Then this tells
// that nothing is on its way: see claim() and unfinished().
addColumn('draft_fates', 'send_id', 'TEXT');

// Longer than anybody leaves a window open; a scheduled one stays until it is sent.
const TTL_MS = 90 * 24 * 3600e3;
let lastSweep = 0;
let lastToken = 0;

/** An id as the browser or a header gave it, or '' when it is none of ours. */
export const cleanId = (id) => (/^[A-Za-z0-9-]{8,80}$/.test(String(id ?? '').trim()) ? String(id).trim() : '');

/** The stable id of a parsed draft: its own header, else one made from its Message-ID. */
export function idOf({ draftId, messageId } = {}) {
  return cleanId(draftId) || (messageId ? 'mid-' + crypto.createHash('sha256').update(String(messageId)).digest('hex').slice(0, 40) : '');
}

const rowOf = (ownerKey, draftId) => db.prepare('SELECT * FROM draft_fates WHERE owner_key=? AND draft_id=?').get(ownerKey, draftId);

/**
 * What the browser is told. `at` is when it went out, or when it will.
 * 'queued' is the undo-send hold and 'sending' the SMTP conversation: both are
 * "sent" to a person who pressed Send a moment ago.
 */
function view(row) {
  const state = row.state === 'queued' || row.state === 'sending' ? 'sent' : row.state;
  return { state, at: row.at, to: row.recipients || '', token: row.token };
}

/** Remembers which copy in Drafts this draft is right now. */
export function noteSaved(ownerKey, draftId, accountId, uid) {
  if (!cleanId(draftId) || uid == null) return;
  db.prepare(`INSERT INTO draft_fates (owner_key, draft_id, account_id, uid, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (owner_key, draft_id) DO UPDATE SET account_id=excluded.account_id, uid=excluded.uid, updated_at=excluded.updated_at`)
    .run(ownerKey, draftId, accountId || '', String(uid), Date.now());
}

/** Read out of the Drafts folder: it is there, so it is not discarded (any more
 *  — it may have been brought back from the Trash). */
export function noteOpened(ownerKey, draftId, accountId, uid) {
  noteSaved(ownerKey, draftId, accountId, uid);
  db.prepare("UPDATE draft_fates SET state='open', token=NULL, at=NULL WHERE owner_key=? AND draft_id=? AND state='discarded'").run(ownerKey, draftId);
}

/** Deleted from the Drafts folder by a person. Returns the ids concerned. A copy
 *  another window has replaced since is not the draft any more: no match. */
export function noteDiscarded(ownerKey, accountId, uids) {
  const out = [];
  for (const uid of uids || []) {
    for (const row of db.prepare("SELECT draft_id FROM draft_fates WHERE owner_key=? AND account_id=? AND uid=? AND state='open'").all(ownerKey, accountId || '', String(uid))) {
      set(ownerKey, row.draft_id, 'discarded', Date.now(), '');
      out.push(row.draft_id);
    }
  }
  return out;
}

function set(ownerKey, draftId, state, at, recipients, sendId = null) {
  // Never the same twice, even within a millisecond: it says WHICH send is meant.
  const token = lastToken = Math.max(Date.now(), lastToken + 1);
  db.prepare(`INSERT INTO draft_fates (owner_key, draft_id, state, token, at, recipients, send_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner_key, draft_id) DO UPDATE SET state=excluded.state, token=excluded.token, at=excluded.at, recipients=excluded.recipients, send_id=excluded.send_id, updated_at=excluded.updated_at`)
    .run(ownerKey, draftId, state, token, at, recipients, sendId, Date.now());
  return token;
}

/**
 * The right to send this draft. `{ claim }`, or `{ fate }` when it is gone.
 *
 * Reads and writes without an await in between, in the one process there is, so
 * of two windows pressing Send at the same moment exactly one gets it.
 *
 * `state`: 'sending' (now), 'queued' (undo-send) or 'scheduled'. The last two name
 * the queue entry it is for, `sendId`. The caller has made sure that there is no such
 * entry yet, so a claim that is already there for the same one never got that far.
 */
export function claim(ownerKey, draftId, { state = 'sending', at = Date.now(), to = '', resend = null, sendId = null } = {}) {
  const now = Date.now();
  if (now - lastSweep > 3600e3) {
    lastSweep = now;
    db.prepare("DELETE FROM draft_fates WHERE updated_at < ? AND state != 'scheduled'").run(now - TTL_MS);
  }
  const row = rowOf(ownerKey, draftId);
  const own = sendId && row?.send_id === sendId && (row.state === 'queued' || row.state === 'scheduled');
  if (row && row.state !== 'open' && !own && Number(resend) !== row.token) return { fate: view(row) };
  return { claim: { ownerKey, draftId, token: set(ownerKey, draftId, state, at, String(to).slice(0, 300), sendId) } };
}

/** It went out, it was moved to another time, or nobody can tell. Only for the
 *  send that still holds the claim. */
export function settle(c, state, at = Date.now()) {
  if (!c?.token) return;
  db.prepare('UPDATE draft_fates SET state=?, at=?, updated_at=? WHERE owner_key=? AND draft_id=? AND token=?')
    .run(state, at, Date.now(), c.ownerKey, c.draftId, c.token);
}

/** It did not go out after all — refused, or taken back: the next try is an
 *  ordinary send. True when the claim was still this one's to give back. */
export function release(c) {
  if (!c?.token) return false;
  return db.prepare("UPDATE draft_fates SET state='open', token=NULL, at=NULL, recipients=NULL, updated_at=? WHERE owner_key=? AND draft_id=? AND token=?")
    .run(Date.now(), c.ownerKey, c.draftId, c.token).changes > 0;
}

/** At boot: a send that was under way when the process ended. */
export function markInterrupted() {
  db.prepare("UPDATE draft_fates SET state='unsure' WHERE state='sending'").run();
}

/** At boot: the claims whose message was still in the queue, or about to be. */
export const unfinished = () => db.prepare(`SELECT owner_key AS ownerKey, draft_id AS draftId, account_id AS accountId, token, send_id AS sendId
  FROM draft_fates WHERE state IN ('queued', 'scheduled') AND send_id IS NOT NULL`).all();

/** The sentence for whoever reads only an error: the outbox of a device that was offline. */
export function reason(fate) {
  if (fate.state === 'discarded') return 'This draft was discarded on another device';
  if (fate.state === 'scheduled') return 'This draft is already scheduled to be sent';
  if (fate.state === 'unsure') return 'This draft may already have been sent';
  return 'This draft has already been sent';
}
