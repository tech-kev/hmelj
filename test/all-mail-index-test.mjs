// „Alle Nachrichten“ bei Gmail im Suchverzeichnis (server/cache.js#removeMessages):
// Eine Mail abzulegen setzt dort nur ein Label, sie bleibt also in dem Ordner. Fiele
// sie aus dem Verzeichnis, fände in:all gerade das nicht mehr, was eben archiviert
// wurde. Nur Papierkorb und Spam nehmen sie wirklich heraus.
//
//   node test/all-mail-index-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-allmail-'));
Object.assign(process.env, { DATA_DIR: TMP, CACHE_DIR: TMP, HMELJ_SECRET: 'nur-fuer-den-test', LOG: 'warn' });
const cache = await import('../server/cache.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const U = 'u', A = 'a', ALL = '[Gmail]/Alle Nachrichten';
const folder = (p, specialUse = null) => ({ path: p, name: p.split('/').pop(), delimiter: '/', parent: '', specialUse, total: 4, unseen: 0 });
cache.upsertFolders(U, A, [folder('INBOX', '\\Inbox'), folder(ALL, '\\All'), folder('[Gmail]/Papierkorb', '\\Trash'), folder('[Gmail]/Spam', '\\Junk'), folder('Archiv/IFTTT')]);
const mail = (uid) => ({ uid, subject: `Nachricht ${uid}`, from: { name: 'IFTTT', address: 'post@ifttt.example' }, to: [], date: new Date(2024, 0, uid).toISOString(), seen: true });
for (const [p, use] of [[ALL, '\\All'], ['INBOX', '\\Inbox']]) {
  cache.indexBegin(U, A, p);
  cache.indexAdd(U, A, p, use, [1, 2, 3, 4].map(mail), Date.now());
  cache.indexSetState(U, A, p, { complete: 1, total: 4 });
}
const left = (p) => [...cache.indexUids(U, A, p)].sort().join();

cache.removeMessages(U, A, ALL, [1], { target: 'Archiv/IFTTT' });
ok(left(ALL) === '1,2,3,4', 'abgelegt: bleibt in „Alle Nachrichten“', left(ALL));
ok(cache.queryFolder(U, A, ALL, { q: 'ifttt', fromIndex: true }).total === 4, 'und wird gefunden');
cache.removeMessages(U, A, ALL, [2], { target: '[Gmail]/Papierkorb' });
ok(left(ALL) === '1,3,4', 'in den Papierkorb: weg', left(ALL));
cache.removeMessages(U, A, ALL, [3], { target: '[Gmail]/Spam' });
ok(left(ALL) === '1,4', 'in den Spam: weg', left(ALL));
cache.removeMessages(U, A, ALL, [4]);
ok(left(ALL) === '1', 'endgültig gelöscht: weg', left(ALL));
cache.removeMessages(U, A, 'INBOX', [1], { target: 'Archiv/IFTTT' });
ok(left('INBOX') === '2,3,4', 'aus einem gewöhnlichen Ordner verschoben: dort weg', left('INBOX'));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
