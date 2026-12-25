// Dasselbe Postfach zweimal hinzufügen: POST /api/accounts lehnt mit 409 und
// `duplicate` ab, bis `allowDuplicate` mitkommt (server/accounts.js#mailboxTwin).
//
//   node test/account-twice-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-twice-'));
Object.assign(process.env, { DATA_DIR: dir, CACHE_DIR: dir, LOG: 'none' });
const session = await import('../server/session.js');
const accounts = await import('../server/accounts.js');
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };

const imap = (email, host, user = email) => ({ type: 'imap', label: email, email, imap: { host, port: 993, user, pass: 'x' }, smtp: { sameServer: true, sameCredentials: true } });
const ews = (email, url, user, domain = '') => ({ type: 'ews', label: email, email, ews: { url, user, domain, pass: 'x' } });
const jmap = (email, url, user = email) => ({ type: 'jmap', label: email, email, jmap: { url, user, pass: 'x' } });
const gmail = (email) => ({ type: 'imap', email, oauth: { provider: 'google', state: 'x' } });
const graph = (email) => ({ type: 'graph', email, graph: { state: 'x' } });

const u = session.createUser('eins', 'pw12345678');
const as = (name, id, fn) => session.runAsUser({ id, username: name }, fn);
as('eins', u.id, () => {
  const twin = (i) => accounts.mailboxTwin(i)?.email || null;
  ok(!twin(imap('alex@one.example', 'mail.one.example')), 'das erste Konto: keine Rückfrage');
  accounts.saveAccount(imap('Alex@one.example', 'Mail.one.example'));
  accounts.saveAccount(ews('b@two.example', 'https://ex.two.example/EWS/Exchange.asmx', 'FIRMA\\bea'));
  accounts.saveAccount(jmap('c@three.example', 'https://jmap.three.example/session'));
  accounts.saveAccount(imap('d@gmail.com', 'imap.gmail.com'));

  console.log('dasselbe Postfach');
  ok(twin(imap('alex@one.example', 'mail.one.example')), 'IMAP, andere Schreibweise');
  ok(twin(imap('alex@one.example', 'mail.one.example', 'alex')), 'IMAP, Anmeldename ohne Domain');
  ok(twin(imap('anders@one.example', 'mail.one.example', 'ALEX@one.example')), 'IMAP, gleicher Anmeldename, andere Adresse angegeben');
  ok(twin(ews('bea@two.example', 'https://ex.two.example/ews/exchange.asmx', 'bea', 'FIRMA')), 'Exchange, Domain im eigenen Feld');
  ok(twin(jmap('c@three.example', 'https://jmap.three.example/.well-known/jmap')), 'JMAP, andere URL auf demselben Server');
  ok(twin(gmail('D@gmail.com')), 'Gmail per Anmeldung, schon da mit App-Passwort');
  ok(twin(imap('d@gmail.com', 'imap.googlemail.com')), 'Gmail unter dem zweiten Servernamen');

  console.log('\nverschiedene Postfächer');
  ok(!twin(imap('bob@one.example', 'mail.one.example')), 'zweites Postfach auf demselben Server');
  ok(!twin(imap('alex@one.example', 'mail.other.example')), 'gleiche Adresse auf einem anderen Server');
  const on = (p, i) => ({ ...i, imap: { ...i.imap, port: p } });
  ok(twin(on(143, imap('alex@one.example', 'mail.one.example'))), 'Port 143 statt 993 ist derselbe Server');
  accounts.saveAccount(on(1143, imap('g@six.example', '127.0.0.1', 'g')));
  ok(!twin(on(1144, imap('h@six.example', '127.0.0.1', 'g'))), 'zwei eigene Ports auf einem Rechner sind zwei Server');
  ok(!twin(gmail('e@gmail.com')), 'zweites Gmail-Konto');
  ok(!twin(graph('b@two.example')), 'Microsoft 365 neben eigenem Exchange');
  ok(!twin({ type: 'imap', email: 'alex@one.example' }), 'ohne Server: keine Vermutung');

  accounts.saveAccount(ews('f@five.example', 'https://outlook.office365.com/EWS/Exchange.asmx', 'f@five.example'));
  ok(twin(graph('f@five.example')), 'Microsoft 365, schon da über Exchange');
});
const g = session.createUser('zwei', 'pw12345678');
as('zwei', g.id, () => ok(!accounts.mailboxTwin(imap('alex@one.example', 'mail.one.example')), 'das Konto eines anderen Benutzers wird nicht verraten'));

console.log('\nüber die Schnittstelle');
{
  const { startImap, startHmelj, freePort } = await import('./filter-e2e-harness.mjs');
  const box = await startImap({ user: 'a@b.example', pass: 'x' });
  const app = await startHmelj({ dataDir: path.join(dir, 'app'), port: await freePort() });
  try {
    let cookie = '';
    const call = async (method, url, body) => {
      const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
      if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      return { status: r.status, body: await r.json() };
    };
    await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
    const input = { ...imap('a@b.example', '127.0.0.1'), label: 'Erstes' };
    input.imap.port = box.port; input.imap.secure = false;
    const first = await call('POST', '/api/accounts', input);
    const again = await call('POST', '/api/accounts', { ...input, label: 'Zweites' });
    ok(first.status === 200 && again.status === 409 && again.body.duplicate?.label === 'Erstes', 'zweites Mal: 409 mit dem vorhandenen Konto', again);
    ok(!/pass|"imap"/.test(JSON.stringify(again.body)), 'ohne Zugangsdaten in der Antwort');
    ok((await call('GET', '/api/accounts')).body.length === 1, 'nichts angelegt');
    ok((await call('PUT', `/api/accounts/${first.body.id}`, { ...input, label: 'Umbenannt' })).status === 200, 'Bearbeiten des Kontos selbst fragt nicht');
    const forced = await call('POST', '/api/accounts', { ...input, allowDuplicate: true });
    ok(forced.status === 200 && !('allowDuplicate' in forced.body) && (await call('GET', '/api/accounts')).body.length === 2, 'bewusst doch: angelegt');
  } finally { app.close(); box.close(); }
}
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
