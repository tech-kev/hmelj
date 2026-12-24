// Foreign HTML in the app's own page (public/js/mailHtml.js).
//
// The bug: a reply quoted the original into the composer with its <style> block
// intact, and `body{color:#222;font-family:Arial}` from somebody's newsletter
// restyled the whole app — settings headings and help texts dark on dark, still
// there after the composer was closed.
//
// WHAT THIS FILE CAN AND CANNOT PROVE. Writing a stylesheet onto the elements it
// matches needs a DOM and a CSSOM, which node has not got. So the decisions are
// run for real here — which rule wins, which declaration, class and URL may stay
// — and the wiring is pinned against the source: that there is ONE way in, and
// that every place which puts somebody else's HTML into the page takes it.
//
//   node test/mail-html-test.mjs
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const src = read('../public/js/mailHtml.js');
const compose = read('../public/js/compose.js');
const settings = read('../public/js/settings.js');
const css = read('../public/css/app.css');
const M = new Function(`${src}\nreturn MailHtml;`)();

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, `got ${JSON.stringify(a)}`);

console.log('splitting a selector list');
eq(M.splitSelectors('h1, h2 ,h3'), ['h1', 'h2', 'h3'], 'at every comma');
eq(M.splitSelectors('a:not(.b, .c), td[title="x,y"]'), ['a:not(.b, .c)', 'td[title="x,y"]'], 'but not inside brackets or strings');
eq(M.splitSelectors('.a\\,b, i'), ['.a\\,b', 'i'], 'nor at an escaped one');

console.log('\nwhich rule wins');
{
  const order = ['*', 'p', 'table td', 'p::first-line', '.a', 'td.a', 'td.a.b', '#x', 'td#x.a'];
  const w = order.map(M.specificity);
  ok(M.specificity('*') === 0, '* counts nothing');
  eq(M.specificity('table td'), M.specificity('p::first-line'), 'a pseudo-element counts like an element');
  ok(w.every((v, i) => i === 0 || v > w[i - 1] || order[i] === 'p::first-line'), 'elements < classes < ids', JSON.stringify(w));
  eq(M.specificity('a:hover'), M.specificity('a.x'), 'a pseudo-class counts like a class');
  eq(M.specificity('a[href="#top.x"]'), M.specificity('a.x'), 'so does an attribute, whatever its value looks like');
  eq(M.specificity(':where(#a .b)'), 0, ':where() counts nothing');
  eq(M.specificity('p:not(.a, #b)'), M.specificity('p#b'), ':not() counts as its strongest argument');
  eq(M.specificity('p:is(:not(.a), i)'), M.specificity('p.a'), 'also nested');
  ok(M.specificity('.a'.repeat(11)) < M.specificity('#x'), 'eleven classes do not add up to an id');
}

console.log('\nwhich declarations may be in the page');
for (const [p, v] of [['color', '#222'], ['background-color', 'red'], ['position', 'relative'], ['position', 'absolute'], ['border-top-width', '1px'], ['transform', 'none']])
  ok(M.allowedDeclaration(p, v), `${p}: ${v}`);
for (const [p, v] of [['position', 'fixed'], ['position', 'sticky'], ['position', '-webkit-sticky'], ['--text', '#222'], ['animation-name', 'spin'],
  ['-webkit-animation', 'x 1s'], ['transition-duration', '1s'], ['pointer-events', 'none'], ['-webkit-user-modify', 'read-only'], ['user-select', 'none']])
  ok(!M.allowedDeclaration(p, v), `not ${p}: ${v}`);

console.log('\nclass names');
eq(M.cleanClass('compose-body'), 'compose-body', 'the composer\'s own markers stay — a reopened draft is taken apart by them');
eq(M.cleanClass('quoted-block signature-wrap signature quote-header'), 'quoted-block signature-wrap signature quote-header', 'all of them');
eq(M.cleanClass('gmail_quote MsoNormal moz-cite-prefix'), 'gmail_quote MsoNormal moz-cite-prefix', 'and the ones mail clients recognise a quote by');
eq(M.cleanClass('modal-backdrop dialog hd'), '', 'a class of app.css does not get in: modal-backdrop covers the whole window');
{
  const appClasses = new Set([...css.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
  const own = new Set(['compose-body', 'quoted-block', 'quote-header', 'signature-wrap', 'signature', 'blocked-image']);
  const through = [...appClasses].filter((c) => M.cleanClass(c) && !own.has(c));
  eq(through, [], 'no class name in app.css passes, except the composer\'s own');
}

console.log('\naddresses that run something');
for (const u of ['javascript:alert(1)', ' JaVa\tScript:x', 'vbscript:x', 'data:text/html,<script>', 'data:image/svg+xml,<svg onload=x>']) ok(M.dangerousUrl(u), JSON.stringify(u));
for (const u of ['https://a.example/x', 'mailto:a@b.example', 'cid:x@y', '/api/message/INBOX/1/cid/x', 'data:image/png;base64,AA', '#top']) ok(!M.dangerousUrl(u), `not ${u}`);

console.log('\none way in');
{
  ok(/new DOMParser\(\)/.test(src) && !/document\.createElement\('(?:div|template)'\)/.test(src),
    'parsed in an inert document — a detached <div> of this page would already load images and run onerror');
  // Every innerHTML/insertAdjacentHTML/insertHTML in the composer that is not
  // plainly the app's own markup.
  const OWN = [/iconHtml\(/, /richToolbarHtml\(\)/, /attachments\.map/, /options\.map/, /esc\(plainEl\.value\)/, /panelEl\.innerHTML = html/, /innerHTML = ''/, /= armed/,
    /insertAdjacentHTML\('beforeend', sig\)/, /insertAdjacentHTML\('(?:beforebegin|beforeend)', html\)/, /'insertHTML', false, (?:html|clean)\)/, /MailHtml\.clean\(/,
    // A typed link: linkTarget() lets only http(s), mailto and tel through, both parts are escaped.
    /'insertHTML', false, `<a href="\$\{escAttr\(url\)\}">\$\{esc\(typed\.trim\(\)\)\}<\/a>`\)/,
    // The editor's own content, put back after a look at plain text.
    /rich\.innerHTML = richBefore\.html;/];
  const sinks = compose.split('\n').map((l) => l.trim()).filter((l) => !/^(?:\*|\/\/)/.test(l) && /\.innerHTML = |insertAdjacentHTML\(|'insertHTML'/.test(l));
  ok(sinks.length >= 8, `${sinks.length} places in compose.js write HTML`);
  const unknown = sinks.filter((l) => !OWN.some((re) => re.test(l)));
  eq(unknown, [], 'and each is known: add a new one here only once it goes through MailHtml or is the app\'s own markup');
  ok(/const body = MailHtml\.clean\(/.test(compose), 'a signature is cleaned');
  ok(/const html = MailHtml\.clean\(t\.html\)/.test(compose), 'a template too');
  ok(/MailHtml\.cleanPaste\(html\)/.test(compose), 'and what is pasted');
  ok(/insertFromDrop[^\n]*MailHtml\.scrub\(editor\)/.test(compose), 'and what is dropped');
  ok(/class="sig-rich"[^\n]*\$\{MailHtml\.clean\(html\)\}/.test(settings), 'the signature and template editors in Settings are filled the same way');
  ok(/rich\.innerHTML = MailHtml\.clean\(src\.value\)/.test(settings), 'also coming back from their HTML source view');
  ok(!/\w+\.innerHTML = (?:html|\(html)/.test(compose.replace(/panelEl\.innerHTML = html/, '')), 'nothing reads text out of HTML through a live element any more');
}

console.log('\nnothing left behind, nothing drawn outside');
ok(/function close\(\) \{[\s\S]{0,500}clearEditors\(\)/.test(compose), 'closing the composer empties it');
ok(/\.compose-editor, \.sig-rich \{[^}]*contain: paint/.test(css), 'and app.css keeps everything in an editor inside its box');
ok(/unmarkPaper\(out\)/.test(compose), 'the light paper a quote is shown on in a dark theme is not sent');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
