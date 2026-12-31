// Die Schnittstelle der Android-App durch den ganzen Server: erster Bezug, Änderungen,
// das Ereignis `changed` auf der Push-Verbindung, geteilte Konten, Neustart, neu angelegte
// Datenbank, und Mailinhalte in neutraler Fassung (server/appSync.js, `neutral` in
// server/index.js).
//
//   node --openssl-legacy-provider test/app-sync-e2e-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startHmelj, startImap, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startGmail, ALL } from './mock-gmail.mjs';
import { Phone } from './phone-model.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };

const USER = 'me@test.local', PASS = 'geheim';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-appsync-e2e-'));
const imap = await startImap({ user: USER, pass: PASS, storage: {
  INBOX: { messages: [] },
  '': { separator: '/', folders: {
    Sent: { 'special-use': '\\Sent', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] },
    Ablage: { messages: [], folders: { 2026: { messages: [] } } }, Leer: { messages: [] },
  } },
} });
const { server } = imap;
let n = 0;
const raw = (subject, { type = 'text/plain', body = 'Hallo' } = {}) => [
  'From: Absender <a@b.example>', `To: ${USER}`, `Subject: ${subject}`, `Date: ${new Date(1.75e12 + ++n * 6e4).toUTCString()}`, `Message-ID: <${n}@test.local>`,
  'MIME-Version: 1.0', `Content-Type: ${type}; charset=utf-8`, '', body, ''].join('\r\n');
const put = (folder, subject, opts, flags = []) => server.appendMessage(folder, flags, new Date(1.75e12 + n * 6e4), raw(subject, opts));

/** Die Push-Verbindung eines Geräts. */
async function listen(base, token) {
  const ctl = new AbortController(), events = [];
  const res = await fetch(`${base}/api/device/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  (async () => {
    let buf = '';
    try {
      for await (const c of res.body) {
        buf += Buffer.from(c).toString();
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          const f = buf.slice(0, i), e = /^event: (.*)$/m.exec(f)?.[1];
          if (e) events.push({ event: e, id: /^id: (.*)$/m.exec(f)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(f)[1]) });
        }
      }
    } catch { /* beendet */ }
  })();
  return { events, close: () => ctl.abort() };
}

let app, gmail;
try {
  const port = await freePort();
  app = await startHmelj({ dataDir: dir, port });
  const kevin = api(app.base), gast = api(app.base);
  await kevin('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
  await kevin('PATCH', '/api/admin/settings', { allowSignup: true });
  await gast('POST', '/api/signup', { username: 'gast', password: 'ein-passwort' });
  const asker = (call, id) => {
    const answer = async (p) => { try { return await p; } catch (e) { const m = /-> (\d+) (.*)$/s.exec(e.message); let body = {}; try { body = JSON.parse(m?.[2]); } catch { /* */ } throw Object.assign(e, { status: Number(m?.[1]) }, body); } };
    return {
      changes: (q) => answer(call('GET', `/api/changes?${new URLSearchParams({ account: id, ...Object.fromEntries(Object.entries(q).filter(([, v]) => v != null)) })}`)),
      rows: (b) => answer(call('POST', `/api/changes/rows?account=${id}`, b)),
    };
  };
  const refused = async (p) => { try { await p; return null; } catch (e) { return [e.status, e.code, e.reason].filter((x) => x !== undefined); } };

  for (let i = 0; i < 7; i++) put('INBOX', `Mail ${i}`);
  for (let i = 0; i < 5; i++) put('Ablage', `Alt ${i}`, {}, ['\\Seen']);
  put('Ablage/2026', 'Darunter'); put('Trash', 'Alter Kram');
  const imapOf = (p) => ({ host: '127.0.0.1', port: p, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false });
  const smtp = { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS };
  const acc = await kevin('POST', '/api/accounts', { type: 'imap', label: 'Test', email: USER, senderName: 'Me', imap: imapOf(imap.port), smtp, sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Ablage' });
  const q = `account=${acc.id}`;
  const sync = () => kevin('POST', `/api/sync-now?${q}`);
  const phone = new Phone(asker(kevin, acc.id));
  const subjects = (p) => phone.in(p).map((m) => m.subject).sort();
  const pulled = (fn, ms) => until(async () => { await phone.pull(); return fn(); }, ms);

  console.log('erster Bezug');
  await sync();
  await phone.full({ limit: 3 });
  ok(await pulled(() => phone.pending.length === 0), 'erst ist noch etwas zu lesen, dann nicht mehr', JSON.stringify(phone.pending));
  same([subjects('INBOX').length, subjects('Ablage').length, subjects('Ablage/2026'), subjects('Trash')], [7, 5, ['Darunter'], ['Alter Kram']], 'alle Mails aller Ordner, auch aus dem Papierkorb');
  ok(phone.in('Ablage').every((m) => m.seen && m.messageId) && phone.folders.get('INBOX').uidv && phone.folders.get('INBOX').countsUnread === true, 'mit Markierungen, Kennung und Nummerierung');
  const again = new Phone(asker(kevin, acc.id)); await again.full({ limit: 2, lose: () => Math.random() < 0.3 });
  same([again.mails.size, again.resyncs], [phone.mails.size, 0], 'ein zweites Handy, dem Seiten verloren gehen');

  console.log('\ndas Ereignis changed');
  const device = await kevin('POST', '/api/push/devices', { installId: 'pixel', name: 'Pixel' });
  await kevin('PUT', '/api/settings', { quietHoursEnabled: true });
  await kevin('POST', `/api/accounts/${acc.id}/folder-mute`, { folder: 'INBOX', until: Date.now() + 3600e3 });
  let line = await listen(app.base, device.token);
  const told = () => line.events.filter((e) => e.event === 'changed');
  ok(await until(() => told().length), 'gleich nach dem Verbinden: der Stand jedes Kontos');
  await phone.pull();
  ok(await until(() => told().at(-1).data.cursor === phone.cursor), 'und daran sieht die App, dass ihr nichts fehlt', JSON.stringify([told().at(-1), phone.cursor]));
  same(Object.keys(told()[0].data), ['account', 'cursor'], 'sonst steht nichts darin');
  await sleep(3200); // die Drossel
  let count = told().length;
  put('INBOX', 'Neu und stumm'); await sync();
  ok(await until(() => told().length > count, 5000), 'neue Mail in einem stummen Ordner: das Ereignis kommt trotzdem');
  ok(told().every((e) => e.data.account === acc.id && e.id === undefined), 'mit dem Konto, ohne Nummer im Verlauf der Benachrichtigungen');
  ok(!line.events.some((e) => e.event === 'notify'), 'und es bleibt still');
  await phone.pull(); ok(subjects('INBOX').includes('Neu und stumm'), 'die App holt sie ab');
  await sleep(3200); count = told().length;
  const uid = phone.in('INBOX')[0].uid;
  const t0 = Date.now();
  await kevin('POST', `/api/messages/INBOX/flags?${q}`, { uids: [uid], add: ['\\Flagged'] });
  ok(await until(() => told().length > count, 5000), `am Desktop markiert: nach ${Date.now() - t0} ms gemeldet`);
  same((await phone.pull()).rows.map((r) => [r.uid, r.flagged]), [[uid, true]], 'und genau diese Zeile kommt');
  for (const p of [`/api/changes?${q}`, `/api/folders?${q}`]) {
    same((await fetch(app.base + p, { headers: { authorization: `Bearer ${device.token}` } })).status, 401, `der Geräte-Token darf ${p.split('?')[0]} nicht`);
  }

  console.log('\nverschieben, umbenennen, neu nummerieren');
  await kevin('POST', `/api/messages/INBOX/move?${q}`, { uids: [uid], target: 'Leer' });
  const mid = phone.mails.get(`INBOX\0${uid}`).messageId;
  ok(await pulled(() => phone.in('Leer').some((m) => m.messageId === mid) && !phone.mails.has(`INBOX\0${uid}`)), 'verschoben: im neuen Ordner an der Message-ID zu erkennen');
  // Die Ordnerliste kommt langsam. Fragt die App dazwischen, darf sie nichts wegwerfen.
  const lists = ['LIST', 'LSUB'].map((c) => [c, server.getCommandHandler(c)]);
  for (const [c, real] of lists) if (real) server.setCommandHandler(c, (...a) => { setTimeout(() => real(...a), 1500); });
  const naming = kevin('POST', `/api/folders/Ablage/rename?${q}`, { newPath: 'Archiv' });
  let early = 0;
  ok(await until(async () => { await phone.pull(); early++; return phone.folders.has('Archiv'); }, 10000), 'umbenannt: der neue Name kommt vor der Ordnerliste', `${early} Abrufe`);
  same([subjects('Archiv').length, subjects('Archiv/2026')], [5, ['Darunter']], 'und in diesem Moment fehlt der App keine Mail');
  await naming;
  for (const [c, real] of lists) if (real) server.setCommandHandler(c, real);
  await phone.pull();
  same([subjects('Archiv').length, subjects('Archiv/2026'), phone.folders.has('Ablage'), phone.folders.has('Archiv/2026')], [5, ['Darunter'], false, true], 'umbenannt: Mails und Unterordner sind sofort unter dem neuen Namen da');
  ok(await pulled(() => !phone.pending.length && phone.in('Archiv').length === 5 && [...phone.mails.values()].every((m) => m.sure)), 'und werden bestätigt', JSON.stringify(phone.pending));
  const box = server.getMailbox('Archiv');
  box.uidvalidity = 4711; box.messages.forEach((m) => { m.uid += 50; }); box.uidnext += 50;
  put('Archiv', 'Nach dem Umzug');
  ok(await until(async () => { await sync(); await phone.pull(); return phone.in('Archiv').length === 6 && !phone.pending.length; }, 30000), 'neu nummeriert: danach stimmen die Nummern', JSON.stringify([phone.in('Archiv').map((m) => m.uid), phone.pending]));
  ok(phone.folders.get('Archiv').uidv === '4711' && phone.in('Archiv').every((m) => m.uid > 50), 'mit der neuen Nummerierung', JSON.stringify([phone.folders.get('Archiv').uidv, phone.in('Archiv').map((m) => m.uid)]));
  await kevin('POST', `/api/folders/Leer/empty?${q}`, {});
  await phone.pull(); ok(!phone.in('Leer').length, 'geleert');
  await kevin('DELETE', `/api/folders/Leer?${q}`);
  await phone.pull(); ok(!phone.folders.has('Leer'), 'und gelöscht');

  console.log('\ngeteiltes Konto');
  same(await refused(asker(gast, acc.id).changes({})), [404, 'account-gone'], 'ohne Freigabe nichts');
  await kevin('POST', `/api/accounts/${acc.id}/share`, { username: 'gast' });
  const other = new Phone(asker(gast, acc.id)); await other.full();
  same(other.mails.size, phone.mails.size, 'mit Freigabe alles');
  const gdev = await gast('POST', '/api/push/devices', { installId: 'gast', name: 'Gast' });
  const gline = await listen(app.base, gdev.token);
  ok(await until(() => gline.events.some((e) => e.event === 'changed' && e.data.account === acc.id)), 'auch das Ereignis');
  const gid = (await kevin('GET', '/api/admin/users')).find((u) => u.username === 'gast').id;
  await kevin('DELETE', `/api/accounts/${acc.id}/share/${gid}`);
  same(await refused(other.ask.changes({ since: other.cursor })), [404, 'account-gone'], 'entzogen: nichts mehr, und eindeutig gesagt');
  await sleep(3200); const g0 = gline.events.length;
  await kevin('POST', `/api/messages/INBOX/flags?${q}`, { uids: [phone.in('INBOX')[0].uid], add: ['\\Flagged'] });
  await until(() => told().length > count + 1, 4000); await sleep(300);
  same(gline.events.length, g0, 'und kein Ereignis mehr'); gline.close();

  console.log('\nInhalte in neutraler Fassung');
  const evil = `<html><head><style>
    .a { background: url(https://img.example/css.png?a=1&b=2) }
    .b { background-image: image-set("https://img.example/set.png" 1x) }
    .c { background: \\75rl("//ohne.example/x.png") } .d { background: url('data:image/png;base64,AAAA') }
    .e { background: url(hmelj-remote:javascript:alert(1)) } .f { background: url(hmelj-rehmelj-remote:mote:https://fremd.example/f.png) }
    .g { background: url('https://img.example/q?x=\\\\') } @import url(https://img.example/import.css);</style></head>
    <body onload="alert(1)"><script>alert(2)</script>
    <img src="https://img.example/a.png?x=1&amp;y=2" width="10" class="logo" alt="Logo" onerror="alert(3)" srcset="https://img.example/a.png 1x, https://img.example/a2.png 2x">
    <img src=" //ohne.example/b.png"><img src="https://user:pw@img.example/c.png"><img src="cid:bild@x">
    <img src="hmelj-remote:https://fremd.example/m.png" alt="m"><img src="hmelj-remote&#58;javascript:alert(4)">
    <table background="https://img.example/bg.png"><tr><td style="background:url(&quot;https://img.example/td.png&quot;)">x</td></tr></table>
    <a href="https://ziel.example/">Link</a><a href="javascript:alert(5)">böse</a></body></html>`;
  put('INBOX', 'Mit Bildern', { type: 'text/html', body: evil.replace(/\n/g, '\r\n') }); await sync();
  await pulled(() => subjects('INBOX').includes('Mit Bildern'));
  const html = phone.in('INBOX').find((m) => m.subject === 'Mit Bildern').uid;
  const bodies = (body) => kevin('POST', `/api/messages/INBOX/bodies?${q}`, { uids: [html], ...body });
  const setting = (externalImages) => kevin('PUT', '/api/settings', { externalImages });
  await setting('never');
  const usual = (await bodies({})).messages[0];
  const neutral = (await bodies({ neutral: true })).messages[0], h = neutral.html;
  ok(!/https?:\/\/img\.example/.test(usual.html.replace(/data-blocked-src="[^"]*"/g, '')) && usual.html.includes('class="blocked-image"') && !usual.html.includes('hmelj-remote:https'), 'ohne den Wunsch bleibt alles, wie es war');
  const marked = [...h.replace(/&quot;/g, '"').matchAll(/hmelj-remote:(https:\/\/[^"\s]*)/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  for (const u of ['css.png?a=1&b=2', 'set.png', 'a.png?x=1&y=2', 'a2.png', 'c.png', 'bg.png', 'td.png'].map((x) => `https://img.example/${x}`).concat('https://ohne.example/x.png', 'https://ohne.example/b.png')) ok(marked.includes(u), `gesperrt und vollständig: ${u}`, JSON.stringify(marked));
  const loads = h.replace(/hmelj-remote:https?:\/\/[^"\s]*/g, '').replace(/<a [^>]*>/g, '');
  ok(!/https?:|\/\/[a-z]+\.example/i.test(loads), 'keine Adresse im Netz ohne Kennzeichen', loads.match(/.{30}(https?:|\/\/).{30}/)?.[0]);
  same(marked.filter((u) => /fremd/.test(u)), ['https://fremd.example/m.png'], 'ein Kennzeichen aus der Mail selbst zählt nicht: Dahinter steht eine Adresse wie jede andere, oder nichts Brauchbares');
  ok(!/javascript/i.test(h.replace(/<a [^>]*>/g, '')), 'und sie schleusen nichts ein', h.match(/.{20}javascript.{20}/i)?.[0]);
  ok(!/hmelj-remote:(?!https?:\/\/)/.test(h), 'hinter jedem Kennzeichen steht eine Adresse im Netz', h.match(/hmelj-remote:.{20}/)?.[0]);
  ok(!/<script|onload|onerror|javascript:|@import/i.test(h), 'gegen Skripte so streng wie immer', h.match(/<script|onload|onerror|javascript:|@import/i)?.[0]);
  ok(h.includes('src="cid:bild@x"') && !h.includes('/api/message/'), 'eingebettete Bilder behalten ihre Kennung');
  ok(/<img[^>]*class="logo"/.test(h) && /<img[^>]*alt="Logo"/.test(h) && h.includes('url("data:image/png\\00003b base64,AAAA")'), 'Klasse, Text und eingebettete Daten bleiben');
  ok(h.includes('url("hmelj-remote:https://img.example/q?x=/")'), 'ein Schrägstrich am Ende beendet keine Zeichenkette');
  ok(neutral.blockedRemote > 8 && neutral.messageId === '<' + n + '@test.local>', 'gezählt, mit Message-ID', `${neutral.blockedRemote} ${neutral.messageId}`);
  same(phone.in('INBOX').find((m) => m.uid === html).messageId, neutral.messageId.slice(1, -1), 'die ist dieselbe wie in der Zeile, dort ohne Klammern');
  // So schaltet die App einen Host frei: reine Textersetzung.
  const opened = h.replace(/hmelj-remote:(https?:\/\/)([^/:?#"'&)\s]+)/g, (m, scheme, host) => (host === 'img.example' ? scheme + host : m));
  ok(opened.includes('src="https://img.example/a.png?x=1&amp;y=2"') && !opened.includes('hmelj-remote:https://img.example') && opened.includes('src="hmelj-remote:https://ohne.example/b.png"'), 'ein Host lässt sich freischalten, der Rest bleibt gesperrt');
  await setting('always');
  same((await bodies({ neutral: true, whole: true })).messages[0].html, h, 'unabhängig von der Bilder-Regel, auch mit whole');
  ok((await bodies({})).messages[0].html.includes('src="https://img.example/a.png'), 'die Weboberfläche folgt ihr weiter');

  console.log('\nNeustart, Datenbank neu angelegt');
  await phone.pull(); const cursor = phone.cursor;
  line.close(); app.close(); await sleep(300);
  app = await startHmelj({ dataDir: dir, port });
  same((await phone.ask.changes({ since: cursor })).cursor.split('.')[0], cursor.split('.')[0], 'nach einem Neustart gilt der Stand weiter');
  app.close(); await sleep(300);
  for (const f of fs.readdirSync(dir)) if (f.startsWith('cache.sqlite')) fs.rmSync(path.join(dir, f));
  app = await startHmelj({ dataDir: dir, port });
  same(await refused(phone.ask.changes({ since: cursor })), [409, 'resync', 'database'], 'neu angelegt: der Server sagt es');
  const held = phone.mails.size;
  await phone.pull();
  // Wie weit er nach dem Start schon wieder ist, hängt vom Rechner ab.
  ok(phone.resyncs === 1 && phone.mails.size === held, 'solange er noch nicht alles kennt, verliert das Handy nichts', JSON.stringify([phone.ready, phone.resyncs, phone.pending, phone.mails.size, held]));
  await sync();
  ok(await pulled(() => phone.ready && !phone.pending.length && phone.mails.size === held), 'nach dem Abgleich ist wieder alles da', `${phone.mails.size}/${held}`);

  console.log('\nGmail');
  gmail = await startGmail({ user: USER, pass: PASS });
  gmail.server.appendMessage(ALL, [], new Date(1.76e12), raw('Rechnung'));
  gmail.server.appendMessage('Archiv/Rechnungen', [], new Date(1.76e12), String(gmail.server.getMailbox(ALL).messages[0].raw));
  const g = await kevin('POST', '/api/accounts', { type: 'imap', label: 'G', email: USER, senderName: 'Me', imap: imapOf(gmail.port), smtp, sentFolder: '[Gmail]/Gesendet', trashFolder: '[Gmail]/Papierkorb', archiveFolder: 'Archiv' });
  await kevin('POST', `/api/sync-now?account=${g.id}`);
  const gp = new Phone(asker(kevin, g.id)); await gp.full();
  ok(await until(async () => { await gp.pull(); return gp.in(ALL)[0]?.labels; }), 'die Labels kommen nach');
  same(gp.in(ALL).map((m) => [m.subject, m.labels]), [['Rechnung', ['Archiv/Rechnungen']]], 'mit der Zeile in „Alle Nachrichten“');
} catch (e) { fail++; console.error(e); console.error(app?.out?.slice(-10).join('')); }

app?.close(); await gmail?.close?.(); await imap.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
