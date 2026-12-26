/**
 * THE BOARD PUBLISHES THE CARD'S BRANCH, OR REFUSES THE REVIEW SAYING WHY.  @covers KANBAN-142
 *
 * Route level: the move to review asks `taskPublishBranch`; a refusal is a 409
 * `review_branch_unpublished` with the reason and the card does not move.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { cardFromBoard, createPublishCardBranch } from "../services/publish-card-branch";
import { publishDeliveryBranch } from "../services/publish-delivery-branch";
import { createTaskService } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("the publish gate on the move to review", () => {
  let db: Database; let broadcasts: any[];
  beforeEach(() => { db = freshDb(); broadcasts = []; });

  const mk = (answer: string | null | (() => Promise<string | null>), stepTimeoutMs?: number) =>
    createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskPublishBranch: typeof answer === "function" ? answer : async () => answer,
      ...(stepTimeoutMs ? { stepTimeoutMs } : {}),
    } as any);

  async function delivered(router: any) {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    return t;
  }

  test("an unpublishable branch: 409 review_branch_unpublished, the card stays", async () => {
    const r = mk("the branch `topics/x` is not on origin and the board could not publish it: push rifiutato");
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(409);
    const err = await resp.json();
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("could not publish");
    const got = await (await call(r, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).not.toBe("review");
  });

  test("a published branch goes on to review", async () => {
    const r = mk(null);
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(200);
  });

  async function refusedWith(r: any) {
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(409);
    const err = await resp.json();
    const got = await (await call(r, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).not.toBe("review");
    return err;
  }

  test("a push that outlives the step ceiling keeps the card out of review", async () => {
    const err = await refusedWith(mk(() => new Promise(() => {}), 20));
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("took more than");
  });

  test("a push that throws keeps the card out of review, with the reason", async () => {
    const err = await refusedWith(mk(async () => { throw new Error("spawn failed"); }));
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("spawn failed");
  });

  test("a card resumed on a rebased, published branch enters review despite the sent-back round's commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "publish-gate-"));
    const origin = join(dir, "origin.git"); const repo = join(dir, "repo");
    const sh = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    const commit = (file: string, content: string) => {
      writeFileSync(join(repo, file), content); sh(repo, "add", "."); sh(repo, "commit", "-m", content);
    };
    try {
      sh(dir, "init", "--bare", "-b", "main", origin);
      sh(dir, "clone", origin, repo);
      commit("a", "base"); sh(repo, "push", "origin", "HEAD:main");
      sh(repo, "checkout", "-b", "topics/old-round");
      commit("r", "round one"); sh(repo, "push", "origin", "topics/old-round");
      const sentBack = sh(repo, "rev-parse", "HEAD");
      sh(repo, "checkout", "-b", "main-moved", "origin/main");
      commit("m", "main moved"); sh(repo, "push", "origin", "HEAD:main");
      sh(repo, "checkout", "-b", "topics/new-round");
      commit("r", "round two"); sh(repo, "push", "origin", "topics/new-round");

      // The production state: a node's delivery is recorded while the card is still in progress and never
      // reaches review, then the card is queued and taken again. Leaving `review` would clear the snapshot.
      const svc = createTaskService(db, { now: () => new Date().toISOString(), uuid: () => crypto.randomUUID() });
      const r: any = mk(null);
      const t = await delivered(r);
      const move = async (status: string) =>
        expect((await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status }))!.status).toBe(200);
      await move("in_progress");
      svc.recordDelivery({ taskId: t.id, branch: "topics/old-round", commit: sentBack });
      await move("todo");
      await move("in_progress");
      expect(svc.get(t.id)?.task).toMatchObject({ status: "in_progress", deliveryBranch: "topics/old-round", deliveryCommit: sentBack });
      const gate = createPublishCardBranch({
        resolveRef: async () => ({ repoPath: repo, branch: "topics/new-round" }),
        card: cardFromBoard(svc),
        publishModeOf: () => "github",
        addComment: (input) => { svc.addComment(input); },
        publish: (path, branch, mode, run, push, _openPr, recorded) =>
          publishDeliveryBranch(path, branch, mode, run, push, async () => ({ ok: true, url: "" }), recorded),
      });
      const router: any = mk(() => gate(t.id));
      const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
      expect(resp.status).toBe(200);
      const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
      expect(got.task.status).toBe("review");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
