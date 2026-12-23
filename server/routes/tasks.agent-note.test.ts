/**
 * The agent-note mark: the writer marks it, the answer a person waits for never
 * is, and the text is never read to guess.
 * @covers KANBAN-161
 * @covers KANBAN-162
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMENT_AUDIENCE_RULE, splitDeliverySummary } from "../../shared/board";
import { callCommentTask } from "../mcp/board-tools";
import { createTaskService } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, rawCall, withOwnSessionToken } from "./tasks-test-support";

const FIVE = [
  "**Cosa e perché** La scheda mostra solo cosa cambia.",
  "**Prova** bun test, uscita 0.",
  "**Come verificarlo tu** Apri la scheda.",
  "**Rischio e come si annulla** Revert.",
  "**Decisione** Unire (consigliata).",
].join("\n");

describe("splitDeliverySummary", () => {
  test("keeps the change line and a real decision", () => {
    expect(splitDeliverySummary(FIVE)).toEqual({ change: "La scheda mostra solo cosa cambia.", risk: "Revert.", decision: "Unire (consigliata)." });
  });

  test("drops the decision of a technical card, and a colon after the heading", () => {
    expect(splitDeliverySummary("**Cosa e perché**: meno rumore.\n**Decisione** nessuna: atterra da sola")).toEqual({ change: "meno rumore.", risk: null, decision: null });
  });

  test("a text without the first heading is not split", () => {
    expect(splitDeliverySummary("Fatto, tutto verde.")).toBeNull();
  });
});

describe("agent_note through the comment route", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  let taskId: string;

  const post = async (path: string, body: unknown) => {
    const res = (await rawCall(router, "POST", path, body, withOwnSessionToken(path)))!;
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as any;
  };
  const comment = (body: Record<string, unknown>) => post(`/api/sessions/sv/tasks/${taskId}/comments`, body);
  const row = (id: string) =>
    db.query("SELECT kind, agent_note FROM task_comments WHERE id = ?").get(id) as { kind: string; agent_note: number | null };

  beforeEach(async () => {
    db = freshDb();
    db.run("INSERT INTO topics (id, name, session_key, provider) VALUES ('victim', 'Chat', 'sk-victim', 'codex')");
    router = createTasksRouter(makeCtx(db, [], { sv: { projectPath: "/proj/one", name: "sv", topicId: "victim" } }));
    taskId = (await post("/api/sessions/sv/tasks", { text: "a card" })).id;
  });

  test("a plain agent comment is marked and stays a comment", async () => {
    const c = await comment({ content: "Verdetto: unire" });
    expect(row(c.id)).toEqual({ kind: "comment", agent_note: 1 });
    expect(c.agentNote).toBe(true);
  });

  test("options and forPerson are not marked", async () => {
    expect(row((await comment({ content: "Unisco?", options: ["Sì", "No"] })).id).agent_note).toBeNull();
    expect(row((await comment({ content: "Serve il tuo accesso.", forPerson: true })).id).agent_note).toBeNull();
  });

  test.each(["user", "guest:phone"])("the first agent word after %s is not marked, the next is", async (author) => {
    createTaskService(db).addComment({ taskId, author, content: "A che punto siamo?" });
    expect(row((await comment({ content: "Quasi finito." })).id).agent_note).toBeNull();
    expect(row((await comment({ content: "Ancora un giro." })).id).agent_note).toBe(1);
  });

  test.each([
    ["an approving verdict", { content: "Verdetto: unire" }, 1],
    ["a send-back", { content: "Verdetto: rimandare", forPerson: true }, null],
    ["a request in prose", { content: "Mi serve il tuo accesso.", forPerson: true }, null],
    ["a question block", { content: "```question\nQuale?\n- A\n- B\n```" }, null],
  ] as const)("board route: %s", async (_name, body, mark) => {
    const path = `/api/boards/${(db.query("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as { project_id: string }).project_id}/tasks/${taskId}/comments`;
    const c = await post(path, { ...body, author: "reviewer", quiet: true });
    expect(row(c.id).agent_note).toBe(mark);
  });

  test("the writers' rule names the send-back and the kickoff carries it", () => {
    expect(COMMENT_AUDIENCE_RULE).toContain("sends the card back");
    const kickoff = readFileSync(join(import.meta.dir, "../services/task-dispatcher-kickoff.ts"), "utf8");
    expect(kickoff).toContain("`- ${COMMENT_AUDIENCE_RULE}`");
  });

  test("a wait note is marked", () => {
    createTaskService(db).deferForWait({ taskId, reason: "attendo la CI", minutes: 15 });
    const note = db
      .query("SELECT agent_note FROM task_comments WHERE task_id = ? AND content LIKE '%attendo la CI%'")
      .get(taskId) as { agent_note: number | null };
    expect(note.agent_note).toBe(1);
  });

  test("MCP for_person travels as forPerson", async () => {
    const bodies: any[] = [];
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "c1" }), { status: 201 });
    }) as unknown as typeof fetch;
    const args = { apiBase: "http://127.0.0.1:1", sessionKey: "sv" } as unknown as Parameters<typeof callCommentTask>[0];
    await callCommentTask(args, { task_id: "t1", content: "Per te.", for_person: true }, fakeFetch);
    await callCommentTask(args, { task_id: "t1", content: "Nota." }, fakeFetch);
    expect(bodies[0].forPerson).toBe(true);
    expect(bodies[1].forPerson).toBeUndefined();
  });
});
