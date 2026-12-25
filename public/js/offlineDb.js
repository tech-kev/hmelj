// Hmelj — the offline store's storage layer: IndexedDB, and nothing else.
//
// Why IndexedDB and not the service worker's Cache Storage, which would have
// been the obvious home for cached /api/* responses: the Android shell usually
// points at a plain-http LAN address (see MainActivity#showOfflinePage's own
// note). That is not a secure context, so there is NO service worker there at
// all — an SW-based cache would work in the browser and be silently absent on
// the device most likely to be offline in the first place. IndexedDB works over
// plain http, so the cache lives in the page and the SW keeps doing exactly one
// job: the app shell.
//
// Everything here is deliberately un-opinionated about mail. Policy — what is
// worth caching, when to prefetch, how a queued action is replayed — lives in
// offline.js and outbox.js. This file only knows how to put bytes somewhere and
// get them back, how big they are, and how to throw them all away.
//
// Every entry point resolves rather than rejects. A browser in private mode, a
// profile with storage disabled, a quota that is already full: all of them
// answer null/false and the app behaves exactly as it did before offline mode
// existed. Nothing in Hmelj may fail because a CACHE failed.
const OfflineDb = (() => {
  const DB_NAME = 'hmelj-offline';
  // Bump only for a real schema change — onupgradeneeded creates what is
  // missing, so adding a store is a version bump and nothing else.
  const DB_VERSION = 2;

  // kv        — whole small JSON responses, keyed by request URL
  // lists     — /api/messages and /api/unified responses, keyed by request URL
  // envelopes — one row per message ever seen in a list; powers offline search
  //             and the local list builder
  // texts     — the searchable start of each saved body, under the body's key
  // bodies    — the /api/message payload, cid: images already inlined
  // bodyIndex — {date, bytes} for each body, so eviction and the storage figure
  //             never have to deserialize the bodies themselves
  // outbox    — queued writes (see outbox.js)
  // meta      — bookkeeping: which user this database belongs to, prefetch state,
  //             which accounts are kept whole (see offlineAll.js)
  const STORES = ['kv', 'lists', 'envelopes', 'texts', 'bodies', 'bodyIndex', 'outbox', 'meta'];

  let dbPromise = null;
  let unavailable = false; // one failed open is enough; stop trying every call

  /** Composite keys. NUL, like messageViewKey() in app.js and for the same
   * reason: a folder path or a URL can contain any printable separator. */
  function k(...parts) { return parts.map((p) => String(p ?? '')).join('\u0000'); }

  function open() {
    if (unavailable) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VERSION); }
      catch { unavailable = true; return resolve(null); }
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of STORES) {
          if (db.objectStoreNames.contains(name)) continue;
          if (name === 'outbox') {
            // The only store with generated keys: a queued action has no
            // natural id, and FIFO replay wants monotonic ones.
            db.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
          } else {
            const s = db.createObjectStore(name, { keyPath: 'key' });
            // The one index worth its write cost: eviction asks bodyIndex for
            // "the oldest message" and nothing else. Envelopes are sliced by
            // key prefix instead (the key IS user\0account\0folder\0uid, so a
            // folder or an account is a plain key range); their own two
            // indexes are made below, for databases old and new alike.
            if (name === 'bodyIndex') s.createIndex('date', 'date');
          }
        }
        const env = req.transaction.objectStore('envelopes');
        if (!env.indexNames.contains('byDate')) {
          // A folder's newest page without reading the folder.
          env.createIndex('byDate', ['user', 'account', 'folder', 'date']);
          // The rows that are one and the same message (Gmail's labels).
          env.createIndex('midKey', 'midKey');
          // Version 1 kept the text in the row, twice, and every list read it.
          const texts = req.transaction.objectStore('texts');
          env.openCursor().onsuccess = (e) => {
            const c = e.target.result;
            if (!c) return;
            const { text, ...row } = c.value;
            if (text) {
              texts.put({ key: row.key, text });
              if (row.search?.endsWith(` ${text}`)) row.search = row.search.slice(0, -text.length - 1);
              c.update(row);
            }
            c.continue();
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab ran a version upgrade (or called wipe()); let it, and
        // fall back to "no cache" here rather than holding the upgrade open
        // forever, which would hang that tab instead of this one.
        db.onversionchange = () => { try { db.close(); } catch {} dbPromise = null; unavailable = true; };
        resolve(db);
      };
      req.onerror = () => { unavailable = true; resolve(null); };
      req.onblocked = () => { unavailable = true; resolve(null); };
    });
    return dbPromise;
  }

  /** One transaction, wrapped so a rejection never escapes. `fn` gets the
   * transaction and returns an IDBRequest (or an array of them, or a value);
   * the promise resolves with the last request's result once the WHOLE
   * transaction commits — not when the request fires, which is the difference
   * between "written" and "about to be written" if the tab closes in between. */
  function tx(names, mode, fn) {
    return open().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        let t;
        try { t = db.transaction(names, mode); }
        catch { return resolve(null); }
        let out = null;
        t.oncomplete = () => resolve(out);
        t.onerror = () => resolve(null);
        t.onabort = () => resolve(null);
        try {
          const r = fn(t);
          if (r && typeof r.onsuccess !== 'undefined') r.onsuccess = () => { out = r.result; };
          else out = r;
        } catch {
          try { t.abort(); } catch {}
          resolve(null);
        }
      });
    }).catch(() => null);
  }

  /* ---------- generic record access ---------- */

  function get(store, key) {
    return tx([store], 'readonly', (t) => t.objectStore(store).get(key));
  }

  function put(store, value) {
    return tx([store], 'readwrite', (t) => t.objectStore(store).put(value));
  }

  function del(store, key) {
    return tx([store], 'readwrite', (t) => t.objectStore(store).delete(key));
  }

  /** A whole page of records in ONE transaction. A listing is 50 envelopes at a
   * time; 50 separate transactions is 50 commits and 50 chances for the tab to
   * be closed halfway through a page. */
  function putMany(store, records) {
    if (!records?.length) return Promise.resolve(null);
    return tx([store], 'readwrite', (t) => {
      const s = t.objectStore(store);
      let last = null;
      for (const r of records) last = s.put(r);
      return last;
    });
  }

  /**
   * Several writes as one transaction, with an answer that says why it did not
   * happen: 'ok', 'full' (no room left on the device), 'gone' or 'failed'.
   *
   * `guard` is the key of a `meta` record that has to exist. It is read in the
   * same transaction, so once that record is deleted (logging out, or the account
   * is no longer kept whole) nothing already on its way is written any more.
   */
  function commit(names, guard, fn) {
    return open().then((db) => new Promise((resolve) => {
      if (!db) return resolve('failed');
      let out = 'failed';
      const t = db.transaction([...new Set([...names, 'meta'])], 'readwrite');
      t.oncomplete = () => resolve('ok');
      t.onabort = () => resolve(t.error?.name === 'QuotaExceededError' ? 'full' : out);
      const go = () => { try { fn(t); } catch (e) { if (e?.name === 'QuotaExceededError') out = 'full'; t.abort(); } };
      if (!guard) { go(); return; }
      t.objectStore('meta').get(guard).onsuccess = (e) => {
        if (e.target.result) go(); else { out = 'gone'; t.abort(); }
      };
    })).catch((e) => (e?.name === 'QuotaExceededError' ? 'full' : 'failed'));
  }

  /** Change a record that is there: read and written in one transaction, so two
   *  tabs changing different fields of it do not undo each other. Resolves to the
   *  new record, or null when there is none. */
  function update(store, key, change) {
    let out = null;
    return tx([store], 'readwrite', (t) => {
      const s = t.objectStore(store);
      s.get(key).onsuccess = (e) => { if (e.target.result) { out = { ...e.target.result, ...change }; s.put(out); } };
    }).then(() => out);
  }

  /** Take a record for `by`, in one transaction, so that two tabs can never both
   *  have it: the record when it is ours now, null when it is no longer there,
   *  false when another tab took it less than `ms` ago. */
  function claim(store, key, by, ms) {
    return open().then((db) => new Promise((resolve) => {
      if (!db) return resolve(null);
      let out = null;
      const t = db.transaction([store], 'readwrite');
      const s = t.objectStore(store);
      t.oncomplete = () => resolve(out);
      t.onerror = t.onabort = () => resolve(false);
      s.get(key).onsuccess = (e) => {
        const rec = e.target.result;
        if (!rec) return;
        if (rec.claimedBy && rec.claimedBy !== by && Date.now() - rec.claimedAt < ms) { out = false; return; }
        out = { ...rec, claimedBy: by, claimedAt: Date.now() };
        s.put(out);
      };
    })).catch(() => false);
  }

  function getAll(store, query = null, count = undefined) {
    return tx([store], 'readonly', (t) => t.objectStore(store).getAll(query, count))
      .then((r) => r || []);
  }

  function clear(store) {
    return tx([store], 'readwrite', (t) => t.objectStore(store).clear());
  }

  const under = (prefix) => IDBKeyRange.bound(prefix, prefix + '\uffff', false, false);

  function count(store, prefix = null, index = null) {
    return tx([store], 'readonly', (t) => {
      const s = t.objectStore(store);
      return (index ? s.index(index) : s).count(prefix === null ? undefined : index ? IDBKeyRange.only(prefix) : under(prefix));
    }).then((n) => n || 0);
  }

  function keysByPrefix(store, prefix) {
    return tx([store], 'readonly', (t) => t.objectStore(store).getAllKeys(under(prefix))).then((r) => r || []);
  }

  /** The records of several keys, in their order; undefined where there is none. */
  function getMany(store, keys, index = null) {
    const out = [];
    return tx([store], 'readonly', (t) => {
      const from = index ? t.objectStore(store).index(index) : t.objectStore(store);
      keys.forEach((key, i) => { from.get(key).onsuccess = (e) => { out[i] = e.target.result; }; });
    }).then(() => out);
  }

  /** Everything under a prefix, a slice at a time: a whole mailbox handed over in
   *  one piece is a page that stands still meanwhile. `fn` gets each slice. */
  async function scan(store, prefix, fn, size = 500) {
    for (let from = prefix, open = false; ; open = true) {
      const rows = await getAll(store, IDBKeyRange.bound(from, prefix + '\uffff', open, false), size);
      if (rows.length) await fn(rows);
      if (rows.length < size) return;
      from = rows[rows.length - 1].key;
    }
  }

  /** `limit` rows of one folder, newest first, after skipping `offset`. */
  function newest(user, account, folder, offset, limit) {
    const rows = [];
    return tx(['envelopes'], 'readonly', (t) => {
      const range = IDBKeyRange.bound([user, account, folder], [user, account, folder, []]);
      let skip = offset;
      t.objectStore('envelopes').index('byDate').openCursor(range, 'prev').onsuccess = (e) => {
        const c = e.target.result;
        if (!c) return;
        if (skip) { const n = skip; skip = 0; c.advance(n); return; }
        rows.push(c.value);
        if (rows.length < limit) c.continue();
      };
    }).then(() => rows);
  }

  /** Everything in one store whose key starts with `prefix` — how a per-user or
   * per-folder slice is read, since every key here is a NUL-joined path and
   * IDBKeyRange.bound over "prefix" .. "prefix￿" is exactly that slice. */
  function getAllByPrefix(store, prefix, count = undefined) {
    return getAll(store, under(prefix), count);
  }

  function deleteByPrefix(store, prefix) {
    return tx([store], 'readwrite', (t) => t.objectStore(store).delete(under(prefix)));
  }

  /* ---------- bodies: written and evicted as a pair ---------- */

  /** A message body plus its index row, in ONE transaction — the index is what
   * eviction and the storage figure read, and a body without one would be
   * invisible to both (leaked space that nothing ever reclaims). */
  function putBody(record) {
    return tx(['bodies', 'bodyIndex'], 'readwrite', (t) => writeBody(t, record));
  }

  /** The same inside a transaction the caller has open. `files`: it has
   *  attachments that are not saved (offlineAll.js looks for those). */
  function writeBody(t, record) {
    const { key, user, account, folder, uid, date, bytes, msg } = record;
    const files = !msg?.__attachmentsDone && (msg?.attachments || []).some((a) => !a.inlineUsed);
    t.objectStore('bodies').put(record);
    return t.objectStore('bodyIndex').put({ key, user, account, folder, uid, date: date || 0, bytes: bytes || 0, at: Date.now(), files });
  }

  function deleteBody(key) {
    return tx(['bodies', 'bodyIndex'], 'readwrite', (t) => {
      t.objectStore('bodies').delete(key);
      return t.objectStore('bodyIndex').delete(key);
    });
  }

  /**
   * Bring the cache back under `capBytes` by dropping the OLDEST MESSAGES
   * first — oldest by the message's own date, not by when it was cached.
   *
   * Deliberately not LRU. A mailbox is read newest-first: an LRU cache under
   * pressure evicts exactly the old mail nobody touched and keeps whatever was
   * scrolled past last, which is the same thing, and it does it in an order
   * that has no meaning to the person looking at the list. "The newest N
   * messages are available offline" is a promise a user can hold in their head.
   *
   * Envelopes are never evicted here: they are a few hundred bytes each, they
   * are what offline search reads, and a list row whose body is gone still
   * opens to an honest "not saved for offline reading" card.
   *
   * `whole`: the accounts kept whole. They are neither counted nor touched.
   */
  async function evictTo(capBytes, whole = new Set()) {
    // One read of the index, not two: this runs against every cached body, and
    // asking for the same rows twice (once to total them, once to sort them)
    // doubled the cost of the one operation that already has to touch
    // everything.
    const rows = (await getAll('bodyIndex')).filter((r) => !whole.has(r.account));
    let total = rows.reduce((n, r) => n + (r.bytes || 0), 0);
    if (total <= capBytes) return { evicted: 0, bytes: total };
    rows.sort((a, b) => (a.date || 0) - (b.date || 0)); // oldest message first
    let evicted = 0;
    for (const r of rows) {
      if (total <= capBytes) break;
      await deleteBody(r.key);
      total -= r.bytes || 0;
      evicted++;
    }
    return { evicted, bytes: total };
  }

  /* ---------- whose mail is this? ---------- */

  /**
   * Bind this database to one Hmelj login, wiping it if it belonged to someone
   * else.
   *
   * Two people sharing a laptop is the whole reason. Every record is also
   * keyed with the username (see keyFor in offline.js), so a wipe that somehow
   * failed still cannot serve one user another's mail — but the wipe is the
   * primary defence, and it runs before anything is read.
   *
   * Returns true when the store is usable and belongs to `user`.
   */
  async function bindUser(user) {
    if (!user) return false;
    const row = await get('meta', 'user');
    if (row?.value === user) return true;
    if (row?.value) await wipe();
    const ok = await put('meta', { key: 'user', value: user, at: Date.now() });
    return ok !== null;
  }

  /** Everything, gone: logout, a different user, or the Settings button.
   * `meta` goes too — including the user binding, so the next bindUser() starts
   * from a clean slate rather than believing a wipe already happened. */
  async function wipe() {
    // In one piece: store by store, a message on its way was still written after
    // `bodies` had been emptied, its guard in `meta` being the last to go.
    if (await tx(STORES, 'readwrite', (t) => { for (const s of STORES) t.objectStore(s).clear(); return true; })) return true;
    for (const s of STORES) await clear(s);
    return true;
  }

  /** What the Settings panel shows. `quota`/`usage` come from the browser and
   * cover EVERYTHING this origin stores (the shell cache included), so the
   * panel shows our own figure next to it rather than instead of it. */
  async function usage() {
    const rows = await getAll('bodyIndex');
    const accounts = {};
    for (const r of rows) {
      const a = (accounts[r.account] ||= { bodies: 0, bytes: 0 });
      a.bodies++;
      a.bytes += r.bytes || 0;
    }
    const counts = { bodies: rows.length, envelopes: await count('envelopes'), outbox: await count('outbox') };
    return { bytes: rows.reduce((n, r) => n + (r.bytes || 0), 0), accounts, counts, ...await room() };
  }

  /** The browser's figures, null where it does not say: they need a secure
   *  context, which a plain-http address in the home network is not. */
  async function room() {
    try {
      const est = await navigator.storage?.estimate?.();
      if (est) return { quota: est.quota ?? null, used: est.usage ?? null };
    } catch { /* not supported — the figures are optional */ }
    return { quota: null, used: null };
  }

  /**
   * Ask the browser not to evict this origin under storage pressure.
   *
   * Without it, IndexedDB is "best effort" and a browser reclaiming space can
   * throw away the entire offline mailbox with no warning — which would look
   * exactly like offline mode being broken. Chrome grants this silently for an
   * installed/engaged origin; Firefox prompts; anything else refuses, and
   * refusing is fine, so this is fire-and-forget.
   */
  async function requestPersistence() {
    try { return await navigator.storage?.persist?.() ?? false; }
    catch { return false; }
  }

  /** Rough byte size of a value as it will be stored. structuredClone-based
   * storage has no cheap "how big is this" API, so this measures the JSON
   * instead: wrong in the third digit (UTF-16 vs UTF-8, IDB's own framing),
   * right in the order of magnitude, and consistent across every record, which
   * is all a cap and an eviction order need. */
  function sizeOf(value) {
    try { return JSON.stringify(value).length; } catch { return 0; }
  }

  return {
    k, open, get, put, putMany, del, claim, getAll, getAllByPrefix, deleteByPrefix, clear,
    commit, update, count, keysByPrefix, getMany, scan, newest,
    putBody, writeBody, deleteBody, evictTo,
    bindUser, wipe, usage, room, requestPersistence, sizeOf,
    isUnavailable: () => unavailable,
  };
})();
if (typeof window !== 'undefined') window.OfflineDb = OfflineDb;
