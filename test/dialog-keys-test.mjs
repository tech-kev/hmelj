// The keyboard in a dialog (public/js/dialog.js): Enter presses the button that
// has the focus, and is OK everywhere else but in a text area. And the mouse
// beside it: a whole click there is Cancel, half of one is nothing, and what was
// typed or can only be seen once is not lost to it.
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
  remove() { this.removed = true; }
  contains() { return true; }
  closest(sel) { return sel.split(',').some((s) => s.trim().replace(/\[.*/, '').toUpperCase() === this.tagName) ? this : null; }
  set textContent(v) { this.innerHTML = v; }
  // Any <div> can be a backdrop: its window and its row of buttons, on demand.
  get modal() { return (this._modal ||= new El('div')); }
  get row() { return (this._row ||= new El('div')); }
  querySelector(s) {
    return s === '.dialog' ? this.modal : s === '.dialog-buttons' ? this.row
      : s.startsWith('.dialog-buttons .send-btn') ? this.row.kids.find((b) => b.className.includes('send-btn'))
        : s === '.dialog-buttons button' ? this.row.kids[0] : null;
  }
  querySelectorAll() { return this.row.kids; }
}
function dialog({ keep = false } = {}) {
  const windows = [];
  const document = { createElement: (t) => new El(t), body: { appendChild: (el) => windows.push(el) }, addEventListener() {}, removeEventListener() {} };
  const ctx = vm.createContext({ document, window: {}, console, localStorage: {}, I18n: { t: (x) => x } });
  vm.runInContext(fs.readFileSync(new URL('../public/js/dialog.js', import.meta.url), 'utf8') + '\nthis.D = Dialog;', ctx);
  let result = 'open';
  (keep ? ctx.D.alert('Codes', { keep }) : ctx.D.confirm('Delete it?')).then((v) => { result = v; });
  const [backdrop] = windows, { modal, row } = backdrop;
  const enter = async (target) => {
    let prevented = false;
    modal.on.keydown.forEach((f) => f({ key: 'Enter', target, preventDefault: () => { prevented = true; }, stopPropagation() {} }));
    if (!prevented && target.on.click) target.on.click.forEach((f) => f({})); // what the browser does
    await new Promise((r) => setTimeout(r));
    return result;
  };
  const settle = () => new Promise((r) => setTimeout(r));
  const click = async (down, up, at = backdrop) => {
    at.on.mousedown.forEach((f) => f({ target: down, button: 0 }));
    at.on.mouseup.forEach((f) => f({ target: up, button: 0 }));
    await settle();
    return result;
  };
  const type = (el) => modal.on.input.forEach((f) => f({ target: el }));
  const press = async (b) => { b.on.click.forEach((f) => f({})); await settle(); return result; };
  return { enter, buttons: row.kids, backdrop, modal, click, type, press, windows };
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

// The mouse, beside the window.
{
  let d = dialog();
  ok(await d.click(d.modal, d.backdrop) === 'open', 'selecting text and letting go outside leaves it open');
  ok(await d.click(d.backdrop, d.modal) === 'open', 'as does the other way round');
  ok(await d.click(d.backdrop, d.backdrop) === null, 'a click beside it is Cancel');
  d = dialog({ keep: true });
  ok(await d.click(d.backdrop, d.backdrop) === 'open', 'what is shown only once stays');
  const field = Object.assign(new El('input'), { type: 'text', isConnected: true, defaultValue: '', value: 'Zahnarzt' });
  d = dialog(); d.type(field);
  ok(await d.click(d.backdrop, d.backdrop) === 'open' && d.windows.length === 2, 'something typed: asks first');
  const ask = d.windows[1];
  ok(await d.press(ask.row.kids[0]) === 'open' && !d.backdrop.removed, 'Cancel goes back to the form');
  await d.click(d.backdrop, d.backdrop);
  ok(await d.press(d.windows[2].row.kids[1]) === null && d.backdrop.removed, 'Discard closes it');
  d = dialog(); field.value = ''; d.type(field); d.type(Object.assign(new El('input'), { type: 'checkbox', isConnected: true, value: 'on', defaultValue: '' }));
  ok(await d.click(d.backdrop, d.backdrop) === null, 'an emptied field or a tick is nothing to ask about');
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
