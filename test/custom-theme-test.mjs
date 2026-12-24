// Hmelj — the "Custom" theme: its palette is derived in app.js, but the pages
// paint before app.js has loaded (index.html) or without it (message.html).
// So app.js leaves the derived colours in localStorage and both head scripts
// pick them up; without that the popout had no colours at all. Also: two
// (almost) equal colours must not make every word invisible.
//
//   node test/custom-theme-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const src = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
const store = {};
const localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
const style = () => { const props = {}; return { props, setProperty: (k, v) => { props[k] = String(v); } }; };

const app = style();
const ctx = vm.createContext({ localStorage, state: { settings: { customThemeBg: '#101820', customThemeFg: '#fee715' } }, document: { documentElement: { style: app } } });
vm.runInContext(part('function deriveCustomTheme', '/** Inline style always wins')
  + part('function isLightColor', "matchMedia('(prefers-color-scheme: dark)').addEventListener")
  + ';globalThis.t = { deriveCustomTheme, applyCustomTheme, contrastRatio };', ctx);
const { deriveCustomTheme, applyCustomTheme, contrastRatio } = ctx.t;

console.log('derived palette');
ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 0.01, 'black on white is 21:1');
ok(deriveCustomTheme('#101820', '#fee715')['--text'] === '#fee715', 'a readable text colour is used as picked');
for (const c of ['#ffffff', '#888888', '#000000', '#fffbe6']) {
  const t = deriveCustomTheme(c, c)['--text'];
  ok(contrastRatio(c, t) > 3, `${c} on itself falls back to a readable colour`, t);
}

console.log('head scripts');
applyCustomTheme();
store['hmelj-device-settings'] = JSON.stringify({ theme: 'custom', uiFont: 'serif', uiFontSize: 21 });
for (const page of ['index.html', 'message.html']) {
  const html = fs.readFileSync(path.join(root, 'public', page), 'utf8');
  const boot = /\(function \(\) \{\s*try \{[\s\S]*?\}\)\(\);/.exec(html)[0];
  const st = style();
  const doc = { documentElement: { style: st, dataset: {} } };
  vm.runInNewContext(boot, { localStorage, document: doc, matchMedia: () => ({ matches: false }) });
  ok(doc.documentElement.dataset.theme === 'custom', `${page}: names the theme`);
  ok(Object.keys(app.props).length > 10 && Object.entries(app.props).every(([k, v]) => st.props[k] === v), `${page}: paints exactly the palette app.js applied`);
  ok(st.props['--ui-font'] === 'serif' && st.props['--ui-scale'] === '1.5', `${page}: uses the app font and size`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
