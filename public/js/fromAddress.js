// Hmelj — which identity (and which address) a message is written from.
//
// The browser half of server/catchAll.js; read that file's header for what a
// catch-all identity is and what the server will and will not accept. Pure
// functions over the identity list, so the composer, the reading pane and a
// node test all ask the same questions the same way.
//
// With no identity carrying a `catchAllDomain`, pickForMessage can only ever
// return a plain identity id and isOwn is the exact-address test it replaced.
(function (root) {
  const lc = (s) => String(s ?? '').trim().toLowerCase();
  const addrOf = (a) => String(a?.address ?? a ?? '').trim();

  /** Same rule as server/catchAll.js#normalizeDomain. */
  function domainOf(identity) {
    const d = lc(identity?.catchAllDomain).replace(/^@/, '');
    return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : '';
  }

  // Same rule as server/catchAll.js#LOCAL.
  const LOCAL = /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9_%+-])?$/;
  const validLocal = (local) => LOCAL.test(String(local ?? '')) && !String(local).includes('..');

  function atDomain(address, domain) {
    const a = addrOf(address);
    const at = a.lastIndexOf('@');
    return !!domain && at > 0 && lc(a.slice(at + 1)) === domain && validLocal(a.slice(0, at));
  }

  const localPart = (address) => { const a = addrOf(address); const at = a.lastIndexOf('@'); return at > 0 ? a.slice(0, at) : ''; };

  /** A catch-all only means something on an account that will send it: not
   *  Exchange, not Microsoft 365 (server/catchAll.js#allowsCatchAll). */
  function allows(identity, accounts) {
    if (!domainOf(identity)) return false;
    const acc = (accounts || []).find((a) => a.id === identity.accountId);
    return !(acc && (acc.type === 'ews' || acc.type === 'graph'));
  }

  /** Today's rule, unchanged: the account's default identity, else its
   *  auto-created main one (id === accountId), else its first. */
  function forAccount(identities, accountId) {
    if (!accountId) return null;
    const mine = (identities || []).filter((i) => i.accountId === accountId);
    return mine.find((i) => i.default) || mine.find((i) => i.id === accountId) || mine[0] || null;
  }

  /**
   * Who a reply to (or a forward of, or a reopened draft of) a message is
   * written as. `addresses` are tried in order — To then Cc for a received
   * message, the From line for a draft.
   *
   *   1. an identity of that account whose own address is one of them;
   *   2. else a catch-all identity of that account with one of them at its
   *      domain — that identity, sending as that address;
   *   3. else the account's usual identity, as before.
   *
   * Only that account's identities: an alias that happens to be configured on
   * another mailbox must not quietly route the reply through a different server.
   */
  function pickForMessage({ identities = [], accounts = [], accountId = null, addresses = [] } = {}) {
    const mine = identities.filter((i) => i.accountId === accountId);
    const list = addresses.map(addrOf).filter(Boolean);
    for (const a of list) {
      const exact = mine.find((i) => lc(i.email) === lc(a));
      if (exact) return { identityId: exact.id };
    }
    for (const a of list) {
      const wild = mine.find((i) => allows(i, accounts) && atDomain(a, domainOf(i)));
      if (wild) return { identityId: wild.id, fromAddress: a };
    }
    const usual = forAccount(identities, accountId);
    return { identityId: usual ? usual.id : null };
  }

  /** Is this one of the user's own addresses — an identity's, an account's, or
   *  anything at a catch-all domain? */
  function isOwn(address, identities = [], accounts = []) {
    const a = lc(addrOf(address));
    if (!a) return false;
    if (identities.some((i) => lc(i.email) === a) || accounts.some((x) => lc(x.email) === a)) return true;
    return identities.some((i) => allows(i, accounts) && atDomain(a, domainOf(i)));
  }

  /**
   * What is wrong with the part before the @, as a sentence for the person
   * typing it (an I18n key) — or '' when nothing is, or nothing is typed yet.
   * validLocal() is the rule; this only says which half of it was broken.
   */
  function localError(local) {
    const s = String(local ?? '');
    if (!s || validLocal(s)) return '';
    if (/\s/.test(s)) return 'An address has no spaces.';
    if (s.includes('@')) return 'Only the part before the @ goes here.';
    if (s.length > 64) return 'The part before the @ can be 64 characters at most.';
    if (/[^A-Za-z0-9._%+-]/.test(s)) return 'Only letters without accents, digits and . _ - + % are possible.';
    if (s.includes('..')) return 'Two dots in a row are not possible.';
    if (s.endsWith('.')) return 'The address cannot end with a dot before the @.';
    return 'The address has to start with a letter or a digit.';
  }

  /** The identities that may send as any address at their domain — one per
   *  account and domain, that account's usual one first. */
  function wildcards(identities = [], accounts = []) {
    const out = [];
    const seen = new Set();
    for (const i of [...identities].sort((a, b) => !!b.default - !!a.default || (b.id === b.accountId) - (a.id === a.accountId))) {
      const key = `${i.accountId} ${domainOf(i)}`;
      if (!allows(i, accounts) || seen.has(key)) continue;
      seen.add(key);
      out.push(i);
    }
    return out;
  }

  /**
   * What the From picker can offer for something typed that is not one of the
   * identities: `trikots`, `trikots@` or `trikots@sportverein.example` becomes
   * "send as trikots@sportverein.example" for every catch-all domain it fits.
   * `prefer` (an identity id) puts that identity's domain first.
   * → { offers: [{identityId, fromAddress}], error: I18n key or '' }
   */
  function offersFor(query, { identities = [], accounts = [], prefer = null } = {}) {
    const q = String(query ?? '').trim();
    const at = q.lastIndexOf('@');
    const local = at >= 0 ? q.slice(0, at) : q;
    const domain = at >= 0 ? lc(q.slice(at + 1)) : '';
    const wild = wildcards(identities, accounts).sort((a, b) => (b.id === prefer) - (a.id === prefer));
    if (!local || !wild.length) return { offers: [], error: '' };
    const fits = wild.filter((i) => domainOf(i).startsWith(domain));
    if (!fits.length) return { offers: [], error: 'You have no identity for this domain.' };
    if (!validLocal(local)) return { offers: [], error: at >= 0 ? localError(local) : '' };
    const own = new Set(identities.map((i) => lc(i.email)));
    return {
      offers: fits.map((i) => ({ identityId: i.id, fromAddress: `${local}@${domainOf(i)}` })).filter((o) => !own.has(lc(o.fromAddress))),
      error: '',
    };
  }

  root.FromAddress = { domainOf, validLocal, atDomain, localPart, allows, forAccount, pickForMessage, isOwn, localError, wildcards, offersFor };
})(typeof window !== 'undefined' ? window : globalThis);
