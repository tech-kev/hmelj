// A new version taking the page over must not cost unsaved work
// (public/js/appUpdate.js).
//
//   node test/app-update-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/appUpdate.js'), 'utf8'), { window, Date });

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };

function page({ controlled = true, busy = false } = {}) {
  const p = { busy, reloads: 0, hint: false, t: 0 };
  p.c = window.AppUpdate.controller({
    controlled, busy: () => p.busy, reload: () => { p.reloads++; }, hint: (on) => { p.hint = on; }, now: () => p.t,
  });
  p.pass = (secs, opts) => { for (let i = 0; i < secs; i++) { p.t += 1000; p.c.check(opts); } };
  return p;
}

let p = page();
p.c.takenOver();
ok(p.reloads === 1, 'nothing open: the update loads at once');
p.c.takenOver();
ok(p.reloads === 1, 'and only once');

p = page({ controlled: false });
p.c.takenOver();
ok(p.reloads === 0 && !p.hint, 'the first service worker of a page is not an update');
p.c.takenOver();
ok(p.reloads === 1, 'the one after it is');

p = page({ busy: true });
p.c.takenOver();
p.pass(600);
ok(p.reloads === 0 && p.hint, 'something unsaved open: no reload however long it takes, and a hint');
p.pass(5, { hidden: true });
ok(p.reloads === 0, 'not in the background either');
p.busy = false;
p.pass(2);
ok(p.reloads === 0, 'just closed: not yet');
p.busy = true;
p.pass(2);
p.busy = false;
p.pass(4);
ok(p.reloads === 0, 'opened again in between: the wait starts over');
p.pass(3);
ok(p.reloads === 1, 'closed for a few seconds: now');

p = page({ busy: true });
p.c.takenOver();
p.busy = false;
p.pass(1, { hidden: true });
ok(p.reloads === 1, 'put away with nothing unsaved: at once');

p = page();
p.pass(60);
ok(p.reloads === 0, 'without an update nothing ever reloads');

// The page must not have a second way to reload on a takeover.
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
ok(!/controllerchange/.test(html) && /AppUpdate\.start\(\)/.test(html), 'index.html leaves the reload to this module');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
