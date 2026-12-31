// Misst in einem gestarteten hmelj, wie lange der Hauptprozess am Stück beschäftigt war und
// keine andere Anfrage bedienen konnte. Einbinden mit NODE_OPTIONS=--import=<diese Datei>
// und GAP_PORT. Jede Anfrage an diesen Port liefert die längste Zeit in Millisekunden seit
// der letzten.
import http from 'node:http'; import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.env.GAP_PORT) {
  const STEP = 5;
  let last = performance.now(), longest = 0;
  setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last - STEP); last = now; }, STEP).unref();
  http.createServer((req, res) => { res.end(String(Math.round(longest))); longest = 0; }).listen(Number(process.env.GAP_PORT), '127.0.0.1').unref();
}
