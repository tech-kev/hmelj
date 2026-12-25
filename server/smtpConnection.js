// Hmelj — SMTP connection options shared by sending (smtpClient.js) and the
// account wizard's connection test (accounts.js). Its own module because
// smtpClient.js already imports accounts.js.

import { domainToASCII } from 'node:url';

/** The domain of an address, if it is one that can stand as a host name. */
export function ehloName(address) {
  const typed = /@([^\s@<>]+)>?$/.exec(String(address || ''))?.[1] || '';
  const domain = domainToASCII(typed.toLowerCase()); // '' for what is no domain
  return domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(domain) ? domain : '';
}

/**
 * Where and how to connect, for every SMTP transport (sending, and the
 * account wizard's test in accounts.js).
 *
 * requireTLS: on 587 nodemailer used STARTTLS only if the server offered it,
 * and someone in the path can delete that offer — the password then goes out
 * in the clear. Now a server that does not offer it is an error. Port 25 and
 * a relay on this machine are left alone: unencrypted is normal there.
 *
 * Timeouts: nodemailer waits up to two minutes for a connection and ten for a
 * stalled socket, which is how long Send sat there against a dead server.
 *
 * name: what EHLO says. nodemailer takes this machine's host name, and in a
 * container that has none it says [127.0.0.1], which some servers mark down.
 * The sender's own domain is what a mail program is expected to come from.
 */
export function smtpConnection(host, port, secure, from = '') {
  const local = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/i.test(String(host || ''));
  return {
    host,
    port,
    secure,
    ...(ehloName(from) ? { name: ehloName(from) } : {}),
    requireTLS: !secure && +port !== 25 && !local,
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 120_000,
  };
}
