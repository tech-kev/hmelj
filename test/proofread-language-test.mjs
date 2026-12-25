// Spell checking: German, English and Slovenian are told apart and checked with
// their own dictionary, and a message in a language with none here (French,
// Italian…) must not be checked against the wrong one (server/proofread.js,
// SUPPORTED_MIN_RATIO). Before, the better of two wrong dictionaries won and
// nearly every word of a French mail came back underlined as an English typo.
//
//   node test/proofread-language-test.mjs
//
// Uses the real dictionaries (dictionary-en / -de / -sl, all local).
import { check, suggest } from '../server/proofread.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };
const words = (t) => t.match(/\p{L}[\p{L}\p{M}'’-]*/gu);

const TEXTS = {
  french: "Bonjour Monsieur, je vous remercie pour votre message. Vous trouverez ci-joint le devis pour la réparation de votre ordinateur portable. N'hésitez pas à me contacter si vous avez des questions. Cordialement",
  frenchShortTech: 'Le NAS Synology est en panne, il faut remplacer le disque et vérifier la configuration du client avant lundi.',
  german: 'Hallo Herr Müller, vielen Dank für Ihre Nachricht. Anbei finden Sie das Angebot für die Reparatur Ihres Laptops.',
  italian: 'Buongiorno Marco, grazie per il messaggio. Domani ci vediamo alla stazione alle dieci, portiamo anche i documenti per la casa.',
  dutch: 'Beste Jan, bedankt voor je bericht. Ik stuur je morgen de offerte voor de reparatie van de laptop. Met vriendelijke groet',
  english: 'Hello John, thanks for your message. Please find attached the quote for repairing your laptop. Let me know if you have any questions.',
  englishTypos: 'Helo Jonh, thnaks for your mesage about the Synology NAS and the UniFi gateway at MediaPc. Regards Thierry',
  englishNames: 'Hi Paolo, Marco and Giulia will join the Zoom call with Kestouf and MediaPc on Tuesday about the migration.',
  slovenian: 'Pozdravljeni, hvala za vaše sporočilo. V priponki vam pošiljam ponudbo za popravilo prenosnika. Če imate vprašanja, me pokličite.',
};

console.log('a language with no dictionary here is reported, not checked');
for (const k of ['french', 'frenchShortTech', 'italian', 'dutch']) {
  const r = await check(words(TEXTS[k]), 'auto');
  ok(r.unsupported === true && r.language === null && Object.keys(r.bad).length === 0, `${k}: unsupported, nothing underlined`);
}

console.log('\nEnglish and Slovenian are still checked — names and typos included');
{
  const en = await check(words(TEXTS.english), 'auto');
  ok(!en.unsupported && en.language === 'en', 'english → en');
  const typos = await check(words(TEXTS.englishTypos), 'auto');
  ok(!typos.unsupported && typos.language === 'en', 'english with a typo in every third word → en');
  ok(['Helo', 'thnaks', 'mesage'].every((w) => w in typos.bad), '…and its typos are underlined');
  const names = await check(words(TEXTS.englishNames), 'auto');
  ok(!names.unsupported && names.language === 'en', 'english full of names → en');
  const sl = await check(words(TEXTS.slovenian), 'auto');
  ok(!sl.unsupported && sl.language === 'sl', 'slovenian → sl');
}

console.log('\na short sample is not enough to call a language unsupported');
{
  const r = await check(words('Merci, à demain'), 'auto');
  ok(!r.unsupported, 'three French words are not yet a verdict');
  const de = await check(words('Hallo Lena, danke für'), 'auto', new Set(), 'de');
  ok(de.language === 'de' && !de.confident && !Object.keys(de.bad).length, 'German app: the first words are taken for German, but that is not final');
  const two = await check(words('Hallo Lenna'), 'auto', new Set(), 'de');
  ok(two.language === 'de' && 'Lenna' in two.bad, '…even one or two of them');
  const fr = await check(words('Bonjour Marie, merci pour'), 'auto', new Set(), 'fr');
  ok(fr.unsupported && !fr.confident && !Object.keys(fr.bad).length, 'French app: the first French words are left to the browser');
  const short = await check(words('Thanks, see you tomorrow'), 'auto', new Set(), 'de');
  ok(short.language === 'en' && !Object.keys(short.bad).length, 'German app: a short message plainly in English is not checked as German');
  const pinned = await check(words('Hallo Lenna'), 'en', new Set(), 'de');
  ok(!pinned.unsupported && pinned.language === 'en', '…unless English was picked');
  const en = await check(words(TEXTS.english), 'auto', new Set(), 'de');
  ok(!en.unsupported && en.language === 'en', '…and an English message is still checked once there is enough of it');
}

console.log('\nGerman is recognised');
for (const [what, t] of Object.entries({
  'an ordinary mail': TEXTS.german,
  'full of English terms': 'Hi Paul, kannst du bitte das Deployment auf dem Server prüfen? Der Build im Repository schlägt fehl, Docker Container startet nicht, Timeout im Backend.',
  'a typo in every second word': 'Halo Lna, ich hbe die Rechnug bekomen und wrde sie morgn überweissen. Vieln Dank und bis bld.',
  'all lowercase': 'hallo mama, kommst du am samstag? wir essen um 12 uhr. bring bitte die kinder mit.',
  'without umlauts': 'Schoene Gruesse aus Muenchen, wir hoerten dass die Tuer fuer Euch offen ist und freuen uns',
  'just the closing': 'Mit freundlichen Grüßen',
})) {
  for (const ui of ['de', 'en']) {
    const r = await check(words(t), 'auto', new Set(), ui);
    ok(r.language === 'de', `${what} → de (app in ${ui})`);
  }
}

console.log('\nand checked the way people write it');
{
  const badIn = async (t) => Object.keys((await check(words(t), 'de')).bad).join(' ');
  const fine = [
    'Rechnungsnummer Terminvorschlag Büroöffnungszeiten Weihnachtsgeschenk Rechtschreibprüfung',
    'Mit freundlichen Grüßen, viele liebe Grüße, herzliche Grüße, beste Grüße, Hochachtungsvoll, Tschüss, MfG, LG',
    'Müller Straße Häuser schön weiß dass Österreich', 'Gehen wir? Können Sie? HALLO',
    'im Homeoffice, das Update der App, des Tablets, zwei Apps, Homeoffice-Tag, Photovoltaikanlage, Azubis, Startups',
    'E-Mail-Adresse QR-Code USB-Stick SEPA-Lastschrift E-Bike PDF-Datei', 'Ein- und Ausgang, Vor- und Nachname',
    "Wie geht's? Gibt’s was Neues? Hab’ ich.", 'z.B. bzw. ca. inkl. zzgl. usw. ggf. Nr. 5, Tel. Dr. Mio.',
  ];
  for (const t of fine) { const b = await badIn(t); ok(b === '', `nothing marked in ${JSON.stringify(t)}${b && ' — but: ' + b}`); }
  const wrong = 'Rechnugsnummer Vieln Dannk nähmlich vileicht seperat Standart Grüse haus Auto\'s QR-Kode-Lehser';
  ok(await badIn(wrong) === wrong, 'real mistakes are: ' + wrong);
}

console.log('\nsuggestions are worked out one word at a time, off the main thread');
{
  ok((await suggest('Rechnugsnummer', 'de'))[0] === 'Rechnungsnummer', 'Rechnugsnummer → Rechnungsnummer');
  ok((await suggest('haus', 'de'))[0] === 'Haus', 'haus → Haus');
  ok((await suggest('Vieln', 'de')).includes('Vielen') && !(await suggest('Vieln', 'de')).some((s) => s.endsWith('-')), 'Vieln → Vielen, and no halves of compounds');
  ok((await suggest('mesage', 'en'))[0] === 'message', 'English still suggests');
  ok((await suggest('x'.repeat(60), 'de')).length === 0 && (await suggest('haus', 'fr')).length === 0, 'an endless word or unknown language gets none');

  // A German mail with a hundred typos: 0.1–1 s of searching for each.
  const typos = Array.from({ length: 100 }, (_, i) => 'Rechnugsnumer' + String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26)));
  let worst = 0;
  let last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 5); last = now; }, 5);
  const cpu = process.threadCpuUsage?.() || null;
  const r = await check(typos, 'de');
  await Promise.all(typos.slice(0, 3).map((w) => suggest(w, 'de')));
  clearInterval(beat);
  ok(Object.keys(r.bad).length === 100, 'all hundred are marked');
  if (cpu) { const u = process.threadCpuUsage(cpu); ok((u.user + u.system) / 1000 < 300, `main thread busy for ${Math.round((u.user + u.system) / 1000)} ms, longest pause ${Math.round(worst)} ms`); }
  else console.log(`  · longest pause of the main thread: ${Math.round(worst)} ms (not judged: depends on the machine's load)`);
}

console.log('\nan unsupported verdict is only final on enough text');
{
  const OPENING = 'Živjo Thierry, Giulia, Paolo, Matteo, Kestouf, Yannick, jutri';
  const early = await check(words(OPENING), 'auto');
  ok(early.unsupported && !early.confident, 'an opening full of names looks foreign, but is not final');
  const later = await check(words(OPENING + ' imamo sestanek ob desetih, prosim potrdite udeležbo in pošljite dokumente.'), 'auto');
  ok(!later.unsupported && later.language === 'sl', '…and the rest of the message settles it as Slovenian');
  const long = await check(words(TEXTS.french), 'auto');
  ok(long.unsupported && long.confident, 'a whole French message is final');
}

console.log('\na language picked by hand is always checked');
{
  const r = await check(words(TEXTS.french), 'en');
  ok(!r.unsupported && r.language === 'en', 'french pinned to English is checked as English');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
