// store.js#reconcileIdentities — the identity list GET /api/identities returns.
//
// Pinned here: the blank placeholder a user without accounts is given must not
// survive the first account. It used to stay as an address-less default that
// the composer offered as "<>" and preselected for every new message.
//
//   node test/identities-reconcile-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-idr-'));
process.env.CACHE_DIR = dir; process.env.DATA_DIR = dir;
const { reconcileIdentities } = await import(new URL('../server/store.js', import.meta.url).href);

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

const ACC = { id: 'acc-1', email: 'me@example.com' };
const placeholder = { id: 'default', name: '', email: '', signatures: [], default: true };

{
  const r = reconcileIdentities([], []);
  ok(r.changed && r.ids.length === 1 && r.ids[0].id === 'default' && r.ids[0].default, 'no accounts: one blank placeholder to fill in');
  ok(!reconcileIdentities(r.ids, []).changed, 'and it is left alone while there are still no accounts');
}
{
  const r = reconcileIdentities([placeholder], [ACC]);
  ok(r.changed, 'the first account changes the list');
  ok(!r.ids.some((i) => i.id === 'default'), 'the blank placeholder is gone');
  ok(r.ids.length === 1 && r.ids[0].accountId === 'acc-1' && r.ids[0].email === 'me@example.com', 'the account has its own identity');
  ok(r.ids[0].default === true, 'which is now the default');
}
{
  const own = { id: 'acc-1', accountId: 'acc-1', name: 'Me', email: 'me@example.com', default: false };
  const r = reconcileIdentities([placeholder, own], [ACC]);
  ok(r.ids.length === 1 && r.ids[0].id === 'acc-1' && r.ids[0].default, 'placeholder dropped next to an existing account identity, default moves over');
}
{
  const filled = { ...placeholder, name: 'Me', email: 'me@other.org' };
  const r = reconcileIdentities([filled], [ACC]);
  ok(r.ids.some((i) => i.id === 'default' && i.email === 'me@other.org'), 'a placeholder the user gave an address is kept');
  ok(r.ids.filter((i) => i.default).length === 1 && r.ids.find((i) => i.default).id === 'default', 'and stays the only default');
}
{
  const own = { id: 'acc-1', accountId: 'acc-1', name: 'Me', email: 'me@example.com', default: true };
  const r = reconcileIdentities([own], [ACC]);
  ok(!r.changed && r.ids[0] === own, 'an already consistent list is not rewritten');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
