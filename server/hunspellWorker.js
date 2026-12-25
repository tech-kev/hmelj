// Hmelj — Hunspell in a worker thread, for German.
//
// nspell cannot check German: it knows no compounds, so "Rechnungsnummer" and
// "Terminvorschlag" would all be underlined. This is the real Hunspell, compiled
// to WebAssembly (hunspell-asm, MIT; the binary is embedded in its .js, so there
// is nothing to build per platform), with dictionary-de (GPL-2.0 OR GPL-3.0)
// read unmodified as data.
//
// A worker because it is synchronous and slow where it matters: suggestions cost
// 0.1–0.4 s for an ordinary word and several seconds for a long compound, which
// on the main thread would stop IMAP and every other user for as long.
//
// One request in, one answer out: {id, op: 'known', words} -> boolean[],
// {id, op: 'suggest', word} -> string[]. The first message sent is {ready: true}.
import { parentPort } from 'worker_threads';
import dict from 'dictionary-de';
import hunspellAsm from 'hunspell-asm';
import { NOUNS, WORDS } from './germanWords.js';

const factory = await hunspellAsm.loadModule();
const spell = factory.create(factory.mountBuffer(dict.aff, 'de.aff'), factory.mountBuffer(dict.dic, 'de.dic'));
for (const w of NOUNS.trim().split(/\s+/)) spell.addWordWithAffix(w, 'Hotel');
for (const w of WORDS.trim().split(/\s+/)) spell.addWord(w);

const ACRONYM = /^\p{Lu}{1,5}$/u;

/** Hunspell's verdict, minus what only looks wrong because of how the browser
 *  cuts words out of a sentence. */
function known(raw) {
  const word = raw.replace(/’/g, "'").replace(/['-]+$/, '');
  if (!word || spell.spell(word)) return true;
  // The dictionary has abbreviations with their full stop ("bzw.", "ca."), and
  // the full stop is not part of the word that arrives here.
  if (spell.spell(word + '.')) return true;
  // geht's, gibt's, wie's — but not "Auto's", so only after a lowercase word.
  const short = /^(\p{L}+)'s$/u.exec(word);
  if (short) return spell.spell(short[1].toLowerCase());
  // QR-Code, SEPA-Lastschrift: Hunspell wants to know the acronym as well.
  const parts = word.split('-');
  return parts.length > 1 && parts.every((p) => ACRONYM.test(p) || spell.spell(p));
}

const OPS = {
  known: ({ words }) => words.map(known),
  // "Viel-" and "-haus" are parts of compounds, never what somebody meant.
  suggest: ({ word }) => spell.suggest(word.replace(/’/g, "'")).filter((s) => !/^-|-$/.test(s)),
};

parentPort.on('message', (msg) => {
  try {
    parentPort.postMessage({ id: msg.id, result: OPS[msg.op](msg) });
  } catch (e) {
    parentPort.postMessage({ id: msg.id, error: e.message });
  }
});
parentPort.postMessage({ ready: true });
