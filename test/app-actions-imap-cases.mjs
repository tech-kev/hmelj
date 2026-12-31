// Fälle für die Aktionen der App, die sich nur an einem Mailserver zu prüfen lohnen (IMAP).
// `t` ist der Prüfstand aus app-actions-kit.mjs.
import fs from 'node:fs'; import path from 'node:path';
import Database from 'better-sqlite3';
import { PASS, USER, DAY, HOUR, api, ok, rfc, same, sleep, startImap, states, subjectOf, until, uuid } from './app-actions-kit.mjs';

/** Was der Server nicht annimmt. */
export async function invalid(t) {
  const { box, raw, act, undo, fresh } = t;
  console.log('was der Server nicht annimmt');
  const m = await fresh('Prüfung');
  const bad = async (body, more) => { const r = await raw({ id: uuid(), kind: 'flags', mails: [m], add: ['\\Seen'], ...body }, more); return [r.status, r.body.code].filter((x) => x !== undefined); };
  for (const [what, body] of [
    ['ohne Kennung', { id: undefined }], ['mit einer, die keine ist', { id: '../../etc/passwd' }], ['unbekannte Art', { kind: 'constructor' }], ['keine Mails', { mails: [] }],
    ['mehr als hundert', { mails: Array.from({ length: 101 }, (_, i) => ({ folder: 'INBOX', uid: i + 1 })) }], ['dieselbe Mail doppelt', { mails: [m, m] }], ['eine uid, die keine ist', { mails: [{ folder: 'INBOX', uid: { $gt: 1 } }] }],
    ['eine andere Markierung', { add: ['\\Deleted'] }], ['setzen und entfernen zugleich', { remove: ['\\Seen'] }], ['nichts zu ändern', { add: [] }], ['kein Ziel', { kind: 'move' }], ['ein anderes Fach', { kind: 'refile', box: 'trash' }],
    ['Zurückstellen ohne Zeit', { kind: 'snooze' }], ['Zurückstellen bis zu keiner Zeit', { kind: 'snooze', wakeAt: 'morgen' }], ['Rücknahme ohne Kennung', { kind: 'undo' }],
  ]) same(await bad(body), [400], what);
  same(await bad({}, { query: 'account=gibt-es-nicht' }), [404, 'account-gone'], 'ein unbekanntes Konto');
  same((await raw({ id: uuid(), kind: 'flags', mails: [m], add: ['\\Seen'] }, { cookie: '' })).status, 401, 'nicht angemeldet');
  same(await bad({ at: Date.now() - 31 * DAY }), [410, 'action-expired'], 'älter als 30 Tage und unbekannt');
  let a = await act('flags', [m], { add: ['\\Seen'] });
  same(await bad({ id: a.id, add: ['\\Flagged'] }), [409, 'action-conflict'], 'dieselbe Kennung für etwas anderes');
  same((await raw({ id: a.id, kind: 'flags', mails: [{ ...m, uid: 99999 }], add: ['\\Seen'], at: Date.now() - 40 * DAY })).body, a, 'mit inzwischen anderer Adresse und nach 40 Tagen ist es noch dieselbe');
  same(box.see('Prüfung'), ['INBOX:S'], 'geändert hat das alles nichts');
}

/** Die Rücknahme ist schneller als die Aktion. */
export async function undoFirst(t) {
  const { box, raw, undo, fresh } = t;
  console.log('die Rücknahme überholt die Aktion');
  const late = uuid(), n1 = await fresh('Überholt');
  let a = await raw({ id: uuid(), kind: 'undo', of: late });
  same([a.status, a.body.cancelled, a.body.mails], [200, true, []], 'eine unbekannte Aktion zurückzunehmen gelingt');
  a = await raw({ id: late, kind: 'delete', mails: [n1], at: Date.now() });
  same([a.body.cancelled, states(a.body), box.see('Überholt')], [true, ['cancelled'], ['INBOX:']], 'kommt sie danach doch noch an, geschieht nichts');
  const both = uuid(), n2 = await fresh('Gleichzeitig');
  t.fault = 'slow';
  const [run, back] = await Promise.all([raw({ id: both, kind: 'move', mails: [n2], target: 'Projekte' }), sleep(50).then(() => raw({ id: uuid(), kind: 'undo', of: both }))]);
  same([states(run.body), states(back.body), box.see('Gleichzeitig')], [['done'], ['done'], ['INBOX:']], 'läuft sie noch, wartet die Rücknahme');
}

/** Die Wiederholung einer offenen Aktion trifft ein, während sie zurückgenommen wird. */
export async function repeatDuringUndo(t) {
  const { box, raw, fresh } = t;
  console.log('die Wiederholung kommt während der Rücknahme');
  for (const [kind, more] of [['delete', {}], ['move', { target: 'Projekte' }], ['snooze', { wakeAt: Date.now() + 5 * HOUR }]]) {
    for (const ms of [60, 210]) {
      const s = `Zurück ${kind} ${ms}`, req = { id: uuid(), kind, mails: [await fresh(s)], at: Date.now(), ...more };
      const { changes } = t;
      t.fault = 'dead'; // der Schritt beginnt und bleibt offen
      until(() => t.changes > changes, 5000).then(() => { t.offline = true; });
      const open = await raw(req);
      t.offline = false; t.fault = 'slow';
      const undone = raw({ id: uuid(), kind: 'undo', of: req.id });
      await sleep(ms);
      const repeated = await raw(req);
      same([open.status, states((await undone).body), repeated.status, box.see(s), (await t.sleeping()).some((x) => x.subject === s)], [503, ['done'], 200, ['INBOX:'], false], `${kind}, ${ms} ms danach: die Mail bleibt im Posteingang`);
    }
  }
}

/** Die Mail ist nicht mehr dort, wo die App sie hatte. */
export async function movedAway(t) {
  const { box, q, act, undo, fresh } = t;
  const { server } = box;
  console.log('die Mail ist nicht mehr dort');
  let x = await fresh('Umgezogen');
  const inbox = server.getMailbox('INBOX'), gone = inbox.messages.find((m) => subjectOf(m.raw) === 'Umgezogen');
  server.appendMessage('Projekte', [], new Date(), String(gone.raw));
  inbox.messages.splice(inbox.messages.indexOf(gone), 1);
  await t.call('POST', `/api/sync-now?${q}`); await t.call('GET', `/api/messages/Projekte?${q}&live=1`);
  let a = await act('flags', [x], { add: ['\\Flagged'] });
  same([states(a), a.mails[0].now?.folder, box.see('Umgezogen')], [['done'], 'Projekte', ['Projekte:F']], 'in einem anderen Programm verschoben: dort gefunden');
  same(states(await act('delete', [{ ...x, uid: 4242, messageId: 'gibt-es-nicht@x' }])), ['gone'], 'gibt es nirgends mehr');
  x = await fresh('Nummern');
  const old = { ...x, uid: x.uid };
  inbox.uidvalidity = 777; inbox.messages.forEach((y) => { y.uid += 500; }); inbox.uidnext += 500;
  a = await act('refile', [old], { box: 'archive' });
  same([states(a), box.see('Nummern')], [['done'], ['Archiv:']], 'der Ordner ist neu nummeriert: an der Message-ID gefunden');
  same(states(await act('delete', [{ ...old, messageId: null }])), ['gone'], 'ohne Message-ID rührt er nichts an, was jetzt diese Nummer hat');
  await undo(a);
}

/** Dieselbe Mail gibt es zweimal, und nur eine davon war gemeint. */
export async function copies(t) {
  const { box, q, act, fresh } = t;
  const web = (folder, what, body) => t.call('POST', `/api/messages/${folder}/${what}?${q}`, body);
  const where = (s) => box.see(s).map((x) => x.split(':')[0]).sort();
  const file = [path.join(t.dir, 'cache.sqlite'), path.join(t.dir, 'cache', 'cache.sqlite')].find((x) => fs.existsSync(x));
  /** Alles, was das Änderungsprotokoll bis jetzt weiß, ist zwei Stunden her. */
  const age = () => { const db = new Database(file); db.pragma('busy_timeout = 5000'); db.prepare('UPDATE change_log SET at = at - 7200').run(); db.close(); };
  const twice = async (s) => {
    const m = await fresh(s, { id: `${uuid()}@x` });
    await web('INBOX', 'copy', { uids: [m.uid], target: 'Projekte' });
    await t.call('GET', `/api/messages/Projekte?${q}&live=1`);
    if (!await until(async () => { await t.call('POST', `/api/sync-now?${q}`); return t.mailIn(s, 'Projekte'); })) throw new Error('die Kopie ist nicht eingelesen');
    return m;
  };
  const kinds = [['delete', {}], ['move', { target: 'Archiv' }], ['snooze', { wakeAt: Date.now() + 5 * HOUR }], ['refile', { box: 'archive' }], ['flags', { add: ['\\Flagged'] }]];
  console.log('eine Kopie ist nicht die gemeinte Mail');
  for (const [kind, more] of kinds) {
    const s = `Kopie ${kind}`, m = await twice(s);
    await web('INBOX', 'delete', { uids: [m.uid] });
    const a = await act(kind, [m], more);
    same([states(a), where(s), box.see(s).some((x) => x.includes('F'))], [['gone'], ['Projekte', 'Trash'], false], `${kind}: im Web gelöscht, die Kopie bleibt unberührt`);
  }
  for (const [kind, more] of kinds) {
    const s = `Alte Kopie ${kind}`, m = await twice(s);
    age();
    await web('INBOX', 'delete', { uids: [m.uid] });
    await web('Trash', 'delete', { uids: [box.server.getMailbox('Trash').messages.find((x) => subjectOf(x.raw) === s).uid] });
    same([states(await act(kind, [m], more)), box.see(s)], [['gone'], ['Projekte:']], `${kind}: endgültig gelöscht, und die alte Kopie ist nicht der Ersatz`);
  }
  const s = 'Kopie und Archiv', m = await twice(s);
  age();
  await web('INBOX', 'refile', { uids: [m.uid], box: 'archive' });
  const a = await act('flags', [m], { add: ['\\Flagged'] });
  same([states(a), a.mails[0].now?.folder, box.see(s).sort()], [['done'], 'Archiv', ['Archiv:F', 'Projekte:']], 'im Web archiviert: genau die archivierte ist gemeint, nicht die alte Kopie');

  // Zwei im Papierkorb, die gemeinte ist schon endgültig weg.
  const one = await fresh('Zweimal im Papierkorb', { id: 'papierkorb@x' });
  const first = (await act('delete', [one])).mails[0].now;
  const two = await fresh('Zweimal im Papierkorb', { id: 'papierkorb@x' });
  await act('delete', [two]);
  await web('Trash', 'delete', { uids: [first.uid] });
  same([states(await act('delete', [{ ...first, messageId: one.messageId }])), where('Zweimal im Papierkorb')], [['gone'], ['Trash']], 'endgültig gelöscht wird nur, was unter der genannten Adresse liegt');
}

/** Endgültig löschen. */
export async function forGood(t) {
  const { box, act, undo, fresh } = t;
  console.log('endgültig löschen');
  let x = await fresh('Endgültig');
  let a = await act('delete', [x]);
  a = await act('delete', [{ ...a.mails[0].now, messageId: x.messageId }]);
  same([states(a), a.mails[0].now, box.see('Endgültig')], [['done'], null, []], 'im Papierkorb gelöscht: weg');
  const u = await undo(a);
  same([states(u), u.mails[0].reason], [['failed'], 'deleted-for-good'], 'und das lässt sich nicht zurücknehmen');
}

/** Archivieren mit einem Filter, der markiert und woanders ablegt. */
export async function filters(t) {
  const { box, acc, raw, undo, fresh } = t;
  console.log('Filter beim Archivieren');
  await t.call('PUT', '/api/filters', [{ id: 'r', name: 'r', enabled: true, when: 'archive', match: 'all', accountId: acc.id, rules: [{ field: 'subject', op: 'contains', value: 'Rechnung' }], actions: [{ type: 'move', value: 'Archiv/Rechnungen' }, { type: 'markRead' }] }]);
  for (const how of [null, 'drop', 'kill-before', 'kill-after']) {
    const s = `Rechnung ${how || 'einfach'}`, two = [await fresh(s), await fresh(`Hallo ${how || 'einfach'}`)];
    const req = { id: uuid(), kind: 'refile', mails: two, box: 'archive' };
    // Der erste Befehl ist die Markierung, erst der zweite verschiebt.
    if (how) { const now = t.changes; t.fault = null; until(() => t.changes > now, 5000).then(() => { t.fault = how; }); }
    let r = await raw(req).catch(() => null);
    if (how?.startsWith('kill')) { ok(r === null, `${how}: ohne Antwort`); await t.restart(); r = await raw(req); }
    t.fault = null;
    same([states(r.body), r.body.mails.map((y) => y.now.folder), box.see(s), box.see(two[1] && `Hallo ${how || 'einfach'}`)], [['done', 'done'], ['Archiv/Rechnungen', 'Archiv'], ['Archiv/Rechnungen:S'], ['Archiv:']], `${how || 'ungestört'}: jede in ihrem Ordner, und die Antwort nennt ihn`);
    await undo(r.body);
    same([box.see(s), box.see(`Hallo ${how || 'einfach'}`)], [['INBOX:'], ['INBOX:']], 'zurückgenommen, auch die Markierung des Filters');
  }
  await t.call('PUT', '/api/filters', []);
}

/** Der Mailserver lehnt eine von mehreren ab. */
export async function oneRefused(t) {
  const { box, act, fresh } = t;
  const { server } = box;
  console.log('eine von mehreren wird abgelehnt');
  const three = [await fresh('Drei A'), await fresh('Drei B'), await fresh('Drei C')];
  const real = server.getCommandHandler('UID MOVE');
  server.setCommandHandler('UID MOVE', (conn, parsed, data, cb) => {
    const hit = server.getMessageRange(conn.selectedMailbox, parsed.attributes[0].value, true).some(([, y]) => subjectOf(y.raw) === 'Drei B');
    if (!hit) return real(conn, parsed, data, cb);
    conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Darf nicht' }] }, 'FAIL', parsed, data); return cb();
  });
  let a = await act('move', three, { target: 'Projekte' });
  server.setCommandHandler('UID MOVE', real);
  same([states(a), a.mails[1].reason, a.mails[1].now?.folder, box.see('Drei B')], [['done', 'failed', 'done'], 'refused', 'INBOX', ['INBOX:']], 'die anderen gehen durch, sie bleibt liegen, mit Grund');
}

/** Der Mailserver ist weg und kommt wieder. */
export async function unreachable(t) {
  const { box, raw, fresh } = t;
  console.log('der Mailserver ist nicht erreichbar');
  let x = await fresh('Später');
  const wait = { id: uuid(), kind: 'move', mails: [x], target: 'Projekte', at: Date.now() };
  t.offline = true;
  let a = await raw(wait);
  same([a.status, a.body.code], [503, 'try-again'], 'später noch einmal');
  t.offline = false;
  await until(async () => { a = await raw(wait); return a.status === 200; });
  same([states(a.body), box.see('Später')], [['done'], ['Projekte:']], 'mit derselben Kennung gelingt es dann');
}

/** Die App fragt nach einem Neustart nicht mehr. */
export async function finishesItself(t) {
  const { raw, fresh } = t;
  console.log('Hmelj bringt nach dem Start selbst zu Ende, was offen war');
  let x = await fresh('Allein');
  t.fault = 'kill-after';
  await raw({ id: uuid(), kind: 'snooze', mails: [x], wakeAt: Date.now() + 5 * HOUR }).catch(() => null);
  await t.restart();
  ok(await until(async () => (await t.call('GET', '/api/snoozed')).some((s) => s.subject === 'Allein')), 'die App fragt nicht mehr, die Mail schläft trotzdem nicht für immer');
}

/** Beendet zu irgendeinem Zeitpunkt, `times` in Millisekunden nach der Anfrage. */
export const anyMoment = (...times) => async function anyMoment(t) {
  const { box, raw, fresh } = t;
  console.log('beendet zu irgendeinem Zeitpunkt');
  const wrong = [];
  for (const [i, ms] of times.entries()) {
    const s = `Irgendwann ${i}`, two = [await fresh(s), await fresh(`${s} b`)];
    const [kind, more, where] = [['snooze', { wakeAt: Date.now() + 6 * HOUR }, 'Snoozed:'], ['refile', { box: 'junk' }, 'Junk:'], ['delete', {}, 'Trash:S']][i % 3];
    const req = { id: uuid(), kind, mails: two, ...more };
    const sent = raw(req).catch(() => null);
    await sleep(ms);
    await t.kill(); await sent; await t.boot(); await t.login();
    const r = await raw(req);
    const entries = (await t.call('GET', '/api/snoozed')).filter((y) => y.subject.startsWith(s)).length;
    if (r.status !== 200 || !states(r.body).every((y) => y === 'done') || box.see(s).join() !== where || box.see(`${s} b`).join() !== where || entries !== (kind === 'snooze' ? 2 : 0)) wrong.push([ms, kind, r, box.see(s), box.see(`${s} b`), entries]);
  }
  same(wrong, [], `${times.length}-mal nach ${times[0]} bis ${times.at(-1)} ms: immer genau einmal, mit vollständigem Eintrag`);
};

/** Ein Mailserver, der nur kopieren und löschen kann. */
export async function withoutMove(t) {
  const { box, raw } = t;
  console.log('ein Mailserver ohne MOVE');
  const plain = await startImap({ user: USER, pass: PASS });
  t.servers.push({ close: () => plain.close() });
  delete plain.server.capabilities.MOVE; delete plain.server.commandHandlers['UID MOVE'];
  const acc2 = await t.call('POST', '/api/accounts', { ...box.input, label: 'ohne', senderName: 'Ich', archiveFolder: '', junkFolder: '', imap: { ...box.input.imap, port: plain.port } });
  const store = plain.server.getCommandHandler('UID STORE'), q2 = { query: `account=${acc2.id}` };
  for (const when of ['nach dem Kopieren', 'ungestört']) {
    plain.server.appendMessage('INBOX', [], new Date(), rfc(`Kopie ${when}`));
    await t.call('POST', `/api/sync-now?account=${acc2.id}`);
    const uid = plain.server.getMailbox('INBOX').messages.find((y) => subjectOf(y.raw) === `Kopie ${when}`).uid;
    if (when !== 'ungestört') plain.server.setCommandHandler('UID STORE', async (conn) => { plain.server.setCommandHandler('UID STORE', store); await t.kill(); conn.socket?.destroy(); });
    const req = { id: uuid(), kind: 'move', mails: [{ folder: 'INBOX', uid }], target: 'Trash' };
    let r = await raw(req, q2).catch(() => null);
    if (when !== 'ungestört') { ok(r === null, 'beendet zwischen Kopieren und Löschen'); await t.restart(); r = await raw(req, q2); }
    const copies = (f) => plain.server.getMailbox(f).messages.filter((y) => subjectOf(y.raw) === `Kopie ${when}` && !y.flags.includes('\\Deleted')).length;
    same([states(r.body), copies('INBOX'), copies('Trash')], [['done'], 0, 1], `${when}: einmal am Ziel, nicht mehr im alten Ordner`);
  }
}

/** Ein geteiltes und wieder entzogenes Konto. */
export async function sharedAccount(t) {
  const { box, acc, raw, undo, fresh } = t;
  console.log('geteiltes Konto');
  const guest = api(t.app.base);
  await guest('POST', '/api/signup', { username: 'gast', password: 'ein-passwort' });
  let x = await fresh('Geteilt');
  const mine = { id: uuid(), kind: 'move', mails: [x], target: 'Projekte' };
  same((await raw(mine, { cookie: guest.cookie() })).status, 404, 'ohne Freigabe nichts');
  await t.call('POST', `/api/accounts/${acc.id}/share`, { username: 'gast' });
  let a = await raw(mine, { cookie: guest.cookie() });
  same([a.status, box.see('Geteilt')], [200, ['Projekte:']], 'mit Freigabe geht es');
  same((await raw({ id: uuid(), kind: 'undo', of: mine.id })).body.cancelled, true, 'die Kennung gehört dem Gast: Für den Eigentümer ist sie unbekannt');
  same(box.see('Geteilt'), ['Projekte:'], 'und er kann sie so nicht zurücknehmen');
  const gid = (await t.call('GET', '/api/admin/users')).find((y) => y.username === 'gast').id;
  await t.call('DELETE', `/api/accounts/${acc.id}/share/${gid}`);
  same([(await raw(mine, { cookie: guest.cookie() })).body.code, (await raw({ id: uuid(), kind: 'undo', of: mine.id }, { cookie: guest.cookie() })).body.code, box.see('Geteilt')], ['account-gone', 'account-gone', ['Projekte:']], 'entzogen: weder das Ergebnis noch die Rücknahme');
}
