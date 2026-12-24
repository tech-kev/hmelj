// Die Suche mit Operatoren durch den ganzen Server: Routen, Cache und
// IMAP-Livesuche gegen drei Mock-Postfächer.
//
// Was herauskommen muss, wird aus den Rohdaten der Postfächer berechnet, mit
// einem eigenen Parser und ohne Code der Suche.
//
//   node test/search-e2e-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { simpleParser } from 'mailparser';
import { startMockMail, seedMailbox } from './mock-mail-server.js';
import { startHmelj, api, freePort } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-search-e2e-'));
const ACCOUNTS = [['privat', 'alex@privat.example'], ['arbeit', 'alex@firma.example'], ['verein', 'kasse@sv.example']];

/** Dieselben Mails, wie sie auf den Mock-Servern liegen, selbst gelesen. */
async function readMailboxes() {
  const out = [];
  for (const [profile] of ACCOUNTS) {
    const raw = [];
    seedMailbox({ getMailbox: () => ({}), createMailbox() {}, appendMessage: (folder, flags, date, mail) => raw.push({ folder, flags, mail }) }, profile);
    for (const r of raw) {
      const p = await simpleParser(r.mail);
      const names = (a) => (a?.value || []).map((v) => `${v.name} ${v.address}`).join(' ').toLowerCase();
      out.push({
        account: profile, subject: p.subject, from: names(p.from), to: names(p.to), date: p.date.getTime(), size: r.mail.length, text: (p.text || '').toLowerCase(),
        folder: r.folder.replace(/&([^-]+)-/g, (_, b) => Buffer.from(b.replace(/,/g, '/'), 'base64').swap16().toString('utf16le')),
        seen: r.flags.includes('\\Seen'), starred: r.flags.includes('\\Flagged'), files: p.attachments.map((a) => a.filename.toLowerCase()),
      });
    }
  }
  return out;
}

const mocks = [];
let app;
try {
  const all = await readMailboxes();
  const smtpPort = await freePort();
  for (const [i, [mailbox, email]] of ACCOUNTS.entries()) {
    mocks.push(await startMockMail({ imapPort: await freePort(), smtpPort: i ? await freePort() : smtpPort, host: '127.0.0.1', mailbox, users: { [email]: { password: 'x' } }, insecureSmtp: true, smtpLog: () => {} }));
  }
  app = await startHmelj({ dataDir: dir, port: await freePort() });
  const call = api(app.base);
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const ids = {};
  for (const [i, [label, email]] of ACCOUNTS.entries()) {
    const acc = await call('POST', '/api/accounts', {
      type: 'imap', label, email, senderName: 'x',
      imap: { host: '127.0.0.1', port: mocks[i].imap.server.address().port, secure: false, user: email, pass: 'x', tlsRejectUnauthorized: false },
      smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: email, pass: 'x' },
      sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive',
    });
    ids[label] = acc.id;
    for (let n = 0; n < 2; n++) await call('POST', `/api/sync-now?account=${encodeURIComponent(acc.id)}`);
  }

  const TZ = 'Europe/Berlin';
  const search = (q, { account = null, folder = 'INBOX', extra = '' } = {}) => call('GET', (account ? `/api/messages/${encodeURIComponent(folder)}?account=${encodeURIComponent(ids[account])}&` : '/api/unified/inbox?')
    + `pageSize=100&tz=${encodeURIComponent(TZ)}&q=${encodeURIComponent(q)}${extra}`);
  const line = (m) => `${m.folder}|${m.subject}`;
  const check = async (name, q, want, opts = {}) => {
    const r = await search(q, opts);
    const got = r.messages.map((m) => line({ folder: m.folder || opts.folder || 'INBOX', subject: m.subject })).sort();
    const exp = all.filter((m) => (!opts.account || m.account === opts.account) && want(m)).map(line).sort();
    ok(r.total === exp.length && JSON.stringify(got) === JSON.stringify(exp), `${name}: ${q} (${exp.length})`,
      `total ${r.total}, fehlt ${JSON.stringify(exp.filter((x) => !got.includes(x)))}, zu viel ${JSON.stringify(got.filter((x) => !exp.includes(x)))}`);
    return r;
  };
  const day = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: TZ });
  const back = (n) => day(Date.now() - n * 864e5);
  const usual = (m) => !['Trash', 'Junk'].includes(m.folder);
  const live = { extra: '&scope=account' };

  console.log('Ordner und Cache');
  await check('Betreff', 'subject:rechnung in:all', (m) => usual(m) && /rechnung/i.test(m.subject));
  await check('Umlaut', 'from:KÖHLER in:all', (m) => usual(m) && m.from.includes('köhler'));
  await check('ohne', 'subject:rechnung -from:stadtwerke in:all', (m) => usual(m) && /rechnung/i.test(m.subject) && !m.from.includes('stadtwerke'));
  await check('Größe', 'larger:1.7K smaller:4K in:all', (m) => usual(m) && m.size > 1740.8 && m.size < 4096);
  await check('Tage inklusive', `after:${back(5)} before:${back(3)} in:all`, (m) => usual(m) && day(m.date) >= back(5) && day(m.date) <= back(3));
  await check('Anhang', 'filetype:pdf -filename:rechnung in:all', (m) => usual(m) && m.files.some((f) => f.endsWith('.pdf')) && !m.files.some((f) => f.includes('rechnung')));
  await check('Lesestatus', 'is:unread in:all', (m) => usual(m) && !m.seen);
  await check('Papierkorb, nie im Cache', 'in:trash', (m) => m.folder === 'Trash');
  await check('Archiv mit Größe', 'smaller:400 in:"Archive/2026"', (m) => m.folder === 'Archive/2026' && m.size < 400);
  await check('Name in zwei Bäumen', 'in:2026', (m) => m.folder.endsWith('/2026'));
  await check('ein Konto', 'in:all has:attachment', (m) => usual(m) && m.files.length > 0, { account: 'arbeit' });
  await check('ein Konto, Umlaut im Ordner', 'in:"INBOX/Reisen/Südtirol"', (m) => m.folder === 'INBOX/Reisen/Südtirol', { account: 'privat' });

  console.log('Stern');
  await check('mit Anhang (früher abgelehnt)', 'is:starred filetype:xlsx', (m) => m.starred && m.files.some((f) => f.endsWith('.xlsx')));
  await check('ausgeschlossen', '-is:starred larger:4K in:all', (m) => usual(m) && !m.starred && m.size > 4096);

  console.log('live auf dem Server');
  const r = await check('Größe und Anhang', 'larger:1500 has:attachment in:all', (m) => usual(m) && m.size > 1500 && m.files.length > 0, live);
  ok(r.scope === 'folders-live', 'sagt, dass live gesucht wurde', r.scope);
  await check('Lesestatus', 'is:unread smaller:2K in:all', (m) => usual(m) && !m.seen && m.size < 2048, live);
  await check('Tage', `after:${back(5)} before:${back(3)} in:all`, (m) => usual(m) && day(m.date) >= back(5) && day(m.date) <= back(3), live);
  await check('nur Ungelesene + is:read', 'is:read in:all', () => false, { extra: '&scope=account&unread=1' });

  console.log('Seiten, Hinweise, Zähler');
  const p1 = await search('in:all', { extra: '&page=1' });
  const small = [];
  for (let page = 1; page <= 5; page++) small.push(...(await call('GET', `/api/unified/inbox?pageSize=10&page=${page}&q=in%3Aall`)).messages);
  ok(small.length === p1.total && JSON.stringify(small.map(line)) === JSON.stringify(p1.messages.map(line)), 'fünf Seiten ergeben dieselbe Liste', `${small.length} / ${p1.total}`);
  const lost = await search('x in:gibtsnicht');
  ok(lost.total === 0 && lost.unknownFolders?.[0] === 'gibtsnicht', 'ein unbekannter Ordner wird gemeldet');
  ok(!(await search('in:Belege')).unknownFolders, 'einer, den nur ein Konto hat, nicht');
  const query = 'larger:1K has:attachment in:all';
  await call('PUT', '/api/saved-searches', [{ id: 's1', name: 'x', query, accountId: null, folder: null }]);
  const badge = (await call('GET', '/api/unread')).savedSearches;
  const unread = (await search(query, { extra: '&unread=1' })).total;
  ok(unread > 0 && Object.values(badge || {})[0] === unread, 'der Zähler der gespeicherten Suche ist die Trefferzahl', `${JSON.stringify(badge)} / ${unread}`);
} catch (e) {
  fail++;
  console.log('  ✗ abgebrochen — ' + (e.stack || e.message));
  if (app?.out) console.log(app.out.join('').slice(-2000));
} finally {
  app?.close();
  await Promise.race([Promise.all(mocks.map((m) => m.close())), new Promise((r) => { setTimeout(r, 1000); })]);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
