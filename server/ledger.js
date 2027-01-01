// Hmelj — was die App geschickt hat und was daraus wurde, dauerhaft gemerkt.
//
// Die App wiederholt, was sie ohne Antwort abgeschickt hat. Ob es schon geschehen ist,
// darf dann nicht im Arbeitsspeicher stehen (Neustart) und nicht in cache.sqlite, die
// jederzeit neu angelegt werden kann. Deshalb liegt es wie geplante Mails als kleine
// Datei je Eintrag in DATA_DIR:
//
//   users/<Benutzer>/<Name>/open/<Kennung>.json    angefangen, noch nicht fertig
//   users/<Benutzer>/<Name>/<xx>/<Kennung>.json    fertig, <xx> = Anfang der Kennung
//
// Geschrieben wird mit fsync, denn die Antwort an die App verspricht, dass es gemerkt
// ist. Alles über fs/promises: Auf einer vollen Platte dauert ein fsync spürbar, und
// der Hauptprozess darf darauf nicht warten.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { listUsers, userKey } from './session.js';
import { log } from './log.js';

const llog = log.scope('ledger');
const SWEEP_EVERY_MS = 10 * 60e3;
const SHARDS = 256;

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isId = (id) => typeof id === 'string' && ID.test(id);

/** Eine feste Kennung aus beliebigem Text, in der Form einer UUID. */
export function idFrom(...parts) {
  const h = crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Steht nach der Rückkehr auf der Platte, und nie halb. */
export async function writeDurably(file, text) {
  const dir = path.dirname(file), tmp = `${file}.tmp`;
  await fs.mkdir(dir, { recursive: true });
  const fh = await fs.open(tmp, 'w');
  try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmp, file);
  await syncDir(dir);
}
/** Damit auch der Name der Datei einen Stromausfall übersteht. Nicht jedes Dateisystem kann das. */
async function syncDir(dir) {
  try { const d = await fs.open(dir, 'r'); try { await d.sync(); } finally { await d.close(); } } catch { /* dann ohne */ }
}

/**
 * Ein Verzeichnis solcher Einträge. Fertige werden `keepMs` lang behalten, je Benutzer
 * höchstens rund `cap`, die ältesten gehen zuerst. Offene bleiben, bis sie fertig sind,
 * längstens ebenfalls `keepMs`.
 */
export function ledger(name, { keepMs, cap }) {
  const root = (uKey) => path.join(config.dataDir, 'users', uKey, name);
  const openFile = (uKey, id) => path.join(root(uKey), 'open', `${id}.json`);
  const doneFile = (uKey, id) => path.join(root(uKey), id.slice(0, 2), `${id}.json`);
  const perShard = Math.ceil(cap / SHARDS);

  async function load(file) {
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
    try { return JSON.parse(text); } catch (e) { llog.warn(`${file} ist nicht lesbar und zählt nicht:`, e.message); return null; }
  }

  return {
    async read(uKey, id) { return await load(doneFile(uKey, id)) || await load(openFile(uKey, id)); },
    writeOpen: (uKey, id, data) => writeDurably(openFile(uKey, id), JSON.stringify(data)),
    /** Erst der fertige Eintrag, dann weg mit dem offenen: Liegen beide da, gilt der fertige. */
    async writeDone(uKey, id, data) {
      await writeDurably(doneFile(uKey, id), JSON.stringify(data));
      await fs.rm(openFile(uKey, id), { force: true });
    },
    async listOpen(uKey) {
      const names = await fs.readdir(path.join(root(uKey), 'open')).catch(() => []);
      const out = [];
      for (const n of names) if (n.endsWith('.json') && isId(n.slice(0, -5))) out.push(n.slice(0, -5));
      return out;
    },
    /** Räumt ein Fach auf, `open` oder zwei Zeichen. */
    async sweep(uKey, shard, now = Date.now()) {
      const dir = path.join(root(uKey), shard);
      const files = [];
      for (const n of await fs.readdir(dir).catch(() => [])) {
        const st = await fs.stat(path.join(dir, n)).catch(() => null);
        if (st) files.push({ n, at: st.mtimeMs });
      }
      files.sort((a, b) => b.at - a.at);
      const old = files.filter((f, i) => f.at < now - keepMs || (shard !== 'open' && i >= perShard));
      for (const f of old) await fs.rm(path.join(dir, f.n), { force: true });
      return old.length;
    },
  };
}

/** Räumt laufend auf, ein Fach nach dem anderen: Alle auf einmal wären Tausende Dateien. */
export function sweepLoop(ledgers) {
  let at = 0;
  const shards = ['open', ...Array.from({ length: SHARDS }, (_, i) => i.toString(16).padStart(2, '0'))];
  setInterval(async () => {
    const shard = shards[at++ % shards.length];
    for (const u of listUsers()) {
      for (const l of ledgers) await l.sweep(userKey(u.username), shard).catch((e) => llog.warn('Aufräumen:', e.message));
    }
  }, SWEEP_EVERY_MS).unref();
}
