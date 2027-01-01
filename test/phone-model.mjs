// Ein Handy, wie der Vertrag der Änderungsschnittstelle es beschreibt (server/appSync.js):
// Es hält alle Zeilen eines Kontos und wendet an, was der Server ihm schickt. Eine Zeile,
// deren Ordner für ungültig erklärt wurde, ist erst einmal nur unsicher. Bestätigt der
// Server sie nicht, bis er den Ordner vollständig nennt, fällt sie weg.
//
// `ask` stellt die Anfragen: { changes(query), rows(body) }, beide werfen bei „resync“
// einen Fehler mit `code`.
export class Phone {
  constructor(ask) { Object.assign(this, { ask, mails: new Map(), folders: new Map(), cursor: null, resyncs: 0, pages: 0, fetch: new Set() }); }

  /** Der erste Bezug, und der ganze Vergleich, wenn der Stand nicht mehr gilt. */
  async full({ order = (paths) => paths, limit, lose = () => false } = {}) {
    const start = await this.ask.changes({});
    // Die Datenbank ist gerade neu angelegt, der Server kennt noch nicht einmal die Ordner:
    // nichts anfassen, später noch einmal fragen.
    if (!start.ready) { this.ready = false; return; }
    for (const m of this.mails.values()) m.sure = false;
    this.folders = new Map(start.folders.map((f) => [f.path, f]));
    this.fetch.clear();
    await this.load(order(start.folders.filter((f) => f.rows !== 'none').map((f) => f.path)), { limit, lose });
    this.cursor = start.cursor;
    await this.pull({ limit, lose });
  }

  /** Alle Zeilen dieser Ordner. */
  async load(left, { limit, lose }) {
    let after = null;
    while (left.length) {
      const page = await this.ask.rows({ folders: left, after, limit });
      this.pages++;
      if (lose()) continue; // die Antwort kam nie an: dieselbe Frage noch einmal
      for (const r of page.rows) this.put(r);
      left = left.filter((p) => !page.done.includes(p));
      after = page.after;
    }
  }

  /** Was sich seither geändert hat. */
  async pull({ limit, lose = () => false } = {}) {
    for (;;) {
      let page;
      try { page = await this.ask.changes({ since: this.cursor, limit }); } catch (e) {
        if (e.code !== 'resync') throw e;
        this.resyncs++; this.reason = e.reason;
        return this.full({ limit, lose });
      }
      this.pages++;
      if (lose()) continue;
      this.apply(page);
      if (lose()) this.apply(page); // doppelt angewendet: ändert nichts
      this.cursor = page.cursor;
      if (page.more) continue;
      if (this.fetch.size) { await this.load([...this.fetch], { limit, lose }); this.fetch.clear(); }
      this.pending = page.pending; this.ready = page.ready;
      for (const [k, m] of this.mails) if (!m.sure && !page.pending.includes(m.folder)) this.mails.delete(k);
      return page;
    }
  }

  apply(page) {
    for (const { from, to } of page.renamed) {
      this.drop(to);
      for (const [k, m] of [...this.mails]) if (m.folder === from) { this.mails.delete(k); this.put({ ...m, folder: to }, false); }
    }
    for (const p of page.reset) for (const m of this.mails.values()) if (m.folder === p) m.sure = false;
    for (const { folder, uid } of page.removed) this.mails.delete(`${folder}\0${uid}`);
    for (const r of page.rows) this.put(r);
    for (const f of page.folders) {
      // Ein Ordner, den es hier noch nicht gab oder der nur eine Ansicht war, und schon
      // vollständig: Seine Zeilen kommen nicht noch einmal von selbst.
      if ((this.folders.get(f.path)?.rows ?? 'none') === 'none' && f.rows === 'complete') this.fetch.add(f.path);
      this.folders.set(f.path, f);
    }
    if (page.ready !== false) for (const p of page.foldersGone) { this.folders.delete(p); this.drop(p); this.fetch.delete(p); }
  }

  put(row, sure = true) { this.mails.set(`${row.folder}\0${row.uid}`, { ...row, sure }); }
  drop(folder) { for (const [k, m] of this.mails) if (m.folder === folder) this.mails.delete(k); }
  in(folder) { return [...this.mails.values()].filter((m) => m.folder === folder); }
}
