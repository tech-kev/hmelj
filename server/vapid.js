// Hmelj — the VAPID key pair that identifies this server to the browsers' push
// services (server/push.js).
//
// It used to be something an admin had to generate and paste into the
// environment, and until somebody did, Web Push was off with one info line in
// the log to say so. Nothing about the pair needs a human: it is random, it has
// to stay the same, and it has to stay private. That is the description of
// secret.key, so it is treated like it — made on the first start and kept in
// DATA_DIR/vapid.json (mode 600).
//
// VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY still win when BOTH are set and valid,
// so an instance that already has a pair keeps it, and with it every device
// that subscribed under it. Half a pair, or one that does not parse, is
// reported and ignored rather than stopping the server.
import fs from 'fs';
import path from 'path';
import webpush from 'web-push';
import { config } from './config.js';
import { log } from './log.js';

const vlog = log.scope('push');

const FILE = () => path.join(config.dataDir, 'vapid.json');

/** Is this a pair web-push will sign with? It throws on anything malformed. */
export function validPair(publicKey, privateKey) {
  if (!publicKey || !privateKey) return false;
  try {
    webpush.getVapidHeaders('https://push.example.com', 'mailto:check@example.com', publicKey, privateKey, 'aes128gcm');
    return true;
  } catch { return false; }
}

function readFile() {
  try {
    const { publicKey, privateKey } = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return validPair(publicKey, privateKey) ? { publicKey, privateKey } : null;
  } catch { return null; }
}

function createFile() {
  const pair = webpush.generateVAPIDKeys();
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...pair, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
  vlog.info(`Generated a VAPID key pair in ${FILE()} — keep it with the rest of DATA_DIR, every browser subscribes under it`);
  return pair;
}

function load() {
  const { vapidPublicKey: pub, vapidPrivateKey: priv } = config;
  if (validPair(pub, priv)) return { publicKey: pub, privateKey: priv, source: 'env' };
  if (pub || priv) vlog.warn('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are incomplete or invalid — ignoring them and using the pair in DATA_DIR');
  const stored = readFile();
  if (stored) return { ...stored, source: 'file' };
  try {
    return { ...createFile(), source: 'file' };
  } catch (e) {
    // A pair that cannot be kept is worse than none: it would change on every
    // restart and silently kill every subscription made in between.
    vlog.warn(`Could not store a VAPID key pair in ${FILE()} — Web Push is off: ${e.message}`);
    return { publicKey: '', privateKey: '', source: 'none' };
  }
}

export const vapid = load();
export const vapidConfigured = !!vapid.publicKey;

const isLocal = (host) => /^(localhost|127\.|\[?::1|.*\.localhost$|.*\.local$)/i.test(host);

/** A contact a push service will accept: a mailto: or an https: URL that does
 *  not point at this machine. Apple answers 403 BadJwtToken to a localhost one. */
export function usableSubject(value) {
  const v = String(value || '').trim();
  const mail = /^mailto:[^@\s]+@([^@\s]+)$/i.exec(v);
  if (mail) return isLocal(mail[1]) ? '' : v;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !isLocal(u.hostname) ? v : '';
  } catch { return ''; }
}

/**
 * The contact to sign a push with. VAPID_SUBJECT, else the public address of
 * this server, else the https address the browser itself subscribed from
 * (`origin`, kept with the subscription) — a browser only subscribes on a
 * secure page, so in practice there is always one of them.
 */
export function subjectFor(origin = '') {
  return usableSubject(config.vapidSubject) || usableSubject(config.publicUrl) || usableSubject(origin)
    || 'mailto:hmelj@example.org';
}

if (vapidConfigured) {
  if (config.vapidSubject && !usableSubject(config.vapidSubject)) {
    vlog.warn(`VAPID_SUBJECT "${config.vapidSubject}" is not a mailto: or https: address a push service accepts — using ${subjectFor()} instead`);
  }
  vlog.info(`Web Push is on (key from ${vapid.source === 'env' ? 'the environment' : 'DATA_DIR/vapid.json'}, starts ${vapid.publicKey.slice(0, 12)}…)`);
}
