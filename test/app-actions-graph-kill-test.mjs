// Aktionen der Android-App genau einmal (server/appActions.js), über Microsoft: Hmelj wird
// mitten in jeder Art von Aktion beendet.
//
//   node --openssl-legacy-provider test/app-actions-graph-kill-test.mjs
import { run } from './app-actions-kit.mjs';
import { interrupted, interruptedBack } from './app-actions-cases.mjs';

await run(['graph', interrupted('kill-before', 'kill-after'), interruptedBack]);
