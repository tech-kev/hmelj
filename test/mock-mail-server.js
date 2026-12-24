// Dev helper: runs a local IMAP server (port 1143) and SMTP server (port 1025)
// with sample data, so Hmelj can be tested without a real mail server.
//   node test/mock-mail-server.js              three plain test messages
//   MOCK_MAILBOX=privat node test/mock-mail-server.js
//                                              a realistic mailbox for UI work
//                                              (also: arbeit, verein)
//
// Also importable: scripts/dev-mock-ui.mjs uses startMockMail() to run three of
// these side by side, one per account, behind a throw-away Hmelj. No suite under
// test/ imports this file — they build their own minimal hoodiecrow, because a
// suite should only depend on the exact data it asserts on — so the rich
// mailboxes here are free to grow whenever UI work needs another case.
import hoodiecrow from 'hoodiecrow-imap';
import { SMTPServer } from 'smtp-server';
import { pathToFileURL } from 'node:url';
import { crc32 } from '../server/zip.js';

/* ---------------- the original three-message mailbox ---------------- */

const sample = (n, extra = '') => {
  const headers = [
    `From: Sender ${n} <sender${n}@example.com>`,
    'To: you@example.com',
    `Subject: Test message ${n}`,
    `Date: ${new Date(Date.now() - n * 3600e3).toUTCString()}`,
    `Message-ID: <test-${n}@example.com>`,
    'Content-Type: text/html; charset=utf-8',
    ...(extra ? [extra] : []),
  ];
  const body = [
    `<p>Hello! This is <b>test message ${n}</b> with an external image:</p>`,
    '<img src="https://example.com/pixel.png" alt="tracker">',
    '<p>Regards,<br>Sender</p>',
  ];
  return headers.join('\r\n') + '\r\n\r\n' + body.join('\r\n');
};

function basicStorage() {
  return {
    INBOX: {
      messages: [
        { raw: sample(1), flags: [] },
        { raw: sample(2), flags: ['\\Seen'] },
        { raw: sample(3, 'X-Priority: 1'), flags: [] },
      ],
    },
    '': {
      separator: '/',
      folders: {
        Sent: { 'special-use': '\\Sent' },
        Drafts: { 'special-use': '\\Drafts' },
        Trash: { 'special-use': '\\Trash' },
        Archive: {},
      },
    },
  };
}

/* ---------------- building blocks for realistic mail ---------------- */

/** RFC 3501 modified UTF-7, the encoding IMAP folder names travel in. Needed
 *  because hoodiecrow stores names exactly as given while imapflow decodes what
 *  LIST returns and encodes again on SELECT — a raw "Südtirol" in the storage
 *  would list fine and then be impossible to open. */
export function mutf7(name) {
  return String(name).replace(/&/g, '&-').replace(/[^\x20-\x7e]+/g, (run) => {
    const buf = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i++) buf.writeUInt16BE(run.charCodeAt(i), i * 2);
    return '&' + buf.toString('base64').replace(/=+$/, '').replace(/\//g, ',') + '-';
  });
}

/** Header value: RFC 2047 encoded-word when it is not plain ASCII. The raw
 *  message stays pure ASCII on purpose — hoodiecrow sizes its literals by
 *  string length, so a multibyte character anywhere would corrupt the FETCH. */
const hdr = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const addr = (p) => (typeof p === 'string' ? p : (p.name ? `${hdr(p.name)} <${p.address}>` : p.address));
const b64lines = (buf) => buf.toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
const textPart = (type, body) => [
  `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(body, 'utf8')),
].join('\r\n');

let boundarySeq = 0;
const boundary = () => `----=_mock_${(++boundarySeq).toString(36)}_${Date.now().toString(36)}`;
function multipart(subtype, parts) {
  const b = boundary();
  return [`Content-Type: multipart/${subtype}; boundary="${b}"`, '', ...parts.flatMap((p) => [`--${b}`, p]), `--${b}--`].join('\r\n');
}

/**
 * One RFC 822 message as hoodiecrow wants it: CRLF, ASCII only, every part
 * base64. `attachments` are {filename, contentType, data: Buffer}.
 */
export function buildMail({ from, to, cc = [], subject, date, messageId, inReplyTo, references = [], text, html, attachments = [], headers = [] }) {
  const head = [
    `From: ${addr(from)}`,
    `To: ${[].concat(to).map(addr).join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.map(addr).join(', ')}`] : []),
    `Subject: ${hdr(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${messageId}>`,
    ...(inReplyTo ? [`In-Reply-To: <${inReplyTo}>`] : []),
    ...(references.length ? [`References: ${references.map((r) => `<${r}>`).join(' ')}`] : []),
    'MIME-Version: 1.0',
    ...headers,
  ];
  let body = text != null && html != null
    ? multipart('alternative', [textPart('text/plain', text), textPart('text/html', html)])
    : textPart(html != null ? 'text/html' : 'text/plain', html ?? text ?? '');
  if (attachments.length) {
    body = multipart('mixed', [
      body,
      ...attachments.map((a) => [
        `Content-Type: ${a.contentType}; name="${a.filename}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${a.filename}"`,
        '',
        b64lines(a.data),
      ].join('\r\n')),
    ]);
  }
  // The top-level Content-Type sits in the body block's first line; hoist it
  // into the header so the message has exactly one header section.
  const [firstLine, ...rest] = body.split('\r\n');
  const bodyHead = [firstLine];
  while (rest.length && rest[0] !== '') bodyHead.push(rest.shift());
  return [...head, ...bodyHead].join('\r\n') + '\r\n' + rest.join('\r\n') + '\r\n';
}

/** A one-page PDF that real viewers open. Latin-1 text only (Helvetica's
 *  built-in encoding), which covers German umlauts. */
export function tinyPdf(lines) {
  const esc = (s) => String(s).replace(/[\\()]/g, '\\$&');
  const content = 'BT /F1 13 Tf 72 770 Td ' + lines.map((l, i) => `${i ? '0 -20 Td ' : ''}(${esc(l)}) Tj`).join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => { const at = Buffer.byteLength(out, 'latin1'); out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Stored (uncompressed) ZIP. Not server/zip.js#zipSync: that one flattens
 *  every path on purpose (it bundles untrusted attachment names), and an xlsx
 *  needs its folders. */
function storedZip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const n = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    local.push(lh, n, data);
    central.push(ch, n);
    offset += lh.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

/** A minimal but valid .xlsx with one sheet of inline strings and numbers. */
export function tinyXlsx(rows, sheetName = 'Tabelle1') {
  const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const col = (c) => String.fromCharCode(65 + c);
  const cell = (v, r, c) => (typeof v === 'number'
    ? `<c r="${col(c)}${r + 1}"><v>${v}</v></c>`
    : `<c r="${col(c)}${r + 1}" t="inlineStr"><is><t>${x(v)}</t></is></c>`);
  const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  return storedZip({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="${x(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `${XML}<worksheet xmlns="${MAIN}"><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join('')}</row>`).join('')}</sheetData></worksheet>`,
  });
}

const pdf = (filename, lines) => ({ filename, contentType: 'application/pdf', data: tinyPdf(lines) });
const xlsx = (filename, rows, sheet) => ({ filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: tinyXlsx(rows, sheet) });

/**
 * A point in time relative to `now`, in LOCAL time so the list's Today /
 * Yesterday / This week / Older groups come out as intended. A "today at 08:15"
 * that has not happened yet (the fixture started at 07:00) is pulled back to
 * shortly before now, but never across midnight into yesterday.
 */
function makeClock(now) {
  return (daysAgo, hh = 9, mm = 0) => {
    const d = new Date(now);
    d.setDate(d.getDate() - daysAgo);
    d.setHours(hh, mm, 0, 0);
    if (d > now) {
      // Squeezed into the part of today that has already passed, keeping the
      // order: 07:00 still sorts before 08:15.
      const startOfDay = new Date(now); startOfDay.setHours(0, 0, 0, 0);
      const elapsed = now.getTime() - startOfDay.getTime();
      return new Date(startOfDay.getTime() + Math.floor(elapsed * ((hh * 60 + mm) / 1440)));
    }
    return d;
  };
}

/* ---------------- the realistic mailboxes ---------------- */

/**
 * Who sends what. Every address is under a reserved example domain (RFC 2606),
 * every name is made up.
 *
 * Each entry is {folder, flags, mail}; folder paths are written with '/' and
 * may use any Unicode — seedMailbox() encodes them for IMAP.
 */
function privatMessages(at) {
  const ME = { name: 'Alex Beispiel', address: 'alex@privat.example' };
  const lena = { name: 'Lena Hoffmann', address: 'lena.hoffmann@mail.example' };
  const markus = { name: 'Markus Brandl', address: 'markus.brandl@mail.example' };
  const jonas = { name: 'Jonas Weber', address: 'jonas.weber@mail.example' };
  const mama = { name: 'Sabine Beispiel', address: 'sabine@familie.example' };
  const stadtwerke = { name: 'Stadtwerke Musterstadt', address: 'rechnung@stadtwerke.example' };
  const telekom = { name: 'FunkNetz Mobil', address: 'kundenservice@funknetz.example' };
  const hotel = { name: 'Hotel Alpenblick', address: 'reservierung@alpenblick.example' };
  const bahn = { name: 'Alpenbahn Tickets', address: 'tickets@alpenbahn.example' };
  const bergwelt = { name: 'Bergwelt Magazin', address: 'newsletter@bergwelt.example' };
  const shop = { name: 'Outdoor-Laden', address: 'news@outdoor-laden.example' };
  const paket = { name: 'Paketblitz', address: 'benachrichtigung@paketblitz.example' };
  const vers = { name: 'Sicher & Gut Versicherung', address: 'post@sicherundgut.example' };

  const thread = ['wanderung-1@mail.example', 'wanderung-2@mail.example', 'wanderung-3@mail.example'];
  const newsletter = (date, id, subject, teaser) => buildMail({
    from: bergwelt, to: ME, subject, date, messageId: id,
    headers: [
      'List-Id: Bergwelt Magazin <magazin.bergwelt.example>',
      `List-Unsubscribe: <https://bergwelt.example/abmelden?u=mock-${id.split('@')[0]}>, <mailto:abmelden@bergwelt.example?subject=unsubscribe>`,
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      'Precedence: bulk',
    ],
    text: `${teaser}\n\nIm Browser ansehen: https://bergwelt.example/ausgabe\n\nAbmelden: https://bergwelt.example/abmelden`,
    html: `<html><head><title>${subject}</title><style>body{font-family:Georgia,serif}.hero{color:#2d5a27}</style></head><body>`
      + `<div style="display:none">${teaser}&#8204;&nbsp;&#8204;&nbsp;&#8204;&nbsp;</div>`
      + `<h1 class="hero">${subject}</h1><p>${teaser}</p>`
      + '<p><img src="https://bergwelt.example/bilder/titel.jpg" alt="Titelbild" width="560"></p>'
      + '<p>Außerdem: Hüttentouren für Einsteiger, die beste Jause am Berg und unser Gewinnspiel.</p>'
      + '<p style="font-size:11px;color:#888">Sie erhalten diese E-Mail, weil Sie den Newsletter abonniert haben. <a href="https://bergwelt.example/abmelden">Abmelden</a></p>'
      + '</body></html>',
  });

  return [
    // ---- the conversation: three messages, properly threaded ----
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: lena, to: [ME, markus], subject: 'Wanderung am Samstag', date: at(2, 18, 40), messageId: thread[0],
      text: 'Hallo ihr zwei,\n\nwie wäre es am Samstag mit der Runde über den Hirschberg? Start 8 Uhr am Parkplatz, Einkehr auf der Alm.\n\nLiebe Grüße\nLena',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: markus, to: [lena, ME], subject: 'Re: Wanderung am Samstag', date: at(1, 20, 5), messageId: thread[1],
      inReplyTo: thread[0], references: [thread[0]],
      text: 'Bin dabei! Ich kann zwei Leute mitnehmen, Abfahrt 7:30 bei mir.\n\nMarkus\n\n> wie wäre es am Samstag mit der Runde über den Hirschberg?',
    }) },
    { folder: 'INBOX', flags: [], mail: buildMail({
      from: lena, to: [ME, markus], subject: 'Re: Wanderung am Samstag', date: at(0, 8, 15), messageId: thread[2],
      inReplyTo: thread[1], references: [thread[0], thread[1]],
      text: 'Super, dann fahren wir mit Markus. Alex, bringst du die Karte mit? Wetter soll sonnig werden.\n\nLena',
    }) },

    // ---- today ----
    { folder: 'INBOX', flags: [], mail: buildMail({
      from: stadtwerke, to: ME, subject: 'Ihre Rechnung für Dezember 2026', date: at(0, 7, 2), messageId: 'rechnung-2026-12@stadtwerke.example',
      text: 'Guten Tag,\n\nim Anhang finden Sie Ihre Rechnung für Strom und Wasser. Der Betrag von 84,20 € wird am 05.01. abgebucht.\n\nIhre Stadtwerke Musterstadt',
      attachments: [pdf('Rechnung_2026-12.pdf', ['Stadtwerke Musterstadt', 'Rechnung Dezember 2026', 'Strom: 61,40 EUR', 'Wasser: 22,80 EUR', 'Summe: 84,20 EUR'])],
    }) },
    { folder: 'INBOX', flags: [], mail: buildMail({
      from: paket, to: ME, subject: 'Ihr Paket kommt heute zwischen 10 und 13 Uhr', date: at(0, 6, 30), messageId: 'sendung-4711@paketblitz.example',
      html: '<p>Hallo Alex Beispiel,</p><p>Ihre Sendung <b>PB-4711-0815</b> wird heute zugestellt. Voraussichtliches Zeitfenster: <b>10:00 – 13:00 Uhr</b>.</p><p><img src="https://paketblitz.example/track.gif" width="1" height="1" alt=""></p>',
    }) },

    // ---- yesterday ----
    { folder: 'INBOX', flags: ['\\Flagged'], mail: buildMail({
      from: jonas, to: ME, subject: 'Tabelle für die Nebenkosten', date: at(1, 16, 45), messageId: 'nebenkosten@mail.example',
      text: 'Hi Alex,\n\nanbei die Tabelle mit den Nebenkosten fürs vierte Quartal. Schau mal drüber, ob die Heizkosten so passen.\n\nGruß Jonas',
      attachments: [xlsx('Nebenkosten_Q4.xlsx', [['Monat', 'Strom', 'Heizung', 'Wasser'], ['Oktober', 58.1, 72.4, 21.0], ['November', 61.9, 95.2, 22.3], ['Dezember', 61.4, 118.7, 22.8]], 'Q4')],
    }) },
    { folder: 'INBOX', flags: [], mail: newsletter(at(1, 9, 0), 'ausgabe-52@bergwelt.example', 'Winterausgabe: Die schönsten Schneeschuhtouren',
      'Zwölf Touren durch verschneite Wälder, dazu Tipps zur Ausrüstung und Lawinenkunde.') },

    // ---- this week ----
    { folder: 'INBOX', flags: ['\\Seen', '\\Flagged'], mail: buildMail({
      from: mama, to: ME, subject: 'Weihnachten bei uns?', date: at(3, 19, 30), messageId: 'weihnachten@familie.example',
      text: 'Hallo Schatz,\n\nkommt ihr am 25. zum Mittagessen? Papa macht wieder den Braten. Sag mir bis Mittwoch Bescheid.\n\nDicker Kuss\nMama',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: telekom, to: ME, subject: 'Ihre Mobilfunkrechnung ist da', date: at(4, 11, 10), messageId: 'mobil-2026-12@funknetz.example',
      text: 'Ihre Rechnung über 19,99 € steht im Kundenportal bereit. Eine Kopie finden Sie im Anhang.',
      attachments: [pdf('Mobilfunk_Dezember.pdf', ['FunkNetz Mobil', 'Rechnung Dezember', 'Grundgebuehr: 19,99 EUR'])],
    }) },

    // ---- older ----
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: vers, to: ME, subject: 'Beitragsanpassung zum 01.01.2027', date: at(12, 10, 0), messageId: 'beitrag-2027@sicherundgut.example',
      text: 'Sehr geehrte Kundin, sehr geehrter Kunde,\n\nzum Jahreswechsel ändert sich Ihr Beitrag. Die Einzelheiten entnehmen Sie bitte dem beigefügten Schreiben.',
      attachments: [pdf('Beitragsanpassung_2027.pdf', ['Sicher & Gut Versicherung', 'Beitragsanpassung', 'Neuer Monatsbeitrag: 12,40 EUR'])],
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: shop, to: ME, subject: 'Nur heute: 20 % auf Wanderschuhe', date: at(20, 8, 0), messageId: 'aktion-schuhe@outdoor-laden.example',
      headers: ['List-Unsubscribe: <https://outdoor-laden.example/abmelden>', 'Precedence: bulk'],
      html: '<table width="100%"><tr><td><h2>Winterschlussverkauf</h2><p>Nur heute 20 % auf alle Wanderschuhe – solange der Vorrat reicht.</p><img src="https://outdoor-laden.example/banner.png" alt="Banner"></td></tr></table>',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: markus, to: ME, subject: 'Fotos vom Sommerfest', date: at(75, 21, 15), messageId: 'sommerfest@mail.example',
      text: 'Servus Alex, die Fotos liegen jetzt in der geteilten Ablage. Sind ein paar richtig gute dabei!\n\nMarkus',
    }) },

    // ---- INBOX/Rechnungen/… ----
    { folder: 'INBOX/Rechnungen', flags: ['\\Seen'], mail: buildMail({
      from: stadtwerke, to: ME, subject: 'Jahresabrechnung 2025', date: at(300, 9, 0), messageId: 'jahr-2025@stadtwerke.example',
      text: 'Ihre Jahresabrechnung 2025 liegt bei.', attachments: [pdf('Jahresabrechnung_2025.pdf', ['Jahresabrechnung 2025', 'Guthaben: 42,10 EUR'])],
    }) },
    ...['Oktober', 'November'].map((m, i) => ({ folder: 'INBOX/Rechnungen/2026', flags: ['\\Seen'], mail: buildMail({
      from: stadtwerke, to: ME, subject: `Ihre Rechnung für ${m} 2026`, date: at(60 - i * 30, 7, 0), messageId: `rechnung-2026-${10 + i}@stadtwerke.example`,
      text: `Im Anhang finden Sie Ihre Rechnung für ${m}.`, attachments: [pdf(`Rechnung_2026-${10 + i}.pdf`, [`Rechnung ${m} 2026`, 'Summe: 79,90 EUR'])],
    }) })),
    { folder: 'INBOX/Rechnungen/2026', flags: [], mail: buildMail({
      from: telekom, to: ME, subject: 'Ihre Mobilfunkrechnung November', date: at(34, 11, 0), messageId: 'mobil-2026-11@funknetz.example',
      text: 'Ihre Rechnung über 19,99 € im Anhang.', attachments: [pdf('Mobilfunk_November.pdf', ['Rechnung November', '19,99 EUR'])],
    }) },
    { folder: 'INBOX/Rechnungen/2025', flags: ['\\Seen'], mail: buildMail({
      from: telekom, to: ME, subject: 'Ihre Mobilfunkrechnung Dezember 2025', date: at(370, 11, 0), messageId: 'mobil-2025-12@funknetz.example',
      text: 'Ihre Rechnung über 17,99 € im Anhang.', attachments: [pdf('Mobilfunk_Dezember_2025.pdf', ['Rechnung Dezember 2025', '17,99 EUR'])],
    }) },

    // ---- INBOX/Reisen/Südtirol/Unterkunft/Bestätigungen: five levels counting INBOX ----
    { folder: 'INBOX/Reisen', flags: ['\\Seen'], mail: buildMail({
      from: lena, to: ME, subject: 'Ideen für den Sommerurlaub', date: at(40, 20, 0), messageId: 'urlaub-ideen@mail.example',
      text: 'Was hältst du von Südtirol? Meran, Dolomiten, und abends Knödel. Ich hab schon mal ein paar Hotels rausgesucht.',
    }) },
    { folder: 'INBOX/Reisen/Südtirol', flags: [], mail: buildMail({
      from: bahn, to: ME, subject: 'Ihre Fahrkarte München – Bozen', date: at(5, 14, 20), messageId: 'ticket-bozen@alpenbahn.example',
      text: 'Gute Reise! Ihre Fahrkarte für den 14.06.2027 finden Sie im Anhang. Bitte digital oder ausgedruckt vorzeigen.',
      attachments: [pdf('Fahrkarte_Muenchen_Bozen.pdf', ['Alpenbahn Tickets', 'Muenchen Hbf - Bozen', '14.06.2027, 08:34', 'Wagen 7, Platz 45'])],
    }) },
    { folder: 'INBOX/Reisen/Südtirol/Unterkunft', flags: ['\\Seen', '\\Flagged'], mail: buildMail({
      from: hotel, to: ME, subject: 'Buchungsbestätigung Hotel Alpenblick, 14.–21.06.2027', date: at(3, 9, 50), messageId: 'buchung-8812@alpenblick.example',
      html: '<p>Liebe Frau Beispiel, lieber Herr Beispiel,</p><p>vielen Dank für Ihre Buchung. Wir freuen uns auf Ihren Besuch vom <b>14. bis 21. Juni 2027</b>.</p><p>Doppelzimmer mit Bergblick, Halbpension.</p>',
      attachments: [pdf('Buchungsbestaetigung_8812.pdf', ['Hotel Alpenblick', 'Buchung 8812', '14.06. - 21.06.2027', 'Doppelzimmer, Halbpension'])],
    }) },
    { folder: 'INBOX/Reisen/Südtirol/Unterkunft/Bestätigungen', flags: ['\\Seen'], mail: buildMail({
      from: hotel, to: ME, subject: 'Anzahlung erhalten', date: at(2, 10, 5), messageId: 'anzahlung-8812@alpenblick.example',
      text: 'Wir haben Ihre Anzahlung über 300,00 € erhalten. Bis bald in Südtirol!',
    }) },

    // ---- INBOX/Newsletter ----
    { folder: 'INBOX/Newsletter', flags: ['\\Seen'], mail: newsletter(at(8, 9, 0), 'ausgabe-51@bergwelt.example', 'Adventsausgabe: Hütten mit Winterraum', 'Wo man auch im Winter unterkommt – und was man mitbringen muss.') },
    { folder: 'INBOX/Newsletter', flags: [], mail: newsletter(at(15, 9, 0), 'ausgabe-50@bergwelt.example', 'Ausrüstung im Test: Stirnlampen', 'Sieben Stirnlampen im Härtetest bei Nacht und Nebel.') },

    // ---- top-level custom folder (Hmelj shows it under INBOX, like Gmail labels) ----
    { folder: 'Projekte/Gartenhaus', flags: ['\\Seen'], mail: buildMail({
      from: jonas, to: ME, subject: 'Material für das Gartenhaus', date: at(25, 17, 0), messageId: 'gartenhaus@mail.example',
      text: 'Ich hab die Liste fertig, Holz bestellen wir im Baumarkt. Samstag aufbauen?',
      attachments: [xlsx('Materialliste.xlsx', [['Position', 'Menge', 'Preis'], ['Kantholz 7x7', 12, 8.9], ['Dachpappe', 2, 24.5], ['Schrauben', 300, 0.05]], 'Material')],
    }) },

    // ---- Archive with year subfolders ----
    { folder: 'Archive', flags: ['\\Seen'], mail: buildMail({
      from: mama, to: ME, subject: 'Rezept Linzer Torte', date: at(400, 15, 0), messageId: 'linzer@familie.example',
      text: '250 g Mehl, 250 g Butter, 250 g gemahlene Haselnüsse, 200 g Zucker, Ribiselmarmelade …',
    }) },
    { folder: 'Archive/2026', flags: ['\\Seen'], mail: buildMail({
      from: vers, to: ME, subject: 'Ihre Police', date: at(200, 10, 0), messageId: 'police@sicherundgut.example',
      text: 'Anbei Ihre Versicherungspolice.', attachments: [pdf('Police.pdf', ['Versicherungspolice', 'Hausrat'])],
    }) },
    { folder: 'Archive/2026', flags: ['\\Seen'], mail: buildMail({
      from: markus, to: ME, subject: 'Umzugshilfe', date: at(150, 19, 0), messageId: 'umzug@mail.example',
      text: 'Danke nochmal fürs Helfen beim Umzug! Pizza geht auf mich.',
    }) },
    { folder: 'Archive/2025', flags: ['\\Seen'], mail: buildMail({
      from: lena, to: ME, subject: 'Silvester 2025', date: at(380, 12, 0), messageId: 'silvester-2025@mail.example',
      text: 'Wer bringt was mit? Ich mache Raclette.',
    }) },

    // ---- the special folders ----
    { folder: 'Sent', flags: ['\\Seen'], mail: buildMail({
      from: ME, to: mama, subject: 'Re: Weihnachten bei uns?', date: at(3, 21, 0), messageId: 're-weihnachten@privat.example',
      inReplyTo: 'weihnachten@familie.example', references: ['weihnachten@familie.example'],
      text: 'Hallo Mama, wir kommen gern! Wir bringen den Nachtisch mit.\n\nAlex',
    }) },
    { folder: 'Sent', flags: ['\\Seen'], mail: buildMail({
      from: ME, to: jonas, subject: 'Re: Material für das Gartenhaus', date: at(24, 18, 0), messageId: 're-gartenhaus@privat.example',
      inReplyTo: 'gartenhaus@mail.example', references: ['gartenhaus@mail.example'], text: 'Samstag passt, ich bringe den Akkuschrauber mit.',
    }) },
    { folder: 'Drafts', flags: ['\\Seen', '\\Draft'], mail: buildMail({
      from: ME, to: hotel, subject: 'Frage zur Anreise', date: at(1, 22, 0), messageId: 'entwurf-anreise@privat.example',
      text: 'Guten Tag,\n\nist ein Parkplatz am Hotel vorhanden? Wir kommen voraussichtlich gegen',
    }) },
    { folder: 'Trash', flags: ['\\Seen'], mail: buildMail({
      from: shop, to: ME, subject: 'Ihr Warenkorb wartet', date: at(6, 8, 0), messageId: 'warenkorb@outdoor-laden.example',
      text: 'Sie haben noch Artikel im Warenkorb.',
    }) },
    { folder: 'Junk', flags: [], mail: buildMail({
      from: { name: 'Gewinnspiel-Zentrale', address: 'gewinn@spam.example' }, to: ME, subject: 'Sie haben gewonnen!!!', date: at(2, 3, 33), messageId: 'gewinn@spam.example',
      text: 'Herzlichen Glückwunsch, klicken Sie hier, um Ihren Preis abzuholen.',
    }) },
  ];
}

function arbeitMessages(at) {
  const ME = { name: 'Alex Beispiel', address: 'alex.beispiel@firma.example' };
  const chefin = { name: 'Dr. Petra Lang', address: 'petra.lang@firma.example' };
  const kollege = { name: 'Tobias Gruber', address: 'tobias.gruber@firma.example' };
  const hr = { name: 'Personalabteilung', address: 'personal@firma.example' };
  const kunde = { name: 'Miriam Köhler', address: 'm.koehler@kunde.example' };
  const it = { name: 'IT-Service', address: 'it@firma.example' };
  return [
    { folder: 'INBOX', flags: [], mail: buildMail({
      from: chefin, to: ME, subject: 'Agenda Jahresplanung', date: at(0, 9, 5), messageId: 'agenda@firma.example',
      text: 'Hallo Alex,\n\nfür Donnerstag hätte ich gern deine drei wichtigsten Themen fürs nächste Jahr. Die Zahlen vom Q4 liegen bei.\n\nPetra',
      attachments: [xlsx('Q4_Zahlen.xlsx', [['Bereich', 'Umsatz', 'Plan'], ['Nord', 120000, 110000], ['Süd', 98000, 105000]], 'Q4')],
    }) },
    { folder: 'INBOX', flags: ['\\Flagged'], mail: buildMail({
      from: kunde, to: ME, cc: [kollege], subject: 'Angebot Wartungsvertrag', date: at(1, 14, 30), messageId: 'angebot-wartung@kunde.example',
      text: 'Sehr geehrter Herr Beispiel,\n\nvielen Dank für das Angebot. Wir hätten noch zwei Fragen zu den Reaktionszeiten. Passt Ihnen ein Telefonat am Freitag?\n\nMit freundlichen Grüßen\nMiriam Köhler',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: it, to: ME, subject: 'Wartungsfenster am Wochenende', date: at(4, 16, 0), messageId: 'wartung@firma.example',
      text: 'Am Samstag zwischen 6 und 10 Uhr sind Mail und VPN nicht erreichbar.',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: hr, to: ME, subject: 'Urlaubsantrag genehmigt', date: at(18, 11, 0), messageId: 'urlaub@firma.example',
      text: 'Ihr Urlaub vom 14.06. bis 21.06.2027 wurde genehmigt.', attachments: [pdf('Urlaubsbestaetigung.pdf', ['Urlaubsantrag', '14.06. - 21.06.2027', 'genehmigt'])],
    }) },
    { folder: 'Projekte/Kunde Köhler/Angebote', flags: ['\\Seen'], mail: buildMail({
      from: kollege, to: ME, subject: 'Entwurf Angebot v2', date: at(9, 10, 0), messageId: 'angebot-v2@firma.example',
      text: 'Hier die überarbeitete Fassung.', attachments: [pdf('Angebot_v2.pdf', ['Angebot Wartungsvertrag', 'Version 2'])],
    }) },
    { folder: 'Sent', flags: ['\\Seen'], mail: buildMail({
      from: ME, to: kunde, subject: 'Re: Angebot Wartungsvertrag', date: at(0, 8, 0), messageId: 're-angebot@firma.example',
      inReplyTo: 'angebot-wartung@kunde.example', references: ['angebot-wartung@kunde.example'], text: 'Freitag 10 Uhr passt gut.',
    }) },
    { folder: 'Archive/2026', flags: ['\\Seen'], mail: buildMail({
      from: chefin, to: ME, subject: 'Zielvereinbarung 2026', date: at(330, 9, 0), messageId: 'ziele-2026@firma.example', text: 'Wie besprochen.',
    }) },
  ];
}

function vereinMessages(at) {
  const ME = { name: 'Kasse SV Musterdorf', address: 'kasse@sportverein.example' };
  const vorstand = { name: 'Gerhard Maier', address: 'vorstand@sportverein.example' };
  const mitglied = { name: 'Julia Schmid', address: 'julia.schmid@mail.example' };
  return [
    { folder: 'INBOX', flags: [], mail: buildMail({
      from: mitglied, to: ME, subject: 'Mitgliedsbeitrag 2027', date: at(0, 10, 40), messageId: 'beitrag-schmid@mail.example',
      text: 'Hallo, ich habe den Beitrag für 2027 gerade überwiesen. Brauche ich eine Quittung fürs Finanzamt?\n\nJulia',
    }) },
    { folder: 'INBOX', flags: ['\\Seen'], mail: buildMail({
      from: vorstand, to: ME, subject: 'Kassenprüfung im Januar', date: at(6, 19, 0), messageId: 'kassenpruefung@sportverein.example',
      text: 'Termin für die Kassenprüfung: 12. Januar, 18 Uhr im Vereinsheim. Bitte die Belege mitbringen.',
      attachments: [xlsx('Kassenbuch_2026.xlsx', [['Datum', 'Text', 'Betrag'], ['02.12.2026', 'Hallenmiete', -180], ['15.12.2026', 'Beiträge', 1240]], 'Kasse')],
    }) },
    { folder: 'Belege/2026', flags: ['\\Seen'], mail: buildMail({
      from: vorstand, to: ME, subject: 'Rechnung Trikots', date: at(45, 12, 0), messageId: 'trikots@sportverein.example',
      text: 'Bitte überweisen.', attachments: [pdf('Rechnung_Trikots.pdf', ['Sport-Shop', '20 Trikots', '640,00 EUR'])],
    }) },
  ];
}

const PROFILES = { privat: privatMessages, arbeit: arbeitMessages, verein: vereinMessages };
export const MAILBOX_PROFILES = Object.keys(PROFILES);

/** The folders every profile has, with their special-use flags. Archive is
 *  \Archive so Hmelj's archive button finds it without configuration. */
const SPECIAL = { Sent: '\\Sent', Drafts: '\\Drafts', Trash: '\\Trash', Junk: '\\Junk', Archive: '\\Archive' };

/**
 * Fills a hoodiecrow server with one of the realistic mailboxes.
 *
 * Subfolders are created with createMailbox() rather than written into the
 * storage object: hoodiecrow never walks below INBOX in its storage tree, so
 * "INBOX/Rechnungen" only exists if made the way a real CREATE would make it.
 */
export function seedMailbox(server, profile = 'privat', { now = new Date() } = {}) {
  const make = PROFILES[profile];
  if (!make) throw new Error(`Unknown mock mailbox "${profile}" (have: ${MAILBOX_PROFILES.join(', ')})`);
  const entries = make(makeClock(now));
  const paths = new Set();
  for (const e of entries) {
    const parts = e.folder.split('/');
    for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
  }
  for (const p of [...paths].sort()) {
    if (p.toUpperCase() === 'INBOX') continue;
    const enc = p.split('/').map(mutf7).join('/');
    if (!server.getMailbox(enc)) server.createMailbox(enc);
    // CREATE leaves a folder unsubscribed, and Hmelj's folder settings treat an
    // unsubscribed folder as one the user chose to hide.
    server.getMailbox(enc).subscribed = true;
  }
  for (const e of entries) {
    const enc = e.folder.toUpperCase() === 'INBOX' ? 'INBOX' : e.folder.split('/').map(mutf7).join('/');
    const date = new Date(/^Date: ([^\r\n]*)/m.exec(e.mail)[1]);
    server.appendMessage(enc, [...e.flags], date, e.mail);
  }
  return { folders: paths.size, messages: entries.length };
}

function richStorage() {
  return {
    INBOX: { messages: [] },
    '': {
      separator: '/',
      folders: Object.fromEntries(Object.entries(SPECIAL).map(([name, use]) => [name, { 'special-use': use, messages: [] }])),
    },
  };
}

/* ---------------- servers ---------------- */

/**
 * One mock IMAP server, not yet listening. `mailbox` is 'basic' (the original
 * three messages) or one of MAILBOX_PROFILES.
 *
 * The rich mailboxes advertise the plugin set the e2e harness uses
 * (test/filter-e2e-harness.mjs) — UIDPLUS and MOVE so moving and deleting
 * behave like a real server, and no STARTTLS, so a client on a plain
 * connection is not pushed onto the mock's self-signed certificate.
 */
export function createMockImap({ mailbox = 'basic', users = null, now = new Date() } = {}) {
  if (mailbox === 'basic') {
    return hoodiecrow({
      plugins: ['IDLE', 'STARTTLS', 'ID', 'SASL-IR', 'ENABLE', 'NAMESPACE', 'SPECIAL-USE'],
      id: { name: 'hoodiecrow', version: '1' },
      ...(users ? { users } : {}),
      storage: basicStorage(),
    });
  }
  const server = hoodiecrow({
    plugins: ['IDLE', 'ID', 'SASL-IR', 'ENABLE', 'NAMESPACE', 'SPECIAL-USE', 'UIDPLUS', 'MOVE', 'LITERALPLUS'],
    id: { name: 'hoodiecrow', version: '1' },
    ...(users ? { users } : {}),
    storage: richStorage(),
  });
  seedMailbox(server, mailbox, { now });
  realRename(server);
  return server;
}

/** RENAME as RFC 3501 has it: the folder and everything below it, whatever its
 *  parent. hoodiecrow re-reads its whole tree for one, and loses every folder
 *  below INBOX on the way. Its command calls deleteMailbox(from, true),
 *  createMailbox(to, box) and indexFolders(), so those three do it instead. */
function realRename(server) {
  const { deleteMailbox, createMailbox } = server;
  const parentOf = (p) => server.folderCache[p.slice(0, Math.max(0, p.lastIndexOf('/')))] || server.storage[''];
  const leaf = (p) => p.slice(p.lastIndexOf('/') + 1);
  let from = null;
  server.deleteMailbox = function (path, keepContents) {
    if (!keepContents) return deleteMailbox.call(server, path);
    if (!server.folderCache[path] || path.toUpperCase() === 'INBOX') throw new Error('Mailbox does not exist');
    from = path;
  };
  server.createMailbox = function (path, box) {
    if (from === null) return createMailbox.call(server, path, box);
    const old = from;
    from = null;
    if (server.folderCache[path]) throw new Error('Mailbox already exists');
    const up = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    if (up && !server.folderCache[up]) createMailbox.call(server, up);
    delete parentOf(old).folders?.[leaf(old)];
    const target = parentOf(path);
    (target.folders ||= {})[leaf(path)] = server.folderCache[old];
    for (const p of Object.keys(server.folderCache)) {
      if (p !== old && !p.startsWith(old + '/')) continue;
      const b = server.folderCache[p];
      delete server.folderCache[p];
      b.path = path + p.slice(old.length);
      server.folderCache[b.path] = b;
    }
  };
  server.indexFolders = () => {};
}

/** An SMTP sink that accepts any login and logs what it was handed. */
export function createMockSmtp({ log = console.log, insecure = false } = {}) {
  return new SMTPServer({
    authOptional: false,
    ...(insecure ? { allowInsecureAuth: true, disabledCommands: ['STARTTLS'] } : {}),
    onAuth(auth, session, cb) { cb(null, { user: auth.username }); },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks);
        // Who it is from, twice: the envelope and the header are set
        // separately, and a catch-all sender has to be right in both.
        const from = /^From: ?(.*(?:\r\n[ \t].*)*)/mi.exec(raw.toString('latin1'))?.[1].replace(/\r\n[ \t]+/g, ' ') || '';
        log(`SMTP accepted message (${raw.length} bytes) to`, session.envelope.rcptTo.map((r) => r.address).join(', '),
          `— envelope from ${session.envelope.mailFrom?.address || ''}, From: ${from}`);
        cb();
      });
    },
  });
}

const listen = (server, port, host) => new Promise((resolve, reject) => {
  const onError = (e) => reject(e);
  server.server?.once?.('error', onError);
  const done = () => { server.server?.off?.('error', onError); resolve(); };
  if (host) server.listen(port, host, done); else server.listen(port, done);
});

/** Starts an IMAP+SMTP pair and resolves once both are listening. */
export async function startMockMail({ imapPort = 1143, smtpPort = 1025, host = undefined, mailbox = 'basic', users = null, smtpLog, insecureSmtp = false } = {}) {
  const imap = createMockImap({ mailbox, users });
  const smtp = createMockSmtp({ log: smtpLog, insecure: insecureSmtp });
  await listen(imap, imapPort, host);
  await listen(smtp, smtpPort, host);
  return {
    imap, smtp,
    close: () => Promise.all([new Promise((r) => imap.close(r)), new Promise((r) => smtp.close(r))]),
  };
}

// Run directly: the long-standing `npm run mock` behaviour, unchanged unless
// MOCK_MAILBOX asks for one of the realistic mailboxes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mailbox = process.env.MOCK_MAILBOX || 'basic';
  await startMockMail({ mailbox });
  console.log(`Mock IMAP on :1143 (user: testuser / pass: testpass) — mailbox "${mailbox}"`);
  console.log('Mock SMTP on :1025');
}
