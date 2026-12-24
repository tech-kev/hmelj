// Hmelj — what a number in Settings may be.
//
// One table for every numeric setting: the fields' min/max, the check on what
// was typed, and the repair of a value that is already stored (this device's
// localStorage, see app.js#loadDeviceSettings). The server keeps the same table
// for what IT stores (server/store.js#NUMBER_LIMITS) and does not trust this
// one; test/setting-limits-test.mjs fails when the two drift apart. The app
// font size is needed a third time, before any script has loaded: the inline
// script in index.html's head.
//
// Why it matters: an emptied field used to be saved as 0. "0 messages per page"
// is a mailbox that looks empty, and an app font of -1 px is an app nobody can
// read their way back out of.
const SettingLimits = (() => {
  // key: [min, max, default]
  const LIMITS = {
    messagesPerPage: [10, 200, 50],
    syncBackfillLimit: [50, 5000, 250],
    contentCacheLimit: [0, 1000, 50],
    searchIndexMaxMb: [0, 100000, 250],
    autoMarkReadDelay: [0, 120, 2],
    messageFontSize: [11, 24, 15],
    autosaveDraftSeconds: [0, 600, 20],
    undoSendSeconds: [0, 120, 10],
    uiFontSize: [11, 24, 14],
    offlineMessages: [0, 5000, 300],
    offlineMaxMb: [8, 20000, 250],
  };

  /** A whole number out of whatever was typed or stored, or null. An empty
   *  field is null, never 0 — that is the whole point. */
  function number(v) {
    if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? n : null;
  }

  /** Something typed, as a value that may be saved: the nearest allowed one,
   *  or `previous` when it is no number at all. */
  function accept(key, typed, previous) {
    const [min, max] = LIMITS[key];
    const n = number(typed);
    return n === null ? repair(key, previous) : Math.min(max, Math.max(min, n));
  }

  /** Something stored, as a value that may be used. Too large becomes the
   *  largest allowed. Too small becomes the DEFAULT, not the smallest: that is
   *  what an emptied field left behind, and nobody asked for the minimum. */
  function repair(key, stored) {
    const [min, max, fallback] = LIMITS[key];
    const n = number(stored);
    return n === null || n < min ? fallback : Math.min(max, n);
  }

  /** The same object with every numeric setting IN it repaired. Keys that are
   *  absent stay absent: a device's settings hold only what it has stored. */
  function repairAll(settings) {
    const out = { ...settings };
    for (const key of Object.keys(LIMITS)) if (out[key] !== undefined) out[key] = repair(key, out[key]);
    return out;
  }

  return { LIMITS, accept, repair, repairAll };
})();
if (typeof window !== 'undefined') window.SettingLimits = SettingLimits;
