// Hmelj — der Hintergrund-Thread zu dbAside.js: eine eigene Verbindung zur Datenbank,
// auf der dauern darf, was im Hauptprozess alles anhalten würde.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

const db = new Database(workerData.file, { fileMustExist: true });
db.pragma('synchronous = NORMAL');

parentPort.on('message', ({ id, sql, params }) => {
  try {
    if (sql) parentPort.postMessage({ id, rows: db.prepare(sql).all(...params) });
    else parentPort.postMessage({ id, rows: db.pragma('wal_checkpoint(PASSIVE)') });
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
