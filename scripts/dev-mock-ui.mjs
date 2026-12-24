// Hmelj — a throw-away instance with realistic mail, for UI work.
//
//   node scripts/dev-mock-ui.mjs [--port 4580] [--host 127.0.0.1] [--data-dir DIR] [--keep]
//
// Starts three mock IMAP servers (test/mock-mail-server.js — "privat", "arbeit"
// and "verein", each its own mailbox with nested folders, attachments, a
// conversation and newsletters) plus one SMTP sink, then a real Hmelj on
// --port with a fresh DATA_DIR, signs up a user, attaches the three mailboxes
// as accounts, syncs them, and opens every Inbox message once so the list has
// preview text to show. Then it prints the URL and the login and stays in the
// foreground; Ctrl-C stops everything and deletes the data directory (unless
// --keep or --data-dir was given).
//
// Nothing here is real: the mailboxes live in this process's memory, every
// address is under a reserved example domain, the passwords exist only for
// these mocks. Mail "sent" from the instance lands in the SMTP sink and is
// logged, never delivered.
//
// --newsletters 60 puts sixty newsletter senders (three mails each, --per) into
// the "privat" Inbox, answers their unsubscribe addresses from a local mock
// (--unsub-delay MS makes it slow) and runs the mailbox analytics scan, so the
// Subscriptions page and the background tasks have something to work on.
//
// Not a suite (no -test suffix), so `npm test` leaves it alone. The server is
// started exactly the way the e2e suites start theirs (test/filter-e2e-harness
// .mjs#startHmelj), which also guarantees it is killed when this script exits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startMockMail } from '../test/mock-mail-server.js';
import { startHmelj, api, freePort } from '../test/filter-e2e-harness.mjs';
import { seedNewsletters, startUnsubscribeMock, unsubscribeMockEnv } from '../test/mock-newsletters.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 18).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}

const PORT = Number(arg('port', process.env.PORT || 4580));
const HOST = String(arg('host', '127.0.0.1'));
const KEEP = !!arg('keep', false);
const NEWSLETTERS = Number(arg('newsletters', 0)) || 0;
const givenDir = arg('data-dir', null);
const DATA_DIR = givenDir ? path.resolve(String(givenDir)) : fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-ui-fixture-'));

const LOGIN = { username: 'demo', password: 'demo-passwort' };
const ACCOUNTS = [
  { mailbox: 'privat', label: 'Privat', email: 'alex@privat.example', name: 'Alex Beispiel' },
  { mailbox: 'arbeit', label: 'Arbeit', email: 'alex.beispiel@firma.example', name: 'Alex Beispiel' },
  { mailbox: 'verein', label: 'Sportverein', email: 'kasse@sportverein.example', name: 'Kasse SV Musterdorf',
    // Its identity is a catch-all, so the composer's From field can be tried
    // with "any name @sportverein.example" (server/catchAll.js).
    catchAll: 'sportverein.example' },
];
const MOCK_PASS = 'mock-only-password';

/** Refuse a busy port up front, with a readable message, rather than letting
 *  Hmelj die on EADDRINUSE after the mocks are already up. */
function portIsFree(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) { console.error(`Invalid --port ${PORT}`); process.exit(2); }
if (!await portIsFree(PORT, HOST)) {
  console.error(`Port ${PORT} on ${HOST} is in use — pick another with --port (check with: ss -tlnp)`);
  process.exit(2);
}

const mocks = [];
let app = null;
/**
 * Synchronous on purpose. The harness has its own SIGINT/SIGTERM handler (kill
 * the server, exit 1) that runs right after this one, so anything awaited here
 * would never get to finish. The mocks live in this process and end with it.
 */
function shutdown(code = 0) {
  app?.close?.();
  if (!KEEP && !givenDir) {
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a temp dir; the OS cleans it eventually */ }
  }
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.prependListener(sig, () => shutdown(0));

try {
  // One SMTP sink for all three accounts; the IMAP mocks are one per account
  // because hoodiecrow keeps a single mailbox per server, whoever logs in.
  const smtpPort = await freePort();
  for (const [i, a] of ACCOUNTS.entries()) {
    const m = await startMockMail({
      imapPort: await freePort(),
      // Only the first pair carries the SMTP sink that is actually used; the
      // others still need a port of their own.
      smtpPort: i === 0 ? smtpPort : await freePort(),
      host: '127.0.0.1',
      mailbox: a.mailbox,
      users: { [a.email]: { password: MOCK_PASS } },
      insecureSmtp: true,
      smtpLog: (...x) => console.log('  [smtp]', ...x),
    });
    a.imapPort = m.imap.server.address().port;
    mocks.push(m);
  }

  let unsub = null;
  if (NEWSLETTERS) {
    seedNewsletters(mocks[0].imap, { count: NEWSLETTERS, per: Number(arg('per', 3)) || 3 });
    unsub = await startUnsubscribeMock({ delayMs: Number(arg('unsub-delay', 0)) || 0 });
  }

  app = await startHmelj({
    dataDir: DATA_DIR,
    port: PORT,
    extraEnv: {
      HOST,
      // The harness default (an hour) suits a suite; for clicking around, new
      // state should show up within a minute like on a real instance.
      SYNC_INTERVAL_MS: '60000',
      LOG: process.env.LOG || 'warn',
      ...(unsub ? unsubscribeMockEnv(unsub.port) : {}),
    },
  });
  const call = api(app.base);
  await call('POST', '/api/signup', LOGIN);
  try { await call('POST', '/api/login', LOGIN); } catch { /* signup already logged us in */ }

  for (const a of ACCOUNTS) {
    const acc = await call('POST', '/api/accounts', {
      type: 'imap', label: a.label, email: a.email, senderName: a.name,
      imap: { host: '127.0.0.1', port: a.imapPort, secure: false, user: a.email, pass: MOCK_PASS, tlsRejectUnauthorized: false },
      smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: smtpPort, secure: false, user: a.email, pass: MOCK_PASS },
      sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', junkFolder: 'Junk', archiveFolder: 'Archive',
    });
    a.id = acc.id;
    const q = `account=${encodeURIComponent(acc.id)}`;
    // Twice, like the e2e suites: the first pass lists folders and the second
    // is the one that fills them.
    await call('POST', `/api/sync-now?${q}`);
    await call('POST', `/api/sync-now?${q}`);
    // Open every Inbox message once. The list's preview line only ever comes
    // from content that is already cached (server/cache.js#backfillPreviews),
    // so without this the first screen would have none. Hmelj fetches with
    // BODY.PEEK, so this does not mark anything read.
    const list = await call('GET', `/api/messages/INBOX?${q}&pageSize=100`);
    for (const m of list.messages || []) {
      try { await call('GET', `/api/message/INBOX/${encodeURIComponent(m.uid)}?${q}`); } catch { /* one odd message is not worth stopping for */ }
    }
    a.inbox = list.total ?? (list.messages || []).length;
  }

  // Attaching an account created its identity; the catch-all is set on that.
  const domains = new Map(ACCOUNTS.filter((a) => a.catchAll).map((a) => [a.id, a.catchAll]));
  await call('PUT', '/api/identities', (await call('GET', '/api/identities'))
    .map((i) => (domains.has(i.accountId) ? { ...i, catchAllDomain: domains.get(i.accountId) } : i)));
  if (NEWSLETTERS) await call('POST', `/api/analytics/scan?account=${encodeURIComponent(ACCOUNTS[0].id)}`, { full: true });

  const shownHost = HOST === '0.0.0.0' ? os.hostname() : HOST;
  console.log(`
  Hmelj UI fixture is running

    URL        http://${shownHost}:${PORT}
    Login      ${LOGIN.username} / ${LOGIN.password}
    Accounts   ${ACCOUNTS.map((a) => `${a.label} (${a.email}, ${a.inbox} in Inbox${a.catchAll ? `, catch-all *@${a.catchAll}` : ''})`).join('\n               ')}
    Data dir   ${DATA_DIR}${KEEP || givenDir ? '  (kept on exit)' : '  (deleted on exit)'}

  Mock IMAP ports: ${ACCOUNTS.map((a) => `${a.mailbox}=${a.imapPort}`).join(', ')}; SMTP sink: ${smtpPort}
  Ctrl-C stops Hmelj and the mocks.
`);
} catch (e) {
  console.error('UI fixture failed to start:', e.stack || e.message);
  if (app?.out) console.error(app.out.join('').slice(-4000));
  shutdown(1);
}
