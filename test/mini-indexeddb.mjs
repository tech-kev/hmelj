// The part of IndexedDB that public/js/offlineDb.js uses, in memory: enough to
// run the offline store under node. Transactions run one after the other, are
// rolled back on abort, and fail with QuotaExceededError once `quota` bytes (JSON)
// are exceeded, as in a browser.
const rank = (v) => (Array.isArray(v) ? 3 : typeof v === 'string' ? 2 : 1);
function cmp(a, b) {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (!Array.isArray(a)) return a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = cmp(a[i], b[i]); if (c) return c; }
  return a.length - b.length;
}
const valid = (k) => (Array.isArray(k) ? k.every(valid) : typeof k === 'string' || (typeof k === 'number' && !Number.isNaN(k)));
const keyOf = (value, path) => { const k = Array.isArray(path) ? path.map((p) => value[p]) : value[path]; return valid(k) ? k : undefined; };

export const IDBKeyRange = {
  bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),
  only: (v) => ({ lower: v, upper: v, lowerOpen: false, upperOpen: false }),
};
const within = (k, r) => !r || ((r.lowerOpen ? cmp(k, r.lower) > 0 : cmp(k, r.lower) >= 0) && (r.upperOpen ? cmp(k, r.upper) < 0 : cmp(k, r.upper) <= 0));
const range = (q) => (q === null || q === undefined ? null : typeof q === 'object' && !Array.isArray(q) ? q : IDBKeyRange.only(q));

export class MiniIndexedDB {
  constructor() { this.dbs = new Map(); this.quota = Infinity; this.used = 0; }

  open(name, version) {
    const req = {};
    setTimeout(() => {
      let db = this.dbs.get(name);
      if (!db) this.dbs.set(name, db = { version: 0, stores: new Map(), queue: Promise.resolve() });
      req.result = this._handle(db);
      const ready = () => { req.transaction = null; req.onsuccess?.({ target: req }); };
      if (db.version >= version) return ready();
      db.version = version;
      const t = this._transaction(db, true);
      req.transaction = t;
      t.oncomplete = ready;
      req.onupgradeneeded?.({ target: req });
      t._start();
    });
    return req;
  }

  _handle(db) {
    const self = this;
    return {
      close() {},
      objectStoreNames: { contains: (n) => db.stores.has(n) },
      createObjectStore(name, { keyPath, autoIncrement }) {
        const s = { keyPath, autoIncrement, next: 1, rows: new Map(), indexes: new Map(), order: null };
        db.stores.set(name, s);
        return { createIndex: (n, path) => s.indexes.set(n, path) };
      },
      transaction(names) {
        for (const n of names) if (!db.stores.has(n)) throw new Error('NotFoundError ' + n);
        const t = self._transaction(db);
        db.queue = db.queue.then(() => new Promise((done) => { t._ended = done; t._start(); }));
        return t;
      },
    };
  }

  _transaction(db) {
    const self = this;
    const jobs = [];
    const undo = [];
    let started = false;
    let over = false;
    const t = {
      error: null,
      abort() { if (!over) finish(new Error('AbortError')); },
      objectStore: (name) => store(db.stores.get(name)),
      _start() { started = true; setImmediate(next); },
    };
    function finish(error) {
      over = true;
      if (error) { for (const u of undo.reverse()) u(); t.error = error; t.onabort?.({ target: t }); } else t.oncomplete?.({ target: t });
      t._ended?.();
    }
    // Requests are answered in order; when an answer asks for nothing more, the
    // transaction is through.
    function next() {
      while (!over && started) {
        const job = jobs.shift();
        if (!job) return finish(self.used > self.quota && undo.length ? Object.assign(new Error('full'), { name: 'QuotaExceededError' }) : null);
        job();
      }
    }
    const ask = (work) => {
      if (over) throw new Error('TransactionInactiveError');
      const req = { onsuccess: null };
      jobs.push(() => { req.result = structuredClone(work()); req.onsuccess?.({ target: req }); });
      return req;
    };
    function write(s, key, value) {
      const old = s.rows.get(key);
      const size = value === undefined ? 0 : JSON.stringify(value).length;
      const apply = (row) => {
        self.used += (row?.size || 0) - (s.rows.get(key)?.size || 0);
        if (!row || !s.rows.has(key)) s.order = null;
        if (row) s.rows.set(key, row); else s.rows.delete(key);
      };
      apply(value === undefined ? null : { value: structuredClone(value), size });
      undo.push(() => apply(old));
      return key;
    }
    // [key it is sorted by, primary key] of everything in the range
    function entries(s, q, path) {
      const r = range(q);
      if (!path) { s.order ||= [...s.rows.keys()].sort(cmp); return s.order.filter((k) => within(k, r)).map((k) => [k, k]); }
      return [...s.rows].map(([pk, row]) => [keyOf(row.value, path), pk]).filter(([k]) => k !== undefined && within(k, r))
        .sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
    }
    const source = (s, path) => ({
      get: (q) => ask(() => { if (!path && typeof q === 'string') return s.rows.get(q)?.value; const e = entries(s, q, path)[0]; return e && s.rows.get(e[1]).value; }),
      getAll: (q, n) => ask(() => entries(s, q, path).slice(0, n ?? Infinity).map((e) => s.rows.get(e[1]).value)),
      getAllKeys: (q) => ask(() => entries(s, q, path).map((e) => e[1])),
      count: (q) => ask(() => entries(s, q, path).length),
      openCursor(q, direction) {
        const req = { onsuccess: null };
        let list = null;
        const at = (i) => () => {
          list ||= direction === 'prev' ? entries(s, q, path).reverse() : entries(s, q, path);
          const e = list[i];
          req.result = e ? {
            value: structuredClone(s.rows.get(e[1]).value),
            continue: () => jobs.push(at(i + 1)), advance: (n) => jobs.push(at(i + n)), update: (v) => ask(() => write(s, e[1], v)),
          } : null;
          req.onsuccess?.({ target: req });
        };
        jobs.push(at(0));
        return req;
      },
    });
    const store = (s) => ({
      ...source(s, null),
      put: (value) => ask(() => { if (s.autoIncrement && value[s.keyPath] === undefined) value[s.keyPath] = s.next++; return write(s, value[s.keyPath], value); }),
      delete: (q) => ask(() => { for (const [, k] of entries(s, q, null)) write(s, k, undefined); }),
      clear: () => ask(() => { for (const k of [...s.rows.keys()]) write(s, k, undefined); }),
      index: (n) => source(s, s.indexes.get(n)),
      indexNames: { contains: (n) => s.indexes.has(n) },
      createIndex: (n, path) => s.indexes.set(n, path),
    });
    return t;
  }
}
