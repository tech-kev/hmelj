// Hmelj — die Mailliste hat keine Seiten: Wer nach unten scrollt, bekommt mehr.
//
// Der Server gibt eine Liste weiterhin in Stücken heraus. Hier steht, wie weit sie
// geladen ist, wann das nächste Stück geholt wird und wie sie als Ganzes neu gelesen
// wird, ohne dass etwas doppelt vorkommt oder fehlt. Gezeichnet wird in app.js
// (appendRows, paintListEnd).
//
// Zwischen zwei Stücken ändert sich das Postfach: Kommt oben eine Mail dazu oder
// fällt eine weg, verschiebt sich alles darunter. Darum zählt nicht, welches Stück
// zuletzt kam, sondern wie viele Zeilen da sind, und was schon da ist, wird übergangen.
/* global $, state, Returned, rowKey, listView, messagesView, loadMessagesSeq, listRequest,
   localList, appendRows, paintListEnd, leavingRows, ATTACH_FOLDER, attachMore */
const ListMore = (() => {
  const CHUNK = 500; // mehr gibt der Server nicht auf einmal her
  const AHEAD = 1.5; // so viele Bildschirme vor dem Ende geht es los
  const TRIES = 5;   // Stücke ohne eine neue Zeile, bevor es gut ist
  const ROOM = 200;  // so viele Zeilen bleiben mindestens, wenn oben gekürzt wird

  let rows = 0;      // bis hierhin ist die Liste vom Anfang an geladen
  let rev = 0;       // zählt die Fassungen der Liste
  let stuck = -1;    // zu dieser Fassung kam nichts mehr nach
  let failed = false;
  let busy = null;   // { seq, promise }

  const size = () => Number(state.settings?.messagesPerPage) || 50;
  /** Zeigt der Bildschirm eine fertige Mailliste, oder etwas anderes? */
  const ready = () => !state.searching && messagesView === listView();
  const have = () => Returned.rest(state.messages).length;
  const hasMore = () => ready() && stuck !== rev && have() < (Number(state.total) || 0);
  const loading = () => busy?.seq === loadMessagesSeq;

  function fresh(known, more) {
    const keys = new Set(known.map((m) => rowKey(m)));
    return more.filter((m) => !keys.has(rowKey(m)));
  }

  /** Die ersten `want` Zeilen als eine Antwort. `ask({ page, pageSize })` holt ein Stück. */
  async function head(ask, want) {
    // Ohne Größe ist es die Adresse, unter der die Liste auch offline liegt.
    if (want <= size()) return ask({ page: 1 });
    const step = Math.min(CHUNK, want);
    let data = await ask({ page: 1, pageSize: step });
    for (let page = 2; (page - 1) * step < Math.min(want, data.total); page++) {
      const next = await ask({ page, pageSize: step });
      data = { ...next, pending: (data.pending || 0) + (next.pending || 0), messages: [...data.messages, ...fresh(data.messages, next.messages)] };
    }
    return data;
  }

  /** Die Liste ist neu gelesen worden, `want` Zeilen weit. */
  function loaded(want) {
    rows = Math.max(size(), want);
    rev++;
    failed = false;
  }

  /** Wie weit im Hintergrund neu gelesen wird: so weit, wie geladen ist. Wer wieder
   *  oben steht, braucht den langen Rest nicht mehr. */
  function wanted() {
    const ul = $('#msg-list');
    const room = Math.max(ROOM, 2 * size());
    const atTop = ul.clientHeight > 0 && ul.scrollTop < ul.clientHeight;
    return atTop && rows > room && !state.selectMode && state.openKey == null ? room : Math.max(size(), rows);
  }

  /** Holt das nächste Stück. Gibt zurück, wie viele Zeilen dazugekommen sind. */
  function load() {
    if (loading()) return busy.promise;
    const mine = { seq: loadMessagesSeq };
    busy = mine;
    failed = false;
    mine.promise = run(mine.seq).finally(() => {
      if (busy === mine) busy = null;
      if (mine.seq === loadMessagesSeq) paintListEnd();
    });
    paintListEnd();
    return mine.promise;
  }

  async function run(seq) {
    const ask = listRequest();
    const step = size();
    let page = 0;
    let at = -1;
    for (let i = 0; i < TRIES; i++) {
      // Inzwischen neu gelesen: Die Stellen stimmen nicht mehr, also neu ansetzen.
      if (at !== rev) { at = rev; page = Math.floor(have() / step); }
      page++;
      let data = null;
      try { data = await ask({ page, pageSize: step }); } catch (e) {
        if (e?.offline) data = await localList(page, step).catch(() => null);
      }
      if (seq !== loadMessagesSeq || !ready()) return 0;
      if (!data) { failed = true; return 0; }
      if (at !== rev) continue;
      const more = fresh(state.messages, data.messages).filter((m) => !Returned.isPinned(m) && !leavingRows.has(rowKey(m)));
      state.total = data.total;
      if (more.length) {
        rows = Math.max(rows, page * step);
        rev++;
        state.messages = [...state.messages, ...more];
        appendRows(more);
        return more.length;
      }
      // `pending`: Mails, die gerade im Hintergrund weggeräumt werden, fehlen in der
      // Antwort, zählen für die Stellen dahinter aber noch mit.
      if (page * step >= data.total + (data.pending || 0)) break;
    }
    stuck = rev;
    return 0;
  }

  let due = 0;
  /** Reicht die Liste noch weit genug unter den Rand? Sonst nachladen. */
  function check() {
    if (due) return;
    due = requestAnimationFrame(() => { due = 0; look(); });
  }
  function look() {
    const ul = $('#msg-list');
    // Hinter einer geöffneten Mail ist die Liste nicht zu sehen und hat keine Höhe.
    if (!ul?.clientHeight || ul.scrollHeight - ul.scrollTop - ul.clientHeight > Math.max(600, ul.clientHeight * AHEAD)) return;
    if (state.currentFolder === ATTACH_FOLDER) { attachMore(); return; }
    if (failed || loading() || !hasMore()) return;
    load().then((n) => { if (n) check(); });
  }

  function bind() {
    $('#msg-list').addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
  }

  return { bind, head, loaded, wanted, load, check, hasMore, ready, loading, size, rev: () => rev, rows: () => rows, failed: () => failed };
})();
