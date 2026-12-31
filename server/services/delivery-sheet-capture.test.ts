/**
 * The sheet and the delivery snapshot, together: the card enters review first
 * (the sheet is drawn with nothing measured) and git is read right after.
 * @covers KANBAN-61
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { createDeliveryCapture } from "./task-delivery-capture";
import { resolveDeliveryReference } from "./task-delivery-reference";
import { deliveryPointer, resolveMainRef } from "../../scripts/lib/git/own-commits";
import { worktreeDiffStat } from "../../scripts/lib/git/branch-status";
import { makeSheetWriter, renderDeliverySheet } from "./delivery-sheet";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const commit = (repo: string, file: string) => {
  writeFileSync(join(repo, file), file);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", file);
};

describe("delivery sheet after the snapshot", () => {
  let root: string;
  let repo: string;

  // `origin/main` was rewritten: it shares no commit with the local main.
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "sheet-capture-"));
    const published = join(root, "published");
    repo = join(root, "repo");
    for (const path of [published, repo]) {
      mkdirSync(path);
      git(path, "init", "-q", "-b", "main");
    }
    commit(published, "public.txt");
    commit(repo, "private.txt");
    git(repo, "remote", "add", "origin", published);
    git(repo, "fetch", "-q", "origin");
    git(repo, "checkout", "-q", "-b", "topics/work");
    commit(repo, "one.txt");
    commit(repo, "two.txt");
    git(repo, "checkout", "-q", "main");
  }, 30_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("a committed branch is never drawn as «nessun commit»", async () => {
    const db = freshDb();
    let n = 0;
    const svc = createTaskService(db, {
      now: () => new Date().toISOString(),
      uuid: () => `sc-${++n}`,
      writeDeliverySheet: makeSheetWriter(root),
    });
    const capture = createDeliveryCapture({
      svc,
      taskDeliveryRef: (id) => resolveDeliveryReference(
        { resolveMainRef, deliveryPointer, worktreeDiffStat, cardOwnBranches: () => [] },
        { repoPath: repo, branch: "topics/work" }, id,
      ),
      ownCommitFiles: async () => [],
    });
    const task = svc.create({ projectId: PID, text: "work on a rewritten origin" });
    // The branch is on the card before the delivery, the numbers are not.
    svc.setDeliveryBranch(task.id, "topics/work");
    svc.addComment({ taskId: task.id, author: "agent-1", content: "fatto" });
    svc.update({ taskId: task.id, actor: "agent", by: "agent-1", patch: { status: "review", summary: "fatto" } });

    expect(await capture(task.id)).toBe(true);

    const row = db.prepare("SELECT preview_image, delivery_files_changed, delivery_commit FROM tasks WHERE id = ?")
      .get(task.id) as { preview_image: string; delivery_files_changed: number; delivery_commit: string };
    expect(row.delivery_commit).toBe(git(repo, "rev-parse", "topics/work"));
    expect(row.delivery_files_changed).toBe(2);
    expect(readFileSync(row.preview_image, "utf-8").toLowerCase()).not.toContain("nessun commit");
  });

  test("a recorded commit with no measured diffstat is still a commit", () => {
    const svg = renderDeliverySheet({ taskId: "a68898d0", title: "x", branch: "topics/work", commit: "d8b7450c", filesChanged: null });
    expect(svg.toLowerCase()).not.toContain("nessun commit");
  });
});
