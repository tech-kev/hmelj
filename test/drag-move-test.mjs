// Dragging mail onto a folder: what a drag takes along and where it may go
// (public/js/dragMove.js). The gesture itself needs a browser; these are the
// rules it asks, and the ones that would hurt when wrong — a drop offered on
// another account's folder, or a selection half of which is left behind.
//
//   node test/drag-move-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/js/dragMove.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ window: {} });
vm.runInContext(src, ctx);
const D = ctx.window.DragMove;

let pass = 0, fail = 0;
const eq = (a, b, m) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  if (ok) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log(`  ✗ ${m} — got ${JSON.stringify(a)}`); }
};

const SEP = '\u0000';
const key = (account, folder, uid) => [account, folder, uid].join(SEP);
const mailboxOf = (k) => { const [account, folder] = k.split(SEP); return { account, folder }; };

console.log('what is dragged');
{
  const a = key('A', 'INBOX', 1), b = key('A', 'INBOX', 2), c = key('A', 'INBOX', 3);
  const convo = { keys: [a, b] };
  eq(D.dragged({ keys: [c] }), { kind: 'row', keys: [c], allInList: false, count: 1 }, 'a plain row: itself');
  eq(D.dragged(convo).keys, [a, b], 'a conversation: every message of it');
  const selected = new Set([a, b, c]);
  eq(D.dragged(convo, { selectMode: true, selected }), { kind: 'selection', keys: [a, b, c], allInList: false, count: 3 },
    'a ticked row: the whole selection');
  eq(D.dragged({ keys: ['x'] }, { selectMode: true, selected }).keys, ['x'], 'an unticked row beside a selection: only itself');
  eq(D.dragged(convo, { selectMode: false, selected }).kind, 'row', 'a leftover selection outside select mode does not count');
  eq(D.dragged(convo, { selectMode: true, selected, allInList: true, total: 240 }).count, 240, 'the whole list chosen: its total, not the page');
}

console.log('\nmailboxes');
eq(D.mailboxes([key('A', 'INBOX', 1), key('A', 'INBOX', 2), key('A', 'Work', 1)], mailboxOf),
  [{ account: 'A', folder: 'INBOX' }, { account: 'A', folder: 'Work' }], 'each mailbox once');

console.log('\nwhere it may go');
{
  const A = { id: 'A', trashFolder: 'Trash', junkFolder: 'Junk', hasJunk: true, archiveFolder: 'Archive', hasArchive: true };
  const B = { ...A, id: 'B' };
  const inbox = [{ account: 'A', folder: 'INBOX' }];
  const to = (path, account = A, folder = { path }) => ({ path, account, folder });
  eq(D.verdict(inbox, to('INBOX/Work')), { ok: true, action: 'move' }, 'an ordinary folder: move');
  eq(D.verdict(inbox, to('Trash')), { ok: true, action: 'delete' }, 'the Trash: delete');
  eq(D.verdict(inbox, to('Junk')), { ok: true, action: 'junk' }, 'Junk: mark as spam');
  eq(D.verdict(inbox, to('Archive')), { ok: true, action: 'archive' }, 'the Archive: archive');
  eq(D.verdict(inbox, to('Archive/2024')), { ok: true, action: 'move' }, 'a folder below the Archive: move');
  eq(D.verdict(inbox, to('Junk', { ...A, hasJunk: false })), { ok: true, action: 'move' }, 'a Junk folder the server says is not usable as one: move');
  const archived = (b) => b.folder.startsWith('Archive');
  eq(D.verdict([{ account: 'A', folder: 'Archive/2024' }], to('Archive'), { archived }), { ok: true, action: 'move' }, 'out of a folder inside the Archive into the Archive: move');
  eq(D.verdict([...inbox, { account: 'A', folder: 'Archive/2024' }], to('Archive'), { archived }), { ok: true, action: 'archive' }, 'and with other mail among it: archive, for the rest');
  eq(D.verdict(inbox, to('INBOX')), { ok: false, reason: 'same' }, 'the folder it is in: no');
  eq(D.verdict(inbox, to('Trash', B)), { ok: false, reason: 'account' }, 'another account: no');
  eq(D.verdict([...inbox, { account: 'B', folder: 'INBOX' }], to('Work')), { ok: false, reason: 'mixed' }, 'a selection over two accounts: no');
  eq(D.verdict([...inbox, { account: 'A', folder: 'Work' }], to('Work')), { ok: true, action: 'move' }, 'some of it there already: yes, for the rest');
  eq(D.verdict(inbox, to('Work'), { unknown: true }), { ok: false, reason: 'mixed' }, 'a whole list over several accounts: no');
  eq(D.verdict(inbox, to('__TODAY__')), { ok: false, reason: 'none' }, 'a fixed view: no');
  eq(D.verdict(inbox, to('Snoozed', A, { path: 'Snoozed', system: true })), { ok: false, reason: 'none' }, 'Hmelj’s own folder: no');
  eq(D.verdict(inbox, { path: '', account: undefined, folder: null }), { ok: false, reason: 'none' }, '“All inboxes” (no path, no account): no');
  eq(D.verdict(inbox, to('Gone', A, null)), { ok: false, reason: 'none' }, 'a folder that is not in the list any more: no');
}

console.log('\nscrolling at the edge');
eq(D.edgeSpeed(300, 100, 600), 0, 'still in the middle');
eq([D.edgeSpeed(101, 100, 600) < 0, D.edgeSpeed(599, 100, 600) > 0], [true, true], 'up at the top, down at the bottom');
eq([D.edgeSpeed(-500, 100, 600), D.edgeSpeed(5000, 100, 600)], [-14, 14], 'never faster than the cap');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
