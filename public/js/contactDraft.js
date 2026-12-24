// Hmelj — the address book being edited in Settings, brought up to date with
// the server's without losing what was typed.
//
// An import, a CardDAV sync and switching a book on or off all change the list
// on the server while the Contacts page may hold edits that only its Save
// button writes. The page used to replace its draft with the server's answer
// and call the result saved, so a contact just typed in was gone.
//
// A plain three-way merge: `base` is the server's list the draft started from,
// `draft` what is on the page, `server` the list as it is now. Pure, so it can
// be tested without a browser (test/contact-draft-test.mjs).
const ContactDraft = (() => {
  const text = (v) => String(v || '').trim();
  const mail = (c) => text(c.email).toLowerCase();
  const edited = (a, b) => text(a.name) !== text(b.name) || text(a.email) !== text(b.email);

  function merge({ base, draft, server }) {
    const was = new Map(base.filter((c) => !c.synced).map((c) => [c.id, c]));
    const mine = new Map(draft.filter((c) => !c.synced).map((c) => [c.id, c]));
    const out = [];
    for (const s of server) {
      // A synced row belongs to its own server and is written there as it is
      // edited; there is never a draft of one.
      if (s.synced) { out.push(s); continue; }
      const old = was.get(s.id);
      const d = mine.get(s.id);
      if (old && !d) continue;                       // deleted on the page
      out.push(d && old && edited(d, old) ? { ...s, name: d.name, email: d.email } : s);
    }
    const there = new Set(out.map((c) => c.id));
    const byMail = new Map(out.map((c, i) => [mail(c), i]).filter(([m]) => m));
    const added = [];
    for (const d of mine.values()) {
      if (there.has(d.id)) continue;
      const old = was.get(d.id);
      if (old && !edited(d, old)) continue;          // gone on the server, untouched here
      const same = !old && byMail.has(mail(d)) ? byMail.get(mail(d)) : -1;
      if (same === -1) { added.push(d); continue; }
      // Typed in here AND just imported: one person, under the name typed. A
      // synced row keeps its own; it is not this page's to rename.
      if (text(d.name) && !out[same].synced) out[same] = { ...out[same], name: d.name };
    }
    // On top, where "+ Add contact" puts a new row (settings.js).
    return [...added, ...out];
  }

  /** What Save would write, as a string to compare: the local contacts that
   *  hold anything, and the groups. */
  function key(contacts, groups) {
    return JSON.stringify([
      contacts.filter((c) => !c.synced && (text(c.name) || text(c.email)))
        .map((c) => [c.id, text(c.name), text(c.email)]),
      groups,
    ]);
  }

  return { merge, key };
})();
if (typeof window !== 'undefined') window.ContactDraft = ContactDraft;
