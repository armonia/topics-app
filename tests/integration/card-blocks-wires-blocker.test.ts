/**
 * A card opened with `blocks=<id>` must STOP the card it names.
 *
 * Before the cure the create route only wrote the note "Card X was opened
 * because it blocks this one" on the blocked card and left its
 * `blocked_by_task_id` empty. The dispatcher saw nothing in the way, so the
 * blocked card was redispatched over and over (one measured case: 37
 * dispatches), redoing the same analysis and going red every time.
 *
 * The contract, read back from the card and never from the response:
 *   - with `blocks`, the blocked card gets `blockedByTaskId` = the new card;
 *   - a blocker it already has is never overwritten by a later one.
 *
 * @covers KANBAN-124
 */
import { describe, test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call, rawCall } from "../../server/routes/tasks-test-support";

describe("card opened with blocks", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
  });

  const open = async (text: string, extra: object = {}) =>
    (await (await rawCall(router, "POST", "/api/boards/pB/tasks", {
      kind: "product", text, createdBy: "agent:jarvis", ...extra,
    }))!.json()) as { id: string };
  const blockerOf = async (id: string) =>
    ((await (await call(router, "GET", `/api/boards/pB/tasks/${id}`))!.json()) as { task: { blockedByTaskId: string | null } })
      .task.blockedByTaskId;

  test("the blocked card gets blocked_by_task_id set to the new card", async () => {
    const blocked = await open("Analisi del flusso di dispatch sotto carico");
    expect(await blockerOf(blocked.id)).toBeNull();
    const blocker = await open("Indice mancante sulla tabella dei dispatch", { blocks: blocked.id, status: "todo" });
    expect(await blockerOf(blocked.id)).toBe(blocker.id);
  });

  test("a blocker the card already has is not overwritten", async () => {
    const blocked = await open("Analisi del flusso di dispatch sotto carico");
    const first = await open("Indice mancante sulla tabella dei dispatch", { blocks: blocked.id, status: "todo" });
    await open("Rimborso dei tentativi ai riavvii da rivedere", { blocks: blocked.id, status: "todo" });
    expect(await blockerOf(blocked.id)).toBe(first.id);
  });
  test("a new blocker left in backlog is NOT wired, and the response and the blocked card say why", async () => {
    const blocked = await open("Analisi del flusso di dispatch sotto carico");
    const res = (await (await rawCall(router, "POST", "/api/boards/pB/tasks", {
      kind: "product", text: "Indice mancante sulla tabella dei dispatch", createdBy: "agent:jarvis", blocks: blocked.id,
    }))!.json()) as { blocksRefused?: string };
    expect(res.blocksRefused).toContain("backlog");
    expect(await blockerOf(blocked.id)).toBeNull();
    const notes = db.prepare("SELECT content FROM task_comments WHERE task_id = ? AND content LIKE '%NOT set%'").all(blocked.id);
    expect(notes.length).toBe(1);
  });
});
