// Hmelj — a request body that carries large attachments, built in slices.
//
// A message with a 15 MB file is 20 MB of base64 inside one JSON body. Turning
// that into a string and then into bytes is one piece of work, and until it is
// done the page does not react to anything: over a second on every draft save.
// Here everything but the file contents is serialised as usual; the contents
// follow in slices, with a breath between them, and the body is a Blob made of
// those parts. The bytes sent are the very same JSON.
const BigBody = (() => {
  const LARGE = 256 * 1024;
  const SLICE = 768 * 1024;

  const isLarge = (s) => typeof s === 'string' && s.length > LARGE;
  const needs = (body) => Array.isArray(body?.attachments) && body.attachments.some((a) => isLarge(a?.contentBase64));

  // Not setTimeout: in a tab in the background that is one slice a second.
  const breathe = () => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });

  /** `body` as a Blob holding its JSON. The object may change afterwards: what
   *  is sent is what it was at the call. */
  async function build(body) {
    const mark = `hmelj-part-${Math.random().toString(36).slice(2)}-`;
    const large = [];
    const json = JSON.stringify(body, (key, value) => (key === 'contentBase64' && isLarge(value) ? mark + (large.push(value) - 1) + '-' : value));
    const parts = [];
    let from = 0;
    for (let i = 0; i < large.length; i++) {
      const at = json.indexOf(`${mark}${i}-`, from);
      parts.push(json.slice(from, at));
      from = at + `${mark}${i}-`.length;
      for (let p = 0; p < large[i].length; p += SLICE) {
        await breathe();
        // Through JSON.stringify as well, whatever the string holds; the quotes
        // are those already around the mark.
        parts.push(new Blob([JSON.stringify(large[i].slice(p, p + SLICE)).slice(1, -1)]));
      }
    }
    parts.push(json.slice(from));
    return new Blob(parts, { type: 'application/json' });
  }

  /**
   * What a payload says, for "has anything changed since": the contents of a
   * file only by their length and ends. They never change once attached, and
   * comparing 20 MB on every autosave tick is the same standstill again.
   */
  const fingerprint = (payload) => JSON.stringify(payload, (key, value) => (key === 'contentBase64' && isLarge(value)
    ? `${value.length}:${value.slice(0, 64)}:${value.slice(-64)}` : value));

  return { needs, build, fingerprint };
})();
if (typeof window !== 'undefined') window.BigBody = BigBody;
