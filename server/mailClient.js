// Hmelj — protocol dispatch. Every other file (sync.js, index.js, filters.js,
// smtpClient.js) imports the mail-layer functions from HERE instead of from
// imapClient.js/ewsClient.js directly, and calls them exactly as before —
// this is the only file that knows there's more than one mail protocol.
// Each function below just picks the right implementation for whichever
// account is bound to the current request/task (session.js's ALS context,
// same as imapClient.js/ewsClient.js themselves already rely on) and forwards
// the call unchanged. Both modules export the identical set of names with
// identical signatures by design — see imapClient.js and ewsClient.js.
import { currentAccount } from './accounts.js';
import * as imapClient from './imapClient.js';
import * as ewsClient from './ewsClient.js';
import * as graphClient from './graphClient.js';
import * as jmapClient from './jmapClient.js';
import { matchesTerms } from './searchQuery.js';

// Anything that isn't a known protocol is an IMAP account — every account
// stored before EWS existed has no `type` field at all.
const CLIENTS = { ews: ewsClient, graph: graphClient, jmap: jmapClient };

function client() {
  return CLIENTS[currentAccount().type] || imapClient;
}

export const listFolders = (...a) => client().listFolders(...a);
export const folderStatus = (...a) => client().folderStatus(...a);
export const createFolder = (...a) => client().createFolder(...a);
export const deleteFolder = (...a) => client().deleteFolder(...a);
export const renameFolder = (...a) => client().renameFolder(...a);
export const emptyFolder = (...a) => client().emptyFolder(...a);
export const findOlderThan = (...a) => client().findOlderThan(...a);
// What must be empty before a folder is deleted with "keep the messages". IMAP and JMAP
// only, like that task itself (folderRename.js#planSubfolderDelete).
export const allMessages = (...a) => client().allMessages(...a);
export const markAllRead = (...a) => client().markAllRead(...a);

// How many rows of one folder a search may read to check what its mail server
// could not be asked. Reached only when the rest of the query matches more than
// this; the answer then says so (`incomplete`) instead of looking whole.
const CHECK_LIMIT = 1000;
const CHECK_PAGE = 250;

/**
 * A page of a folder — and, for a search, the second half of answering it.
 *
 * Each client turns as much of the query as it can into its server's own search
 * and names the rest in searchResidual(query): attachment names on IMAP, read
 * state on Graph, the exact hour of a date nearly everywhere. Those terms are
 * checked here, on the rows that came back, so a search means the same on every
 * account and no client has to page twice for its own gaps. A query with nothing
 * left over (all the ordinary ones) goes straight through, untouched.
 */
export async function listMessages(path, opts = {}) {
  const c = client();
  const rest = opts.query ? c.searchResidual(opts.query) : null;
  if (!rest || !(rest.required.length + rest.excluded.length)) return c.listMessages(path, opts);
  const { page = 1, pageSize = 50 } = opts;
  // One big read on IMAP, where each page is a SEARCH and a date scan of its own.
  const step = c === imapClient ? CHECK_LIMIT : CHECK_PAGE;
  const found = new Map();
  let complete = false;
  for (let p = 1; !complete && (p - 1) * step < CHECK_LIMIT; p++) {
    const r = await c.listMessages(path, { ...opts, page: p, pageSize: step });
    const before = found.size;
    for (const m of r.messages) found.set(m.uid, m);
    // Nothing new although there should be: a server that ignores the offset.
    complete = !r.more && (p * step >= r.total || found.size === before);
  }
  const messages = [...found.values()].filter((m) => matchesTerms(m, rest))
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return {
    total: messages.length, page, pageSize, messages: messages.slice((page - 1) * pageSize, page * pageSize),
    ...(complete ? {} : { incomplete: true }),
  };
}

// Every id of a folder, for a device that keeps a whole account
// (public/js/offlineAll.js); getEnvelopes has the rows. Not listMessages page by
// page, which reads and sorts the folder's dates anew for each page.
export const listAllIds = (...a) => client().listAllIds(...a);
export const listNewMessages = (...a) => client().listNewMessages(...a);
// Only an IMAP or JMAP scan ever finds a List-Unsubscribe header in the first
// place (see the scanMessages of the other two), so only those have this one.
export const fetchListHeaders = async (...a) => client().fetchListHeaders?.(...a) ?? new Map();
export const getEnvelopes = (...a) => client().getEnvelopes(...a);
export const refreshFlags = (...a) => client().refreshFlags(...a);
// Gmail over IMAP only; null: this account has no labels.
export const fetchLabels = async (...a) => client().fetchLabels?.(...a) ?? null;
export const scanMessages = (...a) => client().scanMessages(...a);
export const getMessageSource = (...a) => client().getMessageSource(...a);
export const getMessageHeaders = (...a) => client().getMessageHeaders(...a);
export const getMessage = (...a) => client().getMessage(...a);
export const getAttachment = (...a) => client().getAttachment(...a);
export const setFlags = (...a) => client().setFlags(...a);
export const moveMessages = (...a) => client().moveMessages(...a);
// Answering a meeting invitation (server/icalendar.js reads it; this sends the
// answer). Exchange and Graph each own the whole operation server-side —
// calendar write and organizer notification together. An IMAP account has no
// such server to ask, so its client has no counterpart and the route below
// reports that rather than pretending: see the note in server/index.js.
/** Whether the mail server answers an invitation itself (Exchange, Graph). For
 *  every other account the answer is a mail: itip.js#answerByMail. */
export const canRespondToMeeting = () => !!client().respondToMeeting;
export const respondToMeeting = (...a) => {
  const c = client();
  if (!c.respondToMeeting) throw Object.assign(new Error('This account type cannot answer meeting invitations yet'), { status: 400 });
  return c.respondToMeeting(...a);
};
export const copyMessages = (...a) => client().copyMessages(...a);
export const deleteMessages = (...a) => client().deleteMessages(...a);
export const hardDelete = (...a) => client().hardDelete(...a);
// IMAP only (see there): null where a backend cannot say.
export const describeMessages = async (...a) => client().describeMessages?.(...a) ?? null;
export const nextUid = async (...a) => client().nextUid?.(...a) ?? null;
export const arrivedSince = async (...a) => client().arrivedSince?.(...a) ?? null;
export const canFindByMessageId = () => !!client().uidOfMessageId;
export const finishMove = async (...a) => client().finishMove?.(...a) ?? false;
export const hasLabels = async () => await client().hasLabels?.() ?? false; // Gmail only
export const uidsWithMessageId = (...a) => client().uidsWithMessageId(...a);
export const uidOfMessageId = async (...a) => client().uidOfMessageId?.(...a) ?? null;
export const appendMessage = (...a) => client().appendMessage(...a);
export const imapStatus = (...a) => client().imapStatus(...a);
