// The text size of message bodies (public/js/messageZoom.js) and its half
// inside the body frame (public/js/messageFrame.js).
//
// The gestures need a real touch screen and are not simulated here. What is
// checked is everything around them: the steps, what is remembered, that every
// body on screen hears of a change except the one that made it, and that the
// script handed into the frame is one a browser can run. It is written inside a
// template literal, where a stray backslash or ${ breaks it without a word.
//
//   node test/message-zoom-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const zoomSrc = read('../public/js/messageZoom.js');
const frameSrc = read('../public/js/messageFrame.js');
const KEY = 'hmelj-mail-text-zoom';

function make({ stored = null, frames = 0, throws = false } = {}) {
  const store = new Map(stored === null ? [] : [[KEY, stored]]);
  const guard = () => { if (throws) throw new Error('private mode'); };
  const sent = [], win = {};
  const list = Array.from({ length: frames }, (_, i) => ({ id: i, getBoundingClientRect: () => ({ top: i * 1000 - 500, bottom: i * 1000 + 500 }) }));
  let pinched = null;
  const pane = { getBoundingClientRect: () => ({ top: 0 }) };
  const ctx = vm.createContext({
    localStorage: { getItem: (k) => { guard(); return store.get(k) ?? null; }, setItem: (k, v) => { guard(); store.set(k, v); }, removeItem: (k) => { guard(); store.delete(k); } },
    // No body to append to: opening the bar is a browser's business, so it is
    // only reached here with no message on screen.
    document: { querySelectorAll: () => list, scrollingElement: {}, documentElement: {} },
    addEventListener: (t, f) => { win[t] = f; }, setTimeout, clearTimeout,
    MessageFrame: { TEXT_ZOOM: { min: 0.7, max: 2.5 }, onTextZoom: (f) => { pinched = f; }, setTextZoom: (f, v, y) => sent.push([f.id, v, y]), scrollerFor: () => pane },
  });
  vm.runInContext(zoomSrc + '\nthis.Z = MessageZoom;', ctx);
  return { Z: ctx.Z, store, sent, win, list, pinch: (f, v) => pinched(f, v) };
}

console.log('the steps');
{
  const { Z } = make();
  ok(Z.nextStep(1, 1) === 1.1 && Z.nextStep(1, -1) === 0.9, 'one up, one down');
  ok(Z.nextStep(1.35, 1) === 1.5 && Z.nextStep(1.35, -1) === 1.25, 'from a pinched size to the neighbouring step');
  ok(Z.nextStep(2.5, 1) === 2.5 && Z.nextStep(0.7, -1) === 0.7, 'and no further than the ends');
  ok(Z.STEPS.includes(1) && Z.STEPS[0] === 0.7 && Z.STEPS.at(-1) === 2.5, 'the steps span the frame\'s own range');
}

console.log('remembering');
{
  const m = make();
  ok(m.Z.factor() === 1, 'starts at 100 %');
  m.Z.set(1.5);
  ok(m.store.get(KEY) === '1.5' && make({ stored: '1.5' }).Z.factor() === 1.5, 'kept for the next visit');
  m.Z.set(1);
  ok(!m.store.has(KEY), '100 % leaves nothing behind');
  ok(make({ stored: 'banana' }).Z.factor() === 1 && make({ stored: '-3' }).Z.factor() === 1, 'nonsense in storage is 100 %');
  ok(make({ stored: '99' }).Z.factor() === 2.5, 'too much is the maximum');
  const p = make({ throws: true });
  p.Z.set(1.25);
  ok(p.Z.factor() === 1.25, 'without storage it holds for the visit');
}

console.log('telling the other bodies');
{
  const m = make({ frames: 3 });
  m.Z.set(1.25);
  ok(m.sent.length === 3 && m.sent.every((s) => s[1] === 1.25), 'every body on screen');
  ok(typeof m.sent[0][2] === 'number' && m.sent[1][2] === null, 'the one being read is told which line to hold, the ones below are not');
  m.sent.length = 0;
  m.Z.set(1.6, { from: m.list[1] });
  ok(m.sent.map((s) => s[0]).join() === '0,2', 'not the one that was pinched, it is there already');
}
{
  const m = make({ stored: '1.1' });
  m.pinch(null, 1.4);
  ok(m.Z.factor() === 1.4 && m.store.get(KEY) === '1.4', 'a pinch is remembered like a button');
  m.store.set(KEY, '2');
  m.win.storage({ key: KEY });
  ok(m.Z.factor() === 2, 'another window\'s change arrives here');
}

console.log('the script inside the frame');
{
  const noop = () => {};
  const el = () => ({ style: {}, set textContent(v) { this.innerHTML = String(v).replace(/</g, '&lt;'); }, innerHTML: '', setAttribute: noop });
  const ctx = vm.createContext({ document: { createElement: el, querySelectorAll: () => [] }, location: { origin: 'http://x' }, crypto, addEventListener: noop, setTimeout });
  ctx.window = ctx;
  vm.runInContext(frameSrc.replace('  return { create,', '  return { buildDoc, create,'), ctx);
  const opts = { text: 'hello', fontFamily: 'serif', fontSize: 15, bg: '#fff', fg: '#111', link: '#00f', dim: '#888', fonts: [] };
  for (const [name, extra] of [['plain', {}], ['with the font override', { fontOverride: true }]]) {
    const doc = ctx.MessageFrame.buildDoc({ ...opts, ...extra, textZoom: 1.3 });
    const script = /<script nonce="[0-9a-f]+">([\s\S]*)<\/script>/.exec(doc)[1];
    let err = null;
    try { new vm.Script(script); } catch (e) { err = e; }
    ok(!err, `${name}: parses`, err?.message);
    ok(/hmeljInitZoom\(1\.3\);\s*$/.test(script), `${name}: the size is applied last, after the font override measured`);
  }
  ok(/hmeljInitZoom\(1\);/.test(ctx.MessageFrame.buildDoc({ ...opts, textZoom: '</script>' })), 'and only ever a number');
  const doc = ctx.MessageFrame.buildDoc(opts);
  ok(/touch-action:pan-x pan-y/.test(doc), 'the browser is told that pinch and double tap are not its own');
  ok(/addEventListener\('touchstart'[\s\S]*?\}, \{ passive: false \}\)/.test(doc), 'touchstart can cancel, or two fingers become a scroll');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
