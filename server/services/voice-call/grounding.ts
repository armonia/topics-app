/**
 * Grounding of what the voice says about a result (card af9d892d). Three
 * pieces, none of which asks the model to behave:
 *  - amounts of a result reach the brain already written in words, by code;
 *  - a deterministic check on the amounts of the phrase against the sources;
 *  - a fast check by a cheap model that strikes or replaces any other fact
 *    (date, payment state, who does what) the sources do not carry.
 *
 * State of the art: Pipecat and LiveKit Agents ship no grounding check on the
 * spoken text (guardrails are prompt-level or a post-LLM filter processor);
 * OpenAI Realtime offers only prompt instructions and moderation. A
 * source-comparison filter before TTS is therefore built here.
 */

const UNITS = ["zero", "uno", "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove", "dieci", "undici", "dodici", "tredici", "quattordici", "quindici", "sedici", "diciassette", "diciotto", "diciannove"];
const TENS = ["", "", "venti", "trenta", "quaranta", "cinquanta", "sessanta", "settanta", "ottanta", "novanta"];

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  let out = h === 0 ? "" : h === 1 ? "cento" : `${UNITS[h]}cento`;
  if (r === 0) return out;
  if (r < 20) return out + UNITS[r];
  const t = Math.floor(r / 10);
  const u = r % 10;
  let ten = TENS[t]!;
  // elision: ventuno, ventotto
  if (u === 1 || u === 8) ten = ten.slice(0, -1);
  out += ten;
  if (u === 0) return out;
  return out + (u === 3 ? "tré" : UNITS[u]);
}

/** An integer below one billion in Italian words, written as one word per group ("milleduecentoquaranta"). */
export function numberInWords(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n >= 1e9) return String(n);
  if (n < 20) return UNITS[n]!;
  const millions = Math.floor(n / 1e6);
  const thousands = Math.floor((n % 1e6) / 1000);
  const rest = n % 1000;
  let out = "";
  if (millions > 0) out += millions === 1 ? "unmilione" : `${below1000(millions)}milioni`;
  if (thousands > 0) out += thousands === 1 ? "mille" : `${below1000(thousands)}mila`;
  if (rest > 0) out += below1000(rest);
  return out;
}

/** "1.240", "1240", "312,50" as euros: the integer part and the cents, or null when it is not an amount. */
function parseAmount(raw: string): { whole: number; cents: number } | null {
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(raw);
  if (!m) return null;
  const whole = Number(m[1]!.replace(/\./g, ""));
  const cents = m[2] ? Number(m[2].padEnd(2, "0")) : 0;
  return { whole, cents };
}

function wordsOfAmount(a: { whole: number; cents: number }): string {
  const w = numberInWords(a.whole);
  return a.cents > 0 ? `${w} e ${numberInWords(a.cents)}` : w;
}

// a number followed by the currency: "1.240 euro", "312,50 €", "€ 18"
const AMOUNT_AFTER = /(\d[\d.]*(?:,\d{1,2})?)\s*(?:€|euro\b|eur\b)/gi;
const AMOUNT_BEFORE = /€\s*(\d[\d.]*(?:,\d{1,2})?)/g;

/** The result with every amount of money written in words: the brain copies words, it cannot garble digits. */
export function amountsInWords(text: string): string {
  const fix = (raw: string): string | null => {
    const a = parseAmount(raw.replace(/\.$/, ""));
    return a ? wordsOfAmount(a) : null;
  };
  return text
    .replace(AMOUNT_AFTER, (all, raw: string) => {
      const w = fix(raw);
      return w ? `${w} euro` : all;
    })
    .replace(AMOUNT_BEFORE, (all, raw: string) => {
      const w = fix(raw);
      return w ? `${w} euro` : all;
    });
}

// words that make a number, to read the amounts the brain wrote in letters
const NUMBER_FRAGMENTS = [...UNITS.slice(1), ...TENS.filter(Boolean), "cento", "mille", "mila", "milione", "milioni", "tré", "venti", "ventuno", "ventotto", "trentuno", "trentotto", "quarantuno", "quarantotto", "cinquantuno", "cinquantotto", "sessantuno", "sessantotto", "settantuno", "settantotto", "ottantuno", "ottantotto", "novantuno", "novantotto", "e"].sort((a, b) => b.length - a.length);
const FRAGMENT_RUN = new RegExp(`\\b(?:(?:${NUMBER_FRAGMENTS.join("|")})\\s*)+(?=\\s*(?:€|euro\\b|euri\\b))`, "giu");

/** One spelling for an amount: no spaces, no accents, no joining "e" ("dodici e cinquanta" = "dodicicinquanta"). */
const amountKey = (w: string): string => w.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, "").replace(/e/g, "");

/** The amounts in a text, as the word-form without spaces, whichever way they were written: "1.240 euro" and "mille duecentoquaranta euro" meet. */
export function amountsOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const low = text.toLowerCase();
  for (const re of [AMOUNT_AFTER, AMOUNT_BEFORE]) {
    for (const m of low.matchAll(new RegExp(re.source, re.flags))) {
      const a = parseAmount(m[1]!.replace(/\.$/, ""));
      if (a) out.set(amountKey(wordsOfAmount(a)), wordsOfAmount(a));
    }
  }
  for (const m of low.matchAll(FRAGMENT_RUN)) {
    const w = amountKey(m[0]);
    // a lone "e" or "un" is not an amount
    if (w.length > 2) out.set(w, m[0].trim());
  }
  return out;
}

/** Amounts said that no source carries: «mille euro» when the result says 1.240. Each is a short message. */
export function ungroundedAmounts(said: string, sources: string): string[] {
  const known = amountsOf(sources);
  const out: string[] = [];
  for (const [key, shown] of amountsOf(said)) {
    if (!known.has(key)) out.push(`importo detto che il risultato non ha: ${shown}`);
  }
  return out;
}

// states of payment and "who does what" the voice may say only when the result does: [what is said, what the sources must carry]
const CLAIMS: [RegExp, RegExp, string][] = [
  [/\b(già\s+(?:stat[oa]\s+)?pagat|è\s+stat[oa]\s+pagat|risulta\s+pagat|ho\s+pagato|pagat[oa]\s+già)/i, /pagat|saldat/i, "stato di pagamento"],
  [/\b(non\s+(?:è\s+)?(?:ancora\s+)?pagat|da\s+pagare|ancora\s+da\s+saldare)/i, /pagat|pagare|saldar|saldat|scad|addebit/i, "stato di pagamento"],
  // «scade il 30/11» is not «scaduta»: the past tense needs a source that says it is past
  [/\bscadut[oa]/i, /scadut[oa]|\bè\s+scadut|in\s+ritardo|oltre\s+il\s+termine/i, "scadenza passata"],
  [/\b(già\s+gestit[oa]|è\s+gestit[oa]|gestit[oa]\s+già)/i, /gestit|già\s+(?:risposto|mandato|inviato|sistemat)|ho\s+(?:risposto|mandato|inviato)|risolt|sistemat/i, "chi fa cosa"],
  [/\b(ci\s+sto\s+(?:già\s+)?lavorando|ci\s+lavoro\s+già|se\s+ne\s+sta\s+occupando|se\s+ne\s+occupa|ci\s+sta\s+lavorando|ci\s+stanno\s+lavorando|nessuno\s+ci\s+sta)/i, /lavor|occup|gestit|in\s+corso|segu/i, "chi fa cosa"],
  [/\b(ho\s+già\s+(?:risposto|mandato|inviato|scritto|sistemato|chiamato|pagato)|l'ho\s+già\s+(?:risolt|sistemat|fatt))/i, /(?:ho|ha|già)\s+(?:già\s+)?(?:risposto|mandato|inviato|scritto|sistemato|chiamato|pagato)|risolt|sistemat|\bfatto\b/i, "chi fa cosa"],
];

/** Amounts, payment states and «who does what» the phrase says and the sources do not carry. Each is a short message. */
export function ungroundedFacts(said: string, sources: string): string[] {
  const out = ungroundedAmounts(said, amountsInWords(sources));
  for (const [claim, support, what] of CLAIMS) {
    const m = claim.exec(said);
    if (m && !support.test(sources)) out.push(`${what} detto che il risultato non ha: «${m[0]}»`);
  }
  return out;
}

export const UNKNOWN_LINE = "Non lo so con certezza.";

/** The phrase without the sentences that carry an unsupported fact; when nothing is left, an honest «I do not know». */
export function stripUngrounded(said: string, sources: string): string {
  // split after the punctuation only when a space follows: "1.240" is one number
  const parts = said.split(/(?<=[.!?;])\s+/).map((x, i, all) => (i < all.length - 1 ? `${x} ` : x));
  const kept = parts.filter((p) => ungroundedFacts(p, sources).length === 0);
  if (kept.length === parts.length) return said;
  const text = kept.join("").trim();
  return text || UNKNOWN_LINE;
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
// the only words a rewrite may add: the admission itself
const ADMISSION_WORDS = new Set(["non", "lo", "so", "con", "certezza"]);

/** True when the rewrite only removes or swaps for «I do not know»: it carries no word the phrase did not have. */
export function deletionOnly(said: string, rewrite: string): boolean {
  const had = new Set(wordsOf(said));
  return wordsOf(rewrite).every((w) => had.has(w) || ADMISSION_WORDS.has(w));
}

/** What survives of the phrase when the checker flagged it but its rewrite added words: only the sentences the rewrite kept as they were. */
function keptSentences(said: string, rewrite: string): string {
  const parts = said.split(/(?<=[.!?;])\s+/);
  const norm = (x: string) => wordsOf(x).join(" ");
  const flat = norm(rewrite);
  const kept = parts.filter((p) => flat.includes(norm(p)));
  return kept.length === parts.length ? said : kept.join(" ").trim() || UNKNOWN_LINE;
}

export interface GroundingDeps {
  key: string;
  model: string;
  fetchImpl?: typeof fetch;
  /** latency ceiling: past it the phrase goes as it is, the deterministic check having run anyway */
  maxMs?: number;
  url?: string;
}

export const GROUNDING_MAX_MS = 400;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

export function groundingPrompt(said: string, sources: string, working: boolean): [string, string] {
  return [
    "Sei un controllore di fatti per un assistente vocale. Ricevi le FONTI (risultati di lavori e frasi dell'utente) e la FRASE che la voce sta per dire. " +
      "Controlla ogni importo, data, orario, stato di pagamento (pagato, da pagare, scaduto, addebitato), nome, norma o regola di legge e «chi fa cosa» " +
      "(chi sta lavorando a cosa, chi ha risposto o deve rispondere, cosa è già stato fatto). Un fatto è valido solo se le FONTI lo dicono con gli stessi numeri e lo stesso senso. " +
      "Se la frase è tutta supportata (o non riferisce fatti), rispondi esattamente: OK. " +
      "Altrimenti rispondi con la FRASE riscritta in italiano parlato, uguale alla frase tranne che ogni fatto non supportato è tolto o sostituito da «non lo so», " +
      "senza aggiungere fatti nuovi. Una norma o un dettaglio normativo che le FONTI non riportano si toglie. Solo OK o la frase, niente altro.",
    `FONTI:\n${sources.trim()}\n\nLavori ancora in corso affidati all'assistente: ${working ? "sì" : "no"}\n\nFRASE: ${said.trim()}`,
  ];
}

/**
 * The phrase the voice may say: the checker's rewrite when it found something
 * unsupported, the phrase itself otherwise. A slow or broken checker never
 * blocks the call: the phrase goes, minus whatever the amounts check strikes.
 */
export async function groundedSay(deps: GroundingDeps | null, said: string, sources: string, working: boolean): Promise<{ say: string; changed: boolean; ms: number; checked: boolean }> {
  const t0 = Date.now();
  if (!said.trim() || !sources.trim()) return { say: said, changed: false, ms: 0, checked: false };
  // the model's rewrite, when it answers in time; the code's strike runs on whatever comes out
  let candidate = said;
  let checked = false;
  if (deps) {
    const [instructions, user] = groundingPrompt(said, sources, working);
    try {
      const res = await (deps.fetchImpl ?? fetch)(deps.url ?? GROQ_URL, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${deps.key}` },
        body: JSON.stringify({
          model: deps.model,
          max_tokens: 220,
          temperature: 0,
          reasoning_effort: "none",
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(deps.maxMs ?? GROUNDING_MAX_MS),
      });
      const v = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const c = v.choices?.[0]?.message?.content;
      if (typeof c === "string") {
        checked = true;
        const t = c.trim().replace(/^[«"“]+|[»"”]+$/g, "").trim();
        // a rewrite that adds a word is the checker inventing: it is used only to see which sentences it kept
        if (t && !/^ok\.?$/i.test(t)) candidate = deletionOnly(said, t) ? t : keptSentences(said, t);
      }
    } catch {
      // no verdict in time: the code's strike below still holds
    }
  }
  const say = stripUngrounded(candidate, sources);
  return { say, changed: say !== said, ms: Date.now() - t0, checked };
}
