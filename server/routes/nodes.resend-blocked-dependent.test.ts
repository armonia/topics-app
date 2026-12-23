/**
 * @covers KANBAN-124
 *
 * A RESEND MUST NOT FAIL BECAUSE THE PRIOR RUN STILL BLOCKS A LIVE DEPENDENT.
 *
 * Review feedback 26/11, point 4: the kickoff tells every agent to self-link
 * its next step with `blockedByTaskId` (KANBAN-124), so the prior run card —
 * idle, in `review`, about to be replaced by a fresh run for the same
 * `originTaskId` — almost always still "blocks a live dependent" and
 * `deleteBoardTask` answers 409 `blocks_live_dependent`. Before the fix this
 * aborted the whole resend: `POST /api/nodes/runs` returned that same 409 and
 * no new run ever started. The prior card not archiving is fine on its own
 * (it is already idle, nothing is running under it, and its dependent
 * correctly keeps waiting) — only a DIFFERENT failure should still abort.
 */
import { describe, expect, test } from "bun:test";
import { projectIdForPath } from "../../shared/board-base";
import { createNodesRouter } from "./nodes";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const REPO_PATH = "/repo";
const BOARD_ID = projectIdForPath(REPO_PATH);
const ORIGIN_KEY = "https://github.com/example/repo.git";
const ORIGIN_TASK_ID = "origin-card";
const RUN_KEY = `node-run:${ORIGIN_TASK_ID}`;

type RunGit = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

// Archives only when no live dependent hangs on the card, like the real board.
function archiveOnDelete(db: ReturnType<typeof freshDb>) {
  return async (_projectId: string, taskId: string) => {
    const live = db.prepare("SELECT 1 FROM tasks WHERE blocked_by_task_id = ? AND archived = 0").get(taskId);
    if (live) return new Response(JSON.stringify({ error: "x", code: "blocks_live_dependent" }), { status: 409 });
    db.prepare("UPDATE tasks SET archived = 1 WHERE id = ?").run(taskId);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}

function setup(deleteBoardTask: (projectId: string, taskId: string) => Promise<Response>, runGit?: RunGit) {
  const db = freshDb();
  const ctx = { ...makeCtx(db, []), projectStore: { list: () => [{ id: BOARD_ID, path: REPO_PATH }], get: () => null } } as any;
  const tasksRouter = createTasksRouter(ctx, undefined);
  const nodesRouter = createNodesRouter(ctx, {
    deleteBoardTask,
    runGit: runGit ?? (async () => ({ code: 0, stdout: ORIGIN_KEY, stderr: "" })),
  });
  return { db, tasksRouter, nodesRouter };
}

async function resend(nodesRouter: ReturnType<typeof createNodesRouter>) {
  const url = new URL("http://topics.test/api/nodes/runs");
  return nodesRouter(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ originTaskId: ORIGIN_TASK_ID, originUrl: ORIGIN_KEY, text: "Mirror" }),
    }),
    url, url.pathname, "POST",
  );
}

describe("resending a node run whose prior card still blocks a live dependent", () => {
  test("starts the new run anyway, leaving the prior card unarchived", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async () =>
      new Response(JSON.stringify({ error: "x", code: "blocks_live_dependent" }), { status: 409 }));

    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "prior run" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'review', dispatch_state = 'queued' WHERE id = ?")
      .run(RUN_KEY, prior.id);
    await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "dipendente", blockedByTaskId: prior.id });

    const resp = await resend(nodesRouter);
    expect(resp?.status).toBe(201);
    const body = await resp!.json();
    expect(body.runId).not.toBe(prior.id);

    const priorRow = db.prepare("SELECT archived, claude_task_id FROM tasks WHERE id = ?").get(prior.id) as any;
    expect(priorRow.archived, "still unarchived: its dependent keeps waiting").toBe(0);
    expect(priorRow.claude_task_id, "the key moved to the new run").toBeNull();
  });

  test("a different delete failure still aborts the resend", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async () => new Response(null, { status: 500 }));

    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "prior run" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'review', dispatch_state = 'queued' WHERE id = ?")
      .run(RUN_KEY, prior.id);

    const resp = await resend(nodesRouter);
    expect(resp?.status).toBe(500);
    const priorRow = db.prepare("SELECT claude_task_id FROM tasks WHERE id = ?").get(prior.id) as any;
    expect(priorRow.claude_task_id, "a genuine failure never frees the key").toBe(RUN_KEY);
  });
});

describe("resending a node run whose prior copy is parked in backlog", () => {
  test("a new request with another baseBranch gets a fresh copy on that branch", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "Mirror" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'backlog', dispatch_state = 'queued', base_branch = 'topics/old-a' WHERE id = ?")
      .run(RUN_KEY, prior.id);

    const url = new URL("http://topics.test/api/nodes/runs");
    const resp = await nodesRouter(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originTaskId: ORIGIN_TASK_ID, originUrl: ORIGIN_KEY, text: "Mirror", baseBranch: "topics/new-b" }),
      }),
      url, url.pathname, "POST",
    );
    expect(resp?.status).toBe(201);
    const body = await resp!.json();
    expect(body.runId).not.toBe(prior.id);
    const row = db.prepare("SELECT base_branch FROM tasks WHERE id = ?").get(body.runId) as any;
    expect(row.base_branch).toBe("topics/new-b");
  });

  test("a refused archive (live dependent) starts no second run, same as a queued todo copy", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async () =>
      new Response(JSON.stringify({ error: "x", code: "blocks_live_dependent" }), { status: 409 }));

    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "Mirror" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'backlog', dispatch_state = 'queued', base_branch = 'topics/old-a' WHERE id = ?")
      .run(RUN_KEY, prior.id);

    const url = new URL("http://topics.test/api/nodes/runs");
    const resp = await nodesRouter(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originTaskId: ORIGIN_TASK_ID, originUrl: ORIGIN_KEY, text: "Mirror", baseBranch: "topics/new-b" }),
      }),
      url, url.pathname, "POST",
    );
    expect(resp?.status).toBe(409);
    const row = db.prepare("SELECT claude_task_id FROM tasks WHERE id = ?").get(prior.id) as any;
    expect(row.claude_task_id, "the key stays on the blocked backlog copy").toBe(RUN_KEY);
    expect((db.prepare("SELECT count(*) c FROM tasks WHERE status = 'backlog' AND archived = 0").get() as any).c).toBe(1);
  });
});

describe("a todo copy blocked only by a card born on the node (KANBAN-77)", () => {
  test("the copy is replaced and the node-born blocker now waits on the new copy", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async (_projectId, taskId) => {
      const live = db.prepare("SELECT 1 FROM tasks WHERE blocked_by_task_id = ? AND archived = 0").get(taskId);
      if (live) return new Response(JSON.stringify({ error: "x", code: "blocks_live_dependent" }), { status: 409 });
      db.prepare("UPDATE tasks SET archived = 1 WHERE id = ?").run(taskId);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "old copy" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'todo', dispatch_state = 'queued' WHERE id = ?").run(RUN_KEY, prior.id);
    const native = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "born here", blockedByTaskId: prior.id }))!.json();

    const resp = await resend(nodesRouter);
    expect(resp?.status).toBe(201);
    const { runId } = await resp!.json();
    expect(runId).not.toBe(prior.id);
    const row = db.prepare("SELECT blocked_by_task_id, archived FROM tasks WHERE id = ?").get(native.id) as any;
    expect(row.blocked_by_task_id).toBe(runId);
    expect(row.archived).toBe(0);
  });

  test("a blocker that is itself a mirror of an origin card keeps the refusal", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async (projectId, taskId) => archiveOnDelete(db)(projectId, taskId));
    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "old copy" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'todo', dispatch_state = 'queued' WHERE id = ?").run(RUN_KEY, prior.id);
    const mirror = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "mirror", blockedByTaskId: prior.id }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = 'node-run:other' WHERE id = ?").run(mirror.id);

    const resp = await resend(nodesRouter);
    expect(resp?.status).toBe(409);
    const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(mirror.id) as any;
    expect(row.blocked_by_task_id).toBe(prior.id);
    expect((db.prepare("SELECT archived FROM tasks WHERE id = ?").get(prior.id) as any).archived).toBe(0);
  });

  test("a refusal after the check (unreachable branch) leaves the node-born blocker hooked and the copy unarchived", async () => {
    const { db, tasksRouter, nodesRouter } = setup(
      async (projectId, taskId) => archiveOnDelete(db)(projectId, taskId),
      async (_cwd, args) => (args[0] === "fetch" ? { code: 1, stdout: "", stderr: "no" } : { code: 0, stdout: ORIGIN_KEY, stderr: "" }),
    );
    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "old copy" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'todo', dispatch_state = 'queued' WHERE id = ?").run(RUN_KEY, prior.id);
    const native = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "born here", blockedByTaskId: prior.id }))!.json();

    const url = new URL("http://topics.test/api/nodes/runs");
    const resp = await nodesRouter(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originTaskId: ORIGIN_TASK_ID, originUrl: ORIGIN_KEY, text: "Mirror", baseBranch: "topics/gone" }),
      }),
      url, url.pathname, "POST",
    );
    expect(resp?.status).toBe(409);
    expect(((await resp!.json()) as any).code).toBe("branch_unreachable");
    expect((db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(native.id) as any).blocked_by_task_id).toBe(prior.id);
    expect((db.prepare("SELECT archived FROM tasks WHERE id = ?").get(prior.id) as any).archived).toBe(0);
  });
});

describe("resending a node run whose prior copy is queued in todo", () => {
  async function post(nodesRouter: ReturnType<typeof createNodesRouter>, baseBranch: string) {
    const url = new URL("http://topics.test/api/nodes/runs");
    return nodesRouter(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originTaskId: ORIGIN_TASK_ID, originUrl: ORIGIN_KEY, text: "Mirror", baseBranch }),
      }),
      url, url.pathname, "POST",
    );
  }

  test("a changed baseBranch replaces it with a single claimable copy", async () => {
    const archived = new Set<string>();
    const { db, tasksRouter, nodesRouter } = setup(async (_p, id) => {
      archived.add(id);
      db.prepare("UPDATE tasks SET archived = 1 WHERE id = ?").run(id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "Mirror" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'todo', dispatch_state = 'queued', base_branch = 'topics/old-a' WHERE id = ?")
      .run(RUN_KEY, prior.id);

    const resp = await post(nodesRouter, "topics/new-b");
    expect(resp?.status).toBe(201);
    const body = await resp!.json();
    expect(body.runId).not.toBe(prior.id);
    expect(archived.has(prior.id)).toBe(true);
    const claimable = db.prepare("SELECT id FROM tasks WHERE status = 'todo' AND archived = 0").all() as any[];
    expect(claimable.map((r) => r.id)).toEqual([body.runId]);
  });

  test("a refused archive (live dependent) starts no second run", async () => {
    const { db, tasksRouter, nodesRouter } = setup(async () =>
      new Response(JSON.stringify({ error: "x", code: "blocks_live_dependent" }), { status: 409 }));
    const prior = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "Mirror" }))!.json();
    db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'todo', dispatch_state = 'queued', base_branch = 'topics/old-a' WHERE id = ?")
      .run(RUN_KEY, prior.id);

    const resp = await post(nodesRouter, "topics/new-b");
    expect(resp?.status).toBe(409);
    const row = db.prepare("SELECT claude_task_id FROM tasks WHERE id = ?").get(prior.id) as any;
    expect(row.claude_task_id).toBe(RUN_KEY);
    expect((db.prepare("SELECT count(*) c FROM tasks WHERE status = 'todo'").get() as any).c).toBe(1);
  });
});
