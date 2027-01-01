// Hmelj — wenn der Mailserver die Anmeldung ablehnt, fragt ihn die App eine Weile nicht.
//
// Die Android-App holt Inhalte und Anhänge von selbst und wiederholt, was nicht ging. Mit
// einem falschen Kennwort wäre das eine falsche Anmeldung nach der anderen, und viele
// Anbieter sperren dann das Konto oder die Adresse dieses Servers. Deshalb merkt sich
// hmelj je Konto die letzte Ablehnung. Solange die Pause läuft, bekommen Anfragen der App
// (`heedPause` im Kontext, session.js) sofort eine Antwort, ohne dass jemand fragt.
//
// Alle anderen fragen weiter wie immer: Wer in der Weboberfläche etwas aufruft, soll nicht
// vor einer Pause stehen. Gelingt dabei eine Anmeldung, ist die Pause für alle vorbei.
// Ebenso, sobald das Konto neu gespeichert wird. Nur im Arbeitsspeicher: Nach einem
// Neustart kostet es einen Versuch.
import { currentUser } from './session.js';

// Verdoppelt sich wie in idle.js, mit derselben Obergrenze, beginnt aber bei einer Minute:
// Ein falsches Kennwort wird nicht in Sekunden richtig.
const BASE_MS = 60e3;
const MAX_MS = 10 * 60e3;

const paused = new Map(); // Konto -> { failures, until, message, trying }
const edits = new Map(); // Konto -> wie oft es neu gespeichert wurde

const BUSY = /\b(UNAVAILABLE|INUSE|LIMIT|SERVERBUG|THROTTLED|CONTACTADMIN)\b/i;
/** Ein Nein eines IMAP-Servers, das er selbst als vorübergehend bezeichnet. */
export const imapBusy = (no) => BUSY.test(`${no.serverResponseCode || ''} ${no.responseText || ''}`)
  || /try again|too many|temporar/i.test(no.responseText || '');

/** Hat der Mailserver (oder der Anbieter der Anmeldung) die Anmeldung wirklich abgelehnt?
 *  Nicht erreichbar, zu viele Verbindungen oder gerade gestört ist etwas anderes. */
export function isRejection(e) {
  if (!e) return false;
  if (e.loginRejected || e.needsReauth) return true;
  if (e.authenticationFailed) return !imapBusy(e); // ImapFlow setzt das bei jedem Nein
  return e.httpStatus === 401 || e.graphStatus === 401;
}

const secondsLeft = (p, now = Date.now()) => Math.max(5, Math.ceil((p.until - now) / 1000));

/** Wirft für eine Anfrage der App, solange die Pause läuft oder gerade jemand nachsieht. */
export function gate(accountId, now = Date.now()) {
  const p = paused.get(accountId);
  if (!p || !currentUser().heedPause || (now >= p.until && !p.trying)) return;
  throw Object.assign(new Error(p.message), { loginRejected: true, paused: true, retryAfter: secondsLeft(p, now) });
}

/** Etwas, wofür sich hmelj an diesem Konto anmeldet. `ok` sagt, ob die Anmeldung gelang,
 *  wenn `fn` nicht wirft. */
export async function attempt(accountId, fn, ok = () => true) {
  gate(accountId);
  const p = paused.get(accountId), edit = edits.get(accountId);
  if (p) p.trying++;
  try {
    const r = await fn();
    if (ok(r)) accepted(accountId);
    return r;
  } catch (e) {
    if (isRejection(e)) {
      // Mit den alten Zugangsdaten, und inzwischen gibt es neue: Das sagt nichts mehr.
      e.loginRejected = edits.get(accountId) === edit;
      if (e.loginRejected) e.retryAfter = rejected(accountId, e.message);
    }
    throw e;
  } finally { if (p) p.trying--; }
}

/** Merkt sich eine Ablehnung und sagt, wie viele Sekunden nun Pause ist. Was während der
 *  Pause von anderer Seite scheitert, verlängert sie nicht. */
export function rejected(accountId, message, now = Date.now()) {
  let p = paused.get(accountId);
  if (!p) paused.set(accountId, p = { failures: 0, until: 0, trying: 0 });
  if (now >= p.until) { p.failures++; p.until = now + Math.min(MAX_MS, BASE_MS * 2 ** (p.failures - 1)); }
  p.message = message;
  return secondsLeft(p, now);
}

export function accepted(accountId) { paused.delete(accountId); }

/** Das Konto wurde gespeichert, neu angemeldet oder entfernt. */
export function forget(accountId) {
  edits.set(accountId, (edits.get(accountId) || 0) + 1);
  paused.delete(accountId);
}
