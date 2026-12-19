/**
 * Free models for mechanical cards: which card may run on one, and when the
 * quality gate sends it back to a paid model.
 *
 * Why it exists: the Claude quota runs out before the week does, and a good
 * share of cards are mechanical (translations, sweeps, docs, tests to write,
 * refactors under green tests). Those can run on the free channels behind
 * free-router (in-server, /free-router/v1), reached through jcode, which is the one
 * runtime with tools that speaks OpenAI chat completions.
 *
 * Pure on purpose: the dispatcher, the checks gate and the client picker all
 * ask the same questions and must get the same answers.
 *
 * Two hard limits, both about what a free tier may do with a prompt (it may
 * train on it): a private board never goes free, and neither does a card that
 * touches security, merges, data migrations or real people's data.
 */

/** Id of the free-router endpoint in Settings (`/api/providers/endpoints`). */
export const FREE_ENDPOINT_ID = 'free-router';

/** The runtime that runs a free card: jcode over ACP, with tools. */
export const FREE_RUNTIME = 'jcode';

/** jcode model ids served by free-router. `free-auto` tries the channels in
 *  order of intelligence and skips the ones answering 429. */
export const FREE_MODELS = ['free-auto', 'free-auto:nim-nemotron-ultra'] as const;
export const DEFAULT_FREE_MODEL = FREE_MODELS[0];

/** Board or card selection meaning "Auto, but free on mechanical cards". */
export const FREE_AUTO_SELECTION = 'free:auto';

/** Two rejections from the gate and the card goes back to a paid model. */
export const FREE_GATE_MAX_REJECTIONS = 2;

/** Prefix of the thread comment that records a rejection: counting them in the
 *  thread keeps the count where the reason already lives, with no new column. */
export const FREE_GATE_REJECT_MARK = '**Cancello gratuiti: bocciata.**';
export const FREE_GATE_FALLBACK_MARK = '**Cancello gratuiti: torna a un modello a pagamento.**'; // allow-italian: board notes are written in Italian like every other service comment

export function isFreeModelId(model: string | null | undefined): boolean {
  if (!model) return false;
  return model === 'free-auto' || model.startsWith('free-auto:') || model.startsWith('free-');
}

/** True when a stored task or board model value names a free model. */
export function isFreeTaskModel(value: string | null | undefined): boolean {
  const v = value?.trim();
  if (!v) return false;
  if (v === FREE_AUTO_SELECTION) return false;
  if (v.startsWith(`${FREE_RUNTIME}:`)) return isFreeModelId(v.slice(FREE_RUNTIME.length + 1));
  return isFreeModelId(v);
}

export function isFreeAutoSelection(value: string | null | undefined): boolean {
  return value?.trim() === FREE_AUTO_SELECTION;
}

/** Boards whose cards carry real people's data or private notes. */
const PRIVATE_BOARD = /(^|[-_/])(jarvis|private|privat[oa]|attilio)([-_/]|$)/i;

export function isPrivateBoard(board: { id: string; slug?: string | null; path?: string | null; incognito?: boolean | null }): boolean {
  if (board.incognito) return true;
  return [board.id, board.slug, board.path].some((v) => !!v && PRIVATE_BOARD.test(v));
}

/** Never free, whatever the board says. Italian and English, since cards come in both. */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\b(sicurezza|security|vulnerabilit\w*|cve|secret[si]?|segret[oi]|credenzial\w*|password|token di accesso|oauth|permess[oi] di accesso|auth\w*)\b/i, 'sicurezza'],
  [/\b(merge|unione|unir[ea]|land(ing)?|atterr\w*|rebase)\b/i, 'unione'],
  [/\b(migrazion\w*|migration[s]?|migrare|schema del db|alter table|backfill)\b/i, 'migrazione di dati'],
  [/\b(dati (personali|dei clienti|di persone)|clienti? ver[oi]|gdpr|codice fiscale|buste? paga|iban|anagrafic\w*|persone vere|pii)\b/i, 'dati di persone vere'],
];

/** What makes a card mechanical. One match is enough; none means "not sure", and not sure stays paid. */
const MECHANICAL: Array<[RegExp, string]> = [
  [/\b(tradu\w*|translat\w*|traduzion\w*|i18n|l10n|lingue|locali[sz]\w*)\b/i, 'traduzione'],
  [/\b(sweep|censiment\w*|elenc[ao] (tutti|i)|trova tutti|call site|rinomin\w*|rename)\b/i, 'sweep'],
  [/\b(documentazion\w*|docs?|readme|commenti|jsdoc|changelog)\b/i, 'documentazione'],
  [/\b(scriv\w* (i |dei )?test|test da scrivere|aggiung\w* (i |dei )?test|copertura|coverage|write tests?)\b/i, 'test da scrivere'], // allow-italian: the reason lands in the Italian thread
  [/\b(refactor\w*|estra[ir]\w* (in|una)|dedup\w*|pulizia del codice)\b.*\b(test (gi[aà] )?verdi|green tests?|con i test)\b/is, 'refactor con test verdi'],
  [/\b(typo|refuso|refusi|lint|formattazion\w*)\b/i, 'ritocco meccanico'],
];

export interface FreeRouteInput {
  board: { id: string; slug?: string | null; path?: string | null; incognito?: boolean | null };
  text: string;
  description?: string | null;
  /** Rejections already recorded in the thread by the free gate. */
  gateRejections?: number;
}

export type FreeRouteVerdict =
  | { free: true; reason: string }
  | { free: false; reason: string };

/** May this card run on a free model? The answer carries the reason, for the thread. */
export function freeRouteVerdict(input: FreeRouteInput): FreeRouteVerdict {
  if (isPrivateBoard(input.board)) return { free: false, reason: 'board privata: i gratuiti possono addestrare sui prompt' }; // allow-italian: thread note, Italian like every service comment
  if ((input.gateRejections ?? 0) >= FREE_GATE_MAX_REJECTIONS) {
    return { free: false, reason: `il cancello ha bocciato ${input.gateRejections} volte` };
  }
  const body = `${input.text}\n${input.description ?? ''}`;
  for (const [re, label] of FORBIDDEN) if (re.test(body)) return { free: false, reason: label };
  // Mechanical is read on the title alone: descriptions mention docs, tests
  // and comments on nearly every card, and read whole they made a debugging
  // card look like a docs card (measured on 1500 closed cards, 07/12).
  for (const [re, label] of MECHANICAL) if (re.test(input.text)) return { free: true, reason: label };
  return { free: false, reason: 'non è una card meccanica' }; // allow-italian: thread note, Italian like every service comment
}

/** Rejections recorded in a thread, by the comment mark. */
export function countFreeGateRejections(comments: ReadonlyArray<{ content?: string | null }>): number {
  return comments.filter((c) => (c.content ?? '').startsWith(FREE_GATE_REJECT_MARK)).length;
}

export interface FreeGateOutcome {
  /** Whether the delivery may go on to review. */
  pass: boolean;
  /** Comments to add to the thread, in order. */
  comments: string[];
  /** When set, the card's model becomes this value: the paid fallback. */
  fallbackModel?: string | null;
}

/**
 * The gate on a delivery made by a free model. `checksOk` is the bar (tests and
 * CI); `verifier` is a paid model's verdict on the diff, never the free one
 * that wrote it. A red bar is the ordinary path and adds nothing here.
 */
export function freeGateOutcome(args: {
  checksOk: boolean;
  verifier: { approve: boolean; reason: string } | null;
  priorRejections: number;
}): FreeGateOutcome {
  if (!args.checksOk) return { pass: false, comments: [] };
  if (args.verifier?.approve) return { pass: true, comments: [] };
  const reason = args.verifier?.reason?.trim() || 'il verifier a pagamento non ha risposto: senza la sua lettura non si chiude'; // allow-italian: thread note, Italian like every service comment
  const rejections = args.priorRejections + 1;
  const comments = [`${FREE_GATE_REJECT_MARK} (${rejections}/${FREE_GATE_MAX_REJECTIONS}) ${reason}`];
  if (rejections >= FREE_GATE_MAX_REJECTIONS) {
    comments.push(`${FREE_GATE_FALLBACK_MARK} Due bocciature sul diff del modello gratuito. Ultimo motivo: ${reason}`); // allow-italian: thread note, Italian like every service comment
    // `null` = Auto: with two rejections in the thread `freeRouteVerdict` says
    // no, so Auto can only pick a paid model.
    return { pass: false, comments, fallbackModel: null };
  }
  return { pass: false, comments };
}

/** One channel of free-router's GET /v1/usage. */
export interface FreeUsageChannel {
  id: string;
  requests: number;
  tokens: number;
  estimated: number;
  cap: { unit: 'tokens' | 'requests'; limit: number; period: string } | null;
  remaining: number | null;
  benched: string | null;
}

export interface FreeUsageReport {
  day: string;
  total_tokens: number;
  channels: FreeUsageChannel[];
}

/** What the picker and the hub draw: today's free tokens, and the channels
 *  worth a line (used today, or with a known cap), busiest first. */
export function freeUsageRows(report: FreeUsageReport | null): { usedTokens: number; rows: FreeUsageChannel[] } {
  if (!report) return { usedTokens: 0, rows: [] };
  const rows = report.channels
    .filter((c) => c.requests > 0 || c.cap)
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  return { usedTokens: report.total_tokens, rows };
}
