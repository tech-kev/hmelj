// Hmelj — Verbindungsaufbau zu Mailservern, der einen kurzen Hänger übersteht.
//
// Hat ein Mailserver mehrere Adressen (IPv4 und IPv6), gibt Node jeder nur 250 ms und
// nimmt dann die nächste. Die Uhr läuft auch, während Hmelj selbst steht, etwa weil die
// Platte unter der Datenbank ausgelastet ist: Die Verbindung kommt zustande, aber bevor
// Node das bemerkt, gilt sie als gescheitert. Im Container ohne IPv6 bleibt dann keine
// Adresse übrig, und eine archivierte Mail stand wieder im Posteingang, obwohl der
// Mailserver die ganze Zeit erreichbar war.
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const ATTEMPT_MS = 3000;
const RETRY_AFTER_MS = [250, 1500];

// Gilt für alles, was dieser Prozess verbindet, auch für die Live-Überwachung (idle.js).
net.setDefaultAutoSelectFamilyAttemptTimeout(ATTEMPT_MS);

/** Lohnt ein neuer Versuch? Nicht bei falschem Passwort oder abgelehnter Verbindung,
 *  und nicht nach CONNECT_TIMEOUT: Da hat ImapFlow schon 90 Sekunden gewartet. */
const worthRetrying = (e) => ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(e?.code);

/**
 * Ruft `connect` auf, bis eine Verbindung steht, höchstens dreimal. Bis dahin hat der
 * Mailserver keinen Auftrag bekommen, es kann also nichts doppelt geschehen.
 */
export async function dial(connect, { delays = RETRY_AFTER_MS, onRetry = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connect();
    } catch (e) {
      if (worthRetrying(e) && attempt < delays.length) {
        onRetry?.(e);
        await sleep(delays[attempt]);
        continue;
      }
      // Der Sammelfehler über alle Adressen hat keinen Text, und „Verschieben
      // fehlgeschlagen:“ ohne Grund half niemandem.
      if (e?.message) throw e;
      throw Object.assign(new Error('The mail server could not be reached'), { status: 502, code: e?.code, cause: e });
    }
  }
}
