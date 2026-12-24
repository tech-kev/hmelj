// Which messages a filter catches (server/filters.js#matches). Above all: a
// rule nobody filled in must not catch — and move, or delete — everything.
//
//   node test/filter-match-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DATA_DIR = process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-match-'));
process.env.HMELJ_SECRET ||= 'test-secret';
const { matches } = await import('../server/filters.js');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const msg = {
  subject: 'Größe Übersicht', size: 7.3 * 1024, date: '2026-12-20T12:00:00Z',
  from: { name: 'Jörg Müller', address: 'Joerg@Extern.example' },
  to: [{ name: '', address: 'ich@firma.example' }, { name: 'Bea', address: 'bea@firma.example' }],
};
const rule = (field, op, value) => ({ field, op, value });
const hit = (rules, match = 'all', text = 'Der Schlüsselbund') => matches(msg, { match, rules }, text);

console.log('nothing filled in');
for (const f of ['subject', 'from', 'to', 'content']) for (const v of ['', '   ', undefined]) ok(!hit([rule(f, 'contains', v)]), `${f} contains ${JSON.stringify(v)}: no`);
ok(!hit([]) && !hit([], 'any'), 'no rules at all: no');
ok(hit([], 'always'), '"all messages" needs none');
ok(hit([rule('subject', 'contains', 'größe'), rule('from', 'contains', '')]), 'an empty row beside a real rule is ignored');
ok(!hit([rule('subject', 'contains', 'nein'), rule('from', 'contains', '')], 'any'), 'also with "at least one"');
ok(!hit([rule('size', 'greater', '')]) && !hit([rule('date', 'less', '')]), 'size and date without a value: no');

console.log('exactly this person');
for (const v of ['joerg@extern.example', 'Jörg Müller', 'Jörg Müller <joerg@extern.example>', ' JOERG@extern.example ']) ok(hit([rule('from', 'is', v)]), `from is "${v}"`);
ok(!hit([rule('from', 'is', 'joerg')]) && !hit([rule('from', 'is', '')]), 'a part of it, or nothing, is not');
ok(hit([rule('to', 'is', 'bea@firma.example')]) && !hit([rule('to', 'is', 'firma.example')]), 'any one recipient');

console.log('size and text');
ok(hit([rule('size', 'is', '7')]) && !hit([rule('size', 'is', '8')]), 'size in whole KB');
ok(!hit([rule('content', 'notContains', 'x')], 'all', null), 'a text that could not be read does not "not contain" anything');
ok(hit([rule('content', 'notContains', 'x')], 'all', ''), 'an empty one does');

fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
