// Ein IMAP-Server, der sich bei Labels wie Gmail verhält: „Alle Nachrichten“ enthält
// jede Mail genau einmal, jeder andere Ordner ist ein Label davon. Eine Mail aus „Alle
// Nachrichten“ zu verschieben setzt nur ein Label. Heraus nehmen sie Papierkorb und Spam.
import crypto from 'node:crypto';
import { freePort, startImap } from './filter-e2e-harness.mjs';

export const ALL = '[Gmail]/Alle Nachrichten';
const LEAVES = ['[Gmail]/Papierkorb', '[Gmail]/Spam'];

/** `labels: false`: derselbe Aufbau, aber ohne die Gmail-Erweiterung. */
export async function startGmail({ user, pass, labels = true }) {
  const storage = {
    INBOX: { messages: [] },
    '': { separator: '/', folders: {
      '[Gmail]': { flags: ['\\Noselect'], folders: {
        'Alle Nachrichten': { 'special-use': '\\All', messages: [] },
        Gesendet: { 'special-use': '\\Sent', messages: [] },
        Papierkorb: { 'special-use': '\\Trash', messages: [] },
        Spam: { 'special-use': '\\Junk', messages: [] },
      } },
      Archiv: { messages: [], folders: { Rechnungen: { messages: [] } } },
      Projekte: { messages: [] },
    } },
  };
  const imap = await startImap({ user, pass, storage, plugins: labels ? ['X-GM-EXT-1'] : [] });
  const { server } = imap;
  const paths = new Set(['INBOX', 'Archiv', 'Archiv/Rechnungen', 'Projekte']);
  const box = (path) => server.getMailbox(path);
  const same = (path, raw) => box(path)?.messages.find((m) => String(m.raw) === String(raw));
  const drop = (path, raw, connection) => {
    const hit = same(path, raw);
    if (hit) (connection || dummy).expungeSpecificMessages(box(path), [hit], false, true);
  };
  const dummy = { expungeSpecificMessages: (b, list) => { b.messages = b.messages.filter((m) => !list.includes(m)); } };
  let labelFetches = 0, silent = false, moves = 0;

  if (labels) {
    server.registerCapability('X-GM-EXT-1'); // das Plugin selbst meldet sie nicht an
    // Dieselbe Mail hat unter jedem Label dieselbe Kennung.
    server.fetchHandlers['X-GM-MSGID'] = (connection, message) => ({ type: 'ATOM', value: BigInt(`0x${crypto.createHash('sha1').update(String(message.raw)).digest('hex').slice(0, 15)}`).toString() });
    server.fetchHandlers['X-GM-LABELS'] = (connection, message) => {
      labelFetches++;
      const here = connection.selectedMailbox?.path;
      return [...paths].filter((p) => p !== here && same(p, message.raw))
        .map((p) => (p === 'INBOX' ? { type: 'ATOM', value: '\\Inbox' } : { type: 'STRING', value: p }));
    };
  }
  const command = server.commandHandlers['UID MOVE'];
  server.setCommandHandler('UID MOVE', (connection, parsed, data, callback) => {
    const from = connection.selectedMailbox?.path, to = parsed.attributes?.[1]?.value;
    const target = box(to);
    const picked = () => server.getMessageRange(connection.selectedMailbox, parsed.attributes[0].value, true).map((x) => x[1]);
    // Trägt sie das Label schon, kommt dort keine zweite an.
    if (!target || (from !== ALL && to !== ALL && !(labels && picked().some((m) => same(to, m.raw))))) {
      const raws = LEAVES.includes(to) ? picked().map((m) => m.raw) : [];
      command(connection, parsed, data, callback);
      for (const raw of raws) drop(ALL, raw, connection);
      return;
    }
    const list = picked();
    if (from === ALL && LEAVES.includes(to) === false) moves++;
    const landed = list.map((m) => (same(to, m.raw) || server.appendMessage(target, [...m.flags || []], m.internaldate, m.raw, connection).message).uid);
    if (silent === 'cut') { // ganz verschoben, dann reißt die Verbindung vor der Antwort
      silent = false;
      if (from !== ALL) for (const m of list) drop(from, m.raw);
      return connection.socket?.destroy();
    }
    if (silent) return; // am Ziel, aber die Antwort kommt nie an
    connection.send({ tag: '*', command: 'OK', attributes: [], skipResponse: true }, 'UID MOVE COPYUID', parsed, data,
      { mailbox: target, sourceUids: list.map((m) => m.uid), targetUids: landed });
    if (from !== ALL || LEAVES.includes(to)) connection.expungeSpecificMessages(connection.selectedMailbox, list, false, true);
    if (from === ALL && LEAVES.includes(to)) for (const m of list) for (const p of paths) drop(p, m.raw, connection);
    connection.send({ tag: parsed.tag, command: 'OK', attributes: [{ type: 'TEXT', value: 'Done' }] }, 'UID MOVE OK', parsed, data);
    callback();
  });

  return {
    ...imap,
    box,
    labelFetches: () => labelFetches,
    /** Ab jetzt wird verschoben, ohne zu antworten. 'cut': einmal, und die Verbindung reißt. */
    goSilent(on) { silent = on; },
    moves: () => moves,
    forget: (path) => paths.delete(path),
    rename(from, to) { for (const p of [...paths]) if (p === from || p.startsWith(from + '/')) { paths.delete(p); paths.add(to + p.slice(from.length)); } },
    /** Legt eine Mail in „Alle Nachrichten“ und unter diese Labels. */
    put(raw, under = [], flags = ['\\Seen']) {
      for (const p of [ALL, ...under]) { if (p !== ALL) paths.add(p); server.appendMessage(box(p), [...flags], new Date(), Buffer.from(raw)); }
    },
    label: (path) => paths.add(path),
  };
}
export { freePort };
