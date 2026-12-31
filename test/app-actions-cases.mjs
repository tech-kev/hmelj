// Die Fälle, die für alle Arten von Mailserver gelten. `t` ist der Prüfstand aus
// app-actions-kit.mjs. Jeder Fall legt sich seine Mails selbst an.
import { ok, same, until, uuid, states, sleep, HOUR } from './app-actions-kit.mjs';

/** Jede Art von Aktion und ihre Rücknahme, auch mit veralteter Adresse. */
export async function everyKind(t) {
  const { box, raw, act, undo, fresh, sleeping, pointsRight } = t;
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
  const before = t.changes;
  same([await raw({ id: a.id, kind: 'move', mails: [m], target: box.target, at: Date.now() }), t.changes], [{ status: 200, body: a }, before], 'dieselbe Kennung noch einmal: dieselbe Antwort, und am Mailserver geschieht nichts');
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
  const asleep = await sleeping();
  ok(states(a)[0] === 'done' && asleep.length === 1 && asleep[0].id === a.mails[0].snoozeId && asleep[0].wakeAt === wakeAt && !box.see('Eins')[0].startsWith('INBOX:'), 'zurückgestellt, und die Antwort nennt den Eintrag', JSON.stringify([a, asleep]));
  const slept = box.see('Eins');
  b = await act('resnooze', [{ snoozeId: a.mails[0].snoozeId }], { wakeAt: wakeAt + HOUR });
  same([states(b), (await sleeping())[0].wakeAt], [['done'], wakeAt + HOUR], 'andere Zeit');
  await undo(b);
  same((await sleeping())[0].wakeAt, wakeAt, 'doch die alte');
  b = await act('wake', [{ snoozeId: a.mails[0].snoozeId }]);
  same([states(b), box.see('Eins'), (await sleeping()).length], [['done'], ['INBOX:'], 0], 'zurückgeholt');
  ok(await pointsRight(b, 'Eins', 'INBOX'), 'mit ihrer Adresse');
  same(states(await act('wake', [{ snoozeId: a.mails[0].snoozeId }])), ['already'], 'schon zurück');
  b = await undo(b);
  same([box.see('Eins'), (await sleeping())[0]?.id], [slept, a.mails[0].snoozeId], 'das Zurückholen zurückgenommen: sie schläft wieder, unter demselben Eintrag');
  b = await undo(a);
  same([states(b), box.see('Eins'), (await sleeping()).length], [['done'], ['INBOX:'], 0], 'das Zurückstellen zurückgenommen');
}

/** „Wieder da“ abhaken und wiederherstellen. */
export async function backAgain(t) {
  const { act, undo, fresh } = t;
  console.log('„Wieder da“');
  const m = await fresh('Wieder');
  await act('snooze', [m], { wakeAt: Date.now() + 1500 });
  const back = await until(async () => { const l = (await t.call('GET', `/api/messages/INBOX?${t.q}`)).messages.find((x) => x.subject === 'Wieder'); return l?.returned && l; });
  ok(back, 'sie kommt zu ihrer Zeit zurück');
  const returnedId = back.returned.ids[0];
  const onTop = async () => !!(await t.call('GET', `/api/messages/INBOX?${t.q}`)).messages.find((x) => x.subject === 'Wieder')?.returned?.top;
  let a = await act('returned-done', [{ returnedId }]);
  same([states(a), await onTop()], [['done'], false], 'abgehakt');
  same(states(await act('returned-done', [{ returnedId }])), ['already'], 'zweimal abgehakt');
  same([states(await undo(a)), await onTop()], [['done'], true], 'zurückgenommen');
  await act('returned-done', [{ returnedId }]);
  same([states(await act('returned-restore', [{ returnedId }])), await onTop()], [['done'], true], 'wiederhergestellt');
  same(states(await act('returned-done', [{ returnedId: uuid() }])), ['gone'], 'einen unbekannten Eintrag gibt es nicht');
}

/** Dieselbe Kennung, während die erste Anfrage noch läuft. */
export async function lostAnswer(t) {
  const { box, raw, fresh } = t;
  console.log('die Antwort geht verloren');
  const m = await fresh('Verschluckt');
  const id = uuid(), body = { id, kind: 'move', mails: [m], target: box.target, at: Date.now() };
  t.fault = 'slow';
  const count = t.changes;
  const cut = new AbortController();
  const first = raw(body, { signal: cut.signal }).catch((e) => e.name);
  await until(() => t.changes > count);
  cut.abort();
  const [second, third] = await Promise.all([raw(body), raw(body)]);
  same([await first, second.body.mails.map((x) => x.status), second.body, box.see('Verschluckt')], ['AbortError', ['done'], third.body, [`${box.target}:`]], 'abgebrochen und zweimal gleichzeitig wiederholt: einmal verschoben, dieselbe Antwort');
  same(t.changes, count + 1, 'ein einziger Befehl am Mailserver');
}

/** Ein Abbruch in jeder Art von Aktion, danach dieselbe Anfrage noch einmal.
 *  `hows`: siehe t.fault in app-actions-kit.mjs. */
export const interrupted = (...hows) => async function interrupted(t) {
  const { box, raw, act, undo, fresh, sleeping, pointsRight } = t;
  // Wohin dieser Mailserver Zurückgestelltes legt.
  const probe = await act('snooze', [await fresh('Probe')], { wakeAt: Date.now() + 3 * HOUR }), [slept] = box.see('Probe');
  await undo(probe);
  const cases = [
    ['move', { target: box.target }, `${box.target}:`], ['refile', { box: 'archive' }, `${box.archive}:`], ['delete', {}, `${box.trash}:`],
    ['flags', { add: ['\\Seen'] }, 'INBOX:S'], ['snooze', { wakeAt: Date.now() + 3 * HOUR }, slept],
  ];
  for (const how of hows) {
    console.log({ dead: 'die Verbindung zum Mailserver bricht ab, bevor er etwas tut', drop: 'sie bricht ab, nachdem er es getan hat', 'kill-before': 'Hmelj wird beendet, bevor der Mailserver etwas tut', 'kill-after': 'Hmelj wird beendet, nachdem der Mailserver es getan hat' }[how]);
    for (const [kind, more, where] of cases) {
      const subject = `${how} ${kind}`;
      const mail = await fresh(subject), other = await fresh(`${subject} 2`);
      const req = { id: uuid(), kind, mails: [mail, other], at: Date.now(), ...more };
      t.fault = how;
      let r = await raw(req).catch(() => null);
      if (how.startsWith('kill')) {
        ok(r === null, `${kind}: ohne Antwort`, JSON.stringify(r));
        await t.restart();
        r = await raw(req);
      }
      for (let i = 0; r.status === 503 && i < 5; i++) { await sleep(200); r = await raw(req); }
      const wanted = kind === 'delete' ? box.see(subject)[0]?.startsWith(where) : box.see(subject)[0] === where;
      ok(r.status === 200 && box.see(subject).length === 1 && box.see(`${subject} 2`).length === 1 && wanted && states(r.body).every((s) => s === 'done'), `${kind}: beide genau einmal, am richtigen Ort`, JSON.stringify([r, box.see(subject), box.see(`${subject} 2`)]));
      if (kind !== 'delete' && kind !== 'flags') ok(await pointsRight(r.body, subject, where.slice(0, where.indexOf(':'))), `${kind}: mit der richtigen Adresse`, JSON.stringify(r.body.mails));
      if (kind === 'snooze') ok((await sleeping()).filter((s) => s.subject?.startsWith(subject)).length === 2, 'snooze: ein Eintrag je Mail');
      const u = await undo(r.body);
      same([states(u), box.see(subject), box.see(`${subject} 2`)], [['done', 'done'], ['INBOX:'], ['INBOX:']], `${kind}: und die Rücknahme stellt alles wieder her`);
    }
  }
  same((await sleeping()).length, 0, 'nichts schläft mehr');
};

/** Hmelj stirbt in der Rücknahme und im Zurückholen. */
export async function interruptedBack(t) {
  const { box, raw, act, undo, fresh, sleeping, pointsRight } = t;
  console.log('auch die Rücknahme und das Zurückholen überstehen es');
  const m = await fresh('Retour');
  let a = await act('refile', [m], { box: 'junk' });
  let req = { id: uuid(), kind: 'undo', of: a.id, at: Date.now() };
  t.fault = 'kill-after';
  ok(await raw(req).catch(() => null) === null, 'die Rücknahme bricht ab');
  await t.restart();
  let b = await raw(req);
  same([b.body.mails.map((x) => x.status), box.see('Retour')], [['done'], ['INBOX:']], 'und ist einmal geschehen');
  a = await act('snooze', [m], { wakeAt: Date.now() + 2 * HOUR });
  req = { id: uuid(), kind: 'wake', mails: [{ snoozeId: a.mails[0].snoozeId }], at: Date.now() };
  t.fault = 'kill-after';
  await raw(req).catch(() => null);
  await t.restart();
  b = await raw(req);
  same([b.body.mails.map((x) => x.status), box.see('Retour').length, box.see('Retour')[0].split(':')[0], (await sleeping()).length], [['done'], 1, 'INBOX', 0], 'das Zurückholen auch');
  ok(await pointsRight(b.body, 'Retour', 'INBOX'), 'mit der richtigen Adresse', JSON.stringify(b.body));
}

/** Was nicht geht, bekommt einen Grund. */
export async function refused(t) {
  const { box, raw, fresh } = t;
  console.log('der Mailserver sagt nein');
  const m = await fresh('Nein');
  t.fault = 'no';
  const a = await raw({ id: uuid(), kind: 'move', mails: [m], target: 'Gibt es nicht' });
  t.fault = null;
  same([a.status, a.body.mails[0].status, a.body.mails[0].reason, a.body.mails[0].now?.folder, box.see('Nein')], [200, 'failed', 'folder-gone', 'INBOX', ['INBOX:']], 'den Ordner gibt es nicht mehr: gescheitert, mit Grund, und sie liegt noch da');
}
