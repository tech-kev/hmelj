// Prüfstand für das Senden mit sendKey (server/scheduledSend.js): ein ganzer Server gegen
// einen SMTP-Server und nachgebaute HTTP-Mailserver, die auf Wunsch an jeder Stelle der
// Übergabe ausfallen. Benutzt von den Tests app-send-*-test.mjs.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto'; import { Readable } from 'node:stream';
import { SMTPServer } from 'smtp-server';
import { startHmelj, startImap, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';

let pass = 0, fail = 0;
export const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
export const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
export const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };
export const uuid = () => crypto.randomUUID();
export { api, sleep };

export const USER = 'me@test.local', PASS = 'geheim';
export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-send-'));
export const graph = await startMockGraph(await freePort()); const oauth = await startMockOAuth(await freePort());
fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));
const port = await freePort();
let session = null;
export const call = Object.assign((...a) => session(...a), { cookie: () => session.cookie() });
export const t = {
  fault: null, httpFault: null, app: null,
  async boot() { t.app = await startHmelj({ dataDir: dir, port, extraEnv: { HMELJ_GRAPH_BASE: graph.base } }); },
  async kill() { const c = t.app.child; if (c.exitCode === null && !c.signalCode) { const gone = new Promise((r) => c.once('exit', r)); t.app.close(); await gone; } },
  async login() { session = api(t.app.base); await call('POST', '/api/login', { username: 'kevin', password: 'ein-passwort' }); },
  async again() { await t.kill(); await t.boot(); await t.login(); },
};

/* ---------- ein SMTP-Server, der an jeder Stelle etwas geschehen lassen kann ----------
 * how: kill (Hmelj stirbt), drop (die Verbindung reißt) oder hang (keine Antwort)
 * at: auth, rcpt, data (Inhalt beginnt), content (Inhalt ist da, noch nicht angenommen),
 *     accepted (angenommen, die Bestätigung ist unterwegs) */
export const delivered = [];
const at = async (where, session) => {
  if (t.fault?.at !== where) return false;
  const { how } = t.fault; t.fault = null;
  if (how === 'hang') return true;
  if (how === 'kill') await t.kill();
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
export const smtpPort = await freePort();
await new Promise((r) => smtp.listen(smtpPort, '127.0.0.1', r));
export const count = (subject) => delivered.filter((m) => m.subject === subject).length;

/** Dasselbe für einen Mailserver über HTTP. dead: nichts getan, Verbindung weg.
 *  drop: getan, Verbindung weg. kill-before, kill-after: Hmelj stirbt davor, danach.
 *  Eine Zahl: nicht getan, mit diesem Status. hello-503: schon die Anfrage davor, noch ohne Inhalt. */
export function tap(server, isSend, isHello = () => false) {
  const [real] = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const busy = t.httpFault === 'hello-503';
    const f = t.httpFault && (busy ? isHello(req) : isSend(req, body.toString())) ? t.httpFault : null;
    if (f && !busy) t.httpFault = null; // die Anfrage davor stellt auch der Abgleich nebenher, also gilt es, bis der Test es aufhebt
    if (typeof f === 'number' || f === 'hello-503') { res.statusCode = f === 'hello-503' ? 503 : f; return res.end('{}'); }
    if (f === 'dead' || f === 'kill-before') { if (f !== 'dead') await t.kill(); return req.socket?.destroy(); }
    const copy = new Readable({ read() {} });
    Object.assign(copy, { method: req.method, url: req.url, headers: req.headers });
    Object.defineProperty(copy, 'socket', { value: req.socket });
    copy.push(body); copy.push(null);
    // Getan, aber ein Vermittler davor hat aufgegeben.
    if (f === '504') { const end = res.end.bind(res); res.writeHead = () => res; res.end = () => { res.statusCode = 504; return end('{}'); }; }
    else if (f) res.end = () => { (f === 'drop' ? Promise.resolve() : t.kill()).then(() => req.socket?.destroy()); return res; };
    real(copy, res);
  });
}

export const imap = await startImap({ user: USER, pass: PASS, storage: { INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent', messages: [] }, Drafts: { 'special-use': '\\Drafts', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] } } } } });
export const inFolder = (folder, subject) => imap.server.getMailbox(folder).messages.filter((m) => String(m.raw).includes(`Subject: ${subject}\r\n`)).length;

await t.boot(); session = api(t.app.base);
await call('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
await call('PATCH', '/api/admin/settings', { allowSignup: true });
export const add = (label, input) => call('POST', '/api/accounts', { label, senderName: 'Ich', ...input });
export const acc = await add('imap', {
  type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', draftsFolder: 'Drafts',
  imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
  smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: USER, pass: PASS },
});
export const undoFor = async (undoSendSeconds) => call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), undoSendSeconds });
await undoFor(0);
export const me = async (id = acc.id) => (await call('GET', '/api/identities')).find((i) => i.accountId === id).id;
const identity = await me();

export const mail = (subject, more = {}) => ({ sendKey: uuid(), identityId: identity, to: 'b@test.example', subject, text: 'Hallo', html: '<p>Hallo</p>', ...more });
export const send = async (m, { signal, cookie = call.cookie() } = {}) => {
  const r = await fetch(`${t.app.base}/api/send`, { method: 'POST', signal, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(m) });
  return { status: r.status, ...(await r.json()) };
};
export const status = async (m, who = call) => (await who('GET', `/api/sends?keys=${m.sendKey}`)).sends[0];
export const ends = (m, ms) => until(async () => { const s = await status(m); return ['sent', 'failed', 'unclear', 'cancelled'].includes(s.state) && s; }, ms);

let round = 0;
/** Beendet hmelj je einmal so viele Millisekunden nach dem Senden, immer bei einer Mail aus
 *  einem Entwurf. Danach wiederholt die App: Die Mail ist genau einmal da oder in Klärung. */
export async function anyMoment(what, times, more = {}) {
  const wrong = [], saw = {}, here = ++round, name = (i) => `Irgendwann ${here}-${i}`;
  for (const [i, ms] of times.entries()) {
    const m = mail(name(i), { draftId: uuid(), ...more });
    const sending = send(m).catch(() => null);
    await sleep(ms);
    await t.kill(); const answered = await sending; await t.again();
    if (answered && (await status(m)).state === 'unknown') wrong.push([i, 'angenommen und vergessen']);
    const r = await send(m), s = await ends(m);
    saw[s?.state] = (saw[s?.state] || 0) + 1;
    if (r.status !== 200 || !s || (s.state === 'sent' && count(name(i)) !== 1)) wrong.push([ms, r, s, count(name(i))]);
  }
  await sleep(1500);
  for (const i of times.keys()) if (count(name(i)) > 1) wrong.push([times[i], 'doppelt']);
  same(wrong, [], `${what}, ${times.length}-mal: nie doppelt, nie unbemerkt verloren (${JSON.stringify(saw)})`);
}

/** Führt die Fälle aus, räumt auf und beendet den Prozess. */
export async function run(cases) {
  const servers = [];
  try { await cases(servers); } catch (e) {
    fail++;
    console.log('  ✗ ' + (e.stack || e.message));
    console.log(t.app?.out.join('').slice(-3000));
  } finally {
    await t.kill();
    for (const x of servers) await x.close();
    await imap.close(); await new Promise((r) => smtp.close(r));
    graph.server.closeAllConnections?.(); await graph.close().catch(() => {}); oauth.close?.();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
  process.exit(fail ? 1 : 0);
}
