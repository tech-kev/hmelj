// Hmelj — Aktionen aus dem Ausgang der Android-App, jede genau einmal.
//
//   POST /api/actions?account=   { id, kind, mails, … }
//
// Die App reiht ohne Netz ein, was der Benutzer tut, und schickt es später. Bleibt die
// Antwort aus, schickt sie dieselbe Aktion mit derselben Kennung noch einmal. Dann darf
// nichts doppelt geschehen, und die Antwort muss sagen, was aus jeder Mail wurde.
//
// Wie das hält:
//
//   1. Vor jedem Schritt am Mailserver steht in einer Datei (ledger.js), was gleich
//      geschieht: welche Mails, woran sie zu erkennen sind, wohin, wie sie vorher waren.
//   2. Dann der Schritt. Dann das Ergebnis in dieselbe Datei. Dann erst die Antwort.
//   3. Bricht es dazwischen ab (Absturz, Verbindung weg), wird vor allem anderen
//      nachgesehen, was der offene Schritt bewirkt hat (settle): Liegt die Mail noch dort
//      und ist unverändert, ist er nicht geschehen. Ist sie weg, wird sie am Ziel gesucht.
//   4. Ein fertiges Ergebnis wird nur noch vorgelesen.
//
// Offene Aktionen bringt der Server nach einem Neustart selbst zu Ende (start). Eine
// zweite Anfrage mit derselben Kennung wartet auf die erste. Je Konto läuft immer nur
// eine Aktion.
//
// Die Schritte selbst und alles, was Hmelj danach nachträgt, sind die der Weboberfläche
// (index.js, setHooks). Kennungen gehören dem Benutzer, der fragt. Ob er das Konto
// (noch) nutzen darf, prüft jede Anfrage, auch eine, die nur das Ergebnis abholt.
import * as imap from './mailClient.js';
import * as cache from './cache.js';
import * as accounts from './accounts.js';
import { imapBusy } from './loginPause.js';
import * as archiveRules from './archiveRules.js';
import * as mailIndex from './mailIndex.js';
import * as uidValidity from './uidValidity.js';
import * as snooze from './snooze.js';
import * as returned from './returned.js';
import * as events from './events.js';
import { ledger, idFrom, isId } from './ledger.js';
import { accessFor } from './jobs.js';
import { store } from './store.js';
import { config } from './config.js';
import { isLabelOverlapProne } from './scope.js';
import { normalizeId } from './threading.js';
import { currentUser, listUsers, runAsViewer, runWithAccount, userKey } from './session.js';
import { HOME_FALLBACK, dropOrigins, isBox, noteOrigins, originKey, recallOrigin } from './refile.js';
import { log } from './log.js';

const alog = log.scope('actions');

const DAY = 24 * 3600e3;
export const MAX_MAILS = 100;
/** So alt darf eine Aktion sein, die der Server noch nicht kennt. Die Ergebnisse hebt er
 *  länger auf: Was er vergessen hat, kommt so nie noch einmal zur Ausführung. */
const ACCEPT_MS = 30 * DAY;
export const results = ledger('actions', { keepMs: 45 * DAY, cap: 30000 });

const FLAGS = { '\\Seen': 'seen', '\\Flagged': 'flagged' };
const MAIL_KINDS = new Set(['flags', 'move', 'refile', 'delete', 'snooze']);
const SNOOZE_KINDS = new Set(['resnooze', 'wake']);
const RETURNED_KINDS = new Set(['returned-done', 'returned-restore']);

let hooks = {};
/** Von index.js, dem diese Wege gehören: flags, mirrorFlags, move, mirrorMove, remove,
 *  mirrorDelete, boxFolder, snoozeFolder, addReminder, dropReminder, wakeMove. */
export function setHooks(h) { hooks = { ...hooks, ...h }; }

const fail = (status, message, answer) => Object.assign(new Error(message), { status, answer });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = (p, otherwise) => p.catch((e) => { if (!refused(e)) throw e; return otherwise; });

/* ---------- die Anfrage ---------- */

const text = (v, max = 1000) => (typeof v === 'string' && v.length <= max ? v : null);

export function parseMail(m) {
  const folder = text(m?.folder);
  const uid = typeof m?.uid === 'number' && Number.isInteger(m.uid) && m.uid > 0 ? m.uid : text(m?.uid);
  const messageId = m?.messageId == null ? null : text(m.messageId);
  if (!folder || !uid || (m.messageId != null && messageId == null) || (m.uidv != null && !['string', 'number'].includes(typeof m.uidv))) {
    throw fail(400, 'Each message needs folder and uid');
  }
  return { folder, uid: cache.uidOut(uid), uidv: m.uidv == null ? null : String(m.uidv).slice(0, 100), messageId: normalizeId(messageId) || null };
}

const flagList = (v) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some((f) => !Object.hasOwn(FLAGS, f))) throw fail(400, 'Only \\Seen and \\Flagged can be changed');
  return [...new Set(v)].sort();
};

function time(v) {
  // Dieselbe Prüfung wie beim Zurückstellen selbst, bevor sich etwas bewegt.
  return snooze.validTime(typeof v === 'number' ? v : null);
}

/** Alles, was aus der Anfrage übernommen wird. Was hier fehlt, gibt es nicht. */
export function parse(body) {
  const { kind } = body || {};
  const id = typeof body?.id === 'string' ? body.id.toLowerCase() : null;
  if (!isId(id)) throw fail(400, 'id has to be a UUID');
  if (body.at != null && !Number.isFinite(body.at)) throw fail(400, 'at is not a valid time');
  const req = { id, kind, at: body.at ?? null };
  if (kind === 'undo') {
    const of = typeof body.of === 'string' ? body.of.toLowerCase() : null;
    if (!isId(of) || of === id) throw fail(400, 'of has to be the id of another action');
    return { ...req, params: { of }, mails: [] };
  }
  const list = body.mails;
  if (!MAIL_KINDS.has(kind) && !SNOOZE_KINDS.has(kind) && !RETURNED_KINDS.has(kind)) throw fail(400, 'Unknown kind of action');
  if (!Array.isArray(list) || !list.length || list.length > MAX_MAILS) throw fail(400, `mails has to be a list of 1 to ${MAX_MAILS}`);
  const mails = list.map((m) => {
    if (MAIL_KINDS.has(kind)) return parseMail(m);
    const field = SNOOZE_KINDS.has(kind) ? 'snoozeId' : 'returnedId';
    if (!isId(m?.[field])) throw fail(400, `Each entry needs ${field}`);
    return { [field]: m[field] };
  });
  if (new Set(mails.map((m) => m.snoozeId || m.returnedId || `${m.folder}\0${m.uid}`)).size < mails.length) throw fail(400, 'The same message is listed twice');
  const params = {};
  if (kind === 'flags') {
    params.add = flagList(body.add); params.remove = flagList(body.remove);
    if (!params.add.length && !params.remove.length) throw fail(400, 'Nothing to change');
    if (params.add.some((f) => params.remove.includes(f))) throw fail(400, 'A flag cannot be both set and removed');
  } else if (kind === 'move') {
    params.target = text(body.target);
    if (!params.target) throw fail(400, 'No destination folder given');
  } else if (kind === 'refile') {
    if (!isBox(body.box)) throw fail(400, 'Unknown destination');
    params.box = body.box; params.revert = body.revert === true;
  } else if (kind === 'snooze') {
    params.wakeAt = time(body.wakeAt);
    params.addCalendar = body.addCalendar === true;
    params.calendarId = body.calendarId == null ? null : text(body.calendarId);
  } else if (kind === 'resnooze') params.wakeAt = time(body.wakeAt);
  return { ...req, params, mails };
}

/** Woran zu merken ist, dass eine Kennung für etwas anderes verwendet wurde. Ohne die
 *  Adressen: Die kann die App zwischen zwei Versuchen berichtigt haben. */
const printOf = (accountId, r) => idFrom(accountId, r.kind, JSON.stringify(r.params),
  JSON.stringify(r.mails.map((m) => m.snoozeId || m.returnedId || m.messageId || '')));

/* ---------- Annahme ---------- */

const running = new Map(); // Benutzer\0Kennung -> { print, promise }
const lines = new Map(); // Konto -> das Ende der Schlange

/** Eine Aktion je Konto: Zwischen Nachsehen und Ausführen darf keine andere geraten. */
function inLine(accountId, fn) {
  const before = lines.get(accountId) || Promise.resolve();
  const mine = before.catch(() => {}).then(fn);
  lines.set(accountId, mine);
  mine.catch(() => {}).finally(() => { if (lines.get(accountId) === mine) lines.delete(accountId); });
  return mine;
}

/** Merkt sich, dass diese Kennung gerade bearbeitet wird. */
function once(viewer, id, print, fn) {
  const key = `${viewer}\0${id}`;
  const other = running.get(key);
  if (other) {
    if (other.print !== print) throw conflict();
    return other.promise;
  }
  const promise = fn().finally(() => running.delete(key));
  running.set(key, { print, promise });
  return promise;
}
const conflict = () => fail(409, 'This id was already used for a different action', { code: 'action-conflict' });

/** Eine Anfrage der App, im Zusammenhang des Fragenden (requireAuth). */
export async function perform(body) {
  if (!config.cacheEnabled) throw fail(501, 'This server runs without its message cache', { code: 'no-cache' });
  let account;
  try { account = accounts.currentAccount(); } catch (e) {
    throw e.status === 404 ? Object.assign(e, { answer: { code: 'account-gone' } }) : e;
  }
  const req = parse(body);
  const viewer = currentUser().viewerKey;
  const print = printOf(account.id, req);
  return once(viewer, req.id, print, async () => {
    const known = await results.read(viewer, req.id);
    if (known) {
      if (known.cancelled && !known.print) return cancelledAnswer(req);
      if (known.print !== print) throw conflict();
      if (known.state === 'done') return answer(known);
    } else if (req.at != null && req.at < Date.now() - ACCEPT_MS) {
      throw fail(410, 'This action is too old to be carried out', { code: 'action-expired' });
    }
    // Sein Vorgänger kann gerade noch laufen, und zwar in derselben Schlange.
    const of = req.params.of && running.get(`${viewer}\0${req.params.of}`);
    if (of) await of.promise.catch(() => {});
    return inLine(account.id, async () => {
      // Noch einmal lesen: Während sie anstand, kann ihre Rücknahme sie aufgehoben haben,
      // oder zu Ende gebracht und dann zurückgenommen.
      const rec = await results.read(viewer, req.id);
      if (rec?.cancelled && !rec.print) return cancelledAnswer(req);
      if (rec?.state === 'done') return answer(rec);
      return answer(await carryOut(rec || await begin(viewer, account.id, print, req), viewer));
    });
  });
}

async function begin(viewer, accountId, print, req) {
  const rec = {
    id: req.id, print, kind: req.kind, accountId, params: req.params, state: 'open', createdAt: Date.now(), step: null,
    mails: req.mails.map((m) => ({ ...m })),
  };
  if (req.kind !== 'undo') return rec;
  let of = await results.read(viewer, req.params.of);
  if (!of) {
    // Nie angekommen, oder abgewiesen, ohne dass etwas geschah. Damit sie nicht doch noch
    // kommt und dann bleibt, steht jetzt fest, dass sie nicht mehr gilt.
    await results.writeDone(viewer, req.params.of, { id: req.params.of, state: 'done', cancelled: true, mails: [], finishedAt: Date.now() });
    return Object.assign(rec, { cancelled: true });
  }
  if (of.accountId && of.accountId !== accountId) throw fail(400, 'That action belongs to another account');
  if (of.kind === 'undo') throw fail(400, 'An undo cannot be undone');
  // Angefangen und abgebrochen: erst zu Ende bringen, dann ist klar, was zurückzunehmen ist.
  if (of.state !== 'done') of = await carryOut(of, viewer);
  rec.cancelled = !!of.cancelled;
  rec.of = { kind: of.kind, params: of.params };
  rec.mails = of.mails.map((m) => undoOf(of, m));
  return rec;
}

/* ---------- Ablauf ---------- */

/**
 * Bringt eine Aktion zu Ende und gibt sie zurück. Wirft nur, wenn es später noch einmal
 * zu versuchen ist. Was bis dahin geschah, steht dann schon in der Datei.
 */
const carryOut = (rec, viewer) => runWithAccount(rec.accountId, () => toTheEnd(rec, viewer), { heedPause: true });

async function toTheEnd(rec, viewer) {
  const user = currentUser();
  const ctx = {
    viewer, owner: user.userKey, acc: accounts.currentAccount(), rec, touched: false,
    save: () => { ctx.saved = true; return results.writeOpen(viewer, rec.id, rec); },
  };
  let cause = null, dropped = 0, refusals = 0;
  // Jede Runde bringt Mails voran oder scheitert an etwas. Beides ist begrenzt.
  for (let round = 0; round < 12 && refusals < 4; round++) {
    try {
      if (rec.step) await settle(ctx);
      const open = rec.mails.filter((m) => !m.status);
      if (!open.length) break;
      await pass(ctx, open, refusals > 0);
    } catch (e) {
      if (e.final) throw e;
      cause = e;
      if (e.renumbered) { refusals++; continue; }
      if (refused(e)) { refusals++; continue; }
      if (!e.loginRejected && ++dropped < 2) { await sleep(300); continue; }
      if (ctx.touched) events.broadcastForAccount(ctx.owner, ctx.acc.id);
      if (ctx.saved) await ctx.save();
      throw later(e);
    }
  }
  for (const m of rec.mails) if (!m.status) failed(m, 'refused', cause?.message || 'The message could not be changed');
  Object.assign(rec, { state: 'done', step: null, finishedAt: Date.now() });
  await results.writeDone(viewer, rec.id, rec);
  if (ctx.touched) events.broadcastForAccount(ctx.owner, ctx.acc.id);
  return rec;
}

/** Nichts Endgültiges: Mailserver nicht erreichbar, überlastet oder Anmeldung abgelehnt.
 *  Letzteres mit eigenem `code`: Dann hilft erst ein neues Kennwort (loginPause.js). */
export function later(e) {
  const { loginRejected, retryAfter, paused } = e;
  return Object.assign(fail(503, e.message, loginRejected ? { code: 'login-rejected', retryAfter } : { code: 'try-again' }), { later: true, loginRejected, retryAfter, paused, cause: e });
}

const EWS_BUSY = /Busy|Timeout|Transient|Unavailable|Concurrency|Exceeded|MoveInProgress|Failover/, EWS_TOO_BIG = /Size(Limit)?Exceeded/;
/** Der Mailserver hat klar Nein gesagt. Alles andere kann beim nächsten Mal gehen. */
export function refused(e) {
  if (!e || e.renumbered || e.later || e.authFailed || e.authenticationFailed || e.needsReauth) return false;
  const imapNo = e.responseStatus ? e : e.cause?.responseStatus ? e.cause : null;
  if (imapNo) return !imapBusy(imapNo);
  if (e.graphStatus) return e.graphStatus >= 400 && e.graphStatus < 500 && ![401, 408, 423, 429].includes(e.graphStatus);
  if (e.ewsResponseCode) return !EWS_BUSY.test(e.ewsResponseCode) || EWS_TOO_BIG.test(e.ewsResponseCode);
  if (e.jmapType) return !/^(server|rateLimit)/.test(e.jmapType);
  if (/HTTP (408|423|429)\b/.test(e.message || '')) return false;
  if (e.status) return e.status >= 400 && e.status < 500 && e.status !== 401;
  if (/folder not found|No destination folder/i.test(e.message || '')) return true;
  // Ein Programmfehler wird durch Wiederholen nicht besser. fetch() meldet auch eine
  // verlorene Verbindung als TypeError, aber mit Ursache.
  return (e instanceof TypeError || e instanceof ReferenceError) && !e.cause;
}

/** Beim Lesen: Es lag am Mailserver, nicht an der Mail. */
export const passing = (e) => !e?.notFound && !e?.unreadable && !e?.renumbered && !refused(e);

function done(m, now, status = 'done') { m.status = status; if (now) m.now = now; delete m.stage; }
function failed(m, reason, error, now = null) { Object.assign(m, { status: 'failed', reason, error }); if (now) m.now = now; delete m.stage; }

/** Eine Runde über alle Mails ohne Ergebnis. `single`: eine nach der anderen, damit eine,
 *  die der Mailserver ablehnt, nicht die übrigen mitreißt. */
async function pass(ctx, open, single) {
  const { rec } = ctx;
  const kind = rec.of?.kind || rec.kind;
  if (SNOOZE_KINDS.has(kind) || RETURNED_KINDS.has(kind) || (rec.of && kind === 'snooze')) {
    const own = kind === 'wake' && rec.of ? null : ownRecords(ctx, open, kind);
    if (own) return own;
  }
  ctx.recalled = null;
  const at = await locate(ctx, open);
  const groups = new Map();
  for (const m of open) {
    const here = at.get(m);
    if (!here) { done(m, null, 'gone'); continue; }
    const what = await planFor(ctx, m, here);
    if (!what) continue; // hat schon ein Ergebnis
    const key = JSON.stringify([here.folder, here.uidv, what]);
    if (!groups.has(key)) groups.set(key, { folder: here.folder, uidv: here.uidv, what, items: [] });
    groups.get(key).items.push({ m, here });
  }
  for (const g of groups.values()) {
    if (!single) { await carry(ctx, g); continue; }
    for (const item of g.items) {
      try { await carry(ctx, { ...g, items: [item] }); }
      catch (e) {
        if (!refused(e)) throw e;
        if (rec.step) await settle(ctx);
        if (!item.m.status && !item.m.stage) failed(item.m, 'refused', e.message, place(item.here));
      }
    }
  }
}

/* ---------- finden ---------- */

/** Was von diesen Mails gerade in dem Ordner liegt: Map uidKey -> Kopfdaten. Ist er neu
 *  nummeriert oder nicht mehr da, liegt unter diesen Nummern nichts mehr. */
async function present(ctx, folder, uids, uidv) {
  const known = uidValidity.current(ctx.owner, ctx.acc.id, folder);
  if (uidv && known && uidv !== known) return new Map();
  try {
    const rows = await uidValidity.holdTo(ctx.acc.id, folder, uidv, () => imap.getEnvelopes(folder, uids));
    return new Map(rows.map((r) => [cache.uidKey(r.uid), r]));
  } catch (e) {
    if (e.renumbered || refused(e)) return new Map();
    throw e;
  }
}

const isMail = (row, messageId) => !!row && (!messageId || !row.messageId || row.messageId === messageId);

/**
 * Wo jede Mail gerade ist: { folder, uid, uidv, row, moved, sure }. Zuerst dort, wo die
 * App sie vermutet, sonst nach ihrer Message-ID. `moved` heißt: woanders gefunden. `sure`:
 * genau unter der genannten Adresse, also ganz sicher diese und keine Kopie von ihr.
 * Von `ctx` braucht es nur `owner` und `acc` (attachmentRefs.js). Dort genügt irgendeine
 * Kopie (`anyCopy`), denn die Anhänge sind in allen dieselben.
 */
export async function locate(ctx, mails, { anyCopy = false } = {}) {
  const out = new Map(), groups = new Map();
  for (const m of mails) {
    const a = m.now || m;
    if (a.uid == null) continue;
    const key = `${a.folder}\0${a.uidv || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([m, a]);
  }
  for (const list of groups.values()) {
    const { folder, uidv } = list[0][1];
    const rows = await present(ctx, folder, list.map(([, a]) => a.uid), uidv);
    for (const [m, a] of list) {
      const row = rows.get(cache.uidKey(a.uid));
      if (isMail(row, m.messageId)) out.set(m, { folder, uid: row.uid, uidv: numbering(ctx, folder), row, moved: false, sure: true });
    }
  }
  const lost = mails.filter((m) => !out.has(m) && m.messageId);
  if (lost.length) for (const [m, at] of await search(ctx, lost, anyCopy)) out.set(m, at);
  return out;
}

const numbering = (ctx, folder) => uidValidity.current(ctx.owner, ctx.acc.id, folder);
const specialFolder = (ctx, use) => cache.getFolders(ctx.owner, ctx.acc.id).find((f) => f.specialUse === use)?.path || null;
const at = (folder, uid) => `${folder}\0${cache.uidKey(uid)}`;

/**
 * Sucht Mails, die nicht mehr dort liegen, wo die App sie hatte: Map Mail -> Fundstelle.
 * Dieselbe Mail kann es mehrmals geben (kopiert, über einen Verteiler). Eine Kopie ist
 * nicht die gemeinte Mail, und eine alte Aktion darf sie nicht treffen. Deshalb zählt nur,
 * was die einzige Fundstelle ist, wenn man die Kopien weglässt, die es schon vorher gab.
 * Die eigene Kopie in Gesendet und ein Entwurf sind nie gemeint, außer die Aktion galt
 * diesem Ordner.
 */
async function search(ctx, lost, anyCopy) {
  const { acc, owner } = ctx, out = new Map();
  const all = specialFolder(ctx, '\\All');
  const never = new Set([acc.sentFolder, acc.draftsFolder, specialFolder(ctx, '\\Sent'), specialFolder(ctx, '\\Drafts'),
    ...cache.getFolders(owner, acc.id).filter((f) => ['\\Flagged', '\\Important'].includes(f.specialUse)).map((f) => f.path)]);
  const { copies, before } = await knownCopies(ctx, lost);
  // Was noch nicht eingelesen ist, weiß nur der Mailserver. Papierkorb, Archiv und Spam
  // fragt er in jedem Fall: Dorthin kommt am ehesten etwas, das hier noch keiner weiß.
  const unread = anyCopy ? [] : mailIndex.waiting(owner, acc);
  if (unread.length * lost.length > 300) throw later(new Error('This account is still being read'));
  const usual = [HOME_FALLBACK, hooks.boxFolder(acc, 'archive', owner), acc.trashFolder, hooks.boxFolder(acc, 'junk', owner), acc.snoozeFolder, ...unread, all];
  const places = new Map(); // Ordner -> welche Mails dort zu suchen sind
  for (const m of lost) {
    const home = (m.now || m).folder;
    for (const folder of new Set([home, ...copies.get(m.messageId) || [], ...usual])) {
      if (!folder || (never.has(folder) && folder !== home)) continue;
      if (!places.has(folder)) places.set(folder, []);
      places.get(folder).push(m);
    }
  }
  const hits = new Map(lost.map((m) => [m, []]));
  for (const [folder, mails] of places) {
    for (const m of mails) {
      if (anyCopy && hits.get(m).length) continue;
      for (const uid of await quiet(imap.uidsWithMessageId(folder, m.messageId), [])) hits.get(m).push({ folder, uid });
    }
  }
  for (const [m, found] of hits) {
    const home = (m.now || m).folder;
    const left = anyCopy ? found : found.filter((h) => !before(m, h));
    const real = left.filter((h) => h.folder !== all || home === all);
    // „Alle Nachrichten“ zeigt nur noch einmal, was woanders liegt, auch eine Kopie.
    const [hit, second] = real.length ? real : left.length === found.length ? left : [];
    if (!hit || (second && !anyCopy)) continue;
    // Neu nummeriert, während gesucht wurde: Das geht nach oben, und dann noch einmal.
    const [row] = await quiet(imap.getEnvelopes(hit.folder, [hit.uid]), []);
    if (row) out.set(m, { folder: hit.folder, uid: row.uid, uidv: numbering(ctx, hit.folder), row, moved: hit.folder !== home, sure: false });
  }
  return out;
}

const MOVING = 3600; // Sekunden

/**
 * Was die Datenbank über diese Mails weiß. `copies`: Map messageId -> Ordner, in denen sie
 * liegt. `before(m, Fundstelle)`: Lag sie dort schon länger neben der gemeinten? Dann ist
 * es eine andere. Das sagt das Änderungsprotokoll (changeLog.js), das für jedes Konto
 * geführt wird, das eine App abgleicht. Ohne Protokoll sagt es nie Ja.
 *
 * „Länger“ heißt MOVING: Verschiebt ein anderes Programm eine Mail, kann der Abgleich sie
 * erst am Ziel sehen und eine Weile später am alten Platz vermissen.
 */
async function knownCopies(ctx, mails) {
  const own = [ctx.owner, ctx.acc.id], list = (a) => a.map(() => '?').join(',');
  const ids = [...new Set(mails.map((m) => m.messageId))];
  // Neben dem Hauptprozess: Keine der Tabellen hat einen Index nach Message-ID.
  const [indexed, cached] = await cache.pages.snapshot(['mail_index', 'messages'].map((table) => [
    `SELECT folder, uid, message_id AS mid FROM ${table} WHERE user_key=? AND account_id=? AND deleted=0 AND message_id IN (${list(ids)})`, [...own, ...ids]]));
  const copies = new Map();
  for (const r of [...indexed, ...cached]) copies.set(r.mid, (copies.get(r.mid) || new Set()).add(r.folder));

  const homes = mails.map((m) => m.now || m).filter((a) => a.uid != null);
  const uids = [...new Set([...homes, ...indexed].map((r) => cache.uidKey(r.uid)))];
  const [entries, cleared] = await cache.pages.snapshot([
    [`SELECT l.folder, l.uid, MIN(COALESCE(l.at, 0)) AS first, MAX(l.at) AS last FROM change_log l JOIN change_state s ON s.id=l.log
      WHERE s.user_key=? AND s.account_id=? AND l.kind='m' AND l.uid IN (${list(uids)}) GROUP BY l.folder, l.uid`, [...own, ...uids]],
    [`SELECT l.folder, MAX(l.at) AS last FROM change_log l JOIN change_state s ON s.id=l.log
      WHERE s.user_key=? AND s.account_id=? AND l.kind='x' GROUP BY l.folder`, own],
  ]);
  const log = new Map(entries.map((e) => [at(e.folder, e.uid), e]));
  const wiped = new Map(cleared.map((e) => [e.folder, e.last]));
  const known = new Set(indexed.map((r) => at(r.folder, r.uid)));

  /** Seit wann sie nicht mehr an ihrem Platz ist, oder null: nicht bekannt. */
  const leftAt = ({ folder, uid, uidv }) => {
    if (uid == null || (uidv && numbering(ctx, folder) && uidv !== numbering(ctx, folder))) return null;
    if (known.has(at(folder, uid))) return Date.now() / 1000; // hier noch gar nicht bemerkt
    return Math.max(log.get(at(folder, uid))?.last || 0, wiped.get(folder) || 0) || null;
  };
  // Bei Gmail sind mehrere Ordner nur mehrere Labels an derselben Mail.
  const before = isLabelOverlapProne(ctx.acc) ? () => false : (m, hit) => {
    const left = leftAt(m.now || m), key = at(hit.folder, hit.uid);
    if (left === null || !known.has(key)) return false;
    // Ohne Eintrag liegt sie dort länger, als das Protokoll zurückreicht.
    return (log.get(key)?.first || 0) < left - MOVING;
  };
  return { copies, before };
}

/* ---------- was zu tun ist ---------- */

const place = (here) => ({ folder: here.folder, uid: here.uid, uidv: here.uidv });
const stateOf = (row) => ({ seen: !!row.seen, flagged: !!row.flagged, deleted: !!row.deleted });
const holds = (row, { add, remove }) => add.every((f) => flagOn(row, f)) && remove.every((f) => !flagOn(row, f));
const flagOn = (row, f) => (f === '\\Deleted' ? !!row.deleted : !!row[FLAGS[f]]);

/** Der nächste Schritt für eine Mail, oder null, wenn sie ihr Ergebnis schon hat. */
async function planFor(ctx, m, here) {
  const { rec, acc } = ctx;
  if (rec.of) return planUndo(ctx, m, here);
  const { params } = rec;
  if (rec.kind === 'flags') {
    if (holds(here.row, params)) return void done(m, place(here), 'already');
    return { op: 'flags', add: params.add, remove: params.remove };
  }
  // Inzwischen auf einem anderen Gerät gelöscht: Das gilt. Sie käme sonst zurück.
  if (rec.kind !== 'delete' && here.moved && here.folder === acc.trashFolder) return void done(m, place(here), 'gone');
  if (rec.kind === 'move') return moveTo(ctx, m, here, params.target);
  if (rec.kind === 'snooze') {
    const target = ctx.snoozeFolder ||= await hooks.snoozeFolder(acc, ctx.owner);
    if (here.folder === target) {
      const known = snooze.findByMessage(ctx.viewer, acc.id, target, here.uid);
      if (known) m.snoozeId = known.id;
      return void done(m, place(here), 'already');
    }
    return { op: 'move', target };
  }
  if (rec.kind === 'refile') {
    const home = hooks.boxFolder(acc, params.box, ctx.owner);
    if (!home) throw Object.assign(fail(400, `No ${params.box === 'junk' ? 'Junk' : 'Archive'} folder is set for this account`, { code: 'no-folder' }), { final: true });
    if (params.revert) {
      ctx.recalled ||= store.getRefileOrigins(); // eine große Datei: einmal je Runde
      const target = recallOrigin(ctx.recalled, acc.id, here.folder, here.uid) || HOME_FALLBACK;
      return moveTo(ctx, m, here, target);
    }
    if (here.folder === home || (params.box === 'archive' && archiveRules.isArchived(acc, here.folder))) return void done(m, place(here), 'already');
    return params.box === 'junk' ? { op: 'move', target: home } : { op: 'archive', home };
  }
  // Löschen. Was dabei geschieht, bestimmt die Einstellung des Eigentümers (deleteMessages).
  const mode = store.getOwnerSettings().deleteBehavior;
  const inTrash = here.folder === acc.trashFolder;
  const flagsOnly = mode === 'flag' && !['ews', 'graph', 'jmap'].includes(acc.type);
  if (inTrash && here.moved) return void done(m, place(here), 'already');
  if (flagsOnly) return here.row.deleted ? void done(m, place(here), 'already') : { op: 'delete', how: 'flagged', target: null };
  if (!inTrash && acc.trashFolder && (mode === 'trash' || mode === 'flag')) return { op: 'delete', how: 'moved', target: acc.trashFolder };
  // Endgültig nur dort, wo der Benutzer sie gesehen hat, und nur, wenn es sicher diese ist.
  if (here.moved) return void failed(m, 'moved', 'The message is in another folder now', place(here));
  if (!here.sure) return void done(m, null, 'gone');
  return { op: 'delete', how: 'expunged', target: null };
}

function moveTo(ctx, m, here, target) {
  if (here.folder === target) return void done(m, place(here), 'already');
  const folders = cache.getFolders(ctx.owner, ctx.acc.id);
  if (folders.length && !folders.some((f) => f.path === target)) return void failed(m, 'folder-gone', `The folder "${target}" does not exist`, place(here));
  return { op: 'move', target };
}

/* ---------- ausführen ---------- */

const MARK = (row) => uidValidity.messageMark({ messageId: row.messageId, date: row.date, from: row.from, subject: row.subject === '(no subject)' ? '' : row.subject });

/** Ein Schritt für Mails aus demselben Ordner: aufschreiben, tun, Ergebnis eintragen. */
async function carry(ctx, { folder, uidv, what, items }) {
  const { rec } = ctx;
  const uids = items.map(({ here }) => here.uid);
  const step = {
    op: what.op, folder, uidv, target: null,
    // Der Stand vor dem ersten Versuch zählt: Auch ein gescheiterter kann sie schon als
    // gelesen markiert haben.
    items: items.map(({ m, here }) => ({ i: rec.mails.indexOf(m), uid: here.uid, messageId: here.row.messageId || null, mid: here.row.mid, mark: MARK(here.row), before: (m.was ||= stateOf(here.row)), subject: here.row.subject, from: here.row.from })),
  };
  const intend = async (target, some = null) => {
    // Neu ab hier: Was am Ziel danach eintrifft, kann von diesem Schritt sein (nur IMAP).
    const from = target ? await quiet(imap.nextUid(target), null) : null;
    rec.step = { ...step, target, from, targetUidv: target ? numbering(ctx, target) : null, ...(some ? { items: step.items.filter((x) => some.has(cache.uidKey(x.uid))) } : {}) };
    if (rec.kind === 'snooze' && !rec.of) {
      const since = returned.takeFor(ctx.viewer, ctx.acc.id, folder, uids, { peek: true });
      for (const x of rec.step.items) x.returnedSince = since.get(String(x.uid)) || null;
    }
    await ctx.save();
    ctx.touched = true;
  };
  const held = (fn) => uidValidity.holdTo(ctx.acc.id, folder, uidv, fn);

  if (what.op === 'flags') {
    Object.assign(step, { add: what.add, remove: what.remove });
    await intend(null);
    await held(() => hooks.flags(folder, uids, { add: what.add, remove: what.remove }));
    for (const x of rec.step.items) flagged(ctx, rec.mails[x.i], x, rec.step);
  } else if (what.op === 'move') {
    await intend(what.target);
    // Zurückgelegt ist nicht neu eingetroffen: kein Filter soll sie gleich wieder wegräumen.
    const r = await held(() => hooks.move(folder, uids, what.target, { filed: !!rec.of }));
    await arrive(ctx, r?.uidMap, r?.validity);
  } else if (what.op === 'archive') {
    await held(() => archive(ctx, folder, uids, what.home, items, intend));
  } else if (what.op === 'delete') {
    step.how = what.how;
    await intend(what.target);
    const r = await held(() => hooks.remove(folder, uids));
    if (r.action === 'moved') await arrive(ctx, r.uidMap, r.validity);
    else for (const x of rec.step.items) removed(ctx, x, r.action);
  }
  rec.step = null;
}

/** Ins Archiv, je nach Filter in verschiedene Ordner (archiveRules.js). */
async function archive(ctx, folder, uids, home, items, intend) {
  const { rec } = ctx;
  const byUid = new Map(items.map(({ m, here }) => [cache.uidKey(here.uid), { m, here }]));
  // Ein Filter markiert, bevor er verschiebt. Wie sie vorher war, muss dann schon feststehen.
  await ctx.save();
  for (const { m, here } of items) m.restore = difference(m.was, stateOf(here.row));
  const moves = await archiveRules.file(folder, uids, home, async (some, target) => {
    await intend(target, new Set(some.map((u) => cache.uidKey(u))));
    try {
      const r = await hooks.move(folder, some, target, { filed: true });
      await arrive(ctx, r?.uidMap, r?.validity);
      return r;
    } catch (e) {
      // Sagt der Ordner eines Filters Nein, nimmt file() das gewöhnliche Archiv. Nach
      // einer verlorenen Verbindung ist erst zu klären, was geschehen ist.
      if (!refused(e)) e.fatal = true;
      throw e;
    }
  }, {
    onAlready: (list) => { for (const u of list) { const { m, here } = byUid.get(cache.uidKey(u)); done(m, place(here), 'already'); } },
  });
  for (const mv of moves) {
    for (const r of mv.restore || []) for (const u of r.uids) {
      const { m } = byUid.get(cache.uidKey(u));
      m.restore = { add: [...(m.restore?.add || []), ...r.add], remove: [...(m.restore?.remove || []), ...r.remove] };
    }
  }
}

function flagged(ctx, m, x, step) {
  if (!m.stage) m.before = x.before;
  done(m, { folder: step.folder, uid: x.uid, uidv: numbering(ctx, step.folder) });
}

/** Gelöscht, ohne im Papierkorb zu landen. */
function removed(ctx, x, how) {
  const m = ctx.rec.mails[x.i];
  Object.assign(m, { before: x.before, from: ctx.rec.step.folder, how });
  done(m, how === 'flagged' ? { folder: ctx.rec.step.folder, uid: x.uid, uidv: numbering(ctx, ctx.rec.step.folder) } : null);
}

/**
 * Die Mails des offenen Schritts sind verschoben. Trägt ein, wo sie jetzt liegen. Was
 * der Mailserver darüber nicht gesagt hat, wird am Ziel gesucht.
 */
async function arrive(ctx, uidMap, validity) {
  const { rec } = ctx, { step } = rec;
  const missing = step.items.filter((x) => uidMap?.[x.uid] === undefined);
  const found = missing.length ? await landed(ctx, step, missing) : new Map();
  const uidv = validity || numbering(ctx, step.target);
  await settledAll(ctx, step.items.flatMap((x) => {
    const uid = uidMap?.[x.uid] ?? found.get(x);
    // Zu erkennen und trotzdem nirgends: Jemand anderes war schneller.
    if (uid === undefined && (x.messageId || step.from)) { if (!rec.mails[x.i].stage) done(rec.mails[x.i], null, 'gone'); return []; }
    return [[x, { folder: step.target, uid: uid === undefined ? null : cache.uidOut(uid), uidv }]];
  }));
}

/** Welche dieser Mails am Ziel des Schritts angekommen sind: Map Eintrag -> uid.
 *  `onlyNew`: nur, was seit dem Schritt dort eintraf. */
async function landed(ctx, step, items, { onlyNew = false } = {}) {
  const out = new Map();
  const arrived = step.from && (!step.targetUidv || step.targetUidv === numbering(ctx, step.target))
    ? await quiet(imap.arrivedSince(step.target, step.from), null) : null;
  if (arrived) {
    const byMark = new Map();
    for (const [uid, { mark }] of arrived) byMark.set(mark, [...(byMark.get(mark) || []), uid]);
    for (const x of items) { const uid = byMark.get(x.mark)?.shift(); if (uid !== undefined) out.set(x, uid); }
  }
  if (onlyNew) return out;
  // JMAP behält die Kennung, Exchange und Microsoft vergeben eine neue.
  const same = ctx.acc.type === 'jmap' ? await present(ctx, step.target, items.map((x) => x.uid), null) : new Map();
  const taken = new Set(out.values());
  for (const x of items) {
    if (out.has(x)) continue;
    if (same.has(cache.uidKey(x.uid))) { out.set(x, x.uid); continue; }
    if (!x.messageId) continue;
    const hits = (await quiet(imap.uidsWithMessageId(step.target, x.messageId), [])).filter((u) => !taken.has(u));
    // Weiß der Mailserver, was seitdem eintraf, ist alles andere dort eine ältere Kopie.
    // Nur bei Gmail kann es sie selbst sein.
    const uid = hits.filter((u) => !arrived || arrived.has(u)).at(-1) ?? await underLabel(step.target, x, hits);
    if (uid !== undefined) { taken.add(uid); out.set(x, uid); }
  }
  return out;
}

/** Bei Gmail sind Ordner Labels: In „Alle Nachrichten“ und unter einem Label, das sie schon
 *  hatte, liegt eine Mail bereits vor dem Verschieben und behält dort ihre uid. Ob es
 *  wirklich sie ist und keine Kopie, sagt Gmails eigene Kennung. Anderswo sagt die das
 *  nicht: Dort dürfen Kopien dieselbe tragen (RFC 8474). */
async function underLabel(folder, x, uids) {
  if (!x.mid || !uids.length || !await imap.hasLabels()) return undefined;
  return (await quiet(imap.getEnvelopes(folder, uids, { idsOnly: true }), [])).find((r) => r.mid === x.mid)?.uid;
}

/** settled() für [Eintrag, neue Adresse], …. Es schreibt Dateien, deshalb kommt
 *  zwischendurch dran, wer sonst noch etwas vom Server will. */
async function settledAll(ctx, list) {
  try { for (const [x, now] of list) { await settled(ctx, x, now); await breathe(); } } finally { saveOrigins(ctx); }
}
const breathe = () => new Promise((r) => { setImmediate(r); });

/** Eine Mail ist angekommen: was zu dieser Art von Aktion danach gehört. Darf nach einem
 *  Abbruch ein zweites Mal laufen. */
async function settled(ctx, x, now) {
  const { rec } = ctx, { step } = rec, m = rec.mails[x.i];
  if (rec.of) return afterUndoMove(ctx, m, x, now);
  Object.assign(m, { before: x.before, from: step.folder, how: 'moved' });
  if (rec.kind === 'refile') noteOrigin(ctx, step.folder, x.uid, now, rec.params.revert);
  if (rec.kind === 'snooze') await remembered(ctx, m, x, now);
  done(m, now);
}

/** Woher eine Mail in Archiv oder Spam kam (refile.js), wie in der Weboberfläche.
 *  Gesammelt, denn die Liste ist eine einzige Datei mit Tausenden Einträgen. */
function noteOrigin(ctx, folder, uid, now, back) {
  ctx.origins ||= { come: [], gone: [] };
  if (back) ctx.origins.gone.push(originKey(ctx.acc.id, folder, uid));
  else if (now.uid != null) ctx.origins.come.push({ accountId: ctx.acc.id, folder: now.folder, uid: now.uid, from: folder });
}
function saveOrigins(ctx) {
  const { come, gone } = ctx.origins || {};
  if (!come) return;
  ctx.origins = null;
  store.saveRefileOrigins(noteOrigins(dropOrigins(store.getRefileOrigins(), gone), come));
}

/** Das Versprechen, sie zurückzuholen, unter einer Kennung, die aus der Aktion folgt:
 *  So entsteht es auch nach einem Abbruch nur einmal. */
async function remembered(ctx, m, x, now) {
  const { rec, viewer, acc } = ctx, { step } = rec;
  const { wakeAt, addCalendar, calendarId } = rec.params;
  returned.takeFor(viewer, acc.id, step.folder, [x.uid]);
  m.snoozeId = idFrom('snooze', viewer, rec.id, String(x.i));
  if (snooze.find(viewer, m.snoozeId)) { if (addCalendar) rec.calendarError ||= 'interrupted'; return; }
  snooze.remember(viewer, {
    id: m.snoozeId, accountId: acc.id,
    ownerUsername: listUsers().find((u) => userKey(u.username) === ctx.owner)?.username || currentUser().username,
    fromFolder: step.folder, snoozeFolder: now.folder, uid: now.uid, uidv: now.uidv, messageId: x.messageId,
    subject: x.subject || '', fromAddr: x.from?.address || '', fromName: x.from?.name || '', wakeAt, returnedSince: x.returnedSince,
  });
  if (!addCalendar) return;
  try {
    snooze.noteCalendar(viewer, m.snoozeId, await hooks.addReminder(viewer, { subject: x.subject, from: x.from }, wakeAt, {
      accountId: acc.id, calendarId, accountLabel: acc.label, sleepingIn: now.folder, returnsTo: step.folder,
    }));
  } catch (e) {
    // Die Mail ist zurückgestellt, das bleibt. Dass die Erinnerung fehlt, muss man sehen.
    alog.warn('Keine Erinnerung im Kalender für eine zurückgestellte Mail:', e.message);
    rec.calendarError ||= e.message || 'The calendar reminder could not be created';
  }
}

/* ---------- nach einem Abbruch ---------- */

/**
 * Findet heraus, was der offene Schritt bewirkt hat. Danach haben die Mails, an denen er
 * geschehen ist, ihr Ergebnis, die anderen sind wieder offen.
 */
async function settle(ctx) {
  const { rec } = ctx, { step } = rec;
  if (step.op === 'records') { for (const x of step.items) { recordDone(ctx, x); await breathe(); } rec.step = null; return; }
  if (step.op === 'wake') return settleWake(ctx);
  const items = step.items.filter((x) => !rec.mails[x.i].status);
  const uids = items.map((x) => x.uid);
  const here = await present(ctx, step.folder, uids, step.uidv);
  const still = (x) => here.has(cache.uidKey(x.uid));
  if (step.op === 'flags' || step.how === 'flagged') {
    const { add, remove } = step.op === 'flags' ? step : { add: ['\\Deleted'], remove: [] };
    const did = items.filter((x) => still(x) && holds(here.get(cache.uidKey(x.uid)), { add, remove }));
    if (did.length) hooks.mirrorFlags(step.folder, did.map((x) => x.uid), { add, remove });
    for (const x of did) { if (step.op === 'flags') flagged(ctx, rec.mails[x.i], x, step); else removed(ctx, x, 'flagged'); }
  } else if (step.how === 'expunged') {
    const did = items.filter((x) => !still(x));
    if (did.length) await hooks.mirrorDelete(step.folder, did.map((x) => x.uid), { action: 'expunged' });
    for (const x of did) removed(ctx, x, 'expunged');
  } else {
    // Aus Gmails „Alle Nachrichten“ verschwindet beim Verschieben nichts.
    const stays = cache.staysInAllMail(ctx.owner, ctx.acc.id, step.folder, step.target);
    const maybe = items.filter((x) => stays || !still(x));
    const found = maybe.length ? await landed(ctx, step, maybe) : new Map();
    // Ein Mailserver ohne MOVE kopiert erst und löscht dann. Dazwischen liegt sie doppelt.
    const twice = stays ? [] : items.filter(still);
    const copied = twice.length && step.from ? await landed(ctx, step, twice, { onlyNew: true }) : new Map();
    if (copied.size && await imap.finishMove(step.folder, [...copied.keys()].map((x) => x.uid))) {
      for (const [x, uid] of copied) { found.set(x, uid); maybe.push(x); }
    }
    const did = maybe.filter((x) => found.has(x));
    if (did.length) {
      const uidMap = Object.fromEntries(did.map((x) => [x.uid, found.get(x)]));
      const validity = numbering(ctx, step.target);
      ctx.touched = true;
      if (step.op === 'delete') await hooks.mirrorDelete(step.folder, did.map((x) => x.uid), { action: 'moved', destination: step.target, uidMap });
      else await hooks.mirrorMove(step.folder, did.map((x) => x.uid), step.target, { uidMap, validity }, { filed: step.op === 'archive' || !!rec.of });
      // Was ein Filter auf dem Weg markiert hat, nimmt die Rücknahme wieder zurück.
      const there = step.op === 'archive' ? await present(ctx, step.target, did.map((x) => found.get(x)), null) : new Map();
      for (const x of did) {
        const now = there.get(cache.uidKey(found.get(x)));
        if (now) rec.mails[x.i].restore = difference(x.before, now);
      }
      await settledAll(ctx, did.map((x) => [x, { folder: step.target, uid: cache.uidOut(found.get(x)), uidv: validity }]));
    }
    // Weg, aber nicht am Ziel: Sie bleibt offen und wird gesucht. Ein zweites Mal
    // verschoben wird sie nur, wenn sie noch irgendwo liegt.
  }
  rec.step = null;
}

/** Was zu setzen und zu entfernen ist, damit es wieder ist wie vorher. */
function difference(before, now) {
  const add = [], remove = [];
  for (const [f, k] of Object.entries(FLAGS)) if (!!before[k] !== !!now[k]) (before[k] ? add : remove).push(f);
  return { add, remove };
}

/* ---------- Zurückgestelltes und „Wieder da“ ----------
 * Diese Aktionen gelten Einträgen des Benutzers, die in Dateien liegen. Nur das
 * Zurückholen bewegt eine Mail. */

function ownRecords(ctx, open, kind) {
  if (kind === 'snooze' || kind === 'wake') return wakeAll(ctx, open);
  return changeRecords(ctx, open, kind);
}

async function changeRecords(ctx, open, kind) {
  const { rec, viewer, acc } = ctx;
  const undo = !!rec.of;
  const items = [];
  const known = kind === 'resnooze' ? null : returned.states(viewer, open.map((m) => m.returnedId));
  for (const m of open) {
    if (kind === 'resnooze') {
      const cur = snooze.find(viewer, m.snoozeId);
      const to = undo ? m.back : rec.params.wakeAt;
      if (!cur || cur.accountId !== acc.id) { done(m, null, 'gone'); continue; }
      if (cur.wakeAt === to) { done(m, null, 'already'); continue; }
      items.push({ i: rec.mails.indexOf(m), before: cur.wakeAt, to });
    } else {
      const cur = known.get(m.returnedId);
      const to = (kind === 'returned-done') !== undo;
      if (!cur || cur.accountId !== acc.id) { done(m, null, 'gone'); continue; }
      if (cur.done === to) { done(m, null, 'already'); continue; }
      items.push({ i: rec.mails.indexOf(m), before: cur.done, to });
    }
  }
  if (!items.length) return;
  rec.step = { op: 'records', kind, items };
  await ctx.save();
  for (const x of items) {
    const m = rec.mails[x.i];
    if (kind === 'resnooze') { if (snooze.find(viewer, m.snoozeId)) snooze.resnooze(viewer, m.snoozeId, x.to); }
    else returned[x.to ? 'settle' : 'restore'](viewer, [m.returnedId]);
    recordDone(ctx, x);
    await breathe();
  }
  ctx.touched = true;
  rec.step = null;
}

/** Nach einem Abbruch offen lassen, was noch nicht so ist. */
function recordDone(ctx, x) {
  const { rec, viewer } = ctx, m = rec.mails[x.i];
  if (m.status) return;
  const cur = rec.step.kind === 'resnooze' ? snooze.find(viewer, m.snoozeId) : returned.states(viewer, [m.returnedId]).get(m.returnedId);
  if (!cur) { done(m, null, 'gone'); return; }
  // Eine Zeit in der Vergangenheit heißt „jetzt“ (snooze.js).
  if (rec.step.kind === 'resnooze' ? cur.wakeAt === x.to || (x.to < Date.now() && cur.wakeAt !== x.before) : cur.done === x.to) { m.before = x.before; done(m); }
}

/** Zurückholen vor der Zeit, und die Rücknahme eines Zurückstellens. */
async function wakeAll(ctx, open) {
  const { rec, viewer, acc } = ctx;
  for (const m of open) {
    const cur = snooze.find(viewer, m.snoozeId);
    // Schon zurück, weil es Zeit war oder über ein anderes Gerät.
    if (!cur || cur.accountId !== acc.id) { done(m, null, cur ? 'gone' : 'already'); continue; }
    rec.step = { op: 'wake', items: [{ i: rec.mails.indexOf(m), snooze: cur }] };
    await ctx.save();
    ctx.touched = true;
    try {
      const r = await hooks.wakeMove(cur);
      await awake(ctx, rec.step.items[0], r.gone ? null : { folder: r.folder, uid: r.uid ?? null, uidv: numbering(ctx, r.folder) }, r);
      rec.step = null;
    } catch (e) {
      if (!e.renumbered && !refused(e)) throw e;
      await settleWake(ctx);
      if (!m.status) failed(m, e.renumbered ? 'moved' : 'refused', e.message);
    }
  }
}

async function awake(ctx, x, now, { messageId = null, starred = null } = {}) {
  const { rec, viewer } = ctx, m = rec.mails[x.i], cur = x.snooze;
  snooze.forget(viewer, cur.id);
  // Wie in der Weboberfläche: Nur die Rücknahme stellt sie wieder nach oben.
  if (rec.of && cur.returnedSince && now) {
    returned.remember(viewer, {
      accountId: cur.accountId, ownerUsername: cur.ownerUsername, folder: now.folder, uid: now.uid,
      messageId: messageId || cur.messageId, starred, since: cur.returnedSince,
    });
  }
  await hooks.dropReminder(viewer, cur);
  m.snooze = cur;
  done(m, now, now ? 'done' : 'gone');
}

async function settleWake(ctx) {
  const { rec } = ctx, [x] = rec.step.items, cur = x.snooze;
  const mid = normalizeId(cur.messageId) || null;
  const asleep = cur.uid != null && isMail((await present(ctx, cur.snoozeFolder, [cur.uid], cur.uidv)).get(cache.uidKey(cur.uid)), mid);
  if (!asleep && mid) {
    const uid = (await quiet(imap.uidsWithMessageId(cur.fromFolder, mid), [])).at(-1);
    if (uid !== undefined) {
      await hooks.mirrorMove(cur.snoozeFolder, cur.uid == null ? [] : [cur.uid], cur.fromFolder, { uidMap: { [cur.uid]: uid } });
      await awake(ctx, x, { folder: cur.fromFolder, uid: cache.uidOut(uid), uidv: numbering(ctx, cur.fromFolder) });
    }
  }
  rec.step = null; // sonst liegt sie noch dort, oder das Zurückholen sagt selbst, dass sie weg ist
}

/* ---------- Rücknahme ---------- */

/** Was von einer Mail der ersten Aktion zurückzunehmen ist. */
function undoOf(of, m) {
  if (m.status !== 'done') return { ...slim(m), status: 'already' };
  if (of.kind === 'snooze') return { snoozeId: m.snoozeId, messageId: m.messageId };
  if (of.kind === 'resnooze') return { snoozeId: m.snoozeId, back: m.before };
  if (RETURNED_KINDS.has(of.kind)) return { returnedId: m.returnedId };
  if (m.how === 'expunged') return { ...slim(m), status: 'failed', reason: 'deleted-for-good', error: 'The message was deleted for good' };
  const base = { ...m.now, messageId: m.messageId };
  if (of.kind === 'wake') return { ...m.now, messageId: normalizeId(m.snooze.messageId) || null, snooze: m.snooze, to: m.snooze.snoozeFolder };
  if (of.kind === 'flags') {
    const { add, remove } = of.params;
    return { ...base, stage: 'flags', back: { add: remove.filter((f) => m.before[FLAGS[f]]), remove: add.filter((f) => !m.before[FLAGS[f]]) } };
  }
  if (m.how === 'flagged') return { ...base, stage: 'flags', back: { add: [], remove: ['\\Deleted'] } };
  // Löschen kann eine ungelesene Mail auf dem Weg als gelesen markieren.
  const back = of.kind === 'delete' ? { add: [], remove: m.before.seen ? [] : ['\\Seen'] } : m.restore || { add: [], remove: [] };
  return { ...base, to: m.from, back };
}
const slim = ({ folder, uid, uidv, messageId, snoozeId, returnedId, now }) => ({ ...(folder ? { folder, uid, uidv, messageId } : {}), ...(now || {}), ...(snoozeId ? { snoozeId } : {}), ...(returnedId ? { returnedId } : {}) });

function planUndo(ctx, m, here) {
  if (!m.stage && here.folder !== m.to) return moveTo(ctx, m, here, m.to);
  // Liegt schon dort (oder wieder): es bleiben die Markierungen.
  if (m.snooze) return void done(m, place(here), 'already');
  if (holds(here.row, m.back)) return void done(m, place(here), m.travelled ? 'done' : 'already');
  return { op: 'flags', add: m.back.add, remove: m.back.remove };
}

async function afterUndoMove(ctx, m, x, now) {
  const { rec, viewer, acc } = ctx, { step } = rec;
  m.travelled = true;
  if (m.snooze) { // das Zurückholen war ein Versehen: wieder schlafen, wie vorher
    if (!snooze.find(viewer, m.snooze.id)) {
      const { calendarId, calendarUid, ...was } = m.snooze;
      snooze.remember(viewer, { ...was, uid: now.uid, uidv: now.uidv, snoozeFolder: now.folder });
      if (calendarId && calendarUid) {
        try {
          snooze.noteCalendar(viewer, was.id, await hooks.addReminder(viewer, { subject: was.subject, from: { name: was.fromName, address: was.fromAddr } }, was.wakeAt, {
            accountId: acc.id, calendarId, accountLabel: acc.label, sleepingIn: now.folder, returnsTo: was.fromFolder,
          }));
        } catch (e) { rec.calendarError ||= e.message || 'The calendar reminder could not be created'; }
      }
    }
    m.snoozeId = m.snooze.id;
    return done(m, now);
  }
  if (rec.of.kind === 'refile') noteOrigin(ctx, step.folder, x.uid, now, !rec.of.params.revert);
  if (!m.back.add.length && !m.back.remove.length) return done(m, now);
  m.now = now;
  m.stage = 'flags';
}

/* ---------- die Antwort ---------- */

function answer(rec) {
  return {
    id: rec.id, kind: rec.kind, ...(rec.cancelled ? { cancelled: true } : {}),
    mails: rec.mails.map((m) => ({
      ...(m.folder ? { folder: m.folder, uid: m.uid } : {}),
      ...(m.snoozeId ? { snoozeId: m.snoozeId } : {}), ...(m.returnedId ? { returnedId: m.returnedId } : {}),
      status: m.status, now: m.now || null,
      ...(m.reason ? { reason: m.reason, error: m.error } : {}),
    })),
    ...(rec.calendarError ? { calendarError: rec.calendarError } : {}),
  };
}

const cancelledAnswer = (req) => ({
  id: req.id, kind: req.kind, cancelled: true,
  mails: req.mails.map(({ folder, uid, snoozeId, returnedId }) => ({ ...(folder ? { folder, uid } : {}), ...(snoozeId ? { snoozeId } : {}), ...(returnedId ? { returnedId } : {}), status: 'cancelled', now: null })),
});

/* ---------- nach einem Neustart ---------- */

const RETRY_EVERY_MS = 10 * 60e3;

/** Bringt zu Ende, was beim Beenden offen war. Geht es gerade nicht, bleibt es offen und
 *  kommt mit dem nächsten Versuch der App an die Reihe, oder spätestens hier. */
export async function start() {
  setInterval(() => { finishOpen().catch((e) => alog.warn('Offene Aktionen:', e.message)); }, RETRY_EVERY_MS).unref();
  await finishOpen();
}

async function finishOpen() {
  for (const user of listUsers()) {
    const viewer = userKey(user.username);
    for (const id of await results.listOpen(viewer)) {
      try { await resume(user, viewer, id); }
      catch (e) { alog.warn(`Offene Aktion ${id.slice(0, 8)} bleibt offen: ${e.message}`); }
    }
  }
}

async function resume(user, viewer, id) {
  if (running.has(`${viewer}\0${id}`)) return null;
  const rec = await results.read(viewer, id);
  if (!rec) return null; // nicht lesbar, das Aufräumen nimmt es mit
  if (rec.state === 'done') return results.writeDone(viewer, id, rec); // beide Dateien da: die offene geht
  const access = accessFor(user.id, rec.accountId);
  if (!access) {
    for (const m of rec.mails) if (!m.status) failed(m, 'account-gone', 'This mail account is no longer available to you');
    return results.writeDone(viewer, id, { ...rec, state: 'done', step: null, finishedAt: Date.now() });
  }
  return once(viewer, id, rec.print, () => runAsViewer(access.user, access.ownerKey, rec.accountId,
    () => inLine(rec.accountId, async () => {
      const now = await results.read(viewer, id); // kann inzwischen fertig sein
      return answer(now?.state === 'done' ? now : await carryOut(now || rec, viewer));
    })));
}
