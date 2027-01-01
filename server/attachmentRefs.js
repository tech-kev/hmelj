// Hmelj — Anhänge, die nur als Verweis kommen: „die dritte Datei jener Mail“.
//
// Beim Weiterleiten hat das Handy den Anhang meist gar nicht. Statt ihn dafür zu laden
// und wieder hochzuschicken, nennt es Mail und Stelle, und der Server hängt ihn an:
//
//   attachments: [{ ref: { account, folder, uid, uidv, messageId, index }, filename?, contentType?, cid? }]
//
// Aufgelöst wird bei der Annahme, nicht erst beim Versand. Fehlt die Quelle, erfährt es
// so noch jemand, der etwas daran ändern kann, und die angenommene Mail ist vollständig,
// auch wenn die Quelle später gelöscht oder die Freigabe entzogen wird. Danach ist es ein
// Anhang wie jeder andere (contentBase64).
//
// Der Verweis kommt vom Gerät. Ob der Benutzer das Konto nutzen darf, wird deshalb für
// jeden geprüft, in seinem Namen und nicht in dem des Kontos, von dem gesendet wird.
import { simpleParser } from 'mailparser';
import * as mail from './mailClient.js';
import * as uidValidity from './uidValidity.js';
import { resolveAccountForSending } from './accounts.js';
import { runAsAccount, runWithAccount, userKey } from './session.js';
import { locate, parseMail, refused } from './appActions.js';

/** Alle Anhänge zusammen, in base64 gezählt: so viel, wie eine Anfrage sonst fassen darf. */
export const MAX_BYTES = 50 * 1024 * 1024;
const MAX_REFS = 100;

const fail = (status, code, message, more) => Object.assign(new Error(message), { status, answer: { code, ...more } });
const isRef = (a) => a?.ref != null;

/** Ersetzt in `payload.attachments` jeden Verweis durch die Datei. Ohne Verweise geschieht nichts. */
export async function embed(payload) {
  const list = payload?.attachments;
  if (!Array.isArray(list) || !list.some(isRef)) return;
  if (list.filter(isRef).length > MAX_REFS) throw fail(400, 'bad-attachment', `At most ${MAX_REFS} attachments can be taken from other messages`);
  let total = list.reduce((n, a) => n + (typeof a?.contentBase64 === 'string' ? a.contentBase64.length : 0), 0);
  const out = [...list];
  for (const { from, wanted } of byMail(list)) {
    const files = await filesOf(from, wanted[0].at);
    for (const { a, at, index } of wanted) {
      const file = files[index];
      if (!file) throw gone(at);
      total += Math.ceil(file.content.length / 3) * 4;
      if (total > MAX_BYTES) throw fail(413, 'attachments-too-big', 'The attachments are too big to be sent together', { limit: MAX_BYTES });
      out[at] = {
        filename: a.filename || file.filename || `attachment-${index}`,
        contentType: a.contentType || file.contentType,
        contentBase64: file.content.toString('base64'),
        ...(a.cid ? { cid: a.cid } : {}),
      };
    }
  }
  payload.attachments = out;
}

const gone = (at) => fail(410, 'attachment-gone', 'An attached file is no longer there: its message was deleted or changed', { attachment: at });

/** Nach Mail gebündelt, damit jede nur einmal geholt und zerlegt wird. */
function byMail(list) {
  const groups = new Map();
  list.forEach((a, at) => {
    if (!isRef(a)) return;
    const { account, index } = a.ref;
    if (typeof account !== 'string' || !Number.isInteger(index) || index < 0) throw fail(400, 'bad-attachment', 'An attachment needs account, folder, uid and index', { attachment: at });
    const from = { account, ...parseMail(a.ref) };
    const key = JSON.stringify(from);
    if (!groups.has(key)) groups.set(key, { from, wanted: [] });
    groups.get(key).wanted.push({ a, at, index });
  });
  return groups.values();
}

async function filesOf(from, at) {
  let found;
  try { found = resolveAccountForSending(from.account); } catch { found = null; }
  if (!found?.acc) throw fail(404, 'account-gone', 'The mail account an attached file comes from is not available', { attachment: at });
  const { acc, ownerUser } = found;
  return runAsAccount(ownerUser, acc.id, () => runWithAccount(acc.id, async () => {
    try {
      const here = (await locate({ acc, owner: userKey(ownerUser.username) }, [from], { anyCopy: true })).get(from);
      if (!here) throw gone(at);
      const { source } = await uidValidity.holdTo(acc.id, here.folder, here.uidv, () => mail.getMessageSource(here.folder, here.uid));
      return (await simpleParser(source)).attachments || [];
    } catch (e) {
      if (e.answer) throw e;
      if (e.notFound || e.renumbered || refused(e)) throw gone(at);
      const message = `An attached file could not be fetched: ${e.message}`;
      if (e.loginRejected) throw fail(503, 'login-rejected', message, { attachment: at, retryAfter: e.retryAfter });
      throw fail(503, 'try-again', message, { attachment: at });
    }
  }, { heedPause: true }));
}
