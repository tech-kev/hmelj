// Aktionen der Android-App (server/appActions.js) bei Gmail: Eine Mail liegt am Ziel schon
// vorher, in „Alle Nachrichten“ (hier das Archiv) oder unter einem Label, das sie hat.
//
//   node --openssl-legacy-provider test/app-actions-gmail-test.mjs
import { ALL } from './mock-gmail.mjs';
import { run, same, states, uuid } from './app-actions-kit.mjs';

const TRASH = '[Gmail]/Papierkorb';

/** Der Mailserver verschiebt ganz, nur seine Antwort fehlt. */
async function answerLost(t) {
  const { box, raw, undo, fresh } = t;
  for (const [what, under, request, now] of [
    ['archivieren', ['INBOX'], { kind: 'refile', box: 'archive' }, ALL],
    ['auf ein Label, das sie schon hat', ['INBOX', 'Projekte'], { kind: 'move', target: 'Projekte' }, 'Projekte'],
  ]) {
    console.log(what);
    for (const how of ['mit Antwort', 'ohne Antwort']) {
      const s = `${request.kind} ${how}`, m = await fresh(s, { under }), before = box.see(s), after = before.filter((f) => f !== 'INBOX');
      const req = { id: uuid(), mails: [m], at: Date.now(), ...request };
      if (how === 'ohne Antwort') box.gmail.goSilent('cut');
      let r = await raw(req);
      for (let i = 0; r.status === 503 && i < 5; i++) r = await raw(req);
      same([states(r.body), r.body.mails[0].now?.folder, box.see(s)], [['done'], now, after], `${how}: erledigt`);
      const back = await undo(req);
      same([states(back), back.mails[0].now?.folder, box.see(s).includes('INBOX')], [['done'], 'INBOX', true], '  und zurückgenommen: wieder im Posteingang');
    }
  }
}

/** Eine andere Mail mit derselben Message-ID liegt schon am Ziel. */
async function otherCopy(t) {
  const { box, q, raw, undo, fresh } = t;
  console.log('eine Kopie am Ziel ist nicht die gemeinte');
  const id = `${uuid()}@x`;
  box.put('Die Kopie', { under: [], id });
  const m = await fresh('Das Original', { id });
  // Der Schritt beginnt und bleibt offen, dann löscht jemand das Original.
  const { server } = box.gmail, move = server.getCommandHandler('UID MOVE');
  let offline = false;
  server.setCommandHandler('UID MOVE', (conn) => { offline = true; conn.socket?.destroy(); });
  const login = server.getCommandHandler('LOGIN'), plain = server.getCommandHandler('AUTHENTICATE PLAIN');
  for (const [name, real] of [['LOGIN', login], ['AUTHENTICATE PLAIN', plain]]) if (real) server.setCommandHandler(name, (conn, ...rest) => (offline ? conn.socket?.destroy() : real(conn, ...rest)));
  const req = { id: uuid(), kind: 'refile', box: 'archive', mails: [m], at: Date.now() };
  const open = await raw(req);
  offline = false; server.setCommandHandler('UID MOVE', move);
  await t.call('POST', `/api/messages/INBOX/delete?${q}`, { uids: [m.uid] });
  const r = await raw(req);
  same([open.status, states(r.body), box.see('Das Original'), box.see('Die Kopie')], [503, ['gone'], [TRASH], [ALL]], 'inzwischen gelöscht: nichts geschieht');
  await undo(req);
  same([box.see('Das Original'), box.see('Die Kopie')], [[TRASH], [ALL]], 'auch die Rücknahme rührt die Kopie nicht an');
}

await run(['gmail', answerLost, otherCopy]);
