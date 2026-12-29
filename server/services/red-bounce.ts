/**
 * A RED CARD GOES BACK TO ITS AGENT BY ITSELF.
 *
 * A local delivery never reaches review red: the checks gate refuses the PATCH
 * and the agent, still in its turn, reads the output. A delivery from a node
 * does: the branch is planted, the card enters review, and only THEN the bar is
 * measured (`node-delivery-meter.ts`). When that measure came back red nothing
 * moved the card: it sat in review until a person (or a coordinator session)
 * read the red and pressed reject. Measured on 14/11/2026: 7d229fbf red on
 * `gates:fast` for 20 hours in review; in the week before, most of the rejects
 * written by hand said only "CI red" or "CI not measured".
 *
 * A red is not a judgement anybody has to make, so the server makes the move:
 * the card goes back to the agent with the failing command and its log.
 *
 * Two limits keep it from becoming a loop nobody watches:
 *   - the verdict must be about the commit the card delivers now
 *     (`checksCommit === deliveryCommit`): a red of the previous tip is history;
 *   - after `MAX_AUTO_BOUNCES` bounces with no word from a person in between,
 *     the card stays where it is and asks the person. Three rounds that end red
 *     mean the agent cannot get out alone.
 *
 * Pure: no db, no git, no timers. The router reads the card and executes.
 */
import { HUMAN_AUTHOR, parseStatusEvent } from "../../shared/board";
import { NO_BRANCH_REQUEUE_NOTE } from "../../shared/person-copy";
import { NO_PICTURES_NOTE } from "./cloud-visual-proof";

export const MAX_AUTO_BOUNCES = 3;

/** The first words of the note every bounce leaves: it is also how bounces are counted. */
export const RED_BOUNCE_NOTE = "Rimandata da sola all'agente: i check sono rossi";
/** First words of the note a delivery refused in the background leaves, for any reason but a red check. */
export const DELIVERY_REFUSED_NOTE = "Consegna rifiutata in background"; // allow-italian: the agent-facing wording is the data
/** The note a node delivery gets when its bar is red BEFORE it enters review: it uses no review round, but is capped by the same number. */
export const NODE_PRE_REVIEW_RED_NOTE = "Consegna dal nodo non entrata in review: i check sono rossi"; // allow-italian: the agent-facing wording is the data
/** The scheduled review's own note: its send-backs are not about a red bar, but they count in the same rounds. */
export const SCHEDULED_BOUNCE_NOTE = "Rimandata dal ripasso a orario";
/** The line of a card the scheduled review leaves to a person with no send-back left. It counts as no round. */
export const REVIEW_CAPPED_NOTE = "Ripasso a orario fermo sul commit"; // allow-italian: note on the card
/** First words of the reply the scheduled review gives to an agent's own question (sent as is, no round used). */
export const REVIEWER_ANSWER_NOTE = "Risposta del revisore alla tua domanda"; // allow-italian: the agent-facing wording is the data

/**
 * How the two notes of a conflict met by the land END (`tasks-land-conflict.ts`). They open with what was
 * found, which varies, so the ending is the mark.
 */
const CONFLICT_SEND_BACK_ENDS = ["Rimando all'agent per risolvere.", "Rimando all'agent per riconciliare."]; // allow-italian: the agent-facing wording is the data

/**
 * Is this `system` comment a send-back the agent must read (red bar, a node delivery refused before review,
 * scheduled review, reviewer's answer, a conflict at land, a node run with no branch)? The node refusal was missing: on 18/12 eight node cards were refused
 * three times each by the work-ref check and every rerun started blind, two minutes later, with the same work.
 */
export function isSystemSendBack(content: string): boolean {
  return content.startsWith(RED_BOUNCE_NOTE) || content.startsWith(NODE_PRE_REVIEW_RED_NOTE)
    || content.startsWith(SCHEDULED_BOUNCE_NOTE) || content.startsWith(REVIEWER_ANSWER_NOTE)
    || content.startsWith(DELIVERY_REFUSED_NOTE) || content.startsWith(NO_PICTURES_NOTE)
    || content.startsWith(NO_BRANCH_REQUEUE_NOTE) || CONFLICT_SEND_BACK_ENDS.some((end) => content.endsWith(end));
}

/** What the agent reads when its node delivery is refused before review: the round and the check's own text. */
export function nodePreReviewRedMessage(round: number, red: string): string {
  return `${NODE_PRE_REVIEW_RED_NOTE} (${round} di ${MAX_AUTO_BOUNCES}).\n\n${red.trim()}\n\nSistema il rosso nel tuo ramo e riconsegna.`;
}

/** The one-line reason a node card is parked with when the refusals ran out and the check is still red. */
export function nodePreReviewExhaustedReason(name: string, red: string): string {
  const first = red.trim().split("\n")[0]!.trim().slice(0, 200);
  return `La consegna del nodo «${name}» non entra in review: rifiutata ${MAX_AUTO_BOUNCES} volte di fila e il controllo è ancora rosso (${first}); serve una persona.`;
}

/**
 * Refusals before review of the delivery in course: the `NODE_PRE_REVIEW_RED_NOTE` notes since the card last
 * came back from review (a reviewer's send-back), or since a person last spoke or moved it. Counting the whole
 * life of the card spent the cap once and for all: every later delivery went to review unchecked.
 */
export function nodePreReviewBounces(comments: readonly RedBounceComment[]): number {
  return countBackTo(comments, (c) => {
    if (isPersonWord(c)) return true;
    if (c.kind !== "status") return false;
    const ev = parseStatusEvent(c.content);
    return (!!ev && ev.from === "review" && ev.to !== "review") || (c.author === HUMAN_AUTHOR && c.origin !== "api" && c.origin !== "mcp");
  }, (c) => c.kind !== "status" && c.author === "system" && c.content.startsWith(NODE_PRE_REVIEW_RED_NOTE));
}

/**
 * First words of the note a card gets when main goes red AFTER its land (`tasks-ci-phase.ts`). The work is
 * already on main and the job is a NEW commit on top of it, so "already in main, nothing to do" is the wrong
 * verdict for such a card: the dispatcher reads this mark to never close it that way.
 */
export const MAIN_RED_NOTE = "La CI su main è rossa dopo il land";

/** True when the card was last sent back by the post-land red on main, with no person's word since. */
export function reopenedByMainRed(comments: readonly RedBounceComment[]): boolean {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (isPersonWord(c)) return false;
    if (c.author === "system" && c.content.startsWith(MAIN_RED_NOTE)) return true;
  }
  return false;
}

/** First words of the `wait_reason` a card gets while its red is inherited: the rest is the check name. */
export const INHERITED_RED_WAIT = "rosso ereditato da main: "; // allow-italian: the board-facing wording is the data

/** Same red on this many different cards (this one included) within the window counts as inherited. */
const INHERITED_RED_CARDS = 3;
export const INHERITED_RED_WINDOW_MS = 3 * 3_600_000;

/** The check a `wait_reason` names, or null when the reason is not an inherited red. */
export function inheritedRedCheck(waitReason: string | null | undefined): string | null {
  return waitReason?.startsWith(INHERITED_RED_WAIT) ? waitReason.slice(INHERITED_RED_WAIT.length) : null;
}

/**
 * Which main CI jobs show a card check red. The card's checks and main's GitHub jobs carry different names:
 * the unit round runs in `unit`, the e2e round in the sharded `e2e (N)` jobs, `gates:fast` inside `gates`.
 * A check with no entry here only matches a job of the same name.
 */
const MAIN_JOBS_OF_CHECK: Record<string, RegExp> = {
  "unit-ci": /^unit$/,
  "test:touched:review": /^unit$/,
  "e2e-ci": /^e2e(?: \(\d+\))?$/,
  "gates-ci": /^gates(?:-\d+)?$/,
  "gates:fast": /^gates(?:-\d+)?$/,
  // The pull request's own jobs of ci.yml: main runs the same tests and guards under other names.
  "pr-unit": /^unit(?: \(\d+\))?$/,
  "pr-guards": /^gates-2$/,
};

/** True when one of main's red jobs is the one this card check runs in. */
export function mainShowsCheckRed(check: string, mainFailed: readonly string[]): boolean {
  const jobs = MAIN_JOBS_OF_CHECK[check];
  return mainFailed.some((job) => job === check || (jobs?.test(job) ?? false));
}

/**
 * The failing check that is not the card's fault, or null. A red is inherited when the same check is red on the
 * latest measured commit of main, or on the same rows of `INHERITED_RED_CARDS` or more different cards inside
 * the window (`otherCardsRed` counts the OTHER cards).
 */
export function inheritedRed(failedChecks: readonly string[], mainFailed: readonly string[], otherCardsRed: (check: string) => number): string | null {
  // The card is inherited only when EVERY measured red is: one red of its own keeps it the card's fault.
  if (failedChecks.length === 0) return null;
  for (const name of failedChecks) {
    if (!mainShowsCheckRed(name, mainFailed) && otherCardsRed(name) + 1 < INHERITED_RED_CARDS) return null;
  }
  return failedChecks[0];
}

export interface RedBounceCard {
  status: string;
  archived?: boolean;
  checksState: string | null;
  checksCommit: string | null;
  deliveryCommit: string | null;
  /** A card that asks a person something is that person's, red or not. */
  humanAsk?: string | null;
  /** The first failing check's name: `realign` (main did not merge into the branch) is stamped with no commit. */
  failedCheck?: string | null;
}

export interface RedBounceComment {
  author?: string | null;
  kind?: string | null;
  /** Where the comment came from; `api` and `mcp` are automation writing as the user, not a person. */
  origin?: string | null;
  content: string;
}

export type RedBounceVerdict =
  | { bounce: true; round: number }
  | { bounce: false; reason: string; exhausted?: boolean };

function sameCommit(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length, 40);
  return n >= 7 && a.slice(0, n) === b.slice(0, n);
}

/**
 * A word a person wrote on the card: signed `user`, a plain comment, and not automation that writes as the
 * user (`api`, `mcp`: reviewers, coordinators, scripts). One rule for every place that waits on a person.
 */
export function isPersonWord(c: Omit<RedBounceComment, "content">): boolean {
  return c.author === HUMAN_AUTHOR && c.origin !== "api" && c.origin !== "mcp" && (c.kind ?? "comment") === "comment";
}

/** Bounces since the last word a person wrote on the card. */
export function bouncesSinceHuman(comments: readonly RedBounceComment[]): number {
  return countBackTo(comments, isPersonWord, (c) => c.author === "system" && (c.content.startsWith(RED_BOUNCE_NOTE) || c.content.startsWith(SCHEDULED_BOUNCE_NOTE) || c.content.startsWith(DELIVERY_REFUSED_NOTE)));
}

/** The comments that `counts`, read from the newest back to the first one that `stops` (excluded). */
function countBackTo(comments: readonly RedBounceComment[], stops: (c: RedBounceComment) => boolean, counts: (c: RedBounceComment) => boolean): number {
  let n = 0;
  for (let i = comments.length - 1; i >= 0 && !stops(comments[i]!); i--) if (counts(comments[i]!)) n += 1;
  return n;
}

export function redBounceVerdict(
  card: RedBounceCard,
  comments: readonly RedBounceComment[],
  /** `uncapped` = the single count of the reconciler caps the send-back, not this one (`bounce-rounds.ts`). */
  opts: { turnLive: boolean; uncapped?: boolean },
): RedBounceVerdict {
  const no = (reason: string, exhausted = false): RedBounceVerdict => ({ bounce: false, reason, ...(exhausted ? { exhausted } : {}) });
  if (card.archived) return no("archived");
  if (card.status !== "review") return no("not in review");
  if (card.checksState !== "fail") return no("checks are not red");
  // A realign that conflicts stops before any command runs and records no commit: it is about the delivered branch.
  const realignRed = card.failedCheck === "realign" && !card.checksCommit;
  if (!realignRed && !sameCommit(card.checksCommit, card.deliveryCommit)) return no("the red is about another commit");
  if (opts.turnLive) return no("an agent turn is open on the card");
  if ((card.humanAsk ?? "").trim()) return no("the card asks a person something");
  const done = bouncesSinceHuman(comments);
  if (!opts.uncapped && done >= MAX_AUTO_BOUNCES) return no(`${done} bounces already, a person decides`, true);
  return { bounce: true, round: done + 1 };
}

/** What the agent reads when the scheduled review sends its card back: the round and the reason, not a red bar. */
export function scheduledBounceMessage(round: number, why: string): string {
  return [
    `${SCHEDULED_BOUNCE_NOTE} (giro ${round} di ${MAX_AUTO_BOUNCES}). Nessuno deve guardarla finché non lo risolvi.`,
    why,
    "Correggi nel tuo ramo, committa e rimetti in review con update_task(status=\"review\"). " +
      "Se per uscirne serve una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.",
  ].join("\n\n");
}

/**
 * What the agent reads when its card comes back after the rounds ran out, on a board whose reviewer covers
 * classes: a CI outcome never becomes a question for a person, the log goes back to the agent.
 */
export function redExhaustedMessage(round: number, log: string): string {
  return [
    `${RED_BOUNCE_NOTE} (giro ${round}, oltre i ${MAX_AUTO_BOUNCES} previsti). Nessuno deve guardarla finché sono rossi.`,
    log,
    "I giri di prima non hanno risolto: cambia approccio invece di ripetere lo stesso rimedio. Committa nel tuo ramo e rimetti in review con update_task(status=\"review\"). " +
      "Se per uscirne serve davvero una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.",
  ].join("\n\n");
}

/** What the agent reads when the bar gave no outcome after every measure, on a board whose reviewer covers classes. */
export function noOutcomeMessage(commit: string, tries: number): string {
  return `La barra non ha dato un esito su \`${commit.slice(0, 8)}\` dopo ${tries} misure. Leggi l'ultima riga dei check nel thread, correggi ciò che la blocca (o consegna un commit nuovo) e rimetti in review con update_task(status="review").`;
}

/** What the agent reads when its card comes back: the round and the failing output. */
export function redBounceMessage(round: number, checksComment: string, failLines: readonly string[] = []): string {
  return [
    `${RED_BOUNCE_NOTE} (giro ${round} di ${MAX_AUTO_BOUNCES}). Nessuno deve guardarla finché sono rossi.`,
    checksComment,
    // The log rows that name the failing tests: a card that came back saw "unit-ci red" and measured another gate.
    ...(failLines.length ? [["Righe `(fail)` del log (il rosso è nel tuo codice, un merge di main non lo cura):", ...failLines.map((l) => `  ${l}`)].join("\n")] : []),
    "Sistema il rosso nel tuo ramo, committa e rimetti in review con update_task(status=\"review\"). " +
      "Se per uscirne serve una decisione di una persona, dillo con human_ask: solo allora la card aspetta qualcuno.",
  ].join("\n\n");
}
