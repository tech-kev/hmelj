// Aktionen der Android-App genau einmal (server/appActions.js), Ränder: falsche
// Anfragen, umgezogene Mails, Filter, Ausfälle, geteilte Konten.
//
//   node --openssl-legacy-provider test/app-actions-edge-test.mjs
import { run } from './app-actions-kit.mjs';
import * as c from './app-actions-imap-cases.mjs';

await run(
  ['imap', c.invalid, c.undoFirst, c.movedAway, c.forGood, c.oneRefused, c.unreachable, c.sharedAccount],
  ['imap', c.filters, c.finishesItself, c.withoutMove],
);
