// Gerät: alles über adb. Keine Abhängigkeit außer adb selbst (und sharp für
// verkleinerte Screenshots).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function adbRaw(args, { timeout = 60000, quiet = false } = {}) {
  try { return execFileSync('adb', args, { maxBuffer: 1e8, timeout, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) {
    if (quiet) return Buffer.from(e.stdout || '');
    throw new Error(`adb ${args.join(' ').slice(0, 160)}: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
  }
}
export const adb = (...args) => adbRaw(args).toString();
export const sh = (cmd, opts) => adbRaw(['shell', cmd], opts).toString().replace(/\r/g, '').trim();
/** Wie sh, aber ein Fehlschlag ist egal. */
export const shq = (cmd) => sh(cmd, { quiet: true });

/** Wiederholt fn, bis etwas Wahres herauskommt. */
export async function until(what, fn, { timeout = 10000, every = 250 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; last = undefined; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`Zeitlimit (${timeout / 1000} s): ${what}${last ? ` – ${last.message}` : ''}`);
    await sleep(every);
  }
}

/* ---------------- Vorbereitung ---------------- */

let rooted = false;
export const isRoot = () => rooted;

export async function prepare() {
  adb('wait-for-device');
  await until('Boot', () => shq('getprop sys.boot_completed') === '1', { timeout: 120000, every: 1000 });
  adbRaw(['root'], { quiet: true });
  await sleep(1500);
  adb('wait-for-device');
  rooted = shq('id -u') === '0';
  for (const c of [
    'settings put global window_animation_scale 0', 'settings put global transition_animation_scale 0',
    'settings put global animator_duration_scale 0', 'settings put system accelerometer_rotation 0',
    'settings put system user_rotation 0', 'settings put secure show_ime_with_hard_keyboard 1',
    // Kein Einführungsfenster der Handschrifteingabe über der Tastatur.
    'settings put secure stylus_handwriting_enabled 0',
    'settings put system screen_off_timeout 1800000', 'svc power stayon true',
    'input keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard', 'logcat -G 8M', 'logcat -c',
  ]) shq(c);
  if (rooted) shq('setprop persist.sys.timezone Europe/Berlin');
  return { root: rooted, sdk: shq('getprop ro.build.version.sdk'), size: screenSize() };
}

/** Antwortet das Gerät noch? */
export const alive = () => adbRaw(['shell', 'echo ok'], { quiet: true, timeout: 15000 }).toString().trim() === 'ok';

/**
 * Abgestürzten Emulator neu starten (nur auf dem CI-Runner). Startet aus dem
 * Schnappschuss, also ohne App und mit Werkseinstellungen.
 */
export async function revive(logFile) {
  if (!process.env.CI) return false;
  adbRaw(['emu', 'kill'], { quiet: true, timeout: 10000 });
  await sleep(3000);
  let pids = '';
  try { pids = execFileSync('pgrep', ['-f', 'qemu-system']).toString(); } catch { /* schon weg */ }
  for (const p of pids.split('\n').filter(Boolean)) try { process.kill(+p, 'SIGKILL'); } catch { /* schon weg */ }
  await sleep(1000);
  const out = fs.openSync(logFile, 'a');
  spawn(path.join(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT, 'emulator/emulator'),
    ['-port', '5554', '-avd', process.env.E2E_AVD || 'test', ...(process.env.EMULATOR_OPTIONS || '-no-window').split(' ')],
    { detached: true, stdio: ['ignore', out, out] }).unref();
  try { await until('Emulator wieder da', alive, { timeout: 180000, every: 3000 }); return true; } catch { return false; }
}

export function screenSize() {
  const m = /Override size: (\d+)x(\d+)/.exec(shq('wm size')) || /(\d+)x(\d+)/.exec(shq('wm size'));
  return { w: +m[1], h: +m[2] };
}

/* ---------------- Bild ---------------- */

/** Screenshot, auf halbe Kantenlänge verkleinert (Artefakte bleiben klein). */
export async function screenshot(file) {
  const png = adbRaw(['exec-out', 'screencap', '-p']);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const { default: sharp } = await import('sharp');
    const img = sharp(png);
    const { width } = await img.metadata();
    await img.resize({ width: Math.round(width / 2) }).jpeg({ quality: 82 }).toFile(file);
  } catch { fs.writeFileSync(file, png); }
  return file;
}

/* ---------------- Eingabe ---------------- */

export const tap = (x, y) => sh(`input tap ${Math.round(x)} ${Math.round(y)}`);
export const longPress = (x, y, ms = 800) => sh(`input swipe ${Math.round(x)} ${Math.round(y)} ${Math.round(x)} ${Math.round(y)} ${ms}`);
export const swipe = (x1, y1, x2, y2, ms = 300) => sh(`input swipe ${[x1, y1, x2, y2].map(Math.round).join(' ')} ${ms}`);
export const key = (k) => sh(`input keyevent ${k}`);
export const back = () => key('KEYCODE_BACK');
export const home = () => key('KEYCODE_HOME');
/** Nur ASCII (Grenze von `input text`); Umlaute über WebPage#insertText. */
export const typeText = (t) => sh(`input text '${t.replace(/ /g, '%s').replace(/'/g, "'\\''")}'`);

let touchDevice;
function findTouchDevice() {
  if (touchDevice !== undefined) return touchDevice;
  touchDevice = null;
  let cur = null;
  for (const l of shq('getevent -lp').split('\n')) {
    const d = /^add device \d+: (\S+)/.exec(l);
    if (d) { cur = { path: d[1] }; continue; }
    const m = /ABS_MT_POSITION_([XY]).*max (\d+)/.exec(l);
    if (m && cur) { cur[m[1]] = +m[2]; if (cur.X && cur.Y && !touchDevice) touchDevice = cur; }
  }
  return touchDevice;
}

/**
 * Echte Zwei-Finger-Geste über das Eingabegerät des Emulators (braucht root,
 * Hochformat). `from`/`to` = Fingerabstand in Pixeln, Mitte bei x/y.
 */
export async function pinch(x, y, from, to, { steps = 16, ms = 400 } = {}) {
  const dev = rooted && findTouchDevice();
  if (!dev) throw new Error('Pinch braucht root und ein Multitouch-Gerät');
  const { w, h } = screenSize();
  const rx = (v) => Math.round(Math.max(0, Math.min(w - 1, v)) / w * dev.X);
  const ry = (v) => Math.round(Math.max(0, Math.min(h - 1, v)) / h * dev.Y);
  // struct input_event (64 Bit): 16 Byte Zeit, u16 type, u16 code, s32 value.
  const ev = (type, code, value) => { const b = Buffer.alloc(24); b.writeUInt16LE(type, 16); b.writeUInt16LE(code, 18); b.writeInt32LE(value, 20); return b; };
  const ABS = 3, KEY = 1, SLOT = 0x2f, TOUCH = 0x30, X = 0x35, Y = 0x36, ID = 0x39, PRESSURE = 0x3a, BTN_TOUCH = 0x14a;
  const syn = ev(0, 0, 0);
  const frames = [];
  for (let i = 0; i <= steps; i++) {
    const d = (from + (to - from) * (i / steps)) / 2;
    const f = [];
    for (const [slot, sign] of [[0, -1], [1, 1]]) {
      f.push(ev(ABS, SLOT, slot));
      if (i === 0) f.push(ev(ABS, ID, 100 + slot));
      f.push(ev(ABS, X, rx(x + sign * d * 0.6)), ev(ABS, Y, ry(y + sign * d * 0.8)), ev(ABS, TOUCH, 5), ev(ABS, PRESSURE, 1024));
    }
    if (i === 0) f.push(ev(KEY, BTN_TOUCH, 1));
    frames.push(Buffer.concat([...f, syn]));
  }
  frames.push(Buffer.concat([ev(ABS, SLOT, 0), ev(ABS, ID, -1), ev(ABS, SLOT, 1), ev(ABS, ID, -1), ev(KEY, BTN_TOUCH, 0), syn]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinch-'));
  frames.forEach((f, i) => fs.writeFileSync(path.join(dir, `f${String(i).padStart(3, '0')}`), f));
  shq('rm -rf /data/local/tmp/pinch');
  adb('push', dir, '/data/local/tmp/pinch');
  sh(`for f in /data/local/tmp/pinch/f*; do cat $f > ${dev.path}; sleep ${(ms / steps / 1000).toFixed(3)}; done`);
  fs.rmSync(dir, { recursive: true, force: true });
  await sleep(300);
}

/* ---------------- Native Ansichten (uiautomator) ---------------- */

const unxml = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function uiNodes() {
  let xml = '';
  for (let i = 0; i < 3 && !xml.includes('<node'); i++) {
    shq('rm -f /data/local/tmp/ui.xml; uiautomator dump /data/local/tmp/ui.xml');
    xml = shq('cat /data/local/tmp/ui.xml');
  }
  return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) => {
    const a = Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((x) => [x[1], unxml(x[2])]));
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds || '') || [0, 0, 0, 0, 0];
    return { text: a.text, desc: a['content-desc'], id: a['resource-id'] || '', cls: a.class, pkg: a.package, checked: a.checked === 'true', enabled: a.enabled === 'true', focused: a.focused === 'true', x1: +b[1], y1: +b[2], x2: +b[3], y2: +b[4] };
  });
}
const hit = (want, have) => (want instanceof RegExp ? want.test(have || '') : (have || '') === want);
export const uiMatch = (q) => (n) => (q.id === undefined || n.id.split('/').pop() === q.id)
  && (q.text === undefined || hit(q.text, n.text)) && (q.desc === undefined || hit(q.desc, n.desc))
  && (q.pkg === undefined || hit(q.pkg, n.pkg)) && (q.cls === undefined || hit(q.cls, n.cls));
export const uiFind = (q) => uiNodes().find(uiMatch(q)) || null;
const show = (q) => Object.entries(q).map(([k, v]) => `${k}=${v}`).join(' ');
export const uiWait = (q, opts) => until(`Ansicht ${show(q)}`, () => uiFind(q), { timeout: 12000, every: 300, ...opts });
export async function uiTap(q, opts) {
  const n = await uiWait(q, opts);
  tap((n.x1 + n.x2) / 2, (n.y1 + n.y2) / 2);
  return n;
}
/** Text eines nativen Eingabefelds ersetzen. */
export async function uiType(q, text) {
  const n = await uiTap(q);
  await sleep(400);
  key('KEYCODE_MOVE_END');
  const len = (uiFind(q)?.text || n.text || '').length;
  if (len) sh(`input keyevent ${Array(len + 2).fill('KEYCODE_DEL').join(' ')}`);
  typeText(text);
  await sleep(300);
}

/* ---------------- Fenster, Tastatur, Zustand ---------------- */

export function topActivity() {
  const m = /(?:topResumedActivity|mResumedActivity|ResumedActivity)[=:]\s*(?:ActivityRecord\{\S+ \S+ )?([\w.]+\/[\w.$]+)/.exec(shq('dumpsys activity activities'));
  return m ? m[1] : '';
}
/** Die zuletzt mit ACTION_VIEW verschickte Adresse samt Empfänger (aus dem logcat). */
export function lastView() {
  const m = [...shq('logcat -d -s ActivityTaskManager:I').matchAll(/START u0 \{act=android\.intent\.action\.VIEW dat=(\S+).*?(?:cmp=(\S+?))?[ }]/g)].at(-1);
  return m ? { data: m[1], to: /cmp=(\S+?)[ }]/.exec(m[0])?.[1] || '' } : { data: '', to: '' };
}
export function imeState() {
  const d = shq('dumpsys window InputMethod; dumpsys input_method');
  const shown = /mInputShown=true/.test(d);
  const f = /type=ime[^\n]*?frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\][^\n]*visible=true/.exec(shq('dumpsys window'));
  return { shown, top: f && +f[4] > +f[2] ? +f[2] : null };
}
export const waitIme = (want, timeout = 8000) => until(`Tastatur ${want ? 'sichtbar' : 'weg'}`, () => imeState().shown === want, { timeout });

/** Lage einer Ansicht aus der View-Hierarchie der App (schneller als uiautomator). */
export function viewBounds(pkg, re) {
  const d = shq(`dumpsys activity ${pkg}/com.hmelj.app.MainActivity`);
  const stack = [];
  let found = null;
  let inTree = false;
  for (const l of d.split('\n')) {
    if (/View Hierarchy:/.test(l)) { inTree = true; continue; }
    if (!inTree) continue;
    const m = /^(\s*)(\S.*?)\{.*? (-?\d+),(-?\d+)-(-?\d+),(-?\d+)/.exec(l);
    if (!m) { if (stack.length && !/\{/.test(l)) break; continue; }
    const ind = m[1].length;
    while (stack.length && stack.at(-1).ind >= ind) stack.pop();
    const p = stack.at(-1) || { x: 0, y: 0 };
    const v = { ind, x: p.x + +m[3], y: p.y + +m[4], w: +m[5] - +m[3], h: +m[6] - +m[4] };
    stack.push(v);
    if (re.test(l) && v.w > 0) { found = v; break; }
  }
  return found;
}

/* ---------------- Umgebung umschalten ---------------- */

export const night = (on) => shq(`cmd uimode night ${on ? 'yes' : 'no'}`);
export const rotate = (r) => shq(`settings put system accelerometer_rotation 0; settings put system user_rotation ${r}`);
export async function network(on) {
  shq(`cmd connectivity airplane-mode ${on ? 'disable' : 'enable'}`);
  const up = () => /Active default network: (\d+)/.test(shq('dumpsys connectivity'));
  await until(`Netz ${on ? 'an' : 'aus'}`, () => up() === on, { timeout: 40000, every: 500 });
}
export const isAirplane = () => shq('settings get global airplane_mode_on') === '1';

/* ---------------- Benachrichtigungen ---------------- */

export function notifications(pkg) {
  const d = shq('dumpsys notification --noredact');
  const seen = new Set(); // dieselbe steht in mehreren Listen des Abzugs
  return d.split(/(?=NotificationRecord\()/).slice(1).filter((b) => {
    const key = /\bkey=(\S+?)[: )]/.exec(b)?.[1] || b.slice(0, 200);
    if (!b.slice(0, 200).includes(`pkg=${pkg}`) || !/android\.title=/.test(b) || seen.has(key)) return false;
    return seen.add(key);
  }).map((b) => {
    const s = (k) => (new RegExp(`${k}=(?:String|SpannableString) \\(([\\s\\S]*?)\\)\\n`).exec(b) || [])[1] || '';
    return {
      id: /\bid=(-?\d+)/.exec(b)?.[1], channel: /channel=(\S+?)[ ,)]/.exec(b)?.[1] || '',
      title: s('android.title'), text: s('android.text'),
      ongoing: /flags=\S*(ONGOING|FOREGROUND)/.test(b),
      actions: [...b.matchAll(/^\s*\[\d+\] "([^"]*)" ->/gm)].map((m) => m[1]),
    };
  });
}
export async function openShade() { shq('cmd statusbar expand-notifications'); await sleep(1200); }
export async function closeShade() { shq('cmd statusbar collapse'); await sleep(800); }

/* ---------------- App ---------------- */

export function install(apk) { return adb('install', '-r', '-g', apk); }
export const pidOf = (pkg) => shq(`pidof ${pkg}`).split(' ')[0] || '';
export const start = (pkg, activity) => shq(`am start -W -n ${pkg}/${activity}`);
export const stop = (pkg) => shq(`am force-stop ${pkg}`);
/** Datei im privaten Bereich der App lesen/schreiben (Debug-Build). */
export const runAs = (pkg, cmd) => shq(`run-as ${pkg} sh -c '${cmd}'`);
export const crashes = (pkg) => shq('logcat -d -b crash').split('\n').filter(Boolean).join('\n').includes(pkg) ? shq('logcat -d -b crash') : '';
