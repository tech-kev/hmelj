// Inhalte und Anhänge für die Android-App: Liegt es am Mailserver oder an der Mail, und
// gehört die Nummer noch zu derselben Mail? (/bodies, /attachment, /cid in server/index.js)
//
//   node --openssl-legacy-provider test/app-bodies-test.mjs
import fs from 'node:fs'; import path from 'node:path';
import Database from 'better-sqlite3';
import { run, same, until, uuid, HOUR, USER } from './app-actions-kit.mjs';
import { parseMessage } from '../server/messageParse.js';

const ask = (t) => async (uids, more = {}) => {
  const r = await fetch(`${t.app.base}/api/messages/INBOX/bodies?${t.q}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: t.call.cookie() }, body: JSON.stringify({ uids, neutral: true, whole: true, ...more }) });
  return { status: r.status, ...(await r.json()) };
};
const uidsOf = (r) => r?.messages?.map((m) => String(m.uid));
/** hmelj hat von diesen Mails nur noch die Zeile. Den Inhalt neuer holt es sonst von selbst,
 *  deshalb ist der Mailserver schon gestört (`trouble`), wenn es wieder startet. */
async function forget(t, mails, trouble) {
  await t.kill();
  const db = new Database([path.join(t.dir, 'cache.sqlite'), path.join(t.dir, 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x)));
  for (const m of mails) db.prepare('DELETE FROM message_content WHERE folder=? AND uid=?').run(m.folder, String(m.uid));
  db.close();
  trouble();
  await t.boot(); await t.login();
}

/** Eine Datei einer Mail: ihr Inhalt, sonst Status und `code`. */
const file = (t) => async (uid, what, uidv) => {
  const r = await fetch(`${t.app.base}/api/message/INBOX/${encodeURIComponent(uid)}/${what}${what.includes('?') ? '&' : '?'}${t.q}${uidv === undefined ? '' : `&uidv=${uidv}`}`, { headers: { cookie: t.call.cookie() } });
  const text = await r.text();
  return r.status === 200 ? text.trim() : [r.status, text ? JSON.parse(text).code : undefined];
};
const FILES = ['attachment/0', 'cid/bild', 'attachment/0/text', 'attachments.zip'];

/** Der Mailserver ist weg oder nimmt die Anmeldung nicht an. */
async function away(t) {
  const bodies = ask(t), a = await t.fresh('Erste'), b = await t.fresh('Zweite'), known = await t.fresh('Gelesen');
  await t.call('GET', `/api/message/INBOX/${encodeURIComponent(known.uid)}?${t.q}`); // jetzt in der Datenbank
  for (const [how, what] of [[true, 'nicht erreichbar'], [401, 'Anmeldung abgelehnt']]) {
    await forget(t, [a, b], () => { t.offline = how; });
    let r = await bodies([a.uid, b.uid]);
    same([r.status, r.code, r.messages], [503, 'try-again', undefined], `${t.name}, ${what}: später noch einmal`);
    r = await bodies([known.uid, a.uid]);
    same([r.status, uidsOf(r), r.failed, r.reasons, r.gone], [200, [String(known.uid)], [a.uid], { [a.uid]: 'later' }, []], '  was hmelj selbst hat, kommt trotzdem, die andere später');
    r = await bodies([a.uid, b.uid], { neutral: undefined });
    same([r.status, r.messages, r.gone, r.failed], [200, [], [], [a.uid, b.uid]], '  die Weboberfläche bekommt dieselbe Antwort wie bisher');
    const got = []; for (const what of FILES) got.push(await file(t)(a.uid, what));
    same(got, FILES.map(() => [503, 'try-again']), '  Anhänge und Bilder auch');
    const act = await t.raw({ id: uuid(), kind: 'flags', mails: [a], add: ['\\Seen'] });
    same([act.status, act.body.code], [503, 'try-again'], '  auch eine Aktion ist damit nicht gescheitert');
    t.offline = false;
    if (how === 401 && t.name === 'graph') return; // Microsoft verlangt dann eine neue Anmeldung
    r = await until(async () => { const x = await bodies([a.uid, b.uid]); return x.status === 200 && x.messages.length === 2 && x; });
    same([uidsOf(r), r?.failed, r?.reasons], [[String(a.uid), String(b.uid)], [], {}], '  und dann sind sie da');
    same([(await file(t)(a.uid, 'attachment/7'))[1], await file(t)(a.uid, 'cid/fehlt')], [undefined, [404, undefined]], '  eine Datei, die es in der Mail nicht gibt, kommt auch später nicht');
  }
}

/** Es liegt an der Mail. */
async function broken(t) {
  const bodies = ask(t), { server } = t.box;
  const good = await t.fresh('Gut'), bad = await t.fresh('Kaputt');
  const real = server.getCommandHandler('UID FETCH');
  await forget(t, [good, bad], () => {
    server.setCommandHandler('UID FETCH', (conn, parsed, data, cb) => {
      if (String(parsed.attributes?.[0]?.value) !== String(bad.uid)) return real(conn, parsed, data, cb);
      conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Message is corrupt' }] }, 'FAIL', parsed, data); return cb();
    });
  });
  let r = await bodies([bad.uid, good.uid, 9999]);
  same([r.status, uidsOf(r), r.failed, r.reasons, r.gone], [200, [String(good.uid)], [bad.uid], { [bad.uid]: 'unreadable' }, [9999]], 'eine unlesbare, eine gute und eine, die es nicht gibt');
  const got = []; for (const uid of [bad.uid, 9999]) for (const what of FILES) got.push((await file(t)(uid, what))[1]);
  same(got, Array(8).fill(undefined), 'ihre Anhänge und die einer verschwundenen Mail: kein „später“');
  r = await bodies([bad.uid]);
  same([r.status, r.failed, r.reasons], [200, [bad.uid], { [bad.uid]: 'unreadable' }], 'nur die unlesbare: kein „später“');
  server.setCommandHandler('UID FETCH', real);
  same(await parseMessage(null).catch((e) => e.unreadable), true, 'eine Mail, die sich nicht zerlegen lässt, ist unlesbar');
}

/** Der Ordner ist neu nummeriert, und unter der alten Nummer liegt jetzt eine andere Mail. */
async function renumbered(t) {
  const { server } = t.box, bodies = ask(t);
  const mail = (name) => ['From: a@b.example', `To: ${USER}`, `Subject: Mit ${name}`, `Message-ID: <${name}@x>`, `Date: ${new Date(Date.now() - HOUR).toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b', '',
    '--b', 'Content-Type: text/html', '', `<p>${name}</p><img src="cid:bild">`, '--b', 'Content-Type: image/png', 'Content-Disposition: inline; filename=bild.png', 'Content-ID: <bild>', '', `Bild ${name}`,
    '--b', `Content-Type: application/pdf; name=${name}.pdf`, `Content-Disposition: attachment; filename=${name}.pdf`, '', `Inhalt ${name}`, '--b--', ''].join('\r\n');
  for (const name of ['eins', 'zwei']) server.appendMessage('INBOX', [], new Date(Date.now() - HOUR), mail(name));
  await t.call('POST', `/api/sync-now?${t.q}`);
  const one = await t.mailIn('Mit eins'), two = await t.mailIn('Mit zwei');
  const get = file(t);
  const parts = [['attachment/1', 'Inhalt'], ['cid/bild', 'Bild']];
  for (const [what, text] of parts) same([await get(one.uid, what, one.uidv), await get(one.uid, what)], [`${text} eins`, `${text} eins`], `${what}: mit und ohne uidv`);

  // Die zwei tauschen die Plätze. Zuerst weiß hmelj noch nichts davon.
  const box = server.getMailbox('INBOX'), at = (n) => box.messages.find((m) => String(m.raw).includes(`Subject: Mit ${n}\r\n`));
  box.uidvalidity = 777;
  [at('eins').uid, at('zwei').uid] = [two.uid, one.uid];
  box.messages.sort((a, b) => a.uid - b.uid);
  await t.restart(); // nichts mehr im Arbeitsspeicher
  const stale = [409, 'renumbered'];
  same(await get(one.uid, 'attachment/1', one.uidv), stale, 'neu nummeriert, hmelj erfährt es gerade erst: kein Anhang einer anderen Mail');
  await t.call('POST', `/api/sync-now?${t.q}`);
  const now = await until(() => t.mailIn('Mit zwei'));
  same([now.uid, now.uidv], [one.uid, '777'], '  unter der alten Nummer liegt jetzt die andere');
  for (const [what, text] of parts) {
    same(await get(now.uid, what, now.uidv), `${text} zwei`, `${what}: mit der neuen Nummerierung`);
    same(await get(one.uid, what, one.uidv), stale, '  mit der alten ein eindeutiger Fehler, auch wenn hmelj die andere schon bereithält');
    same(await get(one.uid, what), `${text} zwei`, '  ohne uidv wie bisher');
  }
  same(await get(one.uid, 'attachment/1/text', one.uidv), stale, 'ebenso der Text eines Anhangs');
  same(await get(one.uid, 'attachments.zip', one.uidv), stale, 'und alle zusammen');
  await t.call('GET', `/api/message/INBOX/${one.uid}?${t.q}`);
  let r = await bodies([one.uid], { uidv: one.uidv });
  same([r.status, r.code], stale, '/bodies mit der alten Nummerierung: auch nicht aus dem eigenen Speicher');
  r = await bodies([now.uid], { uidv: now.uidv });
  same([r.status, r.messages?.[0].subject], [200, 'Mit zwei'], '  mit der neuen die richtige');
}

await run(['imap', away, broken, renumbered], ['ews', away], ['graph', away], ['jmap', away]);
