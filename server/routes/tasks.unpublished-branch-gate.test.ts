/**
 * A DELIVERY WHOSE CURE SITS ON A BRANCH NEVER PUBLISHED GOES BACK TO ITS AUTHOR.  @covers KANBAN-PUBLISHED-BRANCH-01
 *
 * Real git on both sides (a card repo, another repo with a bare origin); only
 * `gh` is answered by the test.
 */
import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { probeWithRunner } from "../services/deliveryReportProbe";
import { spawnCapped } from "../services/ci-evidence";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();

function repo(dir: string) {
  mkdirSync(dir);
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.email", "synthetic@example.invalid");
  g(dir, "config", "user.name", "Synthetic");
  writeFileSync(join(dir, "a.txt"), "a\n");
  g(dir, "add", "a.txt");
  g(dir, "commit", "-q", "-m", "init");
}

/** Moves a card to review with a summary citing a commit on a branch of another repo. */
async function deliver(opts: { pushBranch?: boolean; pulls?: string; muteOrigin?: boolean }) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "unpublished-")));
  try {
    const card = join(scratch, "card"); const other = join(scratch, "other"); const origin = join(scratch, "origin.git");
    repo(card); repo(other);
    g(scratch, "init", "-q", "--bare", origin);
    g(other, "remote", "add", "origin", origin);
    g(other, "push", "-q", "origin", "main");
    g(other, "checkout", "-q", "-b", "topics/cure");
    writeFileSync(join(other, "b.txt"), "b\n");
    g(other, "add", "b.txt"); g(other, "commit", "-q", "-m", "cure");
    const sha = g(other, "rev-parse", "HEAD");
    if (opts.pushBranch) g(other, "push", "-q", "origin", "topics/cure");
    if (opts.muteOrigin) g(other, "remote", "set-url", "origin", join(scratch, "gone.git"));

    const db = freshDb();
    const probe = probeWithRunner(card, async (cmd, cwd) =>
      cmd[0] === "gh" ? { code: 0, out: opts.pulls ?? "[]", err: "" } : spawnCapped(cmd, cwd));
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      repoRootFor: () => card,
      listRepoRoots: () => [other],
      probeFor: () => probe,
    } as any);
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: `Fatto in ${other}: commit ${sha}.` }))!;
    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    return { code: resp.status, body: await resp.json(), status: got.task.status as string };
  } finally {
    // Windows keeps a directory busy while a git child of the card still runs in it: a leftover is not a failure.
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* temp dir */ }
  }
}

describe("the published-branch gate on the move to review", () => {
  test("branch never published and no PR: 409 naming the branch, the card stays", async () => {
    const r = await deliver({});
    expect(r.code).toBe(409);
    expect(r.body.code).toBe("review_needs_published_branch");
    expect(r.body.error).toContain("topics/cure");
    expect(r.status).not.toBe("review");
  });

  test("branch with a PR: the delivery goes on", async () => {
    expect((await deliver({ pulls: '[{"number":1}]' })).status).toBe("review");
  });

  test("branch on origin without a PR: the delivery goes on", async () => {
    expect((await deliver({ pushBranch: true })).status).toBe("review");
  });

  test("silent origin: the delivery goes on", async () => {
    expect((await deliver({ muteOrigin: true })).status).toBe("review");
  });
});
