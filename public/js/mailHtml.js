// Hmelj — HTML somebody else wrote, made safe to put into THIS document.
//
// The reading pane shows a message inside a sandboxed iframe, where a sender's
// stylesheet can only ever style the sender's own message. The composer cannot:
// a quoted original, a draft, a template and a signature all live in a
// contenteditable in the app's own page. The server deliberately leaves <style>
// in a message (server/index.js#sanitizeMessageHtml — the reading pane needs
// it), so a reply to a newsletter carrying
//     <style>body{color:#222;font-family:Arial}</style>
// restyled the whole app: dark headings on a dark ground, the wrong font, and
// all of it still there after the composer was closed. The same door is open to
// a sender who means it: a stylesheet can hide a warning or cover a button.
//
// So this is the ONE way foreign HTML gets into the page:
//
//   1. It is parsed in an inert document (DOMParser): no scripts, no loads, no
//      styles applied.
//   2. Its stylesheets are read through the CSSOM and written onto the elements
//      they match, as inline styles, in cascade order — so the quote still
//      looks like the message it quotes, here and at the recipient's end (whose
//      mail client very likely throws <style> away). What is written for `body`
//      goes onto a wrapper around the quote. @media, @import, @font-face and
//      everything else that is not a plain rule is left out.
//   3. Whatever is meant for a document rather than for a piece of text
//      (<style>, <link>, <meta>, <base>, frames, forms, SVG …) is dropped, along
//      with event handlers, ids and class names of the app's own stylesheet.
//
// The second half is in app.css: the editors have `contain: paint`, so that
// nothing inside them can be drawn outside of them, whatever its CSS says.
//
// No dependency on anything else in the app.
const MailHtml = (() => {
  // Gone together with everything inside them.
  const DROP = 'style,link,meta,base,title,script,noscript,template,iframe,frame,frameset,object,embed,applet,'
    + 'svg,math,audio,video,canvas,dialog,xmp,plaintext,noembed,noframes,textarea,select,datalist,input';
  // Gone, but what is written in them stays.
  const UNWRAP = 'form,button,label,fieldset,legend,output,details,summary,slot';

  /** Class names that may stay: the composer's own markers, which it looks for
   *  when a draft comes back (see BODY_CLASS in compose.js), and the ones by
   *  which mail clients recognise a quote or a signature. Anything else could
   *  be a class of app.css — `modal-backdrop` is a full-screen overlay. */
  const KEEP_CLASS = /^(?:compose-body|quoted-block|quote-header|signature-wrap|signature|blocked-image|gmail_[\w-]+|moz-(?:cite-prefix|signature|quote-pre|txt-\w+)|yahoo_quoted|Mso\w+|WordSection\d+|Apple-[\w-]+)$/;

  const KEEP_DATA = new Set(['data-hmelj-cid', 'data-blocked-src']);
  const DROP_ATTR = new Set(['id', 'contenteditable', 'tabindex', 'accesskey', 'autofocus', 'srcdoc', 'slot', 'is', 'nonce',
    'popover', 'popovertarget', 'popovertargetaction', 'inert', 'form', 'formaction', 'ping', 'part', 'exportparts']);

  // More than any real newsletter carries. A stylesheet past this is not worth
  // a frozen tab; the quote then simply goes without it.
  const MAX_CSS = 400000;
  const MAX_RULES = 4000;

  /* ---------- the pure half (test/mail-html-test.mjs) ---------- */

  /** `a, b:not(.c, .d)` → ['a', 'b:not(.c, .d)'] — commas inside brackets,
   *  parentheses and strings do not separate selectors. */
  function splitSelectors(text) {
    const out = [];
    let depth = 0, quote = '', cur = '';
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') { cur += c + (text[++i] ?? ''); continue; }
      if (quote) { if (c === quote) quote = ''; cur += c; continue; }
      if (c === '"' || c === "'") quote = c;
      else if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      if (c === ',' && !depth) { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    out.push(cur.trim());
    return out.filter(Boolean);
  }

  /** Specificity of ONE selector as a single number: ids, then classes /
   *  attributes / pseudo-classes, then elements. :where() counts nothing,
   *  :is()/:not()/:has() count as their strongest argument. */
  function specificity(selector) {
    let a = 0, b = 0, c = 0;
    let s = selector.replace(/\\./g, '_').replace(/\[[^\]]*\]/g, () => { b++; return ' '; });
    // Functions, the outermost each time and with everything inside it.
    for (let m; (m = /::?([\w-]+)\(/.exec(s));) {
      const from = m.index + m[0].length;
      let end = from;
      for (let depth = 1; end < s.length; end++) {
        if (s[end] === '(') depth++;
        else if (s[end] === ')' && !--depth) break;
      }
      if (/^(?:is|not|has|matches|-webkit-any|-moz-any)$/i.test(m[1])) {
        const best = Math.max(0, ...splitSelectors(s.slice(from, end)).map(specificity));
        a += Math.floor(best / 1e6); b += Math.floor(best / 1e3) % 1e3; c += best % 1e3;
      } else if (!/^where$/i.test(m[1])) b++;
      s = `${s.slice(0, m.index)} ${s.slice(end + 1)}`;
    }
    s = s.replace(/::[\w-]+/g, () => { c++; return ' '; })
      .replace(/:(?:before|after|first-line|first-letter)\b/gi, () => { c++; return ' '; })
      .replace(/:[\w-]+/g, () => { b++; return ' '; })
      .replace(/#[\w-]+/g, () => { a++; return ' '; })
      .replace(/\.[\w-]+/g, () => { b++; return ' '; });
    c += (s.match(/[A-Za-z][\w-]*/g) || []).length;
    const cap = (n) => Math.min(n, 999);
    return cap(a) * 1e6 + cap(b) * 1e3 + cap(c);
  }

  /** May this declaration be on an element inside the app's page?
   *  - position: fixed/sticky lays it over the app, or keeps it in view while
   *    the message scrolls;
   *  - an animation can be one of app.css's own @keyframes;
   *  - pointer-events/user-select/user-modify make text that cannot be edited;
   *  - a custom property would redefine the app's design tokens for whatever is
   *    inside it. */
  function allowedDeclaration(prop, value) {
    const p = String(prop).toLowerCase();
    if (p.startsWith('--')) return false;
    if (p === 'position') return !/fixed|sticky/i.test(value);
    return !/^(?:-(?:webkit|moz|ms)-)?(?:animation|transition|user-select|user-modify|pointer-events|view-transition|app-region|behavior|binding)\b/.test(p);
  }

  /** What of a `body`/`html` rule goes onto the wrapper around a quote: how its
   *  text looks, not the size and margins of a page. */
  const forWrapper = (prop) => /^(?:color|font|line-height|letter-spacing|word-|text-|white-space|direction|background)/.test(prop);

  const cleanClass = (value) => String(value || '').split(/\s+/).filter((c) => KEEP_CLASS.test(c)).join(' ');

  /** Is this href/src/background something that runs? Control characters and
   *  spaces are ignored inside a scheme by browsers, so here too. */
  function dangerousUrl(value) {
    const v = String(value ?? '').replace(/[\u0000-\u0020]+/g, '').toLowerCase();
    return /^(?:javascript|vbscript|livescript|mocha):/.test(v) || (/^data:/.test(v) && !/^data:image\/(?!svg)/.test(v));
  }

  /* ---------- the DOM half ---------- */

  /** An inert <body> holding `html`. The explicit <body> keeps the text in front
   *  of the first element (the parser would drop it as "before body"). */
  function parse(html) {
    return new DOMParser().parseFromString(`<!doctype html><body>${html ?? ''}`, 'text/html').body;
  }

  /** The plain rules of one stylesheet, in order. Constructed, not attached to
   *  any document — so nothing in it applies and nothing it names is loaded.
   *  `.cssRules` of the inert <style> would do, but it is null in there. */
  function rulesOf(css) {
    if (!css || css.length > MAX_CSS) return [];
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css.replace(/<!--|-->/g, ' '));
      return [...sheet.cssRules].filter((r) => r.selectorText && r.style);
    } catch { return []; } // an older WebView: the quote goes without its stylesheet
  }

  /** Writes every <style> under `body` onto the elements it matches. */
  function inlineStyles(body, wrap) {
    const matched = new Map(); // element -> [{prop, value, important, weight, order}]
    const wrappers = new Map(); // host -> the same, for its wrapper
    let order = 0;
    for (const styleEl of body.querySelectorAll('style')) {
      // The media attribute is @media in another place.
      if (!/^\s*(?:all|screen)?\s*(?:,.*)?$/i.test(styleEl.getAttribute('media') || '')) continue;
      // A stylesheet inside a quote (a draft written before this existed) is
      // about the quote, not about what was written around it.
      const host = styleEl.closest('.quoted-block blockquote') || body;
      for (const rule of rulesOf(styleEl.textContent)) {
        if (++order > MAX_RULES) break;
        const decls = [];
        for (const prop of rule.style) {
          const value = rule.style.getPropertyValue(prop);
          if (value && !/\bvar\(/.test(value) && allowedDeclaration(prop, value)) {
            decls.push({ prop, value, important: rule.style.getPropertyPriority(prop) === 'important' });
          }
        }
        if (!decls.length) continue;
        for (const sel of splitSelectors(rule.selectorText)) {
          let hits;
          try { hits = body.ownerDocument.querySelectorAll(sel); } catch { continue; } // valid in a stylesheet only
          const weight = specificity(sel);
          for (const el of hits) {
            const root = el === body || el === body.parentElement;
            if (!root && !(host.contains(el) && el !== host)) continue;
            const map = root ? wrappers : matched;
            const key = root ? host : el;
            if (!map.has(key)) map.set(key, []);
            const list = map.get(key);
            for (const d of decls) {
              // html before body: the inner one of the two wins.
              if (!root || forWrapper(d.prop)) list.push({ ...d, weight: root && el !== body ? -1 : weight, order });
            }
          }
        }
      }
    }
    for (const [el, list] of matched) applyCascade(el, list);
    if (!wrap) return;
    // The body's own attributes, which the parser has merged onto it.
    for (const [host, list] of new Map([[body, []], ...wrappers])) {
      const own = host === body ? body.getAttribute('style') : null;
      const bg = host === body ? body.getAttribute('bgcolor') : null;
      if (!list.length && !own && !bg) continue;
      // A whole message of ours: its own parts say how they look, and they are
      // looked for as direct children of the editor.
      if (host === body && body.querySelector(':scope > .compose-body')) continue;
      const box = body.ownerDocument.createElement('div');
      if (own) for (const p of body.style) if (forWrapper(p)) box.style.setProperty(p, body.style.getPropertyValue(p), body.style.getPropertyPriority(p));
      applyCascade(box, list);
      if (bg && !box.style.backgroundColor) box.style.backgroundColor = bg;
      if (!box.getAttribute('style')) continue;
      box.append(...host.childNodes);
      host.append(box);
    }
  }

  /** Lays `list` under and over what the element already says inline: ordinary
   *  rules, the style attribute, !important rules, its own !important. */
  function applyCascade(el, list) {
    list.sort((x, y) => x.weight - y.weight || x.order - y.order);
    const own = [...el.style].map((prop) => ({ prop, value: el.style.getPropertyValue(prop), important: el.style.getPropertyPriority(prop) === 'important' }));
    const all = [...list.filter((d) => !d.important), ...own.filter((d) => !d.important),
      ...list.filter((d) => d.important), ...own.filter((d) => d.important)];
    el.removeAttribute('style');
    // !important is settled here and not carried on: in the recipient's client
    // it would only outrank the reader's own settings.
    for (const d of all) el.style.setProperty(d.prop, d.value);
  }

  /** Drops what must not be in the page. Works on the inert body and, for what
   *  the browser inserted itself (a drop), on the live editor too. */
  function scrub(root) {
    // Hmelj's own quote collapsing (server/quoteCollapse.js) undone first. It is
    // a rendering decision made for the READING pane, with an inline
    // display:none!important and a button that only does anything inside the
    // sandboxed message frame. Carried into an outgoing message, both stop being
    // decorations: the recipient would get mail that is permanently invisible,
    // with a dead ⋯ where it should have been.
    for (const b of root.querySelectorAll('.hmelj-quote-toggle')) b.remove();
    for (const el of root.querySelectorAll('.hmelj-quoted, .hmelj-quote-shown')) {
      el.classList.remove('hmelj-quoted', 'hmelj-quote-shown');
      if (!el.getAttribute('class')) el.removeAttribute('class');
      el.style.removeProperty('display');
      if (!el.getAttribute('style')) el.removeAttribute('style');
    }
    for (const el of root.querySelectorAll(DROP)) el.remove();
    for (const el of root.querySelectorAll(UNWRAP)) el.replaceWith(...el.childNodes);
    const comments = root.ownerDocument.createTreeWalker(root, 128 /* SHOW_COMMENT */);
    for (const c of (() => { const l = []; while (comments.nextNode()) l.push(comments.currentNode); return l; })()) c.remove();
    for (const el of root.querySelectorAll('*')) {
      for (const { name, value } of [...el.attributes]) {
        const n = name.toLowerCase();
        if (n.startsWith('on') || DROP_ATTR.has(n) || (n.startsWith('data-') && !KEEP_DATA.has(n))
          || (/^(?:href|src|background|action|cite|longdesc|xlink:href|poster|lowsrc|dynsrc)$/.test(n) && dangerousUrl(value))) {
          el.removeAttribute(name);
        } else if (n === 'class') {
          const keep = cleanClass(value);
          if (keep !== value) { if (keep) el.setAttribute('class', keep); else el.removeAttribute('class'); }
        } else if (n === 'style') {
          const bad = [...el.style].filter((p) => !allowedDeclaration(p, el.style.getPropertyValue(p)));
          for (const p of bad) el.style.removeProperty(p);
          if (bad.length && !el.getAttribute('style')) el.removeAttribute('style');
        }
      }
    }
    return root;
  }

  /** `html` as it may be put into an element of this page.
   *  `wrap`: keep what the message says about its <body>, on a <div> around it.
   *  Safe to run twice; the second time finds nothing to do. */
  function clean(html, { wrap = false } = {}) {
    if (!html) return '';
    const body = parse(html);
    inlineStyles(body, wrap);
    return scrub(body).innerHTML;
  }

  /** The clipboard's HTML for insertHTML. The markers and line breaks around the
   *  copied fragment would arrive as stray spaces. */
  function cleanPaste(html) {
    return clean(html).trim();
  }

  /** `html` parsed and stripped, for reading text out of it: nothing loads, and
   *  a stylesheet does not turn up as text. */
  function inert(html) { return scrub(parse(html)); }

  /* ---------- a quote that was written for white paper ----------
   * A message says "#222" and means "on white". The reading pane recolours such
   * text for a dark theme; the composer must not, because what is in the editor
   * is what gets sent. So the quote is SHOWN on light paper instead — an
   * attribute that app.css styles and getBody() takes off again. */
  const PAPER = 'data-hmelj-paper';
  let ctx2d = null;
  function rgba(color) {
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?\s*\)$/.exec(color);
    if (m) return [+m[1], +m[2], +m[3], m[4] == null ? 1 : parseFloat(m[4]) / (m[4].endsWith('%') ? 100 : 1)];
    ctx2d = ctx2d || document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    ctx2d.clearRect(0, 0, 1, 1); ctx2d.fillStyle = color; ctx2d.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx2d.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  }
  const luminance = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (x, y) => { const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };

  /** The colour `el`'s text is really drawn on. */
  function groundOf(el) {
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3] > 0.5) return c;
    }
    return [255, 255, 255, 1];
  }

  function markPaper(editor) {
    // Only where the page itself is light text on dark: anywhere else a pale
    // line in a quote is pale at the sender's end too.
    if (luminance(rgba(getComputedStyle(editor).color)) <= luminance(groundOf(editor))) { unmarkPaper(editor); return; }
    for (const quote of editor.querySelectorAll('.quoted-block > blockquote')) {
      quote.removeAttribute(PAPER);
      const walk = document.createTreeWalker(quote, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      for (let i = 0; i < 2000 && walk.nextNode(); i++) {
        const el = walk.currentNode.parentElement;
        if (!walk.currentNode.data.trim() || seen.has(el)) continue;
        seen.add(el);
        if (contrast(rgba(getComputedStyle(el).color), groundOf(el)) < 3) { quote.setAttribute(PAPER, ''); break; }
      }
    }
  }
  function unmarkPaper(root) { for (const el of root.querySelectorAll(`[${PAPER}]`)) el.removeAttribute(PAPER); }

  return { clean, cleanPaste, inert, scrub, markPaper, unmarkPaper,
    splitSelectors, specificity, allowedDeclaration, cleanClass, dangerousUrl };
})();
