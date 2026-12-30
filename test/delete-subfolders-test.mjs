// „Alle Unterordner löschen“: welche Ordner das sind, und als Hintergrundaufgabe durch
// den ganzen Server gegen ein Mock-Postfach. Vor allem: Mit „Mails behalten“ wird kein
// Ordner gelöscht, in dem noch etwas liegt, auch wenn der Mailserver anderes behauptet.
//
//   node test/delete-subfolders-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startMockMail } from './mock-mail-server.js';
import { startHmelj, api, freePort, rawMail, sleep } from './filter-e2e-harness.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-subdelete-'));
process.env.DATA_DIR ||= dir;
const { planSubfolderDelete } = await import('../server/folderRename.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e === '' ? '' : ' — ' + JSON.stringify(e))); } };
const USER = 'alex@privat.example';

console.log('Welche Ordner');
{
  const f = (p, specialUse = null) => ({ path: p, delimiter: '/', specialUse });
  const tree = [f('INBOX'), f('INBOX/x'), f('Weg'), f('Weg/A'), f('Weg/A/x/y'), f('Weg/A/x'), f('Wegweiser'), f('Weg/Neu'), f('Haus'), f('Haus/Post'), f('Alt'), f('Alt/Spam', '\\Junk')];
  const plan = (p, wanted = tree.map((x) => x.path), acc = {}) => { try { return planSubfolderDelete({ type: 'imap', sentFolder: 'Haus/Post', ...acc }, tree, p, wanted).paths.join(); } catch (e) { return `${e.status}`; } };
  ok(plan('Weg') === 'Weg/A/x/y,Weg/A/x,Weg/A,Weg/Neu', 'alle darunter, die tiefsten zuerst, der Ordner selbst nicht', plan('Weg'));
  ok(plan('Weg', ['Weg/A', 'Wegweiser', 'INBOX', 'Weg']) === 'Weg/A', 'nur was bestätigt wurde und wirklich darunter liegt', plan('Weg', ['Weg/A', 'Wegweiser', 'INBOX', 'Weg']));
  ok(plan('Haus') === '409' && plan('Alt') === '409', 'nicht mit einem Spezialordner darin');
  ok(plan('INBOX') === '400' && plan('Wegweiser') === '400' && plan('Weg', null) === '400', 'nicht im Posteingang, nicht ohne Unterordner oder Bestätigung');
  ok(plan('Weg', undefined, { type: 'ews' }) === '400' && plan('Weg', undefined, { type: 'graph' }) === '400', 'nicht bei Exchange und Microsoft');
}

let mock; let app;
try {
  const smtpPort = await freePort();
  mock = await startMockMail({ imapPort: await freePort(), smtpPort, host: '127.0.0.1', mailbox: 'privat', users: { [USER]: { password: 'x' } }, insecureSmtp: true, smtpLog: () => {} });
  const { imap } = mock;
  const make = (p, n = 0, flags = []) => {
    imap.createMailbox(p); imap.getMailbox(p).subscribed = true;
    for (let i = 0; i < n; i++) imap.appendMessage(p, flags, new Date(Date.now() - (i + 1) * 864e5), rawMail({ from: 'a@extern.example', to: USER, subject: `${p} ${i}` }));
  };
  const count = (p) => imap.getMailbox(p)?.messages.length ?? null;
  const subjects = (p) => imap.getMailbox(p).messages.map((m) => /Subject: ([^\r\n]*)/.exec(String(m.raw))[1]);
  // Zwei Störungen: ein Ordner, aus dem das Verschieben „gelingt“, ohne dass etwas
  // geschieht, und einer, den der Server nicht löschen will.
  const move = imap.getCommandHandler('UID MOVE');
  const stuck = new Set(); const kept = new Set();
  imap.setCommandHandler('UID MOVE', (conn, parsed, data, cb) => {
    const at = Object.keys(imap.folderCache).find((p) => imap.folderCache[p] === conn.selectedMailbox);
    if (!stuck.has(at)) return move(conn, parsed, data, cb);
    conn.send({ tag: parsed.tag, command: 'OK', attributes: [{ type: 'TEXT', value: 'done' }] }, 'UID MOVE', parsed, data);
    return cb();
  });
  const { deleteMailbox } = imap;
  imap.deleteMailbox = function (p, ...a) { if (kept.has(p)) throw new Error('Not allowed'); return deleteMailbox.call(imap, p, ...a); };

  const port = await freePort();
  app = await startHmelj({ dataDir: dir, port });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'privat', email: USER, senderName: 'x',
    imap: { host: '127.0.0.1', port: imap.server.address().port, secure: false, user: USER, pass: 'x', tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: 'x' },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive',
  });
  const q = `account=${encodeURIComponent(acc.id)}`;
  const sync = () => call('POST', `/api/sync-now?${q}`);
  const inside = async (p) => (await call('GET', `/api/folders?${q}`)).map((f) => f.path).filter((x) => x.startsWith(p + '/'));
  const finish = async (id) => { for (let i = 0; i < 400; i++) { const j = await call('GET', `/api/jobs/${id}`); if (!['queued', 'running'].includes(j.status)) return j; await sleep(50); } throw new Error('Aufgabe wird nicht fertig'); };
  const run = async (folder, body) => finish((await call('POST', `/api/folders/${encodeURIComponent(folder)}/delete-subfolders?${q}`, body)).id);
  const refused = async (p) => { try { await p; return ''; } catch (e) { return e.message; } };

  console.log('Mails behalten');
  const own = count('Trash');
  make('Trash/Kunden', 130, ['\\Seen']); make('Trash/Kunden/Meyer', 3); make('Trash/Leer'); make('Trash/PayPal', 2);
  await sync();
  const list = await inside('Trash');
  ok(list.length === 4, 'vier Unterordner im Papierkorb', list);
  const a = await run('Trash', { folders: list });
  ok(a.status === 'done' && a.done === 4 && a.failed === 0 && a.moved === 135, 'alle gelöscht, 135 Mails verschoben', [a.status, a.done, a.failed, a.moved, a.errors]);
  ok((await inside('Trash')).length === 0 && !imap.getMailbox('Trash/Kunden') && !imap.getMailbox('Trash/Kunden/Meyer'), 'auch auf dem Mailserver');
  ok(count('Trash') === own + 135 && new Set(subjects('Trash')).size === own + 135, 'jede Mail liegt genau einmal im Papierkorb', count('Trash'));
  ok(imap.getMailbox('Trash').messages.filter((m) => m.flags.includes('\\Seen')).length >= 130 && imap.getMailbox('Trash').messages.filter((m) => !m.flags.includes('\\Seen')).length >= 5, 'gelesen bleibt gelesen, ungelesen ungelesen');
  ok((await call('GET', `/api/messages/Trash?${q}&pageSize=500`)).total === own + 135, 'und Hmelj zeigt sie dort');

  console.log('Mails nicht behalten');
  make('Trash/Weg', 4);
  await sync();
  const b = await run('Trash', { folders: ['Trash/Weg'], keepMail: false });
  ok(b.status === 'done' && !imap.getMailbox('Trash/Weg') && count('Trash') === own + 135, 'der Ordner ist mit seinen Mails weg, der Papierkorb unverändert', [b.status, count('Trash')]);

  console.log('Was sich nicht leeren lässt, bleibt');
  make('Trash/Oben', 1); make('Trash/Oben/Klemmt', 5); make('Trash/Fest', 1); make('Trash/Gut', 2);
  stuck.add('Trash/Oben/Klemmt'); kept.add('Trash/Fest');
  await sync();
  const c = await run('Trash', { folders: await inside('Trash') });
  ok(count('Trash/Oben/Klemmt') === 5, 'fünf Mails, die der Server nur angeblich verschoben hat, sind noch da', count('Trash/Oben/Klemmt'));
  ok(imap.getMailbox('Trash/Oben') && count('Trash/Oben') === 1, 'der Ordner darüber bleibt mit ihm stehen');
  ok(imap.getMailbox('Trash/Fest') && !imap.getMailbox('Trash/Gut'), 'einer, den der Server behält, hält die anderen nicht auf');
  ok(c.status === 'done' && c.done === 1 && c.failed === 3 && c.errors.length === 3 && c.errors.every((e) => e.what && e.message), 'die Aufgabe nennt jeden davon mit Grund', [c.status, c.done, c.failed, c.errors]);
  stuck.clear(); kept.clear();
  await call('POST', `/api/jobs/${c.id}/retry`);
  const d = await finish(c.id);
  ok(d.status === 'done' && d.done === 4 && d.failed === 0 && (await inside('Trash')).length === 0, '„Nochmal versuchen“ holt den Rest nach', [d.status, d.done, d.failed, d.errors]);
  ok(count('Trash') === own + 135 + 9, 'ohne eine Mail zu verlieren', count('Trash'));

  console.log('Nochmal versuchen, wenn sich inzwischen etwas geändert hat');
  make('Trash/A', 2); make('Trash/Fest', 1); make('Trash/Fest2', 1);
  kept.add('Trash/Fest'); kept.add('Trash/Fest2');
  await sync();
  const e1 = await run('Trash', { folders: ['Trash/A', 'Trash/Fest', 'Trash/Fest2'], keepMail: false });
  ok(e1.done === 1 && e1.failed === 2 && !imap.getMailbox('Trash/A'), 'einer ist weg, zwei bleiben', [e1.done, e1.failed]);
  kept.clear();
  make('Trash/A', 5); // ein anderer Ordner, der nur genauso heißt
  await call('PATCH', `/api/accounts/${acc.id}`, { archiveFolder: 'Trash/Fest2' });
  await sync();
  await call('POST', `/api/jobs/${e1.id}/retry`);
  const e2 = await finish(e1.id);
  ok(count('Trash/A') === 5, 'ein neuer Ordner gleichen Namens wird nicht angerührt', count('Trash/A'));
  ok(count('Trash/Fest2') === 1 && /special folder/.test(e2.errors?.[0]?.message), 'einer, der jetzt das Archiv ist, bleibt', [count('Trash/Fest2'), e2.errors]);
  ok(!imap.getMailbox('Trash/Fest') && e2.done === 2 && e2.failed === 1, 'der dritte geht', [e2.done, e2.failed]);
  await call('PATCH', `/api/accounts/${acc.id}`, { archiveFolder: 'Archive' });

  make('Trash/P', 1); make('Trash/P/Q', 1); kept.add('Trash/P');
  await sync();
  const p1 = await run('Trash', { folders: ['Trash/P', 'Trash/P/Q'] });
  kept.clear(); make('Trash/P/Q', 2);
  await call('POST', `/api/jobs/${p1.id}/retry`);
  const p2 = await finish(p1.id);
  ok(count('Trash/P/Q') === 2 && imap.getMailbox('Trash/P') && p2.failed === 1, 'liegt ein neuer Unterordner darin, bleibt auch der Ordner darüber', [p2.done, p2.failed]);

  console.log('Neustart mitten in der Aufgabe');
  const many = Array.from({ length: 8 }, (_, i) => `Trash/N${i}`);
  many.forEach((p) => make(p, 2));
  await sync();
  const had = count('Trash');
  let slow = 250;
  const plainMove = imap.getCommandHandler('UID MOVE');
  imap.setCommandHandler('UID MOVE', (...a) => { setTimeout(() => plainMove(...a), slow); });
  const n1 = await call('POST', `/api/folders/Trash/delete-subfolders?${q}`, { folders: many });
  while ((await call('GET', `/api/jobs/${n1.id}`)).done < 2) await sleep(30);
  await app.close();
  const midway = many.filter((p) => imap.getMailbox(p)).length;
  ok(midway > 3, 'der Server hört auf, solange noch Ordner da sind', midway);
  slow = 0;
  app = await startHmelj({ dataDir: dir, port });
  const n2 = await finish(n1.id);
  ok(n2.status === 'done' && n2.done === 8 && n2.failed === 0 && !many.some((p) => imap.getMailbox(p)), 'danach macht er von allein weiter bis zum Ende', [n2.status, n2.done, n2.failed, n2.errors]);
  ok(count('Trash') === had + 16, 'und jede Mail ist noch da, genau einmal', [count('Trash'), had + 16]);

  console.log('Im Zweifel nicht löschen');
  make('Trash/Zukunft'); imap.appendMessage('Trash/Zukunft', [], new Date('2038-01-01'), rawMail({ from: 'a@extern.example', to: USER, subject: 'Aus 2038' }));
  make('Trash/Stumm', 1);
  const status = imap.getCommandHandler('STATUS');
  let mute = '';
  imap.setCommandHandler('STATUS', (conn, parsed, data, cb) => {
    if (parsed.attributes?.[0]?.value !== mute) return status(conn, parsed, data, cb);
    conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'try later' }] }, 'STATUS', parsed, data);
    return cb();
  });
  await sync();
  mute = 'Trash/Stumm';
  const g = await run('Trash', { folders: ['Trash/Zukunft', 'Trash/Stumm'] });
  mute = '';
  ok(!imap.getMailbox('Trash/Zukunft') && subjects('Trash').includes('Aus 2038'), 'auch eine Mail mit einem Datum in der Zukunft wird mitgenommen');
  ok(!!imap.getMailbox('Trash/Stumm') && g.failed === 1, 'ohne Antwort, ob er leer ist, bleibt der Ordner', [g.done, g.failed, g.errors]);
  for (const n of [1, 2, 3]) { make(`Trash/K${n}`, 1); stuck.add(`Trash/K${n}`); }
  make('Trash/Zuletzt', 1);
  await sync();
  const h = await run('Trash', { folders: ['Trash/K1', 'Trash/K2', 'Trash/K3', 'Trash/Zuletzt'] });
  ok(!imap.getMailbox('Trash/Zuletzt') && h.done === 1 && h.failed === 3 && count('Trash/K1') === 1, 'drei, die sich nicht leeren lassen, halten den vierten nicht auf', [h.done, h.failed, h.status]);
  stuck.clear();

  console.log('Abgelehnt');
  await call('POST', `/api/folders?${q}`, { path: 'Archive/Sicher' });
  ok(/Inbox/.test(await refused(call('POST', `/api/folders/INBOX/delete-subfolders?${q}`, { folders: await inside('INBOX') }))), 'im Posteingang');
  ok(/no subfolders/.test(await refused(call('POST', `/api/folders/Archive/delete-subfolders?${q}`, {}))) && imap.getMailbox('Archive/Sicher'), 'ohne die Liste, die jemand bestätigt hat');
  await call('POST', '/api/logout');
  const guest = api(app.base);
  ok(await refused(guest('POST', `/api/folders/Archive/delete-subfolders?${q}`, { folders: ['Archive/Sicher'] })) !== '' && imap.getMailbox('Archive/Sicher'), 'ohne Anmeldung');
} catch (e) { fail++; console.log('  ✗ ' + (e.stack || e)); } finally {
  await app?.close?.(); await mock?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
