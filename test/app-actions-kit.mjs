// Prüfstand für die Aktionen der Android-App (server/appActions.js): ein ganzer Server
// gegen einen der vier Arten von Mailserver, der auf Wunsch zum falschen Zeitpunkt ausfällt.
// Die Fälle stehen in app-actions-cases.mjs, gestartet werden sie von app-actions-*-test.mjs.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto'; import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { startHmelj, startImap, startSmtp, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { ALL, startGmail } from './mock-gmail.mjs';
import { startMockEws } from './mock-ews-server.js';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';
import { startMockJmap } from './mock-jmap-server.js';

let pass = 0, fail = 0;
export const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
export const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
export const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };
export const uuid = () => crypto.randomUUID();
export const HOUR = 3600e3, DAY = 24 * HOUR;
export const states = (a) => a.mails.map((m) => m.status);
export { api, sleep, startImap };

export const USER = 'me@test.local', PASS = 'geheim';

/** Klinkt sich vor die Anfragen eines der nachgebauten HTTP-Server. */
function tap(t, server, isChange) {
  const [real] = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), text = body.toString();
    const greeting = t.name === 'ews' && !/^NTLM TlRMTVNTUAAD/.test(req.headers.authorization || ''); // noch ohne Kennwort
    if (t.offline === 401 && !greeting) { t.refusals++; res.statusCode = 401; return res.end('{}'); }
    if (t.offline && t.offline !== 401) return req.socket?.destroy();
    const change = isChange(req, text), f = change ? t.take() : null;
    if (change) t.changes++;
    if (f === 'dead' || f === 'kill-before') { if (f !== 'dead') await t.kill(); return req.socket?.destroy(); }
    if (f === 'no') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"ErrorInvalidRequest","message":"Nein"}}'); }
    if (f === 'slow') await sleep(500);
    const again = new Readable({ read() {} });
    Object.assign(again, { method: req.method, url: req.url, headers: req.headers });
    Object.defineProperty(again, 'socket', { value: req.socket });
    again.push(body); again.push(null);
    if (f === 'drop' || f === 'kill-after') res.end = () => { (f === 'drop' ? Promise.resolve() : t.kill()).then(() => req.socket?.destroy()); return res; };
    real(again, res);
  });
}

const flagsOf = (seen, flagged) => `${seen ? 'S' : ''}${flagged ? 'F' : ''}`;
let n = 0;
export const rfc = (subject, id = `Mail-${++n}@Test.local`) => [
  'From: Absender <a@b.example>', `To: ${USER}`, `Subject: ${/^[ -~]*$/.test(subject) ? subject : `=?utf-8?B?${Buffer.from(subject).toString('base64')}?=`}`, `Date: ${new Date(Date.now() - HOUR).toUTCString()}`, `Message-ID: <${id}>`,
  'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'Hallo', ''].join('\r\n');
export const subjectOf = (raw) => /^Subject: (.*)$/m.exec(String(raw))[1].trim().replace(/^=\?utf-8\?B\?(.*)\?=$/, (m, b) => Buffer.from(b, 'base64').toString());

const BACKENDS = {
  async imap(t) {
    const imap = await startImap({ user: USER, pass: PASS, storage: {
      INBOX: { messages: [] },
      '': { separator: '/', folders: {
        Sent: { 'special-use': '\\Sent', messages: [] }, Trash: { 'special-use': '\\Trash', messages: [] }, Junk: { 'special-use': '\\Junk', messages: [] },
        Archiv: { 'special-use': '\\Archive', messages: [], folders: { Rechnungen: { messages: [] } } }, Projekte: { messages: [] }, Snoozed: { messages: [] },
      } },
    } });
    const { server } = imap;
    for (const command of ['UID MOVE', 'UID COPY', 'UID STORE', 'UID EXPUNGE']) {
      const real = server.getCommandHandler(command);
      server.setCommandHandler(command, async (conn, parsed, data, cb) => {
        t.changes++;
        const f = t.take();
        if (f === 'no') { conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Nein' }] }, 'FAIL', parsed, data); return cb(); }
        if (f === 'dead') { conn.socket?.destroy(); return cb(); }
        if (f === 'kill-before') { await t.kill(); conn.socket?.destroy(); return cb(); }
        if (f === 'drop' || f === 'kill-after') { real(conn, parsed, data, () => {}); if (f !== 'drop') await t.kill(); conn.socket?.destroy(); return cb(); }
        if (f === 'slow') await sleep(500);
        return real(conn, parsed, data, cb);
      });
    }
    for (const command of ['LOGIN', 'AUTHENTICATE PLAIN', 'SELECT', 'EXAMINE', 'LIST', 'NOOP', 'UID FETCH', 'UID SEARCH']) {
      const real = server.getCommandHandler(command);
      if (real) server.setCommandHandler(command, (conn, parsed, data, cb) => {
        if (!t.offline) return real(conn, parsed, data, cb);
        if (t.offline !== 401 || !/LOGIN|PLAIN/.test(command)) return conn.socket?.destroy();
        t.refusals++;
        const [code, text] = t.loginNo || ['AUTHENTICATIONFAILED', 'Invalid credentials'];
        conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'SECTION', section: [{ type: 'ATOM', value: code }] }, { type: 'TEXT', value: text }] }, 'LOGIN FAIL', parsed, data); return cb();
      });
    }
    return {
      input: {
        type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archiv', junkFolder: 'Junk',
        imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
        smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: t.smtp.port, secure: false, user: USER, pass: PASS },
      },
      target: 'Projekte', archive: 'Archiv', junk: 'Junk', trash: 'Trash', server,
      put: (subject, { folder = 'INBOX', flags = [], id } = {}) => server.appendMessage(folder, flags, new Date(Date.now() - HOUR), rfc(subject, id)),
      see(subject) {
        const out = [];
        for (const f of ['INBOX', 'Projekte', 'Archiv', 'Archiv/Rechnungen', 'Junk', 'Trash', 'Sent', 'Snoozed']) {
          for (const m of server.getMailbox(f)?.messages || []) if (subjectOf(m.raw) === subject) out.push(`${f}:${flagsOf(m.flags.includes('\\Seen'), m.flags.includes('\\Flagged'))}${m.flags.includes('\\Deleted') ? 'D' : ''}`);
        }
        return out;
      },
      close: () => imap.close(),
    };
  },
  /** Gmail mit „Alle Nachrichten“ als Archiv. */
  async gmail(t) {
    const gmail = await startGmail({ user: USER, pass: PASS });
    return {
      input: {
        type: 'imap', email: USER, sentFolder: '[Gmail]/Gesendet', trashFolder: '[Gmail]/Papierkorb', archiveFolder: ALL, junkFolder: '[Gmail]/Spam',
        imap: { host: '127.0.0.1', port: gmail.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
        smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: t.smtp.port, secure: false, user: USER, pass: PASS },
      },
      target: 'Projekte', archive: ALL, junk: '[Gmail]/Spam', trash: '[Gmail]/Papierkorb', gmail,
      put: (subject, { under = ['INBOX'], id } = {}) => gmail.put(rfc(subject, id), under, []),
      see: (subject) => ['INBOX', 'Projekte', 'Archiv', ALL, '[Gmail]/Papierkorb'].filter((f) => gmail.box(f).messages.some((m) => subjectOf(m.raw) === subject)),
      close: () => gmail.close(),
    };
  },
  async ews(t) {
    const ews = await startMockEws();
    tap(t, ews.server, (req, body) => /^NTLM TlRMTVNTUAAD/.test(req.headers.authorization || '') && /<m:(MoveItem|UpdateItem|DeleteItem|CopyItem)[ >]/.test(body));
    const names = new Map([['inbox', 'INBOX'], ['trash', 'Trash'], ['junk', 'Junk'], ['projekt', 'Projekt Köln'], ['unter', 'Projekt Köln/2026'], ['sent', 'Sent']].map(([k, v]) => [ews.ids[k], v]));
    return {
      input: { type: 'ews', email: 'chef@firma.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Projekt Köln/2026', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } },
      target: 'Projekt Köln', archive: 'Projekt Köln/2026', junk: 'Junk', trash: 'Trash', ews,
      put: (subject) => { const i = ews.items.get(ews.mail(subject, 'Hallo', 60)); i.raw = i.raw.replace(/<ews\d+@/, `<Mail-${++n}@`); },
      see: (subject) => [...ews.items.values()].filter((i) => subjectOf(i.raw) === subject).map((i) => `${names.get(i.folder) || ews.folders.get(i.folder).name}:${flagsOf(i.read, i.flag === 'Flagged')}`),
      close: () => ews.close(),
    };
  },
  async graph(t) {
    const { graph, call } = t;
    tap(t, graph.server, (req, body) => /\/(move|copy)$/.test(req.url) || ['PATCH', 'DELETE'].includes(req.method) || (req.url === '/$batch' && /"method":"(POST|PATCH|DELETE)"/.test(body)));
    const flow = await call('POST', '/api/oauth/start', { provider: 'microsoft', email: 'me@outlook.example' });
    await fetch((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
    const names = new Map([['inboxId', 'INBOX'], ['trashId', 'Trash'], ['junkId', 'Junk'], ['projectsId', 'Projects'], ['archiveId', 'Archive'], ['sentId', 'Sent']].map(([k, v]) => [graph.ids[k], v]));
    return {
      input: { type: 'graph', email: 'me@outlook.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive', graph: { state: flow.state } },
      target: 'Projects', archive: 'Archive', junk: 'Junk', trash: 'Trash',
      put: (subject) => graph.addMessage(graph.ids.inboxId, { subject, ageMinutes: 60, internetMessageId: `<Mail-${++n}@Test.local>` }),
      see: (subject) => [...graph.messages.values()].filter((m) => m.subject === subject).map((m) => `${names.get(m.folderId) || graph.folders.get(m.folderId).displayName}:${flagsOf(m.isRead, m.flag.flagStatus === 'flagged')}`),
      close: () => { graph.server.closeAllConnections?.(); return graph.close(); },
    };
  },
  async jmap(t) {
    const jm = startMockJmap(), url = await jm.start();
    tap(t, jm.server, (req, body) => /"Email\/set"/.test(body));
    const names = { 'mb-inbox': 'INBOX', 'mb-biblos': 'INBOX/Biblos' };
    const nameOf = (id) => names[id] || jm.state.mailboxes.get(id).name;
    return {
      input: { type: 'jmap', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', junkFolder: 'Junk Mail', archiveFolder: 'Archiv', jmap: { url, user: 'me@example.com', pass: 'secret' } },
      target: 'INBOX/Biblos', archive: 'Archiv', junk: 'Junk Mail', trash: 'Deleted Items', create: ['Archiv'], jm,
      put: (subject) => jm.addEmail(Buffer.from(rfc(subject)), { 'mb-inbox': true }, {}, new Date(Date.now() - HOUR).toISOString()),
      see: (subject) => [...jm.state.emails.values()].filter((e) => e.subject === subject).map((e) => `${Object.keys(e.mailboxIds).map(nameOf).join('+')}:${flagsOf(e.keywords.$seen, e.keywords.$flagged)}`),
      close: () => jm.close(),
    };
  },
};

/** Startet einen eigenen Server mit einem Konto dieser Art. */
async function setUp(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-actions-'));
  const smtp = await startSmtp();
  const graph = await startMockGraph(await freePort()), oauth = await startMockOAuth(await freePort());
  fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));
  const port = await freePort(), servers = [];
  /* fault: was der Mailserver mit dem nächsten ändernden Befehl macht
   *   dead: nicht ausgeführt, Verbindung weg       drop: ausgeführt, Verbindung weg
   *   kill-before, kill-after: Hmelj stirbt vor bzw. nach der Ausführung
   *   no: abgelehnt      slow: erst nach einer halben Sekunde
   * changes: wie viele ändernde Befehle er bekam. offline: er nimmt gar nichts mehr an, bei 401
   * lehnt er die Anmeldung ab, refusals zählt das. loginNo: mit welcher Begründung (nur IMAP). */
  const t = { name, dir, smtp, graph, servers, fault: null, changes: 0, offline: false, refusals: 0, loginNo: null };
  t.take = () => { const f = t.fault; t.fault = null; return f; };
  t.boot = async (more = {}) => { t.app = await startHmelj({ dataDir: dir, port, ...more, extraEnv: { HMELJ_GRAPH_BASE: graph.base, ...more.extraEnv } }); };
  t.kill = async () => { const { app } = t; if (app.child.exitCode === null && !app.child.signalCode) { const gone = new Promise((r) => app.child.once('exit', r)); app.close(); await gone; } };
  t.close = async () => {
    if (t.app) await t.kill();
    for (const s of servers) await s.close();
    graph.server.closeAllConnections?.(); await graph.close().catch(() => {}); oauth.close?.(); await smtp.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try { await signUp(t, name); } catch (e) { console.log(t.app?.out.join('').slice(-3000)); await t.close(); throw e; }
  return t;
}

async function signUp(t, name) {
  await t.boot();
  let session = api(t.app.base);
  const call = t.call = (...x) => session(...x);
  call.cookie = () => session.cookie();
  t.login = async () => { session = api(t.app.base); await call('POST', '/api/login', { username: 'kevin', password: 'ein-passwort' }); };
  await call('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
  await call('PATCH', '/api/admin/settings', { allowSignup: true });
  const box = await BACKENDS[name](t);
  t.servers.push(box);
  const acc = await call('POST', '/api/accounts', { label: name, senderName: 'Ich', ...box.input });
  const q = `account=${acc.id}`;
  for (const p of box.create || []) await call('POST', `/api/folders?${q}`, { path: p });
  /** Wie call, aber mit dem Status und ohne zu werfen. */
  const raw = async (body, { signal, base = t.app.base, cookie = call.cookie(), query = q } = {}) => {
    const r = await fetch(`${base}/api/actions?${query}`, { method: 'POST', signal, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const act = async (kind, mails, more = {}) => { const r = await raw({ id: uuid(), kind, mails, at: Date.now(), ...more }); if (r.status !== 200) throw new Error(`${kind}: ${JSON.stringify(r)}`); return r.body; };
  const undo = (of, more = {}) => act('undo', undefined, { of: of.id, ...more });
  const mailIn = async (subject, folder = 'INBOX') => {
    const start = await call('GET', `/api/changes?${q}`);
    for (let after = null; ;) {
      const page = await call('POST', `/api/changes/rows?${q}`, { folders: [folder], after });
      const hit = page.rows.find((r) => r.subject === subject);
      if (hit) return { folder, uid: hit.uid, messageId: hit.messageId, uidv: start.folders.find((f) => f.path === folder).uidv };
      if (page.done.includes(folder)) return null;
      after = page.after;
    }
  };
  /** Eine neue Mail im Posteingang, wie die App sie kennt. */
  const fresh = async (subject, opts) => { box.put(subject, opts); await call('POST', `/api/sync-now?${q}`); const m = await mailIn(subject); if (!m) throw new Error(`${subject} fehlt im Posteingang`); return m; };
  /** Die Antwort muss auf genau die Mail zeigen, die wirklich dort liegt: nachsehen, indem man sie markiert. */
  const pointsRight = async (a, subject, where) => {
    const now = a.mails[0].now;
    if (now?.folder !== where) return false;
    const r = await act('flags', [{ ...now, messageId: null }], { add: ['\\Flagged'] });
    const right = r.mails[0].status === 'done' && box.see(subject)[0].endsWith('F');
    await undo(r);
    return right;
  };

  const sleeping = async () => (await call('GET', '/api/snoozed')).filter((x) => x.accountId === acc.id);
  Object.assign(t, { name, box, acc, q, raw, act, undo, mailIn, fresh, pointsRight, sleeping });
  /** Beendet hmelj, startet es neu und meldet sich wieder an. */
  t.restart = async () => { await t.kill(); await t.boot(); await t.login(); };
}

/* ---------- lesen wie die App ---------- */

/** Inhalte, wie die App sie holt (/bodies). */
export const ask = (t) => async (uids, more = {}) => {
  const r = await fetch(`${t.app.base}/api/messages/INBOX/bodies?${t.q}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: t.call.cookie() }, body: JSON.stringify({ uids, neutral: true, whole: true, ...more }) });
  return { status: r.status, ...(await r.json()) };
};
export const uidsOf = (r) => r?.messages?.map((m) => String(m.uid));
/** hmelj hat von diesen Mails nur noch die Zeile. Den Inhalt neuer holt es sonst von selbst,
 *  deshalb ist der Mailserver schon gestört (`trouble`), wenn es wieder startet. */
export async function forget(t, mails, trouble) {
  await t.kill();
  const db = new Database([path.join(t.dir, 'cache.sqlite'), path.join(t.dir, 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x)));
  for (const m of mails) db.prepare('DELETE FROM message_content WHERE folder=? AND uid=?').run(m.folder, String(m.uid));
  db.close();
  trouble();
  await t.boot(); await t.login();
}

/** Eine Datei einer Mail: ihr Inhalt, sonst Status und `code`. */
export const file = (t) => async (uid, what, uidv) => {
  const r = await fetch(`${t.app.base}/api/message/INBOX/${encodeURIComponent(uid)}/${what}${what.includes('?') ? '&' : '?'}${t.q}${uidv === undefined ? '' : `&uidv=${uidv}`}`, { headers: { cookie: t.call.cookie() } });
  const text = await r.text();
  return r.status === 200 ? text.trim() : [r.status, text ? JSON.parse(text).code : undefined];
};

/** Führt Fälle aus. Je Zeile [Art des Mailservers, Fälle] ein eigener Server, alle gleichzeitig. */
export async function run(...worlds) {
  await Promise.all(worlds.map(async ([name, ...cases]) => {
    let t;
    try {
      t = await setUp(name);
      for (const c of cases) await c(t);
    } catch (e) {
      ok(false, e.stack || e.message);
      console.log(t?.app?.out.join('').slice(-3000));
    } finally { await t?.close(); }
  }));
  console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
  process.exit(fail ? 1 : 0);
}
