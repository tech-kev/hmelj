// Hmelj — a message's HTML as plain text, for the text part it is sent with and
// for the composer's plain mode.
//
// The composer used to ask the browser (innerText). That answer depends on what
// is on SCREEN: with the window minimised — which is when an autosave usually
// runs — it is all the text in one line, and a table's cells were glued together
// ("ArtikelPreisApfel1,20"). This reads the nodes themselves, by the rules
// innerText follows: whitespace collapses, a block starts and ends a line, a
// paragraph keeps an empty one, and a <br> that only holds an empty line open
// is that empty line.
//
// A table row whose cells are one line each is one line, the cells separated by
// a tab (what a spreadsheet pastes back into cells). A cell with several lines
// is layout rather than data: then each cell starts its own line.
const PlainText = (() => {
  const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'TEMPLATE', 'NOSCRIPT', 'IFRAME', 'OBJECT']);
  const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION',
    'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'HTML', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
    'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL', 'CAPTION', 'SUMMARY']);
  const BR = Symbol('br');
  const tagOf = (n) => String(n.tagName || n.nodeName || '').toUpperCase();
  const styleOf = (n) => (typeof n.getAttribute === 'function' ? n.getAttribute('style') : n.attribs?.style) || '';

  /** The text below `root`, without the line breaks around it. */
  function of(root) {
    // Text, BR, or a number: how many line breaks have to be here at least.
    const out = [];
    let space = false;      // whitespace seen, not written: it may be at an end
    const atStart = () => !out.length || typeof out[out.length - 1] !== 'string' || out[out.length - 1] === '';
    const gap = (n) => {
      space = false;
      const last = out[out.length - 1];
      if (typeof last === 'number') out[out.length - 1] = Math.max(last, n); else out.push(n);
    };
    const text = (s, pre) => {
      if (pre) { if (s) { if (space && !atStart()) out.push(' '); space = false; out.push(s); } return; }
      for (const part of s.split(/([ \t\r\n\f]+)/)) {
        if (!part) continue;
        if (/^[ \t\r\n\f]/.test(part)) { space = true; continue; }
        out.push((space && !atStart() ? ' ' : '') + part);
        space = false;
      }
    };
    const row = (tr) => {
      const cells = [...tr.childNodes].filter((c) => /^T[DH]$/.test(tagOf(c)) && !hidden(c)).map((c) => of(c).trim());
      gap(1);
      if (cells.every((c) => !c.includes('\n'))) { const line = cells.join('\t').replace(/\s+$/, ''); if (line.trim()) out.push(line.replace(/^\t+/, '')); }
      else for (const c of cells.filter(Boolean)) { out.push(c); gap(1); }
      gap(1);
    };
    const hidden = (n) => /display\s*:\s*none/i.test(styleOf(n));
    const walk = (node, pre) => {
      for (const n of node.childNodes || []) {
        if (n.nodeType === 3) { text(String(n.nodeValue ?? ''), pre); continue; }
        if (n.nodeType !== 1) continue;
        const tag = tagOf(n);
        if (SKIP.has(tag) || hidden(n)) continue;
        if (tag === 'BR') { space = false; out.push(BR); continue; }
        if (tag === 'TR') { row(n); continue; }
        const ws = /white-space\s*:\s*([a-z-]+)/i.exec(styleOf(n))?.[1].toLowerCase();
        const inner = ws ? ws.startsWith('pre') : tag === 'PRE' || pre;
        if (!BLOCK.has(tag)) { walk(n, inner); continue; }
        const lines = tag === 'P' ? 2 : 1;
        gap(lines);
        walk(n, inner);
        closeLine();
        gap(lines);
      }
    };
    // The <br> at the very end of a block breaks nothing: it is there so that an
    // empty line has a height. After text it goes; on its own it is that line.
    const closeLine = () => {
      if (out[out.length - 1] !== BR) return;
      out.pop();
      if (typeof out[out.length - 1] !== 'string' || out[out.length - 1] === '') out.push('');
    };
    walk(root, false);
    closeLine();
    while (typeof out[out.length - 1] === 'number') out.pop();
    while (typeof out[0] === 'number') out.shift();
    return out.map((x) => (x === BR ? '\n' : typeof x === 'number' ? '\n'.repeat(x) : x)).join('');
  }

  /** For the converter that works on text and newlines (compose.js#htmlToText):
   *  the same line for a row, or null where the cells need lines of their own. */
  function rowLine(cells) {
    const texts = cells.map((c) => String(c).replace(/\s*\n\s*/g, '\n').trim());
    return texts.some((c) => c.includes('\n')) ? texts.filter(Boolean).join('\n') : texts.join('\t').replace(/\s+$/, '');
  }

  return { of, rowLine };
})();
if (typeof window !== 'undefined') window.PlainText = PlainText;
