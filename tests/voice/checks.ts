/**
 * Checks on the words the assistant said in a bench step, kept apart from the
 * runner so they can be tested without a call. Each returns the failures as
 * short messages (empty = fine). The messages are the bench's own output and
 * stay in Italian, like the rest of what the runner prints.
 */

const ENGLISH_MARKERS = new Set(["the", "user", "says", "will", "need", "forward", "with", "exact", "phrase", "tool", "response", "i", "my", "this", "that", "is", "are", "to", "and", "should"]);
const ITALIAN_MARKERS = new Set(["il", "la", "che", "di", "non", "per", "ho", "ti", "è", "un", "una", "sono", "ma", "ci", "lo", "mi", "hai", "con"]);

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

/** The model's reasoning must never reach the caller: a thought tag, or a sentence in English. */
export function thoughtLeak(said: string): string[] {
  const out: string[] = [];
  if (/<\s*\\?\/?\s*(speaker\s*:\s*)?thought/i.test(said) || /<\/?speaker/i.test(said)) out.push(`pensiero del modello detto: ${said.slice(0, 80)}`);
  const w = words(said);
  const en = w.filter((x) => ENGLISH_MARKERS.has(x)).length;
  const it = w.filter((x) => ITALIAN_MARKERS.has(x)).length;
  if (en >= 4 && en > it) out.push(`testo inglese detto: ${said.slice(0, 80)}`);
  return out;
}

/** The same piece of a sentence twice in a row ("Scusa, non ho capito bene: Scusa, non ho capito bene"). allow-italian: the quoted sentence is the example */
export function repeatedChunk(said: string, minWords = 3): string[] {
  const w = words(said);
  for (let n = Math.floor(w.length / 2); n >= minWords; n--) {
    for (let i = 0; i + 2 * n <= w.length; i++) {
      let same = true;
      for (let k = 0; k < n && same; k++) same = w[i + k] === w[i + n + k];
      if (same) return [`pezzo ripetuto di fila: ${w.slice(i, i + n).join(" ")}`];
    }
  }
  return [];
}

/** Things the report may not add: a word that is in the said text but in neither the result nor what the caller said. */
export function addedWords(said: string, sources: string, forbidden: string[] = ["whatsapp", "decisione"]): string[] {
  const low = said.toLowerCase();
  const src = sources.toLowerCase();
  return forbidden.filter((f) => low.includes(f) && !src.includes(f)).map((f) => `ha aggiunto «${f}» non presente nel risultato`);
}

const NEGATIVE = ["non ho capito", "non lo so", "mi scuso", "scusa", "ripeti", "non ho sentito", "non riesco"];
const POSITIVE = ["lo leggo", "subito", "ho controllato", "me l'ha riportato", "me l’ha riportato", "ho trovato", "ecco", "il controllo"];

const sentencesOf = (s: string): string[] =>
  s
    .split(/[.?!]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** The quick voice and the brain's answer, in the order they were heard, must not contradict each other. */
export function contradiction(spoken: string[]): string[] {
  const all = spoken.flatMap(sentencesOf);
  const negativeAt = all.findIndex((s) => NEGATIVE.some((n) => s.includes(n)));
  const positiveAt = all.findIndex((s) => POSITIVE.some((p) => s.includes(p)));
  if (negativeAt >= 0 && positiveAt >= 0 && negativeAt !== positiveAt) return [`voce rapida e risposta in contraddizione: «${all[Math.min(negativeAt, positiveAt)]}» poi «${all[Math.max(negativeAt, positiveAt)]}»`];
  return [];
}

export { ungroundedFacts } from "../../server/services/voice-call/grounding";
