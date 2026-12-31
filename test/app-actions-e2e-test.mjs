// Aktionen der Android-App genau einmal (server/appActions.js), durch den ganzen Server
// und gegen alle vier Arten von Mailserver: jede Art von Aktion mit ihrer Rücknahme,
// dieselbe Kennung ein zweites Mal, verlorene Antworten, eine Verbindung, die mitten in
// der Aktion abbricht, und ein Hmelj, das mitten in der Aktion beendet wird.
//
//   node --openssl-legacy-provider test/app-actions-e2e-test.mjs [imap|ews|graph|jmap]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto'; import { Readable } from 'node:stream';
import { startHmelj, startImap, startSmtp, api, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockEws } from './mock-ews-server.js';
import { startMockGraph } from './mock-graph-server.js';
import { startMockOAuth } from './mock-oauth-server.js';
import { startMockJmap } from './mock-jmap-server.js';

const only = process.argv[2];
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const same = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `erwartet ${JSON.stringify(b)}, bekommen ${JSON.stringify(a)}`);
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const r = await fn(); if (r) return r; } return null; };
const uuid = () => crypto.randomUUID();
const HOUR = 3600e3;

const USER = 'me@test.local', PASS = 'geheim';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-actions-'));
const smtp = await startSmtp();
const graph = await startMockGraph(await freePort()), oauth = await startMockOAuth(await freePort());
fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({ microsoft: { clientId: 'mock-ms', authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl } }));
const port = await freePort();
let app;
const boot = async () => { app = await startHmelj({ dataDir: dir, port, extraEnv: { HMELJ_GRAPH_BASE: graph.base } }); };
const kill = async () => { if (app.child.exitCode === null && !app.child.signalCode) { const gone = new Promise((r) => app.child.once('exit', r)); app.close(); await gone; } };

/** Was der Mailserver mit dem nächsten ändernden Befehl macht:
 *  dead: nicht ausgeführt, Verbindung weg       drop: ausgeführt, Verbindung weg
 *  kill-before, kill-after: Hmelj stirbt vor bzw. nach der Ausführung
 *  no: abgelehnt      slow: erst nach einer halben Sekunde */
let fault = null, changes = 0, offline = false;
const take = () => { const f = fault; fault = null; return f; };

/** Klinkt sich vor die Anfragen eines der nachgebauten HTTP-Server. */
function tap(server, isChange) {
  const [real] = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), text = body.toString();
    if (offline) return req.socket?.destroy();
    const change = isChange(req, text), f = change ? take() : null;
    if (change) changes++;
    if (f === 'dead' || f === 'kill-before') { if (f !== 'dead') await kill(); return req.socket?.destroy(); }
    if (f === 'no') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"ErrorInvalidRequest","message":"Nein"}}'); }
    if (f === 'slow') await sleep(500);
    const again = new Readable({ read() {} });
    Object.assign(again, { method: req.method, url: req.url, headers: req.headers });
    Object.defineProperty(again, 'socket', { value: req.socket });
    again.push(body); again.push(null);
    if (f === 'drop' || f === 'kill-after') res.end = () => { (f === 'drop' ? Promise.resolve() : kill()).then(() => req.socket?.destroy()); return res; };
    real(again, res);
  });
}

const flagsOf = (seen, flagged) => `${seen ? 'S' : ''}${flagged ? 'F' : ''}`;
let n = 0;
const rfc = (subject, id = `Mail-${++n}@Test.local`) => [
  'From: Absender <a@b.example>', `To: ${USER}`, `Subject: ${subject}`, `Date: ${new Date(Date.now() - HOUR).toUTCString()}`, `Message-ID: <${id}>`,
  'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'Hallo', ''].join('\r\n');
const subjectOf = (raw) => /^Subject: (.*)$/m.exec(String(raw))[1].trim();

const BACKENDS = {
  async imap() {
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
        changes++;
        const f = take();
        if (f === 'no') { conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Nein' }] }, 'FAIL', parsed, data); return cb(); }
        if (f === 'dead') { conn.socket?.destroy(); return cb(); }
        if (f === 'kill-before') { await kill(); conn.socket?.destroy(); return cb(); }
        if (f === 'drop' || f === 'kill-after') { real(conn, parsed, data, () => {}); if (f !== 'drop') await kill(); conn.socket?.destroy(); return cb(); }
        if (f === 'slow') await sleep(500);
        return real(conn, parsed, data, cb);
      });
    }
    return {
      input: {
        type: 'imap', email: USER, sentFolder: 'Sent', trashFolder: 'Trash', archiveFolder: 'Archiv', junkFolder: 'Junk',
        imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
        smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: USER, pass: PASS },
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
  async ews() {
    const ews = await startMockEws();
    tap(ews.server, (req, body) => /^NTLM TlRMTVNTUAAD/.test(req.headers.authorization || '') && /<m:(MoveItem|UpdateItem|DeleteItem|CopyItem)[ >]/.test(body));
    const names = new Map([['inbox', 'INBOX'], ['trash', 'Trash'], ['junk', 'Junk'], ['projekt', 'Projekt Köln'], ['unter', 'Projekt Köln/2026'], ['sent', 'Sent']].map(([k, v]) => [ews.ids[k], v]));
    return {
      input: { type: 'ews', email: 'chef@firma.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Projekt Köln/2026', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } },
      target: 'Projekt Köln', archive: 'Projekt Köln/2026', junk: 'Junk', trash: 'Trash',
      put: (subject) => { const i = ews.items.get(ews.mail(subject, 'Hallo', 60)); i.raw = i.raw.replace(/<ews\d+@/, `<Mail-${++n}@`); },
      see: (subject) => [...ews.items.values()].filter((i) => subjectOf(i.raw) === subject).map((i) => `${names.get(i.folder) || ews.folders.get(i.folder).name}:${flagsOf(i.read, i.flag === 'Flagged')}`),
      close: () => ews.close(),
    };
  },
  async graph(call) {
    tap(graph.server, (req, body) => /\/(move|copy)$/.test(req.url) || ['PATCH', 'DELETE'].includes(req.method) || (req.url === '/$batch' && /"method":"(POST|PATCH|DELETE)"/.test(body)));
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
  async jmap() {
    const jm = startMockJmap(), url = await jm.start();
    tap(jm.server, (req, body) => /"Email\/set"/.test(body));
    const names = { 'mb-inbox': 'INBOX', 'mb-biblos': 'INBOX/Biblos' };
    const nameOf = (id) => names[id] || jm.state.mailboxes.get(id).name;
    return {
      input: { type: 'jmap', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', junkFolder: 'Junk Mail', archiveFolder: 'Archiv', jmap: { url, user: 'me@example.com', pass: 'secret' } },
      target: 'INBOX/Biblos', archive: 'Archiv', junk: 'Junk Mail', trash: 'Deleted Items', create: ['Archiv'],
      put: (subject) => jm.addEmail(Buffer.from(rfc(subject)), { 'mb-inbox': true }, {}, new Date(Date.now() - HOUR).toISOString()),
      see: (subject) => [...jm.state.emails.values()].filter((e) => e.subject === subject).map((e) => `${Object.keys(e.mailboxIds).map(nameOf).join('+')}:${flagsOf(e.keywords.$seen, e.keywords.$flagged)}`),
      close: () => jm.close(),
    };
  },
};

const servers = [];
try {
  await boot();
  let call = api(app.base);
  const login = async () => { call = api(app.base); await call('POST', '/api/login', { username: 'kevin', password: 'ein-passwort' }); };
  await call('POST', '/api/signup', { username: 'kevin', password: 'ein-passwort' });
  await call('PATCH', '/api/admin/settings', { allowSignup: true });

  for (const [name, start] of Object.entries(BACKENDS)) {
    if (only && only !== name) continue;
    console.log(`\n===== ${name} =====`);
    const box = await start(call);
    servers.push(box);
    const acc = await call('POST', '/api/accounts', { label: name, senderName: 'Ich', ...box.input });
    const q = `account=${acc.id}`;
    for (const p of box.create || []) await call('POST', `/api/folders?${q}`, { path: p });
    /** Wie call, aber mit dem Status und ohne zu werfen. */
    const raw = async (body, { signal, base = app.base, cookie = call.cookie(), query = q } = {}) => {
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
    const states = (a) => a.mails.map((m) => m.status);
    /** Die Antwort muss auf genau die Mail zeigen, die wirklich dort liegt: nachsehen, indem man sie markiert. */
    const pointsRight = async (a, subject, where) => {
      const now = a.mails[0].now;
      if (now?.folder !== where) return false;
      const r = await act('flags', [{ ...now, messageId: null }], { add: ['\\Flagged'] });
      const right = r.mails[0].status === 'done' && box.see(subject)[0].endsWith('F');
      await undo(r);
      return right;
    };

    console.log('jede Art von Aktion, und ihre Rücknahme');
    let m = await fresh('Eins');
    let a = await act('flags', [m], { add: ['\\Seen', '\\Flagged'] });
    same([states(a), box.see('Eins')], [['done'], ['INBOX:SF']], 'gelesen und markiert');
    same(a.mails[0].now, { folder: 'INBOX', uid: m.uid, uidv: m.uidv }, 'an ihrem Platz');
    same(states(await act('flags', [m], { add: ['\\Seen'] })), ['already'], 'noch einmal: war schon so');
    same([states(await undo(a)), box.see('Eins')], [['done'], ['INBOX:']], 'zurückgenommen');
    a = await act('flags', [m], { add: ['\\Flagged'] });
    const plus = await act('flags', [m], { add: ['\\Seen', '\\Flagged'] });
    await undo(plus);
    same(box.see('Eins'), ['INBOX:F'], 'die Rücknahme lässt, was vorher schon war');
    await undo(a);

    a = await act('move', [m], { target: box.target });
    same([states(a), box.see('Eins')], [['done'], [`${box.target}:`]], 'verschoben');
    ok(await pointsRight(a, 'Eins', box.target), 'die Antwort nennt die neue Adresse', JSON.stringify(a.mails));
    const before = changes;
    same([await raw({ id: a.id, kind: 'move', mails: [m], target: box.target, at: Date.now() }), changes], [{ status: 200, body: a }, before], 'dieselbe Kennung noch einmal: dieselbe Antwort, und am Mailserver geschieht nichts');
    let b = await undo(a);
    same([states(b), box.see('Eins')], [['done'], ['INBOX:']], 'zurückgenommen');
    ok(await pointsRight(b, 'Eins', 'INBOX'), 'auch deren Antwort stimmt');
    same([(await raw({ id: b.id, kind: 'undo', of: a.id })).body, box.see('Eins')], [b, ['INBOX:']], 'die Rücknahme zweimal geschickt: nichts weiter');
    // Die App kennt noch die Adresse von ganz am Anfang.
    a = await act('refile', [m], { box: 'archive' });
    same([states(a), box.see('Eins')], [['done'], [`${box.archive}:`]], 'mit einer veralteten Adresse archiviert: an der Message-ID gefunden');
    same(states(await act('refile', [m], { box: 'archive' })), ['already'], 'schon im Archiv');
    b = await act('refile', [a.mails[0].now], { box: 'archive', revert: true });
    same(box.see('Eins'), ['INBOX:'], 'aus dem Archiv zurück');
    await undo(b);
    same(box.see('Eins'), [`${box.archive}:`], 'und das zurückgenommen');
    await undo(a);
    a = await act('refile', [m], { box: 'junk' });
    same(box.see('Eins'), [`${box.junk}:`], 'als Spam');
    await undo(a);
    same(box.see('Eins'), ['INBOX:'], 'doch keiner');
    a = await act('delete', [m]);
    ok(states(a)[0] === 'done' && box.see('Eins')[0].startsWith(`${box.trash}:`), 'gelöscht, in den Papierkorb', JSON.stringify([a, box.see('Eins')]));
    same(states(await act('delete', [m])), ['already'], 'zweimal gelöscht bleibt einmal gelöscht');
    same([states(await act('move', [m], { target: box.target })), box.see('Eins').length], [['gone'], 1], 'was woanders gelöscht wurde, holt eine alte Aktion nicht zurück');
    await undo(a);
    same(box.see('Eins'), ['INBOX:'], 'wiederhergestellt, und ungelesen wie zuvor');

    const wakeAt = Date.now() + 2 * HOUR;
    a = await act('snooze', [m], { wakeAt });
    const asleep = await call('GET', '/api/snoozed');
    ok(states(a)[0] === 'done' && asleep.length === 1 && asleep[0].id === a.mails[0].snoozeId && asleep[0].wakeAt === wakeAt && !box.see('Eins')[0].startsWith('INBOX:'), 'zurückgestellt, und die Antwort nennt den Eintrag', JSON.stringify([a, asleep]));
    const slept = box.see('Eins');
    b = await act('resnooze', [{ snoozeId: a.mails[0].snoozeId }], { wakeAt: wakeAt + HOUR });
    same([states(b), (await call('GET', '/api/snoozed'))[0].wakeAt], [['done'], wakeAt + HOUR], 'andere Zeit');
    await undo(b);
    same((await call('GET', '/api/snoozed'))[0].wakeAt, wakeAt, 'doch die alte');
    b = await act('wake', [{ snoozeId: a.mails[0].snoozeId }]);
    same([states(b), box.see('Eins'), (await call('GET', '/api/snoozed')).length], [['done'], ['INBOX:'], 0], 'zurückgeholt');
    ok(await pointsRight(b, 'Eins', 'INBOX'), 'mit ihrer Adresse');
    same(states(await act('wake', [{ snoozeId: a.mails[0].snoozeId }])), ['already'], 'schon zurück');
    b = await undo(b);
    same([box.see('Eins'), (await call('GET', '/api/snoozed'))[0]?.id], [slept, a.mails[0].snoozeId], 'das Zurückholen zurückgenommen: sie schläft wieder, unter demselben Eintrag');
    b = await undo(a);
    same([states(b), box.see('Eins'), (await call('GET', '/api/snoozed')).length], [['done'], ['INBOX:'], 0], 'das Zurückstellen zurückgenommen');

    console.log('„Wieder da“');
    m = await fresh('Wieder');
    await act('snooze', [m], { wakeAt: Date.now() + 1500 });
    const back = await until(async () => { const l = (await call('GET', `/api/messages/INBOX?${q}`)).messages.find((x) => x.subject === 'Wieder'); return l?.returned && l; });
    ok(back, 'sie kommt zu ihrer Zeit zurück');
    const returnedId = back.returned.ids[0];
    const onTop = async () => !!(await call('GET', `/api/messages/INBOX?${q}`)).messages.find((x) => x.subject === 'Wieder')?.returned?.top;
    a = await act('returned-done', [{ returnedId }]);
    same([states(a), await onTop()], [['done'], false], 'abgehakt');
    same(states(await act('returned-done', [{ returnedId }])), ['already'], 'zweimal abgehakt');
    same([states(await undo(a)), await onTop()], [['done'], true], 'zurückgenommen');
    await act('returned-done', [{ returnedId }]);
    same([states(await act('returned-restore', [{ returnedId }])), await onTop()], [['done'], true], 'wiederhergestellt');
    same(states(await act('returned-done', [{ returnedId: uuid() }])), ['gone'], 'einen unbekannten Eintrag gibt es nicht');

    console.log('die Antwort geht verloren');
    m = await fresh('Verschluckt');
    const id = uuid(), body = { id, kind: 'move', mails: [m], target: box.target, at: Date.now() };
    fault = 'slow';
    let count = changes;
    const cut = new AbortController();
    const first = raw(body, { signal: cut.signal }).catch((e) => e.name);
    await until(() => changes > count);
    cut.abort();
    const [second, third] = await Promise.all([raw(body), raw(body)]);
    same([await first, second.body.mails.map((x) => x.status), second.body, box.see('Verschluckt')], ['AbortError', ['done'], third.body, [`${box.target}:`]], 'abgebrochen und zweimal gleichzeitig wiederholt: einmal verschoben, dieselbe Antwort');
    same(changes, count + 1, 'ein einziger Befehl am Mailserver');

    const cases = [
      ['move', { target: box.target }, `${box.target}:`], ['refile', { box: 'archive' }, `${box.archive}:`], ['delete', {}, `${box.trash}:`],
      ['flags', { add: ['\\Seen'] }, 'INBOX:S'], ['snooze', { wakeAt: Date.now() + 3 * HOUR }, slept[0]],
    ];
    for (const how of ['dead', 'drop', 'kill-before', 'kill-after']) {
      console.log({ dead: 'die Verbindung zum Mailserver bricht ab, bevor er etwas tut', drop: 'sie bricht ab, nachdem er es getan hat', 'kill-before': 'Hmelj wird beendet, bevor der Mailserver etwas tut', 'kill-after': 'Hmelj wird beendet, nachdem der Mailserver es getan hat' }[how]);
      for (const [kind, more, where] of cases) {
        const subject = `${how} ${kind}`;
        const mail = await fresh(subject), other = await fresh(`${subject} 2`);
        const req = { id: uuid(), kind, mails: [mail, other], at: Date.now(), ...more };
        fault = how;
        let r = await raw(req).catch(() => null);
        if (how.startsWith('kill')) {
          ok(r === null, `${kind}: ohne Antwort`, JSON.stringify(r));
          await kill(); await boot(); await login();
          r = await raw(req);
        }
        for (let i = 0; r.status === 503 && i < 5; i++) { await sleep(200); r = await raw(req); }
        const wanted = kind === 'delete' ? box.see(subject)[0]?.startsWith(where) : box.see(subject)[0] === where;
        ok(r.status === 200 && box.see(subject).length === 1 && box.see(`${subject} 2`).length === 1 && wanted && states(r.body).every((s) => s === 'done'), `${kind}: beide genau einmal, am richtigen Ort`, JSON.stringify([r, box.see(subject), box.see(`${subject} 2`)]));
        if (kind !== 'delete' && kind !== 'flags') ok(await pointsRight(r.body, subject, where.slice(0, where.indexOf(':'))), `${kind}: mit der richtigen Adresse`, JSON.stringify(r.body.mails));
        if (kind === 'snooze') ok((await call('GET', '/api/snoozed')).filter((s) => s.subject?.startsWith(subject)).length === 2, 'snooze: ein Eintrag je Mail');
        const u = await undo(r.body);
        same([states(u), box.see(subject), box.see(`${subject} 2`)], [['done', 'done'], ['INBOX:'], ['INBOX:']], `${kind}: und die Rücknahme stellt alles wieder her`);
      }
    }
    same((await call('GET', '/api/snoozed')).length, 0, 'nichts schläft mehr');

    console.log('auch die Rücknahme und das Zurückholen überstehen es');
    m = await fresh('Zurück');
    a = await act('refile', [m], { box: 'junk' });
    let req = { id: uuid(), kind: 'undo', of: a.id, at: Date.now() };
    fault = 'kill-after';
    ok(await raw(req).catch(() => null) === null, 'die Rücknahme bricht ab');
    await kill(); await boot(); await login();
    b = await raw(req);
    same([b.body.mails.map((x) => x.status), box.see('Zurück')], [['done'], ['INBOX:']], 'und ist einmal geschehen');
    a = await act('snooze', [m], { wakeAt });
    req = { id: uuid(), kind: 'wake', mails: [{ snoozeId: a.mails[0].snoozeId }], at: Date.now() };
    fault = 'kill-after';
    await raw(req).catch(() => null);
    await kill(); await boot(); await login();
    b = await raw(req);
    same([b.body.mails.map((x) => x.status), box.see('Zurück').length, box.see('Zurück')[0].split(':')[0], (await call('GET', '/api/snoozed')).length], [['done'], 1, 'INBOX', 0], 'das Zurückholen auch');
    ok(await pointsRight(b.body, 'Zurück', 'INBOX'), 'mit der richtigen Adresse', JSON.stringify(b.body));

    console.log('der Mailserver sagt nein');
    m = await fresh('Nein');
    fault = 'no';
    a = await raw({ id: uuid(), kind: 'move', mails: [m], target: 'Gibt es nicht' });
    fault = null;
    same([a.status, a.body.mails[0].status, a.body.mails[0].reason, a.body.mails[0].now?.folder, box.see('Nein')], [200, 'failed', 'folder-gone', 'INBOX', ['INBOX:']], 'den Ordner gibt es nicht mehr: gescheitert, mit Grund, und sie liegt noch da');

    if (name === 'imap') await onlyImap({ box, q, acc, raw, act, undo, fresh, states, login, call: (...x) => call(...x), mailIn });
  }
} catch (e) {
  fail++;
  console.log('  ✗ ' + (e.stack || e.message));
  console.log(app?.out.join('').slice(-3000));
} finally {
  await kill();
  for (const s of servers) await s.close();
  graph.server.closeAllConnections?.(); await graph.close().catch(() => {}); oauth.close?.(); await smtp.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);

async function onlyImap() {}
