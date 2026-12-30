// Hmelj — shared search-query parser: turns the search box's raw text into structured
// required/excluded terms, each optionally scoped to one field. Consumed by both
// server/imapClient.js (IMAP SEARCH) and server/ewsClient.js (EWS Restriction XML) so
// both backends understand the exact same syntax. The parser itself lives in
// public/js/searchSyntax.js, which the browser runs too (the search panel and offline
// search) — one implementation, so the two can't drift apart. The search field's
// tooltip in public/index.html lists the syntax for people (kept in sync manually).
//
// Supported syntax:
//   word              - required: must appear in subject/from/to (NOT body — see below)
//   +word             - required, explicit (same as a bare word — some people just
//                       like typing the + for symmetry with -)
//   -word             - excluded: must NOT appear
//   "exact phrase"    - required, matched as one literal phrase (spaces included,
//                       not split into separate words)
//   -"exact phrase"   - excluded phrase
//   field:word        - scoped to exactly one field instead of "anywhere": from, to,
//                       subject, or body. Composes with +/- and quoting, e.g.
//                       -from:newsletter, subject:"weekly report", -subject:"out of office"
//   filetype:pdf      - messages carrying an attachment with that extension (pdf, docx,
//                       xlsx, …). Matched on the EXTENSION, so filetype:doc does not
//                       also find .docx. Composes with +/- like any other term.
//   has:attachment    - messages with any attachment at all.
//                       Both are answered from the local cache only — see
//                       ATTACHMENT_FIELDS below for why no mail server can answer them.
//   filename:invoice  - messages with an attachment whose name contains the text.
//   larger:5M         - bigger than that; smaller:200K the opposite. Both strict, 1K =
//                       1024 bytes; K, M, G (or KB/MB/GB), a bare number is bytes.
//   after:2026-12-01  - from that day on. BOTH days count: after:2026-12-01
//   before:2026-12-24   before:2026-12-24 is the 1st up to and including the 24th (Gmail
//                       leaves the "before" day out). Days are the asking person's own,
//                       see resolveDates. 2026/12/24 and 24.12.2026 work as well.
//   newer_than:7d     - the last 7 days, counted back from this moment; older_than:1y the
//                       opposite. d, w, m, y.
//   is:unread is:read - read state.
//   is:starred        - flag predicate, not text: starred/flagged mail only, searched
//                       LIVE across every folder rather than from the cache. Handled by
//                       extractStarredTerm below, not by parseSearchQuery. Its negation
//                       -is:starred is an ordinary term.
//   in:sent           - which folders to look in, instead of the one on screen: inbox,
//                       sent, drafts, archive, spam, trash, all (everything but spam and
//                       trash), anywhere, or a folder's name or path; in:"Archiv" in quotes
//                       is always a folder's own name. Several are alternatives, -in:x
//                       leaves one out. Split off by splitFolderTerms and resolved by
//                       server/index.js#searchFolders — it is not a property of a message.
//
// Bare/unscoped terms are implicitly ANDed together (Gmail-style): "hello world" now
// means "contains hello AND contains world" (anywhere in subject/from/to), not the
// single literal substring "hello world" the previous implementation treated the whole
// query as — wrap it in quotes ("hello world") to get that literal-phrase behavior back.
//
// Unscoped terms deliberately do NOT search message bodies — only field:'body' does
// (body:word / -body:word). Bodies are never cached (see cache.js), so a body: term is
// the one thing that always forces a slow live IMAP/EWS round-trip; everything else can
// be answered from the local cache. queryNeedsBodySearch() below is how a caller checks
// whether a given query needs that live path at all.
//
// An unrecognized "word:" prefix (anything not listed above — e.g. a URL like
// http://example.com, or a literal time like 10:30 — and equally a listed one with a
// value that means nothing, like larger:foo or is:broken) is NOT treated as a field
// scope at all; it's kept as plain text exactly as typed, so it still matches literally
// rather than silently losing everything before its colon.

import '../public/js/searchSyntax.js';

export const {
  parse: parseSearchQuery, splitFolderTerms, resolveDates, resolveFolders, withSubfolders, parseSize, dateWindow, fold,
  rewrite: rewriteQuery,
  matches: matchesTerms,
} = globalThis.SearchSyntax;

/**
 * `filetype:pdf`, `filename:x` and `has:attachment` — the terms an IMAP server
 * can not be asked.
 *
 * IMAP SEARCH has no key for an attachment's filename. `HEADER` reaches only a
 * message's top-level headers, and a part's filename is not one of those; `TEXT`
 * would match the word "pdf" anywhere in any body. The cache can answer it
 * because the filenames arrive free with the BODYSTRUCTURE that is already
 * fetched to decide whether a message has an attachment at all (see
 * imapClient.js#attachmentNames) — and for the same reason a live search can
 * check the messages the REST of the query found (see splitBySupport).
 *
 * They are ordinary parsed terms rather than something split off the front like
 * is:starred, because unlike that one they compose normally: +/-, several at
 * once, and alongside any other term. `-filetype:pdf` means "nothing with a PDF
 * on it", which is a reasonable thing to ask for.
 */
export const ATTACHMENT_FIELDS = new Set(['filetype', 'filename', 'has']);

/** True if nothing but attachment terms (and exclusions) is asked. A live sweep of
 *  every folder has nothing to narrow such a query down with — it would have to read
 *  whole mailboxes — so server/index.js keeps it on the cache. */
export function onlyAttachmentTerms(raw) {
  const { required, excluded } = parseSearchQuery(raw);
  return required.every((t) => ATTACHMENT_FIELDS.has(t.field))
    && [...required, ...excluded].some((t) => ATTACHMENT_FIELDS.has(t.field));
}

/** True if any term uses one of these fields. */
export function queryUsesFields(raw, fields) {
  const { required, excluded } = parseSearchQuery(raw);
  return [...required, ...excluded].some((t) => fields.includes(t.field));
}

/**
 * Splits a query by what one mail server can be asked, for the protocol clients.
 *
 * `support(term)` answers 'exact' (the server's own condition means the same),
 * 'narrow' (it can only over-match: IMAP's dates are whole days in the server's
 * zone) or falsy (it can't be asked at all).
 *
 *   native   — what to send. Leaving a term out only ever finds MORE, since all
 *              terms are ANDed; the negation of an over-match would find LESS, so
 *              an excluded term is sent only when it is exact.
 *   residual — what still has to be checked on the rows that come back, which
 *              mailClient.js#listMessages does for every backend.
 */
export function splitBySupport(raw, support) {
  const { required, excluded } = parseSearchQuery(raw);
  const native = { required: [], excluded: [] };
  const residual = { required: [], excluded: [] };
  for (const t of required) {
    const s = support(t);
    if (s) native.required.push(t);
    if (s !== 'exact') residual.required.push(t);
  }
  for (const t of excluded) (support(t) === 'exact' ? native : residual).excluded.push(t);
  return { native, residual };
}

// `is:starred` (alias `is:flagged`) — not a text term at all but a flag predicate, and
// the one search term answered LIVE from every mailbox rather than from the local
// cache (server/index.js#starredLive). The cache only ever holds each folder's newest
// syncBackfillLimit messages, so the ★ toolbar filter that reads it cannot see a star
// put on a two-year-old thread; this term exists precisely to find those.
//
// It's split off the raw query BEFORE parseSearchQuery ever sees it, so every existing
// consumer — the IMAP/EWS/Graph criteria builders and cache.js's SQL builder — goes on
// receiving only the text part and needs to know nothing about it. Whatever else was
// typed alongside still applies normally, so `is:starred invoice` means "starred AND
// mentions invoice".
//
// Only the unnegated form is recognized: the character before `is:` has to be
// whitespace or start-of-string, so `-is:starred` never matches here and falls through
// to parseSearchQuery, which knows it as an ordinary term: "not starred" needs no sweep.
const STARRED_TERM_RE = /(^|\s)is:(starred|flagged)(?=\s|$)/gi;

/**
 * Splits any `is:starred` term off a raw query.
 * @returns {{starred: boolean, rest: string}} `rest` is the query with those terms
 *   removed (and whitespace tidied), ready to hand to parseSearchQuery as usual.
 */
export function extractStarredTerm(raw) {
  const s = String(raw || '');
  if (!s) return { starred: false, rest: '' };
  let starred = false;
  // The leading (^|\s) is part of the match, so it has to be put back — otherwise
  // `alpha is:starred beta` would come out as `alphabeta`.
  const rest = s.replace(STARRED_TERM_RE, (_m, pre) => { starred = true; return pre; })
    .replace(/\s+/g, ' ').trim();
  return { starred, rest };
}

/** True if `raw` contains any explicit body:/-body: term — the only thing that still
 *  needs a live IMAP/EWS round-trip, since message bodies are never cached (see
 *  cache.js). Checking `field === 'body'` alone is correct and complete here — NOT
 *  `|| field === null` — since an unscoped term no longer implies body search at all
 *  (see the header comment above). */
export function queryNeedsBodySearch(raw) {
  const { required, excluded } = parseSearchQuery(raw);
  return required.some((t) => t.field === 'body') || excluded.some((t) => t.field === 'body');
}
