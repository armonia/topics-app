/**
 * A DELIVERY ON THE SAME CI RED, WITH NOTHING THAT CURES IT, IS REFUSED.  @covers KANBAN-15, KANBAN-SAME-RED-01
 *
 * The card measured `unit-ci` red, the agent came back and delivered again with nothing but a merge of
 * main. The gate refuses it with the `(fail)` rows of the log; a commit of its own on the cited file
 * lets the delivery be measured as usual. Card 87d36b82: the cure was a regenerated list the log never
 * named, so a commit on any other file is measured too and passes on a green CI.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { _resetReviewChecksStop } from "../services/review-checks-brakes";
import { UNIT_CI_CHECK, type CheckRun } from "../../shared/board";
import { citedFiles, failLinesOf } from "../services/same-red-redelivery";
import { redBounceMessage } from "../services/red-bounce";

const redUnit: CheckRun = {
  name: UNIT_CI_CHECK.name, cmd: UNIT_CI_CHECK.cmd, ok: false, code: 1, ms: 5, timedOut: false,
  tail: "bun test v1\n(fail) spawn deadline > a spawnSync without a timeout [3ms]\n  at server/lib/spawn-deadline-scan.ts:12\n(fail) sync spawn scan > flags it\n 2 fail",
};
const greenUnit: CheckRun = { ...redUnit, ok: true, code: 0, tail: "all green" };
const skippedUnit: CheckRun = { ...greenUnit, skipped: true, tail: "SKIPPED: nothing to measure" };
const unreadUnit: CheckRun = { ...redUnit, code: 97, notMeasured: true, tail: "NOT MEASURED: no run" };

describe("a redelivery on the red the card already has", () => {
  let db: Database;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-same-red-"));
  beforeEach(() => { db = freshDb(); });
  afterEach(() => { _resetReviewChecksStop(); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function redelivery(commits: { sha: string; files: string[] }[], ci: CheckRun = greenUnit) {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "bbb2222" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      commitsSince: async () => commits,
      ciEvidence: async () => [ci],
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna" }))!.json();
    db.prepare("UPDATE tasks SET status = 'in_progress', checks_state = 'fail', checks_commit = 'aaa1111', checks_json = ? WHERE id = ?")
      .run(JSON.stringify([redUnit]), task.id);
    await call(router, "POST", `/api/sessions/s1/tasks/${task.id}/comments`, { content: "fatto" });
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: UNIT_CI_CHECK.name, cmd: UNIT_CI_CHECK.cmd }] });
    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${task.id}`, { status: "review", summary: "riassunto", legMs: 10_000 }))!;
    taskId = task.id;
    return resp;
  }

  let taskId = "";
  const card = () => db.prepare("SELECT status, checks_state, checks_commit FROM tasks WHERE id = ?").get(taskId);

  test("only a merge of main: refused, with the (fail) rows in the message", async () => {
    const resp = await redelivery([]);
    expect(resp.status).toBe(409);
    const body = await resp.json();
    expect(body.error).toContain("(fail) spawn deadline > a spawnSync without a timeout");
    expect(body.error).toContain("server/lib/spawn-deadline-scan.ts");
  }, 30_000);

  test("a commit of its own on the cited file: measured and accepted", async () => {
    const resp = await redelivery([{ sha: "ccc3333", files: ["server/lib/spawn-deadline-scan.ts"] }]);
    expect(resp.status).toBe(200);
  }, 30_000);

  const uncited = [{ sha: "ccc3333", files: ["server/db/migration-order.ts"] }];

  test("a commit on a file the log does not name, with a green CI: accepted", async () => {
    const resp = await redelivery(uncited);
    expect(resp.status).toBe(200);
    expect(card()).toEqual({ status: "review", checks_state: "pass", checks_commit: "bbb2222" });
  }, 30_000);

  test("the same commit with a red CI: refused, the new red is on the card", async () => {
    const resp = await redelivery(uncited, redUnit);
    expect(resp.status).toBe(409);
    expect(card()).toEqual({ status: "in_progress", checks_state: "fail", checks_commit: "bbb2222" });
  }, 30_000);

  test.each([["not measured", unreadUnit], ["skipped", skippedUnit]])("the same commit with a CI %s: refused, the old red stays", async (_, ci) => {
    const resp = await redelivery(uncited, ci);
    expect(resp.status).toBe(409);
    expect((await resp.json()).error).toContain("(fail) spawn deadline > a spawnSync without a timeout");
    expect(card()).toEqual({ status: "in_progress", checks_state: "fail", checks_commit: "aaa1111" });
  }, 30_000);

  test("the send-back message carries the (fail) rows", () => {
    const lines = failLinesOf([redUnit]);
    expect(lines).toHaveLength(2);
    expect(citedFiles(redUnit.tail.split("\n"))).toEqual(["server/lib/spawn-deadline-scan.ts"]);
    expect(redBounceMessage(1, "log", lines)).toContain("(fail) sync spawn scan > flags it");
  });
});
