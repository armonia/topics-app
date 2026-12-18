/**
 * A request that repeats an OPEN card is absorbed by that card: 200 with
 * `deduped: true`, a service comment carrying the repeated text, no new card.
 * A merely similar title keeps the 409, a finished card is history.
 * @covers BOARD-DEDUPE-01, CHANNELS-04
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { gateAutomationCard } from "../services/card-dedupe";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

describe("a repeated request lands on the open card instead of making a twin", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
  });

  const create = async (body: Record<string, unknown>) => {
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", body))!;
    return { status: res.status, body: await res.json() };
  };
  const commentsOf = async (id: string) =>
    ((await (await call(router, "GET", `/api/sessions/s1/tasks/${id}`))!.json()).comments as Array<{ content: string; kind: string }>);
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  test("same normalized title: 200 deduped, one card, the new description on its thread", async () => {
    const first = await create({ text: "Fix the login redirect loop" });
    expect(first.status).toBe(201);

    const again = await create({ text: "  fix the LOGIN redirect loop ", description: "seen again on staging, same loop" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ deduped: true, id: first.body.id });
    expect(count()).toBe(1);

    const notes = (await commentsOf(first.body.id)).filter((c) => c.kind === "service");
    expect(notes.some((c) => c.content.includes("seen again on staging, same loop"))).toBe(true);
  });

  test("the same idempotency key on an open card is the same request", async () => {
    const first = await create({ text: "Alpha job", idempotency_key: "req-1" });
    const again = await create({ text: "A completely different title", idempotency_key: "req-1" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ deduped: true, id: first.body.id });
    expect(count()).toBe(1);
  });

  test("retrying the very same call does not stack identical notes", async () => {
    const first = await create({ text: "Beta job" });
    await create({ text: "Beta job", description: "same words" });
    await create({ text: "Beta job", description: "same words" });
    const notes = (await commentsOf(first.body.id)).filter((c) => c.content.includes("same words"));
    expect(notes).toHaveLength(1);
  });

  test("a merely similar title keeps the 409", async () => {
    await create({ text: "store: UserMemoryStore.update() + test" });
    const similar = await create({ text: "store: UserMemoryStore.update() + unit test" });
    expect(similar.status).toBe(409);
    expect(similar.body.code).toBe("duplicate");
    expect(count()).toBe(1);
  });

  test("a done card is not absorbed: it gets no note and keeps the old 409 answer", async () => {
    const first = await create({ text: "Gamma job", description: "x" });
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(first.body.id);
    const again = await create({ text: "Gamma job", description: "late repeat" });
    expect(again.status).toBe(409);
    expect(again.body.deduped).toBeUndefined();
    expect((await commentsOf(first.body.id)).some((c) => c.content.includes("late repeat"))).toBe(false);
    expect(count()).toBe(1);
  });

  test("an archived card is history too", async () => {
    const first = await create({ text: "Delta job" });
    db.prepare("UPDATE tasks SET archived = 1 WHERE id = ?").run(first.body.id);
    expect((await create({ text: "Delta job" })).status).toBe(201);
  });

  test("allow_duplicate still opens a second card", async () => {
    await create({ text: "Epsilon job" });
    const forced = await create({ text: "Epsilon job", allow_duplicate: true });
    expect(forced.status).toBe(201);
    expect(count()).toBe(2);
  });

  test("the same title on another board is not a twin", async () => {
    await create({ text: "Zeta job" });
    const other = (await call(router, "POST", "/api/sessions/s2/tasks", { text: "Zeta job" }))!;
    expect(other.status).toBe(201);
  });

  /**
   * Review feedback 26/11, point 5: absorbing a repeated `create_task` used
   * to drop `blockedByTaskId` on the floor — the twin it returned kept
   * whatever blocker it already had (none, here), the new one never landed,
   * and the caller still believed a dependency was wired. Red without
   * patching the twin's blocker on absorption.
   */
  test("a repeated request carrying blockedByTaskId wires it onto the twin it absorbs into", async () => {
    const blocker = await create({ text: "Theta blocker" });
    const first = await create({ text: "Theta job" });
    expect(first.body.blockedByTaskId ?? first.body.blocked_by_task_id ?? null).toBeFalsy();

    const again = await create({ text: "theta JOB", blockedByTaskId: blocker.body.id });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ deduped: true, id: first.body.id });
    expect(count()).toBe(2);

    const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(first.body.id) as { blocked_by_task_id: string | null };
    expect(row.blocked_by_task_id).toBe(blocker.body.id);
  });

  test("the REST body also accepts blocked_by_task_id snake_case", async () => {
    const created = await create({ text: "snake case job", blocked_by_task_id: (await create({ text: "snake blocker" })).body.id });
    expect(created.status).toBe(201);
    const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(created.body.id) as { blocked_by_task_id: string | null };
    expect(row.blocked_by_task_id).not.toBeNull();
  });
});

describe("the coordinator surface shares the same gate", () => {
  const GLOBAL_TOPIC_ID = "global-orchestrator-topic";
  const GLOBAL_SESSION_KEY = "topic:global-orchestrator";
  test("an identical title on an explicit board is absorbed there", async () => {
    const db = freshDb();
    const now = "2026-09-04T10:00:00.000Z";
    db.run(`INSERT INTO topics (id, session_key, project_path, worktree_id, parent_id, provider)
            VALUES (?, ?, NULL, NULL, NULL, 'codex')`, [GLOBAL_TOPIC_ID, GLOBAL_SESSION_KEY]);
    db.run(`INSERT INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at)
            VALUES ('global', ?, ?, ?)`, [GLOBAL_TOPIC_ID, now, now]);
    const router = createTasksRouter(makeCtx(db, [], {
      [GLOBAL_SESSION_KEY]: { projectPath: "/proj/one", name: "coordinator", topicId: GLOBAL_TOPIC_ID },
    }), undefined, { listProjectDirs: () => ["/proj/one", "/proj/two"] });
    const url = `/api/orchestrator-sessions/${encodeURIComponent(GLOBAL_SESSION_KEY)}/tasks`;
    const board = projectIdForPath("/proj/two");
    const first = await (await call(router, "POST", url, { board_id: board, text: "Rotate the staging keys" }))!.json();
    const again = (await call(router, "POST", url, { board_id: board, text: "rotate the staging keys", description: "asked again" }))!;
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ deduped: true, id: first.id });
    expect((db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(1);
  });
});

describe("a recurring automation signal reopens its closed card", () => {
  const DAY = 86_400_000;
  let db: Database;
  let svc: ReturnType<typeof createTaskService>;
  const board = projectIdForPath("/proj/rec");
  const OLD_ENV = process.env.TOPICS_RECURRENCE_WINDOW_DAYS;
  beforeEach(() => {
    db = freshDb();
    svc = createTaskService(db, {});
    delete process.env.TOPICS_RECURRENCE_WINDOW_DAYS;
  });
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env.TOPICS_RECURRENCE_WINDOW_DAYS;
    else process.env.TOPICS_RECURRENCE_WINDOW_DAYS = OLD_ENV;
  });
  const closedCard = (opts: { by?: string; fingerprint?: string | null; doneActor?: string; ageDays?: number; archived?: boolean } = {}) => {
    const t = svc.create({
      projectId: board, text: "CI rossa su main", status: "todo", createdBy: opts.by ?? "cron:main-ci",
      fingerprint: opts.fingerprint === undefined ? "main-ci:p" : opts.fingerprint,
    } as never);
    const when = new Date(Date.now() - (opts.ageDays ?? 1) * DAY).toISOString();
    db.run("UPDATE tasks SET status='done', done_actor=?, archived=?, completed_at=? WHERE id=?", [opts.doneActor ?? "system", opts.archived ? 1 : 0, when, t.id]);
    return t.id;
  };
  const signal = (createdBy = "cron:main-ci") =>
    gateAutomationCard(svc, { projectId: board, text: "CI rossa su main di nuovo", description: "run 42 failed", createdBy, fingerprint: "main-ci:p" }, Date.now());
  const rowOf = (id: string) => db.prepare("SELECT status, archived FROM tasks WHERE id = ?").get(id) as { status: string; archived: number };
  const notes = (id: string) => svc.get(id, { projectId: board })!.comments.map((c) => c.content);

  test("a done twin inside the window is reopened and commented, no new card", () => {
    const id = closedCard();
    const gate = signal();
    expect(gate).toMatchObject({ kind: "merged", task: { id } });
    expect(rowOf(id).status).toBe("todo");
    expect(notes(id).some((n) => n.startsWith("Ricomparso (2° volta)") && n.includes("run 42 failed"))).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(1);
  });

  test("an archived card is a decision: a new card is allowed", () => {
    const id = closedCard({ archived: true });
    expect(signal().kind).toBe("proceed");
    expect(rowOf(id)).toMatchObject({ status: "done", archived: 1 });
  });

  test("a card a person closed stays done: a new card is allowed", () => {
    const id = closedCard({ doneActor: "human" });
    expect(signal().kind).toBe("proceed");
    expect(rowOf(id).status).toBe("done");
  });

  test("outside the window a new card is allowed", () => {
    closedCard({ ageDays: 9 });
    expect(signal().kind).toBe("proceed");
  });

  test("window 0 behaves as before", () => {
    process.env.TOPICS_RECURRENCE_WINDOW_DAYS = "0";
    const id = closedCard();
    expect(signal().kind).toBe("proceed");
    expect(rowOf(id).status).toBe("done");
  });

  test("a person's request never reopens a closed card", () => {
    const id = closedCard();
    const gate = gateAutomationCard(svc, { projectId: board, text: "CI rossa su main", createdBy: "human", fingerprint: "main-ci:p" });
    expect(gate.kind).toBe("proceed");
    expect(rowOf(id).status).toBe("done");
  });
});

describe("the channel reliability red comes back into the waiting list", () => {
  test("a red that returns inside the recurrence window lands in review with its question", async () => {
    const db = freshDb();
    const router = createTasksRouter(makeCtx(db, []));
    const base = `/api/boards/${projectIdForPath("/proj/rel")}/tasks`;
    const send = async (method: string, path: string, body: Record<string, unknown>) => {
      const res = (await call(router, method, path, body, { "X-Topics-Agent": "channel-reliability" }))!;
      return { status: res.status, body: await res.json() };
    };
    const red = {
      text: "Canali: un turno di chat è fermo da oltre 30 minuti", status: "review", fingerprint: "channel-reliability:turno_fermo",
      createdBy: "cron:channel-reliability", human_ask: "1 turno fermo. Rosso dal 2026-12-18 01:00 UTC.", human_ask_class: "decision",
    };
    const first = await send("POST", base, red);
    expect(first.body.status).toBe("review");
    await send("PATCH", `${base}/${first.body.id}`, { status: "done" });
    // the same call the script makes when the red returns: the server reopens the old card in todo, the script puts it back
    const again = await send("POST", base, red);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.status).not.toBe("review");
    const back = await send("PATCH", `${base}/${first.body.id}`, { status: "review", human_ask: red.human_ask, human_ask_class: "decision" });
    expect(back.status).toBe(200);
    const row = db.prepare("SELECT status, human_ask FROM tasks WHERE id = ?").get(first.body.id) as { status: string; human_ask: string | null };
    expect(row.status).toBe("review");
    expect(row.human_ask).toContain("Rosso dal");
  });
});
