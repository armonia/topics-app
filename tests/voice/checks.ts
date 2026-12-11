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

// ─── facts the report may not get wrong (card 4b7a641b) ─────────────────────

const UNITS: Record<string, number> = { zero: 0, uno: 1, un: 1, una: 1, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10, undici: 11, dodici: 12, tredici: 13, quattordici: 14, quindici: 15, sedici: 16, diciassette: 17, diciotto: 18, diciannove: 19 };
const TENS: Record<string, number> = { venti: 20, trenta: 30, quaranta: 40, cinquanta: 50, sessanta: 60, settanta: 70, ottanta: 80, novanta: 90 };
// longest first so "quattordici" is not read as "quattro" + rest
const VOWEL_DROP = /^(?:vent|trent|quarant|cinquant|sessant|settant|ottant|novant)(?=uno|otto)/;
const NUMBER_TOKENS: [string, number][] = ([...Object.entries(UNITS), ...Object.entries(TENS), ["cento", 100], ["mille", 1000], ["mila", 1000]] as [string, number][]).sort((a, b) => b[0].length - a[0].length);

/** The value of an Italian number written in words, fused or not ("milleduecentoquaranta", "mille duecento quaranta"), or null. */
export function wordsToNumber(text: string): number | null {
  let rest = text.toLowerCase().replace(/[^a-zàèéìòù]/g, "");
  if (!rest) return null;
  let total = 0;
  let current = 0;
  while (rest) {
    const token = NUMBER_TOKENS.find(([w]) => rest.startsWith(w));
    if (token) {
      const [w, v] = token;
      rest = rest.slice(w.length);
      if (w === "cento") current = (current || 1) * 100;
      else if (w === "mille" || w === "mila") {
        total += (current || 1) * 1000;
        current = 0;
      } else current += v;
      continue;
    }
    // a tens word loses its last vowel before uno/otto: "ventuno", "trentotto"
    const stem = rest.match(VOWEL_DROP)?.[0];
    if (!stem) return null;
    current += TENS[`${stem}a`] ?? TENS[`${stem}i`] ?? 0;
    rest = rest.slice(stem.length);
  }
  return total + current;
}

/** Runs of consecutive number words in a sentence ("diciottomila cinquecentosettantotto", "mille e cento"), each with its value. */
function numberRuns(text: string): { text: string; value: number; end: number }[] {
  const runs: { text: string; value: number; end: number }[] = [];
  const tokens = [...text.matchAll(/[\p{L}]+/gu)];
  let words: string[] = [];
  let end = 0;
  const flush = (): void => {
    while (words.at(-1) === "e") words.pop();
    if (words.length > 0) {
      const joined = words.join("");
      const value = wordsToNumber(joined);
      if (value !== null) runs.push({ text: words.join(" "), value, end });
    }
    words = [];
  };
  for (const t of tokens) {
    const w = t[0].toLowerCase();
    const isNumber = w !== "e" && wordsToNumber(w) !== null;
    if (isNumber) {
      words.push(w);
      end = t.index! + w.length;
    } else if (w === "e" && words.length > 0) words.push(w);
    else flush();
  }
  flush();
  return runs;
}

const digitsOf = (s: string): number[] =>
  [...s.matchAll(/\d{1,3}(?:\.\d{3})+|\d+/g)].map((m) => Number(m[0].replace(/\./g, ""))).filter((n) => Number.isFinite(n));

/**
 * Every amount said in words ("millecentoquaranta") must be a number the result or the caller gave: 1.240 read as 1.140 is the
 * mistake the judge counted. Only runs of 100 and over are judged, the small ones are too often plain words ("un", "sei").
 */
export function wrongAmounts(said: string, sources: string): string[] {
  const known = new Set(digitsOf(sources));
  const out: string[] = [];
  for (const run of numberRuns(said)) {
    // "per cento" is a percentage sign, not an amount
    if (/\bper\s+cento$/i.test(said.slice(0, run.end))) continue;
    if (run.value >= 100 && !known.has(run.value)) out.push(`importo detto «${run.text}» (${run.value}) diverso da quelli del risultato`);
  }
  for (const n of digitsOf(said)) if (n >= 100 && !known.has(n) && !(n >= 1990 && n <= 2100)) out.push(`importo detto ${n} non presente nel risultato`);
  return out;
}

const CLAIMS_OWNERSHIP = /ci sto lavorando io|me ne occupo io|me ne sto occupando|lo (?:sto )?gestisco io|ci penso io|se ne occupa jarvis|lo sta gestendo|ci stiamo lavorando/i;
const RESULT_SAYS_OWNER = /gestit|gestisc|occup|in carico|riprend|ci sta lavorando|sta lavorando|rilanciat|in corso/i;

/** Who handles a job is a fact: the assistant may claim it only if the result says so. */
export function unfoundedOwnership(said: string, sources: string): string[] {
  return CLAIMS_OWNERSHIP.test(said) && !RESULT_SAYS_OWNER.test(sources) ? [`dice chi gestisce il lavoro senza che il risultato lo dica: «${said.match(CLAIMS_OWNERSHIP)![0]}»`] : [];
}

export { ungroundedFacts } from "../../server/services/voice-call/grounding";
