// Numeric settings: what is typed, what is stored, and what an earlier version
// left behind (public/js/settingLimits.js, server/store.js#NUMBER_LIMITS).
//
//   node test/setting-limits-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-limits-'));
process.env.DATA_DIR = dataDir;
process.env.SECRET = 'test-secret-test-secret-test-secret';
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const { store, NUMBER_LIMITS, DEFAULT_SETTINGS } = await import('../server/store.js');
const { runAsUser } = await import('../server/session.js');

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/settingLimits.js'), 'utf8'), { window });
const L = window.SettingLimits;

console.log('one set of limits, in three places');
for (const [key, [min, max, fallback]] of Object.entries(L.LIMITS)) {
  const s = NUMBER_LIMITS[key];
  ok(s && s[0] === min && s[1] === max && DEFAULT_SETTINGS[key] === fallback, `${key}: ${min}–${max}, ${fallback} by default`, { server: s, default: DEFAULT_SETTINGS[key] });
}
{
  // The inline script in the head, which runs before any of the files above.
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('--ui-scale'));
  const from = script.indexOf('(function () {\n  try');
  const paint = script.slice(from, script.indexOf('})();', from) + 5);
  const scaleFor = (uiFontSize) => {
    const set = {};
    const ctx = {
      localStorage: { getItem: (k) => (k === 'hmelj-device-settings' ? JSON.stringify({ theme: 'light', uiFontSize }) : null) },
      matchMedia: () => ({ matches: false }), navigator: {},
      document: { documentElement: { dataset: {}, style: { setProperty: (k, v) => { set[k] = v; } } } },
    };
    vm.runInNewContext(paint, ctx);
    return set['--ui-scale'] ?? 1;
  };
  for (const stored of [-1, 0, 5, '', 'abc', 11, 14, 24, 150, '18']) {
    ok(scaleFor(stored) === L.repair('uiFontSize', stored) / 14, `first paint agrees on an app font of ${JSON.stringify(stored)}`, scaleFor(stored));
  }
}

console.log('\nwhat is typed');
ok(L.accept('messagesPerPage', '', 50) === 50, 'an emptied field keeps the value before it');
ok(L.accept('messagesPerPage', 'abc', 50) === 50, 'so does text');
ok(L.accept('messagesPerPage', '3', 50) === 10, 'too small becomes the smallest allowed');
ok(L.accept('messagesPerPage', '99999', 50) === 200, 'too large the largest');
ok(L.accept('messagesPerPage', '25.4', 50) === 25, 'a fraction is rounded');
ok(L.accept('undoSendSeconds', '0', 10) === 0, '0 stays 0 where it means "off"');
ok(L.accept('uiFontSize', '', -1) === 14, 'a broken value is not what an emptied field goes back to');
ok(JSON.stringify(L.repairAll({ uiFontSize: 150, theme: 'dark' })) === '{"uiFontSize":24,"theme":"dark"}', 'repairing adds no settings a device never stored');

console.log('\nthe server');
const user = { id: 'u1', username: 'limits' };
await runAsUser(user, async () => {
  ok(store.saveSettings({ messagesPerPage: 0 }).messagesPerPage === 10, 'PUT 0 per page is stored as 10');
  ok(store.saveSettings({ messagesPerPage: 80 }).messagesPerPage === 80, 'an ordinary value is stored as it is');
  for (const junk of ['abc', '', null, NaN, true, {}, []]) {
    ok(store.saveSettings({ messagesPerPage: junk, dateFormat: 'YYYY-MM-DD' }).messagesPerPage === 80, `${JSON.stringify(junk)} leaves the stored value alone`);
  }
  ok(store.getSettings().dateFormat === 'YYYY-MM-DD', 'and the rest of that patch is saved');
  ok(store.saveSettings({ messagesPerPage: '60' }).messagesPerPage === 60, 'digits in a string are a number');
  const wide = store.saveSettings(Object.fromEntries(Object.keys(NUMBER_LIMITS).map((k) => [k, 1e9])));
  ok(Object.entries(NUMBER_LIMITS).every(([k, [, max]]) => wide[k] === max), 'every one of them has an upper end');

  // What the version before this one wrote.
  const file = path.join(dataDir, 'users', fs.readdirSync(path.join(dataDir, 'users'))[0], 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ messagesPerPage: 0, syncBackfillLimit: -1, messageFontSize: 'abc', autosaveDraftSeconds: 99999, undoSendSeconds: 0, theme: 'dark' }));
  const s = store.getSettings();
  ok(s.messagesPerPage === 50 && s.syncBackfillLimit === 250 && s.messageFontSize === 15, 'stored 0, -1 and text read as the defaults', s);
  ok(s.autosaveDraftSeconds === 600, 'a stored value past the end reads as the end');
  ok(s.undoSendSeconds === 0 && s.theme === 'dark', 'a valid 0 and everything else are untouched');
});

const { portOr } = await import('../server/mailHosts.js');
console.log('\nports');
ok(portOr('993', 465) === 993 && portOr('', 465) === 465 && portOr(0, 465) === 465 && portOr(70000, 465) === 465 && portOr(-5, 465) === 465 && portOr('x', 465) === 465, 'anything that is no port is the default');

fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
