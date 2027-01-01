// Geplante Nachrichten, die endgültig nicht gesendet werden konnten.
//
// Sie bleiben als „failed“ in der Ansicht „Geplant“, mit Grund und vollem
// Inhalt – auch wenn es das Konto oder gar kein Konto mehr gibt. Vorher
// verschwanden sie von dort, und ohne Konto (kein Entwürfe-Ordner) war der
// Inhalt verloren. Läuft gegen Mock-IMAP und eine SMTP-Senke.
//
//   node test/scheduled-failed-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSmtp, startHmelj, freePort, sleep } from './filter-e2e-harness.mjs';
import { startMockMail } from './mock-mail-server.js';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e).slice(0, 400) : '')); } };
const until = async (f, ms = 12e3) => { const end = Date.now() + ms; for (;;) { const r = await f(); if (r || Date.now() > end) return r; await new Promise((x) => setTimeout(x, 150)); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-schedfail-'));
const PASS = 'secret', email = 'eins@a.example';
const smtp = await startSmtp();
const mock = await startMockMail({ imapPort: await freePort(), smtpPort: await freePort(), host: '127.0.0.1', mailbox: 'privat', users: { [email]: { password: PASS } }, insecureSmtp: true, smtpLog: () => {} });
const imapPort = mock.imap.server.address().port;
const app = await startHmelj({ dataDir: path.join(dir, 'app'), port: await freePort() });
let cookie = '';
const call = async (method, url, body) => {
  const r = await fetch(app.base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
  if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const data = await r.json();
  return Array.isArray(data) ? data : { status: r.status, ...data };
};
try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const addAccount = (label) => call('POST', '/api/accounts', {
    type: 'imap', label, email,
    imap: { host: '127.0.0.1', port: imapPort, secure: false, user: email, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtp.port, secure: false, user: email, pass: PASS },
    sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash',
  });
  const acc = await addAccount('A');
  const settings = async (more) => call('PUT', '/api/settings', { ...(await call('GET', '/api/settings')), ...more });
  await settings({ undoSendSeconds: 0 });
  let own = acc.id;
  const identity = async () => { const r = await call('GET', '/api/identities'); return (Array.isArray(r) ? r : r.identities).find((i) => i.accountId === own)?.id; };
  const me = await identity();
  let q = `?account=${acc.id}`;
  const later = (subject, to, more = {}) => call('POST', '/api/send' + q, { identityId: me, to, subject, text: 'Inhalt', attachments: [{ filename: 'a.txt', contentType: 'text/plain', contentBase64: Buffer.from('Anhang').toString('base64') }], sendAt: Date.now() + 500, ...more });
  const queue = () => call('GET', '/api/scheduled');
  const row = async (subject) => (await queue()).find((r) => r.subject === subject);
  const failed = (subject) => until(async () => { const r = await row(subject); return r?.state === 'failed' && r; });
  const drafts = async () => ((await call('GET', `/api/messages/Drafts${q}`)).messages || []).map((m) => m.subject);
  const count = (subject) => smtp.sent.filter((m) => m.subject === subject).length;

  // Das offene Fenster: mitlesen, was über SSE kommt.
  const events = []; const stop = new AbortController();
  fetch(app.base + '/api/events', { headers: { Cookie: cookie }, signal: stop.signal }).then(async (r) => {
    const dec = new TextDecoder(); for await (const c of r.body) events.push(dec.decode(c));
  }).catch(() => {});

  // Und das Handy: was es nachholen würde.
  const phone = await call('POST', '/api/push/devices', { installId: 'telefon', name: 'Pixel' });
  const notice = async (subject) => {
    const r = await until(async () => {
      const { events: list } = await (await fetch(`${app.base}/api/device/pull?since=${phone.cursor}`, { headers: { authorization: `Bearer ${phone.token}` } })).json();
      return list.find((e) => e.payload.body.startsWith(subject))?.payload;
    });
    return [r?.notice, Object.keys(r?.data || {}).join(), r?.data?.kind ?? r?.data?.folder, r?.kind];
  };
  const is = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

  console.log('der Mailserver lehnt ab');
  await later('Abgelehnt', 'refused@x.example', { draftId: 'test-entwurf-fail-1' });
  const r1 = await failed('Abgelehnt');
  ok(r1 && r1.attempts === 1 && /refused|550/i.test(r1.lastError), 'steht als „nicht gesendet“ mit Grund in „Geplant“', r1 || await queue());
  ok(!(await drafts()).includes('Abgelehnt'), 'keine zweite Kopie in den Entwürfen');
  const ev = await until(() => events.join('').includes('send-failed') && events.join(''));
  ok(/"scheduled":true/.test(ev || ''), 'das offene Fenster erfährt es', ev);
  is(await notice('Abgelehnt'), ['scheduled-failed', 'kind', 'scheduled', undefined], 'das Handy auch, als „steht in Geplant“');
  await sleep(1500);
  ok((await row('Abgelehnt')).attempts === 1, 'wird nicht von selbst noch einmal versucht');
  ok((await call('GET', `/api/scheduled/${r1.id}`)).attachments?.[0]?.filename === 'a.txt', 'lässt sich öffnen, Anhang ist da');

  console.log('\nnoch einmal versuchen');
  ok((await call('PATCH', `/api/scheduled/${r1.id}`, { sendAt: Date.now() })).state === 'pending', 'neue Zeit: wieder in der Warteschlange');
  ok((await until(async () => { const r = await row('Abgelehnt'); return r?.state === 'failed' && r; }))?.attempts === 1, 'wieder abgelehnt: wieder da');
  ok((await call('POST', '/api/send' + q, { identityId: me, to: 'x@y.example', subject: 'Abgelehnt', text: 'aus dem anderen Fenster', draftId: 'test-entwurf-fail-1' })).queued, 'der Entwurf ist nach dem Scheitern wieder frei');
  const no = await call('PATCH', `/api/scheduled/${r1.id}`, { sendAt: Date.now() });
  ok(no.status === 409 && /already been sent/.test(no.error), 'danach geht die gescheiterte nicht auch noch raus', no);
  await sleep(1500);
  ok(count('Abgelehnt') === 1, 'eine Mail', count('Abgelehnt'));
  const back = await call('DELETE', `/api/scheduled/${r1.id}`);
  ok(back.payload?.text === 'Inhalt' && back.payload.attachments.length === 1 && !back.payload.draftClaim, 'bearbeiten: voller Inhalt kommt zurück', back.payload);

  console.log('\nsofort gesendet');
  await later('Gleich', 'refused@x.example', { sendAt: undefined });
  is(await notice('Gleich'), ['send-failed', 'accountId,folder,uid', 'Drafts', undefined], 'das Handy erfährt „nicht gesendet“, mit dem Entwurf, und hält es nicht für eine neue Mail');

  console.log('\nRückruf-Frist statt geplant');
  await settings({ undoSendSeconds: 5 });
  await later('Mit Rückruf', 'refused@x.example', { sendAt: undefined });
  ok(await until(async () => (await drafts()).includes('Mit Rückruf'), 20e3), 'liegt wie bisher in den Entwürfen');
  ok(!await row('Mit Rückruf'), 'und nicht zusätzlich in „Geplant“');
  is(await notice('Mit Rückruf'), ['send-failed', '', undefined, undefined], 'so sagt es auch das Handy');

  console.log('\nkein Konto mehr');
  await later('Mit Absender', 'ziel@x.example', { sendAt: Date.now() + 4000 });
  await later('Ohne Absender', 'ziel@x.example', { sendAt: Date.now() + 4000, identityId: undefined });
  await later('Rückruf ohne Konto', 'ziel@x.example', { sendAt: undefined });
  const gone = await call('DELETE', `/api/accounts/${acc.id}`);
  ok(gone.status === 200 && !(await call('GET', '/api/accounts')).length, 'das Konto ist entfernt', gone);
  for (const s of ['Mit Absender', 'Ohne Absender', 'Rückruf ohne Konto']) {
    const r = await failed(s);
    ok(r?.attempts === 1 && r.lastError, `„${s}“ bleibt erhalten, ohne tagelange Versuche`, r || await queue());
  }
  ok(!count('Mit Absender') && !count('Ohne Absender'), 'nichts ging raus');
  const acc2 = await addAccount('B'); own = acc2.id; q = `?account=${acc2.id}`;
  const kept = await row('Mit Absender');
  const { payload } = await call('DELETE', `/api/scheduled/${kept.id}`);
  await settings({ undoSendSeconds: 0 });
  const again = await call('POST', '/api/send' + q, { ...payload, sendAt: undefined, identityId: await identity() });
  ok(again.queued, 'mit einem neuen Konto als Absender gesendet', again);
  ok(await until(() => count('Mit Absender') === 1), 'und angekommen');
  ok(/Anhang|QW5oYW5n/.test(smtp.sent.find((m) => m.subject === 'Mit Absender').raw), 'samt Anhang');
  stop.abort();
} catch (e) { fail++; console.log(e); } finally {
  app.close(); mock.imap.close?.(() => {}); mock.smtp?.close?.(() => {});
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
