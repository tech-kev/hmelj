// Testumgebung auf dem Rechner, an dem der Emulator hängt:
//   4260 Hmelj mit drei Mock-Konten (scripts/dev-mock-ui.mjs)
//   4261 http-Zugang der App dorthin (abschaltbar: "Server weg")
//   4262 https-Zugang mit Zertifikat einer Test-CA (für die App erst nach trustCa() gültig)
//   4269 bleibt frei: "Server antwortet nicht"
// Der Emulator erreicht den Rechner unter 10.0.2.2.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { ImapFlow } from 'imapflow';
import { buildMail } from '../../mock-mail-server.js';
import { startMockOidc } from '../../mock-oidc-server.js';
import { adb, isRoot, shq, sleep, until } from './device.mjs';

const BASE = Number(process.env.E2E_PORT || 4260);
export const PORTS = { hmelj: BASE, http: BASE + 1, https: BASE + 2, dead: BASE + 9 };
export const HOST = '10.0.2.2';
export const URLS = {
  http: `http://${HOST}:${PORTS.http}`, https: `https://${HOST}:${PORTS.https}`, dead: `http://${HOST}:${PORTS.dead}`,
  local: `http://127.0.0.1:${PORTS.hmelj}`,
};
export const LOGIN = { username: 'demo', password: 'demo-passwort' };
export const MAILBOXES = { privat: 'alex@privat.example', arbeit: 'alex.beispiel@firma.example', verein: 'kasse@sportverein.example' };
const MOCK_PASS = 'mock-only-password';

/** Weiterleitung mit Schalter. down(): Port zu, alle Verbindungen gekappt. */
function gate(port, target, tlsOptions = null) {
  let server = null;
  const socks = new Set();
  const onConn = (c) => {
    const u = net.connect(target, '127.0.0.1');
    for (const s of [c, u]) { socks.add(s); s.on('close', () => { socks.delete(s); c.destroy(); u.destroy(); }); s.on('error', () => {}); }
    c.pipe(u); u.pipe(c);
  };
  const g = {
    port,
    async up() { if (server) return; server = tlsOptions ? tls.createServer(tlsOptions, onConn) : net.createServer(onConn); server.on('tlsClientError', () => {}); await new Promise((r) => server.listen(port, '127.0.0.1', r)); },
    async down() { if (!server) return; const s = server; server = null; for (const c of socks) c.destroy(); await new Promise((r) => s.close(r)); },
  };
  return g;
}

function makeCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ca-'));
  const f = (n) => path.join(dir, n);
  const ssl = (...a) => execFileSync('openssl', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('ca.key'), '-out', f('ca.pem'), '-days', '30', '-subj', '/CN=Hmelj E2E CA', '-addext', 'basicConstraints=critical,CA:TRUE');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('srv.key'), '-out', f('srv.csr'), '-subj', '/CN=hmelj-e2e');
  fs.writeFileSync(f('ext'), `subjectAltName=IP:${HOST},IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n`);
  ssl('x509', '-req', '-in', f('srv.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-out', f('srv.pem'), '-days', '30', '-extfile', f('ext'));
  return { ca: f('ca.pem'), hash: ssl('x509', '-noout', '-subject_hash_old', '-in', f('ca.pem')), options: { key: fs.readFileSync(f('srv.key')), cert: fs.readFileSync(f('srv.pem')) } };
}

export async function startEnv({ logFile }) {
  const log = fs.createWriteStream(logFile);
  const smtp = [];

  // Anmeldung per OIDC gegen den eingebauten Mock. Er lauscht auf 127.0.0.1;
  // `adb reverse` macht ihn unter derselben Adresse im Browser des Geräts
  // erreichbar (server/oidc.js erlaubt http nur für Loopback-Adressen).
  const oidc = await startMockOidc();
  oidc.state.user = { sub: 'e2e-sub-1', preferred_username: 'demo', name: 'Demo', email: 'demo@example.org', groups: ['Familie'] };
  oidc.state.redirectUris = [URLS.http, URLS.https, URLS.local].map((u) => `${u}/auth/oidc/callback`);

  const child = spawn(process.execPath, ['scripts/dev-mock-ui.mjs', '--port', String(PORTS.hmelj)], {
    env: { ...process.env, TZ: 'Europe/Berlin', OIDC_ISSUER: oidc.issuer, OIDC_CLIENT_ID: oidc.clientId, OIDC_BUTTON_LABEL: 'Mit SSO anmelden' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; log.write(d); for (const m of String(d).matchAll(/SMTP accepted message \((\d+) bytes\) to (.*)/g)) smtp.push({ bytes: +m[1], to: m[2].split(' — ')[0].trim(), at: Date.now() }); });
  child.stderr.on('data', (d) => log.write(d));
  await until('Mock-Instanz', () => { if (child.exitCode !== null) throw new Error('beendet, siehe mock.log'); return /Mock IMAP ports: .*/.test(out); }, { timeout: 180000, every: 500 });
  const imapPorts = Object.fromEntries([...out.matchAll(/(privat|arbeit|verein)=(\d+)/g)].map((m) => [m[1], +m[2]]));

  const certs = makeCerts();
  const http = gate(PORTS.http, PORTS.hmelj);
  const https = gate(PORTS.https, PORTS.hmelj, certs.options);
  await http.up(); await https.up();

  /* ---- Sitzung am Server, unabhängig von der App ---- */
  let cookie = '';
  async function api(method, url, body, withCookie = false) {
    const go = () => fetch(URLS.local + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
    let r = await go();
    if (r.status === 401) {
      const l = await fetch(`${URLS.local}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(LOGIN) });
      cookie = (l.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
      r = await go();
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${t.slice(0, 200)}`);
    if (withCookie) return { ...JSON.parse(t), state: (r.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ') };
    try { return JSON.parse(t); } catch { return t; }
  }

  async function imap(mailbox, fn) {
    const c = new ImapFlow({ host: '127.0.0.1', port: imapPorts[mailbox], secure: false, auth: { user: MAILBOXES[mailbox], pass: MOCK_PASS }, logger: false });
    await c.connect();
    try { return await fn(c); } finally { await c.logout().catch(() => {}); }
  }

  const env = {
    http, https, oidc, smtp, api, imap, certs,
    /** Neue Mail ins Postfach legen, wie ein Mailserver. { sync } holt sie sofort ab,
     *  sonst findet Hmelj sie selbst (IDLE bzw. nächster Abgleich nach 60 s). */
    async deliver({ mailbox = 'privat', folder = 'INBOX', from = { name: 'Erika Muster', address: 'erika@example.org' }, subject, text = 'Hallo, das ist eine Testmail.', html, attachments, sync = false }) {
      const raw = buildMail({ from, to: { address: MAILBOXES[mailbox] }, subject, date: new Date(), messageId: `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}@example.org`, text, html, attachments });
      await imap(mailbox, (c) => c.append(folder, raw));
      if (sync) await env.sync(mailbox);
    },
    async sync(mailbox) {
      const accounts = await api('GET', '/api/accounts');
      const a = (accounts.accounts || accounts).find((x) => x.email === MAILBOXES[mailbox]);
      await api('POST', `/api/sync-now?account=${encodeURIComponent(a.id)}`);
    },
    /** Rohtext aller Mails eines Ordners, z. B. um Gesendetes zu prüfen. */
    source: (mailbox, folder) => imap(mailbox, async (c) => {
      const lock = await c.getMailboxLock(folder);
      try { const r = []; if (c.mailbox.exists) for await (const m of c.fetch('1:*', { source: true, flags: true })) r.push(m.source.toString()); return r; } finally { lock.release(); }
    }),
    /** Test-CA als Benutzerzertifikat im Emulator hinterlegen (root). Danach App neu starten. */
    trustCa() {
      if (!isRoot()) return false;
      const dir = '/data/misc/user/0/cacerts-added';
      shq(`mkdir -p ${dir}`);
      adb('push', certs.ca, `${dir}/${certs.hash}.0`);
      shq(`chown -R system:system ${dir}; chmod 755 ${dir}; chmod 644 ${dir}/*; restorecon -R ${dir}`);
      return true;
    },
    untrustCa() { shq(`rm -f /data/misc/user/0/cacerts-added/${certs.hash}.0`); },
    /** Den Benutzer demo mit der Mock-Identität verknüpfen, wie über Einstellungen › Anmeldung. */
    async linkOidc() {
      const redirect = `${URLS.local}/auth/oidc/callback`;
      const { url, state } = await api('POST', '/api/oidc/link', {}, true);
      const u = new URL(url); if (!oidc.state.redirectUris.includes(u.searchParams.get('redirect_uri'))) throw new Error(`Redirect-URI ${u.searchParams.get('redirect_uri')} statt ${redirect}`);
      const cb = (await fetch(u, { redirect: 'manual' })).headers.get('location');
      const r = await fetch(cb, { redirect: 'manual', headers: { cookie: `${cookie}; ${state}` } });
      const to = r.headers.get('location') || '';
      if (!/oidc_link=ok/.test(to)) throw new Error(`Verknüpfen: ${r.status} ${to}`);
    },
    /** OIDC-Mock im Gerät unter 127.0.0.1 erreichbar machen. */
    reverseOidc() { const p = new URL(oidc.origin).port; adb('reverse', `tcp:${p}`, `tcp:${p}`); },
    async stop() {
      await http.down(); await https.down(); await oidc.close();
      child.kill('SIGTERM');
      for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
      log.end();
    },
  };
  return env;
}
