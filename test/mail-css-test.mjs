// Das CSS einer Mail bricht nicht aus seinem <style>-Block aus und lädt nichts am
// Bilder-Schutz vorbei (server/index.js#sanitizeCssText).
//
// Aus `</sty/**/le>` wurde nach dem Entfernen des Kommentars ein echtes Ende des Blocks:
// Was dahinter stand, war ungeprüft Teil der Mail, samt Skript. Beim Drucken lief es mit
// der Adresse von hmelj.
//
//   node test/mail-css-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Parser } from 'htmlparser2';
import { startHmelj, api, freePort, startImap } from './filter-e2e-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const EVIL = '<img src=http://spion.example/i.png><script>boese()</script>';
const style = (css) => `<p>Hallo</p><style>${css}</style><p>Ende</p>`;
const OUT = {
  'ein Kommentar im Ende des Blocks': style(`</sty/**/le>${EVIL}`),
  'ein @import im Ende des Blocks': style(`</sty@import x;le>${EVIL}`),
  'behavior im Ende des Blocks': style(`</stybehavior:x;le>${EVIL}`),
  '-moz-binding im Ende des Blocks': style(`</sty-moz-binding:x;le>${EVIL}`),
  'ein verschachtelter Kommentar': style(`</st/*/**/yle>${EVIL}`),
  'eine maskierte Schreibweise': style(`</\\73 tyle>${EVIL}`),
  'ein Ende mit Schrägstrich': style(`</style/${EVIL}`),
  '`style=` als Wert eines anderen Attributs': "<b class='style=' style='background:url(https://spion.example/a)'>x</b><b class=' style=' style='background:url(https://spion.example/a)'>x</b>",
  '`style="` im Text': `<p>style="</p><style>i{b:"<meta http-equiv=refresh content='0;url=http://spion.example/'>${EVIL}"}</style>`,
  '`style="` im Text vor einem Attribut': `<p>x style="</p><b style='background:url(https://spion.example/a)'>x</b>`,
  '`<style>` als Wert eines anderen Attributs': `<b class="<style>" style="background:url(https://spion.example/a)">x</b><b class="</style>">x</b>`,
  'ein style-Attribut': `<p style="&lt;/sty/**/le&gt;&quot;&gt;${EVIL.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}">x</p>`,
};
const LOAD = {
  'url()': 'a{background:url(https://spion.example/a)}',
  'url() mit Klammer im Text': 'a{background:url("https://spion.example/a)b")}',
  'image-set': 'a{background:image-set("https://spion.example/a" 1x)}',
  '@import': '@import "https://spion.example/a.css";',
  '@import, durch einen Kommentar geteilt': '@im/**/port "https://spion.example/a.css";',
  '@import in @import': '@im@import x;port "https://spion.example/a.css";',
  'eine offene Zeichenkette davor': 'i{content:"\n}a{background:image-set("https://spion.example/a" 1x)}',
  'ein Anführungszeichen in url() davor': 'i{background:url(x")}a{background:image-set("https://spion.example/a" 1x)}',
  'ein maskierter Zeilenumbruch davor': 'a{background:image-set("\\\nhttps://spion.example/a" 1x)}',
  'ein maskiertes Leerzeichen davor': 'a{background:image-set("\\ https://spion.example/a" 1x)}',
  'ohne Protokoll': 'a{background:image-set("//spion.example/a" 1x)}',
  'ein maskiertes Anführungszeichen davor': 'i{d:\\"}*{background:url(https://spion.example/a)}',
  'ein geschütztes Leerzeichen in url() davor': "i{d:url(\u00a0')}*{background:url(https://spion.example/a)}b{c:'}",
  'ein style-Attribut als Text davor': `a{content:'style="'//x.y/;}b{font-family:"';}*{background:url(https://spion.example/a)}c{d:'"}`,
  'zwei Maskierungen, die zusammenwachsen': 'a{background:\\7\\35 rl(https://spion.example/a)}',
  '@import aus zwei Maskierungen': '@imp\\6\\66 rt "https://spion.example/a.css";',
  'ein maskierter Umbruch aus zwei Zeichen': 'a{background:image-set("\\\r\nhttps://spion.example/a" 1x)}',
  'url() in einem eingebetteten Bild': 'x{content:"url("data:image/;}*{background:url(https://spion.example/a)}y{content:")"}',
  'eine Adresse mit fremdem Namen davor': 'a{background:url("https://vertraut.example:x@spion.example/a")}',
};
/** Hier steht die Adresse noch da, aber für einen Browser ist sie keine: Das Zeichen vor `5rl(` ist kein u, das nach
 *  `@imp` kein o, und im dritten Fall ist alles bis zum nächsten Anführungszeichen maskiert. */
const HARMLESS = new Set(['zwei Maskierungen, die zusammenwachsen', '@import aus zwei Maskierungen', 'url() in einem eingebetteten Bild']);
/** Vor dem Entfernen des Kommentars keine Adresse, danach auch nicht: `\\75` wäre ein u. */
const SPLIT = 'a{background:\\7/**/5rl(https://spion.example/a)}';
const KEEP = '<!-- .k{color:red;background:url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)} '
  + '@media (max-width:600px){.k>td{content:"a;b"}} .s{background:url("data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\'></svg>")} -->';
const FREE = 'a{background:url(https://bilder.vertraut.example/a.png)} b{background:url(https://spion.example/b)}';

/** Die neutrale Fassung für die App kennzeichnet Adressen, statt sie zu entfernen. Bringt
 *  die Mail selbst ein Kennzeichen mit, darf daraus nichts zusammenwachsen, auch nicht,
 *  wenn die App die Kennzeichen später entfernt. */
const MARK = 'hmelj-remote:';
const MARKED = {
  'im Ende des Blocks': style(`</sty${MARK}le>${EVIL}`),
  'doppelt im Ende des Blocks': style(`</sty${MARK.slice(0, 8)}${MARK}${MARK.slice(8)}le>${EVIL}`),
  'durch einen Kommentar geteilt': style(`</styhmelj-re/**/mote:le>${EVIL}`),
  'in @import': style(`@im${MARK}port "data:text/css;base64,YXtiYWNrZ3JvdW5kOnVybChodHRwczovL3NwaW9uLmV4YW1wbGUvYSl9";`),
  'maskiert in @import': style(`@im\\68 melj-remote:port "https://spion.example/a.css";`),
  'in url(': style(`a{background:u${MARK}rl(https://spion.example/a)}`),
  'in einer Zeichenkette, durch einen Umbruch geteilt': style('a{background:image-set("hmelj-re\\\nmote:https://spion.example/a" 1x)}'),
  'vor einer Adresse ohne Protokoll, als src': `<img src="${MARK}//spion.example/x">`,
  'vor einer Adresse ohne Protokoll, als background': `<table><tr><td background="${MARK}//spion.example/x">x</td></tr></table>`,
  'mitten in der Adresse': `<img src="ht${MARK}tps://spion.example/x"><img src="https:${MARK}//spion.example/x">`,
  'im srcset': `<img src="https://spion.example/a" srcset="${MARK}//spion.example/x 2x, h${MARK}ttps://spion.example/y 3x">`,
  'vor javascript:': `<img src="${MARK}javascript:boese()"><a href="java${MARK}script:boese()">x</a><a href="${MARK}https://spion.example/">y</a>`,
  'background an einem Bild und einem Link': '<img src="cid:x" background="https://spion.example/a"><a background="//spion.example/a">x</a>',
  'in einem style-Attribut': `<p style="background:u${MARK}rl(&quot;https://spion.example/a&quot;);&lt;/sty${MARK}le&gt;">x</p>`,
};

const GAP = 'https://spion.example/a' + ' '.repeat(100e3) + 'b';
const WIDE = `<img src="${GAP}"><img src="a" srcset="${GAP}"><a href="${GAP}">x</a><p style="background:url('${GAP}')">x</p>`
  + `<table background="${GAP}"><tr><td>x</td></tr></table><style>a{background:url("${GAP}")} b{background:image-set("${GAP}" 1x)}</style>`
  + `<style>${'<img '.repeat(40e3)} src=</style><p>Ende</p>`;

const USER = 'me@test.local', PASS = 'geheim';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-css-'));
const imap = await startImap({ user: USER, pass: PASS });
const mails = [...Object.values(OUT), ...Object.values(LOAD).map(style), style(SPLIT), style(KEEP), style(FREE), ...Object.values(MARKED), WIDE];
mails.forEach((html, i) => imap.server.appendMessage('INBOX', [], new Date(), [
  'From: a@b.example', `To: ${USER}`, `Subject: Mail ${i}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <css-${i}@test.local>`,
  'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
  Buffer.from(html).toString('base64').replace(/.{76}/g, '$&\r\n'), ''].join('\r\n')));

/** Was in keiner bereinigten Mail stehen darf, und eine Adresse im Netz in einem style-Attribut. */
const FOREIGN = new Set(['script', 'meta', 'iframe', 'link', 'base', 'object', 'embed']);
const LOADS = /url\(\s*["']?\s*(?:https?:)?\/\//i;
/** Welche Elemente ein Browser darin sähe. Dessen <style> endet an jedem `</style`. */
function elements(html) {
  const seen = [];
  const p = new Parser({ onopentag: (name, attr) => seen.push({ name, ...attr }) });
  p.end(html.replace(/<\/style(?=[\s/>])[^>]*>?/gi, '</style>'));
  return seen;
}

const app = await startHmelj({ dataDir, port: await freePort() });
const call = api(app.base);
try {
  await call('POST', '/api/signup', { username: 'demo', password: 'demo-passwort' });
  const acc = await call('POST', '/api/accounts', {
    type: 'imap', label: 'Test', email: USER, senderName: 'Me',
    imap: { host: '127.0.0.1', port: imap.port, secure: false, user: USER, pass: PASS, tlsRejectUnauthorized: false },
    smtp: { sameServer: false, sameCredentials: false, host: '127.0.0.1', port: 9, secure: false, user: USER, pass: PASS },
    sentFolder: 'Sent', trashFolder: 'Trash',
  });
  await call('PUT', '/api/settings', { externalImages: 'trusted', trustedDomains: ['vertraut.example'] });
  const read = (i) => call('GET', `/api/message/INBOX/${i + 1}?account=${acc.id}`);
  let i = 0;

  console.log('\nnichts kommt aus dem Block heraus');
  for (const name of Object.keys(OUT)) {
    const { html } = await read(i++);
    const bad = elements(html).filter((e) => FOREIGN.has(e.name) || /spion/.test(e.src || '') || LOADS.test(e.style || ''));
    ok(html && !bad.length, name, html);
  }
  console.log('\nnichts lädt aus dem Netz');
  for (const name of Object.keys(LOAD)) {
    const { html, blockedRemote } = await read(i++);
    ok(html && (!/spion\.example/.test(html) || HARMLESS.has(name)), name, html);
    if (!name.startsWith('@import') && !HARMLESS.has(name)) ok(blockedRemote >= 1, '  und wird als gesperrt gezählt', String(blockedRemote));
  }
  const split = (await read(i++)).html;
  ok(/\\000007 +5rl\(/.test(split), 'ein Kommentar in einer maskierten Schreibweise setzt sie nicht zusammen', split);
  console.log('\nwas bleibt');
  const kept = (await read(i++)).html;
  ok(/color:red/.test(kept) && kept.includes('url("data:image/gif\\00003b base64,R0lGODlhAQABAAAAACw=")'), 'Farben und eingebettete Bilder', kept);
  ok(/\.k>td\{content:"a;b"\}/.test(kept), 'Regeln für schmale Bildschirme', kept);
  const said = kept.replace(/\\([0-9a-f]{6}) /g, (m, hex) => String.fromCodePoint(parseInt(hex, 16)));
  ok(said.includes(`url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'></svg>")`) && !/<\/svg/.test(kept), 'ein eingebettetes SVG, sein Ende maskiert', kept);
  const free = await read(i++);
  ok(free.html.includes('url("https://bilder.vertraut.example/a.png")') && free.blockedRemote === 1, 'Bilder vertrauter Absender, und nur die', free.html);

  ok(JSON.stringify(free.imageHosts) === '["vertraut.example"]', 'der Browser bekommt dieselben Hosts genannt', JSON.stringify(free.imageHosts));

  console.log('\nfür die App: alles gekennzeichnet, auch wenn die Mail selbst Kennzeichen mitbringt');
  const neutral = (n) => call('POST', `/api/messages/INBOX/bodies?account=${acc.id}`, { uids: [n + 1], neutral: true }).then((r) => r.messages[0]);
  const names = [...Object.keys(OUT), ...Object.keys(LOAD), 'eine Maskierung', 'was bleibt', 'vertraute Absender', ...Object.keys(MARKED)];
  for (let n = 0; n < names.length; n++) {
    const { html, blockedRemote } = await neutral(n);
    const bad = [];
    // Wie sie gespeichert wird, und wie sie aussieht, wenn die App jeden Host freigibt.
    for (const [when, h] of [['gesperrt', html], ['freigegeben', html.replace(/hmelj-remote:(?=https?:\/\/)/g, '')], ['ohne jedes Kennzeichen', html.replaceAll(MARK, '')]]) {
      const all = elements(h);
      if (all.some((e) => FOREIGN.has(e.name) || /boese/.test(e.src || '') || /^\s*javascript/i.test(e.href || ''))) bad.push(`${when}: Skript`);
      if (/@import/i.test(h)) bad.push(`${when}: @import`);
      if (when === 'gesperrt' && all.some((e) => e.name !== 'a' && Object.entries(e).some(([k, v]) => ['src', 'srcset', 'background'].includes(k) && v.split(',').some((x) => /spion/.test(x) && !x.trim().startsWith(`${MARK}https://`))))) bad.push('eine Adresse ohne Kennzeichen');
    }
    const css = html.replace(/<(?:img|a|td) [^>]*>/g, '').replace(/&quot;/g, '"');
    if (/(?:\burl\(|["'])\s*(?:https?:)?\/\//i.test(css.replace(/xmlns='[^']*'/g, ''))) bad.push('CSS lädt aus dem Netz');
    if (/hmelj-remote:(?!https:\/\/)/.test(html)) bad.push('ein fremdes Kennzeichen');
    ok(html && !bad.length, names[n], `${bad.join(', ')}: ${html}`);
    if (names[n] === 'url()') ok(html.includes('background:url("hmelj-remote:https://spion.example/a")') && blockedRemote === 1, '  gekennzeichnet und gezählt', html);
  }

  console.log('\neine Mail hält den Server nicht an');
  const started = Date.now();
  const wide = await read(names.length);
  ok(wide.html.includes('Ende') && Date.now() - started < 4000, 'hunderttausend Leerzeichen in jeder Adresse, vierzigtausend halbe Bilder', `${Date.now() - started} ms`);

  console.log('\nund der Browser sperrt noch einmal');
  const frame = fs.readFileSync(new URL('../public/js/messageFrame.js', import.meta.url), 'utf8');
  const policy = new Function('location', `return ${frame.slice(frame.indexOf('function policy('), frame.indexOf('  function buildDoc('))}`)({ origin: 'https://mail.example' });
  const rule = (hosts, name, nonce) => policy(hosts, nonce).split(/[";]\s*/).find((x) => x.startsWith(name)) || '';
  ok(rule([], 'default-src') === "default-src 'none'" && rule([], 'img-src') === 'img-src data: blob: https://mail.example', 'ohne Freigabe nur eigene Bilder', policy([]));
  ok(rule(undefined, 'img-src') === rule([], 'img-src'), 'fehlt die Angabe, gilt dasselbe');
  ok(rule(['a.example', 'x; script-src *'], 'img-src').endsWith(' https://a.example:* https://*.a.example:* http://a.example:* http://*.a.example:*'), 'sonst die genannten Hosts, und nichts, was keiner ist', policy(['a.example', 'x; script-src *']));
  ok(rule(true, 'script-src') === '' && rule(true, 'script-src', 'abc') === "script-src 'nonce-abc'", 'ein Skript nur mit dem Kennwort des Rahmens');
  ok(/<head><meta charset="utf-8">\$\{policy\(imageHosts, nonce\)\}/.test(frame), 'im Leserahmen steht die Regel vor allem anderen');

  console.log('\nbeim Drucken');
  const src = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const print = src.slice(src.indexOf('function printMessage'), src.indexOf('/* ---------- reading pane layout'));
  const sandbox = /setAttribute\('sandbox', '([^']*)'\)/.exec(print)?.[1];
  ok(sandbox && !/allow-scripts/.test(sandbox), 'läuft in dem Dokument kein Skript', String(sandbox));
  ok(/<head><meta charset="utf-8">\$\{MessageFrame\.policy\(imageHostsOf\(msg\)\)\}/.test(print), 'und dieselbe Regel gilt');
} finally {
  app.close();
  imap.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
