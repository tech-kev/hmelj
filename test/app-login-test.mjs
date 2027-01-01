// Der Mailserver lehnt die Anmeldung ab: Die App darf ihn nicht mit falschen Anmeldungen
// überziehen, sonst sperrt er das Konto (server/loginPause.js). Gezählt wird am Mailserver.
// Und: Was nur an einer Mail liegt, darf nicht aussehen, als wäre der Mailserver weg.
//
//   node --openssl-legacy-provider test/app-login-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { run, same, ok, until, uuid, ask, file, forget, uidsOf, sleep } from './app-actions-kit.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-login-'));
Object.assign(process.env, { DATA_DIR: dir, CACHE_DIR: dir, LOG: 'none' });
const loginPause = await import('../server/loginPause.js'), { refused } = await import('../server/appActions.js');
const { runAsAccount, runWithAccount } = await import('../server/session.js');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

/** Wie oft sich hmelj dabei vergeblich anmeldet. */
const tries = async (t, fn) => { const before = t.refusals; const r = await fn(); return [t.refusals - before, r]; };
const quiet = async (t) => { for (let n = -1; n !== t.refusals; await sleep(1200)) n = t.refusals; };
/** Die Kontoeinstellungen speichern. Was dabei am Mailserver gilt, bestimmt `t.offline`. */
const save = (t) => t.call('PUT', `/api/accounts/${t.acc.id}`, { label: t.name, senderName: 'Ich', ...t.box.input });

const MANY = 25;
async function rejected(t) {
  const bodies = ask(t), mails = [];
  for (let i = 0; i < MANY - 1; i++) t.box.put(`Viele ${i}`);
  const last = await t.fresh('Die letzte'), known = await t.fresh('Gelesen');
  await t.call('GET', `/api/message/INBOX/${encodeURIComponent(known.uid)}?${t.q}`);
  for (let i = 0; i < MANY - 1; i++) mails.push(await t.mailIn(`Viele ${i}`));
  mails.push(last);
  const uids = mails.map((m) => m.uid), id = uuid();
  const action = { id, kind: 'flags', mails: [last], add: ['\\Seen'] };
  await forget(t, mails, () => { t.offline = 401; });
  await quiet(t); // der Abgleich beim Start hat es auch schon versucht
  await save(t); await quiet(t);

  let [n, r] = await tries(t, () => bodies(uids));
  same([n, r.status, r.code, r.messages], [1, 503, 'login-rejected', undefined], `${t.name}: ${MANY} Mails, eine Anmeldung`);
  ok(r.retryAfter > 50 && r.retryAfter <= 60, '  und wann wieder zu fragen ist', String(r.retryAfter));
  [n, r] = await tries(t, () => bodies(uids));
  same([n, r.status, r.code], [0, 503, 'login-rejected'], '  in der Pause fragt niemand');
  [n, r] = await tries(t, () => bodies([known.uid, ...uids.slice(0, 5)]));
  same([n, r.status, uidsOf(r), r.failed.length, new Set(Object.values(r.reasons)).size, r.reasons[uids[0]], r.retryAfter > 0], [0, 200, [String(known.uid)], 5, 1, 'login-rejected', true], '  was hmelj selbst hat, kommt');
  [n, r] = await tries(t, async () => [await file(t)(last.uid, 'attachment/0?app=1'), await file(t)(last.uid, 'cid/x?app=1'), ...last.uidv ? [await file(t)(last.uid, 'attachments.zip', last.uidv)] : []]);
  same([n, r.every(([status, code]) => status === 503 && code === 'login-rejected')], [0, true], '  auch nicht für Anhänge');
  [n, r] = await tries(t, () => t.raw(action));
  same([n, r.status, r.body.code, r.body.retryAfter > 0], [0, 503, 'login-rejected', true], '  und nicht für Aktionen');

  const ids = await t.call('GET', '/api/identities'), identityId = (ids.identities || ids).find((i) => i.accountId === t.acc.id)?.id;
  [n, r] = await tries(t, async () => {
    const x = await fetch(`${t.app.base}/api/send?${t.q}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: t.call.cookie() },
      body: JSON.stringify({ sendKey: uuid(), identityId, to: 'x@y.example', subject: 'Weiter', text: 'x', attachments: [{ ref: { account: t.acc.id, ...last, index: 0 } }] }) });
    return { status: x.status, ...(await x.json()) };
  });
  same([n, r.status, r.code, r.attachment, r.retryAfter > 0], [0, 503, 'login-rejected', 0, true], '  auch nicht für einen Anhang als Verweis');

  [n, r] = await tries(t, () => file(t)(last.uid, 'attachment/0'));
  same([n, r[0]], [1, 503], '  die Weboberfläche fragt trotzdem');
  [n, r] = await tries(t, () => bodies(uids, { neutral: undefined }));
  same([n, r.status, r.messages, r.failed?.length], [1, 200, [], MANY], '  sie bekommt dieselbe Antwort wie bisher, mit einer Anmeldung statt 25');

  await save(t); await quiet(t);
  [n, r] = await tries(t, () => t.raw(action));
  same([n, r.status, r.body.code], [1, 503, 'login-rejected'], 'neu gespeichert, immer noch falsch: wieder genau ein Versuch, die Aktion bleibt offen');

  t.offline = false;
  await save(t);
  r = await bodies(uids);
  same([r.status, r.messages?.length, r.failed], [200, MANY, []], 'richtige Zugangsdaten: sofort alles da');
  r = await t.raw(action);
  same([r.status, r.body.mails?.[0].status, t.box.see('Die letzte')[0].endsWith(':S')], [200, 'done', true], '  und die Aktion wird ausgeführt');

  await forget(t, mails.slice(0, 2), () => { t.offline = 401; });
  await quiet(t);
  same((await bodies(uids.slice(0, 2))).code, 'login-rejected', 'noch einmal abgelehnt');
  t.offline = false;
  same((await bodies(uids.slice(0, 2))).code, 'login-rejected', '  der Mailserver nimmt sie wieder an, hmelj weiß es noch nicht');
  await t.call('POST', `/api/sync-now?${t.q}`);
  same((await bodies(uids.slice(0, 2))).messages?.length, 2, '  eine Anmeldung auf anderem Weg beendet die Pause');
}

/** Microsoft und JMAP: dasselbe im Kleinen. */
async function rejectedToken(t) {
  const bodies = ask(t), mails = [];
  for (let i = 0; i < 5; i++) mails.push(await t.fresh(`Mail ${i}`));
  const uids = mails.map((m) => m.uid);
  await forget(t, mails, () => { t.offline = 401; });
  await quiet(t);
  await bodies(uids);
  const [n, r] = await tries(t, () => bodies(uids));
  same([n, r.status, r.code, r.retryAfter > 0], [0, 503, 'login-rejected', true], `${t.name}: in der Pause fragt niemand`);
  const [m, a] = await tries(t, () => t.raw({ id: uuid(), kind: 'flags', mails: [mails[0]], add: ['\\Seen'] }));
  same([m, a.status, a.body.code], [0, 503, 'login-rejected'], '  auch nicht für Aktionen');
  t.offline = false;
  await t.call('POST', `/api/sync-now?${t.q}`).catch(() => {});
  if (t.name === 'jmap') same((await bodies(uids)).messages?.length, 5, '  nach einer gelungenen Anmeldung geht es weiter');
}

/** Die Live-Überwachung verbindet sich ohne Anfrage eines Benutzers. Auch sie muss nach
 *  einer Ablehnung von selbst zurückkommen, sonst kommt Neues erst mit dem nächsten Abruf. */
async function watched(t) {
  const m = await t.fresh('Vorher');
  await t.call('PATCH', `/api/accounts/${t.acc.id}`, { monitorMode: 'idle' });
  const before = t.refusals;
  await forget(t, [m], () => { t.offline = 401; }); // neu gestartet: der regelmäßige Abruf hat es gleich versucht und kommt erst in fünf Minuten wieder
  ok(await until(() => t.refusals > before), 'Live-Überwachung: abgelehnt');
  await quiet(t);
  t.offline = false;
  t.box.put('Live');
  ok(await until(() => t.mailIn('Live'), 40000), '  sie meldet sich von selbst wieder an und holt, was neu ist');
}

/** Nein, aber nicht wegen des Kennworts. */
async function busy(t) {
  const bodies = ask(t), a = await t.fresh('Erste'), b = await t.fresh('Zweite');
  for (const [no, what] of [[['UNAVAILABLE', 'Authentication failure'], 'Anmeldung gerade gestört'], [['ALERT', 'Too many simultaneous connections'], 'zu viele Verbindungen'], [null, 'nicht erreichbar']]) {
    await forget(t, [a, b], () => { t.offline = no ? 401 : true; t.loginNo = no; });
    await quiet(t);
    same([(await bodies([a.uid, b.uid])).code, (await file(t)(a.uid, 'attachment/0?app=1'))[1]], ['try-again', 'try-again'], `${what}: später noch einmal, nicht „abgelehnt“`);
    t.offline = false; t.loginNo = null;
    same((await bodies([a.uid, b.uid])).messages?.length, 2, '  ohne Pause');
  }
}

/** Der Mailserver ist da, nur diese eine Mail gibt er nicht heraus. */
const empty = {
  ews: (t, m) => { t.box.ews.items.get(m.uid).noContent = true; },
  graph: (t, m) => { t.graph.messages.get(m.uid).noContent = true; },
  jmap: (t, m) => { const { emails, blobs } = t.box.jm.state; blobs.set(emails.get(m.uid).blobId, Buffer.alloc(0)); },
};
async function oneBad(t) {
  const bodies = ask(t), good = await t.fresh('Gut'), bad = await t.fresh('Leer');
  await forget(t, [good, bad], () => empty[t.name](t, bad));
  let r = await bodies([bad.uid]);
  same([r.status, r.failed, r.reasons], [200, [bad.uid], { [bad.uid]: 'unreadable' }], `${t.name}: eine Mail ohne Inhalt liegt an der Mail`);
  same((await file(t)(bad.uid, 'attachment/0?app=1'))[1], undefined, '  ihr Anhang ebenso');
  r = await bodies([bad.uid, good.uid]);
  same([uidsOf(r), r.failed], [[String(good.uid)], [bad.uid]], '  die anderen kommen');
  if (t.name !== 'ews') return;
  const item = t.box.ews.items.get(bad.uid);
  item.noUpdate = 'ErrorInvalidPropertySet';
  const a = await t.act('flags', [bad, good], { add: ['\\Seen'] });
  same(a.mails.map((m) => [m.status, m.reason]), [['failed', 'refused'], ['done', undefined]], '  eine, die Exchange nicht ändern will, hält die Aktion nicht ewig offen');
  item.noItem = true;
  r = await bodies([bad.uid]);
  same([r.status, r.gone, r.failed], [200, [bad.uid], []], '  und was Exchange nicht mehr findet, ist weg');
}

/* ---------- die Pause selbst ---------- */
{
  const asApp = (fn) => runAsAccount({ id: 'u', username: 'anna' }, 'k', () => runWithAccount('k', fn, { heedPause: true })), other = (fn) => runAsAccount({ id: 'u', username: 'anna' }, 'k', fn);
  const no = (text, more) => Object.assign(new Error(text), { authenticationFailed: true, responseText: text, ...more });
  const shut = (now) => asApp(() => { try { loginPause.gate('k', now); return 0; } catch (e) { return e.retryAfter; } });
  let now = 1e12; const waits = [];
  for (let i = 0; i < 6; i++) { waits.push(loginPause.rejected('k', 'Nein', now)); same([shut(now) > 0, shut(now + waits[i] * 1000)], [true, 0], `Pause ${i + 1}: ${waits[i]} s`); loginPause.rejected('k', 'Nein', now + 1000); now += waits[i] * 1000; }
  same(waits, [60, 120, 240, 480, 600, 600], 'sie verdoppelt sich bis zehn Minuten, und was in ihr scheitert, verlängert sie nicht');
  loginPause.accepted('k');
  same(loginPause.rejected('k', 'Nein', now), 60, 'nach einer gelungenen Anmeldung beginnt sie wieder klein');

  // Nach der Pause sieht einer nach, die übrigen warten auf ihn.
  loginPause.forget('k'); loginPause.rejected('k', 'Nein', Date.now() - 61e3);
  let end; const first = asApp(() => loginPause.attempt('k', () => new Promise((r) => { end = r; })));
  same([shut(Date.now()) > 0, await asApp(() => loginPause.attempt('k', async () => 1).catch((e) => e.loginRejected)), await other(() => loginPause.attempt('k', async () => 2, () => false))], [true, true, 2], 'nach der Pause sieht nur einer nach, die Weboberfläche darf immer');
  end(); await first;
  same(shut(Date.now()), 0, '  gelingt es ihm, geht es für alle weiter');

  // Neue Zugangsdaten, während die alten noch unterwegs sind.
  const old = asApp(() => loginPause.attempt('k', async () => { await sleep(20); throw no('Invalid credentials'); })).catch((e) => e);
  loginPause.forget('k');
  same([(await old).loginRejected, shut(Date.now())], [false, 0], 'eine Ablehnung der alten Zugangsdaten hält die neuen nicht auf');

  same([no('Invalid credentials'), no('LOGIN failed.'), { httpStatus: 401 }, { graphStatus: 401 }, { needsReauth: true }].map(loginPause.isRejection), [true, true, true, true, true], 'abgelehnt');
  same([no('x', { serverResponseCode: 'UNAVAILABLE' }), no('Temporary authentication failure'), no('Too many simultaneous connections'), no('Account exceeded command or bandwidth limits.'), { httpStatus: 503 }, { graphStatus: 403 }, { code: 'ECONNREFUSED' }, new Error('timed out')].map(loginPause.isRejection), Array(8).fill(false), 'nicht abgelehnt');
  same(['ErrorMessageSizeExceeded', 'ErrorExceededConnectionCount', 'ErrorMailboxMoveInProgress', 'ErrorMailboxFailover'].map((c) => refused({ ewsResponseCode: c })), [true, false, false, false], 'zu groß bleibt zu groß, zu viele Verbindungen oder ein Umzug des Postfachs nicht');
}

await run(['imap', rejected, busy, watched], ['ews', rejected, oneBad], ['graph', oneBad, rejectedToken], ['jmap', oneBad, rejectedToken]);
