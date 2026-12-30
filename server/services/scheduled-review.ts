/**
 * THE SCHEDULED REVIEW: technical cards in review are looked at by the clock,
 * not when a person happens to notice them.
 *
 * Measured on 25/11/2026: 19 cards in review, then 18 more within an hour and a
 * half. The technical ones (no question for a person, nothing a person must
 * see) waited until somebody asked, and meanwhile cards from the nodes held the
 * PC's slots. The automatic land (`auto-land.ts`) only moves a card that is
 * labelled invisible with a whole green bar; the red bounce
 * (`red-bounce.ts`) only moves a card whose bar already says red. A card with
 * no bar verdict at all sat between the two.
 *
 * This pass is the third door, on the same sweep (`sweepAutoLand`). For a card
 * whose bar is green on the delivered commit it:
 *   1. sends back a commit already bounced once and delivered again unchanged
 *      (the red goes first), and a "already on main" claim origin/main does not bear out;
 *   2. reads the branch in a throwaway checkout of its own commit: does main
 *      still merge into it, and do the test files the delivery touched pass?
 *   3. asks a model other than the writer for the judgement of SENSE: does the
 *      diff do what the card asks, does it contradict a decision in the thread?
 *      The same reviewer answers the agent's technical questions.
 * A clearing verdict is written as a row of the card's bar, and the land is then
 * ASKED of `autoLandVerdict`: this module never lands by itself, so everything
 * that verdict knows (the whole bar on the commit, a person who spoke after the
 * review, a question in the thread, open steps, a dispatch error, live turns)
 * keeps holding. What a person must judge (a place `personPlace` names) is never
 * decided here. The rule is off by default (`scheduledReviewMinutes`, 0).
 *
 * A board may also list the classes the reviewer COVERS (`reviewerCovers`, empty by default: then nothing
 * below applies and the pass is exactly the one above). With a list:
 *   - a "person" verdict of a covered class is decided by the reviewer (ok or reject), not passed on;
 *     money, real people and the CI's judge stay a person's even when listed;
 *   - a diff too large to read whole is judged in pieces (all must be ok) or sent back to be split, never
 *     handed to a person; a technical question always gets an answer;
 *   - a board with no bar is judged by merge-tree and sense (the land stays a gesture: it is asked as ever);
 *   - a card with no branch and no commit closes only on proof in the thread (`scheduled-review-nocode.ts`);
 *   - every outcome is recorded with its reason (`record`).
 *
 * Pure decisions and injected doors: the checkout, the test run and the model
 * are the router's, so the bar of this module is a test with no git.
 * `ai_review_reminded_at` is the stamp of the last pass, as the review
 * reminder already used it: a card is looked at again only after the interval.
 */
import { ciRedMessage, type ReviewCi } from "./review-ci-gate";
import { personPlace, sameCommit } from "./auto-land";
import { asksOnlyApproval, effectiveReviewerCovers, type PersonPath } from "../../shared/workflow";
import { judgeNoCode, type ThreadLine } from "./scheduled-review-nocode";

/** A reviewer's note or reason lists every request of the card: this is how much of it is kept. */
export const MAX_SENSE_TEXT = 4_000;

/** Last line of a send-back the sense reviewer wrote: which PR body it had read (see `earlierSendBack`). */
export const PR_MARK = /\[pr:([0-9a-f]{12}|unread)\]/;

export interface ScheduledReviewCard {
  id: string;
  projectId: string;
  status: string;
  humanAsk?: string | null;
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  /** The bar's verdict and the commit it measured: only a commit the bar cleared is judged. */
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  checksCommit: string | null;
  /** Last scheduled pass (ISO), `null` = never looked at. */
  lastPassAt: string | null;
  /** When the card entered review (ISO); a card younger than half the interval is left to the other doors. */
  reviewAt: string | null;
  /** The card was sent back while it delivered this very commit: the send-back asked for more work than the commit holds. */
  sentBackOnCommit?: boolean;
  /** The bar already holds the pass's clearing row for this commit: tests and sense are not run again. */
  judgedCommit?: boolean;
  /** The class the agent declared for its question (`human_ask_class`). */
  humanAskClass?: string | null;
  /** The card's own words, for the card with no delivery. */
  title?: string;
  description?: string;
  /** The board declares a bar (a check of its own, or a row on the card). `false` = nothing could ever be green. */
  boardHasBar?: boolean;
  /** Who decided the land (`human` or `auto`), once somebody did. */
  landIntent?: string | null;
  /** The card's phase (`ci` once the land is decided and the CI phase owns it). */
  stage?: string | null;
}

/** A card with a land decided, or in the CI phase, has finished its review round: the CI phase decides from there. */
export const inCiPhase = (card: { landIntent?: string | null; stage?: string | null }): boolean => !!card.landIntent || card.stage === "ci";

/** What one call of the reviewer model is asked beyond the plain judgement. */
export interface SenseOptions {
  /** Piece `index` (1-based) of `of`: the diff does not fit whole. */
  chunk?: { index: number; of: number };
  /** The reviewer said "person" for this covered class: it must now say ok or reject. */
  mustDecide?: string;
  /** The agent's question is technical: the verdict is an answer. */
  technicalAsk?: boolean;
  /** Only the answer to the question is wanted now. */
  mustAnswer?: boolean;
}

/** One row of the record of outcomes. */
export interface OutcomeRecord { taskId: string; commit: string | null; outcome: ScheduledReviewOutcome; reason: string; at: string }

/** A failed test: the file always, the test name when the runner said it. */
export interface TestFailure { file: string; test?: string }

export type InspectionReport =
  /** The inspection could not be made (no repo, no checkout): the card is not judged. */
  | { kind: "unmeasured"; why: string }
  | { kind: "conflict"; files: string[] }
  | { kind: "red"; failures: TestFailure[] }
  | { kind: "green"; tested: string[] };

/**
 * The judgement of SENSE, by a model other than the one that wrote the delivery:
 * does the diff do what the card asks, and does it contradict a decision written
 * in the thread? A green bar proves the code is not broken, not that it is right
 * (25/11: a delivery counted cards in review as taking places from the nodes, the
 * opposite of the card's purpose, with every test green because they were written
 * on the same mistaken idea).
 */
export type SenseVerdict =
  /** `requests` is the list the chat check writes, one line per request, in an ok and in a reject (request-audit.ts). */
  | { kind: "ok"; note: string; requests?: string[] }
  /** `missing` quotes the person's words of each request a reading found unanswered (request-audit.ts). */
  | { kind: "reject"; why: string; mark?: string; missing?: string[]; requests?: string[] }
  /** A technical question the agent put to a person, answered by the reviewer. */
  | { kind: "answer"; text: string }
  /** What only a person can judge (spend, public, irreversible, real people, a UI to look at); `class` is the one the reviewer names. */
  | { kind: "person"; why: string; class?: string }
  | { kind: "unmeasured"; why: string };

export interface ScheduledReviewDeps {
  /** Paths of the delivery at `commit`; `null` = git could not say. */
  files(card: ScheduledReviewCard): Promise<string[] | null>;
  /** The board's own paths a person must look at. */
  personPaths(projectId: string): readonly PersonPath[];
  /** Checkout of `card.deliveryCommit`, merge-tree against main, the touched tests run (not those `unitRanInCi` covers). */
  inspect(card: ScheduledReviewCard, files: readonly string[], unitRanInCi?: boolean): Promise<InspectionReport>;
  /** Shas the card's last words call "already on main" that origin/main does not have; `null` = could not check. */
  falseMainClaims(card: ScheduledReviewCard): Promise<string[] | null>;
  /** Is the delivered commit already contained in origin/main? `null` = could not check. */
  /** `undone` / `unclear`: main's history holds the commit, but its work was taken back or cannot be read. */
  onMain(card: ScheduledReviewCard): Promise<boolean | "undone" | "unclear" | null>;
  /** The first commit of the delivery's whole branch that main does not have; `null` = none; `undefined` = could not tell. */
  outsideMain(card: ScheduledReviewCard): Promise<string | null | undefined>;
  /** Why this very commit was already sent back by a pass (an agent redelivering it unchanged), or `null`. */
  bouncedBefore(card: ScheduledReviewCard): string | null | Promise<string | null>;
  /** The sense review: one model session for this one card. */
  sense(card: ScheduledReviewCard, files: readonly string[], options?: SenseOptions): Promise<SenseVerdict>;
  /** The classes this board's reviewer covers (`reviewerCovers`); absent or empty = the pass is the plain one. */
  covers?(projectId: string): readonly string[];
  /** In how many pieces the delivery's diff is read: 1 = whole, 0 = it cannot be cut small enough; `null` = could not tell (read as whole). */
  diffChunks?(card: ScheduledReviewCard): Promise<number | null>;
  /** The card's thread for a card with no delivery; `null` = could not read it. */
  thread?(card: ScheduledReviewCard): Promise<ThreadLine[] | null>;
  /** Write one outcome of a pass in the table of outcomes. */
  record?(entry: OutcomeRecord): void;
  /** The CI of the delivery's pull request, asked before anything is spent on it; absent = not asked. */
  prCi?(card: ScheduledReviewCard): Promise<ReviewCi>;
  turnIsLive(card: ScheduledReviewCard): boolean;
  /** Read the card again: has it entered the CI phase or had its land decided since the pass was queued? */
  decidedSince?(card: ScheduledReviewCard): boolean;
  /** Send the card back to its agent with `why`; `true` = it left review. */
  bounce(card: ScheduledReviewCard, why: string): boolean;
  /** Has the card used all its automatic send-backs? A refused one is then a person's turn. */
  roundsSpent?(card: ScheduledReviewCard): boolean;
  /** Was this very commit already left to a person with no send-back left, and has nobody spoken since? */
  leftAtCap?(card: ScheduledReviewCard): boolean;
  /** Write on the card why it now waits for a person, once per commit. */
  sayCapped?(card: ScheduledReviewCard, why: string): void;
  /** Answer the agent's technical question and send the card back; `true` = it left review. */
  answer(card: ScheduledReviewCard, text: string): boolean;
  /** Write the verdict as a row of the card's bar, so the automatic land's verdict reads it. */
  clear(card: ScheduledReviewCard, note: string): void;
  /** Offer the card to the automatic land's own verdict; `true` = it said yes. */
  land(card: ScheduledReviewCard): Promise<boolean>;
  /** Close a card whose delivery is already on origin/main, with git's proof and no merge; `true` = it closed. */
  close(card: ScheduledReviewCard, proof: string): boolean;
  /** Close a card with no delivery on the proof written in its thread, no merge; `true` = it closed. */
  closeWithProof?(card: ScheduledReviewCard, proof: string): boolean;
  /** Write the stamp of this pass. */
  stamp(card: ScheduledReviewCard, atIso: string): void;
  /** One line for a card left alone for a reason somebody should see. */
  log?(line: string): void;
}

/** `closed` = a card with no delivery closed on the proof in its thread. */
export type ScheduledReviewOutcome = "skipped" | "bounced" | "answered" | "landed" | "held" | "unmeasured" | "person" | "closed";

/** The most pieces a diff is cut in: each is a model call against the day's cap. */
export const MAX_DIFF_CHUNKS = 4;

const short = (commit: string) => commit.slice(0, 8);

/** Is this card due for a pass at `nowMs`? Pure: age and stamp only. */
export function scheduledReviewDue(card: ScheduledReviewCard, nowMs: number, everyMinutes: number, opts: { immediate?: boolean; noDelivery?: boolean } = {}): boolean {
  if (everyMinutes <= 0 || card.status !== "review" || inCiPhase(card)) return false;
  // A card with no branch and no commit is due only where the board covers it (`noDelivery`); one with half a delivery never is.
  if (!(opts.noDelivery && !card.deliveryBranch && !card.deliveryCommit) && (!card.deliveryBranch || !card.deliveryCommit)) return false;
  const every = everyMinutes * 60_000;
  const since = (iso: string | null) => (iso ? nowMs - Date.parse(iso) : Number.POSITIVE_INFINITY);
  const sincePass = since(card.lastPassAt);
  if (Number.isFinite(sincePass) ? sincePass < every : false) return false;
  // A bar that just turned green is the signal itself: the pass has nothing to wait for.
  if (opts.immediate) return true;
  // A card that just arrived is still inside the agent's own delivery round.
  const sinceReview = since(card.reviewAt);
  return !(Number.isFinite(sinceReview) && sinceReview < every / 2);
}

/** What the agent reads when the pass sends its card back; the commit is named so a redelivery of it is recognised. */
export function scheduledReviewMessage(commit: string, report: Extract<InspectionReport, { kind: "conflict" | "red" }>): string {
  const head = `Ripasso a orario su \`${short(commit)}\`:`;
  if (report.kind === "conflict") {
    return `${head} il merge con main non è pulito, conflitto in ${report.files.slice(0, 5).join(", ")}. Rifai la base: \`git fetch origin main && git rebase origin/main\`, risolvi i conflitti e rimetti in review.`;
  }
  const named = report.failures.slice(0, 5).map((f) => (f.test ? `${f.file} (test: ${f.test})` : f.file));
  return `${head} i test toccati dalla consegna sono rossi in ${named.join("; ")}. Correggi il codice o il test nel tuo ramo e rimetti in review.`;
}

/** The same commit delivered again after a red: the red goes first, and the message says nothing changed. */
export function redeliveryMessage(commit: string, earlier: string): string {
  const mark = PR_MARK.exec(earlier)?.[0];
  const todo = mark ? "Cambia il codice, o scrivi nella PR ciò che manca, prima di rimettere in review." : "Cambia il codice, non rimettere in review lo stesso commit.";
  return `Ripasso a orario su \`${short(commit)}\`: è lo stesso commit già rimandato, senza modifiche. Il rosso resta: ${earlier.replace(PR_MARK, "").trim()} ${todo}${mark ? `\n\n${mark}` : ""}`;
}

/** What a diff too large to be cut small enough tells the agent. */
export function splitMessage(commit: string, chunks: number): string {
  const how = chunks === 0 ? "un singolo file supera da solo ciò che il revisore legge" : `servirebbero ${chunks} pezzi di lettura, più del massimo di ${MAX_DIFF_CHUNKS}`;
  return `Ripasso a orario su \`${short(commit)}\`: la consegna è troppo grande per essere giudicata (${how}). Spezzala in più consegne più piccole, una per ambito, e rimetti in review la prima.`;
}

/** What a card with no delivery and no proof in its thread tells the agent. */
export function noProofMessage(): string {
  return "Ripasso a orario: questa card non ha né ramo né commit e nel thread non c'è una prova di ciò che hai fatto. Scrivi la prova (un link, l'uscita di un comando, un riferimento a file e riga o un commit) e rimettila in review; se il lavoro richiede codice, consegnalo.";
}

interface Pass { outcome: ScheduledReviewOutcome; reason: string }
const pass = (outcome: ScheduledReviewOutcome, reason = ""): Pass => ({ outcome, reason });

/** One card's pass. The caller has already checked `scheduledReviewDue`. */
export async function reviewScheduled(card: ScheduledReviewCard, deps: ScheduledReviewDeps, now: Date = new Date()): Promise<ScheduledReviewOutcome> {
  // A pass queued before the card entered the CI phase must not write into it: every write door re-reads the card first.
  const decided = () => deps.decidedSince?.(card) === true;
  const guarded: ScheduledReviewDeps = {
    ...deps,
    bounce: (c, why) => (decided() ? false : deps.bounce(c, why)),
    answer: (c, text) => (decided() ? false : deps.answer(c, text)),
    clear: (c, note) => { if (!decided()) deps.clear(c, note); },
    land: async (c) => (decided() ? false : deps.land(c)),
    close: (c, proof) => (decided() ? false : deps.close(c, proof)),
    closeWithProof: deps.closeWithProof ? (c, proof) => (decided() ? false : deps.closeWithProof!(c, proof)) : undefined,
  };
  const { outcome, reason } = decided() ? pass("skipped") : await passOnCard(card, guarded, now);
  if (outcome === "skipped") return outcome;
  if (card.deliveryCommit) deps.log?.(`[scheduled-review] ${card.id.slice(0, 8)} ${short(card.deliveryCommit)} ${outcome}`);
  try { deps.record?.({ taskId: card.id, commit: card.deliveryCommit, outcome, reason: reason.slice(0, MAX_SENSE_TEXT), at: now.toISOString() }); }
  catch (e) { deps.log?.(`[scheduled-review] ${card.id.slice(0, 8)} esito non registrato: ${String(e)}`); }
  return outcome;
}

type Sensed = SenseVerdict | { kind: "split"; why: string; chunks: number };

/**
 * The sense review of a board that covers classes: the diff in as many pieces as it takes (all must be ok), a
 * "person" of a covered class decided by the reviewer, a technical question always answered. A diff no cut can
 * make readable comes back as `split`, never as a person's.
 */
async function senseCovered(card: ScheduledReviewCard, files: readonly string[], deps: ScheduledReviewDeps, covered: readonly string[]): Promise<Sensed> {
  const decide = effectiveReviewerCovers(covered);
  const ask = (card.humanAsk ?? "").trim();
  // A question is the reviewer's to answer when it is technical, unclassed, or of a class this board covers.
  const cls = card.humanAskClass ?? "";
  const technical = !!ask && !asksOnlyApproval(ask) && (!cls || cls === "technical" || decide.includes(cls));
  const chunks = (await deps.diffChunks?.(card).catch(() => null)) ?? 1;
  if (chunks === 0 || chunks > MAX_DIFF_CHUNKS) return { kind: "split", why: "the diff cannot be read whole nor in pieces", chunks };
  const one = async (o: SenseOptions): Promise<SenseVerdict> => {
    const v = await deps.sense(card, files, o);
    if (v.kind === "person" && v.class && decide.includes(v.class)) return deps.sense(card, files, { ...o, mustDecide: v.class });
    return v;
  };
  const notes: string[] = [];
  for (let i = 1; i <= chunks; i++) {
    const v = await one({ chunk: { index: i, of: chunks }, ...(technical ? { technicalAsk: true } : {}) });
    if (v.kind !== "ok") return v;
    notes.push(v.note);
  }
  if (technical) {
    const v = await one({ chunk: { index: 1, of: chunks }, technicalAsk: true, mustAnswer: true });
    if (v.kind === "answer" || v.kind === "reject" || v.kind === "unmeasured") return v;
    return { kind: "person", why: "a technical question the reviewer did not answer" };
  }
  return { kind: "ok", note: chunks === 1 ? notes[0]! : `giudicata in ${chunks} pezzi: ${notes.join("\n")}`.slice(0, MAX_SENSE_TEXT) };
}

/** A card in review with no branch and no commit: closed only on the proof in its thread, never when the words or a person say otherwise. */
async function passNoDelivery(card: ScheduledReviewCard, deps: ScheduledReviewDeps, now: Date): Promise<Pass> {
  if (!deps.thread || deps.turnIsLive(card)) return pass("skipped");
  deps.stamp(card, now.toISOString());
  const thread = await deps.thread(card).catch(() => null);
  if (!thread) return pass("unmeasured", "the thread could not be read");
  const d = judgeNoCode({ title: card.title ?? "", description: card.description ?? "", humanAsk: card.humanAsk ?? "", thread, reviewAt: card.reviewAt });
  if (d.kind === "person") {
    // An open question that is the card's only reason for a person: asked of the reviewer when it is technical, unclassed
    // or of a class the board covers. The reviewer may still say it is a person's, and then it is.
    const cls = card.humanAskClass ?? "";
    const answerable = !!d.ask && !asksOnlyApproval(d.ask) && (!cls || cls === "technical" || effectiveReviewerCovers(deps.covers?.(card.projectId) ?? []).includes(cls));
    if (!answerable) return pass("person", d.why);
    const v = await deps.sense({ ...card, humanAsk: d.ask! }, [], { technicalAsk: true, mustAnswer: true }).catch((e): SenseVerdict => ({ kind: "unmeasured", why: String(e) }));
    if (v.kind === "answer") return deps.answer(card, v.text) ? pass("answered", "a technical question answered") : pass("held", "the answer could not be sent");
    if (v.kind === "unmeasured") return pass("unmeasured", v.why);
    return pass("person", v.kind === "person" ? `${d.why}: ${v.why}` : d.why);
  }
  if (d.kind === "agent") return deps.bounce(card, noProofMessage()) ? pass("bounced", d.why) : pass("person", `${d.why}; the send-back is exhausted`);
  return deps.closeWithProof?.(card, d.proof) ? pass("closed", d.proof) : pass("held", "the close was refused");
}

/**
 * The send-back of a delivery. Refused because the rounds are spent, the card is a
 * person's and says why: staying silent would ask the model again at every pass,
 * until one "ok" by chance landed it.
 */
function sendBack(card: ScheduledReviewCard, deps: ScheduledReviewDeps, why: string, reason: string, refused: Pass = pass("skipped")): Pass {
  if (deps.bounce(card, why)) return pass("bounced", reason);
  if (deps.decidedSince?.(card) === true || deps.turnIsLive(card) || !deps.roundsSpent?.(card)) return refused;
  deps.sayCapped?.(card, reason);
  return pass("person", `${reason}; the send-back is exhausted`);
}

async function passOnCard(card: ScheduledReviewCard, deps: ScheduledReviewDeps, now: Date): Promise<Pass> {
  const commit = card.deliveryCommit;
  const covered = deps.covers?.(card.projectId) ?? [];
  if (!commit) return covered.length > 0 && !card.deliveryBranch ? passNoDelivery(card, deps, now) : pass("skipped");
  // A board that covers classes and declares no bar has nothing that could ever be green: merge-tree and sense decide.
  const noBar = covered.length > 0 && card.boardHasBar === false && (card.checksState === null || card.checksState === "unknown");
  // Only a commit the bar already cleared is judged: a running, missing or red bar belongs to the other doors.
  if (!noBar && (card.checksState !== "pass" || !sameCommit(card.checksCommit, commit))) return pass("skipped");
  if (deps.turnIsLive(card) || deps.leftAtCap?.(card)) return pass("skipped");
  // Every pass is stamped before it starts, whatever it ends in: an unmeasured card, a held land or a person's card
  // is looked at again after the interval, never at the next beat (a pass runs git and tests).
  deps.stamp(card, now.toISOString());
  const files = await deps.files(card).catch(() => null);
  if (files === null) return pass("unmeasured", "git could not list the delivery's files");
  const extra = deps.personPaths(card.projectId);
  const place = files.map((f) => personPlace(f, extra)).find((p) => p !== null);
  if (place) return pass("person", `the delivery touches ${place}`);

  const earlier = await deps.bouncedBefore(card);
  if (earlier) return sendBack(card, deps, redeliveryMessage(commit, earlier), "the same commit delivered again after a red");

  const claims = await deps.falseMainClaims(card).catch(() => null);
  if (claims && claims.length > 0) {
    const why = `Ripasso a orario su \`${short(commit)}\`: dici che ${claims.slice(0, 5).join(", ")} è già su main, ma origin/main non ha quel commit. Consegna il lavoro invece di dichiararlo fatto.`;
    return sendBack(card, deps, why, "a claim of already on main that origin/main does not bear out");
  }

  // `null` is "could not tell", never "no": the card then goes through the ordinary review below.
  const onMain = await deps.onMain(card).catch(() => null);
  // Neither a green row nor a close on work main may not have any more.
  if (onMain === "undone") return pass("person", "the delivered work was taken back from main");
  if (onMain === "unclear") return pass("unmeasured", "git could not say whether the delivered work is still on main");
  // A card sent back on this very commit asked for more work than the commit holds: being on main does not close it.
  if (onMain === true && !card.sentBackOnCommit) {
    const ask = (card.humanAsk ?? "").trim();
    if (ask && !asksOnlyApproval(ask)) return pass("person", "the card carries a question");
    // The delivered commit on main is not the delivery: the same question about the whole branch the land asks.
    const outside = card.deliveryBranch ? await deps.outsideMain(card).catch(() => undefined) : null;
    if (outside === undefined) return pass("held", "git could not say whether the whole branch is on main");
    if (outside !== null) return pass("person", `the branch also has commit ${short(outside)}, not on main`);
    deps.clear(card, "il commit consegnato è già contenuto in origin/main (git merge-base --is-ancestor)");
    return deps.close(card, `\`${short(commit)}\` è già contenuto in origin/main (git merge-base --is-ancestor): niente da fondere`) ? pass("landed", "already on origin/main") : pass("held", "the close was refused");
  }

  // The verdict on this commit is already a row of the bar (the land was held): ask the land again, run nothing.
  if (card.judgedCommit) {
    const ask = (card.humanAsk ?? "").trim();
    if (ask && !asksOnlyApproval(ask)) return pass("person", "the card carries a question");
    return (await deps.land(card)) ? pass("landed", "the land was asked again") : pass("held", "the land verdict still refuses");
  }

  const ci = await deps.prCi?.(card);
  if (ci?.kind === "red") return sendBack(card, deps, ciRedMessage(commit, ci.name), `pull request CI red: ${ci.name}`);
  if (ci?.kind === "waiting" || ci?.kind === "expired") return pass("held", `pull request CI: ${ci.why}`);

  const report = await deps.inspect(card, files, ci?.kind === "go" && !!ci.unitRan).catch((e): InspectionReport => ({ kind: "unmeasured", why: String(e) }));
  if (report.kind === "unmeasured") { deps.log?.(`[scheduled-review] ${card.id.slice(0, 8)} non misurata: ${report.why}`); return pass("unmeasured", report.why); }
  if (report.kind !== "green") return sendBack(card, deps, scheduledReviewMessage(commit, report), report.kind === "red" ? "tests red" : "conflict with main");

  const sense: Sensed = await (covered.length > 0 ? senseCovered(card, files, deps, covered) : deps.sense(card, files))
    .catch((e): SenseVerdict => ({ kind: "unmeasured", why: String(e) }));
  if (sense.kind === "unmeasured") { deps.log?.(`[scheduled-review] ${card.id.slice(0, 8)} senso non misurato: ${sense.why}`); return pass("unmeasured", sense.why); }
  if (sense.kind === "split") {
    return sendBack(card, deps, splitMessage(commit, sense.chunks), "the delivery is too large: sent back to be split", pass("held", "the delivery is too large and the send-back was refused"));
  }
  if (sense.kind === "person") { deps.log?.(`[scheduled-review] ${card.id.slice(0, 8)} a una persona: ${sense.why}`); return pass("person", sense.class ? `${sense.class}: ${sense.why}` : sense.why); }
  if (sense.kind === "reject") return sendBack(card, deps, `Ripasso a orario su \`${short(commit)}\`: ${sense.why}${sense.mark ? `\n\n${sense.mark}` : ""}`, sense.why);
  if (sense.kind === "answer") return deps.answer(card, sense.text) ? pass("answered", "a technical question answered") : pass("skipped");
  // A question the reviewer did not answer stays with the person who was asked.
  const ask = (card.humanAsk ?? "").trim();
  if (ask && !asksOnlyApproval(ask)) return pass("person", "the card carries a question");
  deps.clear(card, sense.note);
  return (await deps.land(card)) ? pass("landed", sense.note) : pass("held", "the land verdict refuses");
}
