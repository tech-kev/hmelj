// Hmelj — das Suchverzeichnis: alle Mails eines Kontos als Listenzeilen (cache.js,
// Tabelle mail_index), damit eine Suche nach Betreff, Absender und Empfänger ohne
// den Mailserver auskommt.
//
// Der Abgleich (sync.js) kennt nur die neuesten Mails je Ordner und Archiv,
// Papierkorb und Spam gar nicht. Eine Suche „in allen Ordnern“ fragte deshalb
// jeden Ordner einzeln beim Anbieter ab, was Minuten dauern konnte. Hier wird
// jeder Ordner einmal ganz gelesen und danach nur noch verglichen:
//
//   - Neue Mails und geänderte Markierungen der abgeglichenen Ordner kommen über
//     die Trigger auf `messages` sofort herein, eigene Löschungen über
//     cache.js#removeMessages.
//   - Hat sich die Zahl der Mails geändert, die der Server je Ordner meldet, wird
//     die Liste seiner uids mit der hiesigen verglichen, sonst alle RECHECK_MS.
//   - Markierungen der übrigen Mails werden nachgelesen, wenn sich die Zahl der
//     ungelesenen geändert hat, sonst alle FLAGS_MS.
//
// Auch die gewöhnlichen Listen kommen von hier, damit man bis zur ältesten Mail
// scrollen kann (index.js, `whole`).
//
// Alles läuft als `purpose: 'sync'`, je Paket mit einer eigenen Sperre auf der
// Verbindung: Wer gerade eine Mail öffnet, kommt dazwischen (imapClient.js).
import * as cache from './cache.js';
import * as imap from './mailClient.js';
import { config } from './config.js';
import * as events from './events.js';
import { log } from './log.js';
import { currentUser, runAsAccount, runWithAccount, userKey } from './session.js';
import { isSyncScope } from './scope.js';
import { queryNeedsBodySearch } from './searchQuery.js';

const xlog = log.scope('mail-index');

const BATCH = 200;
const FLAG_BATCH = 2000;
const RECHECK_MS = 30 * 60e3;
const FLAGS_MS = 60 * 60e3;
const FLAGS_MIN_MS = 10 * 60e3; // so oft höchstens, auch wenn sich die Zahl laufend ändert
const SOON_MS = 1500;

/** Ordner, die nur eine andere Sicht auf Mails sind, die woanders liegen. */
const VIRTUAL = new Set(['\\Flagged', '\\Important']);

/**
 * Welche Ordner ins Verzeichnis gehören: alle echten. Bei Gmail statt der Labels
 * „Alle Nachrichten“ (dort liegt jede Mail genau einmal) und was der Abgleich
 * ohnehin liest.
 */
export function indexScope(account, folders) {
  const allMail = folders.some((f) => f.specialUse === '\\All');
  return folders.filter((f) => !VIRTUAL.has(f.specialUse) && (!allMail || f.specialUse || isSyncScope(f, account)));
}

// Das Nützlichste zuerst, die großen und selten gesuchten Ordner zuletzt.
const rank = (f) => (f.path.toUpperCase() === 'INBOX' ? 0 : f.specialUse === '\\Junk' ? 3 : f.specialUse === '\\Trash' ? 4 : f.specialUse === '\\Archive' || f.specialUse === '\\All' ? 1 : 2);

const running = new Map(); // accountId -> Set der Ordner, die danach noch einmal dran sind
// Ordner, die sich mehrfach nicht lesen ließen. Sie zählen als erledigt, sonst hielte
// ein einziger die Suche über alle Mails für immer auf.
const failures = new Map(); // Schlüssel -> Fehlversuche in Folge
const GIVE_UP_AFTER = 2;
const failKey = (uKey, accountId, folder) => `${uKey}\0${accountId}\0${folder}`;
const last = new Map(); // accountId -> { user, account } des letzten Abgleichs
const byHand = new Map(); // accountId -> Konto, solange es nur von Hand abgeglichen wurde

/** Ist jeder Ordner dieses Kontos vollständig verzeichnet? */
export function accountReady(uKey, account) {
  const p = progress(uKey, account);
  return p.of > 0 && p.done === p.of;
}

/** Die Ordner, deren Verzeichnis noch entsteht, die vollsten zuerst. */
export function waiting(uKey, account) {
  return indexScope(account, cache.getFolders(uKey, account.id))
    .filter((f) => !cache.indexReady(uKey, account.id, f.path) && (failures.get(failKey(uKey, account.id, f.path)) || 0) < GIVE_UP_AFTER)
    .sort((a, b) => (b.total || 0) - (a.total || 0)).map((f) => f.path);
}

/** { done, of }: wie viele Ordner schon vollständig sind. */
export function progress(uKey, account) {
  const scope = indexScope(account, cache.getFolders(uKey, account.id));
  return { done: scope.filter((f) => cache.indexReady(uKey, account.id, f.path) || (failures.get(failKey(uKey, account.id, f.path)) || 0) >= GIVE_UP_AFTER).length, of: scope.length };
}

/** Kann das Verzeichnis diese Suche in diesem Ordner beantworten? Nach dem Text
 *  einer Mail (body:) kann es das nie. */
export function answers(uKey, accountId, folder, q) {
  return config.cacheEnabled && !!q && !queryNeedsBodySearch(q) && cache.indexReady(uKey, accountId, folder);
}

/** Dasselbe für die Ansicht über alle Konten; `groups` ist [[ownerKey, Konten]]. */
export function answersAll(groups, q) {
  return config.cacheEnabled && !!q && !queryNeedsBodySearch(q)
    && [...groups].every(([uKey, list]) => list.every((a) => accountReady(uKey, a)));
}

/** Dürfen die gewöhnlichen Listen dieser Konten von hier kommen? */
export function listsAll(groups) {
  return config.cacheEnabled && [...groups].every(([uKey, list]) => list.every((a) => cache.indexCoversCache(uKey, a.id)));
}

/** Gibt zurück, ob in einem schon vollständigen Ordner etwas dazukam oder wegfiel. */
async function indexFolder(uKey, account, f, { force = false } = {}) {
  const { id } = account;
  const now = Date.now();
  const state = cache.indexState(uKey, id, f.path);
  const listDue = force || !state?.complete || f.total !== state.total || now - (state.checked_at || 0) > RECHECK_MS;
  const flagsAge = now - (state?.flags_at || 0);
  const flagsDue = !!state?.complete && (flagsAge > FLAGS_MS || (f.unseen !== state.unseen && flagsAge > FLAGS_MIN_MS));
  if (!listDue && !flagsDue) return false;
  let moved = false;

  if (listDue) {
    cache.indexBegin(uKey, id, f.path);
    // Vor der Liste gelesen: Was in der Zwischenzeit dazukommt, fehlt in ihr und
    // sähe sonst aus wie gelöscht.
    const held = cache.indexUids(uKey, id, f.path);
    const ids = await imap.listAllIds(f.path);
    const here = new Set(ids.map(cache.uidKey));
    const gone = [...held].filter((u) => !here.has(u));
    if (gone.length) cache.indexRemove(uKey, id, f.path, gone);
    const missing = ids.filter((u) => !held.has(cache.uidKey(u)));
    for (let i = 0; i < missing.length; i += BATCH) {
      const at = Date.now();
      const rows = await imap.getEnvelopes(f.path, missing.slice(i, i + BATCH), { whole: true });
      if (!cache.indexAdd(uKey, id, f.path, f.specialUse, rows, at)) return false; // Konto oder Ordner ist weg
    }
    cache.indexSetState(uKey, id, f.path, { complete: 1, checked_at: Date.now(), total: f.total, ...(state?.complete ? {} : { flags_at: Date.now(), unseen: f.unseen }) });
    moved = !!state?.complete && !!(missing.length || gone.length);
    if (missing.length || gone.length) xlog.debug(`${account.label}/${f.path}: +${missing.length} −${gone.length} (${Date.now() - now}ms)`);
    if (!state?.complete) xlog.info(`${account.label}/${f.path}: ${ids.length} message(s) in the search index (${Math.round((Date.now() - now) / 1000)}s)`);
  }

  if (flagsDue) {
    const uids = [...cache.indexUids(uKey, id, f.path)].map(cache.uidOut);
    // Exchange und Microsoft beantworten das nur Mail für Mail; dort bleibt es beim Stand des Abgleichs.
    const cheap = (account.type || 'imap') === 'imap';
    for (let i = 0; cheap && i < uids.length; i += FLAG_BATCH) {
      cache.indexFlags(uKey, id, f.path, await imap.refreshFlags(f.path, uids.slice(i, i + FLAG_BATCH)));
    }
    cache.indexSetState(uKey, id, f.path, { flags_at: Date.now(), unseen: f.unseen });
  }
  return moved;
}

/** Vergleicht das Verzeichnis eines Kontos mit dem Server; `only` sind Ordner, die
 *  sicher geprüft werden sollen. Läuft je Konto höchstens einmal zugleich. */
async function run(uKey, account, enter, only = null) {
  const again = running.get(account.id);
  if (again) { for (const p of only || []) again.add(p); return; }
  running.set(account.id, new Set());
  let moved = false;
  try {
    await enter(async () => {
      const scope = indexScope(account, cache.getFolders(uKey, account.id)).sort((a, b) => rank(a) - rank(b));
      for (const f of scope) {
        if (only && !only.includes(f.path)) continue;
        try {
          if (await indexFolder(uKey, account, f, { force: !!only })) moved = true;
          failures.delete(failKey(uKey, account.id, f.path));
        } catch (e) {
          // Ein Ordner, der sich nicht lesen lässt, hält die übrigen nicht auf. Die
          // Suche fragt für ihn weiter den Server.
          const key = failKey(uKey, account.id, f.path);
          failures.set(key, (failures.get(key) || 0) + 1);
          xlog.warn(`${account.label}/${f.path}: could not be indexed:`, e.message);
        }
      }
    });
  } catch (e) {
    xlog.warn(`${account.label}: indexing stopped:`, e.message);
  } finally {
    const rest = [...running.get(account.id)];
    running.delete(account.id);
    // Eine offene Liste zeigt sonst weiter, was es nicht mehr gibt: Der Abgleich hat
    // sich schon gemeldet, bevor hier verglichen wurde.
    if (moved) events.broadcastForAccount(uKey, account.id);
    if (rest.length) soon(account.id, rest);
  }
}

const asSync = (user, account) => (fn) => runAsAccount(user, account.id, fn, { purpose: 'sync' });

/** Im Namen dessen, der gerade anfragt. */
const asCaller = (account) => (fn) => runWithAccount(account.id, fn, { purpose: 'sync' });

/** Nach jedem Abgleich eines Kontos (sync.js). Wartet nicht. */
export function kick(user, account) {
  if (!config.cacheEnabled) return;
  last.set(account.id, { user, account });
  run(userKey(user.username), account, asSync(user, account));
}

/** Dasselbe nach einem Abgleich, den jemand von Hand angestoßen hat: Der läuft schon
 *  im Namen des Kontos, und der planmäßige kann noch Minuten hin sein. */
export function kickHere(account) {
  if (!config.cacheEnabled) return;
  byHand.set(account.id, account);
  run(currentUser().userKey, account, asCaller(account));
}

/** Diese Ordner sind neu, oder es ist gerade etwas hinein verschoben worden: gleich nachsehen, statt
 *  erst nach dem nächsten Abgleich. */
export function soon(accountId, folders) {
  const known = last.get(accountId);
  const paths = [folders].flat().filter(Boolean);
  // Der erste planmäßige Abgleich steht noch aus (nach einem Neustart, oder weil einer
  // von Hand dazwischenkam): dann im Namen dessen, der verschoben hat.
  const account = known?.account || byHand.get(accountId);
  if (!account || !paths.length) return;
  setTimeout(() => (known ? run(userKey(known.user.username), account, asSync(known.user, account), paths)
    : run(currentUser().userKey, account, asCaller(account), paths)), SOON_MS).unref?.();
}

/** Das Konto wird nicht mehr abgeglichen (gelöscht, abgeschaltet). */
export function stop(accountId) { last.delete(accountId); byHand.delete(accountId); }
