// Hmelj — sandboxed rendering for message bodies.
// Email HTML/CSS is isolated in a sandboxed iframe so a message's own <style>
// block can never leak out and restyle the rest of the app.
const MessageFrame = (() => {
  /** How far the text size of a message body goes, as a factor. The frame's own
   *  pinch and the buttons in messageZoom.js share it. */
  const TEXT_ZOOM = { min: 0.7, max: 2.5 };
  function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
  // <style> is a "raw text" element — entity-encoding alone won't stop a value
  // containing a literal "</style" from closing the tag early, so strip angle
  // brackets from anything we splice into CSS (values here come from a fixed
  // font-family <select>, but this is cheap defense-in-depth regardless).
  function cssSafe(s) { return String(s ?? '').replace(/[<>]/g, ''); }
  // An attribute value needs one escape esc() doesn't do: textContent/innerHTML
  // leaves a literal " alone (harmless in text, but it closes an href early).
  function attrEsc(s) { return esc(s).replace(/"/g, '&quot;'); }

  /* A text/plain body has no markup, so a URL in it is just characters — which
     is why "kliknite na povezavo: https://…" rendered as inert text you had to
     copy by hand. Real mail is full of them (forum notifications, mailing
     lists, password resets), so bare URLs are turned into real anchors here.
     They then take exactly the same route HTML mail's links already take: the
     frame's click handler cancels the navigation and postMessage()s the href
     out to the parent, which opens it in the external browser. */
  const URL_PATTERNS = [
    'https?://[^\\s<>"\'`]+',            // explicit scheme
    'www\\.[^\\s<>"\'`]+',               // scheme-less, still unambiguously a host
    'mailto:[^\\s<>"\'`]+',
  ];
  const BARE_ADDRESS = "[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+";
  const LINK_RE = new RegExp([...URL_PATTERNS, BARE_ADDRESS].join('|'), 'g');
  // Without bare addresses. Used when linkifying HTML mail, where a footer's
  // "info@example.com" is usually already whatever its sender meant it to be,
  // and rewriting it is editing somebody else's markup for no gain.
  const URL_ONLY_RE = new RegExp(URL_PATTERNS.join('|'), 'g');

  /* Senders write "…povezavo: https://host/x." and "(see https://host/x)" —
     the sentence's own punctuation is not part of the URL. Trailing marks are
     trimmed back off the match, except a closing bracket that something inside
     the URL actually opened (Wikipedia's …/Foo_(disambiguation) being the
     classic). A trailing / or = is left alone: those really can end a URL. */
  const CLOSERS = { ')': '(', ']': '[', '}': '{' };
  function trimTrailingPunctuation(u) {
    let end = u.length;
    while (end > 0) {
      const c = u[end - 1];
      if ('.,;:!?«»“”„‘’\'"'.includes(c)) { end--; continue; }
      const open = CLOSERS[c];
      if (open) {
        const inner = u.slice(0, end);
        const opened = inner.split(open).length - 1;
        const closed = inner.split(c).length - 1;
        if (closed > opened) { end--; continue; }
      }
      break;
    }
    return u.slice(0, end);
  }

  /**
   * Escape `text` as HTML, turning bare URLs/addresses into anchors.
   *
   * `target`: false drops target/rel, for anchors that are going into an
   * OUTGOING message rather than into the reading frame — target="_blank" is
   * meaningless in mail and every client strips it anyway.
   * `addresses`: false links only URLs, leaving bare email addresses as text.
   */
  function linkifyText(text, { target = true, addresses = true } = {}) {
    const src = String(text ?? '');
    const re = addresses ? LINK_RE : URL_ONLY_RE;
    const attrs = target ? ' target="_blank" rel="noopener noreferrer"' : '';
    let out = '';
    let last = 0;
    re.lastIndex = 0;
    for (let m; (m = re.exec(src));) {
      const url = trimTrailingPunctuation(m[0]);
      // All that survived the trim was punctuation — nothing to link.
      if (!url) { re.lastIndex = m.index + m[0].length; continue; }
      let href = url;
      if (/^www\./i.test(url)) href = 'https://' + url;
      else if (!/^(?:https?|mailto):/i.test(url)) href = 'mailto:' + url;
      out += esc(src.slice(last, m.index));
      out += `<a href="${attrEsc(href)}"${attrs}>${esc(url)}</a>`;
      last = m.index + url.length;
      re.lastIndex = last;
    }
    return out + esc(src.slice(last));
  }
  // A generic keyword (serif, sans-serif, …) must NOT be quoted in CSS — a
  // quoted 'serif' is parsed as a literal (nonexistent) font family NAMED
  // "serif", not the keyword, and would silently fail to apply at all. An
  // actual font name (a custom uploaded family, possibly containing spaces)
  // needs quoting instead — this list mirrors app.js's own GENERIC_FONTS ids
  // (duplicated, not imported: this file has no dependency on app.js at all,
  // and is loaded standalone by message.html's popout too).
  const GENERIC_FONT_IDS = new Set(['system-ui', 'serif', 'sans-serif', 'monospace', 'cursive']);
  function fontFamilyCss(font) {
    // A non-generic family is emitted as a QUOTED CSS string, so the three
    // characters that can end that string early have to go: the quote itself,
    // a backslash (which would escape the closing one), and a newline (a CSS
    // string may not span lines). Everything else — including ; { } — is just
    // an odd character inside a font name and cannot reach the parser.
    //
    // cssSafe alone was not enough here: it strips < and >, which is right for
    // the colour and size values it also guards, and leaves quotes alone. The
    // value does come from a <select>, but its options include admin-uploaded
    // font families whose names Hmelj did not choose, and the settings PUT
    // takes what it is given — so this is the guard, not the dropdown.
    const f = cssSafe(font).replace(/['"\\\r\n]/g, '');
    return GENERIC_FONT_IDS.has(f) ? f : `'${f}'`;
  }

  const FONT_STYLE_CSS = { regular: ['normal', 400], bold: ['normal', 700], italic: ['italic', 400], boldItalic: ['italic', 700] };
  /** @font-face rules for every admin-uploaded custom font (see GET /api/fonts
   * in app.js / server/fonts.js) — `fonts`: [{family, styles: {regular, bold,
   * italic, boldItalic}}], each style either a URL or null/absent. Shared by
   * both consumers of this file: app.js injects this into the main
   * document's own <head> (for the App font picker), and buildDoc() below
   * inlines it into the sandboxed message iframe's own <style> (for the
   * Message font picker) — a custom family has to be registered separately
   * in each document, @font-face doesn't cross a srcdoc iframe boundary. */
  function buildFontFaceCss(fontsList) {
    return (fontsList || []).map((f) => Object.entries(f.styles || {})
      .filter(([, url]) => url)
      .map(([style, url]) => {
        const [fontStyle, weight] = FONT_STYLE_CSS[style] || ['normal', 400];
        // Offline, the saved copy of the file as a data: URL (offline.js).
        // Nothing else can work here: this same CSS is inlined into a SANDBOXED
        // srcdoc iframe whose opaque origin puts its requests beyond both the
        // service worker and this page, so the bytes have to be in the rule
        // itself — exactly like the inline images. Online this returns null and
        // the real URL is used, so an admin replacing a font file still takes
        // effect immediately.
        const src = window.Offline?.fontUrl?.(url) || url;
        return `@font-face{font-family:'${cssSafe(f.family)}';src:url('${cssSafe(src)}');font-style:${fontStyle};font-weight:${weight};font-display:swap;}`;
      }).join('')).join('');
  }

  // `dark` (boolean) is a legacy fallback for callers that don't have
  // access to the app's live theme variables (the message.html popout
  // window) — bg/fg/link/dim (actual computed colors of the *current*
  // theme, whichever of the 6 it is) take priority when given, so a message
  // reads in Sepia/Contrast/Midnight tones instead of always plain white,
  // which a light/dark binary alone can't express.
  /* Where a plain-text body stops being this message and starts being the one
     it replies to. Everything from that line down is the quote.

     Matched conservatively — a false positive hides text the sender actually
     wrote, which is far worse than leaving a quote on screen. So: a real
     quote marker only, at the start of a line. Slovenian and English
     attribution lines are both here (this app's two languages); anything else
     still falls back to the '>' convention, which every mail client on earth
     produces. */
  const QUOTE_LINE_RE = new RegExp([
    '^>',                                                   // the universal quote convention
    '^-{2,}\\s*(Original Message|Forwarded message|Izvirno sporo[čc]ilo|Posredovano sporo[čc]ilo|Urspr(?:ü|ue)ngliche Nachricht|Weitergeleitete Nachricht)',
    '^_{10,}$',                                             // Outlook's rule between reply and quote
    '^(On|Dne|V|Am|Le) .{0,160}(wrote|napisal|napisala|zapisal|zapisala|schrieb)[^:]{0,6}:\\s*$',
    // German puts the verb BEFORE the name: "Am 12.01.2027 um 09:15 schrieb
    // Erika <e@x.de>:". The clock time is what tells it from an ordinary
    // sentence that happens to start with "Am … schrieb".
    '^Am (?=.*\\d{1,2}[:.]\\d{2}).{0,160}\\bschrieb\\b.{0,160}:\\s*$',
    '^From:\\s.+$',                                          // Outlook's header block, always followed by Sent:/To:
    '^Od:\\s.+$',
  ].join('|'), 'i');

  /** Outlook's German header block. "Von:" alone is an ordinary word at the
   *  start of a line, so the line after it has to be the block's next one. */
  const isGermanHeaderBlock = (lines, i) => /^\*?Von:\*?\s.+$/i.test(lines[i])
    && /^\*?(Gesendet|Datum):/i.test(lines[i + 1] || '');

  /** Splits a plain-text body into what was written now and what is quoted.
   *  Returns null when there is no quote worth collapsing — nothing to hide,
   *  nothing above it to show, or a quote so short the toggle would be noise. */
  function splitQuotedText(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!QUOTE_LINE_RE.test(lines[i]) && !isGermanHeaderBlock(lines, i)) continue;
      const above = lines.slice(0, i).join('\n');
      const below = lines.slice(i).join('\n');
      // Something to read above it, and enough below it to be worth a click.
      if (above.trim().length < 20 || below.trim().length < 120) return null;
      return { above, below };
    }
    return null;
  }

  /** The two words on the ⋯ button, translated HERE and carried into the frame.
   *
   *  The frame is a separate document on an opaque origin, so the app's i18n
   *  observer — which walks this page's DOM — never reaches inside it. Anything
   *  the frame says has to be translated on the way in or not at all, and this
   *  tooltip was the one string in there still saying it in English. */
  const quoteLabels = () => ({
    show: (typeof I18n !== 'undefined' ? I18n.t('Show trimmed content') : 'Show trimmed content'),
    hide: (typeof I18n !== 'undefined' ? I18n.t('Hide trimmed content') : 'Hide trimmed content'),
  });

  /** The '…' button plus the collapsed block, in the markup shape the frame
   *  script's one toggle handler understands (see the quote block there). */
  function quoteToggleHtml(innerHtml) {
    return `<button type="button" class="hmelj-quote-toggle" title="${attrEsc(quoteLabels().show)}">&#8943;</button>`
      + `<div class="hmelj-quoted">${innerHtml}</div>`;
  }

  /* An HTML message whose sender left a URL as bare text. Hmelj's own composer
     did exactly this until it started linking on send, and plenty of clients
     still do — so the URL arrives as characters inside a <div> and there is
     nothing to click, even though the body is HTML.

     Only TEXT NODES are rewritten, and only outside the elements below.
     Anywhere else this would be editing the sender's markup rather than
     linking their content: a URL inside <style> is a real stylesheet
     reference, one inside an existing <a> is already a link (and would nest,
     which is invalid), and <script>/<textarea> are raw-text elements where an
     inserted tag changes what the content IS.

     URLs only, in BOTH directions — a bare email address in an HTML body is
     left exactly as written. Reading: it is the sender's markup and they
     presumably meant it. Composing: an address appears in the signature and in
     every quoted reply, so linking them would rewrite parts of an outgoing
     message that the user did not touch. The plain-text path still links
     addresses, which is what it has always done.

     `target: false` is what the composer passes — target="_blank" is
     meaningless in a sent message and every client strips it. */
  const NO_LINKIFY = new Set(['A', 'STYLE', 'SCRIPT', 'TEXTAREA', 'HEAD', 'TITLE', 'NOSCRIPT', 'IFRAME', 'OBJECT']);
  function linkifyBareUrlsInHtml(html, { target = true } = {}) {
    // Cheap reject first: most messages have no bare URL at all, and parsing
    // every one of them would put a full HTML parse on the open path.
    if (!/https?:\/\/|www\./i.test(html)) return html;
    let doc;
    // DOMParser runs no scripts and loads no subresources — this is a parse of
    // markup that is about to be handed to the frame anyway, not a render.
    try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch { return html; }
    if (!doc || !doc.body) return html;
    const targets = [];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      if (!/https?:\/\/|www\./i.test(n.data)) continue;
      let skip = false;
      for (let p = n.parentNode; p && p.nodeType === 1; p = p.parentNode) {
        if (NO_LINKIFY.has(p.tagName)) { skip = true; break; }
      }
      if (!skip) targets.push(n);
    }
    if (!targets.length) return html;
    // Collected first, replaced after: replaceWith() while the TreeWalker is
    // still walking would have it stepping through nodes that are no longer in
    // the tree.
    for (const n of targets) {
      const holder = doc.createElement('span');
      holder.innerHTML = linkifyText(n.data, { target, addresses: false });
      n.replaceWith(...holder.childNodes);
    }
    return doc.body.innerHTML;
  }

  /* A theme colour as plain rgb()/rgba(). The callers pass whatever the CSS
     variable holds, and for the Custom theme that is a color-mix() expression
     (app.js#deriveCustomTheme). CSS inside the frame resolves it fine, so the
     message background looked right, but the frame's script parses colours
     itself to measure contrast. It could not read color-mix(), so both
     recolour passes quietly did nothing: black text stayed black on the dark
     custom background, and a light banner kept its light background.
     Resolved here, in the parent page, where the browser can evaluate it: a
     probe element gives the computed colour, and a 1×1 canvas turns that
     (often color(srgb …) for a mix) into bytes. Anything it cannot resolve is
     returned unchanged, which is no worse than before. */
  let colorCtx = null;
  function resolveColor(value) {
    const v = String(value ?? '').trim();
    if (!v || /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(v) || /^rgba?\(/i.test(v)) return v;
    try {
      const probe = document.createElement('span');
      probe.style.color = v;
      if (!probe.style.color) return v; // not a colour this browser accepts
      document.documentElement.appendChild(probe);
      const computed = getComputedStyle(probe).color;
      probe.remove();
      colorCtx = colorCtx || document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      // A sentinel, because an unparseable fillStyle is silently ignored and
      // would otherwise paint the previous colour.
      colorCtx.fillStyle = '#010203';
      colorCtx.fillStyle = computed;
      if (colorCtx.fillStyle === '#010203') return computed;
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data;
      return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
    } catch {
      return v;
    }
  }

  /**
   * What a document with a message in it may load, enforced by the browser: the server has
   * taken every address out of the HTML that the image settings do not allow, and this is
   * for the day it overlooks one. Images and fonts come from this server, from the message
   * itself and from `imageHosts` (true for anywhere, otherwise a list of domains; the server's
   * answer to the same settings), and the only script is the one with the nonce.
   * It goes first in <head>: it does not apply to what stands before it.
   */
  function policy(imageHosts, nonce) {
    const own = location.origin;
    const hosts = imageHosts === true ? ['https:', 'http:']
      : (Array.isArray(imageHosts) ? imageHosts : []).filter((d) => /^[a-z0-9.-]+$/i.test(d))
        .flatMap((d) => ['https', 'http'].flatMap((s) => [`${s}://${d}:*`, `${s}://*.${d}:*`]));
    const rules = ["default-src 'none'", `img-src data: blob: ${[own, ...hosts].join(' ')}`, `font-src data: blob: ${[own, ...hosts].join(' ')}`,
      "style-src 'unsafe-inline'", ...(nonce ? [`script-src 'nonce-${nonce}'`] : []), "form-action 'none'", "base-uri 'none'"];
    return `<meta http-equiv="Content-Security-Policy" content="${rules.join('; ')}">`;
  }

  function buildDoc({ html, text, fontFamily, fontSize, dark, bg, fg, link, dim, fonts, fontOverride, expandQuote, textZoom, imageHosts }) {
    let body;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
    if (html) {
      body = linkifyBareUrlsInHtml(html);
    } else {
      // Plain text is split HERE rather than in the frame: the raw text is
      // right in front of us, line-based splitting on it is exact, and doing
      // it after linkifyText() would mean cutting HTML on line boundaries
      // through anchors it had just built.
      const parts = splitQuotedText(text);
      body = parts
        ? `<pre>${linkifyText(parts.above)}</pre>${quoteToggleHtml(`<pre>${linkifyText(parts.below)}</pre>`)}`
        : `<pre>${linkifyText(text)}</pre>`;
    }
    fg = cssSafe(resolveColor(fg)) || (dark ? '#e3e6ea' : '#1f1f1f');
    bg = cssSafe(resolveColor(bg)) || (dark ? '#1b1f24' : '#ffffff');
    link = cssSafe(resolveColor(link)) || (dark ? '#8ab4f8' : '#0b57d0');
    dim = cssSafe(resolveColor(dim)) || (dark ? '#9aa0a6' : '#888888');
    return `<!doctype html><html><head><meta charset="utf-8">${policy(imageHosts, nonce)}
<style>
${buildFontFaceCss(fonts)}
/* !important: some HTML email templates set a fixed height + overflow:auto
   on their own <body> (later in source order than this block, so it would
   otherwise win the cascade) — that turns into a second, inner scrollbar on
   top of Hmelj's own outer one for the message. Forcing height:auto here
   means the frame always reports its *true* full content height below, and
   the reading pane (see app.css) is the only thing that scrolls vertically. */
html,body{margin:0!important;padding:0!important;height:auto!important;max-height:none!important;overflow-y:hidden!important;}
/* A too-wide message (a fixed-width table from an email template, say —
   plain max-width:100% can't force an element below its own intrinsic
   minimum content width) scrolls horizontally instead of being forced to
   fit. An earlier version of this tried to auto-shrink wide content to fit
   via a JS-computed scale transform instead — abandoned after it proved
   unable to reliably measure "true content width" for some real-world
   templates (AliExpress's promotional emails in particular: deeply nested
   MJML tables, some genuinely responsive, some not, defeated every
   measurement approach tried). Native scroll has none of that fragility —
   the browser always knows exactly how wide its own content is — and
   matches how actual mobile mail clients (AquaMail, confirmed) handle the
   same messages: fit what you can, drag/scroll sideways for the rest.
   Touch-dragging to scroll is free once overflow-x is scrollable (native
   browser behavior); a plain mouse has no equivalent native gesture, so
   desktop gets Ctrl-drag-to-pan instead (see the pan block in the script
   below). */
html,body{overflow-x:auto!important;}
/* One finger scrolls, natively. Pinch and double tap are this frame's own (the
   zoom block in the script below), so the browser neither waits to see whether
   a tap becomes a double tap nor zooms the page itself. */
html,body{touch-action:pan-x pan-y!important;}
/* While magnified, the document scrolls sideways instead of <body>, whose box
   is the thing being scaled. flow-root keeps the margins inside it, as its own
   overflow does the rest of the time. */
html.hmelj-zoomed body{overflow:visible!important;display:flow-root!important;}
/* Ctrl-drag to pan (see the pan block in the script below). The cursor has to
   beat every element's own (links, images and table cells all set their own),
   hence the universal selector + !important. user-select is suppressed only
   once a drag is actually under way — applying it on Ctrl-HOLD would fight
   Ctrl+C, which is the far more common reason to be holding Ctrl over a
   message. */
html.hmelj-pan-ready,html.hmelj-pan-ready *{cursor:grab!important;}
html.hmelj-panning,html.hmelj-panning *{cursor:grabbing!important;user-select:none!important;-webkit-user-select:none!important;}
@media (hover:hover) and (pointer:fine){
html{scrollbar-color:${dim} transparent;scrollbar-width:thin;}
::-webkit-scrollbar{width:9px;height:9px;}
::-webkit-scrollbar-track{background:transparent;}
::-webkit-scrollbar-thumb{background:${dim};border-radius:8px;}
}
html{-webkit-tap-highlight-color:rgba(128,128,128,.2);}
body{font-family:${fontFamilyCss(fontFamily)},system-ui,sans-serif;font-size:${cssSafe(fontSize)}px;color:${fg};background:${bg};word-wrap:break-word;overflow-wrap:break-word;}
${fontOverride ? `/* Settings > Reading > "Also use them for formatted mail".
   Without this the two font controls are only a DEFAULT, and an HTML message
   almost never falls back to it: the font it wants is on the elements
   themselves — inline style attributes, its own <style> block, <font> tags,
   table attributes — all of which outrank the body rule above. So the picker
   appeared to do nothing on every real email.
   The SIZE is not forced here: one size for everything would flatten a
   message's headings and fine print into a single wall. It is scaled
   proportionally instead, per element, by the script at the end of this
   document. */
*,*::before,*::after{font-family:${fontFamilyCss(fontFamily)},system-ui,sans-serif!important;}` : ''}
pre{white-space:pre-wrap;font-family:inherit;max-width:80ch;}
/* pre-wrap breaks at whitespace only, so one long linkified URL (query
   strings in forum/reset mails run well past 80 chars) would push a
   plain-text body into the horizontal scroll meant for wide HTML layouts.
   Only the anchor is allowed to break mid-string — the surrounding text
   keeps the line breaks the sender chose. */
pre a{overflow-wrap:anywhere;}
/* !important: some email templates set explicit fixed width/height (as
   attributes or, worse, an inline style="") directly on <img> to dodge
   client-specific resizing quirks — an inline style attribute normally
   outranks a plain rule in this stylesheet, which let a fixed-height image
   shrink in width (via the max-width rule further down) but stay at its
   original fixed height, visibly squashing/stretching it. !important here
   forces the resize to keep the image's own aspect ratio regardless.
   :not(.blocked-image) — a blocked placeholder (server/index.js's
   sanitizeMessageHtml) has no actual image content to protect the aspect
   ratio OF; it deliberately carries over the ORIGINAL width/height/style so
   the placeholder occupies the same footprint the real image would have
   (some templates size table cells/columns by their image's own dimensions
   — forcing height:auto here would undo exactly the sizing this is meant
   to preserve, collapsing/reflowing that layout instead of leaving an
   appropriately-sized placeholder box). */
img{max-width:100%!important;}
img:not(.blocked-image){height:auto!important;}
table{max-width:100%!important;}
a{color:${link};}
img.blocked-image{border:1px dashed ${dim};padding:8px;color:${dim};box-sizing:border-box;}
/* Collapsed quote — the "previously, in this thread" half of a reply, hidden
   behind the ⋯ button until asked for (see the quote block in the script
   below, and splitQuotedText() for the plain-text half of the same feature).
   !important because a quoted block in HTML mail routinely carries its own
   inline display/visibility. */
.hmelj-quoted{display:none!important;}
.hmelj-quote-toggle{
  display:inline-block;margin:6px 0;padding:1px 10px;border:0;border-radius:10px;
  background:rgba(128,128,128,.28);color:${fg};cursor:pointer;
  font:inherit;font-size:15px;line-height:1.5;letter-spacing:1px;
}
.hmelj-quote-toggle:hover{background:rgba(128,128,128,.45);}
/* In-message search (Ctrl+F — see the find block in the script below, driven
   from messageFind.js in the parent). The CSS Custom Highlight API paints
   ranges without touching the DOM at all: no <mark> wrappers spliced into a
   stranger's HTML, so a message's own layout, links and table widths are
   bit-for-bit what they were before the search, nothing reflows (which would
   fight the height reporting below), and clearing a search is one call rather
   than an unwrap pass that has to put every split text node back. */
::highlight(hmelj-find){background:#ffe066;color:#1f1f1f;}
::highlight(hmelj-find-current){background:#ff8f1f;color:#1f1f1f;}
</style>
</head><body${expandQuote ? ' data-quote-open="1"' : ''}>${body}</body>
<script nonce="${nonce}">
(function(){
  // Force every element's own background to the theme color EXCEPT where
  // that would break its own text: some HTML emails deliberately pair a
  // background with a text color (white on a gray banner, say), and
  // stripping just the background orphans that text against whatever's now
  // showing through instead — potentially unreadable (white on white).
  // Per-element, not blanket: read what's actually rendered (computed
  // style already resolves inheritance + any <style> block, not just
  // inline attributes), and only override where the element's own text
  // would still pass a normal contrast check against the theme background.
  // Anywhere that fails, leave that one element's original background
  // alone — a small, contained exception instead of a global one.
  function parseColor(str) {
    str = (str || '').trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(str);
    if (m) {
      var hex = m[1];
      if (hex.length === 3) hex = hex.replace(/(.)/g, '$1$1');
      return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: 1 };
    }
    // Backslashes DOUBLED: this script is built inside a template literal in
    // the parent, where a single \\s or \\( collapses to a bare s or (. Written
    // single, this regex reached the frame as /rgba?(s*([d.]+)…/, matched no
    // computed colour at all, and both recolour passes silently did nothing.
    m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*(?:,\\s*([\\d.]+))?\\)/.exec(str);
    if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    // What getComputedStyle reports for a color-mix() — a message's own CSS
    // can use one too, and the theme colours normally arrive as rgb() already
    // (resolveColor in the parent), so this is the fallback for both.
    m = /^color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+)(%?))?\\)$/.exec(str);
    if (m) return { r: m[1] * 255, g: m[2] * 255, b: m[3] * 255, a: m[4] === undefined ? 1 : (m[5] ? m[4] / 100 : +m[4]) };
    return null;
  }
  function relLuminance(c) {
    var ch = [c.r, c.g, c.b].map(function (v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  function contrastRatio(c1, c2) {
    var l1 = relLuminance(c1), l2 = relLuminance(c2);
    var lighter = Math.max(l1, l2), darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  }
  // The colour a CSS gradient amounts to, as the mean of its stops; null when
  // there is no gradient, or a mostly see-through one. A background-color says
  // nothing about it, and white text on a blue gradient button (or black text
  // on a white one, in a dark theme) was recoloured until it disappeared.
  function gradientColor(image) {
    if (!/gradient\\(/.test(image || '')) return null;
    var stops = image.match(/(?:rgba?|color)\\([^()]*\\)/g) || [];
    var sum = { r: 0, g: 0, b: 0, a: 0 }, n = 0;
    for (var i = 0; i < stops.length; i++) {
      var c = parseColor(stops[i]);
      if (!c) continue;
      sum.r += c.r; sum.g += c.g; sum.b += c.b; sum.a += c.a; n++;
    }
    if (!n || sum.a / n <= 0.5) return null;
    return { r: sum.r / n, g: sum.g / n, b: sum.b / n, a: 1 };
  }
  function applyThemeBackgrounds() {
    var themeBg = parseColor(${JSON.stringify(bg)});
    if (!themeBg) return;
    // A message's own "body{background:url(…)}" also resets the colour set
    // above to transparent, and behind a transparent page a browser paints
    // white: in a dark theme, light text on white.
    var pageBg = parseColor(getComputedStyle(document.body).backgroundColor);
    if (!pageBg || pageBg.a === 0) document.body.style.setProperty('background-color', ${JSON.stringify(bg)}, 'important');
    var els = document.body.querySelectorAll('*');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var cs = getComputedStyle(el);
      var ownBg = parseColor(cs.backgroundColor);
      if (!ownBg || ownBg.a === 0) continue; // nothing of its own to override
      var textColor = parseColor(cs.color);
      if (textColor && contrastRatio(textColor, themeBg) < 4.5) continue; // would go unreadable — leave this one alone
      el.style.setProperty('background-color', 'transparent', 'important');
    }
  }
  // ── and then the TEXT ──────────────────────────────────────────────────
  //
  // The other half of the same problem, and the one that actually loses you the
  // message: a mail that writes color:#000 on its own paragraphs keeps writing
  // it after the background above has become the dark theme's, so the text is
  // black on near-black and effectively invisible. Reported exactly that way.
  //
  // The rule is contrast, not theme: this fixes white-on-white in the light
  // theme by the same test, and a message that inherits its colour (the common
  // case) already computes to the theme's own foreground and is left alone.
  //
  // What it costs: where the text really is unreadable, the sender's colour
  // choice is replaced by the theme's rather than adjusted towards it. Keeping
  // the hue would mean inventing a colour they did not choose either, and this
  // way the result is at least the colour the rest of the message is in. Inside
  // a link the theme's LINK colour is used instead, so a recoloured link still
  // reads as one.
  // Whether this element has text of its OWN, rather than only in children.
  // A wrapper has no contrast problem of its own, and recolouring one would
  // cascade onto children that were perfectly readable.
  function hasOwnText(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) return true;
    }
    return false;
  }
  function applyThemeText() {
    var themeBg = parseColor(${JSON.stringify(bg)});
    // Parsed only to be sure the theme colours are usable at all — if either
    // cannot be read there is nothing sensible to measure against or to
    // replace with, and doing nothing is the right answer.
    if (!themeBg || !parseColor(${JSON.stringify(fg)})) return;

    // What an element's text actually sits on: up the tree until something
    // paints, since a transparent background shows whatever is behind it and
    // therefore says nothing about what the text is over. Memoised on the way
    // up, because a table-based newsletter is deep and every element would
    // otherwise re-walk its whole ancestry — this keeps the pass linear.
    var bgCache = new Map();
    function effectiveBg(el) {
      var chain = [];
      var n = el;
      var found = null;
      while (n && n.nodeType === 1) {
        if (bgCache.has(n)) { found = bgCache.get(n); break; }
        var ns = getComputedStyle(n);
        var c = gradientColor(ns.backgroundImage) || parseColor(ns.backgroundColor);
        if (c && c.a > 0.5) { found = c; break; }
        chain.push(n);
        n = n.parentElement;
      }
      if (!found) found = themeBg;
      for (var j = 0; j < chain.length; j++) bgCache.set(chain[j], found);
      return found;
    }

    // <body> first: text written straight into it has no element of its own.
    var els = document.querySelectorAll('body, body *');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.firstChild || !hasOwnText(el)) continue;
      var color = parseColor(getComputedStyle(el).color);
      if (!color || color.a === 0) continue;
      var under = effectiveBg(el);
      var own = contrastRatio(color, under);
      if (own >= 4.5) continue;
      var inLink = el.closest && el.closest('a[href]');
      var pick = inLink ? ${JSON.stringify(link)} : ${JSON.stringify(fg)};
      // The theme colour is only an improvement over a background the THEME
      // painted. Text on a background the message kept for itself (the pass
      // above leaves one alone when removing it would hurt) can be worse off
      // with it: a light-orange date badge with dark-orange text, in the dark
      // theme, got the theme's light grey — light on light, gone. So: the
      // better of the two against what is really behind the text, and if even
      // that is poor, the theme's background colour, which is the opposite end.
      var best = contrastRatio(parseColor(pick) || color, under);
      if (own >= best) { pick = null; best = own; }
      if (best < 3) {
        var opposite = parseColor(${JSON.stringify(bg)});
        if (contrastRatio(opposite, under) > best) pick = ${JSON.stringify(bg)};
      }
      if (pick) el.style.setProperty('color', pick, 'important');
    }
  }
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    // A jump inside this message ("Back to top"). a.href would resolve it
    // against the app's own address and open a second Hmelj.
    var raw = (a.getAttribute('href') || '').trim();
    if (raw.charAt(0) === '#') {
      var name = raw.slice(1);
      try { name = decodeURIComponent(name); } catch (err) {}
      var spot = name && document.getElementsByName(name)[0];
      if (spot || !name || name === 'top') {
        try { parent.postMessage({ type: 'hmelj-anchor', y: spot ? spot.getBoundingClientRect().top : 0 }, '*'); } catch (err) {}
      }
      return;
    }
    try { parent.postMessage({ type: 'hmelj-link', href: a.href }, '*'); } catch (err) {}
  });
  applyThemeBackgrounds();
  // After the backgrounds, never before: what a piece of text has to be legible
  // AGAINST is whatever the pass above just left behind it.
  applyThemeText();
})();
(function(){
  // ── Zoom: pinch and double tap ──────────────────────────────────────────
  // Deliberately NOT the browser's native page zoom (the host app disables
  // that globally, see index.html/message.html's viewport meta, and the
  // touch-action rule above keeps a WebView from doing it anyway), so a pinch
  // over a message never also zooms Hmelj's own UI.
  //
  // Two different things can be meant by it, and the message decides which:
  //
  //  TEXT — a message that fits the pane. Its text gets bigger or smaller and
  //  wraps again, so nothing ever runs off the side. While the fingers are
  //  down the page is only scaled (cheap, follows the hand exactly); lifting
  //  them turns that scale into a text size. The parent keeps it for every
  //  other message on this device (messageZoom.js).
  //
  //  PICTURE — a message wider than the pane (a newsletter with a fixed
  //  layout) or a pinch on an image, where text size means nothing. That stays
  //  a real magnification, from "the whole width fits" up to MAX_SCALE.
  //
  // At rest a magnified message is an ordinary scrollable page: the frame is
  // reported as tall as it now is and the reading pane scrolls it vertically,
  // and sideways this document scrolls itself. So one finger always scrolls
  // natively, zoomed or not, and nothing in here listens to it.
  var root = document.documentElement;
  var target = document.body;
  target.style.transformOrigin = '0 0';
  var MAX_SCALE = 4;
  var TEXT_MIN = ${TEXT_ZOOM.min}, TEXT_MAX = ${TEXT_ZOOM.max};
  var scale = 1;               // magnification at rest
  var textZoom = 1, boost = 1; // the device's text size, and a double tap's passing extra
  var baseWide = false;        // wider than the pane at text size 1
  var pinch = null;

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  // ── text size ──
  // Every element's own size is multiplied, never one size for all: headings
  // stay bigger than body text. Line heights go along, because mail loves to
  // state them in px and bigger text in the old line height overlaps itself.
  // What the elements had inline is kept, so 100% is the untouched message.
  var textBase = null;
  function collectText() {
    // Android's WebView multiplies every font size by the system's own text
    // size AFTER the cascade, and reports the result as the computed size.
    // Writing that back would apply it twice, so it is measured and taken out.
    var probe = document.createElement('div');
    probe.style.cssText = 'position:absolute!important;visibility:hidden!important;font-size:100px!important';
    target.appendChild(probe);
    var sys = parseFloat(getComputedStyle(probe).fontSize) / 100 || 1;
    probe.remove();
    var els = document.querySelectorAll('body, body *');
    textBase = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i], cs = getComputedStyle(el);
      var px = parseFloat(cs.fontSize), line = parseFloat(cs.lineHeight);
      if (!isFinite(px) || !el.style) continue;
      textBase.push({
        el: el, px: px / sys, line: isFinite(line) ? line / sys : null,
        size0: el.style.getPropertyValue('font-size'), sizeP: el.style.getPropertyPriority('font-size'),
        line0: el.style.getPropertyValue('line-height'), lineP: el.style.getPropertyPriority('line-height')
      });
    }
  }
  function applyText() {
    var f = clamp(textZoom * boost, TEXT_MIN, TEXT_MAX);
    var plain = Math.abs(f - 1) < 0.005;
    if (plain && !textBase) return;
    // All sizes are read before the first one is written: a size stated in em
    // resolves against its parent, so writing while walking would compound.
    if (!textBase) collectText();
    for (var i = 0; i < textBase.length; i++) {
      var b = textBase[i], st = b.el.style;
      if (plain) {
        if (b.size0) st.setProperty('font-size', b.size0, b.sizeP); else st.removeProperty('font-size');
        if (b.line0) st.setProperty('line-height', b.line0, b.lineP); else st.removeProperty('line-height');
      } else {
        st.setProperty('font-size', (b.px * f).toFixed(2) + 'px', 'important');
        if (b.line != null) st.setProperty('line-height', (b.line * f).toFixed(2) + 'px', 'important');
      }
    }
  }

  // ── what kind of message this is ──
  function contentWidth() { return Math.max(target.scrollWidth, root.scrollWidth / (scale || 1)); }
  function measureWide() {
    // Always judged at text size 1: big text can push a narrow message a few
    // pixels over the edge, and that must not turn pinching back into panning.
    var z = textZoom, b = boost;
    if (textBase && z * b !== 1) { textZoom = 1; boost = 1; applyText(); textZoom = z; boost = b; }
    baseWide = target.clientWidth > 0 && target.scrollWidth > target.clientWidth * 1.08;
    if (textBase && z * b !== 1) applyText();
  }
  /** The magnification at which the whole width is visible (1 if it fits). */
  function fitScale() {
    var w = contentWidth(), have = root.clientWidth;
    return w > have + 1 && have > 0 ? Math.max(0.25, have / w) : 1;
  }
  function onPicture(x, y) {
    var el = document.elementFromPoint(x, y);
    return !!el && /^(IMG|SVG|CANVAS|VIDEO|PICTURE)$/i.test(el.tagName) && el.getBoundingClientRect().width > 60;
  }

  // ── magnification ──
  function sideScroll() { return root.classList.contains('hmelj-zoomed') ? root.scrollLeft : target.scrollLeft || root.scrollLeft; }
  /** Puts the message to rest at magnification s, scrolled sideways to x. */
  function rest(s, x) {
    scale = s;
    target.style.willChange = '';
    target.style.transform = s === 1 ? '' : 'scale(' + s + ')';
    root.classList.toggle('hmelj-zoomed', s !== 1);
    root.scrollLeft = 0;
    if (s === 1) target.scrollLeft = x; else root.scrollLeft = x;
    updatePanCursor();
  }
  /** The spot of text at a point, as a function saying where it is now. */
  function mark(x, y) {
    var range = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null;
    var el = document.elementFromPoint(x, y);
    var rectOf = function () {
      var r = null;
      if (range && range.startContainer.nodeType === 3) {
        var probe = document.createRange(), n = range.startContainer, at = Math.min(range.startOffset, Math.max(0, n.length - 1));
        probe.setStart(n, at); probe.setEnd(n, Math.min(n.length, at + 1));
        r = probe.getBoundingClientRect();
      }
      if ((!r || !r.height) && el) r = el.getBoundingClientRect();
      return r;
    };
    var r0 = rectOf();
    if (!r0) return function () { return y; };
    // Relative to the box's own height, so a point halfway down a line (or a
    // picture) is still halfway down it afterwards.
    var part = r0.height ? (y - r0.top) / r0.height : 0;
    return function () { var r = rectOf(); return r.top + r.height * part; };
  }
  /** Reports the new height and asks the parent to scroll so that what is now
   *  at y sits at wantedY again. One message, because the two depend on each
   *  other: a pane that just got shorter has already moved its own scroll
   *  position to the new end by the time a second message could correct it. */
  function keepAt(y, wantedY) { reportHeight(wantedY - y); }

  // ── pinch ──
  function dist(a, b) { var dx = a.clientX - b.clientX, dy = a.clientY - b.clientY; return Math.sqrt(dx * dx + dy * dy); }
  function mid(a, b) { return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }; }
  var rafScheduled = false;
  // touchmove can fire more often than the screen paints; at most one style
  // write per frame.
  function drawPinch() {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(function () {
      rafScheduled = false;
      if (!pinch) return;
      target.style.transform = 'translate(' + (pinch.m.x - pinch.cx * pinch.s) + 'px,' + (pinch.m.y - pinch.cy * pinch.s) + 'px) scale(' + pinch.s + ')';
    });
  }
  function startPinch(a, b) {
    var m = mid(a, b), left = sideScroll();
    var picture = scale !== 1 || baseWide || onPicture(m.x, m.y);
    pinch = {
      d0: Math.max(1, dist(a, b)), s0: scale, s: scale, m: m,
      // the content point under the fingers, which stays under them
      cx: (m.x + left) / scale, cy: m.y / scale,
      picture: picture, marked: mark(m.x, m.y),
      min: baseWide ? Math.min(scale, fitScale()) : TEXT_MIN / textZoom,
      max: picture ? MAX_SCALE : TEXT_MAX / textZoom
    };
    target.style.willChange = 'transform';
    // The sideways scroll is folded into the transform for the duration, so
    // the range it is clamped to cannot shift under the fingers.
    root.classList.add('hmelj-zoomed');
    root.scrollLeft = 0;
    drawPinch();
    document.addEventListener('touchmove', onPinchMove, { passive: false });
  }
  function onPinchMove(e) {
    if (!pinch || e.touches.length < 2) return;
    if (e.cancelable) e.preventDefault();
    pinch.s = clamp(pinch.s0 * dist(e.touches[0], e.touches[1]) / pinch.d0, pinch.min, pinch.max);
    pinch.m = mid(e.touches[0], e.touches[1]);
    drawPinch();
  }
  function endPinch() {
    var p = pinch;
    pinch = null;
    document.removeEventListener('touchmove', onPinchMove, { passive: false });
    if (!p) return;
    if (!baseWide && scale === 1 && (!p.picture || p.s < 1)) {
      // The line under the fingers stays under them, although everything
      // above it has just been wrapped differently.
      var next = clamp(Math.round(textZoom * boost * p.s * 20) / 20, TEXT_MIN, TEXT_MAX);
      rest(1, 0);
      setTextZoom(next);
      keepAt(p.marked(), p.m.y);
      try { parent.postMessage({ type: 'hmelj-textzoom', value: next }, '*'); } catch (e) {}
      return;
    }
    var s = Math.abs(p.s - 1) < 0.05 ? 1 : p.s;
    rest(s, p.cx * s - p.m.x);
    keepAt(p.cy * s, p.m.y);
  }

  function setTextZoom(v) {
    textZoom = clamp(+v || 1, TEXT_MIN, TEXT_MAX);
    boost = 1;
    applyText();
  }

  // ── double tap: closer, and back ──
  // Passing, unlike the pinch: it is a second look at this message, so it is
  // not remembered as the text size for all of them.
  function doubleTap(x, y) {
    if (baseWide || scale !== 1 || onPicture(x, y)) {
      var s = scale === 1 ? 2 : 1, cx = (x + sideScroll()) / scale, cy = y / scale;
      rest(s, cx * s - x);
      keepAt(cy * s, y);
      return;
    }
    var marked = mark(x, y);
    boost = boost === 1 ? 1.5 : 1;
    applyText();
    keepAt(marked(), y);
  }

  // touchstart has to be able to cancel (passive: false), or none of this is
  // reliable: once the browser has decided that two fingers are a scroll, every
  // touchmove after that arrives late and can no longer be stopped. The handler
  // does next to nothing for a single finger, whose scroll stays native.
  var tap = null, lastTap = null;
  document.addEventListener('touchstart', function (e) {
    if (e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      tap = lastTap = null;
      startPinch(e.touches[0], e.touches[1]);
    } else if (e.touches.length === 1) {
      tap = { x: e.touches[0].clientX, y: e.touches[0].clientY, sx: e.touches[0].screenX, sy: e.touches[0].screenY, at: Date.now() };
    } else tap = null;
  }, { passive: false });
  document.addEventListener('touchend', function (e) {
    if (pinch) { if (e.touches.length < 2) endPinch(); return; }
    var t = tap, c = e.changedTouches[0];
    tap = null;
    if (!t || !c || e.touches.length) return;
    // A tap: short, and it did not travel. screenX/Y, because a scroll moves
    // this frame under the finger and clientY would say it stood still.
    var still = Math.abs(c.screenX - t.sx) < 12 && Math.abs(c.screenY - t.sy) < 12 && Date.now() - t.at < 350;
    var onControl = e.target && e.target.closest && e.target.closest('a[href], button, input, select, textarea, label');
    if (!still || onControl) { lastTap = null; return; }
    if (lastTap && Date.now() - lastTap.at < 350 && Math.abs(t.sx - lastTap.x) < 40 && Math.abs(t.sy - lastTap.y) < 40) {
      lastTap = null;
      if (e.cancelable) e.preventDefault(); // no click, no word selected
      doubleTap(t.x, t.y);
    } else lastTap = { x: t.sx, y: t.sy, at: Date.now() };
  }, { passive: false });
  document.addEventListener('touchcancel', function () { tap = lastTap = null; endPinch(); }, { passive: true });

  // The parent's buttons and keys, and the size another message was pinched to.
  // 'y' is the line to hold still (the top of what is on screen), if any.
  window.addEventListener('message', function (e) {
    if (e.source !== parent || !e.data || e.data.type !== 'hmelj-set-textzoom') return;
    if (e.data.value === textZoom && boost === 1) return;
    var y = typeof e.data.y === 'number' ? e.data.y : null;
    var marked = y === null ? null : mark(root.clientWidth / 3, y);
    setTextZoom(e.data.value);
    if (marked) keepAt(marked(), y); else reportHeight();
  });

  // Turning the phone (or opening a folded card, which had no width at all
  // before) can make a narrow message wide or the other way round.
  var lastWidth = window.innerWidth;
  window.addEventListener('resize', function () {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    measureWide();
    if (scale < 1) rest(Math.max(scale, fitScale()), sideScroll());
  });
  // Called once, at the very end of this document's script: after the font
  // override below, whose sizes are the ones to start from.
  window.hmeljInitZoom = function (v) {
    measureWide();
    setTextZoom(v);
    reportHeight();
  };

  // A plain mouse drag used to pan a too-wide message sideways. It doesn't
  // any more — it selects text, like a drag anywhere else on the web. The
  // gesture can't be both: the browser starts a selection on mousedown, so
  // panning meant either living with text being selected underneath the drag
  // or killing selection inside message bodies outright, and it had to skip
  // links entirely (a drag starting on one would otherwise follow it). Ctrl
  // holding the pan below is what made the plain drag free to go back to
  // being an ordinary drag; touch is unaffected either way (it pans natively,
  // from overflow-x:auto).

  // Ctrl-drag to pan — the drag a plain one can't be. It works anywhere in
  // the message (over a link too: Ctrl pressed there means "pan", not
  // "follow"), it never starts a text selection, and the cursor turns into a
  // hand the moment Ctrl goes down, so it announces itself instead of being
  // something you have to already know about.
  //
  // Offered whenever the message is too WIDE — that's the case a mouse has no
  // other good answer for — but once a drag is under way it moves both axes:
  // sideways in here, and vertically by asking the parent to scroll (this
  // frame has no vertical scroll of its own at all; its height always equals
  // its content and the reading pane outside is what scrolls).
  //
  // Whether Ctrl is down has to come from three places, because no single one
  // of them is enough: the parent document forwards it (this frame almost
  // never has keyboard focus, so its own key events usually never fire at
  // all), the frame's own key events cover the case where it does, and every
  // mouse event carries ctrlKey, which corrects the other two whenever a
  // keyup goes missing — alt-tab, or any browser shortcut that steals focus
  // mid-press.
  var ctrlHeld = false;
  var pan = null;
  var suppressClick = false;

  /** The element that actually scrolls sideways, or null when the message
   *  already fits — panning is only offered when there is something to pan,
   *  which is also what tells the user (no hand cursor) that it won't help. */
  function panTarget() {
    var b = document.body, d = document.documentElement;
    if (b.scrollWidth > b.clientWidth) return b;
    if (d.scrollWidth > d.clientWidth) return d;
    return null;
  }
  function updatePanCursor() {
    document.documentElement.classList.toggle('hmelj-pan-ready', ctrlHeld && !pan && !!panTarget());
  }
  function setCtrl(down) {
    if (down === ctrlHeld) return;
    ctrlHeld = down;
    updatePanCursor();
  }
  window.addEventListener('message', function (e) {
    if (e.source !== parent || !e.data || e.data.type !== 'hmelj-ctrl') return;
    setCtrl(!!e.data.down);
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Control') setCtrl(true); });
  document.addEventListener('keyup', function (e) { if (e.key === 'Control') setCtrl(false); });
  window.addEventListener('blur', function () { setCtrl(false); });
  document.addEventListener('mousemove', function (e) { setCtrl(e.ctrlKey); }, true);

  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !e.ctrlKey) return;
    var el = panTarget();
    if (!el) return;
    // Stops the text selection (and the link/image drag) that would otherwise
    // start under the cursor — the entire point of holding Ctrl. The click
    // event still fires afterwards, which is why an actual drag suppresses it
    // below; a Ctrl-CLICK that never moved still opens its link, exactly as
    // it did before this existed.
    e.preventDefault();
    pan = { el: el, x: e.clientX, y: e.screenY, lastY: e.screenY, left: el.scrollLeft, moved: false };
    document.documentElement.classList.add('hmelj-panning');
    updatePanCursor();
  }, true);
  document.addEventListener('mousemove', function (e) {
    if (!pan) return;
    e.preventDefault();
    // Two different origins, because the two axes move different things.
    // Sideways scrolls THIS frame's own body, which never moves the frame
    // itself, so clientX stays an exact CSS-pixel measure of how far the
    // mouse went. Vertically the PARENT scrolls, which slides this whole
    // iframe up the page under a stationary cursor — clientY would climb by
    // exactly what we just scrolled and the pan would run away on its own.
    // screenY is measured against the screen, which nothing here moves.
    // (Its one cost: at a browser zoom other than 100% screen pixels aren't
    // CSS pixels, so vertical panning runs proportionally fast/slow there.)
    var dx = e.clientX - pan.x;
    if (Math.abs(dx) > 3 || Math.abs(e.screenY - pan.y) > 3) pan.moved = true; // a few px of hand tremor is still a click, not a drag
    pan.el.scrollLeft = pan.left - dx;
    var dy = e.screenY - pan.lastY;
    if (dy) {
      pan.lastY = e.screenY;
      // Incremental, not cumulative: the parent clamps at the ends of its own
      // scroll range, and a total measured from the press would fight that
      // clamp every frame once the message is scrolled all the way down.
      try { parent.postMessage({ type: 'hmelj-pan', dy: dy }, '*'); } catch (err) {}
    }
  }, true);
  // Ends on leaving the frame as well: mouse events stop being delivered in
  // here the moment the cursor crosses out of the iframe, so a drag left
  // running would strand the grabbing cursor until the next click.
  function endPan() {
    if (!pan) return;
    suppressClick = pan.moved;
    pan = null;
    document.documentElement.classList.remove('hmelj-panning');
    updatePanCursor();
    // The click that follows a mouseup is dispatched before a timeout queued
    // during that mouseup — so this clears the flag right after the click it
    // is meant for, and a pan that ended with no click at all (the cursor
    // left the frame) can't swallow some later, unrelated one.
    setTimeout(function () { suppressClick = false; }, 0);
  }
  document.addEventListener('mouseup', endPan, true);
  document.addEventListener('mouseleave', endPan);
  // A pan that happens to finish on a link must not also open it — the link
  // handler further up turns every click into a parent-side window.open.
  // Capture phase on document, so this sees the click before that handler
  // gets it at all.
  document.addEventListener('click', function (e) {
    if (!suppressClick) return;
    suppressClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  // macOS delivers ctrl+click as a right-click: without this, starting a pan
  // there pops the browser's own context menu open over the message.
  document.addEventListener('contextmenu', function (e) { if (pan) e.preventDefault(); });

  // Height still needs to be measured and reported to the parent — the
  // frame's own height always matches its content exactly, so the outer
  // reading pane (not this frame) is the only thing that scrolls
  // vertically (see app.css). Unlike width, this never needed the fragile
  // measurement approach that caused so much trouble above: scrollHeight
  // has no equivalent "which element, which axis" ambiguity, and nothing
  // here depends on knowing whether content overflows horizontally at all.
  function reportHeight(dy) {
    try {
      // 'dy' only from keepAt (a zoom); as an event listener this is handed an
      // event, which is no distance.
      parent.postMessage({ type: 'hmelj-resize', height: document.body.scrollHeight * scale, dy: typeof dy === 'number' ? dy : 0 }, '*');
    } catch (e) {}
  }
  reportHeight();
  if (window.ResizeObserver) new ResizeObserver(reportHeight).observe(document.body);
  window.addEventListener('load', reportHeight);
  window.addEventListener('resize', reportHeight);
  // Web fonts (this message's own @font-face/Google-Fonts <link>s, if any)
  // swap in asynchronously, after 'load' — can shift text metrics (and so
  // height) enough to matter. document.fonts isn't universally available
  // inside a sandboxed srcdoc frame in every engine, hence the guard.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(reportHeight).catch(function () {});
})();
(function(){
  // ── Collapsed quote: the toggle ───────────────────────────────────────────
  // The quote itself is found and marked on the SERVER (server/quoteCollapse.js
  // — see its header for why it isn't done here), which sends the quoted
  // elements with class 'hmelj-quoted' and an inline display:none, and a
  // '⋯' button in front of them. All that is left in here is the click.
  //
  // The same handler serves the plain-text half, where the split happens in
  // buildDoc (splitQuotedText) and emits exactly the same two things.
  function showing(el) { return !el.classList.contains('hmelj-quoted'); }

  function setQuoteShown(open) {
    var els = document.querySelectorAll('.hmelj-quoted, .hmelj-quote-shown');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (open) {
        el.classList.remove('hmelj-quoted');
        el.classList.add('hmelj-quote-shown');
        // The server hid it with an inline style (nothing in a message's own
        // stylesheet can outrank that); undoing it has to remove the same one.
        try { el.style.removeProperty('display'); } catch (err) {}
      } else {
        el.classList.remove('hmelj-quote-shown');
        el.classList.add('hmelj-quoted');
        try { el.style.setProperty('display', 'none', 'important'); } catch (err) {}
      }
    }
    var btns = document.querySelectorAll('.hmelj-quote-toggle');
    for (var j = 0; j < btns.length; j++) {
      btns[j].title = open ? ${JSON.stringify(quoteLabels().hide)} : ${JSON.stringify(quoteLabels().show)};
    }
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('.hmelj-quote-toggle');
    if (!btn) return;
    e.preventDefault();
    var first = document.querySelector('.hmelj-quoted, .hmelj-quote-shown');
    setQuoteShown(!!first && !showing(first));
  }, true);

  // Open from the start when this message is being read on its OWN — the
  // parent sets data-quote-open (see buildDoc's expandQuote, and the callers
  // in app.js). Collapsing earns its keep in a conversation, where everything
  // it hides is already on screen above as its own message; outside one there
  // is nothing above it, so a forward with a line of comment on top arrives as
  // that line and a button, and the mail that was actually being forwarded is
  // behind a control the reader has no reason to suspect. The button stays
  // either way, so a long quote can still be folded away by hand.
  if (document.body && document.body.getAttribute('data-quote-open') === '1') setQuoteShown(true);
})();
(function(){
  // ── Find in message ───────────────────────────────────────────────────────
  // The search itself HAS to run in here: the frame is sandboxed without
  // allow-same-origin (see create()), so the parent cannot read one character
  // of this document — by design, since allowing it would also hand a
  // message's own scripts a same-origin handle on the app. So the parent owns
  // the UI (messageFind.js) and this owns the text; they talk in postMessage.
  //
  // The parent also owns the SCROLLING, because this frame is always exactly
  // as tall as its content (see reportHeight above) and therefore never
  // scrolls vertically — the reading pane does. So a hit reports where it
  // landed and the parent moves the pane, which is also what lets the parent
  // guarantee the floating search bar never ends up covering the hit.
  var MAX_HITS = 2000; // a one-letter query on a newsletter shouldn't build 50k ranges
  var HL_OK = !!(window.CSS && CSS.highlights && window.Highlight && document.createRange);
  var hits = [], cur = -1, lastQuery = '';

  function clearHighlights() {
    if (!HL_OK) return;
    try { CSS.highlights.delete('hmelj-find'); CSS.highlights.delete('hmelj-find-current'); } catch (e) {}
  }

  /** Visible text of the body as one string, plus the map back to text nodes.
   *  One flat buffer rather than per-node searching, so a hit that straddles
   *  markup ("<b>fold</b>er") is still found — which is most of them in HTML
   *  mail, where senders bold or link half a word without meaning to. */
  function buildIndex() {
    var nodes = [], starts = [], text = '';
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.nodeValue) return NodeFilter.FILTER_REJECT;
        var p = n.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        var tag = p.nodeName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TITLE') return NodeFilter.FILTER_REJECT;
        // display:none text is real in mail — marketing templates hide a
        // "preheader" line at the top of nearly every newsletter. Matching it
        // would report hits nobody can see and scroll to nothing.
        if (p.offsetParent === null && p !== document.body && getComputedStyle(p).position !== 'fixed') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (var n; (n = walker.nextNode());) {
      nodes.push(n); starts.push(text.length); text += n.nodeValue;
    }
    return { nodes: nodes, starts: starts, text: text };
  }

  /** Index of the text node containing absolute offset 'pos'. */
  function nodeAt(idx, pos) {
    var lo = 0, hi = idx.starts.length - 1, best = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (idx.starts[mid] <= pos) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  }

  function rangeFor(idx, from, to) {
    var a = nodeAt(idx, from), b = nodeAt(idx, to - 1);
    var r = document.createRange();
    r.setStart(idx.nodes[a], from - idx.starts[a]);
    r.setEnd(idx.nodes[b], to - idx.starts[b]);
    return r;
  }

  function search(query) {
    hits = [];
    cur = -1;
    lastQuery = query;
    clearHighlights();
    if (!query) return;
    var idx = buildIndex();
    // toLowerCase is length-preserving for every alphabet this app is used in;
    // a full Unicode case-fold is not (ß → ss), and any length change would
    // desynchronise the offset map below from the real text nodes.
    var hay = idx.text.toLowerCase(), needle = query.toLowerCase();
    if (hay.length !== idx.text.length) return; // paranoia: bail rather than mis-highlight
    for (var at = hay.indexOf(needle); at !== -1 && hits.length < MAX_HITS; at = hay.indexOf(needle, at + needle.length)) {
      try { hits.push(rangeFor(idx, at, at + needle.length)); } catch (e) { /* torn DOM — skip this one */ }
    }
    if (HL_OK && hits.length) {
      try { CSS.highlights.set('hmelj-find', new Highlight(...hits)); } catch (e) {}
    }
  }

  /** Paints the current hit in the second (stronger) highlight colour. */
  function paintCurrent() {
    if (!HL_OK) return;
    try {
      if (cur >= 0 && hits[cur]) CSS.highlights.set('hmelj-find-current', new Highlight(hits[cur]));
      else CSS.highlights.delete('hmelj-find-current');
    } catch (e) {}
  }

  /** The horizontal half of "bring the hit into view". Vertical is the
   *  parent's job (this frame doesn't scroll); sideways is ours, because a
   *  wide template scrolls inside our own body (see the overflow-x CSS). */
  function scrollHorizontally(rect) {
    for (var el = hits[cur].startContainer.parentElement; el; el = el.parentElement) {
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      var box = el.getBoundingClientRect();
      if (rect.left < box.left) el.scrollLeft -= (box.left - rect.left) + 24;
      else if (rect.right > box.right) el.scrollLeft += (rect.right - box.right) + 24;
      break;
    }
  }

  function report(token) {
    var payload = { type: 'hmelj-find-result', token: token, count: hits.length, index: cur };
    if (cur >= 0 && hits[cur]) {
      var rect = hits[cur].getBoundingClientRect();
      scrollHorizontally(rect);
      rect = hits[cur].getBoundingClientRect(); // re-measure: the sideways scroll just moved it
      // Frame-viewport coordinates ARE frame-content coordinates here (nothing
      // scrolls this document vertically), and getBoundingClientRect already
      // has the pinch-zoom transform baked in, so the parent can use these
      // directly against the iframe element's own position.
      payload.top = rect.top;
      payload.height = rect.height;
    }
    try { parent.postMessage(payload, '*'); } catch (e) {}
  }

  window.addEventListener('message', function (e) {
    if (e.source !== parent || !e.data || typeof e.data !== 'object') return;
    var d = e.data;
    if (d.type === 'hmelj-find') {
      if (d.query !== lastQuery) search(String(d.query || ''));
      cur = hits.length ? 0 : -1;
      paintCurrent();
      report(d.token);
    } else if (d.type === 'hmelj-find-step') {
      if (hits.length) {
        cur = (cur + (d.dir < 0 ? -1 : 1) + hits.length) % hits.length;
        paintCurrent();
      }
      report(d.token);
    } else if (d.type === 'hmelj-find-clear') {
      hits = []; cur = -1; lastQuery = '';
      clearHighlights();
    }
  });

  // Ctrl+F pressed while the caret is inside the message (the user clicked in
  // to select text first) never reaches the parent's own key handler — key
  // events go to the focused document, and that's this one. Hand it out.
  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      try { parent.postMessage({ type: 'hmelj-find-open' }, '*'); } catch (err) {}
      return;
    }
    if (e.key === 'Escape') {
      try { parent.postMessage({ type: 'hmelj-find-close' }, '*'); } catch (err) {}
      return;
    }
    // Everything else the app binds a shortcut to (public/js/shortcuts.js).
    // Same problem as Ctrl+F above and the same fix: once the caret is in here
    // — which is what clicking a message to read it does — keydowns go to THIS
    // document and the parent's listener never sees them, so j/k/e/Del would
    // silently stop working exactly when someone is reading. Only the event's
    // shape is sent, never any content; the parent decides what it means.
    //
    // Skipped while the user is selecting text with a modifier held, and for a
    // caret inside anything typable (a mail can contain a form).
    if (e.altKey || e.metaKey) return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    try {
      parent.postMessage({
        type: 'hmelj-key',
        key: e.key, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
      }, '*');
    } catch (err) {}
  });

  // ── "the user is driving" ────────────────────────────────────────────────
  // A body frame is sized to its content and has nothing of its own to scroll,
  // so a wheel over it scrolls the READING PANE — while the event itself stays
  // in this document and never reaches the parent, because the frame is
  // sandboxed onto an opaque origin. The frame fills most of the pane, so that
  // is where most scrolling actually happens, and to the parent it was
  // invisible: app.js#stickCardToTop could not tell that someone had taken
  // over, and went on dragging the view back to the newest message.
  //
  // Nothing about the event is sent, only that there was one. The parent reads
  // it as "hands on", nothing more.
  //
  // Throttled: a wheel gesture is sixty events a second and the parent has to
  // work out which frame each one came from. "Hands on" is true for a while
  // once it is true at all, so a few a second is all this needs to be.
  var lastInput = 0;
  ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach(function (type) {
    document.addEventListener(type, function () {
      var now = Date.now();
      if (now - lastInput < 150) return;
      lastInput = now;
      try { parent.postMessage({ type: 'hmelj-input' }, '*'); } catch (err) {}
    }, { passive: true, capture: true });
  });
})();
${fontOverride ? `
(function(){
  // ── Proportional text scaling ─────────────────────────────────────────────
  // The other half of the font override. Family is forced in CSS above; SIZE
  // cannot be, because a message states its sizes in px on the elements
  // themselves and one \`font-size:Npx!important\` for all of them would flatten
  // a heading, its body and its fine print into one wall of identical text.
  //
  // So every element is scaled by the same factor instead: 18 against the
  // 15px baseline means x1.2, and a 24px heading becomes 28.8px while an 11px
  // footer becomes 13.2px. The message's own typography survives; it is just
  // bigger.
  //
  // Read EVERY size first, then write. Writing as we walk would corrupt the
  // pass: a child whose size is stated in em resolves against its parent, so
  // scaling the parent first and then reading the child would scale that child
  // twice.
  var factor = ${Number(fontSize) || 15} / 15;
  if (Math.abs(factor - 1) < 0.001) return;
  try {
    var els = document.querySelectorAll('body, body *');
    var sizes = [];
    for (var i = 0; i < els.length; i++) {
      var px = parseFloat(getComputedStyle(els[i]).fontSize);
      sizes.push(isFinite(px) ? px : null);
    }
    for (var j = 0; j < els.length; j++) {
      if (sizes[j] == null) continue;
      els[j].style.setProperty('font-size', (sizes[j] * factor).toFixed(2) + 'px', 'important');
    }
  } catch (e) {}
})();` : ''}
window.hmeljInitZoom(${Number(textZoom) || 1});
</script>
</html>`;
  }

  /* Ctrl-drag-to-pan needs to know Ctrl is down while the pointer is merely
   * HOVERING a message — but key events go to whatever has keyboard focus,
   * which is this document, not the message frame, until something inside the
   * frame has been clicked. So the state is forwarded in. Posted only on an
   * actual change (not per key repeat), and blur covers the keyup that never
   * arrives because alt-tab took the focus away mid-press. Wired up alongside
   * the frames' own message listener so both consumers of this file — the
   * reading pane and the message.html popout — get it without either having
   * to know about it. */
  /** Whatever actually scrolls a message frame vertically: the reading pane
   *  in the app (.reading-pane, overflow:auto), the window itself in the
   *  message.html popout. Found by walking up rather than by selector, so
   *  neither consumer of this file has to tell the other's layout apart —
   *  and resolved live rather than once at startup, since which ancestor
   *  overflows depends on the message and the window size, not on the markup
   *  alone. */
  let scrollerMemo = null;
  function verticalScrollerFor(frame) {
    // getComputedStyle forces a style resolution, and this runs once per
    // mousemove of a drag — so the answer is remembered for a moment. Short
    // enough that a layout change (the window resized mid-drag) corrects
    // itself, long enough that one drag walks the tree once.
    const now = Date.now();
    if (scrollerMemo && scrollerMemo.frame === frame && now - scrollerMemo.at < 1000) {
      scrollerMemo.at = now;
      return scrollerMemo.el;
    }
    const found = findVerticalScroller(frame);
    scrollerMemo = { frame, el: found, at: now };
    return found;
  }
  function findVerticalScroller(frame) {
    for (let n = frame.parentElement; n; n = n.parentElement) {
      const overflow = getComputedStyle(n).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  let ctrlDown = false;
  function broadcastCtrl(down) {
    if (down === ctrlDown) return;
    ctrlDown = down;
    for (const f of document.querySelectorAll('iframe.mv-body-frame')) {
      try { f.contentWindow?.postMessage({ type: 'hmelj-ctrl', down }, '*'); } catch { /* frame torn down mid-press */ }
    }
  }

  let listening = false;
  function ensureListener() {
    if (listening) return;
    listening = true;
    window.addEventListener('keydown', (e) => { if (e.key === 'Control') broadcastCtrl(true); });
    // Not just the Control keyup: releasing any other key while Ctrl is no
    // longer held (Ctrl+C, then C released last) is the same information, and
    // catches a Control keyup that a browser shortcut swallowed.
    window.addEventListener('keyup', (e) => { if (e.key === 'Control' || !e.ctrlKey) broadcastCtrl(false); });
    window.addEventListener('blur', () => broadcastCtrl(false));
    window.addEventListener('message', (e) => {
      if (!e.data || typeof e.data !== 'object') return;
      const frames = document.querySelectorAll('iframe.mv-body-frame');
      for (const f of frames) {
        if (e.source !== f.contentWindow) continue;
        if (e.data.type === 'hmelj-resize') {
          // The frame always stays exactly as wide as its container — never
          // grows to fit oversized content (that would force the whole
          // reading pane into a page-level horizontal scroll, dragging the
          // header/subject along with it, especially bad on mobile where
          // the reading pane *is* the whole screen). A message wider than
          // that (a fixed-width table from an email template, say) scrolls
          // horizontally *inside* the frame's own body instead — see
          // buildDoc()'s overflow-x:auto + Ctrl-drag-to-pan handling above —
          // only height is ever reported/applied here.
          const dy = +e.data.dy || 0;
          const before = dy ? findVerticalScroller(f) : null;
          const top = before?.scrollTop;
          f.style.height = Math.max(40, +e.data.height || 0) + 'px';
          scrollerMemo = null; // what scrolls depends on how tall this is
          if (dy) {
            const el = findVerticalScroller(f);
            // From where it was: getting shorter may have clamped it already.
            el.scrollTop = (el === before ? top : el.scrollTop) - dy;
          }
        } else if (e.data.type === 'hmelj-pan') {
          // The vertical half of a Ctrl-drag inside the frame — it can only
          // scroll itself sideways, so the up/down part lands here. Content
          // follows the hand, hence the minus: dragging DOWN reveals what's
          // above, which is a SMALLER scrollTop.
          const el = verticalScrollerFor(f);
          if (el) el.scrollTop -= +e.data.dy || 0;
        } else if (e.data.type === 'hmelj-anchor') {
          // A jump inside the message; only this side can scroll to it.
          const el = verticalScrollerFor(f);
          if (el) {
            const bar = document.querySelector('#message-view > .mv-toolbar');
            const covered = bar && el.contains(bar) ? bar.offsetHeight : 0;
            el.scrollTop += f.getBoundingClientRect().top + (+e.data.y || 0) - el.getBoundingClientRect().top - covered;
          }
        } else if (e.data.type === 'hmelj-textzoom') {
          // Pinched to a new text size in there; messageZoom.js remembers it
          // and tells the other bodies on screen.
          for (const cb of textZoomListeners) cb(f, +e.data.value || 1);
        } else if (e.data.type === 'hmelj-link') {
          openLink(e.data.href);
        } else if (e.data.type === 'hmelj-input') {
          // Somebody's hands are on a message body — see the forwarder in
          // buildDoc. Only that fact travels; there is nothing to inspect.
          for (const cb of inputListeners) cb();
        } else if (e.data.type === 'hmelj-key') {
          // A keystroke from inside the body (public/js/shortcuts.js). Same
          // reasoning as the find branch below: one listener, one place that
          // knows which frame spoke.
          for (const cb of keyListeners) cb(e.data);
        } else if (typeof e.data.type === 'string' && e.data.type.indexOf('hmelj-find') === 0) {
          // In-message search (messageFind.js). Routed through this one
          // listener rather than a second window-level one of its own, so the
          // "which frame said this?" check stays in a single place.
          for (const cb of findListeners) cb(f, e.data);
        }
      }
    });
  }

  /** A mailto: link's recipients, subject and text (RFC 6068). Not
   *  URLSearchParams: there a "+" would turn into a space. */
  function parseMailto(url) {
    const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
    const [to, query = ''] = String(url).replace(/^mailto:/i, '').split(/\?(.*)/s);
    const out = { to: dec(to), cc: '', bcc: '', subject: '', text: '' };
    for (const part of query.split('&')) {
      const at = part.indexOf('=');
      if (at < 0) continue;
      const key = dec(part.slice(0, at)).toLowerCase();
      const value = dec(part.slice(at + 1));
      if (key === 'body') out.text = value.replace(/\r\n?/g, '\n');
      else if (key === 'subject') out.subject = value.replace(/[\r\n]+/g, ' ');
      else if (key === 'to' || key === 'cc' || key === 'bcc') out[key] = [out[key], value].filter(Boolean).join(', ');
    }
    return out;
  }

  /**
   * Opens a link from a message OUTSIDE this app.
   *
   * Lives here rather than in app.js because this file already owns the link
   * protocol and is loaded by the message popout (message.html) too, which has
   * no app.js to borrow from.
   *
   * Inside the native Android shell this has to go through the bridge: that
   * WebView never calls setSupportMultipleWindows(true), so window.open() is
   * silently INERT there — a link in a message body did nothing at all, with no
   * error to see. `openLink` hands it to the system's default browser;
   * `openExternal` (https only, a Custom Tab) is the fallback for an APK built
   * before that method existed.
   *
   * Everywhere else window.open is all there is. A browser cannot choose which
   * application opens a URL — a page in Firefox opens links in Firefox, and no
   * web API can hand one to a different default browser. In a standalone PWA
   * _blank does leave the app's own window, which is the part that was asked
   * for and is achievable.
   */
  function openLink(href) {
    const url = String(href || '');
    if (/^mailto:/i.test(url) && composeMailto(url)) return;
    const bridge = window.AndroidApp || window.AndroidCodexa;
    // A phone number: the dialler. Not a new tab, which would stay behind empty.
    if (/^tel:/i.test(url)) {
      if (bridge?.openLink) bridge.openLink(url);
      else window.location.href = url;
      return;
    }
    if (!/^https?:/i.test(url)) { window.open(url, '_blank', 'noopener'); return; }
    try {
      if (bridge?.openLink) { bridge.openLink(url); return; }
      if (bridge?.openExternal && /^https:/i.test(url)) { bridge.openExternal(url); return; }
    } catch (e) { /* bridge threw — fall through to the ordinary path */ }
    window.open(url, '_blank', 'noopener');
  }

  /** Write to a mailto: address here: Hmelj is the mail program. False where
   *  there is no composer (a message in a window of its own). */
  function composeMailto(url) {
    if (typeof Compose === 'undefined') return false;
    (async () => {
      // A message somebody is still writing is kept, not replaced.
      if (Compose.hasUnsavedText() && !await Compose.saveOpenDraft()) return;
      Compose.openMailto(parseMailto(url));
    })();
    return true;
  }

  const findListeners = new Set();
  /** cb(frame, data) for every hmelj-find* message a body frame sends up. */
  function onFindMessage(cb) { findListeners.add(cb); return () => findListeners.delete(cb); }

  const keyListeners = new Set();
  /** cb({key, ctrlKey, shiftKey, …}) for a keystroke that happened INSIDE a
   *  message body. public/js/shortcuts.js is the only subscriber; see the
   *  forwarder in buildDoc for why this channel has to exist at all. */
  function onKeyMessage(cb) { keyListeners.add(cb); return () => keyListeners.delete(cb); }

  const textZoomListeners = new Set();
  /** cb(frame, factor) when a body was pinched to a new text size. */
  function onTextZoom(cb) { textZoomListeners.add(cb); return () => textZoomListeners.delete(cb); }
  /** Set one body's text size. `y`: the line (in the frame's own coordinates)
   *  to keep where it is while the text around it wraps again. */
  function setTextZoom(frame, value, y = null) {
    try { frame.contentWindow?.postMessage({ type: 'hmelj-set-textzoom', value, y }, '*'); } catch { /* frame torn down */ }
  }

  const inputListeners = new Set();
  /** cb() the moment a wheel, touch, key or click happens inside ANY message
   *  body — the one signal the parent document cannot see for itself, and the
   *  only reliable way to know the reader has taken the scroll position over
   *  (app.js#stickCardToTop). Returns an unsubscribe. */
  function onUserInput(cb) { inputListeners.add(cb); return () => inputListeners.delete(cb); }
  /** Post one of the find protocol's messages into `frame`. */
  function sendFind(frame, data) {
    try { frame.contentWindow?.postMessage(data, '*'); } catch { /* frame torn down */ }
  }

  /** Build a sandboxed iframe for a message body and return it (not yet inserted). */
  function create(opts) {
    ensureListener();
    const iframe = document.createElement('iframe');
    iframe.className = 'mv-body-frame';
    iframe.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    iframe.style.cssText = 'width:100%;border:0;overflow:hidden;display:block;';
    // Read here rather than handed in by each caller, so every body anywhere in
    // the app opens at the text size this device was left at.
    const textZoom = opts.textZoom ?? (typeof MessageZoom !== 'undefined' ? MessageZoom.factor() : 1);
    iframe.srcdoc = buildDoc({ ...opts, textZoom });
    return iframe;
  }

  return { create, buildFontFaceCss, linkifyText, linkifyBareUrlsInHtml, splitQuotedText, onFindMessage, onKeyMessage, onUserInput, onTextZoom, setTextZoom, TEXT_ZOOM, sendFind, openLink, parseMailto, composeMailto, scrollerFor: verticalScrollerFor, policy };
})();
if (typeof window !== 'undefined') {
  window.MessageFrame = MessageFrame;
  // The Android app asks for a mailto: link that is not in a message (MainActivity).
  window.__hmeljMailto = MessageFrame.composeMailto;
}
