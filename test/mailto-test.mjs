// Hmelj — what a mailto: link in a message asks for (messageFrame.js#parseMailto).
//
// Such a link used to be handed to the browser: on a desktop that opened some
// other mail program, in the Android app it opened Gmail, and where there was
// no other mail app the app crashed. Hmelj writes the message itself now.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opened = [];
let unsaved = false; let saved = 0;
const sandbox = {
  URLSearchParams, console, setTimeout,
  document: { createElement: () => { let t = ''; return { set textContent(v) { t = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }, get innerHTML() { return t; } }; } },
  Compose: { hasUnsavedText: () => unsaved, saveOpenDraft: async () => { saved++; return true; }, open: (o) => opened.push(o) },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(REPO, 'public/js/messageFrame.js'), 'utf8'), sandbox);
const F = sandbox.MessageFrame;

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { if (cond) pass++; else fail++; console.log(`${cond ? '  ok   ' : '  FAIL '} ${name}${cond ? '' : ` ${extra}`}`); };
const is = (url, want, name) => { const got = { ...F.parseMailto(url) }; ok(JSON.stringify(got) === JSON.stringify(want), name, JSON.stringify(got)); };

is('mailto:ana@example.com', { to: 'ana@example.com', cc: '', bcc: '', subject: '', text: '' }, 'just an address');
is('mailto:list+unsub@example.com?subject=a+b%20c', { to: 'list+unsub@example.com', cc: '', bcc: '', subject: 'a+b c', text: '' }, 'a plus stays a plus');
is('MAILTO:a@x.test,b@x.test?CC=c@x.test&Subject=Gr%C3%BC%C3%9Fe&body=1%0D%0A2', { to: 'a@x.test,b@x.test', cc: 'c@x.test', bcc: '', subject: 'Grüße', text: '1\n2' }, 'several addresses, copy, umlauts, two lines');
is('mailto:?to=a@x.test', { to: 'a@x.test', cc: '', bcc: '', subject: '', text: '' }, 'address in the query');
is('mailto:100%@x.test', { to: '100%@x.test', cc: '', bcc: '', subject: '', text: '' }, 'a broken escape is taken as it is');

F.openLink('mailto:a@x.test?body=%3Cimg%20src=x%3E%0Azwei');
ok(opened.length === 1 && opened[0].to === 'a@x.test', 'openLink opens the composer');
ok(opened[0].bodyHtml === '<div>&lt;img src=x&gt;</div><div>zwei</div>', 'the text cannot bring markup along', opened[0].bodyHtml);
unsaved = true;
F.openLink('mailto:b@x.test');
await new Promise((r) => setTimeout(r, 10));
ok(saved === 1 && opened.length === 2, 'a message being written is saved to Drafts first');
ok(sandbox.__hmeljMailto('mailto:c@x.test') === true, 'the Android app can ask for it, too');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
