// Senden mit sendKey (server/scheduledSend.js): angenommen heißt auf der Platte, und wie
// es ausging, ist danach abzufragen. Verschluckte Antworten, ein Hmelj, das an jeder
// Stelle des Versands beendet wird, und Verbindungen, die mitten in der Übergabe
// abreißen. Eine Mail darf dabei nie zweimal ankommen und nie unbemerkt fehlen.
//
//   node --openssl-legacy-provider test/app-send-e2e-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto'; import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { SMTPServer } from 'smtp-server';
import { startHmelj, startImap, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockEws } from './mock-ews-server.js';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';
import { startMockJmap } from './mock-jmap-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };
const uuid = () => crypto.randomUUID();

const USER = 'me@test.local', PASS = 'geheim';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-send-'));
const graph = await startMockGraph(await freePort()), oauth = await startMockOAuth(await freePort());
fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));
const port = await freePort();
let app, call;
const boot = async () => { app = await startHmelj({ dataDir: dir, port, extraEnv: { HMELJ_GRAPH_BASE: graph.base } }); };
const kill = async () => { if (app.child.exitCode === null && !app.child.signalCode) { const gone = new Promise((r) => app.child.once('exit', r)); app.close(); await gone; } };
const login = async () => { call = api(app.base); await call('POST', '/api/login', { username: 'kevin', password: 'ein-passwort' }); };
const again = async () => { await kill(); await boot(); await login(); };

/* ---------- ein SMTP-Server, der an jeder Stelle etwas geschehen lassen kann ----------
 * how: kill (Hmelj stirbt), drop (die Verbindung reißt) oder hang (keine Antwort)
 * at: auth, rcpt, data (Inhalt beginnt), content (Inhalt ist da, noch nicht angenommen),
 *     accepted (angenommen, die Bestätigung ist unterwegs) */
let fault = null;
const delivered = [];
const at = async (where, session) => {
  if (fault?.at !== where) return false;
  const { how } = fault; fault = null;
  if (how === 'hang') return true;
  if (how === 'kill') await kill();
  for (const c of smtp.connections) if (c.session === session || how === 'drop') c._socket.destroy();
  return true;
};
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ['STARTTLS'],
  onAuth(auth, session, cb) { at('auth', session).then((hit) => { if (!hit) cb(null, { user: auth.username }); }); },
  onRcptTo(addr, session, cb) {
    at('rcpt', session).then((hit) => { if (!hit) cb(/^refused@/.test(addr.address) ? Object.assign(new Error('Mailbox unavailable'), { responseCode: 550 }) : null); });
  },
  onData(stream, session, cb) {
    let raw = '';
    const early = at('data', session);
    stream.on('data', (d) => { raw += d; });
    stream.on('end', async () => {
      if (await early || await at('content', session)) return;
      delivered.push({ subject: /^Subject: (.*)$/m.exec(raw)?.[1].trim(), to: session.envelope.rcptTo.map((r) => r.address), raw });
      cb();
      await at('accepted', session);
    });
  },
});
smtp.on('error', () => {});
const smtpPort = await freePort();
await new Promise((r) => smtp.listen(smtpPort, '127.0.0.1', r));
const count = (subject) => delivered.filter((m) => m.subject === subject).length;

/** Dasselbe für einen Mailserver über HTTP. dead: nichts getan, Verbindung weg.
 *  drop: getan, Verbindung weg. kill-before, kill-after: Hmelj stirbt davor, danach.
 *  Eine Zahl: nicht getan, mit diesem Status. hello-503: schon die Anfrage davor, noch ohne Inhalt. */
let httpFault = null;
function tap(server, isSend, isHello = () => false) {
  const [real] = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const f = httpFault && (httpFault === 'hello-503' ? isHello(req) : isSend(req, body.toString())) ? httpFault : null;
    if (f) httpFault = null;
    if (typeof f === 'number' || f === 'hello-503') { res.statusCode = f === 'hello-503' ? 503 : f; return res.end('{}'); }
    if (f === 'dead' || f === 'kill-before') { if (f !== 'dead') await kill(); return req.socket?.destroy(); }
    const copy = new Readable({ read() {} });
    Object.assign(copy, { method: req.method, url: req.url, headers: req.headers });
    Object.defineProperty(copy, 'socket', { value: req.socket });
    copy.push(body); copy.push(null);
    // Getan, aber ein Vermittler davor hat aufgegeben.
    if (f === '504') { const end = res.end.bind(res); res.writeHead = () => res; res.end = () => { res.statusCode = 504; return end('{}'); }; }
    else if (f) res.end = () => { (f === 'drop' ? Promise.resolve() : kill()).then(() => req.socket?.destroy()); return res; };
    real(copy, res);
  });
}

const imap = await startImap({ user: USER, pass: PASS, storage: { INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent', messages: [] }, Drafts: { 'special-use': '\\Drafts', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] } } } } });
const inFolder = (folder, subject) => imap.server.getMailbox(folder).messages.filter((m) => String(m.raw).includes(`Subject: ${subject}\r\n`)).length;

const servers = [];
try {
  await boot(); call = api(app.base);
  await call('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
  await call('PATCH', '/api/admin/settings', { allowSignup: true });
  const add = (label, input) => call('POST', '/api/accounts', { label, senderName: 'Ich', ...input });
  const acc = await add('imap', {
    type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: PASS },
  });
  const undoFor = async (undoSendSeconds) => call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), undoSendSeconds });
  await undoFor(0);
  const me = async (id = acc.id) => (await call('GET', '/api/identities')).find((i) => i.accountId === id).id;
  const identity = await me();

  const mail = (subject, more = {}) => ({ sendKey: uuid(), identityId: identity, to: 'b@test.example', subject, text: 'Hallo', html: '<p>Hallo</p>', ...more });
  const send = async (m, { signal, cookie = call.cookie() } = {}) => {
    const r = await fetch(`${app.base}/api/send`, { method: 'POST', signal, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(m) });
    return { status: r.status, ...(await r.json()) };
  };
  const status = async (m, who = call) => (await who('GET', `/api/sends?keys=${m.sendKey}`)).sends[0];
  const ends = (m, ms) => until(async () => { const s = await status(m); return ['sent', 'failed', 'unclear', 'cancelled'].includes(s.state) && s; }, ms);

  console.log('der gewöhnliche Weg');
  let m = mail('Eins');
  let r = await send(m);
  same([r.status, r.queued, r.send?.state, r.send?.scheduled], [200, true, 'accepted', false], 'angenommen');
  let s = await ends(m);
  ok(s?.state === 'sent' && s.at > Date.now() - 60e3 && s.rejected.length === 0 && delivered[0].raw.includes(s.messageId) && !('ownerKey' in s), 'verschickt, mit Zeit und Message-ID', JSON.stringify(s));
  r = await send(m);
  same([r.queued, r.already, r.send.state], [true, true, 'sent'], 'dieselbe noch einmal: schon verschickt');
  await sleep(1500);
  same([count('Eins'), await until(() => inFolder('Sent', 'Eins'))], [1, 1], 'einmal angekommen, einmal in Gesendet');
  same(await status({ sendKey: 'nie-geschickt' }), { sendKey: 'nie-geschickt', state: 'unknown' }, 'ein Schlüssel, den es nicht gibt');
  const other = api(app.base);
  await other('POST', '/api/signup', { username: 'gast', password: 'ein-passwort' });
  same((await status(m, other)).state, 'unknown', 'ein anderer Benutzer erfährt nichts');
  for (const keys of ['', ',', Array.from({ length: 51 }, uuid).join(), 'x'.repeat(101)]) same(await call('GET', `/api/sends?keys=${keys}`).catch((e) => /-> (\d+)/.exec(e.message)[1]), '400', `abgelehnt: ${keys.length} Zeichen`);

  console.log('\nabgelehnt, bevor sie angenommen ist');
  m = mail('Ohne Adresse', { to: '' });
  same([(await send(m)).status, (await status(m)).state], [400, 'unknown'], 'ist nicht im Ausgang');
  same([(await send({ ...m, to: 'b@test.example' })).send.state, (await ends(m)).state, count('Ohne Adresse')], ['accepted', 'sent', 1], 'berichtigt geht sie mit demselben Schlüssel raus');

  console.log('\nRücknahmefrist und später senden');
  await undoFor(30);
  m = mail('Doch nicht');
  r = await send(m);
  same([r.undoSeconds, r.undo.id === r.send.id, r.send.state], [30, true, 'accepted'], 'gehalten');
  ok((await status(m)).sendAt > Date.now() + 20e3, 'und die App weiß, bis wann');
  r = await call('DELETE', `/api/scheduled/${r.send.id}`);
  same([r.payload.subject, (await status(m)).state, (await send(m)).already], ['Doch nicht', 'cancelled', true], 'zurückgenommen, und eine Wiederholung schickt sie nicht doch');
  await again();
  same([(await status(m)).state, count('Doch nicht')], ['cancelled', 0], 'auch nach einem Neustart');
  m = mail('Gehalten');
  const held = await send(m);
  await again();
  await call('PATCH', `/api/scheduled/${held.send.id}`, { sendAt: Date.now() });
  same([(await ends(m)).state, count('Gehalten')], ['sent', 1], 'ein Neustart in der Frist verliert nichts');
  m = mail('Morgen', { sendAt: Date.now() + 86400e3 });
  r = await send(m);
  same([r.scheduled.id, r.send.scheduled, (await status(m)).state, (await call('GET', '/api/scheduled')).length], [r.send.id, true, 'accepted', 1], 'geplant');
  await call('DELETE', `/api/scheduled/${r.send.id}`);
  await undoFor(0);

  console.log('\ndie Antwort geht verloren');
  m = mail('Verschluckt', { attachments: [{ filename: 'a.bin', contentBase64: crypto.randomBytes(3e6).toString('base64') }] });
  const cut = new AbortController();
  const first = send(m, { signal: cut.signal }).catch((e) => e.name);
  setTimeout(() => cut.abort(), 60);
  const three = await Promise.all([send(m), send(m), send(m)]);
  same([await first, three.filter((x) => x.already).length >= 2, new Set(three.map((x) => x.send.id)).size], ['AbortError', true, 1], 'dreimal gleichzeitig wiederholt: eine angenommen');
  same([(await ends(m)).state, (await sleep(1500), count('Verschluckt'))], ['sent', 1], 'einmal angekommen');

  console.log('\ngescheitert');
  m = mail('Abgelehnt', { to: 'refused@test.example' });
  await send(m);
  s = await ends(m); // der erste endgültige Zustand nennt schon den richtigen Ort
  ok(s?.state === 'failed' && /unavailable/i.test(s.error) && s.draft.account === acc.id && s.draft.folder === 'Drafts' && imap.server.getMailbox('Drafts').messages.some((x) => x.uid === s.draft.uid), 'mit Grund, und dem Entwurf, in dem sie jetzt liegt', JSON.stringify(s));
  await again();
  same([(await status(m)).state, (await send(m)).send.state, count('Abgelehnt')], ['failed', 'failed', 0], 'auch wer die Meldung verpasst hat, erfährt es');
  m = mail('Halb', { to: 'b@test.example, refused@test.example' });
  await send(m);
  same([(await ends(m)).rejected, count('Halb')], [['refused@test.example'], 1], 'einer von zweien abgelehnt: verschickt, und wer sie nicht bekam');
  m = mail('Morgen nicht', { to: 'refused@test.example', sendAt: Date.now() + 300 });
  const planned = await send(m);
  same(((x) => [x.state, x.keptIn, x.id])(await ends(m)), ['failed', 'scheduled', planned.send.id], 'eine geplante bleibt in der Warteschlange');
  await call('DELETE', `/api/scheduled/${planned.send.id}`);

  console.log('\nHmelj stirbt während der Annahme einer Mail aus einem Entwurf');
  const queueDir = () => path.join(dir, 'users', fs.readdirSync(path.join(dir, 'users')).find((x) => fs.existsSync(path.join(dir, 'users', x, 'sends'))), 'scheduled'); // der andere hat nie gesendet
  const big = [{ filename: 'gross.bin', contentBase64: crypto.randomBytes(9e6).toString('base64') }];
  /** Beendet hmelj, während es die Datei der Warteschlange schreibt. */
  const dieWriting = async (m) => {
    const files = queueDir();
    let over = false;
    const sending = send(m).catch(() => null).then((x) => { over = true; return x; });
    while (!over) {
      const now = fs.readdirSync(files);
      if (now.some((f) => f.endsWith('.tmp'))) { app.child.kill('SIGKILL'); break; }
      if (now.some((f) => f.endsWith('.json'))) break;
      await new Promise((r) => setImmediate(r));
    }
    await again();
    return sending;
  };
  for (const [what, more, seconds] of [['mit Schlüssel', {}, 0], ['mit Schlüssel und Rücknahmefrist', {}, 30], ['geplant', { sendAt: Date.now() + 86400e3 }, 0], ['ohne Schlüssel, mit Rücknahmefrist', { sendKey: undefined }, 30]]) {
    await undoFor(seconds);
    const draftId = uuid(), subject = `Halb angenommen ${what}`;
    let hit = false;
    for (let i = 0; i < 8 && !hit; i++) {
      m = mail(subject, { draftId, attachments: big, ...more });
      await dieWriting(m);
      hit = !fs.readdirSync(queueDir()).some((f) => f.endsWith('.json'));
      if (!hit) for (const x of fs.readdirSync(queueDir())) if (x.endsWith('.json')) await call('DELETE', `/api/scheduled/${x.slice(0, -5)}`);
    }
    ok(hit && (!m.sendKey || (await status(m)).state === 'unknown'), `${what}: nicht angenommen`);
    // Dieselbe noch einmal, oder derselbe Entwurf aus einem anderen Fenster.
    r = await send({ ...m, attachments: [] });
    same([r.status, r.draftFate], [200, undefined], '  die Wiederholung wird angenommen');
    await call('DELETE', `/api/scheduled/${(r.send || r.undo || r.scheduled).id}`);
    if (what !== 'mit Schlüssel') continue;
    for (let i = 0; i < 8 && (i === 0 || !hit); i++) { m = mail(`${subject} 2`, { draftId: uuid(), attachments: big }); await dieWriting(m); hit = (await status(m)).state === 'unknown'; }
    r = await send({ ...m, sendKey: uuid(), attachments: [] });
    same([r.status, r.draftFate], [200, undefined], '  auch derselbe Entwurf mit einem anderen Schlüssel');
  }
  await undoFor(0);

  console.log('\nHmelj wird beendet');
  for (const [where, what, may] of [
    ['auth', 'bei der Anmeldung am Mailserver', ['sent']],
    ['rcpt', 'nach dem Empfänger', ['sent']],
    ['data', 'als der Inhalt beginnt', ['sent', 'unclear']],
    ['content', 'als der Inhalt da, aber noch nicht bestätigt ist', ['unclear']],
    ['accepted', 'im Moment der Bestätigung', ['sent', 'unclear']],
  ]) {
    const subject = `Tod ${where}`;
    m = mail(subject, { draftId: uuid() });
    fault = { at: where, how: 'kill' };
    await send(m).catch(() => null);
    ok(await until(() => !fault), `${what}`);
    await again();
    s = await ends(m);
    const n = where === 'accepted' ? 1 : s.state === 'sent' ? 1 : 0;
    ok(may.includes(s.state) && count(subject) === n && (await send(m)).already, `  ${s.state}, ${n} Mal angekommen`, JSON.stringify([s, count(subject)]));
    if (s.state === 'unclear') {
      ok((await call('GET', '/api/scheduled')).some((x) => x.id === s.id && x.state === 'unresolved'), '  auch die Weboberfläche fragt nach');
      if (n) { await call('DELETE', `/api/scheduled/${s.id}`); same((await status(m)).state, 'cancelled', '  verworfen'); }
      else {
        await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
        same([(await ends(m)).state, count(subject)], ['sent', 1], '  auf Wunsch noch einmal: jetzt ist sie da');
      }
    }
  }
  {
    // Angenommen und vermerkt, aber alles danach steht noch aus.
    m = mail('Tod danach', { followUpDays: 3 });
    const append = imap.server.getCommandHandler('APPEND');
    let hit = false;
    imap.server.setCommandHandler('APPEND', async (conn) => { hit = true; await kill(); conn.socket?.destroy(); });
    await send(m);
    await until(() => hit);
    imap.server.setCommandHandler('APPEND', append);
    await again();
    same([(await ends(m)).state, count('Tod danach')], ['sent', 1], 'als die Kopie nach Gesendet soll: verschickt, und nicht noch einmal');
    ok(await until(async () => (await call('GET', '/api/follow-ups')).some?.((x) => x.subject === 'Tod danach') || JSON.stringify(await call('GET', '/api/follow-ups')).includes('Tod danach'), 5000), 'die Erinnerung an die Antwort gibt es trotzdem');
  }
  console.log('\nbeendet zu irgendeinem Zeitpunkt');
  const wrong = [], saw = {};
  for (let i = 0; i < 32; i++) {
    const subject = `Irgendwann ${i}`, large = i >= 24;
    m = mail(subject, { draftId: uuid(), ...(large ? { attachments: big } : {}) });
    const sending = send(m).catch(() => null);
    // Zuerst rund um die Annahme, dann rund um den Versand eine Sekunde später, zuletzt
    // wieder die Annahme, die mit einem großen Anhang länger dauert.
    await sleep(large ? Math.random() * 250 : i < 8 ? i * 3 : 1000 + (i - 8) * 8);
    await kill(); const answered = await sending; await again();
    const known = (await status(m)).state !== 'unknown';
    if (answered && !known) wrong.push([i, 'angenommen und vergessen']);
    r = await send(m);
    s = await ends(m);
    saw[s?.state] = (saw[s?.state] || 0) + 1;
    if (r.status !== 200 || !s || count(subject) > 1 || (s.state === 'sent' && count(subject) !== 1)) wrong.push([i, r, s, count(subject)]);
  }
  await sleep(1500);
  for (let i = 0; i < 32; i++) if (count(`Irgendwann ${i}`) > 1) wrong.push([i, 'doppelt']);
  same(wrong, [], `32-mal, immer aus einem Entwurf: nie doppelt, nie unbemerkt verloren (${JSON.stringify(saw)})`);

  console.log('\ndie Verbindung zum Mailserver reißt ab');
  m = mail('Riss vorher');
  fault = { at: 'rcpt', how: 'drop' };
  await send(m);
  s = await until(async () => { const x = await status(m); return x.attempts === 1 && x.error && x; });
  ok(s?.state === 'accepted' && s.sendAt > Date.now() + 30e3, 'vor der Übergabe: Hmelj versucht es von selbst wieder, und die App sieht wann und warum', JSON.stringify(s));
  await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
  same([(await ends(m)).state, count('Riss vorher')], ['sent', 1], 'dann geht sie raus');
  m = mail('Riss mittendrin');
  fault = { at: 'content', how: 'drop' };
  await send(m);
  same([(await ends(m)).state, (await sleep(1500), count('Riss mittendrin'))], ['unclear', 0], 'nach der Übergabe, ohne Bestätigung: niemand weiß es, also nicht einfach noch einmal');

  console.log('\nein Mailserver antwortet nicht');
  await other('POST', '/api/login', { username: 'gast', password: 'ein-passwort' });
  const theirs = await other('POST', '/api/accounts', { label: 'gast', senderName: 'Gast', type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: PASS } });
  const guest = (await other('GET', '/api/identities')).find((i) => i.accountId === theirs.id).id;
  fault = { at: 'rcpt', how: 'hang' };
  const stuck = mail('Hängt');
  await send(stuck);
  await until(() => !fault);
  m = mail('Andere Leute', { identityId: guest });
  await send(m, { cookie: other.cookie() });
  const waited = Date.now();
  s = await until(async () => { const x = await status(m, other); return x.state === 'sent' && x; }, 10000);
  same([s?.state, (await status(stuck)).state], ['sent', 'sending'], `die Mail eines anderen Benutzers wartet nicht darauf (${Date.now() - waited} ms)`);

  console.log('\naus der Zeit vor dieser Fassung');
  await kill();
  const file = [path.join(dir, 'cache.sqlite'), path.join(dir, 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x));
  const db = new Database(file);
  const uKey = fs.readdirSync(path.join(dir, 'users')).find((x) => fs.existsSync(path.join(dir, 'users', x, 'sends')));
  m = mail('Von früher');
  db.prepare("INSERT INTO filter_sends (user_key, account_id, message_key, filter_id, sent_at) VALUES (?, '', ?, 'outbox', ?)").run(uKey, m.sendKey, Date.now());
  db.close();
  // Und eine, bei deren Versand ein älteres Hmelj beendet wurde.
  const old = uuid();
  fs.writeFileSync(path.join(dir, 'users', uKey, 'scheduled', `${old}.json`), JSON.stringify({ id: old, createdAt: 1, sendAt: 1, state: 'sending', attempts: 1, unresolved: false, payload: { ...mail('Alter Versand'), sendKey: undefined } }));
  await boot(); await login();
  same([(await send(m)).already, (await sleep(1500), count('Von früher'))], [true, 0], 'ein damals verbrauchter Schlüssel gilt weiter');
  same([(await call('GET', '/api/scheduled')).find((x) => x.id === old)?.state, count('Alter Versand')], ['unresolved', 0], 'und eine damals abgebrochene wird nicht von selbst wiederholt');

  const http = {
    async ews() {
      const ews = await startMockEws();
      tap(ews.server, (req, body) => /^NTLM TlRMTVNTUAAD/.test(req.headers.authorization || '') && /SendAndSaveCopy/.test(body), (req) => /^NTLM TlRMTVNTUAAB/.test(req.headers.authorization || ''));
      return { server: ews.server, input: { type: 'ews', email: 'chef@firma.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } },
        sent: () => ews.state.sent.map((x) => x.raw), close: () => ews.close() };
    },
    async graph() {
      tap(graph.server, (req) => req.url === '/me/sendMail');
      const flow = await call('POST', '/api/oauth/start', { provider: 'microsoft', email: 'me@outlook.example' });
      await fetch((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
      return { server: graph.server, input: { type: 'graph', email: 'me@outlook.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', graph: { state: flow.state } }, sent: () => graph.state.sent, close: () => {} };
    },
    async jmap() {
      const jm = startMockJmap(), url = await jm.start();
      tap(jm.server, (req, body) => /EmailSubmission\/set/.test(body));
      return { server: jm.server, input: { type: 'jmap', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', jmap: { url, user: 'me@example.com', pass: 'secret' } },
        sent: () => jm.state.submissions.map((x) => x.mime), close: () => jm.close() };
    },
  };
  for (const [name, start] of Object.entries(http)) {
    console.log(`\n${name}`);
    const box = await start();
    servers.push(box);
    const from = await me((await add(name, box.input)).id);
    const times = (subject) => box.sent().filter((x) => new RegExp(`^Subject: ${subject}\r?$`, 'm').test(x)).length;
    m = mail('Ganz normal', { identityId: from });
    await send(m);
    same([(await ends(m))?.state, times('Ganz normal')], ['sent', 1], 'verschickt');
    // Sicher nicht übergeben: Dann fragt niemand den Benutzer, hmelj versucht es selbst wieder.
    const port = box.server.address().port;
    for (const [how, what] of [
      ['aus', 'der Mailserver ist nicht erreichbar'],
      ...(name === 'ews' ? [[401, 'er lehnt die Anmeldung ab'], ['hello-503', 'er ist überlastet, bevor der Inhalt kommt']] : []),
      ...(name === 'graph' ? [[403, 'er lehnt sie ab']] : []),
    ]) {
      m = mail(`Sicher nicht ${how}`, { identityId: from });
      if (how === 'aus') await new Promise((r) => { box.server.close(r); box.server.closeAllConnections(); }); else httpFault = how;
      await send(m);
      s = await until(async () => { const x = await status(m); return x.attempts === 1 && x.state !== 'sending' && x; });
      ok(s?.state === 'accepted' && s.error && s.sendAt > Date.now() + 30e3, `${what}: er versucht es später noch einmal`, JSON.stringify(s));
      if (how === 'aus') await new Promise((r) => box.server.listen(port, '127.0.0.1', r));
      await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
      same([(await ends(m))?.state, times(`Sicher nicht ${how}`)], ['sent', 1], '  und dann ist sie einmal da');
    }
    for (const [how, what, want] of [
      ['dead', 'die Verbindung reißt, bevor er sie nimmt', ['unclear', 0]], ['drop', 'sie reißt, nachdem er sie genommen hat: an der Kopie in Gesendet erkannt', ['sent', 1]],
      ...(name === 'graph' ? [['504', 'er nimmt sie, aber die Antwort ist eine 504', ['sent', 1]]] : []),
      ['kill-before', 'Hmelj stirbt, bevor er sie nimmt', ['unclear', 0]], ['kill-after', 'Hmelj stirbt, nachdem er sie genommen hat', ['sent', 1]],
    ]) {
      m = mail(`Fall ${how}`, { identityId: from });
      httpFault = how;
      await send(m);
      ok(await until(() => !httpFault), what);
      if (how.startsWith('kill')) await again();
      s = await until(async () => { const x = await status(m); return x.state === want[0] && x; }, 10000);
      await sleep(1500);
      same([s?.state, times(`Fall ${how}`)], want, `  ${want[0]}`);
    }
  }
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app?.out.join('').slice(-3000));
} finally {
  await kill();
  for (const x of servers) await x.close();
  await imap.close(); await new Promise((r) => smtp.close(r));
  graph.server.closeAllConnections?.(); await graph.close().catch(() => {}); oauth.close?.();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
