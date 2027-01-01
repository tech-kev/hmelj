// Aktionen der Android-App (server/appActions.js) mit hundert Mails auf einmal und voller
// Herkunftsliste: Der Server darf darüber nicht für alle anderen stehen bleiben.
//
//   node --openssl-legacy-provider test/app-actions-load-test.mjs
import fs from 'node:fs'; import path from 'node:path';
import { freePort } from './filter-e2e-harness.mjs';
import { ok, run, same, states } from './app-actions-kit.mjs';

// Das Ziel sind etwa 100 ms. Die Grenze ist weit, weil nebenher andere Tests laufen. Vor der
// Verbesserung waren es auf derselben Maschine 1,2 bis 7 s.
const LIMIT = 700, MAILS = 100;

await run(['imap', async function load(t) {
  const { act, undo, box, acc, q } = t;
  const port = await freePort();
  await t.kill();
  await t.boot({ extraEnv: { GAP_PORT: String(port), NODE_OPTIONS: `--import=${new URL('./loop-gap.mjs', import.meta.url).pathname}` } });
  await t.login();
  const longest = async () => Number(await (await fetch(`http://127.0.0.1:${port}`)).text());

  for (let i = 0; i < MAILS; i++) box.put(`Viele ${i}`, { id: `viele-${i}@x` });
  await t.call('POST', `/api/sync-now?${q}`);
  const users = path.join(t.dir, 'users'), mine = fs.readdirSync(users).find((x) => fs.existsSync(path.join(users, x, 'accounts.json')));
  const origins = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`${acc.id}\0Archiv\0${100000 + i}`, { to: 'INBOX', at: Date.now() - i }]));
  fs.writeFileSync(path.join(users, mine, 'refile-origins.json'), JSON.stringify(origins, null, 2));

  const addressed = (a) => a.mails.map((m, i) => ({ ...m.now, messageId: `viele-${i}@x` }));
  const measure = async (what, step) => {
    await longest();
    const a = await step(), ms = await longest();
    ok(new Set(states(a)).size === 1 && states(a)[0] === 'done', `${what}: alle ${MAILS} erledigt`, JSON.stringify(states(a)));
    ok(ms < LIMIT, `  und der Server stand höchstens ${ms} ms`, `erlaubt sind ${LIMIT}`);
    return a;
  };
  console.log('hundert Mails auf einmal, bei voller Herkunftsliste');
  const { uidvalidity, messages } = box.server.getMailbox('INBOX');
  const mails = messages.map((m, i) => ({ folder: 'INBOX', uid: m.uid, uidv: String(uidvalidity), messageId: `viele-${i}@x` }));
  const archived = await measure('archivieren', () => act('refile', mails, { box: 'archive' }));
  const back = await measure('aus dem Archiv zurück', () => act('refile', addressed(archived), { box: 'archive', revert: true }));
  same(new Set(back.mails.map((m) => m.now.folder)).size === 1 && back.mails[0].now.folder, 'INBOX', '  dorthin, wo sie waren');
  await measure('das zurücknehmen', () => undo(back));
  await measure('auch das Archivieren zurücknehmen', () => undo(archived));
}]);
