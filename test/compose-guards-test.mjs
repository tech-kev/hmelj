// The two pre-send questions (public/js/composeGuards.js).
//
// The one that matters is the attachment reminder, and the thing worth testing
// is the LANGUAGE handling — because the message it exists for is short:
// "Pozdravljeni, v prilogi pošiljam račun." is five words, which is exactly
// where language detection is still guessing. So the rule under test is: when
// the language is unknown, every list is scanned. Being wrong in the other
// direction means the invoice does not go out.
//
// Slovene inflects, which is the other half: "priloga / prilogi / prilogo /
// prilogah" are one word to a reader, and a guard that only knows the
// nominative is a guard that misses most real sentences.
//
//   node test/compose-guards-test.mjs
import fs from 'fs';
import vm from 'vm';

const src = fs.readFileSync(new URL('../public/js/composeGuards.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ window: {} });
vm.runInContext(src, ctx);
const G = ctx.window.ComposeGuards;

let pass = 0, fail = 0;
const ok = (c, m, e = '') => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (e ? ' — ' + e : '')); } };

console.log('English');
for (const s of [
  'Please see attached.',
  'The report is attached.',
  'I have attached the invoice.',
  'Attaching the file now.',
  'Please find attached our offer.',
  'Documents enclosed.',
]) ok(G.mentionsAttachment(s, 'en'), JSON.stringify(s));
for (const s of [
  'Let us meet on Tuesday.',
  'I will send it later.',
]) ok(!G.mentionsAttachment(s, 'en'), JSON.stringify(s) + ' — no false alarm on ordinary prose');
// An accepted false positive, stated rather than hidden: "attachment" used as
// an ordinary noun does fire. The cost is one dismissed dialog; the cost of
// excluding it is missing "the attachment is below", which is the sentence this
// whole guard exists for.
ok(G.mentionsAttachment('The attachment point of the bracket is welded.', 'en'),
  'a sentence using "attachment" as a real noun DOES fire — an accepted false positive, not an oversight');

console.log('\nSlovenian, in the cases that actually occur');
for (const s of [
  'Pozdravljeni, v prilogi pošiljam račun.',
  'Račun je v priponki.',
  'Prilagam ponudbo za marec.',
  'Pripenjam še pogodbo.',
  'Dokument je priložen.',
  'Datoteka je priložena spodaj.',
  'Podatki so v prilogah.',
  'Prilogo najdete spodaj.',
  'Priloge so tri.',
]) ok(G.mentionsAttachment(s, 'sl'), JSON.stringify(s));

console.log('\nwritten without šumniki, which people do constantly');
ok(G.mentionsAttachment('Racun je prilozen.', 'sl'), 'prilozen (no š/ž) still matches');
ok(G.mentionsAttachment('V prilogi je prilozeno vse.', 'sl'), 'and prilozeno');

console.log('\nordinary Slovene prose is left alone');
for (const s of [
  'Se vidimo jutri ob devetih.',
  'Hvala za hiter odgovor.',
  'Priložnost za sodelovanje je zanimiva.', // "priložnost" — starts like "priložen" and is not it
  'Prilagoditev cene je mogoča.',           // "prilagoditev" — starts like "prilagam"
]) ok(!G.mentionsAttachment(s, 'sl'), JSON.stringify(s));

console.log('\nthe language is NOT trusted when it is not known');
// This is the whole point: a four-word Slovene message is exactly what
// detection cannot classify, and exactly what the guard is for.
ok(G.mentionsAttachment('V prilogi.', null), 'unknown language still catches Slovene');
ok(G.mentionsAttachment('V prilogi.', 'auto'), "and so does 'auto'");
ok(G.mentionsAttachment('See attached.', null), 'unknown language still catches English');
ok(G.mentionsAttachment('V prilogi.', 'en') === false,
  'but a CONFIDENT language does narrow it — detection saying "en" is a real answer, not a shrug');
ok(G.mentionsAttachment('V prilogi.', 'en', 'sl'), '…except for the language the app is shown in, which is always read as well');
ok(G.mentionsAttachment('Meeting Agenda anbei', 'en', 'de'), 'a short German mail taken for English still asks (German app)');
ok(G.mentionsAttachment('See attached.', 'de', 'en') && G.mentionsAttachment('See attached.', 'en', 'de'), 'and the other way round');
ok(!G.mentionsAttachment('Der Pfad stimmt nicht mehr.', 'auto'), '"Pfad" is not the English "PFA"');

console.log('\nthe decision itself');
ok(G.missingAttachment({ text: 'V prilogi je račun.', attachmentCount: 0, lang: 'sl' }) === true,
  'mentioned and missing → ask');
ok(G.missingAttachment({ text: 'V prilogi je račun.', attachmentCount: 1, lang: 'sl' }) === false,
  'mentioned and present → say nothing');
ok(G.missingAttachment({ text: 'Se vidimo jutri.', attachmentCount: 0, lang: 'sl' }) === false,
  'not mentioned → say nothing');
ok(G.missingAttachment({ text: '', attachmentCount: 0, lang: null }) === false, 'an empty message asks nothing');
ok(G.missingAttachment({ text: null, attachmentCount: 0 }) === false, 'and neither does no message at all');

console.log('\nreply-all: who would be added');
const mine = ['me@example.com'];
ok(G.replyAllWouldAdd({
  to: [{ address: 'me@example.com' }], cc: [], replyingTo: [{ address: 'ana@example.com' }], mine,
}).length === 0, 'a message addressed only to me adds nobody — this is the case that must stay silent');
ok(G.replyAllWouldAdd({
  to: [{ address: 'me@example.com' }, { address: 'bob@example.com' }],
  cc: [{ address: 'cara@example.com' }],
  replyingTo: [{ address: 'ana@example.com' }], mine,
}).length === 2, 'two other people would be added');
ok(G.replyAllWouldAdd({
  to: [{ address: 'ME@example.com' }], cc: [], replyingTo: [], mine,
}).length === 0, 'my own address is matched case-insensitively');
ok(G.replyAllWouldAdd({
  to: [{ address: 'bob@example.com' }], cc: [{ address: 'BOB@example.com' }], replyingTo: [], mine,
}).length === 1, 'somebody on both To and Cc is still one person');
ok(G.replyAllWouldAdd({
  to: [{ address: 'ana@example.com' }], cc: [], replyingTo: [{ address: 'ana@example.com' }], mine,
}).length === 0, 'the person being replied to is not "added" — they are already the recipient');
ok(G.replyAllWouldAdd({}).length === 0, 'nothing in, nothing out');
ok(G.replyAllWouldAdd({ to: ['plain@example.com'], mine: [] })[0] === 'plain@example.com',
  'plain strings work as well as address objects');

console.log('\nGerman');
for (const t of [
  'Im Anhang findest du die Rechnung.', 'Anbei das Angebot.', 'Die Unterlagen habe ich angehängt.',
  'Siehe beigefügte Datei.', 'Hiermit hänge ich dir die Liste an.', 'Siehe Anhang', 'Die Anhänge sind etwas größer.',
  'Die angehängte Datei bitte prüfen.', 'Bitte den angehängten Vertrag unterschreiben.', 'Ein angehängter Plan hilft.',
  'Anhängend die Fotos.', 'Die Datei ist angehangen.', 'Mit beigefügtem Formular.', 'Rechnung ist beigefügt',
  'Ich hänge die Liste von gestern noch schnell an.', 'Ich hänge die Liste an\nGruß Kevin', 'Hänge das Protokoll an und melde mich morgen.',
  'Ich hänge dir Rechnung, Vertrag und Liste an.', 'Wir hängen Ihnen die Unterlagen gern noch einmal an.',
  'Ich füge die Kopie bei.', 'Den Vertrag füge ich an.', 'Die Rechnung lege ich bei.', 'Die Rechnung liegt bei.',
  'Ich habe vergessen, die Datei anzuhängen.', 'Siehe PDF-Anhang', 'Details im Dateianhang.', 'siehe Attachment',
  'Die Fotos habe ich angehaengt.', 'Rechnung ist beigefuegt.', 'Ich haenge die Datei an.', 'Beiliegend der Vertrag.',
  'Details in der\nAnlage.', 'Siehe Anlage 2', 'Als Anlage erhalten Sie den Bescheid.', 'Anlage: Rechnung', 'gemäß Anlage',
  'Die Anha\u0308nge folgen.', // decomposed umlaut, as macOS pastes it
]) ok(G.mentionsAttachment(t, 'de'), JSON.stringify(t));
for (const t of [
  'Unsere Solaranlage läuft gut.', 'Bis morgen, viele Grüße', 'Der Anhänger steht vor der Tür.', 'Ich bringe den Kettenanhänger mit.',
  'Er ist Anhänger des Vereins, wie alle Anhängern dort.', 'Das kann vom Wetter abhängen.', 'Das hängt davon ab, ich rufe dich morgen an.',
  'Den Termin füge ich hinzu.', 'Ich füge dich zur Gruppe hinzu.', 'Ich hänge an dem alten Haus.', 'Das Bild hänge ich an die Wand.',
  'Ich hänge gerade im Stau, rufe dich gleich an.', 'Der Preis liegt bei 20 Euro.', 'Die Entscheidung liegt bei dir.',
  'Im Zusammenhang mit gestern.', 'Das Verfahren ist anhängig.', 'Die Fische wollen nicht anbeißen.', 'Fängst du morgen an?',
]) ok(!G.mentionsAttachment(t, 'de'), JSON.stringify(t) + ' — no false alarm');
// "Anlage" is a decision, not an accident: alone it is a heating system, a park or
// an investment, so it only counts in the phrases a letter uses for enclosures.
for (const t of ['Die Anlage läuft wieder.', 'Eine Anlage in Aktien ist mir zu unsicher.', 'Die Anlagen im Park sind schön.', 'Unsere Geldanlage']) {
  ok(!G.mentionsAttachment(t, 'de'), JSON.stringify(t) + ' — "Anlage" alone says nothing');
}
ok(G.mentionsAttachment('Es gab eine Störung in der Anlage.', 'de'),
  '"in der Anlage" DOES fire for a machine too — accepted, it is the most common phrase for an enclosure');
ok(G.mentionsAttachment('Anbei die Datei.'), 'German is found when the language is not settled (auto)');

console.log('\nFrench');
for (const s of [
  'Ci-joint la facture.', 'Vous trouverez en pièce jointe le devis.', 'Je vous joins les photos.',
  'Voir le document en PJ.', 'Le contrat est en annexe.', 'Voici les pieces jointes demandées.',
  'Je te joins le fichier.', 'Les photos ci-jointes.',
]) ok(G.mentionsAttachment(s, 'fr'), JSON.stringify(s));
for (const s of ['Je rejoins l\'équipe lundi.', 'Bonne journée, à demain', 'Il nous a rejoints hier.']) ok(!G.mentionsAttachment(s, 'fr'), JSON.stringify(s) + ' — no false alarm');
ok(G.mentionsAttachment('Ci-joint le fichier.'), 'French is found when the language is not settled (auto)');

console.log('\nadding a language is adding one array');
ok(Object.keys(G.ATTACH_WORDS).sort().join() === 'de,en,fr,sl', 'the table is keyed by language and nothing else');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
