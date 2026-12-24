// Ein im Text gezeigtes Bild ist kein Anhang, auch wenn der Absender es nicht
// in multipart/related verpackt hat: sonst steht es in der Mail doppelt und
// wird beim Weiterleiten ein zweites Mal angehängt.
//   node test/inline-image-test.mjs
import { parseMessage } from '../server/messageParse.js';
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`  ✓ ${m}`); } else { failed++; console.error(`  ✗ ${m}`); } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const mail = (kind, src) => Buffer.from([
  'From: a@extern.example', 'To: b@privat.example', 'Subject: x', 'MIME-Version: 1.0', `Content-Type: multipart/${kind}; boundary=m`, '',
  '--m', 'Content-Type: text/html; charset=utf-8', '', `<p>Hallo <img src="${src}"></p>`,
  '--m', 'Content-Type: image/png; name=bild.png', 'Content-ID: <bild@x>', 'Content-Disposition: inline; filename=bild.png', 'Content-Transfer-Encoding: base64', '', png,
  '--m', 'Content-Type: application/pdf; name=a.pdf', 'Content-Disposition: attachment; filename=a.pdf', 'Content-Transfer-Encoding: base64', '', 'UERG', '--m--', ''].join('\r\n'));
const used = async (raw) => Object.fromEntries((await parseMessage(raw, new Set())).attachments.map((a) => [a.filename, a.inlineUsed]));

let r = await used(mail('mixed', 'cid:bild@x'));
ok(r['bild.png'] === true, 'mixed: das gezeigte Bild gilt als im Text verwendet');
ok(r['a.pdf'] === false, 'mixed: das PDF bleibt ein Anhang');
r = await used(mail('mixed', 'https://extern.example/anderes.png'));
ok(r['bild.png'] === false, 'nicht gezeigtes Bild bleibt ein Anhang');
r = await used(mail('related', 'cid:bild@x'));
ok(r['bild.png'] === true, 'related wie bisher');
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
