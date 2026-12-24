// The keyboard in a dialog (public/js/dialog.js): Enter presses the button that
// has the focus, and is OK everywhere else but in a text area.
//
//   node test/dialog-keys-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

// As much of a DOM as run() touches: one backdrop, its modal and its buttons.
let focused = null;
class El {
  constructor(tag, cls = '') { this.tagName = tag.toUpperCase(); this.className = cls; this.dataset = {}; this.on = {}; this.kids = []; this.classList = { add: (c) => { this.className += ' ' + c; } }; }
  addEventListener(type, fn) { (this.on[type] ||= []).push(fn); }
  appendChild(k) { this.kids.push(k); }
  focus() { focused = this; }
  remove() {}
  contains() { return true; }
  closest(sel) { return sel.split(',').some((s) => s.trim().replace(/\[.*/, '').toUpperCase() === this.tagName) ? this : null; }
}
function dialog() {
  const modal = new El('div'), row = new El('div'), backdrop = new El('div');
  backdrop.querySelector = (s) => (s === '.dialog' ? modal : s === '.dialog-buttons' ? row
    : s.startsWith('.dialog-buttons .send-btn') ? row.kids.find((b) => b.className.includes('send-btn'))
      : s === '.dialog-buttons button' ? row.kids[0] : null);
  backdrop.querySelectorAll = () => row.kids;
  const text = { set textContent(v) { this.innerHTML = v; } };
  // confirm() escapes its message with a <div> before build() makes the backdrop.
  const divs = [text, backdrop];
  const document = { createElement: (t) => (t === 'button' ? new El('button') : divs.shift()), body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
  const ctx = vm.createContext({ document, window: {}, console, localStorage: {} });
  vm.runInContext(fs.readFileSync(new URL('../public/js/dialog.js', import.meta.url), 'utf8') + '\nthis.D = Dialog;', ctx);
  let result = 'open';
  ctx.D.confirm('Delete it?').then((v) => { result = v; });
  const enter = async (target) => {
    let prevented = false;
    modal.on.keydown.forEach((f) => f({ key: 'Enter', target, preventDefault: () => { prevented = true; }, stopPropagation() {} }));
    if (!prevented && target.on.click) target.on.click.forEach((f) => f({})); // what the browser does
    await new Promise((r) => setTimeout(r));
    return result;
  };
  return { enter, buttons: row.kids };
}

{
  const d = dialog();
  ok(focused === d.buttons[1] && focused.className.includes('send-btn'), 'a question opens with the focus on its main button');
  ok(await d.enter(focused) === true, 'so Enter is still OK');
}
ok(await (async () => { const d = dialog(); return d.enter(d.buttons[0]); })() === null, 'Enter on Cancel cancels');
ok(await dialog().enter(new El('input')) === true, 'Enter in a field is OK');
ok(await dialog().enter(new El('textarea')) === 'open', 'Enter in a text area is a new line');
{
  const copy = new El('button'); let copied = 0; copy.addEventListener('click', () => { copied++; });
  ok(await dialog().enter(copy) === 'open' && copied === 1, 'Enter on a button in the body (Copy) presses it and leaves the dialog open');
}

// Tab in the window on top (Settings, a dialog) goes round inside it.
{
  let key, active; const el = (over = {}) => Object.assign({ tabIndex: 0, checkVisibility: () => true, focus() { active = this; }, closest: () => null }, over);
  const [a, b, c] = [el(), el(), el()], behind = el({ closest: () => ({}) }), menu = el();
  const box = el({ contains: (x) => [a, b, c, box].includes(x), querySelectorAll: () => [a, b, c], querySelector: () => null });
  const document = { body: {}, get activeElement() { return active; }, querySelectorAll: () => [box], addEventListener: (_, fn) => { key = fn; } };
  vm.runInContext(fs.readFileSync(new URL('../public/js/dialog.js', import.meta.url), 'utf8'), vm.createContext({ document, window: {}, CSS: { escape: String } }));
  const tab = (from, shiftKey = false) => { active = from; let stopped = false; key({ key: 'Tab', shiftKey, preventDefault: () => { stopped = true; } }); return stopped ? active : 'browser'; };
  ok(tab(c) === a && tab(a, true) === c, 'Tab goes from the last control to the first, Shift+Tab back');
  ok(tab(b) === 'browser', 'and in between the browser moves on by itself');
  ok(tab(behind) === a, 'focus behind the window is brought into it');
  ok(tab(menu) === 'browser', 'a menu opened over it keeps its own keys');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
