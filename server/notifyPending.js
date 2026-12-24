// Hmelj — new mail that has been fetched but not announced yet, on disk.
//
// "New" is decided once: a message is new when its uid was not in the cache.
// Between putting it there and sending the notification lie seconds of work
// (downloading the body, running filters), and a restart in those seconds —
// every deploy is one — used to swallow the notification for good. So the
// envelope is written down first and struck out afterwards; whatever is still
// there when the next process starts was interrupted.
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { config } from './config.js';
import { log } from './log.js';

const RUN = crypto.randomUUID();          // tells this process's entries from the last one's
const MAX_AGE_MS = 12 * 3600e3;           // older than that it is not worth announcing
const taken = new Set();                  // accounts already asked for in this process

const fileFor = (uKey) => path.join(config.dataDir, 'users', uKey, 'notify-pending.json');

function load(uKey) {
  try { const l = JSON.parse(fs.readFileSync(fileFor(uKey), 'utf8')); return Array.isArray(l) ? l : []; } catch { return []; }
}
function save(uKey, list) {
  const file = fileFor(uKey);
  try {
    if (!list.length) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (e) { log.scope('push').debug(`notify-pending of ${uKey}: ${e.message}`); }
}

const sameOf = (accountId, folder, uids) => (e) => e.accountId === accountId && e.folder === folder && uids.has(String(e.m.uid));

export function add(uKey, accountId, folder, messages) {
  const rows = messages.filter((m) => !m.seen).slice(0, 50).map((m) => ({
    run: RUN, at: Date.now(), accountId, folder,
    m: { uid: m.uid, from: m.from, subject: m.subject, date: m.date, internalDate: m.internalDate, messageId: m.messageId, seen: false },
  }));
  if (rows.length) save(uKey, [...load(uKey), ...rows]);
}

export function done(uKey, accountId, folder, messages) {
  const list = load(uKey);
  if (!list.length) return;
  const is = sameOf(accountId, folder, new Set(messages.map((m) => String(m.uid))));
  save(uKey, list.filter((e) => !is(e)));
}

/** What an earlier process left behind for this account, by folder. It is this
 *  process's from here on, and stays written down until done() — the next
 *  restart may come just as quickly. */
export function takeInterrupted(uKey, accountId) {
  const key = `${uKey}\u0000${accountId}`;
  if (taken.has(key)) return [];
  taken.add(key);
  const list = load(uKey);
  const mine = list.filter((e) => e.accountId === accountId && e.run !== RUN);
  if (!mine.length) return [];
  const alive = mine.filter((e) => Date.now() - e.at <= MAX_AGE_MS);
  for (const e of alive) e.run = RUN;
  save(uKey, list.filter((e) => !mine.includes(e) || alive.includes(e)));
  const byFolder = new Map();
  for (const e of alive) {
    if (!byFolder.has(e.folder)) byFolder.set(e.folder, []);
    byFolder.get(e.folder).push(e.m);
  }
  return [...byFolder].map(([folder, messages]) => ({ folder, messages }));
}
