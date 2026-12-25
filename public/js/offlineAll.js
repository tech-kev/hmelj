// Hmelj — one mail account, kept whole on this device.
//
// offline.js keeps the newest N messages of every account, slowly and unasked.
// This is the other thing: somebody pressed a button, wants ALL of an account
// here, and is watching a number go up. Chosen per account and per device, and
// lasting: afterwards new mail is added by itself, and none of the ordinary
// limits (messages per account, storage limit) apply to that account.
//
// One pass over an account has two halves.
//
//   listing — for each folder the server names every id it holds, and that is
//             compared with the rows saved here. Missing rows are fetched, rows
//             of messages that are gone are dropped with their bodies.
//   bodies  — every row without a saved body, newest first.
//
// Nothing about the progress has to be remembered for that: what is missing is
// read off what is there. A pass that is stopped anywhere, by a pause, a closed
// app, a lost connection or a full disk, simply goes on from what it saved.
//
// What IS written down, in one `meta` record per account, is that the account is
// kept whole, whether that is paused, and the figures the Settings page shows.
// Deleting that record is what ends it all: every write here is made in one
// transaction with a look at it (offlineDb.js#commit), so after logging out
// nothing still on its way ends up on the device.
//
// It runs in the page and therefore only while Hmelj is open.
/* global Offline, OfflineDb, API */
const OfflineAll = (() => {
  const ROWS_BATCH = 200;       // list rows per request
  const IDS_BATCH = 1000;       // when only the ids are asked for (labels)
  const BODY_BATCH = 10;
  // Faster than offline.js, for the same reasons not flat out: each body is one
  // read on the mail server and a message parsed on ours, one after the other.
  // The server puts these requests behind whoever is waiting at a screen, and the
  // pause grows with the time it needed, so a slow one gets longer breaks.
  const PAUSE_MIN_MS = 100;
  const PAUSE_MAX_MS = 2000;
  const QUIET_MS = 700;         // since the app last asked for something itself
  const QUIET_MAX_WAIT_MS = 5000;
  const TIMEOUT_MS = 60000;
  const RETRY_MS = [5000, 15000, 60000, 5 * 60000];
  const CHECK_EVERY_MS = 10 * 60000;
  const INBOX_EVERY_MS = 60 * 60000;
  const FOLDER_EVERY_MS = 24 * 3600000;
  const LEASE_MS = 25000;       // one tab at a time does this
  const RESERVE = 50 * 1024 * 1024; // left free: the outbox needs room as well
  const METERED_MAX = 100;      // more than that waits for wifi
  const GUESS_BYTES = 60 * 1024;

  const listeners = [];
  let tell = () => {};          // (account, 'done' | 'space'), for somebody who is elsewhere in the app
  let running = false;
  let timer = null;
  let attempts = new Map();     // account -> failures in a row
  // Survives a reload, so that the tab's own lease does not lock it out.
  const me = (() => {
    const fresh = Math.random().toString(36).slice(2);
    try {
      const had = sessionStorage.getItem('hmelj-offline-tab');
      if (!had) sessionStorage.setItem('hmelj-offline-tab', fresh);
      return had || fresh;
    } catch { return fresh; }
  })();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const enc = encodeURIComponent;
  const online = () => window.Connection?.isOnline?.() !== false;
  const onChange = (fn) => { listeners.push(fn); };
  const emit = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error('offline listener failed', e); } } };

  /** Mobile data, or a device told to save data: nothing big goes over that
   *  unless it was agreed to. */
  function metered() {
    return Offline.saveDataOn() || navigator.connection?.type === 'cellular';
  }

  /* ---------- the record ---------- */

  const states = () => Offline.wholeAccounts();
  async function patch(account, change) {
    const next = await OfflineDb.update('meta', Offline.wholeKey(account), change);
    emit();
    return next;
  }

  /** Keep this account whole from now on. */
  async function start(account) {
    const key = Offline.wholeKey(account);
    const ok = await OfflineDb.put('meta', {
      key, user: Offline.currentUser(), account, since: Date.now(),
      open: true,          // not everything is here yet
      wanted: true,        // somebody pressed the button and is owed an answer
      paused: null,        // 'user' | 'space'
      wait: null,          // why it is standing still by itself: 'offline' | 'server' | 'wifi'
      metered: metered(),  // was agreed to on mobile data
      listed: false, phase: 'list', done: 0, total: 0, bytes: 0, failed: 0, lost: 0, folders: {}, checkAt: 0, retryAt: 0,
    });
    if (ok === null) return tell(account, 'space'); // not even this could be written
    OfflineDb.requestPersistence();
    emit();
    schedule(0);
  }

  const pause = (account) => patch(account, { paused: 'user', wait: null });

  async function resume(account) {
    attempts.delete(account);
    await patch(account, { paused: null, wait: null, retryAt: 0, checkAt: 0, metered: metered() });
    schedule(0);
  }

  /** Back to the newest ones only. Everything else of it leaves the device. */
  async function stop(account) {
    await OfflineDb.del('meta', Offline.wholeKey(account));
    await Offline.trim(account, Offline.deviceSettings().offlineMessages);
    await OfflineDb.evictTo(Offline.deviceSettings().offlineMaxMb * 1024 * 1024, new Set((await states()).keys()));
    emit();
  }

  /* ---------- figures ---------- */

  /** How many messages an account has, as far as its folders have been counted.
   *  Null when not even that is known. */
  async function countOf(account, opts) {
    const list = copied(await folders(account, opts));
    return list.length ? list.filter((f) => f.deviceCopy === 'own').reduce((n, f) => n + (f.total || 0), 0) : null;
  }

  /** What is saved of one account: { bodies, bytes }. */
  async function savedOf(account) {
    const rows = await OfflineDb.getAllByPrefix('bodyIndex', OfflineDb.k(Offline.currentUser(), account, ''));
    return { bodies: rows.length, bytes: rows.reduce((n, r) => n + (r.bytes || 0), 0) };
  }

  /** What saving all of it will roughly take: as much per message as the ones
   *  saved so far, the account's own if there are enough of them. */
  async function estimate(account) {
    const u = await Offline.usage();
    const total = await countOf(account);
    const own = u.accounts[account] || { bodies: 0, bytes: 0 };
    const from = own.bodies >= 20 ? own : u.counts.bodies >= 20 ? { bodies: u.counts.bodies, bytes: u.bytes } : null;
    const each = from ? from.bytes / from.bodies : GUESS_BYTES;
    return {
      total, bytes: Math.max(0, (total || 0) - own.bodies) * each,
      free: u.quota === null ? null : Math.max(0, u.quota - (u.used || 0)),
      metered: metered(),
    };
  }

  /* ---------- asking the server ---------- */

  /** `why` it did not work: 'offline', 'server', 'renumbered', or 'folder' for an
   *  answer about this one folder. */
  const trouble = (why) => Object.assign(new Error(why), { why });

  async function ask(method, url, body) {
    try {
      return await API[method](...(body ? [url, body] : [url]), { background: true, timeoutMs: TIMEOUT_MS });
    } catch (e) {
      if (e?.status === 409) throw trouble('renumbered');
      if (e?.offline) throw trouble(online() ? 'server' : 'offline');
      throw trouble(e?.status ? 'folder' : 'server');
    }
  }

  const folders = (account, { background = true } = {}) =>
    API.get(`/api/folders?account=${enc(account)}`, { background, timeoutMs: TIMEOUT_MS });
  /** The folders that are kept, those that hold the messages before those that
   *  only show them again (server/scope.js#deviceCopyScope). */
  const copied = (list) => (Array.isArray(list) ? list : []).filter((f) => f.deviceCopy)
    .sort((a, b) => (a.deviceCopy === 'label') - (b.deviceCopy === 'label') || (b.path === 'INBOX') - (a.path === 'INBOX'));
  const route = (account, folder, what) => `/api/messages/${enc(folder)}/${what}?account=${enc(account)}`;

  /* ---------- the run ---------- */

  /** Asked before every request. Throws when this pass has to end here. */
  async function goOn(account) {
    if (!Offline.enabled()) throw trouble('stopped');
    const s = await OfflineDb.get('meta', Offline.wholeKey(account));
    if (!s || s.paused || !await lease()) throw trouble('stopped');
    if (!online()) throw trouble('offline');
    const until = Date.now() + QUIET_MAX_WAIT_MS;
    while (Date.now() < until && Date.now() - (API.lastUserRequestAt || 0) < QUIET_MS) await sleep(150);
    return s;
  }

  const leaseKey = () => OfflineDb.k('whole-lease', Offline.currentUser());
  async function lease() {
    const got = await OfflineDb.claim('meta', leaseKey(), me, LEASE_MS);
    if (got !== null) return !!got;
    await OfflineDb.put('meta', { key: leaseKey(), claimedBy: me, claimedAt: Date.now() });
    return true;
  }
  const release = () => OfflineDb.update('meta', leaseKey(), { claimedAt: 0 });

  /** A write that found no room, or found the account no longer kept whole. */
  function wrote(result) {
    if (result === 'full') throw trouble('space');
    if (result === 'gone') throw trouble('stopped');
    if (result !== 'ok') throw trouble('server'); // the database said no: try again later
  }

  async function checkRoom() {
    const { quota, used } = await OfflineDb.room();
    if (quota !== null && quota - (used || 0) < RESERVE) throw trouble('space');
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; run(); }, ms);
  }

  /** The ordinary background pass is through: has anything changed? */
  async function check() {
    if (document.hidden) return;
    for (const s of (await states()).values()) if (!s.open && !s.paused) await patch(s.account, { checkAt: 0 });
    schedule(0);
  }

  async function run() {
    if (running || !await Offline.usable() || !online()) return;
    running = true;
    let beat = null;
    let next = null;
    try {
      while (await Offline.usable() && online()) {
        const known = await Offline.accountsForPrefetch();
        const all = [...(await states()).values()];
        // The account itself was removed: nothing of it stays behind.
        for (const s of all) if (known.length && !known.some((a) => a.id === s.account)) { await OfflineDb.del('meta', s.key); await Offline.trim(s.account, 0); }
        const due = all.filter((s) => !s.paused && (s.open || !document.hidden) && known.some((a) => a.id === s.account && !a.disabled));
        const at = (s) => Math.max(s.retryAt || 0, s.open ? 0 : s.checkAt || 0);
        const now = due.find((s) => at(s) <= Date.now());
        if (!now) { next = due.length ? Math.min(...due.map(at)) - Date.now() : null; break; }
        if (!await lease()) { next = LEASE_MS; break; }
        beat ||= setInterval(lease, LEASE_MS / 3);
        const t0 = Date.now();
        if (!await pass(now)) break;
        // Whatever went wrong, even with writing it down: never round and round.
        if (Date.now() - t0 < 1000) await sleep(1000);
      }
    } catch (e) {
      console.warn('offline: saving a whole account stopped', e);
      next = RETRY_MS.at(-1);
    } finally {
      clearInterval(beat);
      if (beat) await release();
      running = false;
      emit();
    }
    if (next !== null) schedule(Math.max(1000, next));
  }

  /** One account, once through. False when there is no point in going on with the
   *  others either. */
  async function pass(state) {
    const account = state.account;
    try {
      const files = !!Offline.deviceSettings().offlineAttachments;
      const changed = await list(account);
      // Nothing moved since the last pass got to its end: that is the usual answer,
      // and it must not cost a look at every message each time.
      const failed = changed || state.open || state.failed || state.files !== files ? await bodies(account) : 0;
      attempts.delete(account);
      const was = await patch(account, { open: false, phase: null, wait: null, failed, files, checkAt: Date.now() + CHECK_EVERY_MS, retryAt: 0 });
      if (was?.wanted) { await patch(account, { wanted: false }); if (!failed && !was.lost) tell(account, 'done'); }
      return true;
    } catch (e) {
      if (e?.why === 'stopped') return true;
      if (e?.why === 'space') { await patch(account, { paused: 'space', wait: null }); tell(account, 'space'); return false; }
      if (e?.why === 'wifi') { await patch(account, { open: true, wait: 'wifi', retryAt: Date.now() + CHECK_EVERY_MS }); return true; }
      if (e?.why === 'offline') { await patch(account, { wait: 'offline' }); return false; }
      const n = attempts.get(account) || 0;
      attempts.set(account, n + 1);
      if (!e?.why) console.warn('offline: saving a whole account failed', e);
      await patch(account, { wait: 'server', retryAt: Date.now() + RETRY_MS[Math.min(n, RETRY_MS.length - 1)] });
      return true;
    }
  }

  /** The first half. A folder whose figures have not moved is left alone, except
   *  that each is compared once a day: one message in and one out looks the same.
   *  Answers whether anything was compared. */
  async function list(account) {
    const state = await goOn(account);
    if (state.open && metered() && !state.metered) throw trouble('wifi');
    let got = null;
    try { got = await folders(account); } catch { /* below */ }
    // With nobody answering, api.js hands out the copy saved here instead.
    if (!got || got._cachedAt) throw trouble(online() ? 'server' : 'offline');
    const kept = copied(got);
    if (!kept.some((f) => f.path === 'INBOX')) throw trouble('server'); // not a folder list to draw conclusions from
    const seen = { ...state.folders };
    let gone = false;
    for (const path of Object.keys(seen)) {
      if (kept.some((f) => f.path === path)) continue;
      await Offline.forgetFolder(account, path);
      delete seen[path];
      gone = true;
    }
    const labels = kept.some((f) => f.deviceCopy === 'label');
    const expected = kept.reduce((n, f) => n + (f.total || 0), 0);
    let through = 0;
    let lost = 0;
    let changed = gone || !state.listed;
    for (const f of kept) {
      const was = seen[f.path];
      const every = f.path === 'INBOX' ? INBOX_EVERY_MS : FOLDER_EVERY_MS;
      const same = was && was.total === f.total && was.unseen === f.unseen && Date.now() - was.at < every;
      if (!same) {
        changed = true;
        try {
          const uidv = await listFolder(account, f, was, labels, (n) => (state.listed ? null : patch(account, { phase: 'list', wait: null, done: through + n, total: Math.max(expected, through + n) })));
          seen[f.path] = { total: f.total, unseen: f.unseen, uidv, at: Date.now() };
        } catch (e) {
          // Nothing of it is known any more; the next pass reads it from the start.
          if (e?.why === 'renumbered') { await Offline.forgetFolder(account, f.path); delete seen[f.path]; lost++; }
          // One folder that cannot be read must not cost the others.
          else if (e?.why === 'folder') lost++;
          else { await patch(account, { folders: seen }); throw e; }
        }
        await patch(account, { folders: seen });
      }
      through += f.total || 0;
    }
    if (lost === kept.length) throw trouble('server');
    // From here on the figures are about bodies, not about list rows.
    await patch(account, { listed: true, lost, ...(state.listed ? {} : { phase: 'bodies', done: 0, total: through }) });
    return changed;
  }

  async function listFolder(account, folder, was, labels, progress) {
    const prefix = OfflineDb.k(Offline.currentUser(), account, folder.path, '');
    const guard = Offline.wholeKey(account);
    await goOn(account);
    // Read before asking: a message that arrives in between is not one that is gone.
    let keys = [];
    if (labels) await OfflineDb.scan('envelopes', prefix, (rows) => { for (const r of rows) keys.push([r.key, !!r.midKey]); });
    else keys = (await OfflineDb.keysByPrefix('envelopes', prefix)).map((key) => [key, true]);
    const uidOf = (key) => key.slice(prefix.length);

    const { uids, uidv } = await ask('get', route(account, folder.path, 'ids'));
    if (was?.uidv && uidv && was.uidv !== uidv) { await Offline.forgetFolder(account, folder.path); keys = []; }
    const there = new Set(uids.map(String));
    await Offline.forget(account, folder.path, keys.map(([key]) => uidOf(key)).filter((uid) => !there.has(uid)));
    const here = new Set(keys.filter(([, complete]) => complete).map(([key]) => uidOf(key)));
    let missing = uids.filter((uid) => !here.has(String(uid)));
    let through = uids.length - missing.length;
    await progress(through);

    const rows = async (part, idsOnly) => {
      await goOn(account);
      const t0 = Date.now();
      const r = await ask('post', route(account, folder.path, 'rows'), { uids: part, idsOnly, ...(uidv ? { uidv } : {}) });
      return { messages: r?.messages || [], ms: Date.now() - t0 };
    };
    if (folder.deviceCopy === 'label') {
      // The rows are here already, under All Mail: only which ones is asked for.
      const unknown = [];
      for (let i = 0; i < missing.length; i += IDS_BATCH) {
        const { messages, ms } = await rows(missing.slice(i, i + IDS_BATCH), true);
        const found = await twins(account, messages);
        const copies = messages.filter((m) => found.has(m.mid))
          .map((m) => Offline.envelopeOf(account, folder.path, { ...found.get(m.mid), uid: m.uid, mid: m.mid, folder: undefined, account: undefined }));
        if (copies.length) wrote(await Offline.writeEnvelopes(copies, guard));
        unknown.push(...messages.filter((m) => !found.has(m.mid)).map((m) => m.uid));
        through += copies.length;
        await progress(through);
        await rest(ms);
      }
      missing = unknown;
    }
    for (let i = 0; i < missing.length; i += ROWS_BATCH) {
      const { messages, ms } = await rows(missing.slice(i, i + ROWS_BATCH), false);
      if (messages.length) wrote(await Offline.writeEnvelopes(messages.map((m) => Offline.envelopeOf(account, folder.path, m)), guard));
      through += messages.length;
      await progress(through);
      await rest(ms);
    }
    return uidv || null;
  }

  /** Map mid -> the list row of that message from whichever folder has it. */
  async function twins(account, messages) {
    const mids = messages.map((m) => m.mid).filter(Boolean);
    const rows = await OfflineDb.getMany('envelopes', mids.map((mid) => OfflineDb.k(Offline.currentUser(), account, '', mid)), 'midKey');
    const out = new Map();
    mids.forEach((mid, i) => { if (rows[i]) out.set(mid, rows[i].msg); });
    return out;
  }

  const rest = (ms) => sleep(Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, ms / 4)));

  /** The second half. Answers how many could not be read. */
  async function bodies(account) {
    const state = await goOn(account);
    const guard = Offline.wholeKey(account);
    const mine = OfflineDb.k(Offline.currentUser(), account, '');
    const wanted = (await Offline.newestOf(account, Infinity, (folder) => state.folders[folder])).top;
    const saved = await OfflineDb.getAllByPrefix('bodyIndex', mine);
    const have = new Set(saved.map((r) => r.key));
    let bytes = saved.reduce((n, r) => n + (r.bytes || 0), 0);
    let total = wanted.length;
    let queue = wanted.filter((e) => !have.has(e.body));
    let done = total - queue.length;
    if (queue.length > METERED_MAX && metered() && !state.metered) { await patch(account, { done, total, bytes, phase: 'bodies' }); throw trouble('wifi'); }
    // Many at once, a folder moved here say, is again something to watch and to
    // take up where it stopped; a few new messages are not.
    await patch(account, { done, total, bytes, phase: 'bodies', wait: null, open: state.open || queue.length > METERED_MAX });

    let failed = 0;
    let size = BODY_BATCH;
    const tries = new Map();
    while (queue.length) {
      // Newest first, and a request is about one folder: the first message decides.
      const { folder } = queue[0];
      const batch = [];
      for (let i = 0; i < Math.min(queue.length, 200) && batch.length < size; i++) if (queue[i].folder === folder) batch.push(queue[i]);
      await goOn(account);
      const t0 = Date.now();
      let r;
      try {
        r = await ask('post', route(account, folder, 'bodies'), { uids: batch.map((e) => e.uid), whole: true });
      } catch (e) {
        if (e?.why === 'renumbered') {
          await Offline.forgetFolder(account, folder);
          const { [folder]: _gone, ...others } = state.folders;
          await patch(account, { folders: others });
        }
        throw e;
      }
      const byUid = new Map(batch.map((e) => [String(e.uid), e]));
      const settled = new Set();
      for (const msg of r?.messages || []) {
        const e = byUid.get(String(msg.uid));
        if (!e) continue;
        bytes += await save(account, e, msg, guard);
        settled.add(e);
        done++;
      }
      const gone = (r?.gone || []).map((uid) => byUid.get(String(uid))).filter(Boolean);
      if (gone.length) {
        await Offline.forget(account, folder, gone.map((e) => e.uid));
        for (const e of gone) { settled.add(e); total--; }
      }
      const bad = (r?.failed || []).map((uid) => byUid.get(String(uid))).filter(Boolean);
      const all = bad.length === batch.length;
      for (const e of bad) {
        // Not one readable out of several is the mail server, not the messages.
        if (all && batch.length > 1) break;
        tries.set(e.key, (tries.get(e.key) || 0) + 1);
        if (tries.get(e.key) >= 3) { settled.add(e); failed++; }
      }
      queue = queue.filter((e) => !settled.has(e));
      // What could not be read has another go after everything else.
      if (bad.length && !all) queue = [...queue.filter((e) => !bad.includes(e)), ...bad.filter((e) => !settled.has(e))];
      await patch(account, { done, total, bytes, wait: null });
      if (all && !settled.size) {
        size = 1;
        await patch(account, { wait: 'server' });
        await sleep(RETRY_MS[0]);
        continue;
      }
      size = BODY_BATCH;
      attempts.delete(account);
      await checkRoom();
      await rest(Date.now() - t0);
    }
    await files(account, guard, bytes);
    return failed;
  }

  async function save(account, e, msg, guard) {
    let whole = msg;
    try {
      const html = await Offline.inlineCids(msg.html, { strict: true });
      if (html) whole = { ...msg, html };
      if (Offline.deviceSettings().offlineAttachments && (msg.attachments || []).length) {
        whole = await Offline.withAttachments({ account, folder: e.folder, uid: e.uid, msg: whole }, { strict: true });
      }
    } catch { throw trouble(online() ? 'server' : 'offline'); }
    const r = await Offline.storeBody({ account, folder: e.folder, uid: e.uid }, whole, { inlined: true, guard });
    wrote(r.done);
    return r.bytes;
  }

  /** "Include attachments" was turned on after these had been saved. */
  async function files(account, guard, bytes) {
    if (!Offline.deviceSettings().offlineAttachments) return;
    const rows = (await OfflineDb.getAllByPrefix('bodyIndex', OfflineDb.k(Offline.currentUser(), account, ''))).filter((r) => r.files !== false);
    for (const row of rows) {
      const rec = await OfflineDb.get('bodies', row.key);
      if (!rec || rec.msg?.__attachmentsDone || !(rec.msg?.attachments || []).length) { await OfflineDb.update('bodyIndex', row.key, { files: false }); continue; }
      await goOn(account);
      const t0 = Date.now();
      let msg;
      try { msg = await Offline.withAttachments(rec, { strict: true }); } catch { throw trouble(online() ? 'server' : 'offline'); }
      const r = await Offline.storeBody(rec, msg, { inlined: rec.inlined, guard });
      wrote(r.done);
      bytes += r.bytes - row.bytes;
      await patch(account, { bytes });
      await checkRoom();
      await rest(Date.now() - t0);
    }
  }

  function init(opts = {}) {
    if (opts.tell) tell = opts.tell;
    window.Connection?.onChange?.(async (up) => {
      if (!up) return;
      attempts = new Map();
      for (const s of (await states()).values()) if (s.wait || s.retryAt) await patch(s.account, { wait: null, retryAt: 0 });
      schedule(3000);
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(2000); });
    navigator.connection?.addEventListener?.('change', async () => {
      for (const s of (await states()).values()) if (s.wait === 'wifi' && !metered()) { await patch(s.account, { wait: null, retryAt: 0 }); schedule(0); }
    });
  }

  return { init, start, pause, resume, stop, states, estimate, countOf, savedOf, check, schedule, onChange, isRunning: () => running };
})();
if (typeof window !== 'undefined') window.OfflineAll = OfflineAll;
