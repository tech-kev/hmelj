// Wer nach dem Schließen des Verfassen-Fensters eine Absage vom Mailserver
// bekommt, muss das im offenen Fenster erfahren (SSE `send-failed`).
//
// Vorher: Der Versand läuft im Hintergrund weiter. Lehnte der Server nur
// einzelne Empfänger ab, blieb das ganz ohne Hinweis; scheiterte er ganz, lag
// die Nachricht wortlos wieder in den Entwürfen.
//
//   node test/send-failed-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-sendfailed-'));
process.env.DATA_DIR = dir; process.env.CACHE_DIR = dir; process.env.LOG = 'none';
const events = await import('../server/events.js');
const { noteRejected } = await import('../server/scheduledSend.js');
const userLog = await import('../server/userLog.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + JSON.stringify(e) : '')); } };
const tab = () => { const got = []; return { got, write: (s) => { got.push(s); return true; }, on() {}, once() {} }; };
const read = (s) => ({ event: /^event: (.*)$/m.exec(s)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(s)?.[1] || 'null') });

const mine = tab(), other = tab(), broken = { write() { throw new Error('weg'); }, on() {}, once() {} };
events.addClient('ich', mine); events.addClient('andere', other); events.addClient('ich', broken);
mine.got.length = 0; other.got.length = 0;

console.log('teilweise abgelehnt');
noteRejected('ich', { accepted: ['a@x.example'], rejected: [] }, { subject: 'Gut' });
noteRejected('ich', undefined, { subject: 'Graph' });
ok(!mine.got.length, 'alle angenommen: keine Meldung', mine.got);
noteRejected('ich', { accepted: ['a@x.example'], rejected: ['b@x.example', { address: 'c@x.example' }] }, { subject: 'Zeile\nzwei' });
const e = read(mine.got[0] || '');
ok(mine.got.length === 1 && e.event === 'send-failed', 'genau eine Meldung im eigenen Fenster', mine.got);
ok(e.data?.rejected?.join() === 'b@x.example,c@x.example' && e.data.subject === 'Zeile\nzwei', 'nennt die abgelehnten Adressen und den Betreff', e);
ok(!other.got.length, 'niemand sonst bekommt sie');
const log = JSON.stringify(await userLog.list('ich'));
ok(/was not accepted for every recipient/.test(log) && /b@x\.example/.test(log), 'steht auch im Protokoll', log.slice(0, 200));

console.log('ganz gescheitert');
mine.got.length = 0;
events.sendFailed('ich', { subject: 'Weg', error: 'connect ECONNREFUSED' });
const f = read(mine.got[0] || '');
ok(mine.got.length === 1 && f.data?.error === 'connect ECONNREFUSED' && !f.data.rejected, 'mit Grund und ohne Empfängerliste', f);
let threw = false; try { events.sendFailed('niemand', { subject: 'x' }); } catch { threw = true; }
ok(!threw, 'ohne offenes Fenster passiert nichts');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} ok, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
