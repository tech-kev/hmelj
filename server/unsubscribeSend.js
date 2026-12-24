// Hmelj — actually leaving a newsletter: the one-click POST and the
// unsubscribe mail, for the button in the reading pane (server/index.js) and
// for the bulk run over hundreds of senders (server/bulkJobs.js) alike.
//
// The reading of the headers, and the rules about where a request may go, stay
// in server/unsubscribe.js, which does no I/O. This file does the I/O and
// holds itself to those rules on EVERY hop: a redirect is a second address
// chosen by a stranger, so it is checked exactly like the first one instead of
// being followed by fetch() without anybody looking.
import { store } from './store.js';
import { sendMail } from './smtpClient.js';
import { isSafePostTarget, parseMailto, ONE_CLICK_BODY } from './unsubscribe.js';

const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 4;

const refused = (message, status = 400) => Object.assign(new Error(message), { status });

/** RFC 8058's POST. Resolves with the final status; throws unless the sender
 *  answered 2xx — "unsubscribed" when nothing happened is worse than an error,
 *  because nobody checks twice. */
export async function postOneClick(url, { signal = null, timeoutMs = TIMEOUT_MS } = {}) {
  let target = url, method = 'POST';
  // One budget for the whole chain, so a server cannot stretch it by redirecting.
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isSafePostTarget(target)) throw refused(hop ? 'The sender redirected to an address Hmelj does not open' : 'Unsubscribe address refused');
    let r;
    try {
      r = await fetch(target, {
        method,
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: ONE_CLICK_BODY } : {}),
        redirect: 'manual',
        signal: stop,
      });
    } catch (e) {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      if (timeout.aborted) throw refused('The sender\'s server did not answer in time', 504);
      throw refused(`The sender's server could not be reached (${e.cause?.code || e.message})`, 502);
    }
    // Nothing here reads the body, and an unread one holds its socket.
    r.body?.cancel().catch(() => {});
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      try { target = new URL(r.headers.get('location'), target).href; } catch { throw refused(`The sender's server answered ${r.status}`, 502); }
      // What a browser (and fetch's own `follow`) does: only 307/308 repeat the POST.
      if (r.status !== 307 && r.status !== 308) method = 'GET';
      continue;
    }
    if (!r.ok) throw refused(`The sender's server answered ${r.status}`, 502);
    return { status: r.status };
  }
  throw refused('The sender\'s server redirected too often', 502);
}

/** The unsubscribe mail, from this account's own identity. */
export async function sendUnsubscribeMail(mailto, acc) {
  const parts = parseMailto(mailto);
  if (!parts) throw refused('Unsubscribe address refused');
  const identity = store.getIdentities().find((i) => i.accountId === acc.id) || null;
  await sendMail({ identityId: identity?.id, to: parts.to, subject: parts.subject, text: parts.body });
  return { to: parts.to, from: identity?.email || acc.email || '', subject: parts.subject };
}

/**
 * Carry out what `info` (unsubscribe.js#parseListUnsubscribe) offers. Returns
 * the entry to remember: { method, target, ...what happened }. Method 'open'
 * does nothing here — it is a page for a person to finish.
 */
export async function performUnsubscribe(info, acc, { signal = null } = {}) {
  if (info.method === 'post') {
    const { status } = await postOneClick(info.http, { signal });
    return { method: 'post', target: new URL(info.http).hostname, status, url: info.http };
  }
  if (info.method === 'mail') {
    const sent = await sendUnsubscribeMail(info.mailto, acc);
    return { method: 'mail', target: sent.to, from: sent.from, subject: sent.subject };
  }
  return { method: 'open', target: info.http, url: info.http, source: info.source || 'header' };
}

/** Written down under the SENDER, for the person who asked (viewerKey) — see
 *  store.getUnsubscribes. */
export function rememberUnsubscribe(sender, outcome) {
  const entry = { at: Date.now(), sender, ...outcome };
  if (sender) store.saveUnsubscribes({ ...store.getUnsubscribes(), [sender]: entry });
  return entry;
}
