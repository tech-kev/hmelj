// Eine Identität ohne brauchbare Adresse kann nicht senden. PUT /api/identities
// nimmt sie deshalb nicht an; schon Gespeichertes blockiert das Speichern nicht.
//   node test/identity-address-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hmelj-identity-'));
const { invalidRecipients } = await import('../server/smtpClient.js');
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`  ✓ ${m}`); } else { failed++; console.error(`  ✗ ${m}`); } };

const src = fs.readFileSync(fileURLToPath(new URL('../server/index.js', import.meta.url)), 'utf8');
const body = /app\.put\('\/api\/identities', (\(req, res\) => \{[\s\S]*?\n\})\);/.exec(src);
ok(body, 'die Route ist noch da');
const stored = [{ id: 'a', accountId: 'k', email: 'alex@privat.example', replyTo: '' }, { id: 'alt', accountId: 'k', email: 'nur-name', replyTo: '' }];
// eslint-disable-next-line no-new-func
const route = new Function('store', 'invalidRecipients', `return ${body[1]}`)({ getIdentities: () => stored, saveIdentities: (l) => l }, invalidRecipients);
const put = (list) => { let status = 200, out; route({ body: list }, { status(s) { status = s; return this; }, json(o) { out = o; } }); return { status, out }; };
const a = (o) => ({ ...stored[0], ...o });

ok(put(stored).status === 200, 'Unverändertes wird gespeichert, auch der alte Eintrag ohne @');
ok(put([a({ email: 'alias+x@privat.example' })]).status === 200, 'gültige Adresse');
for (const email of ['kein-at', 'a b@x.example', '@x.example']) ok(put([a({ email })]).status === 400, `abgelehnt: ${email}`);
ok(put([a({ email: '' })]).status === 400, 'leere Adresse abgelehnt');
ok(put([a({}), { id: 'neu', accountId: 'k', email: '' }]).status === 400, 'neue Identität ohne Adresse abgelehnt');
ok(put([a({ replyTo: 'quatsch' })]).status === 400, 'ungültige Antwortadresse abgelehnt');
ok(put([a({ replyTo: 'antwort@privat.example' })]).status === 200, 'gültige Antwortadresse');
ok(put([{ id: 'leer', email: '' }]).status === 200, 'Platzhalter ohne Konto bleibt möglich');
console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
