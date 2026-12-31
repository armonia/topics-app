/**
 * Dry replay of the scheduled review with a board that COVERS classes, on cards that already went through review
 * (`scripts/replay-scheduled-review.ts` reads them from a copy of a database; this module is the part with no I/O).
 *
 * The doors are fake and deterministic: no git, no model. What is simulated is the DECISION of the pass
 * (`reviewScheduled`) given each card's own words, its question and class, its delivery and its thread. The
 * reviewer model is replaced by a rule of the card's text, so the table says what the pass would do with the
 * rules on, not how good a real model's judgement is. Two readings come out of it:
 *   - the share of cards the pass would hand to a person (the bar of the change: at most 15%);
 *   - cards a person wrote on after the delivery that the pass would nevertheless close or merge (must be none).
 * The land and the close apply what the shared verdict applies in production: a person who spoke since the card
 * entered review holds both. The pass sees the thread as it was `passAfterMinutes` after the card entered review (a
 * person who answered hours later had not spoken yet); the check for a card closed over a person's word reads the WHOLE
 * thread only to REPORT the cards a person wrote on later (`late`): acting before a person speaks is what the pass is for.
 */
import { personSpokeSinceReview } from "./auto-land";
import { reviewScheduled, type OutcomeRecord, type ScheduledReviewCard, type ScheduledReviewDeps, type ScheduledReviewOutcome, type SenseOptions, type SenseVerdict } from "./scheduled-review";
import { touchesPeopleOrMoney } from "./scheduled-review-nocode";
import { threadLinesOf } from "./scheduled-review-sense";
import { PERSON_ASK_CLASSES } from "../../shared/ask-class";

/** A card as the database holds it, with the numbers the replay needs. */
export interface ReplayCard {
  id: string;
  projectId: string;
  text: string;
  description: string;
  humanAsk: string;
  humanAskClass: string | null;
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  checksState: ScheduledReviewCard["checksState"];
  checksCommit: string | null;
  /** The card has rows of a bar of its own (`checks_json` not empty). */
  hasBarRows: boolean;
  reviewAt: string;
  /** Lines the delivery added and removed: a diff of more than ~1000 lines does not fit the reviewer whole. */
  diffLines: number;
}

export interface ReplayComment { author: string | null; content: string; kind: string | null; createdAt: string | null; quiet: boolean }

export interface ReplayInput { card: ReplayCard; comments: ReplayComment[] }

export interface ReplayRow { id: string; outcome: ScheduledReviewOutcome; reason: string; personSpoke: boolean; personSpokeLater: boolean }

export interface ReplayReport {
  rows: ReplayRow[];
  /** Cards the pass would not look at at all (the bar is not green on the delivered commit). */
  skipped: number;
  /** Outcome -> count, over the cards the pass judged. */
  counts: Record<string, number>;
  personShare: number;
  /** Cards a person wrote on in the pass's own hour (before it looked) that ended `landed` or `closed`: the pass must never do it. */
  unsafe: ReplayRow[];
  /** Cards a person wrote on only LATER that the pass would have closed or merged before that: the cost of acting early, reported, not a failure. */
  late: ReplayRow[];
}

/** A diff longer than this many lines is read in several pieces (the prompt takes ~60 000 characters). */
const LINES_PER_PIECE = 1000;
export const MAX_PERSON_SHARE = 0.15;

/** The pass would look at this card: its bar is green on the delivered commit, it has no bar, or it delivers nothing. */
export function replayEligible(c: ReplayCard): boolean {
  if (!c.deliveryBranch && !c.deliveryCommit) return true;
  if (!c.deliveryBranch || !c.deliveryCommit) return false;
  if (c.checksState === "pass") return !!c.checksCommit && c.checksCommit.slice(0, 7) === c.deliveryCommit.slice(0, 7);
  return (c.checksState === null || c.checksState === "unknown") && !c.hasBarRows;
}

/** The reviewer model, replaced by a rule of the card's own words: deterministic, and honest about being a stand-in. */
function simulatedSense(c: ReplayCard) {
  return async (_card: ScheduledReviewCard, _files: readonly string[], o?: SenseOptions): Promise<SenseVerdict> => {
    if (o?.mustDecide) return { kind: "ok", note: "simulated decision" };
    const cls = (PERSON_ASK_CLASSES as readonly string[]).includes(c.humanAskClass ?? "") ? c.humanAskClass! : null;
    if (cls) return { kind: "person", why: "the card's own question belongs to a person", class: cls };
    const touched = touchesPeopleOrMoney({ title: c.text, description: c.description, humanAsk: c.humanAsk });
    if (touched) return { kind: "person", why: `the card's words touch ${touched}`, class: touched };
    if (o?.technicalAsk) return { kind: "answer", text: "simulated technical answer" };
    return { kind: "ok", note: "simulated: nothing a person must judge" };
  };
}

export async function replayScheduledReview(inputs: readonly ReplayInput[], opts: { covers: readonly string[]; now?: Date; passAfterMinutes?: number }): Promise<ReplayReport> {
  const now = opts.now ?? new Date();
  const rows: ReplayRow[] = [];
  let skipped = 0;
  for (const { card: c, comments: all } of inputs) {
    // What the pass would have read: nothing written after its own hour.
    const passAt = opts.passAfterMinutes === undefined ? Number.POSITIVE_INFINITY : Date.parse(c.reviewAt) + opts.passAfterMinutes * 60_000;
    const comments = all.filter((m) => !m.createdAt || !Number.isFinite(passAt) || Date.parse(m.createdAt) <= passAt);
    const spokeLater = personSpokeSinceReview(c.reviewAt, all);
    const recorded: OutcomeRecord[] = [];
    const card: ScheduledReviewCard = {
      id: c.id, projectId: c.projectId, status: "review", humanAsk: c.humanAsk || null, humanAskClass: c.humanAskClass,
      deliveryBranch: c.deliveryBranch, deliveryCommit: c.deliveryCommit, checksState: c.checksState, checksCommit: c.checksCommit,
      lastPassAt: null, reviewAt: c.reviewAt, title: c.text, description: c.description, boardHasBar: c.hasBarRows || c.checksState === "pass",
    };
    // The land and the closes hold what the shared verdict holds: a person who spoke since the card entered review.
    const guarded = () => !personSpokeSinceReview(c.reviewAt, comments);
    const deps: ScheduledReviewDeps = {
      files: async () => [],
      personPaths: () => [],
      inspect: async () => ({ kind: "green", tested: [] }),
      falseMainClaims: async () => [],
      onMain: async () => false,
      outsideMain: async () => null,
      bouncedBefore: () => null,
      sense: simulatedSense(c),
      covers: () => opts.covers,
      diffChunks: async () => Math.max(1, Math.ceil(c.diffLines / LINES_PER_PIECE)),
      thread: async () => threadLinesOf(comments),
      record: (e) => { recorded.push(e); },
      turnIsLive: () => false,
      bounce: () => true,
      answer: () => true,
      clear: () => undefined,
      land: async () => guarded(),
      close: () => guarded(),
      closeWithProof: () => guarded(),
      stamp: () => undefined,
    };
    const outcome = await reviewScheduled(card, deps, now);
    if (outcome === "skipped") { skipped += 1; continue; }
    rows.push({ id: c.id, outcome, reason: recorded[0]?.reason ?? "", personSpoke: personSpokeSinceReview(c.reviewAt, comments), personSpokeLater: spokeLater });
  }
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
  const personShare = rows.length === 0 ? 0 : (counts.person ?? 0) / rows.length;
  const acted = (r: ReplayRow) => r.outcome === "landed" || r.outcome === "closed";
  const unsafe = rows.filter((r) => r.personSpoke && acted(r));
  const late = rows.filter((r) => !r.personSpoke && r.personSpokeLater && acted(r));
  return { rows, skipped, counts, personShare, unsafe, late };
}
