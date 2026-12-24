// The Contacts page while the address book changes under it
// (public/js/contactDraft.js).
//
//   node test/contact-draft-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/contactDraft.js'), 'utf8'), { window });
const { merge, key } = window.ContactDraft;

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e !== '' ? ' — ' + JSON.stringify(e) : '')); } };
const say = (list) => list.map((c) => `${c.name || '-'}<${c.email || ''}>`).join(' ');

const anna = { id: 'a', name: 'Anna', email: 'anna@x.example', note: 'keep' };
const ben = { id: 'b', name: 'Ben', email: 'ben@x.example' };
const base = [anna, ben];
const imported = { id: 'i', name: 'Ida', email: 'ida@x.example' };
const synced = { id: 's:1', name: 'Sync', email: 'sync@x.example', synced: true };
const typed = { id: 'n', name: 'Neu', email: 'neu@x.example' };

let r = merge({ base, draft: [typed, anna, ben], server: [anna, ben, imported] });
ok(say(r) === 'Neu<neu@x.example> Anna<anna@x.example> Ben<ben@x.example> Ida<ida@x.example>', 'a contact typed in survives an import', say(r));
ok(key(r, []) !== key([anna, ben, imported], []), 'and still counts as unsaved');

r = merge({ base, draft: [anna, ben], server: [anna, ben, imported] });
ok(key(r, []) === key([anna, ben, imported], []), 'with nothing typed, nothing is unsaved after an import');

r = merge({ base, draft: [{ ...anna, name: 'Anna Berg' }, ben], server: [anna, ben, imported] });
ok(r.find((c) => c.id === 'a').name === 'Anna Berg' && r.find((c) => c.id === 'a').note === 'keep', 'a name being corrected survives, with the contact\'s other fields');

r = merge({ base, draft: [anna], server: [anna, ben, imported] });
ok(!r.some((c) => c.id === 'b'), 'a contact deleted on the page does not come back');

r = merge({ base, draft: [anna, ben], server: [{ ...anna, name: 'Anna (neu)' }, synced] });
ok(say(r) === 'Anna (neu)<anna@x.example> Sync<sync@x.example>', 'untouched contacts follow the server: renamed, removed, added', say(r));

r = merge({ base: [...base, synced], draft: [anna, ben, synced], server: [anna, ben] });
ok(!r.some((c) => c.synced), 'switching a book off takes its rows away');

r = merge({ base, draft: [{ id: 'n', name: 'Ida Neu', email: 'IDA@x.example' }, anna, ben], server: [anna, ben, imported] });
ok(r.filter((c) => /ida/i.test(c.email)).length === 1 && r.find((c) => c.id === 'i').name === 'Ida Neu', 'typed in and imported at once: one contact, under the name typed', say(r));

r = merge({ base, draft: [{ id: 'n', name: '', email: '' }, anna, ben], server: base });
ok(r[0].id === 'n', 'a row just added and still blank stays on screen');
ok(key(r, []) === key(base, []), 'but is nothing to save');

ok(key(base, [{ id: 'g', name: 'Team' }]) !== key(base, []), 'a group is part of what there is to save');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
