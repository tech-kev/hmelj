// Aktionen der Android-App genau einmal (server/appActions.js), Hmelj zu
// beliebigen Zeitpunkten beendet.
//
//   node --openssl-legacy-provider test/app-actions-anytime-test.mjs
import { run } from './app-actions-kit.mjs';
import { anyMoment } from './app-actions-imap-cases.mjs';

await run(
  ['imap', anyMoment(0, 6, 12, 18, 24, 30, 36, 42)],
  ['imap', anyMoment(48, 54, 60, 66, 72, 78, 84, 90)],
);
