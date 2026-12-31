// Senden mit sendKey über Exchange, Microsoft und JMAP: was als nicht übergeben gilt, was
// an der Kopie in Gesendet erkannt wird und wonach hmelj den Benutzer fragen muss.
//
//   node --openssl-legacy-provider test/app-send-http-test.mjs [ews graph jmap]
import { startMockEws } from './mock-ews-server.js';
import { startMockJmap } from './mock-jmap-server.js';
import { ok, same, until, sleep, call, t, tap, graph, add, me, mail, send, status, ends, run } from './app-send-kit.mjs';

await run(async (servers) => {
  let m, s;
  const http = {
    async ews() {
      const ews = await startMockEws();
      tap(ews.server, (req, body) => /^NTLM TlRMTVNTUAAD/.test(req.headers.authorization || '') && /SendAndSaveCopy/.test(body), (req) => /^NTLM TlRMTVNTUAAB/.test(req.headers.authorization || ''));
      return { server: ews.server, input: { type: 'ews', email: 'chef@firma.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', ews: { url: ews.base, domain: 'FIRMA', user: 'chef', pass: 'geheim' } },
        sent: () => ews.state.sent.map((x) => x.raw), close: () => ews.close() };
    },
    async graph() {
      tap(graph.server, (req) => req.url === '/me/sendMail');
      const flow = await call('POST', '/api/oauth/start', { provider: 'microsoft', email: 'me@outlook.example' });
      await fetch((await fetch(flow.authUrl, { redirect: 'manual' })).headers.get('location'));
      return { server: graph.server, input: { type: 'graph', email: 'me@outlook.example', sentFolder: 'Sent', draftsFolder: 'Drafts', trashFolder: 'Trash', graph: { state: flow.state } }, sent: () => graph.state.sent, close: () => {} };
    },
    async jmap() {
      const jm = startMockJmap(), url = await jm.start();
      tap(jm.server, (req, body) => /EmailSubmission\/set/.test(body));
      return { server: jm.server, input: { type: 'jmap', email: 'me@example.com', sentFolder: 'Sent Items', trashFolder: 'Deleted Items', jmap: { url, user: 'me@example.com', pass: 'secret' } },
        sent: () => jm.state.submissions.map((x) => x.mime), close: () => jm.close() };
    },
  };
  const wanted = process.argv.slice(2);
  for (const [name, start] of Object.entries(http)) {
    if (wanted.length && !wanted.includes(name)) continue;
    console.log(`\n${name}`);
    const box = await start();
    servers.push(box);
    const from = await me((await add(name, box.input)).id);
    const times = (subject) => box.sent().filter((x) => new RegExp(`^Subject: ${subject}\r?$`, 'm').test(x)).length;
    m = mail('Ganz normal', { identityId: from });
    await send(m);
    same([(await ends(m))?.state, times('Ganz normal')], ['sent', 1], 'verschickt');
    // Sicher nicht übergeben: Dann fragt niemand den Benutzer, hmelj versucht es selbst wieder.
    const port = box.server.address().port;
    for (const [how, what] of [
      ['aus', 'der Mailserver ist nicht erreichbar'],
      ...(name === 'ews' ? [[401, 'er lehnt die Anmeldung ab'], ['hello-503', 'er ist überlastet, bevor der Inhalt kommt']] : []),
      ...(name === 'graph' ? [[403, 'er lehnt sie ab']] : []),
    ]) {
      m = mail(`Sicher nicht ${how}`, { identityId: from });
      if (how === 'aus') await new Promise((r) => { box.server.close(r); box.server.closeAllConnections(); }); else t.httpFault = how;
      await send(m);
      s = await until(async () => { const x = await status(m); return x.attempts === 1 && x.state !== 'sending' && x; });
      t.httpFault = null;
      ok(s?.state === 'accepted' && s.error && s.sendAt > Date.now() + 30e3, `${what}: er versucht es später noch einmal`, JSON.stringify(s));
      if (how === 'aus') await new Promise((r) => box.server.listen(port, '127.0.0.1', r));
      await call('PATCH', `/api/scheduled/${s.id}`, { sendAt: Date.now() });
      same([(await ends(m))?.state, times(`Sicher nicht ${how}`)], ['sent', 1], '  und dann ist sie einmal da');
    }
    for (const [how, what, want] of [
      ['dead', 'die Verbindung reißt, bevor er sie nimmt', ['unclear', 0]], ['drop', 'sie reißt, nachdem er sie genommen hat: an der Kopie in Gesendet erkannt', ['sent', 1]],
      ...(name === 'graph' ? [['504', 'er nimmt sie, aber die Antwort ist eine 504', ['sent', 1]]] : []),
      ['kill-before', 'Hmelj stirbt, bevor er sie nimmt', ['unclear', 0]], ['kill-after', 'Hmelj stirbt, nachdem er sie genommen hat', ['sent', 1]],
    ]) {
      m = mail(`Fall ${how}`, { identityId: from });
      t.httpFault = how;
      await send(m);
      ok(await until(() => !t.httpFault), what);
      if (how.startsWith('kill')) await t.again();
      s = await until(async () => { const x = await status(m); return x.state === want[0] && x; }, 10000);
      await sleep(1500);
      same([s?.state, times(`Fall ${how}`)], want, `  ${want[0]}`);
    }
  }
});
