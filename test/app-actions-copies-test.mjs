// Aktionen der Android-App (server/appActions.js): Kopien derselben Mail und eine
// Wiederholung, die während der Rücknahme eintrifft.
//
//   node --openssl-legacy-provider test/app-actions-copies-test.mjs
import { run } from './app-actions-kit.mjs';
import { copies, repeatDuringUndo } from './app-actions-imap-cases.mjs';

await run(['imap', copies], ['imap', repeatDuringUndo]);
