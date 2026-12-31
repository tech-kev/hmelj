// Hmelj — Datenbankarbeit, die dauern darf, neben dem Hauptprozess.
//
// better-sqlite3 läuft synchron: Solange eine Abfrage liest, beantwortet der Server
// nichts, und die App zeigt „Offline“. Auf einer langsamen Platte liest eine Summe über
// alle gespeicherten Mails anderthalb Minuten. Solche Abfragen, und das Übertragen der
// Schreibvorgänge in die Datei (Checkpoint), laufen deshalb in dbWorker.js.
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { log } from './log.js';

const alog = log.scope('cache');
const CHECKPOINT_EVERY_MS = 20e3;
const CHECKPOINT_FROM_BYTES = 1024 * 1024;

/** `checkpoints: false`: ein weiterer Thread für dieselbe Datei, der nur liest. */
export function dbAside(file, { checkpoints = true } = {}) {
  let worker = null;
  let nextId = 0;
  const waiting = new Map(); // id -> { resolve, reject }

  function start() {
    const w = new Worker(new URL('./dbWorker.js', import.meta.url), { workerData: { file }, execArgv: [] });
    const gone = (e) => {
      if (worker !== w) return; // auf „error“ folgt „exit“
      worker = null;
      for (const p of waiting.values()) p.reject(e);
      waiting.clear();
    };
    w.on('message', ({ id, rows, error }) => {
      const p = waiting.get(id);
      waiting.delete(id);
      if (!waiting.size) w.unref(); // hält das Beenden nur auf, solange jemand wartet
      if (error) p?.reject(new Error(error)); else p?.resolve(rows);
    });
    w.on('error', gone);
    w.on('exit', () => gone(new Error('the database worker has stopped')));
    w.unref();
    return w;
  }

  const ask = (what) => new Promise((resolve, reject) => {
    worker ||= start();
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    worker.ref();
    worker.postMessage({ id, ...what });
  });

  /** Alle Zeilen einer Abfrage. Nur zum Lesen: geschrieben wird im Hauptprozess. */
  const all = (sql, ...params) => ask({ sql, params });

  /** Mehrere Abfragen auf demselben Stand der Datenbank: [[sql, params], …] → Zeilen je Abfrage. */
  const snapshot = (queries) => ask({ queries });

  let checkpointing = false;
  function checkpoint() {
    let size = 0;
    try { size = fs.statSync(`${file}-wal`).size; } catch { return; }
    if (checkpointing || size < CHECKPOINT_FROM_BYTES) return;
    checkpointing = true;
    ask({}).catch((e) => alog.warn('Checkpoint failed:', e.message)).finally(() => { checkpointing = false; });
  }
  if (checkpoints) setInterval(checkpoint, CHECKPOINT_EVERY_MS).unref();

  return { all, snapshot, checkpoint };
}
