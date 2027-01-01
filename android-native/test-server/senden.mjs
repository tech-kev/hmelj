// Prüfstand für RealSendingTest: ein ganzer hmelj-Server gegen einen nachgebauten Mailserver
// (test/app-send-kit.mjs), dazu ein Vermittler davor, der Anfragen oder Antworten verliert.
//
//   node --openssl-legacy-provider android-native/test-server/senden.mjs 4720
//
// Alles unter /_pruefstand steuert ihn, der Rest geht an hmelj weiter.
import http from 'node:http';
import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';
import { t, call, run, undoFor, delivered, count, imap } from '../../test/app-send-kit.mjs';

const port = Number(process.argv[2] || 4720);
// Wohin das Zurücknehmen eine Fassung legt und was im Postfach steht.
const subjects = (folder) => imap.server.getMailbox(folder).messages.map((m) => /^Subject: (.*)$/m.exec(String(m.raw))?.[1].trim());
let lose = null; // { path, what: 'request' | 'response', times }

await run(async () => {
  let end; const finished = new Promise((r) => { end = r; });
  const steer = {
    async '/fehler'(q) { t.fault = q.at ? { at: q.at, how: q.how } : null; },
    async '/verliere'(q) { lose = q.what ? { path: q.path, what: q.what, times: Number(q.times || 1) } : null; },
    async '/neu'() { await t.again(); },
    async '/frist'(q) { await undoFor(Number(q.s)); },
    async '/stand'(q) { return { count: count(q.subject), total: delivered.length, sent: subjects('Sent').filter((s) => s === q.subject).length, drafts: subjects('Drafts').filter((s) => s === q.subject).length }; },
    async '/mail'(q) {
      const m = await simpleParser(delivered.find((x) => x.subject === q.subject).raw);
      return { html: m.html, text: m.text, to: m.to?.text, messageId: m.messageId, attachments: m.attachments.map((a) => ({ name: a.filename, sha256: crypto.createHash('sha256').update(a.content).digest('hex') })) };
    },
    async '/identitaet'() { return call('GET', '/api/identities'); },
    async '/ende'() { setTimeout(end, 50); },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/_pruefstand')) {
      try {
        const answer = await steer[url.pathname.slice('/_pruefstand'.length)](Object.fromEntries(url.searchParams));
        return res.setHeader('content-type', 'application/json').end(JSON.stringify(answer ?? {}));
      } catch (e) { res.statusCode = 500; return res.end(String(e.stack)); }
    }
    const hit = lose && url.pathname === lose.path && lose.times-- > 0 ? lose.what : null;
    const chunks = []; for await (const c of req) chunks.push(c);
    if (hit === 'request') return req.socket.destroy();
    const inner = http.request(t.app.base + req.url, { method: req.method, headers: req.headers }, (answer) => {
      if (hit) { answer.resume(); return answer.on('end', () => req.socket.destroy()); }
      res.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    // hmelj ist gerade tot: Die App sieht dasselbe wie ohne Netz.
    inner.on('error', () => req.socket.destroy());
    inner.end(Buffer.concat(chunks));
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  console.log(`bereit auf ${port}`);
  await finished;
  server.closeAllConnections(); server.close();
});
