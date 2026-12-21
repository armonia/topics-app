/**
 * @covers LAND-05
 *
 * A pull request GitHub reports CONFLICTING is a land that FAILS OUT LOUD: the card goes back to its
 * agent with the conflicting files named, and the board does not queue the land again for the same commit.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge } from "./task-automerge";
import { landViaPullRequest, type LandViaPrResult } from "./land-via-pull-request";
import type { GithubPort, QueuedPullRequest } from "./ci-evidence";
import { resetMergeQueueCache, setMergeQueueStore } from "./merge-queue";
import { createTaskService } from "./tasks";
import { createTasksRouter } from "../routes/tasks";
import { freshDb, makeCtx, call } from "../routes/tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

let dir: string;
function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "land-pr-conflict-"));
  const repo = join(dir, "repo");
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Land Test");
  git(repo, "config", "user.email", "land-test@example.invalid");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "checkout", "-qb", "topics/card");
  writeFileSync(join(repo, "a.txt"), "card\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "card work");
  git(repo, "checkout", "-q", "main");
  git(dir, "init", "-q", "-b", "main", "--bare", "origin.git");
  git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); resetMergeQueueCache(); });

describe("PR in conflitto con main", () => {
  test("landThroughQueue: PR CONFLICTING non armata -> land fallito, mai accodata", async () => {
    setMergeQueueStore({ load: () => ({}), save: () => {} });
    const calls: string[] = [];
    const H = "h".repeat(40);
    const open: QueuedPullRequest = { number: 7, state: "OPEN", mergeCommit: null, headRefOid: H, armed: false, dequeued: false };
    const no = async () => { throw new Error("not used"); };
    const port = {
      ownCommits: no, branch: no, inReflog: no, closePullRequest: no, deleteRemoteBranch: no, runs: no, jobs: no, mergeState: no, rerun: no,
      openPullRequests: no, branchRuns: no, cancelRun: no,
      contains: async () => ({ ok: true, value: false }),
      repo: async () => ({ ok: true, value: "o/r" }),
      mergeQueue: async () => "on",
      queueState: async () => ({ ok: true, value: open }),
      remoteHead: async () => ({ ok: true, value: H }),
      push: async () => ({ ok: true, value: "pushed" }),
      openPullRequest: no, draftPullRequest: no,
      markReady: async () => ({ ok: true, value: "ready" }),
      pullRequestState: async () => ({ ok: true, value: { isDraft: false, merged: false, mergeCommit: null, checksPending: false, checksGreen: true } }),
      requeueState: async () => ({ ok: true, value: { id: "n", headRefOid: H, mergeable: "CONFLICTING", requiredRed: [] } }),
      enableAutoMerge: async () => { calls.push("auto"); return { ok: true, value: "enabled" }; },
      disableAutoMerge: async () => ({ ok: true, value: "disabled" }),
    } as unknown as GithubPort;
    const got = await landViaPullRequest({ cwd: dir, branch: "topics/card", mergeMessage: "m", expectedHead: H }, port, { fastForwardMain: async () => { throw new Error("no"); } });
    expect(got).toMatchObject({ status: "failed", conflict: true, noLocalMerge: true });
    expect(calls).toEqual([]);
  });

  test("tryMerge: il conflitto di GitHub diventa «conflict» con i file di git merge-tree", async () => {
    const repo = join(dir, "repo");
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/card", defaultBranch: "main" }),
      // Main moves on GitHub while the land runs: only then GitHub calls the pull request CONFLICTING.
      landViaPullRequest: async (): Promise<LandViaPrResult> => {
        const other = join(dir, "other");
        git(dir, "clone", "-q", "-b", "main", join(dir, "origin.git"), other);
        git(other, "config", "user.name", "Other"); git(other, "config", "commit.gpgsign", "false"); git(other, "config", "user.email", "o@example.invalid");
        writeFileSync(join(other, "a.txt"), "main moved\n");
        git(other, "add", "."); git(other, "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "main moved"); git(other, "push", "-q", "origin", "HEAD:main");
        return { status: "failed", reason: "conflitto", noLocalMerge: true, conflict: true };
      },
    });
    const res = await am.tryMerge("abc123", "feature", { branch: "topics/card", commit: git(repo, "rev-parse", "topics/card") });
    expect(res).toMatchObject({ status: "conflict", conflictFiles: ["a.txt"] });
  });

  test("landTask: la card torna all'agente, il commento nomina i file, nessun secondo «Land accodato»", async () => {
    const db = freshDb(); const resumed: Array<[string, string]> = [];
    const autoMerge = {
      tryMerge: async () => ({ status: "conflict", branch: "topics/card", conflictFiles: ["server/a.ts", "server/b.test.ts"] }),
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async (id: string, msg: string) => { resumed.push([id, msg]); } } as any;
    const router = createTasksRouter(makeCtx(db, []), dispatcher, { autoMerge });
    db.run("INSERT INTO topics (id) VALUES ('top-1')");
    const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "feature" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id = 'top-1', status = 'review' WHERE id = ?").run(t.id);
    db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c1', ?, 'claude', 'consegna', 'comment', ?)").run(t.id, new Date().toISOString());
    await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((r) => setTimeout(r, 20));
    const got = createTaskService(db).get(t.id)!;
    expect(got.task.status).toBe("in_progress");
    const systemNotes = got.comments.filter((c) => c.author === "system").map((c) => c.content);
    expect(systemNotes.some((c) => c.includes("server/a.ts") && c.includes("server/b.test.ts"))).toBe(true);
    expect(systemNotes.filter((c) => c.startsWith("Land accodato")).length).toBe(1);
    expect(resumed.length).toBe(1);
    expect(resumed[0]![1]).toContain("git rebase main");
    expect(resumed[0]![1]).toContain("server/a.ts");
  });
});
