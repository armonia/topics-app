/**
 * DELIVERING NEVER HOLDS THE AGENT: `update_task(status="review")` answers at
 * once, the pre-review checks and the preview run in the background, and their
 * outcome lands on the card. Before, the call stayed open for the whole bar
 * (44 minutes of 204 across five cards).
 *
 * The whole road is real: the MCP tool handler, the tasks router, the checks
 * gate running a shell command. Only the command is fake: it spins until the
 * test drops its release file, so "slow" does not depend on a clock.
 *
 * @covers KANBAN-15
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callUpdateTask } from "../../server/mcp/board-tools";
import { createTaskDispatcher, type DispatcherDeps } from "../../server/services/task-dispatcher";
import { createTaskService } from "../../server/services/tasks";
import type { TurnEndInfo } from "../../server/providers/stop-reason";
import { RED_BOUNCE_NOTE } from "../../server/services/red-bounce";
import { createTasksRouter } from "../../server/routes/tasks";
import { call, freshDb, makeCtx } from "../../server/routes/tasks-test-support";

const ANSWER_WITHIN_MS = 5_000;

describe("a delivery whose checks are slow", () => {
  let db: Database;
  let cwd = "";
  let release = "";
  let resumed: Array<{ taskId: string; message: string }> = [];
  let isDelivering: (taskId: string) => boolean = () => false;
  let seq = 0;

  beforeAll(() => { cwd = mkdtempSync(join(tmpdir(), "update-task-review-async-")); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });
  beforeEach(() => { db = freshDb(); resumed = []; release = join(cwd, `release-${++seq}`); });

  async function card(
    exitCode: number,
    extra: Record<string, unknown> = {},
    opts: { from?: string; bound?: boolean; dispatcher?: unknown } = {},
  ) {
    const dispatcher = opts.dispatcher ?? {
      onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
      resume: async (taskId: string, message: string) => { resumed.push({ taskId, message }); },
    };
    const router = createTasksRouter(makeCtx(db, []), dispatcher as never, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      onChecksGate: (_gate: unknown, hooks: { isDelivering: (id: string) => boolean }) => { isDelivering = hooks.isDelivering; },
      ...extra,
    } as never);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "slow delivery" }))!.json();
    db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(opts.from ?? "in_progress", task.id);
    // A dispatched card: bound to its chat, wearing the chip of a running agent.
    if (opts.bound !== false) {
      db.run("INSERT OR IGNORE INTO topics (id, session_key) VALUES ('topic-1', 'topic:topic-1')");
      db.prepare("UPDATE tasks SET assigned_topic_id = 'topic-1', dispatch_state = 'working' WHERE id = ?").run(task.id);
    }
    await call(router, "POST", `/api/sessions/s1/tasks/${task.id}/comments`, { content: "done, see demo/" });
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, {
      reviewChecks: [{ name: "slow", cmd: `while [ ! -f ${release} ]; do sleep 0.02; done; echo boom; exit ${exitCode}` }],
    });
    const bridge = (async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return (await call(router, init?.method ?? "GET", pathname, body))!;
    }) as typeof fetch;
    const read = async () => (await (await call(router, "GET", `/api/sessions/s1/tasks/${task.id}`))!.json()) as {
      task: { status: string; checksState: string | null; dispatchState: string | null };
      comments: Array<{ content: string }>;
    };
    return {
      id: task.id as string,
      read,
      deliver: () => callUpdateTask(
        { baseUrl: "http://x", sessionKey: "s1" },
        { task_id: task.id, status: "review", summary: "what was done" },
        bridge,
      ),
    };
  }

  async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (await cond()) return;
      await Bun.sleep(25);
    }
    throw new Error(`never happened: ${what}`);
  }

  /** The tool's answer, or a failure after the limit: a held call must not hang the file. */
  async function answered(delivery: Promise<string>): Promise<string> {
    const got = await Promise.race([delivery, Bun.sleep(ANSWER_WITHIN_MS).then(() => null)]);
    if (got === null) {
      writeFileSync(release, "");
      throw new Error(`update_task still open after ${ANSWER_WITHIN_MS} ms`);
    }
    return got;
  }

  test("answers within 5 s and moves the card to review by itself when green", async () => {
    const c = await card(0);
    const answer = await answered(c.deliver());
    expect(answer).toContain("running in the background");
    expect(answer).toContain("you are woken with it");
    expect((await c.read()).task).toMatchObject({ status: "in_progress", checksState: "running" });
    expect(isDelivering(c.id)).toBe(true);

    writeFileSync(release, "");
    await until(async () => (await c.read()).task.status === "review", "the card in review");
    expect((await c.read()).task.checksState).toBe("pass");
    await until(() => !isDelivering(c.id), "the delivery closed");
    expect(resumed).toEqual([]);
  }, 20_000);

  test("a red is written on the card and wakes the agent", async () => {
    const c = await card(1);
    await answered(c.deliver());

    writeFileSync(release, "");
    await until(() => resumed.length > 0, "the agent woken");
    const got = await c.read();
    expect(got.task).toMatchObject({ status: "in_progress", checksState: "fail" });
    expect(got.comments.some((m) => m.content.includes("«slow» exit 1"))).toBe(true);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.message).toContain("boom");
    expect(isDelivering(c.id)).toBe(false);
  }, 20_000);

  test("a delivery that lands after the turn closed still gets its preview and slimming", async () => {
    let finishTurn: (info: TurnEndInfo) => void = () => {};
    const previews: string[] = [];
    const trimmed: string[] = [];
    let turns = 0;
    const dispatcher = createTaskDispatcher({
      svc: createTaskService(db),
      resolveProject: () => ({ path: cwd, projectStoreId: "store-1" }),
      createTopic: () => ({ topicId: "topic-1", sessionKey: "topic:topic-1" }),
      createWorktree: async () => "wt-1",
      deleteWorktree: async () => {},
      runTurn: () => { turns++; return new Promise<TurnEndInfo>((resolve) => { finishTurn = resolve; }); },
      deliveryInFlight: (id) => isDelivering(id),
      preparePreview: async (id) => { previews.push(id); },
      slimWorktree: async (id) => { trimmed.push(id); },
      broadcast: () => {},
      log: () => {},
    } satisfies DispatcherDeps);
    const c = await card(0, {}, { dispatcher });
    void dispatcher.resume(c.id, "go on");
    await until(() => turns === 1, "the turn started");

    await answered(c.deliver());
    finishTurn({ end: "end_turn" });
    await until(() => dispatcher.sessionsInFlight().length === 0, "the turn closed");
    expect((await c.read()).task.status).toBe("in_progress");
    expect(previews).toEqual([]);

    writeFileSync(release, "");
    await until(() => trimmed.length > 0, "the worktree trimmed");
    expect((await c.read()).task).toMatchObject({ status: "review", dispatchState: "delivered" });
    expect(previews).toEqual([c.id]);
    expect(trimmed).toEqual([c.id]);
    expect(turns).toBe(1);
  }, 20_000);

  for (const from of ["todo", "backlog"]) {
    test(`a slow delivery from ${from} keeps the refusal on the card and promises no wake`, async () => {
      const c = await card(1, {}, { from });
      expect(await answered(c.deliver())).toContain("Nothing will wake you");

      writeFileSync(release, "");
      await until(async () => (await c.read()).comments.some((m) => m.content.startsWith("Consegna rifiutata in background")), "the refusal on the card");
      expect((await c.read()).task.status).toBe(from);
      expect(resumed).toEqual([]);
    }, 20_000);
  }

  test("a card with no chat is not promised a wake", async () => {
    const c = await card(1, {}, { bound: false });
    const answer = await answered(c.deliver());
    expect(answer).toContain("Nothing will wake you");
    expect(answer).not.toContain("you are woken");

    writeFileSync(release, "");
    await until(async () => (await c.read()).comments.some((m) => m.content.startsWith("Consegna rifiutata in background")), "the refusal on the card");
    expect(resumed).toEqual([]);
  }, 20_000);

  test("a slow step before the checks does not hold the answer either", async () => {
    let finishRealign = () => {};
    const realign = new Promise<void>((resolve) => { finishRealign = resolve; });
    const c = await card(0, { realignForChecks: async () => { await realign; return { ok: true, note: null }; } });
    expect(await answered(c.deliver())).toContain("running in the background");
    expect(isDelivering(c.id)).toBe(true);

    writeFileSync(release, "");
    finishRealign();
    await until(async () => (await c.read()).task.status === "review", "the card in review");
    expect(resumed).toEqual([]);
  }, 20_000);

  test("two deliveries joining one refused run wake the agent once", async () => {
    let finishRealign = () => {};
    const realign = new Promise<void>((resolve) => { finishRealign = resolve; });
    const c = await card(0, {
      realignForChecks: async () => { await realign; return { ok: false, reason: "conflict in a.ts", files: ["a.ts"] }; },
    });
    // Both are past the deadline before the run ends.
    await Promise.all([answered(c.deliver()), answered(c.deliver())]);

    finishRealign();
    await until(() => !isDelivering(c.id) && resumed.length > 0, "the agent woken");
    await Bun.sleep(100);
    expect(resumed).toHaveLength(1);
    // The note the bounce cap counts.
    const notes = (await c.read()).comments.filter((m) => m.content.startsWith(RED_BOUNCE_NOTE));
    expect(notes).toHaveLength(1);
  }, 20_000);
});
