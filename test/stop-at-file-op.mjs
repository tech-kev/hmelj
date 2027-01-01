// Vorgeladen mit --import: beendet den Prozess hart vor der n-ten Dateiänderung.
// n steht in der Datei HMELJ_STOP_AT. Ohne sie geschieht nichts. Zum Nachzählen stehen die
// Schritte in HMELJ_STOP_AT.log. Gezählt wird nur, was geplante Mails und ihr Ergebnis betrifft.
import fs from 'node:fs';
const at = process.env.HMELJ_STOP_AT;
let armed = '', n = 0;
const step = (name, file) => {
  if (!/\/(scheduled|sends)(\/|$)/.test(String(file))) return;
  let want;
  try { want = fs.readFileSync(at, 'utf8'); } catch { armed = ''; return; }
  if (want !== armed) { armed = want; n = 0; }
  if (++n === Number(want.split(' ')[0])) process.kill(process.pid, 'SIGKILL');
  fs.appendFileSync(`${at}.log`, `${name}\n`);
};
for (const [where, names] of [[fs, ['renameSync', 'rmSync', 'unlinkSync', 'writeFileSync']], [fs.promises, ['open', 'rename', 'rm', 'readFile']]]) {
  for (const name of names) {
    const real = where[name];
    where[name] = (...a) => { step(name, a[0]); return real.apply(where, a); };
  }
}
