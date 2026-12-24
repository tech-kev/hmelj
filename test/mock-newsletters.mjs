// Many newsletters and the server that takes their unsubscribes — for the
// mass-unsubscribe suites and for `scripts/dev-mock-ui.mjs --newsletters N`.
//
// Hmelj only POSTs to https addresses outside its own network
// (server/unsubscribe.js#isSafePostTarget), and that rule must hold in a test
// as well as anywhere: there is no switch to turn it off. So the mails name
// ordinary public hosts (news-07.example), and the server under test is started
// with test/fetch-to-mock.mjs preloaded, which carries requests for *.example
// to this mock — after Hmelj has made up its mind about the address.
import http from 'node:http';
import { buildMail } from './mock-mail-server.js';

const pad = (n) => String(n).padStart(2, '0');

/** What newsletter number `n` (from 1) is like. Of every five, three can be
 *  left with one click, one by mail and one only on its website; a few are
 *  broken on purpose. */
export function newsletterSender(n) {
  const host = `news-${pad(n)}.example`;
  const kind = n === 8 ? 'broken' : n === 13 ? 'redirect-inside' : n === 16 ? 'redirect'
    : n % 5 === 4 ? 'mail' : n % 5 === 0 ? 'website' : 'post';
  const path = { broken: '/broken', 'redirect-inside': '/redirect-inside', redirect: '/redirect' }[kind] || '/leave';
  const url = `https://${host}${path}?u=${n}`;
  const list = kind === 'mail' ? `<mailto:leave@${host}?subject=unsubscribe-${n}>` : `<${url}>`;
  return {
    n, host, kind, url, address: `post@${host}`, name: `Newsletter ${pad(n)}`,
    headers: [`List-Unsubscribe: ${list}`, ...(kind === 'mail' || kind === 'website' ? [] : ['List-Unsubscribe-Post: List-Unsubscribe=One-Click'])],
  };
}

/** Puts `count` senders with `per` mails each into the mock's Inbox. */
export function seedNewsletters(server, { count = 60, per = 3, to = 'alex@privat.example', now = Date.now() } = {}) {
  const senders = Array.from({ length: count }, (_, i) => newsletterSender(i + 1));
  for (let k = per - 1; k >= 0; k--) {
    for (const s of senders) {
      // Behind the profile's own mail, so the Inbox still opens on that.
      const date = new Date(now - (10 + k * 14) * 86400e3 - s.n * 60e3);
      server.appendMessage('INBOX', k ? ['\\Seen'] : [], date, buildMail({
        from: { name: s.name, address: s.address }, to, date,
        subject: `${s.name}: Ausgabe ${per - k}`, messageId: `ausgabe-${per - k}@${s.host}`,
        text: `Ausgabe ${per - k} von ${s.name}.`, headers: s.headers,
      }));
    }
  }
  return senders;
}

/** The unsubscribe endpoints of all those hosts, on one local port. `hits`
 *  records what arrived; `parallel` the most there ever were at once. */
export function startUnsubscribeMock({ port = 0, delayMs = 0 } = {}) {
  const hits = [];
  const stats = { now: 0, parallel: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      stats.parallel = Math.max(stats.parallel, ++stats.now);
      hits.push({ host: req.headers['x-mock-host'] || req.headers.host, method: req.method, url: req.url, body });
      setTimeout(() => {
        stats.now--;
        if (req.url.startsWith('/broken')) { res.writeHead(500).end(); return; }
        if (req.url.startsWith('/redirect-inside')) { res.writeHead(307, { location: 'https://127.0.0.1/admin' }).end(); return; }
        if (req.url.startsWith('/redirect')) { res.writeHead(302, { location: '/gone?ok=1' }).end(); return; }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      }, api.delayMs);
    });
  });
  const api = {
    hits, stats, delayMs, server,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(Object.assign(api, { port: server.address().port })));
  });
}

/** The environment that sends a spawned Hmelj's *.example requests there. */
export const unsubscribeMockEnv = (port) => ({
  NODE_OPTIONS: `--import ${new URL('./fetch-to-mock.mjs', import.meta.url).href}`,
  HMELJ_TEST_HTTP_PORT: String(port),
});
