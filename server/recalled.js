// Hmelj — zurückgeholte Mails, bis die App bestätigt, dass sie sie hat.
//
// Holt die App eine geplante oder gerade gesendete Mail zurück, kann die Antwort unterwegs
// verloren gehen, und mit ihr die Anhänge. Mit einem Schlüssel der App (scheduledSend.js,
// `recallWithKey`) bleibt die Mail deshalb liegen und wird noch einmal herausgegeben.
//
// Sie wird dafür nicht kopiert, sondern an Ort und Stelle umbenannt:
//
//   scheduled/<id>.json  →  scheduled/<id>.<Schlüssel>.<Zeit>.<Konto>.recalled
//
// Ein einziger Schritt: Davor gehört sie dem Versand, danach der App, nie beiden und nie
// keinem. Im selben Ordner, weil ein Verbund wie mergerfs das Umbenennen in einen anderen
// ablehnen kann. Alles Nötige steht im Namen, denn der Inhalt kann zig Megabyte groß sein.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const KEEP_MS = 7 * 86400e3;
// Ist mehr beisammen, gehen die ältesten zuerst. Was jünger als ein Tag ist, bleibt: Das
// Handy kann so lange ohne Netz sein, und belegt war der Platz schon in der Warteschlange.
const MAX_BYTES = 200e6;
const SPARE_MS = 86400e3;

const NAME = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.(\d+)\.([^.]*)\.recalled$/i;
const dirFor = (uKey) => path.join(config.dataDir, 'users', uKey, 'scheduled');
// Ein Punkt trennt die Teile, den lässt encodeURIComponent stehen.
const inName = (accountId) => encodeURIComponent(accountId || '').replaceAll('.', '%2E');

/** Alle eines Benutzers, die neuesten zuerst. */
export function list(uKey) {
  let names;
  try { names = fs.readdirSync(dirFor(uKey)); } catch { return []; }
  return names.map((n) => NAME.exec(n)).filter(Boolean)
    .map(([name, id, key, at, account]) => ({ file: path.join(dirFor(uKey), name), id, key, at: Number(at), account }))
    .sort((a, b) => b.at - a.at);
}
export const find = (uKey, id, key = null) => list(uKey).find((k) => k.id === id && (!key || k.key === key)) || null;

/** Nimmt die Datei aus der Warteschlange. Ohne Warten, damit der Versand nicht dazwischenkommt. */
export function take(uKey, queued, { id, key, accountId }) {
  const at = Date.now(), account = inName(accountId);
  const file = path.join(dirFor(uKey), `${id}.${key}.${at}.${account}.recalled`);
  fs.renameSync(queued, file);
  return { file, id, key, at, account };
}

/** Danach übersteht beides einen Stromausfall, der Inhalt und der neue Name. */
export async function secure(kept) {
  await sync(kept.file);
  await sync(path.dirname(kept.file)).catch(() => {}); // nicht jedes Dateisystem kann das mit Ordnern
}
async function sync(file) {
  const fh = await fs.promises.open(file, 'r');
  try { await fh.sync(); } finally { await fh.close(); }
}

/** Der Inhalt, oder null, wenn sie inzwischen gelöscht ist. */
export async function read(kept) {
  try { return JSON.parse(await fs.promises.readFile(kept.file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
export const drop = (kept) => fs.promises.rm(kept.file, { force: true });

/** Was zu alt ist oder keinen Platz mehr hat. */
export async function outdated(uKey, now = Date.now()) {
  const old = [];
  let bytes = 0;
  for (const k of list(uKey)) {
    bytes += (await fs.promises.stat(k.file).catch(() => null))?.size || 0;
    if (k.at < now - KEEP_MS || (bytes > MAX_BYTES && k.at < now - SPARE_MS)) old.push(k);
  }
  return old;
}

export const ofAccount = (uKey, accountId) => list(uKey).filter((k) => k.account === inName(accountId));

/** Alle in einem Benutzerordner, der beiseitegelegt wurde (session.js#retireUserDir). */
export function purge(userDir) {
  const dir = path.join(userDir, 'scheduled');
  try { for (const n of fs.readdirSync(dir)) if (NAME.test(n)) fs.rmSync(path.join(dir, n), { force: true }); } catch { /* keine da */ }
}
