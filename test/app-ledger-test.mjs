// Was die App geschickt hat, dauerhaft gemerkt (server/ledger.js), welche Fehler eines
// Mailservers endgültig sind (server/appActions.js) und komprimierte Antworten
// (server/gzip.js).
//
//   node test/app-ledger-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import http from 'node:http'; import zlib from 'node:zlib'; import crypto from 'node:crypto';
import express from 'express';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-ledger-'));
Object.assign(process.env, { DATA_DIR: TMP, CACHE_DIR: TMP, HMELJ_SECRET: 'nur-fuer-den-test', LOG: 'error' });
const { ledger, idFrom, isId } = await import('../server/ledger.js');
const { refused } = await import('../server/appActions.js');
const { sendJson, wantsGzip } = await import('../server/gzip.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
const DAY = 24 * 3600e3;

try {
  console.log('gemerkt');
  const L = ledger('probe', { keepMs: 45 * DAY, cap: 512 }); // zwei je Fach
  const id = crypto.randomUUID(), open = path.join(TMP, 'users/u/probe/open', `${id}.json`);
  same(await L.read('u', id), null, 'unbekannt');
  await L.writeOpen('u', id, { state: 'open' });
  same([await L.read('u', id), await L.listOpen('u')], [{ state: 'open' }, [id]], 'offen');
  await L.writeDone('u', id, { state: 'done' });
  same([await L.read('u', id), await L.listOpen('u'), fs.existsSync(open)], [{ state: 'done' }, [], false], 'fertig');
  same(await L.read('andere', id), null, 'je Benutzer');
  fs.mkdirSync(path.dirname(open), { recursive: true }); fs.writeFileSync(open, '{"state":"open"}');
  same((await L.read('u', id)).state, 'done', 'liegen nach einem Absturz beide da, gilt die fertige');
  const broken = crypto.randomUUID();
  fs.writeFileSync(path.join(path.dirname(open), `${broken}.json`), '{"halb');
  same(await L.read('u', broken), null, 'eine kaputte Datei hält nichts auf');

  const a = idFrom('send', 'u', 'x');
  ok(isId(a) && a === idFrom('send', 'u', 'x') && a !== idFrom('send', 'ux', '') && a !== idFrom('send', 'v', 'x'), 'eine feste Kennung aus Text');
  ok(![null, 5, '', '../x', `${a}/`, a.toUpperCase(), {}].some(isId), 'was keine ist');

  console.log('\naufräumen');
  const ids = ['1', '2', '3', '4'].map((n) => `ab00000${n}-0000-4000-8000-000000000000`);
  const at = (n, days) => { const t = (Date.now() - days * DAY) / 1000; fs.utimesSync(path.join(TMP, 'users/u/probe/ab', `${ids[n]}.json`), t, t); };
  for (const [n, days] of [[0, 46], [1, 3], [2, 2], [3, 1]]) { await L.writeDone('u', ids[n], {}); at(n, days); }
  same(await L.sweep('u', 'ab'), 2, 'zu alt, und über der Obergrenze die älteste');
  same(await Promise.all(ids.map((i) => L.read('u', i))), [null, null, {}, {}], 'die neuesten bleiben');
  same(await L.sweep('u', 'open'), 0, 'offene bleiben, auch über der Obergrenze');
  same(await L.sweep('niemand', 'ab'), 0, 'wo nichts ist, ist nichts zu tun');

  console.log('\nendgültig oder nur gerade nicht');
  const E = (o, m = 'x') => Object.assign(new Error(m), o);
  for (const [e, no, what] of [
    [E({ responseStatus: 'NO', responseText: 'Quota exceeded' }), true, 'IMAP sagt nein'],
    [E({ cause: E({ responseStatus: 'NO', serverResponseCode: 'NONEXISTENT' }) }), true, 'auch verpackt'],
    [E({ responseStatus: 'NO', serverResponseCode: 'UNAVAILABLE' }), false, 'IMAP gerade nicht verfügbar'],
    [E({ responseStatus: 'NO', responseText: 'Temporary failure, try again' }), false, 'IMAP: später'],
    [E({ code: 'ECONNRESET' }), false, 'Verbindung weg'], [E({ authFailed: true, responseStatus: 'NO' }), false, 'Anmeldung abgelehnt'],
    [E({ graphStatus: 400 }), true, 'Graph 400'], [E({ graphStatus: 429 }), false, 'Graph 429'], [E({ graphStatus: 503 }), false, 'Graph 503'], [E({ graphStatus: 401 }), false, 'Graph 401'],
    [E({ ewsResponseCode: 'ErrorAccessDenied' }), true, 'Exchange lehnt ab'], [E({ ewsResponseCode: 'ErrorServerBusy' }), false, 'Exchange überlastet'],
    [E({ jmapType: 'forbidden' }), true, 'JMAP lehnt ab'], [E({ jmapType: 'serverUnavailable' }), false, 'JMAP nicht verfügbar'],
    [E({ renumbered: true, status: 409 }), false, 'neu nummeriert'], [new TypeError('x is undefined'), true, 'ein Programmfehler'], [Object.assign(new TypeError('fetch failed'), { cause: E({}) }), false, 'fetch ohne Netz'],
  ]) same(refused(e), no, what);

  console.log('\nkomprimiert');
  same(['gzip', 'gzip, deflate, br', 'br;q=1, gzip;q=0.5', '*', 'gzip;q=0', 'br', '', undefined, 'gzip;q=0, *'].map(wantsGzip), [true, true, true, true, false, false, false, false, false], 'nur, wenn der Client es anbietet');
  const app = express();
  const big = { rows: Array.from({ length: 1000 }, (_, i) => ({ uid: i, subject: `Grüße ${i}` })) };
  app.get('/big', (req, res, next) => sendJson(req, res, big).catch(next));
  app.get('/small', (req, res, next) => sendJson(req, res, { a: 1 }).catch(next));
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  const get = (p, headers) => new Promise((resolve, reject) => http.get({ port: server.address().port, path: p, headers }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, h: res.headers, body: Buffer.concat(c) }));
  }).on('error', reject));
  const packed = await get('/big', { 'accept-encoding': 'gzip' }), plain = await get('/big', {});
  same([packed.h['content-encoding'], packed.h['content-type'], packed.h.vary], ['gzip', 'application/json; charset=utf-8', 'Accept-Encoding'], 'mit den richtigen Kopfzeilen');
  ok(zlib.gunzipSync(packed.body).equals(plain.body) && JSON.parse(plain.body).rows.length === 1000 && packed.body.length < plain.body.length / 3 && Number(packed.h['content-length']) === packed.body.length, 'derselbe Inhalt', `${packed.body.length}/${plain.body.length}`);
  same([plain.h['content-encoding'], plain.h.vary, (await get('/small', { 'accept-encoding': 'gzip' })).h['content-encoding']], [undefined, 'Accept-Encoding', undefined], 'sonst, und bei kleinen Antworten, wie sie ist');
  same((await get('/big', { 'accept-encoding': 'gzip', 'if-none-match': packed.h.etag })).status, 304, 'unverändert bleibt unverändert');
  server.close();
} catch (e) { fail++; console.error(e); }

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
