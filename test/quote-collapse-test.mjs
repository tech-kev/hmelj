// Where a plain-text reply stops being this message and starts being the one it
// quotes (MessageFrame.splitQuotedText — the parent-side half of the collapsed
// quote; the HTML half runs inside the frame and needs a real DOM).
//
// The bias under test is deliberate: a false positive HIDES text the sender
// actually wrote, which is much worse than leaving a quote on screen. So most
// of these assert that something is NOT collapsed.
//
//   node test/quote-collapse-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

// Same shallow DOM stub the client-scripts load test uses — buildDoc is never
// called here, only the pure splitter.
const noop = () => {};
const el = () => new Proxy({}, { get: (t, k) => (k in t ? t[k] : (t[k] = noop)), set: (t, k, v) => ((t[k] = v), true) });
const ctx = { document: { createElement: () => ({ textContent: '', innerHTML: '' }), querySelectorAll: () => [], addEventListener: noop, body: el() }, console };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../public/js/messageFrame.js', import.meta.url), 'utf8'), ctx);
const { splitQuotedText } = ctx.MessageFrame;

const body = 'Pozdravljeni, pošiljam popravljeno ponudbo za naslednji teden.\nLep pozdrav,\nAndrej';
const quote = (marker) => `${body}\n\n${marker}\n> Prejšnje sporočilo, prva vrstica\n> druga vrstica quota\n> tretja vrstica quota\n> četrta vrstica, dovolj dolga da presega prag\n> peta vrstica quota`;

console.log('markers that start a quote');
for (const [name, marker] of [
  ['Gmail English attribution', 'On Tue, Aug 25, 2026 at 10:04 AM Janez Novak <janez@example.com> wrote:'],
  ['Gmail Slovenian attribution', 'V tor., 25. avg. 2026 ob 10:04 je oseba Janez Novak <janez@example.com> napisal(a):'],
  ['Outlook original-message rule', '-----Original Message-----'],
  ['forwarded-message rule', '-------- Forwarded Message --------'],
  ['Slovenian forwarded rule', '---------- Posredovano sporočilo ----------'],
  ['Outlook underscore rule', '________________________________'],
  ['Outlook header block (From:)', 'From: Janez Novak <janez@example.com>'],
  ['Outlook header block (Od:)', 'Od: Janez Novak <janez@example.com>'],
  ['German attribution (verb before the name)', 'Am 12.01.2027 um 09:15 schrieb Erika Muster <erika@example.com>:'],
  ['German attribution (Gmail)', 'Am Di., 12. Jan. 2027 um 09:15 Uhr schrieb Erika Muster <erika@example.com>:'],
  ['German Outlook original-message rule', '-----Ursprüngliche Nachricht-----'],
  ['German forwarded-message rule', '-------- Weitergeleitete Nachricht --------'],
  ['German Outlook header block', 'Von: Erika Muster <erika@example.com>\nGesendet: Dienstag, 12. Januar 2027 09:15'],
  ['German Outlook header block, bold', '*Von:* Erika Muster <erika@example.com>\n*Gesendet:* Dienstag, 12. Januar 2027 09:15'],
]) {
  const r = splitQuotedText(quote(marker));
  ok(r && r.above.trim() === body && r.below.startsWith(marker), name, r ? JSON.stringify(r.above.slice(0, 30)) : 'not split');
}

const bare = `${body}\n\n> Prejšnje sporočilo, prva vrstica\n> druga vrstica\n> tretja vrstica\n> četrta vrstica, dolga dovolj za prag\n> peta vrstica`;
ok(splitQuotedText(bare)?.above.trim() === body, 'a bare "> " quote with no attribution line');

console.log('what must NOT be collapsed');
ok(splitQuotedText('Hvala za sporočilo, se slišiva jutri.\nLep pozdrav') === null,
  'a message with no quote at all');
ok(splitQuotedText('> Ta e-pošta je samo citat, brez lastnega besedila\n> in nič drugega tukaj\n> tretja vrstica citata\n> četrta vrstica citata\n> peta vrstica citata') === null,
  'a forward with nothing written above it (collapsing would empty the message)');
ok(splitQuotedText(`${body}\n\nOn Tue Janez wrote:\n> kratko`) === null,
  'a quote too short to be worth a button');
ok(splitQuotedText('Ok') === null && splitQuotedText('') === null && splitQuotedText(null) === null,
  'trivial and empty bodies');
ok(splitQuotedText(`Cenik:\nFrom: 10 EUR\nTo: 50 EUR\nvse ostalo po dogovoru, javi se mi kdaj ti ustreza za sestanek jutri`) === null,
  'a "From:" line in the middle of real text does not start a quote on its own', 'needs 120+ chars of quote below it');

const long = 'Hier folgt noch viel eigener Text, der auf keinen Fall hinter dem Knopf verschwinden darf, weil ihn der Absender geschrieben hat. '.repeat(2);
ok(splitQuotedText(`${body}\nAm Montag schrieb ich folgendes:\n${long}`) === null, 'a German sentence that only sounds like an attribution');
ok(splitQuotedText(`${body}\nVon: Berlin nach München\n${long}`) === null, 'a "Von:" line that is not an Outlook header block');

console.log('the split itself');
const r = splitQuotedText(quote('-----Original Message-----'));
ok(!r.below.includes(body), 'the visible half is not repeated inside the collapsed half');
ok(r.above.split('\n').length === 4, 'the blank line before the marker stays with the visible half',
  JSON.stringify(r.above.split('\n')));

console.log('mailto: links');
const { parseMailto } = ctx.MessageFrame;
const same = (url, want, name) => { const got = parseMailto(url); ok(Object.entries({ to: '', cc: '', bcc: '', subject: '', text: '', ...want }).every(([k, v]) => got[k] === v), name, JSON.stringify(got)); };
same('mailto:erika@example.com', { to: 'erika@example.com' }, 'a bare address');
same('mailto:a%2Bb@example.com?subject=Gr%C3%BC%C3%9Fe%20%26%20mehr&body=Zeile%201%0D%0AZeile%202',
  { to: 'a+b@example.com', subject: 'Grüße & mehr', text: 'Zeile 1\nZeile 2' }, 'subject and text, decoded');
same('MAILTO:?to=a@example.com&CC=b@example.com&bcc=c@example.com&subject=1+1', { to: 'a@example.com', cc: 'b@example.com', bcc: 'c@example.com', subject: '1+1' },
  'recipients in the query, a plus stays a plus');
same('mailto:a@example.com?subject=100%&body=x=y', { to: 'a@example.com', subject: '100%', text: 'x=y' }, 'broken escapes and "=" in the text');
same('mailto:a@example.com?subject=x%0D%0ABcc:%20evil@example.com', { to: 'a@example.com', subject: 'x Bcc: evil@example.com' }, 'no line break in the subject');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
