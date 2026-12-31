// Aktionen der Android-App genau einmal (server/appActions.js), über Microsoft: jede Art
// von Aktion mit ihrer Rücknahme, verlorene Antworten, abgerissene Verbindungen.
//
//   node --openssl-legacy-provider test/app-actions-graph-test.mjs
import { run } from './app-actions-kit.mjs';
import { backAgain, everyKind, interrupted, lostAnswer, refused } from './app-actions-cases.mjs';

await run(['graph', everyKind, backAgain, lostAnswer, interrupted('dead', 'drop'), refused]);
