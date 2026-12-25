// Filter-Weiterleitungen an eigene Adressen dürfen nicht im Kreis laufen
// (server/redirectLoop.js). Erst die Logik, dann der echte Ablauf: zwei Konten,
// deren Filter sich gegenseitig weiterleiten; der Test spielt den Zusteller und
// legt jede verschickte Mail ins Postfach des Empfängers.
//
//   node test/redirect-loop-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startImap, startSmtp, startHmelj, imapClient, rawMail, freePort } from './filter-e2e-harness.mjs';
import { plan, idOf, HEADER } from '../server/redirectLoop.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e).slice(0, 400) : '')); } };

console.log('Logik');
{
  const A = 'a@one.test', B = 'b@two.test', X = 'x@else.test';
  const first = plan(`${B}; ${X}`, [A], null);
  ok(first.to.join() === `${B},${X}` && first.trail === idOf(A), 'neue Mail geht an alle Ziele, mit eigener Spur', first);
  ok(plan(`${A}, ${X}`, [A], null).to.join() === X, 'die eigene Adresse fällt weg, die anderen bleiben');
  ok(!plan('A+rechnung@ONE.test', [A], null).to.length, 'auch mit Zusatz und in Großbuchstaben');
  ok(!plan(A, [B], first.trail).to.length, 'nicht zurück an den, von dem sie kam');
  ok(plan(X, [B], first.trail).to.join() === X && plan(X, [B], first.trail).trail === `${idOf(A)} ${idOf(B)}`, 'weiter an jemand Dritten schon');
  ok(!plan(X, [A], `${idOf(A)} ${idOf(B)}`).to.length, 'zum zweiten Mal hier: gar nicht mehr');
  ok(plan(X, [A], 'Unsinn\r\nBcc: y@z').trail === idOf(A), 'fremder Inhalt der Kopfzeile wird nicht übernommen');
}

const PASS = 'secret', A = 'a@one.test', B = 'b@two.test';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-redirloop-'));
let app, smtp; const boxes = {};
try {
  smtp = await startSmtp();
  for (const user of [A, B]) { const imap = await startImap({ user, pass: PASS }); boxes[user] = { imap, c: await imapClient({ port: imap.port, user, pass: PASS }) }; }
  app = await startHmelj({ dataDir, port: await freePort() });
  let cookie = '';
  const call = async (method, url, body) => {
    const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const data = await r.json(); if (r.status >= 400) throw new Error(`${url}: ${r.status} ${JSON.stringify(data)}`); return data;
  };
  await call('POST', '/api/signup', { username: 'tester', password: 'pw123456' });
  for (const user of [A, B]) boxes[user].id = (await call('POST', '/api/accounts', {
    type: 'imap', label: user, email: user,
    imap: { host: '127.0.0.1', port: boxes[user].imap.port, secure: false, user, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user, pass: PASS }, sentFolder: 'Sent',
  })).id;
  const subjects = async (user, folder = 'INBOX') => { const { c } = boxes[user]; const l = await c.getMailboxLock(folder); try { const s = []; for await (const m of c.fetch({ all: true }, { envelope: true })) s.push(m.envelope.subject); return s; } finally { l.release(); } };
  const sync = async () => { for (const user of [A, B]) await call('POST', `/api/sync-now?account=${boxes[user].id}`); };
  let delivered = 0;
  /** Zustellen und abrufen, bis nichts mehr passiert; `limit` beendet einen echten Kreis. */
  const settle = async (limit = 8) => { for (let i = 0; i < limit; i++) {
    await sync();
    const news = smtp.sent.slice(delivered); delivered = smtp.sent.length;
    if (!news.length) return i;
    for (const m of news) for (const to of m.to) if (boxes[to]) await boxes[to].c.append('INBOX', m.raw);
  } return limit; };
  for (const user of [A, B]) await boxes[user].c.append('INBOX', rawMail({ from: 'x@x.test', to: user, subject: 'Vorher' }));
  await sync(); await sync();
  const filter = (id, accountId, to, more = []) => ({ id, name: id, enabled: true, match: 'always', accountId, rules: [], actions: [{ type: 'redirect', value: to }, ...more] });
  const about = (word) => smtp.sent.filter((m) => m.subject.includes(word));

  console.log('\nzwei Konten leiten sich gegenseitig weiter');
  await call('PUT', '/api/filters', [filter('hin', boxes[A].id, B), filter('zurück', boxes[B].id, A)]);
  await boxes[A].c.append('INBOX', rawMail({ from: 'x@x.test', to: A, subject: 'Kreis' }));
  const rounds = await settle();
  ok(rounds < 4 && about('Kreis').length === 1 && about('Kreis')[0].to.join() === B, 'einmal hin, nie zurück', about('Kreis').map((m) => m.to));
  ok(new RegExp(`^${HEADER}: ${idOf(A)}`, 'mi').test(about('Kreis')[0].raw), 'die Spur steht in der Mail');
  ok(!about('Kreis')[0].raw.split(/\r?\n\r?\n/)[0].match(new RegExp(`${HEADER}.*@`)), 'ohne lesbare Adresse');
  ok((await subjects(B)).includes('Fwd: Kreis') && (await subjects(A)).filter((s) => /Kreis/.test(s)).length === 1, 'jeder hat sie genau einmal');

  console.log('\nein Filter für alle Konten, Ziel ist eines davon');
  await call('PUT', '/api/filters', [filter('sammeln', null, A, [{ type: 'delete' }])]);
  await boxes[A].c.append('INBOX', rawMail({ from: 'x@x.test', to: A, subject: 'Direkt' }));
  await boxes[B].c.append('INBOX', rawMail({ from: 'x@x.test', to: B, subject: 'Umweg' }));
  ok(await settle() < 4 && !about('Direkt').length && about('Umweg').length === 1, 'nur die Mail des anderen Kontos wird geschickt', smtp.sent.map((m) => [m.subject, m.to]));
  const inA = await subjects(A);
  ok(inA.includes('Direkt') && inA.includes('Fwd: Umweg'), '„weiterleiten und löschen“ löscht nicht, was nicht weitergeleitet wurde', inA);
  ok((await subjects(B, 'Trash')).includes('Umweg'), 'im anderen Konto liegt sie wie eingestellt im Papierkorb');

  console.log('\nnach außen');
  await call('PUT', '/api/filters', [filter('raus', boxes[A].id, 'ziel@else.test')]);
  await boxes[A].c.append('INBOX', rawMail({ from: 'x@x.test', to: A, subject: 'Extern' }));
  await settle();
  ok(about('Extern').length === 1, 'geht wie bisher raus');
} catch (e) { fail++; console.log(e); if (app?.out?.length) console.log(app.out.join('').slice(-2500)); } finally {
  app?.close();
  for (const b of Object.values(boxes)) { b.c.close(); b.imap.close(); }
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
