/**
 * AN ANSWER GIVEN ON THE CARD REACHES ITS AGENT (KANBAN-ASK-WORKING-01).
 *
 * The answer is written on the question's row first and stays owed until the agent's chat holds it, so every road below
 * can fail without losing it. Which road, by where the card is:
 *   - at work here: the running turn is not cut. The answer waits for its end and opens the next one;
 *   - at work on a node: it is handed to the node, which does the same over there;
 *   - in review: the delivery was made without the answer, so the card goes back to its agent with it;
 *   - in the queue: the brief of the next launch carries it.
 */
import type { Database } from "bun:sqlite";
import { recordAnswers, questionsAnswered, type QuestionOnCard, type GivenAnswer } from "./card-questions";
import type { Task } from "./task-shapes";
import type { TaskDispatcher } from "./task-dispatcher-types";
import { createTaskService } from "./tasks";
import type { TaskService } from "./tasks-service-types";
import type { AppContext } from "../types";
import { isNodeCard } from "../lib/node-card";

export interface CardAnswerDeps {
  db: Database;
  svc: Pick<TaskService, "get" | "addComment" | "reviewDecision" | "questionsChanged">;
  /** Null where nothing dispatches (a board with no agents): the answer waits on its row. */
  deliver: ((taskId: string) => Promise<void>) | null;
  /** A card in review with no session to go back to starts again from the queue. */
  requeue: (taskId: string, projectId: string) => void;
  /** Does the card's work live on another machine? Its session is not here to be resumed. */
  onNode: (task: Task) => boolean;
  emit: (task: Task) => void;
}

export type CardAnswerOutcome =
  | { ok: true; task: Task }
  | { ok: false; status: 400 | 404 | 409; code: "bad_answers" | "not_found" | "question_closed"; error: string };

/** The body of the route, or null when it is not a list of answers. */
export function readGivenAnswers(raw: unknown): GivenAnswer[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const given = raw.map((a) => ({
    id: typeof a?.id === "string" ? a.id : "",
    answer: typeof a?.answer === "string" ? a.answer.trim() : "",
    ...(a?.change === true ? { change: true as const } : {}),
  }));
  const ids = new Set(given.map((g) => g.id));
  return given.every((g) => g.id && g.answer) && ids.size === given.length ? given : null;
}

/** An answer as the thread keeps it; a changed one shows what it was. */
const answerLine = (q: QuestionOnCard, answer: string): string => `${q.question} → ${q.before === undefined ? "" : `~~${q.before}~~ `}${answer}`;

export function answerCardQuestions(
  deps: CardAnswerDeps,
  at: { projectId: string; taskId: string; signer: string; origin?: "api" | "interface" },
  raw: unknown,
): CardAnswerOutcome {
  const listed = readGivenAnswers(raw);
  if (!listed) return { ok: false, status: 400, code: "bad_answers", error: "answers must be a list of { id, answer }, each with its words" };
  const card = deps.svc.get(at.taskId, { projectId: at.projectId })?.task;
  if (!card) return { ok: false, status: 404, code: "not_found", error: "task not found" };
  const closed: CardAnswerOutcome = { ok: false, status: 409, code: "question_closed", error: "this question is no longer open on the card: it was withdrawn or already answered. Nothing was sent." };
  const answered = questionsAnswered(deps.db, at.taskId, listed);
  if (!answered) return closed;
  // The answer it already has is no news: a node that took it and lost the reply is handed it again.
  const given = listed.filter((g, i) => answered[i]!.before !== g.answer);
  if (given.length === 0) return { ok: true, task: card };
  const asked = answered.filter((q, i) => q.before !== listed[i]!.answer);
  // The rows first: of two devices answering together the second is refused, and leaves no line in the thread.
  const commentId = crypto.randomUUID();
  if (!recordAnswers(deps.db, given, commentId)) return closed;
  deps.svc.addComment({
    id: commentId,
    taskId: at.taskId, author: at.signer, projectId: at.projectId, origin: at.origin,
    content: given.map((g, i) => answerLine(asked[i]!, g.answer)).join("\n"),
    // An annotation for whoever reads the thread: the answer travels on its own row, and a plain comment would
    // also stop a run on a node to start it over.
    quiet: true,
  });
  let task = deps.svc.questionsChanged(at.taskId) ?? card;
  if (task.status === "review") {
    task = deps.svc.reviewDecision({ taskId: at.taskId, by: at.signer, decision: "reject", projectId: at.projectId, origin: at.origin });
    // The bounce cap can refuse: the card stays in review and the answer stays owed.
    if (task.status === "in_progress" && (deps.onNode(task) || !task.assignedTopicId)) {
      deps.requeue(at.taskId, at.projectId);
      return { ok: true, task: deps.svc.questionsChanged(at.taskId) ?? task };
    }
  }
  deps.emit(task);
  if (task.status === "in_progress") void deps.deliver?.(at.taskId).catch((err) => console.warn(`[Tasks] answer on ${at.taskId} not delivered yet:`, err));
  return { ok: true, task };
}

/** The same doors for the board's route and for a run that lives on this machine as a node. */
export function cardAnswerDeps(
  ctx: Pick<AppContext, "db" | "machineStore" | "broadcastToAll">,
  opts: { svc?: CardAnswerDeps["svc"]; dispatcher: Pick<TaskDispatcher, "deliverAnswers"> | null | undefined; requeue: CardAnswerDeps["requeue"] },
): CardAnswerDeps {
  return {
    db: ctx.db,
    svc: opts.svc ?? createTaskService(ctx.db),
    deliver: opts.dispatcher ? (taskId) => opts.dispatcher!.deliverAnswers(taskId) : null,
    requeue: opts.requeue,
    onNode: (task) => isNodeCard(ctx.machineStore, task),
    emit: (task) => ctx.broadcastToAll({ type: "task:updated", projectId: task.projectId, task }),
  };
}
