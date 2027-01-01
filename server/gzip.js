// Hmelj — große JSON-Antworten komprimiert, für die Routen, über die eine App den ganzen
// Mailbestand lädt (/api/changes, /api/changes/rows, /bodies). Alles andere geht wie
// bisher: Kleine Antworten lohnen es nicht, und eine Ereignis-Verbindung darf nicht in
// einem Puffer hängen bleiben.
//
// Komprimiert wird im Threadpool von Node (zlib mit Rückruf), nicht im Hauptprozess.
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gzip = promisify(zlib.gzip);
const MIN_BYTES = 1024;
/** Gemessen an echten Seiten: ab 6 kostet es ein Mehrfaches für wenige Prozent. */
const LEVEL = 4;

/** Bietet der Client gzip an? „gzip;q=0“ heißt nein. */
export function wantsGzip(header) {
  for (const part of String(header || '').toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';').map((s) => s.trim());
    if (name !== 'gzip' && name !== '*') continue;
    const q = params.find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

export async function sendJson(req, res, body) {
  res.vary('Accept-Encoding');
  const text = Buffer.from(JSON.stringify(body));
  res.type('json');
  if (text.length < MIN_BYTES || !wantsGzip(req.headers['accept-encoding'])) return void res.send(text);
  const packed = await gzip(text, { level: LEVEL });
  res.set('Content-Encoding', 'gzip');
  res.send(packed);
}
