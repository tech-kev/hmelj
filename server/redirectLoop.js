// Hmelj — keeps a filter's "redirect" from sending mail in circles.
//
// A redirect is a new message with a new Message-ID, so nothing about it tells
// the mailbox it lands in that it has been seen before: a rule redirecting to
// its own mailbox, or two mailboxes redirecting to each other, sent mail round
// and round until somebody switched a rule off.
//
// So every redirect names the mailboxes the message has already been through, as
// short hashes of their addresses (nobody it is forwarded to needs to read them),
// and none of them gets it a second time. The hash is of the address alone: two
// Hmelj servers redirecting to each other recognise it as well.
import crypto from 'crypto';

export const HEADER = 'X-Hmelj-Redirected';
const MAX_IDS = 60; // ~1 KB of header; nobody chains that many mailboxes

/** "Name <a+tag@B.example>" → "a@b.example": what decides which mailbox it is. */
const bare = (address) => String(address || '').replace(/^.*<([^>]*)>.*$/, '$1').trim().toLowerCase().replace(/\+[^@]*(?=@)/, '');
export const idOf = (address) => crypto.createHash('sha256').update(bare(address)).digest('hex').slice(0, 16);

/** The mailboxes a received message has already been redirected by. */
export const seenIn = (headerValue) => String(headerValue || '').toLowerCase().match(/\b[0-9a-f]{16}\b/g) || [];

/**
 * Who a redirect may still go to.
 *
 * value:  the filter's address field, one or several
 * own:    every address of the mailbox the filter runs on
 * header: the HEADER of the message being redirected, if it has one
 * → { to: [addresses], trail: value of HEADER for the new message }
 */
export function plan(value, own, header) {
  const seen = seenIn(header);
  const mine = own.filter(Boolean).map(idOf);
  const trail = [...new Set([...seen, ...mine])].slice(-MAX_IDS);
  // Been here before: whoever it was to reach from here has it.
  if (mine.some((id) => seen.includes(id))) return { to: [], trail: trail.join(' ') };
  const to = String(value || '').split(/[,;]/).map((a) => a.trim()).filter((a) => a && !trail.includes(idOf(a)));
  return { to, trail: trail.join(' ') };
}
