/**
 * A person's answer in a chat approves the cards the picked option names; an agent's "ok" on a card
 * in review is refused, not read as feedback (card 0f97cbaa). Both through the real routes: the
 * chat's tool-response route and the board's comments route, on one board.
 *
 * @covers LAND-24
 */
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "os";
import { createTasksRouter } from "./tasks";
import { createToolResponseRoutes } from "./topics-tool-response";
import { createTaskService } from "../services/tasks";
import { beginAsk, cancelAsk } from "../lib/ask-user-bridge";
import { approvalsInAnswer } from "../lib/chat-card-approval";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import { projectIdForPath } from "../services/tasks";
import type { IntegrationMeasure } from "../services/integration-queue";
import type { ApprovableCardsFor, ApproveCardAsPerson } from "../lib/chat-card-approval";

const QUESTION = "Approvi le card già su main?"; // allow-italian: the question a person reads
const YES = "Approva tutte e due";
const NO = "Non ancora";

const SK = "topic:chat-card-approval";
/** The board the asking chat works on: the cards it may approve sit here. */
const CHAT_PATH = "/proj/chat-card-approval";
const BOARD = projectIdForPath(CHAT_PATH);

/** A board with two cards in review, each bound to a live agent that records its resumes. */
async function board() {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const resumed: string[] = [];
  const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async (id: string) => { resumed.push(id); } };
  const ctx = makeCtx(db, [], { [SK]: { projectPath: CHAT_PATH, name: "Smistamento review", topicId: "topic-chat" } });
  const router = createTasksRouter(ctx, dispatcher as unknown as Parameters<typeof createTasksRouter>[1], {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    deliveryFiles: async () => ["client/src/x.tsx"],
    taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
  } as Parameters<typeof createTasksRouter>[2]);
  const ids: string[] = [];
  for (const [i, text] of ["card one", "card two"].entries()) {
    const t = await (await call(router, "POST", `/api/boards/${BOARD}/tasks`, { text }))!.json();
    svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
    db.run(`INSERT INTO topics (id) VALUES ('topic-${i}')`);
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc123456789', review_at = '2026-12-06T03:00:00.000Z', assigned_topic_id = ? WHERE id = ?").run(`topic-${i}`, t.id);
    ids.push(t.id);
  }
  /** A card in review on ANOTHER board, and a card of the chat's board still in progress. */
  const other = await (await call(router, "POST", "/api/boards/pOther/tasks", { text: "card of another board" }))!.json();
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/y', delivery_commit = 'abc123456789', review_at = '2026-12-06T03:00:00.000Z' WHERE id = ?").run(other.id);
  const doing = await (await call(router, "POST", `/api/boards/${BOARD}/tasks`, { text: "card still in progress" }))!.json();
  db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(doing.id);
  const typed = ctx as { approveCardAsPerson?: ApproveCardAsPerson; approvableCards?: ApprovableCardsFor };
  return { db, svc, router, ids, resumed, otherId: other.id as string, doingId: doing.id as string, approve: typed.approveCardAsPerson, approvable: typed.approvableCards };
}

/** The chat route on a session whose open question names `taskIds` on its yes option. */
function chat(approve: ApproveCardAsPerson | undefined, taskIds: string[], approvable?: ApprovableCardsFor) {
  const args = { questions: [{ question: QUESTION, options: [{ label: YES, approve_task_ids: taskIds }, { label: NO }] }] };
  const rows = [{ id: "turn-row", tool_calls: null, blocks: JSON.stringify([{ kind: "tool", toolCall: { id: "toolu_ok", name: "mcp__topics__ask_user_question", status: "waiting_for_input", args } }]) }];
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const ctx = {
    APP_DATA_DIR: tmpdir(),
    db: {
      prepare: () => ({ get: () => undefined, all: () => rows, run: () => {} }),
      query: () => ({ get: () => null, all: () => [] }),
      transaction: (fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => fn(...a),
    },
    loadActiveThread: () => rows.map((r) => ({ id: r.id })),
    json,
    errorResponse: (status: number, error: string) => json({ error }, status),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    broadcastToAll: () => {},
    getTopicBySessionKey: (key: string) => ({ id: `topic-of-${key}`, name: "Smistamento review", sessionKey: key }),
    updateToolCallFields: () => {},
    approveCardAsPerson: approve,
    approvableCards: approvable,
  } as never;
  const route = createToolResponseRoutes(ctx, { resolveProvider: () => ({ clearPendingInput() {} }) as never, answerRelay: {} as never });
  const answer = async (sessionKey: string, label: string, headers: Record<string, string>) => {
    const url = new URL("http://topics.test/api/chat/tool-response");
    const response = { kind: "questions", answers: { [QUESTION]: label } };
    return await route(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ sessionKey, toolCallId: "toolu_ok", response }) }), url, url.pathname, "POST") as Response;
  };
  /** What the panel reads before the click: GET /api/chat/approvable-cards. */
  answer.look = async (sessionKey: string, ids: string[]) => {
    const url = new URL(`http://topics.test/api/chat/approvable-cards?sessionKey=${encodeURIComponent(sessionKey)}&ids=${ids.join(",")}`);
    return await route(new Request(url), url, url.pathname, "GET") as Response;
  };
  return answer;
}

afterEach(() => cancelAsk(SK));

describe("a person's answer in chat is their ok on the named cards", () => {
  test("picking the option that names the cards writes the person's ok on each and starts the land", async () => {
    const { svc, router, ids, resumed, approve } = await board();
    expect(approve).toBeDefined();
    beginAsk(SK);
    const r = await chat(approve, ids)(SK, YES, { "X-Topics-Action-Origin": "interface" });
    expect(r.status).toBe(200);
    const body = await r.json() as { cardApprovals?: Array<{ taskId: string; outcome: string }> };
    expect(body.cardApprovals?.map((a) => a.outcome)).toEqual(["landing", "landing"]);
    for (const id of ids) {
      const got = svc.get(id)!;
      const ok = got.comments!.find((c) => c.author === "user");
      expect(ok?.content).toContain(QUESTION);
      expect(ok?.content).toContain("Smistamento review");
      expect(got.task.status).toBe("review");
      // The sight-ok is on the card: the land button is no longer held.
      const land = await call(router, "POST", `/api/boards/${BOARD}/tasks/${id}/land`, {});
      expect(land?.status).not.toBe(409);
    }
    expect(resumed).toEqual([]);
  });

  test("the same answer sent with an agent's credential writes nothing on the cards", async () => {
    const { svc, ids, approve } = await board();
    beginAsk(SK);
    const r = await chat(approve, ids)(SK, YES, { "X-Topics-Action-Origin": "interface", Authorization: "Bearer gateway-token" });
    expect(r.status).toBe(200);
    expect((await r.json() as { cardApprovals?: unknown }).cardApprovals).toBeUndefined();
    for (const id of ids) expect(svc.get(id)!.comments!.some((c) => c.author === "user")).toBe(false);
  });

  test("the other option, or free text, approves nothing", () => {
    const args = { questions: [{ question: QUESTION, multiSelect: true, options: [{ label: "A", approve_task_ids: ["t1"] }, { label: "B", approve_task_ids: ["t2"] }, { label: NO }] }] };
    expect(approvalsInAnswer(args, { [QUESTION]: NO })).toEqual([]);
    expect(approvalsInAnswer(args, { [QUESTION]: "ok, tutte" })).toEqual([]);
    expect(approvalsInAnswer(args, { [QUESTION]: "A, B" }).map((a) => a.taskId)).toEqual(["t1", "t2"]);
    expect(approvalsInAnswer(JSON.stringify(args), { [QUESTION]: "B" }).map((a) => a.taskId)).toEqual(["t2"]);
  });
});

describe("the option names only cards of the chat's board in review (card be52a064)", () => {
  const PERSON = { "X-Topics-Action-Origin": "interface" };

  test("a card of another board: no ok is written, the outcome says why", async () => {
    const { svc, otherId, approve } = await board();
    beginAsk(SK);
    const r = await chat(approve, [otherId])(SK, YES, PERSON);
    expect(r.status).toBe(200);
    expect((await r.json() as { cardApprovals?: Array<{ outcome: string }> }).cardApprovals?.map((a) => a.outcome)).toEqual(["other_project"]);
    expect(svc.get(otherId)!.comments!.some((c) => c.author === "user")).toBe(false);
  });

  test("a card not in review: no ok is written", async () => {
    const { svc, doingId, approve } = await board();
    beginAsk(SK);
    const r = await chat(approve, [doingId])(SK, YES, PERSON);
    expect((await r.json() as { cardApprovals?: Array<{ outcome: string }> }).cardApprovals?.map((a) => a.outcome)).toEqual(["not_in_review"]);
    expect(svc.get(doingId)!.comments!.some((c) => c.author === "user")).toBe(false);
    expect(svc.get(doingId)!.task.status).toBe("in_progress");
  });

  test("a mixed option approves only the card that passes, the others get nothing", async () => {
    const { svc, ids, otherId, doingId, approve } = await board();
    beginAsk(SK);
    const r = await chat(approve, [otherId, ids[0]!, doingId])(SK, YES, PERSON);
    const outcomes = (await r.json() as { cardApprovals?: Array<{ taskId: string; outcome: string }> }).cardApprovals;
    expect(outcomes?.map((a) => a.outcome)).toEqual(["other_project", "landing", "not_in_review"]);
    expect(svc.get(ids[0]!)!.comments!.some((c) => c.author === "user")).toBe(true);
    for (const id of [otherId, doingId]) expect(svc.get(id)!.comments!.some((c) => c.author === "user")).toBe(false);
  });

  test("a chat with no board of its own approves nothing", async () => {
    const { svc, ids, approve } = await board();
    const stranger = "topic:unknown-chat";
    beginAsk(stranger);
    try {
      const r = await chat(approve, ids)(stranger, YES, PERSON);
      expect((await r.json() as { cardApprovals?: Array<{ outcome: string }> }).cardApprovals?.map((a) => a.outcome)).toEqual(["other_project", "other_project"]);
      for (const id of ids) expect(svc.get(id)!.comments!.some((c) => c.author === "user")).toBe(false);
    } finally { cancelAsk(stranger); }
  });

  test("the panel's look names the same verdicts, titles only for the chat's own board", async () => {
    const { ids, otherId, doingId, approve, approvable } = await board();
    expect(approvable).toBeDefined();
    const r = await chat(approve, [], approvable).look(SK, [ids[0]!, otherId, doingId, "nope"]);
    expect(r.status).toBe(200);
    const { cards } = await r.json() as { cards: Array<{ taskId: string; verdict: string; title?: string }> };
    expect(cards).toEqual([
      { taskId: ids[0]!, verdict: "approvable", title: "card one" },
      { taskId: otherId, verdict: "other_project" },
      { taskId: doingId, verdict: "not_in_review", title: "card still in progress" },
      { taskId: "nope", verdict: "not_found" },
    ]);
  });
});

describe("an agent's ok on a card in review is refused, the card stays in review", () => {
  test("with an agent credential: 403, nothing saved, no resume", async () => {
    const { svc, router, ids, resumed } = await board();
    const id = ids[0]!;
    const before = svc.get(id)!.comments!.length;
    const r = await call(router, "POST", `/api/boards/${BOARD}/tasks/${id}/comments`, { content: "ok" }, { "X-Topics-Action-Origin": "interface", Authorization: "Bearer gateway-token" });
    expect(r?.status).toBe(403);
    expect((await r!.json()).code).toBe("agent_ok_refused");
    expect(svc.get(id)!.task.status).toBe("review");
    expect(svc.get(id)!.comments!.length).toBe(before);
    expect(resumed).toEqual([]);
  });
  test("with no interface mark (a pane or a script): refused the same", async () => {
    const { svc, router, ids, resumed } = await board();
    const r = await call(router, "POST", `/api/boards/${BOARD}/tasks/${ids[0]}/comments`, { content: "ok" }, {});
    expect(r?.status).toBe(403);
    expect(svc.get(ids[0]!)!.task.status).toBe("review");
    expect(resumed).toEqual([]);
  });
  test("an agent's feedback that is more than a yes is not refused", async () => {
    const { router, ids } = await board();
    const r = await call(router, "POST", `/api/boards/${BOARD}/tasks/${ids[0]}/comments`, { content: "ho controllato la build, manca la foto" }, { Authorization: "Bearer gateway-token" });
    expect(r?.status).not.toBe(403);
  });
});
