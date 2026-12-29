/**
 * A card asks while its agent works, and the answer given on the card reaches that agent, whatever happens in between:
 * the turn goes on, the server restarts, the card is delivered, the agent is on another machine.
 * @covers KANBAN-ASK-WORKING-01
 */
import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { OpenQuestion } from "../../shared/open-questions";
import { cardTurns } from "../../shared/person-turns";
import { OPEN_QUESTIONS_DDL } from "../db/test-schema";
import type { TurnEndInfo } from "../providers/stop-reason";
import { answerCardQuestions, cardAnswerDeps, type CardAnswerOutcome } from "./card-answers";
import { openCardOfTopic } from "./card-questions";
import { askOpenQuestion, closeOpenQuestion, closeQuestionsAnsweredBy, listOpenQuestions } from "./open-questions";
import type { TaskDispatcher } from "./task-dispatcher-types";
import { harness, poll, dispatch, report, PID, TASK } from "./task-dispatcher-remote-node-test-support";

/** Timers of zero included: a turn end resumes the card on the next tick. */
const flush = () => Bun.sleep(10);

/** The real tables: the ones the migrations make, not a shape written here. */
function withQuestions(db: Database): void {
  db.exec(OPEN_QUESTIONS_DDL);
  db.exec("ALTER TABLE topics ADD COLUMN session_key TEXT");
}

const COLORS = [{ label: "Warm grey", recommended: true }, { label: "Cool grey" }];

/** A card at work here, whose turns end when the test says; each turn stores its message as the chat route does. */
async function atWork() {
  const said: string[] = [];
  const ends: Array<(end?: TurnEndInfo) => void> = [];
  let stores = true;
  const h = harness({}, {
    runTurn: (sessionKey, content) => {
      said.push(content);
      if (stores) closeQuestionsAnsweredBy(h.db, sessionKey, content);
      return new Promise<TurnEndInfo | void>((resolve) => { ends.push((end) => resolve(end)); });
    },
    topicExists: () => true,
  });
  withQuestions(h.db);
  h.seed();
  h.db.run("UPDATE tasks SET machine_id = NULL");
  h.db.run("CREATE TRIGGER key_of_topic AFTER INSERT ON topics BEGIN UPDATE topics SET session_key = 'topic:' || substr(new.id, 1, 8) WHERE id = new.id; END");
  await dispatch(h);
  const topic = h.task().assignedTopicId!;
  expect(h.task().status).toBe("in_progress");
  const ask = (question: string): OpenQuestion => askOpenQuestion(h.db, { topicId: topic, taskId: openCardOfTopic(h.db, topic), question, class: "visual", options: COLORS });
  const answer = (answers: unknown, dispatcher: TaskDispatcher = h.dispatcher): CardAnswerOutcome => answerCardQuestions(
    cardAnswerDeps({ db: h.db, machineStore: { get: () => null }, broadcastToAll: () => {} } as never, { svc: h.svc, dispatcher, requeue: () => {} }),
    { projectId: PID, taskId: TASK, signer: "user" }, answers,
  );
  return { ...h, topic, said, ask, answer, end: async (end?: TurnEndInfo) => { ends.at(-1)!(end); await flush(); }, loseMessages: () => { stores = false; } };
}

describe("a card at work here", () => {
  test("asks without stopping, and stays where it is", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    const card = h.task();
    expect(card.status).toBe("in_progress");
    expect(card.openQuestions?.map((o) => o.id)).toEqual([q.id]);
    expect(card.waitOnPerson).toEqual({ reason: "question", detail: "Warm or cool?" });
    expect(cardTurns(card)).toBe(1);
    h.ask("Which size?");
    expect(cardTurns(h.task())).toBe(2);
    expect(h.said).toHaveLength(1);
  });

  test("the card the answer sends to every board keeps its counts", async () => {
    const h = await atWork();
    h.svc.addComment({ taskId: TASK, author: "user", content: "Mind the contrast", projectId: PID });
    const q = h.ask("Warm or cool?");
    const out = h.answer([{ id: q.id, answer: "Cool grey" }]);
    const listed = h.svc.list({ scope: "project", projectId: PID }).find((t) => t.id === TASK)!;
    expect(listed.userCommentCount).toBeGreaterThan(0);
    expect(out.ok && out.task.userCommentCount).toBe(listed.userCommentCount);
  });

  test("the answer waits for the end of the turn, opens the next one and is marked received by the chat", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    expect(h.answer([{ id: q.id, answer: "Cool grey" }]).ok).toBe(true);
    await flush();
    expect(h.said).toHaveLength(1); // the turn at work is not cut
    expect(h.task().openQuestions).toBeUndefined();
    expect(h.task().owedAnswers).toEqual([{ id: q.id, question: "Warm or cool?", answer: "Cool grey" }]);
    expect(h.comments().at(-1)).toMatchObject({ author: "user", content: "Warm or cool? → Cool grey", quiet: true });

    await h.end();
    expect(h.said).toHaveLength(2);
    expect(h.said[1]).toContain(`Answer to open question ${q.id.slice(0, 8)} «Warm or cool?»: Cool grey`);
    expect(h.task().owedAnswers).toBeUndefined();
  });

  test("a restart between the answer and the end of the turn loses nothing", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    h.answer([{ id: q.id, answer: "Warm grey" }]);
    const after = h.restart();
    await after.reconcile({ reason: "boot" });
    await flush();
    expect(h.said.at(-1)).toContain("«Warm or cool?»: Warm grey");
    expect(h.svc.owedAnswers(TASK)).toBeNull();
  });

  test("a delivery made without the answer goes back to the agent with it", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    h.svc.update({ taskId: TASK, actor: "agent", by: "agent", patch: { status: "review", summary: "Done with warm grey." } });
    h.answer([{ id: q.id, answer: "Cool grey" }]);
    await h.end();
    expect(h.task().status).toBe("in_progress");
    expect(h.said.at(-1)).toContain("«Warm or cool?»: Cool grey");
  });

  test("a question still open in review is the person's turn, and its answer sends the work back", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    h.svc.update({ taskId: TASK, actor: "agent", by: "agent", patch: { status: "review", summary: "Done with warm grey." } });
    await h.end();
    expect(h.task().reviewPlace).toMatchObject({ section: "you", reason: { vars: { question: "Warm or cool?" } } });
    expect(cardTurns(h.task())).toBe(1);
    h.answer([{ id: q.id, answer: "Cool grey" }]);
    await flush();
    expect(h.task().status).toBe("in_progress");
    expect(h.said.at(-1)).toContain("«Warm or cool?»: Cool grey");
  });

  test("a turn that dies before the message is stored leaves the answer owed, and is not started over at once", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    h.answer([{ id: q.id, answer: "Cool grey" }]);
    h.loseMessages();
    await h.end();
    const turns = h.said.length;
    expect(h.svc.owedAnswers(TASK)?.ids).toEqual([q.id]);
    await h.end({ end: "error", cause: "provider" } as unknown as TurnEndInfo);
    expect(h.said.length).toBeLessThanOrEqual(turns + 1);
    expect(h.svc.owedAnswers(TASK)?.ids).toEqual([q.id]);
  });

  test("a withdrawn question takes no answer, and nothing is written", async () => {
    const h = await atWork();
    const q = h.ask("Warm or cool?");
    closeOpenQuestion(h.db, h.topic, q.id, "withdrawn");
    const comments = h.comments().length;
    expect(h.answer([{ id: q.id, answer: "Cool grey" }])).toMatchObject({ ok: false, status: 409, code: "question_closed" });
    expect(h.comments()).toHaveLength(comments);
    expect(h.answer([{ id: q.id, answer: "  " }])).toMatchObject({ ok: false, status: 400 });
  });

  test("a closed card asks nobody anything", async () => {
    const h = await atWork();
    h.ask("Warm or cool?");
    h.db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [TASK]);
    expect(listOpenQuestions(h.db, h.topic)).toEqual([]);
    expect(h.task().openQuestions).toBeUndefined();
  });
});

describe("a card at work on a node", () => {
  const asked = (over: Partial<OpenQuestion> = {}): OpenQuestion => ({
    id: "11111111-aaaa", topicId: "there", taskId: "there", question: "Warm or cool?", class: "visual",
    options: [{ label: "Warm grey", recommended: true, image: "/node/warm.png" }, { label: "Cool grey" }], createdAt: "2026-12-29T10:00:00.000Z", ...over,
  });

  async function onNode(answerRun?: () => Promise<"taken" | "closed" | "no_road">) {
    let questions: OpenQuestion[] = [asked()];
    const sent: unknown[] = [];
    const h = harness({ readRun: () => Promise.resolve(report({ questions })), media: { "/node/warm.png": new Uint8Array([1]) } });
    withQuestions(h.db);
    h.seed();
    await dispatch(h);
    await poll(h);
    const answer = (words: string) => answerCardQuestions(
      cardAnswerDeps({ db: h.db, machineStore: { get: () => null }, broadcastToAll: () => {} } as never, { svc: h.svc, dispatcher: h.dispatcher, requeue: () => {} }),
      { projectId: PID, taskId: TASK, signer: "user" }, [{ id: "11111111-aaaa", answer: words }],
    );
    if (answerRun) h.answers(async (input) => { sent.push(input.answers); return answerRun(); });
    return { ...h, answer, sent, node: (next: OpenQuestion[]) => { questions = next; } };
  }

  test("its question is on the card here, with its picture, and goes when the node withdraws it", async () => {
    const h = await onNode();
    const here = h.task().openQuestions!;
    expect(here.map((q) => q.question)).toEqual(["Warm or cool?"]);
    expect(here[0]!.options[0]!.image).toBe(h.savedMedia[0]);
    h.node([]);
    await poll(h);
    expect(h.task().openQuestions).toBeUndefined();
  });

  test("the answer goes over the run's own channel: the run is not stopped", async () => {
    const h = await onNode(async () => "taken");
    h.answer("Cool grey");
    await flush();
    expect(h.sent).toEqual([[{ id: "11111111-aaaa", answer: "Cool grey" }]]);
    expect(h.task().owedAnswers).toBeUndefined();
    await poll(h);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(h.sent).toHaveLength(1);
  });

  test("a node that cannot take one starts the run over with the answer in its brief", async () => {
    const h = await onNode(async () => "no_road");
    h.answer("Cool grey");
    await poll(h);
    await flush();
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(true);
    expect((h.created.at(-1)?.body as { description?: string }).description).toContain("«Warm or cool?»: Cool grey");
    expect(h.svc.owedAnswers(TASK)).toBeNull();
  });

  test("a node that does not answer keeps the answer owed for the next round", async () => {
    let silent = true;
    const h = await onNode(async () => { if (silent) throw new Error("unreachable"); return "taken"; });
    h.answer("Cool grey");
    await flush();
    expect(h.svc.owedAnswers(TASK)).not.toBeNull();
    silent = false;
    await poll(h);
    expect(h.svc.owedAnswers(TASK)).toBeNull();
  });
});
