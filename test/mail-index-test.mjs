// Das Suchverzeichnis (server/mailIndex.js) und die Suche in Teilen
// (server/index.js#streamable), durch den ganzen Server gegen ein Mock-Postfach.
//
// Zwischen Hmelj und dem Postfach sitzt ein Zwischenstecker, der jeden
// SEARCH-Befehl zählt und auf Wunsch aufhält: So zeigt sich, ob eine Suche den
// Mailserver überhaupt noch braucht und was passiert, wenn der sich Zeit lässt.
//
//   node test/mail-index-test.mjs
import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { startMockMail } from './mock-mail-server.js';
import { startHmelj, api, freePort, rawMail, sleep } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-mail-index-'));
const USER = 'alex@privat.example';
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(100); } };

/** Leitet weiter; TEXT-/BODY-/SUBJECT-Suchen werden gezählt und um `delay` ms verzögert. */
async function startTap(target) {
  const tap = { searches: 0, delay: 0, cut: 0 };
  const open = new Set();
  const server = net.createServer((a) => {
    const b = net.connect(target, '127.0.0.1');
    open.add(a); open.add(b);
    let queue = Promise.resolve();
    let held = false;
    a.on('data', (d) => {
      const hit = / SEARCH .*(TEXT|BODY|SUBJECT|FROM) /i.test(d.toString('latin1'));
      if (hit) { tap.searches++; held = tap.delay > 0; }
      queue = queue.then(async () => { if (hit && tap.delay) { await sleep(tap.delay); held = false; } if (!b.destroyed) b.write(d); });
    });
    b.on('data', (d) => { if (!a.destroyed) a.write(d); });
    a.on('close', () => { if (held) tap.cut++; b.destroy(); open.delete(a); });
    b.on('close', () => { a.destroy(); open.delete(b); });
    a.on('error', () => {}); b.on('error', () => {});
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(tap, { port: server.address().port, close: () => { for (const s of open) s.destroy(); server.close(); } });
}

let mock; let tap; let app; let direct;
try {
  const smtpPort = await freePort();
  mock = await startMockMail({ imapPort: await freePort(), smtpPort, host: '127.0.0.1', mailbox: 'privat', users: { [USER]: { password: 'x' } }, insecureSmtp: true, smtpLog: () => {} });
  const imapPort = mock.imap.server.address().port;
  tap = await startTap(imapPort);
  app = await startHmelj({ dataDir: dir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'privat', email: USER, senderName: 'x',
    imap: { host: '127.0.0.1', port: tap.port, secure: false, user: USER, pass: 'x', tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: 'x' },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive',
  });
  const A = `account=${encodeURIComponent(acc.id)}`;
  const sync = () => call('POST', `/api/sync-now?${A}`);
  const url = (q, extra = '') => `/api/messages/INBOX?${A}&pageSize=100&q=${encodeURIComponent(q)}${extra}`;
  const find = (q, extra) => call('GET', url(q, extra));
  const subjects = (r) => r.messages.map((m) => `${m.folder || 'INBOX'}|${m.subject}`).sort();

  direct = new ImapFlow({ host: '127.0.0.1', port: imapPort, secure: false, auth: { user: USER, pass: 'x' }, logger: false });
  direct.on('error', () => {});
  await direct.connect();
  const put = (folder, subject, extra = {}, flags = []) => direct.append(folder, rawMail({ from: `=?UTF-8?B?${Buffer.from('Überwachung').toString('base64')}?= <wache@extern.example>`, to: USER, subject, ...extra }), flags, extra.date);

  console.log('Aufbau');
  await put('Archive', 'Zugspitze im Archiv', { date: new Date(Date.now() - 900 * 864e5), body: 'Geheimwort Murmeltier' });
  await sync();
  ok(await until(async () => { const r = await find('subject:Zugspitze in:all'); return r.total === 1 && !r.indexing; }), 'nach dem ersten Abgleich steht das Verzeichnis');

  console.log('Ohne den Mailserver');
  tap.searches = 0;
  const hit = await find('subject:zugspitze in:all');
  ok(hit.total === 1 && hit.messages[0].folder === 'Archive' && hit.scope === 'folders', 'eine 900 Tage alte Mail im Archiv', JSON.stringify(subjects(hit)));
  ok((await find('from:ÜBERWACHUNG in:archive')).total === 1, 'Umlaut im Absender, groß geschrieben');
  const none = await find('gibtesnicht');
  ok(none.total === 0 && none.scope === 'folder-headers', 'kein Treffer ist auch eine Antwort', none.scope);
  const all = await call('GET', `/api/unified/inbox?q=${encodeURIComponent('zugspitze')}`);
  ok(all.total === 1 && all.scope === 'headers', 'auch in der Ansicht über alle Konten', `${all.total} ${all.scope}`);
  ok(tap.searches === 0, 'und der Mailserver wurde nie gefragt', String(tap.searches));

  console.log('Bleibt auf Stand');
  await put('INBOX', 'Watzmann neu'); await sync();
  ok(await until(async () => (await find('watzmann')).total === 1), 'eine neue Mail');
  await put('Archive/2026', 'Hochkalter abgelegt'); await sync();
  ok(await until(async () => (await find('subject:hochkalter in:all')).total === 1), 'eine neue Mail in einem Ordner, den der Abgleich nicht liest');
  const uid = (await find('watzmann')).messages[0].uid;
  await call('POST', `/api/messages/INBOX/move?${A}`, { uids: [uid], target: 'Archive' });
  ok((await find('watzmann')).total === 0, 'verschoben: im alten Ordner sofort weg');
  ok(await until(async () => subjects(await find('subject:watzmann in:all'))[0] === 'Archive|Watzmann neu', 8000), 'und kurz darauf im neuen, ohne weiteren Abgleich', JSON.stringify(subjects(await find('subject:watzmann in:all'))));
  await direct.mailboxOpen('Archive/2026');
  await direct.messageDelete({ subject: 'Hochkalter' }); await direct.mailboxClose(); await sync();
  ok(await until(async () => (await find('subject:hochkalter in:all')).total === 0), 'woanders gelöscht: weg');
  ok(tap.searches === 0, 'immer noch ohne Suche beim Mailserver', String(tap.searches));

  console.log('Im ganzen Postfach, wie das Suchfeld fragt');
  const wide = await find('zugspitze', '&scope=mailbox');
  ok(wide.total === 1 && wide.scope === 'mailbox' && wide.messages[0].folder === 'Archive', 'vom Posteingang aus: die Mail im Archiv', JSON.stringify([wide.scope, subjects(wide)]));
  ok((await find('zugspitze')).total === 0, 'auf den Ordner begrenzt: nicht');
  const over = await call('GET', `/api/unified/inbox?scope=mailbox&q=zugspitze`);
  ok(over.total === 1 && over.scope === 'mailbox' && over.unified === true, 'auch über alle Konten', `${over.total} ${over.scope}`);
  await put('Trash', 'Kehlstein weggeworfen'); await sync();
  ok(await until(async () => (await find('subject:kehlstein in:trash')).total === 1), 'eine Mail im Papierkorb');
  ok((await find('kehlstein', '&scope=mailbox')).total === 0, 'die findet die Suche von woanders nicht');
  const bin = await call('GET', `/api/messages/Trash?${A}&q=kehlstein&scope=mailbox`);
  ok(bin.total === 1 && bin.scope === 'folder-headers', 'vom Papierkorb aus schon', `${bin.total} ${bin.scope}`);
  ok(tap.searches === 0, 'alles ohne Suche beim Mailserver', String(tap.searches));

  console.log('Ein neuer Ordner hält die Suche nicht auf');
  await call('POST', `/api/folders?${A}`, { path: 'Archive/Kinoheld' });
  const during = await find('zugspitze', '&scope=mailbox');
  ok(during.total === 1 && during.scope === 'mailbox', 'gleich nach dem Anlegen: weiter im ganzen Postfach', JSON.stringify([during.scope, subjects(during)]));
  ok(during.indexing?.done === during.indexing?.of - 1, 'und sie sagt, dass einer noch fehlt', JSON.stringify(during.indexing));
  await put('Archive/Kinoheld', 'Buchung Kinokarten');
  const fresh = await find('kinokarten', '&scope=mailbox');
  ok(fresh.total === 1 && fresh.messages[0].folder === 'Archive/Kinoheld', 'was darin liegt, sagt der Mailserver', JSON.stringify(subjects(fresh)));
  const freshAll = await call('GET', '/api/unified/inbox?scope=mailbox&q=kinokarten');
  ok(freshAll.total === 1 && freshAll.scope === 'mailbox', 'auch über alle Konten', `${freshAll.total} ${freshAll.scope}`);
  ok(await until(async () => { const r = await find('kinokarten', '&scope=mailbox'); return r.total === 1 && !r.indexing; }, 8000), 'kurz darauf steht er im Verzeichnis, ohne Abgleich');
  const two = await find('a', '&scope=mailbox');
  ok(new Set(two.messages.map((m) => m.folder)).size > 1 && two.messages.every((m) => m.account?.id === acc.id), 'Treffer aus mehreren Ordnern tragen Ordner und Konto', JSON.stringify(subjects(two)));

  console.log('Eine Liste reicht bis zur ältesten Mail');
  await call('PUT', '/api/settings', { syncBackfillLimit: 50 });
  await direct.mailboxCreate('Vereine');
  for (let i = 0; i < 70; i++) await put('Vereine', `Rundbrief ${i}`, { date: new Date(Date.now() - (i + 1) * 864e5) });
  await sync();
  const list = (extra = '') => call('GET', `/api/messages/Vereine?${A}&pageSize=30${extra}`);
  ok(await until(async () => (await list()).total === 70), 'auch über den Zwischenspeicher hinaus', String((await list()).total));
  const parts70 = await Promise.all([1, 2, 3].map((n) => list(`&page=${n}`)));
  const seen = parts70.flatMap((r) => r.messages.map((m) => m.subject));
  ok(seen.length === 70 && new Set(seen).size === 70 && seen[0] === 'Rundbrief 0' && seen[69] === 'Rundbrief 69', 'Stück für Stück, jede genau einmal', `${seen.length} ${seen[0]} ${seen[69]}`);
  const inbox70 = async () => (await call('GET', '/api/unified/inbox?pageSize=200')).messages.filter((m) => /Rundbrief/.test(m.subject)).length;
  ok(await inbox70() === 70, 'und in „Alle Posteingänge“', String(await inbox70()));
  await direct.mailboxOpen('Vereine'); await direct.messageDelete({ subject: 'Rundbrief 69' }); await direct.mailboxClose(); await sync();
  ok(await until(async () => (await list()).total === 69), 'eine alte, woanders gelöschte Mail verschwindet', String((await list()).total));

  console.log('Ein Ordner mit seinen Unterordnern');
  await direct.mailboxCreate('Archive/Kunden'); await direct.mailboxCreate('Archive/Kunden/Meyer'); await direct.mailboxCreate('Archivar');
  await put('Archive/Kunden/Meyer', 'Meyer neu', { date: new Date(Date.now() - 2 * 864e5) });
  await put('Archive/Kunden/Meyer', 'Meyer alt', { date: new Date(Date.now() - 800 * 864e5) }, ['\\Seen', '\\Flagged']);
  await put('Archivar', 'Gehört nicht dazu');
  await sync();
  const tree = (extra = '') => call('GET', `/api/messages/Archive?${A}&pageSize=100&sub=1${extra}`);
  ok(await until(async () => { const r = await find('subject:meyer in:all'); return r.total === 2 && !r.indexing; }), 'das Verzeichnis hat auch die Unterordner');
  tap.searches = 0;
  const whole = await tree();
  const inTree = new Set(whole.messages.map((m) => m.folder));
  ok(whole.scope === 'subfolders' && whole.total === whole.messages.length && inTree.has('Archive') && inTree.has('Archive/Kinoheld') && inTree.has('Archive/Kunden/Meyer')
    && [...inTree].every((f) => f === 'Archive' || f.startsWith('Archive/')), 'das Archiv mit allen Ebenen, und sonst nichts', JSON.stringify([...inTree]));
  const single = await call('GET', `/api/messages/Archive?${A}&pageSize=100`);
  ok(single.messages.every((m) => !m.folder || m.folder === 'Archive') && single.total < whole.total, 'ohne den Schalter nur der Ordner selbst', `${single.total} ${whole.total}`);
  const dates = whole.messages.map((m) => +new Date(m.date));
  ok(dates.every((d, i) => !i || d <= dates[i - 1]), 'das Neueste zuerst, über die Ordner hinweg');
  ok(whole.messages.every((m) => m.account?.id === acc.id && m.folder), 'jede Zeile nennt Ordner und Konto');
  const paged = [];
  for (let n = 1; n <= Math.ceil(whole.total / 2); n++) paged.push(...(await call('GET', `/api/messages/Archive?${A}&pageSize=2&sub=1&page=${n}`)).messages);
  ok(JSON.stringify(subjects({ messages: paged })) === JSON.stringify(subjects(whole)), 'seitenweise jede genau einmal', String(paged.length));
  const bySubject = (await tree('&sort=subject&dir=asc')).messages.map((m) => m.subject);
  ok(bySubject.length === whole.total && bySubject.indexOf('Meyer alt') < bySubject.indexOf('Meyer neu') && bySubject.indexOf('Meyer neu') < bySubject.indexOf('Zugspitze im Archiv'), 'nach Betreff sortiert', JSON.stringify(bySubject));
  const starred = await tree('&flagged=1'); const unread = await tree('&unread=1');
  ok(starred.messages.some((m) => m.subject === 'Meyer alt') && starred.messages.every((m) => m.flagged), 'nur markierte');
  ok(unread.messages.some((m) => m.subject === 'Meyer neu') && unread.messages.every((m) => !m.seen), 'nur ungelesene');
  const meyer = await tree('&q=meyer');
  ok(meyer.total === 2 && meyer.scope === 'subfolders', 'die Suche darin', `${meyer.total} ${meyer.scope}`);
  ok(tap.searches === 0, 'alles ohne Suche beim Mailserver', String(tap.searches));
  const inText = await tree('&q=body:murmeltier');
  ok(inText.total === 1 && inText.messages[0].folder === 'Archive', 'im Text der Mails sucht der Mailserver', JSON.stringify(subjects(inText)));
  await call('POST', `/api/folders?${A}`, { path: 'Archive/Frisch' });
  await put('Archive/Frisch', 'Gerade abgelegt');
  const early = await tree();
  ok(early.total === whole.total + 1 && early.messages.some((m) => m.folder === 'Archive/Frisch'), 'ein ganz neuer Unterordner fehlt nicht', `${early.total} ${whole.total}`);

  console.log('Im Text der Mails, in Teilen');
  const stream = async (q, extra = '', signal) => {
    const res = await fetch(app.base + url(q, `${extra}&stream=1`), { headers: { cookie: call.cookie?.() || call.jar || '' }, signal });
    const at = Date.now(); const lines = []; let rest = '';
    for await (const c of res.body) {
      rest += Buffer.from(c).toString('utf8'); const l = rest.split('\n'); rest = l.pop();
      for (const x of l) if (x.trim()) lines.push({ at: Date.now() - at, ...JSON.parse(x) });
    }
    if (rest.trim()) lines.push(JSON.parse(rest));
    return { type: res.headers.get('content-type'), lines };
  };
  const quick = await stream('murmeltier in:archive', '&scope=account');
  ok(/application\/json/.test(quick.type) && quick.lines[0].total === 1, 'eine schnelle Antwort bleibt gewöhnliches JSON', `${quick.type} ${JSON.stringify(quick.lines[0]).slice(0, 120)}`);
  tap.delay = 400;
  const slow = await stream('zugspitze', '&scope=account');
  const parts = slow.lines.filter((l) => l.partial); const end = slow.lines.at(-1);
  ok(/ndjson/.test(slow.type) && parts.length >= 1 && !end.partial, 'eine langsame kommt in Teilen', `${slow.type} ${slow.lines.length}`);
  ok(parts[0]?.messages.some((m) => m.subject === 'Zugspitze im Archiv'), 'der Treffer aus dem Verzeichnis steht schon im ersten Teil');
  ok(parts.every((p) => p.progress.of > 5) && parts.at(-1).progress.done > parts[0].progress.done, 'mit Fortschritt', JSON.stringify(parts.map((p) => p.progress)));
  ok(end.total === 1 && end.scope === 'account' && !end.notAnswered, 'am Ende dasselbe Ergebnis, nicht doppelt', JSON.stringify([end.total, end.scope, end.notAnswered]));

  console.log('Abgebrochen');
  tap.delay = 3000; tap.searches = 0; tap.cut = 0;
  const ctl = new AbortController();
  const gone = stream('murmeltier', '&scope=account', ctl.signal).catch(() => 'weg');
  ok(await until(() => tap.searches === 2, 2500), 'zwei Ordner zugleich, auf eigenen Verbindungen', String(tap.searches));
  const open = Date.now();
  await call('GET', `/api/message/INBOX/${(await call('GET', `/api/messages/INBOX?${A}`)).messages[0].uid}?${A}`);
  ok(Date.now() - open < 2000, 'eine Mail lässt sich dabei öffnen', `${Date.now() - open}ms`);
  ctl.abort(); await gone;
  ok(await until(() => tap.cut === 2, 1500), 'legt der Browser auf, endet die Suche beim Mailserver', String(tap.cut));
  await sleep(3500);
  ok(tap.searches === 2, 'und fragt keine weiteren Ordner', String(tap.searches));
  tap.delay = 0;
  ok((await find('murmeltier', '&scope=account')).total === 1, 'die nächste Suche geht wieder');
} catch (e) { fail++; console.log('  ✗ abgebrochen: ' + (e.stack || e.message)); } finally {
  try { await direct?.logout(); } catch { /* schon zu */ }
  await app?.stop?.(); await app?.close?.(); tap?.close(); await mock?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
