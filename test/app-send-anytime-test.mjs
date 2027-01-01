// Senden mit sendKey: hmelj wird zu irgendeinem Zeitpunkt rund um den Versand beendet.
//
//   node --openssl-legacy-provider test/app-send-anytime-test.mjs
import { anyMoment, run } from './app-send-kit.mjs';

await run(async () => {
  console.log('beendet zu irgendeinem Zeitpunkt');
  // Der Versand beginnt etwa eine Sekunde nach der Annahme.
  await anyMoment('rund um den Versand', Array.from({ length: 16 }, (_, i) => 1000 + i * 8));
});
