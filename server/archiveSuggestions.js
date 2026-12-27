// Hmelj — Vorschläge für Ordner im Archiv, aus den Absendern im Postfach.
//
// Wer beim Archivieren sortieren lassen will, braucht je Firma einen Ordner und
// einen Filter. Welche das sind, steht im Suchverzeichnis (mailIndex.js): Es kennt
// den Absender jeder Mail in jedem Ordner. Hier werden sie nach Domain gezählt und
// mit den Ordnern und Filtern abgeglichen, die es schon gibt.
import '../public/js/senderFolders.js';
import * as cache from './cache.js';
import * as mailIndex from './mailIndex.js';
import { matches } from './filters.js';
import { isInArchive } from './scope.js';

const { owner, isFreemail, folderName, findFolder, safeName, rulesFor, plain } = globalThis.SenderFolders;

const LEFT_OUT = new Set(['\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\Flagged', '\\Important']);
export const MIN_MESSAGES = 3;
const MAX_GROUPS = 300;

/** Sortiert ein aktiver Filter die Mails dieser Adresse schon in einen Ordner im
 *  Archiv? Geprüft wird wie beim echten Lauf, mit einer leeren Mail von dort. */
function filterFor(filters, folders, account, senders) {
  const inArchive = (path) => isInArchive({ path, delimiter: folders.find((f) => f.delimiter)?.delimiter }, account) && path !== account.archiveFolder;
  for (const f of filters) {
    if (!f.enabled || f.match === 'always' || (f.accountId && f.accountId !== account.id)) continue;
    const rules = f.rules || [];
    // Nur Filter, die sich allein nach dem Absender richten: Einer für „Rechnung im
    // Betreff“ sortiert nicht die Firma, sondern einen Teil ihrer Mails.
    if (!rules.some((r) => r.field === 'from') || (f.match !== 'any' && rules.some((r) => r.field !== 'from'))) continue;
    const target = (f.actions || []).find((a) => a.type === 'move' && inArchive(String(a.value || '')))?.value;
    if (!target) continue;
    const fromOnly = { ...f, rules: rules.filter((r) => r.field === 'from') };
    const covered = senders.filter((s) => matches({ from: s, to: [], subject: '' }, fromOnly, ''));
    if (covered.length) return { id: f.id, name: f.name || '', target, all: covered.length === senders.length };
  }
  return null;
}

/**
 * { archive, groups, indexing?, people } für ein Konto. Eine Gruppe ist eine Firma:
 * { key, name, domains, count, loose, senders, lastDate, folder, exists, filter }.
 * `loose` sind ihre Mails, die direkt im Archiv liegen, `people` die Mails von
 * Postfach-Anbietern, bei denen die Domain nichts über den Absender sagt.
 *
 * In der eigenen Domain steht jede Adresse für sich (`domains` nennt dann sie): Dort
 * schreiben das NAS oder ein Formular, keine Firma. Die eigenen Adressen zählen nie.
 */
export function suggestions(uKey, account, { filters, ownAddresses = [] }) {
  const folders = cache.getFolders(uKey, account.id);
  const archive = account.archiveFolder;
  if (!archive || archive.toUpperCase() === 'INBOX') return { archive: null, groups: [], people: 0 };
  const skip = new Set([account.sentFolder, account.draftsFolder, account.trashFolder, account.junkFolder]);
  // Gmail zeigt jede Mail in jedem ihrer Labels; in „Alle Nachrichten“ liegt sie einmal.
  const allMail = folders.find((f) => f.specialUse === '\\All');
  const paths = allMail ? [allMail.path] : folders.filter((f) => !LEFT_OUT.has(f.specialUse) && !f.system && !skip.has(f.path)).map((f) => f.path);
  const mine = new Set(ownAddresses.map((a) => String(a || '').trim().toLowerCase()));
  const own = new Set(ownAddresses.map((a) => owner(a)?.domain).filter(Boolean));
  const groups = new Map();
  let people = 0;
  for (const row of cache.senderCounts(uKey, account.id, paths, archive)) {
    const who = owner(row.address);
    if (!who || mine.has(row.address)) continue;
    if (isFreemail(who)) { if (!own.has(who.domain)) people += row.count; continue; }
    const alone = own.has(who.domain) && row.address.includes('@');
    const label = alone ? row.address.split('@')[0].replace(/[._+]+/g, '-') : who.label;
    const domain = alone ? row.address : who.domain;
    // amazon.de und amazon.com sind eine Firma.
    const key = alone ? row.address : plain(label);
    if (!key) continue;
    const g = groups.get(key) || { key, label, domains: new Map(), count: 0, loose: 0, lastDate: 0, senders: [] };
    g.domains.set(domain, (g.domains.get(domain) || 0) + row.count);
    g.count += row.count;
    g.loose += row.loose;
    g.lastDate = Math.max(g.lastDate, row.lastDate || 0);
    g.senders.push({ address: row.address, name: row.name || '', count: row.count });
    groups.set(key, g);
  }
  const delimiter = folders.find((f) => f.delimiter)?.delimiter || '/';
  const out = [...groups.values()].filter((g) => g.count >= MIN_MESSAGES).sort((a, b) => b.count - a.count).slice(0, MAX_GROUPS).map((g) => {
    g.senders.sort((a, b) => b.count - a.count);
    const name = safeName(folderName(g.label, g.senders.map((s) => s.name)), delimiter);
    const hit = findFolder(folders, archive, g.label, name);
    return {
      key: g.key, name: hit ? hit.path.split(delimiter).at(-1) : name, domains: [...g.domains].sort((a, b) => b[1] - a[1]).map(([d]) => d),
      count: g.count, loose: g.loose, lastDate: g.lastDate, senders: g.senders.slice(0, 5), senderCount: g.senders.length,
      folder: hit ? hit.path : archive + delimiter + name, exists: !!hit,
      filter: filterFor(filters, folders, account, g.senders),
    };
  });
  const p = mailIndex.progress(uKey, account);
  return { archive, delimiter, groups: out, people, ...(p.done < p.of ? { indexing: p } : {}) };
}

/** Der Filter zu einem übernommenen Vorschlag. */
export function filterOf({ name, domains, folder }, { id, accountId }) {
  return { id, name, enabled: true, match: 'any', accountId, when: 'archive', rules: rulesFor(domains), actions: [{ type: 'move', value: folder }] };
}

// Eine Domain oder, aus der eigenen, eine ganze Adresse.
const DOMAIN = /^([^\s@"<>]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** Prüft, was der Browser anlegen lassen will: [{ name, domains, folder }]. Einen
 *  anderen Ordner als den dieses Namens gibt es nur, wenn er schon im Archiv liegt. */
export function readChoices(items, { archive, delimiter, folders }) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  if (!Array.isArray(items) || !items.length || items.length > MAX_GROUPS) throw bad('Nothing was chosen');
  return items.map((i) => {
    const name = safeName(i?.name, delimiter);
    const domains = [...new Set((Array.isArray(i?.domains) ? i.domains : []).map((d) => String(d).toLowerCase()))];
    if (!name) throw bad('That is not a valid folder name');
    if (!domains.length || domains.length > 20 || !domains.every((d) => DOMAIN.test(d))) throw bad('Nothing was chosen');
    const there = folders.some((f) => f.path === i.folder) && String(i.folder).startsWith(archive + delimiter);
    return { name, domains, folder: there ? i.folder : archive + delimiter + name };
  });
}
