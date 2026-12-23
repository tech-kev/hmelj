// Hmelj — server/folderTree.js: real nesting for custom folders, special-use
// folders always at the top level.
//
//   node test/folder-tree-test.mjs
import { sortFolderTree } from '../server/folderTree.js';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };
const f = (path, delimiter, parent = null, specialUse = null) => ({ path, name: path.split(delimiter).pop(), delimiter, parent, specialUse });
const shape = (list) => {
  const by = new Map(list.map((x) => [x.path, x]));
  const depth = (x) => (x.parent ? 1 + depth(by.get(x.parent)) : 0);
  return list.map((x) => `${depth(x)}:${x.name}`).join(' ');
};
const eq = (got, want, msg) => ok(got === want, msg + (got === want ? '' : `\n      got:  ${got}\n      want: ${want}`));

console.log('real nesting survives');
eq(shape(sortFolderTree([
  f('Archive/2026', '/', 'Archive'), f('Archive', '/', null, '\\Archive'), f('INBOX', '/', null, '\\Inbox'),
  f('INBOX/Reisen', '/', 'INBOX'), f('INBOX/Reisen/Tirol', '/', 'INBOX/Reisen'), f('INBOX/Reisen/Tirol/Touren', '/', 'INBOX/Reisen/Tirol'),
])), '0:INBOX 1:Reisen 2:Tirol 3:Touren 0:Archive 1:2026', 'four levels deep, and children of a special folder');

console.log('special folders are lifted to the top level');
eq(shape(sortFolderTree([
  f('INBOX', '.', null, '\\Inbox'), f('INBOX.Sent', '.', 'INBOX', '\\Sent'), f('INBOX.Trash', '.', 'INBOX', '\\Trash'), f('INBOX.Work', '.', 'INBOX'),
])), '0:INBOX 1:Work 0:Sent 0:Trash', 'the INBOX. namespace convention');

console.log('missing parents');
eq(shape(sortFolderTree([
  f('INBOX', '/', null, '\\Inbox'), f('Work', '/'), f('Work/A', '/', 'Work'), f('[Gmail]/Sent', '/', '[Gmail]', '\\Sent'), f('[Gmail]/All', '/', '[Gmail]'),
])), '0:INBOX 1:All 1:Work 2:A 0:Sent', 'a filtered-out container falls back to INBOX');
eq(shape(sortFolderTree([
  f('INBOX', '/', null, '\\Inbox'), f('A', '/'), f('A/gone/C', '/', 'A/gone'),
])), '0:INBOX 1:A 2:C', 'the nearest existing ancestor is used');

console.log('nothing is ever dropped');
const cyc = [f('INBOX', '/', null, '\\Inbox'), f('X', '/', 'Y'), f('Y', '/', 'X')];
ok(sortFolderTree(cyc).length === 3, 'a cycle still lists every folder');
ok(sortFolderTree([f('A', '/'), f('A/B', '/', 'A')]).length === 2, 'no INBOX at all');
const again = sortFolderTree(sortFolderTree([f('INBOX', '/', null, '\\Inbox'), f('W', '/'), f('W/1', '/', 'W')]));
eq(shape(again), '0:INBOX 1:W 2:1', 'running it twice changes nothing');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
