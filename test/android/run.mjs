// Ende-zu-Ende-Test der Android-App auf einem laufenden Emulator/Gerät.
//
//   node test/android/run.mjs [--sections liste,antworten] [--apk PFAD] [--out ORDNER] [--list]
//
// Startet die Mock-Instanz, installiert die Debug-APK, führt die Abschnitte aus
// test/android/sections/ der Reihe nach aus (Dateiname = Reihenfolge) und legt
// Screenshots, logcat, results.json und summary.md in --out ab. Ein Fehler
// beendet höchstens seinen Abschnitt. Rückgabewert 1, sobald etwas FAIL ist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import * as device from './lib/device.mjs';
import * as cdp from './lib/cdp.mjs';
import * as S from './selectors.mjs';
import { App } from './lib/app.mjs';
import { startEnv, URLS, LOGIN } from './lib/env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : (process.argv[i + 1] ?? true); };
process.chdir(ROOT);

const files = fs.readdirSync(path.join(HERE, 'sections')).filter((f) => f.endsWith('.mjs')).sort();
const all = [];
for (const f of files) all.push({ file: f, id: f.replace(/^\d+-|\.mjs$/g, ''), ...(await import(pathToFileURL(path.join(HERE, 'sections', f)))).default });
if (process.argv.includes('--list')) { for (const s of all) console.log(s.id.padEnd(24), s.title); process.exit(0); }
const want = String(arg('sections', process.env.E2E_SECTIONS || '')).split(',').map((s) => s.trim()).filter(Boolean);
const bad = want.filter((w) => !all.some((s) => s.id === w));
if (bad.length) { console.error(`Unbekannte Abschnitte: ${bad.join(', ')} (vorhanden: ${all.map((s) => s.id).join(', ')})`); process.exit(2); }
// --shard 2/3: nur jeder dritte Abschnitt, damit mehrere Runner sich die Suite teilen.
const [shard, shards] = String(arg('shard', '1/1')).split('/').map(Number);
const sections = (want.length ? all.filter((s) => want.includes(s.id)) : all).filter((_, i) => i % shards === shard - 1);
if (!sections.length) { console.log('Kein Abschnitt für diesen Teil'); process.exit(0); }

const OUT = path.resolve(arg('out', 'e2e-out'));
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
process.env.E2E_OUT = OUT;

class Skip extends Error {}
const results = [];
const t0 = Date.now();

const apkDir = 'Android/app/build/outputs/apk/debug';
const apk = arg('apk', null) || path.join(apkDir, fs.readdirSync(apkDir).find((f) => f.endsWith('.apk')));
const info = {};
let logcat;
async function setupDevice({ installed = false } = {}) {
  Object.assign(info, await device.prepare());
  if (!installed) device.install(apk);
  info.chrome = cdp.prepareChrome();
  info.webview = device.shq('dumpsys webviewupdate').match(/Current WebView package[^:]*: (.*)/)?.[1];
  logcat?.kill();
  logcat = spawn('adb', ['logcat', '-v', 'time'], { stdio: ['ignore', fs.openSync(path.join(OUT, 'logcat.txt'), 'a'), 'ignore'] });
}
await setupDevice();
console.log('Gerät', JSON.stringify(info), 'APK', path.basename(apk));
const env = await startEnv({ logFile: path.join(OUT, 'mock.log') });
const app = new App(S.PKG_DEBUG);

for (const sec of sections) {
  const n = all.indexOf(sec);
  let r = await runSection(n, sec, 1);
  // Stirbt der Emulator selbst, sagt das nichts über die App: neu starten, Abschnitt einmal wiederholen.
  if (!device.alive()) {
    console.log('  Emulator antwortet nicht mehr, Neustart …');
    app.web.drop(); app.fresh = true;
    const last = r.steps.filter((s) => s.shot).at(-1)?.name;
    if (await device.revive(path.join(OUT, 'emulator.log'))) {
      await setupDevice();
      r = await runSection(n, sec, 2);
    }
    const back = device.alive();
    r.steps.unshift({ name: 'Emulator abgestürzt', status: back ? 'INFO' : 'FAIL', detail: `im ersten Versuch, zuletzt fotografiert: ${last || '–'}`, shot: null, t: 0 });
    if (!back) r.status = 'FAIL';
  }
  results.push(r);
  await contactSheet(sec.id, n, r.steps).catch((e) => console.log('Übersicht:', e.message));
  write();
  if (!device.alive()) { console.log('Emulator endgültig weg, Abbruch'); break; }
}

await env.stop();
logcat.kill();
write();
const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\n${results.filter((r) => r.status === 'PASS').length} PASS, ${failed.length} FAIL, ${results.filter((r) => r.status === 'SKIP').length} SKIP von ${sections.length} in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(failed.length ? 1 : 0);

async function runSection(n, sec, attempt) {
  const steps = [];
  const started = Date.now();
  let shotNo = 0;
  const shot = async (name) => {
    const f = `shots/${String(n + 1).padStart(2, '0')}-${sec.id}-${attempt > 1 ? 'v2-' : ''}${String(++shotNo).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9äöüß]+/g, '-').slice(0, 48)}.jpg`;
    try { await device.screenshot(path.join(OUT, f)); return f; } catch { return null; }
  };
  const record = async (status, name, detail, noShot) => {
    const s = { name, status, detail: detail || '', shot: noShot ? null : await shot(name), t: Math.round((Date.now() - started) / 100) / 10 };
    steps.push(s);
    console.log(`  ${status.padEnd(4)} ${s.t}s ${name}${detail ? ` – ${detail}` : ''}`);
    return status === 'PASS';
  };
  const t = {
    /** Gerät neu starten; die App bleibt installiert und wird nicht geöffnet. */
    async reboot() {
      device.shq('svc power reboot'); await device.sleep(8000);
      await device.until('Gerät wieder da', device.alive, { timeout: 180000, every: 2000 });
      await setupDevice({ installed: true });
    },
    app, env, web: app.web, device, cdp, S, URLS, LOGIN, sleep: device.sleep, until: device.until, info, shot,
    /** Ein Prüfschritt. fn wirft = FAIL; gibt fn einen Text zurück, steht er als Einzelheit dabei. */
    async step(name, fn) {
      try { const r = await fn(); return await record('PASS', name, typeof r === 'string' ? r : ''); }
      catch (e) { if (e instanceof Skip) { await record('SKIP', name, e.message, true); return false; } return record('FAIL', name, e.message); }
    },
    /** Wie step, aber ein Fehlschlag beendet den Abschnitt. */
    async must(name, fn) { if (!await t.step(name, fn)) throw new Error(`abgebrochen nach „${name}“`); },
    /** Beobachtung ohne Bewertung. */
    note: (name, detail) => record('INFO', name, detail),
    skip: (why) => { throw new Skip(why); },
    assert(cond, msg) { if (!cond) throw new Error(msg); },
    equal(a, b, msg = '') { if (a !== b) throw new Error(`${msg || 'Wert'}: erwartet ${JSON.stringify(b)}, war ${JSON.stringify(a)}`); },
  };
  console.log(`\n== ${sections.indexOf(sec) + 1}/${sections.length} ${sec.id}: ${sec.title}`);
  device.shq(`log -t E2E "Abschnitt ${sec.id}"`);
  device.shq('logcat -b crash -c');
  try {
    // Vorbereitete Abschnitte laufen erst, wenn ihr Eintrag in selectors.mjs#NEXT steht.
    if (sec.next && !S.NEXT[sec.next] && !process.env.E2E_NEXT) throw new Skip(`Funktion fehlt in diesem Stand (NEXT.${sec.next})`);
    // Gemeinsamer Ausgangszustand: Hochformat, hell, Netz und Server da.
    await device.closeShade();
    device.rotate(0); device.night(false);
    if (device.isAirplane()) await device.network(true);
    await env.http.up(); await env.https.up();
    app.web.takeLogs();
    if (sec.start === 'list') await t.must('Ausgangslage: Liste', () => app.toList());
    else if (sec.start === 'login') await t.must('Ausgangslage: Anmeldeseite', () => app.toLogin());
    else if (sec.start === 'fresh') app.reset(sec);
    if (sec.start !== 'list') app.fresh = true;
    await sec.run(t);
  } catch (e) {
    app.fresh = true; // der nächste Abschnitt fängt ganz von vorn an
    if (e instanceof Skip) await record('SKIP', 'Abschnitt übersprungen', e.message, true);
    else if (!/^abgebrochen nach/.test(e.message)) await record('FAIL', 'Abschnitt abgebrochen', e.stack.split('\n').slice(0, 3).join(' '));
  }
  if (sec.leavesState) app.fresh = true;
  const crash = device.crashes(app.pkg);
  if (crash) { app.fresh = true; fs.writeFileSync(path.join(OUT, `crash-${sec.id}.txt`), crash); await record('FAIL', 'App-Absturz', crash.split('\n').slice(0, 6).join(' ').slice(0, 500), true); }
  const logs = [...new Set(app.web.takeLogs())];
  const status = steps.some((s) => s.status === 'FAIL') ? 'FAIL' : steps.some((s) => s.status === 'PASS') ? 'PASS' : 'SKIP';
  return { id: sec.id, title: sec.title, status, seconds: Math.round((Date.now() - started) / 1000), steps, pageLogs: logs };
}

function write() {
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ commit: process.env.GITHUB_SHA || null, device: info, seconds: Math.round((Date.now() - t0) / 1000), sections: results }, null, 1));
  const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ').replace(/</g, '&lt;').slice(0, 300);
  const md = ['## Android E2E', '', '| Abschnitt | Ergebnis | s | Auffällig |', '|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.status} | ${r.seconds} | ${esc(r.steps.filter((s) => s.status === 'FAIL').map((s) => `${s.name}: ${s.detail}`).join(' · ') || r.steps.filter((s) => s.status === 'SKIP').map((s) => s.detail).join(' · '))} |`),
    '', ...results.flatMap((r) => [`<details><summary>${r.status} ${r.title}</summary>`, '', ...r.steps.map((s) => `- ${s.status} ${esc(s.name)}${s.detail ? ` – ${esc(s.detail)}` : ''}`), ...(r.pageLogs.length ? ['', 'Meldungen der Seite:', ...r.pageLogs.slice(0, 10).map((l) => `- \`${esc(l).replace(/`/g, "'")}\``)] : []), '', '</details>', ''])].join('\n');
  fs.writeFileSync(path.join(OUT, 'summary.md'), md);
}

/** Alle Screenshots eines Abschnitts auf einem Blatt: sheets/NN-id.jpg */
async function contactSheet(id, n, steps) {
  const shots = steps.filter((s) => s.shot);
  if (!shots.length) return;
  const { default: sharp } = await import('sharp');
  const W = 270, H = 600, LABEL = 34, COLS = Math.min(6, shots.length), GAP = 8;
  const rows = Math.ceil(shots.length / COLS);
  const color = { PASS: '#1b7f3b', FAIL: '#c62828', INFO: '#555', SKIP: '#999' };
  const parts = [];
  for (const [i, s] of shots.entries()) {
    const left = (i % COLS) * (W + GAP), top = Math.floor(i / COLS) * (H + LABEL + GAP);
    const label = `${i + 1} ${s.status} ${s.name}`.slice(0, 42).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    parts.push({ input: Buffer.from(`<svg width="${W}" height="${LABEL}"><rect width="100%" height="100%" fill="${color[s.status]}"/><text x="6" y="22" font-size="13" font-family="sans-serif" fill="#fff">${label}</text></svg>`), left, top });
    parts.push({ input: await sharp(path.join(OUT, s.shot)).resize({ width: W, height: H, fit: 'contain', background: '#ccc' }).toBuffer(), left, top: top + LABEL });
  }
  fs.mkdirSync(path.join(OUT, 'sheets'), { recursive: true });
  await sharp({ create: { width: COLS * (W + GAP), height: rows * (H + LABEL + GAP), channels: 3, background: '#fff' } }).composite(parts).jpeg({ quality: 80 }).toFile(path.join(OUT, 'sheets', `${String(n + 1).padStart(2, '0')}-${id}.jpg`));
}
