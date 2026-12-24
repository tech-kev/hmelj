// "Trusted domains" (Settings › General › Reading) is a plain text box, and
// people type an address bar into it: "https://Example.com/shop", "@example.com",
// "*.example.com". The comparison in index.js is between bare lower-case host
// names, so anything else would sit in the list and quietly never match.

/** The bare host name in one line of that box, or '' when there is none. */
export function trustedDomain(line) {
  return String(line ?? '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^.*@/, '')
    .replace(/:\d+$/, '')
    .replace(/^(\*?\.)+/, '')
    .replace(/\.+$/, '');
}

/** The whole list, without the lines that name nothing. */
export const trustedDomains = (list) => (Array.isArray(list) ? list : []).map(trustedDomain).filter(Boolean);
