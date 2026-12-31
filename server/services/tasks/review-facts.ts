/**
 * THE FACTS BEHIND A REVIEW CARD'S PLACE, read in one batch and handed to `decideReview`.
 *
 * One answer per card, computed here and carried by the payload (`reviewPlace`): the board, the bell and «Tocca a te» // allow-italian: the name of the section
 * read it, nobody derives it again. The reads are a fixed number of queries whatever the number of cards.
 *
 * Every read a reduced schema cannot answer counts as «nobody is coming», the rule of `ReviewFacts`: a card may ask a
 * person once too often, it never says it goes on by itself on a fact nobody has.
 */
import type { Database } from "bun:sqlite";
import { isAgentWorking, parseQuestionBlock, pendingQuestionComment, questionAsksHuman } from "../../../shared/board";
import { decideReview, type ReviewFacts } from "../../../shared/review-place";
import { isHeldByBounceCap, sameCommit, type AutoLandBoard } from "../../../shared/land-stops";
import { effectiveOwners, NO_OWNERSHIP, type AutoMergeIntent, type CardOwnership } from "../../../shared/step-owners";
import { REVIEW_STALE_INTERVALS, waitsLine, type WaitOnPerson } from "../../../shared/waits-on-person";
import { VERDICT_REVIEW_MINUTES, type CardReviewPlace } from "../../../shared/review-place-field";
import { agentAskInThread, isApprovalOnly, STAGE_CI } from "../../../shared/workflow";
import { keptStatement } from "../../db/kept-statement";
import { isReconcilerOn } from "../bounce-rounds";
import { readWorkflowRules } from "../board-workflow";
import { redBounceVerdict } from "../red-bounce";
import { parseReviewChecks } from "../review-checks";
import { delegatedSightOfCard } from "../visual-ok-gate";
import { parseChecksJson } from "../tasks-checks";
import { reviewSignalsOf } from "./review-signals";
import type { CardQuestions } from "../card-questions";

/** A raw `tasks` row: the columns read here are optional, a reduced schema may lack any of them. */
export type ReviewRow = Record<string, any> & { id: string; project_id: string }; // allow-any: a raw SQL row

export interface ThreadRow {
  id: string;
  author: string | null;
  content: string;
  kind: string | null;
  createdAt: string | null;
  quiet: boolean;
  origin: string | null;
  messageId: string | null;
  media: string[] | null;
}

interface BoardFacts {
  board: AutoLandBoard;
  minutes: number;
  reconciler: boolean;
  covers: boolean;
  delegates: boolean;
}

export interface ReviewReading {
  place: CardReviewPlace;
  /** The same answer in the older field's shape; null = the card waits for no one. */
  wait: WaitOnPerson | null;
}

export interface ReviewBatch {
  /** What the cards ask while they work (`card-questions.ts`). */
  questions?: ReadonlyMap<string, CardQuestions>;
  labels: ReadonlyMap<string, ReadonlyArray<{ label: string }>>;
  ownership: ReadonlyMap<string, CardOwnership>;
  openChildren: ReadonlyMap<string, number>;
  ownerNames: readonly string[];
  /** The end of each thread and the newest word of a person, from the scan that draws the cards (`cardCommentsFor`). */
  lastWords: ReadonlyMap<string, ThreadRow[]>;
  autoMergeBoards: ReadonlySet<string>;
}

const IN = "IN (SELECT value FROM json_each(?))";

function mediaOf(raw: unknown): string[] | null {
  if (typeof raw !== "string" || raw.length < 3) return null;
  try { return JSON.parse(raw) as string[]; } catch { return null; }
}

const commentColumnsOf = new WeakMap<Database, ReadonlySet<string>>();

/** The columns of `task_comments` here: a reduced schema has fewer, and a missing one reads as absent. */
export function commentColumns(db: Database): ReadonlySet<string> {
  let known = commentColumnsOf.get(db);
  if (!known) {
    known = new Set((db.query("PRAGMA table_info(task_comments)").all() as { name: string }[]).map((c) => c.name));
    commentColumnsOf.set(db, known);
  }
  return known;
}

/** A `task_comments` row as the decision reads it. */
export function threadRowOf(r: Record<string, any>): ThreadRow { // allow-any: a raw SQL row
  return {
    id: r.id, author: r.author ?? null, content: r.content ?? "", kind: r.kind ?? null, createdAt: r.created_at ?? null,
    quiet: r.quiet === 1, origin: r.origin ?? null, messageId: r.message_id ?? null, media: mediaOf(r.media),
  };
}

/** Every row of these threads: a red bar counts the send-backs, a delegated sight-ok reads the reviewer's words. */
function wholeThreadsOf(db: Database, cardIds: readonly string[]): Map<string, ThreadRow[]> {
  const out = new Map<string, ThreadRow[]>();
  if (cardIds.length === 0) return out;
  for (const r of db.query(`SELECT * FROM task_comments WHERE task_id ${IN} ORDER BY created_at ASC, rowid ASC`).all(JSON.stringify(cardIds)) as Record<string, any>[]) { // allow-any: raw SQL rows
    const list = out.get(r.task_id);
    if (list) list.push(threadRowOf(r));
    else out.set(r.task_id, [threadRowOf(r)]);
  }
  return out;
}

/** The session keys of the attempts still marked `running`, by card. */
function runningSessions(db: Database, ids: string): Map<string, (string | null)[]> {
  const out = new Map<string, (string | null)[]>();
  try {
    for (const a of keptStatement(db, `SELECT task_id, topic_id FROM task_attempts WHERE state = 'running' AND task_id ${IN}`).all(ids) as { task_id: string; topic_id: string | null }[]) {
      out.set(a.task_id, [...(out.get(a.task_id) ?? []), a.topic_id]);
    }
  } catch { /* no attempts table: the card's own state answers */ }
  return out;
}

function boardFactsOf(db: Database, projectId: string, autoMerge: boolean): BoardFacts {
  let declaredChecks = 0;
  let delegates = false;
  try {
    const s = keptStatement(db, "SELECT review_checks, delegate_sight_ok FROM board_settings WHERE project_id = ?").get(projectId) as Record<string, unknown> | null;
    declaredChecks = parseReviewChecks((s?.review_checks as string | null | undefined) ?? null).length;
    delegates = s?.delegate_sight_ok === 1;
  } catch { /* a reduced schema: no bar declared */ }
  let minutes = 0;
  let covers = false;
  try {
    const rules = readWorkflowRules(db, projectId);
    minutes = rules.scheduledReviewMinutes;
    covers = (rules.reviewerCovers ?? []).length > 0;
  } catch { /* unreadable rules: no reviewer comes */ }
  const reconciler = isReconcilerOn(db, projectId);
  return { board: { autoMerge, declaredChecks, scheduledReview: minutes > 0 || reconciler, requireVerdict: true }, minutes, reconciler, covers, delegates };
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && sameCommit(a, b);

/** The latest of these instants, in epoch milliseconds; null when none can be read. */
function latest(...stamps: (string | null | undefined)[]): number | null {
  const ms = stamps.map((s) => Date.parse(s ?? "")).filter(Number.isFinite);
  return ms.length ? Math.max(...ms) : null;
}

/** Will an independent review pass on this card? Not when it is late by more than `REVIEW_STALE_INTERVALS`: nobody is coming then. */
function reviewerComes(r: ReviewRow, b: BoardFacts, own: CardOwnership, owners: ReviewFacts["owners"], invisible: boolean, delegated: boolean, now: number): boolean {
  if (b.reconciler) return true;
  if (owners?.review === "person") return false;
  const chosen = !!own.card.review && own.card.review !== "person";
  const wouldMerge = owners?.approval !== "person" && (invisible || delegated);
  const minutes = b.minutes > 0 ? b.minutes : chosen || wouldMerge ? VERDICT_REVIEW_MINUTES : 0;
  if (minutes === 0) return false;
  // Counted from the last thing that happened: a bar that just turned green restarts the wait.
  const since = latest(r.ai_review_reminded_at, r.review_at, r.checks_at);
  return since === null || now - since <= REVIEW_STALE_INTERVALS * minutes * 60_000;
}

/** What each review card of the batch says of itself. Rows in any other status are skipped. */
export function readReviewPlaces(db: Database, rows: readonly ReviewRow[], batch: ReviewBatch, now = Date.now()): Map<string, ReviewReading> {
  const out = new Map<string, ReviewReading>();
  const review = rows.filter((r) => r.status === "review" && !r.archived);
  if (review.length === 0) return out;
  const ids = JSON.stringify(review.map((r) => r.id));
  const running = runningSessions(db, ids);
  const signals = reviewSignalsOf(db);
  const boards = new Map<string, BoardFacts>();
  for (const r of review) {
    if (!boards.has(r.project_id)) boards.set(r.project_id, boardFactsOf(db, r.project_id, batch.autoMergeBoards.has(r.project_id)));
  }
  const readWhole = (r: ReviewRow) => r.checks_state === "fail" || boards.get(r.project_id)!.delegates;
  const whole = wholeThreadsOf(db, review.filter(readWhole).map((r) => r.id));
  // The list carries a preview of the description and drops the bar's rows: both are read here. The text travels only
  // where it can decide something: a waits line (the bounce cap writes one too), or a brief the delegation reads.
  const text = [...boards.values()].some((b) => b.delegates) ? "description" : "CASE WHEN instr(lower(description), 'aspetta:') > 0 THEN description END"; // allow-italian: the waits prefix is data
  const wide = new Map((keptStatement(db, `SELECT id, ${text}, checks_json FROM tasks WHERE id ${IN}`).values(ids) as [string, string | null, string | null][])
    .map(([id, description, checksJson]) => [id, { description, checks: parseChecksJson(checksJson) }]));

  for (const r of review) {
    const b = boards.get(r.project_id)!;
    const thread = whole.get(r.id) ?? batch.lastWords.get(r.id) ?? [];
    const description = wide.get(r.id)?.description ?? null;
    const checks = wide.get(r.id)?.checks ?? null;
    const labels = batch.labels.get(r.id) ?? [];
    const own = batch.ownership.get(r.id) ?? NO_OWNERSHIP;
    const autoMergeIntent: AutoMergeIntent = r.auto_merge_intent ?? "board";
    const owners = effectiveOwners({ board: own.board, card: own.card, autoMergeIntent, boardAutoMerge: b.board.autoMerge });
    const commit: string | null = r.delivery_commit ?? null;
    const checksState: ReviewFacts["checksState"] = r.checks_state ?? null;

    const live = (topicId: string | null | undefined): boolean => !!topicId && signals?.sessionLive(`topic:${topicId.slice(0, 8)}`) === true;
    const turnLive = isAgentWorking(r.dispatch_state) || live(r.assigned_topic_id)
      || (running.get(r.id) ?? []).some((topicId) => live(topicId ?? r.assigned_topic_id));
    const delegated = b.delegates && delegatedSightOfCard({
      task: {
        status: r.status, text: r.text, assignedTopicId: r.assigned_topic_id, previewImage: r.preview_image, description,
        deliveryCommit: commit, checksState, checksCommit: r.checks_commit, reviewAt: r.review_at,
      },
      comments: thread,
    }) !== null;
    // The cap's own line is a waits line too: the cap says it better.
    const waits = isHeldByBounceCap(description) ? null : waitsLine(description, batch.ownerNames);
    // A question its own delivery summary follows is still open; "Landa su main" and a bare "ok?" are the delivery. // allow-italian: the board's action label
    const block = parseQuestionBlock(pendingQuestionComment(thread)?.content ?? "");
    const blockAsk = block && questionAsksHuman(block) && !isApprovalOnly(block) ? block.question : null;
    // Asked while it worked, and delivered before anybody answered: the answer sends it back to its agent.
    const asks = batch.questions?.get(r.id)?.open[0]?.question ?? null;
    const mainRed = signals?.mainRed(r.project_id) === true && !String(r.claude_task_id ?? "").startsWith("main-ci-red:");
    const red = checksState === "fail" && !turnLive
      ? redBounceVerdict(
        { status: r.status, archived: false, checksState, checksCommit: r.checks_commit ?? null, deliveryCommit: commit, humanAsk: r.human_ask ?? null, failedCheck: checks?.find((c) => !c.ok)?.name ?? null },
        thread, { turnLive, uncapped: b.reconciler },
      )
      : null;

    const asked = { id: r.id, projectId: r.project_id, deliveryBranch: r.delivery_branch ?? null, deliveryCommit: commit, checksState: checksState ?? null, checksCommit: r.checks_commit ?? null, humanAsk: r.human_ask ?? null, claudeTaskId: r.claude_task_id ?? undefined };

    const facts: ReviewFacts = {
      status: r.status, archived: false, labels, autoMergeIntent, owners,
      held: !!own.hold, personReviewOk: own.reviewOkCommit, conflictAsked: owners.conflict === "ai_ask" && own.conflictByAi,
      checksState, checksCommit: r.checks_commit ?? null, checks, deliveryBranch: r.delivery_branch ?? null, deliveryCommit: commit,
      humanAsk: r.human_ask ?? null, humanAskClass: r.human_ask_class ?? null, description, dispatchError: r.dispatch_error ?? null,
      reviewAt: r.review_at ?? null, subtaskCount: batch.openChildren.get(r.id) ?? 0, subtaskDoneCount: 0,
      delegated, turnLive,
      approved: r.land_intent === "human" || r.stage === STAGE_CI,
      checksQueued: checksState !== "running" && signals?.checksQueued(asked) === true,
      redGoesBack: !!red && (red.bounce || (!!red.exhausted && b.covers)),
      reviewerComes: reviewerComes(r, b, own, owners, labels.some((l) => l.label === "invisibile"), delegated, now),
      waitsOnOwner: waits !== null,
      leftToPerson: waits === "" || same(own.personLookCommit, commit) || same(r.ai_review_person_commit, commit),
      conflicting: same(own.conflictCommit, commit), conflictStuck: same(own.conflictStuckCommit, commit),
      mainRed, landFailed: !mainRed && signals?.landFell(asked) === true,
      question: blockAsk ?? asks ?? waits,
      openQuestions: batch.questions?.get(r.id)?.open,
    };
    const d = decideReview(facts, b.board, thread);
    if (!d) continue;
    if (d.section === "moving") {
      out.set(r.id, { place: { section: "moving", at: { key: `board.review.at.${d.code}` }, lands: d.lands }, wait: null });
      continue;
    }
    const place: CardReviewPlace = { section: "you", reason: { key: `board.review.ask.${d.code}`, vars: { ...(d.question ? { question: d.question } : {}), ...(d.tries ? { tries: d.tries } : {}) } }, lands: d.lands };
    out.set(r.id, { place, wait: waitOf(d.code, d.question, facts, blockAsk ?? agentAskInThread(thread) ?? asks) });
  }
  return out;
}

/** The older field, said from the same decision: which door the question came through. */
function waitOf(code: string, question: string | null, facts: ReviewFacts, threadAsk: string | null | undefined): WaitOnPerson {
  if (code === "asks_to_look" || code === "spent") return { reason: "human_ask", detail: facts.humanAsk!.trim() };
  if (code !== "question" || !question) return { reason: "review" };
  if (question === threadAsk?.trim()) return { reason: "question", detail: question };
  return { reason: question === facts.humanAsk?.trim() ? "human_ask" : "waits", detail: question };
}
