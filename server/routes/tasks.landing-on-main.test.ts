/**
 * THE WIRING OF "ALREADY ON MAIN BY CONTENT".  @covers LAND-18
 * `tryMerge` answers `nothing` with `onMain` when the delivered files are identical
 * on main (another pull request's squash). The land must close the card as done,
 * record the main commit as the landing, and close the twin pull request with the
 * project checkout as cwd. Without `onMain` nothing of this happens.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const REPO = "/repo";
const PID = projectIdForPath(REPO);
const PROOF = "c2b4507b63aa1f0e2c0a11d5d7a4c8d0e1f2a3b4";

describe("land: nothing to carry, the delivered files are already on main", () => {
  let db: Database;
  let swept: Array<{ cwd: string; branch: string; reason: string; closePr: boolean }>;

  function routerAnswering(answer: Record<string, unknown>) {
    const autoMerge = {
      tryMerge: async () => answer,
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    return createTasksRouter(makeCtx(db, []), undefined, {
      autoMerge,
      listProjectDirs: () => [REPO],
      stampLanding: async () => {},
      closeDelivery: async (i: { cwd: string; branch: string; reason: string; closePr: boolean }) => { swept.push(i); return { pr: { number: 4281, url: "u" }, branchDeleted: true, problems: [] }; },
    } as any);
  }

  async function approvedCard(router: ReturnType<typeof createTasksRouter>): Promise<string> {
    const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }))!.json();
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/leaden-cliff', delivery_commit = 'abc12345' WHERE id = ?").run(t.id);
    db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'claude', 'consegna', 'comment', ?)")
      .run(`c-${t.id}`, t.id, new Date().toISOString());
    await call(router, "PATCH", `/api/boards/${PID}/settings`, { dispatchAutoMerge: true });
    return t.id;
  }

  const status = (id: string) => (db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string }).status;
  const flush = () => new Promise((r) => setTimeout(r, 30));

  beforeEach(() => { db = freshDb(); swept = []; });

  test("with `onMain` the card goes to done, the main commit is recorded, the twin pull request closes in the checkout", async () => {
    const router = routerAnswering({ status: "nothing", branch: "topics/leaden-cliff", onMain: { commit: PROOF, repoPath: REPO } });
    const id = await approvedCard(router);
    await call(router, "POST", `/api/boards/${PID}/tasks/${id}/land`, {});
    await flush();
    expect(status(id)).toBe("done");
    expect(createTaskService(db).get(id)!.comments.map((c) => c.content).join("\n")).toContain(PROOF.slice(0, 10));
    expect(swept.length).toBeGreaterThan(0);
    expect(swept.every((s) => s.cwd === REPO && s.closePr)).toBe(true);
    expect(swept[0]!.reason).toContain(PROOF.slice(0, 10));
  });

  test("without `onMain` no twin pull request is closed for being on main", async () => {
    const router = routerAnswering({ status: "nothing", branch: "topics/leaden-cliff" });
    const id = await approvedCard(router);
    await call(router, "POST", `/api/boards/${PID}/tasks/${id}/land`, {});
    await flush();
    expect(swept.some((s) => s.reason.includes("already on main"))).toBe(false);
  });
});
