/**
 * A burst of "is somebody inside?" questions shares one read of the sub-agent
 * cwds and one row index (`[LAG]` 17/12/2026, card 63b071f3: the cap pass paid
 * a SQL query and a realpath of every row for EACH worktree).
 *
 * @covers GC-BURST-01
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";

describe("worktree GC busy check in a burst", () => {
  it("reads the store and the sub-agent table once for many folders", async () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT)");
    db.run("INSERT INTO subagents VALUES ('/tmp/wt-busy', 'running', NULL)");
    let listCalls = 0;
    let subagentQueries = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: unknown }).prepare = (sql: string) => {
      if (sql.includes("FROM subagents")) subagentQueries++;
      return realPrepare(sql);
    };
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `w${i}`, absPath: `/tmp/wt-${i}` }));
    const deps = {
      db,
      broadcast: () => undefined,
      worktreeStore: { list: () => { listCalls++; return rows; } },
      trash: fakeTrash,
      worktreeManager: { delete: async () => null },
      projectStore: { get: () => ({ path: "/tmp/none" }) },
      getTopicBySessionKey: () => null,
      resolveTopicCwd: () => null,
      svc: { get: () => null, release: () => undefined, addComment: () => undefined, recordDelivery: () => undefined },
      isInFlight: () => false,
      worktreeOfTask: () => null,
      deliveryIsOnMain: async () => null,
      previewList: () => [],
      previewTeardown: async () => undefined,
      readProcesses: async () => [],
    } as unknown as WorktreeGcDeps;
    const runner = createWorktreeGcRunner(deps);
    const answers = rows.map((r) => runner.isBusyInside(r.absPath));
    expect(answers.some(Boolean)).toBe(false);
    expect(runner.isBusyInside("/tmp/wt-busy")).toBe(true);
    expect(listCalls).toBeLessThanOrEqual(2);
    expect(subagentQueries).toBeLessThanOrEqual(2);
    // After an await the memo is gone: a change is seen.
    await Promise.resolve();
    db.run("DELETE FROM subagents");
    expect(runner.isBusyInside("/tmp/wt-busy")).toBe(false);
  });
});
